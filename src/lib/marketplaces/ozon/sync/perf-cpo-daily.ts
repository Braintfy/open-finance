// PURPOSE: Persist a verified combined CPO amount per account-day without adding overlapping reports.
import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { guardSyncWrite } from './job-scope';
import { ozonPerfCpoDaily as daily } from '@/lib/db/schema/marketplaces';
import { isPerfAccessError, PerformanceReportError, submitCpoDailyReport } from '../performance/endpoints';
import {
  collectReports, cpoPlan, cpoReportPlan, expenseEvidence, type DailyCpoReport,
} from './perf-report-plan';
import { eligibleCampaigns, incompleteExpenseDays, readExpense, reportCsv, runPerfStage } from './perf-report-stage';
import type { StageContext, StageResult } from './types';

export function syncPerfCpoDailyStage(ctx: StageContext): Promise<StageResult> {
  return runPerfStage(ctx, async (stage) => {
    const { campaigns, client, scope, span, fail, warn, committed } = stage;
    if (!campaigns.length) {
      warn('Для сверки оплаты за заказ сначала синхронизируйте список рекламных кампаний Ozon.');
      return;
    }
    const expenses = await readExpense(stage);
    const evidence = expenseEvidence(stage.perfSnapshot, scope, span);
    const active = await eligibleCampaigns(stage, 'cpo', expenses);
    const hasAll = active.some((c) => c.advObjectType === 'ALL_SKU_PROMO') ||
      expenses.some((row) => row.advObjectType === 'ALL_SKU_PROMO' && row.totalSpentKopecks !== 0);
    const hasSearch = active.some((c) => c.advObjectType === 'SEARCH_PROMO');
    let reports: DailyCpoReport[] = [];
    if (hasAll) {
      // Even an interrupted or denied request must leave enough evidence for the later expense stage.
      if (evidence) evidence.allSkuReport = [];
      try {
        reports = await collectReports(span, async (part) => {
          if (ctx.deadlineAt && Date.now() >= ctx.deadlineAt) throw new PerformanceReportError();
          const uuid = await submitCpoDailyReport(client, part);
          return cpoReportPlan(await reportCsv(client, uuid, ctx.deadlineAt), part);
        });
        if (evidence) evidence.allSkuReport = reports;
      } catch (cause) {
        if (isPerfAccessError(cause)) throw cause;
        // Preserve paid ALL_SKU days without matching evidence. Other campaign types can still refresh.
        fail(cause);
        warn('Отчёт по всем товарам недоступен. Продажи и заказы сохранены без изменений.');
      }
    }
    if (hasAll && !reports.length) warn('За выбранный период нет строк отчёта о продвижении всех товаров.');
    const count = await db.transaction(async (tx) => {
      await guardSyncWrite(tx, ctx);
      const { partial } = await incompleteExpenseDays(tx, stage, expenses, hasAll ? reports : undefined);
      if (partial.size) {
        fail(new PerformanceReportError());
        warn('Расходы за часть дней не подтверждены детализацией или отчётом об оплате за заказ. Эти дни не изменены.');
      }
      const rows = cpoPlan(reports, expenses, partial);
      for (const { date, ...values } of rows) {
        await tx.insert(daily).values({ ...scope, date, ...values }).onConflictDoUpdate({
          target: [daily.accountId, daily.date],
          setWhere: and(eq(daily.tenantId, scope.tenantId), eq(daily.accountId, scope.accountId)),
          set: { ...values, updatedAt: new Date() },
        });
      }
      return rows.length;
    });
    if (hasSearch && !expenses.some((r) => r.advObjectType === 'SEARCH_PROMO')) {
      warn('В отчёте расхода нет данных о продвижении выбранных товаров.');
    }
    if (!count) warn('Нет подтверждённых данных по оплате за заказ за выбранный период.');
    committed(count);
  });
}
