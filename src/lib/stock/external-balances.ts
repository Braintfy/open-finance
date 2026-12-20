// PURPOSE: Expand a shop's FBO snapshot into components. Keep FBS for comparison only.
import { sql } from 'drizzle-orm';
import { analyticsAccountIds } from '@/lib/marketplaces/ozon/analytics-scope';
import { moscowDateString } from '@/lib/marketplaces/ozon/sync/perf-period';
import { productKey } from '@/lib/metrics/ozon-sales';
import { linkParts, loadCostCatalog, type CatalogReader, type CostCatalog } from './cost-catalog';
import type { ExternalBalanceRow, UnmatchedChannelRow } from './queries';

export async function readOzonBalances(tenantId: string, tx: CatalogReader, existing?: CostCatalog) {
  const catalog = existing ?? await loadCostCatalog(tenantId, tx);
  const rows = await tx.execute<{ account: string; sku: string; offer: string | null; source: string; qty: number; promised: number }>(sql`
    SELECT ws.account_id AS account,ws.sku,max(ws.offer_id) AS offer,ws.source,
      sum(ws.free_to_sell_amount::bigint+ws.reserved_amount) AS qty,sum(ws.promised_amount) AS promised
    FROM ozon_warehouse_stocks ws
    WHERE ws.tenant_id=${tenantId} AND ws.account_id IN (${analyticsAccountIds(tenantId, null)}) AND ws.source IN ('FBO','FBS')
    GROUP BY ws.account_id,ws.sku,ws.source
  `);
  const today = moscowDateString(new Date());
  const totals = new Map<string, ExternalBalanceRow>();
  const missing = new Map<string, UnmatchedChannelRow>();
  for (const r of rows) {
    const key = productKey(r.account, r.sku);
    const link = catalog.bySku.get(key);
    const parts = linkParts(link, today);
    if (!parts.length) {
      if (!missing.has(key)) missing.set(key, {
        channel: 'ozon', accountId: r.account, externalId: r.offer || r.sku,
        externalSku: r.sku, name: link?.name ?? null, qty: 0,
      });
      if (r.source === 'FBO') missing.get(key)!.qty += Number(r.qty);
      continue;
    }
    for (const { itemId, qty } of parts) {
      const id = r.source + ':' + itemId;
      const entry = totals.get(id) ?? { itemId, source: r.source, qty: 0, promisedQty: 0 };
      entry.qty += Number(r.qty) * qty;
      entry.promisedQty += Number(r.promised) * qty;
      totals.set(id, entry);
    }
  }
  return { balances: [...totals.values()], unmatched: [...missing.values()].sort((a, b) => b.qty - a.qty) };
}
