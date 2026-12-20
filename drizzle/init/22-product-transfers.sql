-- PURPOSE: Editing state is private to the workspace, duplicate protection is shared by the WB seller.
CREATE TABLE IF NOT EXISTS product_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  ozon_id uuid NOT NULL REFERENCES marketplace_accounts(id) ON DELETE NO ACTION,
  wb_id uuid NOT NULL REFERENCES marketplace_accounts(id) ON DELETE NO ACTION,
  revision integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  product_id varchar(32) NOT NULL,
  vendor_key varchar(256) NOT NULL,
  receipt jsonb NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS transfer_source ON product_transfers(tenant_id, wb_id, ozon_id, product_id);
CREATE UNIQUE INDEX IF NOT EXISTS transfer_vendor ON product_transfers(tenant_id, wb_id, vendor_key)
  WHERE receipt->>'status' <> 'rejected';
CREATE INDEX IF NOT EXISTS transfer_updated ON product_transfers(tenant_id, wb_id, updated_at);

CREATE TABLE IF NOT EXISTS product_transfer_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  ozon_id uuid NOT NULL REFERENCES marketplace_accounts(id) ON DELETE CASCADE,
  wb_id uuid NOT NULL REFERENCES marketplace_accounts(id) ON DELETE CASCADE,
  revision integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  draft jsonb NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS transfer_draft_scope ON product_transfer_drafts(tenant_id, user_id, workspace_id, ozon_id, wb_id);
