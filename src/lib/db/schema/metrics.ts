// PURPOSE: Drizzle schema слоя метрик (журнал проводок и дневные факты).
// Канон — docs/METRICS_LAYER_DESIGN.md §2, §6, §7. Деньги — bigint копейки со знаком P&L,
// даты — календарный день МСК (mode 'string', без Date-сериализации postgres.js).
//
// Таблицы: fin_entries (журнал), fin_facts_daily (факты), fin_months (паспорт месяца),
//          fin_tax_months (налог по бизнесу), biz_tax_profile, fin_line_overrides,
//          fin_opex_categories, fin_settings.
//
// CHECK-ограничения (qty >= 0, допустимые значения book/state/mode/income_base/alloc,
// NULL суммы только у cogs) зеркалятся в drizzle/init/21-metrics.sql.

import {
  pgTable,
  uuid,
  varchar,
  text,
  integer,
  bigint,
  bigserial,
  boolean,
  date,
  jsonb,
  timestamp,
  primaryKey,
  uniqueIndex,
  index,
  check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { tenants } from './tenants';
import { categories } from './transactions';

/** Журнал проводок: одна строка = одна сумма одной статьи из одной части документа. */
export const finEntries = pgTable(
  'fin_entries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    /** ozon | wb | yandex | site | hub */
    channel: varchar('channel', { length: 16 }).notNull(),
    /** account_id::text либо код сайта; '-' если аккаунта нет. */
    scopeKey: varchar('scope_key', { length: 64 }).notNull(),
    /** ops | rlz | ads */
    book: varchar('book', { length: 8 }).notNull(),
    entryDate: date('entry_date', { mode: 'string' }).notNull(),
    line: varchar('line', { length: 32 }).notNull(),
    amountKopecks: bigint('amount_kopecks', { mode: 'number' }).notNull(),
    qty: integer('qty').notNull().default(0),
    itemKey: varchar('item_key', { length: 200 }).notNull().default(''),
    externalSku: varchar('external_sku', { length: 200 }),
    postingNumber: varchar('posting_number', { length: 100 }),
    /** ozon_txn | ozon_accrual | ozon_rlz | ozon_perf | wb_report | site_order | cashflow | stock_doc */
    sourceKind: varchar('source_kind', { length: 24 }).notNull(),
    sourceRef: varchar('source_ref', { length: 160 }).notNull(),
    sourcePart: varchar('source_part', { length: 160 }).notNull(),
    sourceCode: varchar('source_code', { length: 160 }),
  },
  (t) => [
    uniqueIndex('fin_entries_source_uniq').on(
      t.tenantId,
      t.channel,
      t.scopeKey,
      t.sourceKind,
      t.sourceRef,
      t.sourcePart,
    ),
    index('fin_entries_scope_date_idx').on(t.tenantId, t.channel, t.scopeKey, t.entryDate),
    check('fin_entries_qty_check', sql`${t.qty} >= 0`),
    check('fin_entries_book_check', sql`${t.book} IN ('ops', 'rlz', 'ads')`),
  ],
);

/** Дневные факты: все экраны и AI читают только эту таблицу. */
export const finFactsDaily = pgTable(
  'fin_facts_daily',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    channel: varchar('channel', { length: 16 }).notNull(),
    scopeKey: varchar('scope_key', { length: 64 }).notNull(),
    day: date('day', { mode: 'string' }).notNull(),
    itemKey: varchar('item_key', { length: 200 }).notNull(),
    line: varchar('line', { length: 32 }).notNull(),
    /** direct | ads_sku | by_revenue_day | by_revenue_month | tax_profit */
    alloc: varchar('alloc', { length: 16 }).notNull().default('direct'),
    /** NULL = нет сшивки со складом. Без FK: факты переживают правки справочника. */
    stockItemId: uuid('stock_item_id'),
    /** NULL допустим только у статьи cogs («неизвестно»). */
    amountKopecks: bigint('amount_kopecks', { mode: 'number' }),
    qty: integer('qty').notNull().default(0),
    /** qty × qty_per_unit */
    baseQty: integer('base_qty').notNull().default(0),
  },
  (t) => [
    primaryKey({
      name: 'fin_facts_daily_pk',
      columns: [t.tenantId, t.channel, t.scopeKey, t.day, t.itemKey, t.line, t.alloc],
    }),
    index('fin_facts_daily_tenant_day_idx').on(t.tenantId, t.day),
    index('fin_facts_daily_stock_item_idx').on(t.tenantId, t.stockItemId, t.day),
    check('fin_facts_daily_qty_check', sql`${t.qty} >= 0`),
    check('fin_facts_daily_base_qty_check', sql`${t.baseQty} >= 0`),
    check(
      'fin_facts_daily_alloc_check',
      sql`${t.alloc} IN ('direct', 'ads_sku', 'by_revenue_day', 'by_revenue_month', 'tax_profit')`,
    ),
    check(
      'fin_facts_daily_null_amount_check',
      sql`${t.amountKopecks} IS NOT NULL OR ${t.line} = 'cogs'`,
    ),
  ],
);

/** Паспорт «канал × аккаунт × месяц». */
export const finMonths = pgTable(
  'fin_months',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    channel: varchar('channel', { length: 16 }).notNull(),
    scopeKey: varchar('scope_key', { length: 64 }).notNull(),
    /** Первое число месяца. */
    month: date('month', { mode: 'string' }).notNull(),
    /** none | built | stale | failed */
    state: varchar('state', { length: 8 }).notNull(),
    staleReasons: jsonb('stale_reasons').$type<unknown>(),
    buildError: text('build_error'),
    builtAt: timestamp('built_at', { withTimezone: true }),
    formulaVersion: integer('formula_version').notNull(),
    inputs: jsonb('inputs').$type<Record<string, unknown>>().notNull(),
    totals: jsonb('totals').$type<Record<string, number>>(),
    prevTotals: jsonb('prev_totals').$type<Record<string, number>>(),
    recon: jsonb('recon').$type<Record<string, unknown>>(),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    closedTotals: jsonb('closed_totals').$type<Record<string, number>>(),
    closedDrift: jsonb('closed_drift').$type<Record<string, unknown>>(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.channel, t.scopeKey, t.month] }),
    check('fin_months_state_check', sql`${t.state} IN ('none', 'built', 'stale', 'failed')`),
  ],
);

/** Налог по бизнесу (не по каналу), нарастающим итогом с начала года. */
export const finTaxMonths = pgTable(
  'fin_tax_months',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    month: date('month', { mode: 'string' }).notNull(),
    incomeYtdKopecks: bigint('income_ytd_kopecks', { mode: 'number' }),
    expensesYtdKopecks: bigint('expenses_ytd_kopecks', { mode: 'number' }),
    taxYtdKopecks: bigint('tax_ytd_kopecks', { mode: 'number' }),
    taxMonthKopecks: bigint('tax_month_kopecks', { mode: 'number' }),
    complete: boolean('complete').notNull(),
    builtAt: timestamp('built_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.month] })],
);

/** Налоговый профиль: один на календарный год (раздел 6 дизайна). */
export const bizTaxProfile = pgTable(
  'biz_tax_profile',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    validFrom: date('valid_from', { mode: 'string' }).notNull(),
    /** usn_income | usn_income_minus | none */
    mode: varchar('mode', { length: 24 }).notNull(),
    rateBp: integer('rate_bp').notNull(),
    minTaxBp: integer('min_tax_bp').notNull().default(100),
    vatRateBp: integer('vat_rate_bp').notNull().default(0),
    /** buyer_price | with_topups */
    incomeBase: varchar('income_base', { length: 16 }).notNull(),
    note: text('note'),
  },
  (t) => [
    uniqueIndex('biz_tax_profile_tenant_valid_from_uniq').on(t.tenantId, t.validFrom),
    check(
      'biz_tax_profile_mode_check',
      sql`${t.mode} IN ('usn_income', 'usn_income_minus', 'none')`,
    ),
    check(
      'biz_tax_profile_income_base_check',
      sql`${t.incomeBase} IN ('buyer_price', 'with_topups')`,
    ),
    check(
      'biz_tax_profile_bp_check',
      sql`${t.rateBp} BETWEEN 0 AND 10000 AND ${t.minTaxBp} BETWEEN 0 AND 10000 AND ${t.vatRateBp} BETWEEN 0 AND 10000`,
    ),
  ],
);

/** Ручные правки классификации: сырой код операции → статья. */
export const finLineOverrides = pgTable(
  'fin_line_overrides',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    channel: varchar('channel', { length: 16 }).notNull(),
    sourceCode: varchar('source_code', { length: 160 }).notNull(),
    line: varchar('line', { length: 32 }).notNull(),
    note: text('note'),
  },
  (t) => [uniqueIndex('fin_line_overrides_uniq').on(t.tenantId, t.channel, t.sourceCode)],
);

/** Категории cashflow, суммы которых считаются расходами хаба (opex). */
export const finOpexCategories = pgTable(
  'fin_opex_categories',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => categories.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.categoryId] })],
);

/** Настройки слоя: recon_threshold_kopecks, manual_cost_fallback, sales_source.<channel>.<scope>. */
export const finSettings = pgTable(
  'fin_settings',
  {
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'cascade' }),
    key: varchar('key', { length: 64 }).notNull(),
    value: jsonb('value').$type<unknown>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.key] })],
);
