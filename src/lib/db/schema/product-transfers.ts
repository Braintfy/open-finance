// PURPOSE: Per-workspace editing state and a seller-wide, durable ledger of WB publication attempts.
import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import type { Draft, Receipt } from '@/lib/product-transfer/model';
import { tenants } from './tenants';
import { users } from './users';
import { workspaces } from './workspaces';
import { marketplaceAccounts } from './marketplaces';

function scope(protectedHistory = false) {
  const onDelete = protectedHistory ? 'no action' : 'cascade';
  return {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    ozonId: uuid('ozon_id')
      .notNull()
      .references(() => marketplaceAccounts.id, { onDelete }),
    wbId: uuid('wb_id')
      .notNull()
      .references(() => marketplaceAccounts.id, { onDelete }),
    revision: integer('revision').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  };
}

export const transferDrafts = pgTable(
  'product_transfer_drafts',
  {
    ...scope(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    draft: jsonb('draft').$type<Draft>().notNull(),
  },
  (t) => [
    uniqueIndex('transfer_draft_scope').on(t.tenantId, t.userId, t.workspaceId, t.ozonId, t.wbId),
  ],
);

// A different workspace or user must never bypass the seller-wide duplicate guard.
export const productTransfers = pgTable(
  'product_transfers',
  {
    ...scope(true),
    productId: varchar('product_id', { length: 32 }).notNull(),
    vendorKey: varchar('vendor_key', { length: 256 }).notNull(),
    receipt: jsonb('receipt').$type<Receipt>().notNull(),
  },
  (t) => [
    uniqueIndex('transfer_source').on(t.tenantId, t.wbId, t.ozonId, t.productId),
    uniqueIndex('transfer_vendor')
      .on(t.tenantId, t.wbId, t.vendorKey)
      .where(sql`${t.receipt}->>'status' <> 'rejected'`),
    index('transfer_updated').on(t.tenantId, t.wbId, t.updatedAt),
  ],
);
