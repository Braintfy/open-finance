// PURPOSE: Yield full Ozon offers for site import, independent of the WB planner and its field limits.
import { ExportIssue } from './types';
import type { OzonClient } from '../marketplaces/ozon/client';
import { id, rows, text } from '../product-transfer/ozon-fields';
import { ProductLabels, type ExportAttribute } from './product-labels';
import { productMedia } from './product-media';
import { productExtras } from './product-extras';
import {
  asRow,
  markdownDetails,
  offerPages,
  productDescription,
  productParts,
  ProductSource,
  type ProductClock,
  type ProductParts,
} from './product-source';

export type ExportProduct = {
  productId: string;
  offerId: string;
  skus: string[];
  archived: boolean;
  name: string;
  description: string;
  photos: string[];
  videos: string[];
  raw: Record<string, unknown>;
  warnings: string[];
  categoryPath?: string[];
  attributes?: ExportAttribute[];
  discounted?: boolean;
  groupId?: string;
};

function article(parts: ProductParts) {
  for (const row of Object.values(parts)) {
    if (row && typeof row.offer_id === 'string' && row.offer_id.trim()) return row.offer_id;
  }
  return '';
}

export function identifiers(parts: Partial<ProductParts>) {
  // A discounted offer can point to a different product's SKU. Do not reassign its reviews.
  const skus = new Set<string>();
  const add = (value: unknown) => {
    if (value == null || value === '' || value === 0 || value === '0') return;
    const key = id(value);
    if (!key)
      throw new ExportIssue(
        'Не удалось прочитать точный SKU Ozon. Проверьте формат идентификатора.',
      );
    skus.add(key);
  };
  for (const record of Object.values(parts)) {
    if (!record) continue;
    add(record.sku);
    add(record.fbo_sku);
    add(record.fbs_sku);
    for (const child of rows(record.sources)) add(child.sku);
    for (const child of rows(asRow(record.stocks) ? record.stocks.stocks : record.stocks))
      add(child.sku);
  }
  return [...skus];
}

function firstText(...values: unknown[]) {
  return values.find((value): value is string => typeof value === 'string' && !!value.trim()) ?? '';
}

const unavailable = {
  info: 'Нет подробных сведений о карточке Ozon.',
  attributes: 'Ozon не вернул характеристики товара.',
  pictures: 'Недоступна отдельная галерея Ozon. Проверьте фотографии.',
  prices: 'Ozon не вернул подробные данные о ценах.',
  stocks: 'Ozon не вернул остатки. Не считайте их нулевыми.',
} as const;

export function prepareOffer(productId: string, parts: ProductParts) {
  const skus = identifiers(parts);
  const offerId = article(parts);
  const discounted = parts.list.is_discounted === true || parts.info?.is_discounted === true;
  return { productId, offerId, parts, skus, discounted };
}

export async function* exportProducts(
  client: OzonClient,
  signal: AbortSignal,
  includePrivate = true,
  clock?: ProductClock,
): AsyncGenerator<ExportProduct> {
  const source = new ProductSource(client, signal, clock);
  const labels = new ProductLabels(source);
  for await (const { visibility, pending } of offerPages(source)) {
    const details = await productParts(source, pending, visibility);
    const originals = Array.from(details, ([productId, parts]) => prepareOffer(productId, parts));
    const offers = await productExtras(source, originals, includePrivate);
    const discountedSkus = includePrivate
      ? originals.filter((o) => o.discounted).flatMap((o) => o.skus)
      : [];
    const markdowns = await markdownDetails(source, [...new Set(discountedSkus)]);

    // Keep backpressure from the archive writer. The shared Seller client applies its account limiter.
    for (let start = 0; start < offers.length; start += 4) {
      source.check();
      const batch = offers.slice(start, start + 4);
      const descriptions = await Promise.all(
        batch.map((o) => productDescription(source, o.productId, o.offerId)),
      );
      for (const [index, offer] of batch.entries()) {
        source.check();
        const { productId, parts, skus, discounted, warnings, extra } = offer;
        const { list, info, attributes: specs, pictures } = parts;
        for (const key of Object.keys(unavailable) as (keyof typeof unavailable)[]) {
          if (!parts[key]) warnings.add(unavailable[key]);
        }
        const full = descriptions[index];
        const offerId = offer.offerId || text(full?.offer_id);
        if (!offerId) warnings.add('Нет артикула продавца.');
        if (!skus.length) warnings.add('Нет SKU для сопоставления отзывов.');
        if (!full) warnings.add('Отдельное описание Ozon недоступно.');
        if (Array.isArray(pictures?.errors) && pictures.errors.length)
          warnings.add(
            'Ozon сообщил об ошибках загрузки изображений. Подробности сохранены в галерее.',
          );
        const { attributes, categoryPath, ...taxonomy } = await labels.describe(parts, warnings);
        const field = (code: string, pattern: RegExp) =>
          attributes
            .find((f) => f.id === code || pattern.test(f.name))
            ?.values.find((v) => v.trim());
        const name = firstText(
          info?.name,
          specs?.name,
          full?.name,
          field('4180', /^название( товара)?$/i),
        );
        const description = firstText(
          full?.description,
          info?.description,
          specs?.description,
          field('4191', /^аннотация|^описание( товара)?$/i),
        );
        if (!name) warnings.add('Ozon не вернул название товара.');
        if (!description) warnings.add('Нет текста описания товара.');
        const markdown = discounted ? rows(skus.map((s) => markdowns.get(s))) : [];
        if (includePrivate && discounted && !markdown.length)
          warnings.add('Нет подробных сведений об уценке.');
        const media = productMedia(
          rows([info, specs, pictures, list, full]),
          attributes,
          description,
          warnings,
        );
        if (!media.photos.length) warnings.add('Нет доступных фотографий товара.');
        const groupId = rows([info?.model_info, specs?.model_info])
          .map((row) => id(row.model_id))
          .find(Boolean);
        source.check();
        yield {
          productId,
          offerId,
          skus,
          name,
          description,
          discounted,
          groupId,
          archived:
            visibility === 'ARCHIVED' ||
            list.archived === true ||
            info?.is_archived === true ||
            info?.is_autoarchived === true,
          ...media,
          attributes,
          categoryPath,
          raw: {
            ...parts,
            description: full,
            discounted: markdown,
            ...taxonomy,
            ...(includePrivate && extra),
          },
          warnings: [...warnings],
        };
      }
    }
  }
}
