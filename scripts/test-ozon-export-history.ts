// PURPOSE: Exercise Ozon version history end to end with the real ZIP writer and in-memory files only.
import assert from 'node:assert/strict';
import type { FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { OzonClient } from '../src/lib/marketplaces/ozon/client';
import { buildArchive } from '../src/lib/ozon-export/archive';
import { catalogRequest, selectCatalog } from '../src/lib/ozon-export/catalog-selection';
import { scopeKey, type Scope } from '../src/lib/ozon-export/cache';
import { CardReader } from '../src/lib/ozon-export/history';
import { readCatalogue, showCard, compareCards } from '../src/lib/ozon-export/history-cards';
import { fullCapture, HistoryStore, noVersion } from '../src/lib/ozon-export/history-store';
import type { HistoryList } from '../src/lib/ozon-export/history-types';
import { directory, jsonEntry, readEntry } from '../src/lib/ozon-export/history-zip';
import type { ExportProduct } from '../src/lib/ozon-export/products';
import { emptyCounts, ExportIssue, type ExportJob } from '../src/lib/ozon-export/types';
import { ExportZip, maxArchiveBytes, zipEnd } from '../src/lib/ozon-export/zip';

const uuid = (n: number) => String(n).padStart(8, '0') + '-0000-4000-8000-000000000000';
const ozonId = uuid(51);
const scope: Scope = { tenantId: uuid(52), userId: uuid(53), clientId: 'fixture', ozonId };
const issue = (code: number) => (e: unknown) => e instanceof ExportIssue && e.status === code;
const signal = new AbortController().signal;
const photo = 'https://ir.ozone.ru/a.jpg',
  movie = 'https://cdnvideo.v.ozone.ru/offline.mp4';
const jpeg = Buffer.from('ffd8ffda00000000000000000000ffd9', 'hex');
const video = Buffer.from('\0\0\0\x10ftypisom0000mdatmoov');
const options = {
  scope: 'products',
  source: 'api',
  raw: true,
  photos: true,
  videos: true,
} as const;
const all = { page: 1, q: '', filter: 'all' } as const;
type Snapshot = { job: ExportJob; bytes: Buffer };

function job(n: number): ExportJob {
  return {
    id: uuid(n),
    options,
    startedAt: '2020-01-01T00:00:00.000Z',
    expiresAt: '2020-01-02T00:00:00.000Z',
    status: 'ready',
    stage: 'complete',
    notes: [],
    counts: emptyCounts(),
    bytes: 0,
  };
}
function product(n: number, extra: Partial<ExportProduct> = {}): ExportProduct {
  return {
    productId: String(n),
    offerId: 'item-' + n,
    name: 'Товар ' + n,
    archived: false,
    description: 'Текст ' + n,
    skus: [String(n + 3000)],
    raw: { info: { source: 'private-only' } },
    warnings: [],
    photos: [],
    videos: [],
    ...extra,
  };
}
async function pack(
  n: number,
  write: (zip: ExportZip, j: ExportJob) => Promise<void>,
): Promise<Snapshot> {
  const chunks: Buffer[] = [];
  const zip = new ExportZip(async (part) => {
    chunks.push(Buffer.from(part));
  }, signal);
  const j = job(n);
  await write(zip, j);
  j.bytes = zip.bytes;
  j.stage = 'complete';
  j.status = j.notes.length ? 'partial' : 'ready';
  return { job: j, bytes: Buffer.concat(chunks) };
}
async function snapshot(n: number, products: ExportProduct[]) {
  return pack(n, async (zip, j) => {
    // No real client, request or credential. A missing dependency must fail instead of falling through.
    await buildArchive(zip, j, {} as OzonClient, signal, [], {
      async *exportProducts() {
        yield* products;
      },
      async *exportReviews() {
        yield* [];
        assert.fail('unexpected reviews');
      },
      async readCatalogIndex() {
        assert.fail('unexpected lookup');
      },
      async reviewCount() {
        assert.fail('unexpected count');
      },
      async writeCertificates() {
        return { documents: 0, links: 0, unlinked: 0, warnings: [] };
      },
      mediaReaders: {
        photos: async (url) => ({
          bytes: url === photo ? jpeg : Buffer.concat([jpeg.subarray(0, 6), jpeg.subarray(4)]),
          extension: 'jpg',
          contentType: 'image/jpeg',
        }),
        videos: async () => ({ bytes: video, extension: 'mp4', contentType: 'video/mp4' }),
      },
    });
  });
}

// Emulate the positional reads and inclusive ranges used by the server. Never create a temp directory.
function memory(
  bytes: Buffer,
  base = 0,
  close = () => {},
  beforeRead?: () => Promise<void>,
): FileHandle {
  return {
    async read(dst: Buffer, offset: number, length: number, at: number) {
      await beforeRead?.();
      const from = at - base;
      assert(from >= 0);
      return {
        bytesRead:
          from >= bytes.length ? 0 : bytes.copy(dst, offset, from, from + Math.min(length, 8192)),
      };
    },
    async close() {
      close();
    },
    createReadStream({
      start,
      end,
      autoClose,
    }: {
      start: number;
      end: number;
      autoClose: boolean;
    }) {
      assert(autoClose && start >= 0 && end < bytes.length);
      return Readable.from([bytes.subarray(start, end + 1)]).once('close', close);
    },
  } as unknown as FileHandle;
}
async function read({ job, bytes }: Snapshot) {
  const file = memory(bytes);
  return { file, catalogue: await readCatalogue(file, job, ozonId) };
}
class Fixtures extends HistoryStore {
  opened = 0;
  closed = 0;
  signature = '1';
  onRead?: (id: string) => Promise<void>;
  constructor(readonly files: Snapshot[]) {
    super('\0');
  }
  async list(s: Scope): Promise<HistoryList> {
    assert.equal(scopeKey(s), scopeKey(scope));
    return {
      warning: null,
      versions: this.files.map(({ job: j }) => ({
        ...j.counts,
        id: j.id,
        notes: j.notes,
        bytes: j.bytes,
        startedAt: j.startedAt,
        status: j.status === 'ready' ? 'ready' : 'partial',
      })),
    };
  }
  async open(s: Scope, id: string) {
    const source = this.files.find((f) => f.job.id === id);
    if (!source || scopeKey(s) !== scopeKey(scope)) throw noVersion();
    this.opened++;
    const file = memory(
      source.bytes,
      0,
      () => {
        this.closed++;
      },
      this.onRead && (() => this.onRead!(id)),
    );
    return { file, job: source.job, signature: this.signature };
  }
}
const request = (range?: string, method = 'GET') =>
  new Request('https://example.invalid/history', { method, headers: range ? { range } : {} });
const getBody = async (res: Response) => Buffer.from(await res.arrayBuffer());
let passed = 0,
  failed = 0;
async function test(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
  } catch (e) {
    console.error(name, e);
    failed++;
  }
}

async function main() {
  await test('Only full products-only API jobs qualify', async () => {
    assert(fullCapture(options));
    for (const flag of ['photos', 'videos', 'raw'] as const)
      assert(!fullCapture({ ...options, [flag]: false }));
    for (const scope of ['reviews', 'all'] as const) assert(!fullCapture({ ...options, scope }));
    assert(!fullCapture({ ...options, source: 'csv' }));
  });
  const stable = product(2, {
    skus: ['301', '311'],
    photos: [photo],
    raw: { info: { barcodes: ['a', 'b'] } },
  });
  const older = await snapshot(1, [
    product(1, { name: 'БЫЛО', skus: ['901'], offerId: 'Old001', photos: [photo] }),
    stable,
    product(3, { archived: true }),
  ]);
  const newer = await snapshot(2, [
    product(1, {
      name: 'Стало',
      description: 'Новый текст',
      archived: true,
      groupId: 'x',
      categoryPath: ['Тест'],
      photos: ['https://ir.ozone.ru/b.jpg', 'https://example.invalid/skip'],
      videos: [movie],
      warnings: ['Строка', 'Строка'],
      raw: { info: { price: '17.50', width: 5, barcodes: ['a'], source: 'private-only' } },
      attributes: [{ id: '1', name: 'Вес', source: 'attributes', values: ['500'] }],
    }),
    { ...stable, skus: [...stable.skus].reverse(), raw: { info: { barcodes: ['b', 'a'] } } },
    product(4),
  ]);
  const old = await read(older),
    next = await read(newer);
  const compare = (q: string) =>
    compareCards(next.catalogue, old.catalogue, { ...all, q }, older.job.id);
  await test('Compare by productId, including vanished items, archived status and deduplicated media', async () => {
    const page = compare('');
    assert.deepEqual(page.counts, { all: 4, added: 1, removed: 1, changed: 1, unchanged: 1 });
    assert.deepEqual(
      page.rows.map((r) => r.productId),
      ['1', '4', '3', '2'],
    );
    assert.deepEqual(
      new Set(page.rows[0].fields),
      new Set([
        'Название',
        'Артикул',
        'SKU',
        'Описание',
        'Фото',
        'Видео',
        'Характеристики',
        'Цена',
        'Категория',
        'Габариты',
        'Штрихкоды',
        'Группа',
        'Статус',
      ]),
    );
    assert.equal(page.rows[2].archived, true);
    for (const q of ['901', ' old001 ', 'было', 'СТАЛО'])
      assert.deepEqual(
        compare(q).rows.map((r) => r.productId),
        ['1'],
      );
    const removed = compareCards(
      next.catalogue,
      old.catalogue,
      { ...all, filter: 'removed' },
      older.job.id,
    );
    assert.equal(removed.found, 1);
    assert.equal(removed.counts.all, 4);
    assert.equal(removed.rows[0].change, 'removed');
  });
  await test('Private rows, source URLs and duplicate warnings stay out of detail', async () => {
    const detail = await showCard(next, old, '1');
    assert.equal(detail.previous?.name, 'БЫЛО');
    assert.equal(detail.current?.name, 'Стало');
    assert.equal(detail.current?.description, 'Новый текст');
    assert.equal(detail.current?.attributes[0].name, 'Вес');
    assert.equal(detail.current?.price, '17.50');
    assert.equal(detail.current?.warnings.filter((w) => w === 'Строка').length, 1);
    assert(detail.current?.warnings.some((w) => w.includes('Недоступно фото')));
    assert.equal(
      detail.previous?.cover,
      '/api/ozon-export/history?ozonId=' + ozonId + '&id=' + uuid(1) + '&media=0',
    );
    assert.equal(detail.current?.cover, detail.current?.photos[0]);
    assert(detail.current?.videos[0].endsWith('&id=' + uuid(2) + '&media=1'));
    assert.doesNotMatch(JSON.stringify(detail), /private-only|ozone\.ru|example\.invalid/);
    const gone = await showCard(next, old, '3');
    assert.equal(gone.current, null);
    assert.equal(gone.previous?.name, 'Товар 3');
    assert.equal((await showCard(next, old, '4')).previous, null);
  });
  await test('First version, zero products and multiple product parts paginate without gaps', async () => {
    const empty = await read(await snapshot(3, []));
    assert.equal(compareCards(empty.catalogue, null, all, null).found, 0);
    const big = await read(
      await snapshot(
        4,
        Array.from({ length: 251 }, (_, i) => product(i + 1)),
      ),
    );
    const first = compareCards(big.catalogue, null, all, null);
    assert.equal(first.pages, 11);
    assert.equal(first.rows.length, 24);
    const ids = new Set<string>();
    for (let page = 1; page <= first.pages; page++)
      for (const row of compareCards(big.catalogue, null, { ...all, page }, null).rows) {
        assert.equal(row.change, 'initial');
        ids.add(row.productId);
      }
    assert.equal(ids.size, 251);
    assert.equal(compareCards(big.catalogue, null, { ...all, page: 100 }, null).rows.length, 11);
  });

  await test('Saved catalog uses the chosen version only, allowing explicit archived selection', async () => {
    const store = new Fixtures([newer, older]), reader = new CardReader(store);
    const base = { ozonId, id: uuid(2), format: 'wb' } as const;
    const active = await selectCatalog(reader, scope, { ...base, selection: 'active' });
    assert.deepEqual(active.products.map(p => p.productId), ['2', '4']);
    const all = await selectCatalog(reader, scope, { ...base, selection: 'all' });
    assert.deepEqual(all.products.map(p => p.productId), ['1', '2', '4']);
    assert.equal(all.capturedAt, newer.job.startedAt);
    assert.equal(all.products[0].dimensions?.width, '5');
    assert(!JSON.stringify(all).includes('private-only'));
    assert(!JSON.stringify(all).includes('/api/'));
    const selection = { ...base, selection: 'selected' as const, productIds: ['1', '3'] };
    await assert.rejects(selectCatalog(reader, scope, selection), issue(409));
    const past = await selectCatalog(reader, scope, { ...selection, id: uuid(1) });
    assert.deepEqual(past.products.map(p => p.productId), ['1', '3']);
    assert.equal(past.products[0].name, 'БЫЛО');
    assert(past.products[1].archived);
    for (const key of ['tenantId', 'userId', 'clientId', 'ozonId'] as const) {
      const other = { ...scope, [key]: uuid(61) };
      await assert.rejects(selectCatalog(reader, other, { ...selection, ozonId: other.ozonId }), issue(404));
    }
    assert.equal(store.opened, store.closed);
    const request = (input: unknown, marker = '1', suffix = '') => catalogRequest(
      new Request('https://example.invalid/api/ozon-export/catalog' + suffix, {
        method: 'POST', body: JSON.stringify(input), headers: { 'Content-Type': 'application/json', 'X-Ozon-Export': marker },
      }),
    );
    assert.deepEqual(await request(selection), selection);
    await assert.rejects(request(selection, ''), issue(403));
    await assert.rejects(request(selection, '1', '?other=1'), issue(400));
    for (const productIds of [[], ['1', '1'], ['01'], [1], ['x'], Array.from({ length: 2001 }, (_, i) => String(i + 1))]) {
      await assert.rejects(request({ ...selection, productIds }), issue(400));
    }
    await assert.rejects(request({ ...selection, selection: 'active' }), issue(400));
    await assert.rejects(request({ ...selection, tenantId: uuid(99) }), issue(400));
    await assert.rejects(request({ ...selection, format: 'publish' }), issue(400));
    await assert.rejects(request('a'.repeat(82000)), issue(413));
  });

  await test('History outlives temporary expiry, verifies scope and compares to the immediate predecessor', async () => {
    const store = new Fixtures([newer, older]),
      reader = new CardReader(store);
    const cmd = { ozonId, id: uuid(2), action: 'cards', ...all } as const;
    const versions = await reader.query(scope, { ozonId, action: 'versions' });
    assert('versions' in versions && versions.versions[0].status === 'partial');
    assert.deepEqual(await reader.query(scope, cmd), compare(''));
    const initial = await reader.query(scope, { ...cmd, id: uuid(1) });
    assert(
      'rows' in initial &&
        initial.previousId === null &&
        initial.rows.every((r) => r.change === 'initial'),
    );
    const card = { action: 'card', ozonId, id: uuid(2), productId: '3' } as const;
    assert.deepEqual(await reader.query(scope, card), await showCard(next, old, '3'));
    await assert.rejects(reader.query(scope, { ...card, productId: '99' }), issue(404));
    await assert.rejects(reader.query(scope, { ...cmd, id: uuid(55) }), issue(404));
    await assert.rejects(reader.query(scope, { ...cmd, ozonId: uuid(56) }), issue(404));
    for (const key of ['tenantId', 'userId', 'clientId', 'ozonId'] as const) {
      const other = { ...scope, [key]: uuid(99) };
      assert.notEqual(scopeKey(scope), scopeKey(other));
      await assert.rejects(reader.download(other, request(), uuid(2), 0), issue(404));
    }
    assert.equal(store.closed, store.opened);
  });
  await test('A broken predecessor cannot hide the selected version or manufacture changes', async () => {
    const entries = await directory(old.file, older.bytes.length);
    const card = { ozonId, id: uuid(2), action: 'card', productId: '1' } as const;
    for (const name of ['site/products.json', 'private/products/1.json']) {
      const bytes = Buffer.from(older.bytes);
      bytes[entries.get(name)!.start] ^= 1;
      const store = new Fixtures([newer, { ...older, bytes }]);
      const reader = new CardReader(store);
      if (name.startsWith('site/')) {
        const cmd = { ...all, ozonId, id: uuid(2), action: 'cards', filter: 'changed' } as const;
        const page = await reader.query(scope, cmd);
        assert('rows' in page && page.comparisonWarning && page.previousId === null);
        assert.equal(page.found, newer.job.counts.products);
        assert(page.rows.every((r) => r.change === 'initial'));
      }
      const result = await reader.query(scope, card);
      assert('current' in result && result.comparisonWarning);
      assert.equal(result.current?.name, 'Стало');
      assert.equal(result.previous, null);
      assert.deepEqual(result.fields, []);
      await assert.rejects(reader.query(scope, { ...card, id: uuid(1) }), issue(422));
      assert.equal(store.opened, store.closed);
    }
  });
  await test('Version archive and media byte ranges never cross into adjacent files', async () => {
    const store = new Fixtures([newer, older]),
      reader = new CardReader(store);
    const archive = await reader.download(scope, request(), uuid(1));
    assert.equal(archive.headers.get('content-type'), 'application/zip');
    assert.match(
      archive.headers.get('content-disposition')!,
      /^attachment; filename="ozon-products-/,
    );
    assert.deepEqual(await getBody(archive), older.bytes);
    const img = await reader.download(scope, request('bytes=1-3'), uuid(1), 0);
    assert.equal(img.status, 206);
    assert.equal(img.headers.get('content-type'), 'image/jpeg');
    assert.equal(img.headers.get('content-disposition'), 'inline');
    assert.equal(img.headers.get('content-range'), 'bytes 1-3/' + jpeg.length);
    assert.equal(img.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
    assert.match(img.headers.get('cache-control')!, /private, no-store/);
    assert.deepEqual(await getBody(img), jpeg.subarray(1, 4));
    const tail = await reader.download(scope, request('bytes=-5'), uuid(2), 1);
    assert.equal(tail.headers.get('content-type'), 'video/mp4');
    assert.deepEqual(await getBody(tail), video.subarray(-5));
    const head = await reader.download(scope, request(undefined, 'HEAD'), uuid(2), 1);
    assert.equal(head.body, null);
    assert.equal(head.headers.get('content-length'), String(video.length));
    const bad = await reader.download(scope, request('bytes=999-'), uuid(1), 0);
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get('content-range'), 'bytes */' + jpeg.length);
    await assert.rejects(reader.download(scope, request(), uuid(1), 99), issue(404));
    assert.equal(store.opened, store.closed);
  });
  await test('Replaced file invalidates checked MIME, damaged media fails CRC, original ZIP remains downloadable', async () => {
    const store = new Fixtures([older]),
      reader = new CardReader(store);
    await reader.download(scope, request(undefined, 'HEAD'), uuid(1), 0);
    const bytes = Buffer.from(older.bytes);
    bytes[old.catalogue.media[0].start + 7] ^= 1;
    store.files[0] = { ...older, bytes };
    store.signature = '2';
    await assert.rejects(reader.download(scope, request(), uuid(1), 0), issue(422));
    assert.deepEqual(await getBody(await reader.download(scope, request(), uuid(1))), bytes);
    assert.equal(store.closed, store.opened);
  });
  await test('Three concurrent indexes, shared requests coalesce, busy status recovers', async () => {
    const store = new Fixtures(
      [1, 2, 3, 4].map((n) => ({ ...older, job: { ...older.job, id: uuid(n) } })),
    );
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    store.onRead = async (id) => {
      if (id !== uuid(4)) await gate;
    };
    const reader = new CardReader(store);
    const load = (n: number) => reader.download(scope, request(undefined, 'HEAD'), uuid(n), 0);
    const pending = Promise.all([1, 2, 3, 1].map(load));
    try {
      await assert.rejects(load(4), issue(429));
    } finally {
      release();
      await pending;
    }
    assert.equal((await load(4)).status, 200);
    assert.equal(store.opened, store.closed);
  });
  await test('An oversized version retains the original ZIP and cannot break its successor', async () => {
    const large = await pack(5, async (zip, j) => {
      j.counts.products = 25001;
      await zip.add('manifest.json', JSON.stringify({
        schema: 1, startedAt: j.startedAt, options, counts: j.counts, includesProducts: true,
        includesReviews: false, products: ['products.json'],
      }));
      await zip.add('site/products.json', '[]');
      await zip.close();
    });
    const store = new Fixtures([newer, large]);
    const reader = new CardReader(store);
    await assert.rejects(reader.catalogue(scope, large.job.id), issue(413));
    const page = await reader.query(scope, { ...all, id: newer.job.id, ozonId, action: 'cards' });
    assert('rows' in page && page.comparisonWarning && page.previousId === null);
    const download = await reader.download(scope, new Request('https://example.invalid/'), large.job.id);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), large.bytes);
    assert.equal(store.opened, store.closed);
  });
  await test('Reject invalid manifests, unexpected paths, private media, oversized parts and duplicate product IDs', async () => {
    const row = { ...product(1), barcodes: [], attributes: [], categoryPath: [] };
    async function sample(meta: object, rows: object[] = [row]) {
      return pack(5, async (zip, j) => {
        j.counts.products = rows.length;
        await zip.add(
          'manifest.json',
          JSON.stringify({
            schema: 1,
            startedAt: j.startedAt,
            options,
            counts: j.counts,
            includesProducts: true,
            includesReviews: false,
            products: ['products.json'],
            ...meta,
          }),
        );
        await zip.add('site/products.json', JSON.stringify(rows));
        await zip.add(
          'private/products/1.json',
          JSON.stringify({ productId: '2', warnings: ['wrong card'] }),
        );
        await zip.add('site/cards/1.jpg', jpeg);
        await zip.close();
      });
    }
    for (const meta of [
      { schema: 2 },
      { includesReviews: true },
      { includesProducts: false },
      { startedAt: 'other' },
      { counts: { products: 2 } },
      { options: { ...options, raw: false } },
      { products: ['../private/products/1.json'] },
    ]) {
      await assert.rejects(read(await sample(meta)), issue(422));
    }
    for (const file of [
      'cards/1.jpg',
      'media/products/1/photos-1.jpg',
      'https://example.invalid/x.jpg',
    ]) {
      await assert.rejects(
        read(await sample({}, [{ ...row, photos: [{ file, status: 'saved' }] }])),
        issue(422),
      );
    }
    await assert.rejects(read(await sample({}, [row, row])), issue(422));
    await assert.rejects(
      read(
        await sample(
          {},
          Array.from({ length: 251 }, (_, i) => ({ ...row, productId: String(i + 1) })),
        ),
      ),
      issue(422),
    );
    const wrong = await read(await sample({}));
    await assert.rejects(showCard(wrong, null, '1'), issue(422));
  });
  await test('Directory bounds, local names, inflate checks, malformed JSON and short reads', async () => {
    const { bytes } = await pack(6, async (zip) => {
      await zip.add('a.json', JSON.stringify({ v: 'x'.repeat(800) }));
      await zip.add('b.json', 'not json');
      await zip.close();
    });
    const file = memory(bytes);
    const entries = await directory(file, bytes.length);
    const entry = entries.get('a.json')!;
    assert.equal(entry.method, 8);
    assert.deepEqual(await jsonEntry(file, entry), { v: 'x'.repeat(800) });
    await assert.rejects(jsonEntry(file, entry, 64), issue(422));
    await assert.rejects(jsonEntry(file, entries.get('b.json')), issue(422));
    await assert.rejects(jsonEntry(file, undefined), issue(422));
    await assert.rejects(directory(file, maxArchiveBytes + 1), issue(422));
    await assert.rejects(directory(memory(bytes.subarray(0, -1)), bytes.length), issue(422));
    const at = bytes.readUInt32LE(bytes.length - 6);
    const mutate = (n: number) => {
      const copy = Buffer.from(bytes);
      copy[n] ^= 1;
      return memory(copy);
    };
    for (const off of [at, at + 8, at + 42, at + 46 + 1, bytes.length - 22])
      await assert.rejects(directory(mutate(off), bytes.length), issue(422));
    for (const off of [14, 30]) await assert.rejects(readEntry(mutate(off), entry), issue(422));
    await assert.rejects(jsonEntry(mutate(entry.start), entry), issue(422));
  });
  await test('ZIP64 offsets above 4 GiB without allocating media, size cap and forged offset rejection', async () => {
    const rows: Buffer[] = [];
    let at = 0;
    const length = 96 * 1024 ** 2;
    for (let i = 0; i < 44; i++) {
      const name = i + '.mp4';
      const extra = at >= 0xffffffff ? 12 : 0;
      const row = Buffer.alloc(46 + name.length + extra);
      row.writeUInt32LE(0x02014b50);
      row.writeUInt16LE(0x800, 8);
      row.writeUInt32LE(length, 20);
      row.writeUInt32LE(length, 24);
      row.writeUInt16LE(name.length, 28);
      row.writeUInt16LE(extra, 30);
      row.writeUInt32LE(Math.min(at, 0xffffffff), 42);
      row.write(name, 46);
      if (extra) {
        row.writeUInt32LE(0x00080001, row.length - 12);
        row.writeBigUInt64LE(BigInt(at), row.length - 8);
      }
      rows.push(row);
      at += 30 + name.length + length;
    }
    const dir = Buffer.concat(rows);
    const footer = zipEnd(rows.length, dir.length, at);
    const index = () =>
      directory(memory(Buffer.concat([dir, footer]), at), at + dir.length + footer.length);
    assert((await index()).get('43.mp4')!.start > 2 ** 32);
    dir[dir.length - 8] ^= 1;
    await assert.rejects(index(), issue(422));
    dir[dir.length - 8] ^= 1;
    dir.writeUInt32LE(length + 1, 24);
    await assert.rejects(index(), issue(422));
  });
}
main()
  .catch((e) => {
    console.error(e);
    failed++;
  })
  .finally(() => {
    console.log(passed + ' passed, ' + failed + ' failed');
    if (failed) process.exitCode = 1;
  });
