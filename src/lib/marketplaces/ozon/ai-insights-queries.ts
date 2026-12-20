// PURPOSE: Restrict Ozon AI reports to the active tenant, user, block and shop.
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { marketplaceAccounts } from '@/lib/db/schema/marketplaces';
import { ozonAiInsightReports as reports } from '@/lib/db/schema/ozon-ai-insights';
import {
  OZON_AI_INSIGHTS_MAX_REPORTS,
  type Insight,
} from '@/lib/blocks/catalog/unit-ozon-ai-insights-types';

type Scope = { tenantId: string; userId: string; blockId: string; accountId: string };
type Oldest = { id: string; createdAt: Date; periodKey: string | null };
export type SaveReportResult =
  | { ok: true; id: string }
  | { ok: false; needsOverwrite: true; oldest: Oldest }
  | { ok: false; needsOverwrite: false };

function inBlock(scope: Scope) {
  return and(
    eq(reports.tenantId, scope.tenantId),
    eq(reports.userId, scope.userId),
    eq(reports.blockId, scope.blockId),
  );
}

function inShop(scope: Scope) {
  return and(inBlock(scope), eq(reports.accountId, scope.accountId));
}

export async function hasOzonAccount(tenantId: string, accountId: string): Promise<boolean> {
  const [shop] = await db.select({ id: marketplaceAccounts.id }).from(marketplaceAccounts).where(and(
    eq(marketplaceAccounts.tenantId, tenantId),
    eq(marketplaceAccounts.id, accountId),
    eq(marketplaceAccounts.marketplace, 'ozon'),
  )).limit(1);
  return !!shop;
}

export async function listReports(scope: Scope) {
  return db.select({
    id: reports.id, createdAt: reports.createdAt, periodKey: reports.periodKey,
    model: reports.model, summary: reports.summary, insights: reports.insights,
  }).from(reports)
    .where(inShop(scope))
    .orderBy(desc(reports.createdAt), desc(reports.id))
    .limit(OZON_AI_INSIGHTS_MAX_REPORTS);
}

export async function saveReport(args: Scope & {
  periodKey: string;
  model: string | null;
  summary: string;
  insights: Insight[];
  overwriteId?: string;
}): Promise<SaveReportResult> {
  return db.transaction(async (tx): Promise<SaveReportResult> => {
    // Serialize the cap across all shops using this block, including concurrent first saves.
    const lock = ['ozon-ai', args.tenantId, args.userId, args.blockId].join(':');
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lock}))`);
    const existing = await tx.select({ id: reports.id }).from(reports)
      .where(inBlock(args)).limit(OZON_AI_INSIGHTS_MAX_REPORTS);
    if (existing.length >= OZON_AI_INSIGHTS_MAX_REPORTS) {
      const [oldest] = await tx.select({
        id: reports.id, createdAt: reports.createdAt, periodKey: reports.periodKey,
      }).from(reports).where(inShop(args))
        .orderBy(asc(reports.createdAt), asc(reports.id)).limit(1).for('update');
      if (!oldest) return { ok: false, needsOverwrite: false };
      // A stale confirmation cannot silently overwrite another report or a different shop.
      if (args.overwriteId !== oldest.id) return { ok: false, needsOverwrite: true, oldest };
      await tx.delete(reports).where(and(inShop(args), eq(reports.id, oldest.id)));
    }
    const [report] = await tx.insert(reports).values({
      tenantId: args.tenantId,
      userId: args.userId,
      blockId: args.blockId,
      accountId: args.accountId,
      periodKey: args.periodKey,
      model: args.model,
      summary: args.summary,
      insights: args.insights,
    }).returning({ id: reports.id });
    return { ok: true, id: report.id };
  });
}

export async function deleteReport(args: Scope & { reportId: string }): Promise<boolean> {
  const result = await db.delete(reports)
    .where(and(inShop(args), eq(reports.id, args.reportId)))
    .returning({ id: reports.id });
  return result.length === 1;
}
