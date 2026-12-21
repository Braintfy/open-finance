// PURPOSE: Test FBS dispute evidence, stable case history, replay and tenant isolation on disposable PostgreSQL.
// Run with a loopback test DATABASE_URL and --local-test. Leaves fbs-cases-* (11 automatic + 2 open) for browser checks.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { DB } from '@/lib/db/client';
import type { NewOzonAccrual } from '@/lib/db/schema/marketplaces';
import type { StockShop } from '@/lib/stock/ozon-evidence';

const database = 'openfinance_warehouse_test';
let step = 'require --local-test, loopback and the disposable warehouse database';

async function main() {
  assert.deepEqual(process.argv.slice(2), ['--local-test']);
  assert.notEqual(process.env.NODE_ENV, 'production');
  const raw = process.env.DATABASE_URL;
  assert(raw && !/[?#\s]/.test(raw));
  const url = new URL(raw);
  assert(['postgres:', 'postgresql:'].includes(url.protocol));
  assert(['127.0.0.1', 'localhost'].includes(url.hostname));
  assert.equal(url.pathname, '/' + database);
  assert(!url.port || Number(url.port) > 0);
  url.hostname = '127.0.0.1';
  url.port ||= '5432';
  Object.assign(process.env, { DATABASE_URL: url.href, NODE_ENV: 'test', TZ: 'Europe/Moscow', PGDEBUG: '' });
  const { db } = await import('@/lib/db/client');
  try {
    const [target] = await db.execute<{ name: string; zone: string }>(
      sql`SELECT current_database() AS name, current_setting('TimeZone') AS zone`,
    );
    assert.equal(target.name, database);
    assert.equal(target.zone, 'Europe/Moscow');
    await run(db);
    console.log('OK: FBS cases, replay and isolation. Synthetic fbs-cases-* tenant retained for UI.');
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

async function fixture(db: DB, prefix: string): Promise<StockShop> {
  const { tenants, users, memberships, marketplaceAccounts } = await import('@/lib/db/schema');
  const tenantId = randomUUID(), userId = randomUUID(), accountId = randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(tenants).values({ id: tenantId, name: 'FBS · ' + prefix, slug: prefix + tenantId });
    await tx.insert(users).values({ id: userId, email: userId + '@example.invalid' });
    await tx.insert(memberships).values({ userId, tenantId, role: 'owner' });
    await tx.insert(marketplaceAccounts).values({
      id: accountId, tenantId, userId, marketplace: 'ozon', name: 'Тестовый магазин FBS',
      clientId: 'fixture', apiKeyEnc: '', status: 'active',
    });
  });
  return { tenantId, userId, accountId };
}

async function run(db: DB) {
  const { ozonAccruals, ozonOrders, stockOzonReceipts, stockOzonPostings } = await import('@/lib/db/schema');
  const { stockOzonCases } = await import('@/lib/db/schema/stock-cases');
  const { reconcileOzonStock } = await import('@/lib/stock/ozon-sync');
  const { refreshReceiptEvidence } = await import('@/lib/stock/ozon-evidence');
  const { todayIsoDate } = await import('@/lib/stock/queries');
  const { addDays } = await import('@/lib/metrics/period');
  const today = todayIsoDate();
  const day = (ago: number) => addDays(today, -ago);
  const stamp = (ago: number) => new Date(day(ago) + 'T00:10:00+03:00');
  const sku = 711;
  const receipt = (id: number, posting: string, ago: number, type: string, status: string) => ({
    id, schema: 'Fbs', posting_number: posting, product: { sku, quantity: 1 }, type,
    visual: { change_moment: stamp(ago).toISOString(), status: { sys_name: status } },
  });
  const evidence = [
    receipt(1, 'split', 33, 'PartialReturn', 'ReceivedBySeller'),
    receipt(2, 'split', 33, 'PartialReturn', 'ReceivedBySeller'),
    receipt(3, 'single', 20, 'PartialReturn', 'ReceivedBySeller'),
    receipt(4, 'double', 18, 'PartialReturn', 'ReceivedBySeller'),
    receipt(5, 'lost', 17, 'Cancellation', 'PotentiallyLost'),
    receipt(6, 'waiting', 27, 'FullReturn', 'WaitingShipment'),
    receipt(7, 'waiting', 62, 'FullReturn', 'ReceivedBySeller'),
    receipt(8, 'outside', 65, 'ClientReturn', 'ReceivedBySeller'),
    ...Array.from({ length: 7 }, (_, i) => receipt(i + 10, 'util-' + i, 18, 'Cancellation', 'Utilized')),
  ];
  const refresh = (ctx: StockShop, data: typeof evidence | null) => refreshReceiptEvidence({
    ...ctx, client: {
      async post(path: string, body: { filter: { visual_status_change_moment: { time_from: string; time_to: string } } }) {
        assert.equal(path, '/v1/returns/list');
        if (!data) throw new Error('Synthetic failure');
        const range = body.filter.visual_status_change_moment;
        return { has_next: false, returns: data.filter(({ visual: v }) =>
          v.change_moment >= range.time_from && v.change_moment <= range.time_to) };
      },
    },
  } as unknown as Parameters<typeof refreshReceiptEvidence>[0]);

  const sale = ({ tenantId, accountId }: StockShop, posting: string, ago: number, units: number): NewOzonAccrual => {
    const money = { amount: String(100 * units), currency: 'RUB' };
    return {
      tenantId, accountId, accrualDate: day(ago), seq: 1, accrualId: 1_000 + ago, lineNo: 0, lineKind: 'total',
      accrualTypeId: 0, accruedCategory: 'POSTING', amountKopecks: units * 10_000, currency: 'RUB',
      deliverySchema: 'fbs', postingNumber: posting, raw: { posting: { products: [{
        sku, quantity: Math.abs(units), commission: { sale_price: money, sale_amount: money },
      }] } },
    };
  };
  const saved = (ctx: StockShop) => db.select().from(stockOzonCases).where(and(
    eq(stockOzonCases.tenantId, ctx.tenantId), eq(stockOzonCases.accountId, ctx.accountId),
  )).orderBy(stockOzonCases.returnId);
  const noBookings = async (ctx: StockShop) => assert.equal((await db.select().from(stockOzonPostings)
    .where(and(eq(stockOzonPostings.tenantId, ctx.tenantId), eq(stockOzonPostings.accountId, ctx.accountId)))).length, 0);
  const seed = async (ctx: StockShop) => {
    const { tenantId, accountId } = ctx;
    const order = (postingNumber: string, quantity: number, ago: number) => ({
      tenantId, accountId, scheme: 'fbs' as const, postingNumber, orderCreatedAt: stamp(ago), status: 'delivering',
      raw: { posting_number: postingNumber, products: [{ sku, quantity }] },
      // The normalized copy is not the authority for original quantities.
      items: [{ sku, quantity: 999 }],
    });
    await db.insert(ozonOrders).values([
      order('split', 3, 55), order('single', 2, 50), order('double', 3, 50),
      order('waiting', 2, 75), order('lost', 1, 45), order('util-0', 1, 80),
    ]);
    await db.insert(ozonAccruals).values([
      ...Array.from({ length: 119 }, (_, i): NewOzonAccrual => ({
        tenantId, accountId, accrualDate: day(i + 1), seq: 0, lineNo: 0, lineKind: 'total',
        accrualId: i + 1, accrualTypeId: 0, accruedCategory: 'NON_ITEM', amountKopecks: 0, currency: 'RUB', raw: {},
      })),
      sale(ctx, 'split', 45, 1), sale(ctx, 'single', 26, 1), sale(ctx, 'double', 24, 2),
    ]);
    assert.equal(await refresh(ctx, evidence), evidence.length);
    const preview = await reconcileOzonStock(ctx, false, true, { tab: 'review', kind: 'cases', page: 1, q: '' });
    assert.equal((await saved(ctx)).length, 0);
    assert.equal(preview.found, 2);
    assert.deepEqual(preview.review.map((r) => r.posting).sort(), ['lost', 'waiting']);
    const waiting = preview.review.find((r) => r.posting === 'waiting')!.assessment!.latest;
    assert.deepEqual([waiting.ordered, waiting.received, waiting.firstReceivedDay], [2, 1, day(62)]);
    assert.equal(preview.automaticCount, 11);
    const result = await reconcileOzonStock(ctx, true);
    assert.equal(result.caseCount, 2);
    assert.equal(result.automaticCount, 11);
    assert(!result.review.some((r) => r.posting === 'outside'));
    const first = await saved(ctx);
    assert.equal(first.length, 13);
    await reconcileOzonStock(ctx, true);
    assert.deepEqual(await saved(ctx), first);
    const filter = await reconcileOzonStock(ctx, false, true, { tab: 'automatic', kind: 'all', page: 1, q: 'split' });
    assert.equal(filter.found, 2);
    assert(filter.automatic.every((r) => r.assessment?.latest.sold === 1 && r.assessment.latest.received === 2));
    await noBookings(ctx);
  };

  step = '11 automatic and two unresolved, no preview writes, replay and exact counts';
  const ui = await fixture(db, 'fbs-cases-');
  await seed(ui);
  step = 'cross-tenant isolation and independent same-numbered returns';
  const ctx = await fixture(db, 'fbs-control-');
  assert.equal((await reconcileOzonStock(ctx)).caseCount, 0);
  await assert.rejects(reconcileOzonStock({ ...ctx, accountId: ui.accountId }, true), { code: 'not_found' });
  await seed(ctx);
  step = 'stale, missing and restored source statuses';
  const before = await saved(ctx);
  await assert.rejects(refresh(ctx, null));
  assert.equal((await reconcileOzonStock(ctx, true, false)).automaticCount, 0);
  assert.deepEqual(await saved(ctx), before);
  await refresh(ctx, evidence.filter((r) => ![1, 10].includes(r.id)));
  assert.equal((await reconcileOzonStock(ctx, true)).automaticCount, 8);
  await refresh(ctx, evidence);
  assert.equal((await reconcileOzonStock(ctx, true)).automaticCount, 11);

  step = 'later authoritative status keeps the original reason';
  const changed = evidence.map((r) => r.id === 5 ? receipt(5, 'lost', 1, 'Cancellation', 'Utilized') : r);
  await refresh(ctx, changed);
  assert.equal((await reconcileOzonStock(ctx, true)).automaticCount, 12);
  const after = await saved(ctx);
  assert.equal(after.length, 13);
  const lost = after.find((r) => r.returnId === '5')!;
  assert.deepEqual([lost.initial.reason, lost.latest.reason], ['lost', 'utilized']);

  step = 'previously closed cancellation missing from a complete overlapping refresh';
  const closed = evidence.map((r) => r.id === 5 ? receipt(5, 'lost', 0, 'Cancellation', 'ReturnedToOzon') : r);
  await refresh(ctx, closed);
  assert.equal((await reconcileOzonStock(ctx, true)).automaticCount, 12);
  assert.equal((await saved(ctx)).find(r => r.returnId === '5')!.latest.reason, 'closed');
  await refresh(ctx, closed.filter(r => r.id !== 5));
  assert.equal((await reconcileOzonStock(ctx, true)).automaticCount, 11);
  assert.equal((await saved(ctx)).find(r => r.returnId === '5')!.latest.reason, 'incomplete');
  await refresh(ctx, closed);
  assert.equal((await reconcileOzonStock(ctx, true)).automaticCount, 12);
  step = 'tracked cases cross the 35-day boundary without importing unrelated history';
  await db.update(stockOzonReceipts).set({ changedAt: stamp(40) }).where(and(
    eq(stockOzonReceipts.tenantId, ctx.tenantId), eq(stockOzonReceipts.accountId, ctx.accountId),
    sql`${stockOzonReceipts.returnId} IN ('1','2','6')`,
  ));
  const older = await reconcileOzonStock(ctx, true);
  assert(older.review.some((r) => r.posting === 'waiting' && r.day < older.from));
  assert.equal(older.automaticCount, 12);
  assert.equal(older.caseCount, 1);
  step = 'late refund reopens a previous non-buyout, no new movement';
  await db.insert(ozonAccruals).values(sale(ctx, 'split', 1, -1));
  const final = await reconcileOzonStock(ctx, true);
  assert.equal(final.automaticCount, 10);
  assert.equal(final.caseCount, 3);
  await noBookings(ctx);
  assert.equal((await reconcileOzonStock(ui)).automaticCount, 11);
  step = 'first import with a refund on a different unit must not reverse a sold unit';
  const inventory = await fixture(db, 'fbs-stocked-');
  const { tenantId, accountId } = inventory;
  const { ensureStockSetup } = await import('@/lib/stock/queries');
  const { createStockItem } = await import('@/lib/stock/items');
  const { createAndPostDoc } = await import('@/lib/stock/posting');
  const { stockItemLinks } = await import('@/lib/db/schema');
  const { loadCostCatalog } = await import('@/lib/stock/cost-catalog');
  await ensureStockSetup(inventory);
  const itemId = (await createStockItem(inventory, { sku: 'PHYSICAL' })).id;
  await db.insert(stockItemLinks).values({
    tenantId, itemId, channel: 'ozon', scopeKey: accountId, accountId, externalId: 'kit', externalSku: String(sku),
  });
  await createAndPostDoc(inventory, { kind: 'opening', docDate: day(12), lines: [{ itemId, qty: 10, unitPriceKopecks: 100 }] });
  await db.insert(ozonOrders).values({
    tenantId, accountId, scheme: 'fbs', postingNumber: 'two', orderCreatedAt: stamp(10), status: 'delivered',
    raw: { posting_number: 'two', products: [{ sku, quantity: 2 }] },
  });
  await db.insert(ozonAccruals).values([
    ...Array.from({ length: 15 }, (_, i): NewOzonAccrual => ({
      tenantId, accountId, accrualDate: day(i + 1), seq: 0, lineNo: 0, lineKind: 'total',
      accrualId: i + 1, accrualTypeId: 0, accruedCategory: 'NON_ITEM', amountKopecks: 0, currency: 'RUB', raw: {},
    })),
    sale(inventory, 'two', 8, 1), sale(inventory, 'two', 1, -1),
  ]);
  await refresh(inventory, [
    receipt(88, 'two', 6, 'PartialReturn', 'ReceivedBySeller'),
    receipt(89, 'util', 5, 'Cancellation', 'Utilized'),
  ]);
  const imported = await reconcileOzonStock(inventory, true);
  assert.equal(imported.caseCount, 2);
  assert.equal(imported.automaticCount, 0);
  assert.equal((await saved(inventory)).find(r => r.returnId === '89')!.latest.reason, 'loss');
  const booked = await db.select().from(stockOzonPostings).where(and(
    eq(stockOzonPostings.tenantId, tenantId), eq(stockOzonPostings.accountId, accountId),
  ));
  assert.deepEqual(booked.map(row => [row.returnId, row.qty]), [['', 1]]);
  assert.equal((await loadCostCatalog(tenantId)).items.get(itemId)?.own, 9);
  assert.equal((await reconcileOzonStock(inventory, true)).caseCount, 2);
  assert.equal((await loadCostCatalog(tenantId)).items.get(itemId)?.own, 9);
}

main().catch((error: unknown) => {
  const line = error instanceof Error ? error.stack?.match(/check-stock-cases-db\.ts:(\d+)/)?.[1] : null;
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  console.error('FBS case fixture failed during ' + step, line ?? '', /^[A-Z0-9_]+$/.test(code) ? code : '');
  process.exitCode = 1;
});
