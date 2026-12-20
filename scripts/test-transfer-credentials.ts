// PURPOSE: Offline checks for seller credentials, transfer-only sync and stock channel boundaries.
// Запуск: pnpm tsx scripts/test-transfer-credentials.ts
import {
  checkedMarketplaceKey,
  CreateAccountSchema,
  DEFAULT_OZON_SYNC_SETTINGS,
  isTransferOnly,
  UpdateAccountSchema,
} from '../src/lib/marketplaces/types';
import {
  stockAccountRef,
  stockLinkMatches,
  type StockLinkRefs,
} from '../src/lib/marketplaces/stock-link';
import {
  OzonPerfApiError,
  OzonPerformanceClient,
} from '../src/lib/marketplaces/ozon/performance/client';

let passed = 0;
let failed = 0;
function expect(ok: boolean, label: string) {
  if (ok) passed++;
  else {
    failed++;
    console.error('FAIL', label);
  }
}

const wb =
  'sample.' + Buffer.from(JSON.stringify({ acc: 3, s: 26 })).toString('base64url') + '.invalid';
const credentials = { clientId: 'sample', accountId: 'offline', clientSecret: 'private-fixture' };
const calls: { url: URL; options: RequestInit }[] = [];
const replies: (Response | Error)[] = [];
const token = (name: string) => Response.json({ access_token: name, expires_in: 901 });
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, options = {}) => {
  calls.push({ url: new URL(String(input)), options });
  const next = replies.shift();
  if (!next) throw new Error('Unexpected fetch');
  if (next instanceof Error) throw next;
  return next;
};

async function rejected(label: string, fn: () => unknown, status?: number) {
  try {
    await fn();
    expect(false, label);
  } catch (error) {
    const safe =
      error instanceof Error &&
      ![wb, 'private-fixture'].some(
        (value) => error.message.includes(value) || JSON.stringify(error).includes(value),
      );
    expect(
      safe && (!status || (error instanceof OzonPerfApiError && error.status === status)),
      label,
    );
  }
}

function testSyncPolicy() {
  const base = { marketplace: 'ozon', name: 'sample', clientId: '123', apiKey: 'test-only' };
  const ordinary = CreateAccountSchema.parse(base);
  const source = CreateAccountSchema.parse({ ...base, syncSettings: { transferOnly: true } });
  const settings = { ...DEFAULT_OZON_SYNC_SETTINGS, ...source.syncSettings };
  expect(!isTransferOnly(undefined) && !isTransferOnly({}), 'legacy connections remain eligible');
  expect(
    !isTransferOnly({ ...DEFAULT_OZON_SYNC_SETTINGS, ...ordinary.syncSettings }),
    'settings-created Ozon accounts remain eligible',
  );
  expect(isTransferOnly(settings), 'new transfer account excluded from scheduled and manual sync');
  expect(
    isTransferOnly({ ...settings, autoSyncEnabled: true }),
    'legacy timer toggle cannot opt in',
  );
  expect(!isTransferOnly({ autoSyncEnabled: false }), 'legacy timer behavior retained');
  for (const marker of ['true', 1, null]) {
    expect(
      !CreateAccountSchema.safeParse({ ...base, syncSettings: { transferOnly: marker } }).success,
      'marker must be a boolean',
    );
  }
  expect(
    !CreateAccountSchema.safeParse({ ...source, marketplace: 'yandex' }).success,
    'transfer source must be Ozon',
  );
  const changed = UpdateAccountSchema.parse({ syncSettings: { prices: false } });
  const before = { ...settings, ...changed.syncSettings };
  expect(isTransferOnly(before), 'ordinary stage changes preserve restriction');
  for (const mixed of [
    { syncSettings: { transferOnly: true } },
    { syncSettings: { transferOnly: false, products: true } },
    { syncSettings: { transferOnly: false }, name: 'other' },
    { syncSettings: { transferOnly: false }, status: 'active' },
  ]) {
    expect(!UpdateAccountSchema.safeParse(mixed).success, 'no implicit sync enablement');
  }
  const enable = UpdateAccountSchema.parse({ syncSettings: { transferOnly: false } });
  const after = { ...before, ...enable.syncSettings };
  expect(
    !isTransferOnly(after) && !after.prices,
    'isolated opt-in preserves previously saved stages',
  );
}

function testStockLinks() {
  const ozon = '10000000-0000-4000-8000-000000000001';
  const other = '10000000-0000-4000-8000-000000000002';
  const wbId = '10000000-0000-4000-8000-000000000003';
  const accounts = new Map([
    [ozon, 'ozon'],
    [other, 'ozon'],
    [wbId, 'wb'],
  ] as const);
  const products = new Map([
    ['product', { marketplace: 'ozon', accountId: ozon }],
    ['manual', { marketplace: 'ozon', accountId: null }],
  ] as const);
  const valid = (link: StockLinkRefs) => stockLinkMatches(link, accounts, products);
  expect(valid({ accountId: ozon, unitProductId: 'product' }), 'default channel is Ozon');
  expect(valid({ accountId: ozon, unitProductId: 'manual' }), 'legacy unbound Ozon product');
  expect(valid({ channel: 'wb', accountId: wbId }), 'WB link to WB store');
  expect(valid({ channel: 'site', scopeKey: 'shopa' }), 'website scope has no seller account');
  expect(valid({ scopeKey: '-' }), 'legacy channel without a store');
  expect(stockAccountRef({ scopeKey: ozon }) === ozon, 'partial edits recover account from scope');
  expect(valid({ scopeKey: ozon }), 'matching scope without repeated FK');
  expect(!valid({ accountId: wbId }), 'WB seller cannot become Ozon by omission');
  expect(!valid({ channel: 'wb', accountId: ozon }), 'Ozon seller cannot be assigned to WB');
  expect(!valid({ accountId: other, unitProductId: 'product' }), 'different Ozon seller');
  expect(
    !valid({ channel: 'wb', unitProductId: 'product' }),
    'product belongs to another platform',
  );
  expect(!valid({ scopeKey: wbId }), 'scope cannot bypass channel check');
  expect(!valid({ accountId: ozon, scopeKey: other }), 'scope and account must agree');
  expect(!valid({ accountId: 'unknown' }), 'unavailable account rejected');
  expect(!valid({ unitProductId: 'unknown' }), 'unavailable product rejected');
}

async function run() {
  testSyncPolicy();
  testStockLinks();
  let opened = 0;
  const read = () => {
    opened++;
    return credentials.clientSecret;
  };
  await rejected('WB key withheld from Ozon', () => checkedMarketplaceKey('wb', 'ozon', read));
  await rejected('Ozon key withheld from WB', () => checkedMarketplaceKey('ozon', 'wb', read));
  await rejected('other marketplace withheld', () => checkedMarketplaceKey('yandex', 'ozon', read));
  expect(opened === 0, 'wrong marketplace stopped before decryption');
  expect(checkedMarketplaceKey('ozon', 'ozon', read) === credentials.clientSecret, 'Ozon key');
  expect(checkedMarketplaceKey('wb', 'wb', () => wb) === wb, 'WB token');
  await rejected('legacy mislabeled WB', () => checkedMarketplaceKey('ozon', 'ozon', () => wb));
  await rejected('legacy mislabeled Ozon', () => checkedMarketplaceKey('wb', 'wb', read));

  const account = {
    marketplace: 'ozon',
    name: 'sample',
    clientId: '123',
    apiKey: credentials.clientSecret,
  };
  expect(CreateAccountSchema.safeParse(account).success, 'Ozon form accepted');
  expect(
    !UpdateAccountSchema.safeParse({ apiKey: 'wrong\nformat' }).success,
    'no credential line breaks',
  );
  expect(
    UpdateAccountSchema.safeParse({ perfClientId: null, perfClientSecret: null }).success,
    'detach Performance',
  );
  for (const key of ['apiKey', 'clientId', 'perfClientId', 'perfClientSecret']) {
    for (const value of [wb, '  Bearer ' + wb + '  ']) {
      expect(
        !CreateAccountSchema.safeParse({ ...account, [key]: value }).success,
        'create rejects WB in ' + key,
      );
      expect(!UpdateAccountSchema.safeParse({ [key]: value }).success, 'edit rejects WB in ' + key);
    }
  }
  await rejected(
    'Performance refuses WB',
    () => new OzonPerformanceClient({ ...credentials, clientSecret: wb }),
  );
  const client = new OzonPerformanceClient(credentials);
  expect(!JSON.stringify(client).includes(credentials.clientSecret), 'no serialized secret');
  for (const path of [
    'https://example.invalid/test',
    '//example.invalid',
    '@example.invalid',
    '/bad\npath',
  ]) {
    await rejected('refuse foreign or malformed path', () => client.get(path), 400);
  }
  expect(!calls.length, 'no HTTP before local checks');

  replies.push(token('one'));
  expect((await client.getAccessToken()) === 'one', 'first token');
  expect(
    (await client.getAccessToken()) === 'one' && calls.length === 1,
    'matching credentials can reuse cache',
  );
  const changed = new OzonPerformanceClient({
    ...credentials,
    clientSecret: 'second-private-fixture',
  });
  replies.push(token('two'));
  expect((await changed.getAccessToken()) === 'two', 'secret rotation invalidates cache');
  const another = new OzonPerformanceClient({ ...credentials, clientId: 'other' });
  replies.push(token('three'));
  expect((await another.getAccessToken()) === 'three', 'client change invalidates cache');
  replies.push(Response.json({ message: credentials.clientSecret }, { status: 401 }));
  await rejected(
    'connection check bypasses cache and hides errors',
    () => another.testConnection(),
    401,
  );
  replies.push(token('renewed'));
  expect((await another.getAccessToken()) === 'renewed', 'revoked token evicted');
  replies.push(token('four'));
  expect((await another.testConnection()) === 901, 'actual expiry received');
  replies.push(Response.json({ result: 4 }));
  const response = await another.get<{ result: number }>('/api/client/campaign');
  const last = calls[calls.length - 1];
  expect(
    response.result === 4 &&
      new Headers(last.options.headers).get('Authorization') === 'Bearer four',
    'fresh bearer',
  );
  replies.push(new Response('private-fixture', { status: 403 }));
  await rejected(
    'CSV errors omit body and query',
    () => another.get('/report?key=private-fixture', undefined, undefined, { binary: true }),
    403,
  );
  replies.push(new Error(credentials.clientSecret));
  await rejected('transport errors omit secrets', () =>
    another.get('/report', undefined, undefined, { retry: 0 }),
  );
  replies.push(new Error(credentials.clientSecret));
  await rejected('OAuth transport errors omit secrets', () => another.testConnection());
  expect(
    calls.every(
      ({ url, options }) =>
        url.origin === 'https://api-performance.ozon.ru' &&
        !!options.signal &&
        options.redirect === 'error' &&
        options.cache === 'no-store',
    ),
    'HTTPS, no redirects or shared cache',
  );
  expect(calls.length === 10 && !replies.length, 'all queued responses consumed once');
}

run()
  .catch(() => {
    failed++;
    console.error('Unexpected exception in offline checks');
  })
  .finally(() => {
    globalThis.fetch = originalFetch;
    console.log(`Transfer credentials: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  });
