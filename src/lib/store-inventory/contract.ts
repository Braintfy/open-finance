// PURPOSE: Browser contract for Restoremind availability. No connection addresses, private keys or raw orders.
export type SiteStatus = {
  configured: boolean; enabled: boolean; canEdit: boolean;
  scope: string; revision: string | null;
  generatedAt: string | null; fetchedAt: string | null; attemptedAt: string | null;
  stale: boolean; issue: string | null; refreshMinutes: number;
  poolCount: number;
};
export type SiteCounts = {
  pools: number; variants: number; ready: number; shared: number; linked: number;
  suggested: number; attention: number; held: number; pendingReturns: number;
};
export type SiteTarget = {
  kind: 'item' | 'ozon'; id: string; sku: string; name: string; shop: string | null;
  qty: number; own: number | null; parts: { sku: string; name: string; qty: number }[];
};
export type SiteRow = {
  poolId: string; label: string; offerId: string; warehouseId: string;
  source: 'hub' | 'ozon' | 'mixed'; siteOnly: boolean; shared: boolean;
  mappings: { productId: string; variantId: string | null }[];
  status: 'ready' | 'unknown' | 'stale' | 'needs_baseline'; observedAt: string | null;
  websiteAvailable: number | null; ozonAvailable: number | null;
  held: number; shortfall: number; pendingReturns: number; attention: string[];
  fingerprint: string; linkRevision: string | null;
  hasBinding: boolean; linked: SiteTarget | null; suggested: SiteTarget | null;
};
export type SiteFilter = 'all' | 'attention' | 'shared' | 'linked' | 'suggested' | 'unlinked';
export type SitePage = { status: SiteStatus; counts: SiteCounts; rows: SiteRow[]; page: number; pages: number; found: number };
export type SiteItems = { items: SiteTarget[]; more: boolean };
type Edit = { scope: string; revision: string | null };
export type SiteBinding = { poolId: string; fingerprint: string; linkRevision: string | null };
export type SiteCommand = Edit & (
  | { action: 'connect' | 'pause' }
  | (SiteBinding & { action: 'link'; kind: 'item' | 'ozon'; id: string; qty: number })
  | (SiteBinding & { action: 'unlink' })
);
