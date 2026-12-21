// PURPOSE: Verify the site pin, permissions, freshness, optimistic locks and pause races on disposable PostgreSQL only.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import type { SiteFeed } from '@/lib/store-inventory/snapshot';
import type { SitePage, SiteStatus } from '@/lib/store-inventory/contract';

const dbName = 'openfinance_warehouse_test';
let step = 'require --local-test with a loopback disposable warehouse database';

async function main() {
  assert.deepEqual(process.argv.slice(2), ['--local-test']);
  assert.notEqual(process.env.NODE_ENV, 'production');
  const raw = process.env.DATABASE_URL;
  assert(raw && !/[?#\s]/.test(raw));
  const url = new URL(raw);
  assert(['postgres:', 'postgresql:'].includes(url.protocol));
  assert(['127.0.0.1', 'localhost'].includes(url.hostname));
  assert.equal(url.pathname, '/' + dbName);
  url.hostname = '127.0.0.1';
  url.port ||= '5432';
  const home = await mkdtemp(join(tmpdir(), 'of-fixture-'));
  Object.assign(process.env, { DATABASE_URL: url.href, NODE_ENV: 'test', TZ: 'Europe/Moscow', HOME: home, USERPROFILE: home });
  assert.equal(homedir(), home);
  const { db } = await import('@/lib/db/client');
  const { users, memberships, tenants, stockItems, stockItemLinks, marketplaceAccounts, ozonWarehouseStocks,
    stockSiteSources: sources, stockSiteLinks: links } = await import('@/lib/db/schema');
  const { readSite, editSite, refreshStorefront } = await import('@/lib/store-inventory/queries');
  const { syncSiteStock } = await import('@/lib/store-inventory/pull');
  const { siteDirectory, siteTenant } = await import('@/lib/store-inventory/pin');
  assert.equal(siteDirectory, join(home, '.openfinance-sites', 'restoremind'));
  try {
    const [target] = await db.execute(sql`select current_database() as db`);
    assert.equal(target.db, dbName);
    step = 'synthetic principals';
    const tenantId = randomUUID(), userId = randomUUID(), accountId = randomUUID(), itemId = randomUUID();
    const other = randomUUID(), viewerId = randomUUID(), otherItem = randomUUID();
    const ctx = { tenantId, userId };
    const viewer = { tenantId, userId: viewerId };
    for (const id of [tenantId, other]) await db.insert(tenants).values({ id, slug: 'site-' + id, name: 'Test' });
    for (const id of [userId, viewerId]) await db.insert(users).values({ id, email: id + '@example.invalid' });
    await db.insert(memberships).values([{ ...ctx, role: 'owner' }, { ...viewer, role: 'viewer' },
      { tenantId: other, userId, role: 'owner' }]);
    await db.insert(marketplaceAccounts).values({
      ...ctx, id: accountId, marketplace: 'ozon', clientId: 'fixture', apiKeyEnc: '', name: 'Fixture', status: 'active',
    });
    await db.insert(stockItems).values([{ ...ctx, id: itemId, sku: 'unit' }, { tenantId: other, userId, id: otherItem, sku: 'unit' }]);
    await db.insert(stockItemLinks).values({
      tenantId, accountId, itemId, channel: 'ozon', scopeKey: accountId, externalId: 'kit', externalSku: '700', qtyPerUnit: 3,
    });
    await db.insert(ozonWarehouseStocks).values([
      { tenantId, accountId, sku: '700', offerId: 'kit', warehouseId: 733, warehouseName: 'test', source: 'FBS' },
      { tenantId, accountId, sku: '701', offerId: 'kit', warehouseId: 733, warehouseName: 'test', source: 'FBO' },
    ]);
    const status = async (who = ctx) => await readSite(who, { view: 'status' }) as SiteStatus;
    const groups = async (who = ctx) => await readSite(who, { view: 'pools', filter: 'all', q: '', page: 1 }) as SitePage;
    const toggle = async (s: SiteStatus, who = ctx) => editSite(who, { action: s.enabled ? 'pause' : 'connect', scope: s.scope, revision: s.revision });
    step = 'tenant pin and permissions';
    assert.equal((await status()).configured, false);
    await assert.rejects(toggle(await status()));
    await mkdir(siteDirectory, { mode: 0o700, recursive: true });
    const pinFile = join(siteDirectory, 'tenant.json');
    const pin = { site: 'restoremind', tenantId };
    await writeFile(pinFile, JSON.stringify({ ...pin, host: 'bad' }), { mode: 0o600, flag: 'wx' });
    assert.equal(await siteTenant(), null);
    await writeFile(pinFile, JSON.stringify(pin), { mode: 0o600 });
    assert.equal(await siteTenant(), tenantId);
    assert.equal((await status(viewer)).canEdit, false);
    await assert.rejects(toggle(await status(viewer), viewer));
    const elsewhere = { tenantId: other, userId };
    await assert.rejects(toggle(await status(elsewhere), elsewhere));
    await assert.rejects(toggle(await status(elsewhere)));
    let calls = 0;
    const now = Math.floor(Date.now() / 1000);
    const feed: SiteFeed = {
      schema: 1, site: 'restoremind', generatedAt: now - 15, pools: [{
        poolId: 'p', siteOnly: false, shared: false, warehouseId: '733', label: 'Kit', offerId: 'kit',
        source: 'ozon', status: 'ready', websiteAvailable: 3, held: 1, shortfall: 0, pendingReturns: 0,
        ozonAvailable: 4, observedAt: now - 30, mappings: [{ productId: 'kit', variantId: null }],
      }],
    };
    const bytes = (data: unknown) => Buffer.from(JSON.stringify(data));
    const read = async () => { calls++; return bytes(feed); };
    const pull = async (f = read) => {
      await new Promise(r => setTimeout(r, 5));
      return syncSiteStock(tenantId, f);
    };
    assert.equal(await pull(), 'disabled');
    assert.equal(calls, 0);
    const before = await status();
    const results = await Promise.allSettled([toggle(before), toggle(before)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal((await status()).stale, true);
    step = 'last known snapshot and replay';
    assert.equal(await pull(), 'ok');
    assert.equal(await pull(), 'ok');
    assert.equal(await pull(async () => bytes({ ...feed, generatedAt: now - 16 })), 'behind');
    assert.equal(await pull(async () => bytes({ ...feed, pools: [{ ...feed.pools[0], websiteAvailable: 7 }] })), 'invalid');
    assert.equal(await pull(async () => bytes({ ...feed, leaked: true })), 'invalid');
    assert.equal(await pull(async () => { throw new Error('sensitive'); }), 'connection');
    assert(!JSON.stringify(await status()).includes('sensitive'));
    assert.equal((await groups()).rows[0].websiteAvailable, 3);
    assert.equal((await groups(elsewhere)).rows.length, 0);
    assert.equal(await pull(), 'ok');
    step = 'exact FBS only, revisions, local links';
    const base = await groups();
    const [row] = base.rows;
    assert.equal(row.suggested?.qty, 3);
    assert.equal(row.suggested.own, null);
    const { scope, revision } = base.status;
    step = 'storefront projection, manager guard and failure isolation';
    const { readStorefront } = await import('@/lib/store-inventory/storefront-cache');
    const original = global.fetch;
    let reads = 0;
    try {
      global.fetch = async () => {
        reads++;
        return Response.json([{
          id: 'kit', name: 'Test', sku: 'kit', dosage: null, capsules: 60, form: null, variants: [],
          stock: 900, price: 1000, ignored: 'private-field',
        }]);
      };
      const refresh = { action: 'catalog' as const, scope, revision };
      await assert.rejects(refreshStorefront(elsewhere, { ...refresh, scope: (await status(elsewhere)).scope }));
      await assert.rejects(refreshStorefront(viewer, { ...refresh, scope: (await status(viewer)).scope }));
      await assert.rejects(refreshStorefront(ctx, { ...refresh, revision: randomUUID() }));
      assert.equal(reads, 0);
      await refreshStorefront(ctx, refresh);
      assert.equal(reads, 1);
      assert.equal(await readStorefront(other), null);
      const check = (await groups()).rows[0];
      assert.equal(check.fingerprint, row.fingerprint);
      assert.equal(check.websiteAvailable, 3);
      assert.equal(check.suggested?.qty, 3);
      assert.equal(check.comparison?.match, 'same');
      assert(!JSON.stringify(check).includes('private-field'));
      assert.equal((await groups(viewer)).rows[0].comparison, undefined);
      const reply = (sku: string) => Response.json([{
        id: 'kit', name: 'Test', sku, dosage: null, capsules: 60, form: null, variants: [],
      }]);
      let unblock!: (r: Response) => void;
      let started!: () => void;
      const pending = new Promise<Response>(resolve => { unblock = resolve; });
      const first = new Promise<void>(resolve => { started = resolve; });
      global.fetch = async () => { started(); return pending; };
      const early = refreshStorefront(ctx, refresh);
      await first;
      await new Promise(resolve => setTimeout(resolve, 10));
      global.fetch = async () => reply('kit');
      await refreshStorefront(ctx, refresh);
      unblock(reply('earlier'));
      await early;
      assert.equal((await groups()).rows[0].comparison?.match, 'same');
      global.fetch = async () => Response.json({ invalid: true });
      await assert.rejects(refreshStorefront(ctx, refresh));
      assert.equal((await groups()).rows[0].comparison?.match, 'same');
    } finally { global.fetch = original; }
    step = 'exact FBS only, revisions, local links';
    const initial = { scope, revision, linkRevision: null, fingerprint: row.fingerprint, poolId: 'p' };
    const manual = { ...initial, action: 'link' as const, kind: 'item' as const, id: itemId, qty: 2 };
    await assert.rejects(editSite(ctx, { ...manual, id: otherItem }));
    await assert.rejects(editSite(ctx, { ...manual, kind: 'ozon', id: row.suggested.id }));
    await assert.rejects(editSite(viewer, { ...manual, scope: (await status(viewer)).scope }));
    await editSite(ctx, { ...manual, kind: 'ozon', id: row.suggested.id, qty: 3 });
    await assert.rejects(editSite(ctx, manual));
    const [linked] = (await groups()).rows;
    assert.equal(linked.linked?.kind, 'ozon');
    await editSite(ctx, { ...manual, linkRevision: linked.linkRevision });
    const [changed] = (await groups()).rows;
    assert.equal(changed.linked?.qty, 2);
    step = 'expired observation, unlink while paused, stale in-flight responses';
    assert.equal(await pull(async () => bytes({ ...feed, generatedAt: now - 5, pools: [{ ...feed.pools[0], observedAt: now - 900 }] })), 'ok');
    const expired = await groups();
    assert.equal(expired.status.stale, false);
    assert.equal(expired.rows[0].status, 'stale');
    await assert.rejects(editSite(ctx, { ...manual, qty: 4, linkRevision: changed.linkRevision }));
    assert.equal(await pull(async () => { await toggle(await status()); return bytes({ ...feed, generatedAt: now }); }), 'superseded');
    assert.equal(await pull(), 'disabled');
    const paused = await status();
    assert.equal(paused.enabled, false);
    await editSite(ctx, { ...initial, action: 'unlink', revision: paused.revision, linkRevision: changed.linkRevision });
    assert.equal((await groups()).rows[0].hasBinding, false);
    const [historical] = await db.select().from(links).where(and(eq(links.tenantId, tenantId), eq(links.poolId, 'p')));
    assert.equal(historical.active, false);
    assert.notEqual(historical.revision, changed.linkRevision);
    step = 'corrupt comparison cannot block pause';
    const enabled = await toggle(paused);
    assert.equal(enabled.stale, true);
    const where = and(eq(sources.tenantId, tenantId), eq(sources.site, 'restoremind'));
    await db.update(sources).set({ snapshot: { ...feed, pools: [] } }).where(where);
    await assert.rejects(groups());
    assert.equal((await toggle(await status())).enabled, false);
    const [ledger] = await db.execute(sql`SELECT count(*) AS n FROM stock_moves WHERE tenant_id=${tenantId}`);
    assert.equal(Number(ledger.n), 0);
    console.log('OK: Restoremind tenant pin, isolation, pause race, last good snapshot, exact FBS, bindings and zero ledger writes');
  } finally {
    await db.$client.end({ timeout: 3 });
  }
}
main().catch(err => {
  console.error('Site stock fixture failed at', step, err instanceof Error ? err.name : '');
  if (err instanceof Error) console.error(err.stack?.split('\n').filter(line => line.includes('store-inventory') || line.includes('check-site-stock-db.ts')).slice(0, 3));
  process.exitCode = 1;
});
