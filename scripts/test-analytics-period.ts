// PURPOSE: Offline regression for the shared Ozon page period, legacy pins and narrow layouts.
import assert from 'node:assert/strict';
import {
  blockPeriodKey,
  customPeriodError,
  formatPeriodDates,
  OZON_MAX_PERIOD_DAYS,
  ozonPeriodOverride,
  ozonPeriodPatch,
  pagePeriodKey,
  parsePeriodValue,
  periodScope,
  readStoredPeriod,
  resolveBlockPeriod,
} from '../src/lib/blocks/analytics-period';
import { createLayoutWriter, type LayoutWriteStatus } from '../src/lib/blocks/layout-writer';
import {
  clearLayoutPins, inheritPagePeriod, layoutPeriodMode, narrowOzonLayout, OZON_DASHBOARD, readBlockPin,
} from '../src/lib/blocks/analytics-layout';
import { getDefaultLayout } from '../src/lib/blocks/default-layouts';
import { addDays } from '../src/lib/metrics/period';
import type { BlockInstance } from '../src/lib/blocks/types';

const page = { preset: 'mtd', customFrom: null, customTo: null } as const;
const june = { preset: 'custom', customFrom: '2026-06-20', customTo: '2026-07-20' } as const;
const pin = ozonPeriodPatch(june);
const reset = ozonPeriodPatch(null);

assert.deepEqual(reset, { periodMode: 'global', periodPreset: 'mtd', customFrom: null, customTo: null });
assert.equal(ozonPeriodOverride({ periodPreset: '7d' }, '7d'), null);
assert.equal(ozonPeriodOverride({ periodPreset: '30d' }, '30d'), null);
assert.equal(ozonPeriodOverride({ periodPreset: '30d' }, '7d')?.preset, '30d');
assert.equal(ozonPeriodOverride({ periodPreset: '7d' }, '30d')?.preset, '7d');
assert.equal(ozonPeriodOverride(ozonPeriodPatch({ preset: '7d' }), '7d')?.preset, '7d');
assert.equal(ozonPeriodOverride({ ...pin, periodMode: 'global' }), null);
assert.deepEqual(ozonPeriodOverride(pin), june);
assert.deepEqual(ozonPeriodOverride({
  periodPreset: 'custom',
  customFrom: '2026-06-20T00:00:00.000Z',
  customTo: '2026-07-20T00:00:00.000Z',
}), june);
assert.deepEqual(parsePeriodValue({ ...june, preset: 'mtd' }), page);
assert.equal(parsePeriodValue({ preset: 'toString' }), null);
for (const [customFrom, customTo] of [
  [null, null], ['', '2026-07-20'], ['2026-07-20', null], ['2026-02-29', '2026-03-01'],
  ['2026-01-02', '2026-01-01'], ['2026-13-01', '2026-13-02'], ['2026-1-1', '2026-01-02'],
  ['2026-01-01', '2026-01-02T04:00:00.000Z'], ['9999-12-31', '9999-12-31'],
]) {
  assert.ok(customPeriodError(customFrom, customTo));
  assert.equal(parsePeriodValue({ preset: 'custom', customFrom, customTo }), null);
  assert.equal(ozonPeriodOverride({ ...pin, customFrom, customTo }), null);
}
const leap = '2024-02-29';
assert.equal(customPeriodError(leap, leap), null);
assert.equal(customPeriodError(leap, addDays(leap, 399), OZON_MAX_PERIOD_DAYS), null);
assert.ok(customPeriodError(leap, addDays(leap, 400), OZON_MAX_PERIOD_DAYS));
assert.equal(customPeriodError(leap, addDays(leap, 400)), null);
assert.throws(() => ozonPeriodPatch({ preset: 'custom' }), RangeError);
assert.equal(formatPeriodDates(page, new Date('2026-11-30T21:01:00Z')), '01.12.2026');
assert.equal(formatPeriodDates(june), '20.06.2026 – 20.07.2026');
assert.equal(formatPeriodDates({ preset: 'custom' }), '');

const scope = periodScope(OZON_DASHBOARD, 'tenant', 'workspace');
const blockId = 'mp-ozon-kpi';
const blockKey = blockPeriodKey(scope, blockId);
const legacy = `block:${blockId}:period:v2`;
const elsewhere = blockPeriodKey(periodScope('dashboard', 'tenant', 'workspace'), blockId);
assert.notEqual(blockKey, elsewhere);
assert.notEqual(pagePeriodKey(scope), pagePeriodKey(periodScope(OZON_DASHBOARD, 'tenant', 'other')));
assert.notEqual(scope, periodScope(OZON_DASHBOARD, 'other', 'workspace'));
assert.notEqual(periodScope('c', 'a:b', 'd'), periodScope('c', 'a', 'b:d'));
const entries = new Map([[legacy, JSON.stringify(june)], [elsewhere, JSON.stringify(page)]]);
const storage = { getItem: (key: string) => entries.get(key) ?? null };
assert.deepEqual(readStoredPeriod(storage, blockKey, legacy), june);
assert.equal(readBlockPin(storage, scope, blockId, true), undefined);
assert.deepEqual(readBlockPin(storage, scope, blockId, false), june);
assert.deepEqual(readBlockPin(storage, periodScope(OZON_DASHBOARD), blockId, true), june);
assert.equal(layoutPeriodMode('global', june, true), 'global');
assert.equal(layoutPeriodMode(undefined, june, true), 'override');
assert.deepEqual(resolveBlockPeriod(layoutPeriodMode(undefined, june, true), june, null), june);
assert.equal(layoutPeriodMode(undefined, june, false), undefined);
assert.equal(layoutPeriodMode(undefined, null, true), undefined);
entries.set(blockKey, JSON.stringify(page));
assert.deepEqual(readBlockPin(storage, scope, blockId, true), page);
clearLayoutPins({ ...storage, setItem: (k, value) => { entries.set(k, value); } }, scope,
  [{ id: blockId }, { id: blockId }, { id: 'unused' }]);
assert.equal(readBlockPin(storage, scope, blockId, true), null);
assert.equal(entries.size, 3);
assert.equal(entries.get(elsewhere), JSON.stringify(page));
assert.equal(entries.get(legacy), JSON.stringify(june));
assert.deepEqual(resolveBlockPeriod(undefined, null, june), june);
assert.equal(resolveBlockPeriod('global', june, june), null);
assert.deepEqual(resolveBlockPeriod('override', page, june), page);
assert.equal(resolveBlockPeriod(undefined, june, null), null);
assert.deepEqual(resolveBlockPeriod(undefined, june, undefined), june);
entries.set(blockKey, 'null');
assert.equal(readStoredPeriod(storage, blockKey, legacy), null);
assert.deepEqual(readStoredPeriod(storage, elsewhere, legacy), page);
assert.equal(entries.get(legacy), JSON.stringify(june));
entries.set(blockKey, 'broken');
assert.equal(readStoredPeriod(storage, blockKey, legacy), undefined);
entries.set(blockKey, '{"preset":"custom"}');
assert.equal(readStoredPeriod(storage, blockKey, legacy), undefined);
assert.equal(readStoredPeriod({ getItem() { throw new Error('blocked'); } }, blockKey, legacy), undefined);

const ignores = new Set(['unit.ozon-data-health', 'unit.ozon-stock-clusters']);
const usesPeriod = (type: string) => !ignores.has(type);
for (const [key, expected] of [[OZON_DASHBOARD, 9], ['dashboard', 5]] as const) {
  const defaults = getDefaultLayout(key).blocks;
  assert.equal(defaults.filter((b) => b.config?.periodMode === 'global').length, expected);
  assert.ok(defaults.filter((b) => b.type.startsWith('unit.ozon-') && usesPeriod(b.type))
    .every((b) => b.config?.periodMode === 'global'));
}
const blocks: BlockInstance[] = getDefaultLayout(OZON_DASHBOARD).blocks.map((b) => ({
  ...b,
  appearance: { title: 'Example' },
  config: { ...b.config, accountId: 'a', visibleColumns: ['sku'], ...pin },
}));
const before = structuredClone(blocks);
const inherited = inheritPagePeriod(blocks, usesPeriod);
assert.equal(inherited.filter((b) => b.config?.periodMode === 'global').length, 9);
assert.equal(inheritPagePeriod(inherited, usesPeriod), inherited);
for (const [i, block] of inherited.entries()) {
  const old = before[i];
  if (!usesPeriod(old.type)) {
    assert.equal(block, blocks[i]);
    continue;
  }
  assert.deepEqual(block, { ...old, config: { ...old.config, ...reset } });
  assert.equal(resolveBlockPeriod('global', ozonPeriodOverride(block.config), june) ?? page, page);
}
assert.deepEqual(blocks, before);
const cash = { ...blocks[0], type: 'stat.income', config: { periodOverride: june, sourceOverride: 'manual' } };
assert.deepEqual(inheritPagePeriod([cash], usesPeriod)[0].config, { periodOverride: null, sourceOverride: 'manual' });

const desktop = blocks.map(({ id, x, y, w, h }) => ({ i: id, x, y, w, h, minW: 4 }));
const original = structuredClone(desktop);
for (const columns of [2, 4, 6]) {
  const stacked = narrowOzonLayout(blocks, desktop, columns);
  assert.equal(stacked.length, blocks.length);
  for (const [i, item] of stacked.entries()) {
    assert.equal(item.x, 0);
    assert.equal(item.w, columns);
    assert.ok((item.minW ?? 1) <= columns);
    assert.ok(item.h >= original.find((b) => b.i === item.i)!.h);
    assert.equal(item.y, i === 0 ? 0 : stacked[i - 1].y + stacked[i - 1].h);
  }
}
assert.deepEqual(desktop, original);
async function checkLayoutWrites() {
  const events: string[] = [];
  const statuses: LayoutWriteStatus[] = [];
  let release!: (ok: boolean) => void;
  const send = (verb: string) => {
    events.push(verb);
    return new Promise<boolean>((resolve) => { release = resolve; });
  };
  const writer = createLayoutWriter<string>({
    put: send, reset: () => send('reset'), status: (state) => statuses.push(state),
  });
  writer.stage('one');
  const first = writer.flush();
  assert.equal(writer.flush(), first);
  writer.stage('two');
  writer.stage('three');
  void writer.flush();
  assert.deepEqual(events, ['one']);
  release(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(events, ['one', 'three']);
  release(false);
  await first;
  assert.equal(statuses.at(-1), 'save-error');
  const retry = writer.flush();
  assert.deepEqual(events, ['one', 'three', 'three']);
  writer.stage('discarded');
  const reset = writer.reset();
  assert.ok(writer.isResetting());
  assert.equal(writer.reset(), reset);
  void writer.flush();
  assert.deepEqual(events, ['one', 'three', 'three']);
  release(false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(events, ['one', 'three', 'three', 'reset']);
  release(true);
  await Promise.all([retry, reset]);
  assert.equal(writer.isResetting(), false);
  assert.equal(statuses.at(-1), 'idle');
  await writer.flush();
  assert.equal(events.length, 4);

  writer.stage('keep');
  const failedReset = writer.reset();
  release(false);
  await failedReset;
  assert.equal(statuses.at(-1), 'reset-error');
  const kept = writer.flush();
  assert.equal(events.at(-1), 'keep');
  release(true);
  await kept;
  await writer.flush();
  assert.equal(events.length, 6);
  assert.equal(statuses.at(-1), 'idle');

  let attempts = 0;
  const offline = createLayoutWriter<string>({
    async put() {
      if (!attempts++) throw new Error('offline');
      return true;
    },
    async reset() { throw new Error('offline'); },
    status: (state) => statuses.push(state),
  });
  offline.stage('offline');
  await offline.flush();
  assert.equal(statuses.at(-1), 'save-error');
  await offline.flush();
  assert.equal(statuses.at(-1), 'idle');
  assert.equal(attempts, 2);
  await offline.reset();
  assert.equal(statuses.at(-1), 'reset-error');
}

checkLayoutWrites().then(() => {
  console.log('OK · Scoped Ozon periods, layout reset, serial writes and retry, 3 narrow layouts');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
