// PURPOSE: Keep account spend, bonuses and prepayments scoped to verified campaign-days.
import { and, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { guardSyncWrite } from './job-scope';
import { correctionKey } from './perf-report-plan';
import { ozonPerfExpenseDaily as daily } from '@/lib/db/schema/marketplaces';
import { PerformanceReportError } from '../performance/endpoints';
import { incompleteExpenseDays, readExpense, runPerfStage } from './perf-report-stage';
import type { StageContext, StageResult } from './types';

export function syncPerfExpenseDailyStage(ctx: StageContext): Promise<StageResult> {
  return runPerfStage(ctx, async (stage) => {
    const { scope, span, warn, fail, committed } = stage;
    const rows = await readExpense(stage);
    if (!rows.length) warn('В отчёте Ozon нет строк расхода за выбранный период.');
    const count = await db.transaction(async (tx) => {
      await guardSyncWrite(tx, ctx);
      const { partial, legacyIds } = await incompleteExpenseDays(tx, stage, rows);
      if (partial.size) {
        fail(new PerformanceReportError());
        warn('В отчёте расхода нет части данных. Неполные дни сохранены без изменений.');
      }
      const valid = rows.filter((r) => !partial.has(r.date));
      for (let start = 0; start < valid.length; start += 500) {
        const batch = valid.slice(start, start + 500).map((r) => {
          const proof = ctx.perfSnapshot?.corrections?.get(correctionKey(scope, r.campaignId, r.date));
          return { ...scope, ...r, raw: proof ? { ...r.raw, skuCorrection: proof } : r.raw };
        });
        await tx.insert(daily).values(batch).onConflictDoUpdate({
          target: [daily.accountId, daily.date, daily.campaignId],
          setWhere: and(eq(daily.tenantId, scope.tenantId), eq(daily.accountId, scope.accountId)),
          set: {
            advObjectType: sql`coalesce(EXCLUDED.adv_object_type, ${daily.advObjectType})`,
            moneySpentKopecks: sql`EXCLUDED.money_spent_kopecks`,
            bonusSpentKopecks: sql`EXCLUDED.bonus_spent_kopecks`,
            totalSpentKopecks: sql`EXCLUDED.total_spent_kopecks`,
            raw: sql`case when ${daily.totalSpentKopecks} = EXCLUDED.total_spent_kopecks
              and ${daily.raw} ? 'skuCorrection' and not (EXCLUDED.raw ? 'skuCorrection')
              then EXCLUDED.raw || jsonb_build_object('skuCorrection', ${daily.raw}->'skuCorrection')
              else EXCLUDED.raw end`,
            updatedAt: new Date(),
          },
        });
      }
      // Only the exact, locked legacy rows corroborated by the new campaign detail are retired.
      // A failed insert or a changed legacy row rolls back the entire transaction.
      for (let start = 0; start < legacyIds.length; start += 500) {
        const ids = legacyIds.slice(start, start + 500);
        const retired = await tx.delete(daily).where(and(
          eq(daily.tenantId, scope.tenantId), eq(daily.accountId, scope.accountId),
          gte(daily.date, span.dateFrom), lte(daily.date, span.dateTo),
          inArray(daily.id, ids), sql`starts_with(${daily.campaignId}, '__store__:')`,
        )).returning({ id: daily.id });
        if (retired.length !== ids.length) throw new PerformanceReportError();
      }
      return valid.length;
    });
    committed(count);
  });
}
