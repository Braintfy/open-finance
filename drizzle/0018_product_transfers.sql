-- PURPOSE: Add workspace drafts and a seller-wide journal for Ozon to WB transfers.
CREATE TABLE "product_transfers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"ozon_id" uuid NOT NULL,
	"wb_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"product_id" varchar(32) NOT NULL,
	"vendor_key" varchar(256) NOT NULL,
	"receipt" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "product_transfer_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"ozon_id" uuid NOT NULL,
	"wb_id" uuid NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"user_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"draft" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "product_transfers" ADD CONSTRAINT "product_transfers_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_transfers" ADD CONSTRAINT "product_transfers_ozon_id_marketplace_accounts_id_fk" FOREIGN KEY ("ozon_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_transfers" ADD CONSTRAINT "product_transfers_wb_id_marketplace_accounts_id_fk" FOREIGN KEY ("wb_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_transfer_drafts" ADD CONSTRAINT "product_transfer_drafts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_transfer_drafts" ADD CONSTRAINT "product_transfer_drafts_ozon_id_marketplace_accounts_id_fk" FOREIGN KEY ("ozon_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_transfer_drafts" ADD CONSTRAINT "product_transfer_drafts_wb_id_marketplace_accounts_id_fk" FOREIGN KEY ("wb_id") REFERENCES "public"."marketplace_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_transfer_drafts" ADD CONSTRAINT "product_transfer_drafts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_transfer_drafts" ADD CONSTRAINT "product_transfer_drafts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "transfer_source" ON "product_transfers" USING btree ("tenant_id","wb_id","ozon_id","product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "transfer_vendor" ON "product_transfers" USING btree ("tenant_id","wb_id","vendor_key") WHERE "product_transfers"."receipt"->>'status' <> 'rejected';--> statement-breakpoint
CREATE INDEX "transfer_updated" ON "product_transfers" USING btree ("tenant_id","wb_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "transfer_draft_scope" ON "product_transfer_drafts" USING btree ("tenant_id","user_id","workspace_id","ozon_id","wb_id");
