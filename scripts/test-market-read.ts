// PURPOSE: Exercise issuer checks, account barriers and private request boundaries without network or database.
// pnpm exec tsx scripts/test-market-read.ts
import { probeReader } from '../src/lib/marketplaces/read-probe';
import { readCommand } from '../src/lib/marketplaces/read-request';
import { ReadIssue } from '../src/lib/marketplaces/read-policy';
import {
  checkedMarketplaceKey,
  CreateAccountSchema,
  UpdateAccountSchema,
} from '../src/lib/marketplaces/types';
import { OzonClient } from '../src/lib/marketplaces/ozon/client';
import { OzonPerformanceClient } from '../src/lib/marketplaces/ozon/performance/client';

let passed = 0,
  failed = 0;
function expect(ok: boolean, label: string) {
  if (ok) passed++;
  else {
    failed++;
    console.error('FAIL', label);
  }
}

const exampleId = 'synthetic-seller';
const rights = (1 << 30) | (1 << 4) | (1 << 2) | (1 << 1);
const wb = (edits: Record<string, unknown> = {}) =>
  'mock.' +
  Buffer.from(
    JSON.stringify({
      acc: 3,
      for: 'self',
      s: rights,
      sid: exampleId,
      t: false,
      exp: Math.floor(Date.now() / 1000) + 3600,
      ...edits,
    }),
  ).toString('base64url') +
  '.invalid';
const key = ['ACMA', 'offline-only-placeholder', 'test'].join(':');

async function reject(label: string, fn: () => unknown, status?: number) {
  try {
    await fn();
    expect(false, label);
  } catch (err) {
    expect(
      err instanceof Error &&
        !err.message.includes(key) &&
        !err.message.includes('mock.') &&
        (!status || (err instanceof ReadIssue && err.status === status)),
      label,
    );
  }
}

const script: (Response | Error)[] = [];
const calls: { url: string; req: RequestInit }[] = [];
const original = globalThis.fetch;
globalThis.fetch = async (url, req = {}) => {
  calls.push({ url: String(url), req });
  const response = script.shift();
  if (!response || response instanceof Error) throw response ?? new Error();
  return response;
};

async function testCommands() {
  const origin = 'https://private.invalid';
  const body = { action: 'connect', token: key, provider: 'yandex', scope: '0'.repeat(32) };
  function read(patch = {}, headers = {}, query = '') {
    return readCommand(
      new Request(origin + '/api/marketplaces/read-accounts' + query, {
        method: 'POST',
        body: JSON.stringify({ ...body, ...patch }),
        headers: {
          origin,
          'sec-fetch-site': 'same-origin',
          'x-market-reader': '1',
          'Content-Type': 'application/json',
          ...headers,
        },
      }),
    );
  }
  expect((await read()).action === 'connect', 'same-origin JSON command');
  for (const h of [
    { origin: 'http://private.invalid' },
    { origin: 'https://private.invalid.evil.invalid' },
    { 'sec-fetch-site': 'same-site' },
    { origin: 'null' },
    { 'x-market-reader': '' },
  ])
    await reject('reject misplaced secret request', () => read({}, h), 403);
  await reject('no query strings', () => read({}, {}, '?shop=anything'), 400);
  await reject('no client-selected tenant', () => read({ tenantId: 'other' }), 400);
  await reject('no client-selected endpoint', () => read({ host: 'https://other.invalid' }), 400);
  await reject('no content type fallback', () => read({}, { 'Content-Type': 'text/plain' }), 400);
  await reject('bounded token input', () => read({ token: 'a'.repeat(20_000) }), 400);
  const target = { id: crypto.randomUUID(), revision: crypto.randomUUID(), token: undefined };
  await reject('explicit confirmation', () => read({ ...target, action: 'disconnect' }), 400);
  await reject(
    'verify requires a revision',
    () => read({ ...target, revision: undefined, action: 'verify' }),
    400,
  );
  expect(
    (await read({ ...target, action: 'disconnect', confirmed: true })).action === 'disconnect',
    'disconnect',
  );
}

async function testDomains() {
  const flat = {
    marketplace: 'ozon',
    name: 'Fixture',
    clientId: 'fixture',
    apiKey: 'fixture-only',
  };
  for (const field of ['apiKey', 'clientId', 'perfClientId', 'perfClientSecret']) {
    expect(
      !CreateAccountSchema.safeParse({ ...flat, [field]: key }).success,
      'prevent misplaced Yandex key on create',
    );
    expect(
      !UpdateAccountSchema.safeParse({ [field]: key }).success,
      'prevent misplaced Yandex key on edit',
    );
  }
  await reject('cannot reuse transfer key', () =>
    checkedMarketplaceKey('yandex', 'yandex', () => wb()),
  );
  await reject('no legacy Market key to Ozon', () =>
    checkedMarketplaceKey('ozon', 'ozon', () => key),
  );
  await reject(
    'no Yandex key to Seller',
    () => new OzonClient({ apiKey: key, clientId: 'fixture' }),
  );
  await reject(
    'no Yandex key to Performance',
    () =>
      new OzonPerformanceClient({
        clientSecret: key,
        clientId: 'fixture',
        accountId: 'demo',
      }),
  );
  let opened = 0;
  await reject('wrong marketplace', () =>
    checkedMarketplaceKey('wb', 'yandex', () => {
      opened++;
      return key;
    }),
  );
  expect(opened === 0, 'wrong marketplace rejected before decryption');
  await reject('misplaced WB', () => probeReader('yandex', wb()), 400);
  await reject('misplaced Market', () => probeReader('wb', key), 400);
  await reject('header injection', () => probeReader('yandex', key + '\nHeader: text'), 400);
  for (const bad of [
    { acc: 1 },
    { acc: 4 },
    { t: true },
    { for: 'other' },
    { sid: null },
    { exp: 1 },
    { s: 22 },
    { s: rights ^ 2 },
    { s: rights ^ 4 },
    { s: rights ^ 16 },
  ])
    await reject(
      'only an unexpired personal WB inventory reader',
      () => probeReader('wb', wb(bad)),
      400,
    );
  await reject('wrong seller before HTTP', () => probeReader('wb', wb(), 'other-seller'), 409);
  expect(!calls.length, 'no HTTP before provider, type, expiry and scope checks');
}

async function testWB() {
  script.push(Response.json({ sid: exampleId, tradeMark: 'Store', tin: 'unused' }));
  const info = await probeReader('wb', wb(), exampleId);
  expect(
    info.seller === exampleId &&
      info.name === 'Store' &&
      !info.sales &&
      !info.finance &&
      !info.ads &&
      !JSON.stringify(info).includes('unused'),
    'minimal WB metadata',
  );
  const first = calls[0];
  expect(
    first.url === 'https://common-api.wildberries.ru/api/v1/seller-info' &&
      first.req.method === 'GET' &&
      new Headers(first.req.headers).has('authorization') &&
      !new Headers(first.req.headers).has('api-key'),
    'WB auth restricted to seller info',
  );
  script.push(Response.json({ sid: exampleId }), Response.json({ sid: 'other-seller' }));
  const all = await probeReader('wb', wb({ s: rights | (1 << 5) | (1 << 6) | (1 << 13) }));
  expect(all.finance && all.sales && all.ads, 'optional WB scopes');
  await reject('issuer identity mismatch', () => probeReader('wb', wb()), 409);
}

const required = 'OFFERS_AND_CARDS_MANAGEMENT_READ_ONLY';
const info = (...authScopes: string[]) =>
  Response.json({ status: 'OK', result: { apiKey: { authScopes, name: key } } });
const page = (id: number, nextPageToken = '', business = 13, apiAvailability = 'AVAILABLE') =>
  Response.json({
    campaigns: [{ id, business: { id: business, name: 'Campaign' }, apiAvailability }],
    paging: { nextPageToken },
  });

async function testMarket() {
  for (const scope of [
    'ALL_METHODS',
    'COMMUNICATION',
    'SETTINGS_MANAGEMENT',
    'FUTURE',
    'PROMOTION',
  ]) {
    script.push(info(required, scope));
    await reject('forbid excess Market access', () => probeReader('yandex', key), 400);
  }
  script.push(info('PRICING_READ_ONLY'));
  await reject('Market inventory permission required', () => probeReader('yandex', key), 400);
  const before = calls.length;
  script.push(
    info(required, 'FINANCE_AND_ACCOUNTING'),
    page(1, 'abc +/='),
    page(2, '', 13, 'MANUALLY_DISABLED'),
  );
  const partly = await probeReader('yandex', key);
  expect(
    partly.seller === '13' &&
      partly.total === 2 &&
      partly.available === 1 &&
      !partly.sales &&
      partly.finance &&
      !partly.ads &&
      !JSON.stringify(partly).includes(key),
    'verify Market cabinet and enabled shops',
  );
  const [auth, first, last] = calls.slice(before);
  expect(
    auth.url === 'https://api.partner.market.yandex.ru/v2/auth/token' &&
      auth.req.method === 'POST' &&
      !auth.req.body &&
      new Headers(auth.req.headers).get('Api-Key') === key,
    'Market token info contract',
  );
  expect(
    first.url === 'https://api.partner.market.yandex.ru/v2/campaigns?limit=100' &&
      last.req.method === 'GET' &&
      new URL(last.url).searchParams.get('pageToken') === 'abc +/=',
    'fixed campaign hosts and paged reads',
  );
  script.push(info('ALL_METHODS_READ_ONLY'), page(1));
  const all = await probeReader('yandex', key, '13');
  expect(all.sales && all.finance && all.ads, 'Market all-read-only recognized');
  script.push(info(required), page(1, '', 13, 'MANUALLY_DISABLED'));
  await reject('all stores inaccessible', () => probeReader('yandex', key), 400);
  script.push(info(required), page(1, 'next'), page(2, 'next'));
  await reject('repeated cursor', () => probeReader('yandex', key), 502);
  script.push(info(required), page(1, 'next'), page(1));
  await reject('duplicate shop', () => probeReader('yandex', key), 502);
  script.push(info(required), page(1, 'next'), page(2, '', 14));
  await reject('mixed business', () => probeReader('yandex', key), 409);
  script.push(info(required), page(1));
  await reject('key rotation cannot change business', () => probeReader('yandex', key, '14'), 409);
  for (const status of [401, 403, 429, 500]) {
    script.push(new Response(key, { status }));
    await reject(
      'generic vendor errors',
      () => probeReader('yandex', key),
      status === 429 ? 429 : status === 500 ? 502 : 422,
    );
  }
  for (const bad of [
    new Error(key),
    Response.redirect('https://other.invalid/'),
    Response.json({ status: 'ERROR' }),
    new Response('x'.repeat(20_000)),
    new Response('bad data'),
  ]) {
    script.push(bad);
    await reject('no leaked or unbounded payloads', () => probeReader('yandex', key), 502);
  }
  expect(!script.length, 'all fixtures consumed');
  expect(
    calls.every(
      ({ url, req }) =>
        req.redirect === 'error' &&
        req.cache === 'no-store' &&
        req.credentials === 'omit' &&
        !!req.signal &&
        !url.includes(key) &&
        !url.includes('mock.'),
    ),
    'safe HTTP defaults',
  );
}

async function run() {
  try {
    await testCommands();
    await testDomains();
    await testWB();
    await testMarket();
  } catch {
    failed++;
    console.error('FAIL unexpected fixture error');
  } finally {
    globalThis.fetch = original;
    console.log(`${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
  }
}
void run();
