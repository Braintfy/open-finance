// PURPOSE: Exercise every Ozon catalog export request with synthetic offline responses only.
// Run with pnpm tsx scripts/test-ozon-export-products.ts
import assert from 'node:assert/strict';
import type { ZodSchema } from 'zod';
import { OzonApiError, OzonClient } from '../src/lib/marketplaces/ozon/client';
import { exportProducts, type ExportProduct } from '../src/lib/ozon-export/products';
import { CatalogIndex, readCatalogIndex } from '../src/lib/ozon-export/catalog-index';
import { siteProduct } from '../src/lib/ozon-export/site-data';

const LIST = '/v3/product/list';
const INFO = '/v3/product/info/list';
const ATTR = '/v4/product/info/attributes';
const DESC = '/v1/product/info/description';
const PICTURES = '/v2/product/pictures/info';
const PRICES = '/v5/product/info/prices';
const STOCKS = '/v4/product/info/stocks';
const TREE = '/v1/description-category/tree';
const DICT = '/v1/description-category/attribute';
const VALUES = '/v1/description-category/attribute/values';
const MARKDOWN = '/v1/product/info/discounted';
const RELATED = '/v1/product/related-sku/get';
const FBS = '/v2/product/info/stocks-by-warehouse/fbs';
const FBO = '/v1/analytics/stocks';
const RATINGS = '/v1/product/rating-by-sku';
const extras = [RELATED, FBS, FBO, RATINGS];
const endpoints = [
  LIST,
  INFO,
  ATTR,
  DESC,
  PICTURES,
  PRICES,
  STOCKS,
  TREE,
  DICT,
  VALUES,
  MARKDOWN,
  ...extras,
];
type Body = {
  filter?: { product_id?: string[]; visibility?: string };
  cursor?: string;
  last_id?: string;
  product_id?: number | string[];
  offer_id?: string;
  discounted_skus?: string[];
  sku?: string[];
  skus?: number[];
  last_value_id?: number;
  attribute_id?: number;
  limit?: number;
};
type Reply = (path: string, body: Body) => unknown;
function fake(reply: Reply) {
  const calls: { path: string; body: Body }[] = [];
  const stop = new AbortController();
  const waits: number[] = [];
  let time = 0;
  const clock = {
    now: () => time,
    wait: async (ms: number, signal: AbortSignal) => {
      assert.equal(signal, stop.signal);
      waits.push(ms);
      time += ms;
    },
  };
  const client = new OzonClient({ clientId: 'fixture', apiKey: 'fixture' });
  client.post = async <T>(
    path: string,
    data: unknown,
    schema?: ZodSchema<T>,
    options?: Parameters<OzonClient['post']>[3],
  ) => {
    assert.ok(endpoints.includes(path));
    assert.equal(options?.strict, true);
    assert.equal(options?.signal, stop.signal);
    assert.equal(options?.retry, path === FBO ? 0 : 2);
    assert.ok(schema);
    const body = data as Body;
    calls.push({ path, body });
    const raw = await reply(path, body);
    return schema.parse(raw);
  };
  return {
    waits,
    clock,
    calls,
    stop,
    client,
    count: (path: string) => calls.filter((call) => call.path === path).length,
  };
}
async function read(api: ReturnType<typeof fake>, includePrivate?: boolean) {
  const products: ExportProduct[] = [];
  for await (const product of exportProducts(
    api.client,
    api.stop.signal,
    includePrivate,
    api.clock,
  ))
    products.push(product);
  return products;
}

const host = 'https://ir-27.ozone.ru/';
const bigId = '9007199254740993';
const rich = JSON.stringify({
  items: [
    { image: { src: host + 'rich', srcMobile: host + 'mobile.jpg' } },
    { video: { url: host + 'film.mp4', poster: host + 'poster.png' } },
  ],
});
const long = 'Я'.repeat(100_100);
const gallery = Array.from({ length: 104 }, (_, i) => host + 'img' + i + '.jpg');
const pic = host + 'primary.jpg';
const full = '  <p>' + long + '</p><img src="' + host + 'description.jpg">  ';
const offer = (n: string) => ({
  product_id: n,
  offer_id: 'Fixture-' + n,
  extra: 'unchanged',
  is_discounted: n === '2',
});
const attr = (id: number, value: string) => ({ id, values: [{ value }] });
const specs = (n: string) => ({
  id: n,
  name: 'Test',
  sku: n + '1',
  model_info: { model_id: '200' },
  type_id: 15,
  description_category_id: 12,
  images: [host + 'attr.jpg'],
  images_original: [host + 'original.jpg'],
  color_image: [host + 'tone.jpg'],
  pdf_list: [{ name: 'Instructions', file_name: 'guide.pdf' }],
  attributes: [
    attr(4191, 'Аннотация ' + n),
    attr(11254, rich),
    { id: 16, values: [{ dictionary_value_id: 22 }] },
    ...Array.from({ length: 501 }, (_, i) => ({
      id: i + 1100,
      name: 'Поле ' + i,
      values: [{ value: i }],
    })),
    attr(91, long),
  ],
  complex_attributes: [
    { attributes: [{ ...attr(21841, 'https://cdnvideo.v.ozone.ru/a.mp4'), complex_id: 100001 }] },
    { attributes: [{ ...attr(21845, host + 'cover'), complex_id: 100002 }] },
  ],
  attributes_with_defaults: [attr(2000, 'Default')],
});
const info = (n: string) => ({
  id: n,
  offer_id: offer(n).offer_id,
  sku: n + '1',
  name: 'Name ' + n,
  primary_image: [pic],
  images: gallery,
  sources: [{ sku: n + '2' }, { sku: n + '1' }],
  stocks: { stocks: [{ sku: n + '3' }] },
  related_sku: '999999',
  unknown: JSON.parse('{"__proto__":{"untrusted":true},"constructor":"retained"}'),
});
const happy: Reply = (path, body) => {
  if (path === LIST) {
    if (body.filter?.visibility === 'ARCHIVED')
      return { result: { items: [offer(bigId)], total_items: '1' } };
    return body.last_id
      ? { result: { items: [offer('2'), offer('3')], total_items: 3 } }
      : {
          result: { items: [offer('1'), offer('2')], total: 0, total_items: '3', last_id: 'next' },
        };
  }
  if (path === TREE)
    return {
      result: [
        {
          description_category_id: 10,
          category_name: 'Дом',
          children: [
            {
              description_category_id: 12,
              category_name: 'Кухня',
              children: [{ type_id: 15, type_name: 'Кружки' }],
            },
          ],
        },
      ],
    };
  if (path === DICT)
    return {
      result: [
        { id: 16, name: 'Материал', dictionary_id: 4 },
        { id: 11254, name: 'Rich content' },
        { id: 91, name: 'Длинная характеристика' },
        { id: 2000, name: 'По умолчанию' },
        { id: 111111, name: 'Не используется' },
      ],
    };
  if (path === VALUES) {
    assert.equal(body.attribute_id, 16);
    return body.last_value_id === 0
      ? { result: [{ id: 19, value: 'Other' }], has_next: true }
      : { result: [{ id: 22, value: 'Стекло' }], has_next: false };
  }
  if (path === DESC) {
    const n = body.offer_id?.replace('Fixture-', '') ?? String(body.product_id);
    return { result: { id: n, offer_id: offer(n).offer_id, description: full, more: 'raw' } };
  }
  if (path === MARKDOWN)
    return { items: [{ discounted_sku: '21', sku: '123456', condition_estimation: 'good' }] };
  if (path === RELATED || path === FBS) {
    assert.ok(body.sku?.length && body.sku.every((v) => typeof v === 'string'));
    const data = body.sku.map((sku) => ({ sku, product_id: sku.slice(0, -1) })).reverse();
    if (path === RELATED)
      return {
        items: data.map((row) => ({ ...row, availability: 'AVAILABLE', deleted_at: null })),
        errors: [],
      };
    assert.equal(body.limit, 1000);
    const warehouse_id = body.cursor ? 2 : 1;
    return {
      products: data.map((row) => ({
        ...row,
        warehouse_id,
        offer_id: offer(row.product_id).offer_id,
        present: 3,
        reserved: 2,
      })),
      has_next: !body.cursor,
      cursor: body.cursor ? '' : 'second',
    };
  }
  if (path === FBO || path === RATINGS) {
    assert.ok(
      body.skus?.length && body.skus.length <= 100 && body.skus.every(Number.isSafeInteger),
    );
    if (path === RATINGS)
      return {
        products: body.skus.map((sku) => ({ sku, rating: 59, groups: [{ retained: true }] })),
      };
    return {
      items: body.skus.map((sku) => ({
        sku,
        warehouse_id: 3,
        offer_id: offer(String(sku).slice(0, -1)).offer_id,
        available_stock_count: 4,
      })),
    };
  }
  const rawIds = body.filter?.product_id ?? body.product_id;
  assert.ok(Array.isArray(rawIds));
  const ids = rawIds.slice().reverse();
  if (path === INFO) return { result: { items: ids.map(info) } };
  if (path === PICTURES)
    return {
      items: ids.map((product_id) => ({
        product_id,
        primary_photo: [pic],
        photo: [host + 'wide.jpg'],
        photo_360: [host + '360.jpg'],
        color_photo: [host + 'sample.png'],
        errors: [],
      })),
    };
  const hasMore = ids.length > 1 && !body.last_id && !body.cursor;
  const selected = hasMore ? ids.slice(0, 1) : ids.length > 1 ? ids.slice(1) : ids;
  if (path === ATTR) return { result: selected.map(specs), last_id: hasMore ? 'after-attr' : '' };
  if (path === PRICES || path === STOCKS)
    return {
      items: selected.map((product_id) => ({
        product_id,
        offer_id: offer(product_id).offer_id,
        ...(path === PRICES
          ? { price: { price: '1.20' } }
          : { stocks: [{ sku: product_id + '4', present: 0 }] }),
      })),
      cursor: hasMore ? 'after-price-or-stock' : '',
      total_items: ids.length,
    };
  throw Error('Unexpected method');
};
let passed = 0;
async function test(name: string, exercise: () => Promise<void>) {
  try {
    await exercise();
    passed++;
  } catch (error) {
    console.error('Failed:', name);
    throw error;
  }
}
async function main() {
  await test('Review-only includes archived and stocks-only SKUs under nested result.items', async () => {
    const api = fake(happy);
    const lookup = new CatalogIndex();
    await readCatalogIndex(api.client, api.stop.signal, lookup);
    assert.equal(lookup.match('24').productId, '2');
    assert.equal(lookup.match('21').productId, '2');
    assert(!api.count(DESC) && !api.count(PICTURES));
    assert(api.count(RELATED));
    for (const path of [FBO, FBS, RATINGS]) assert.equal(api.count(path), 0);
    assert(api.calls.some((c) => c.path === STOCKS && c.body.filter?.visibility === 'ARCHIVED'));
  });
  await test('Review-only and public exports share verified SKU history, never private reads', async () => {
    const api = fake((path, body) => {
      if (path !== RELATED || !body.sku?.includes('11')) return happy(path, body);
      return {
        items: [
          { sku: 13, product_id: 1, deleted_at: '2025-02-01T00:00:00Z' },
          { sku: 13, product_id: 1, deleted_at: null },
          { sku: 15, product_id: 1, availability: 'HIDDEN', deleted_at: null },
          { sku: '16', product_id: 1, availability: 'UNAVAILABLE', deleted_at: null },
          { sku: 17, product_id: 1, deleted_at: '2025-02-01T00:00:00Z' },
          { sku: 18, product_id: 3 }, // Outside this request.
          { sku: 19, product_id: 1 },
          { sku: '19', product_id: '2' },
          { sku: 25, product_id: 2, offer_id: 'PRIVATE' },
          { sku: 1e18, product_id: 2 },
          { sku: 26, product_id: 2, extra: { sku: 27 } },
        ],
        errors: [{ message: 'PRIVATE' }],
      };
    });
    const index = new CatalogIndex();
    const notes: string[] = [];
    await readCatalogIndex(api.client, api.stop.signal, index, notes);
    assert.equal(notes.length, 1);
    assert(!notes[0].includes('PRIVATE'));
    const products = await read(api, false);
    const other = new CatalogIndex();
    for (const item of products) other.add(item);
    for (const i of [index, other]) {
      assert.equal(i.match('15').productId, '1');
      assert.equal(i.match('16').productId, '1');
      assert.equal(i.match('26').productId, '2');
      for (const sku of ['13', '17', '18', '19', '25', '27', '999999', '123456'])
        assert.equal(i.match(sku).productId, null);
    }
    for (const path of [FBO, FBS, RATINGS, MARKDOWN]) assert.equal(api.count(path), 0);
    assert(!('fbsStocks' in products[0].raw));
    const [card] = await read(api);
    assert.ok((card.raw.relatedSkus as { sku: number }[]).some((row) => row.sku === 17));
    assert(!api.calls.some((c) => c.path === FBS && c.body.sku?.includes('17')));
    const projection = siteProduct(card, { photos: [], videos: [] });
    for (const key of ['fbsStocks', 'fboStocks', 'contentRatings', 'relatedSkus'])
      assert(!(key in projection));
  });
  await test('Missing extras stay local to each export and never leak responses or mask aborts', async () => {
    const api = fake((p, b) => {
      if (extras.includes(p)) throw new OzonApiError('PRIVATE', p === FBS ? 500 : 403, p);
      return happy(p, b);
    });
    const items = await read(api);
    assert.equal(items.length, 4);
    for (const path of [RELATED, FBO, RATINGS]) assert.equal(api.count(path), 1);
    for (const card of items) {
      for (const label of ['FBS', 'FBO', 'SKU', 'рейтинга'])
        assert.ok(card.warnings.some((w) => w.includes(label)));
      assert(!card.warnings.join('').includes('PRIVATE'));
      assert(card.name && card.description);
    }
    const during = fake((p, b) => {
      if (p === RELATED) during.stop.abort('PRIVATE');
      return happy(p, b);
    });
    await assert.rejects(read(during), { name: 'AbortError' });
    assert.equal(during.count(FBS), 0);
  });
  await test('A transient FBO outage recovers the original results and warnings', async () => {
    const baseline = await read(fake(happy));
    for (const cause of [new OzonApiError('PRIVATE', 500, FBO), new TypeError('offline')]) {
      let tries = 0;
      const api = fake((p, b) => {
        if (p === FBO && ++tries === 2) throw cause;
        return happy(p, b);
      });
      const items = await read(api);
      assert.equal(api.count(FBO), 3);
      assert.deepEqual(api.waits, [8_000, 15_000]);
      assert.deepEqual(items, baseline);
      assert((items[2].raw.fboStocks as unknown[]).length > 0);
      // The intentionally unsafe numeric SKU must still be flagged after a successful retry.
      assert(items[3].warnings.some((w) => w.includes('FBO')));
    }
  });
  await test('FBO requests are paced across pages and retry a 429 once after a longer pause', async () => {
    let count = 0;
    const api = fake((p, b) => {
      if (p === FBO && ++count === 2) throw new OzonApiError('PRIVATE', 429, p);
      return happy(p, b);
    });
    const items = await read(api);
    assert.deepEqual(api.waits, [8_000, 15_000]);
    const calls = api.calls.filter((c) => c.path === FBO);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[1].body, calls[2].body);
    assert.deepEqual(items[2].warnings, []);
    assert((items[2].raw.fboStocks as unknown[]).length > 0);
    const limited = fake((p, b) => {
      if (p === FBO) throw new OzonApiError('PRIVATE', 429, p);
      return happy(p, b);
    });
    const partial = await read(limited);
    assert.equal(limited.count(FBO), 4);
    assert.deepEqual(limited.waits, [15_000, 15_000, 15_000]);
    assert.equal(partial.length, 4);
    assert(partial.every((item) => item.warnings.some((w) => w.includes('FBO'))));
    const cancelled = fake(happy);
    cancelled.clock.wait = async () => cancelled.stop.abort('PRIVATE');
    await assert.rejects(
      read(cancelled),
      (e: Error) => e.name === 'AbortError' && !e.message.includes('PRIVATE'),
    );
    assert.equal(cancelled.count(FBO), 1);
  });
  await test('Private rows require exact request ownership and guard repeated FBS pagination', async () => {
    const api = fake((p, b) => {
      if (p === FBS)
        return {
          products: [
            { sku: 11, product_id: '2', warehouse_id: 50 },
            { sku: 12, product_id: 1, offer_id: 'PRIVATE' },
            { sku: '19', product_id: '1' },
            { sku: '11', product_id: 1, warehouse_id: b.cursor ? 2 : 1 },
          ],
          cursor: 'repeat',
          has_next: true,
        };
      if (p === RATINGS) return { products: [{ sku: '31' }, { sku: 11, rating: 42 }] };
      if (p === FBO) return { items: [{ sku: 11, offer_id: offer('2').offer_id }] };
      return happy(p, b);
    });
    const cards = await read(api);
    const [one, two] = cards;
    assert.equal(api.count(FBS), 6);
    assert.deepEqual(
      one.raw.fbsStocks,
      [1, 2].map((warehouse_id) => ({ sku: '11', product_id: 1, warehouse_id })),
    );
    assert.deepEqual(one.raw.fboStocks, []);
    assert.deepEqual(two.raw.fbsStocks, []);
    assert.deepEqual(two.raw.contentRatings, []);
    assert.deepEqual(one.raw.contentRatings, [{ sku: 11, rating: 42 }]);
    assert(!JSON.stringify(cards.map((c) => c.warnings)).includes('PRIVATE'));
    assert(one.warnings.some((w) => w.includes('FBS')));
  });
  await test('Batch boundaries and repeated pages cannot reassign or double-count stock', async () => {
    const api = fake((p, b) => {
      if (p === INFO)
        return {
          items: (b.product_id as string[]).map((n) => ({
            ...info(n),
            ...(n === '1' && {
              sources: Array.from({ length: 103 }, (_, i) => ({ sku: i + 400 })),
            }),
          })),
        };
      if (p === RELATED) {
        const items = b.sku!.map((sku) => ({
          sku,
          product_id: +sku >= 400 && +sku <= 502 ? '1' : sku.slice(0, -1),
        }));
        return { items };
      }
      if (p === FBS)
        return {
          products: [{ product_id: 1, sku: 11, warehouse_id: 4, present: 5 }],
          cursor: 'same',
          has_next: true,
        };
      return happy(p, b);
    });
    const [card] = await read(api);
    assert(card.skus.includes('502'));
    const pages = api.calls.filter((c) => c.path === RELATED);
    assert.equal(pages[0].body.sku?.length, 100);
    assert(pages[1].body.sku?.includes('502'));
    assert.deepEqual(card.raw.fbsStocks, [{ product_id: 1, sku: 11, warehouse_id: 4, present: 5 }]);
    assert(card.warnings.some((w) => w.includes('FBS')));
  });
  await test('Unidentified detail placeholders keep list stubs instead of joining by position', async () => {
    const api = fake((p, b) =>
      p === INFO ? { items: [{ id: null, name: 'unidentified' }] } : happy(p, b),
    );
    const all = await read(api);
    assert.equal(all.length, 4);
    for (const item of all) {
      assert.equal(item.raw.info, null);
      assert.notEqual(item.name, 'unidentified');
      assert(item.warnings.some((w) => w.includes('подробных сведений')));
    }
  });
  await test('All methods, both scopes, duplicates, repeated labels and lossless product records', async () => {
    const api = fake(happy);
    const products = await read(api);
    assert.deepEqual(
      products.map((p) => p.productId),
      ['1', '2', '3', bigId],
    );
    for (const endpoint of endpoints) assert.ok(api.count(endpoint), endpoint);
    assert.equal(api.count(DESC), 4);
    assert.equal(api.count(TREE), 1);
    assert.equal(api.count(DICT), 1);
    assert.equal(api.count(VALUES), 2);
    assert.equal(
      api.calls.find((c) => c.path === VALUES && c.body.last_value_id)?.body.last_value_id,
      19,
    );
    assert.equal(
      api.calls.filter((c) => c.path === DESC).at(-1)?.body.offer_id,
      offer(bigId).offer_id,
    );
    assert.equal(products[3].archived, true);
    for (const path of [ATTR, PRICES, STOCKS]) {
      assert.ok(api.calls.some((c) => c.path === path && c.body.filter?.visibility === 'ARCHIVED'));
      assert.ok(api.calls.some((c) => c.path === path && !!(c.body.cursor || c.body.last_id)));
    }
    assert.deepEqual(products[1].skus, ['21', '22', '23', '24']);
    assert.equal(products[1].discounted, true);
    assert.deepEqual(products[1].raw.discounted, [
      { discounted_sku: '21', sku: '123456', condition_estimation: 'good' },
    ]);
    assert.deepEqual(products[0].raw.discounted, []);
    for (const item of products) {
      const n = item.productId;
      if (n === bigId) {
        assert(item.warnings.some((w) => w.includes('FBO')));
        assert(item.warnings.some((w) => w.includes('рейтинга')));
        assert.deepEqual(item.raw.fboStocks, []);
        assert.deepEqual(item.raw.contentRatings, []);
      } else {
        assert.deepEqual(item.warnings, []);
        assert.deepEqual(
          item.raw.fboStocks,
          item.skus.map((s) => ({
            sku: Number(s),
            warehouse_id: 3,
            offer_id: item.offerId,
            available_stock_count: 4,
          })),
        );
        assert.deepEqual(
          item.raw.contentRatings,
          item.skus.map((s) => ({
            sku: Number(s),
            rating: 59,
            groups: [{ retained: true }],
          })),
        );
      }
      assert.deepEqual(
        item.raw.relatedSkus,
        [...item.skus].reverse().map((sku) => ({
          sku,
          product_id: n,
          availability: 'AVAILABLE',
          deleted_at: null,
        })),
      );
      assert.deepEqual(
        item.raw.fbsStocks,
        [1, 2].flatMap((warehouse_id) =>
          [...item.skus].reverse().map((sku) => ({
            sku,
            product_id: n,
            warehouse_id,
            offer_id: item.offerId,
            present: 3,
            reserved: 2,
          })),
        ),
      );
      assert.equal(item.offerId, offer(n).offer_id);
      assert.deepEqual(item.raw.list, offer(n));
      assert.deepEqual(item.raw.attributes, specs(n));
      assert.deepEqual(item.raw.info, info(n));
      assert.equal(item.description, full);
      assert.equal(item.groupId, '200');
      assert.deepEqual(item.categoryPath, ['Дом', 'Кухня', 'Кружки']);
      assert.equal(item.attributes?.find((a) => a.id === '16')?.values[0], 'Стекло');
      assert.equal(
        item.attributes?.find((a) => a.name === 'Длинная характеристика')?.values[0],
        long,
      );
      assert.equal(item.attributes?.find((a) => a.id === '21845')?.group, 1);
      assert.equal(item.attributes?.find((a) => a.id === '2000')?.values[0], 'Default');
      assert.deepEqual(item.raw.prices, {
        product_id: n,
        offer_id: item.offerId,
        price: { price: '1.20' },
      });
      assert.deepEqual(item.raw.stocks, {
        product_id: n,
        offer_id: item.offerId,
        stocks: [{ sku: n + '4', present: 0 }],
      });
      assert.equal(item.photos[0], pic);
      assert.equal(new Set(item.photos).size, item.photos.length);
      for (const photo of [
        ...gallery,
        ...[
          'rich',
          'mobile.jpg',
          'tone.jpg',
          'attr.jpg',
          'description.jpg',
          'poster.png',
          '360.jpg',
          'original.jpg',
          'wide.jpg',
          'sample.png',
        ].map((p) => host + p),
      ])
        assert.ok(item.photos.includes(photo), photo);
      for (const video of [host + 'film.mp4', host + 'cover', 'https://cdnvideo.v.ozone.ru/a.mp4'])
        assert.ok(item.videos.includes(video), video);
    }
  });
  await test('Permissions and absent data stay explicit, even with an annotation', async () => {
    const api = fake((path, body) => {
      if (path === DESC || path === STOCKS || path === DICT)
        throw new OzonApiError('PRIVATE', 403, path);
      if (path === PICTURES) return { items: [] };
      return happy(path, body);
    });
    const products = await read(api);
    assert.equal(products.length, 4);
    assert.equal(api.count(STOCKS), 1);
    assert.equal(api.count(DICT), 1);
    assert.equal(products[0].description, 'Аннотация 1');
    for (const item of products) {
      assert.equal(item.raw.description, null);
      assert.equal(item.raw.pictures, null);
      assert.equal(item.raw.stocks, null);
      assert.ok(item.warnings.length >= 3);
      assert.ok(!item.warnings.join('').includes('PRIVATE'));
    }
  });
  await test('Unsafe or missing media stays raw and cannot silently disappear', async () => {
    const api = fake((p, b) => {
      if (p !== PICTURES) return happy(p, b);
      return {
        items: (b.product_id as string[]).map((product_id) => ({
          product_id,
          photo: ['http://example.invalid/img.jpg', 'https://fake:fake@example.invalid/img.jpg'],
          errors: [{ message: 'PRIVATE' }],
        })),
      };
    });
    const [card] = await read(api);
    assert.equal(
      card.photos.some((url) => url.includes('example.invalid')),
      false,
    );
    assert.ok(card.warnings.some((w) => w.includes('медиа')));
    assert.ok(card.warnings.some((w) => w.includes('изображений')));
    assert.ok(!card.warnings.join('').includes('PRIVATE'));
  });
  await test('Truncation, repeated cursors and mismatched offers fail without echoing data', async () => {
    for (const reply of [
      () => ({ result: { items: [], total_items: 1 } }),
      () => ({ result: { items: [{ product_id: 1.7e18 }], total: 1 } }),
      () => ({ result: { items: [offer('1')], last_id: 'bad\nvalue' } }),
      () => ({ result: { items: [offer('1')], last_id: 'same', total_items: 2 } }),
      () => ({ result: { items: Array.from({ length: 100 }, (_, i) => offer(String(i + 1))) } }),
    ])
      await assert.rejects(
        read(fake((p, b) => (p === LIST ? reply() : happy(p, b)))),
        /Неполный каталог/,
      );
    for (const endpoint of [INFO, ATTR, DESC, PRICES, STOCKS, PICTURES]) {
      const row = { id: '1', product_id: '1', offer_id: 'PRIVATE' };
      await assert.rejects(
        read(
          fake((p, b) =>
            p !== endpoint ? happy(p, b) : p === DESC ? { result: row } : { items: [row] },
          ),
        ),
        (error: Error) =>
          error.message.includes('изменились') && !error.message.includes('PRIVATE'),
      );
    }
  });
  await test('Fatal errors and aborts carry no upstream details', async () => {
    for (const status of [403, 429, 500]) {
      const api = fake((path) => {
        throw new OzonApiError('PRIVATE', status, path, 'PRIVATE');
      });
      await assert.rejects(
        read(api),
        (e: Error) => !e.message.includes('PRIVATE') && e.message.includes('Ozon'),
      );
    }
    const before = fake(happy);
    before.stop.abort('PRIVATE');
    await assert.rejects(read(before), { name: 'AbortError' });
    assert.equal(before.calls.length, 0);
    const during = fake((p, b) => {
      during.stop.abort('PRIVATE');
      return happy(p, b);
    });
    await assert.rejects(
      read(during),
      (e: Error) => e.name === 'AbortError' && !e.message.includes('PRIVATE'),
    );
    assert.equal(during.calls.length, 1);
  });
  await test('Empty accounts still check archived items without calling unrelated endpoints', async () => {
    const api = fake(() => ({ result: { total_items: 0 } }));
    assert.deepEqual(await read(api), []);
    assert.equal(api.count(LIST), 2);
    assert.equal(api.calls.length, 2);
  });
  await test('An archived card without photos, SKUs or labels remains an importable record', async () => {
    const api = fake((path, body) => {
      if (path === LIST)
        return body.filter?.visibility === 'ARCHIVED'
          ? { result: { items: [offer('9')], total_items: 1 } }
          : { result: { items: [], total: 0 } };
      if (path === ATTR)
        return {
          result: [
            {
              id: 9,
              type_id: 15,
              description_category_id: 12,
              attributes: [attr(4191, 'Fallback')],
              attributes_with_defaults: [3000],
            },
          ],
        };
      if (path === DESC) throw new OzonApiError('PRIVATE', 404, path);
      if (path === TREE || path === DICT) return { result: [] };
      if (path === PICTURES)
        return { items: [{ product_id: 9, primary_photo: [], photo: [], errors: [] }] };
      return { items: [] };
    });
    const cards = await read(api);
    assert.equal(cards.length, 1);
    const item = cards[0];
    assert.equal(item.archived, true);
    assert.deepEqual(item.photos, []);
    assert.deepEqual(item.skus, []);
    assert.equal(item.description, 'Fallback');
    assert(!item.attributes?.some((field) => field.id === '3000'));
    assert.deepEqual(siteProduct(item, { photos: [], videos: [] }).defaultAttributeIds, ['3000']);
    for (const fragment of ['SKU', 'фотографий', 'Справочник', 'категории'])
      assert.ok(item.warnings.some((w) => w.includes(fragment)));
  });
  await test('Brand IDs reuse exact same-export labels only while unambiguous', async () => {
    const api = fake((p, b) => {
      if (p === VALUES && b.attribute_id === 85) return { result: [] };
      if (p !== ATTR) return happy(p, b);
      const page = happy(p, b) as { result: ReturnType<typeof specs>[] };
      return {
        ...page,
        result: page.result.map((entry) => ({
          ...entry,
          attributes: [
            {
              id: 85,
              values: [
                {
                  dictionary_value_id: '55',
                  value: entry.id === '1' ? 'Brand A' : entry.id === '3' ? 'Brand B' : '',
                },
              ],
            },
          ],
        })),
      };
    });
    const items = await read(api);
    const brand = items[1].attributes?.find((field) => field.id === '85');
    assert.deepEqual(brand?.values, ['Brand A']);
    assert.deepEqual(brand?.dictionaryValueIds, ['55']);
    assert.equal(brand?.catalogBrand, true);
    assert.deepEqual(items[3].attributes?.find((field) => field.id === '85')?.values, ['']);
    assert(items[3].warnings.some((w) => w.includes('справочников')));
  });
  await test('A full final page is probed even when the reported count looks complete', async () => {
    const api = fake((path, body) => {
      if (path === LIST) {
        if (body.filter?.visibility === 'ARCHIVED') return { result: { total: 0 } };
        if (!body.last_id)
          return {
            result: {
              items: Array.from({ length: body.limit! }, (_, i) => offer(String(i + 10))),
              total_items: body.limit,
              last_id: 'continue',
            },
          };
        return { result: { items: [offer('110')], total_items: 101 } };
      }
      if (path === DESC) return { result: { id: body.product_id, description: 'Description' } };
      if (path === ATTR) return { result: [] };
      return { items: [] };
    });
    const products = await read(api);
    assert.equal(api.count(LIST), 3);
    assert.equal(products.length, 101);
    assert.equal(products.at(-1)?.productId, '110');
  });
  console.log('Ozon export products: ' + passed + ' passed, 0 failed');
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
