// PURPOSE: Reconcile FBS sales and confirmed seller receipts against the local ledger. No writes to Ozon.
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { marketplaceAccounts } from '@/lib/db/schema/marketplaces';
import { analyticsAccountPredicate } from '@/lib/marketplaces/ozon/analytics-scope';
import type { StageContext } from '@/lib/marketplaces/ozon/sync/types';
import { getOzonSales } from '@/lib/metrics/ozon-sales-query';
import { productKey } from '@/lib/metrics/ozon-sales';
import { addDays } from '@/lib/metrics/period';
import { loadCostCatalog, linkParts } from './cost-catalog';
import { reconcileCases, trackedCases, uncertainReturns, type CaseView } from './ozon-cases';
import { CHECK_HISTORY_DAYS, isUnverifiedReceipt, guardShop, lastReceiptCheck, refreshReceiptEvidence, type StockShop } from './ozon-evidence';
import { groupSales, matchReceipt, physicalKey, planSale } from './ozon-plan';
import { applyStockOperations, readStockHistory, type Operation, type StockEvent } from './ozon-operations';
import { ensureStockSetup, todayIsoDate, type StockCtx, type StockDb } from './queries';

export type StockReason = 'no-link' | 'no-opening' | 'before-opening' | 'conflict' | 'locked' | 'shortage' |
  'invalid-return' | 'no-sale' | 'no-refund' | 'excess' | 'in-transit' | 'check-receipt' | 'no-receipt' |
  'ready' | 'posted' | 'returned' | 'external' | 'unavailable' | 'inactive' | 'missing-source' | 'recount' | 'stale-receipt';
export type StockActivityRow = StockEvent & {
  reason: StockReason; kind: 'sale' | 'return'; name: string; offer: string;
  docId: string | null; status: string | null; assessment?: CaseView;
};
const PAGE_SIZE = 100;
export type ActivityView = {
  tab: 'review' | 'automatic' | 'pending' | 'journal'; page: number; kind: 'all' | 'sale' | 'return' | 'cases'; q: string;
};
const defaultView: ActivityView = { tab: 'review', page: 1, kind: 'all', q: '' };
const keyOf = (row: { posting: string; sku: string }) => physicalKey(row.posting, row.sku);

export async function stockShops(ctx: StockCtx, tx: StockDb = db) {
  return tx.select({ id: marketplaceAccounts.id, name: marketplaceAccounts.name })
    .from(marketplaceAccounts).where(analyticsAccountPredicate(ctx.tenantId, null)).orderBy(marketplaceAccounts.name, marketplaceAccounts.id);
}

export async function reconcileOzonStock(ctx: StockShop, apply = false, allowReturns = true, view: ActivityView = defaultView) {
  if (!apply) {
    return db.transaction((tx) => run(ctx, tx, false, allowReturns, view), { isolationLevel: 'repeatable read', accessMode: 'read only' });
  }
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL lock_timeout='15s'`);
    const result = await run(ctx, tx, true, allowReturns, view);
    return result;
  });
}

async function run(ctx: StockShop, tx: StockDb, apply: boolean, allowReturns: boolean, view: ActivityView) {
  const { accountId, tenantId } = ctx;
  const shop = await guardShop(ctx, tx, apply);
  if (apply) await ensureStockSetup(ctx, tx);
  const today = todayIsoDate();
  const catalog = await loadCostCatalog(tenantId, tx);
  const started = [...catalog.starts.values()].sort()[0] ?? null;
  const floor = addDays(today, 1 - CHECK_HISTORY_DAYS);
  const firstDay = started && started < addDays(today, -34) ? started : addDays(today, -34);
  const from = firstDay < floor ? floor : firstDay;
  const [facts, records, check, tracked, settings] = await Promise.all([
    getOzonSales({ tenantId, accountId, fromDate: from, toDateExclusive: addDays(today, 1) }, tx),
    readStockHistory(ctx, tx, from),
    lastReceiptCheck(ctx, tx),
    trackedCases(ctx, tx, floor),
    tx.execute<{ locked: string | null; start: string | null }>(sql`
      SELECT locked_through::text AS locked,ledger_start_date::text AS start FROM stock_settings WHERE tenant_id=${tenantId}`),
  ]);
  const { byPosting, invalid } = groupSales(facts.lines, facts.incompleteDays);
  const { receipts, sales, returns, restored } = records;
  const locked = (day: string) => day > today || day <= (settings[0]?.locked ?? '') || day < (settings[0]?.start ?? '');
  const review: StockActivityRow[] = [];
  const journal: StockActivityRow[] = [];
  const pending: StockActivityRow[] = [];
  const counters = { fbo: 0, fbs: 0, before: 0, awaiting: 0, cancelled: 0, external: 0,
    posted: 0, returned: 0, writtenSales: 0, writtenReturns: 0, invalid };
  const add = (e: StockEvent, reason: StockReason, docId: string | null = null, status: string | null = null, refund = false) => {
    const link = catalog.bySku.get(productKey(accountId, e.sku));
    const list = reason === 'posted' || reason === 'returned' ? journal : reason === 'ready' ? pending : review;
    list.push({
      day: e.day, posting: e.posting, sku: e.sku, qty: e.qty, returnId: e.returnId, reason,
      kind: e.returnId || refund ? 'return' : 'sale', name: link?.name ?? '', offer: link?.offer ?? '', status, docId,
    });
  };

  const saleOps: Operation[] = [];
  const disputed = new Set<string>();
  // A correction can keep the posting but replace its SKU or change its scheme.
  // Resolve previously booked lines first, before accepting any new line in that posting.
  const changedPostings = new Set<string>();
  for (const [key, prior] of sales) {
    const now = byPosting.get(key);
    if (!now || now.invalid || prior.qty !== now.qty - now.reversed || prior.day !== now.day ||
        now.scheme !== 'fbs' || facts.incompleteDays.has(now.day)) {
      changedPostings.add(prior.posting);
      disputed.add(key);
      add(prior, now ? 'conflict' : 'missing-source', prior.docId);
    }
  }
  const missing = new Map<string, StockEvent>();
  for (const [key, sale] of byPosting) {
    const { day, posting, sku } = sale;
    const qty = sale.qty - sale.reversed;
    const event = { day, posting, sku, qty, returnId: '' };
    const prior = sales.get(key);
    if (prior) {
      counters.fbs += prior.qty;
      if (changedPostings.has(posting)) disputed.add(key);
      continue;
    }
    if (changedPostings.has(posting)) {
      add(event, 'conflict');
      disputed.add(key);
      continue;
    }
    if (sale.scheme === 'fbo') { counters.fbo += Math.max(0, qty); continue; }
    const link = catalog.bySku.get(productKey(accountId, sku));
    const parts = linkParts(link, day);
    const plan = planSale(sale, parts, catalog.starts);
    if (plan.status === 'cancelled') { counters.cancelled++; continue; }
    if (plan.status === 'external') continue;
    if (plan.status === 'conflict' || facts.incompleteDays.has(day)) {
      add(event, 'conflict'); disputed.add(key); continue;
    }
    counters.fbs += qty;
    if (plan.status === 'before-opening') { counters.before += qty; continue; }
    if (plan.status === 'no-opening') {
      counters.awaiting += qty;
      const group = missing.get(sku);
      missing.set(sku, { ...event, posting: '', qty: (group?.qty ?? 0) + qty,
        day: group && group.day < day ? group.day : day });
      continue;
    }
    if (plan.status !== 'ready') { add(event, plan.status); continue; }
    if (parts.some((p) => !catalog.items.get(p.itemId)?.active)) { add(event, 'inactive'); continue; }
    if (locked(day)) { add(event, 'locked'); continue; }
    saleOps.push({ ...event, lines: plan.lines });
  }
  for (const group of missing.values()) add(group, 'no-opening');
  const sort = (a: StockEvent, b: StockEvent) => a.day.localeCompare(b.day) || a.posting.localeCompare(b.posting) || a.sku.localeCompare(b.sku);
  saleOps.sort(sort);
  const planned = new Map(saleOps.map((op) => [keyOf(op), op]));
  const incoming = new Map<string, number>();
  const expected = new Map<string, number>();
  const disputedReceipts = new Set<string>();
  const seen = new Set<string>();
  const unverified = new Set<string>();
  for (const r of receipts) {
    const key = keyOf(r);
    if (isUnverifiedReceipt(r.status)) unverified.add(key);
    if (r.status === 'ReceivedBySeller') incoming.set(key, (incoming.get(key) ?? 0) + r.qty);
    expected.set(key, (expected.get(key) ?? 0) + r.qty);
  }
  const uncertain = await uncertainReturns(ctx, tx, {
    receipts, byPosting, floor, today, receiptsFrom: check?.receiptsFrom ?? null,
  });
  const returnOps: Operation[] = [];
  const reserved = new Map(restored);
  for (const r of receipts) {
    const key = keyOf(r);
    const sale = byPosting.get(key);
    const source = sales.get(key);
    const returned = returns.get(r.returnId);
    const n = reserved.get(key) ?? 0;
    if (returned) {
      seen.add(r.returnId);
      if (!sale || !source || disputed.has(key) || uncertain.has(r.returnId) || r.type === 'Cancellation' || r.status !== 'ReceivedBySeller' || keyOf(returned) !== key ||
          returned.qty !== r.qty || returned.day !== r.day || n > sale.refunds) {
        disputedReceipts.add(returned.docId);
        add(r, 'conflict', returned.docId, r.status);
      } else if (!check?.receiptsThrough || check.receiptsThrough < returned.day) {
        disputedReceipts.add(returned.docId);
        add(r, 'unavailable', returned.docId, r.status);
      }
      continue;
    }
    if (isUnverifiedReceipt(r.status) || (unverified.has(key) && r.status === 'ReceivedBySeller')) {
      add(r, 'stale-receipt', null, r.status);
      continue;
    }
    const decision = matchReceipt(r, sale, n);
    if (decision === 'cancelled') { counters.cancelled++; continue; }
    if (decision === 'external') { counters.external += r.qty; continue; }
    if (decision !== 'ready') { add(r, decision, null, r.status); continue; }
    // A later refund for another unit must not turn an earlier non-buyout into a restock.
    if (uncertain.has(r.returnId) || tracked.get(r.returnId)?.saved?.latest.wasNonBuyout) {
      add(r, 'check-receipt', null, r.status);
      continue;
    }
    const pendingSale = planned.get(key);
    if ((!source && !pendingSale) || !sale || disputed.has(key)) { add(r, 'no-sale', null, r.status); continue; }
    if ((incoming.get(key) ?? 0) > sale.refunds) { add(r, 'excess', null, r.status); continue; }
    if (locked(r.day)) { add(r, 'locked', null, r.status); continue; }
    if (!allowReturns || !check?.receiptsThrough || !check.receiptsFrom || sale.day < check.receiptsFrom ||
        check.receiptsThrough < today || r.day > check.receiptsThrough) {
      add(r, 'unavailable', null, r.status);
      continue;
    }
    const lines = source
      ? source.moves.map((m) => ({ itemId: m.itemId, qty: m.qty * r.qty / source.qty, returnOfMoveId: m.id }))
      : pendingSale!.lines.map((m) => ({ itemId: m.itemId, qty: m.qty * r.qty / pendingSale!.qty }));
    if (!lines.length || lines.some((l) => !Number.isSafeInteger(l.qty) || l.qty <= 0)) { add(r, 'invalid-return', null, r.status); continue; }
    reserved.set(key, n + r.qty);
    returnOps.push({ ...r, lines, pendingSale: !!pendingSale });
  }
  for (const [id, row] of returns) if (!seen.has(id)) {
    disputedReceipts.add(row.docId);
    add(row, 'missing-source', row.docId);
  }
  for (const [key, sale] of byPosting) {
    if (sale.scheme !== 'fbs' || !sale.refunds || sale.invalid) continue;
    const qty = sale.refunds - (expected.get(key) ?? 0);
    if (qty > 0) add({ ...sale, day: sale.lastDay, returnId: '', qty }, 'no-receipt', null, null, true);
  }
  const operations = [...saleOps, ...returnOps];
  const preview = apply ? undefined : { lockedThrough: settings[0]?.locked ?? null, ledgerStartDate: settings[0]?.start ?? null };
  const results = await applyStockOperations(ctx, tx, operations, preview, disputedReceipts);
  for (const [i, result] of results.entries()) {
    if (!result.docId) {
      const reason = result.status === 'locked' || result.status === 'recount' || result.status === 'shortage' ? result.status
        : operations[i].pendingSale ? 'no-sale' : 'invalid-return';
      add(result, reason);
    } else if (!apply) add(result, 'ready');
    else if (result.returnId) {
      returns.set(result.returnId, { ...result, docId: result.docId });
      if (result.status === 'posted') counters.writtenReturns++;
    } else {
      sales.set(keyOf(result), { ...result, docId: result.docId });
      if (result.status === 'posted') counters.writtenSales++;
    }
  }
  for (const row of sales.values()) { add(row, 'posted', row.docId); counters.posted += row.qty; }
  for (const row of returns.values()) { add(row, 'returned', row.docId); counters.returned += row.qty; }
  const cases = await reconcileCases(ctx, tx, {
    stocked: (sku, day) => linkParts(catalog.bySku.get(productKey(accountId, sku)), day)
      .some(p => (catalog.starts.get(p.itemId) ?? '9999-12-31') <= day),
    tracked, receipts, review, journal, pending, floor, today, apply, receiptsFrom: check?.receiptsFrom ?? null,
    fresh: allowReturns && !!check?.receiptsThrough && check.receiptsThrough >= today,
  });
  const listed = new Set(review.map((row) => row.returnId));
  for (const { row, visible } of cases.values()) {
    if (visible && !listed.has(row.returnId)) add(row, 'check-receipt', null, row.status);
  }
  const automatic: StockActivityRow[] = [];
  const attention = review.filter((row) => {
    const result = cases.get(row.returnId);
    if (!result) return true;
    row.assessment = result.view;
    if (!result.automatic) return true;
    automatic.push(row);
    return false;
  });
  for (const list of [pending, journal]) {
    for (const row of list) if (row.returnId) row.assessment = cases.get(row.returnId)?.view;
  }
  const recent = (a: StockActivityRow, b: StockActivityRow) =>
    Number(!!b.assessment) - Number(!!a.assessment) ||
    sort(b, a) || b.returnId.localeCompare(a.returnId) || a.reason.localeCompare(b.reason);
  const term = view.q.trim().toLocaleLowerCase('ru');
  const filtered = { review: attention, automatic, pending, journal }[view.tab].filter((r) =>
    (view.kind === 'all' || view.kind === r.kind || (view.kind === 'cases' && r.assessment)) && (!term ||
      [r.name, r.posting, r.sku, r.offer, r.returnId, r.status, r.day].join(' ').toLocaleLowerCase('ru').includes(term)));
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const page = Math.min(pages, view.page);
  const slice = (tab: ActivityView['tab'], rows: StockActivityRow[]) => view.tab === tab
    ? filtered.sort(recent).slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
    : rows.sort(recent).slice(0, PAGE_SIZE);
  return {
    shop, accountId, from, through: today, started, historyLimited: firstDay < floor, counters,
    checkedAt: check?.receiptsThrough ? check.updatedAt.toISOString() : null, receiptsFrom: check?.receiptsFrom ?? null,
    receiptsThrough: check?.receiptsThrough ?? null, coverage: facts.coverage,
    page, pages, found: filtered.length,
    problems: attention.filter((r) => r.reason !== 'no-opening' && r.reason !== 'in-transit').length,
    review: slice('review', attention), reviewCount: attention.length,
    caseCount: attention.filter((r) => r.assessment).length,
    automatic: slice('automatic', automatic), automaticCount: automatic.length,
    journal: slice('journal', journal), documentCount: journal.length,
    pending: slice('pending', pending), pendingCount: pending.length,
  };
}
export type StockActivity = Awaited<ReturnType<typeof reconcileOzonStock>>;

export async function syncOzonWarehouse(ctx: StageContext) {
  const warnings: string[] = [];
  const errors: string[] = [];
  let evidence = false;
  try {
    await refreshReceiptEvidence(ctx);
    evidence = true;
  } catch {
    errors.push('Статусы возвратов FBS не обновлены. Автоприход приостановлен до повторной загрузки начислений.');
  }
  try {
    const activity = await reconcileOzonStock(ctx, true, evidence);
    if (activity.problems) warnings.push('Проверьте спорные операции в разделе «Склад → Списания Ozon».');
  } catch {
    errors.push('Не удалось обновить склад по данным Ozon. Начисления сохранены, повторите сверку на складе.');
  }
  return { warnings, errors };
}

// The user's edit has already committed. Report a delayed reconciliation separately, so a retry
// cannot inadvertently create a second purchase or overwrite a price version.
export async function reconcileAfterStockChange(ctx: StockCtx) {
  const result = { sales: 0, returns: 0, delayed: false };
  try {
    for (const { id: accountId } of await stockShops(ctx)) {
      try {
        const activity = await reconcileOzonStock({ ...ctx, accountId }, true);
        result.sales += activity.counters.writtenSales;
        result.returns += activity.counters.writtenReturns;
      } catch { result.delayed = true; }
    }
  } catch { result.delayed = true; }
  return result;
}
