// PURPOSE: Shared matching, duplicate guards and draft changes, without network or credentials.
import type { WbCard, WbSubject, WbUpload } from './wb-client';
import { preservePermitSlots } from './documents';
import { checkMarkingEdit } from './fields';
import {
  blankEdit,
  type CatalogItem,
  type Draft,
  type JournalRow,
  type ProductEdit,
  type SubjectInfo,
  type TransferTemplate,
} from './model';

export function articleKey(value: string) {
  return value
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function cardIndex(cards: WbCard[]) {
  const vendors = new Map<string, WbCard[]>();
  const barcodes = new Map<string, WbCard>();
  const ambiguousBarcodes = new Set<string>();
  for (const card of cards) {
    const key = articleKey(card.vendorCode);
    if (key) {
      const matches = vendors.get(key) ?? [];
      matches.push(card);
      vendors.set(key, matches);
    }
    for (const size of card.sizes) {
      for (const barcode of size.barcodes) {
        const key = barcode.trim();
        if (!key) continue;
        const prior = barcodes.get(key);
        if (prior && prior.nmId !== card.nmId) ambiguousBarcodes.add(key);
        barcodes.set(key, card);
      }
    }
  }
  return { vendors, barcodes, ambiguousBarcodes };
}
export type CardIndex = ReturnType<typeof cardIndex>;

export function existingCard(index: CardIndex, offer: string, vendor: string, codes: string[]) {
  return (
    index.vendors.get(articleKey(offer))?.[0] ??
    index.vendors.get(articleKey(vendor))?.[0] ??
    codes.map((code) => index.barcodes.get(code.trim())).find(Boolean)
  );
}

export function duplicateKeys(rows: { id: string; vendor: string; codes: string[] }[]) {
  const seen = new Map<string, string>();
  const result = new Map<string, string>();
  for (const row of rows) {
    for (const key of [
      'a:' + articleKey(row.vendor),
      ...row.codes.map((code) => 'b:' + code.trim()),
    ]) {
      if (key.length === 2) continue;
      const first = seen.get(key);
      if (first) {
        const hint = key.startsWith('a:') ? 'Повторяется артикул продавца' : 'Повторяется баркод';
        result.set(first, hint);
        result.set(row.id, hint);
      }
      seen.set(key, row.id);
    }
  }
  return result;
}

export function barcodeList(upload: WbUpload | null) {
  return (
    upload?.variants.flatMap((variant) => variant.sizes.flatMap((size) => size.skus ?? [])) ?? []
  );
}

// Evidence from an existing listing can suggest an equivalent subject. Never select it silently.
export function subjectHints(items: CatalogItem[], index: CardIndex, subjects: WbSubject[]) {
  const known = new Map(subjects.map((s) => [s.id, s]));
  const votes = new Map<string, Set<number>>();
  const exact = new Map(subjects.map((s) => [articleKey(s.name), s]));
  const result = new Map<string, WbSubject>();
  for (const { product } of items) {
    const matches = index.vendors.get(articleKey(product.offerId)) ?? [];
    const set = votes.get(product.categoryKey) ?? new Set<number>();
    for (const card of matches) if (!card.trash) set.add(card.subjectId);
    votes.set(product.categoryKey, set);
    const sameName = exact.get(articleKey(product.category));
    if (sameName) result.set(product.categoryKey, sameName);
  }
  for (const [key, ids] of votes) {
    if (ids.size > 1) result.delete(key);
    else if (ids.size === 1) {
      const hint = known.get([...ids][0]);
      if (hint) result.set(key, hint);
    }
  }
  return result;
}

export function editFor(item: CatalogItem, draft: Draft): ProductEdit {
  const edit = draft.edits[item.product.id] ?? blankEdit();
  return { ...edit, subjectId: edit.subjectId ?? draft.subjects[item.product.categoryKey] };
}

export function withSubject(edit: ProductEdit, subjectId?: number): ProductEdit {
  if (edit.subjectId === subjectId) return edit;
  // A new subject can have incompatible document/marking rules and characteristic IDs.
  const manual = Object.fromEntries(
    Object.entries(edit.manual).filter(
      ([key]) => !/^(c\d+|doc\w+|techSize|wbSize|gtin|kizMarked)$/.test(key),
    ),
  );
  return { subjectId, manual, template: {}, photos: edit.photos };
}

export function replaceTemplate(
  edit: ProductEdit,
  template?: TransferTemplate,
  info?: SubjectInfo,
): ProductEdit {
  const incoming = { ...template?.values };
  const manual = preservePermitSlots(edit.manual, edit.template, incoming);
  return checkMarkingEdit(
    edit,
    {
      ...edit,
      manual,
      template: incoming,
      replace: template?.replace,
      templateName: template?.name,
    },
    info,
  );
}

export function applyTemplate(
  draft: Draft,
  items: CatalogItem[],
  template: TransferTemplate,
  compatible?: ReadonlySet<number>,
  infos?: Readonly<Record<number, SubjectInfo>>,
) {
  const edits = { ...draft.edits };
  let applied = 0;
  for (const item of items) {
    const edit = editFor(item, draft);
    if (
      !edit.subjectId ||
      (edit.subjectId !== template.subjectId && !compatible?.has(edit.subjectId))
    )
      continue;
    edits[item.product.id] = replaceTemplate(edit, template, infos?.[edit.subjectId]);
    applied++;
  }
  return { draft: { ...draft, edits }, applied };
}

export function journalIndex(rows: JournalRow[]) {
  return new Map(
    rows
      .filter(({ receipt }) => receipt.status !== 'rejected')
      .map((row) => [row.receipt.productId, row]),
  );
}

export function stockBlock(row: JournalRow): string | null {
  const r = row.receipt;
  if (r.status !== 'created' || !r.chrtId || !r.nmId) return 'Дождитесь создания карточки';
  if (r.stock && r.stock.status !== 'failed') return 'Остаток уже отправлен. Повтор отключён';
  if (!['verified', 'manual'].includes(r.media) || !r.photoCount)
    return 'Проверьте фотографии на WB';
  if (r.documentStatus === 'rejected')
    return 'WB не одобрил карточку. Проверьте документы, ТН ВЭД и маркировку';
  if (r.documentStatus === 'pending' || (r.hasDocuments && r.documentStatus !== 'approved'))
    return 'Дождитесь проверки документов на WB';
  return null;
}

export function plural(n: number, one = 'товар', few = 'товара', many = 'товаров') {
  const c = n % 100;
  const u = c % 10;
  return (
    String(n) + ' ' + (c >= 11 && c <= 14 ? many : u === 1 ? one : u >= 2 && u <= 4 ? few : many)
  );
}
