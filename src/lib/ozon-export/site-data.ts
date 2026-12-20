// PURPOSE: Select storefront fields explicitly. Never forward author identity, private answers, net costs or seller-only data.
import type { ExportProduct } from './products';
import { id } from '../product-transfer/ozon-fields';
import { confirmedDelivery, reviewRestriction } from './review-visibility';
import type { ImportedReview } from './review-csv';
import type { ExportReview } from './reviews';
import type { Gallery } from './attachments';
import type { CatalogIndex } from './catalog-index';
import { asRow } from './product-source';
import { countOf } from './review-api';
import { siteCopy, siteText } from './site-privacy';

function scalar(value: unknown) {
  return typeof value === 'number' || typeof value === 'string' ? String(value) : null;
}

function dimensions(
  props: Record<string, unknown>,
  info: Record<string, unknown>,
  warnings: string[],
) {
  const axes = ['width', 'height', 'depth'] as const;
  const read = (source: Record<string, unknown>, key: string) =>
    scalar(source[key])?.trim() || null;
  const primary = axes.some((axis) => read(props, axis)) ? props : info;
  const unit = read(primary, 'dimension_unit');
  const same = unit?.toLowerCase() === read(info, 'dimension_unit')?.toLowerCase();
  const missing = axes.some((axis) => !read(primary, axis) && read(info, axis));
  const fallback = missing && !same && axes.every((axis) => read(info, axis));
  if (missing && !same)
    warnings.push('У размеров разные единицы измерения. Проверьте габариты товара.');
  const axis = (key: string) =>
    fallback ? read(info, key) : (read(primary, key) ?? (same ? read(info, key) : null));
  const weight = read(props, 'weight') ? props : info;
  return {
    width: axis('width'),
    height: axis('height'),
    depth: axis('depth'),
    unit: fallback ? read(info, 'dimension_unit') : unit,
    weight: read(weight, 'weight'),
    weightUnit: read(weight, 'weight_unit'),
  };
}

export function siteProduct(
  item: ExportProduct,
  media: Gallery,
  warnings: string[] = item.warnings,
) {
  const info = asRow(item.raw.info) ? item.raw.info : {};
  const props = asRow(item.raw.attributes) ? item.raw.attributes : {};
  const price = asRow(item.raw.prices) && asRow(item.raw.prices.price) ? item.raw.prices.price : {};
  const codes = [info.barcodes, info.barcode, props.barcodes, props.barcode]
    .flat()
    .filter((s): s is string => typeof s === 'string' && !!s);
  const {
    productId,
    offerId,
    skus,
    name,
    description,
    archived,
    groupId,
    discounted,
    categoryPath,
    attributes,
  } = item;
  return siteCopy(
    {
      productId,
      offerId,
      skus,
      name,
      description,
      barcodes: [...new Set(codes)],
      archived,
      discounted: discounted ?? false,
      groupId: groupId ?? null,
      categoryPath: categoryPath ?? [],
      categoryId: scalar(info.description_category_id ?? props.description_category_id),
      typeId: scalar(info.type_id ?? props.type_id),
      price: scalar(price.price ?? info.price),
      oldPrice: scalar(price.old_price ?? info.old_price),
      currency: scalar(price.currency_code ?? info.currency_code),
      dimensions: dimensions(props, info, warnings),
      defaultAttributeIds: Array.isArray(props.attributes_with_defaults)
        ? props.attributes_with_defaults.map(id).filter(Boolean)
        : [],
      attributes: attributes ?? [],
      ...media,
      published: false,
    },
    warnings,
  );
}

export function siteReview(
  item: ExportReview | ImportedReview,
  link: ReturnType<CatalogIndex['match']>,
  media: Gallery,
  warnings: string[] = item.warnings,
) {
  if (reviewRestriction(item)) throw new Error('Restricted review cannot become a site draft');
  const { id, sku, rating, text, publishedAt, isRatingParticipant, replies } = item;
  const csv = 'offerId' in item ? item : undefined;
  const details = asRow(item.raw.info) ? item.raw.info : {};
  const row = asRow(item.raw.list) ? item.raw.list : {};
  const current = (key: string) =>
    scalar(Object.hasOwn(details, key) ? details[key] : row[key]) ?? '';
  return siteCopy(
    {
      id,
      ...link,
      sku,
      rating,
      text,
      publishedAt,
      isRatingParticipant,
      deliveryConfirmed: confirmedDelivery(item.orderStatus),
      advantages: csv?.advantages ?? current('advantages'),
      disadvantages: csv?.disadvantages ?? current('disadvantages'),
      likes:
        csv?.likes ??
        countOf(details.likes_amount ?? row.likes_amount ?? details.likes ?? row.likes),
      dislikes:
        csv?.dislikes ??
        countOf(details.dislikes_amount ?? row.dislikes_amount ?? details.dislikes ?? row.dislikes),
      replies: replies.map(({ id, parentId, text, publishedAt, isOwner, isOfficial }) => ({
        id,
        parentId,
        text,
        publishedAt,
        isOwner,
        isOfficial,
      })),
      ...media,
      published: false,
    },
    warnings,
  );
}

export type SiteProduct = ReturnType<typeof siteProduct>;
export type SiteReview = ReturnType<typeof siteReview>;

// CSV is a human-readable view. JSON retains exact strings, including leading zeros.
export function csvRow(values: unknown[]) {
  return (
    values
      .map((value) => {
        const s = siteText(String(value ?? '').replaceAll('\0', ''));
        const prefix =
          /^[\s\u200b\ufeff]*[=+\-@＝＋－＠]/u.test(s) ||
          /^[\t\n\r]/.test(s) ||
          /^0\d+$|^\d{15,}$/.test(s)
            ? "'"
            : '';
        return '"' + prefix + s.replaceAll('"', '""') + '"';
      })
      .join(';') + '\r\n'
  );
}
const mediaColumns = [
  'Фото',
  'Видео',
  'Ссылки на фото',
  'Ссылки на видео',
  'Дополнительные ссылки по файлам',
  'Примечания',
];
function mediaCells(gallery: Gallery, warnings: string[]) {
  return [
    ...(['file', 'url'] as const).flatMap((key) =>
      [gallery.photos, gallery.videos].map((items) => items.map((i) => i[key] ?? '').join('\n')),
    ),
    JSON.stringify(
      [...gallery.photos, ...gallery.videos].flatMap(({ file, alternateUrls }) =>
        file && alternateUrls?.length ? [{ file, alternateUrls }] : [],
      ),
    ),
    warnings.join('\n'),
  ];
}

export const productHeader = [
  'ID товара',
  'Артикул',
  'SKU',
  'Название',
  'Описание',
  'Категория',
  'ID модели',
  'Штрихкоды',
  'Цена',
  'Старая цена',
  'Валюта',
  'В архиве',
  'Уценка',
  'Габариты и вес',
  'Характеристики',
  ...mediaColumns,
];
export function productRow(p: SiteProduct, warnings: string[]) {
  return csvRow([
    p.productId,
    p.offerId,
    p.skus.join('\n'),
    p.name,
    p.description,
    p.categoryPath.join(' / '),
    p.groupId,
    p.barcodes.join('\n'),
    p.price,
    p.oldPrice,
    p.currency,
    p.archived ? 'Да' : 'Нет',
    p.discounted ? 'Да' : 'Нет',
    JSON.stringify(p.dimensions),
    JSON.stringify(p.attributes),
    ...mediaCells(p, warnings),
  ]);
}
export const reviewHeader = [
  'ID отзыва',
  'ID товара',
  'Артикул',
  'SKU',
  'Привязка',
  'Оценка',
  'Дата публикации',
  'Текст отзыва',
  'Достоинства',
  'Недостатки',
  'Нравится',
  'Не нравится',
  'Получение подтверждено',
  'Опубликованные ответы',
  ...mediaColumns,
];
export function reviewRow(r: SiteReview, warnings: string[]) {
  return csvRow([
    r.id,
    r.productId,
    r.offerId,
    r.sku,
    r.matchedBy,
    r.rating,
    r.publishedAt,
    r.text,
    r.advantages,
    r.disadvantages,
    r.likes,
    r.dislikes,
    r.deliveryConfirmed ? 'Да' : 'Проверить',
    JSON.stringify(r.replies),
    ...mediaCells(r, warnings),
  ]);
}
