-- PURPOSE: Слой метрик (журнал проводок и дневные факты) — идемпотентный миррор
-- drizzle/0017_metrics_layer.sql (IF NOT EXISTS / проверка pg_constraint). Безопасно
-- применять повторно и на БД, где 0017 уже накатан через `pnpm db:migrate`.
-- Канон схемы — docs/METRICS_LAYER_DESIGN.md §2.
--
-- Каноничный путь применения — `pnpm db:migrate` (0017). Ручная альтернатива:
--   docker exec -i openfinance-postgres psql -U openfinance_user \
--     -d openfinance_dev < drizzle/init/21-metrics.sql
--
-- Что делает: 8 таблиц слоя (fin_entries, fin_facts_daily, fin_months, fin_tax_months,
-- biz_tax_profile, fin_line_overrides, fin_opex_categories, fin_settings) и колонку
-- ozon_realization.row_no (номер строки в ответе площадки внутри периода).

CREATE TABLE IF NOT EXISTS "biz_tax_profile" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL,
  "valid_from" date NOT NULL,
  "mode" varchar(24) NOT NULL,
  "rate_bp" integer NOT NULL,
  "min_tax_bp" integer DEFAULT 100 NOT NULL,
  "vat_rate_bp" integer DEFAULT 0 NOT NULL,
  "income_base" varchar(16) NOT NULL,
  "note" text,
  CONSTRAINT "biz_tax_profile_mode_check" CHECK ("mode" IN ('usn_income', 'usn_income_minus', 'none')),
  CONSTRAINT "biz_tax_profile_income_base_check" CHECK ("income_base" IN ('buyer_price', 'with_topups')),
  CONSTRAINT "biz_tax_profile_bp_check" CHECK ("rate_bp" BETWEEN 0 AND 10000 AND "min_tax_bp" BETWEEN 0 AND 10000 AND "vat_rate_bp" BETWEEN 0 AND 10000)
);

CREATE TABLE IF NOT EXISTS "fin_entries" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "tenant_id" uuid NOT NULL,
  "channel" varchar(16) NOT NULL,
  "scope_key" varchar(64) NOT NULL,
  "book" varchar(8) NOT NULL,
  "entry_date" date NOT NULL,
  "line" varchar(32) NOT NULL,
  "amount_kopecks" bigint NOT NULL,
  "qty" integer DEFAULT 0 NOT NULL,
  "item_key" varchar(200) DEFAULT '' NOT NULL,
  "external_sku" varchar(200),
  "posting_number" varchar(100),
  "source_kind" varchar(24) NOT NULL,
  "source_ref" varchar(160) NOT NULL,
  "source_part" varchar(160) NOT NULL,
  "source_code" varchar(160),
  CONSTRAINT "fin_entries_qty_check" CHECK ("qty" >= 0),
  CONSTRAINT "fin_entries_book_check" CHECK ("book" IN ('ops', 'rlz', 'ads'))
);

CREATE TABLE IF NOT EXISTS "fin_facts_daily" (
  "tenant_id" uuid NOT NULL,
  "channel" varchar(16) NOT NULL,
  "scope_key" varchar(64) NOT NULL,
  "day" date NOT NULL,
  "item_key" varchar(200) NOT NULL,
  "line" varchar(32) NOT NULL,
  "alloc" varchar(16) DEFAULT 'direct' NOT NULL,
  "stock_item_id" uuid,
  "amount_kopecks" bigint,
  "qty" integer DEFAULT 0 NOT NULL,
  "base_qty" integer DEFAULT 0 NOT NULL,
  CONSTRAINT "fin_facts_daily_pk" PRIMARY KEY ("tenant_id", "channel", "scope_key", "day", "item_key", "line", "alloc"),
  CONSTRAINT "fin_facts_daily_qty_check" CHECK ("qty" >= 0),
  CONSTRAINT "fin_facts_daily_base_qty_check" CHECK ("base_qty" >= 0),
  CONSTRAINT "fin_facts_daily_alloc_check" CHECK ("alloc" IN ('direct', 'ads_sku', 'by_revenue_day', 'by_revenue_month', 'tax_profit')),
  CONSTRAINT "fin_facts_daily_null_amount_check" CHECK ("amount_kopecks" IS NOT NULL OR "line" = 'cogs')
);

CREATE TABLE IF NOT EXISTS "fin_line_overrides" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "tenant_id" uuid NOT NULL,
  "channel" varchar(16) NOT NULL,
  "source_code" varchar(160) NOT NULL,
  "line" varchar(32) NOT NULL,
  "note" text
);

CREATE TABLE IF NOT EXISTS "fin_months" (
  "tenant_id" uuid NOT NULL,
  "channel" varchar(16) NOT NULL,
  "scope_key" varchar(64) NOT NULL,
  "month" date NOT NULL,
  "state" varchar(8) NOT NULL,
  "stale_reasons" jsonb,
  "build_error" text,
  "built_at" timestamp with time zone,
  "formula_version" integer NOT NULL,
  "inputs" jsonb NOT NULL,
  "totals" jsonb,
  "prev_totals" jsonb,
  "recon" jsonb,
  "closed_at" timestamp with time zone,
  "closed_totals" jsonb,
  "closed_drift" jsonb,
  CONSTRAINT "fin_months_tenant_id_channel_scope_key_month_pk" PRIMARY KEY ("tenant_id", "channel", "scope_key", "month"),
  CONSTRAINT "fin_months_state_check" CHECK ("state" IN ('none', 'built', 'stale', 'failed'))
);

CREATE TABLE IF NOT EXISTS "fin_opex_categories" (
  "tenant_id" uuid NOT NULL,
  "category_id" uuid NOT NULL,
  CONSTRAINT "fin_opex_categories_tenant_id_category_id_pk" PRIMARY KEY ("tenant_id", "category_id")
);

CREATE TABLE IF NOT EXISTS "fin_settings" (
  "tenant_id" uuid NOT NULL,
  "key" varchar(64) NOT NULL,
  "value" jsonb NOT NULL,
  CONSTRAINT "fin_settings_tenant_id_key_pk" PRIMARY KEY ("tenant_id", "key")
);

CREATE TABLE IF NOT EXISTS "fin_tax_months" (
  "tenant_id" uuid NOT NULL,
  "month" date NOT NULL,
  "income_ytd_kopecks" bigint,
  "expenses_ytd_kopecks" bigint,
  "tax_ytd_kopecks" bigint,
  "tax_month_kopecks" bigint,
  "complete" boolean NOT NULL,
  "built_at" timestamp with time zone,
  CONSTRAINT "fin_tax_months_tenant_id_month_pk" PRIMARY KEY ("tenant_id", "month")
);

ALTER TABLE "ozon_realization" ADD COLUMN IF NOT EXISTS "row_no" integer;

-- Внешние ключи (ADD CONSTRAINT не умеет IF NOT EXISTS — проверяем pg_constraint).
DO $$
DECLARE
  fk RECORD;
BEGIN
  FOR fk IN
    SELECT * FROM (VALUES
      ('biz_tax_profile', 'biz_tax_profile_tenant_id_tenants_id_fk', 'tenant_id', 'tenants'),
      ('fin_entries', 'fin_entries_tenant_id_tenants_id_fk', 'tenant_id', 'tenants'),
      ('fin_facts_daily', 'fin_facts_daily_tenant_id_tenants_id_fk', 'tenant_id', 'tenants'),
      ('fin_line_overrides', 'fin_line_overrides_tenant_id_tenants_id_fk', 'tenant_id', 'tenants'),
      ('fin_months', 'fin_months_tenant_id_tenants_id_fk', 'tenant_id', 'tenants'),
      ('fin_opex_categories', 'fin_opex_categories_tenant_id_tenants_id_fk', 'tenant_id', 'tenants'),
      ('fin_opex_categories', 'fin_opex_categories_category_id_categories_id_fk', 'category_id', 'categories'),
      ('fin_settings', 'fin_settings_tenant_id_tenants_id_fk', 'tenant_id', 'tenants'),
      ('fin_tax_months', 'fin_tax_months_tenant_id_tenants_id_fk', 'tenant_id', 'tenants')
    ) AS v(tbl, cname, col, ref)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = fk.cname) THEN
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES public.%I (id) ON DELETE CASCADE ON UPDATE NO ACTION',
        fk.tbl, fk.cname, fk.col, fk.ref
      );
    END IF;
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "biz_tax_profile_tenant_valid_from_uniq" ON "biz_tax_profile" USING btree ("tenant_id", "valid_from");
CREATE UNIQUE INDEX IF NOT EXISTS "fin_entries_source_uniq" ON "fin_entries" USING btree ("tenant_id", "channel", "scope_key", "source_kind", "source_ref", "source_part");
CREATE INDEX IF NOT EXISTS "fin_entries_scope_date_idx" ON "fin_entries" USING btree ("tenant_id", "channel", "scope_key", "entry_date");
CREATE INDEX IF NOT EXISTS "fin_facts_daily_tenant_day_idx" ON "fin_facts_daily" USING btree ("tenant_id", "day");
CREATE INDEX IF NOT EXISTS "fin_facts_daily_stock_item_idx" ON "fin_facts_daily" USING btree ("tenant_id", "stock_item_id", "day");
CREATE UNIQUE INDEX IF NOT EXISTS "fin_line_overrides_uniq" ON "fin_line_overrides" USING btree ("tenant_id", "channel", "source_code");
