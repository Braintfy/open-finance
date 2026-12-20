// PURPOSE: Resume a matching Performance report after a timeout without requesting another export.
import { z } from 'zod';
import { OzonPerfApiError, OzonPerfDeadlineError, type OzonPerformanceClient } from './client';

type Request = { kind: 'sku' | 'phrases'; campaignId: string; dateFrom: string; dateTo: string };

const metadata = z.object({
  UUID: z.string().regex(/^[\w-]{1,128}$/),
  state: z.enum(['NOT_STARTED', 'IN_PROGRESS', 'OK']),
  createdAt: z.string(),
  kind: z.enum(['STATS', 'SEARCH_PHRASES']),
  request: z.object({
    campaigns: z.array(z.string()).length(1), groupBy: z.literal('DATE'),
    from: z.string(), to: z.string(), objects: z.array(z.unknown()).max(0).nullish(),
    attributionDays: z.enum(['', '0']).nullish(),
  }),
});

export function matchingReport(history: unknown, args: Request, now = Date.now()) {
  const result = z.object({ items: z.array(z.unknown()).max(100) }).safeParse(history);
  if (!result.success) return null;
  const expected = args.kind === 'sku' ? 'STATS' : 'SEARCH_PHRASES';
  const from = Date.parse(args.dateFrom + 'T00:00:00+03:00');
  const to = Date.parse(args.dateTo + 'T23:59:59+03:00');
  let last = -Infinity;
  let uuid = null;
  for (const item of result.data.items) {
    const parsed = z.object({ meta: metadata }).safeParse(item);
    if (!parsed.success) continue;
    const { meta } = parsed.data;
    const created = Date.parse(meta.createdAt);
    if (!Number.isFinite(created) || created <= last || created > now + 60_000) continue;
    // Running reports cannot be cancelled by the dashboard. Completed exports have a short reuse window.
    if (meta.state === 'OK' && now - created > 2 * 3600_000) continue;
    if (now - created > 6 * 3600_000 || meta.kind !== expected || meta.request.campaigns[0] !== args.campaignId) continue;
    if (Date.parse(meta.request.from) !== from || Date.parse(meta.request.to) !== to) continue;
    last = created;
    uuid = meta.UUID;
  }
  return uuid;
}

/** No caching outside the current shop + stage, and no URLs in persistent storage. */
export async function recentReports(client: OzonPerformanceClient): Promise<unknown> {
  try {
    return await client.get('/api/client/statistics/externallist', { page: '1', pageSize: '100' }, undefined,
      { timeoutMs: 12_000, retry: 0 });
  } catch (cause) {
    if (cause instanceof OzonPerfDeadlineError || (cause instanceof OzonPerfApiError && cause.status === 429)) throw cause;
    // Sellers with no access to history can still request their normal scheduled report.
    return null;
  }
}
