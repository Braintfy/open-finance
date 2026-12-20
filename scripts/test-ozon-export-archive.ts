// PURPOSE: Cross-check an in-memory ZIP from empty through multi-part exports, without seller calls or disk writes.
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { OzonClient } from '../src/lib/marketplaces/ozon/client';
import { buildArchive } from '../src/lib/ozon-export/archive';
import { CatalogIndex } from '../src/lib/ozon-export/catalog-index';
import type { ExportProduct } from '../src/lib/ozon-export/products';
import {
  ReviewAccessError,
  ReviewReadError,
  type ExportReview,
} from '../src/lib/ozon-export/reviews';
import {
  ExportIssue,
  emptyCounts,
  type ExportJob,
  type ExportOptions,
} from '../src/lib/ozon-export/types';
import { ExportZip } from '../src/lib/ozon-export/zip';

const signal = new AbortController().signal;
const client = new OzonClient({ clientId: 'qa', apiKey: 'qa' });
client.post = async () => {
  throw new Error('Offline only');
};
const photo = 'https://ir.ozone.ru/example.jpg';
const movie = 'https://cdnvideo.v.ozone.ru/test.mp4';
const privateText = 'not-for-site';
const product: ExportProduct = {
  productId: '20',
  offerId: '0011',
  skus: ['200', '201'],
  name: '<script>test</script>',
  archived: true,
  description: 'A&B',
  photos: [photo, photo],
  videos: [movie],
  raw: {
    info: { source: privateText },
    prices: { price: { price: '123.40', net_price: privateText } },
  },
  warnings: [],
};
const review: ExportReview = {
  id: 'one',
  sku: '201',
  rating: 5,
  text: '=SUM(1+2)',
  publishedAt: '2026-01-01',
  status: 'NEW',
  orderStatus: 'DELIVERED',
  photos: [photo],
  videos: [],
  isRatingParticipant: true,
  warnings: [],
  raw: { seller: privateText },
  replies: [
    {
      id: 'r',
      parentId: '',
      text: 'hello',
      publishedAt: '2026-01-02',
      isOwner: true,
      isOfficial: false,
    },
  ],
};
const source = {
  async writeCertificates(
    _client: OzonClient,
    _signal: AbortSignal,
    index: CatalogIndex,
    zip: ExportZip,
  ) {
    assert.equal(index.match('201').productId, '20');
    await zip.add('private/certificates.csv', privateText);
    return { documents: 1, links: 2, unlinked: 0, warnings: [] as string[] };
  },
  async *exportProducts() {
    yield product;
  },
  async *exportReviews() {
    yield review;
  },
  async reviewCount() {
    return 1;
  },
  async readCatalogIndex(_c: OzonClient, _s: AbortSignal, index: CatalogIndex) {
    index.add(product);
  },
  mediaReaders: {
    photos: async () => ({
      bytes: Buffer.from('image'),
      contentType: 'image/jpeg',
      extension: 'jpg',
    }),
    videos: async () => ({
      bytes: Buffer.from('movie'),
      contentType: 'video/mp4',
      extension: 'mp4',
    }),
  },
};
function parse(buffer: Buffer) {
  const map = new Map<string, Buffer>();
  for (let i = 0; buffer.readUInt32LE(i) === 0x04034b50; ) {
    const size = buffer.readUInt32LE(i + 18);
    const end = i + 30 + buffer.readUInt16LE(i + 26);
    const path = buffer.toString('utf8', i + 30, end);
    const data = buffer.subarray(end, end + size);
    assert(!map.has(path));
    map.set(path, buffer.readUInt16LE(i + 8) === 8 ? inflateRawSync(data) : data);
    i = end + size;
  }
  return map;
}

async function sample(
  options: Partial<ExportOptions> = {},
  overrides: Partial<NonNullable<Parameters<typeof buildArchive>[5]>> = {},
  files: Buffer[] = [],
) {
  const job: ExportJob = {
    id: 'qa',
    status: 'running',
    stage: 'checking',
    startedAt: '2026-01-01',
    expiresAt: '',
    counts: emptyCounts(),
    bytes: 0,
    notes: [],
    options: { scope: 'all', source: 'api', photos: true, videos: true, raw: true, ...options },
  };
  const chunks: Buffer[] = [];
  const zip = new ExportZip(async (chunk) => {
    chunks.push(Buffer.from(chunk));
  }, signal);
  const meta = await buildArchive(zip, job, client, signal, files, { ...source, ...overrides });
  const contents = parse(Buffer.concat(chunks));
  const text = (path: string) => {
    const data = contents.get(path);
    assert(data, path);
    return data.toString('utf8');
  };
  const json = (path: string) => JSON.parse(text(path));
  for (const [path, data] of contents)
    if (!path.startsWith('private/')) assert(!data.includes(privateText));
  assert.deepEqual(json('manifest.json'), meta);
  return { meta, contents, text, json };
}

async function main() {
  const index = new CatalogIndex();
  index.add(product);
  index.add({ ...product, skus: ['201', '202'], productId: '30', offerId: 'b' });
  assert.equal(index.match('201').productId, null);
  assert.equal(index.match('202', '0011').productId, null);
  assert.equal(index.match('999', '0011').productId, null);
  assert.equal(index.match('', '0011').matchedBy, 'offerId');
  assert.equal(index.match('200').productId, '20');
  index.add({ ...product, skus: [], productId: '40' });
  assert.equal(index.match('', '0011').productId, null);
  const a = await sample();
  assert(a.meta.complete);
  assert.equal(a.meta.counts.certificates, 1);
  assert.equal(a.text('private/certificates.csv'), privateText);
  assert.equal(a.meta.counts.archived, 1);
  assert.equal(a.meta.counts.photos, 1);
  assert.equal(a.meta.counts.videos, 1);
  assert.equal(a.meta.counts.replies, 1);
  const p = a.json('site/products.json')[0],
    r = a.json('site/reviews.json')[0];
  assert.equal(r.productId, p.productId);
  assert.equal(r.published, false);
  assert.equal(p.published, false);
  assert.equal(p.photos[0].file, r.photos[0].file);
  assert.equal(a.text('site/' + r.photos[0].file), 'image');
  assert.equal(a.text('site/' + p.videos[0].file), 'movie');
  assert.equal(a.json('private/products/20.json').raw.info.source, privateText);
  assert.equal(a.json('private/reviews/1.json').raw.seller, privateText);
  assert(a.text('tables/reviews.csv').includes("'=SUM(1+2)"));
  assert(!a.text('site/cards/20.html').includes('<script>'));
  assert(a.text('site/reviews.html').includes('cards/20.html'));
  const mirror = 'https://ir-3.ozone.ru/example.jpg';
  const other = 'https://ir-4.ozone.ru/example.jpg';
  const videoMirror = 'https://cdnvideo.v.ozone.ru/second.mp4';
  const shared = await sample(
    {},
    {
      async *exportProducts() {
        yield { ...product, photos: [photo, mirror, other, photo], videos: [movie, videoMirror] };
        yield {
          ...product,
          productId: '21',
          offerId: '0022',
          skus: ['210'],
          photos: [mirror, photo],
          videos: [],
        };
      },
      async *exportReviews() {
        yield review;
        yield { ...review, id: 'private', orderStatus: 'CANCELLED', photos: [photo, mirror] };
      },
      async reviewCount() {
        return 2;
      },
      mediaReaders: {
        ...source.mediaReaders,
        photos: async (url: string) => ({
          ...(await source.mediaReaders.photos()),
          bytes: Buffer.from(url === other ? 'other' : 'image'),
        }),
      },
    },
  );
  const [first, second] = shared.json('site/products.json');
  const publicReview = shared.json('site/reviews.json')[0];
  const privateReview = shared.json('private/reviews/2.json');
  assert.equal(first.photos.length, 2);
  assert.equal(first.videos.length, 1);
  assert.deepEqual(first.videos[0].alternateUrls, [videoMirror]);
  assert.deepEqual(first.photos[0].alternateUrls, [mirror]);
  assert.equal(first.photos[1].url, other);
  assert.equal(second.photos.length, 1);
  assert.equal(second.photos[0].url, mirror);
  assert.deepEqual(second.photos[0].alternateUrls, [photo]);
  assert.equal(second.photos[0].file, first.photos[0].file);
  assert.equal(publicReview.photos[0].alternateUrls, undefined);
  assert.equal(publicReview.photos[0].file, first.photos[0].file);
  assert.equal(privateReview.mediaRoot, 'private');
  assert.notEqual(privateReview.media.photos[0].file, first.photos[0].file);
  assert.equal(shared.text('private/' + privateReview.media.photos[0].file), 'image');
  assert.equal(shared.meta.counts.photos, 3);
  assert.equal(shared.meta.counts.videos, 1);
  assert.equal(shared.meta.counts.duplicateMedia, 3);
  assert.equal(shared.meta.counts.savedBytes, 15);
  assert(shared.text('tables/products.csv').includes(mirror));
  assert.equal([...shared.contents.keys()].filter((k) => k.startsWith('site/media/')).length, 3);
  const denied = {
    reviewCount: async () => {
      throw new ReviewAccessError('subscription');
    },
  };
  const partial = await sample({}, denied);
  assert(!partial.meta.complete && partial.meta.includesProducts && !partial.meta.includesReviews);
  assert(!partial.contents.has('site/reviews.json'));
  assert(partial.meta.notes[0].includes('подписка'));
  await assert.rejects(sample({ scope: 'reviews' }, denied), ReviewAccessError);
  const interrupted = await sample(
    { scope: 'reviews' },
    {
      async *exportReviews() {
        yield review;
        throw new ReviewReadError();
      },
    },
  );
  assert(!interrupted.meta.complete && interrupted.meta.includesReviews);
  assert(!interrupted.text('site/reviews.html').includes('cards/20.html'));
  const error = await sample(
    { raw: false, scope: 'products' },
    {
      async *exportProducts() {
        yield { ...product, photos: [photo, 'https://unsafe.invalid/x.jpg'] };
      },
      mediaReaders: {
        ...source.mediaReaders,
        photos: async () => {
          throw new Error(privateText);
        },
      },
    },
  );
  assert.equal(error.meta.counts.failedMedia, 2);
  assert.equal(error.meta.counts.productWarnings, 1);
  assert.equal(error.json('site/products.json')[0].photos[1].url, null);
  assert(![...error.contents.keys()].some((n) => n.startsWith('private/')));
  const multi = await sample(
    { photos: false, videos: false, raw: false },
    {
      async *exportReviews() {
        for (let n = 0; n < 251; n++) yield { ...review, id: String(n) };
      },
      async reviewCount() {
        return 252;
      },
    },
  );
  assert.deepEqual(multi.json('site/index.json').reviews, ['reviews.json', 'reviews-2.json']);
  assert(multi.text('site/reviews.html').includes('reviews-2.html'));
  assert(multi.text('site/reviews-2.html').includes('"reviews.html"'));
  assert.equal(multi.json('site/reviews-2.json')[0].id, '250');
  assert.equal(multi.meta.counts.reviews, 251);
  assert(
    !multi.meta.complete && multi.meta.counts.failedMedia === 0 && multi.meta.counts.photos === 0,
  );
  const noCatalog = await sample(
    { scope: 'reviews' },
    {
      async readCatalogIndex() {
        throw new ExportIssue('unavailable');
      },
      async reviewCount() {
        return null;
      },
    },
  );
  assert.equal(noCatalog.meta.counts.unlinked, 1);
  assert(!noCatalog.meta.complete);
  assert(noCatalog.meta.notes.some((n) => n.includes('счётчик')));
  assert.equal(noCatalog.json('site/reviews.json')[0].sku, '201');
  for (const status of [
    'CANCELLED',
    'CANCELED',
    'Отменённые',
    'ORDER_STATUS_CANCELLED',
    'REJECTED',
  ]) {
    const held = {
      async *exportReviews() {
        yield { ...review, orderStatus: status, text: privateText };
        yield { ...review, id: 'also', raw: { list: { order_status: status } }, text: privateText };
      },
    };
    for (const raw of [true, false]) {
      const d = await sample(
        { scope: 'reviews', raw },
        {
          ...held,
          async reviewCount() {
            return 2;
          },
        },
      );
      assert.equal(d.meta.counts.withheldReviews, 2);
      assert.equal(d.meta.counts.reviews, 2);
      assert.equal(d.meta.counts.replies, 0);
      assert.equal(d.meta.counts.photos, raw ? 1 : 0);
      assert.deepEqual(d.json('site/reviews.json'), []);
      assert(![...d.contents.keys()].some((p) => p.startsWith('site/media/')));
      if (raw) {
        const copy = d.json('private/reviews/2.json');
        assert(copy.excludedFromSite && copy.mediaRoot === 'private');
        assert.equal(d.text('private/' + copy.media.photos[0].file), 'image');
      } else assert(![...d.contents.keys()].some((p) => p.startsWith('private/')));
    }
  }
  const r1 = Buffer.from(
    'ID отзыва;SKU;Оценка;Ответ;Статус ответа;Фото\n2;201;5;' +
      privateText +
      ';Опубликован;' +
      photo,
  );
  const r2 = Buffer.from(
    'ID отзыва;SKU;Оценка;Ответ;Статус ответа;Фото\n2;200;5;' + privateText + ';Отклонён;' + photo,
  );
  for (const files of [
    [r1, r2],
    [r2, r1],
  ]) {
    const d = await sample({ scope: 'reviews', source: 'csv' }, {}, files);
    assert.equal(d.meta.counts.withheldReviews, 1);
    assert.deepEqual(d.json('site/reviews.json'), []);
    assert.equal(d.json('private/reviews/1.json').productId, null);
    assert.equal(d.json('private/reviews/1.json').sku, null);
    assert.equal(d.json('private/reviews/1.json').raw.alternatives.length, 1);
  }
  const csv = Buffer.from('ID отзыва;Артикул;Оценка;Текст отзыва\n1;0011;5;Тест');
  const ok = await sample({ scope: 'reviews', source: 'csv' }, {}, [csv, csv]);
  assert.equal(ok.meta.counts.duplicates, 1);
  assert.equal(ok.json('site/reviews.json')[0].productId, '20');
  assert.equal(ok.json('site/reviews.json')[0].deliveryConfirmed, false);
  const offline = await sample(
    { scope: 'reviews', source: 'csv' },
    {
      readCatalogIndex: async (_c, _s, i) => {
        i.add(product);
        throw new ExportIssue('offline');
      },
    },
    [csv],
  );
  assert.equal(offline.meta.counts.unlinked, 1);
  assert.equal(offline.json('site/reviews.json')[0].offerId, '0011');
  const empty = await sample(
    { scope: 'products' },
    {
      async *exportProducts() {
        yield* [];
      },
    },
  );
  assert.deepEqual(empty.json('site/products.json'), []);
  assert.equal(empty.meta.counts.products, 0);
  console.log('OK · Ozon ZIP projections, privacy, joins, media, multiple parts, 403 and CSV');
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
