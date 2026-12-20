// PURPOSE: Match stock references to the selected marketplace and seller before either stock write.
import { z } from 'zod';
import type { StockChannel } from '@/lib/db/schema/stock';
import type { MarketplaceKind } from './types';

export type StockLinkRefs = {
  channel?: StockChannel;
  scopeKey?: string | null;
  accountId?: string | null;
  unitProductId?: string | null;
};

const uuid = z.string().uuid();

// A partial update may include a marketplace scope without repeating its account ID.
export function stockAccountRef(link: StockLinkRefs): string | null {
  if (link.accountId) return link.accountId;
  const scope = link.scopeKey?.trim();
  return link.channel !== 'site' && scope && uuid.safeParse(scope).success ? scope : null;
}

export function stockLinkMatches(
  link: StockLinkRefs,
  accounts: ReadonlyMap<string, MarketplaceKind>,
  products: ReadonlyMap<string, { marketplace: MarketplaceKind; accountId: string | null }>,
): boolean {
  const channel = link.channel ?? 'ozon';
  const account = stockAccountRef(link);
  const scope = link.scopeKey?.trim();
  if (channel !== 'site' && scope && scope !== (account ?? '-')) return false;
  if (account && accounts.get(account) !== channel) return false;
  if (!link.unitProductId) return true;
  const product = products.get(link.unitProductId);
  if (!product || product.marketplace !== channel) return false;
  return !account || !product.accountId || account === product.accountId;
}
