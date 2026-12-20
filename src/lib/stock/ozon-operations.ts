// PURPOSE: Bound each Ozon reconciliation to one active shop and deduplicate permanent document references.
import { createHash } from 'node:crypto';
import { and, eq, gte, sql } from 'drizzle-orm';
import { stockOzonPostings, stockOzonReceipts } from '@/lib/db/schema/stock-ozon';
import { moscowDateString } from '@/lib/marketplaces/ozon/sync/perf-period';
import { type StockShop } from './ozon-evidence';
import { postOzonBatch, type OzonPosting, type OzonPostingResult } from './ozon-posting';
import { physicalKey } from './ozon-plan';
import type { StockDb } from './queries';
import { StockError } from './errors';

type Movement = OzonPostingResult['moves'][number];
export type StockEvent = { day: string; posting: string; sku: string; qty: number; returnId: string };
export type Booked = StockEvent & { docId: string; moves: Movement[] };
export type Operation = StockEvent & { lines: OzonPosting['lines']; pendingSale?: boolean };
export type Outcome = StockEvent & Pick<OzonPostingResult, 'status' | 'docId' | 'moves'>;

export function operationKey(row: StockEvent) {
  return JSON.stringify([row.posting, row.sku, row.returnId]);
}

export function saleRef(accountId: string, row: StockEvent) {
  return accountId + ':' + createHash('sha256').update(operationKey(row)).digest('hex');
}

export async function readStockHistory(ctx: StockShop, tx: StockDb, from: string) {
  const { tenantId, accountId } = ctx;
  const [docs, events] = await Promise.all([
    tx.execute<StockEvent & { docId: string; itemId: string; moveId: string; units: number }>(sql`
      SELECT p.day::text AS day,p.posting,p.sku,p.qty,p.return_id AS "returnId",p.doc_id AS "docId",
        m.id AS "moveId",m.item_id AS "itemId",abs(m.qty_delta) AS units
      FROM stock_ozon_postings p
        JOIN stock_docs d ON d.tenant_id=p.tenant_id AND d.id=p.doc_id AND d.status='posted' AND d.source='ozon-auto'
        JOIN stock_moves m ON m.tenant_id=p.tenant_id AND m.doc_id=p.doc_id
      WHERE p.tenant_id=${tenantId} AND p.account_id=${accountId} AND (
        p.day>=${from}::date OR
        p.posting IN (SELECT a.posting_number FROM ozon_accruals a
          WHERE a.tenant_id=${tenantId} AND a.account_id=${accountId} AND a.accrual_date>=${from}::date
            AND a.line_kind='total' AND a.accrued_category='POSTING') OR
        (p.return_id<>'' AND p.return_id IN (SELECT r.return_id FROM stock_ozon_receipts r
          WHERE r.tenant_id=${tenantId} AND r.account_id=${accountId}
            AND r.changed_at>=(${from}::date::timestamp AT TIME ZONE 'Europe/Moscow')))
      )
      ORDER BY p.day,m.seq
    `),
    tx.select().from(stockOzonReceipts).where(and(
      eq(stockOzonReceipts.tenantId, tenantId), eq(stockOzonReceipts.accountId, accountId),
      gte(stockOzonReceipts.changedAt, new Date(from + 'T00:00:00+03:00')),
    )).orderBy(stockOzonReceipts.changedAt, stockOzonReceipts.returnId),
  ]);
  const sales = new Map<string, Booked>();
  const returns = new Map<string, Booked>();
  const restored = new Map<string, number>();
  for (const { docId, itemId, moveId, units, ...row } of docs) {
    const key = physicalKey(row.posting, row.sku);
    const target = row.returnId ? returns : sales;
    const id = row.returnId || key;
    const booked = target.get(id) ?? { ...row, docId, moves: [] } as Booked;
    if (booked.docId !== docId) throw new StockError('wrong_status', 'Один возврат ссылается на разные документы.');
    booked.moves.push({ itemId, id: moveId, qty: units });
    target.set(id, booked);
  }
  for (const row of returns.values()) {
    const key = physicalKey(row.posting, row.sku);
    restored.set(key, (restored.get(key) ?? 0) + row.qty);
  }
  const receipts = events.map((r) => ({
    posting: r.posting, sku: r.sku, qty: r.qty, status: r.status, returnId: r.returnId,
    type: r.type, day: moscowDateString(r.changedAt),
  }));
  return { sales, returns, restored, receipts };
}

// The mapping is committed in the same transaction as its movements. A crash cannot leave a half-written kit.
export async function applyStockOperations(
  ctx: StockShop, tx: StockDb, operations: Operation[], preview?: { lockedThrough: string | null; ledgerStartDate: string | null },
  disputedReceipts?: ReadonlySet<string>,
) {
  const out: Outcome[] = [];
  const { tenantId, accountId } = ctx;
  const results = await postOzonBatch(ctx, tx, operations.map((e) => ({
    day: e.day, ref: saleRef(accountId, e), kind: e.returnId ? 'return_in' : 'sale', lines: e.lines,
    returnOfRef: e.pendingSale ? saleRef(accountId, { ...e, returnId: '' }) : undefined,
  })), preview, disputedReceipts);
  const rows: (typeof stockOzonPostings.$inferInsert)[] = [];
  for (const [index, saved] of results.entries()) {
    const { sku, posting, qty, day, returnId, lines } = operations[index];
    const { docId, status, moves } = saved;
    out.push({ day, posting, sku, qty, returnId, docId, status, moves });
    if (!docId) continue;
    if (moves.length !== lines.length || moves.some((m) => !lines.some((l) => l.itemId === m.itemId && l.qty === m.qty))) {
      throw new StockError('wrong_status', 'Состав сохранённого документа Ozon отличается от нового события.');
    }
    if (status === 'posted' && !preview) rows.push({ tenantId, accountId, docId, posting, sku, day, qty, returnId });
  }
  for (let i = 0; i < rows.length; i += 500) await tx.insert(stockOzonPostings).values(rows.slice(i, i + 500));
  return out;
}
