// PURPOSE: Match reviews to an unambiguous Ozon offer, including archived products and multi-SKU variants.
import type { OzonClient } from '../marketplaces/ozon/client';
import { prepareOffer } from './products';
import { lineageWarning, productExtras } from './product-extras';
import { offerPages, ProductSource, productParts } from './product-source';
import { ArchiveLimit } from './zip';

type Identity = { productId: string; offerId: string; skus: string[] };

export class CatalogIndex {
  private sku = new Map<string, string | null>();
  private offer = new Map<string, string | null>();
  private articles = new Map<string, string>();

  clear() {
    this.sku.clear();
    this.offer.clear();
    this.articles.clear();
  }

  add({ productId, offerId, skus }: Identity) {
    if (this.articles.size >= 100_000) throw new ArchiveLimit();
    this.articles.set(productId, offerId);
    const insert = (index: Map<string, string | null>, key: string) => {
      if (!key) return;
      const previous = index.get(key);
      index.set(key, previous === undefined || previous === productId ? productId : null);
    };
    for (const key of skus) insert(this.sku, key);
    insert(this.offer, offerId);
  }

  match(sku: string, article = '') {
    const bySku = this.sku.get(sku);
    const byArticle = this.offer.get(article);
    // A supplied SKU is authoritative. A missing, conflicting or reused one needs a human.
    const candidate = sku ? bySku : byArticle;
    const productId =
      candidate && (!article || this.articles.get(candidate) === article) ? candidate : null;
    return {
      productId,
      offerId: productId ? this.articles.get(productId)! : article,
      matchedBy: productId ? (sku ? 'sku' : 'offerId') : null,
    };
  }
}

// A reviews-only archive still needs SKU resolution. Do not request galleries, prices or descriptions.
export async function readCatalogIndex(
  client: OzonClient,
  signal: AbortSignal,
  index: CatalogIndex,
  notes?: string[],
) {
  const source = new ProductSource(client, signal);
  for await (const { pending, visibility } of offerPages(source)) {
    const cards = await productParts(source, pending, visibility, ['info', 'attributes', 'stocks']);
    const offers = Array.from(cards, ([productId, parts]) => prepareOffer(productId, parts));
    for (const item of await productExtras(source, offers, false)) {
      if (item.warnings.size && notes && !notes.includes(lineageWarning))
        notes.push(lineageWarning);
      index.add(item);
    }
  }
}
