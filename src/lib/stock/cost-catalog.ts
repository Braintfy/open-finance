// PURPOSE: One tenant-bound map of dated physical components, actual ledger start and prices for Ozon.
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { analyticsAccountIds } from '@/lib/marketplaces/ozon/analytics-scope';
import { moscowDateString } from '@/lib/marketplaces/ozon/sync/perf-period';
import { productKey } from '@/lib/metrics/ozon-sales';
import { activeVersion, effectiveParts, kitPrice, type PricePoint, type Part, type Recipe } from './cost-plan';
import { StockError } from './errors';

export type CatalogReader = Pick<typeof db, 'execute'>;
type ItemRow = {
  id: string; sku: string; name: string; brand: string | null; unit: string; active: boolean;
  basis: PricePoint['basis']; mixed: boolean; legacy: string | null; legacyDay: string; rev: string;
  own: string; start: string | null; avg: string; qtyPool: number;
};
type LinkRow = {
  id: string; account: string; shop: string; offer: string; sku: string | null;
  name: string; itemId: string; qty: number; unitId: string | null; rev: string; primary: boolean;
};
export type CostItem = Omit<ItemRow, 'own' | 'avg' | 'legacy' | 'legacyDay'> & {
  own: number; avg: number; prices: PricePoint[]; history: PricePoint[];
};
export type CostLink = LinkRow & { recipes: Recipe[]; ambiguous: boolean; shadowed: boolean; duplicate: boolean };
export interface CostCatalog {
  items: Map<string, CostItem>;
  links: Map<string, CostLink>;
  bySku: Map<string, CostLink>;
  starts: Map<string, string>;
}
const LIMIT = 100_000;

// A pre-versioned override is only known from its last edit. Preserve that observation
// before updating the item cache or recording its first explicit dated change.
export async function preserveLegacyPrices(tenantId: string, tx: CatalogReader, itemIds: string[]) {
  if (!itemIds.length) return;
  await tx.execute(sql`
    INSERT INTO stock_cost_versions (tenant_id, item_id, starts_on, cost_kopecks, basis)
    SELECT i.tenant_id, i.id, (i.updated_at AT TIME ZONE 'Europe/Moscow')::date, i.cost_override_kopecks, i.cost_basis
    FROM stock_items i
    WHERE i.tenant_id=${tenantId} AND i.cost_override_kopecks IS NOT NULL
      AND i.id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(itemIds)}::jsonb))
      AND NOT EXISTS (SELECT 1 FROM stock_cost_versions v WHERE v.tenant_id=i.tenant_id AND v.item_id=i.id)
    ON CONFLICT (tenant_id, item_id, starts_on) DO NOTHING
  `);
}

export async function loadCostCatalog(tenantId: string, tx: CatalogReader = db, withLedgerHistory = false): Promise<CostCatalog> {
  const accounts = analyticsAccountIds(tenantId, null);
  const today = moscowDateString(new Date());
  const [items, links, prices, parts] = await Promise.all([
    tx.execute<ItemRow>(sql`
      WITH balances AS (
        SELECT m.item_id, sum(m.qty_delta) own,
          min(m.doc_date) FILTER (WHERE m.qty_delta>0 AND d.kind IN ('opening','purchase')
            AND d.status='posted' AND d.reverses_doc_id IS NULL) AS start
        FROM stock_moves m JOIN stock_docs d ON d.tenant_id=m.tenant_id AND d.id=m.doc_id
          JOIN stock_places p ON p.tenant_id=m.tenant_id AND p.id=m.place_id AND p.code='own'
        WHERE m.tenant_id=${tenantId} AND m.doc_date <= ${today}::date AND d.status <> 'draft'
        GROUP BY m.item_id
      )
      SELECT i.id,i.sku,i.name,i.brand,i.unit,i.is_active active,i.cost_basis basis,i.cost_basis_mixed mixed,
        i.cost_override_kopecks::text legacy, (i.updated_at AT TIME ZONE 'Europe/Moscow')::date::text AS "legacyDay",
        i.updated_at::text rev, coalesce(b.own,0)::text own, b.start::text, i.avg_cost_kopecks::text avg,i.qty_pool AS "qtyPool"
      FROM stock_items i LEFT JOIN balances b ON b.item_id=i.id
      WHERE i.tenant_id=${tenantId} ORDER BY i.sku,i.id LIMIT ${LIMIT + 1}
    `),
    tx.execute<LinkRow>(sql`
      SELECT l.id,a.id account,a.name shop,l.external_id offer,l.external_sku sku,
        coalesce(nullif(u.name,''), i.name) AS name,l.item_id "itemId",l.qty_per_unit qty,
        u.id AS "unitId",l.updated_at::text rev, (l.match_source='primary') AS "primary"
      FROM stock_item_links l
        JOIN marketplace_accounts a ON a.tenant_id=l.tenant_id AND a.id=l.account_id AND l.scope_key=a.id::text
        JOIN stock_items i ON i.tenant_id=l.tenant_id AND i.id=l.item_id
        LEFT JOIN unit_products u ON u.tenant_id=l.tenant_id AND u.id=l.unit_product_id
          AND u.marketplace='ozon' AND u.marketplace_account_id=a.id
      WHERE l.tenant_id=${tenantId} AND l.channel='ozon' AND a.id IN (${accounts})
        AND (l.unit_product_id IS NULL OR (u.id IS NOT NULL AND (u.sku IS NULL OR u.sku=l.external_sku)))
      ORDER BY a.id,l.external_id,l.id LIMIT ${LIMIT+1}
    `),
    tx.execute<{ id: string; day: string; value: string | null; basis: PricePoint['basis']; rev: string }>(sql`
      SELECT item_id id, starts_on::text AS day, cost_kopecks::text value, basis, updated_at::text rev
      FROM stock_cost_versions WHERE tenant_id=${tenantId} ORDER BY starts_on DESC LIMIT ${LIMIT+1}
    `),
    tx.execute<{ id: string; day: string; itemId: string | null; qty: number; rev: string }>(sql`
      SELECT r.link_id id, r.starts_on::text AS day, p.item_id "itemId",p.qty,r.updated_at::text rev
      FROM stock_recipes r LEFT JOIN stock_recipe_parts p ON p.tenant_id=r.tenant_id AND p.recipe_id=r.id
      WHERE r.tenant_id=${tenantId} ORDER BY r.starts_on DESC,r.id,p.item_id LIMIT ${LIMIT+1}
    `),
  ]);
  if ([items, links, prices, parts].some((rows) => rows.length > LIMIT)) {
    throw new StockError('wrong_status', 'Слишком много версий склада. Запросите разбор истории перед расчётом.');
  }
  const result: CostCatalog = { items: new Map(), links: new Map(), bySku: new Map(), starts: new Map() };
  for (const { own, avg, legacy, legacyDay, ...row } of items) {
    if (row.start) result.starts.set(row.id, row.start);
    result.items.set(row.id, {
      ...row, own: Number(own), avg: Number(avg),
      prices: legacy === null ? [] : [{ day: legacyDay, kopecks: Number(legacy), basis: row.basis }],
      history: [],
    });
  }
  const explicit = new Set<string>();
  for (const row of prices) {
    const item = result.items.get(row.id);
    if (!item) continue;
    if (!explicit.has(row.id)) { item.prices.length = 0; explicit.add(row.id); }
    if (row.rev > item.rev) item.rev = row.rev;
    item.prices.push({ day: row.day, kopecks: row.value == null ? null : Number(row.value), basis: row.basis });
  }
  const groups = new Map<string, CostLink[]>();
  for (const row of links) {
    const link: CostLink = { ...row, recipes: [], ambiguous: !row.sku, shadowed: false, duplicate: false };
    result.links.set(row.id, link);
    if (!row.sku) continue;
    const key = productKey(row.account, row.sku);
    const group = groups.get(key) ?? [];
    group.push(link);
    groups.set(key, group);
  }
  for (const [key, group] of groups) {
    const chosen = group.filter((l) => l.primary);
    const active = group.length === 1 ? group[0] : chosen.length === 1 ? chosen[0] : undefined;
    for (const l of group) {
      l.duplicate = group.length > 1;
      l.ambiguous = !active;
      l.shadowed = !!active && l !== active;
    }
    result.bySku.set(key, active ?? group[0]);
  }
  for (const row of parts) {
    const link = result.links.get(row.id);
    if (!link) continue;
    if (row.rev > link.rev) link.rev = row.rev;
    if (link.recipes.at(-1)?.day !== row.day) link.recipes.push({ day: row.day, parts: [] });
    if (row.itemId) link.recipes.at(-1)!.parts.push({ itemId: row.itemId, qty: row.qty });
  }
  if (withLedgerHistory && result.items.size) await loadLedgerPrices(result, tenantId, tx);
  return result;
}

// Daily pooled cost is an estimate only. A posted FBS document always has priority for actual COGS.
async function loadLedgerPrices(catalog: CostCatalog, tenantId: string, tx: CatalogReader) {
  const rows = await tx.execute<{ id: string; day: string; cost: string; basis: PricePoint['basis'] | null }>(sql`
    WITH history AS (
      SELECT m.item_id,m.doc_date,m.seq,m.basis_at_move AS basis,
        sum(m.qty_delta) OVER w AS q,sum(m.value_delta_kopecks) OVER w AS v
      FROM stock_moves m JOIN stock_docs d ON d.tenant_id=m.tenant_id AND d.id=m.doc_id
      WHERE m.tenant_id=${tenantId} AND d.status='posted' AND d.reverses_doc_id IS NULL
      WINDOW w AS (PARTITION BY m.item_id ORDER BY m.doc_date,m.seq ROWS UNBOUNDED PRECEDING)
    )
    SELECT DISTINCT ON (doc_date,item_id) item_id id,doc_date::text AS day,basis,round(v/q)::text cost
    FROM history WHERE q>0 AND v>=0 ORDER BY doc_date DESC,item_id,seq DESC LIMIT ${LIMIT+1}
  `);
  if (rows.length > LIMIT) throw new StockError('wrong_status', 'История средней стоимости слишком велика для сводного расчёта.');
  for (const row of rows) {
    const item = catalog.items.get(row.id);
    item?.history.push({ day: row.day, kopecks: Number(row.cost), basis: row.basis ?? item.basis, estimated: true });
  }
}

export function itemPrice(item: CostItem | undefined, day: string): PricePoint | null {
  if (!item) return null;
  const price = activeVersion(item.prices, day);
  if (price?.kopecks != null) return price;
  if (day === moscowDateString(new Date()) && (item.qtyPool > 0 || (item.start && item.start <= day))) {
    return { day, kopecks: item.avg, basis: item.mixed ? 'mixed' : item.basis, estimated: true };
  }
  return activeVersion(item.history, day) ?? null;
}

export function linkParts(link: CostLink | undefined, day: string): Part[] {
  if (!link || link.ambiguous || link.shadowed) return [];
  return effectiveParts(link.recipes, day, { itemId: link.itemId, qty: link.qty });
}

export function priceForParts(catalog: CostCatalog, parts: Part[], day: string) {
  const prices = new Map<string, number | null>();
  const bases = new Set<PricePoint['basis']>();
  let estimated = false;
  for (const part of parts) {
    const price = itemPrice(catalog.items.get(part.itemId), day);
    if (!price) continue;
    prices.set(part.itemId, price.kopecks);
    bases.add(price.basis);
    if (price.estimated) estimated = true;
  }
  const mixed = bases.size > 1 || bases.has('mixed');
  return { kopecks: mixed ? null : kitPrice(parts, prices), mixed, estimated, basis: [...bases][0] };
}
