// PURPOSE: Compare site variants, SKU, packaging and dated recipes. Hints never create bindings or movements.
import { activeVersion } from '@/lib/stock/cost-plan';
import type { CostCatalog } from '@/lib/stock/cost-catalog';
import type { Product } from '@/lib/ozon-export/history-cards';
import type { ComparisonSummary, ReviewedCard, SiteComparison, SiteRow, StoreListing } from './contract';
import { listingKey, type Storefront } from './storefront';

type Saved = { versionAt: string; products: Iterable<Product> };

function byUniqueArticle<T>(entries: Iterable<T>, article: (e: T) => string) {
  const map = new Map<string, T | null>();
  for (const entry of entries) {
    const key = article(entry);
    if (key) map.set(key, map.has(key) ? null : entry);
  }
  return map;
}

function card(p: Product, sku: string): ReviewedCard {
  const field = (name: string) => p.attributes.find(a => a.name.trim().toLowerCase() === name)?.values.join(', ').slice(0, 240);
  const size = field('единиц в одном товаре');
  const contents = field('комплектация');
  return {
    offer: p.offerId.slice(0, 240), sku, name: p.name.slice(0, 360), archived: p.archived,
    barcodes: [...new Set(p.barcodes.filter(v => /^[a-z0-9_+./-]{4,40}$/i.test(v)))].slice(0, 10),
    pack: field('количество в упаковке, шт') || null,
    bundle: [size && 'Единиц в товаре · ' + size, contents].filter(Boolean).join(' · ') || null,
  };
}

function matchOf(list: (StoreListing | null)[], offer: string, hasAlternative: boolean,
  hasData: boolean): SiteComparison['match'] {
  if (!hasData) return 'unavailable';
  if (hasAlternative) return 'other';
  if (list.some(v => !v)) return 'unlisted';
  if (list.some(v => !v?.sku)) return 'missing';
  return list.every(v => v?.sku === offer) ? 'same' : 'different';
}

// "60 caps" or dosage is never a bundle multiplier. A declared pack count is only a review flag.
const bundleName = /(?:комплект(?:а|ов)?|набор(?:а|ов)?)(?![а-яё])|(?:^|[^\d])(?:[2-9]|\d{2,})\s*(?:бан(?:ки|ок|ка)|упаков(?:ки|ок|ка)|флакон(?:а|ов)?)/iu;
export function compareSite(
  rows: SiteRow[], catalog: CostCatalog, day: string, storefront: Storefront | null, saved: Saved | null,
): ComparisonSummary {
  const retail = new Map(storefront?.products.map(v => [listingKey(v), v]));
  const links = byUniqueArticle(catalog.links.values(), l => l.offer);
  const cards = byUniqueArticle(saved?.products ?? [], p => p.offerId);
  const summary = {
    storefrontAt: storefront?.checkedAt ?? null, versionAt: saved?.versionAt ?? null,
    exactArticle: 0, same: 0, different: 0, missing: 0, conflicts: 0, packs: 0, siteOnly: 0, unavailable: 0, unlisted: 0, missingStart: 0,
  };
  const active = (offer: string) => {
    const l = links.get(offer);
    return l?.sku && !l.ambiguous && !l.shadowed && !l.duplicate && catalog.items.get(l.itemId)?.active ? l : null;
  };
  const offered = (offer: string) => {
    const l = active(offer), p = cards.get(offer);
    return l?.sku && p?.skus.includes(l.sku) ? card(p, l.sku) : null;
  };
  for (const r of rows) {
    const list = r.mappings.map(m => retail.get(listingKey(m)) ?? null);
    const link = r.siteOnly ? null : active(r.offerId);
    const primary = link ? offered(r.offerId) : null;
    const article = r.siteOnly ? '' : r.offerId;
    // Other retail SKUs can point at valid saved cards with no stock link at all.
    // These are hints only. Never pass them to matcher() or the write path.
    const others = new Set(list.flatMap(v => v?.sku && v.sku !== article ? [v.sku] : []));
    const alternatives: ReviewedCard[] = [];
    for (const offer of others) {
      const p = cards.get(offer);
      if (p) alternatives.push(card(p, p.skus.slice(0, 3).join(', ').slice(0, 128) || '—'));
    }
    const unlisted = !!storefront && list.includes(null);
    const match = matchOf(list, article, alternatives.length > 0, !!storefront);
    const explicit = link && activeVersion(link.recipes, day);
    const recipe = explicit?.parts.map(part => ({
      sku: catalog.items.get(part.itemId)?.sku ?? 'Недоступный компонент', qty: part.qty,
    })) ?? null;
    const exactArticle = !!primary && !primary.archived && !r.hasBinding;
    const packMismatch = !!primary?.pack && /^\d+$/.test(primary.pack) &&
      list.some(v => !!v?.units && v.units !== Number(primary.pack));
    const bundleHint = !!recipe || (link?.qty ?? 0) > 1 || bundleName.test(r.label) ||
      list.some(v => !!v && bundleName.test(v.name)) || !!primary && (
        bundleName.test(primary.name) || !!primary.bundle &&
        (bundleName.test(primary.bundle) || /^Единиц в товаре · (?:[2-9]|\d{2,})/.test(primary.bundle))
      );
    r.comparison = { listings: list, card: primary, alternatives, unlisted, match, exactArticle, packMismatch, bundleHint, recipe };
    summary.exactArticle += Number(exactArticle);
    if (exactArticle && (match === 'same' || match === 'different' || match === 'missing')) summary[match]++;
    summary.conflicts += Number(match === 'other');
    summary.packs += Number(packMismatch || bundleHint);
    summary.siteOnly += Number(r.siteOnly);
    summary.unavailable += Number(r.status !== 'ready');
    summary.unlisted += Number(unlisted);
    summary.missingStart += Number(r.linked?.own === null);
  }
  return summary;
}
