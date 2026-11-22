// PURPOSE: Запросы слоя метрик к настройкам: налоговый профиль (biz_tax_profile) и
// типизированные ключи fin_settings. Каждый запрос фильтруется по tenant_id; tenantId
// приходит ТОЛЬКО аргументом из сессии (requireTenant*). Удалений нет.
// Канон — docs/METRICS_LAYER_DESIGN.md §2, §6. Смена профиля/настроек должна помечать
// месяцы stale (markStale, порция 5г) — здесь этого пока нет.

import { and, asc, eq, gte, lte, ne } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { bizTaxProfile, finSettings } from '@/lib/db/schema';
import type { LayerTaxMode } from './tax';
import {
  validateTaxProfile,
  type BizTaxProfile,
  type TaxIncomeBase,
} from './tax-profile';

// ---------------------------------------------------------------------------
// Налоговый профиль
// ---------------------------------------------------------------------------

function rowToProfile(r: typeof bizTaxProfile.$inferSelect): BizTaxProfile {
  return {
    validFrom: r.validFrom,
    mode: r.mode as LayerTaxMode,
    rateBp: r.rateBp,
    minTaxBp: r.minTaxBp,
    vatRateBp: r.vatRateBp,
    incomeBase: r.incomeBase as TaxIncomeBase,
    note: r.note,
  };
}

/** Все профили бизнеса по возрастанию valid_from. */
export async function listTaxProfiles(tenantId: string): Promise<BizTaxProfile[]> {
  const rows = await db
    .select()
    .from(bizTaxProfile)
    .where(eq(bizTaxProfile.tenantId, tenantId))
    .orderBy(asc(bizTaxProfile.validFrom));
  return rows.map(rowToProfile);
}

/** Создаёт или обновляет профиль с датой validFrom. Бросает Error при невалидном вводе. */
export async function upsertTaxProfile(tenantId: string, profile: BizTaxProfile): Promise<BizTaxProfile> {
  const errors = validateTaxProfile(profile);
  if (errors.length > 0) throw new Error(`Некорректный налоговый профиль: ${errors.join('; ')}`);

  // Один профиль на календарный год (§6): уникальность (tenant, valid_from) этого не
  // гарантирует, поэтому второй профиль того же года с другой датой отклоняем.
  const year = profile.validFrom.slice(0, 4);
  const sameYear = await db
    .select({ validFrom: bizTaxProfile.validFrom })
    .from(bizTaxProfile)
    .where(
      and(
        eq(bizTaxProfile.tenantId, tenantId),
        gte(bizTaxProfile.validFrom, `${year}-01-01`),
        lte(bizTaxProfile.validFrom, `${year}-12-31`),
        ne(bizTaxProfile.validFrom, profile.validFrom),
      ),
    )
    .limit(1);
  if (sameYear.length > 0) {
    throw new Error(
      `В ${year} году уже есть налоговый профиль с ${sameYear[0].validFrom}: смена режима посреди года слоем не поддерживается`,
    );
  }

  const values = {
    tenantId,
    validFrom: profile.validFrom,
    mode: profile.mode,
    rateBp: profile.rateBp,
    minTaxBp: profile.minTaxBp,
    vatRateBp: profile.vatRateBp,
    incomeBase: profile.incomeBase,
    note: profile.note,
  };
  const [row] = await db
    .insert(bizTaxProfile)
    .values(values)
    .onConflictDoUpdate({
      target: [bizTaxProfile.tenantId, bizTaxProfile.validFrom],
      set: {
        mode: values.mode,
        rateBp: values.rateBp,
        minTaxBp: values.minTaxBp,
        vatRateBp: values.vatRateBp,
        incomeBase: values.incomeBase,
        note: values.note,
      },
    })
    .returning();
  return rowToProfile(row);
}

// ---------------------------------------------------------------------------
// fin_settings
// ---------------------------------------------------------------------------

export const SALES_SOURCES = ['api', 'import'] as const;
export type SalesSource = (typeof SALES_SOURCES)[number];

/** Ключ источника продаж канала: `sales_source.<channel>.<scope>`. */
export type SalesSourceKey = `sales_source.${string}.${string}`;

/** Типизированные ключи, кроме семейства sales_source.*. */
export interface FinSettingValues {
  /** Порог расхождения сверки, копейки (≥ 0). */
  recon_threshold_kopecks: number;
  /** Подставлять ручную unit_products.cost_kopecks, когда нет сшивки со складом. */
  manual_cost_fallback: boolean;
}

export type FinSettingKey = keyof FinSettingValues;

export const FIN_SETTING_DEFAULTS: FinSettingValues = {
  recon_threshold_kopecks: 0,
  manual_cost_fallback: false,
};

const KEY_MAX = 64;

export function salesSourceKey(channel: string, scope: string): SalesSourceKey {
  const key: SalesSourceKey = `sales_source.${channel}.${scope}`;
  if (key.length > KEY_MAX) throw new Error(`Ключ настройки длиннее ${KEY_MAX} символов: ${key}`);
  return key;
}

function parseSetting(key: FinSettingKey, raw: unknown): FinSettingValues[FinSettingKey] | null {
  if (key === 'recon_threshold_kopecks') {
    return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : null;
  }
  return typeof raw === 'boolean' ? raw : null;
}

async function readRaw(tenantId: string, key: string): Promise<unknown | undefined> {
  const [row] = await db
    .select({ value: finSettings.value })
    .from(finSettings)
    .where(and(eq(finSettings.tenantId, tenantId), eq(finSettings.key, key)))
    .limit(1);
  return row ? row.value : undefined;
}

async function writeRaw(tenantId: string, key: string, value: unknown): Promise<void> {
  await db
    .insert(finSettings)
    .values({ tenantId, key, value })
    .onConflictDoUpdate({
      target: [finSettings.tenantId, finSettings.key],
      set: { value },
    });
}

/** Значение настройки; при отсутствии или битом значении — дефолт. */
export async function getFinSetting<K extends FinSettingKey>(
  tenantId: string,
  key: K,
): Promise<FinSettingValues[K]> {
  const raw = await readRaw(tenantId, key);
  if (raw === undefined) return FIN_SETTING_DEFAULTS[key];
  const parsed = parseSetting(key, raw);
  return (parsed ?? FIN_SETTING_DEFAULTS[key]) as FinSettingValues[K];
}

/** Записывает настройку. Бросает Error, если значение не проходит проверку типа. */
export async function setFinSetting<K extends FinSettingKey>(
  tenantId: string,
  key: K,
  value: FinSettingValues[K],
): Promise<void> {
  if (parseSetting(key, value) === null) throw new Error(`Некорректное значение настройки ${key}`);
  await writeRaw(tenantId, key, value);
}

/** Единственный источник продаж канала; null — не задан (решает сборка по умолчанию). */
export async function getSalesSource(
  tenantId: string,
  channel: string,
  scope: string,
): Promise<SalesSource | null> {
  const raw = await readRaw(tenantId, salesSourceKey(channel, scope));
  return typeof raw === 'string' && (SALES_SOURCES as readonly string[]).includes(raw)
    ? (raw as SalesSource)
    : null;
}

export async function setSalesSource(
  tenantId: string,
  channel: string,
  scope: string,
  source: SalesSource,
): Promise<void> {
  if (!(SALES_SOURCES as readonly string[]).includes(source)) {
    throw new Error(`Некорректный источник продаж: ${String(source)}`);
  }
  await writeRaw(tenantId, salesSourceKey(channel, scope), source);
}
