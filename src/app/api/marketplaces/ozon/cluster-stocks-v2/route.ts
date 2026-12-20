// PURPOSE: Ozon warehouse snapshot and posting value by date of creation, Moscow time.

import { NextResponse, type NextRequest } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import {
  loadOzonClusterStocks, type OzonClusterStocksPayload,
} from '@/lib/marketplaces/ozon/cluster-stocks-query';
import {
  isWarehouseSortKey, isStockSourceFilter, DEFAULT_WAREHOUSE_LIMIT, MAX_WAREHOUSE_LIMIT,
  type ClusterAggRow, type StockSourceFilter, type WarehouseAggRow,
} from '@/lib/marketplaces/ozon/cluster-agg';
import {
  parseOzonPeriodFromRequest, validSalesRequest, type OzonQueryPeriod,
} from '@/lib/marketplaces/ozon/query-period';
import { validStockAccount } from '@/lib/marketplaces/ozon/stock-analytics';

export const runtime = 'nodejs';

export type OzonClusterStocksRow = ClusterAggRow;
export type OzonWarehouseRow = WarehouseAggRow;
export type OzonClusterStocksResponse = OzonClusterStocksPayload & {
  ok: true;
  source: StockSourceFilter;
  period: OzonQueryPeriod | null;
};

export async function GET(req: NextRequest) {
  try {
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const params = req.nextUrl.searchParams;
    const accountId = params.get('accountId');
    const fromDate = params.get('fromDate');
    const toDateExclusive = params.get('toDateExclusive');
    const hasDates = fromDate !== null || toDateExclusive !== null;
    const period = parseOzonPeriodFromRequest(fromDate, toDateExclusive,
      hasDates ? null : params.get('from'), hasDates ? null : params.get('to'));
    const requested = hasDates || params.has('from') || params.has('to');
    const source = params.get('source') ?? 'all';
    const groupBy = params.get('groupBy') ?? 'cluster';
    const warehouseSort = params.get('warehouseSort') ?? 'totalStock';
    const warehouseSortDir = params.get('warehouseSortDir') ?? 'desc';
    const warehouseLimit = Number(params.get('warehouseLimit') ?? DEFAULT_WAREHOUSE_LIMIT);
    if (!validStockAccount(accountId) || (requested && !validSalesRequest(period, accountId)) ||
        !isStockSourceFilter(source) || (groupBy !== 'cluster' && groupBy !== 'warehouse') ||
        !isWarehouseSortKey(warehouseSort) || !['asc', 'desc'].includes(warehouseSortDir) ||
        !Number.isInteger(warehouseLimit) || warehouseLimit < 1 || warehouseLimit > MAX_WAREHOUSE_LIMIT) {
      return NextResponse.json({ ok: false, error: 'Проверьте магазин, период и параметры таблицы.' }, { status: 400 });
    }
    const result = await loadOzonClusterStocks({
      tenantId: tenant.ctx.tenantId, accountId, period, groupBy, source, warehouseLimit, warehouseSort,
      warehouseSortDir: warehouseSortDir === 'asc' ? 'asc' : 'desc',
    });
    return NextResponse.json({ ok: true, source, period, ...result } satisfies OzonClusterStocksResponse);
  } catch {
    console.error('[marketplaces] GET /ozon/cluster-stocks-v2 failed');
    return NextResponse.json({ ok: false, error: 'Не удалось получить данные по складам.' }, { status: 500 });
  }
}
