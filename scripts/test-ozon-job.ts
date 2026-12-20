// PURPOSE: Exercise Ozon job ownership, admission, family isolation and Mac exit codes offline.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { marketplaceAccounts, ozonSyncJobs } from '../src/lib/db/schema/marketplaces';
import { OZON_ALL_STAGES, type OzonStageKind, type SyncStageState } from '../src/lib/marketplaces/types';
import { dailySyncExitCode, guardSyncWrite } from '../src/lib/marketplaces/ozon/sync/job-scope';
import { OzonApiError } from '../src/lib/marketplaces/ozon/client';
import { sellerPages } from '../src/lib/marketplaces/ozon/sync/seller-pages';
import type { RunFullSyncArgs } from '../src/lib/marketplaces/ozon/sync/full';
import { runStageWithTiming, SyncStageError, type StageContext } from '../src/lib/marketplaces/ozon/sync/types';

const scope = { tenantId: 'tenant-A', accountId: 'shop-A', userId: 'user-A', jobId: 'job-A' };
const strict = { strict: true, dryRun: false, failed: 0, partial: 0, skipped: 0, synced: 0 };
assert.equal(dailySyncExitCode({ ...strict, synced: 2 }), 0);
assert.equal(dailySyncExitCode({ ...strict, skipped: 2 }), 3);
assert.equal(dailySyncExitCode({ ...strict, synced: 1, skipped: 1 }), 1);
assert.equal(dailySyncExitCode({ ...strict, partial: 1, skipped: 1 }), 1);
assert.equal(dailySyncExitCode({ ...strict, failed: 1, skipped: 1 }), 1);
assert.equal(dailySyncExitCode({ ...strict, skipped: 1, dryRun: true }), 0);
assert.equal(dailySyncExitCode({ ...strict, partial: 1, strict: false }), 0);

// One process only. Stub the database and credentials before loading any server code.
const load = createRequire(__filename);
const source = '../src/lib/marketplaces/';
const sync = source + 'ozon/sync/';
const restore: (() => void)[] = [];
function stub(path: string, exports: object) {
  const filename = load.resolve(path + '.ts');
  const saved = load.cache[filename];
  restore.push(() => { load.cache[filename] = saved; });
  load.cache[filename] = { ...module, filename, id: filename, loaded: true, exports };
}

async function transactions() {
  const dialect = new PgDialect();
  const events: string[] = [];
  const writes: { patch: Record<string, unknown>; sql: string; params: unknown[] }[] = [];
  let jobOwned = true;
  let accountExists = true;
  let alreadyBusy = false;
  const tx = {
    execute(statement: SQL) {
      const lock = dialect.sqlToQuery(statement);
      assert.match(lock.sql, /pg_advisory_xact_lock/);
      assert.deepEqual(lock.params, ['ozon-sync:tenant-a:shop-a']);
      events.push('lock');
    },
    update(table: unknown) {
      const job = table === ozonSyncJobs;
      if (!job) assert.equal(table, marketplaceAccounts);
      return { set: (patch: Record<string, unknown>) => ({
        where: (where: SQL) => {
          events.push(job ? 'job' : 'account');
          writes.push({ patch, ...dialect.sqlToQuery(where) });
          return { returning: () => (job ? jobOwned : accountExists) ? [{ id: 'row' }] : [] };
        },
      }) };
    },
    select: () => ({ from: () => ({ where: () => ({ limit: () => {
      events.push('active');
      return alreadyBusy ? [{ id: 'running' }] : [];
    } }) }) }),
    insert: () => ({ values: (payload: typeof ozonSyncJobs.$inferInsert) => ({ returning: () => {
      // Mac sessions use Moscow time. A database default here moves a pending job three hours ahead of heartbeats.
      assert.ok(payload.createdAt instanceof Date && payload.updatedAt instanceof Date);
      assert.equal(payload.updatedAt.getTime(), payload.createdAt.getTime());
      assert.ok(Math.abs(payload.updatedAt.getTime() - Date.now()) < 5_000);
      events.push('insert');
      return [{ id: 'new' }];
    } }) }),
  };
  stub('../src/lib/db/client', { db: {
    async transaction(run: (executor: typeof tx) => Promise<unknown>) {
      events.length = writes.length = 0;
      try {
        const value = await run(tx);
        events.push('commit');
        return value;
      } catch (error) {
        events.push('rollback');
        throw error;
      }
    },
  } });
  stub(source + 'crypto', {});
  const queries = load(source + 'queries.ts') as typeof import('../src/lib/marketplaces/queries');
  const request = { ...scope, kind: 'full' as const, stages: {} };
  await queries.createSyncJob(request);
  assert.deepEqual(events, ['lock', 'job', 'active', 'insert', 'commit']);
  assert.match(writes[0].sql, /tenant_id.*account_id.*status.*updated_at.*status.*updated_at/);
  const [tenant, account, pending, short, running, long] = writes[0].params;
  assert.deepEqual([tenant, account, pending, running], [scope.tenantId, scope.accountId, 'pending', 'running']);
  assert.equal(Date.parse(String(short)) - Date.parse(String(long)), 80 * 60_000);
  await queries.createSyncJob({ ...request, reclaimAfterMinutes: false });
  assert.deepEqual(events, ['lock', 'active', 'insert', 'commit']);
  alreadyBusy = true;
  await assert.rejects(queries.createSyncJob(request), queries.SyncInProgressError);
  assert.deepEqual(events, ['lock', 'job', 'active', 'rollback']);
  await assert.rejects(queries.createSyncJob({ ...request, reclaimAfterMinutes: 0 }));
  assert.deepEqual(events, ['lock', 'rollback']);

  const finish = { ...scope, status: 'success' as const, account: {
    sellerSucceeded: true, performance: { error: null },
  } };
  await queries.finishSyncJob(finish);
  assert.deepEqual(events, ['job', 'account', 'commit']);
  assert.deepEqual(writes[0].params, [scope.tenantId, scope.accountId, scope.jobId, 'running']);
  assert.deepEqual(writes[1].params, [scope.tenantId, scope.accountId, 'ozon']);
  assert.equal(writes[1].patch.perfLastSyncAt, writes[0].patch.finishedAt);
  assert.equal(writes[1].patch.lastSyncAt, writes[0].patch.finishedAt);
  await queries.finishSyncJob({ ...finish, status: 'partial', account: {
    sellerSucceeded: false, performance: { error: 'incomplete' },
  } });
  assert.equal('perfLastSyncAt' in writes[1].patch, false);
  assert.equal('lastSyncAt' in writes[1].patch, false);
  assert.equal(writes[1].patch.perfStatus, 'error');
  accountExists = false;
  await assert.rejects(queries.finishSyncJob(finish));
  assert.deepEqual(events, ['job', 'account', 'rollback']);
  jobOwned = false;
  await assert.rejects(queries.finishSyncJob(finish));
  assert.deepEqual(events, ['job', 'rollback']);
}

async function sellerSafety() {
  for (const error of [
    new Error('Failed query: insert into private values (?)\nparams: DO_NOT_PUBLISH'),
    new TypeError('fetch failed: DO_NOT_PUBLISH'),
    new OzonApiError('DO_NOT_PUBLISH', 429, '/DO_NOT_PUBLISH', 'DO_NOT_PUBLISH'),
    'DO_NOT_PUBLISH',
  ]) {
    const result = await runStageWithTiming(async () => { throw error; });
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.error!, /DO_NOT_PUBLISH|Failed query/);
    if (error instanceof OzonApiError) assert.match(result.error!, /HTTP 429/);
  }
  const diagnostic = await runStageWithTiming(async () => { throw new SyncStageError('Проверьте данные.'); });
  assert.equal(diagnostic.error, 'Проверьте данные.');

  const collect = async (pages: AsyncIterable<number[]>) => {
    const items: number[] = [];
    for await (const chunk of pages) items.push(...chunk);
    return items;
  };
  assert.deepEqual(await collect(sellerPages({}, 1, async (cursor) =>
    cursor ? { items: [2] } : { items: [1], cursor: 'next' })), [1, 2]);
  let attempts = 0;
  await assert.rejects(collect(sellerPages({ deadlineAt: 1 }, 1, async () => {
    attempts++;
    return { items: [1] };
  })), /истекло/);
  assert.equal(attempts, 0);
  await assert.rejects(collect(sellerPages({}, 1, async () => ({
    items: [1], cursor: ++attempts % 2 ? 'one' : 'two',
  }))), /повторил/);
  assert.equal(attempts, 3);
  await assert.rejects(collect(sellerPages({}, 1, async () => ({ items: [1], total: 2 }))), /не все/);
  await assert.rejects(collect(sellerPages({}, 1, async () => ({
    items: [1], cursor: String(++attempts),
  }))), /лимит/);

  const dialect = new PgDialect();
  const filters: SQL[] = [];
  let blocked = true;
  stub('../src/lib/db/client', { db: {
    insert: () => ({ values: () => ({
      onConflictDoUpdate: ({ setWhere }: { setWhere: SQL }) => {
        filters.push(setWhere);
        return { returning: () => blocked ? [] : [{ id: 'item' }] };
      },
    }) }),
    update: () => ({ set: () => ({ where: (where: SQL) => { filters.push(where); } }) }),
  } });
  const { syncProductsStage } = load(sync + 'products.ts') as typeof import('../src/lib/marketplaces/ozon/sync/products');
  const { updateTurnoverForProduct } = load(source + 'ozon/upsert.ts') as typeof import('../src/lib/marketplaces/ozon/upsert');
  const client = { post: async (path: string) => path === '/v3/product/list'
    ? { result: { items: [{ product_id: 1 }] } }
    : { items: [{ id: 1, offer_id: 'DO_NOT_PUBLISH' }] },
  } as unknown as StageContext['client'];
  const ctx = { ...scope, client, settings: {}, perfClient: null };
  const conflict = await syncProductsStage(ctx);
  assert.equal(conflict.ok, false);
  assert.match(conflict.error!, /другому магазину/);
  assert.doesNotMatch(conflict.error!, /DO_NOT_PUBLISH/);
  const ownership = dialect.sqlToQuery(filters[0]);
  assert.deepEqual(ownership.params, [scope.tenantId, scope.accountId]);
  assert.match(ownership.sql, /tenant_id.*marketplace_account_id" is null or .*marketplace_account_id" = /);
  blocked = false;
  assert.equal((await syncProductsStage(ctx)).itemsProcessed, 1);
  await updateTurnoverForProduct(scope, { item_code: 'article' });
  const turnover = dialect.sqlToQuery(filters[2]);
  assert.deepEqual(turnover.params, [scope.tenantId, 'ozon', scope.accountId, 'article']);
}

async function execution() {
  type Completion = Parameters<typeof import('../src/lib/marketplaces/queries').finishSyncJob>[0];
  const completions: Completion[] = [];
  const calls: { stage: OzonStageKind; ctx: StageContext }[] = [];
  const states = new Map<OzonStageKind, SyncStageState>();
  const opened: string[] = [];
  let broken = '';
  const account = {
    marketplace: 'ozon', id: scope.accountId, clientId: 'seller', perfClientId: 'ads',
    perfClientSecretEnc: 'configured', syncSettings: { transferOnly: false },
  };
  function open(family: string) {
    opened.push(family);
    if (broken === family) throw new Error('DO_NOT_PUBLISH');
    return 'synthetic';
  }
  stub(source + 'queries', {
    getAccount: () => account,
    decryptAccountApiKey: () => open('seller'),
    decryptAccountPerfSecret: () => open('performance'),
    setSyncJobRunning() {},
    refreshSyncJob() {},
    updateSyncJobStage({ stage, state }: { stage: OzonStageKind; state: SyncStageState }) {
      states.set(stage, state);
    },
    finishSyncJob(args: Completion) { completions.push(args); },
  });
  stub(source + 'ozon/client', { OzonClient: class {} });
  stub(source + 'ozon/performance/client', { OzonPerformanceClient: class {} });
  for (const stage of OZON_ALL_STAGES) {
    const name = 'sync' + stage[0].toUpperCase() + stage.slice(1) + 'Stage';
    stub(sync + stage.replace(/[A-Z]/g, (x) => '-' + x.toLowerCase()), {
      [name]: async (ctx: StageContext) => {
        assert.ok(stage.startsWith('perf') ? ctx.perfClient : ctx.client);
        // A guard receives a full context even for Performance-only jobs.
        const tx = { execute: async (query: SQL) => {
          assert.deepEqual(new PgDialect().sqlToQuery(query).params, [
            scope.tenantId, scope.accountId, scope.jobId, 'running',
          ]);
          return [{ ok: 1 }];
        } };
        await guardSyncWrite(tx as unknown as Parameters<typeof guardSyncWrite>[0], ctx);
        calls.push({ stage, ctx });
        return { ok: true, itemsProcessed: 1, durationMs: 1 };
      },
    });
  }
  const { runFullSync } = load(sync + 'full.ts') as typeof import('../src/lib/marketplaces/ozon/sync/full');
  async function run(args: Partial<RunFullSyncArgs>) {
    calls.length = opened.length = completions.length = 0;
    states.clear();
    await runFullSync({ ...scope, ...args });
    assert.equal(completions.length, 1);
    assert.doesNotMatch(JSON.stringify([completions, [...states]]), /DO_NOT_PUBLISH/);
    return completions[0];
  }
  broken = 'performance';
  assert.equal((await run({ onlyStage: 'orders' })).status, 'success');
  assert.deepEqual(opened, ['seller']);
  const partial = await run({});
  assert.equal(partial.status, 'partial');
  assert.ok(partial.account?.performance?.error);
  assert.equal(states.get('orders')?.status, 'success');
  assert.equal(states.get('perfExpenseDaily')?.status, 'error');
  assert.equal(states.get('perfPhrases')?.status, 'skipped');
  broken = 'seller';
  const perf = await run({ onlyStage: 'perfCampaigns' });
  assert.equal(perf.status, 'success');
  assert.equal(perf.account?.sellerSucceeded, false);
  assert.deepEqual(opened, ['performance']);
  const selected = Object.fromEntries(OZON_ALL_STAGES.map((s) => [s, ['perfCampaigns', 'perfExpenseDaily'].includes(s)]));
  const subset = await run({ stagesOverride: selected });
  assert.equal(subset.status, 'success');
  assert.deepEqual(Object.keys(subset.account?.summary?.stages ?? {}), ['perfCampaigns', 'perfExpenseDaily']);
  assert.equal(states.get('orders')?.status, 'skipped');
  assert.ok(calls[0].ctx.jobStartedAt instanceof Date);
  assert.equal(calls[1].ctx.jobStartedAt, calls[0].ctx.jobStartedAt);
  assert.equal(calls[1].ctx.perfSnapshot, calls[0].ctx.perfSnapshot);
  assert.equal((await run({})).status, 'partial');
  assert.equal(states.get('orders')?.status, 'error');
  assert.equal(states.get('perfExpenseDaily')?.status, 'success');

  broken = '';
  account.perfClientId = account.perfClientSecretEnc = '';
  assert.equal((await run({})).status, 'success');
  assert.equal(states.get('perfCampaigns')?.status, 'skipped');
  assert.equal((await run({ onlyStage: 'perfCampaigns' })).status, 'error');
  assert.equal(calls.length, 0);
  assert.equal((await run({ deadlineAt: 1 })).status, 'error');
  assert.equal(calls.length, 0);
  account.syncSettings.transferOnly = true;
  assert.equal((await run({})).status, 'error');
  assert.equal(opened.length, 0);
}

async function main() {
  try {
    await transactions();
    await sellerSafety();
    await execution();
    console.log('OK · Ozon admission, atomic finish, shop ownership, safe errors, pagination and retry budget');
  } finally {
    for (const rollback of restore.reverse()) rollback();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
