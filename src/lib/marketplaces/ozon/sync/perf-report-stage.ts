// PURPOSE: Share bounded Performance downloads, scoped transactions and safe stage reporting.
import { and, eq, gte, inArray, lte, ne, type SQL } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { guardSyncWrite } from './job-scope';
import { confirmAdjustments, rememberCorrections, saveCorrections } from './perf-corrections';
import {
  ozonPerfCampaigns, ozonPerfCpoDaily, ozonPerfExpenseDaily, ozonPerfPhrases, ozonPerfSkuStats,
} from '@/lib/db/schema/marketplaces';
import { invalidateOzonAnalyticsCache } from '../analytics-cache';
import { matchingReport, recentReports } from '../performance/report-history';
import type { OzonPerformanceClient } from '../performance/client';
import {
  downloadReport, getExpenseDaily, isPerfAccessError, PerformanceReportError, waitForReport,
} from '../performance/endpoints';
import type { PerfPeriod } from './perf-period';
import {
  campaignEligible, collectReports, expenseEvidence, expensePlan, expenseSnapshot, incompleteDays, incompleteExpenses,
  legacyExpense,
  perfWindow, safePerfError, type DailyCpoReport, type DailyExpense, type CampaignCorrection,
} from './perf-report-plan';
import { runStageWithTiming, type StageContext } from './types';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Scope = Pick<StageContext, 'tenantId' | 'accountId'>;

async function campaignsFor(scope: Scope) {
  const c = ozonPerfCampaigns;
  return db.select({
    campaignId: c.campaignId, state: c.state, advObjectType: c.advObjectType,
    startDate: c.startDate, endDate: c.endDate, paymentType: c.paymentType, raw: c.raw,
  }).from(c).where(and(eq(c.tenantId, scope.tenantId), eq(c.accountId, scope.accountId)));
}

type Stage = {
  scope: Scope;
  client: OzonPerformanceClient;
  campaigns: Awaited<ReturnType<typeof campaignsFor>>;
  span: PerfPeriod;
  perfSnapshot: StageContext['perfSnapshot'];
  warn: (message: string) => void;
  fail: (error: unknown) => void;
  committed: (count: number) => void;
};

/** Actual campaign spend takes precedence over stale scheduling metadata. */
export async function eligibleCampaigns(
  { scope, campaigns, span }: Stage, kind: 'sku' | 'phrases' | 'cpo', fresh: readonly DailyExpense[] = [],
) {
  const eligible = campaigns.filter((c) => campaignEligible(c, kind, span));
  const observedOnly = campaigns.filter((c) => campaignEligible(c, kind, span, true) && !campaignEligible(c, kind, span));
  if (!observedOnly.length) return eligible;
  const e = ozonPerfExpenseDaily;
  const paid = await db.selectDistinct({ campaignId: e.campaignId }).from(e).where(and(
    eq(e.tenantId, scope.tenantId), eq(e.accountId, scope.accountId),
    gte(e.date, span.dateFrom), lte(e.date, span.dateTo), ne(e.totalSpentKopecks, 0),
  ));
  const ids = new Set(paid.map((r) => r.campaignId));
  for (const row of fresh) if (row.totalSpentKopecks !== 0) ids.add(row.campaignId);
  return eligible.concat(observedOnly.filter((c) => ids.has(c.campaignId)));
}

export function runPerfStage(ctx: StageContext, run: (stage: Stage) => Promise<void>) {
  return runStageWithTiming(async () => {
    if (!ctx.perfClient) return { ok: false, itemsProcessed: 0, error: 'Ozon Performance не подключён.' };
    const scope = { tenantId: ctx.tenantId, accountId: ctx.accountId };
    let itemsProcessed = 0;
    let error: string | undefined;
    const warnings = new Set<string>();
    const fail = (cause: unknown) => { error ??= safePerfError(cause); };
    try {
      const span = perfWindow(ctx, ctx.jobStartedAt);
      const campaigns = await campaignsFor(scope);
      await run({
        scope, campaigns, span, client: ctx.perfClient, perfSnapshot: ctx.perfSnapshot, fail,
        warn(message) { if (warnings.size < 8) warnings.add(message); },
        committed(count) {
          itemsProcessed += count;
          if (count > 0) ctx.onProgress?.(itemsProcessed);
        },
      });
    } catch (cause) {
      fail(cause);
    }
    if (itemsProcessed > 0) {
      try {
        await invalidateOzonAnalyticsCache(scope.tenantId, scope.accountId);
      } catch {
        warnings.add('Не удалось обновить кэш аналитики.');
      }
    }
    return { ok: !error, error, itemsProcessed, itemsTotal: itemsProcessed, warnings: [...warnings] };
  });
}

export async function reportCsv(client: OzonPerformanceClient, uuid: string, deadlineAt?: number) {
  // Even a small SEARCH_PHRASES report may take more than four minutes to generate.
  const path = await waitForReport(client, uuid, { maxAttempts: 60, intervalMs: 10_000, deadlineAt });
  return downloadReport(client, path, uuid);
}

type CampaignRow = { date: string; campaignId: string; sku: string };
type CampaignReport<T extends CampaignRow, K extends { date: string }> = {
  kind: 'sku' | 'phrases';
  submit: (client: OzonPerformanceClient, part: PerfPeriod, campaignId: string) => Promise<string>;
  parse: (text: string, part: PerfPeriod, campaignId: string, onAdjustment: (kopecks: number) => void) => T[];
  previous: (tx: Tx, where: SQL) => Promise<K[]>;
  key: (row: K) => string;
  insert: (tx: Tx, rows: (T & Scope)[]) => Promise<unknown>;
};

export function runCampaignReport<K extends { date: string }, T extends CampaignRow & K>(
  ctx: StageContext, report: CampaignReport<T, K>,
) {
  return runPerfStage(ctx, async (stage) => {
    const { client, scope, campaigns, span, committed, warn, fail } = stage;
    if (!campaigns.length) {
      warn('Сначала синхронизируйте список рекламных кампаний Ozon.');
      return;
    }
    const evidence = expenseEvidence(stage.perfSnapshot, scope, span);
    // A failed expense download is reported by its own stage. Do not suppress an independent CPC refresh.
    const latest = await evidence?.pending.catch(() => []) ?? [];
    const eligible = await eligibleCampaigns(stage, report.kind, latest);
    const paidDays = new Map<string, { date: string }[]>();
    if (report.kind === 'sku') {
      for (const row of latest) {
        if (row.totalSpentKopecks === 0) continue;
        if (!paidDays.has(row.campaignId)) paidDays.set(row.campaignId, []);
        paidDays.get(row.campaignId)!.push({ date: row.date });
      }
    }
    if (!eligible.length) {
      warn(report.kind === 'sku'
        ? 'Нет товарных кампаний для отчёта по SKU.'
        : 'Для поисковых запросов нужна товарная кампания с оплатой за клик и размещением в топе.');
      return;
    }
    const target = report.kind === 'sku' ? ozonPerfSkuStats : ozonPerfPhrases;
    const history = await recentReports(client);
    for (const { campaignId } of eligible) {
      if (ctx.deadlineAt && Date.now() >= ctx.deadlineAt) {
        fail(new PerformanceReportError());
        warn('Для оставшихся кампаний требуется продолжить загрузку.');
        break;
      }
      try {
        const corrections = new Map<string, CampaignCorrection | null>();
        const rows = await collectReports(span, async (part) => {
          if (ctx.deadlineAt && Date.now() >= ctx.deadlineAt) throw new PerformanceReportError();
          const uuid = matchingReport(history, { ...part, kind: report.kind, campaignId }) ??
            await report.submit(client, part, campaignId);
          let adjustment = 0;
          const parsed = report.parse(await reportCsv(client, uuid, ctx.deadlineAt), part, campaignId, (n) => { adjustment += n; });
          if (report.kind === 'sku') {
            const review = await confirmAdjustments({
              ctx, client, part, campaignId, history, latest, rows: parsed, adjustment, download: (p, id) => reportCsv(p, id, ctx.deadlineAt), warn,
            });
            for (const [day, proof] of review) corrections.set(day, proof);
          }
          return parsed;
        });
        if (!rows.length) warn('По одной или нескольким кампаниям нет строк за выбранный период.');
        const count = await db.transaction(async (tx) => {
          await guardSyncWrite(tx, ctx);
          // Serialize overlapping refreshes. The phrases table has no unique constraint.
          const c = ozonPerfCampaigns;
          const locked = await tx.select({ id: c.id }).from(c).where(and(
            eq(c.tenantId, scope.tenantId), eq(c.accountId, scope.accountId), eq(c.campaignId, campaignId),
          )).for('update');
          if (locked.length !== 1) throw new PerformanceReportError();
          const campaign = and(
            eq(target.tenantId, scope.tenantId), eq(target.accountId, scope.accountId),
            eq(target.campaignId, campaignId),
          );
          const previous = await report.previous(tx, and(
            campaign, gte(target.date, span.dateFrom), lte(target.date, span.dateTo),
          )!);
          // Search phrases cover a subset of traffic. Only the SKU report should cover paid campaign days.
          const e = ozonPerfExpenseDaily;
          const paid = report.kind === 'sku' ? await tx.select({ date: e.date }).from(e).where(and(
            eq(e.tenantId, scope.tenantId), eq(e.accountId, scope.accountId), eq(e.campaignId, campaignId),
            gte(e.date, span.dateFrom), lte(e.date, span.dateTo), ne(e.totalSpentKopecks, 0),
          )) : [];
          const partial = incompleteDays<K>(previous, rows, report.key, paid.concat(paidDays.get(campaignId) ?? []));
          if (partial.size) {
            fail(new PerformanceReportError());
            warn('В отчёте не хватает данных кампании. Неполные дни сохранены без изменений.');
          }
          const valid = rows.filter((r) => !partial.has(r.date));
          if (!valid.length) return { n: 0, days: [] as string[] };
          const days = [...new Set(valid.map((r) => r.date))];
          await tx.delete(target).where(and(campaign, inArray(target.date, days)));
          for (let start = 0; start < valid.length; start += 500) {
            await report.insert(tx, valid.slice(start, start + 500).map((r) => ({ ...scope, ...r })));
          }
          if (report.kind === 'sku') await saveCorrections(tx, ctx, campaignId, days, corrections);
          return { n: valid.length, days };
        });
        const committedDays = new Set(count.days);
        if (report.kind === 'sku') {
          rememberCorrections(ctx, campaignId, new Map([...corrections].filter(([day]) => committedDays.has(day))));
        }
        committed(count.n);
      } catch (cause) {
        fail(cause);
        warn('Не удалось обновить одну из кампаний. Её данные сохранены без изменений.');
        if (isPerfAccessError(cause)) break;
      }
    }
  });
}

export function readExpense({ client, span, campaigns, scope, perfSnapshot, warn }: Stage) {
  if (!campaigns.length) warn('Чтобы определить типы расходов, синхронизируйте список рекламных кампаний.');
  return expenseSnapshot(perfSnapshot, scope, span, () =>
    collectReports(span, async (part) => expensePlan(await getExpenseDaily(client, part), part, campaigns)));
}

export async function incompleteExpenseDays(
  tx: Tx, { scope, span, perfSnapshot }: Stage, rows: DailyExpense[], reports?: readonly DailyCpoReport[],
) {
  const evidence = expenseEvidence(perfSnapshot, scope, span);
  const t = ozonPerfExpenseDaily;
  const previous = await tx.select({
    id: t.id, date: t.date, campaignId: t.campaignId, advObjectType: t.advObjectType,
    moneySpentKopecks: t.moneySpentKopecks, bonusSpentKopecks: t.bonusSpentKopecks, totalSpentKopecks: t.totalSpentKopecks,
  }).from(t).where(and(
    eq(t.tenantId, scope.tenantId), eq(t.accountId, scope.accountId),
    gte(t.date, span.dateFrom), lte(t.date, span.dateTo),
  )).for('update');
  const s = ozonPerfSkuStats;
  const paidSku = await tx.selectDistinct({ date: s.date, campaignId: s.campaignId }).from(s).where(and(
    eq(s.tenantId, scope.tenantId), eq(s.accountId, scope.accountId),
    gte(s.date, span.dateFrom), lte(s.date, span.dateTo), ne(s.expenseKopecks, 0),
  ));
  const c = ozonPerfCpoDaily;
  const paidCpo = await tx.select({ date: c.date }).from(c).where(and(
    eq(c.tenantId, scope.tenantId), eq(c.accountId, scope.accountId),
    gte(c.date, span.dateFrom), lte(c.date, span.dateTo), ne(c.expenseKopecks, 0),
  ));
  const partial = incompleteExpenses(previous, rows, paidSku, paidCpo, reports ?? evidence?.allSkuReport);
  if (evidence) {
    // The earlier CPO stage may have refused a first-time date, leaving no persisted amount to check.
    for (const date of partial) evidence.rejected.add(date);
    for (const date of evidence.rejected) partial.add(date);
  }
  const legacyIds = previous.filter((r) => legacyExpense(r) && !partial.has(r.date)).map((r) => r.id);
  return { partial, legacyIds };
}
