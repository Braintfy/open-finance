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
  qty: number; own: number | null; parts: { itemId: string; sku: string; name: string; qty: number; needsOpening: boolean }[];
};
export type StoreListing = {
  productId: string; variantId: string | null; name: string; sku: string | null; units: number | null;
  dosage: number | null; form: string | null;
};
export type ReviewedCard = {
  offer: string; sku: string; name: string; archived: boolean; pack: string | null; bundle: string | null; barcodes: string[];
};
export type SiteComparison = {
  listings: (StoreListing | null)[]; card: ReviewedCard | null; alternatives: ReviewedCard[]; unlisted: boolean;
  match: 'same' | 'other' | 'different' | 'missing' | 'unlisted' | 'unavailable';
  exactArticle: boolean; packMismatch: boolean; bundleHint: boolean;
  recipe: { sku: string; qty: number }[] | null;
};
export type ComparisonSummary = {
  storefrontAt: string | null; versionAt: string | null; exactArticle: number; conflicts: number;
  same: number; different: number; missing: number;
  packs: number; siteOnly: number; unavailable: number; unlisted: number; missingStart: number;
};
export type SiteRow = {
  poolId: string; label: string; offerId: string; warehouseId: string;
  source: 'hub' | 'ozon' | 'mixed'; siteOnly: boolean; shared: boolean;
  mappings: { productId: string; variantId: string | null }[];
  status: 'ready' | 'unknown' | 'stale' | 'needs_baseline'; observedAt: string | null;
  websiteAvailable: number | null; ozonAvailable: number | null;
  held: number; shortfall: number; pendingReturns: number; attention: string[];
  fingerprint: string; linkRevision: string | null;
  comparison?: SiteComparison;
  directFbs: { free: number; fetchedAt: string } | null;
  hasBinding: boolean; linked: SiteTarget | null; suggested: SiteTarget | null;
};
export const SITE_FILTERS = [
  'all', 'attention', 'shared', 'linked', 'suggested', 'unlinked', 'unavailable',
  'article', 'same', 'different', 'missing', 'conflict', 'packs', 'site', 'unlisted', 'opening',
] as const;
export type SiteFilter = typeof SITE_FILTERS[number];
export type SitePage = { review?: ComparisonSummary; status: SiteStatus; counts: SiteCounts; rows: SiteRow[]; page: number; pages: number; found: number };
export type SiteItems = { items: SiteTarget[]; more: boolean };
type Edit = { scope: string; revision: string | null };
export type SiteBinding = { poolId: string; fingerprint: string; linkRevision: string | null };
export type CatalogRefresh = Edit & { action: 'catalog' };
export type SiteCommand = Edit & (
  | { action: 'connect' | 'pause' }
  | (SiteBinding & { action: 'link'; kind: 'item' | 'ozon'; id: string; qty: number })
  | (SiteBinding & { action: 'unlink' })
);
