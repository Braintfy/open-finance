// PURPOSE: Read-only tenant-scoped warehouse links. Share repeated reads within this request only.
import { parsePeriodValue, type DashboardPeriod } from './analytics-period';
import { resolveOzonPeriod } from './period-resolver';
import { shiftIsoDate } from '@/lib/marketplaces/ozon/sync/perf-period';
import { getExpiringBatches, getStockBalances, getStockGaps, listStockDocs, todayIsoDate, type StockCtx } from '@/lib/stock/queries';
import type { BlockInstance } from './types';
import { stockSource } from './stock-sources';

const kinds = ['opening', 'purchase', 'transfer', 'accept', 'writeoff', 'adjust', 'return_in', 'regrade', 'sale'] as const;
const statuses = ['draft', 'posted', 'void'] as const;

export function createStockReader(ctx: StockCtx) {
  type Reading = Parameters<typeof stockSource>[1];
  const cache = new Map<string, Promise<Reading>>();
  // Saved pages may clone a tile many times. Bound both concurrency and distinct query shapes.
  const lanes = [Promise.resolve(), Promise.resolve()];
  function read(key: string, load: () => Promise<Reading>): Promise<Reading> {
    const existing = cache.get(key);
    if (existing) return existing;
    if (cache.size >= 12) return Promise.resolve(null);
    const lane = cache.size % lanes.length;
    const next = lanes[lane].then(load).catch(() => {
      console.error('[blocks/sources] Warehouse totals unavailable');
      return null;
    });
    lanes[lane] = next.then(() => undefined);
    cache.set(key, next);
    return next;
  }
  return async ({ type, config = {} }: BlockInstance, global: DashboardPeriod | null) => {
    let data: Reading = null;
    if (type === 'stock.balances') {
      const filter = { onlyLow: config.onlyLow === true, hideZero: config.hideZero === true, limit: 1000 };
      data = await read(type + JSON.stringify(filter), () => getStockBalances(ctx, filter));
    } else if (type === 'stock.expiry') {
      const horizonDays = [30, 60, 90, 180].find((n) => n === config.horizonDays) ?? 90;
      const threshold = config.criticalDays;
      const criticalDays = typeof threshold === 'number' && Number.isInteger(threshold) && threshold >= 0 && threshold <= 90 ? threshold : 14;
      data = await read(`${type}/${horizonDays}/${criticalDays}`,
        () => getExpiringBatches(ctx, { horizonDays, criticalDays, limit: 1 }));
    } else if (type === 'stock.quick-entry') {
      const today = todayIsoDate();
      data = await read(type, () => listStockDocs(ctx, { from: today, to: today, limit: 200 }));
    } else if (type === 'stock.docs' || type === 'stock.gaps') {
      const p = config.periodOverride == null ? global : parsePeriodValue(config.periodOverride, 400);
      if (p) {
        const range = resolveOzonPeriod(p.preset, p.customFrom, p.customTo);
        const period = { from: range.fromDate, to: shiftIsoDate(range.toDateExclusive, -1) };
        if (type === 'stock.gaps') {
          data = await read(type + JSON.stringify(period), () => getStockGaps(ctx, period));
        } else {
          const kind = kinds.find((k) => k === config.kind);
          const status = statuses.find((s) => s === config.status);
          const filter = { ...period, kind, status, limit: 200 };
          data = await read(type + JSON.stringify(filter), () => listStockDocs(ctx, filter));
        }
      }
    }
    return stockSource(type, data, { showReversals: config.showReversals !== false }).fields;
  };
}
