// PURPOSE: Restrict the site feed to local controls. Clients cannot supply a source, endpoint or tenant ID.
import { z } from 'zod';
import { limitedJson } from '@/lib/marketplaces/read-probe';
import { StockError } from '@/lib/stock/errors';
import { SITE_FILTERS, type CatalogRefresh, type SiteCommand } from './contract';
import { poolId } from './snapshot';

const q = z.string().trim().max(100).refine(t => !/[\x00-\x1f]/.test(t)).default('');
const query = z.discriminatedUnion('view', [
  z.object({ view: z.literal('status') }).strict(),
  z.object({ view: z.literal('items'), q }).strict(),
  z.object({
    view: z.literal('pools'), q,
    filter: z.enum(SITE_FILTERS).default('all'),
    page: z.string().regex(/^[1-9]\d{0,3}$/).default('1').transform(Number),
  }).strict(),
]);
export type SiteQuery = z.infer<typeof query>;

export function siteQuery(url: URL) {
  const params = url.searchParams;
  const result = query.safeParse(Object.fromEntries(params));
  if (url.search.length > 2048 || new Set(params.keys()).size !== params.size || !result.success) {
    throw new StockError('bad_request', 'Проверьте фильтры остатков.');
  }
  return result.data;
}

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const edit = { scope: digest, revision: z.string().uuid().nullable() };
const binding = { ...edit, poolId, fingerprint: digest, linkRevision: z.string().uuid().nullable() };
const command = z.discriminatedUnion('action', [
  z.object({ ...edit, action: z.literal('catalog') }).strict(),
  z.object({ ...edit, action: z.literal('connect') }).strict(),
  z.object({ ...edit, action: z.literal('pause') }).strict(),
  z.object({ ...binding, action: z.literal('unlink') }).strict(),
  z.object({
    ...binding, action: z.literal('link'), kind: z.enum(['item', 'ozon']),
    id: z.string().uuid(), qty: z.number().int().min(1).max(100000),
  }).strict(),
]);

export async function siteCommand(req: Request): Promise<SiteCommand | CatalogRefresh> {
  const url = new URL(req.url);
  const origin = req.headers.get('origin');
  const host = req.headers.get('host') || url.host;
  const from = req.headers.get('sec-fetch-site');
  const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host);
  if (req.method !== 'POST' || req.headers.get('x-site-stock') !== '1' || (from && from !== 'same-origin') ||
      (origin !== 'https://' + host && !(loopback && origin === 'http://' + host))) {
    throw new StockError('period_locked', 'Откройте раздел склада в Open Finance по HTTPS.');
  }
  try {
    if (url.search || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers.get('content-type') ?? '')) throw new Error();
    return command.parse(await limitedJson(req, 2048));
  } catch {
    throw new StockError('bad_request', 'Проверьте подключение и поля привязки.');
  }
}
