// PURPOSE: Resume a matching Performance report after a timeout without requesting another export.
import { z } from 'zod';
import { mskDayOf } from '@/lib/metrics/period';
import { OzonPerfApiError, OzonPerfDeadlineError, type OzonPerformanceClient } from './client';
import {
  downloadReport, PerformanceReportFailedError, PerformanceReportPendingError, waitForReport,
} from './endpoints';

type Request = { kind: 'sku' | 'phrases'; campaignId: string; dateFrom: string; dateTo: string };

const historyPage = z.object({ items: z.array(z.unknown()).max(100) });
const reportId = z.string().regex(/^[\w-]{1,128}$/);
const pending = z.object({
  meta: z.object({ UUID: reportId, state: z.enum(['NOT_STARTED', 'IN_PROGRESS']), createdAt: z.string() }),
});
const metadata = z.object({
  UUID: reportId,
  state: z.enum(['NOT_STARTED', 'IN_PROGRESS', 'OK']),
  createdAt: z.string(),
  kind: z.enum(['STATS', 'SEARCH_PHRASES']),
  request: z.object({
    campaigns: z.array(z.string()).length(1), groupBy: z.literal('DATE'),
    from: z.string(), to: z.string(), objects: z.array(z.unknown()).max(0).nullish(),
    attributionDays: z.enum(['', '0']).nullish(),
  }),
});

export function matchingReport(history: unknown, args: Request, now = Date.now(), scheduledAt?: Date) {
  const result = historyPage.safeParse(history);
  if (!result.success) return null;
  const expected = args.kind === 'sku' ? 'STATS' : 'SEARCH_PHRASES';
  const from = Date.parse(args.dateFrom + 'T00:00:00+03:00');
  const to = Date.parse(args.dateTo + 'T23:59:59+03:00');
  // Three hourly Mac attempts can span more than two hours. Never extend reuse across midnight.
  const today = mskDayOf(new Date(now));
  const daily = scheduledAt && mskDayOf(scheduledAt) === today && args.dateTo < today;
  let last = -Infinity;
  let uuid = null;
  for (const item of result.data.items) {
    const parsed = z.object({ meta: metadata }).safeParse(item);
    if (!parsed.success) continue;
    const { meta } = parsed.data;
    const created = Date.parse(meta.createdAt);
    if (!Number.isFinite(created) || created <= last || created > now + 60_000) continue;
    if (now - created > 6 * 3600_000 || meta.kind !== expected || meta.request.campaigns[0] !== args.campaignId) continue;
    if (Date.parse(meta.request.from) !== from || Date.parse(meta.request.to) !== to) continue;
    // An export ordered before day-end is not evidence for a closed day, even if it finished later.
    if (to >= now || created <= to) continue;
    if (meta.state === 'OK') {
      const hours = daily && mskDayOf(new Date(created)) === today ? 4 : 2;
      if (now - created > hours * 3600_000) continue;
    }
    last = created;
    uuid = meta.UUID;
  }
  return uuid;
}

/** No caching outside this shop and job. Never persist links. */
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

/** All generators share one export slot. The sync runner processes stages sequentially. */
export class PerformanceReportQueue {
  private history?: Promise<unknown>;
  private readonly rejected = new Set<string>();
  private readonly outstanding = new Set<string>();
  private paused = false;

  constructor(
    readonly client: OzonPerformanceClient,
    private readonly options: { deadlineAt?: number; scheduledAt?: Date } = {},
  ) {}

  get blocked() { return this.paused; }

  private async load() {
    const history = await recentReports(this.client);
    const page = historyPage.safeParse(history);
    const now = Date.now();
    for (const item of page.data?.items ?? []) {
      const result = pending.safeParse(item);
      if (!result.success) continue;
      const { UUID, createdAt } = result.data.meta;
      const age = now - Date.parse(createdAt);
      if (age >= -60_000 && age <= 6 * 3600_000) this.outstanding.add(UUID);
    }
    return history;
  }

  private async poll(uuid: string) {
    try {
      const link = await waitForReport(this.client, uuid, { deadlineAt: this.options.deadlineAt });
      this.outstanding.delete(uuid);
      return link;
    } catch (error) {
      if (error instanceof PerformanceReportFailedError) {
        this.outstanding.delete(uuid);
        this.rejected.add(uuid);
      } else this.paused = true;
      throw error;
    }
  }

  async csv(submit: () => Promise<string>, request?: Request) {
    const deadline = Math.min(this.client.deadlineAt ?? Infinity, this.options.deadlineAt ?? Infinity);
    if (Date.now() >= deadline) throw new OzonPerfDeadlineError();
    const history = await (this.history ??= this.load());
    let uuid = request && matchingReport(history, request, Date.now(), this.options.scheduledAt);
    if (uuid && this.rejected.has(uuid)) uuid = null;
    if (this.paused && (!uuid || this.outstanding.has(uuid))) throw new PerformanceReportPendingError();
    if (!uuid) {
      // An earlier job may still be generating a different campaign or report type. Never download it here.
      if (this.outstanding.size > 1) {
        this.paused = true;
        throw new PerformanceReportPendingError();
      }
      for (const prior of this.outstanding) {
        try {
          await this.poll(prior);
        } catch (error) {
          if (!(error instanceof PerformanceReportFailedError)) throw error;
        }
      }
      if (Date.now() >= deadline) throw new OzonPerfDeadlineError();
      try {
        uuid = await submit();
      } catch (error) {
        // A lost generator response may mean an export already occupies the slot.
        if (!(error instanceof OzonPerfApiError && error.status >= 400 && error.status < 500 &&
          error.status !== 408 && error.status !== 429)) this.paused = true;
        throw error;
      }
    }
    const path = await this.poll(uuid);
    return downloadReport(this.client, path, uuid);
  }
}
