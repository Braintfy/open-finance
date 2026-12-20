// PURPOSE: Shared contracts for reviewing Ozon offers, WB requirements and confirmed transfers.
import type { SourceProduct } from './ozon-catalog';
import type { WbCard, WbCharacteristic, WbSubject, WbUpload } from './wb-client';

export type FieldMap = Record<string, string>;
export type ProductEdit = {
  subjectId?: number;
  manual: FieldMap;
  template: FieldMap;
  replace?: boolean;
  templateName?: string;
  photos?: string[];
};
export type SubjectInfo = {
  subject: WbSubject;
  fields: WbCharacteristic[];
  dictionaries?: Record<string, string[]>;
  markedCodes?: string[];
};
export type PlanField = {
  key: string;
  label: string;
  value: string;
  origin: 'ozon' | 'template' | 'manual' | 'empty' | 'wb';
  required: boolean;
  issue?: string;
  hint?: string;
  choices?: string[];
  group: 'main' | 'dimensions' | 'attributes' | 'documents' | 'size';
  input?: 'text' | 'number' | 'date' | 'textarea' | 'select';
};
export type ProductPlan = {
  fields: PlanField[];
  issues: string[];
  warnings: string[];
  upload: WbUpload | null;
  photos: string[];
  unmapped: string[];
};

export type TransferAccount = {
  id: string;
  name: string;
  marketplace: 'ozon' | 'wb';
  sellerHint?: string;
};

// A user can give multiple shops the same display name. Include a stable suffix
// from the verified seller ID on WB and the seller's Client-Id on Ozon.
export function storeLabel(a: TransferAccount, accounts: TransferAccount[]) {
  const hint = a.sellerHint ? ' · …' + a.sellerHint : '';
  const ambiguous = accounts.some(
    (b) =>
      b.id !== a.id &&
      b.marketplace === a.marketplace &&
      b.name.trim().toLowerCase() === a.name.trim().toLowerCase() &&
      b.sellerHint === a.sellerHint,
  );
  return a.name + hint + (ambiguous ? ' · ' + a.id.slice(-8) : '');
}
export type AccountPair = { ozonId: string; wbId: string };
export type CatalogItem = { product: SourceProduct; proof: string };
export type TransferTemplate = {
  id: string;
  name: string;
  subjectId: number;
  values: FieldMap;
  replace: boolean;
};
export type Draft = {
  templates: TransferTemplate[];
  edits: Record<string, ProductEdit>;
  subjects: Record<string, number>;
};
export const emptyDraft = (): Draft => ({ templates: [], edits: {}, subjects: {} });
export const blankEdit = (): ProductEdit => ({ manual: {}, template: {} });
export type Preview = {
  cards: WbCard[];
  quota: number;
  subjects: WbSubject[];
  today: string;
  readOnly: boolean;
  stockPermissions?: { marketplace: boolean; prices: boolean };
};
export type TransferStatus = 'submitting' | 'submitted' | 'unknown' | 'rejected' | 'created';
export type MediaStatus =
  | 'none'
  | 'pending'
  | 'sending'
  | 'accepted'
  | 'verified'
  | 'manual'
  | 'review'
  | 'failed';
export type StockChange = {
  warehouseId: number;
  warehouseName: string;
  amount: number;
  status: 'sending' | 'confirmed' | 'review' | 'failed';
  at: string;
  before: number;
  observed?: number;
  reason?: string;
};
export type TransferEvent = { at: string; action: string; userId: string };
export type Receipt = {
  productId: string;
  offerId: string;
  vendorCode: string;
  subjectId: number;
  title: string;
  price: number;
  techSize?: string;
  wbSize?: string;
  barcodes: string[];
  status: TransferStatus;
  message: string;
  nmId?: number;
  chrtId?: number;
  wbBarcode?: string;
  documentStatus?: WbCard['documentStatus'];
  hasDocuments: boolean;
  photos: string[];
  media: MediaStatus;
  photoCount: number;
  hasVideo?: boolean;
  stock?: StockChange;
  submittedAt: string;
  events: TransferEvent[];
};
export type JournalRow = { id: string; revision: number; receipt: Receipt };
export function canConfirmGallery(r: Receipt) {
  if (r.status !== 'created' || !r.photoCount) return false;
  return (
    r.media === 'review' ||
    (['accepted', 'sending'].includes(r.media) && r.photoCount < r.photos.length)
  );
}
export type Warehouse = { id: number; name: string };
export type StockCheck = {
  id: string;
  actual: number;
  missing?: true;
  price: number;
  discount: number;
  clubDiscount: number;
  currency: string;
};
export type TransferSelection = CatalogItem & {
  edit: ProductEdit;
  rejectedRevision?: number;
  upload: WbUpload;
  photos: string[];
};
export type DraftRecord = { revision: number; draft: Draft };
export const MAX_BATCH = 50;
export const MAX_DRAFT_BYTES = 4 * 1024 * 1024;
export const MAX_TRANSFER_BYTES = 6 * 1024 * 1024;
export const MAX_TEMPLATES = 100;
export const MAX_JOURNAL = 50000;
