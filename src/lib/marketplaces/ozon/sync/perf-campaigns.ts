// PURPOSE: Refresh validated Ozon campaign metadata without losing omitted fields or historical campaigns.
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { guardSyncWrite } from './job-scope';
import { ozonPerfCampaigns as campaigns } from '@/lib/db/schema/marketplaces';
import { campaignBudgetKopecks, campaignDate, campaignPaymentType, listCampaigns } from '../performance/endpoints';
import { safePerfError } from './perf-report-plan';
import { runStageWithTiming, type StageContext, type StageResult } from './types';

export async function syncPerfCampaignsStage(ctx: StageContext): Promise<StageResult> {
  return runStageWithTiming(async () => {
    if (!ctx.perfClient) {
      return { itemsProcessed: 0, ok: false, error: 'Ozon Performance не подключён.' };
    }
    try {
      const input = await listCampaigns(ctx.perfClient);
      if (!input.length) {
        return { itemsProcessed: 0, warnings: ['Ozon вернул пустой список кампаний. Сохранённые кампании не изменены.'] };
      }
      const now = new Date();
      const rows = input.map((c) => ({
        tenantId: ctx.tenantId,
        accountId: ctx.accountId,
        campaignId: c.id,
        title: c.title?.trim() || null,
        state: c.state?.trim() || null,
        advObjectType: c.advObjectType?.trim() || null,
        paymentType: campaignPaymentType(c),
        dailyBudgetKopecks: campaignBudgetKopecks(c.dailyBudget),
        budgetKopecks: campaignBudgetKopecks(c.budget),
        startDate: campaignDate(c.fromDate) ?? null,
        endDate: campaignDate(c.toDate) ?? null,
        raw: c,
        syncedAt: now,
      }));
      await db.transaction(async (tx) => {
        await guardSyncWrite(tx, ctx);
        for (let start = 0; start < rows.length; start += 500) {
          await tx.insert(campaigns).values(rows.slice(start, start + 500)).onConflictDoUpdate({
            target: [campaigns.accountId, campaigns.campaignId],
            setWhere: and(eq(campaigns.tenantId, ctx.tenantId), eq(campaigns.accountId, ctx.accountId)),
            set: {
              title: sql`coalesce(EXCLUDED.title, ${campaigns.title})`,
              state: sql`coalesce(EXCLUDED.state, ${campaigns.state})`,
              advObjectType: sql`coalesce(EXCLUDED.adv_object_type, ${campaigns.advObjectType})`,
              paymentType: sql`CASE WHEN EXCLUDED.raw ?| array['paymentType','PaymentType'] THEN EXCLUDED.payment_type ELSE ${campaigns.paymentType} END`,
              dailyBudgetKopecks: sql`CASE WHEN EXCLUDED.raw ? 'dailyBudget' THEN EXCLUDED.daily_budget_kopecks ELSE ${campaigns.dailyBudgetKopecks} END`,
              budgetKopecks: sql`CASE WHEN EXCLUDED.raw ? 'budget' THEN EXCLUDED.budget_kopecks ELSE ${campaigns.budgetKopecks} END`,
              startDate: sql`CASE WHEN EXCLUDED.raw ? 'fromDate' THEN EXCLUDED.start_date ELSE ${campaigns.startDate} END`,
              endDate: sql`CASE WHEN EXCLUDED.raw ? 'toDate' THEN EXCLUDED.end_date ELSE ${campaigns.endDate} END`,
              raw: sql`${campaigns.raw} || EXCLUDED.raw`,
              syncedAt: now,
              updatedAt: now,
            },
          });
        }
      });
      ctx.onProgress?.(rows.length, rows.length);
      return { itemsProcessed: rows.length, itemsTotal: rows.length };
    } catch (cause) {
      return { ok: false, itemsProcessed: 0, error: safePerfError(cause) };
    }
  });
}
