// PURPOSE: Refresh only verified SKU days of one Performance campaign at a time.
import { ozonPerfSkuStats as stats } from '@/lib/db/schema/marketplaces';
import { submitStatisticsReport } from '../performance/endpoints';
import { skuPlan } from './perf-report-plan';
import { runCampaignReport } from './perf-report-stage';
import type { StageContext, StageResult } from './types';

export function syncPerfSkuStatsStage(ctx: StageContext): Promise<StageResult> {
  return runCampaignReport<{ date: string; sku: string }, ReturnType<typeof skuPlan>[number]>(ctx, {
    kind: 'sku',
    submit: (client, { dateFrom, dateTo }, campaignId) => submitStatisticsReport(client, {
      dateFrom, dateTo, campaigns: [campaignId], groupBy: 'DATE',
    }),
    parse: skuPlan,
    previous: (tx, where) => tx.select({ date: stats.date, sku: stats.sku }).from(stats).where(where),
    key: (r) => r.sku,
    insert: (tx, rows) => tx.insert(stats).values(rows),
  });
}
