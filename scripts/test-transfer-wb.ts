// PURPOSE: WB adapter contract checks against synthetic responses. No seller API or DB calls.
// Запуск: pnpm tsx scripts/test-transfer-wb.ts
import { isDeepStrictEqual } from 'node:util';

import { WbClient, WbError, type WbUpload } from '../src/lib/product-transfer/wb-client';
import { isTransferPhoto } from '../src/lib/product-transfer/wb-photo';

let passed = 0;
let failed = 0;
function expect(ok: boolean, label: string) {
  if (ok) passed++;
  else {
    failed++;
    console.error('FAIL', label);
  }
}
function same(actual: unknown, expected: unknown, label: string) {
  expect(isDeepStrictEqual(actual, expected), label);
}
async function rejected(fn: () => unknown, status: number, label: string, uncertain = false) {
  try {
    await fn();
  } catch (err) {
    expect(
      err instanceof WbError &&
        err.status === status &&
        err.uncertain === uncertain &&
        !err.message.includes('sensitive') &&
        !JSON.stringify(err).includes('sensitive'),
      label,
    );
    return;
  }
  expect(false, label + ' (unexpected success)');
}

const replies: (Response | Error)[] = [];
const requests: { url: URL; options: RequestInit }[] = [];
const last = () => requests[requests.length - 1];
const body = () => JSON.parse(String(last().options.body)) as unknown;
const envelope = (data: unknown) => Response.json({ error: false, data });
const dummy = (claims: Record<string, unknown>) =>
  'fixture.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.invalid';
const photo = 'https://ir.ozone.ru/s3/multimedia-example/1.jpg';
const valid: WbUpload = {
  subjectID: 8,
  variants: [
    {
      vendorCode: 'EX-100',
      title: 'Пример',
      brand: 'Пример',
      description: 'Описание',
      dimensions: { length: 12, width: 9, height: 5, weightBrutto: 0.215 },
      characteristics: [
        { id: 3, value: ['красный'] },
        { id: 7, value: 6.7 },
      ],
      sizes: [{ price: 649, skus: ['0001001234567'] }],
      documents: {
        items: [
          { type: 2, number: 'TEST-ONLY', startDate: '2026-01-01T00:00:00+03:00', isEndless: true },
        ],
      },
    },
  ],
};

// Generate one page at a time and advance a virtual clock, without waiting six
// minutes or retaining copies of all the raw API responses.
async function checkLargeScans() {
  const savedFetch = globalThis.fetch;
  const realNow = Date.now;
  let time = realNow();
  Date.now = () => time;
  async function scan(active: number, trash: number, elapsed: number, status?: number) {
    const client = new WbClient('scan-' + active + '-' + trash + '-' + elapsed);
    const start = time;
    let calls = 0;
    const offsets = { active: 0, trash: 0 };
    let validCursor = true;
    globalThis.fetch = async (input, init) => {
      const trashed = new URL(String(input)).pathname.endsWith('/trash');
      const key = trashed ? 'trash' : 'active';
      const attr = trashed ? 'trashedAt' : 'updatedAt';
      const offset = offsets[key];
      const base = (trashed ? active : 0) + offset;
      const { cursor, filter } = JSON.parse(String(init?.body)).settings;
      const stamp = '2026-12-01T00:00:00Z';
      validCursor &&=
        cursor.limit === 100 &&
        (trashed || filter?.withPhoto === -1) &&
        (offset === 0
          ? cursor.nmID === undefined && cursor[attr] === undefined
          : cursor.nmID === base && cursor[attr] === stamp);
      const total = Math.min(100, (trashed ? trash : active) - offset);
      offsets[key] += total;
      calls++;
      time += elapsed;
      return Response.json({
        cards: Array.from({ length: total }, (_, n) => ({
          nmID: base + n + 1,
          vendorCode: String(base + n + 1),
          subjectID: 8,
          photos: [],
          sizes: [],
        })),
        cursor: { total, nmID: base + total, [attr]: stamp },
      });
    };
    if (status) {
      await rejected(
        () => client.cards(),
        status,
        status === 409 ? 'short last page over cap rejected' : 'expired scan rejected',
      );
    } else {
      const all = await client.cards();
      expect(
        all.length === 50_000 &&
          all[0].nmId === 1 &&
          all.at(-1)?.nmId === 50_000 &&
          !all[active - 1].trash &&
          all[active].trash,
        'exact 50k bound includes active and trash',
      );
      expect(
        time - start > 375_000 && time - start < 600_000,
        'supports a full rate-limited scan over 100 seconds',
      );
    }
    expect(
      validCursor && calls === Math.floor(active / 100) + Math.floor(trash / 100) + 2,
      'strict cursor progression and both terminal pages at ' + (active + trash),
    );
  }
  try {
    await scan(49_900, 100, 800);
    await scan(50_000, 1, 800, 409);
    await scan(1, 1, 300_000, 502);
  } finally {
    globalThis.fetch = savedFetch;
    Date.now = realNow;
  }
}

async function run() {
  const client = new WbClient('fake-sensitive');
  const perms = new WbClient(dummy({ acc: 3, s: 26 })).permissions;
  same(
    perms,
    { personal: true, content: true, prices: true, marketplace: true, readOnly: false },
    'WB token bit positions',
  );
  expect(!JSON.stringify(client).includes('sensitive'), 'no credentials in serialized client');
  await rejected(() => new WbClient('bad\nkey'), 400, 'header injection denied');
  await rejected(() => new WbClient(dummy({ acc: 2, t: true })), 400, 'sandbox token denied');
  for (const [acc, label] of [
    [1, 'Базовый'],
    [4, 'Сервисный'],
  ] as const) {
    try {
      new WbClient(dummy({ acc, s: 26 }));
      expect(false, 'unsupported WB token ' + acc);
    } catch (err) {
      expect(
        err instanceof WbError &&
          err.status === 400 &&
          err.message.includes(label) &&
          err.message.includes('персональный токен') &&
          err.message.includes('Интеграции по API'),
        'unsupported token ' + acc + ' has personal-token instructions',
      );
    }
  }
  await rejected(
    () => new WbClient(dummy({ acc: 3, s: 2 ** 30 + 2 })).create([valid]),
    403,
    'read-only preflight',
  );
  expect(!requests.length, 'no requests on local failures');

  replies.push(
    Response.json({ sid: 'fixture-id', name: 'Organisation', tradeMark: 'Brand', tin: 'private' }),
  );
  same(await client.seller(), { id: 'fixture-id', name: 'Brand' }, 'seller data minimized');
  expect(
    last().url.host === 'common-api.wildberries.ru' &&
      last().url.pathname === '/api/v1/seller-info',
    'seller endpoint',
  );
  expect(
    new Headers(last().options.headers).get('Authorization') === 'fake-sensitive',
    'raw token header',
  );

  replies.push(
    envelope(
      Array.from({ length: 1000 }, (_, i) => ({
        subjectID: i + 1,
        subjectName: 'Товар ' + i,
        parentName: 'Группа',
      })),
    ),
    envelope([{ subjectID: 1001, subjectName: 'Пример', parentName: 'Тест' }]),
  );
  const subjects = await client.subjects('Текст &offset=42');
  same(subjects[1000], { id: 1001, name: 'Пример', parent: 'Тест' }, 'subject pagination');
  expect(
    last().url.searchParams.get('offset') === '1000' &&
      last().url.searchParams.get('name') === 'Текст &offset=42',
    'encoded subject search',
  );
  const attr = {
    charcID: 15001135,
    subjectID: 8,
    name: 'Декларация',
    maxCount: 0,
    required: true,
    charcType: 1,
    existNamedField: true,
    unitName: '',
    popular: false,
  };
  replies.push(
    envelope([attr]),
    envelope([{ ...attr, required: undefined }]),
    envelope([{ ...attr, subjectID: 9 }]),
  );
  same(
    await client.characteristics(8),
    [
      {
        id: 15001135,
        name: 'Декларация',
        type: 1,
        maxCount: 0,
        required: true,
        existNamedField: true,
        unit: '',
        popular: false,
      },
    ],
    'named field preserved',
  );
  await rejected(() => client.characteristics(8), 502, 'missing required flag never becomes false');
  await rejected(() => client.characteristics(8), 502, 'conflicting subject ID');
  const dictionary = new WbClient('dictionary-fixture');
  replies.push(
    envelope([{ name: 'Китай', fullName: 'Text' }]),
    envelope(['10', 'Без НДС']),
    envelope([{ tnved: '0100', isKiz: true }]),
  );
  same(await dictionary.dictionary('countries'), ['Китай'], 'object dictionary');
  same(await dictionary.dictionary('vat'), ['10', 'Без НДС'], 'string dictionary');
  same(await dictionary.tnved(8), [{ tnved: '0100', isKiz: true }], 'TN VED code and marking flag');
  expect(last().url.searchParams.get('subjectID') === '8', 'subject dictionary scope');
  await rejected(() => dictionary.dictionary('tnved'), 400, 'subject required for TN VED');

  const listing = (n: number) => ({
    nmID: n,
    vendorCode: 'item' + n,
    subjectID: 8,
    subjectName: 'Предмет',
    photos: [{}],
    video: 'video',
    createdAt: '2026-11-01T19:00:00Z',
    sizes: [{ chrtID: n + 500, skus: ['000123'] }],
    documents: {
      overallVerdict: {
        status: n === 1 || n === 4 ? 2 : 1,
        isFullyChecked: n === 6 ? undefined : n !== 2 && n !== 4,
        reason: n === 1 ? 'tnved_missing' : null,
        createdAt: n === 5 ? '2025-01-01T00:00:00Z' : '2026-11-02T00:00:00Z',
      },
    },
  });
  const page = (start: number, total: number, key: string) =>
    Response.json({
      cards: Array.from({ length: total }, (_, i) => listing(i + start)),
      cursor: { total, [key]: '2026-11-10T19:00:00Z', nmID: start + total - 1 },
    });
  const first = requests.length;
  replies.push(
    page(1, 100, 'updatedAt'),
    page(101, 1, 'updatedAt'),
    page(201, 100, 'trashedAt'),
    page(301, 0, 'trashedAt'),
  );
  const cards = await client.cards();
  expect(
    cards.length === 201 && cards[100].nmId === 101 && !cards[100].trash && cards[101].trash,
    'active and trash, including a full final page',
  );
  expect(
    cards[0].documentStatus === 'rejected' &&
      cards[1].documentStatus === 'pending' &&
      cards[2].documentStatus === 'approved',
    'asynchronous document verdicts',
  );
  expect(cards[0].documentReason?.includes('ТН ВЭД') === true, 'safe listing rejection reason');
  expect(
    cards[3].documentStatus === 'pending' && cards[4].documentStatus === 'pending',
    'explicitly incomplete and stale verdicts are pending',
  );
  expect(cards[5].documentStatus === 'approved', 'missing isFullyChecked is not false');
  expect(
    cards[0].sizes[0].barcodes[0] === '000123' &&
      cards[0].sizes[0].chrtId === 501 &&
      cards[0].photos === 1 &&
      !!cards[0].video,
    'size ID, leading zero and existing media',
  );
  const payloads = requests
    .slice(first)
    .map((call) => JSON.parse(String(call.options.body)).settings);
  same(payloads[0].filter, { withPhoto: -1 }, 'include cards missing media');
  same(
    payloads[1].cursor,
    { limit: 100, nmID: 100, updatedAt: '2026-11-10T19:00:00Z' },
    'active cursor',
  );
  same(
    payloads[3].cursor,
    { limit: 100, nmID: 300, trashedAt: '2026-11-10T19:00:00Z' },
    'trash cursor',
  );
  const mediaCheck = new WbClient('media-read-test');
  replies.push(page(24, 1, 'updatedAt'));
  same(
    (await mediaCheck.galleryCards(24)).map((c) => c.nmId),
    [24],
    'observe only an already-bound gallery',
  );
  same(
    body(),
    { settings: { cursor: { limit: 100 }, filter: { textSearch: '24', withPhoto: -1 } } },
    'bound exact WB search',
  );
  replies.push(page(91, 1, 'updatedAt'), page(24, 1, 'updatedAt'), page(123, 1, 'trashedAt'));
  same(
    (await mediaCheck.galleryCards(24)).map((c) => c.nmId),
    [24, 123],
    'fallback when WB search index lags',
  );
  const omitted = {
    nmID: 24,
    vendorCode: 'item24',
    subjectID: 8,
    sizes: [{ chrtID: 524, skus: ['000123'] }],
  };
  const matches = (...cards: unknown[]) =>
    Response.json({ cards, cursor: { total: cards.length } });
  replies.push(matches(omitted, { ...omitted, nmID: 25, video: 'video' }), matches());
  const unknown = await new WbClient('gallery-unknown').cards();
  expect(
    unknown.every((card) => card.galleryUnknown === true) && !!unknown[1].video,
    'omitted photos are not known empty, existing video is preserved',
  );
  for (const photos of [[], null]) {
    const previous = requests.length;
    replies.push(matches({ ...omitted, photos }));
    const [empty] = await new WbClient('explicit-empty').galleryCards(24);
    expect(
      !empty.galleryUnknown && !empty.photos && !empty.video && requests.length === previous + 1,
      'explicit empty gallery without optional video needs no follow-up',
    );
  }
  replies.push(matches(omitted), matches(omitted));
  const [empty] = await new WbClient('confirmed-empty').galleryCards(24);
  expect(
    !empty.galleryUnknown && !empty.photos && !empty.video,
    'second exact no-photo hit confirms emptiness',
  );
  same(
    body(),
    { settings: { cursor: { limit: 100 }, filter: { textSearch: '24', withPhoto: 2 } } },
    'positive no-photo filter uses the current WB contract',
  );
  for (const [index, results] of [
    [],
    [{ ...omitted, nmID: 25 }],
    [omitted, { ...omitted, nmID: 25 }],
    [{ ...omitted, vendorCode: 'other' }],
    [{ ...omitted, subjectID: 10 }],
  ].entries()) {
    replies.push(matches(omitted), matches(...results));
    const [card] = await new WbClient('ambiguous-gallery-' + index).galleryCards(24);
    expect(
      card.galleryUnknown === true,
      'ambiguous no-photo confirmation ' + index + ' stays unknown',
    );
  }
  replies.push(matches(omitted), matches({ ...omitted, photos: [{}] }));
  const [changed] = await new WbClient('changed-gallery').galleryCards(24);
  expect(
    changed.photos === 1,
    'positive media always blocks replacement, even on a filtered response',
  );
  replies.push(matches(omitted), matches({ ...omitted, video: 'video' }));
  const [video] = await new WbClient('video-gallery').galleryCards(24);
  expect(!!video.video, 'video found on a second read is never hidden');
  replies.push(matches(), matches(omitted), matches(listing(123)), matches(omitted));
  const fallback = await new WbClient('fallback-gallery').galleryCards(24);
  expect(
    !fallback[0].galleryUnknown && fallback[1].trash,
    'fallback retains all cards for collision detection',
  );
  replies.push(envelope({ freeLimits: 200, paidLimits: 11 }));
  expect((await client.quota(cards)) === 10, 'remaining quota counts trash');
  replies.push(Response.json({ cards: [], cursor: { total: 1 } }));
  await rejected(() => client.cards(), 502, 'partial list rejected');
  replies.push(page(1, 100, 'updatedAt'), page(1, 100, 'updatedAt'));
  await rejected(() => new WbClient('repeated').cards(), 502, 'repeated cursor rejected');
  replies.push(matches(omitted), matches(omitted));
  await rejected(
    () => new WbClient('duplicate-trash').cards(),
    502,
    'active and trash overlap rejected',
  );
  await checkLargeScans();

  replies.push(envelope(null));
  await client.create([valid]);
  same(
    body(),
    [valid],
    'full payload preserved including documents, numeric characteristics, dimensions and price',
  );
  expect(
    last().url.pathname === '/content/v2/cards/upload' && last().options.method === 'POST',
    'creation endpoint',
  );
  const variant = valid.variants[0];
  replies.push(envelope(null));
  await client.create([{ subjectID: 8, variants: [{ ...variant, sizes: [{ price: 123 }] }] }]);
  expect(!String(last().options.body).includes('skus'), 'automatic barcode is omitted');
  const afterCreate = requests.length;
  await rejected(() => client.create(Array(101).fill(valid)), 400, 'too many cards');
  await rejected(
    () => client.create([{ subjectID: 8, variants: [{ ...variant, title: 'Я'.repeat(61) }] }]),
    400,
    'title maximum',
  );
  await rejected(
    () => client.create([{ subjectID: 8, variants: [{ ...variant, vendorCode: 'X'.repeat(73) }] }]),
    400,
    'vendor code maximum',
  );
  await rejected(
    () =>
      client.create([
        {
          subjectID: 8,
          variants: [{ ...variant, documents: { ...variant.documents, excludeDocuments: true } }],
        },
      ]),
    400,
    'contradictory documents',
  );
  await rejected(
    () =>
      client.create([
        {
          subjectID: 8,
          variants: [{ ...variant, dimensions: { ...variant.dimensions, weightBrutto: 0.0123 } }],
        },
      ]),
    400,
    'unsupported weight precision',
  );
  expect(requests.length === afterCreate, 'invalid batches never reach WB');
  replies.push(new Error('network sensitive'));
  await rejected(() => client.create([valid]), 502, 'network error leaves write uncertain', true);
  expect(requests.length === afterCreate + 1, 'no automatic replay after a lost response');
  replies.push(Response.json({ error: true, errorText: 'sensitive' }));
  await rejected(() => client.create([valid]), 422, 'HTTP 200 with error rejected safely');
  replies.push(Response.json({ error: true, detail: 'sensitive' }));
  await rejected(
    () => new WbClient('batch-fixture').create([valid, valid]),
    422,
    'batch error does not unlock individual products',
    true,
  );
  replies.push(Response.json({ unknown: 'sensitive' }));
  await rejected(
    () => client.create([valid]),
    502,
    'unknown confirmation leaves write uncertain',
    true,
  );

  const stamp = '2026-12-03T00:00:00Z';
  const errorCursor = { updatedAt: stamp, batchUUID: 'batch-1' };
  replies.push(
    envelope({
      items: [{ updatedAt: stamp, errors: { A: ['Название', 'Цвет'], B: ['fake-sensitive'] } }],
      cursor: { next: true, ...errorCursor },
    }),
    envelope({ items: [{ updatedAt: stamp, errors: { C: ['Код'] } }], cursor: { next: false } }),
  );
  const issues = await client.errors();
  same(
    issues,
    [
      { vendorCode: 'A', message: 'Название · Цвет', updatedAt: stamp },
      { vendorCode: 'B', message: '[скрыто]', updatedAt: stamp },
      { vendorCode: 'C', message: 'Код', updatedAt: stamp },
    ],
    'vendor error isolation and redaction',
  );
  expect(last().url.pathname === '/content/v2/cards/error/list', 'current error endpoint');
  same(
    body(),
    { cursor: { limit: 100, ...errorCursor }, order: { ascending: true } },
    'error batch cursor',
  );
  replies.push(envelope({ items: [], cursor: { next: true } }));
  await rejected(() => client.errors(), 502, 'missing error cursor fails closed');

  expect(
    isTransferPhoto(photo) && isTransferPhoto('https://cdn.ozon.ru/media/image.WEBP'),
    'direct Ozon photos',
  );
  for (const bad of [
    'http://cdn.ozon.ru/x.jpg',
    'https://cdn.ozon.ru.example.org/x.jpg',
    'https://x@cdn.ozon.ru/x.jpg',
    'https://cdn.ozon.ru/x.jpg?link=1',
    'https://127.0.0.1/x.jpg',
    'https://cdn.ozon.ru/x.svg',
    'https://cdn.ozon.ru/x.jpg#1',
    'https://cdn.ozon.ru:8443/x.jpg',
  ]) {
    expect(!isTransferPhoto(bad), 'blocked URL ' + bad);
  }
  await rejected(() => client.saveMedia(5, []), 400, 'never clear photos');
  await rejected(() => client.saveMedia(5, Array(31).fill(photo)), 400, 'too many photos');
  replies.push(envelope({}));
  await client.saveMedia(5, [photo]);
  same(body(), { nmId: 5, data: [photo] }, 'media payload');
  expect(last().url.pathname === '/content/v3/media/save', 'media endpoint');

  const item = {
    nmID: 5,
    currencyIsoCode4217: 'RUB',
    discount: 0,
    clubDiscount: 5,
    sizes: [{ price: 649 }],
  };
  replies.push(
    envelope({ listGoods: [item] }),
    envelope({ listGoods: [{ ...item, sizes: [{ price: 649 }, { price: 650 }] }] }),
  );
  same(
    await client.getPrices([5]),
    [{ nmId: 5, currency: 'RUB', price: 649, discount: 0, clubDiscount: 5 }],
    'explicit price and discounts',
  );
  same(body(), { nmList: [5] }, 'filter by WB article');
  expect(
    last().url.host === 'discounts-prices-api.wildberries.ru' &&
      last().url.pathname === '/api/v2/list/goods/filter' &&
      last().options.method === 'POST',
    'price endpoint',
  );
  await rejected(() => client.getPrices([5]), 409, 'ambiguous size prices blocked');

  const warehouse = {
    id: 77,
    name: 'Тест',
    deliveryType: 1,
    isDeleting: false,
    isProcessing: false,
  };
  replies.push(
    Response.json([
      warehouse,
      { ...warehouse, id: 78, isDeleting: true },
      { ...warehouse, id: 79, isProcessing: true },
      { ...warehouse, id: 80, deliveryType: 2 },
    ]),
  );
  same(await client.warehouses(), [{ id: 77, name: 'Тест' }], 'FBS only, active warehouses only');
  const stocks = [{ chrtId: 501, amount: 7 }];
  replies.push(new Response(null, { status: 204 }), Response.json({ stocks }));
  await client.setStocks(77, stocks);
  expect(
    last().url.host === 'marketplace-api.wildberries.ru' &&
      last().url.pathname === '/api/v3/stocks/77' &&
      last().options.method === 'PUT',
    'stock endpoint',
  );
  same(body(), { stocks }, 'chrtId casing');
  same(await client.readStocks(77, [501]), stocks, 'readback amount');
  same(body(), { chrtIds: [501] }, 'chrtIds casing');
  replies.push(Response.json({ stocks: [{ chrtId: 501, amount: 0 }] }));
  same(
    await client.readStocks(77, [501, 502]),
    [
      { chrtId: 501, amount: 0 },
      { chrtId: 502, amount: 0, missing: true },
    ],
    'missing stock row is distinct from confirmed zero',
  );
  await rejected(() => client.setStocks(77, [...stocks, ...stocks]), 400, 'duplicate sizes');
  await rejected(() => client.setStocks(77, [{ chrtId: 501, amount: -1 }]), 400, 'negative stock');
  await rejected(
    () => client.setStocks(77, [{ chrtId: 501, amount: 100_001 }]),
    400,
    'stock limit',
  );
  replies.push(new Response(null, { status: 204 }));
  await client.setStocks(77, [{ chrtId: 501, amount: 100_000 }]);
  same(body(), { stocks: [{ chrtId: 501, amount: 100_000 }] }, 'maximum amount accepted');
  await rejected(() => client.readStocks(1.5, [501]), 400, 'invalid warehouse');
  replies.push(Response.json({ stocks: [{ chrtId: 999, amount: 7 }] }));
  await rejected(() => client.readStocks(77, [501]), 502, 'foreign size in stock response');
  replies.push(Response.json({ error: false }));
  await rejected(() => client.setStocks(77, stocks), 502, 'unexpected stock write response', true);

  for (const status of [408, 409, 500, 504]) {
    const count = requests.length;
    const uncertain = new WbClient('uncertain-' + status);
    replies.push(new Response('sensitive', { status }), new Response('sensitive', { status }));
    await rejected(
      () => uncertain.setStocks(77, stocks),
      status,
      'uncertain stock ' + status,
      true,
    );
    await rejected(() => uncertain.create([valid]), status, 'uncertain upload ' + status, true);
    expect(requests.length === count + 2, 'no automatic retries on ' + status);
  }
  replies.push(new Response('sensitive', { status: 409 }));
  await rejected(() => client.readStocks(77, [501]), 409, 'read conflict has no side effects');
  replies.push(new Response('sensitive', { status: 403 }));
  await rejected(() => client.setStocks(77, stocks), 403, 'explicit denial remains definitive');

  const throttled = new WbClient('throttle-fixture');
  replies.push(
    Response.json({ error: 'sensitive' }, { status: 429, headers: { 'X-Ratelimit-Retry': '30' } }),
  );
  await rejected(() => throttled.quota(cards), 429, 'per-token rate limiting');
  const beforeThrottle = requests.length;
  await rejected(
    () => new WbClient('throttle-fixture').quota(cards),
    429,
    'new client shares cooldown',
  );
  expect(requests.length === beforeThrottle, 'no network call during cooldown');
  replies.push(envelope({ freeLimits: 1, paidLimits: 0 }));
  expect(
    (await new WbClient('independent-fixture').quota(cards)) === 0,
    'independent tokens, exhausted quota clamped at zero',
  );
  replies.push(Response.json({ message: 'sensitive' }, { status: 403 }));
  await rejected(() => client.seller(), 403, 'safe permission failure');
  expect(
    requests.every(
      ({ options, url }) =>
        options.redirect === 'error' &&
        options.cache === 'no-store' &&
        !!options.signal &&
        url.protocol === 'https:' &&
        !url.href.includes('sensitive'),
    ),
    'no redirects, no shared cache, timeouts and HTTPS only',
  );
  expect(replies.length === 0, 'all fixtures consumed');
}

const original = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  requests.push({ url: new URL(String(input)), options: init });
  const next = replies.shift();
  if (!next) {
    failed++;
    throw new Error('Unexpected request in test');
  }
  if (next instanceof Error) throw next;
  return next;
};
run()
  .catch((error) => {
    failed++;
    console.error(error);
  })
  .finally(() => {
    globalThis.fetch = original;
    console.log(`WB transfer: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  });
