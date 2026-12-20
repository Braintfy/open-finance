// PURPOSE: Server binding values use the same filters, dates and units as Ozon blocks.

import { isStockSourceFilter } from '@/lib/marketplaces/ozon/cluster-agg';
import { loadOzonClusterStocks, loadOzonStockByType } from '@/lib/marketplaces/ozon/cluster-stocks-query';
import { publishWarehouseTotals } from '@/lib/marketplaces/ozon/stock-analytics';
import type { OzonQueryPeriod } from '@/lib/marketplaces/ozon/query-period';

export type OzonClusterStocksTotals = ReturnType<typeof publishWarehouseTotals>;

export async function getOzonClusterStocksTotals(
  tenantId: string,
  accountId: string | null,
  source?: unknown,
  period?: OzonQueryPeriod | null,
  groupBy?: unknown,
): Promise<OzonClusterStocksTotals> {
  const data = await loadOzonClusterStocks({
    tenantId, accountId, period,
    source: typeof source === 'string' && isStockSourceFilter(source) ? source : 'all',
    groupBy: groupBy === 'warehouse' ? 'warehouse' : 'cluster',
  });
  return publishWarehouseTotals(data);
}

export async function getOzonStockByTypeTotals(tenantId: string, accountId: string | null) {
  const { totalStock, rows } = await loadOzonStockByType(tenantId, accountId);
  return { totalStock, rowsCount: totalStock === null ? null : rows.length };
}
