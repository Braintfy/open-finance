// PURPOSE: Import verified daily Ozon SEARCH_PHRASES rows for eligible CPC campaigns.
import { ozonPerfPhrases as phrases } from '@/lib/db/schema/marketplaces';
import { submitPhrasesReport } from '../performance/endpoints';
import { phrasePlan } from './perf-report-plan';
import { runCampaignReport } from './perf-report-stage';
import type { StageContext, StageResult } from './types';

type PhraseKey = { date: string; sku: string | null; phrase: string };

export function syncPerfPhrasesStage(ctx: StageContext): Promise<StageResult> {
  return runCampaignReport<PhraseKey, ReturnType<typeof phrasePlan>[number]>(ctx, {
    kind: 'phrases',
    submit: (client, { dateFrom, dateTo }, campaignId) => submitPhrasesReport(client, {
      dateFrom, dateTo, campaignId,
    }),
    parse: phrasePlan,
    previous: (tx, where) => tx.select({
      date: phrases.date, sku: phrases.sku, phrase: phrases.phrase,
    }).from(phrases).where(where),
    key: (r) => r.sku + ':' + r.phrase,
    insert: (tx, rows) => tx.insert(phrases).values(rows),
  });
}
