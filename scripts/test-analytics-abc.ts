// PURPOSE: Offline regression tests for Ozon ABC by store/SKU on buyer accruals.
// node -r tsx/cjs scripts/test-analytics-abc.ts

import assert from 'node:assert/strict';
import { abcFields, calculateOzonAbc, parseAbcRequest } from '@/lib/marketplaces/ozon/abc-analytics';
import { ozonPeriodToSearchParams, resolveOzonQueryPeriod } from '@/lib/marketplaces/ozon/query-period';
import { collectSales, type SaleLine } from '@/lib/metrics/ozon-sales';

const period = resolveOzonQueryPeriod('custom', '2026-11-01', '2026-11-02');
const shop = '00000000-0000-4000-8000-000000000001';
const other = '00000000-0000-4000-8000-000000000002';
const stores = [{ id: shop, name: 'One', status: 'active' }, { id: other, name: 'Two', status: 'active' }];
const days = ['2026-11-01', '2026-11-02'];
const catalog = [
  { accountId: shop, sku: '1', name: 'Name one', article: 'repeat' },
  { accountId: other, sku: '1', name: 'Name two', article: 'repeat' },
  { accountId: shop, sku: '2', name: 'Ambiguous', article: 'repeat' },
  { accountId: shop, sku: '2', name: 'Ambiguous', article: 'another' },
];
function line(sku: string, amount: string, overrides: Partial<SaleLine> = {}): SaleLine {
  return { sku, day: days[0], amount, account: shop, quantity: 1, posting: 'x', currency: 'RUB', ...overrides };
}

const cancelled = { delivery: '0.01', deliveryCurrency: 'RUB', fee: '0', feeCurrency: 'RUB' };
function data(lines: SaleLine[], observedDates = days) {
  const sales = collectSales(lines);
  return {
    ...sales,
    observedDates,
    coverage: {
      days: observedDates.length, requested: 2, from: observedDates[0] ?? null,
      through: observedDates.at(-1) ?? null, rejected: sales.rejected,
      reversedUnits: sales.total.reversedUnits, reversedRub: sales.total.reversed / 100,
    },
  };
}
const inputs = [
  line('1', '9.00', { quantity: 3 }), line('1', '-1.00', { ...cancelled, day: days[1] }),
  line('1', '-2.00'), line('1', '1.50', { account: other }),
  line('2', '0.50'), line('3', '-10.01', cancelled),
];
const report = calculateOzonAbc(period, stores, data(inputs), catalog);
assert.equal(report.coverage.complete, true);
assert.equal(report.coverage.unmatched, 2);
assert.equal(report.rows.length, 3);
assert.deepEqual(report.rows.map((r) => r.name), ['Name one', 'Name two', null]);
assert.deepEqual(report.rows.map((r) => r.offerId), ['repeat', 'repeat', 'SKU 2']);
assert.deepEqual(report.rows.map((r) => r.group), ['A', 'B', 'C']);
assert.deepEqual(report.rows.map((r) => r.cumulativeSharePct), [80, 95, 100]);
assert.deepEqual(report.groups.map((r) => r.sharePct), [80, 15, 5]);
assert.equal(report.totalKopecks, 1000);
assert.equal(report.refundsKopecks, 200);
assert.equal(report.correctionsKopecks, -1001);
assert.equal(report.signedKopecks, -1);
assert.equal(report.corrections[0].sku, '3');
assert.equal(report.corrections[0].revenueKopecks, -1001);
assert.deepEqual(report.values, { value: 1, aRevenue: 800, bRevenue: 150, cRevenue: 50 });
assert.deepEqual(abcFields(report).map((f) => f.value), [1, 800, 150, 50]);
assert.deepEqual(abcFields(report).map((f) => f.format), ['number', 'money', 'money', 'money']);
assert.equal(abcFields(null).every((f) => f.value === null), true);

const onlyNegative = calculateOzonAbc(period, stores, data([line('1', '-9.99', cancelled)]), []);
assert.equal(onlyNegative.rows.length, 0);
assert.equal(onlyNegative.signedKopecks, -999);
assert.equal(onlyNegative.totalKopecks, 0);
assert.equal(onlyNegative.groups.every((g) => g.sharePct === 0), true);
assert.equal(abcFields(onlyNegative).every((f) => f.value === 0), true);
const onlyRefund = calculateOzonAbc(period, stores, data([line('2', '-0.99')]), []);
assert.equal(onlyRefund.rows.length, 0);
assert.equal(onlyRefund.corrections.length, 0);
assert.equal(onlyRefund.refundsKopecks, 99);

const missing = calculateOzonAbc(period, stores, data(inputs, [days[0]]), catalog);
assert.deepEqual(missing.coverage.gaps, [{ from: days[1], to: days[1] }]);
assert.equal(missing.rows.length, 3);
assert.equal(abcFields(missing).every((f) => f.value === null), true);
const invalid = calculateOzonAbc(period, stores, data([line('4', '9', { currency: 'KZT' })]), []);
assert.equal(invalid.coverage.rejected, 1);
assert.equal(invalid.values.value, null);
assert.equal(calculateOzonAbc(period, [], data([], []), []).values.value, null);
assert.equal(calculateOzonAbc(period, stores, data([]), []).values.value, 0);
assert.throws(() => calculateOzonAbc(period, [stores[0]], data(inputs), catalog), /scope/);
assert.throws(() => calculateOzonAbc(period, stores, { ...data(inputs), total: { gross: 0, refunds: 200 } }, catalog), /reconcile/);

const many = Array.from({ length: 120 }, (_, i) => line(String(i + 1), '0.01'));
const ranked = calculateOzonAbc(period, stores, data(many), []);
assert.deepEqual(ranked.groups.map((g) => g.productCount), [96, 18, 6]);
assert.equal(ranked.totalKopecks, 120);
assert.equal(ranked.rows.at(-1)?.cumulativeSharePct, 100);
assert.deepEqual(calculateOzonAbc(period, stores, data(many.reverse()), []).rows, ranked.rows);
const dominant = calculateOzonAbc(period, stores, data([line('1', '99'), line('2', '1')]), []);
assert.deepEqual(dominant.rows.map((r) => r.group), ['A', 'C']);

const valid = ozonPeriodToSearchParams(period, { accountId: shop });
assert.deepEqual(parseAbcRequest(valid), { period, accountId: shop });
assert.deepEqual(parseAbcRequest(new URLSearchParams('from=2026-11-01&to=2026-11-03')), { period, accountId: null });
for (const qs of [
  '', 'from=2026-11-31&to=2026-12-02', 'fromDate=2025-01-01&toDateExclusive=2026-12-02',
  `${valid}&accountId=${other}`, `${valid}&from=2026-11-01`, `${valid}&fromDate=2026-11-01`,
  'fromDate=2026-11-01&toDateExclusive=2026-11-02&accountId=x',
]) assert.equal(parseAbcRequest(new URLSearchParams(qs)), null);

console.log('OK: Ozon ABC scope, reversals, thresholds, ranking, bindings, completeness and periods.');
