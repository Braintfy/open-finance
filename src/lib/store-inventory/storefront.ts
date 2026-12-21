// PURPOSE: Project the public Restoremind storefront to article and package hints. Never read or infer stock here.
import { z } from 'zod';
import { limitedJson } from '@/lib/marketplaces/read-probe';
import type { StoreListing } from './contract';
import { poolId } from './snapshot';

import type { env } from '@/lib/env';
const label = z.string().min(1).max(360).refine(v => !/[\u0000-\u001f\u007f]/.test(v) && !!v.trim());
const sku = label.nullable();
const units = z.number().int().nonnegative().max(1_000_000).nullable();
const dose = z.number().finite().nonnegative().max(1_000_000).nullable();
const header = { id: poolId, name: label, sku, dosage: dose };
const product = z.object({
  ...header, capsules: units, form: label.nullable(),
  variants: z.array(z.object({ ...header, productId: poolId, quantity: units })).max(512),
});
const listing = z.object({
  productId: poolId, variantId: poolId.nullable(), name: label, sku,
  units, dosage: dose, form: label.nullable(),
}).strict();
export const storefrontSchema = z.object({
  schema: z.literal(1), scope: z.string().regex(/^[\da-f]{64}$/), checkedAt: z.string().datetime(),
  products: z.array(listing).min(1).max(10000),
}).strict();
export type Storefront = z.infer<typeof storefrontSchema>;
export const listingKey = (m: { productId: string; variantId: string | null }) => JSON.stringify([m.productId, m.variantId]);

export function projectProducts(raw: unknown): StoreListing[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 5000) throw new Error('Invalid storefront catalog');
  const result: StoreListing[] = [];
  const ids = new Set<string>();
  const append = (entry: StoreListing) => {
    const key = listingKey(entry);
    if (ids.has(key) || result.length >= 10000) throw new Error('Invalid storefront catalog');
    result.push(entry);
    ids.add(key);
  };
  for (const row of raw) {
    if (!Array.isArray(row?.variants) || row.variants.length > 512 ||
      result.length + row.variants.length >= 10000) throw new Error('Invalid storefront size');
    const p = product.parse(row);
    append({ productId: p.id, variantId: null, name: p.name, sku: p.sku, units: p.capsules, dosage: p.dosage, form: p.form });
    for (const v of p.variants) {
      if (v.productId !== p.id) throw new Error('Invalid product variant');
      append({ productId: p.id, variantId: v.id, name: v.name === p.name ? v.name : (p.name + ' · ' + v.name).slice(0, 360),
        sku: v.sku, units: v.quantity, dosage: v.dosage, form: p.form });
    }
  }
  return result;
}

// The server environment accepts one literal URL, with no user parameters or redirect targets.
export async function fetchListings(endpoint: typeof env.RESTOREMIND_CATALOG_URL, request = fetch): Promise<StoreListing[]> {
  const res = await request(endpoint, {
    method: 'GET', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(12_000), cache: 'no-store', headers: { Accept: 'application/json' },
  });
  if (res.status !== 200 || !/^application\/json(?:;|$)/i.test(res.headers.get('content-type') ?? '')) {
    await res.body?.cancel().catch(() => {});
    throw new Error('Unavailable public catalog');
  }
  return projectProducts(await limitedJson(res, 12 * 1024 ** 2));
}
