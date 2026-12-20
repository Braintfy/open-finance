// PURPOSE: Public job contract. A job never exposes account credentials or raw seller responses.
export type ExportOptions = {
  scope: 'all' | 'products' | 'reviews';
  source: 'api' | 'csv';
  photos: boolean;
  videos: boolean;
  raw: boolean;
};

export type ExportCounts = {
  products: number;
  archived: number;
  reviews: number;
  withheldReviews: number;
  expectedReviews: number | null;
  replies: number;
  unlinked: number;
  duplicates: number;
  photos: number;
  videos: number;
  failedMedia: number;
  duplicateMedia: number;
  savedBytes: number;
  productWarnings: number;
  certificates: number;
  certificateLinks: number;
  unmatchedCertificateLinks: number;
  reviewWarnings: number;
};
export function emptyCounts(): ExportCounts {
  return {
    products: 0,
    archived: 0,
    reviews: 0,
    withheldReviews: 0,
    expectedReviews: null,
    replies: 0,
    unlinked: 0,
    duplicates: 0,
    photos: 0,
    videos: 0,
    failedMedia: 0,
    duplicateMedia: 0,
    savedBytes: 0,
    productWarnings: 0,
    certificates: 0,
    certificateLinks: 0,
    unmatchedCertificateLinks: 0,
    reviewWarnings: 0,
  };
}

export type ExportJob = {
  id: string;
  status: 'running' | 'ready' | 'partial' | 'failed' | 'cancelled';
  stage: 'checking' | 'products' | 'documents' | 'matching' | 'reviews' | 'packing' | 'complete';
  startedAt: string;
  expiresAt: string;
  options: ExportOptions;
  counts: ExportCounts;
  bytes: number;
  notes: string[];
};

export type ReviewProbe = { allowed: boolean | null; count: number | null; message: string };
export type ExportResponse = { jobs: ExportJob[]; probe?: ReviewProbe };
export const maxCsvBytes = 22 * 1024 * 1024;
export const maxCsvFiles = 60;
export const catalogNotice =
  'Есть замечания к данным. Подробности по каждой строке — в CSV и manifest.json.';

export class ExportIssue extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
