// PURPOSE: CRUD канонической номенклатуры (stock_items) — то, что человек
// заводит руками. Импорт из каналов живёт в import-ozon.ts, журнал — в posting.ts,
// чтение остатков — в queries.ts.
//
// Инвариант удаления: товар, по которому ЕСТЬ движения, физически не удаляется
// (FK stock_moves.item_id ON DELETE RESTRICT — намеренно, §2.7). Вместо удаления
// — is_active=false: история себестоимости обязана пережить чистку справочника.

import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { stockItems, type StockItem } from '@/lib/db/schema/stock';
import { stockMoves } from '@/lib/db/schema/stock-ledger';
import { StockError } from './errors';
import { lockStockLedger } from './ledger-lock';
import { preserveLegacyPrices } from './cost-catalog';
import { recordStockPrice } from './cost-editor';
import { getStockSettings, todayIsoDate, type StockCtx, type StockDb } from './queries';
import { applyCostWriteback } from './writeback';

export interface StockItemInput {
  sku: string;
  name?: string;
  brand?: string | null;
  category?: string | null;
  unit?: string;
  barcode?: string | null;
  expiryControl?: boolean;
  shelfLifeDays?: number | null;
  minQty?: number;
  /** Ручной override себестоимости; null — снять override (§2.2). */
  costOverrideKopecks?: number | null;
  isActive?: boolean;
  note?: string | null;
}

function normalize(input: StockItemInput) {
  const sku = input.sku?.trim();
  if (!sku) throw new StockError('bad_request', 'Внутренний артикул обязателен');
  return {
    sku: sku.slice(0, 80),
    name: (input.name ?? '').slice(0, 500),
    brand: input.brand?.trim().slice(0, 120) || null,
    category: input.category?.trim().slice(0, 160) || null,
    unit: (input.unit?.trim() || 'шт').slice(0, 16),
    barcode: input.barcode?.trim().slice(0, 200) || null,
    expiryControl: input.expiryControl ?? true,
    shelfLifeDays:
      input.shelfLifeDays === null || input.shelfLifeDays === undefined
        ? null
        : Math.max(0, Math.trunc(input.shelfLifeDays)),
    minQty: Math.max(0, Math.trunc(input.minQty ?? 0)),
    costOverrideKopecks:
      input.costOverrideKopecks === null || input.costOverrideKopecks === undefined
        ? null
        : Math.max(0, Math.trunc(input.costOverrideKopecks)),
    isActive: input.isActive ?? true,
    note: input.note?.trim() || null,
  };
}

async function recordOverride(ctx: StockCtx, tx: StockDb, itemId: string, value: number | null) {
  const settings = await getStockSettings(ctx, tx);
  const day = todayIsoDate();
  if (settings.lockedThrough && day <= settings.lockedThrough) throw new StockError('period_locked', 'Этот период закрыт.');
  await recordStockPrice(ctx, tx, day, { itemId, kopecks: value, basis: settings.costBasis });
  await applyCostWriteback(ctx, tx, [itemId]);
}

export async function createStockItem(ctx: StockCtx, input: StockItemInput): Promise<StockItem> {
  const values = normalize(input);
  return db.transaction(async (tx) => {
    await lockStockLedger(ctx, tx);
    const [row] = await tx.insert(stockItems)
      .values({ tenantId: ctx.tenantId, userId: ctx.userId, ...values })
      .onConflictDoNothing({ target: [stockItems.tenantId, stockItems.sku] }).returning();
    if (!row) throw new StockError('wrong_status', 'Товар с таким артикулом уже есть на складе.');
    if (values.costOverrideKopecks != null) await recordOverride(ctx, tx, row.id, values.costOverrideKopecks);
    return row;
  });
}

export async function updateStockItem(ctx: StockCtx, itemId: string, input: StockItemInput): Promise<StockItem> {
  return db.transaction(async (tx) => {
    await lockStockLedger(ctx, tx);
    const scope = and(eq(stockItems.tenantId, ctx.tenantId), eq(stockItems.id, itemId));
    const [existing] = await tx.select().from(stockItems).where(scope).limit(1);
    if (!existing) throw new StockError('not_found', 'Товар не найден');
    if (existing.costOverrideKopecks != null) await preserveLegacyPrices(ctx.tenantId, tx, [itemId]);
    const values = normalize({ ...existing, ...input });
    if (values.costOverrideKopecks !== existing.costOverrideKopecks) {
      await recordOverride(ctx, tx, itemId, values.costOverrideKopecks);
    }
    const [row] = await tx.update(stockItems).set({ ...values, updatedAt: new Date() }).where(scope).returning();
    return row;
  });
}

export async function deleteStockItem(ctx: StockCtx, itemId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lockStockLedger(ctx, tx);
    const [used] = await tx
      .select({ n: sql<string>`count(*)` })
      .from(stockMoves)
      .where(and(eq(stockMoves.tenantId, ctx.tenantId), eq(stockMoves.itemId, itemId)));
    if (Number(used?.n ?? 0) > 0) {
      throw new StockError(
        'wrong_status',
        'По товару есть движения — удалить нельзя. Снимите галочку «активен»: ' +
          'история себестоимости должна пережить чистку справочника.',
      );
    }
    const pinned = await tx.execute(sql`SELECT 1 FROM stock_items i WHERE i.tenant_id=${ctx.tenantId} AND i.id=${itemId}
      AND (i.cost_override_kopecks IS NOT NULL
        OR EXISTS (SELECT 1 FROM stock_recipe_parts p WHERE p.tenant_id=i.tenant_id AND p.item_id=i.id)
        OR EXISTS (SELECT 1 FROM stock_cost_versions c WHERE c.tenant_id=i.tenant_id AND c.item_id=i.id)
        OR EXISTS (SELECT 1 FROM stock_item_links l WHERE l.tenant_id=i.tenant_id AND l.item_id=i.id)) LIMIT 1`);
    if (pinned.length) throw new StockError('wrong_status', 'У товара есть цены, привязки или комплекты. Переведите его в архив.');
    const deleted = await tx
      .delete(stockItems)
      .where(and(eq(stockItems.tenantId, ctx.tenantId), eq(stockItems.id, itemId)))
      .returning({ id: stockItems.id });
    if (deleted.length === 0) throw new StockError('not_found', 'Товар не найден');
  });
}
