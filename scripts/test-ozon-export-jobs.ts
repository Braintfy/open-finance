// PURPOSE: Offline job isolation, concurrency, failed writes, cancellation, body bounds and range regression.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mock } from 'node:test';
import { OzonClient } from '../src/lib/marketplaces/ozon/client';
import { ExportService } from '../src/lib/ozon-export/jobs';
import { ExportCache, type Stored, type Scope } from '../src/lib/ozon-export/cache';
import { ExportIssue, type ExportJob, type ExportOptions } from '../src/lib/ozon-export/types';
import { ExportZip, maxArchiveBytes } from '../src/lib/ozon-export/zip';
import { downloadId, isUpload, readExportRequest } from '../src/lib/ozon-export/request';
import { rangeFor } from '../src/lib/ozon-export/download';

const client = new OzonClient({ clientId: 'qa', apiKey: 'qa' });
const scope: Scope = {
  tenantId: randomUUID(),
  userId: randomUUID(),
  clientId: 'qa',
  ozonId: randomUUID(),
};
const other = { ...scope, userId: randomUUID() };
const options: ExportOptions = {
  scope: 'products',
  source: 'api',
  photos: true,
  videos: true,
  raw: true,
};
const denied = (e: unknown) => e instanceof ExportIssue && e.status === 404;
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}
class Memory extends ExportCache {
  db = new Map<string, Stored>();
  block = false;
  fail = false;
  clearing = 0;
  waiting = gate();
  resume = gate();
  held: number[] = [];
  constructor() {
    super('unused-offline');
  }
  async inspect() {
    return { ids: [...this.db.keys()], used: 0, sizes: new Map<string, number>() };
  }
  async maintain() {}
  async capacity(_used: number, held: number) {
    this.held.push(held);
    return maxArchiveBytes;
  }
  async save(record: Stored) {
    if (record.job.status === 'ready') {
      if (this.block) {
        this.waiting.open();
        await this.resume.wait;
      }
      if (this.fail) throw new Error('untrusted upstream details');
    }
    this.db.set(record.job.id, structuredClone(record));
  }
  async load(id: string) {
    return this.db.get(id);
  }
  async discardPending(id: string, zip: boolean) {
    this.db.delete(id);
    if (zip) this.clearing++;
  }
  async create(
    job: ExportJob,
    signal: AbortSignal,
    limit: number,
    build: (zip: ExportZip) => Promise<void>,
    commit: () => void,
  ) {
    const zip = new ExportZip(
      async (b) => {
        job.bytes += b.length;
      },
      signal,
      limit,
    );
    signal.throwIfAborted();
    await build(zip);
    signal.throwIfAborted();
    commit();
  }
  async openZip(): Promise<never> {
    throw Error('No disk access in this test');
  }
}
async function jobs() {
  client.post = async <T>() => ({ result: { items: [], total: 0 } }) as T;
  const cache = new Memory();
  const service = new ExportService(cache);
  const first = service.start(scope, options, client);
  await assert.rejects(service.start(other, options, client), { status: 409 });
  const a = await first;
  assert.throws(() => service.cancel(other, a.job.id), denied);
  service.cancel(scope, a.job.id);
  assert.equal((await a.done).status, 'cancelled');
  assert.equal(cache.db.size, 0);
  assert.deepEqual(await service.list(other), []);
  assert.deepEqual(await service.list({ ...scope, tenantId: randomUUID() }), []);
  assert.deepEqual(await service.list({ ...scope, clientId: 'changed' }), []);
  cache.block = true;
  const b = await service.start(scope, options, client);
  await cache.waiting.wait;
  assert.equal((await service.list(scope)).find((j) => j.id === b.job.id)?.status, 'running');
  assert.throws(() => service.cancel(scope, b.job.id), { status: 409 });
  const second = { ...other, clientId: 'second', ozonId: randomUUID() };
  const c = await service.start(second, options, client);
  assert.equal(cache.held.at(-1), maxArchiveBytes);
  await assert.rejects(
    service.start({ ...scope, userId: randomUUID(), clientId: 'third' }, options, client),
    { status: 429 },
  );
  cache.resume.open();
  assert.equal((await b.done).status, 'ready');
  assert.equal((await c.done).status, 'ready');
  const restored = new ExportService(cache);
  assert.equal((await restored.list(scope))[0].status, 'ready');
  await assert.rejects(
    service.download(other, b.job.id, async () => scope),
    denied,
  );
  await assert.rejects(
    service.download(scope, b.job.id, async () => ({ ...scope, clientId: 'other' })),
    denied,
  );
  cache.fail = true;
  for (let attempt = 0; attempt < 6; attempt++) {
    const job = await (await service.start(scope, options, client)).done;
    assert.equal(job.status, 'failed');
    assert(!job.notes.join('').includes('untrusted'));
  }
  assert.equal(cache.clearing, 6);
  assert.equal(cache.db.size, 2);
  assert.equal((await service.list(scope)).filter((j) => j.status === 'failed').length, 4);
  cache.fail = false;
  assert.equal((await (await service.start(scope, options, client)).done).status, 'ready');
}
async function requests() {
  const base = 'https://hub.invalid/api/ozon-export';
  for (const type of ['Multipart/Form-Data', 'multipart/form-data', 'MULTIPART/form-data'])
    assert(
      isUpload(new Request(base, { headers: { 'Content-Type': type + '; boundary=example1234' } })),
    );
  assert(!isUpload(new Request(base, { headers: { 'Content-Type': 'application/json' } })));
  const start = { action: 'start', ozonId: scope.ozonId, options };
  const send = (body: unknown, headers: Record<string, string> = {}) =>
    readExportRequest(
      new Request(base, {
        method: 'POST',
        headers: { 'X-Ozon-Export': '1', 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
    );
  assert.deepEqual((await send(start)).input, start);
  await assert.rejects(send({ ...start, userId: scope.userId }));
  await assert.rejects(send(start, { 'X-Ozon-Export': '0' }), { status: 403 });
  await assert.rejects(send(start, { 'Sec-Fetch-Site': 'same-site' }), { status: 403 });
  await assert.rejects(send(start, { Origin: 'https://outside.invalid' }), { status: 403 });
  await assert.rejects(send(start, { 'content-length': '9000' }), { status: 413 });
  await assert.rejects(send({ ...start, pad: 'a'.repeat(5000) }), { status: 413 });
  await assert.rejects(
    send({ ...start, options: { ...options, source: 'csv', scope: 'reviews' } }),
  );
  const form = new FormData();
  form.set(
    'command',
    JSON.stringify({ ...start, options: { ...options, source: 'csv', scope: 'reviews' } }),
  );
  form.append('file', new Blob(['ID;SKU']), 'data.csv');
  const post = () =>
    readExportRequest(
      new Request(base, { method: 'POST', body: form, headers: { 'X-Ozon-Export': '1' } }),
    );
  assert.equal((await post()).files.length, 1);
  form.append('file', new Blob(['anything']), 'wrong.htm');
  await assert.rejects(post());
  assert.equal(downloadId(new Request(base + '?id=' + scope.userId)), scope.userId);
  assert.throws(() => downloadId(new Request(base + '?id=' + scope.userId + '&id=other')));
  assert.throws(() => downloadId(new Request(base + '?id=../test')));
  assert.deepEqual(rangeFor(null, 20), { start: 0, end: 19 });
  assert.deepEqual(rangeFor('bytes=-3', 20), { start: 17, end: 19 });
  assert.deepEqual(rangeFor('bytes=0-99', 20), { start: 0, end: 19 });
  assert.deepEqual(rangeFor('bytes=5-', 20), { start: 5, end: 19 });
  for (const value of ['bytes=-', 'bytes=2-1', 'bytes=0-2,9-10', 'bytes=-0', 'bytes=20-', 'bad'])
    assert.equal(rangeFor(value, 20), undefined);
}
async function cancellation() {
  const fresh = new OzonClient({ clientId: 'offline', apiKey: 'offline' });
  let calls = 0;
  const stop = new AbortController();
  const handler = mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    calls++;
    assert(init.signal);
    stop.abort();
    return new Response('{}');
  });
  try {
    await assert.rejects(fresh.post('/v3/product/list', {}, undefined, { signal: stop.signal }), {
      name: 'AbortError',
    });
    await assert.rejects(fresh.post('/v3/product/list', {}, undefined, { signal: stop.signal }), {
      name: 'AbortError',
    });
    assert.equal(calls, 1);
    const backoff = new AbortController();
    handler.mock.mockImplementation(async () => {
      calls++;
      setTimeout(() => backoff.abort(), 20);
      return new Response('{}', { status: 429 });
    });
    await assert.rejects(
      fresh.post('/v3/product/list', {}, undefined, { signal: backoff.signal }),
      { name: 'AbortError' },
    );
    assert.equal(calls, 2);
  } finally {
    handler.mock.restore();
  }
}
async function separateBundles() {
  // Next instrumentation and the API route load separate copies of these constructors.
  // Reproduce the startup order without touching a file or a real service.
  const load = createRequire(__filename);
  const roots = ['types', 'cache'].map((name) =>
    load.resolve('../src/lib/ozon-export/' + name + '.ts'),
  );
  const saved = roots.map((name) => load.cache[name]);
  try {
    for (const name of roots) delete load.cache[name];
    const types = load(roots[0]) as typeof import('../src/lib/ozon-export/types');
    const api = load(roots[1]) as typeof import('../src/lib/ozon-export/cache');
    assert.notEqual(types.ExportIssue, ExportIssue);
    await assert.rejects(
      api.serverCache.openZip({ status: 'running' } as ExportJob),
      (e: unknown) => e instanceof types.ExportIssue && e.status === 404,
    );
  } finally {
    roots.forEach((name, i) => {
      load.cache[name] = saved[i];
    });
  }
}

async function main() {
  await separateBundles();
  await requests();
  await jobs();
  await cancellation();
  console.log('OK · Ozon request guards, ranges, jobs, scoped access, cancellation and recovery');
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
