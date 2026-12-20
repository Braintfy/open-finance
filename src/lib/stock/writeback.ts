// PURPOSE: Publish complete current kit costs only to unit cards explicitly switched to inventory.
import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { unitProducts } from '@/lib/db/schema/unit-economics';
import { analyticsAccountIds } from '@/lib/marketplaces/ozon/analytics-scope';
import { moscowDateString } from '@/lib/marketplaces/ozon/sync/perf-period';
import { linkParts, loadCostCatalog, priceForParts } from './cost-catalog';
import { StockError } from './errors';
import { lockStockLedger } from './ledger-lock';
import type { StockCtx, StockDb } from './queries';

export type CostSource = 'manual' | 'inventory';
export interface WritebackResult {
  updated: number;
  unchanged: number;
  skippedNoCost: number;
  invalidated?: number;
}
export interface WritebackPreviewRow {
  unitProductId: string;
  article: string | null;
  productName: string;
  marketplace: string;
  itemId: string;
  itemSku: string;
  revision: string;
  itemName: string;
  qtyPerUnit: number;
  costSource: CostSource;
  currentCostKopecks: number;
  nextCostKopecks: number;
  deltaPct: number | null;
  noCost: boolean;
  costBasisMixed: boolean;
}

type Filter = { itemIds?: string[]; unitProductIds?: string[]; onlyInventory?: boolean };

async function loadCandidates(ctx: StockCtx, tx: StockDb, filter: Filter) {
  if (filter.itemIds?.length === 0 || filter.unitProductIds?.length === 0) return [];
  const rows = await tx.execute<{
    id: string; article: string | null; name: string; marketplace: string; cost: number;
    source: CostSource; link: string | null; item: string | null; qty: number; n: number;
  }>(sql`
    SELECT up.id,up.article,up.name,up.marketplace,up.cost_kopecks AS cost,
      up.cost_source AS source,l.id link,l.item_id item,l.qty_per_unit qty,
      count(l.id) OVER (PARTITION BY up.id)::int AS n
    FROM unit_products up LEFT JOIN stock_item_links l ON l.unit_product_id=up.id
      AND l.tenant_id=up.tenant_id AND l.channel=up.marketplace
    WHERE up.tenant_id=${ctx.tenantId}
      AND (up.marketplace<>'ozon' OR up.marketplace_account_id IN (${analyticsAccountIds(ctx.tenantId, null)}))
      AND (l.id IS NOT NULL OR up.cost_source='inventory')
      ${filter.onlyInventory ? sql`AND up.cost_source='inventory'` : sql``}
      ${filter.unitProductIds?.length ? sql`AND up.id IN (${sql.join(filter.unitProductIds.map((id) => sql`${id}::uuid`), sql`,`)})` : sql``}
    ORDER BY up.id,l.id
  `);
  if (!rows.length) return [];
  const catalog = await loadCostCatalog(ctx.tenantId, tx);
  const today = moscowDateString(new Date());
  const changed = new Set(filter.itemIds ?? []);
  const selected = new Set<string>();
  const results: WritebackPreviewRow[] = [];
  for (const row of rows) {
    if (selected.has(row.id)) continue;
    const link = row.link ? catalog.links.get(row.link) : undefined;
    const parts = row.marketplace === 'ozon' ? linkParts(link, today) : row.item ? [{ itemId: row.item, qty: row.qty }] : [];
    if (changed.size && (!row.item || (!changed.has(row.item) && !parts.some((p) => changed.has(p.itemId))))) continue;
    selected.add(row.id);
    const { kopecks, mixed, basis, estimated } = priceForParts(catalog, parts, today);
    const revision = createHash('sha256').update(JSON.stringify([
      row, parts, link?.rev, kopecks, mixed, basis, estimated,
      parts.map((p) => catalog.items.get(p.itemId)?.rev),
    ])).digest('hex');
    const noCost = row.n !== 1 || kopecks === null || kopecks <= 0 || kopecks > 2_147_483_647;
    const next = noCost ? 0 : kopecks;
    const base = catalog.items.get(row.item ?? '');
    results.push({
      revision, unitProductId: row.id, productName: row.name, article: row.article, marketplace: row.marketplace,
      itemId: row.item ?? '', itemSku: base?.sku ?? '—',
      itemName: parts.length > 1 ? parts.map((p) => `${catalog.items.get(p.itemId)?.sku ?? '?'} × ${p.qty}`).join(' + ') : base?.name ?? '',
      qtyPerUnit: parts.length === 1 ? parts[0].qty : 1, costSource: row.source,
      currentCostKopecks: row.cost, nextCostKopecks: next, costBasisMixed: mixed, noCost,
      deltaPct: row.cost > 0 && !noCost ? Math.round((next - row.cost) / row.cost * 1000) / 10 : null,
    });
  }
  return results;
}

async function publish(ctx: StockCtx, tx: StockDb, filter: Filter): Promise<WritebackResult> {
  const candidates = await loadCandidates(ctx, tx, { ...filter, onlyInventory: true });
  const changed = candidates.filter((r) => r.currentCostKopecks !== r.nextCostKopecks);
  const invalidated = changed.filter((r) => r.noCost).length;
  // A zero in unit_products is the legacy missing-price sentinel. Never leave a stale kit total there.
  for (let i = 0; i < changed.length; i += 500) {
    const values = sql.join(changed.slice(i, i + 500).map((r) => sql`(${r.unitProductId}::uuid, ${r.nextCostKopecks}::int)`), sql`, `);
    await tx.execute(sql`
      UPDATE unit_products up SET cost_kopecks=v.cost,cost_updated_at=now(),updated_at=now()
      FROM (VALUES ${values}) AS v(id,cost)
      WHERE up.id=v.id AND up.tenant_id=${ctx.tenantId} AND up.cost_source='inventory'
    `);
  }
  return {
    updated: changed.length - invalidated, invalidated,
    unchanged: candidates.filter((r) => !r.noCost && r.currentCostKopecks === r.nextCostKopecks).length,
    skippedNoCost: candidates.filter((r) => r.noCost).length,
  };
}

export async function applyCostWriteback(ctx: StockCtx, client: StockDb = db, itemIds?: string[]): Promise<WritebackResult> {
  if (client !== db) return publish(ctx, client, { itemIds });
  return db.transaction(async (tx) => {
    await lockStockLedger(ctx, tx);
    return publish(ctx, tx, { itemIds });
  });
}

export async function previewCostWriteback(ctx: StockCtx, filter: Filter = {}, client: StockDb = db) {
  const rows = await loadCandidates(ctx, client, filter);
  return {
    rows, totals: {
      count: rows.length, noCostCount: rows.filter((r) => r.noCost).length,
      alreadyInventory: rows.filter((r) => r.costSource === 'inventory').length,
    },
  };
}

type PriceReview = Pick<WritebackPreviewRow, 'unitProductId' | 'revision'>;
export async function setCostSource(ctx: StockCtx, args: {
  unitProductIds: string[]; source: CostSource; expected: PriceReview[];
}) {
  const ids = [...new Set(args.unitProductIds)].filter(Boolean);
  const empty = { updated: 0, unchanged: 0, skippedNoCost: 0 };
  if (!ids.length) return { switched: 0, writeback: empty };
  return db.transaction(async (tx) => {
    await lockStockLedger(ctx, tx);
    const locked = await tx.execute(sql`
      SELECT id FROM unit_products WHERE tenant_id=${ctx.tenantId}
        AND id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
      ORDER BY id FOR UPDATE
    `);
    if (locked.length !== ids.length) throw new StockError('not_found', 'Карточки отсутствуют в этом магазине.');
    const rows = await loadCandidates(ctx, tx, { unitProductIds: ids });
    const preview = new Map(args.expected.map((r) => [r.unitProductId, r.revision]));
    if (preview.size !== ids.length || args.expected.length !== ids.length || rows.length !== ids.length ||
        rows.some((r) => r.costSource === args.source || preview.get(r.unitProductId) !== r.revision)) {
      throw new StockError('wrong_status', 'Цены или привязки изменились. Обновите список и подтвердите выбор заново.');
    }
    if (args.source === 'inventory') {
      if (rows.length !== ids.length || rows.some((r) => r.noCost)) {
        throw new StockError('wrong_status', 'Сначала проверьте состав и введите стоимость каждого компонента.');
      }
    }
    const updated = await tx.update(unitProducts).set({ costSource: args.source, updatedAt: new Date() })
      .where(and(eq(unitProducts.tenantId, ctx.tenantId), inArray(unitProducts.id, ids)))
      .returning({ id: unitProducts.id });
    const writeback = args.source === 'inventory' ? await publish(ctx, tx, { unitProductIds: ids }) : empty;
    return { switched: updated.length, writeback };
  });
}
