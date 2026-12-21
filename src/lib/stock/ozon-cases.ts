// PURPOSE: Recheck disputed FBS receipts against their original orders and all related financial and stock evidence.
import { and, eq, gte, sql } from 'drizzle-orm';
import { stockOzonCases as cases } from '@/lib/db/schema/stock-cases';
import { stockOzonReceipts as receipts } from '@/lib/db/schema/stock-ozon';
import { relatedOzonSales } from '@/lib/metrics/ozon-sales-query';
import { addDays } from '@/lib/metrics/period';
import { assessOzonCase, automaticallyExplained, fullyPurchased, type CaseOrder, type CaseReceipt, type OzonCaseSnapshot } from './ozon-case-plan';
import { groupSales, physicalKey, type SaleGroup } from './ozon-plan';
import type { StockShop } from './ozon-evidence';
import type { StockDb } from './queries';

export type CaseView = { initial: OzonCaseSnapshot; latest: OzonCaseSnapshot };
type Tracked = Map<string, { row: CaseReceipt; saved?: CaseView }>;
type Booking = { posting: string; sku: string; returnId: string; qty: number; day: string };
const keyOf = (r: { posting: string; sku: string }) => physicalKey(r.posting, r.sku);

/** A wider evidence download must not make unrelated historical returns new disputes. */
export async function trackedCases(ctx: StockShop, tx: StockDb, floor: string): Promise<Tracked> {
  const rows = await tx.select({
    initial: cases.initial, latest: cases.latest,
    posting: receipts.posting, sku: receipts.sku, qty: receipts.qty, returnId: receipts.returnId,
    status: receipts.status, type: receipts.type,
    day: sql<string>`(${receipts.changedAt} AT TIME ZONE 'Europe/Moscow')::date::text`,
  }).from(cases).innerJoin(receipts, and(eq(receipts.tenantId, cases.tenantId),
    eq(receipts.accountId, cases.accountId), eq(receipts.returnId, cases.returnId)))
    .where(and(eq(cases.tenantId, ctx.tenantId), eq(cases.accountId, ctx.accountId),
      gte(receipts.changedAt, new Date(floor + 'T00:00:00+03:00'))));
  return new Map(rows.map(({ initial, latest, ...row }) => [row.returnId, { row, saved: { initial, latest } }]));
}

function grouped<T extends { posting: string; sku: string }>(rows: readonly T[]) {
  const result = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (!result.has(key)) result.set(key, []);
    result.get(key)!.push(row);
  }
  return result;
}

async function loadProof(ctx: StockShop, tx: StockDb, tracked: Tracked, floor: string, today: string) {
  const { tenantId, accountId } = ctx;
  const keys = new Map<string, { posting: string; sku: string }>();
  for (const { row } of tracked.values()) keys.set(keyOf(row), { posting: row.posting, sku: row.sku });
  const selected = sql`jsonb_to_recordset(${JSON.stringify([...keys.values()])}::jsonb) AS k(posting text,sku text)`;
  const postings = [...new Set([...keys.values()].map((k) => k.posting))];
  const [orders, lines, related, booked, days, malformed] = await Promise.all([
    tx.execute<CaseOrder & { posting: string }>(sql`
      SELECT o.posting_number AS posting,o.scheme,o.status,o.raw->>'posting_number' AS "rawPosting",
        (o.order_created_at + interval '3 hours')::date::text AS day,
        CASE WHEN jsonb_typeof(o.raw->'products')='array' THEN (
          SELECT jsonb_agg(jsonb_build_object('sku',p->'sku','quantity',p->'quantity'))
          FROM jsonb_array_elements(o.raw->'products') p
        ) END AS products
      FROM ozon_orders o WHERE o.tenant_id=${tenantId} AND o.account_id=${accountId}
        AND o.posting_number IN (SELECT posting FROM ${selected})
    `),
    relatedOzonSales(tenantId, tx, postings.map((posting) => ({ account: accountId, posting }))),
    tx.execute<CaseReceipt>(sql`
      SELECT r.posting,r.sku,r.qty,r.return_id AS "returnId",r.status,r.type,
        (r.changed_at AT TIME ZONE 'Europe/Moscow')::date::text AS day
      FROM stock_ozon_receipts r WHERE r.tenant_id=${tenantId} AND r.account_id=${accountId}
        AND (r.posting,r.sku) IN (SELECT posting,sku FROM ${selected})
    `),
    tx.execute<Booking>(sql`
      SELECT p.posting,p.sku,p.qty,p.return_id AS "returnId",p.day::text AS day
      FROM stock_ozon_postings p WHERE p.tenant_id=${tenantId} AND p.account_id=${accountId}
        AND (p.posting,p.sku) IN (SELECT posting,sku FROM ${selected})
    `),
    // An absent day is not proof of zero sales. Only use a continuous run of closed days.
    tx.execute<{ day: string }>(sql`
      SELECT DISTINCT a.accrual_date::text AS day FROM ozon_accruals a
      WHERE a.tenant_id=${tenantId} AND a.account_id=${accountId} AND a.line_kind='total' AND a.currency='RUB'
        AND a.accrual_date>=${floor}::date AND a.accrual_date<${today}::date
    `),
    // The canonical sale projection omits unsupported currencies and empty product arrays.
    tx.execute<{ posting: string }>(sql`
      SELECT DISTINCT a.posting_number AS posting FROM ozon_accruals a
      WHERE a.tenant_id=${tenantId} AND a.account_id=${accountId} AND a.line_kind='total'
        AND a.posting_number IN (SELECT posting FROM ${selected})
        AND (a.currency IS DISTINCT FROM 'RUB' OR a.accrued_category IS DISTINCT FROM 'POSTING' OR
          NOT coalesce(jsonb_typeof(a.raw#>'{posting,products}')='array'
            AND a.raw#>'{posting,products}' <> '[]'::jsonb, false))
    `),
  ]);
  const coverage = new Set(days.map((r) => r.day));
  let accrualsFrom = today;
  while (accrualsFrom > floor && coverage.has(addDays(accrualsFrom, -1))) accrualsFrom = addDays(accrualsFrom, -1);
  const invalid = new Set(malformed.map((r) => r.posting));
  for (const line of lines) if (line.posting && (!line.sku || !/^[1-9]\d*$/.test(line.sku))) invalid.add(line.posting);
  const { byPosting } = groupSales(lines);
  for (const sale of byPosting.values()) if (sale.invalid || sale.lastDay > today) invalid.add(sale.posting);
  return {
    orders: new Map(orders.map((r) => [r.posting, r])), byPosting, invalid,
    related: grouped(related), booked: grouped(booked), accrualsFrom: accrualsFrom < today ? accrualsFrom : null,
  };
}

// Require positive proof of a complete buyout before attributing a non-client receipt to a refund.
export async function uncertainReturns(ctx: StockShop, tx: StockDb, args: {
  receipts: CaseReceipt[]; byPosting: Map<string, SaleGroup>; floor: string; today: string; receiptsFrom: string | null;
}) {
  const candidates: Tracked = new Map();
  for (const row of args.receipts) {
    if (row.status === 'ReceivedBySeller' && ['PartialReturn', 'FullReturn'].includes(row.type) &&
        args.byPosting.get(keyOf(row))?.refunds) candidates.set(row.returnId, { row });
  }
  const blocked = new Set<string>();
  if (!candidates.size) return blocked;
  const proof = await loadProof(ctx, tx, candidates, args.floor, args.today);
  for (const { row } of candidates.values()) {
    const key = keyOf(row);
    const sale = proof.byPosting.get(key);
    const active = args.byPosting.get(key);
    if (!sale || !active || sale.qty !== active.qty || sale.refunds !== active.refunds || sale.day !== active.day ||
        !fullyPurchased(row, {
          today: args.today, receiptsFrom: args.receiptsFrom, fresh: true, accrualsFrom: proof.accrualsFrom,
          conflict: proof.invalid.has(row.posting), order: proof.orders.get(row.posting), sale,
          receipts: proof.related.get(key) ?? [], postings: proof.booked.get(key) ?? [],
        })) blocked.add(row.returnId);
  }
  return blocked;
}

type Row = { returnId: string; reason: string; docId: string | null };
type Assessment = { row: CaseReceipt; view: CaseView; automatic: boolean; visible: boolean };

/** Only classify after the normal posting checks. A case never manufactures a physical receipt or refund. */
export async function reconcileCases(ctx: StockShop, tx: StockDb, args: {
  tracked: Tracked; receipts: CaseReceipt[]; review: Row[]; pending: Row[]; journal: Row[];
  floor: string; today: string; fresh: boolean; receiptsFrom: string | null; apply: boolean;
  stocked: (sku: string, day: string) => boolean;
}) {
  const { tracked, floor, today, fresh, receiptsFrom } = args;
  const review = new Map(args.review.filter((r) => r.returnId).map((r) => [r.returnId, r]));
  const pending = new Set(args.pending.map((r) => r.returnId));
  const journal = new Set(args.journal.map((r) => r.returnId));
  const accepted = new Set(['no-sale', 'no-refund', 'check-receipt', 'excess', 'stale-receipt']);
  for (const row of args.receipts) {
    const item = review.get(row.returnId);
    if (!tracked.has(row.returnId) && item && !item.docId && accepted.has(item.reason)) {
      tracked.set(row.returnId, { row });
    }
  }
  const result = new Map<string, Assessment>();
  if (!tracked.size) return result;
  const proof = await loadProof(ctx, tx, tracked, floor, today);
  const updates: (typeof cases.$inferInsert)[] = [];
  for (const [returnId, { row, saved }] of tracked) {
    const key = keyOf(row);
    const item = review.get(returnId);
    const bookings = proof.booked.get(key) ?? [];
    const latest = assessOzonCase(row, {
      today, receiptsFrom, fresh, stocked: args.stocked(row.sku, row.day), accrualsFrom: proof.accrualsFrom, conflict: proof.invalid.has(row.posting),
      order: proof.orders.get(row.posting), sale: proof.byPosting.get(key),
      receipts: proof.related.get(key) ?? [], postings: bookings,
    }, saved?.latest);
    if (item && (item.docId || !accepted.has(item.reason))) latest.reason = 'check';
    else if (pending.has(returnId)) latest.reason = 'pending';
    else if (journal.has(returnId) || bookings.some((p) => p.returnId === returnId)) latest.reason = 'posted';
    const view = { initial: saved?.initial ?? latest, latest };
    const visible = !['posted', 'pending'].includes(latest.reason);
    result.set(returnId, { row, view, automatic: automaticallyExplained(latest.reason), visible });
    if (args.apply && fresh) updates.push({ tenantId: ctx.tenantId, accountId: ctx.accountId, returnId, ...view });
  }
  for (let i = 0; i < updates.length; i += 500) {
    await tx.insert(cases).values(updates.slice(i, i + 500)).onConflictDoUpdate({
      target: [cases.tenantId, cases.accountId, cases.returnId],
      set: { latest: sql`excluded.latest`, updatedAt: sql`now()` },
      setWhere: sql`${cases.latest} IS DISTINCT FROM excluded.latest`,
    });
  }
  return result;
}
