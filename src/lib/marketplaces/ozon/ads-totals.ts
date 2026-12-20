// PURPOSE: Единая агрегация рекламных расходов Ozon для KPI / timeseries /
// analytics / block queries. Один источник правды для adsRub и adsSource.

import { sql, type SQL } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import {
  ozonTransactions,
  ozonPerfCampaigns,
  ozonPerfSkuStats,
  ozonPerfCpoDaily,
  ozonPerfExpenseDaily,
} from '@/lib/db/schema/marketplaces';
import { summarizePerformance, type PerfSpendRow } from './perf-expense';
import type { OzonQueryPeriod } from '@/lib/marketplaces/ozon/query-period';

export type OzonAdsSource =
  | 'expense'
  | 'performance'
  | 'transactions-heuristic'
  | 'none';

export type OzonAdsBreakdown = {
  expenseRub: number;
  cpcRub: number;
  cpoRub: number;
  moneyRub: number;
  bonusRub: number;
};

export type OzonAdsTotals = {
  adsRub: number;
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

function accountCond(column: SQL, accountId: string | null): SQL {
  return accountId ? sql`AND ${column} = ${accountId}` : sql``;
}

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
}): Promise<OzonAdsTotals> {
  const { tenantId, accountId, fromDate, toDateExclusive } = args;

  // Для старых строк expense тип часто есть только в справочнике.
  // UNIQUE(account_id, campaign_id) гарантирует максимум одно совпадение.
  // Тип из самого отчёта приоритетнее. Синтетические ID не сопоставляем.
  const performance = await db.execute<PerfSpendRow>(sql`
    SELECT ex.account_id AS "accountId", to_char(ex.date, 'YYYY-MM-DD') AS date,
           'expense' AS source,
           COALESCE(NULLIF(btrim(ex.adv_object_type), ''), c.adv_object_type) AS "advObjectType",
           SUM(ex.total_spent_kopecks)::bigint AS kopecks,
           SUM(ex.money_spent_kopecks)::bigint AS money,
           SUM(ex.bonus_spent_kopecks)::bigint AS bonus
    FROM ${ozonPerfExpenseDaily} ex
    LEFT JOIN ${ozonPerfCampaigns} c
      ON c.tenant_id = ex.tenant_id
     AND c.account_id = ex.account_id
     AND c.campaign_id = ex.campaign_id
     AND ex.campaign_id <> '' AND NOT starts_with(ex.campaign_id, '__store__:')
    WHERE ex.tenant_id = ${tenantId}
      ${accountCond(sql`ex.account_id`, accountId)}
      AND ex.date >= ${fromDate}::date
      AND ex.date < ${toDateExclusive}::date
    GROUP BY 1, 2, 4
    UNION ALL
    SELECT ps.account_id, to_char(ps.date, 'YYYY-MM-DD'), 'cpc', NULL,
           SUM(ps.expense_kopecks)::bigint, 0, 0
    FROM ${ozonPerfSkuStats} ps
    WHERE ps.tenant_id = ${tenantId}
      ${accountCond(sql`ps.account_id`, accountId)}
      AND ps.date >= ${fromDate}::date
      AND ps.date < ${toDateExclusive}::date
    GROUP BY ps.account_id, ps.date
    UNION ALL
    SELECT cd.account_id, to_char(cd.date, 'YYYY-MM-DD'), 'cpo', NULL,
           cd.expense_kopecks, 0, 0
    FROM ${ozonPerfCpoDaily} cd
    WHERE cd.tenant_id = ${tenantId}
      ${accountCond(sql`cd.account_id`, accountId)}
      AND cd.date >= ${fromDate}::date
      AND cd.date < ${toDateExclusive}::date
  `);
  const perf = summarizePerformance(rows<PerfSpendRow>(performance));
  let adsKopecks = perf.total;
  let adsSource: OzonAdsSource = 'none';
  if (perf.hasExpense) adsSource = 'expense';
  else if (perf.byDate.length > 0) adsSource = 'performance';
  let byDay = perf.byDate.map(([date, value]) => ({ date, adsRub: value / 100 }));

  if (adsSource === 'none') {
    const txResult = await db.execute<DayRow>(sql`
      SELECT to_char(date_trunc('day', tx.operation_date AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
             SUM(ABS(tx.amount_kopecks))::bigint AS v
      FROM ${ozonTransactions} tx
      WHERE tx.tenant_id = ${tenantId}
        ${accountCond(sql`tx.account_id`, accountId)}
        AND tx.operation_date >= ${fromDate}::timestamp
        AND tx.operation_date < ${toDateExclusive}::timestamp
        AND ${ADS_FILTER_SQL}
      GROUP BY 1
      ORDER BY 1
    `);
    const txDays = rows<DayRow>(txResult);
    adsKopecks = txDays.reduce((sum, day) => sum + Number(day.v), 0);
    if (adsKopecks > 0) {
      adsSource = 'transactions-heuristic';
      byDay = txDays.map((r) => ({ date: r.day, adsRub: Number(r.v) / 100 }));
    }
  }

  return {
    adsRub: adsKopecks / 100,
    adsSource,
    breakdown: {
      expenseRub: perf.expense / 100,
      cpcRub: perf.cpc / 100,
      cpoRub: perf.cpo / 100,
      moneyRub: perf.money / 100,
      bonusRub: perf.bonus / 100,
    },
    byDay,
    expenseByAdvType: perf.byType.map(([advObjectType, v]) => ({ advObjectType, adsRub: v / 100 })),
    reconciliationGapPct: perf.reconciliationGapPct,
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
