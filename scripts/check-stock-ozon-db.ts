// PURPOSE: Exercise Ozon kit posting, physical returns and historical COGS on disposable PostgreSQL only.
// Run from the repository root with a local test DATABASE_URL supplied by the fixture (no dotenv):
// pnpm exec tsx scripts/check-stock-ozon-db.ts --local-test
// Requires the warehouse schema and Europe/Moscow. Each run leaves two new synthetic tenants for inspection.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { DB } from '@/lib/db/client';
import type { NewOzonAccrual } from '@/lib/db/schema/marketplaces';
import type { StockShop } from '@/lib/stock/ozon-evidence';
import type { StockActivity, StockReason } from '@/lib/stock/ozon-sync';
import type { DocPayload } from '@/lib/stock/posting';

const DATABASE = 'openfinance_warehouse_test';
const SKU = '700000001';
let step = 'require --local-test and a loopback DATABASE_URL for ' + DATABASE;

function localUrl() {
  assert.deepEqual(process.argv.slice(2), ['--local-test']);
  assert.notEqual(process.env.NODE_ENV, 'production');
  const raw = process.env.DATABASE_URL;
  assert(raw && !/[?#\s]/.test(raw));
  const url = new URL(raw);
  assert(['postgres:', 'postgresql:'].includes(url.protocol));
  assert(['127.0.0.1', 'localhost'].includes(url.hostname));
  assert.equal(url.pathname, '/' + DATABASE);
  assert(!url.port || Number(url.port) > 0);
  // Give postgres.js a canonical single numeric host and explicit port. No DNS, PGHOST or PGPORT fallback.
  url.hostname = '127.0.0.1';
  url.port ||= '5432';
  return url.href;
}

async function main() {
  const url = localUrl();
  Object.assign(process.env, { DATABASE_URL: url, NODE_ENV: 'test', TZ: 'Europe/Moscow', PGDEBUG: '' });
  step = 'connect to the disposable fixture';
  const { db } = await import('@/lib/db/client');
  try {
    const [target] = await db.execute<{ name: string; zone: string }>(
      sql`SELECT current_database() AS name, current_setting('TimeZone') AS zone`,
    );
    assert.equal(target.name, DATABASE);
    assert.equal(target.zone, 'Europe/Moscow');
    await run(db);
    console.log('OK: Ozon warehouse PostgreSQL checks passed. Two synthetic tenants retained.');
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

async function fixture(db: DB): Promise<StockShop> {
  const { tenants, users, memberships, marketplaceAccounts } = await import('@/lib/db/schema');
  const tenantId = randomUUID(), userId = randomUUID(), accountId = randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(tenants).values({ id: tenantId, name: 'Warehouse test', slug: 'wh-' + tenantId });
    await tx.insert(users).values({ id: userId, email: userId + '@example.invalid' });
    await tx.insert(memberships).values({ userId, tenantId, role: 'owner' });
    await tx.insert(marketplaceAccounts).values({
      id: accountId, tenantId, userId, marketplace: 'ozon', name: 'Synthetic',
      clientId: 'fixture', apiKeyEnc: '', status: 'active',
    });
  });
  return { tenantId, userId, accountId };
}

async function run(db: DB) {
  step = 'create two independent fixtures';
  const { stockDocs, stockItemLinks, stockMoves, stockBatches, stockOzonChecks, stockOzonReceipts,
    stockOzonPostings, unitProducts, ozonAccruals } = await import('@/lib/db/schema');
  const { ensureStockSetup, todayIsoDate, getStockDoc } = await import('@/lib/stock/queries');
  const { createStockItem } = await import('@/lib/stock/items');
  const { createAndPostDoc, previewInventory, createDraftDoc, postDoc, updateDraftDoc, voidDoc, recalcFrom } = await import('@/lib/stock/posting');
  const { itemPrice, loadCostCatalog } = await import('@/lib/stock/cost-catalog');
  const { choosePrimaryOffer, getStockCosts, saveStockCosts } = await import('@/lib/stock/cost-editor');
  const { applyCostWriteback, previewCostWriteback, setCostSource } = await import('@/lib/stock/writeback');
  const { reconcileOzonStock, syncOzonWarehouse } = await import('@/lib/stock/ozon-sync');
  const { lastReceiptCheck, refreshReceiptEvidence } = await import('@/lib/stock/ozon-evidence');
  const { getExpiringBatches, getStockBalances, listStockDocs, getStockGaps } = await import('@/lib/stock/queries');
  const { getCostOfSales } = await import('@/lib/stock/cost-of-sales');
  const { getOzonSales } = await import('@/lib/metrics/ozon-sales-query');
  const { addDays } = await import('@/lib/metrics/period');
  const { lockStockLedger } = await import('@/lib/stock/ledger-lock');
  const ctx = await fixture(db), other = await fixture(db);
  const { tenantId, userId, accountId } = ctx;
  const today = todayIsoDate();
  // d(-1) and d(0) are on opposite sides of a closed month boundary, even on January 1.
  const boundary = addDays(today.slice(0, 7) + '-01', -1).slice(0, 7) + '-01';
  const d = (offset: number) => addDays(boundary, offset);
  const reconcile = () => reconcileOzonStock(ctx, true);
  const expectReview = (result: StockActivity, posting: string, reason: StockReason) =>
    assert(result.review.some((r) => r.posting === posting && r.reason === reason), posting + ' / ' + reason);
  const catalog = () => loadCostCatalog(tenantId, db);
  const post = async (payload: DocPayload) => {
    const { docId } = await createDraftDoc(ctx, payload);
    await postDoc(ctx, docId);
    return docId;
  };
  const moves = (docId: string) => db.select().from(stockMoves)
    .where(and(eq(stockMoves.tenantId, tenantId), eq(stockMoves.docId, docId)));
  const bookings = () => db.select().from(stockOzonPostings)
    .where(and(eq(stockOzonPostings.tenantId, tenantId), eq(stockOzonPostings.accountId, accountId)));
  let seq = 0;
  const event = (day: number, posting: string, units: number, scheme = 'fbs', sku = SKU): NewOzonAccrual => {
    // Total for this position, NOT a unit price. Seller amount deliberately differs from buyer cash.
    const rub = (n: number) => ({ amount: String(n), currency: 'RUB' });
    return {
      tenantId, accountId, accrualDate: d(day), seq: ++seq, accrualId: 1000 + seq,
      lineNo: 0, lineKind: 'total', accrualTypeId: 0, accruedCategory: 'POSTING',
      postingNumber: posting, deliverySchema: scheme, amountKopecks: units * 9000, currency: 'RUB',
      raw: { posting: { products: [{ sku, quantity: Math.abs(units),
        commission: { sale_price: rub(units * 100), sale_amount: rub(units * 120) } }] } },
    };
  };
  const receipt = (day: number, posting: string, returnId: string, qty = 1, status = 'ReceivedBySeller') => ({
    tenantId, accountId, posting, sku: SKU, returnId, qty, type: 'ClientReturn', status,
    changedAt: new Date(d(day) + 'T00:15:00+03:00'),
  });
  const costs = async (day: number, expected: number | null, unresolved = 0) => {
    const facts = await getOzonSales({ tenantId, accountId, fromDate: d(day), toDateExclusive: d(day + 1) });
    const { summary } = await getCostOfSales(tenantId, facts, db);
    assert.equal(summary.netKopecks, expected);
    assert.equal(summary.unresolvedReturns, unresolved);
    return facts.total;
  };

  await ensureStockSetup(ctx);
  const a = (await createStockItem(ctx, { sku: 'A' })).id;
  const b = (await createStockItem(ctx, { sku: 'B' })).id;
  const [unit] = await db.insert(unitProducts).values({
    tenantId, userId, marketplace: 'ozon', marketplaceAccountId: accountId,
    article: 'KIT', sku: SKU, costSource: 'manual', costKopecks: 99,
  }).returning({ id: unitProducts.id });
  const [link] = await db.insert(stockItemLinks).values({
    tenantId, itemId: a, channel: 'ozon', scopeKey: accountId, accountId,
    externalId: 'KIT', externalSku: SKU, unitProductId: unit.id,
  }).returning({ id: stockItemLinks.id });
  const cardCost = async () => (await db.select({ cost: unitProducts.costKopecks }).from(unitProducts)
    .where(and(eq(unitProducts.tenantId, tenantId), eq(unitProducts.id, unit.id))))[0].cost;
  const balance = async () => {
    const { items } = await catalog();
    return [items.get(a)?.own, items.get(b)?.own];
  };

  step = 'tenant isolation and advisory lock';
  await assert.rejects(reconcileOzonStock({ ...other, accountId }, true), { code: 'not_found' });
  assert.equal((await loadCostCatalog(other.tenantId)).items.size, 0);
  await db.transaction(async (tx) => {
    await lockStockLedger(ctx, tx);
    const key = (id: string) => sql`pg_try_advisory_xact_lock(hashtextextended(${'stock-ledger:' + id}, 0))`;
    const [probe] = await db.execute<{ same: boolean; separate: boolean }>(
      sql`SELECT ${key(tenantId)} AS same, ${key(other.tenantId)} AS separate`,
    );
    assert.equal(probe.same, false);
    assert.equal(probe.separate, true);
  });

  step = 'initial recipe and manual cost protection';
  const initial = await catalog();
  const priceA = { itemId: a, kopecks: 2000, rev: initial.items.get(a)!.rev, basis: 'gross' as const };
  const parts = (n: number) => [{ itemId: a, qty: n }, { itemId: b, qty: 1 }];
  await assert.rejects(saveStockCosts(other, { day: d(-5), prices: [priceA] }), { code: 'not_found' });
  await saveStockCosts(ctx, {
    day: d(-5), prices: [priceA, { itemId: b, kopecks: 300, rev: initial.items.get(b)!.rev, basis: 'gross' }],
    recipe: { linkId: link.id, rev: initial.links.get(link.id)!.rev, parts: parts(2) },
  });
  assert.equal(await cardCost(), 99);
  const selection = { unitProductIds: [unit.id], source: 'inventory' as const };
  const { rows: expected } = await previewCostWriteback(ctx, selection);
  assert.equal(expected.length, 1);
  await assert.rejects(setCostSource(ctx, { ...selection, expected: [] }), { code: 'wrong_status' });
  await assert.rejects(setCostSource(other, { ...selection, expected }), { code: 'not_found' });
  await db.update(unitProducts).set({ costKopecks: 101 })
    .where(and(eq(unitProducts.tenantId, tenantId), eq(unitProducts.id, unit.id)));
  await assert.rejects(setCostSource(ctx, { ...selection, expected }), { code: 'wrong_status' });
  assert.equal(await cardCost(), 101);
  const refreshed = await previewCostWriteback(ctx, selection);
  await setCostSource(ctx, { ...selection, expected: refreshed.rows });
  await assert.rejects(setCostSource(ctx, { ...selection, expected: refreshed.rows }), { code: 'wrong_status' });
  assert.equal(await cardCost(), 4300);

  step = 'per-component start and a same-day purchase';
  const opening: DocPayload = { kind: 'opening', docDate: d(-4), lines: [
    { itemId: a, qty: 4, unitPriceKopecks: 1000, batchNumber: 'later', expiresAt: d(120) },
    { itemId: a, qty: 2, unitPriceKopecks: 1000, batchNumber: 'first', expiresAt: d(90) },
  ] };
  const openingId = await post(opening);
  await assert.rejects(createDraftDoc(ctx, opening), { code: 'wrong_status' });
  await db.insert(ozonAccruals).values([
    event(-3, 'too-early', 1), event(-2, 'sale', 3),
    event(-1, 'fbo-before', 1, 'fbo'), event(0, 'fbo-discount', 1, 'fbo'),
  ]);
  const unstarted = await reconcile();
  assert.equal(unstarted.counters.awaiting, 4);
  assert.equal(unstarted.documentCount, 0);
  assert.deepEqual(await balance(), [6, 0]);
  await post({ kind: 'purchase', docDate: d(-2), lines: [{ itemId: b, qty: 3, unitPriceKopecks: 300 }] });
  const preview = await reconcileOzonStock(ctx);
  assert.equal(preview.counters.before, 1);
  assert.equal(preview.counters.fbo, 2);
  assert.deepEqual(preview.pending.map((r) => r.posting), ['sale']);
  assert.equal((await bookings()).length, 0);

  step = 'concurrent sales, idempotency, component and lot allocation';
  const simultaneous = await Promise.all([reconcile(), reconcile()]);
  assert.deepEqual(simultaneous.map((r) => r.counters.writtenSales).sort(), [0, 1]);
  const saved = await bookings();
  assert.equal(saved.length, 1);
  const sale = saved[0];
  assert.deepEqual([sale.posting, sale.qty, sale.day], ['sale', 3, d(-2)]);
  const document = (await listStockDocs(ctx, { kind: 'sale' })).rows.find((doc) => doc.id === sale.docId)!;
  assert.deepEqual([document.linesCount, document.qtyTotal, document.movementKopecks], [2, 9, 6900]);
  assert.equal((await listStockDocs(other, { kind: 'sale' })).rows.length, 0);
  const original = await moves(sale.docId);
  const origA = original.find((m) => m.itemId === a)!;
  const origB = original.find((m) => m.itemId === b)!;
  assert.equal(original.length, 2);
  assert.deepEqual(original.map((m) => [m.basisAtMove, m.estimatedAtMove]), [['gross', false], ['gross', false]]);
  assert.deepEqual([origA.qtyDelta, origA.valueDeltaKopecks, origB.qtyDelta, origB.valueDeltaKopecks],
    [-6, -6000, -3, -900]);
  const lots = await db.select().from(stockBatches)
    .where(and(eq(stockBatches.tenantId, tenantId), eq(stockBatches.itemId, a)));
  const lotId = (name: string) => lots.find((l) => l.batchNumber === name)!.id;
  assert.deepEqual(origA.lotAlloc, [{ batchId: lotId('first'), qty: 2 }, { batchId: lotId('later'), qty: 4 }]);
  assert.deepEqual(await balance(), [0, 0]);
  assert.equal((await costs(-2, 6900)).gross, 30000);
  assert.equal((await getOzonSales({ tenantId: other.tenantId, accountId,
    fromDate: d(-2), toDateExclusive: d(-1) })).lines.length, 0);

  step = 'posted document, frozen recipe and tenant protections';
  assert.equal(await getStockDoc(other, sale.docId), null);
  await assert.rejects(updateDraftDoc(other, sale.docId, opening), { code: 'not_found' });
  await assert.rejects(updateDraftDoc(ctx, openingId, opening), { code: 'wrong_status' });
  await assert.rejects(updateDraftDoc(ctx, sale.docId, opening), { code: 'wrong_status' });
  await assert.rejects(voidDoc(ctx, sale.docId), { code: 'wrong_status' });
  await assert.rejects(createDraftDoc(ctx, { ...opening, source: 'ozon-auto' }), { code: 'bad_request' });
  const newRecipe = { linkId: link.id, rev: (await catalog()).links.get(link.id)!.rev, parts: parts(1) };
  await assert.rejects(saveStockCosts(ctx, {
    day: d(-2), prices: [], recipe: newRecipe,
  }), { code: 'wrong_status' });

  step = 'dated discount, recipe and historical FBO costing';
  await saveStockCosts(ctx, { day: d(0), prices: [{ ...priceA, kopecks: 1500, rev: (await catalog()).items.get(a)!.rev }] });
  assert.equal(await cardCost(), 3300);
  await saveStockCosts(ctx, { day: d(2), prices: [], recipe: newRecipe });
  const priceOnly = { ...priceA, kopecks: 2400, rev: (await catalog()).items.get(a)!.rev };
  await assert.rejects(saveStockCosts(ctx, { day: d(2), prices: [priceOnly],
    priceLink: { linkId: link.id, rev: newRecipe.rev } }), { code: 'wrong_status' });
  assert.equal(itemPrice((await catalog()).items.get(a), today)?.kopecks, 1500);
  assert.equal(await cardCost(), 1800);
  await post({ kind: 'purchase', docDate: d(0), lines: [
    { itemId: a, qty: 20, unitPriceKopecks: 4000 }, { itemId: b, qty: 10, unitPriceKopecks: 800 },
  ] });
  await db.insert(ozonAccruals).values([
    event(1, 'sale', -1), event(2, 'fbo-new-kit', 1, 'fbo'), event(3, 'fbo-before', -1, 'fbo'),
  ]);
  await costs(-1, 4300);
  await costs(0, 3300);
  await costs(2, 1800);
  await costs(3, -4300);
  await costs(-2, 6900);
  await costs(5, null); // No evidence for the day must not look like a verified zero.

  step = 'warehouse period agrees with the original sale, even with only a refund this month';
  const month = d(0).slice(0, 7);
  await assert.rejects(getStockCosts(other, { accountId, month }), { code: 'not_found' });
  await assert.rejects(getStockCosts(ctx, { month: '2999-01' }), { code: 'bad_request' });
  const report = await getStockCosts(ctx, { accountId, month });
  const reportSales = await getOzonSales({ tenantId, accountId, fromDate: d(0), toDateExclusive: addDays(report.through, 1) });
  assert.deepEqual(report.summary, (await getCostOfSales(tenantId, reportSales, db)).summary);
  assert.equal(report.summary?.netKopecks, null); // No total with missing days.
  const refundDay = await getStockCosts(ctx, { accountId, from: d(3), through: d(3) });
  assert.equal(refundDay.links[0].cost?.net, -4300);
  assert.equal(refundDay.links[0].day, d(-1));
  assert.equal(refundDay.links[0].units, 0);
  assert.equal(refundDay.links[0].returnedUnits, 1);
  assert.equal(refundDay.links[0].price.kopecks, 4300);
  assert.equal(refundDay.links[0].parts.find(p => p.itemId === a)?.qty, 2);
  assert.equal((await getStockCosts(ctx)).links[0].price.kopecks, 1800);

  step = 'money-only return, stale receipt evidence and FBO exclusion';
  const financial = await reconcile();
  expectReview(financial, 'sale', 'no-receipt');
  assert.equal(financial.documentCount, 1);
  assert.deepEqual(await balance(), [20, 10]);
  assert.equal((await costs(1, -2300, 1)).refunds, 10000);
  await db.insert(stockOzonReceipts).values([receipt(2, 'sale', '101'), receipt(3, 'fbo-before', '102')]);
  const unverified = await reconcile();
  expectReview(unverified, 'sale', 'unavailable');
  assert.equal(unverified.counters.external, 1);
  assert.equal(unverified.documentCount, 1);
  await db.insert(stockOzonChecks).values({ tenantId, accountId, receiptsFrom: d(-5), receiptsThrough: today });

  step = 'failed same-day refresh cannot authorize a stale return';
  const stage = (status: string | null) => ({
    ...ctx, client: {
      async post(path: string, body: { filter: { visual_status_change_moment: { time_from: string; time_to: string } } }) {
        assert.equal(path, '/v1/returns/list');
        if (!status) throw new Error('simulated timeout');
        const raw = receipt(2, 'sale', '101');
        const stamp = raw.changedAt.toISOString();
        const { time_from: start, time_to: end } = body.filter.visual_status_change_moment;
        return {
          has_next: false,
          returns: status === 'empty' || stamp < start || stamp > end ? [] : [{
            id: 101, posting_number: 'sale', product: { quantity: 1, sku: SKU }, schema: 'Fbs', type: raw.type,
            visual: { change_moment: stamp, status: { sys_name: status } },
          }],
        };
      },
    },
  }) as unknown as Parameters<typeof refreshReceiptEvidence>[0];
  const interrupted = await syncOzonWarehouse(stage(null));
  assert.equal(interrupted.errors.length, 1);
  assert.equal((await lastReceiptCheck(ctx, db))?.receiptsThrough, null);
  expectReview(await reconcile(), 'sale', 'unavailable');
  await assert.rejects(refreshReceiptEvidence(stage('MovingToSeller')), { code: 'wrong_status' });
  assert.equal((await lastReceiptCheck(ctx, db))?.receiptsThrough, null);
  assert.equal(await refreshReceiptEvidence(stage('ReceivedBySeller')), 1);
  assert.equal((await lastReceiptCheck(ctx, db))?.receiptsThrough, today);
  assert.equal((await bookings()).length, 1);

  step = 'an omitted receipt cannot authorize stock, even on a successful page';
  assert.equal(await refreshReceiptEvidence(stage('empty')), 0);
  expectReview(await reconcile(), 'sale', 'stale-receipt');
  assert.equal((await bookings()).length, 1);
  assert.equal(await refreshReceiptEvidence(stage('ReceivedBySeller')), 1);
  step = 'backdated sale needs receipt coverage from the sale, not just from receipt';
  await db.update(stockOzonChecks).set({ receiptsFrom: d(1) })
    .where(and(eq(stockOzonChecks.tenantId, tenantId), eq(stockOzonChecks.accountId, accountId)));
  expectReview(await reconcile(), 'sale', 'unavailable');
  assert.equal((await bookings()).length, 1);
  assert.equal(await refreshReceiptEvidence(stage('ReceivedBySeller')), 1);

  step = 'partial seller receipts use original quantities, lots and values after resupply';
  const partial = await Promise.all([reconcile(), reconcile()]);
  assert.deepEqual(partial.map((r) => r.counters.writtenReturns).sort(), [0, 1]);
  assert.deepEqual(await balance(), [22, 11]);
  await costs(1, -2300);
  step = 'failed confirmation of an already posted receipt must keep the financial result open';
  await assert.rejects(refreshReceiptEvidence(stage(null)));
  await costs(1, -2300, 1);
  expectReview(await reconcile(), 'sale', 'unavailable');
  await assert.rejects(refreshReceiptEvidence(stage('MovingToSeller')), { code: 'wrong_status' });
  await costs(1, -2300, 1);
  await refreshReceiptEvidence(stage('ReceivedBySeller'));
  await costs(1, -2300);
  assert.equal((await reconcile()).counters.writtenReturns, 0);
  await db.insert(ozonAccruals).values(event(4, 'sale', -1));
  await db.insert(stockOzonReceipts).values(receipt(5, 'sale', '103'));
  assert.equal((await reconcile()).counters.writtenReturns, 1);
  await recalcFrom(ctx, { itemIds: [a, b] });
  assert.deepEqual(await balance(), [24, 12]);
  await costs(4, -2300);
  const replayed = await bookings();
  assert.equal(replayed.length, 3);
  assert.equal((await getStockDoc(ctx, sale.docId))?.doc.totalKopecks, 6900);
  for (const [id, day, lot] of [['101', d(2), 'first'], ['103', d(5), 'later']]) {
    const booked = replayed.find((p) => p.returnId === id)!;
    assert.equal(booked.day, day);
    const detail = await getStockDoc(ctx, booked.docId);
    assert.equal(detail?.doc.totalKopecks, 2300);
    assert.equal(detail?.lines.reduce((n, l) => n + l.valueKopecks, 0), 2300);
    const returned = await moves(booked.docId);
    assert.equal(returned.length, 2);
    const ra = returned.find((m) => m.itemId === a)!;
    const rb = returned.find((m) => m.itemId === b)!;
    assert.deepEqual([ra.returnOfMoveId, ra.qtyDelta, ra.valueDeltaKopecks], [origA.id, 2, 2000]);
    assert.deepEqual([rb.returnOfMoveId, rb.qtyDelta, rb.valueDeltaKopecks], [origB.id, 1, 300]);
    assert.deepEqual(ra.lotAlloc, [{ batchId: lotId(lot), qty: 2 }]);
  }

  step = 'shortage, disputed claims, no refund and excess receipts';
  // A fresh sale uses the new 1+1 recipe. A prior-day shortage cannot borrow the later delivery.
  const cases = ['disputed', 'no-refund', 'overage', 'moving', 'corrected'];
  await db.insert(ozonAccruals).values([
    event(-1, 'shortage', 1), ...cases.map((posting) => event(6, posting, 1)),
  ]);
  const next = await reconcile();
  expectReview(next, 'shortage', 'shortage');
  assert.equal(next.counters.writtenSales, cases.length);
  assert.deepEqual(await balance(), [19, 7]);
  await db.insert(ozonAccruals).values([
    event(7, 'disputed', -1), event(7, 'overage', -1), event(7, 'moving', -1),
    event(7, 'corrected', 1), event(7, 'corrected', -1),
  ]);
  await db.insert(stockOzonReceipts).values([
    receipt(8, 'disputed', '201', 1, 'Dispute'), receipt(8, 'no-refund', '202'),
    receipt(8, 'overage', '203'), receipt(8, 'overage', '204'),
    receipt(8, 'moving', '205', 1, 'MovingToSeller'), receipt(8, 'corrected', '206'),
    receipt(8, 'unknown', '207'),
  ]);
  const review = await reconcile();
  expectReview(review, 'disputed', 'check-receipt');
  expectReview(review, 'no-refund', 'no-refund');
  expectReview(review, 'overage', 'excess');
  expectReview(review, 'moving', 'in-transit');
  expectReview(review, 'corrected', 'conflict');
  expectReview(review, 'unknown', 'no-sale');
  assert.equal(review.counters.writtenReturns, 0);
  assert.equal(review.counters.writtenSales, 0);
  assert.equal((await bookings()).length, 3 + cases.length);
  assert.deepEqual(await balance(), [19, 7]);
  assert.equal((await reconcileOzonStock(other)).documentCount, 0);

  step = 'unknown velocity does not generate dead-stock signals';
  const balances = await getStockBalances(ctx);
  assert.equal(balances.velocityKnown, false);
  assert(balances.rows.every((r) => r.salesPerDay === null && r.daysOfSupply === null));

  step = 'duplicate SKU needs one explicit selection, scoped and revision-checked';
  const aliases = await db.insert(stockItemLinks).values([a, b].map((itemId, i) => ({
    tenantId, accountId, itemId, channel: 'ozon' as const, scopeKey: accountId,
    externalSku: '700000002', externalId: 'ALIAS-' + i,
  }))).returning({ id: stockItemLinks.id });
  const ambiguous = (await catalog()).links.get(aliases[0].id)!;
  assert(ambiguous.ambiguous);
  const choice = { linkId: ambiguous.id, rev: ambiguous.rev };
  await assert.rejects(choosePrimaryOffer(other, choice), { code: 'not_found' });
  await choosePrimaryOffer(ctx, choice);
  const resolved = await catalog();
  assert.equal(resolved.bySku.get(accountId + ':700000002')?.itemId, a);
  assert.equal(resolved.links.get(aliases[1].id)?.shadowed, true);
  await assert.rejects(choosePrimaryOffer(ctx, choice), { code: 'wrong_status' });
  const [old] = await db.insert(stockItemLinks).values({
    tenantId, accountId, itemId: b, channel: 'ozon', scopeKey: accountId, externalSku: SKU, externalId: 'REISSUE',
  }).returning({ id: stockItemLinks.id });
  await assert.rejects(choosePrimaryOffer(ctx, {
    linkId: old.id, rev: (await catalog()).links.get(old.id)!.rev,
  }), { code: 'wrong_status' });

  step = 'explicit zero price does not resurrect an older positive average';
  const free = (await createStockItem(ctx, { sku: 'FREE' })).id;
  await post({ kind: 'purchase', docDate: d(-2), lines: [{ itemId: free, qty: 1, unitPriceKopecks: 700 }] });
  await post({ kind: 'writeoff', reason: 'damaged', docDate: d(-1), lines: [{ itemId: free, direction: 'out', qty: 1 }] });
  await post({ kind: 'purchase', docDate: d(0), lines: [{ itemId: free, qty: 1, unitPriceKopecks: 0 }] });
  assert.equal((await loadCostCatalog(tenantId, db, true)).items.get(free)?.history[0]?.kopecks, 0);
  assert.equal((await getStockBalances(ctx)).rows.find((r) => r.itemId === free)?.noCost, false);
  assert.ok(!(await getStockGaps(ctx, { from: d(-1), to: d(1) })).itemsWithoutCost.some((r) => r.itemId === free));
  const loss = (await listStockDocs(ctx, { kind: 'writeoff' })).rows.find((row) => row.docDate === d(-1))!;
  assert.deepEqual([loss.linesCount, loss.qtyTotal, loss.movementKopecks], [1, 1, 700]);
  step = 'legacy price is pinned before a renamed item changes updated_at';
  const legacy = (await createStockItem(ctx, { sku: 'LEGACY' })).id;
  await db.execute(sql`UPDATE stock_items SET cost_override_kopecks=789,
    updated_at=(${d(-2)}::date::timestamp AT TIME ZONE 'Europe/Moscow')
    WHERE tenant_id=${tenantId} AND id=${legacy}`);
  const { updateStockItem } = await import('@/lib/stock/items');
  await updateStockItem(ctx, legacy, { sku: 'RENAMED' });
  assert.equal((await catalog()).items.get(legacy)?.prices[0]?.day, d(-2));
  await saveStockCosts(ctx, { day: d(2), prices: [{ itemId: legacy, kopecks: 900, basis: 'gross',
    rev: (await catalog()).items.get(legacy)!.rev }] });
  assert.deepEqual((await catalog()).items.get(legacy)?.prices.map((p) => p.kopecks), [900, 789]);
  step = 'dated counts with atomic revalidation';
  const countedItem = (await createStockItem(ctx, { sku: 'COUNTED' })).id;
  const countAt = async (day: number) => (await previewInventory(ctx, d(day), 'own', [countedItem]))[0];
  await createAndPostDoc(ctx, { kind: 'opening', docDate: d(-2),
    lines: [{ itemId: countedItem, qty: 10, unitPriceKopecks: 10_000 }] });
  const laterPurchase = await createAndPostDoc(ctx, { kind: 'purchase', docDate: d(2),
    lines: [{ itemId: countedItem, qty: 3, unitPriceKopecks: 20_000 }] });
  assert.equal((await countAt(-3)).qty, 0);
  assert.equal((await countAt(-1)).qty, 10);
  assert.equal((await countAt(2)).qty, 13);
  assert.equal((await countAt(-1)).unitPriceKopecks, 10_000);
  await assert.rejects(previewInventory(other, d(-1), 'own', [countedItem]), { code: 'bad_request' });
  await assert.rejects(previewInventory(ctx, addDays(today, 1), 'own', [countedItem]));
  const docCount = async () => (await db.select({ n: sql<number>`count(*)::int` }).from(stockDocs)
    .where(eq(stockDocs.tenantId, tenantId)))[0].n;
  const beforeCount = await docCount();
  const count: DocPayload = { kind: 'adjust', reason: 'recount', docDate: d(-1), fromPlaceCode: 'own',
    lines: [{ itemId: countedItem, qty: 2, countedQty: 12, direction: 'in', unitPriceKopecks: 10_000 }] };
  await assert.rejects(createAndPostDoc(ctx, { ...count, lines: count.lines.concat(count.lines) }), { code: 'bad_request' });
  await assert.rejects(createAndPostDoc(ctx, { ...count, lines: [{ ...count.lines[0], unitPriceKopecks: 10_001 }] }),
    { code: 'wrong_status' });
  const result = await Promise.allSettled([createAndPostDoc(ctx, count), createAndPostDoc(ctx, count)]);
  assert.equal(result.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(result.filter((r) => r.status === 'rejected' && r.reason.code === 'wrong_status').length, 1);
  assert.equal(await docCount(), beforeCount + 1);
  assert.equal((await countAt(-1)).qty, 12);
  assert.equal((await countAt(2)).qty, 15);
  assert.equal((await countAt(2)).unitPriceKopecks, 12_000);
  step = 'catalog preview requires the reviewed shop, SKU, quantity and binding';
  const { getMatchingScreen, saveLinks, previewOzonImport, runOzonImport } = await import('@/lib/stock/import-ozon');
  const [unlinked] = await db.insert(unitProducts).values({
    tenantId, userId, marketplace: 'ozon', marketplaceAccountId: accountId,
    article: 'IMPORT', sku: '20261', name: 'Pack of two',
  }).returning({ id: unitProducts.id });
  const lookup = async () => (await previewOzonImport(ctx)).candidates.find((c) => c.unitProductId === unlinked.id)!;
  const beforeImport = await lookup();
  const staleMatch = (await getMatchingScreen(ctx, { includeLinked: true })).rows.find((r) => r.unitProductId === unlinked.id)!;
  const stale = { itemId: b, channel: 'ozon' as const, scopeKey: accountId, accountId, unitProductId: unlinked.id,
    externalId: staleMatch.externalId, externalSku: staleMatch.externalSku, revision: staleMatch.revision, qtyPerUnit: 3 };
  const select = { unitProductIds: [unlinked.id], qtyPerUnit: { [unlinked.id]: 2 },
    revisions: { [unlinked.id]: beforeImport.revision } };
  await assert.rejects(runOzonImport(other, select), { code: 'bad_request' });
  await assert.rejects(runOzonImport(ctx, { ...select, qtyPerUnit: { [unlinked.id]: 1.1 } }), { code: 'bad_request' });
  await db.update(unitProducts).set({ sku: '20262' })
    .where(and(eq(unitProducts.tenantId, tenantId), eq(unitProducts.id, unlinked.id)));
  await assert.rejects(runOzonImport(ctx, select), { code: 'wrong_status' });
  await assert.rejects(saveLinks(ctx, [stale]), { code: 'wrong_status' });
  assert.equal((await lookup()).linkedItemId, null);
  select.revisions[unlinked.id] = (await lookup()).revision;
  assert.equal((await runOzonImport(ctx, select)).linksCreated, 1);
  assert.ok((await lookup()).linkedItemId);
  assert.equal((await catalog()).bySku.get(accountId + ':20262')?.qty, 2);
  const linked = (await getMatchingScreen(ctx, { includeLinked: true })).rows.find((r) => r.unitProductId === unlinked.id)!;
  await assert.rejects(saveLinks(ctx, [{ ...stale, externalSku: '20262', revision: linked.revision }]), { code: 'wrong_status' });
  await assert.rejects(runOzonImport(ctx, select), { code: 'wrong_status' });
  step = 'sell, receive, resell, receive in the same backfill across SQL batch boundaries';
  const saleSku = '20262';
  const goods = (await lookup()).linkedItemId!;
  await createAndPostDoc(ctx, { kind: 'opening', docDate: d(10), lines: [{ itemId: goods, qty: 2, unitPriceKopecks: 777 }] });
  const chain = Array.from({ length: 254 }, (_, i) => ({ posting: 'chain-' + i, id: String(8000 + i),
    sold: i === 0 ? 10 : 12, received: i === 0 ? 11 : 12 }));
  await db.insert(ozonAccruals).values(chain.flatMap(({ sold, received, posting }) => [
    event(sold, posting, 1, 'fbs', saleSku), event(received, posting, -1, 'fbs', saleSku),
  ]));
  await db.insert(stockOzonReceipts).values(chain.map(({ received, posting, id }) => ({
    ...receipt(received, posting, id), sku: saleSku,
  })));
  const proposed = await reconcileOzonStock(ctx);
  assert.equal(proposed.pendingCount, chain.length * 2);
  assert.equal((await bookings()).filter((r) => r.sku === saleSku).length, 0);
  const repeated = await reconcile();
  assert.equal(repeated.counters.writtenSales, chain.length);
  assert.equal(repeated.counters.writtenReturns, chain.length);
  assert.equal((await catalog()).items.get(goods)?.own, 2);
  assert.equal((await reconcile()).documentCount, repeated.documentCount);
  const filtered = await reconcileOzonStock(ctx, false, true, { tab: 'journal', page: 3, kind: 'return', q: 'chain-' });
  assert.deepEqual([filtered.pages, filtered.found, filtered.journal.length], [3, 254, 54]);
  await costs(10, 1554);
  await costs(11, -1554);
  await costs(12, 0);
  const changeReceipt = async (status: string) => db.update(stockOzonReceipts).set({ status }).where(and(
    eq(stockOzonReceipts.tenantId, tenantId), eq(stockOzonReceipts.accountId, accountId), eq(stockOzonReceipts.returnId, '8000')));
  await changeReceipt('Utilized');
  await costs(11, -1554, 1);
  await changeReceipt('ReceivedBySeller');
  await costs(11, -1554);

  step = 'a financial replacement invalidates a same-day receipt check';
  const { replaceAccrualDay } = await import('@/lib/marketplaces/ozon/upsert');
  const row = event(13, 'revised-sku', 1, 'fbs', saleSku);
  const replace = (line: NewOzonAccrual) => replaceAccrualDay({ tenantId, accountId, day: d(13), rows: [line] });
  await replace(row);
  assert.equal((await lastReceiptCheck(ctx, db))?.receiptsThrough, addDays(today, -1));
  assert.equal((await reconcile()).counters.writtenSales, 1);
  const beforeRevision = await balance();
  await replace({ ...row, raw: event(13, 'revised-sku', 1).raw });
  const reclassified = await reconcile();
  expectReview(reclassified, 'revised-sku', 'missing-source');
  expectReview(reclassified, 'revised-sku', 'conflict');
  assert.equal(reclassified.counters.writtenSales, 0);
  assert.deepEqual(await balance(), beforeRevision);
  await costs(13, null);
  await replace({ ...row, deliverySchema: 'fbo' });
  await costs(13, null);
  await replace(row);
  await costs(13, 1554);

  step = 'same-day and split reversal valuation';
  await createAndPostDoc(ctx, { kind: 'purchase', docDate: d(14), lines: [{ itemId: goods, qty: 6, unitPriceKopecks: 900 }] });
  const reversal = (day: number, posting: string) => {
    const row = event(day, posting, -1, 'fbs', saleSku);
    const line = (row.raw as { posting: { products: { commission: Record<string, unknown> }[] } }).posting.products[0];
    const amount = (n: number) => ({ currency: 'RUB', amount: String(n) });
    Object.assign(line, { delivery: { total_accrued: amount(20) } });
    line.commission.commission = amount(5);
    return row;
  };
  await db.insert(ozonAccruals).values([event(15, 'netted', 2, 'fbs', saleSku), reversal(15, 'netted'),
    event(16, 'split', 2, 'fbs', saleSku), reversal(17, 'split'), event(18, 'split', -1, 'fbs', saleSku)]);
  const corrected = await reconcile();
  assert.equal(corrected.counters.writtenSales, 2);
  await costs(15, 1800);
  await costs(16, null);
  await costs(17, null);
  await costs(18, -1800, 1);

  step = 'fill historical price gaps without overwriting a newer price or hiding unlinked Ozon rows';
  const historyId = (await createStockItem(ctx, { sku: 'HISTORY' })).id;
  const historySku = '700000012';
  await db.insert(stockItemLinks).values({
    tenantId, accountId, itemId: historyId, channel: 'ozon', scopeKey: accountId,
    externalSku: historySku, externalId: 'HISTORY',
  });
  await db.insert(ozonAccruals).values([
    event(19, 'earlier', 1, 'fbo', historySku), event(20, 'later', 2, 'fbo', historySku),
    event(21, 'unmapped', 1, 'fbo', '700000013'),
  ]);
  const setHistory = async (offset: number, kopecks: number) => saveStockCosts(ctx, { day: d(offset), prices: [{
    itemId: historyId, basis: 'gross', kopecks, rev: (await catalog()).items.get(historyId)!.rev,
  }] });
  await setHistory(20, 1800);
  const historyView = () => getStockCosts(ctx, { accountId, from: d(19), through: d(20) });
  const gap = await historyView();
  assert.equal(gap.summary?.missing, 1);
  assert.equal(gap.items.find(i => i.id === historyId)?.gap, d(19));
  assert.deepEqual(gap.links.find(l => l.sku === historySku)?.cost?.gaps, [d(19)]);
  await setHistory(19, 0);
  const filled = await historyView();
  assert.equal(filled.summary?.missing, 0);
  assert.equal(filled.summary?.netKopecks, 3600);
  assert.equal(filled.items.find(i => i.id === historyId)?.current?.kopecks, 1800);
  const unmapped = await getStockCosts(ctx, { accountId, from: d(21), through: d(21) });
  assert.deepEqual(unmapped.unmapped, ['700000013']);
  assert.equal(unmapped.summary?.missing, 1);

  step = 'late FBS sale and receipt fit the gap before an already booked later sale';
  const future = (await createStockItem(ctx, { sku: 'BACKFILL' })).id;
  const futureSku = '700000014';
  const priorSku = '700000015';
  await db.insert(stockItemLinks).values([
    { tenantId, accountId, itemId: future, channel: 'ozon', scopeKey: accountId, externalSku: futureSku, externalId: 'BACKFILL' },
    { tenantId, accountId, itemId: countedItem, channel: 'ozon', scopeKey: accountId, externalSku: priorSku, externalId: 'COUNTED' },
  ]);
  await createAndPostDoc(ctx, { kind: 'opening', docDate: d(20),
    lines: [{ itemId: future, qty: 1, unitPriceKopecks: 4242 }] });
  await db.insert(ozonAccruals).values(event(23, 'future', 1, 'fbs', futureSku));
  const projected = async () => (await catalog()).items.get(future)?.own;
  assert.equal((await reconcile()).counters.writtenSales, 1);
  assert.equal(await projected(), 0);
  await db.insert(ozonAccruals).values([
    event(21, 'backfill', 1, 'fbs', futureSku), event(22, 'backfill', -1, 'fbs', futureSku),
    event(-2, 'before-count', 2, 'fbs', priorSku), event(-1, 'during-count', 2, 'fbs', priorSku),
  ]);
  await db.insert(stockOzonReceipts).values({ ...receipt(22, 'backfill', '9099'), sku: futureSku });
  await db.update(stockOzonChecks).set({ receiptsFrom: d(-5), receiptsThrough: today })
    .where(and(eq(stockOzonChecks.tenantId, tenantId), eq(stockOzonChecks.accountId, accountId)));
  const backfillPreview = await reconcileOzonStock(ctx);
  assert.equal(backfillPreview.pending.filter(r => r.posting === 'backfill').length, 2);
  expectReview(backfillPreview, 'before-count', 'recount');
  expectReview(backfillPreview, 'during-count', 'recount');
  const backfilled = await reconcile();
  assert.deepEqual([backfilled.counters.writtenSales, backfilled.counters.writtenReturns], [1, 1]);
  assert.equal(await projected(), 0);
  assert.equal((await countAt(2)).qty, 15);
  expectReview(backfilled, 'before-count', 'recount');
  assert.equal((await reconcile()).counters.writtenSales, 0);
  const dated = (await bookings()).filter(r => r.sku === futureSku).sort((a, b) => a.day.localeCompare(b.day));
  const byDay = await Promise.all(dated.map(async r => (await moves(r.docId))[0]));
  assert.deepEqual(byDay.map(m => m.valueDeltaKopecks), [-4242, 4242, -4242]);
  assert.equal(byDay[1].returnOfMoveId, byDay[0].id);

  step = 'a matching physical count protects against late postings without recording fictitious moves';
  const verifiedCount: DocPayload = { ...count, docDate: d(24), lines: [
    { itemId: countedItem, direction: 'out', qty: 0, countedQty: 15 },
    { itemId: future, direction: 'in', qty: 0, countedQty: 0 },
  ] };
  await assert.rejects(createAndPostDoc(ctx, { ...verifiedCount, lines: [
    { ...verifiedCount.lines[0], countedQty: 16 },
  ] }), { code: 'wrong_status' });
  await assert.rejects(createAndPostDoc(ctx, { kind: 'purchase', docDate: d(24),
    lines: [{ itemId: countedItem, qty: 0, unitPriceKopecks: 1 }] }), { code: 'bad_request' });
  const nonce = randomUUID();
  const beforeSubmitted = await docCount();
  const retryCount = () => createAndPostDoc(ctx, verifiedCount, undefined, nonce);
  const [verified, retried] = await Promise.all([retryCount(), retryCount()]);
  assert.equal(retried.docId, verified.docId);
  assert.equal(await docCount(), beforeSubmitted + 1);
  await assert.rejects(createAndPostDoc(ctx, { ...verifiedCount, comment: 'changed' }, undefined, nonce),
    { code: 'wrong_status' });
  for (const day of [23, 24]) await assert.rejects(createAndPostDoc(ctx, { kind: 'purchase', docDate: d(day),
    lines: [{ itemId: countedItem, qty: 3, unitPriceKopecks: 10_000 }] }), { code: 'wrong_status' });
  await assert.rejects(voidDoc(ctx, laterPurchase.docId), { code: 'wrong_status' });
  assert.equal((await moves(verified.docId)).length, 0);
  assert.equal((await countAt(24)).qty, 15);
  await db.insert(ozonAccruals).values(event(23, 'protected', 1, 'fbs', priorSku));
  expectReview(await reconcile(), 'protected', 'recount');
  assert.equal((await countAt(24)).qty, 15);
  await voidDoc(ctx, verified.docId);
  await assert.rejects(retryCount(), { code: 'wrong_status' });
  assert.equal((await reconcile()).counters.writtenSales, 1);
  assert.equal((await countAt(24)).qty, 14);
  expectReview(await reconcile(), 'before-count', 'recount');

  step = 'a disputed receipt cannot fund a new sale until a physical recount or revalidation';
  const cautious = (await createStockItem(ctx, { sku: 'DISPUTED' })).id;
  const cautionSku = '700000016';
  await db.insert(stockItemLinks).values({
    tenantId, accountId, itemId: cautious, channel: 'ozon', scopeKey: accountId,
    externalSku: cautionSku, externalId: 'DISPUTED',
  });
  await createAndPostDoc(ctx, { kind: 'opening', docDate: d(20), lines: [{ itemId: cautious, qty: 1, unitPriceKopecks: 100 }] });
  await db.insert(ozonAccruals).values([event(21, 'checked', 1, 'fbs', cautionSku), event(22, 'checked', -1, 'fbs', cautionSku)]);
  await db.insert(stockOzonReceipts).values({ ...receipt(22, 'checked', '9100'), sku: cautionSku });
  assert.equal((await reconcile()).counters.writtenReturns, 1);
  const statusOfReceipt = async (status: string) => db.update(stockOzonReceipts).set({ status }).where(and(
    eq(stockOzonReceipts.tenantId, tenantId), eq(stockOzonReceipts.accountId, accountId), eq(stockOzonReceipts.returnId, '9100')));
  await statusOfReceipt('UnverifiedSellerReceipt');
  await db.insert(ozonAccruals).values(event(24, 'dependent', 1, 'fbs', cautionSku));
  const disputed = await reconcile();
  expectReview(disputed, 'checked', 'conflict');
  expectReview(disputed, 'dependent', 'shortage');
  assert.equal(disputed.counters.writtenSales, 0);
  await statusOfReceipt('ReceivedBySeller');
  assert.equal((await reconcileOzonStock(ctx)).pending.filter(r => r.posting === 'dependent').length, 1);
  await statusOfReceipt('UnverifiedSellerReceipt');
  await createAndPostDoc(ctx, { ...count, docDate: d(23),
    lines: [{ itemId: cautious, direction: 'out', qty: 0, countedQty: 1 }] });
  assert.equal((await reconcile()).counters.writtenSales, 1);
  assert.equal((await catalog()).items.get(cautious)?.own, 0);

  step = 'scope and zero-price protection for balance, expiry and unit cards';
  const gift = (await createStockItem(ctx, { sku: 'GIFT' })).id;
  const separate = (await createStockItem(ctx, { sku: 'TWO-BASES' })).id;
  await createAndPostDoc(ctx, { kind: 'purchase', docDate: d(14), costBasis: 'gross', lines: [
    { itemId: gift, qty: 2, unitPriceKopecks: 0, expiresAt: addDays(today, 5) },
    { itemId: separate, qty: 1, unitPriceKopecks: 1000, expiresAt: addDays(today, 6) },
  ] });
  await createAndPostDoc(ctx, { kind: 'purchase', docDate: d(15), costBasis: 'net',
    lines: [{ itemId: separate, qty: 1, unitPriceKopecks: 800 }] });
  const expiring = await getExpiringBatches(ctx);
  assert.equal(expiring.rows.find((r) => r.itemId === gift)?.noCost, false);
  assert.equal(expiring.rows.find((r) => r.itemId === separate)?.noCost, true);
  const [testCard] = await db.update(unitProducts).set({ costSource: 'inventory', costKopecks: 789 })
    .where(and(eq(unitProducts.tenantId, tenantId), eq(unitProducts.id, unlinked.id))).returning();
  const keepCost = async () => assert.equal((await db.select().from(unitProducts).where(and(
    eq(unitProducts.tenantId, tenantId), eq(unitProducts.id, testCard.id))))[0].costKopecks, 789);
  await applyCostWriteback(ctx, db, []);
  await keepCost();
  await applyCostWriteback(ctx, db, [gift]);
  await keepCost();
  const { marketplaceAccounts } = await import('@/lib/db/schema');
  await db.update(marketplaceAccounts).set({ status: 'disabled' }).where(and(
    eq(marketplaceAccounts.tenantId, tenantId), eq(marketplaceAccounts.id, accountId)));
  await applyCostWriteback(ctx);
  await keepCost();

  step = 'selected expiry lot, pool rounding and stale preview';
  const expiryItem = (await createStockItem(ctx, { sku: 'EXPIRY' })).id;
  await createAndPostDoc(ctx, { kind: 'purchase', docDate: d(2), lines: [
    { itemId: expiryItem, qty: 1, unitPriceKopecks: 1001, expiresAt: addDays(today, -1) },
  ] });
  await createAndPostDoc(ctx, { kind: 'purchase', docDate: d(3), lines: [
    { itemId: expiryItem, qty: 2, unitPriceKopecks: 1000, expiresAt: addDays(today, 1) },
  ] });
  const expiryLots = async () => (await getExpiringBatches(ctx)).rows.filter(r => r.itemId === expiryItem);
  const [earlier, later] = await expiryLots();
  assert.equal(later.valueKopecks, 2001);
  const expiredLoss: DocPayload = { kind: 'writeoff', docDate: today, reason: 'expired',
    lines: [{ itemId: expiryItem, qty: 2 }] };
  const target = { batchId: later.batchId, valueKopecks: 2001 };
  await assert.rejects(createAndPostDoc(ctx, expiredLoss, { ...target, valueKopecks: 2000 }), { code: 'wrong_status' });
  await assert.rejects(createAndPostDoc(ctx, expiredLoss, { ...target, batchId: earlier.batchId }), { code: 'wrong_status' });
  assert.equal((await expiryLots()).length, 2);
  const postedLoss = await createAndPostDoc(ctx, expiredLoss, target);
  const [consumed] = await moves(postedLoss.docId);
  assert.deepEqual(consumed.lotAlloc, [{ batchId: later.batchId, qty: 2 }]);
  assert.equal(consumed.valueDeltaKopecks, -2001);
  assert.deepEqual((await expiryLots()).map(r => r.batchId), [earlier.batchId]);
  await assert.rejects(createAndPostDoc(ctx, expiredLoss, target), { code: 'wrong_status' });

  step = 'verified day without new accruals still checks physical receipts';
  const { syncAccrualsStage } = await import('@/lib/marketplaces/ozon/sync/accruals');
  let receiptRequests = 0;
  const zeroDay = (complete: boolean) => syncAccrualsStage({
    ...other, overrideFromDate: d(1), overrideToDate: d(1),
    client: { async post(path: string) {
      if (path.endsWith('/accrual/types')) return { accrual_types: [] };
      if (path.endsWith('/accrual/by-day')) return complete ? { accruals: [], last_id: '' } : {};
      assert.equal(path, '/v1/returns/list');
      receiptRequests++;
      return { has_next: false, returns: [] };
    } },
  } as unknown as Parameters<typeof syncAccrualsStage>[0]);
  assert.equal((await zeroDay(false)).ok, false);
  assert.equal(receiptRequests, 0);
  const emptyDayResult = await zeroDay(true);
  assert.equal(emptyDayResult.ok, true, emptyDayResult.error);
  assert(receiptRequests > 0);
  assert.equal((await lastReceiptCheck(other, db))?.receiptsThrough, today);

  step = 'cashflow paging and category boundaries';
  const { transactions, categories } = await import('@/lib/db/schema/transactions');
  const { listTransactions, listTransactionsWithCategory, validCashCategory } = await import('@/lib/cashflow/queries');
  const [expense] = await db.insert(categories).values({ tenantId, name: 'Packaging', type: 'expense' }).returning();
  assert.equal(await validCashCategory(tenantId, expense.id, 'expense'), true);
  assert.equal(await validCashCategory(tenantId, expense.id, 'income'), false);
  assert.equal(await validCashCategory(other.tenantId, expense.id), false);
  const sample = { tenantId, type: 'expense', occurredAt: new Date(d(1) + 'T10:15:30.123Z'), categoryId: expense.id };
  await db.insert(transactions).values(Array.from({ length: 5 }, (_, i) => ({ ...sample, amount: i + 1 })));
  // Deliberately malformed historical reference, as could have been inserted by an old client.
  await db.insert(transactions).values({ ...sample, tenantId: other.tenantId, amount: 10 });
  assert.equal((await listTransactionsWithCategory({ tenantId: other.tenantId }))[0].categoryName, null);
  for (const load of [listTransactions, listTransactionsWithCategory]) {
    const first = await load({ tenantId, limit: 3 });
    const last = first[2];
    const next = await load({ tenantId, cursorOccurredAt: last.occurredAt, cursorId: last.id });
    assert.equal(next.length, 2);
    assert.equal(new Set([...first, ...next].map(t => t.id)).size, 5);
  }

  step = 'last positive pool of a depleted day';
  const empty = (await createStockItem(ctx, { sku: 'DEPLETED' })).id;
  for (const [day, unitPriceKopecks] of [[0, 10000], [1, 30000]]) await createAndPostDoc(ctx, {
    kind: 'purchase', docDate: d(day), lines: [{ itemId: empty, qty: 1, unitPriceKopecks }],
  });
  await createAndPostDoc(ctx, { kind: 'writeoff', docDate: d(1), reason: 'damaged',
    lines: [{ itemId: empty, qty: 2, direction: 'out' }] });
  const depleted = (await loadCostCatalog(tenantId, db, true)).items.get(empty);
  assert.equal(itemPrice(depleted, d(0))?.kopecks, 10000);
  assert.equal(itemPrice(depleted, d(1))?.kopecks, 20000);
  assert.equal(itemPrice(depleted, today)?.kopecks, 20000);
  assert.equal(itemPrice((await catalog()).items.get(empty), today)?.kopecks, 20000);
}

main().catch((err: unknown) => {
  // Do not print a connection URL, query, bind values, or raw driver error.
  const location = err instanceof Error && err.stack?.match(/check-stock-ozon-db\.ts:\d+:\d+/)?.[0];
  const code = (err as { cause?: { code?: unknown } })?.cause?.code;
  const state = typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? ' SQLSTATE ' + code : '';
  console.error('FAILED: ' + step + ' (' + (location || 'fixture') + ')' + state);
  process.exitCode = 1;
});
