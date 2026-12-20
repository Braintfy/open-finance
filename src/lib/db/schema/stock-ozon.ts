// PURPOSE: Dated warehouse prices and kit recipes, Ozon physical receipt evidence and permanent posting links.
import { sql } from 'drizzle-orm';
import { bigint, date, index, integer, pgTable, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import { tenants } from './tenants';
import { users } from './users';
import { marketplaceAccounts } from './marketplaces';
import { stockItemLinks, stockItems, type StockCostBasis } from './stock';
import { stockDocs } from './stock-ledger';

const tenant = () => uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' });
const shop = () => uuid('account_id').notNull().references(() => marketplaceAccounts.id, { onDelete: 'cascade' });
const author = () => uuid('user_id').references(() => users.id, { onDelete: 'set null' });
const updated = () => timestamp('updated_at', { withTimezone: true }).defaultNow().notNull();

// An explicit null ends a manual price and resumes valuation by the stock ledger.
export const stockCostVersions = pgTable('stock_cost_versions', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: tenant(),
  userId: author(),
  itemId: uuid('item_id').notNull().references(() => stockItems.id),
  startsOn: date('starts_on').notNull(),
  costKopecks: bigint('cost_kopecks', { mode: 'number' }),
  basis: varchar('basis', { length: 5 }).$type<StockCostBasis>().notNull(),
  updatedAt: updated(),
}, (t) => [uniqueIndex('stock_cost_versions_date').on(t.tenantId, t.itemId, t.startsOn)]);

// A recipe belongs to a shop offer. Parts are physical inventory units, never nested recipes.
export const stockRecipes = pgTable('stock_recipes', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: tenant(),
  userId: author(),
  linkId: uuid('link_id').notNull().references(() => stockItemLinks.id),
  startsOn: date('starts_on').notNull(),
  updatedAt: updated(),
}, (t) => [uniqueIndex('stock_recipes_date').on(t.tenantId, t.linkId, t.startsOn)]);

export const stockRecipeParts = pgTable('stock_recipe_parts', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: tenant(),
  recipeId: uuid('recipe_id').notNull().references(() => stockRecipes.id, { onDelete: 'cascade' }),
  itemId: uuid('item_id').notNull().references(() => stockItems.id),
  qty: integer('qty').notNull(),
}, (t) => [
  uniqueIndex('stock_recipe_parts_key').on(t.tenantId, t.recipeId, t.itemId),
  index('stock_recipe_parts_item').on(t.tenantId, t.itemId),
]);

// One minimal snapshot per FBS return. No customer, address, tracking or other raw data.
export const stockOzonReceipts = pgTable('stock_ozon_receipts', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: tenant(),
  accountId: shop(),
  returnId: varchar('return_id', { length: 32 }).notNull(),
  posting: varchar('posting', { length: 100 }).notNull(),
  sku: varchar('sku', { length: 64 }).notNull(),
  qty: integer('qty').notNull(),
  type: varchar('type', { length: 64 }).notNull(),
  status: varchar('status', { length: 96 }).notNull(),
  changedAt: timestamp('changed_at', { withTimezone: true }).notNull(),
  updatedAt: updated(),
}, (t) => [
  uniqueIndex('stock_ozon_receipts_event').on(t.tenantId, t.accountId, t.returnId),
  index('stock_ozon_receipts_day').on(t.tenantId, t.accountId, t.changedAt),
  index('stock_ozon_receipts_posting').on(t.tenantId, t.accountId, t.posting, t.sku),
]);

// Only successful postings. A seller-side reprice/reissued accrual cannot duplicate a physical sale.
// Empty return_id identifies the original sale. Receipt IDs distinguish partial returns.
export const stockOzonPostings = pgTable('stock_ozon_postings', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: tenant(),
  // Preserve the identity of every immutable sale and prevent re-import under a fresh shop UUID.
  accountId: uuid('account_id').notNull().references(() => marketplaceAccounts.id),
  posting: varchar('posting', { length: 100 }).notNull(),
  sku: varchar('sku', { length: 64 }).notNull(),
  qty: integer('qty').notNull(),
  returnId: varchar('return_id', { length: 32 }).notNull().default(''),
  docId: uuid('doc_id').notNull().references(() => stockDocs.id),
  day: date('day').notNull(),
}, (t) => [
  uniqueIndex('stock_ozon_postings_event').on(t.tenantId, t.accountId, t.posting, t.sku, t.returnId),
  uniqueIndex('stock_ozon_postings_return').on(t.tenantId, t.accountId, t.returnId).where(sql`"return_id" <> ''`),
  uniqueIndex('stock_ozon_postings_doc').on(t.tenantId, t.docId),
  index('stock_ozon_postings_day').on(t.tenantId, t.accountId, t.day),
]);

// One checkpoint per active shop. Only advance after *all* pages of a closed interval.
export const stockOzonChecks = pgTable('stock_ozon_checks', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: tenant(),
  accountId: shop(),
  receiptsFrom: date('receipts_from'),
  receiptsThrough: date('receipts_through'),
  updatedAt: updated(),
}, (t) => [uniqueIndex('stock_ozon_checks_shop').on(t.tenantId, t.accountId)]);
