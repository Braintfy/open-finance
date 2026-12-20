// PURPOSE: Единая агрегация рекламных расходов Ozon для KPI / timeseries /
// analytics / block queries. Один источник правды для adsRub и adsSource.

import { sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import {
  ozonTransactions,
  ozonPerfCampaigns,
  ozonPerfCpoDaily,
} from '@/lib/db/schema/marketplaces';
import { analyticsAccountIds, performanceExpenseRows, performanceSkuRows } from './analytics-scope';
import { summarizePerformance, type PerfSpendRow } from './perf-expense';
import type { OzonQueryPeriod } from '@/lib/marketplaces/ozon/query-period';

export type OzonAdsSource =
  | 'expense'
  | 'performance'
  | 'transactions-heuristic'
  | 'none';

export type OzonAdsBreakdown = {
  expenseRub: number;
  comparableCpcRub: number;
  comparableCpoRub: number;
  splitGapRub: number | null;
  absoluteSplitGapRub: number | null;
  splitGapDays: number;
  missingCpcDays: number;
  corrections: Array<{ date: string; kopecks: number }>;
  correctionRub: number;
  residualRub: number | null;
  absoluteResidualRub: number | null;
  cpcRub: number;
  cpoRub: number;
  moneyRub: number;
  bonusRub: number;
};

export type OzonAdsTotals = {
  adsRub: number;
  coveredDates: string[];
  perAccountCpo: Map<string, number>;
  adsSource: OzonAdsSource;
  breakdown: OzonAdsBreakdown;
  byDay: Array<{ date: string; adsRub: number }>;
  /** Расход по advObjectType из expense_daily (informational). */
  expenseByAdvType: Array<{ advObjectType: string | null; adsRub: number }>;
  /**
   * |expense - (cpc+cpo)| / expense * 100 для дней и аккаунтов с отчётом expense.
   * >5% → показываем reconciliation warning в UI.
   */
  reconciliationGapPct: number | null;
};

const ADS_FILTER_SQL = sql`(
  lower(operation_type) LIKE '%promot%'
  OR lower(operation_type) LIKE '%advertis%'
  OR lower(operation_type) LIKE '%marketing%'
)`;

type DayRow = { day: string; v: string | number };

function rows<T>(result: unknown): T[] {
  return Array.isArray(result)
    ? (result as T[])
    : (((result as unknown) as { rows: T[] }).rows ?? []);
}

/**
 * Агрегирует рекламный расход за MSC-период.
 * По аккаунту и дню: expense_daily (включая ноль) → CPC+CPO. Без данных — транзакции.
 */
export async function getOzonAdsTotals(args: {
  tenantId: string;
  accountId: string | null;
  fromDate: string;
  toDateExclusive: string;
}, tx: Pick<typeof db, 'execute'> = db): Promise<OzonAdsTotals> {
  const { tenantId, accountId, fromDate, toDateExclusive } = args;
  const eligible = analyticsAccountIds(tenantId, accountId);

  // Для старых строк expense тип часто есть только в справочнике.
  // UNIQUE(account_id, campaign_id) гарантирует максимум одно совпадение.
  // Тип из самого отчёта приоритетнее. Синтетические ID не сопоставляем.
  const within = sql`s.tenant_id = ${tenantId} AND s.account_id IN (${eligible})
      AND s.date >= ${fromDate}::date AND s.date < ${toDateExclusive}::date`;
  type Detail = PerfSpendRow & { correction: string | number; missing: boolean; mixed: boolean };
  const performance = await tx.execute<Detail>(sql`
    WITH stats AS (
      SELECT ps.account_id, ps.date, ps.campaign_id, SUM(ps.expense_kopecks)::bigint AS direct
      FROM ${performanceSkuRows(within)} ps GROUP BY 1, 2, 3
    )
    SELECT ex.account_id AS "accountId", to_char(ex.date, 'YYYY-MM-DD') AS date,
           'expense' AS source,
           COALESCE(NULLIF(btrim(ex.adv_object_type), ''), c.adv_object_type) AS "advObjectType",
           SUM(ex.total_spent_kopecks)::bigint AS kopecks,
           SUM(ex.money_spent_kopecks)::bigint AS money,
           SUM(ex.bonus_spent_kopecks)::bigint AS bonus,
           SUM(CASE WHEN ex.raw#>>'{skuCorrection,skuSum}' = stats.direct::text
                     AND ex.raw#>>'{skuCorrection,kopecks}' ~ '^-?[0-9]{1,15}$'
             THEN (ex.raw#>>'{skuCorrection,kopecks}')::bigint ELSE 0 END)::bigint AS correction,
           bool_or(COALESCE(NULLIF(btrim(ex.adv_object_type), ''), c.adv_object_type) = 'SKU'
             AND ex.total_spent_kopecks > 0 AND stats.direct IS NULL) AS missing,
           bool_or(ex.has_summary AND ex.has_detail) AS mixed
    FROM ${performanceExpenseRows(within)} ex
    LEFT JOIN stats ON stats.account_id = ex.account_id AND stats.date = ex.date AND stats.campaign_id = ex.campaign_id
    LEFT JOIN ${ozonPerfCampaigns} c
      ON c.tenant_id = ex.tenant_id
     AND c.account_id = ex.account_id
     AND c.campaign_id = ex.campaign_id
     AND ex.campaign_id <> '' AND NOT starts_with(ex.campaign_id, '__store__:')
    GROUP BY 1, 2, 4
    UNION ALL
    SELECT ps.account_id, to_char(ps.date, 'YYYY-MM-DD'), 'cpc', NULL,
           SUM(ps.direct)::bigint, 0, 0, 0, false, false
    FROM stats ps
    GROUP BY ps.account_id, ps.date
    UNION ALL
    SELECT cd.account_id, to_char(cd.date, 'YYYY-MM-DD'), 'cpo', NULL,
           cd.expense_kopecks, 0, 0, 0, false, false
    FROM ${ozonPerfCpoDaily} cd
    WHERE cd.tenant_id = ${tenantId}
      AND cd.account_id IN (${eligible})
      AND cd.date >= ${fromDate}::date
      AND cd.date < ${toDateExclusive}::date
  `);
  const perfRows = rows<Detail>(performance);
  const perf = summarizePerformance(perfRows);
  const byAccount = new Map<string, PerfSpendRow[]>();
  const seen = new Map<string, Set<string>>();
  const missing = new Set<string>();
  const byDate = new Map<string, number>();
  for (const row of perfRows) {
    if (!byAccount.has(row.accountId)) byAccount.set(row.accountId, []);
    byAccount.get(row.accountId)!.push(row);
    // A fallback can show an estimate but never certifies a missing expense day.
    if (row.source !== 'expense') continue;
    if (row.missing) missing.add(row.date);
    if (Number(row.correction)) byDate.set(row.date, (byDate.get(row.date) ?? 0) + Number(row.correction));
    if (row.mixed) continue;
    if (!seen.has(row.date)) seen.set(row.date, new Set());
    seen.get(row.date)!.add(row.accountId);
  }
  const count = accountId ? 1 : (await tx.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM (${eligible}) accounts`,
  ))[0].n;
  const coveredDates = Array.from(seen).filter(([, set]) => set.size === count).map(([day]) => day).sort();
  const perAccountCpo = new Map(Array.from(byAccount, ([id, daily]) => [id, summarizePerformance(daily).cpo]));
  const corrections = [...byDate].sort(([a], [b]) => a.localeCompare(b)).map(([date, kopecks]) => ({ date, kopecks }));
  const correction = corrections.reduce((sum, row) => sum + row.kopecks, 0);
  let adsKopecks = perf.total;
  let adsSource: OzonAdsSource = 'none';
  if (perf.hasExpense) adsSource = 'expense';
  else if (perf.byDate.length > 0) adsSource = 'performance';
  let byDay = perf.byDate.map(([date, value]) => ({ date, adsRub: value / 100 }));

  if (adsSource === 'none') {
    const txResult = await tx.execute<DayRow>(sql`
      SELECT to_char(date_trunc('day', tx.operation_date + interval '3 hours'), 'YYYY-MM-DD') AS day,
             -SUM(tx.amount_kopecks)::bigint AS v
      FROM ${ozonTransactions} tx
      WHERE tx.tenant_id = ${tenantId}
        AND tx.account_id IN (${eligible})
        AND tx.operation_date >= ${fromDate}::timestamp - interval '3 hours'
        AND tx.operation_date < ${toDateExclusive}::timestamp - interval '3 hours'
        AND ${ADS_FILTER_SQL}
      GROUP BY 1
      ORDER BY 1
    `);
    const txDays = rows<DayRow>(txResult);
    adsKopecks = txDays.reduce((sum, day) => sum + Number(day.v), 0);
    if (txDays.length > 0) {
      adsSource = 'transactions-heuristic';
      byDay = txDays.map((r) => ({ date: r.day, adsRub: Number(r.v) / 100 }));
    }
  }

  return {
    adsRub: adsKopecks / 100,
    coveredDates,
    perAccountCpo,
    adsSource,
    breakdown: {
      expenseRub: perf.expense / 100,
      comparableCpcRub: perf.comparableCpc / 100,
      comparableCpoRub: perf.comparableCpo / 100,
      splitGapRub: perf.splitGap === null ? null : perf.splitGap / 100,
      absoluteSplitGapRub: perf.absoluteSplitGap === null ? null : perf.absoluteSplitGap / 100,
      splitGapDays: perf.splitGapDays,
      missingCpcDays: Math.max(missing.size, perf.missingCpcDays),
      corrections,
      correctionRub: correction / 100,
      absoluteResidualRub: perf.absoluteResidual === null ? null : perf.absoluteResidual / 100,
      residualRub: perf.splitGap === null ? null : (perf.splitGap + correction) / 100,
      cpcRub: perf.cpc / 100,
      cpoRub: perf.cpo / 100,
      moneyRub: perf.money / 100,
      bonusRub: perf.bonus / 100,
    },
    byDay,
    expenseByAdvType: perf.byType.map(([advObjectType, v]) => ({ advObjectType, adsRub: v / 100 })),
    reconciliationGapPct: missing.size ? null : perf.reconciliationGapPct,
  };
}

/** Удобная обёртка для OzonQueryPeriod. */
export async function getOzonAdsTotalsForPeriod(
  tenantId: string,
  accountId: string | null,
  period: OzonQueryPeriod,
): Promise<OzonAdsTotals> {
  return getOzonAdsTotals({
    tenantId,
    accountId,
    fromDate: period.fromDate,
    toDateExclusive: period.toDateExclusive,
  });
}

export { ADS_FILTER_SQL };
