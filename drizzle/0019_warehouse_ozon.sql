CREATE TABLE "stock_cost_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid,
	"item_id" uuid NOT NULL,
	"starts_on" date NOT NULL,
	"cost_kopecks" bigint,
	"basis" varchar(5) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stock_ozon_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"receipts_from" date,
	"receipts_through" date,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stock_ozon_postings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"posting" varchar(100) NOT NULL,
	"sku" varchar(64) NOT NULL,
	"qty" integer NOT NULL,
	"return_id" varchar(32) DEFAULT '' NOT NULL,
	"doc_id" uuid NOT NULL,
	"day" date NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stock_ozon_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"return_id" varchar(32) NOT NULL,
	"posting" varchar(100) NOT NULL,
	"sku" varchar(64) NOT NULL,
	"qty" integer NOT NULL,
	"type" varchar(64) NOT NULL,
	"status" varchar(96) NOT NULL,
	"changed_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stock_recipe_parts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"recipe_id" uuid NOT NULL,
	"item_id" uuid NOT NULL,
	"qty" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stock_recipes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"user_id" uuid,
	"link_id" uuid NOT NULL,
	"starts_on" date NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "stock_moves" ADD COLUMN "return_of_move_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_moves" ADD COLUMN "basis_at_move" varchar(5);--> statement-breakpoint
ALTER TABLE "stock_moves" ADD COLUMN "estimated_at_move" boolean;--> statement-breakpoint
ALTER TABLE "stock_cost_versions" ADD CONSTRAINT "stock_cost_versions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_cost_versions" ADD CONSTRAINT "stock_cost_versions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_cost_versions" ADD CONSTRAINT "stock_cost_versions_item_id_stock_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."stock_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_ozon_checks" ADD CONSTRAINT "stock_ozon_checks_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_ozon_checks" ADD CONSTRAINT "stock_ozon_checks_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_ozon_postings" ADD CONSTRAINT "stock_ozon_postings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_ozon_postings" ADD CONSTRAINT "stock_ozon_postings_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_ozon_postings" ADD CONSTRAINT "stock_ozon_postings_doc_id_stock_docs_id_fk" FOREIGN KEY ("doc_id") REFERENCES "public"."stock_docs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_ozon_receipts" ADD CONSTRAINT "stock_ozon_receipts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_ozon_receipts" ADD CONSTRAINT "stock_ozon_receipts_account_id_marketplace_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_recipe_parts" ADD CONSTRAINT "stock_recipe_parts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_recipe_parts" ADD CONSTRAINT "stock_recipe_parts_recipe_id_stock_recipes_id_fk" FOREIGN KEY ("recipe_id") REFERENCES "public"."stock_recipes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_recipe_parts" ADD CONSTRAINT "stock_recipe_parts_item_id_stock_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."stock_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_recipes" ADD CONSTRAINT "stock_recipes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_recipes" ADD CONSTRAINT "stock_recipes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stock_recipes" ADD CONSTRAINT "stock_recipes_link_id_stock_item_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."stock_item_links"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "stock_cost_versions_date" ON "stock_cost_versions" USING btree ("tenant_id","item_id","starts_on");--> statement-breakpoint
CREATE UNIQUE INDEX "stock_ozon_checks_shop" ON "stock_ozon_checks" USING btree ("tenant_id","account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stock_ozon_postings_event" ON "stock_ozon_postings" USING btree ("tenant_id","account_id","posting","sku","return_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stock_ozon_postings_return" ON "stock_ozon_postings" USING btree ("tenant_id","account_id","return_id") WHERE "return_id" <> '';--> statement-breakpoint
CREATE UNIQUE INDEX "stock_ozon_postings_doc" ON "stock_ozon_postings" USING btree ("tenant_id","doc_id");--> statement-breakpoint
CREATE INDEX "stock_ozon_postings_day" ON "stock_ozon_postings" USING btree ("tenant_id","account_id","day");--> statement-breakpoint
CREATE UNIQUE INDEX "stock_ozon_receipts_event" ON "stock_ozon_receipts" USING btree ("tenant_id","account_id","return_id");--> statement-breakpoint
CREATE INDEX "stock_ozon_receipts_day" ON "stock_ozon_receipts" USING btree ("tenant_id","account_id","changed_at");--> statement-breakpoint
CREATE INDEX "stock_ozon_receipts_posting" ON "stock_ozon_receipts" USING btree ("tenant_id","account_id","posting","sku");--> statement-breakpoint
CREATE UNIQUE INDEX "stock_recipe_parts_key" ON "stock_recipe_parts" USING btree ("tenant_id","recipe_id","item_id");--> statement-breakpoint
CREATE INDEX "stock_recipe_parts_item" ON "stock_recipe_parts" USING btree ("tenant_id","item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stock_recipes_date" ON "stock_recipes" USING btree ("tenant_id","link_id","starts_on");--> statement-breakpoint
CREATE INDEX "stock_moves_return_idx" ON "stock_moves" USING btree ("tenant_id","return_of_move_id") WHERE "return_of_move_id" is not null;