// PURPOSE: Wire contract for authenticated Ozon product snapshots. No source URLs, reviews or seller credentials.
export type CardVersion = {
  id: string; startedAt: string; bytes: number; products: number; archived: number; photos: number; videos: number;
  status: 'ready' | 'partial'; failedMedia: number; productWarnings: number; notes: string[];
};
export type VersionFilter = 'all' | 'added' | 'changed' | 'removed' | 'unchanged';
export type CardHeader = {
  productId: string; offerId: string; skus: string[]; name: string; archived: boolean;
  photoCount: number; videoCount: number; price: string | null; currency: string | null; cover: string | null;
};
export type VersionRow = CardHeader & {
  change: Exclude<VersionFilter, 'all'> | 'initial'; fields: string[];
};
export type CardDetail = CardHeader & {
  description: string; photos: string[]; videos: string[];
  attributes: { name: string; values: string[] }[];
  categoryPath: string[]; barcodes: string[]; oldPrice: string | null;
  warnings: string[];
};
export type VersionPage = {
  comparisonWarning?: string; previousId: string | null; page: number; pages: number; found: number;
  counts: Record<VersionFilter, number>; rows: VersionRow[];
};
export type VersionDetail = { comparisonWarning?: string; current: CardDetail | null; previous: CardDetail | null; fields: string[] };
export type HistoryList = { versions: CardVersion[]; warning: string | null };
export type VersionRequest = { ozonId: string } & (
  | { action: 'versions' }
  | { action: 'cards'; id: string; page: number; q: string; filter: VersionFilter }
  | { action: 'card'; id: string; productId: string }
);
