-- PURPOSE: Idempotent fresh-install mirror of migration 0020. No change to existing inventory.
CREATE TABLE IF NOT EXISTS "stock_site_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid,
	"source_id" uuid NOT NULL,
	"pool_id" varchar(160) NOT NULL,
	"identity" varchar(64) NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"item_id" uuid,
	"link_id" uuid,
	"qty" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE IF NOT EXISTS "stock_site_sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"site" varchar(32) NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid,
	"snapshot" jsonb,
	"generated_at" timestamp with time zone,
	"fetched_at" timestamp with time zone,
	"attempted_at" timestamp with time zone,
	"issue" varchar(32),
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE IF NOT EXISTS "stock_ozon_cases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"return_id" varchar(32) NOT NULL,
	"initial" jsonb NOT NULL,
	"latest" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "stock_site_links_pool" ON "stock_site_links" USING btree ("tenant_id","source_id","pool_id");
CREATE INDEX IF NOT EXISTS "stock_site_links_item" ON "stock_site_links" USING btree ("tenant_id","item_id");
CREATE INDEX IF NOT EXISTS "stock_site_links_channel" ON "stock_site_links" USING btree ("tenant_id","link_id");
CREATE UNIQUE INDEX IF NOT EXISTS "stock_site_sources_site" ON "stock_site_sources" USING btree ("tenant_id","site");
CREATE UNIQUE INDEX IF NOT EXISTS "stock_site_sources_tenant_key" ON "stock_site_sources" USING btree ("tenant_id","id");
CREATE UNIQUE INDEX IF NOT EXISTS "stock_ozon_cases_event" ON "stock_ozon_cases" USING btree ("tenant_id","account_id","return_id");
CREATE INDEX IF NOT EXISTS "stock_ozon_cases_updated" ON "stock_ozon_cases" USING btree ("tenant_id","account_id","updated_at");
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.stock_site_links'::regclass AND conname='stock_site_links_tenant_id_tenants_id_fk') THEN
    ALTER TABLE "stock_site_links" ADD CONSTRAINT "stock_site_links_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.stock_site_links'::regclass AND conname='stock_site_links_user_id_users_id_fk') THEN
    ALTER TABLE "stock_site_links" ADD CONSTRAINT "stock_site_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.stock_site_links'::regclass AND conname='stock_site_links_item_id_stock_items_id_fk') THEN
    ALTER TABLE "stock_site_links" ADD CONSTRAINT "stock_site_links_item_id_stock_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."stock_items"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.stock_site_links'::regclass AND conname='stock_site_links_link_id_stock_item_links_id_fk') THEN
    ALTER TABLE "stock_site_links" ADD CONSTRAINT "stock_site_links_link_id_stock_item_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."stock_item_links"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.stock_site_links'::regclass AND conname='stock_site_links_source_fk') THEN
    ALTER TABLE "stock_site_links" ADD CONSTRAINT "stock_site_links_source_fk" FOREIGN KEY ("tenant_id","source_id") REFERENCES "public"."stock_site_sources"("tenant_id","id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.stock_site_sources'::regclass AND conname='stock_site_sources_tenant_id_tenants_id_fk') THEN
    ALTER TABLE "stock_site_sources" ADD CONSTRAINT "stock_site_sources_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.stock_site_sources'::regclass AND conname='stock_site_sources_user_id_users_id_fk') THEN
    ALTER TABLE "stock_site_sources" ADD CONSTRAINT "stock_site_sources_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.stock_ozon_cases'::regclass AND conname='stock_ozon_cases_tenant_id_tenants_id_fk') THEN
    ALTER TABLE "stock_ozon_cases" ADD CONSTRAINT "stock_ozon_cases_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.stock_ozon_cases'::regclass AND conname='stock_ozon_cases_account_id_marketplace_accounts_id_fk') THEN
    ALTER TABLE "stock_ozon_cases" ADD CONSTRAINT "stock_ozon_cases_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.stock_ozon_cases'::regclass AND conname='stock_ozon_cases_receipt_fk') THEN
    ALTER TABLE "stock_ozon_cases" ADD CONSTRAINT "stock_ozon_cases_receipt_fk" FOREIGN KEY ("tenant_id","account_id","return_id") REFERENCES "public"."stock_ozon_receipts"("tenant_id","account_id","return_id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;
