// PURPOSE: Общие типы и Zod-схемы модуля «Интеграции маркетплейсов».
// Поведенческие типы тогглов синхронизации, summary'ы, утилитарные
// type-aliases. Без зависимостей от React/DB.

import { decodeJwt } from 'jose';
import { z } from 'zod';
import type {
  MarketplaceKind,
  OzonSyncSettings,
  AccountStatus,
  SyncJobKind,
  SyncJobStatus,
  SyncStageState,
  SyncSummary,
} from '@/lib/db/schema/marketplaces';

export type {
  MarketplaceKind,
  OzonSyncSettings,
  AccountStatus,
  SyncJobKind,
  SyncJobStatus,
  SyncStageState,
  SyncSummary,
};

/**
 * Стейджи полной синхронизации (запускаются по умолчанию) в порядке
 * выполнения. `transactions` здесь больше НЕТ: его метод отключён Ozon, и он
 * делал каждый синк «partial» — см. OZON_LEGACY_STAGES.
 */
export const OZON_FULL_STAGES = [
  'products',
  'prices',
  'stocks',
  'analyticsData',
  'orders',
  // Начисления /v1/finance/accrual/* — замена `transactions`.
  'accruals',
  'realization',
  'turnover',
  'clusters',
  'warehouseStocks',
  // Идёт сразу за FBO-остатками: обе пишут в ozon_warehouse_stocks, но в
  // непересекающиеся окна (source='FBO' / 'FBS').
  'fbsWarehouseStocks',
  'perfCampaigns',
  'perfCpoDaily',
  'perfSkuStats',
  'perfExpenseDaily',
  'perfPhrases',
] as const;

/**
 * Устаревшие стейджи: код, тип и таблица сохранены (они есть в журнале старых
 * job'ов), но в полный синк не входят. Запускаются только явно — `onlyStage`
 * или `stagesOverride[stage] === true`.
 *  - `transactions` — `/v3/finance/transaction/list`: 400 obsolete с
 *    12.09.2026, 404 с 06.10.2026. Таблица ozon_transactions — история.
 */
export const OZON_LEGACY_STAGES = ['transactions'] as const;

/** Все известные стейджи (для валидации запросов и подписей в UI). */
export const OZON_ALL_STAGES = [...OZON_FULL_STAGES, ...OZON_LEGACY_STAGES] as const;

export type OzonStageKind = (typeof OZON_ALL_STAGES)[number];
export type OzonLegacyStageKind = (typeof OZON_LEGACY_STAGES)[number];

/** Дефолтные настройки тогглов для нового аккаунта. */
export const DEFAULT_OZON_SYNC_SETTINGS: Required<
  Pick<
    OzonSyncSettings,
    | 'transferOnly'
    | 'products'
    | 'prices'
    | 'stocks'
    | 'orders'
    | 'ordersWindowDays'
    | 'realization'
    | 'transactions'
    | 'transactionsWindowDays'
    | 'accruals'
    | 'turnover'
    | 'autoSyncEnabled'
    | 'autoSyncCron'
    | 'perfCampaigns'
    | 'perfSkuStats'
    | 'perfCpoDaily'
    | 'perfExpenseDaily'
    | 'perfPhrases'
    | 'perfWindowDays'
    | 'analyticsData'
    | 'analyticsWindowDays'
    | 'clusters'
    | 'warehouseStocks'
    | 'fbsWarehouseStocks'
  >
> = {
  transferOnly: false,
  products: true,
  prices: true,
  stocks: true,
  orders: true,
  // 90 дней покрывают большинство аналитических окон (mtd/30d/buyout 90d).
  // 30 ранее давали «нет данных» при выборе периода mtd.
  ordersWindowDays: 90,
  realization: true,
  transactions: false,
  transactionsWindowDays: 90,
  accruals: true,
  turnover: true,
  autoSyncEnabled: false,
  autoSyncCron: '0 6 * * *',
  perfCampaigns: true,
  perfSkuStats: true,
  perfCpoDaily: true,
  perfExpenseDaily: true,
  perfPhrases: false,
  perfWindowDays: 30,
  analyticsData: true,
  clusters: true,
  warehouseStocks: true,
  // Дефолт как у остальных snapshot-стейджей: у продавцов без своих складов
  // `/v1/warehouse/list` просто вернёт пустой список (стейдж ok, 0 строк).
  fbsWarehouseStocks: true,
  // Без Premium даты ограничены 3 месяцами; для Premium Plus можно больше,
  // но 90 дней — разумный baseline для блока аналитики.
  analyticsWindowDays: 90,
};

// Legacy accounts have no marker. autoSyncEnabled is unrelated to the server timer.
export function isTransferOnly(settings?: OzonSyncSettings | null): boolean {
  return settings?.transferOnly === true;
}

export const TRANSFER_ONLY_MESSAGE =
  'Магазин подключён только для переноса товаров. Включить синхронизацию можно в настройках интеграций.';

export const OzonSyncSettingsSchema = z
  .object({
    transferOnly: z.boolean().optional(),
    products: z.boolean().optional(),
    prices: z.boolean().optional(),
    stocks: z.boolean().optional(),
    orders: z.boolean().optional(),
    ordersWindowDays: z.number().int().min(1).max(365).optional(),
    realization: z.boolean().optional(),
    transactions: z.boolean().optional(),
    transactionsWindowDays: z.number().int().min(1).max(365).optional(),
    accruals: z.boolean().optional(),
    turnover: z.boolean().optional(),
    autoSyncEnabled: z.boolean().optional(),
    autoSyncCron: z.string().max(64).optional(),
    autoSyncLastRunAt: z.string().optional(),
    perfCampaigns: z.boolean().optional(),
    perfSkuStats: z.boolean().optional(),
    perfCpoDaily: z.boolean().optional(),
    perfExpenseDaily: z.boolean().optional(),
    perfPhrases: z.boolean().optional(),
    perfWindowDays: z.number().int().min(1).max(365).optional(),
    analyticsData: z.boolean().optional(),
    analyticsWindowDays: z.number().int().min(1).max(365).optional(),
    clusters: z.boolean().optional(),
    warehouseStocks: z.boolean().optional(),
    fbsWarehouseStocks: z.boolean().optional(),
  })
  .strict();

// A format check prevents sending a misplaced token to a different API.
// Only WB can authenticate the token or authorize an operation.
export function looksLikeWbToken(value: string): boolean {
  const token = value.trim().replace(/^Bearer +/i, '');
  if (!token.includes('.') || token.length > 16_384) return false;
  try {
    const { s } = decodeJwt(token);
    return typeof s === 'number' && Number.isSafeInteger(s) && s >= 0;
  } catch {
    return false;
  }
}

// Reject a misplaced Market Api-Key before forwarding credentials to another vendor.
export function looksLikeMarketKey(value: string): boolean {
  return /^(?:api-key\s*:\s*|bearer +)?ACMA:/i.test(value.trim());
}

export function foreignOzonCredential(value: string): boolean {
  return looksLikeWbToken(value) || looksLikeMarketKey(value);
}

// Check the account tag before opening its secret, then check the contents for legacy mix-ups.
export function checkedMarketplaceKey(
  actual: MarketplaceKind,
  expected: MarketplaceKind,
  read: () => string,
): string {
  if (actual !== expected) throw new Error('Ключ принадлежит другому маркетплейсу.');
  const key = read();
  if ((expected === 'wb') !== looksLikeWbToken(key) ||
      (expected === 'yandex') !== looksLikeMarketKey(key)) {
    throw new Error('Проверьте формат ключа и подключение маркетплейса.');
  }
  return key;
}

function genericCredential(min: number, max: number) {
  return z.string().trim().min(min).max(max)
    .refine((value) => !/[\r\n]/.test(value) && !value.includes('\0'), 'Проверьте формат ключа.')
    .refine((value) => !foreignOzonCredential(value), 'Здесь нужны данные Ozon. Выберите раздел вашей площадки.');
}
const clientIdentifier = genericCredential(1, 200);
const clientSecret = genericCredential(8, 500);

export const CreateAccountSchema = z
  .object({
    marketplace: z.enum(['ozon', 'yandex', 'wb']),
    name: z.string().min(1).max(200),
    clientId: clientIdentifier,
    apiKey: clientSecret,
    /** Performance API Client ID (опциональный). */
    perfClientId: clientIdentifier.optional(),
    /** Performance API Client Secret (опциональный, до 500 символов). */
    perfClientSecret: clientSecret.optional(),
    syncSettings: OzonSyncSettingsSchema.optional(),
  })
  .strict()
  .refine((body) => body.marketplace === 'ozon' || !isTransferOnly(body.syncSettings),
    'Для переноса товаров подключите магазин Ozon.');

export const UpdateAccountSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    clientId: clientIdentifier.optional(),
    apiKey: clientSecret.optional(),
    perfClientId: clientIdentifier.optional().nullable(),
    perfClientSecret: clientSecret.optional().nullable(),
    status: z.enum(['active', 'error', 'disabled']).optional(),
    syncSettings: OzonSyncSettingsSchema.optional(),
  })
  .strict()
  // Enabling normal sync is a separate decision. A bulk settings save cannot do it.
  .refine((body) => body.syncSettings?.transferOnly === undefined ||
    (body.syncSettings.transferOnly === false &&
      Object.keys(body.syncSettings).length === 1 && Object.keys(body).length === 1),
    'Подтвердите включение синхронизации отдельно от изменения настроек.');

export type CreateAccountInput = z.infer<typeof CreateAccountSchema>;
export type UpdateAccountInput = z.infer<typeof UpdateAccountSchema>;

export type AccountPublic = {
  id: string;
  marketplace: MarketplaceKind;
  name: string;
  clientId: string;
  apiKeyMasked: string;
  /** Performance API подключён (есть и client_id, и secret). */
  perfConnected: boolean;
  perfClientId: string | null;
  perfSecretMasked: string | null;
  perfStatus: string | null;
  perfLastSyncAt: string | null;
  perfLastSyncError: string | null;
  status: AccountStatus;
  syncSettings: OzonSyncSettings;
  companyInfo: Record<string, unknown>;
  /**
   * Время последней УСПЕШНОЙ (success/partial) синхронизации. Упавший sync
   * это поле не двигает — см. `src/lib/marketplaces/last-sync-plan.ts`.
   */
  lastSyncAt: string | null;
  /**
   * `max(date)` из `ozon_analytics_daily` (MSC-день, `YYYY-MM-DD`) —
   * фактическое покрытие данными. Основа самовосстанавливающегося
   * auto-preset: окно строится от покрытия, а не от таймстампа sync'а.
   * `null` для не-ozon аккаунтов и когда аналитики ещё нет.
   */
  analyticsCoveredThrough: string | null;
  lastSyncStatus: string | null;
  lastSyncError: string | null;
  lastSyncSummary: SyncSummary;
  createdAt: string;
  updatedAt: string;
};

/**
 * План tenant'а. Premium-планы могут добавлять более одного marketplace-аккаунта.
 * Источник: tenants.plan (см. src/lib/db/schema/tenants.ts).
 */
export const PREMIUM_PLANS = new Set(['pro', 'business', 'enterprise']);

export function isPremiumPlan(plan: string | null | undefined): boolean {
  if (!plan) return false;
  return PREMIUM_PLANS.has(plan);
}
