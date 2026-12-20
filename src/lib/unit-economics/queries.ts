// PURPOSE: Tenant-scoped запросы к таблицам юнит-экономики (продукты,
// расчёты, импорты). Все запросы обязательно с tenant_id фильтром.

import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { db, type DB } from '@/lib/db/client';
import {
  unitProducts,
  unitCalculations,
  unitImports,
  type UnitMarketplace,
  type UnitProduct,
  type NewUnitProduct,
  type UnitCalculation,
  type NewUnitCalculation,
  type NewUnitImport,
} from '@/lib/db/schema/unit-economics';

export type ListProductsArgs = {
  accountId?: string | null;
  tenantId: string;
  marketplace?: UnitMarketplace;
  query?: string;
  limit?: number;
  offset?: number;
};

export async function listUnitProducts(args: ListProductsArgs): Promise<UnitProduct[]> {
  const conds = [eq(unitProducts.tenantId, args.tenantId)];
  if (args.marketplace) conds.push(eq(unitProducts.marketplace, args.marketplace));
  if (args.accountId) conds.push(eq(unitProducts.marketplaceAccountId, args.accountId));
  if (args.query) conds.push(sql`(
    strpos(lower(coalesce(${unitProducts.article}, '')), lower(${args.query})) > 0
    OR strpos(lower(${unitProducts.name}), lower(${args.query})) > 0
    OR strpos(lower(coalesce(${unitProducts.sku}, '')), lower(${args.query})) > 0
    OR strpos(lower(coalesce(${unitProducts.metadata}->>'ozonSku', '')), lower(${args.query})) > 0
  )`);
  return db
    .select()
    .from(unitProducts)
    .where(and(...conds))
    .orderBy(desc(unitProducts.updatedAt), unitProducts.id)
    .limit(args.limit ?? 200)
    .offset(args.offset ?? 0);
}

// Import has no account identity. An article alone must never update a linked product.
// Keep the guards in the SQL statement so a concurrent Seller sync/writeback cannot defeat them.
async function saveUnlinked(dbOrTx: Pick<DB, 'insert'>, input: NewUnitProduct, fromFile: boolean) {
  if (input.marketplaceAccountId) throw new Error('Expected an unlinked product');
  const now = new Date();
  const hasCost = input.costKopecks !== undefined;
  const fillCost = and(eq(unitProducts.costSource, 'manual'), eq(unitProducts.costKopecks, 0));
  const values = { ...input, costUpdatedAt: hasCost ? now : undefined };
  if (!input.article?.trim()) {
    if (fromFile) throw new Error('Import requires an article');
    const [row] = await dbOrTx.insert(unitProducts).values(values).returning();
    return row;
  }
  const [row] = await dbOrTx
    .insert(unitProducts)
    .values(values)
    .onConflictDoUpdate({
      target: [unitProducts.tenantId, unitProducts.marketplace, unitProducts.article],
      setWhere: and(
        eq(unitProducts.tenantId, input.tenantId),
        isNull(unitProducts.marketplaceAccountId),
        hasCost && !fromFile ? eq(unitProducts.costSource, 'manual') : undefined,
      ),
      set: {
        sku: input.sku ?? undefined,
        barcode: input.barcode ?? undefined,
        name: input.name || undefined,
        status: input.status ?? undefined,
        visibility: input.visibility ?? undefined,
        stockMarketplace: input.stockMarketplace,
        stockOwn: input.stockOwn,
        priceKopecks: input.priceKopecks,
        volumeL: input.volumeL,
        metadata: input.metadata
          ? sql`${unitProducts.metadata} || ${JSON.stringify(input.metadata)}::jsonb` : undefined,
        costKopecks: fromFile && hasCost
          ? sql`CASE WHEN ${fillCost} THEN excluded.cost_kopecks ELSE ${unitProducts.costKopecks} END`
          : input.costKopecks,
        costUpdatedAt: fromFile && hasCost
          ? sql`CASE WHEN ${fillCost} THEN excluded.cost_updated_at ELSE ${unitProducts.costUpdatedAt} END`
          : values.costUpdatedAt,
        updatedAt: now,
      },
    })
    .returning();
  return row ?? null;
}

export async function upsertUnitProduct(input: NewUnitProduct): Promise<UnitProduct | null> {
  if (!input.marketplaceAccountId) return saveUnlinked(db, input, false);
  if (!input.article || input.costKopecks === undefined) return null;
  const now = new Date();
  const [row] = await db.update(unitProducts)
    .set({ costKopecks: input.costKopecks, costUpdatedAt: now, updatedAt: now })
    .where(and(
      eq(unitProducts.tenantId, input.tenantId),
      eq(unitProducts.marketplaceAccountId, input.marketplaceAccountId),
      eq(unitProducts.marketplace, input.marketplace),
      eq(unitProducts.article, input.article),
      eq(unitProducts.costSource, 'manual'),
    )).returning();
  return row ?? null;
}

export async function bulkUpsertUnitProducts(rows: Array<NewUnitProduct & { article: string }>) {
  return db.transaction(async tx => {
    let inserted = 0;
    for (const row of rows) {
      if (await saveUnlinked(tx, row, true)) inserted += 1;
    }
    return { inserted, skippedLinked: rows.length - inserted };
  });
}

export async function deleteUnitProduct(args: {
  tenantId: string;
  id: string;
}): Promise<void> {
  await db
    .delete(unitProducts)
    .where(and(eq(unitProducts.tenantId, args.tenantId), eq(unitProducts.id, args.id)));
}

export type ListCalculationsArgs = {
  tenantId: string;
  marketplace?: UnitMarketplace;
  limit?: number;
};

export async function listUnitCalculations(
  args: ListCalculationsArgs,
): Promise<UnitCalculation[]> {
  const conds = [eq(unitCalculations.tenantId, args.tenantId)];
  if (args.marketplace) conds.push(eq(unitCalculations.marketplace, args.marketplace));
  return db
    .select()
    .from(unitCalculations)
    .where(and(...conds))
    .orderBy(desc(unitCalculations.updatedAt))
    .limit(args.limit ?? 100);
}

export async function saveUnitCalculation(
  input: NewUnitCalculation,
): Promise<UnitCalculation | null> {
  return db.transaction(async tx => {
    if (input.productId != null) {
      // The FK checks only the ID. Keep the matching tenant and marketplace stable until insert.
      const [product] = await tx.select({ id: unitProducts.id }).from(unitProducts)
        .where(and(
          eq(unitProducts.tenantId, input.tenantId),
          eq(unitProducts.marketplace, input.marketplace),
          eq(unitProducts.id, input.productId),
        ))
        .limit(1)
        .for('share');
      if (!product) return null;
    }
    const [row] = await tx.insert(unitCalculations).values(input).returning();
    return row;
  });
}

export async function deleteUnitCalculation(args: {
  tenantId: string;
  id: string;
}): Promise<void> {
  await db
    .delete(unitCalculations)
    .where(and(eq(unitCalculations.tenantId, args.tenantId), eq(unitCalculations.id, args.id)));
}

export async function recordUnitImport(input: NewUnitImport) {
  const [row] = await db.insert(unitImports).values(input).returning();
  return row;
}

export async function listUnitImports(tenantId: string, limit = 20) {
  return db
    .select()
    .from(unitImports)
    .where(eq(unitImports.tenantId, tenantId))
    .orderBy(desc(unitImports.createdAt))
    .limit(limit);
}
