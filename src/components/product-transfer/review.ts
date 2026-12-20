// PURPOSE: Build the comparison list without retaining thousands of per-field dropdowns in React state.
import {
  articleKey,
  barcodeList,
  cardIndex,
  duplicateKeys,
  editFor,
  existingCard,
  subjectHints,
} from '@/lib/product-transfer/compare';
import type {
  CatalogItem,
  Draft,
  JournalRow,
  Preview,
  TransferSelection,
} from '@/lib/product-transfer/model';
import { planProduct } from '@/lib/product-transfer/planner';
import type { Directory } from './editor';

export type Filter = 'all' | 'ready' | 'missing' | 'exists' | 'archive';
export type Review = ReturnType<typeof review>;
export type ReviewRow = Review['rows'][number];

export function review(
  items: CatalogItem[],
  draft: Draft,
  preview: Preview | null,
  infos: Directory,
  journal: JournalRow[],
) {
  const cards = cardIndex(preview?.cards ?? []);
  const hints = subjectHints(items, cards, preview?.subjects ?? []);
  const receipts = new Map(journal.map((row) => [row.receipt.productId, row]));
  const pending = new Map<string, JournalRow>();
  const reservedCodes = new Map<string, JournalRow>();
  for (const row of journal) {
    const r = row.receipt;
    if (r.status === 'rejected') continue;
    pending.set(articleKey(r.vendorCode), row);
    for (const code of r.barcodes) reservedCodes.set(code.trim(), row);
    if (r.wbBarcode) reservedCodes.set(r.wbBarcode.trim(), row);
  }
  const categories = new Map<string, string>();
  const sources = items.map((item) => {
    const { product: p } = item;
    const edit = editFor(item, draft);
    categories.set(p.categoryKey, p.category || 'Без категории');
    const info = edit.subjectId ? infos[edit.subjectId] : undefined;
    const plan = preview && info ? planProduct(p, edit, info, preview.today) : null;
    const vendor = plan?.fields.find((f) => f.key === 'vendorCode')?.value ?? p.offerId;
    const codes = barcodeList(plan?.upload ?? null);
    const original = existingCard(cards, p.offerId, p.offerId, p.barcodes);
    const match = original ?? existingCard(cards, p.offerId, vendor, codes);
    const prior = receipts.get(p.id);
    const initialLock =
      pending.get(articleKey(p.offerId)) ??
      p.barcodes.map((code) => reservedCodes.get(code.trim())).find(Boolean);
    const locked =
      prior && prior.receipt.status !== 'rejected'
        ? prior
        : (initialLock ??
          pending.get(articleKey(vendor)) ??
          codes.map((code) => reservedCodes.get(code.trim())).find(Boolean));
    const blocked = !!match || !!locked;
    const correction =
      blocked &&
      !original &&
      !initialLock &&
      (!prior || prior.receipt.status === 'rejected') &&
      (!!edit.manual.vendorCode || !!edit.manual.barcode);
    const warning =
      plan?.issues[0] ??
      (!info && preview
        ? edit.subjectId
          ? 'Загрузите требования WB'
          : 'Выберите предмет WB'
        : '');
    const hint = hints.get(p.categoryKey);
    const target = plan?.upload?.variants[0];
    return {
      item,
      edit,
      info,
      vendor,
      codes,
      match,
      locked,
      prior,
      blocked,
      correction,
      hint,
      warning,
      search: articleKey(
        [p.offerId, p.name, p.sku, p.brand, vendor, ...p.barcodes, ...codes].join(' '),
      ),
      issues: plan?.issues.length ?? 0,
      price: target?.sizes[0].price,
      photos: plan?.photos.length ?? 0,
      transferred:
        plan?.fields.filter((field) => field.value && field.origin === 'ozon').length ?? 0,
      warnings: plan?.warnings.length ?? 0,
      canCreate: !!target && !blocked && !warning,
    };
  });
  // Two offers mapping to a single WB identity need a decision, even when the catalog spans pages.
  const repeated = duplicateKeys(
    sources
      .filter((row) => !row.blocked && !row.item.product.archived)
      .map((row) => ({ id: row.item.product.id, vendor: row.vendor, codes: row.codes })),
  );
  const rows = sources.map((row) => ({ ...row, duplicate: repeated.get(row.item.product.id) }));
  return { rows, categories };
}

export function prepareSelection(
  rows: ReviewRow[],
  preview: Preview,
): { rows: TransferSelection[]; warnings: string[][]; subjects: string[] } {
  const warnings: string[][] = [];
  const data = rows.map((row) => {
    const { item, edit, info, prior } = row;
    const plan = planProduct(item.product, edit, info, preview.today);
    if (!row.canCreate || !plan.upload || plan.issues.length)
      throw new Error('Уточните поля «' + item.product.offerId + '».');
    warnings.push(plan.warnings);
    return {
      ...item,
      edit,
      upload: plan.upload,
      photos: plan.photos,
      rejectedRevision: prior?.receipt.status === 'rejected' ? prior.revision : undefined,
    };
  });
  return { rows: data, warnings, subjects: rows.map((r) => r.info?.subject.name ?? '') };
}
