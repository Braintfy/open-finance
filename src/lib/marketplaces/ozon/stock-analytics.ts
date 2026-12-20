// PURPOSE: Pure stock, posting-period and sync coverage calculations for Ozon blocks.

import type { OzonClusterStocksPayload } from './cluster-stocks-query';
import type { SyncSummary } from '@/lib/db/schema/marketplaces';
import { addMonths, eachDay, isIsoDate, monthOf } from '@/lib/metrics/period';
import { moscowDateString, shiftIsoDate } from './sync/perf-period';
import { OZON_QUERY_TIMEZONE, type OzonQueryPeriod } from './query-period';

export type Store = { id: string; name: string; status: string };

export function storeLabel(stores: Store[]) {
  if (stores.length === 0) return 'Нет активных магазинов';
  if (stores.length === 1) return stores[0].name;
  return `Все активные магазины · ${stores.length}`;
}

export function moscowTime(iso: string | null): string {
  if (!iso || !Number.isFinite(Date.parse(iso))) return 'нет даты';
  return new Date(iso).toLocaleString('ru-RU', {
    timeZone: OZON_QUERY_TIMEZONE, day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

export function periodLabel(period: OzonQueryPeriod) {
  const date = (s: string) => s.split('-').reverse().join('.');
  const to = shiftIsoDate(period.toDateExclusive, -1);
  return period.fromDate === to ? date(to) : `${date(period.fromDate)} – ${date(to)}`;
}

// ozon_orders.order_created_at stores UTC in a timestamp without time zone.
// Convert the calendar boundaries once, leaving the indexed column untouched.
export function postingWindow(period: OzonQueryPeriod) {
  const utc = (date: string) => new Date(date + 'T00:00:00+03:00').toISOString();
  return { from: utc(period.fromDate), to: utc(period.toDateExclusive) };
}

export function healthWindow(now: Date): OzonQueryPeriod {
  const today = moscowDateString(now);
  return { fromDate: shiftIsoDate(today, -30), toDateExclusive: today, timezone: OZON_QUERY_TIMEZONE };
}

export function previousHealthMonth(now: Date): OzonQueryPeriod {
  const next = monthOf(moscowDateString(now));
  return { fromDate: addMonths(next, -1), toDateExclusive: next, timezone: OZON_QUERY_TIMEZONE };
}

export function dailyCoverage(period: OzonQueryPeriod, dates: string[]) {
  const observed = new Set(dates);
  const gaps: { from: string; to: string }[] = [];
  let days = 0;
  let expected = 0;
  let latest: string | null = null;
  for (let day = period.fromDate; day < period.toDateExclusive; day = shiftIsoDate(day, 1)) {
    expected++;
    if (observed.has(day)) {
      days++;
      latest = day;
    } else {
      const last = gaps.at(-1);
      if (last && shiftIsoDate(last.to, 1) === day) last.to = day;
      else gaps.push({ from: day, to: day });
    }
  }
  return { days, expected, gaps, latest };
}

export type ReportPresence = { kind: 'accruals' | 'invalidCurrency' | 'expense' | 'otherAds'; day: string };

export function dailyReports(period: OzonQueryPeriod, rows: ReportPresence[]) {
  const invalid = new Set(rows.filter((row) => row.kind === 'invalidCurrency').map((row) => row.day));
  const dates = (...kinds: ReportPresence['kind'][]) => rows.filter((row) => kinds.includes(row.kind)).map((row) => row.day);
  return {
    invalidCurrency: [...invalid].sort(),
    accruals: dailyCoverage(period, dates('accruals').filter((day) => !invalid.has(day))),
    expense: dailyCoverage(period, dates('expense')),
    ads: dailyCoverage(period, dates('expense', 'otherAds')),
  };
}

type MonthEvidence = {
  count: number;
  intact: boolean;
  checkedAt: number | null;
  refreshFailed: boolean;
  report: { from: string; to: string; documents: number; balance: unknown } | null;
};

// existingRealization checks that both exports cover a contiguous interval
// starting on the first day. A balance, if attached, covers that same interval.
// Presence and freshness do not mean the month's finances were reconciled.
export function realizationCoverage(period: OzonQueryPeriod, saved: MonthEvidence, stale: boolean) {
  const { report, refreshFailed } = saved;
  const valid = saved.count > 0 && saved.intact && report && report.documents > 0 &&
    report.from === period.fromDate && isIsoDate(report.to) && report.to >= report.from && report.to < period.toDateExclusive;
  const dates = valid ? eachDay({ fromDate: report.from, toDateExclusive: shiftIsoDate(report.to, 1) }) : [];
  const paired = dailyCoverage(period, dates);
  const balance = dailyCoverage(period, report?.balance ? dates : []);
  const checkedAt = valid && saved.checkedAt ? new Date(saved.checkedAt).toISOString() : null;
  const invalid = saved.count > 0 && !valid;
  return {
    period, paired, balance, checkedAt, documents: valid ? report.documents : 0,
    invalid, refreshFailed, stale: stale || refreshFailed || invalid,
    complete: !!checkedAt && !refreshFailed && !stale && !paired.gaps.length && !balance.gaps.length,
  };
}

export function ageHours(iso: string | null, now: Date) {
  if (!iso) return null;
  const diff = now.getTime() - Date.parse(iso);
  return diff >= 0 && Number.isFinite(diff) ? diff / 3_600_000 : null;
}

export function isStale(iso: string | null, now: Date) {
  const hours = ageHours(iso, now);
  return hours === null || hours > 24;
}

type RunScope = 'unknown' | 'none' | 'single' | 'selection' | 'full';

export type HealthJob = {
  kind: string;
  status: string;
  finishedAt: string;
  stages: Record<string, { status: string; issue: boolean }>;
};

type SyncStatusInput = {
  status: string;
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  perfConnected: boolean;
  perfStatus: string | null;
  perfLastSyncAt: string | null;
  stages: SyncSummary['stages'];
  latestJob?: HealthJob | null;
  enabledStages?: string[];
};

export function checkSync(input: SyncStatusInput, now: Date) {
  // Legacy summaries counted skipped stages as successful with zero rows.
  // A finished job is authoritative even for genuine zero-row loads.
  const job = input.latestJob;
  const stages = job
    ? Object.entries(job.stages)
      .filter(([, s]) => s.status === 'success' || s.status === 'error')
      .map(([key, s]) => ({ key, issue: s.status === 'error' || s.issue }))
    : Object.entries(input.stages)
      .filter(([, s]) => {
        if ('status' in s) return s.status === 'success' || s.status === 'error';
        return !s.ok || s.itemsProcessed !== 0 || s.itemsTotal != null || s.durationMs || s.warnings?.length;
      })
      .map(([key, s]) => ({ key, issue: !s.ok || !!s.error || !!s.warnings?.length }));
  const warnings = stages.filter((s) => s.issue).map((s) => s.key);
  const hasSellerStage = stages.some(({ key }) => !key.startsWith('perf'));
  const enabled = input.enabledStages;
  const runScope: RunScope = !job ? 'unknown' : !stages.length ? 'none' : job.kind !== 'full' ? 'single' :
    enabled?.length && enabled.every((key) => stages.some((s) => s.key === key)) ? 'full' : 'selection';
  const active = input.status === 'active';
  const lastStatus = job?.status ?? input.lastSyncStatus;
  const sellerAt = hasSellerStage && lastStatus !== 'error' ? input.lastSyncAt : null;
  const sellerHours = ageHours(sellerAt, now);
  const sellerStale = isStale(sellerAt, now);
  const perfStale = isStale(input.perfLastSyncAt, now);
  const sellerOk = active && lastStatus === 'success' && !sellerStale &&
    hasSellerStage && warnings.every((key) => key.startsWith('perf'));
  const perfOk = active && input.perfConnected && input.perfStatus === 'active' && !perfStale &&
    warnings.every((key) => !key.startsWith('perf'));
  return {
    sellerOk, perfOk, sellerStale, perfStale, sellerHours, hasSellerStage, warnings,
    runScope, latestJobAt: job?.finishedAt ?? null,
  };
}

const STOCK_LABELS: Record<string, string> = {
  fbo: 'Ozon · FBO', fbs: 'Продавец · FBS', crossborder: 'Cross-border', unknown: 'Тип не указан',
};

export function aggregateStockByType(products: { stockByType: unknown }[]) {
  const byType = new Map<string, { stock: number; productCount: number }>();
  let total = 0;
  let availableProducts = 0;
  let invalidEntries = 0;
  for (const { stockByType } of products) {
    if (!Array.isArray(stockByType)) continue;
    availableProducts++;
    const seen = new Set<string>();
    for (const entry of stockByType) {
      const raw = entry?.present;
      const present = typeof raw === 'string' && /^[0-9]+$/.test(raw) ? Number(raw) : raw;
      if (!Number.isSafeInteger(present) || present < 0) {
        invalidEntries++;
        continue;
      }
      if (present === 0) continue;
      const type = (typeof entry.type === 'string' && entry.type.trim().toLowerCase()) || 'unknown';
      const acc = byType.get(type) ?? { stock: 0, productCount: 0 };
      acc.stock += present;
      // Ozon may return several SKUs of the same type for one product card.
      if (!seen.has(type)) acc.productCount++;
      seen.add(type);
      byType.set(type, acc);
      total += present;
    }
  }
  const rows = Array.from(byType, ([type, row]) => ({
    type, cluster: Object.hasOwn(STOCK_LABELS, type) ? STOCK_LABELS[type] : type,
    ...row, sharePct: total ? (row.stock / total) * 100 : 0,
  })).sort((a, b) => b.stock - a.stock || a.cluster.localeCompare(b.cluster, 'ru'));
  return {
    rows, availableProducts, productCount: products.length, invalidEntries,
    totalStock: availableProducts && !(invalidEntries && !total) ? total : null,
  };
}

export function validStockAccount(accountId: string | null) {
  return accountId === null || /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(accountId);
}

export function validStockDates(from: string | null, to: string | null) {
  return isIsoDate(from) && isIsoDate(to) && from <= to && (Date.parse(to) - Date.parse(from)) / 86400000 < 400;
}

/** Both runtime bindings and the source picker publish integer kopecks. */
export function publishWarehouseTotals(data: OzonClusterStocksPayload | undefined) {
  const stock = data?.meta.warehouseStocksCount ? data.totals : undefined;
  const orders = data?.meta.storesWithOrders ? data.totals : undefined;
  return {
    totalStock: stock?.totalStock ?? null,
    freeStock: stock?.freeStock ?? null,
    reservedStock: stock?.reservedStock ?? null,
    promisedStock: stock?.promisedStock ?? null,
    skuCount: stock?.skuCount ?? null,
    ordersInPeriod: orders?.ordersInPeriod ?? null,
    revenueInPeriod: data?.meta.invalidLines ? null : orders?.orderValueKopecks ?? null,
    clustersCount: stock || orders ? data!.rows.length : null,
    warehousesCount: stock || orders ? data!.meta.warehouses?.total ?? null : null,
    warehouseStocksCount: data?.meta.warehouseStocksCount ?? null,
  };
}
