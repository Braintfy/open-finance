// PURPOSE: Project saved storefront values into comparable package measurements and editable catalog fields.
import { wbBarcode } from '../product-transfer/barcodes';
import { description, measurements } from '../product-transfer/ozon-fields';
import type { Product } from './history-cards';
import { siteText } from './site-privacy';
import { ExportIssue } from './types';

type Attribute = Product['attributes'][number];

// Stored site fields have already passed siteCopy. Apply its link policy again after decoding HTML.
// Never copy a URL to the private viewer, a seller-only file or an authenticated media endpoint.
export function catalogText(value: string) {
  if (value.length > 512 * 1024)
    throw new ExportIssue(
      'Слишком длинное поле карточки. Возьмите исходные данные из ZIP версии.',
      413,
    );
  const clean = value.replace(/[\p{Cc}\p{Cs}\uFFFE\uFFFF]/gu, (c) =>
    /[\t\r\n]/.test(c) ? c : ' ',
  );
  if (
    /(?:\/api\/ozon-export\b|(?:^|[\s"'=\/])private\/|file:\/\/|\b(?:authorization|api[-_ ]?key|access[-_ ]?token|password)\s*[:=])/i.test(
      clean,
    ) ||
    (clean.includes('@') && /[\w.+-]{1,64}@[\w.-]{1,240}\.[a-z]{2,}/i.test(clean))
  )
    return '[ссылка скрыта]';
  return siteText(clean);
}

export function descriptionText(p: Product) {
  return catalogText(description(p.description, []));
}

export function contentAttribute(a: Attribute) {
  return (
    !['21841', '21837', '21845', '11254'].includes(a.id) &&
    !/(?:фото|видео|изображени|ссылка|rich[-_ ]?content|рич[-_ ]?контент|e-?mail|^телефон|контакт|пароль|токен|api[-_ ]?key|password|secret)/i.test(
      a.name,
    )
  );
}

// Do not pick the first of several conflicting values as the brand, country or customs code.
export function singleField(p: Product, label: RegExp, id?: string) {
  const values = new Set<string>();
  for (const a of p.attributes) {
    if (a.source !== 'attributes' || !(a.id === id || label.test(a.name.trim()))) continue;
    for (const raw of a.values) {
      if (raw.length > 1024) return '';
      const value = catalogText(raw).trim();
      if (value && !value.includes('[ссылка скрыта]')) values.add(value);
    }
  }
  return values.size === 1 ? [...values][0] : '';
}

export function brand(p: Product) {
  return singleField(p, /^(?:бренд|торговая марка)$/i, '85');
}

export function countryOfOrigin(p: Product) {
  return singleField(p, /^страна[- ](?:изготовитель|производства|происхождения)$/i);
}

export function packaging(p: Product, notes: string[] = []) {
  const d = p.dimensions;
  return measurements(
    {
      depth: d?.depth,
      width: d?.width,
      height: d?.height,
      dimension_unit: d?.unit,
      weight: d?.weight,
      weight_unit: d?.weightUnit,
    },
    {},
    notes,
  );
}

export function roundedUp(value: number | null, scale = 1000) {
  return value == null ? null : Math.ceil(Number((value * scale).toPrecision(15))) / scale;
}

export function barcodeCandidates(p: Product) {
  const systemIds = new Set([p.productId, ...p.skus]);
  return [
    ...new Set(p.barcodes.map((s) => s.trim()).filter((s) => wbBarcode(s) && !systemIds.has(s))),
  ];
}

// Compare across the authorized version, including cards omitted from this particular batch.
export function catalogConflicts(products: Product[]) {
  return {
    barcodes: repeatedCodes(products, barcodeCandidates),
    offers: repeatedCodes(products, (p) => [p.offerId.trim()]),
  };
}
export type CatalogConflicts = ReturnType<typeof catalogConflicts>;

function repeatedCodes(products: Product[], select: (p: Product) => string[]) {
  const seen = new Set<string>(),
    duplicates = new Set<string>();
  for (const p of products) {
    for (const value of select(p)) {
      if (seen.has(value)) duplicates.add(value);
      seen.add(value);
    }
  }
  return duplicates;
}

// These are draft values, never a WB API payload. A WB subject and its requirements belong to WB.
export function wbFields(p: Product) {
  const notes: string[] = [];
  const vendorCode = catalogText(p.offerId);
  const title = catalogText(p.name).trim();
  const maker = brand(p);
  const body = descriptionText(p);
  const barcodes = barcodeCandidates(p);
  const country = countryOfOrigin(p);
  const code = singleField(p, /^(?:код )?тн\s*вэд(?: еаэс)?$/i).replace(/[.\s]/g, '');
  const tnved = /^\d{10}$/.test(code) ? code : '';
  if (p.archived) notes.push('В архиве Ozon.');
  if (p.discounted) notes.push('Уценка Ozon.');
  if (
    !vendorCode.trim() ||
    vendorCode !== p.offerId ||
    vendorCode !== vendorCode.trim() ||
    vendorCode.length > 72
  )
    notes.push('Проверьте артикул продавца (до 72 знаков).');
  if (!title || title.length > 60) notes.push('Укажите название до 60 знаков.');
  if (!maker) notes.push('Проверьте бренд.');
  if (!body || body.length > 1000) notes.push('Сверьте длину описания с лимитом предмета.');
  if (p.description.length > 100_000)
    notes.push('Сокращено до 100 000 знаков. Полный текст в ZIP.');
  if (/(?:https?:\/\/|www\.|ozon|wildberries|озон|\[ссылка скрыта\])/i.test(body))
    notes.push('Проверьте ссылки и названия площадок.');
  if (p.barcodes.length !== barcodes.length)
    notes.push('Исключены повторы, служебные или неподходящие баркоды.');
  if (!barcodes.length) notes.push('Уточните баркод.');
  if (!tnved) notes.push('Проверьте ТН ВЭД.');
  const { lengthCm, widthCm, heightCm, weightKg } = packaging(p, notes);
  const length = roundedUp(lengthCm, 1),
    width = roundedUp(widthCm, 1),
    height = roundedUp(heightCm, 1);
  const weight = roundedUp(weightKg);
  if (length !== lengthCm || width !== widthCm || height !== heightCm || weight !== weightKg)
    notes.push('Размеры или вес округлены вверх.');
  return {
    vendorCode,
    title,
    brand: maker,
    description: body,
    barcodes,
    country,
    tnved,
    length,
    width,
    height,
    weight,
    notes,
  };
}
