// PURPOSE: One server query contract for KPI, comparisons, chart and linked metrics.
import { db } from '@/lib/db/client';
import { getOzonSales, type SalesRange } from '@/lib/metrics/ozon-sales-query';
import { getOzonAdsTotals } from './ads-totals';
import { chartPoints, periodMeasures, type Granularity } from './analytics-summary';

export async function getAggregateForRange(range: SalesRange, granularity?: Granularity) {
  const [sales, ads] = await db.transaction((tx) =>
    Promise.all([getOzonSales(range, tx), getOzonAdsTotals(range, tx)]),
  { isolationLevel: 'repeatable read', accessMode: 'read only' });
  return {
    ...periodMeasures(range, sales, ads),
    byDay: granularity ? chartPoints(range, sales, ads, granularity) : [],
    adsSource: ads.adsSource,
    adsBreakdown: ads.breakdown,
    reconciliationGapPct: ads.reconciliationGapPct,
  };
}
export type OzonRangeTotals = Awaited<ReturnType<typeof getAggregateForRange>>;
