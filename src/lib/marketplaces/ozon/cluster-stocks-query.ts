// PURPOSE: Scoped Ozon warehouse snapshots, active postings and stock by product type.
// Posting amounts use the price in ozon_orders.items at order creation, not accruals.

import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import {
  marketplaceAccounts, ozonClusters, ozonSyncJobs, ozonWarehouseStocks,
} from '@/lib/db/schema/marketplaces';
import { unitProducts } from '@/lib/db/schema/unit-economics';
import {
  attachWarehousesToClusters, buildClusterRows, foldWarehouseOrdersToClusters, FBS_ROW_KEY,
  normalizeWarehouseName, resolveOrdersToWarehouses,
  type ClusterAggRow, type ClusterRef, type ClusterStockAgg,
  type StockSource, type StockSourceFilter, type WarehouseOrdersBucket,
  type WarehousePostings, type WarehouseSortKey, type WarehouseStockAgg,
} from './cluster-agg';
import { parseOzonPeriodFromRequest, validSalesRequest, type OzonQueryPeriod } from './query-period';
import { postingRowsSql, stockAccountPredicate, type ShipmentSummary } from './cluster-stocks-sql';
import { aggregateStockByType, type Store } from './stock-analytics';

export type OzonClusterStocksGroupBy = 'cluster' | 'warehouse';
export type { StockSourceFilter };

export type OzonClusterStocksTotals = {
  freeStock: number;
  promisedStock: number;
  reservedStock: number;
  totalStock: number;
  skuCount: number;
  ordersInPeriod: number;
  unitsInPeriod: number;
  orderValueKopecks: number;
  /** Backwards-compatible ruble alias for legacy consumers. */
  revenueInPeriod: number;
};

export type OzonClusterStocksMeta = {
  warehouseStocksCount: number;
  clustersCount: number;
  storesWithStock: number;
  storesWithOrders: number;
  invalidLines: number;
  firstWarehouseStocksFetchAt: string | null;
  lastWarehouseStocksFetchAt: string | null;
  unresolved: {
    unknownWarehouseOrders: number;
    unknownWarehouseRevenue: number;
    noWarehouseOrders: number;
    noWarehouseRevenue: number;
    warehouses: string[];
  };
  warehouses: {
    total: number;
    withStock: number;
    withOrders: number;
    soldOutWithOrders: number;
  } | null;
  bySource: { fbo: number; fbs: number };
  source: StockSourceFilter;
};

export type OzonClusterStocksPayload = {
  stores: Store[];
  rows: ClusterAggRow[];
  totals: OzonClusterStocksTotals;
  meta: OzonClusterStocksMeta;
  groupBy: OzonClusterStocksGroupBy;
};

function toRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return (result as { rows?: T[] })?.rows ?? [];
}

async function storesForStock(tenantId: string, accountId: string | null) {
  const accounts = await db.select({
    id: marketplaceAccounts.id, name: marketplaceAccounts.name, status: marketplaceAccounts.status,
  }).from(marketplaceAccounts).where(stockAccountPredicate(tenantId, accountId))
    .orderBy(marketplaceAccounts.name, marketplaceAccounts.id);
  return accounts.map((s, i) => ({ ...s, name: s.name.trim() || `Магазин ${i + 1}` }));
}

export async function loadOzonStockByType(tenantId: string, accountId: string | null) {
  const stores = await storesForStock(tenantId, accountId);
  const ids = stores.map((s) => s.id);
  // metadata.syncedAt changes on price edits too. Only a completed stocks stage
  // can date the catalog snapshot, and stale or missing stages remain visible.
  const [products, stages] = await Promise.all([
    db.select({
      stockByType: sql<unknown>`${unitProducts.metadata}->'stockByType'`,
    }).from(unitProducts).where(and(
      eq(unitProducts.tenantId, tenantId), eq(unitProducts.marketplace, 'ozon'),
      inArray(unitProducts.marketplaceAccountId, ids),
    )),
    db.select({
      id: ozonSyncJobs.accountId,
      finished: sql<string | null>`max(${ozonSyncJobs.stages}->'stocks'->>'finishedAt')`,
    }).from(ozonSyncJobs).where(and(
      eq(ozonSyncJobs.tenantId, tenantId), inArray(ozonSyncJobs.accountId, ids),
      sql`${ozonSyncJobs.stages}->'stocks'->>'status' = 'success'`,
    )).groupBy(ozonSyncJobs.accountId),
  ]);
  const dates = stages.map((s) => s.finished).filter((s): s is string =>
    Boolean(s && Number.isFinite(Date.parse(s)))).sort();
  return {
    stores, ...aggregateStockByType(products),
    oldestSync: dates[0] ?? null, latestSync: dates.at(-1) ?? null,
    storesWithoutSync: stores.length - dates.length,
  };
}

type StockAgg = {
  account_id: string | null;
  source: StockSource;
  cluster_id: string | null;
  cluster_name: string | null;
  cluster_type: string | null;
  warehouse_name: string | null;
  free: string;
  reserved: string;
  promised: string;
  sku_count: number;
};

export async function loadOzonClusterStocks(args: {
  tenantId: string;
  accountId: string | null;
  period?: OzonQueryPeriod | null;
  /** Legacy ISO window from the offline diagnostics script. */
  fromIso?: string | null;
  toIso?: string | null;
  groupBy?: OzonClusterStocksGroupBy;
  warehouseLimit?: number;
  warehouseSort?: WarehouseSortKey;
  warehouseSortDir?: 'asc' | 'desc';
  source?: StockSourceFilter;
}): Promise<OzonClusterStocksPayload> {
  const { tenantId, accountId, groupBy = 'cluster', source = 'all' } = args;
  const period = args.period ?? parseOzonPeriodFromRequest(null, null, args.fromIso ?? null, args.toIso ?? null);
  if ((args.fromIso || args.toIso || period) && !validSalesRequest(period, accountId)) {
    throw new Error('Invalid posting period');
  }
  const stores = await storesForStock(tenantId, accountId);
  const ids = stores.map((s) => s.id);
  const stockScope = sql`ws.tenant_id = ${tenantId} AND ${inArray(sql`ws.account_id`, ids)}`;
  const matches = source === 'all' ? sql`TRUE` : sql`ws.source = ${source}`;
  type Diagnostics = {
    rows_count: number;
    sku_count: number;
    store_count: number;
    first_fetch: string | null;
    last_fetch: string | null;
    fbo: number;
    fbs: number;
  };
  const [diagResult, stockResult, clusters, postings] = await Promise.all([
    db.execute<Diagnostics>(sql`
      SELECT count(*) FILTER (WHERE ${matches})::int AS rows_count,
        count(DISTINCT (ws.account_id, ws.sku)) FILTER (WHERE ${matches})::int AS sku_count,
        count(DISTINCT ws.account_id) FILTER (WHERE ${matches})::int AS store_count,
        to_char(min(ws.fetched_at) FILTER (WHERE ${matches}), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS first_fetch,
        to_char(max(ws.fetched_at) FILTER (WHERE ${matches}), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_fetch,
        count(*) FILTER (WHERE ws.source = 'FBO')::int AS fbo,
        count(*) FILTER (WHERE ws.source = 'FBS')::int AS fbs
      FROM ${ozonWarehouseStocks} ws WHERE ${stockScope}
    `),
    // Distinct SKU counts cannot be added across warehouses in one cluster.
    db.execute<StockAgg>(sql`
      SELECT ws.account_id, ws.source, ws.cluster_id, ws.warehouse_name,
        max(ws.cluster_name) AS cluster_name, max(ws.cluster_type) AS cluster_type,
        sum(ws.free_to_sell_amount) AS free, sum(ws.reserved_amount) AS reserved,
        sum(ws.promised_amount) AS promised, count(DISTINCT (ws.account_id, ws.sku))::int AS sku_count
      FROM ${ozonWarehouseStocks} ws WHERE ${stockScope} AND ${matches}
      GROUP BY GROUPING SETS ((ws.source, ws.cluster_id),
        (ws.source, ws.cluster_id, ws.account_id, ws.warehouse_name))
    `),
    db.select({
      id: ozonClusters.accountId, clusterId: ozonClusters.clusterId, clusterName: ozonClusters.clusterName,
      clusterType: ozonClusters.clusterType, names: ozonClusters.warehouseNames,
    }).from(ozonClusters).where(and(eq(ozonClusters.tenantId, tenantId), inArray(ozonClusters.accountId, ids))),
    period ? db.execute<ShipmentSummary>(postingRowsSql(tenantId, ids, source, period)) : [],
  ]);

  const diag = toRows<Diagnostics>(diagResult)[0];
  const storesById = new Map(stores.map((store, i) => [store.id, {
    name: `${i + 1} · ${store.name}`,
    directory: new Map<string, ClusterRef>(),
    fallback: new Map<string, ClusterRef>(),
    postings: [] as WarehousePostings[],
  }]));
  for (const c of clusters) {
    const store = storesById.get(c.id)!;
    for (const name of c.names ?? []) {
      const key = normalizeWarehouseName(name);
      if (key) store.directory.set(key, {
        clusterId: c.clusterId, clusterName: c.clusterName, clusterType: c.clusterType,
        warehouseName: name,
      });
    }
  }

  // A seller can call their FBS warehouse exactly like another seller's or
  // like an FBO warehouse. Scope resolution before folding into cluster totals.
  const warehouseName = (name: string, source: StockSource, id: string) =>
    source === 'FBS' && stores.length > 1 ? `${name} · ${storesById.get(id)!.name}` : name;
  const stocks: ClusterStockAgg[] = [];
  const warehouses: WarehouseStockAgg[] = [];
  for (const r of toRows<StockAgg>(stockResult)) {
    const agg: ClusterStockAgg = {
      clusterId: r.cluster_id, clusterName: r.cluster_name, clusterType: r.cluster_type,
      free: Number(r.free), reserved: Number(r.reserved), promised: Number(r.promised),
      skuCount: r.sku_count, source: r.source,
    };
    if (r.account_id === null) {
      stocks.push(agg);
      continue;
    }
    const name = warehouseName(r.warehouse_name ?? '', r.source, r.account_id);
    if (groupBy === 'warehouse') warehouses.push({ ...agg, warehouseName: name });
    if (r.cluster_id && r.source === 'FBO') {
      storesById.get(r.account_id)!.fallback.set(normalizeWarehouseName(name), {
        clusterId: r.cluster_id, clusterName: r.cluster_name ?? `Кластер ${r.cluster_id}`,
        clusterType: r.cluster_type,
      });
    }
  }

  let invalidLines = 0;
  for (const p of postings) {
    if (!p.orders) continue;
    invalidLines += p.invalid;
    const value = Number(p.kopecks);
    if (!Number.isSafeInteger(value)) throw new Error('Order value exceeds safe range');
    storesById.get(p.account_id)!.postings.push({
      warehouseName: p.warehouse_name && warehouseName(p.warehouse_name, p.source, p.account_id),
      orders: p.orders, units: Number(p.units), orderValueKopecks: value, source: p.source,
    });
  }
  const buckets: WarehouseOrdersBucket[] = [];
  for (const store of storesById.values()) {
    buckets.push(...resolveOrdersToWarehouses(store.postings, store.directory, store.fallback));
  }
  const resolved = foldWarehouseOrdersToClusters(buckets);
  const clusterRows = buildClusterRows(stocks, resolved);
  const rows = groupBy === 'warehouse'
    ? attachWarehousesToClusters(clusterRows, warehouses, buckets, {
        limitPerCluster: args.warehouseLimit, sortKey: args.warehouseSort, sortDir: args.warehouseSortDir,
      })
    : clusterRows;

  let warehousesMeta: OzonClusterStocksMeta['warehouses'] = null;
  if (groupBy === 'warehouse') {
    const withStock = new Set(warehouses.map((w) => `${w.source}:${normalizeWarehouseName(w.warehouseName)}`));
    const withOrders = new Set(buckets.filter((b) => b.warehouseKey)
      .map((b) => `${b.rowKey === FBS_ROW_KEY ? 'FBS' : 'FBO'}:${b.warehouseKey}`));
    warehousesMeta = {
      total: new Set([...withStock, ...withOrders]).size,
      withStock: withStock.size, withOrders: withOrders.size,
      soldOutWithOrders: [...withOrders].filter((name) => !withStock.has(name)).length,
    };
  }

  const totals: OzonClusterStocksTotals = {
    freeStock: 0, promisedStock: 0, reservedStock: 0, totalStock: 0,
    skuCount: diag.sku_count, ordersInPeriod: 0, unitsInPeriod: 0,
    orderValueKopecks: 0, revenueInPeriod: 0,
  };
  for (const row of rows) {
    totals.freeStock += row.freeStock;
    totals.promisedStock += row.promisedStock;
    totals.reservedStock += row.reservedStock;
    totals.totalStock += row.totalStock;
    totals.ordersInPeriod += row.ordersInPeriod;
    totals.unitsInPeriod += row.unitsInPeriod;
    totals.orderValueKopecks += row.orderValueKopecks;
  }
  if (!Number.isSafeInteger(totals.orderValueKopecks)) throw new Error('Order total exceeds safe range');
  totals.revenueInPeriod = totals.orderValueKopecks / 100;
  return {
    stores, rows, totals, groupBy,
    meta: {
      warehouseStocksCount: diag.rows_count, clustersCount: clusters.length,
      firstWarehouseStocksFetchAt: diag.first_fetch, lastWarehouseStocksFetchAt: diag.last_fetch,
      storesWithStock: diag.store_count, storesWithOrders: new Set(postings.map((p) => p.account_id)).size,
      invalidLines, warehouses: warehousesMeta, bySource: { fbo: diag.fbo, fbs: diag.fbs }, source,
      unresolved: {
        unknownWarehouseOrders: resolved.unknownWarehouse.orders,
        unknownWarehouseRevenue: resolved.unknownWarehouse.revenue,
        noWarehouseOrders: resolved.noWarehouse.orders,
        noWarehouseRevenue: resolved.noWarehouse.revenue,
        warehouses: resolved.unresolvedWarehouses.slice(0, 20),
      },
    },
  };
}
