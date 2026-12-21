// PURPOSE: Preserve the original and current warehouse assessment for each disputed FBS return.
import { foreignKey, index, jsonb, pgTable, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import type { OzonCaseSnapshot } from '@/lib/stock/ozon-case-plan';
import { tenants } from './tenants';
import { marketplaceAccounts } from './marketplaces';
import { stockOzonReceipts } from './stock-ozon';

// No customer details, raw orders or per-sync log. Receipt identity is immutable within the shop.
export const stockOzonCases = pgTable('stock_ozon_cases', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  accountId: uuid('account_id').notNull().references(() => marketplaceAccounts.id, { onDelete: 'cascade' }),
  returnId: varchar('return_id', { length: 32 }).notNull(),
  initial: jsonb('initial').$type<OzonCaseSnapshot>().notNull(),
  latest: jsonb('latest').$type<OzonCaseSnapshot>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  uniqueIndex('stock_ozon_cases_event').on(t.tenantId, t.accountId, t.returnId),
  index('stock_ozon_cases_updated').on(t.tenantId, t.accountId, t.updatedAt),
  foreignKey({
    name: 'stock_ozon_cases_receipt_fk',
    columns: [t.tenantId, t.accountId, t.returnId],
    foreignColumns: [stockOzonReceipts.tenantId, stockOzonReceipts.accountId, stockOzonReceipts.returnId],
  }).onDelete('cascade'),
]);
