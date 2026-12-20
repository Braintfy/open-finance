// PURPOSE: Keep undated Ozon campaign credits separate from SKU spend. Only daily exports can date a credit.
import { and, eq, gte, lte, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { ozonPerfExpenseDaily as daily } from '@/lib/db/schema/marketplaces';
import { OzonPerfDeadlineError, type OzonPerformanceClient } from '../performance/client';
import { matchingReport } from '../performance/report-history';
import { submitStatisticsReport } from '../performance/endpoints';
import { correctionKey, skuPlan, type CampaignCorrection, type DailyExpense } from './perf-report-plan';
import type { StageContext } from './types';
import type { PerfPeriod } from './perf-period';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Review = Map<string, CampaignCorrection | null>;
type Row = { date: string; expenseKopecks?: number };
type Request = {
  ctx: StageContext;
  client: OzonPerformanceClient;
  part: PerfPeriod;
  campaignId: string;
  history: unknown;
  latest: readonly DailyExpense[];
  rows: Row[];
  adjustment: number;
  download: (client: OzonPerformanceClient, uuid: string) => Promise<string>;
  warn: (message: string) => void;
};

/** A period-wide difference can select a daily export to check. It never proves a date on its own. */
export async function confirmAdjustments({
  ctx, client, part, campaignId, history, latest, rows, adjustment, download, warn,
}: Request): Promise<Review> {
  const totals = new Map<string, { sum: number; count: number }>();
  for (const r of rows) {
    if (!Number.isSafeInteger(r.expenseKopecks)) throw new Error('Invalid campaign amount');
    const t = totals.get(r.date) ?? { sum: 0, count: 0 };
    t.sum += r.expenseKopecks!;
    t.count++;
    totals.set(r.date, t);
  }
  const cleared: Review = new Map(Array.from(totals.keys(), (d) => [d, null]));
  if (adjustment === 0) return cleared;
  if (part.dateFrom === part.dateTo && totals.has(part.dateFrom)) {
    return new Map([[part.dateFrom, { kopecks: adjustment, skuSum: totals.get(part.dateFrom)!.sum }]]);
  }

  const stored = await db.select({
    date: daily.date, amount: daily.totalSpentKopecks, raw: daily.raw,
  }).from(daily).where(and(
    eq(daily.tenantId, ctx.tenantId), eq(daily.accountId, ctx.accountId), eq(daily.campaignId, campaignId),
    gte(daily.date, part.dateFrom), lte(daily.date, part.dateTo),
  ));
  const charges = new Map(stored.map((r) => [r.date, r.amount]));
  for (const r of latest) if (r.campaignId === campaignId) charges.set(r.date, r.totalSpentKopecks);
  let matched = 0;
  for (const row of stored) {
    const proof = row.raw?.skuCorrection as Partial<CampaignCorrection> | undefined;
    if (!proof || !Number.isSafeInteger(proof.kopecks) || !Number.isSafeInteger(proof.skuSum) ||
        !totals.has(row.date) || totals.get(row.date)!.sum !== proof.skuSum || charges.get(row.date) !== row.amount) continue;
    cleared.set(row.date, { kopecks: proof.kopecks!, skuSum: proof.skuSum! });
    matched += proof.kopecks!;
  }
  if (matched === adjustment) return cleared;
  const delta = adjustment - matched;
  const candidates = [...totals].filter(([date, t]) => charges.has(date) && !cleared.get(date) &&
    Math.abs(charges.get(date)! - t.sum - delta) <= Math.ceil(t.count / 2) + 1);
  // Bound extra export requests to one candidate per period. Multiple plausible days stay unallocated.
  if (candidates.length === 1) {
    const [date, t] = candidates[0];
    try {
      const one = { dateFrom: date, dateTo: date, windowDays: 1 };
      const id = matchingReport(history, { ...one, kind: 'sku', campaignId }) ??
        await submitStatisticsReport(client, { ...one, campaigns: [campaignId] });
      const parsed: number[] = [];
      const detail = skuPlan(await download(client, id), one, campaignId, (n) => parsed.push(n));
      if (parsed[0] === delta && detail.length === t.count &&
          detail.reduce((sum, r) => sum + r.expenseKopecks, 0) === t.sum) {
        cleared.set(date, { kopecks: delta, skuSum: t.sum });
        return cleared;
      }
    } catch (error) {
      if (error instanceof OzonPerfDeadlineError) throw error;
      // Keep validated SKU rows even if a separate one-day export is unavailable.
    }
  }
  warn('В отчёте есть корректировка без даты. В расходе магазина она уже учтена. Распределение по товарам не менялось.');
  return new Map(Array.from(cleared.keys(), (d) => [d, null]));
}

/** Store the proof on the existing campaign-day, not on any product. Never mutate its paid amount. */
export async function saveCorrections(
  tx: Tx, ctx: StageContext, campaignId: string, days: readonly string[], reviews: Review,
) {
  const keep = new Set(days);
  const remove = days.filter((date) => reviews.has(date) && !reviews.get(date));
  const existing = and(eq(daily.tenantId, ctx.tenantId), eq(daily.accountId, ctx.accountId), eq(daily.campaignId, campaignId));
  if (remove.length) {
    await tx.update(daily).set({ raw: sql`${daily.raw} - 'skuCorrection'` })
      .where(and(existing, sql`${daily.raw} ? 'skuCorrection' AND ${daily.date} IN ${remove}`));
  }
  for (const [date, proof] of reviews) {
    if (!proof || !keep.has(date)) continue;
    await tx.update(daily).set({ raw: sql`jsonb_set(${daily.raw}, '{skuCorrection}', ${JSON.stringify(proof)}::jsonb)` })
      .where(and(existing, eq(daily.date, date)));
  }
}

export function rememberCorrections(ctx: StageContext, campaignId: string, confirmed: Review) {
  if (!ctx.perfSnapshot) return;
  const target = ctx.perfSnapshot.corrections ??= new Map();
  for (const [date, proof] of confirmed) target.set(correctionKey(ctx, campaignId, date), proof);
}
