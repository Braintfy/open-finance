// PURPOSE: Read-only per-store sync status, daily coverage and last month’s Ozon documents.
// Return stage flags and dates only, without credentials, product or raw API error data.

import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import {
  marketplaceAccounts as ma, ozonAccruals, ozonPerfExpenseDaily, ozonPerfCpoDaily,
  ozonPerfSkuStats, ozonSyncJobs, ozonWarehouseStocks,
} from '@/lib/db/schema/marketplaces';
import { stockAccountPredicate } from '@/lib/marketplaces/ozon/cluster-stocks-sql';
import {
  checkSync, dailyReports, healthWindow, isStale, previousHealthMonth, realizationCoverage,
  type HealthJob, type ReportPresence,
} from '@/lib/marketplaces/ozon/stock-analytics';
import { DEFAULT_OZON_SYNC_SETTINGS, OZON_FULL_STAGES } from '@/lib/marketplaces/types';
import { isRealizationStale } from './realization-batch';
import { existingRealization } from './upsert';

// Each query projects a single month to metadata in PostgreSQL. Keep the number
// of concurrent scans bounded and discard all document contents immediately.
async function monthCoverage(tenantId: string, ids: string[], now: Date) {
  const period = previousHealthMonth(now);
  const month = new Date(period.fromDate + 'T00:00:00Z');
  const result = new Map<string, ReturnType<typeof realizationCoverage>>();
  for (let i = 0; i < ids.length; i += 2) {
    await Promise.all(ids.slice(i, i + 2).map(async (accountId) => {
      const saved = await existingRealization({ tenantId, accountId }, month);
      result.set(accountId, realizationCoverage(period, saved, isRealizationStale(period.fromDate, saved, now.getTime())));
    }));
  }
  return result;
}

export async function dataHealth(tenantId: string, accountId: string | null) {
  const now = new Date();
  const period = healthWindow(now);
  const { fromDate, toDateExclusive } = period;
  const stores = await db.select({
    id: ma.id, name: ma.name, status: ma.status,
    lastSyncAt: ma.lastSyncAt, lastSyncStatus: ma.lastSyncStatus, summary: ma.lastSyncSummary,
    perfConnected: sql<boolean>`coalesce(${ma.perfClientId}, '') <> '' AND coalesce(${ma.perfClientSecretEnc}, '') <> ''`,
    perfStatus: ma.perfStatus, perfLastSyncAt: ma.perfLastSyncAt, settings: ma.syncSettings,
    // Keep skipped and executed stages distinct without exposing raw job errors.
    latestJob: sql<HealthJob | null>`(
      SELECT jsonb_build_object(
        'kind', j.kind, 'status', j.status,
        'finishedAt', to_char(j.finished_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'stages', coalesce((
          SELECT jsonb_object_agg(key, jsonb_build_object(
            'status', value->>'status',
            'issue', coalesce(value->>'error', '') <> '' OR coalesce(value->'warnings', '[]'::jsonb) <> '[]'::jsonb
          ))
          FROM jsonb_each(j.stages)
        ), '{}'::jsonb)
      ) FROM ${ozonSyncJobs} j
      WHERE j.tenant_id = ${tenantId} AND j.account_id = ${ma}.id
        AND j.status IN ('success', 'partial', 'error') AND j.finished_at IS NOT NULL
      ORDER BY j.created_at DESC LIMIT 1
    )`,
  }).from(ma).where(stockAccountPredicate(tenantId, accountId)).orderBy(ma.name, ma.id);

  const ids = stores.map((s) => s.id);
  type Presence = ReportPresence & { account_id: string };
  const [presence, stockDates, months] = await Promise.all([
    // A valid day needs a total row. A missing or foreign currency on any
    // component disqualifies the day too. Zero amounts still count as present.
    db.execute<Presence>(sql`
      SELECT account_id,
        CASE WHEN bool_and(currency IS NOT DISTINCT FROM 'RUB') THEN 'accruals' ELSE 'invalidCurrency' END AS kind,
        to_char(accrual_date, 'YYYY-MM-DD') AS day
      FROM ${ozonAccruals}
      WHERE tenant_id = ${tenantId} AND ${inArray(sql`account_id`, ids)}
        AND (line_kind = 'total' OR currency IS DISTINCT FROM 'RUB')
        AND accrual_date >= ${fromDate}::date AND accrual_date < ${toDateExclusive}::date
      GROUP BY account_id, accrual_date
      UNION ALL
      SELECT account_id, 'expense', to_char(date, 'YYYY-MM-DD') FROM ${ozonPerfExpenseDaily}
      WHERE tenant_id = ${tenantId} AND ${inArray(sql`account_id`, ids)}
        AND date >= ${fromDate}::date AND date < ${toDateExclusive}::date
      GROUP BY account_id, date
      UNION ALL
      SELECT account_id, 'otherAds', to_char(date, 'YYYY-MM-DD') FROM ${ozonPerfSkuStats}
      WHERE tenant_id = ${tenantId} AND ${inArray(sql`account_id`, ids)}
        AND date >= ${fromDate}::date AND date < ${toDateExclusive}::date
      GROUP BY account_id, date
      UNION ALL
      SELECT account_id, 'otherAds', to_char(date, 'YYYY-MM-DD') FROM ${ozonPerfCpoDaily}
      WHERE tenant_id = ${tenantId} AND ${inArray(sql`account_id`, ids)}
        AND date >= ${fromDate}::date AND date < ${toDateExclusive}::date
      GROUP BY account_id, date
    `),
    db.select({
      id: ozonWarehouseStocks.accountId,
      source: ozonWarehouseStocks.source,
      fetchedAt: sql<string>`to_char(max(${ozonWarehouseStocks.fetchedAt}), 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`,
    }).from(ozonWarehouseStocks).where(and(
      eq(ozonWarehouseStocks.tenantId, tenantId), inArray(ozonWarehouseStocks.accountId, ids),
    )).groupBy(ozonWarehouseStocks.accountId, ozonWarehouseStocks.source),
    monthCoverage(tenantId, ids, now),
  ]);
  const observed = Array.from(presence);
  const accounts = stores.map((store, i) => {
    const { id, status, perfConnected, perfStatus, latestJob } = store;
    const lastSyncStatus = latestJob?.status ?? store.lastSyncStatus;
    const enabledStages = OZON_FULL_STAGES.filter((stage) =>
      (perfConnected || !stage.startsWith('perf')) && (store.settings[stage] ?? DEFAULT_OZON_SYNC_SETTINGS[stage]));
    const name = store.name.trim() || `Магазин ${i + 1}`;
    const lastSyncAt = store.lastSyncAt?.toISOString() ?? null;
    const perfLastSyncAt = store.perfLastSyncAt?.toISOString() ?? null;
    const sync = checkSync({
      status, lastSyncStatus, lastSyncAt, perfConnected, perfStatus, perfLastSyncAt,
      stages: store.summary?.stages ?? {}, latestJob, enabledStages,
    }, now);
    const accountRows = observed.filter((row) => row.account_id === id);
    const { accruals, expense, ads, invalidCurrency } = dailyReports(period, accountRows);
    const realization = months.get(id)!;
    const stocks = stockDates.filter((row) => row.id === id);
    const fbo = stocks.find((s) => s.source === 'FBO')?.fetchedAt ?? null;
    const fbs = stocks.find((s) => s.source === 'FBS')?.fetchedAt ?? null;
    const stockStale = !stocks.length || stocks.some((s) => isStale(s.fetchedAt, now));
    const complete = sync.sellerOk && sync.perfOk && !stockStale && realization.complete &&
      !accruals.gaps.length && !expense.gaps.length;
    return {
      id, name, status, lastSyncStatus, lastSyncAt, perfConnected, perfStatus, perfLastSyncAt,
      ...sync, accruals, ads, expense, invalidCurrency, realization, fbo, fbs, stockStale, complete,
    };
  });
  return { ok: true as const, accounts, period, checkedAt: now.toISOString() };
}

export type OzonDataHealthResponse = Awaited<ReturnType<typeof dataHealth>>;
