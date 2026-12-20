// PURPOSE: Synthetic regression for product detail, coverage, sorting, filtered ratios and Excel parity.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { strict as assert } from 'node:assert';
import { utils, read, write } from 'xlsx';
import {
  OzonAnalyticsBlockConfigSchema, PRODUCT_COLUMN_KEYS, type OzonAnalyticsRow,
} from '../src/lib/blocks/catalog/unit-ozon-analytics-types';
import {
  COLUMN_DEFS, OzonAnalyticsTable, computeAnalyticsTotals, getCellValue, getTotalValue, orderedProductColumns,
  productWorksheet, resolveEffectiveDays, sortRows, type AnalyticsContext, type TableColumnKey,
} from '../src/components/unit-economics/ozon-analytics-table';
import {
  applyAnalyticsFilter, filterAvailable, searchProducts,
} from '../src/components/unit-economics/ozon-analytics-filters';
import { productCostSummary, productFields } from '../src/lib/blocks/catalog/unit-ozon-analytics-queries';
import type { OzonAnalyticsResponse } from '../src/lib/marketplaces/ozon/product-analytics';
import { extractOzonValue, OZON_TO_MY_STORE_COLUMN_MAP } from '../src/lib/unit-economics/ozon-to-my-store';

const row: OzonAnalyticsRow = {
  productId: 'a', article: 'Код-1', name: 'Товар 1', sku: '0007', primaryImage: null,
  stockMarketplace: 11, stockOwn: 3, priceRub: 300, sellerPriceRub: 450, costRub: 285, costBasis: 'gross', soldCostRub: 500, costOfSalesRub: 250,
  soldUnits: 2, revenueRub: 600, refundsRub: 125.55, returnedUnits: 1, afterRefundsRub: 474.45,
  delivered: 4, deliveredFbo: 3, deliveredFbs: 1, qtyDelivered: 7, cancelled: 1, returned: 0,
  adsRub: 90, adsCpcRub: 60, adsCpoAllocRub: 30, adsHasCpo: true, drrPct: 15,
  buyoutPct: 80, daysOfStock: 20, daysOfStockOzon: 8, views: 200, clicks: 4, cartAdds: 1,
};
const correction: OzonAnalyticsRow = {
  ...row, productId: 'b', article: 'Код-2', sku: '0008', name: '=1+2', costOfSalesRub: -750, soldCostRub: 0,
  soldUnits: 0, revenueRub: 0, priceRub: 0, refundsRub: 700.07, returnedUnits: 3, afterRefundsRub: -700.07,
  adsRub: -9.99, adsCpcRub: -9.99, adsCpoAllocRub: 0, adsHasCpo: false, drrPct: null,
  daysOfStockOzon: 33, daysOfStock: 5, clicks: 0, views: 0,
};
const rows = [row, correction];
const ctx: AnalyticsContext = { totalRevenue: 1000, periodDays: 4, useOzonTurnover: true };
const cell = (key: TableColumnKey) => getCellValue(row, key, ctx);
const totals = computeAnalyticsTotals(rows);
const total = (key: TableColumnKey) => getTotalValue(totals, key, ctx);
assert.equal(cell('priceRub'), 300);
assert.equal(cell('adsRub'), 90);
assert.equal(cell('cpc'), 15);
assert.equal(cell('cpm'), 300);
assert.equal(cell('marginRub'), 50);
for (const costBasis of ['net', 'mixed', null, undefined]) {
  const sample = { ...row, costBasis };
  assert.equal(getCellValue(sample, 'marginRub'), null);
  const exportRow = productWorksheet(utils, { rows: [sample], ...ctx, enabledColumns: ['name', 'marginRub'], sort: null });
  assert.equal(exportRow.B2, undefined);
}
const noAllocation = { ...row, cpoAllocated: false };
for (const column of ['adsRub', 'adsCpoAllocRub', 'drrPct'] as const) {
  assert.equal(getCellValue(noAllocation, column, ctx), null);
  assert.equal(getTotalValue(computeAnalyticsTotals([noAllocation]), column, ctx), null);
}
assert.equal(getCellValue(noAllocation, 'adsCpcRub', ctx), row.adsCpcRub);
assert.equal(cell('salesPerDay'), 0.5);
assert.equal(extractOzonValue(row, 'salesPerDay', ctx), 0.5);
assert.equal(extractOzonValue(row, 'salesShare', ctx), 60);
assert.equal(extractOzonValue(correction, 'drrPct', ctx), null);
for (const key of ['soldUnits', 'priceRub', 'revenueRub', 'refundsRub', 'salesShare', 'drrPct'] as const) {
  assert.equal(extractOzonValue({ ...row, salesComplete: false }, key, ctx), null);
}
for (const key of ['adsRub', 'cpc', 'views', 'ctr', 'drrPct'] as const) {
  assert.equal(extractOzonValue({ ...row, adsComplete: false }, key, ctx), null);
}
assert.equal(cell('returnedUnits'), 1);
assert.equal(cell('returned'), 0);
assert.equal(cell('qtyDelivered'), 7);
assert.equal(cell('delivered'), 4);
assert.equal(cell('soldUnits'), 2);
assert.equal(cell('afterRefundsRub'), 474.45);
assert.equal(getCellValue(correction, 'afterRefundsRub'), -700.07);
assert.equal(getCellValue({ ...row, afterRefundsRub: undefined }, 'afterRefundsRub'), 474.45);
assert.equal(getCellValue({ ...row, returnedUnits: undefined }, 'returnedUnits'), null);
assert.equal(getCellValue({ ...row, costRub: 0 }, 'marginRub'), 50);
assert.equal(getCellValue({ ...row, soldCostRub: null }, 'marginRub'), null);
assert.equal(getCellValue({ ...row, soldCostRub: undefined }, 'marginRub'), null);
assert.equal(cell('costOfSalesRub'), 250);
assert.equal(total('costOfSalesRub'), -500);
assert.equal(getCellValue({ ...row, salesComplete: false }, 'costOfSalesRub'), null);
assert.equal(getTotalValue(computeAnalyticsTotals([row, { ...correction, costOfSalesRub: null }]), 'costOfSalesRub', ctx), null);
assert.equal(getCellValue({ ...row, soldUnits: 0 }, 'priceRub'), null);
assert.equal(getCellValue(row, 'salesPerDay', { periodDays: 0 }), null);
assert.equal(getCellValue(correction, 'adsRub'), -9.99);
assert.equal(total('adsRub'), 80.01);
assert.equal(total('adsCpcRub'), 50.01);
assert.equal(total('adsCpoAllocRub'), 30);
assert.equal(total('priceRub'), 300);
assert.equal(getTotalValue(totals, 'salesPerDay', { ...ctx, salesComplete: false }), null);
assert.equal(getCellValue(row, 'salesShare', { ...ctx, matched: false }), null);
assert.equal(getCellValue(row, 'salesPerDay', { ...ctx, salesComplete: false }), null);
const report = {
  coverage: { salesComplete: true, adsComplete: true, comparable: true, productAdsComplete: true, unmatched: 0 },
  previous: { revenueRub: 500, adsRub: 40, delivered: 4 },
  totals: { revenueRub: 600, adsRub: 80, delivered: 3, productsWithSales: 1, drrPct: 80 / 6 }, rows,
} as OzonAnalyticsResponse;
const fields = (r: OzonAnalyticsResponse | null) => Object.fromEntries(productFields(r).map((x) => [x.name, x.value]));
assert.ok(productFields(null).every(f => f.value === null));
const withCosts: OzonAnalyticsResponse = { ...report, coverage: { ...report.coverage, costs: {
  netKopecks: 12345, missing: 0, estimated: 1, unresolvedReturns: 2, products: 1, mixed: false, basis: 'gross',
} } };
assert.deepEqual(productCostSummary(withCosts), { amountRub: 123.45, missing: 0, estimated: 1, unresolvedReturns: 2, basis: 'С НДС' });
assert.equal(fields(withCosts).totalCostRub, 12345);
assert.equal(fields(report).totalCostRub, null);
assert.equal(fields({ ...withCosts, coverage: { ...withCosts.coverage, salesComplete: false } }).totalCostRub, null);
assert.equal(fields(report).revenuePrev, 50000);
assert.equal(fields(report).deltaRevenuePct, 20);
assert.equal(fields(report).adsPrev, 4000);
assert.equal(fields(report).deltaAdsPct, 100);
assert.equal(fields(report).ordersPrev, 4);
assert.equal(fields(report).deltaOrdersPct, -25);
assert.equal(fields(report).top1Revenue, 60000);
const gap = fields({ ...report, coverage: { ...report.coverage, unmatched: 1 } });
assert.equal(gap.revenue, 60000);
for (const key of ['top1Revenue', 'top1Name', 'top1Drr', 'top1Ads', 'avgDrr', 'productsWithSales']) assert.equal(gap[key], null);
assert.equal(total('afterRefundsRub'), -225.62);
assert.equal(total('salesShare'), 60);
assert.equal(total('cpc'), 50.01 / 4);
assert.equal(total('cpm'), 50.01 * 1000 / 200);
assert.equal(total('ctr'), 2);
assert.equal(total('marginRub'), null);
assert.equal(total('daysOfStock'), null);
assert.equal(getTotalValue(computeAnalyticsTotals([row, { ...row, delivered: 0, cancelled: 15, buyoutPct: 0 }]), 'buyoutPct', ctx), 20);

for (const key of ['cpc', 'cpm', 'ctr', 'priceRub', 'drrPct'] as const) {
  assert.equal(getCellValue(correction, key, ctx), null);
  assert.equal(getTotalValue(computeAnalyticsTotals([correction]), key, ctx), null);
}
for (const key of ['adsRub', 'adsCpcRub', 'views', 'clicks', 'adsCpoAllocRub', 'drrPct'] as const) {
  assert.equal(getCellValue(row, key, { hasAdsData: false }), null);
  assert.equal(getTotalValue(totals, key, { hasAdsData: false }), null);
}
for (const key of ['soldUnits', 'refundsRub', 'afterRefundsRub', 'returnedUnits', 'priceRub', 'drrPct'] as const) {
  assert.equal(getCellValue(row, key, { hasPaymentsData: false }), null);
  assert.equal(getTotalValue(totals, key, { hasPaymentsData: false }), null);
}
assert.equal(getTotalValue(totals, 'drrPct', { hasDrrData: false }), null);
assert.equal(filterAvailable('no-ads', { hasAdsData: false }), false);
assert.equal(filterAvailable('high-drr', { hasDrrData: false }), false);
assert.deepEqual(applyAnalyticsFilter(rows, 'with-ads'), rows);
assert.deepEqual(applyAnalyticsFilter(rows, 'low-stock', ctx), [row]);
assert.deepEqual(applyAnalyticsFilter(rows, 'low-stock', { useOzonTurnover: false }), [correction]);
assert.equal(resolveEffectiveDays({ ...row, daysOfStock: null, daysOfStockFallback30d: 12 }, false).days, 12);
assert.deepEqual(searchProducts(rows, '  код-1 '), [row]);
assert.deepEqual(searchProducts(rows, '008'), [correction]);
assert.deepEqual(searchProducts(rows, 'тОвАр'), [row]);
assert.deepEqual(sortRows(rows, { key: 'daysOfStock', dir: 'asc' }, ctx), rows);
assert.deepEqual(sortRows(rows, { key: 'daysOfStock', dir: 'asc' }, { useOzonTurnover: false }), [correction, row]);
assert.deepEqual(sortRows(rows, { key: 'salesShare', dir: 'asc' }, ctx), [correction, row]);
assert.deepEqual(sortRows(rows, { key: 'cpc', dir: 'asc' }, ctx), rows);
assert.equal(row.productId, rows[0].productId);
assert.deepEqual(new Set(COLUMN_DEFS.map((c) => c.key)), new Set(PRODUCT_COLUMN_KEYS));
assert.equal(COLUMN_DEFS.length, PRODUCT_COLUMN_KEYS.length);
assert.equal(new Set(PRODUCT_COLUMN_KEYS.map((key) => OZON_TO_MY_STORE_COLUMN_MAP[key].id)).size, PRODUCT_COLUMN_KEYS.length);
for (const key of ['afterRefundsRub', 'returnedUnits', 'adsCpcRub', 'adsCpoAllocRub'] as const) {
  assert.equal(extractOzonValue(row, key), row[key]);
}
const config = OzonAnalyticsBlockConfigSchema.parse({
  periodMode: 'global', visibleColumns: ['cpc', 'article', 'name', 'cpc', 'sku'], pinnedColumns: ['sku', 'name', 'views'],
});
assert.equal(config.periodMode, 'global');
assert.equal(config.visibleColumns.length, 4);
assert.deepEqual(orderedProductColumns(config.visibleColumns, config.pinnedColumns).map((c) => c.key), ['sku', 'name', 'cpc', 'article']);
assert.ok(OzonAnalyticsBlockConfigSchema.parse({ visibleColumns: [] }).visibleColumns.length > 0);

// With all columns enabled, the accessible copy status for SKU sits far beyond the browser edge.
const allColumns = { rows, enabledColumns: [...PRODUCT_COLUMN_KEYS], pinnedColumns: ['name'] as TableColumnKey[], sort: null };
const markup = renderToStaticMarkup(createElement(OzonAnalyticsTable, { ...allColumns, onSortChange() {} }));
assert.match(markup, /^<div [^>]*class="[^"]*\brelative\b[^"]*\boverflow-auto\b[^"]*"[^>]*role="region"/);
assert.match(markup, /Скопировать SKU/);
assert.equal((markup.match(/<th[ >]/g) ?? []).length, PRODUCT_COLUMN_KEYS.length);
assert.equal(utils.decode_range(productWorksheet(utils, allColumns)['!ref']!).e.c + 1, PRODUCT_COLUMN_KEYS.length);
const sheet = productWorksheet(utils, {
  rows, ...ctx, enabledColumns: ['cpc', 'sku', 'name', 'daysOfStock', 'salesShare', 'adsRub', 'afterRefundsRub'],
  pinnedColumns: ['sku', 'name'], sort: { key: 'afterRefundsRub', dir: 'asc' },
});
const workbook = utils.book_new();
utils.book_append_sheet(workbook, sheet, 'Товары');
const copy = read(write(workbook, { type: 'buffer', bookType: 'xlsx' }), { type: 'buffer', cellNF: true }).Sheets['Товары'];
assert.equal(copy.A2.v, '0008');
assert.equal(copy.B2.v, '=1+2');
assert.equal(copy.B2.f, undefined);
assert.equal(copy.C2, undefined);
assert.equal(copy.C3.v, 15);
assert.equal(copy.D3.v, 8);
assert.equal(copy.E3.v, 0.6);
assert.equal(copy.E3.z, '0.00%');
assert.equal(copy.F2.v, -9.99);
assert.equal(copy.G2.v, -700.07);
assert.equal(copy.A4.v, 'Итого по строкам');
assert.equal(copy.C4.v, 50.01 / 4);
assert.equal(copy.G4.v, -225.62);
assert.equal(copy['!autofilter']?.ref, 'A1:G3');
const numericOnly = productWorksheet(utils, { rows, ...ctx, enabledColumns: ['adsRub'], sort: null });
assert.equal(numericOnly.A4.v, 80.01);
const noAds = productWorksheet(utils, { rows, enabledColumns: ['name', 'adsRub'], sort: null, showTotalsRow: false, hasAdsData: false });
assert.equal(noAds.B2, undefined);
assert.equal(noAds.A4, undefined);
console.log('OK · product amounts, filtered totals, coverage, ordering, settings, imports and XLSX roundtrip');
