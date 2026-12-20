// PURPOSE: Check Ozon transfer pagination, field mapping and partial responses without credentials or HTTP.
// Run with pnpm tsx scripts/test-transfer-ozon.ts
import assert from 'node:assert/strict';
import type { ZodSchema } from 'zod';
import { OzonApiError, OzonClient } from '../src/lib/marketplaces/ozon/client';
import { readOzonPage } from '../src/lib/product-transfer/ozon-catalog';
import { sourceProduct } from '../src/lib/product-transfer/ozon-fields';

const LIST = '/v3/product/list';
const INFO = '/v3/product/info/list';
const SPECS = '/v4/product/info/attributes';
const TREE = '/v1/description-category/tree';
const DICT = '/v1/description-category/attribute';
const DESCRIPTION = '/v1/product/info/description';
type Request = {
  product_id?: string[] | number;
  offer_id?: string;
  last_id?: string;
  limit?: number;
  filter?: { visibility: string; product_id?: string[] };
  description_category_id?: number;
  type_id?: number;
};

function fake(reply: (path: string, body: Request) => unknown) {
  const calls: { path: string; body: Request }[] = [];
  const client = new OzonClient({ clientId: 'test', apiKey: 'test' });
  client.post = async <T>(
    path: string,
    body: unknown,
    schema?: ZodSchema<T>,
    options?: { strict?: boolean },
  ) => {
    calls.push({ path, body: body as Request });
    assert.equal(options?.strict, true);
    assert.ok(schema);
    return schema.parse(reply(path, body as Request));
  };
  return { client, calls, count: (path: string) => calls.filter((c) => c.path === path).length };
}

const stub = (n: number | string) => ({ product_id: n, offer_id: 'offer-' + n });
const attr = (id: number, ...values: string[]) => ({
  id,
  values: values.map((value) => ({ value })),
});
const labels = [
  { id: 1, name: 'Материал' },
  { id: 2, name: 'Страна' },
  { id: 9, name: 'Аннотация' },
];
const tree = [
  {
    description_category_id: 123,
    category_name: 'Дом',
    children: [{ type_id: 456, type_name: 'Кружки' }],
  },
];
const picture = 'https://ir.ozone.ru/one.jpg';
const alternate = 'https://cdn.ozon.ru/two.jpg';
const sample = {
  id: 1,
  offer_id: 'offer-1',
  sku: '1234',
  name: 'Кружка',
  price: '850.50',
  currency_code: 'RUB',
  primary_image: [picture],
  images: [alternate, picture],
  barcodes: ['0001234', '555'],
  model_info: { model_id: 18 },
  statuses: { status_name: 'Продаётся' },
};
const specs = {
  id: '1',
  type_id: 456,
  description_category_id: '123',
  dimension_unit: 'mm',
  depth: 125,
  width: '90',
  height: 150,
  weight: 650,
  weight_unit: 'g',
  primary_image: picture,
  barcode: '0001234',
  attributes: [
    attr(85, 'Мой бренд'),
    attr(9, 'Чай<br/>Кофе &amp; вода'),
    attr(1, 'Стекло', 'Стекло', 'Сталь'),
  ],
  complex_attributes: [{ attributes: [attr(2, 'Россия')] }],
};
let passed = 0;
function equal(actual: unknown, expected: unknown) {
  assert.deepEqual(actual, expected);
  passed++;
}
async function fails(promise: Promise<unknown>, pattern?: RegExp) {
  if (pattern) await assert.rejects(promise, pattern);
  else await assert.rejects(promise);
  passed++;
}

async function run() {
  const longId = '9223372036854775807';
  const pages = fake((path, body) => {
    if (path === LIST) {
      if (body.filter?.visibility === 'ARCHIVED')
        return { result: { items: [stub(3)], total_items: 1 } };
      if (body.last_id)
        return { result: { items: [stub(longId)], total_items: 2, last_id: 'end' } };
      return { result: { items: [stub(1)], total_items: '2', total: 1, last_id: 'opaque+/=' } };
    }
    if (path === INFO && Array.isArray(body.product_id))
      return {
        result: {
          items: [
            {
              ...sample,
              id: body.product_id[0],
              offer_id: stub(body.product_id[0]).offer_id,
            },
          ],
        },
      };
    if (path === SPECS) return { result: [{ ...specs, id: body.filter?.product_id?.[0] }] };
    if (path === TREE) return { result: tree };
    if (path === DICT) return { result: labels };
    throw new Error('Unexpected API request');
  });
  const first = await readOzonPage(pages.client);
  equal(first.total, null);
  const p = first.products[0];
  equal(
    [p.id, p.offerId, p.sku, p.name, p.brand, p.status, p.groupId],
    ['1', 'offer-1', '1234', 'Кружка', 'Мой бренд', 'Продаётся', '18'],
  );
  equal(
    [p.categoryKey, p.category, p.price, p.currency, p.archived],
    ['123:456', 'Кружки', 850.5, 'RUB', false],
  );
  equal([p.lengthCm, p.widthCm, p.heightCm, p.weightKg], [12.5, 9, 15, 0.65]);
  equal(p.photos, [picture, alternate]);
  equal(p.barcodes, ['0001234', '555']);
  equal(p.description, 'Чай\nКофе & вода');
  equal(p.attributes.slice(-2), [
    { name: 'Материал', values: ['Стекло', 'Сталь'] },
    { name: 'Страна', values: ['Россия'] },
  ]);
  equal([p.warnings, first.warnings], [[], []]);
  const second = await readOzonPage(pages.client, first.nextCursor!);
  equal(second.products[0].id, longId);
  const third = await readOzonPage(pages.client, second.nextCursor!);
  equal([third.products[0].archived, third.total, third.nextCursor], [true, 3, null]);
  equal(
    pages.calls
      .filter((c) => c.path === LIST)
      .map(({ body }) => [body.filter?.visibility, body.last_id]),
    [
      ['ALL', ''],
      ['ALL', 'opaque+/='],
      ['ARCHIVED', ''],
    ],
  );
  equal(
    pages.calls.filter((c) => c.path === SPECS).map(({ body }) => body.filter?.visibility),
    ['ALL', 'ALL', 'ARCHIVED'],
  );
  equal([pages.count(TREE), pages.count(DICT), pages.count(DESCRIPTION)], [1, 1, 0]);
  equal(pages.calls.find((c) => c.path === DICT)?.body, {
    description_category_id: 123,
    type_id: 456,
    language: 'RU',
  });

  const empty = fake(() => ({ result: { total_items: 0 } }));
  const archive = await readOzonPage(empty.client);
  equal(archive.products, []);
  equal(await readOzonPage(empty.client, archive.nextCursor!), {
    products: [],
    warnings: [],
    total: 0,
    nextCursor: null,
  });
  equal(
    empty.calls.map((c) => c.path),
    [LIST, LIST],
  );

  const chunked = fake((path, body) => {
    if (path === LIST) return { result: { items: [stub(1), stub(2)], total: 2 } };
    if (path === INFO) return { items: [{ id: 2, offer_id: 'wrong', price: 999 }, sample] };
    if (path === SPECS)
      return body.last_id
        ? { result: [{ ...specs, id: '2', attributes: [attr(1234567, 'Лёгкий')] }] }
        : { result: [specs], last_id: 'spec-page' };
    if (path === DESCRIPTION)
      return { result: { id: 2, description: '<p>Запасное описание</p>', name: 'Вторая' } };
    throw new Error('Unexpected API request');
  });
  const partial = await readOzonPage(chunked.client);
  equal(chunked.count(SPECS), 2);
  equal(chunked.count(DESCRIPTION), 1);
  equal(
    partial.products.map((x) => x.name),
    ['Кружка', 'Вторая'],
  );
  equal(partial.products[1].price, null);
  equal(partial.products[1].description, 'Запасное описание');
  equal(partial.products[1].attributes, [
    { name: 'Характеристика Ozon №1234567', values: ['Лёгкий'] },
    { name: 'Страна', values: ['Россия'] },
  ]);
  equal(partial.products[1].warnings.length >= 2 && partial.warnings.length > 0, true);

  const blocked = fake((path, body) => {
    if (path === LIST)
      return { result: { items: Array.from({ length: 12 }, (_, i) => stub(i + 1)) } };
    if (path === INFO && Array.isArray(body.product_id))
      return { items: body.product_id.map((id) => ({ id, price: 4, currency_code: 'EUR' })) };
    throw new OzonApiError('sensitive upstream message', 403, path);
  });
  const noDetails = await readOzonPage(blocked.client);
  equal(noDetails.products.length, 12);
  equal(noDetails.products[0].categoryKey, 'product-1');
  equal(noDetails.products[0].currency, 'EUR');
  equal(
    noDetails.products.every((x) => x.warnings.length > 0),
    true,
  );
  equal(blocked.count(DESCRIPTION) <= 5, true);
  equal(JSON.stringify(noDetails).includes('sensitive'), false);
  await fails(
    readOzonPage(fake((path) => (path === LIST ? { result: { items: [stub(1)] } } : {})).client),
    /карточки/,
  );

  const full = fake((path, body) => {
    if (path === LIST)
      return {
        result: {
          items: Array.from({ length: body.limit! }, (_, i) => stub(i + 1)),
          last_id: 'repeat',
        },
      };
    if (path === INFO && Array.isArray(body.product_id))
      return { items: body.product_id.map((id) => ({ id })) };
    if (path === SPECS)
      return {
        result: body.filter?.product_id?.map((id) => ({
          id,
          attributes: [attr(4191, 'Из партии')],
        })),
      };
    throw new Error('Unexpected API request');
  });
  const page = await readOzonPage(full.client);
  equal(page.products.length, 50);
  equal(full.calls.length, 3);
  const end = await readOzonPage(
    fake(() => ({ result: { total_items: 50 } })).client,
    page.nextCursor!,
  );
  equal(end.products, []);
  equal(end.nextCursor !== null, true);
  await fails(readOzonPage(full.client, page.nextCursor!), /повторил/);
  for (const invalid of [
    {},
    { items: [stub('abc')] },
    { items: [stub(Number.MAX_SAFE_INTEGER + 1)] },
    { items: [stub(1), stub(1)] },
    { items: [], total_items: 1 },
    { items: [stub(1)], total_items: 2 },
  ]) {
    await fails(readOzonPage(fake(() => ({ result: invalid })).client));
  }
  const before = empty.calls.length;
  for (const raw of [
    'not-a-cursor',
    'x'.repeat(2049),
    Buffer.from(JSON.stringify({ archived: true, last: '\r\n', seen: 2, active: 3 })).toString(
      'base64url',
    ),
  ]) {
    await fails(readOzonPage(empty.client, raw), /указатель/);
  }
  equal(empty.calls.length, before);

  const map = (detail: object, attrs: object) =>
    sourceProduct(
      stub(1),
      { ...sample, ...detail },
      { ...specs, ...attrs },
      new Map(),
      new Map(),
      false,
    );
  const converted = map(
    { is_autoarchived: true, price: 1200 },
    { dimension_unit: 'in', weight_unit: 'lb', depth: 2, weight: 2 },
  );
  equal(
    [converted.lengthCm, converted.weightKg, converted.archived, converted.price],
    [5.08, 0.90718474, true, 1200],
  );
  const invalid = map(
    { price: '1e9', currency_code: 'USD' },
    { dimension_unit: '?', weight_unit: '?' },
  );
  equal(
    [invalid.lengthCm, invalid.heightCm, invalid.widthCm, invalid.weightKg, invalid.price],
    [null, null, null, null, null],
  );
  equal(
    invalid.warnings.some((w) => w.includes('упаковки')),
    true,
  );
  equal(
    invalid.warnings.some((w) => w.includes('цены Ozon')),
    true,
  );
  const promo = map(
    { price: '1.45', old_price: '9.9', min_price: '0.5', marketing_price: '1.2' },
    {},
  );
  equal(promo.price, 1.45);
  const noPrice = map({ price: null, old_price: '9.9', min_price: '0.5' }, {});
  equal(noPrice.price, null);
  const unsupported = map({ images: [picture + '?size=300'] }, {});
  equal(unsupported.photos, [picture, picture + '?size=300']);
  equal(
    unsupported.warnings.some((w) => w.includes('просмотра')),
    true,
  );
  const missing = fake((path) => {
    if (path === LIST) return { result: { items: [{ product_id: 17 }] } };
    if (path === INFO) return { items: [{ id: 17, description_category_id: 123 }] };
    if (path === SPECS) return { result: [] };
    if (path === DESCRIPTION) return { result: { id: 999, description: 'Чужой текст' } };
    throw new Error('Unexpected request');
  });
  const emptyFields = (await readOzonPage(missing.client)).products[0];
  equal(emptyFields.category, 'Дом');
  equal(emptyFields.description, '');
  for (const word of ['название', 'артикула', 'описания', 'фотографий', 'штрихкода']) {
    equal(
      emptyFields.warnings.some((warning) => warning.includes(word)),
      true,
    );
  }
  const unsafe = map(
    {
      images: [
        'http://ir.ozone.ru/x',
        'https://ozone.ru.invalid/x',
        'https://foo@ozon.ru/x',
        'javascript:x',
        'https://127.0.0.1/x',
      ],
    },
    {},
  );
  equal(unsafe.photos, [picture]);
  equal(
    unsafe.warnings.some((w) => w.includes('HTTPS')),
    true,
  );
  const large = map(
    { images: Array.from({ length: 101 }, (_, i) => picture + i + '.jpg') },
    {
      attributes: [
        attr(4191, 'д'.repeat(100_001)),
        ...Array.from({ length: 500 }, (_, i) => attr(i + 100, 'текст')),
      ],
    },
  );
  equal(
    [large.photos.length, large.description.length, large.attributes.length],
    [100, 100000, 500],
  );
  equal(
    large.warnings.some((w) => w.includes('обрезаны')),
    true,
  );
  console.log(passed + ' passed, 0 failed');
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
