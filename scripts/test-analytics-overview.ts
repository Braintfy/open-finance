// PURPOSE: Offline parity checks for money, coverage, calendar comparisons and cross-page bindings.
import assert from 'node:assert/strict';
import { emptySales } from '../src/lib/metrics/ozon-sales';
import { chartPoints, periodMeasures } from '../src/lib/marketplaces/ozon/analytics-summary';
import { formatAnalyticsPercent, overviewFields, overviewValues, changePct, changePoints } from '../src/lib/marketplaces/ozon/analytics-values';
import { attributeAds, distributeCpo } from '../src/lib/marketplaces/ozon/product-attribution';
import { resolveOzonQueryPeriod, shiftOzonQueryPeriodMonths } from '../src/lib/marketplaces/ozon/query-period';
import { formulaValues } from '../src/lib/blocks/source-values';
import { OZON_DASHBOARD } from '../src/lib/blocks/analytics-layout';
import { closedMonthSelection, ozonDashboardSelection } from '../src/lib/blocks/analytics-period';

assert.equal(changePct(999.99, 1000), 0);
assert.equal(changePoints(3.15, 3.16), 0);
assert.equal(changePoints(0, 2.25), -2.3);
assert.equal(changePoints(null, 2), null);
const dates = ['2026-11-29', '2026-11-30', '2026-12-01'];
const period = resolveOzonQueryPeriod('custom', dates[0], dates[2]);
const now = new Date('2026-11-30T21:01:00Z');
const sales = {
  byDay: new Map([
    [dates[0], { ...emptySales(), gross: 10_003, units: 2 }],
    [dates[1], { ...emptySales(), gross: 19_997, units: 1, refunds: 2302, returnedUnits: 1 }],
    [dates[2], emptySales()],
  ]),
  total: { ...emptySales(), gross: 30_000, units: 3, refunds: 2302, returnedUnits: 1 },
  incompleteDays: new Set<string>(),
  coverage: { days: 3, requested: 3, from: dates[0], through: dates[2], rejected: 0, reversedUnits: 0, reversedRub: 0 },
};
const ads = {
  adsSource: 'expense' as const, adsRub: 15, coveredDates: dates,
  byDay: dates.map((date, i) => ({ date, adsRub: [7.06, 7.94, 0][i] })),
};
const full = periodMeasures(period, sales, ads, now);
assert.equal(full.coverage.currentDay, true);
assert.deepEqual(full.kpi, {
  revenueRub: 300, orders: 3, refundsRub: 23.02, returnedUnits: 1, afterRefundsRub: 276.98,
  adsRub: 15, drrPct: 5, aovRub: 100, cpoRub: 5,
});
const daily = chartPoints(period, sales, ads, 'day');
assert.equal(daily[2].orders, 0);
assert.equal(daily[2].drrPct, null);
assert.equal(daily[2].adsRub, 0);
for (const g of ['day', 'week', 'month'] as const) {
  const points = chartPoints(period, sales, ads, g);
  for (const k of ['revenueRub', 'adsRub', 'refundsRub', 'afterRefundsRub', 'orders', 'returnedUnits'] as const) {
    assert.equal(points.reduce((a, p) => a + Math.round(p[k]! * 100), 0), Math.round(full.kpi[k] * 100));
  }
}
assert.equal(chartPoints(period, sales, ads, 'week')[1].date, dates[1]);
assert.equal(chartPoints(period, sales, ads, 'month')[0].drrPct, 5);
const gap = { ...sales, coverage: { ...sales.coverage, days: 2 }, incompleteDays: new Set([dates[0]]) };
const partial = periodMeasures(period, gap, ads, now);
assert.equal(partial.kpi.drrPct, null);
assert.equal(partial.kpi.cpoRub, null);
assert.equal(chartPoints(period, gap, ads, 'month')[0].revenueRub, null);
const invalidDay = { ...gap, coverage: { ...gap.coverage, rejected: 1 } };
assert.equal(chartPoints(period, invalidDay, ads, 'day')[0].revenueRub, null);
assert.equal(chartPoints(period, invalidDay, ads, 'day')[1].revenueRub, 199.97);
assert.equal(periodMeasures(period, invalidDay, ads, now).coverage.comparable, false);
const missing = { ...ads, coveredDates: dates.slice(1) };
assert.equal(chartPoints(period, sales, missing, 'day')[0].adsRub, null);
assert.equal(chartPoints(period, sales, missing, 'day')[0].drrPct, null);
assert.equal(periodMeasures(period, sales, missing, now).kpi.drrPct, null);
const fields = overviewFields(full, partial);
assert.equal(fields.find((f) => f.name === 'value')?.value, 30000);
assert.equal(fields.find((f) => f.name === 'revenuePrev')?.value, null);
assert.equal(fields.find((f) => f.name === 'deltaRevenuePct')?.value, null);
assert.equal(fields.find((f) => f.name === 'ads')?.value, 1500);
assert.ok(overviewValues(full).__money.includes('afterRefundsRub'));
const id = 'kpi';
const page = { pageKey: OZON_DASHBOARD, pageLabel: 'Ozon' };
const pages = [{ ...page, blocks: [{ ...page, fields, blockId: id, typeLabel: 'KPI', category: 'ozon', label: 'KPI' }] }];
const scoped = page.pageKey + ':' + id;
const saved = { [scoped + '.value']: 23, [scoped + '.unknown']: 1, unrelated: 456, 'other:manual.value': 89 };
const live = { kpi: null, 'kpi.ads': 0 };
const resolved = formulaValues(live, pages, saved, page.pageKey);
assert.equal(resolved[scoped + '.value'], null);
assert.equal(resolved[scoped + '.ads'], 0);
assert.equal(resolved[scoped + '.unknown'], null);
// A dropped local publisher is ambiguous. Only explicit non-Ozon snapshots can survive here.
assert.equal(resolved.unrelated, null);
assert.equal(resolved['other:manual.value'], 89);
assert.equal(formulaValues({}, [], saved, 'cashflow').unrelated, 456);
assert.equal(formulaValues(live, pages, saved, 'other')[scoped + '.value'], 30000);
assert.equal(formulaValues(live, [], saved)[scoped + '.value'], null);
assert.equal(ozonDashboardSelection(new URLSearchParams())?.preset, 'mtd');
assert.equal(ozonDashboardSelection(new URLSearchParams('ozonPreset=custom')), null);
assert.deepEqual(closedMonthSelection('throughYesterday', now), closedMonthSelection('previous', now));
assert.equal(closedMonthSelection('previous', now).customFrom, '2026-11-01');
const shift = (a: string, b: string) => shiftOzonQueryPeriodMonths(resolveOzonQueryPeriod('custom', a, b), -1);
assert.equal(shift('2024-03-31', '2024-03-31').fromDate, '2024-02-29');
assert.equal(shift('2026-11-01', '2026-11-30').toDateExclusive, '2026-11-01');
assert.equal(shift('2026-03-01', '2026-03-31').toDateExclusive, '2026-03-01');
assert.throws(() => resolveOzonQueryPeriod('custom', null, null));
const base = { account_id: 'a', legacy_sku: 'shared', legacy_id: null, article: 'one' };
const products = [
  { ...base, productId: 'p', sku: '1' },
  { ...base, productId: 'q', sku: '2', article: 'two' },
  { ...base, productId: 'r', sku: '1', account_id: 'b' },
];
const ad = { account_id: 'a', sku: '1', offer_id: 'one', article_raw: null, ads_kopecks: 42, perf_views: 9, perf_clicks: 2, perf_cart_adds: 1 };
const matched = attributeAds(products, [ad, { ...ad, account_id: 'b' }, { ...ad, sku: 'shared' },
  { ...ad, sku: 'missing', article_raw: 'two' }, { ...ad, sku: 'missing', offer_id: 'two' }]);
assert.deepEqual([...matched.values()].map((r) => r.spend), [42, 42, 42]);
const split = distributeCpo(new Map([['a', 7], ['b', 4], ['c', 6]]),
  new Map([['a:1', { gross: 4 }], ['a:2', { gross: 3 }], ['b:1', { gross: 5 }], ['c:1', { gross: -3 }]]));
assert.deepEqual([...split], [['a:1', 4], ['a:2', 3], ['b:1', 4]]);
assert.equal(formatAnalyticsPercent(3750 / 118800 * 100), '3,16 %');
assert.equal(formatAnalyticsPercent(0), '0 %');
assert.equal(formatAnalyticsPercent(null), '—');
console.log('OK: analytics-overview: paid, returns, coverage, bindings, MSC, account attribution');
