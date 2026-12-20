// PURPOSE: Resolve related SKUs, then join optional private Ozon records to their verified owners.
import { isDeepStrictEqual } from 'node:util';
import { FBS_STOCKS_SKU_CHUNK } from '../marketplaces/ozon/endpoints';
import { id, type OzonRow } from '../product-transfer/ozon-fields';
import { asRow, cursor, type ProductSource } from './product-source';
import { ExportIssue } from './types';

export const lineageWarning =
  'Не все связи SKU удалось проверить. Проверьте сопоставление отзывов с товарами.';
const unavailable = {
  relatedSkus: lineageWarning,
  fbsStocks: 'Разбивка остатков FBS по складам может быть неполной.',
  fboStocks: 'Аналитика остатков FBO по складам может быть неполной.',
  contentRatings: 'Нет полного рейтинга контента Ozon.',
};
type Kind = keyof typeof unavailable;
type Identity = { productId: string; offerId: string; skus: string[] };
type Extra = Record<Kind, OzonRow[]>;

// These methods are independent of the base catalog. Preserve valid pages on a later failure.
async function collect(
  source: ProductSource,
  kind: Kind,
  sku: string[],
  accept: (row: OzonRow) => void,
  warn: () => void,
) {
  const fbs = kind === 'fbsStocks';
  const key = fbs || kind === 'contentRatings' ? 'products' : 'items';
  const cursors = new Set<string>();
  let previous: unknown[] | undefined;
  let after = '';
  try {
    for (;;) {
      const body = fbs
        ? { sku, limit: 1000, ...(after && { cursor: after }) }
        : kind === 'relatedSkus'
          ? { sku }
          : { skus: sku.map(Number) };
      const page = await source.read(kind, body);
      const records = page?.[key];
      const limit = kind === 'fboStocks' ? 100_000 : 1000;
      if (!page || !Array.isArray(records) || records.length > limit) return warn();
      if (fbs && previous && isDeepStrictEqual(records, previous)) return warn();
      if (fbs) previous = records;
      if (page.errors != null && (!Array.isArray(page.errors) || page.errors.length)) warn();
      for (const row of records) {
        if (asRow(row)) accept(row);
        else warn();
      }
      if (page.has_next === false || (!fbs && page.has_next == null)) return;
      after = cursor(page.cursor);
      if (!fbs || page.has_next !== true || !after || cursors.has(after) || cursors.size >= 99)
        return warn();
      cursors.add(after);
    }
  } catch (error) {
    source.check();
    if (!(error instanceof ExportIssue)) throw error;
    warn();
  }
}

export async function productExtras<T extends Identity>(
  source: ProductSource,
  offers: T[],
  includePrivate: boolean,
) {
  const items = offers.map((offer) => {
    const extra: Extra = { relatedSkus: [], fbsStocks: [], fboStocks: [], contentRatings: [] };
    return {
      offer,
      extra,
      warnings: new Set<string>(),
      skus: new Set(offer.skus),
      deleted: new Set<string>(),
    };
  });
  type Item = (typeof items)[number];
  const owners = new Map<string, Item | null>();
  function claim(item: Item, sku: string) {
    if (item.deleted.has(sku)) return;
    const previous = owners.get(sku);
    if (previous === undefined || previous === item) {
      owners.set(sku, item);
      item.skus.add(sku);
      return;
    }
    previous?.warnings.add(lineageWarning);
    previous?.skus.delete(sku);
    item.warnings.add(lineageWarning);
    item.skus.delete(sku);
    owners.set(sku, null);
  }
  for (const item of items) for (const sku of item.offer.skus) claim(item, sku);

  const kinds: Kind[] = ['relatedSkus'];
  if (includePrivate) kinds.push('fbsStocks', 'fboStocks', 'contentRatings');
  for (const kind of kinds) {
    const numeric = kind === 'contentRatings' || kind === 'fboStocks';
    const batch = kind === 'fbsStocks' ? FBS_STOCKS_SKU_CHUNK : 100;
    const ids: string[] = [];
    for (const [sku, item] of owners) {
      if (!item) continue;
      if ((numeric && !Number.isSafeInteger(Number(sku))) || ids.length >= 10_000)
        item.warnings.add(unavailable[kind]);
      else ids.push(sku);
    }
    // Bound retained records per catalog page even when the optional warehouse API expands a SKU.
    let remaining = 100_000;
    for (let start = 0; start < ids.length; start += batch) {
      const sku = ids.slice(start, start + batch).filter((key) => owners.get(key));
      if (!sku.length) continue;
      const requested = new Set(sku);
      const targets = new Map(
        sku.map((key) => {
          const item = owners.get(key)!;
          return [item.offer.productId, item];
        }),
      );
      let warned = false;
      const warn = () => {
        if (warned) return;
        warned = true;
        for (const item of targets.values()) item.warnings.add(unavailable[kind]);
      };
      if (!remaining) {
        warn();
        continue;
      }
      await collect(
        source,
        kind,
        sku,
        (row) => {
          if (!remaining) return warn();
          const key = id(row.sku);
          const product = id(row.product_id);
          // Only the lineage method can return a new SKU. Its product_id must be in THIS request.
          const item =
            kind === 'relatedSkus' ? targets.get(product) : requested.has(key) && owners.get(key);
          if (
            !item ||
            !key ||
            ((row.product_id != null || kind === 'fbsStocks') &&
              item.offer.productId !== product) ||
            (row.offer_id != null && row.offer_id !== item.offer.offerId)
          )
            return warn();
          remaining--;
          item.extra[kind].push(row);
          if (kind !== 'relatedSkus') return;
          if (row.deleted_at == null) return claim(item, key);
          item.deleted.add(key);
          if (owners.get(key) === item) {
            owners.delete(key);
            item.skus.delete(key);
            item.warnings.add(lineageWarning);
          }
        },
        warn,
      );
    }
  }
  return items.map(({ offer, extra, skus, warnings }) => {
    if (offer.skus.length && !extra.relatedSkus.length) warnings.add(lineageWarning);
    if (includePrivate && skus.size && !extra.contentRatings.length)
      warnings.add(unavailable.contentRatings);
    return { ...offer, extra, skus: [...skus], warnings };
  });
}
