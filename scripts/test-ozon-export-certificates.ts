// PURPOSE: Exercise private certificate exports with synthetic Ozon replies and an in-memory ZIP only.
// Run with pnpm tsx scripts/test-ozon-export-certificates.ts
import assert from 'node:assert/strict';
import Papa from 'papaparse';
import { OzonApiError, OzonClient } from '../src/lib/marketplaces/ozon/client';
import { CatalogIndex } from '../src/lib/ozon-export/catalog-index';
import { writeCertificates } from '../src/lib/ozon-export/certificates';
import { ExportZip } from '../src/lib/ozon-export/zip';

const list = '/v1/product/certificate/list';
const links = '/v2/product/certificate/products/list';
const marker = 'private-error-must-never-leak';
const sku = '9007199254740993';
const example = {
  certificate_id: 42,
  certificate_name: '=2+1',
  certificate_number: 'ЕАЭС; "АБВ"',
  type_code: 'DECLARATION',
  status_code: 'ACTIVE',
  issue_date: '2025-02-01',
  expire_date: '2027-02-01',
  accordance_type_code: 'EAC',
  rejection_reason_code: null,
  verification_comment: '@SUM(1)\nтест',
  products_count: 1,
  extra: marker,
};
const product = {
  sku,
  offer_id: '006',
  status: 'ACTIVE',
  name: '+100',
  image: 'image.jpg',
  extra: marker,
};
const page = (...certificates: unknown[]) => ({ certificates, page_count: 1 });
const batch = (...products: unknown[]) => ({ products, total: products.length });

type Options = Parameters<OzonClient['post']>[3];
function fixture(...responses: unknown[]) {
  const calls: [string, unknown][] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const controller = new AbortController();
  const client = new OzonClient({ clientId: 'test', apiKey: 'test' });
  client.post = async <T>(path: string, body: unknown, _schema?: unknown, options?: Options) => {
    calls.push([path, body]);
    signals.push(options?.signal);
    const response = responses.shift();
    if (response instanceof Error) throw response;
    if (typeof response === 'function') return response(controller) as T;
    return response as T;
  };
  const index = new CatalogIndex();
  index.add({ productId: '121', offerId: '006', skus: [sku] });
  const files = new Map<string, string>();
  const zip = new ExportZip(async () => {}, controller.signal);
  const add = zip.add.bind(zip);
  zip.add = async (name, text) => {
    files.set(name, String(text));
    await add(name, text);
  };
  async function collect() {
    const summary = await writeCertificates(client, controller.signal, index, zip);
    await zip.close();
    assert.deepEqual([...files.keys()], ['private/certificates.json', 'private/certificates.csv']);
    assert.ok(signals.every((s) => s === controller.signal));
    const raw = files.get('private/certificates.json')!;
    const csv = files.get('private/certificates.csv')!;
    assert.ok(![raw, csv, JSON.stringify(summary)].some((s) => s.includes(marker)));
    assert.ok(csv.startsWith('\ufeff'));
    const table = Papa.parse<string[]>(csv, { delimiter: ';', skipEmptyLines: true });
    assert.deepEqual(table.errors, []);
    assert.ok(table.data.every((line) => line.length === table.data[0].length));
    const { certificates, schema, ...metadata } = JSON.parse(raw);
    assert.equal(schema, 1);
    assert.deepEqual(metadata, summary);
    return { summary, certificates, rows: table.data.slice(1) };
  }
  return { calls, controller, index, zip, collect };
}

async function complete() {
  const initial = Array.from({ length: 99 }, (_, i) => ({ sku: i + 1, offer_id: 'group' }));
  const second = { ...example, certificate_id: '9007199254740995', certificate_number: 'Б' };
  const standalone = { ...example, certificate_id: 44, products_count: 0 };
  const data = fixture(
    { result: { certificates: [{ ...example, products_count: 102 }], page_count: '2' } },
    { certificates: [second, standalone], page_count: 2 },
    { products: [...initial, product], total: '102' },
    { result: { products: [{ sku: 100, offer_id: 'group' }], total: 102 } },
    { products: [{ sku: 101, offer_id: 'group' }], total: 102 },
    batch(product),
    batch(),
  );
  data.index.add({
    productId: '122',
    offerId: 'group',
    skus: Array.from({ length: 101 }, (_, i) => String(i + 1)),
  });
  const { summary, certificates, rows } = await data.collect();
  assert.deepEqual(summary, { documents: 3, links: 103, unlinked: 0, warnings: [] });
  assert.deepEqual(data.calls, [
    [list, { page: 1, page_size: 100 }],
    [list, { page: 2, page_size: 100 }],
    [links, { certificate_id: 42, limit: 100 }],
    [links, { certificate_id: 42, limit: 100, last_id: sku }],
    [links, { certificate_id: 42, limit: 100, last_id: '100' }],
    [links, { certificate_id: second.certificate_id, limit: 100 }],
    [links, { certificate_id: 44, limit: 100 }],
  ]);
  assert.equal(certificates[0].products[99].product_id, '121');
  assert.equal(certificates[1].products[0].product_id, '121');
  assert.equal(certificates[1].products[0].image, product.image);
  assert.equal(certificates[0].verification_comment, example.verification_comment);
  assert.equal(certificates[2].complete, true);
  assert.equal(rows.length, 104);
  assert.ok(rows[99].includes(example.certificate_number));
  for (const cell of [
    "'=2+1",
    "'+100",
    "'006",
    "'" + sku,
    "'" + example.verification_comment,
    '121',
    example.issue_date,
    example.expire_date,
    example.status_code,
    example.type_code,
  ]) {
    assert.ok(rows[99].includes(cell));
  }
  assert.ok(rows[102].includes("'" + second.certificate_id));
  assert.ok(rows[103].includes('44'));
}

async function reconcile() {
  const data = fixture(
    page({ ...example, products_count: 4 }),
    batch(
      { sku, offer_id: 'other' },
      { sku: 2, offer_id: 'other' },
      { sku: 3, offer_id: '006' },
      { offer_id: '006' },
    ),
  );
  data.index.add({ productId: '122', offerId: 'other', skus: ['2'] });
  data.index.add({ productId: '123', offerId: 'ambiguous', skus: ['2'] });
  const { summary, certificates } = await data.collect();
  assert.equal(summary.links, 4);
  assert.equal(summary.unlinked, 3);
  assert.ok(summary.warnings.length);
  const items = certificates[0].products;
  for (const item of items.slice(0, 3)) assert.equal(item.product_id, null);
  assert.equal(items[3].matched_by, 'offerId');
  const repeated = fixture(
    { certificates: [example], page_count: 2 },
    { certificates: [example], page_count: 2 },
    { products: [product], total: 2 },
    { products: [product], total: 3 },
  );
  const partial = await repeated.collect();
  assert.equal(partial.summary.documents, 1);
  assert.equal(partial.summary.links, 1);
  assert.ok(partial.summary.warnings.length);
  assert.equal(partial.certificates[0].complete, false);
  assert.equal(repeated.calls.length, 4);
}

async function recoverable() {
  for (const error of [
    new Error(marker),
    new OzonApiError(marker, 403, list, { marker }),
    null,
    { result: { certificates: marker } },
    page({ certificate_id: Number.MAX_SAFE_INTEGER + 1 }),
    page(null),
  ]) {
    const data = fixture(error);
    const { summary, rows } = await data.collect();
    assert.equal(data.calls.length, 1);
    assert.equal(summary.documents, 0);
    assert.ok(summary.warnings.length);
    assert.equal(rows.length, 0);
  }
  for (const status of [401, 402, 403, 429, 503]) {
    const data = fixture(
      page(example, { ...example, certificate_id: 99 }),
      new OzonApiError(marker, status, links, { marker }),
    );
    const { summary, certificates } = await data.collect();
    assert.equal(data.calls.length, 2);
    assert.equal(summary.documents, 2);
    assert.equal(summary.links, 0);
    assert.ok(summary.warnings.length);
    assert.equal(certificates[1].complete, false);
  }
  const data = fixture(
    page(example, { ...example, certificate_id: 99 }),
    new OzonApiError(marker, 404, links),
    batch(product),
  );
  assert.equal((await data.collect()).summary.links, 1);
  for (const reply of [
    { products: [], total: 1 },
    { products: marker },
    batch(null),
    batch({ ...product, sku: 2 ** 53 }),
    batch({ ...product, offer_id: 'x'.repeat(32_769) }),
    { products: Array(101).fill(product), total: 101 },
  ]) {
    const bad = fixture(page(example), reply);
    const result = await bad.collect();
    assert.equal(result.summary.links, 0);
    assert.equal(result.certificates[0].complete, false);
    assert.ok(result.summary.warnings.length);
    assert.equal(bad.calls.length, 2);
  }
  const empty = fixture({ certificates: [], page_count: 0 });
  assert.deepEqual((await empty.collect()).summary, {
    documents: 0,
    links: 0,
    unlinked: 0,
    warnings: [],
  });
}

async function bounded() {
  const data = fixture(
    ...Array.from({ length: 20 }, (_, i) => ({
      result: { certificates: [{ ...example, certificate_id: i + 1 }] },
      page_count: 100_000,
    })),
    ...Array(20).fill({ result: { products: [product] }, total: 1 }),
  );
  const { summary } = await data.collect();
  assert.equal(summary.documents, 20);
  assert.equal(summary.links, 20);
  assert.equal(data.calls.length, 40);
  assert.equal(summary.warnings.length, 1);
  assert.match(summary.warnings[0], /предел/);
}

async function fatal() {
  const cancelled = fixture(page(example));
  cancelled.controller.abort(marker);
  await assert.rejects(cancelled.collect(), { name: 'AbortError' });
  assert.equal(cancelled.calls.length, 0);
  const running = fixture(page(example), (controller: AbortController) => {
    controller.abort(marker);
    throw new Error(marker);
  });
  await assert.rejects(running.collect(), { name: 'AbortError' });
  const broken = fixture(page());
  broken.zip.add = async () => {
    throw new Error('ZIP failure');
  };
  await assert.rejects(broken.collect(), /ZIP failure/);
}

async function main() {
  await complete();
  await reconcile();
  await recoverable();
  await bounded();
  await fatal();
  console.log('OK · Ozon certificate export checks passed');
}
void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
