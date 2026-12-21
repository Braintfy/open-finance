// PURPOSE: Compare stock references without adding channels together or applying reservations a second time.
import { createHash } from 'node:crypto';
import type { CostCatalog, CostItem, CostLink } from '@/lib/stock/cost-catalog';
import { effectiveParts } from '@/lib/stock/cost-plan';
import type { SiteFilter, SiteRow, SiteCounts, SiteTarget } from './contract';
import { stale, type FeedRow } from './snapshot';

export type Binding = {
  poolId: string; active: boolean; revision: string; identity: string;
  itemId: string | null; linkId: string | null; qty: number;
};
export type Fbs = { account: string; sku: string; offer: string; warehouse: string; free?: number; fetched?: string };

const hash = (parts: unknown) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export function identity(p: FeedRow) {
  return hash([p.poolId, p.warehouseId, p.offerId, p.siteOnly, p.shared,
    p.mappings.map(m => JSON.stringify([m.productId, m.variantId])).sort()]);
}
const key = (offer: string, warehouse: string) => JSON.stringify([offer, warehouse]);
const skuKey = (account: string, sku: string, offer: string) => JSON.stringify([account, sku, offer]);

// A second account or SKU disqualifies a suggestion even when only one has a local mapping.
function matcher(catalog: CostCatalog, stocks: Fbs[], day: string) {
  const index = new Map<string, Fbs | null>();
  for (const r of stocks) {
    const k = key(r.offer, r.warehouse);
    // Multiple rows for one article and warehouse are ambiguous, even at zero.
    index.set(k, index.has(k) ? null : r);
  }
  const eligible = new Map<string, CostLink | null>();
  for (const l of catalog.links.values()) {
    if (l.ambiguous || l.shadowed || !l.sku) continue;
    const k = skuKey(l.account, l.sku, l.offer);
    eligible.set(k, eligible.has(k) ? null : l);
  }
  return (p: FeedRow): { target: SiteTarget; directFbs: SiteRow['directFbs'] } | null => {
    if (p.siteOnly) return null;
    const stock = index.get(key(p.offerId, p.warehouseId));
    if (!stock) return null;
    const l = eligible.get(skuKey(stock.account, stock.sku, stock.offer));
    if (!l || !l.sku) return null;
    const recipe = effectiveParts(l.recipes, day, { itemId: l.itemId, qty: l.qty });
    if (!recipe.length) return null;
    const parts = [];
    let own: number | null = Infinity;
    let qty = 0;
    for (const part of recipe) {
      const item = catalog.items.get(part.itemId);
      if (!item?.active || part.qty < 1 || !Number.isSafeInteger(part.qty)) return null;
      parts.push({
        itemId: item.id, sku: item.sku, name: item.name, qty: part.qty, needsOpening: !catalog.starts.has(item.id),
      });
      qty += part.qty;
      if (!catalog.starts.has(item.id)) own = null;
      else if (own !== null) own = Math.min(own, Math.max(0, Math.floor(item.own / part.qty)));
    }
    if (qty > 100_000) return null;
    const fetchedAt = new Date(Number(stock.fetched));
    const directFbs = stock.free != null && Number.isSafeInteger(stock.free) && Number.isFinite(fetchedAt.getTime())
      ? { free: stock.free, fetchedAt: fetchedAt.toISOString() } : null;
    return {
      target: { kind: 'ozon', id: l.id, sku: l.sku, name: l.name, shop: l.shop, qty, own, parts },
      directFbs,
    };
  };
}

export function manualTarget(item: CostItem | undefined, qty: number, catalog: CostCatalog): SiteTarget | null {
  if (!item?.active || !Number.isSafeInteger(qty) || qty < 1 || qty > 100_000) return null;
  const own = catalog.starts.has(item.id) ? Math.max(0, Math.floor(item.own / qty)) : null;
  return { kind: 'item', id: item.id, sku: item.sku, name: item.name, shop: null, qty, own, parts: [] };
}

export function rowsFor(
  pools: FeedRow[], bindings: Binding[], catalog: CostCatalog, stocks: Fbs[], day: string, now: number,
): SiteRow[] {
  const bound = new Map(bindings.map(b => [b.poolId, b]));
  const match = matcher(catalog, stocks, day);
  return pools.map(p => {
    const b = bound.get(p.poolId);
    const { target: candidate = null, directFbs = null } = match(p) ?? {};
    const attention: string[] = [];
    const observed = p.observedAt && new Date(p.observedAt * 1000);
    const expired = !!observed && stale(observed, now);
    const status = expired && p.source !== 'hub' && p.status === 'ready' ? 'stale' : p.status;
    let linked: SiteTarget | null = null;
    const group = identity(p);
    if (b?.active) {
      if (b.identity === group) {
        if (b.itemId && !b.linkId) linked = manualTarget(catalog.items.get(b.itemId), b.qty, catalog);
        if (b.linkId && !b.itemId && candidate?.id === b.linkId) linked = candidate;
      }
      if (!linked) attention.push(b.identity === group && b.linkId && !candidate
        ? 'Привязка сохранена. Не удалось подтвердить товар на складе FBS.'
        : 'Изменилась группа или товар. Подтвердите привязку заново.');
    }
    if (status === 'unknown') attention.push('Сайт пока не передал остаток.');
    if (status === 'needs_baseline') attention.push('На сайте нужен начальный остаток.');
    if (status === 'stale') attention.push('Данные источника устарели.');
    if (p.shortfall) attention.push('Не хватает запаса для резервов.');
    if (p.pendingReturns) attention.push('Есть возвраты на проверке.');
    if (linked?.own === null) attention.push('Введите начальный остаток на своём складе.');
    if (linked?.own != null && status === 'ready' && p.websiteAvailable! > linked.own) {
      attention.push('На сайте доступно больше, чем на своём складе.');
    }
    // Amounts do not invalidate a dialog. A different pool composition, SKU or recipe does.
    const fingerprint = hash([group, candidate && [candidate.id, candidate.sku, candidate.parts]]);
    return {
      ...p, status, observedAt: observed ? observed.toISOString() : null,
      ozonAvailable: expired ? null : p.ozonAvailable,
      websiteAvailable: status === 'ready' ? p.websiteAvailable : null,
      directFbs, attention, fingerprint, linkRevision: b?.revision ?? null,
      hasBinding: !!b?.active, linked, suggested: linked || status !== 'ready' ? null : candidate,
    };
  });
}

export function counts(rows: SiteRow[]): SiteCounts {
  const out = { pools: rows.length, variants: 0, ready: 0, shared: 0, linked: 0, suggested: 0, attention: 0, held: 0, pendingReturns: 0 };
  for (const r of rows) {
    out.variants += r.mappings.length;
    out.shared += Number(r.shared);
    out.ready += Number(r.status === 'ready');
    out.linked += Number(r.hasBinding);
    out.suggested += Number(!r.hasBinding && !!r.suggested);
    out.attention += Number(!!r.attention.length);
    out.held += r.held;
    out.pendingReturns += r.pendingReturns;
  }
  return out;
}

export function pageOf(rows: SiteRow[], view: { q: string; filter: SiteFilter; page: number }) {
  const q = view.q.toLowerCase();
  const filter = view.filter;
  const selected = rows.filter(r => {
    if (filter === 'attention' && !r.attention.length || filter === 'shared' && !r.shared ||
      filter === 'suggested' && (r.hasBinding || !r.suggested) ||
      filter === 'linked' && !r.hasBinding || filter === 'unlinked' && r.hasBinding) return false;
    const check = r.comparison;
    if (filter === 'unavailable' && r.status === 'ready' || filter === 'article' && !check?.exactArticle ||
      ((filter === 'same' || filter === 'different' || filter === 'missing') && (!check?.exactArticle || check.match !== filter)) ||
      filter === 'conflict' && check?.match !== 'other' || filter === 'packs' && !check?.bundleHint && !check?.packMismatch ||
      filter === 'site' && !r.siteOnly || filter === 'unlisted' && !check?.unlisted ||
      filter === 'opening' && r.linked?.own !== null) return false;
    const target = r.linked ?? r.suggested;
    return !q || [r.label, r.poolId, r.offerId, r.warehouseId, target?.name, target?.sku, target?.shop,
      check?.card?.name, check?.card?.sku, ...(check?.card?.barcodes ?? []),
      ...(check?.alternatives.flatMap(a => [a.offer, a.name, a.sku, ...a.barcodes]) ?? []),
      ...(check?.listings.flatMap(l => [l?.name, l?.sku]) ?? []),
      ...r.mappings.flatMap(m => [m.productId, m.variantId])].some(t => t?.toLowerCase().includes(q));
  });
  const pages = Math.max(1, Math.ceil(selected.length / 24));
  const page = Math.min(view.page, pages);
  return { rows: selected.slice(24 * (page - 1), 24 * page), page, pages, found: selected.length };
}
