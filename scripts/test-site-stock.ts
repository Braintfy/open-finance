// PURPOSE: Offline feed safety, kit capacity, non-duplicating comparisons and strict control commands.
import assert from 'node:assert/strict';
import type { CostCatalog, CostItem, CostLink } from '@/lib/stock/cost-catalog';
import { counts, identity, manualTarget, pageOf, rowsFor, type Binding } from '@/lib/store-inventory/model';
import { compareSite } from '@/lib/store-inventory/comparison';
import { fetchListings, projectProducts, type Storefront } from '@/lib/store-inventory/storefront';
import type { Product } from '@/lib/ozon-export/history-cards';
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
  const retail = {
    name: 'Test', sku: 'kit', form: 'capsule', dosage: 20, capsules: 50, stock: 900, price: 1, variants: [],
  };
  const variant = { id: 'small', name: 'Small', productId: 'alpha', sku: 'kit', quantity: 60, dosage: 20 };
  const alpha = { ...retail, id: 'alpha', sku: 'parent', variants: [variant] };
  const beta = { ...retail, id: 'beta', capsules: 60 };
  const items = [alpha, beta];
  const products = projectProducts(items);
  assert.equal(products.length, 3);
  assert(!('stock' in products[0] || 'price' in products[0]));
  assert.throws(() => projectProducts([alpha, alpha]));
  assert.throws(() => projectProducts([{ ...alpha, variants: [{ ...variant, productId: 'beta' }] }]));
  const publicCatalog = await fetchListings('https://restoremind.ru/api/products', async (url, opts) => {
    assert.equal(String(url), 'https://restoremind.ru/api/products');
    assert.deepEqual([opts?.method, opts?.redirect, opts?.credentials], ['GET', 'error', 'omit']);
    assert.deepEqual(opts?.headers, { Accept: 'application/json' });
    return Response.json(items);
  });
  assert.deepEqual(publicCatalog, products);
  await assert.rejects(fetchListings('https://restoremind.ru/api/products', async () => Response.json(items, { status: 302 })));
  await assert.rejects(fetchListings('https://restoremind.ru/api/products', async () => Response.json(items, { headers: { 'content-length': '14000000' } })));
  const storefront: Storefront = { scope: 'a'.repeat(64), schema: 1, checkedAt: '2026-11-30T00:00:00.000Z', products };
  const product: Product = {
    offerId: 'kit', skus: ['711'], productId: '1', name: 'Set', description: '', barcodes: ['0123456789012', '0123456789012', 'https://private.invalid'],
    categoryPath: [], photos: [], videos: [], archived: false,
    attributes: [{ id: '1', name: 'Количество в упаковке, шт', source: 'attributes', values: ['60'] }],
  };
  const saved = { versionAt: storefront.checkedAt, products: [product] };
  const list = rows();
  const summary = compareSite(list, catalog, day, storefront, saved);
  assert.equal(summary.exactArticle, 1);
  assert.equal(summary.packs, 1);
  assert.equal(summary.same, 1);
  assert.deepEqual(list[0].comparison?.card?.barcodes, ['0123456789012']);
  assert.equal(pageOf(list, { filter: 'same', q: '0123456789012', page: 1 }).found, 1);
  for (const [filter, sku] of [['different', 'elsewhere'], ['missing', null]] as const) {
    const other = rows();
    const check = compareSite(other, catalog, day, { ...storefront, products: products.map(v => ({ ...v, sku })) }, saved);
    assert.equal(check[filter], 1);
    assert.equal(pageOf(other, { filter, q: '', page: 1 }).found, 1);
    assert.equal(pageOf(other, { filter: 'same', q: '', page: 1 }).found, 0);
  }
  assert.equal(list[0].comparison?.match, 'same');
  assert.equal(list[0].comparison?.packMismatch, false);
  assert.deepEqual(list[0].comparison?.recipe, [{ sku: 'a', qty: 3 }, { sku: 'b', qty: 1 }]);
  assert.equal(list[0].suggested?.qty, 4); // The site package size does not become 60 copies of the kit.
  assert.equal(pageOf(list, { filter: 'article', q: 'small', page: 1 }).found, 1);
  const before = rows();
  const missing = compareSite(before, catalog, '2026-11-28', { ...storefront, products: products.filter(x => !x.variantId) }, saved);
  assert.equal(missing.unlisted, 1);
  assert.equal(before[0].comparison?.listings[0], null); // No parent fallback.
  assert.equal(before[0].comparison?.recipe, null);
  const partial = rows({ ...p, websiteAvailable: null, status: 'unknown', observedAt: null, ozonAvailable: null });
  assert.equal(partial[0].suggested, null);
  assert.equal(pageOf(partial, { filter: 'unavailable', page: 1, q: '' }).found, 1);
  assert.equal(pageOf(rows(), { filter: 'unavailable', page: 1, q: '' }).found, 0);
  const soldOut = rows({ ...p, websiteAvailable: 0, ozonAvailable: 0 });
  assert(soldOut[0].suggested);
  const direct = { ...stock, free: 0, fetched: String(stamp * 1000) };
  const [knownZero] = rows(p, [], [direct]);
  assert.equal(knownZero.directFbs?.free, 0);
  assert.equal(knownZero.directFbs?.fetchedAt, new Date(stamp * 1000).toISOString());
  assert.equal(knownZero.websiteAvailable, p.websiteAvailable);
  assert.equal(rows(p, [], [direct, direct])[0].directFbs, null);
  assert.equal(rows(p, [], [direct, direct])[0].suggested, null);
  assert.equal(rows(p, [], [])[0].directFbs, null);
  const soldOutUnverified = rows(p, [binding], []);
  assert.equal(soldOutUnverified[0].hasBinding, true);
  assert.equal(counts(soldOutUnverified).linked, 1);
  assert.equal(pageOf(soldOutUnverified, { filter: 'unlinked', page: 1, q: '' }).found, 0);
  assert.equal(compareSite(soldOutUnverified, catalog, day, storefront, saved).exactArticle, 0);
  assert.equal(soldOutUnverified[0].linked, null);
  assert(soldOutUnverified[0].attention[0].includes('сохранена'));
  assert.equal(compareSite(list, catalog, day, storefront, { ...saved, products: [product, product] }).exactArticle, 0);
  assert.equal(compareSite(list, catalog, day, storefront, { ...saved, products: [{ ...product, skus: ['777'] }] }).exactArticle, 0);
  const alternate = { ...link, offer: 'parent', sku: '810', id: 'second' };
  const other = { ...product, offerId: 'parent', skus: ['810'] };
  const otherCatalog = { ...catalog, links: new Map([...catalog.links, ['second', alternate] as const]) };
  const both = rows(p, [binding]);
  const changedRetail = { ...storefront, products: products.map(v => ({ ...v, sku: 'parent', units: 80 })) };
  compareSite(both, otherCatalog, day, changedRetail, { ...saved, products: [product, other] });
  assert.equal(both[0].comparison?.match, 'other');
  assert.equal(both[0].comparison?.packMismatch, true);
  assert.equal(both[0].comparison?.alternatives[0]?.sku, '810');
  assert.equal(both[0].linked?.sku, '711');
  const multiple = rows({ ...p, mappings: [...p.mappings, { productId: 'missing', variantId: null }] });
  const mixed = { ...storefront, products: products.map(v => ({ ...v, sku: v.productId === 'alpha' ? 'parent' : 'new' })) };
  const partialReview = compareSite(multiple, catalog, day, mixed, {
    ...saved, products: [product, other, { ...product, offerId: 'new', skus: ['888'] }],
  });
  assert.equal(partialReview.conflicts, 1);
  assert.equal(partialReview.unlisted, 1);
  assert.equal(pageOf(multiple, { filter: 'unlisted', page: 1, q: '888' }).found, 1);
  assert.equal(multiple[0].comparison?.alternatives.length, 2);
  assert.throws(() => projectProducts(Array(5001).fill({})), /Invalid storefront/);
  assert.throws(() => projectProducts([{ ...alpha, variants: Array(513).fill({}) }]), /Invalid storefront/);
  assert.equal(pageOf(both, { filter: 'conflict', page: 1, q: 'parent' }).found, 1);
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
  const missingItems = rows()[0].suggested?.parts.filter(part => part.needsOpening).map(part => part.itemId);
  assert.deepEqual(missingItems, ['a', 'b'].filter(id => !catalog.starts.has(id)));
  assert.ok(missingItems?.length);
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
  const review = { ...connect, action: 'catalog' };
  assert.deepEqual(await request(review), review);
  await assert.rejects(request({ ...review, url: 'https://example.invalid' }));
  await assert.rejects(request(connect, { origin: 'https://other.test' }));
  await assert.rejects(request(connect, { 'sec-fetch-site': 'cross-site' }));
  await assert.rejects(request(connect, { 'x-site-stock': '' }));
  await assert.rejects(request({ ...connect, host: 'arbitrary.invalid' }));
  await assert.rejects(request({ ...connect, scope: 'x'.repeat(2049) }));
  console.log('OK: site feed, reserved units, dated kits, identity, ambiguity, filters, same-origin and payload bounds');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
