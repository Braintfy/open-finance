// PURPOSE: Bind Performance detail to one product only, preserving every kopeck per shop.
import { allocate, type Weight } from '@/lib/metrics/allocate';
import { productKey, type Sales } from '@/lib/metrics/ozon-sales';

type Product = {
  account_id: string;
  productId: string;
  sku: string | null;
  article: string | null;
  legacy_sku: string | null;
  legacy_id: string | null;
};

export type SkuAdRow = {
  account_id: string;
  sku: string;
  offer_id: string | null;
  article_raw: string | null;
  ads_kopecks: string | number;
  perf_views: string | number;
  perf_clicks: string | number;
  perf_cart_adds: string | number;
};

export function attributeAds(products: Product[], detail: SkuAdRow[]) {
  const keys = new Map<string, string | null>();
  const index = (p: Product, kind: string, value: string | null) => {
    if (!value) return;
    const key = productKey(p.account_id, kind + value);
    if (keys.has(key) && keys.get(key) !== p.productId) keys.set(key, null);
    else keys.set(key, p.productId);
  };
  for (const p of products) {
    index(p, 'sku:', p.sku);
    index(p, 'alias:', p.legacy_sku);
    index(p, 'alias:', p.legacy_id);
    index(p, 'article:', p.article);
  }
  const result = new Map<string, { spend: number; views: number; clicks: number; cartAdds: number }>();
  for (const ad of detail) {
    const match = (kind: string, value: string | null) => value
      ? keys.get(productKey(ad.account_id, kind + value)) : undefined;
    // Null denotes an ambiguous preferred match. Keep such spend outside SKU rows.
    let id = match('sku:', ad.sku);
    if (id === undefined) id = match('alias:', ad.sku);
    if (id === undefined) {
      const primary = match('article:', ad.offer_id);
      const other = match('article:', ad.article_raw);
      id = primary === undefined ? other : other !== undefined && primary !== other ? null : primary;
    }
    if (!id) continue;
    const r = result.get(id) ?? { spend: 0, views: 0, clicks: 0, cartAdds: 0 };
    r.spend += Number(ad.ads_kopecks);
    r.views += Number(ad.perf_views);
    r.clicks += Number(ad.perf_clicks);
    r.cartAdds += Number(ad.perf_cart_adds);
    result.set(id, r);
  }
  return result;
}

/** Unmatched SKU retain their own share. Never push them into the matched catalogue. */
export function distributeCpo(cpo: ReadonlyMap<string, number>, sales: ReadonlyMap<string, Pick<Sales, 'gross'>>) {
  const groups = new Map<string, Weight[]>();
  for (const [key, { gross }] of sales) {
    if (gross <= 0) continue;
    const shop = key.slice(0, key.indexOf(':'));
    const group = groups.get(shop) ?? [];
    group.push({ key, weight: gross });
    groups.set(shop, group);
  }
  const result = new Map<string, number>();
  for (const [id, amount] of cpo) {
    const weights = (groups.get(id) ?? []).sort((a, b) => a.key.localeCompare(b.key));
    for (const part of allocate(amount, weights).parts) result.set(part.key, part.amountKopecks);
  }
  return result;
}
