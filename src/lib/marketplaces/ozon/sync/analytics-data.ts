// PURPOSE: Стейдж синхронизации дневной аналитики продаж Ozon.
// Source: Seller API `POST /v1/analytics/data` (родной аналитический endpoint).
// Sink: таблица `ozon_analytics_daily` (один ряд на (account, sku, day)).
//
// Keep order analytics separate. Buyer payments, returns and sold units come from /v1/finance/accrual/by-day.
// Seller analytics revenue follows order dates and must never fill missing accruals.
//
// Грабли:
// 1. Лимит: 1 запрос/минуту на аккаунт. При пагинации спим 60 секунд.
// 2. Premium Plus: revenue + ordered_units доступны всем; delivered_units,
//    cancellations, returns — только Premium Plus / Pro. См. helper
//    `analyticsDataWithFallback()` — он сам деградирует до базовых метрик.
// 3. Для не-Premium даты ограничены последними 3 месяцами.

import { and, eq, gte, lte } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { addDays, mskDayOf } from '@/lib/metrics/period';
import { guardSyncWrite } from './job-scope';
import { ozonAnalyticsDaily } from '@/lib/db/schema/marketplaces';
import { loadAnalyticsWindow } from '../analytics-window';
import type { AnalyticsMetric } from '../endpoints';
import { SyncStageError, runStageWithTiming, type StageContext, type StageResult } from './types';
import { rublesToKopecks } from '@/lib/unit-economics/types';
import { setAccountAnalyticsTier } from '@/lib/marketplaces/queries';

const INSERT_BATCH = 500;

export async function syncAnalyticsDataStage(ctx: StageContext): Promise<StageResult> {
  return runStageWithTiming(async () => {
    // v0.22.1: если задан override (для incremental backfill «только вчера»
    // или произвольного диапазона) — используем его. Иначе sliding-window.
    let dateFrom: string;
    let dateTo: string;
    if (ctx.overrideFromDate && ctx.overrideToDate) {
      dateFrom = ctx.overrideFromDate;
      dateTo = ctx.overrideToDate;
    } else {
      const windowDays = ctx.settings.analyticsWindowDays ?? 90;
      // dateTo = вчера, чтобы не цеплять незавершённый день (как в perf-period).
      dateTo = addDays(mskDayOf(ctx.jobStartedAt ?? new Date()), -1);
      dateFrom = addDays(dateTo, -(windowDays - 1));
    }

    const { tier, metrics, rows } = await loadAnalyticsWindow(
      ctx.client,
      { dateFrom, dateTo },
      ctx.onProgress,
      undefined,
      ctx.deadlineAt,
    );
    const positions = new Map(metrics.map((metric, index) => [metric, index]));
    // Все ответы уже получены и проверены. При сбое любой пачки откатится всё окно.
    await db.transaction(async (tx) => {
      await guardSyncWrite(tx, ctx);
      const existing = await tx.selectDistinct({ date: ozonAnalyticsDaily.date }).from(ozonAnalyticsDaily)
        .where(and(
          eq(ozonAnalyticsDaily.tenantId, ctx.tenantId), eq(ozonAnalyticsDaily.accountId, ctx.accountId),
          gte(ozonAnalyticsDaily.date, dateFrom), lte(ozonAnalyticsDaily.date, dateTo),
        ));
      const days = new Set(rows.map((r) => r.date));
      if (existing.some((r) => !days.has(r.date))) {
        throw new SyncStageError('В статистике заказов Ozon пропали ранее загруженные дни. Предыдущие данные сохранены.');
      }
      await tx
        .delete(ozonAnalyticsDaily)
        .where(
          and(
            eq(ozonAnalyticsDaily.tenantId, ctx.tenantId),
            eq(ozonAnalyticsDaily.accountId, ctx.accountId),
            gte(ozonAnalyticsDaily.date, dateFrom),
            lte(ozonAnalyticsDaily.date, dateTo),
          ),
        );
      for (let i = 0; i < rows.length; i += INSERT_BATCH) {
        const batch = rows.slice(i, i + INSERT_BATCH).map(({ sku, date, values, raw }) => {
          const get = (metric: AnalyticsMetric) => {
            const index = positions.get(metric);
            return index === undefined ? 0 : values[index]!;
          };
          return {
            tenantId: ctx.tenantId,
            accountId: ctx.accountId,
            date,
            sku,
            revenueKopecks: rublesToKopecks(get('revenue')),
            orderedUnits: Math.round(get('ordered_units')),
            deliveredUnits: Math.round(get('delivered_units')),
            cancellations: Math.round(get('cancellations')),
            returns: Math.round(get('returns')),
            raw,
          };
        });
        await tx.insert(ozonAnalyticsDaily).values(batch);
      }
      await setAccountAnalyticsTier({ tenantId: ctx.tenantId, id: ctx.accountId, tier }, tx);
    });

    const warnings: string[] = [];
    if (tier === 'basic') {
      warnings.push(
        'Базовый доступ к статистике заказов Ozon. Оплаты и возвраты покупателей берём из начислений.',
      );
    }

    return { itemsProcessed: rows.length, itemsTotal: rows.length, warnings };
  });
}
