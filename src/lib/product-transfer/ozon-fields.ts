// PURPOSE: Normalize Ozon Seller data for comparison with WB. No storage, HTTP or inferred stock.
import { cleanPlainTextBody } from '@/lib/inbox/clean-text';
import { isTransferPhoto } from './wb-photo';

export type SourceProduct = {
  id: string;
  offerId: string;
  sku: string;
  name: string;
  brand: string;
  description: string;
  category: string;
  categoryKey: string;
  price: number | null;
  currency: string;
  lengthCm: number | null;
  widthCm: number | null;
  heightCm: number | null;
  weightKg: number | null;
  barcodes: string[];
  photos: string[];
  attributes: { name: string; values: string[] }[];
  archived: boolean;
  status?: string;
  groupId?: string;
  warnings: string[];
};

export type OzonRow = Record<string, unknown>;

export function rows(value: unknown): OzonRow[] {
  return Array.isArray(value)
    ? value.filter((v): v is OzonRow => !!v && typeof v === 'object' && !Array.isArray(v))
    : [];
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

// int64 values are also returned as decimal strings. Never join two rounded JS numbers.
export function id(value: unknown): string {
  if (typeof value === 'number')
    return Number.isSafeInteger(value) && value > 0 ? String(value) : '';
  const s = text(value);
  return /^[1-9]\d{0,18}$/.test(s) ? s : '';
}

function strings(...values: unknown[]): string[] {
  return [
    ...new Set(
      values
        .flatMap((v) => (Array.isArray(v) ? v : [v]))
        .map(text)
        .filter(Boolean),
    ),
  ];
}

function positive(value: unknown): number | null {
  const raw = typeof value === 'number' ? String(value) : text(value).replace(',', '.');
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return null;
  const n = Number(raw);
  return n > 0 && n <= Number.MAX_SAFE_INTEGER ? n : null;
}

export function measurements(source: OzonRow, info: OzonRow, warnings: string[]) {
  const distance = (key: 'depth' | 'width' | 'height') => {
    const origin = positive(source[key]) ? source : info;
    const size = positive(origin[key]);
    if (!size) return null;
    switch (text(origin.dimension_unit).toLowerCase()) {
      case 'mm':
        return size / 10;
      case 'cm':
        return size;
      case 'm':
        return size * 100;
      case 'in':
        return size * 2.54;
      default:
        return null;
    }
  };
  const origin = positive(source.weight) ? source : info;
  const weight = positive(origin.weight);
  let weightKg: number | null = null;
  if (weight) {
    switch (text(origin.weight_unit).toLowerCase()) {
      case 'kg':
        weightKg = weight;
        break;
      case 'g':
        weightKg = weight / 1000;
        break;
      case 'lb':
        weightKg = weight * 0.45359237;
        break;
    }
  }
  const sizes = {
    lengthCm: distance('depth'),
    widthCm: distance('width'),
    heightCm: distance('height'),
    weightKg,
  };
  if (Object.values(sizes).includes(null)) {
    warnings.push(
      'Проверьте вес и размеры упаковки. Часть значений или единиц измерения не указана.',
    );
  }
  return sizes;
}

export function isSourceImage(link: string): boolean {
  if (link.length > 2048 || /[\s\\]/.test(link)) return false;
  try {
    const url = new URL(link);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.port &&
      /\.ozone?\.ru$/.test(url.hostname)
    );
  } catch {
    return false;
  }
}

// The seller description may contain HTML. Keep paragraphs in the plain-text WB field.
export function description(value: unknown, warnings: string[]): string {
  const raw = text(value);
  if (raw.length > 100_000) warnings.push('Описание Ozon обрезано до 100 000 символов.');
  return cleanPlainTextBody(
    raw
      .slice(0, 100_000)
      .replace(/<\s*\/?(?:br|p|li|div|ul|ol|h[1-6])\b[^<>]*>/gi, '\n')
      .replace(/<\/?[a-z][^<>]*>/gi, ''),
  );
}

const commonNames = new Map([
  ['85', 'Бренд'],
  ['4180', 'Название'],
  ['4191', 'Аннотация'],
  ['8229', 'Тип'],
]);

function namedAttributes(source: OzonRow, names: Map<string, string>, warnings: string[]) {
  const attributes = [
    ...rows(source.attributes),
    ...rows(source.complex_attributes).flatMap((a) => rows(a.attributes)),
  ];
  const result = new Map<string, Set<string>>();
  let unknown = false;
  let skipped = false;
  let longValue = false;
  if (attributes.length > 500)
    warnings.push('Ozon вернул больше 500 характеристик. Проверьте остальные в кабинете.');
  for (const attr of attributes.slice(0, 500)) {
    const code = id(attr.id);
    const label = names.get(code) || text(attr.name) || commonNames.get(code);
    if (!label && !code) {
      skipped = true;
      continue;
    }
    if (!label) unknown = true;
    const name = label || 'Характеристика Ozon №' + code;
    const values = result.get(name) ?? new Set<string>();
    for (const item of rows(attr.values)) {
      const value = text(item.value);
      if (value.length > 100_000) longValue = true;
      if (value) values.add(value.slice(0, 100_000));
      else if (id(item.dictionary_value_id)) skipped = true;
    }
    if (values.size) result.set(name, values);
  }
  if (unknown)
    warnings.push('Некоторые характеристики Ozon указаны по номеру. Сопоставьте их вручную.');
  if (skipped) warnings.push('У части характеристик Ozon нет названия или текстового значения.');
  if (longValue)
    warnings.push('Значения длиннее 100 000 символов обрезаны. Проверьте их в кабинете.');
  return Array.from(result, ([name, values]) => ({ name, values: [...values] }));
}

export function categoryIds(info: OzonRow, source: OzonRow) {
  const categoryId = id(source.description_category_id) || id(info.description_category_id);
  const typeId = id(source.type_id) || id(info.type_id);
  return { categoryId, typeId, key: categoryId && typeId ? categoryId + ':' + typeId : '' };
}

export function sourceProduct(
  stub: OzonRow,
  detail: OzonRow | undefined,
  specs: OzonRow | undefined,
  categories: Map<string, string>,
  names: Map<string, string>,
  archived: boolean,
): SourceProduct {
  const info = detail ?? {};
  const source = specs ?? {};
  const productId = id(stub.product_id);
  const warnings: string[] = [];
  if (!detail) warnings.push('Нет данных карточки Ozon. Проверьте цену, артикул и фотографии.');
  if (!specs) warnings.push('Ozon не вернул характеристики товара.');
  if (stub.is_discounted || info.is_discounted)
    warnings.push('Товар уценён на Ozon. Проверьте, нужно ли его переносить.');
  const attributes = namedAttributes(source, names, warnings);
  const field = (pattern: RegExp) => attributes.find((a) => pattern.test(a.name))?.values[0] ?? '';
  const { key, categoryId } = categoryIds(info, source);
  const category =
    categories.get(key) || field(/^(тип|тип товара)$/i) || categories.get(categoryId) || '';
  if (!category) warnings.push('Не удалось определить категорию Ozon.');
  const images = strings(info.primary_image, source.primary_image, info.images, source.images);
  const allowed = images.filter(isSourceImage);
  if (allowed.length < images.length)
    warnings.push('Пропущены фотографии без прямой HTTPS-ссылки на домен Ozon.');
  if (allowed.length > 100)
    warnings.push('Показаны первые 100 фотографий. Проверьте остальные в кабинете.');
  const photos = allowed.slice(0, 100);
  if (photos.some((link) => !isTransferPhoto(link)))
    warnings.push('Часть фотографий доступна только для просмотра. Их ссылки не подходят для WB.');
  const statusInfo = rows([info.statuses, info.status])[0];
  const status =
    text(statusInfo?.status_name) || text(statusInfo?.state_name) || text(statusInfo?.status);
  const groupId = rows([info.model_info, source.model_info])
    .map((item) => id(item.model_id))
    .find(Boolean);
  if (statusInfo?.is_created === false || statusInfo?.moderate_status === 'declined') {
    warnings.push('Проверьте статус карточки Ozon перед переносом.');
  }
  // /v3/product/info/list.price is denominated in currency_code. Never substitute old_price,
  // min_price, a promo price or a default currency when it is absent.
  const price = positive(info.price);
  const currency = text(info.currency_code).toUpperCase();
  if (!price) warnings.push('Нет корректной цены Ozon. Укажите цену для WB.');
  if (price && currency !== 'RUB')
    warnings.push('Уточните цену в рублях. Валюта Ozon отличается или не указана.');
  return {
    id: productId,
    offerId: text(stub.offer_id) || text(info.offer_id) || text(source.offer_id),
    sku:
      id(info.sku) ||
      id(source.sku) ||
      rows(info.sources)
        .map((s) => id(s.sku))
        .find(Boolean) ||
      '',
    name: text(info.name) || text(source.name) || field(/^название( товара)?$/i),
    description: description(
      field(/^аннотация$/i) || field(/^описание( товара)?$/i) || text(info.description),
      warnings,
    ),
    brand: field(/^(бренд|торговая марка)$/i) || text(info.brand),
    category,
    categoryKey: key || 'product-' + productId,
    price,
    currency,
    ...measurements(source, info, warnings),
    barcodes: strings(info.barcodes, info.barcode, source.barcodes, source.barcode),
    photos,
    attributes,
    archived:
      archived ||
      stub.archived === true ||
      info.is_archived === true ||
      info.is_autoarchived === true,
    status: status || undefined,
    groupId,
    warnings,
  };
}
