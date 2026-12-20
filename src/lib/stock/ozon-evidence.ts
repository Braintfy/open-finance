// PURPOSE: Read Seller return status deltas and checkpoint only a complete validated interval.
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { marketplaceAccounts } from '@/lib/db/schema/marketplaces';
import { stockOzonChecks, stockOzonReceipts } from '@/lib/db/schema/stock-ozon';
import { analyticsAccountIds } from '@/lib/marketplaces/ozon/analytics-scope';
import { guardSyncWrite, lockSyncAccount } from '@/lib/marketplaces/ozon/sync/job-scope';
import type { StageContext } from '@/lib/marketplaces/ozon/sync/types';
import { addDays } from '@/lib/metrics/period';
import { StockError } from './errors';
import { lockStockLedger } from './ledger-lock';
import { fetchOzonReceipts } from './receipt-plan';
import { todayIsoDate, type StockCtx, type StockDb } from './queries';

export type StockShop = StockCtx & { accountId: string; jobId?: string };
export const CHECK_HISTORY_DAYS = 400;
// Local marker. Keep the identity and change time so a later, consistent feed can revalidate this receipt.
export const MISSING_RECEIPT = 'UnverifiedSellerReceipt';

export async function guardShop(ctx: StockShop, tx: StockDb, writing: boolean) {
  if (writing) {
    if (!ctx.jobId) {
      await lockSyncAccount(tx, ctx);
      const pending = await tx.execute(sql`SELECT 1 FROM ozon_sync_jobs WHERE tenant_id=${ctx.tenantId}
        AND account_id=${ctx.accountId} AND status IN ('pending','running') LIMIT 1`);
      if (pending.length) throw new StockError('wrong_status', 'Дождитесь завершения синхронизации магазина.');
    }
    await lockStockLedger(ctx, tx);
    await guardSyncWrite(tx, ctx);
  }
  const [shop] = await tx.select({ name: marketplaceAccounts.name }).from(marketplaceAccounts)
    .where(and(eq(marketplaceAccounts.tenantId, ctx.tenantId), eq(marketplaceAccounts.id, ctx.accountId),
      sql`${marketplaceAccounts.id} IN (${analyticsAccountIds(ctx.tenantId, null)})`)).limit(1);
  if (!shop) throw new StockError('not_found', 'Активный магазин Ozon не найден.');
  return shop.name;
}

export async function lastReceiptCheck(ctx: StockShop, tx: StockDb) {
  const [check] = await tx.select().from(stockOzonChecks).where(and(
    eq(stockOzonChecks.tenantId, ctx.tenantId), eq(stockOzonChecks.accountId, ctx.accountId),
  )).limit(1);
  return check ?? null;
}

export async function refreshReceiptEvidence(ctx: StageContext) {
  const { tenantId, accountId } = ctx;
  // Invalidate before the first HTTP request. A failed second sync on the same day must
  // never leave yesterday's evidence usable via a manual stock document or retry.
  const check = await db.transaction(async (tx) => {
    await guardShop(ctx, tx, true);
    const prior = await lastReceiptCheck(ctx, tx);
    await tx.insert(stockOzonChecks).values({ tenantId, accountId })
      .onConflictDoUpdate({
        target: [stockOzonChecks.tenantId, stockOzonChecks.accountId],
        set: { receiptsThrough: null, updatedAt: sql`now()` },
      });
    return prior;
  });
  const today = todayIsoDate();
  const floor = addDays(today, 1 - CHECK_HISTORY_DAYS);
  const [first] = await db.execute<{ start: string | null }>(sql`
      SELECT min(m.doc_date)::text AS start FROM stock_moves m
      JOIN stock_docs d ON d.tenant_id=m.tenant_id AND d.id=m.doc_id
      JOIN stock_places p ON p.tenant_id=m.tenant_id AND p.id=m.place_id AND p.code='own'
      WHERE m.tenant_id=${tenantId} AND m.qty_delta>0 AND m.kind IN ('opening','purchase')
        AND d.status='posted' AND d.reverses_doc_id IS NULL
    `);
  const earliest = [first?.start, addDays(today, -34)].filter((s): s is string => !!s).sort()[0];
  const wanted = earliest < floor ? floor : earliest;
  const overlap = check?.receiptsThrough ? addDays(check.receiptsThrough, -7) : null;
  const resume = overlap && overlap <= today && check?.receiptsFrom && check.receiptsFrom <= wanted;
  let from = resume && overlap > wanted ? overlap : wanted;
  if (from > wanted) {
    // A refund can arrive weeks after an apparent handover. Re-read pending evidence before using it.
    const [pending] = await db.execute<{ day: string | null }>(sql`
      SELECT min(r.changed_at AT TIME ZONE 'Europe/Moscow')::date::text AS day
      FROM stock_ozon_receipts r
      WHERE r.tenant_id=${tenantId} AND r.account_id=${accountId}
        AND r.status IN ('ReceivedBySeller',${MISSING_RECEIPT}) AND r.type<>'Cancellation'
        AND r.changed_at>=(${wanted}::date::timestamp AT TIME ZONE 'Europe/Moscow')
        AND r.changed_at<(${from}::date::timestamp AT TIME ZONE 'Europe/Moscow')
        AND NOT EXISTS (SELECT 1 FROM stock_ozon_postings p
          WHERE p.tenant_id=r.tenant_id AND p.account_id=r.account_id AND p.return_id=r.return_id)
    `);
    if (pending?.day) from = pending.day;
  }
  // Do not hold a transaction or a lock during HTTP requests.
  const rows = await fetchOzonReceipts({ from, through: today }, (body) => {
    if (ctx.deadlineAt && Date.now() >= ctx.deadlineAt) throw new Error('Receipt deadline');
    return ctx.client.post<unknown>('/v1/returns/list', body);
  });
  await db.transaction(async (tx) => {
    await guardShop(ctx, tx, true);
    for (let i = 0; i < rows.length; i += 500) {
      const chunk = rows.slice(i, i + 500);
      const conflict = await tx.execute(sql`
        SELECT 1 FROM stock_ozon_receipts r
        JOIN jsonb_to_recordset(${JSON.stringify(chunk)}::jsonb)
          AS k("returnId" text, posting text, sku text, qty int, type text, status text, "changedAt" timestamptz)
          ON k."returnId"=r.return_id
        WHERE r.tenant_id=${tenantId} AND r.account_id=${accountId}
          AND (r.posting<>k.posting OR r.sku<>k.sku OR r.qty<>k.qty OR r.type<>k.type OR
               r.changed_at>k."changedAt" OR
               (r.changed_at=k."changedAt" AND r.status<>k.status AND
                 NOT (r.status=${MISSING_RECEIPT} AND k.status='ReceivedBySeller'))) LIMIT 1
      `);
      if (conflict.length) throw new StockError('wrong_status', 'Противоречивые статусы возврата в Ozon.');
      await tx.insert(stockOzonReceipts).values(chunk.map((row) => ({ tenantId, accountId, ...row })))
        .onConflictDoUpdate({
          target: [stockOzonReceipts.tenantId, stockOzonReceipts.accountId, stockOzonReceipts.returnId],
          set: {
            changedAt: sql`excluded.changed_at`, type: sql`excluded.type`, status: sql`excluded.status`,
            qty: sql`excluded.qty`, sku: sql`excluded.sku`, posting: sql`excluded.posting`, updatedAt: sql`now()`,
          },
          setWhere: sql`excluded.changed_at > ${stockOzonReceipts.changedAt}
            OR ${stockOzonReceipts.status} = ${MISSING_RECEIPT}`,
        });
    }
    // A successful empty page supersedes a previously cached delivery in that exact time window.
    // Keep the row for review, including when a physical return has already been booked.
    await tx.execute(sql`
      UPDATE stock_ozon_receipts r SET status=${MISSING_RECEIPT},updated_at=now()
      WHERE r.tenant_id=${tenantId} AND r.account_id=${accountId} AND r.status='ReceivedBySeller'
        AND r.changed_at>=(${from}::date::timestamp AT TIME ZONE 'Europe/Moscow')
        AND r.changed_at<((${today}::date + 1)::timestamp AT TIME ZONE 'Europe/Moscow')
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(${JSON.stringify(rows.map(r => r.returnId))}::jsonb)
          AS seen(id) WHERE seen.id=r.return_id)
    `);
    const receiptsFrom = resume ? check.receiptsFrom : from;
    await tx.insert(stockOzonChecks).values({ tenantId, accountId, receiptsFrom, receiptsThrough: today })
      .onConflictDoUpdate({
        target: [stockOzonChecks.tenantId, stockOzonChecks.accountId],
        set: {
          receiptsFrom: sql`excluded.receipts_from`,
          receiptsThrough: sql`greatest(${stockOzonChecks.receiptsThrough},excluded.receipts_through)`,
          updatedAt: sql`now()`,
        },
      });
  });
  return rows.length;
}
