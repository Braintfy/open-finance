// PURPOSE: Стейдж синхронизации дневной аналитики продаж Ozon.
// Source: Seller API `POST /v1/analytics/data` (родной аналитический endpoint).
// Sink: таблица `ozon_analytics_daily` (один ряд на (account, sku, day)).
//
// Это primary source для блока Ozon Аналитика — числа совпадают с тем, что
// показывает сам Ozon в Seller-кабинете (Аналитика → Графики). До v0.18.13
// блок собирал данные из FBO/FBS postings + JOIN unit_products, что давало
// 60× потери (например, 2 заказа вместо 124).
//
// Грабли:
// 1. Лимит: 1 запрос/минуту на аккаунт. При пагинации спим 60 секунд.
// 2. Premium Plus: revenue + ordered_units доступны всем; delivered_units,
//    cancellations, returns — только Premium Plus / Pro. См. helper
//    `analyticsDataWithFallback()` — он сам деградирует до базовых метрик.
// 3. Для не-Premium даты ограничены последними 3 месяцами.

import { and, eq, gte, lte } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { ozonAnalyticsDaily } from '@/lib/db/schema/marketplaces';
import { loadAnalyticsWindow } from '../analytics-window';
import type { AnalyticsMetric } from '../endpoints';
import { runStageWithTiming, type StageContext, type StageResult } from './types';
import { rublesToKopecks } from '@/lib/unit-economics/types';
import { setAccountAnalyticsTier } from '@/lib/marketplaces/queries';

const INSERT_BATCH = 500;

function shiftIsoDate(iso: string, deltaDays: number): string {
  const d = new Date(iso + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

/** YYYY-MM-DD сегодня в Europe/Moscow. */
function moscowToday(): string {
  const now = new Date();
  const msc = new Date(now.getTime() + 3 * 60 * 60 * 1000);
  return msc.toISOString().slice(0, 10);
}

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
      dateTo = shiftIsoDate(moscowToday(), -1);
      dateFrom = shiftIsoDate(dateTo, -(windowDays - 1));
    }

    const { tier, metrics, rows } = await loadAnalyticsWindow(
      ctx.client,
      { dateFrom, dateTo },
      ctx.onProgress,
    );
    const positions = new Map(metrics.map((metric, index) => [metric, index]));
    // Все ответы уже получены и проверены. При сбое любой пачки откатится всё окно.
    await db.transaction(async (tx) => {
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
        'Аналитика в базовом режиме: revenue + ordered_units из Ozon, ' +
          'отмены/возвраты дополняем из postings. Подключите Premium Plus ' +
          'для полной агрегатной аналитики.',
      );
    }

    return { itemsProcessed: rows.length, itemsTotal: rows.length, warnings };
  });
}
