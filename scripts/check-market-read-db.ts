// PURPOSE: Check seller identity, credential isolation and write races on disposable PostgreSQL only.
// pnpm exec tsx scripts/check-market-read-db.ts --local-test
// No dotenv. All marketplace calls intercepted. Keeps synthetic tenants on the disposable instance.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { DB } from '@/lib/db/client';
import type { ReadAccount } from '@/lib/marketplaces/read-policy';

const database = 'openfinance_warehouse_test';
let step = 'require --local-test and a loopback DATABASE_URL for ' + database;

async function main() {
  assert.deepEqual(process.argv.slice(2), ['--local-test']);
  assert.notEqual(process.env.NODE_ENV, 'production');
  const raw = process.env.DATABASE_URL;
  assert(raw && !/[?#\s]/.test(raw));
  const url = new URL(raw);
  assert(['postgres:', 'postgresql:'].includes(url.protocol));
  assert(['127.0.0.1', 'localhost'].includes(url.hostname));
  assert.equal(url.pathname, '/' + database);
  assert(!url.port || Number(url.port) > 0);
  url.hostname = '127.0.0.1';
  url.port ||= '5432';
  Object.assign(process.env, {
    DATABASE_URL: url.href,
    NODE_ENV: 'test',
    PGDEBUG: '',
    MARKETPLACE_SECRET_KEY: randomUUID(),
    INBOX_SECRET_KEY: randomUUID(),
  });

  step = 'check the disposable database';
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('Network disabled');
  };
  const { db } = await import('@/lib/db/client');
  try {
    const [target] = await db.execute<{ name: string }>(sql`select current_database() as name`);
    assert.equal(target.name, database);
    await run(db);
    console.log(
      'OK: reader isolation, encryption, renewal, plan and concurrency checks. Synthetic tenants retained.',
    );
  } finally {
    await db.$client.end({ timeout: 5 });
    globalThis.fetch = savedFetch;
  }
}

async function run(db: DB) {
  const {
    tenants,
    users,
    memberships,
    marketplaceAccounts: accounts,
  } = await import('@/lib/db/schema');
  const { changeReader, readerSettings } = await import('@/lib/marketplaces/read-accounts');
  const { getAccount, createAccount, listAccounts, updateAccount, deleteAccount } =
    await import('@/lib/marketplaces/queries');
  const { decryptSecret } = await import('@/lib/marketplaces/crypto');
  const { ReadIssue } = await import('@/lib/marketplaces/read-policy');
  const problem = (code: number) => (err: unknown) =>
    err instanceof ReadIssue && err.status === code;
  const fixture = async () => {
    const tenantId = randomUUID(),
      userId = randomUUID();
    await db.transaction(async (tx) => {
      await tx
        .insert(tenants)
        .values({ id: tenantId, slug: 'mr-' + tenantId, name: 'Reader fixture', plan: 'free' });
      await tx.insert(users).values({ id: userId, email: userId + '@example.invalid' });
      await tx.insert(memberships).values({ tenantId, userId, role: 'owner' });
    });
    const actor = { userId, tenantId };
    const settings = await readerSettings(actor);
    assert(settings && !settings.accounts.length);
    return { actor, scope: settings.scope };
  };
  step = 'create synthetic organizations';
  const { actor, scope } = await fixture(),
    other = await fixture();
  const role = (role: 'admin' | 'viewer') =>
    db
      .update(memberships)
      .set({ role })
      .where(and(eq(memberships.tenantId, actor.tenantId), eq(memberships.userId, actor.userId)));
  const open = async (row: ReadAccount) => {
    const [raw] = await db
      .select({ cipher: accounts.apiKeyEnc })
      .from(accounts)
      .where(and(eq(accounts.tenantId, actor.tenantId), eq(accounts.id, row.id)));
    assert(raw.cipher.startsWith('v1.'));
    return decryptSecret(raw.cipher);
  };
  const wb = { scope, provider: 'wb' as const };
  const bound = (row: ReadAccount) => ({
    scope,
    id: row.id,
    provider: row.provider,
    revision: row.revision,
  });
  const first = randomUUID(),
    second = randomUUID();
  const wbSellers = new Map<string, string>();
  const token = (sid: string) => {
    const claims = {
      sid,
      acc: 3,
      t: false,
      for: 'self',
      s: (1 << 30) | 22,
      exp: Math.floor(Date.now() / 1000) + 3600,
      id: randomUUID(),
    };
    const value = 'mock.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.invalid';
    wbSellers.set(value, sid);
    return value;
  };
  const firstToken = token(first),
    replacement = token(first);
  const market = ['ACMA', randomUUID(), 'fixture'].join(':');
  let vendorCalls = 0,
    revoke = false;
  globalThis.fetch = async (input, init) => {
    vendorCalls++;
    const headers = new Headers(init?.headers);
    const path = String(input);
    if (path === 'https://common-api.wildberries.ru/api/v1/seller-info') {
      const sid = wbSellers.get(headers.get('Authorization') || '');
      assert(sid && init?.method === 'GET');
      if (revoke) await role('viewer');
      return Response.json({ sid, tradeMark: 'Shop' });
    }
    assert(headers.get('Api-Key') === market);
    if (path === 'https://api.partner.market.yandex.ru/v2/auth/token' && init?.method === 'POST') {
      return Response.json({
        status: 'OK',
        result: { apiKey: { authScopes: ['OFFERS_AND_CARDS_MANAGEMENT_READ_ONLY'] } },
      });
    }
    assert(
      path === 'https://api.partner.market.yandex.ru/v2/campaigns?limit=100' &&
        init?.method === 'GET',
    );
    return Response.json({
      campaigns: [{ id: 1, business: { id: 6, name: 'Store' }, apiAvailability: 'AVAILABLE' }],
    });
  };

  step = 'connect only a reader, reject generic CRUD';
  const reader = await changeReader(actor, { ...wb, action: 'connect', token: firstToken });
  assert.equal(await open(reader), firstToken);
  const { tenantId } = actor;
  const filter = { tenantId, id: reader.id };
  assert.equal(await getAccount(filter), null);
  assert.equal(await updateAccount({ ...filter, patch: { name: 'wrong' } }), null);
  await deleteAccount(filter);
  assert.equal(await open(reader), firstToken);
  assert.equal((await listAccounts({ tenantId })).length, 0);
  const view = await readerSettings(actor);
  assert(view && view.accounts.length === 1 && !JSON.stringify(view).includes(firstToken));
  assert.equal((await readerSettings(other.actor))?.accounts.length, 0);

  step = 'tenant, provider and current role are checked before touching vendor endpoints';
  const check = { ...bound(reader), action: 'verify' as const };
  const at = vendorCalls;
  await assert.rejects(changeReader(other.actor, check), problem(409));
  await assert.rejects(changeReader(other.actor, { ...check, scope: other.scope }), problem(409));
  await assert.rejects(changeReader(actor, { ...check, provider: 'yandex' }), problem(409));
  await role('viewer');
  assert.equal(await readerSettings(actor), null);
  await assert.rejects(changeReader(actor, check), problem(403));
  assert.equal(vendorCalls, at);
  await role('admin');
  step = 'recheck membership after vendor HTTP and reject stale revisions';
  const replace = { ...bound(reader), action: 'replace' as const, token: replacement };
  revoke = true;
  await assert.rejects(changeReader(actor, replace), problem(403));
  assert.equal(await open(reader), firstToken);
  revoke = false;
  await role('admin');
  await assert.rejects(changeReader(actor, { ...replace, token: token(second) }), problem(409));
  await assert.rejects(
    changeReader(actor, { ...wb, action: 'connect', token: firstToken }),
    problem(409),
  );
  const results = await Promise.allSettled([
    changeReader(actor, replace),
    changeReader(actor, replace),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert(results.some((r) => r.status === 'rejected' && problem(409)(r.reason)));
  assert.equal(await open(reader), replacement);
  await assert.rejects(changeReader(actor, check), problem(409));
  const updated = (await readerSettings(actor))?.accounts[0];
  assert(updated);
  const valid = await changeReader(actor, { ...bound(updated), action: 'verify' });

  step = 'free plan counts verified sellers, not WB credentials';
  const transfer = {
    ...actor,
    marketplace: 'wb' as const,
    name: 'transfer',
    clientId: first,
    apiKey: token(first),
  };
  const destination = await createAccount(transfer);
  const listed = await listAccounts({ tenantId, marketplace: 'wb' });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, destination.id);
  await assert.rejects(
    createAccount({ ...transfer, clientId: second, apiKey: token(second) }),
    problem(409),
  );
  await assert.rejects(
    changeReader(actor, { ...wb, action: 'connect', token: token(second) }),
    problem(409),
  );

  step = 'disconnect removes the local token and retains the transfer credential';
  const off = await changeReader(actor, { ...bound(valid), action: 'disconnect', confirmed: true });
  assert(off.disabled && (await open(off)) !== replacement);
  await assert.rejects(changeReader(actor, { ...bound(off), action: 'verify' }), problem(409));
  const still = await getAccount({ tenantId, id: destination.id });
  assert(still && decryptSecret(still.apiKeyEnc) === transfer.apiKey);
  const again = await changeReader(actor, {
    ...bound(off),
    action: 'replace',
    token: token(first),
  });
  assert(!again.disabled && again.id === valid.id);
  const ya = await changeReader(actor, {
    action: 'connect',
    scope,
    provider: 'yandex',
    token: market,
  });
  assert.equal(await open(ya), market);
  assert.equal((await readerSettings(actor))?.accounts.length, 2);
  assert.equal((await listAccounts({ tenantId })).length, 1);

  step = 'concurrent transfer and reader cannot bind two distinct sellers on a free plan';
  const pair = await Promise.allSettled([
    createAccount({ ...transfer, ...other.actor }),
    changeReader(other.actor, {
      ...wb,
      scope: other.scope,
      action: 'connect',
      token: token(second),
    }),
  ]);
  assert.equal(pair.filter((r) => r.status === 'fulfilled').length, 1);
  assert(pair.some((r) => r.status === 'rejected' && problem(409)(r.reason)));
}
void main().catch(() => {
  console.error('FAILED', step);
  process.exitCode = 1;
});
