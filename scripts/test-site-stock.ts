// PURPOSE: Offline feed safety, kit capacity, non-duplicating comparisons and strict control commands.
import assert from 'node:assert/strict';
import type { CostCatalog, CostItem, CostLink } from '@/lib/stock/cost-catalog';
import { counts, identity, manualTarget, pageOf, rowsFor, type Binding } from '@/lib/store-inventory/model';
import { siteCommand, siteQuery } from '@/lib/store-inventory/request';
import { decodeFeed, maxFeedBytes, parseFeed, stale, type FeedRow } from '@/lib/store-inventory/snapshot';

const day = '2026-11-30';
const stamp = 1796070000;
const p: FeedRow = {
  poolId: 'one', label: 'Набор', offerId: 'kit', warehouseId: '733', siteOnly: false, shared: true,
  source: 'ozon', status: 'ready', held: 1, shortfall: 0, pendingReturns: 0,
  websiteAvailable: 4, ozonAvailable: 5, observedAt: stamp - 30,
  mappings: [{ productId: 'alpha', variantId: 'small' }, { productId: 'beta', variantId: null }],
};
const feed = { schema: 1, site: 'restoremind', generatedAt: stamp, pools: [p] };
const item = (sku: string, own: number) => ({ sku, name: sku, own, active: true, id: sku } as CostItem);
const first = item('a', 9), second = item('b', 2);
const link = {
  id: 'ref', itemId: first.id, account: 'shop', sku: '711', offer: 'kit', shop: 'Store', name: 'Test', qty: 4,
  recipes: [{ day, parts: [{ itemId: 'a', qty: 3 }, { itemId: 'b', qty: 1 }] }],
} as CostLink;
const catalog: CostCatalog = {
  items: new Map([['a', first], ['b', second]]), links: new Map([['ref', link]]),
  bySku: new Map(), starts: new Map([['a', day], ['b', day]]),
};
const stock = { account: 'shop', sku: '711', offer: 'kit', warehouse: '733' };
const binding: Binding = {
  poolId: p.poolId, active: true, revision: 'one', identity: identity(p), linkId: 'ref', itemId: null, qty: 4,
};
const rows = (pool = p, b: Binding[] = [], stocks = [stock], date = day, time = stamp) =>
  rowsFor([pool], b, catalog, stocks, date, time * 1000);

async function run() {
  assert.deepEqual(decodeFeed(Buffer.from(JSON.stringify(feed))), feed);
  for (const malformed of [
    { ...feed, orders: [] }, { ...feed, site: 'elsewhere' }, { ...feed, pools: [] },
    { ...feed, pools: [p, p] }, { ...feed, pools: [p, { ...p, poolId: 'another' }] },
    ...[{ shortfall: -1 }, { status: 'stale' }, { observedAt: stamp + 1 }, { websiteAvailable: null },
      { observedAt: stamp - 901 }, { siteOnly: true }, { url: 'https://example.invalid' }, { mappings: [] },
    ].map(change => ({ ...feed, pools: [{ ...p, ...change }] })),
  ]) assert.throws(() => parseFeed(malformed));
  assert.throws(() => decodeFeed(new Uint8Array([0xff])));
  assert.throws(() => decodeFeed(new Uint8Array(maxFeedBytes + 1)));
  assert.equal(stale(null), true);
  assert.equal(stale(new Date(0), 899999), false);
  assert.equal(stale(new Date(0), 900000), true);
  assert.equal(stale(new Date(61000), 0), true);
  assert.deepEqual(counts(rows()), { pools: 1, variants: 2, ready: 1, shared: 1, linked: 0, suggested: 1,
    held: 1, attention: 0, pendingReturns: 0 });
  const [r] = rows();
  assert.equal(r.websiteAvailable, 4); // The site already subtracted holds.
  assert.equal(r.linked, null);
  assert.equal(r.suggested?.qty, 4);
  assert.equal(r.suggested?.own, 2);
  assert.equal(rows(p, [binding])[0].linked?.own, 2);
  assert.equal(rows(p, [binding])[0].attention.length, 1);
  assert.equal(rows(p, [], [stock], '2026-11-29')[0].suggested?.parts.length, 1);
  assert.equal(rows(p, [], [stock], day, stamp + 871)[0].websiteAvailable, null);
  assert.equal(rows({ ...p, source: 'hub' }, [], [stock], day, stamp + 871)[0].websiteAvailable, 4);
  assert.equal(rows({ ...p, source: 'hub', siteOnly: true })[0].suggested, null);
  assert.equal(rows(p, [], [stock, { ...stock, account: 'other' }])[0].suggested, null);
  assert.equal(rows(p, [], [{ ...stock, warehouse: 'other' }])[0].suggested, null);
  assert.equal(rows(p, [], [{ ...stock, sku: '710' }])[0].suggested, null);
  assert.equal(rows({ ...p, websiteAvailable: 0, mappings: p.mappings.slice().reverse() })[0].fingerprint, r.fingerprint);
  const [changed] = rows({ ...p, mappings: p.mappings.slice(1) }, [binding]);
  assert.equal(changed.linked, null);
  assert.equal(changed.attention.length, 1);
  assert.notEqual(changed.fingerprint, r.fingerprint);
  assert.equal(manualTarget(first, 2, catalog)?.own, 4);
  assert.equal(manualTarget(first, 0, catalog), null);
  second.own = 0;
  assert.equal(rows()[0].suggested?.own, 0);
  catalog.starts.delete('b');
  assert.equal(rows()[0].suggested?.own, null);
  link.ambiguous = true;
  assert.equal(rows()[0].suggested, null);
  assert.equal(pageOf([r], { filter: 'shared', q: 'ALPHA', page: 8 }).found, 1);
  assert.equal(pageOf([r], { filter: 'attention', q: '', page: 1 }).found, 0);
  assert.equal(pageOf(Array(30).fill(r), { filter: 'all', q: '', page: 2 }).rows.length, 6);
  const url = 'https://local.test/api/stock/sites';
  for (const raw of ['view=pools&page=0', 'view=status&tenantId=1', 'view=items&q=a&q=b', 'view=status&view=status']) {
    assert.throws(() => siteQuery(new URL(url + '?' + raw)));
  }
  const connect = { action: 'connect', revision: null, scope: 'a'.repeat(64) };
  const request = (data: unknown, headers = {}) => siteCommand(new Request(url, { method: 'POST', headers: {
    'x-site-stock': '1', 'content-type': 'application/json', origin: 'https://local.test', ...headers,
  }, body: JSON.stringify(data) }));
  assert.deepEqual(await request(connect), connect);
  await assert.rejects(request(connect, { origin: 'https://other.test' }));
  await assert.rejects(request(connect, { 'sec-fetch-site': 'cross-site' }));
  await assert.rejects(request(connect, { 'x-site-stock': '' }));
  await assert.rejects(request({ ...connect, host: 'arbitrary.invalid' }));
  await assert.rejects(request({ ...connect, scope: 'x'.repeat(2049) }));
  console.log('OK: site feed, reserved units, dated kits, identity, ambiguity, filters, same-origin and payload bounds');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
