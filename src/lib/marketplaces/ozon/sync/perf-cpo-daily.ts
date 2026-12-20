// PURPOSE: Стейдж синхронизации CPO (Оплата за заказ) кампаний.
// ALL_SKU_PROMO — async-отчёт all_sku_promo/products/generate.
// SEARCH_PROMO («выбранные товары») дополняется из expense_daily (эталон).

import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { ozonPerfCampaigns, ozonPerfCpoDaily } from '@/lib/db/schema/marketplaces';
import {
  submitCpoDailyReport,
  waitForReport,
  downloadReport,
  parseCsv,
  parseCpoDailyRow,
  isCpoDailyHeader,
  getExpenseDaily,
} from '../performance/endpoints';
import { expenseTypeResolver, resolveCpoDay, type ExpensePart } from '../perf-expense';
import { OzonPerfApiError } from '../performance/client';
import { rublesToKopecks } from '@/lib/unit-economics/types';
import { runStageWithTiming, type StageContext, type StageResult } from './types';
import {
  buildPerfPeriod,
  buildPerfPeriodFromOverride,
  type PerfPeriod,
} from './perf-period';
import { invalidateOzonAnalyticsCache } from '../analytics-cache';

const CPO_ADV_TYPES = ['ALL_SKU_PROMO', 'SEARCH_PROMO'] as const;

const SUPPORTED_STATES = [
  'CAMPAIGN_STATE_RUNNING',
  'CAMPAIGN_STATE_PAUSED',
  'CAMPAIGN_STATE_FINISHED',
] as const;

const MAX_WINDOW_DAYS = 62;
const RETRY_WINDOWS = [30, 14, 7] as const;
const RETRY_END_LAGS = [1, 2, 3, 4, 7] as const;

export async function syncPerfCpoDailyStage(ctx: StageContext): Promise<StageResult> {
  return runStageWithTiming(async () => {
    if (!ctx.perfClient) {
      return {
        itemsProcessed: 0,
        ok: false,
        error: 'Performance API не подключён для этого аккаунта',
      };
    }

    let requestedWindow = ctx.settings.perfWindowDays ?? 30;
    const localWarnings: string[] = [];
    if (requestedWindow > MAX_WINDOW_DAYS) {
      localWarnings.push(
        `Окно ${requestedWindow}d > 62d (лимит Performance API). Clamp до 62d.`,
      );
      requestedWindow = MAX_WINDOW_DAYS;
    }

    const campaigns = await db
      .select({
        campaignId: ozonPerfCampaigns.campaignId,
        state: ozonPerfCampaigns.state,
        advObjectType: ozonPerfCampaigns.advObjectType,
      })
      .from(ozonPerfCampaigns)
      .where(
        and(
          eq(ozonPerfCampaigns.tenantId, ctx.tenantId),
          eq(ozonPerfCampaigns.accountId, ctx.accountId),
        ),
      );

    // Справочник нужен для всех типов, в том числе для исключения CPC и баннеров.
    const resolveType = expenseTypeResolver(campaigns);
    const activeCpo = campaigns.filter(
      (c) => (CPO_ADV_TYPES as readonly string[]).includes(resolveType(c) ?? '') &&
        (!c.state || (SUPPORTED_STATES as readonly string[]).includes(c.state)),
    );
    const hasAllSkuPromo = activeCpo.some((c) => resolveType(c) === 'ALL_SKU_PROMO');
    const hasSearchPromo = activeCpo.some((c) => resolveType(c) === 'SEARCH_PROMO');

    // v0.22.1: override-режим — один attempt без retry, явные даты.
    const hasOverride = !!(ctx.overrideFromDate && ctx.overrideToDate);
    let period: PerfPeriod;
    let attempts: Array<{ windowDays: number; lagDays: number }>;
    if (hasOverride) {
      period = buildPerfPeriodFromOverride(ctx.overrideFromDate!, ctx.overrideToDate!);
      if (period.windowDays > MAX_WINDOW_DAYS) {
        localWarnings.push(
          `Окно ${period.windowDays}d > 62d (лимит Performance API). Используется clamp ${period.dateFrom}…${period.dateTo}.`,
        );
      }
      attempts = [{ windowDays: period.windowDays, lagDays: 0 }];
    } else {
      const windows: number[] = RETRY_WINDOWS.filter((w) => w <= requestedWindow);
      if (!windows.includes(requestedWindow)) windows.unshift(requestedWindow);
      attempts = windows.flatMap((windowDays) =>
        RETRY_END_LAGS.map((lagDays) => ({ windowDays, lagDays })),
      );
      period = buildPerfPeriod(requestedWindow);
    }
    const warnings: string[] = [...localWarnings];
    let processed = 0;
    let totalRows = 0;

    if (activeCpo.length === 0) {
      warnings.push(
        'Нет активных CPO кампаний (ALL_SKU_PROMO / SEARCH_PROMO). Пробуем только expense breakdown.',
      );
    }

    const reportByDate = new Map<string, ReturnType<typeof parseCpoDailyRow>>();

    if (hasAllSkuPromo) {
      let uuid: string | null = null;
      for (const [index, attempt] of attempts.entries()) {
        if (!hasOverride) {
          period = buildPerfPeriod(attempt.windowDays, new Date(), attempt.lagDays);
        }
        try {
          uuid = await submitCpoDailyReport(ctx.perfClient, {
            dateFrom: period.dateFrom,
            dateTo: period.dateTo,
          });
          break;
        } catch (e) {
          const is400 = e instanceof OzonPerfApiError && e.status === 400;
          if (!is400 || index === attempts.length - 1) {
            warnings.push(
              `ALL_SKU_PROMO отчёт: ${e instanceof Error ? e.message : String(e)}`,
            );
            uuid = null;
            break;
          }
        }
      }

      if (uuid) {
        try {
          const link = await waitForReport(ctx.perfClient, uuid, {
            maxAttempts: 60,
            intervalMs: 10_000,
          });
          const csv = await downloadReport(ctx.perfClient, link);
          const rows = parseCsv(csv);
          totalRows = rows.length;

          if (rows.length > 0 && !isCpoDailyHeader(rows[0])) {
            warnings.push(
              `CPO ALL_SKU отчёт: неожиданный CSV (нет колонки расход/дата).`,
            );
          } else {
            for (const raw of rows) {
              const parsed = parseCpoDailyRow(raw);
              if (!parsed) continue;
              reportByDate.set(parsed.date, parsed);
            }
          }
        } catch (e) {
          warnings.push(`CPO ALL_SKU отчёт: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }

    // Берём расход за то же окно, что и полученный отчёт, после возможного retry.
    let expenseRows: Awaited<ReturnType<typeof getExpenseDaily>> = [];
    try {
      expenseRows = await getExpenseDaily(ctx.perfClient, {
        dateFrom: period.dateFrom,
        dateTo: period.dateTo,
      });
    } catch (e) {
      warnings.push(
        `CPO expense supplement: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const partsByDate = new Map<string, ExpensePart[]>();
    for (const row of expenseRows) {
      const parts = partsByDate.get(row.date) ?? [];
      parts.push({ advObjectType: resolveType(row), kopecks: rublesToKopecks(row.totalSpentRub) });
      partsByDate.set(row.date, parts);
    }

    const allDates = new Set([...reportByDate.keys(), ...partsByDate.keys()]);
    if ([...allDates].some((date) => date < period.dateFrom || date > period.dateTo)) {
      throw new Error('В отчёте CPO есть дата вне запрошенного периода');
    }

    // Дни без достоверной строки не затираем. Явный ноль обновляем наравне с расходом.
    let expenseDays = 0;
    let expenseSum = 0;
    await db.transaction(async (tx) => {
      for (const date of allDates) {
        const report = reportByDate.get(date);
        const result = resolveCpoDay(
          partsByDate.get(date) ?? [],
          report ? rublesToKopecks(report.expenseRub) : undefined,
        );
        if (!result) continue;
        if (result.source === 'expense') {
          expenseDays += 1;
          expenseSum += result.kopecks;
        }
        const values = {
          expenseKopecks: result.kopecks,
          ...(report ? {
            salesSearchKopecks: rublesToKopecks(report.salesSearchRub),
            salesRecoKopecks: rublesToKopecks(report.salesRecoRub),
            ordersSearch: report.ordersSearch,
            ordersReco: report.ordersReco,
            promotionStatus: report.status || null,
          } : {}),
          raw: {
            source: result.source,
            expenseRub: result.kopecks / 100,
            reportRub: report?.expenseRub ?? null,
            expenseRubOnly: result.source === 'expense' ? result.kopecks / 100 : null,
          },
        };
        await tx
          .insert(ozonPerfCpoDaily)
          .values({ tenantId: ctx.tenantId, accountId: ctx.accountId, date, ...values })
          .onConflictDoUpdate({
            target: [ozonPerfCpoDaily.accountId, ozonPerfCpoDaily.date],
            set: { ...values, updatedAt: new Date() },
          });
        processed += 1;
        ctx.onProgress?.(processed);
      }
    });

    if (hasSearchPromo && expenseDays === 0) {
      warnings.push(
        'Для кампаний SEARCH_PROMO нет разбивки расхода. Проверьте синхронизацию кампаний и отчёта expense.',
      );
    }
    if (expenseDays > 0) {
      warnings.push(
        `CPO expense (SEARCH_PROMO+ALL_SKU): ${Math.round(expenseSum / 100).toLocaleString('ru-RU')} ₽ / ${expenseDays} дн.`,
      );
    }

    const cacheDeleted = await invalidateOzonAnalyticsCache(ctx.tenantId, ctx.accountId);
    if (cacheDeleted > 0) {
      warnings.push(`Analytics cache: удалено ${cacheDeleted} ключ(ей).`);
    }

    return { itemsProcessed: processed, itemsTotal: Math.max(totalRows, processed), warnings };
  });
}
