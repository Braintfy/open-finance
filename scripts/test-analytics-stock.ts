// PURPOSE: Synthetic, offline tests for Ozon warehouse, stock and data quality blocks.
// Run: node -r tsx/cjs scripts/test-analytics-stock.ts

import assert from 'node:assert/strict';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  FBS_ROW_KEY, NO_WAREHOUSE_ROW_KEY, attachWarehousesToClusters, buildClusterRows,
  foldWarehouseOrdersToClusters, resolveOrdersToWarehouses, stockDays,
} from '@/lib/marketplaces/ozon/cluster-agg';
import { postingRowsSql, stockAccountPredicate } from '@/lib/marketplaces/ozon/cluster-stocks-sql';
import type { OzonClusterStocksPayload } from '@/lib/marketplaces/ozon/cluster-stocks-query';
import { resolveOzonQueryPeriod, validSalesRequest } from '@/lib/marketplaces/ozon/query-period';
import {
  ageHours, aggregateStockByType, checkSync, dailyCoverage, dailyReports, healthWindow, isStale, postingWindow,
  previousHealthMonth, publishWarehouseTotals, realizationCoverage, validStockAccount, validStockDates,
} from '@/lib/marketplaces/ozon/stock-analytics';
import { healthValues } from '@/lib/marketplaces/ozon/health-values';

const now = new Date('2026-11-30T21:01:00Z');
const november = healthWindow(now);
assert.deepEqual(november, resolveOzonQueryPeriod('custom', '2026-11-01', '2026-11-30'));
assert.deepEqual(postingWindow(november), { from: '2026-10-31T21:00:00.000Z', to: '2026-11-30T21:00:00.000Z' });
assert.equal(validStockDates('2026-11-31', '2026-12-01'), false);
assert.equal(validStockDates('2026-11-02', '2026-11-01'), false);
assert.equal(validStockDates('2026-11-01', '2026-11-01'), true);
assert.equal(validStockDates('2025-10-01', '2026-11-30'), false);
assert.equal(validSalesRequest(november, null), true);
assert.equal(validStockAccount(''), false);
assert.equal(validStockAccount('all'), false);

// Render parameterized SQL with Drizzle's SQL dialect only, without loading the DB client.
const tenant = '00000000-0000-4000-8000-000000000001';
const shop = '00000000-0000-4000-8000-000000000002';
const dialect = new PgDialect();
const active = dialect.sqlToQuery(stockAccountPredicate(tenant, null)!);
assert.deepEqual(active.params, [tenant, 'ozon', 'active']);
assert.match(active.sql, /transferOnly/);
assert.deepEqual(dialect.sqlToQuery(stockAccountPredicate(tenant, shop)!).params, [tenant, 'ozon', shop]);
assert.throws(() => stockAccountPredicate(tenant, 'bad'));
const statement = dialect.sqlToQuery(postingRowsSql(tenant, [shop], 'FBS', november));
assert.deepEqual(statement.params, [tenant, shop, 'fbs', '2026-10-31T21:00:00.000Z', '2026-11-30T21:00:00.000Z']);
assert.match(statement.sql, /order_created_at >= .*order_created_at </);
assert.match(statement.sql, /cancelled_at IS NULL AND o.returned_at IS NULL/);
assert.match(statement.sql, /NOT LIKE '%cancel%'.*NOT LIKE '%return%'/);
assert.match(statement.sql, /count\(DISTINCT id\) FILTER \(WHERE active\)/);
assert.match(statement.sql, /round\(\(it->>'price'\)::numeric \* 100\)/);
assert.match(statement.sql, /sum\(unit_kopecks \* qty\)/);
assert.match(dialect.sqlToQuery(postingRowsSql(tenant, [], 'all', november)).sql, /AND false/i);

// Equal names across schemes, no name, no stock, an expensive hidden tail and a multi-unit line.
const cluster = { clusterId: 'A', clusterName: 'Область', clusterType: null };
const map = new Map([['склад_1', cluster], ['склад_2', cluster]]);
const buckets = resolveOrdersToWarehouses([
  { warehouseName: 'Склад 1', orders: 1, units: 3, orderValueKopecks: 1005, source: 'FBO' },
  { warehouseName: 'СКЛАД-1', orders: 1, units: 1, orderValueKopecks: 11, source: 'FBO' },
  { warehouseName: 'СКЛАД_1', orders: 1, units: 1, orderValueKopecks: 10, source: 'FBS' },
  { warehouseName: 'Склад 2', orders: 1, units: 10, orderValueKopecks: 1017, source: 'FBO' },
  { warehouseName: null, orders: 1, units: 1, orderValueKopecks: 5, source: 'FBS' },
], map, new Map(), new Set(['склад_1']));
const resolved = foldWarehouseOrdersToClusters(buckets);
const stock = { ...cluster, free: 8, reserved: 2, promised: 3, skuCount: 1 };
const rows = buildClusterRows([stock], resolved);
const detailed = attachWarehousesToClusters(rows, [{ ...stock, warehouseName: 'Склад 1' }], buckets,
  { sortKey: 'revenueInPeriod', sortDir: 'desc', limitPerCluster: 1 });
const a = detailed.find((row) => row.rowKey === 'A')!;
assert.equal(a.warehouses?.[0].orderValueKopecks, 1017);
assert.equal(a.hiddenWarehouses?.orderValueKopecks, 1016);
assert.equal(a.hiddenWarehouses?.unitsInPeriod, 4);
assert.equal(a.orderValueKopecks, 2033);
assert.equal(a.ordersInPeriod, 3);
assert.equal(a.unitsInPeriod, 14);
assert.equal(a.totalStock, 13);
assert.equal(a.freeStock, 8);
assert.equal(stockDays(a.freeStock, a.unitsInPeriod, 30), 17);
assert.equal(stockDays(8, 0, 30), null);
assert.equal(detailed.find((row) => row.rowKey === FBS_ROW_KEY)?.orderValueKopecks, 10);
assert.equal(detailed.find((row) => row.rowKey === NO_WAREHOUSE_ROW_KEY)?.orderValueKopecks, 5);
const data: OzonClusterStocksPayload = {
  groupBy: 'warehouse', stores: [{ id: shop, name: 'Test', status: 'active' }],
  rows: [a], totals: a,
  meta: {
    warehouseStocksCount: 1, clustersCount: 1, storesWithStock: 1, storesWithOrders: 1, invalidLines: 0,
    firstWarehouseStocksFetchAt: null, lastWarehouseStocksFetchAt: null,
    unresolved: { unknownWarehouseOrders: 0, unknownWarehouseRevenue: 0, noWarehouseOrders: 0,
      noWarehouseRevenue: 0, warehouses: [] },
    warehouses: { total: 2, withStock: 1, withOrders: 2, soldOutWithOrders: 1 },
    bySource: { fbo: 1, fbs: 0 }, source: 'FBO',
  },
};
assert.equal(publishWarehouseTotals(data).revenueInPeriod, 2033);
assert.equal(publishWarehouseTotals(undefined).totalStock, null);
assert.equal(publishWarehouseTotals({ ...data, meta: { ...data.meta, invalidLines: 1 } }).revenueInPeriod, null);
assert.equal(publishWarehouseTotals({ ...data, meta: { ...data.meta, storesWithOrders: 0 } }).ordersInPeriod, null);
assert.equal(publishWarehouseTotals({ ...data, meta: { ...data.meta, warehouseStocksCount: 0 } }).totalStock, null);

// Counts are distinct cards per type. Invalid/missing rows must not turn into inventory.
const catalog = aggregateStockByType([
  { stockByType: [{ type: 'fbo', present: 3 }, { type: 'FBO', present: '2' }, { type: 'fbs', present: 5 }] },
  { stockByType: [{ type: 'fbo', present: 1 }, null, { type: 'x', present: -2 }] },
  { stockByType: null },
]);
assert.equal(catalog.rows.length, 2);
assert.equal(catalog.totalStock, 11);
assert.equal(catalog.availableProducts, 2);
assert.equal(catalog.invalidEntries, 2);
assert.equal(catalog.rows[0].productCount, 2);
assert.equal(catalog.rows[0].stock, 6);
assert.equal(aggregateStockByType([{ stockByType: null }]).totalStock, null);
assert.equal(aggregateStockByType([{ stockByType: [] }]).totalStock, 0);
assert.equal(aggregateStockByType([{ stockByType: [{ present: 'oops' }] }]).totalStock, null);

// Daily coverage excludes the current Moscow day, de-duplicates dates and preserves interior gaps.
const coverage = dailyCoverage(november, ['2026-11-03', '2026-11-03', '2026-11-29', '2026-12-01']);
assert.equal(coverage.days, 2);
assert.equal(coverage.expected, 30);
assert.deepEqual(coverage.gaps, [
  { from: '2026-11-01', to: '2026-11-02' }, { from: '2026-11-04', to: '2026-11-28' },
  { from: '2026-11-30', to: '2026-11-30' },
]);
const good = {
  status: 'active' as const, lastSyncAt: now.toISOString(), lastSyncStatus: 'success',
  perfConnected: true, perfStatus: 'active', perfLastSyncAt: now.toISOString(),
  stages: { orders: { ok: true } },
};
assert.equal(checkSync(good, now).sellerOk, true);
assert.equal(checkSync(good, now).perfOk, true);
assert.equal(checkSync({ ...good, lastSyncAt: null }, now).sellerOk, false);
assert.equal(checkSync({ ...good, lastSyncStatus: 'partial' }, now).sellerOk, false);
assert.equal(checkSync({ ...good, lastSyncStatus: 'error' }, now).sellerOk, false);
assert.equal(checkSync({ ...good, stages: { perfSkuStats: { ok: true } } }, now).sellerOk, false);
assert.equal(checkSync({ ...good, stages: { stocks: { ok: true, warnings: ['no rows'] } } }, now).sellerOk, false);
assert.equal(checkSync({ ...good, perfLastSyncAt: null }, now).perfOk, false);
assert.equal(checkSync({ ...good, perfStatus: null }, now).perfOk, false);
assert.equal(checkSync({ ...good, perfLastSyncAt: '2026-11-29T21:00:59Z' }, now).perfOk, false);
assert.equal(isStale('2026-11-29T21:01:00Z', now), false);
assert.equal(ageHours('invalid', now), null);
assert.equal(ageHours('2027-01-01T00:00:00Z', now), null);

// A day with any non-RUB or unspecified currency cannot be counted as valid
// even if it also has RUB rows. Never let those dates leak into ad coverage.
const reports = dailyReports(november, [
  { kind: 'accruals', day: '2026-11-01' },
  { kind: 'invalidCurrency', day: '2026-11-01' },
  { kind: 'invalidCurrency', day: '2026-11-02' },
  { kind: 'accruals', day: '2026-11-03' },
  { kind: 'expense', day: '2026-11-04' },
  { kind: 'otherAds', day: '2026-11-04' },
  { kind: 'otherAds', day: '2026-11-05' },
]);
assert.deepEqual(reports.invalidCurrency, ['2026-11-01', '2026-11-02']);
assert.equal(reports.accruals.days, 1);
assert.equal(reports.accruals.latest, '2026-11-03');
assert.equal(reports.expense.days, 1);
assert.equal(reports.ads.days, 2);

// Coverage follows the previous whole Moscow month, independently of the 30-day window.
assert.deepEqual(previousHealthMonth(now), november);
assert.equal(previousHealthMonth(new Date('2026-11-30T20:59:59Z')).fromDate, '2026-10-01');
assert.equal(previousHealthMonth(new Date('2026-12-31T21:00:00Z')).fromDate, '2026-12-01');
const february = previousHealthMonth(new Date('2024-02-29T21:00:00Z'));
const month = {
  count: 12, intact: true, checkedAt: now.valueOf(), refreshFailed: false,
  report: { documents: 2, from: november.fromDate, to: '2026-11-30', balance: { payments: [] } },
};
const fullMonth = realizationCoverage(november, month, false);
assert.equal(fullMonth.paired.days, 30);
assert.equal(fullMonth.balance.days, 30);
assert.equal(fullMonth.documents, 2);
assert.equal(fullMonth.checkedAt, now.toISOString());
assert.equal(fullMonth.complete, true);
assert.equal('report' in fullMonth, false);
const partialMonth = realizationCoverage(november, {
  ...month, report: { ...month.report, to: '2026-11-15' },
}, false);
assert.deepEqual(partialMonth.paired.gaps, [{ from: '2026-11-16', to: '2026-11-30' }]);
assert.deepEqual(partialMonth.balance.gaps, partialMonth.paired.gaps);
assert.equal(partialMonth.complete, false);
const noBalance = realizationCoverage(november, {
  ...month, report: { ...month.report, balance: null },
}, false);
assert.equal(noBalance.paired.days, 30);
assert.equal(noBalance.balance.days, 0);
assert.equal(noBalance.complete, false);
const missing = realizationCoverage(february, {
  count: 0, intact: false, checkedAt: null, refreshFailed: false, report: null,
}, false);
assert.equal(missing.invalid, false);
assert.deepEqual(missing.paired.gaps, [{ from: '2024-02-01', to: '2024-02-29' }]);
assert.equal(missing.balance.expected, 29);
assert.equal(missing.complete, false);
const damaged = realizationCoverage(november, { ...month, intact: false }, true);
assert.equal(damaged.invalid, true);
assert.equal(damaged.paired.days, 0);
assert.equal(damaged.balance.days, 0);
assert.equal(damaged.complete, false);
assert.equal(realizationCoverage(february, month, false).paired.days, 0);
assert.equal(realizationCoverage(november, month, true).complete, false);
const failed = realizationCoverage(november, { ...month, refreshFailed: true }, false);
assert.equal(failed.complete, false);
assert.equal(failed.stale, true);
assert.equal(failed.refreshFailed, true);
assert.equal(failed.checkedAt, now.toISOString());
assert.equal(failed.balance.days, 30);

// Legacy summaries can mark skipped stages as successful with zero processed.
// Job states distinguish them from legitimate empty Seller responses.
const oldStages = { orders: { ok: true, itemsProcessed: 0 }, perfCampaigns: { ok: true, itemsProcessed: 1 } };
const emptyStage = { orders: { ok: true, status: 'skipped' } };
assert.equal(checkSync({ ...good, stages: oldStages }, now).hasSellerStage, false);
assert.equal(checkSync({ ...good, stages: emptyStage }, now).sellerOk, false);
const success = { status: 'success', issue: false };
const skipped = { status: 'skipped', issue: true };
const latestJob = {
  kind: 'full', status: 'success', finishedAt: now.toISOString(),
  stages: { orders: skipped, perfCampaigns: success },
};
const jobInput = { ...good, latestJob, stages: oldStages, enabledStages: ['orders', 'perfCampaigns'] };
const onlyPerf = checkSync(jobInput, now);
assert.equal(onlyPerf.sellerOk, false);
assert.equal(onlyPerf.sellerHours, null);
assert.equal(onlyPerf.perfOk, true);
assert.equal(onlyPerf.runScope, 'selection');
assert.deepEqual(onlyPerf.warnings, []);
const allStages = checkSync({
  ...jobInput, latestJob: { ...latestJob, stages: { orders: success, perfCampaigns: success, perfPhrases: skipped } },
}, now);
assert.equal(allStages.sellerOk, true);
assert.equal(allStages.runScope, 'full');
assert.equal(allStages.latestJobAt, now.toISOString());
assert.equal(checkSync({
  ...jobInput, latestJob: { ...latestJob, status: 'partial', stages: { orders: success } },
}, now).sellerOk, false);
assert.equal(checkSync({ ...jobInput, latestJob: { ...latestJob, kind: 'perfCampaigns' } }, now).runScope, 'single');
assert.equal(checkSync({ ...jobInput, latestJob: { ...latestJob, stages: { orders: skipped } } }, now).runScope, 'none');
assert.equal(checkSync({
  ...jobInput, latestJob: { ...latestJob, stages: { orders: { status: 'success', issue: true } } },
}, now).sellerOk, false);
const account = {
  id: shop, name: 'Test', ...good, ...allStages, ...reports, accruals: fullMonth.paired, expense: fullMonth.paired,
  ads: fullMonth.paired, invalidCurrency: [], realization: fullMonth, complete: true,
  fbo: now.toISOString(), fbs: null, stockStale: false,
};
assert.equal(healthValues([account]).value, 1);
assert.equal(healthValues([account, { ...account, realization: failed }]).value, 0);
assert.equal(healthValues([{ ...account, ...onlyPerf }]).sellerHoursSinceSync, null);
assert.equal(healthValues([]).value, null);
const preUpgrade = { ...account };
Reflect.deleteProperty(preUpgrade, 'realization');
assert.equal(healthValues([preUpgrade]).value, null);

console.log('OK: Ozon warehouse totals, stock, sync scope, currency, daily and monthly report coverage.');
