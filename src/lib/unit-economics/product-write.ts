// PURPOSE: Validate targeted manual edits and keep absent XLSX fields out of catalog updates.
import { z } from 'zod';
import type { NewUnitProduct } from '@/lib/db/schema/unit-economics';
import type { OzonImportRow } from './import/ozon-price-template';

const amount = z.number().int().min(0).max(2_147_483_647);
const text = (size: number) => z.string().trim().min(1).max(size).nullish();

export const manualProductInput = z.object({
  marketplace: z.enum(['ozon', 'yandex']),
  marketplaceAccountId: z.string().uuid().nullish(),
  accountId: z.string().uuid().nullish(),
  article: text(200),
  sku: text(200),
  barcode: text(200),
  name: z.string().trim().max(500).optional(),
  status: text(80),
  visibility: text(80),
  stockMarketplace: amount.optional(),
  stockOwn: amount.optional(),
  priceKopecks: amount.optional(),
  costKopecks: amount.optional(),
  volumeL: z.number().nonnegative().max(21_474_836).transform(v => Math.round(v * 100)).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).refine(p => Boolean(p.article || p.sku || p.name))
  .refine(p => !p.accountId || !p.marketplaceAccountId || p.accountId === p.marketplaceAccountId)
  .transform(({ accountId, ...p }) => ({ ...p, marketplaceAccountId: p.marketplaceAccountId ?? accountId ?? null }))
  // Connected products are created and identified by Seller sync. Only the user's cost is editable here.
  .refine(p => !p.marketplaceAccountId || (p.article && p.costKopecks !== undefined &&
    Object.keys(p).every(k => ['marketplace', 'marketplaceAccountId', 'article', 'costKopecks'].includes(k))));

export function priceTemplateFields(r: Pick<OzonImportRow,
  'hasMarketplaceStock' | 'hasOwnStock' | 'stockMarketplace' | 'stockOwn' | 'price' | 'cost' | 'volumeL'>): Partial<NewUnitProduct> {
  return {
    stockMarketplace: r.hasMarketplaceStock ? r.stockMarketplace : undefined,
    stockOwn: r.hasOwnStock ? r.stockOwn : undefined,
    priceKopecks: r.price > 0 ? Math.round(r.price * 100) : undefined,
    costKopecks: r.cost > 0 ? Math.round(r.cost * 100) : undefined,
    volumeL: r.volumeL > 0 ? Math.round(r.volumeL * 100) : undefined,
  };
}
