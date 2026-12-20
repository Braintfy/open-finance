// PURPOSE: Verify private/public separation and unit-safe product fallbacks in offline drafts.
import assert from 'node:assert/strict';
import type { Gallery } from '../src/lib/ozon-export/attachments';
import type { ExportProduct } from '../src/lib/ozon-export/products';
import type { ExportReview } from '../src/lib/ozon-export/reviews';
import { productCard, productTile, reviewTile } from '../src/lib/ozon-export/offline-view';
import {
  csvRow,
  productRow,
  reviewRow,
  siteProduct,
  siteReview,
} from '../src/lib/ozon-export/site-data';

const gallery: Gallery = { photos: [], videos: [] };
const marker = 'private-sentinel';
const signed = 'https://ir.ozone.ru/s3/photo.jpg?w=50&X-Amz-Signature=' + marker;
const credentials = 'https://user:' + marker + '@images.invalid/a.jpg';
const normal = 'https://ir.ozone.ru/s3/photo.jpg';
const plainText = 'Обычное описание 🌱, вторая строка\nРазмеры 10 × 20.';
const info = {
  barcode: '0001998877665',
  barcodes: ['0001998877665', '0001998877666'],
  width: 10,
  depth: 15,
  height: 20,
  dimension_unit: 'cm',
  weight: 1.5,
  weight_unit: 'kg',
  hidden: marker,
};
const base: ExportProduct = {
  name: 'Образец',
  offerId: 'А-1',
  productId: '1',
  skus: ['12'],
  archived: false,
  description: plainText,
  photos: [],
  videos: [],
  raw: { info },
  warnings: [],
};
const fallback = siteProduct(base, gallery);
assert.deepEqual(fallback.dimensions, {
  width: '10',
  height: '20',
  depth: '15',
  unit: 'cm',
  weight: '1.5',
  weightUnit: 'kg',
});
assert.deepEqual(fallback.barcodes, ['0001998877665', '0001998877666']);
assert.equal(fallback.description, plainText);
assert.equal(fallback.published, false);
const mixed = siteProduct(
  {
    ...base,
    raw: { info, attributes: { width: 55, dimension_unit: 'mm', weight: 250, weight_unit: 'g' } },
  },
  gallery,
);
assert.ok(mixed.dimensions.unit !== 'mm' || mixed.dimensions.depth !== '15');
assert.equal(mixed.dimensions.weight, '250');
assert.equal(mixed.dimensions.weightUnit, 'g');
const single = siteProduct({ ...base, raw: { info: { barcode: '010203' } } }, gallery);
assert.deepEqual(single.barcodes, ['010203']);

const rich = JSON.stringify({
  width: 11,
  items: [{ url: normal }, { url: signed }, { html: '<img src="' + credentials + '">' }],
});
const escaped = [
  credentials,
  signed,
  signed.replaceAll('/', '\\/'),
  JSON.stringify(rich),
  encodeURIComponent(signed),
  encodeURIComponent(encodeURIComponent(credentials)),
  credentials.replace('@', '&#64;'),
  credentials.replace('@', '&commat;'),
  signed.replace('&', '&amp;'),
  signed.replace('&', '\\u0026').replace('Signature=', 'Signature\\u003d'),
  'https:\\u002f\\u002fuser:' + marker + '\\u0040store.invalid/path',
  '//user:' + marker + '@images.invalid/picture.png',
  'https://files.invalid/a#access_token=' + marker,
  'https://files.invalid/a?sig=' + marker,
  'https://files.invalid/a?access_key=' + marker,
  'https://files.invalid/a?AWSAccessKeyId=' + marker,
  'https://files.invalid/a?token=\n' + marker,
  'https://files.invalid/a?token="' + marker + '"',
  "https://files.invalid/a?token='" + marker + "'",
  'https://files.invalid/a?token%3D"' + marker + '"',
  'https://files.invalid/a?token=\\"' + marker + '\\"',
  'https://files.invalid/signed/' + marker,
  'https://user:%2F' + marker + '%40images.invalid/file',
  "https://user:'" + marker + '@images.invalid/file',
];
const product: ExportProduct = {
  ...base,
  description: '<p>' + plainText + '</p><img src="' + signed + '"><img src="' + normal + '">',
  attributes: [{ id: '11254', name: 'Rich', source: 'attributes', values: [rich, ...escaped] }],
};
const untouched = JSON.stringify(product);
const warnings: string[] = [];
const p = siteProduct(product, gallery, warnings);
assert.equal(JSON.stringify(product), untouched);
assert.equal(warnings.length, 1);
assert.ok(p.description.includes(plainText) && p.description.includes(normal));
const parsed = JSON.parse(p.attributes[0].values[0]);
assert.equal(parsed.items[0].url, normal);
assert.equal(parsed.width, 11);
for (const output of [
  JSON.stringify(p),
  productCard(p, 'products'),
  productTile(p),
  productRow(p, warnings),
  csvRow(escaped),
])
  assert.ok(!output.includes(marker));

const link = { productId: '1', offerId: 'A-1', matchedBy: 'sku' };
const customer: ExportReview = {
  id: 'r1',
  sku: '12',
  rating: 5,
  text: 'Оценка ' + credentials + ' спасибо!',
  publishedAt: '2026-01-01',
  orderStatus: 'DELIVERED',
  status: 'NEW',
  isRatingParticipant: true,
  photos: [],
  videos: [],
  warnings: [],
  replies: [
    { id: 'reply1', parentId: '', text: signed, isOfficial: false, isOwner: true, publishedAt: '' },
  ],
  raw: {
    list: { advantages: credentials, disadvantages: marker },
    info: { disadvantages: null, author: marker },
  },
};
const reviewWarnings: string[] = [];
const review = siteReview(customer, link, gallery, reviewWarnings);
assert.ok(review.text.includes('Оценка') && review.text.includes('спасибо'));
assert.equal(review.disadvantages, '');
assert.equal(reviewWarnings.length, 1);
assert.equal(customer.replies[0].text, signed);
for (const output of [
  JSON.stringify(review),
  reviewTile(review, true),
  reviewRow(review, reviewWarnings),
])
  assert.ok(!output.includes(marker));
assert.ok(csvRow(['=SUM(A1)', '00019']).includes(`"'=SUM(A1)";"'00019"`));
assert.ok(csvRow([normal + '?width=600&height=900']).includes(normal + '?width=600&height=900'));
console.log('OK · Ozon storefront draft privacy and product fallbacks');
