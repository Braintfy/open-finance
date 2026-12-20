// PURPOSE: Offline-testable SQL for warehouse account scope and Ozon posting aggregation.

import { inArray, sql } from 'drizzle-orm';
import { ozonOrders } from '@/lib/db/schema/marketplaces';
import type { StockSource, StockSourceFilter } from './cluster-agg';
import type { OzonQueryPeriod } from './query-period';
import { postingWindow } from './stock-analytics';

export { analyticsAccountPredicate as stockAccountPredicate } from './analytics-scope';

export type ShipmentSummary = {
  account_id: string;
  source: StockSource;
  warehouse_name: string | null;
  orders: number;
  units: string;
  kopecks: string;
  invalid: number;
};

export function postingRowsSql(
  tenantId: string, ids: string[], source: StockSourceFilter, period: OzonQueryPeriod,
) {
  const { from, to } = postingWindow(period);
  // Count one posting even when it has multiple products. Count a real zero
  // separately from a missing price. FBO may supply only a cancellation status.
  return sql`
    WITH lines AS (
      SELECT o.id, o.account_id, upper(o.scheme) AS source,
        coalesce(nullif(btrim(o.raw->'analytics_data'->>'warehouse_name'), ''),
                 nullif(btrim(o.raw->'delivery_method'->>'warehouse'), ''),
                 nullif(btrim(o.raw->>'warehouseName'), '')) AS warehouse_name,
        (o.cancelled_at IS NULL AND o.returned_at IS NULL
          AND lower(o.status) NOT LIKE '%cancel%' AND lower(o.status) NOT LIKE '%return%') AS active,
        CASE WHEN it->>'quantity' ~ '^[0-9]{1,10}$' THEN (it->>'quantity')::bigint END AS qty,
        CASE WHEN it->>'price' ~ '^[0-9]{1,15}([.][0-9]+)?$'
          THEN round((it->>'price')::numeric * 100) END AS unit_kopecks
      FROM ${ozonOrders} o
      LEFT JOIN LATERAL jsonb_array_elements(o.items) AS it ON TRUE
      WHERE o.tenant_id = ${tenantId} AND ${inArray(sql`o.account_id`, ids)}
        ${source === 'all' ? sql`` : sql`AND lower(o.scheme) = ${source.toLowerCase()}`}
        AND o.order_created_at >= ${from}::timestamp AND o.order_created_at < ${to}::timestamp
    )
    SELECT account_id, source, warehouse_name,
      count(DISTINCT id) FILTER (WHERE active)::int AS orders,
      coalesce(sum(qty) FILTER (WHERE active), 0) AS units,
      coalesce(sum(unit_kopecks * qty) FILTER (WHERE active), 0) AS kopecks,
      count(*) FILTER (WHERE active AND (qty IS NULL OR unit_kopecks IS NULL))::int AS invalid
    FROM lines GROUP BY account_id, source, warehouse_name
  `;
}
