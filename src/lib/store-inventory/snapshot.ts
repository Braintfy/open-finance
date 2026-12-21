// PURPOSE: Accept only the bounded, allowlisted Restoremind projection. Never ingest orders, plans or credentials.
import { z } from 'zod';

export const SITE = 'restoremind' as const;
export const intervalMinutes = 5;
export const freshnessMs = 15 * 60_000;
export const maxFeedBytes = 2 * 1024 * 1024;
export const poolId = z.string().regex(/^[a-zA-Z0-9_.:-]{1,160}$/);
const text = z.string().min(1).max(240).refine(s => !!s.trim() && !/[\x00-\x1f\x7f]/.test(s));
const count = z.number().int().min(0).max(1_000_000_000);
const time = z.number().int().min(1).max(4_102_444_800);
const mapping = z.object({ productId: poolId, variantId: poolId.nullable() }).strict();
const row = z.object({
  poolId, label: text, offerId: text, warehouseId: poolId,
  source: z.enum(['hub', 'ozon', 'mixed']), status: z.enum(['ready', 'unknown', 'stale', 'needs_baseline']),
  siteOnly: z.boolean(), shared: z.boolean(), mappings: z.array(mapping).min(1).max(512),
  websiteAvailable: count.nullable(), ozonAvailable: count.nullable(), observedAt: time.nullable(),
  held: count, shortfall: count, pendingReturns: count,
}).strict();
const feed = z.object({
  schema: z.literal(1), site: z.literal(SITE), generatedAt: time,
  pools: z.array(row).min(1).max(2500),
}).strict();

export type FeedRow = z.infer<typeof row>;
export type SiteFeed = z.infer<typeof feed>;
export type PullProblem = 'connection' | 'invalid' | 'behind';

function reject(): never { throw new Error('Invalid stock snapshot'); }

export function parseFeed(raw: unknown): SiteFeed {
  const parsed = feed.safeParse(raw);
  if (!parsed.success) reject();
  const data = parsed.data;
  const pools = new Set<string>();
  const mapped = new Set<string>();
  for (const p of data.pools) {
    if (pools.has(p.poolId) || (p.status === 'ready') !== (p.websiteAvailable != null)) reject();
    if (p.observedAt && (p.observedAt > data.generatedAt || data.generatedAt - p.observedAt > 900)) reject();
    if ((p.observedAt === null) !== (p.ozonAvailable === null)) reject();
    if (p.source !== 'hub' && (p.siteOnly || (p.status === 'ready' && p.ozonAvailable == null))) reject();
    if (p.siteOnly && p.ozonAvailable != null) reject();
    pools.add(p.poolId);
    for (const m of p.mappings) {
      const key = JSON.stringify([m.productId, m.variantId]);
      if (mapped.has(key) || mapped.size >= 10_000) reject();
      mapped.add(key);
    }
  }
  return data;
}

export function decodeFeed(data: Uint8Array) {
  if (!data.length || data.byteLength > maxFeedBytes) reject();
  return parseFeed(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)));
}

export function stale(generatedAt: Date | null, now = Date.now()) {
  if (!generatedAt) return true;
  const age = now - generatedAt.getTime();
  return !Number.isFinite(age) || age < -60_000 || age >= freshnessMs;
}
