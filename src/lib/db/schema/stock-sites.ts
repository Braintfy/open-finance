// PURPOSE: Tenant-pinned site availability and explicitly confirmed local mappings. No payment, order or credential data.
import { boolean, foreignKey, index, integer, jsonb, pgTable, timestamp, uniqueIndex, uuid, varchar } from 'drizzle-orm/pg-core';
import type { PullProblem, SiteFeed } from '@/lib/store-inventory/snapshot';
import { tenants } from './tenants';
import { users } from './users';
import { stockItemLinks, stockItems } from './stock';

const tenant = () => uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' });
const actor = () => uuid('user_id').references(() => users.id, { onDelete: 'set null' });
const time = (name: string) => timestamp(name, { withTimezone: true });

export const stockSiteSources = pgTable('stock_site_sources', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: tenant(),
  site: varchar('site', { length: 32 }).notNull(),
  enabled: boolean('enabled').notNull().default(false),
  revision: uuid('revision').notNull().defaultRandom(),
  userId: actor(),
  snapshot: jsonb('snapshot').$type<SiteFeed>(),
  generatedAt: time('generated_at'),
  fetchedAt: time('fetched_at'),
  attemptedAt: time('attempted_at'),
  issue: varchar('issue', { length: 32 }).$type<PullProblem>(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  uniqueIndex('stock_site_sources_site').on(t.tenantId, t.site),
  uniqueIndex('stock_site_sources_tenant_key').on(t.tenantId, t.id),
]);

export const stockSiteLinks = pgTable('stock_site_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: tenant(),
  userId: actor(),
  sourceId: uuid('source_id').notNull(),
  poolId: varchar('pool_id', { length: 160 }).notNull(),
  identity: varchar('identity', { length: 64 }).notNull(),
  revision: uuid('revision').notNull().defaultRandom(),
  active: boolean('active').notNull().default(true),
  itemId: uuid('item_id').references(() => stockItems.id, { onDelete: 'set null' }),
  linkId: uuid('link_id').references(() => stockItemLinks.id, { onDelete: 'set null' }),
  qty: integer('qty').notNull(),
  updatedAt: time('updated_at').notNull().defaultNow(),
}, (t) => [
  uniqueIndex('stock_site_links_pool').on(t.tenantId, t.sourceId, t.poolId),
  index('stock_site_links_item').on(t.tenantId, t.itemId),
  index('stock_site_links_channel').on(t.tenantId, t.linkId),
  foreignKey({
    name: 'stock_site_links_source_fk',
    columns: [t.tenantId, t.sourceId],
    foreignColumns: [stockSiteSources.tenantId, stockSiteSources.id],
  }).onDelete('cascade'),
]);
