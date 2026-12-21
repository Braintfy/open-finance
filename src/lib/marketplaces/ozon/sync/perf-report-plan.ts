// PURPOSE: Validate Performance windows, source scopes and atomic write sets without I/O.
import { addDays, addMonths, diffDays, isIsoDate, monthOf, mskDayOf } from '@/lib/metrics/period';
import { rublesToKopecks } from '@/lib/unit-economics/types';
import { expenseTypeResolver, resolveCpoDay, type ExpensePart } from '../perf-expense';
import { OzonPerfApiError, OzonPerfDeadlineError } from '../performance/client';
import {
  isCpoDailyHeader, isSkuStatsHeader, parseCpoDailyRow, parseCsv, parsePhraseRow, parseSkuStatsRow,
  PerformanceReportError, PerformanceReportFailedError, PerformanceReportPendingError, type ExpenseDailyRow,
} from '../performance/endpoints';
import type { PerformanceReportQueue } from '../performance/report-history';
import { MAX_PERF_WINDOW_DAYS, type PerfPeriod } from './perf-period';
import type { StageContext } from './types';

function verify(condition: unknown): asserts condition {
  if (!condition) throw new PerformanceReportError();
}

function period(dateFrom: string, dateTo: string): PerfPeriod {
  const windowDays = diffDays(dateFrom, dateTo) + 1;
  verify(windowDays > 0 && windowDays <= 400);
  return { dateFrom, dateTo, windowDays };
}

export function perfWindow(
  ctx: Pick<StageContext, 'settings' | 'overrideFromDate' | 'overrideToDate'>,
  now = new Date(),
): PerfPeriod {
  const { overrideFromDate: from, overrideToDate: to } = ctx;
  if (from !== undefined || to !== undefined) {
    verify(isIsoDate(from) && isIsoDate(to));
    return period(from, to);
  }
  const days = ctx.settings.perfWindowDays ?? 30;
  verify(Number.isInteger(days) && days > 0 && days <= 400);
  const today = mskDayOf(now);
  const last = addDays(today, -1);
  if (days !== 30) return period(addDays(today, -days), last);
  // Existing settings persist the old default. Cover a missed run even after a short February.
  const previousMonth = addMonths(monthOf(today), -1);
  const overlap = addDays(today, -31);
  return period(overlap < previousMonth ? overlap : previousMonth, last);
}

function rangeRejected(error: unknown) {
  return error instanceof OzonPerfApiError && error.status === 400 && [
    '/api/client/statistics', '/api/client/statistics/phrases',
    '/api/client/statistics/all_sku_promo/products/generate',
    '/api/client/statistics/expense', '/api/client/statistics/expense/json',
  ].includes(error.path);
}

/** Keep both edges of the requested range. No polling retry or moving end date on a bad report. */
export async function collectReports<T>(
  requested: PerfPeriod,
  read: (part: PerfPeriod) => Promise<T[]>,
): Promise<T[]> {
  const output: T[] = [];
  let size = MAX_PERF_WINDOW_DAYS;
  let cursor = requested.dateFrom;
  while (cursor <= requested.dateTo) {
    const end = addDays(cursor, size - 1);
    const part = period(cursor, end < requested.dateTo ? end : requested.dateTo);
    let rows: T[];
    try {
      rows = await read(part);
    } catch (error) {
      if (part.windowDays <= 30 || !rangeRejected(error)) throw error;
      size = 30;
      continue;
    }
    verify(output.length + rows.length <= 150_000);
    for (const row of rows) output.push(row);
    cursor = addDays(part.dateTo, 1);
  }
  return output;
}

/** Never propagate external payloads, request URLs, campaign IDs or database errors. */
export function safePerfError(error: unknown) {
  if (error instanceof OzonPerfDeadlineError) return new OzonPerfDeadlineError().message;
  if (error instanceof PerformanceReportPendingError) return new PerformanceReportPendingError().message;
  if (error instanceof PerformanceReportFailedError) return new PerformanceReportFailedError().message;
  if (error instanceof PerformanceReportError) return new PerformanceReportError().message;
  if (error instanceof OzonPerfApiError && Number.isInteger(error.status) && error.status >= 400 && error.status < 600) {
    return 'Ozon Performance отклонил запрос (HTTP ' + error.status + ').';
  }
  return 'Не удалось получить или сохранить отчёт Ozon Performance. Повторите синхронизацию.';
}

type Campaign = {
  campaignId: string;
  advObjectType: string | null;
  paymentType: string | null;
  state: string | null;
  startDate?: string | null;
  endDate?: string | null;
  raw: Record<string, unknown>;
};

export function campaignEligible(
  campaign: Campaign, kind: 'sku' | 'phrases' | 'cpo', span?: PerfPeriod, observed = false,
) {
  const { campaignId, state, advObjectType, raw } = campaign;
  if (!/^\d{1,20}$/.test(campaignId) || /^0+$/.test(campaignId)) return false;
  const status = state?.replace(/^CAMPAIGN_STATE_/, '');
  if (status && !['RUNNING', 'PAUSED', 'FINISHED'].includes(status) && (!observed || kind === 'phrases')) return false;
  if (span && !observed) {
    const { startDate, endDate } = campaign;
    if (isIsoDate(startDate) && startDate > span.dateTo) return false;
    if (status === 'FINISHED' && isIsoDate(endDate) && endDate < span.dateFrom) return false;
  }
  if (kind === 'cpo') return advObjectType === 'ALL_SKU_PROMO' || advObjectType === 'SEARCH_PROMO';
  if (advObjectType !== 'SKU') return false;
  if (kind === 'sku') return true;
  const placements = Array.isArray(raw?.placement) ? raw.placement : [raw?.placement];
  const payment = campaign.paymentType ?? raw?.PaymentType ?? raw?.paymentType;
  return Boolean(state && payment === 'CPC' && placements.includes('PLACEMENT_TOP_PROMOTION'));
}

function checkedDate(day: unknown, span: PerfPeriod): string {
  verify(isIsoDate(day) && day >= span.dateFrom && day <= span.dateTo);
  return day;
}

function unique(set: Set<string>, key: string) {
  verify(!set.has(key));
  set.add(key);
}

// An undated correction belongs to the campaign, never to an individual product.
function campaignAdjustment(raw: Record<string, string>) {
  if (!/^(корректировка)$/i.test((raw['День'] ?? raw['Дата'] ?? '').trim())) return null;
  const present = Object.entries(raw).filter(([, v]) => v.trim());
  const charge = present.find(([k]) => /^расход(?:,?\s*₽)?(?:,?\s*с ндс)?$/i.test(k));
  verify(present.length === 2 && charge);
  const amount = charge[1].replace(/[ \u00a0\u202f]/g, '').replace(',', '.');
  verify(/^[+-]?\d{1,12}(?:\.\d{1,2})?$/.test(amount));
  return Math.round(Number(amount) * 100);
}

export function skuPlan(text: string, span: PerfPeriod, campaignId: string, onAdjustment?: (kopecks: number) => void) {
  const seen = new Set<string>();
  const rows = parseCsv(text, true);
  if (rows.length) verify(isSkuStatsHeader(rows[0]));
  let correction: number | null = null;
  const products = rows.filter((raw) => {
    const delta = campaignAdjustment(raw);
    if (delta === null) return true;
    verify(correction === null);
    correction = delta;
    return false;
  });
  if (correction !== null) {
    verify(products.length);
    onAdjustment?.(correction);
  }
  return products.map((raw) => {
    const row = parseSkuStatsRow(raw, true);
    verify(!row.campaignId || row.campaignId === campaignId);
    const date = checkedDate(row.date, span);
    unique(seen, date + ':' + row.sku);
    return {
      date, campaignId, sku: row.sku, views: row.views, clicks: row.clicks,
      // Drizzle checks the object's prototype before JSONB binding. parseCsv uses a null prototype.
      cartAdds: row.cartAdds, orders: row.orders, raw: { ...raw },
      ordersKopecks: rublesToKopecks(row.ordersRub),
      expenseKopecks: rublesToKopecks(row.expenseRub),
    };
  });
}

export function phrasePlan(text: string, span: PerfPeriod, campaignId: string) {
  const seen = new Set<string>();
  return parseCsv(text, true).map((raw) => {
    const row = parsePhraseRow(raw);
    verify(!row.campaignId || row.campaignId === campaignId);
    const date = checkedDate(row.date, span);
    unique(seen, date + ':' + row.sku + ':' + row.phrase);
    return {
      date, campaignId, sku: row.sku, phrase: row.phrase, views: row.views, clicks: row.clicks,
      // Database defaults are not observed zeros. Readers must leave these metrics unavailable.
      raw: { source: 'SEARCH_PHRASES', hasOrders: false, hasExpense: false },
    };
  });
}

/** Missing keys can signal a truncated day. Retain it in full until a verified refresh. */
export function incompleteDays<T extends { date: string }>(
  previous: readonly T[], next: readonly T[], key: (item: T) => string,
  paid: readonly { date: string }[] = [],
) {
  const keys = new Set<string>();
  for (const item of next) unique(keys, item.date + ':' + key(item));
  const incomplete = new Set<string>();
  for (const row of previous) {
    if (!keys.has(row.date + ':' + key(row))) incomplete.add(row.date);
  }
  if (paid.length) {
    const dates = new Set(next.map((r) => r.date));
    for (const row of paid) if (!dates.has(row.date)) incomplete.add(row.date);
  }
  return incomplete;
}

export function expensePlan(rows: ExpenseDailyRow[], span: PerfPeriod, campaigns: readonly Campaign[]) {
  const resolveType = expenseTypeResolver(campaigns);
  const seen = new Set<string>();
  return rows.map((row) => {
    const date = checkedDate(row.date, span);
    const campaignId = row.campaignId;
    verify(campaignId && /^\d{1,20}$/.test(campaignId) && !/^0+$/.test(campaignId));
    unique(seen, date + ':' + campaignId);
    verify([row.moneySpentRub, row.bonusSpentRub, row.totalSpentRub].every(Number.isFinite));
    const moneySpentKopecks = rublesToKopecks(row.moneySpentRub);
    const bonusSpentKopecks = rublesToKopecks(row.bonusSpentRub);
    const totalSpentKopecks = rublesToKopecks(row.totalSpentRub);
    verify([moneySpentKopecks, bonusSpentKopecks, totalSpentKopecks].every(Number.isSafeInteger));
    verify(moneySpentKopecks + bonusSpentKopecks === totalSpentKopecks);
    return {
      date, campaignId, advObjectType: resolveType(row),
      moneySpentKopecks, bonusSpentKopecks, totalSpentKopecks,
      raw: { ...row },
    };
  });
}

export function cpoReportPlan(text: string, span: PerfPeriod) {
  const seen = new Set<string>();
  const rows = parseCsv(text, true);
  if (rows.length) verify(isCpoDailyHeader(rows[0]));
  return rows.map((raw) => {
    const row = parseCpoDailyRow(raw, true);
    verify(row);
    unique(seen, checkedDate(row.date, span));
    return row;
  });
}

export type DailyExpense = ReturnType<typeof expensePlan>[number];
export type DailyCpoReport = ReturnType<typeof cpoReportPlan>[number];

type PreviousExpense = Pick<DailyExpense, 'date' | 'campaignId'> &
  Partial<Pick<DailyExpense, 'moneySpentKopecks' | 'bonusSpentKopecks' | 'totalSpentKopecks' | 'advObjectType'>>;

export function legacyExpense(row: PreviousExpense) {
  return row.campaignId.startsWith('__store__:');
}

function matchesSummary(summary: PreviousExpense, detail: readonly DailyExpense[]) {
  if (!detail.length) return false;
  for (const key of ['moneySpentKopecks', 'bonusSpentKopecks', 'totalSpentKopecks'] as const) {
    let sum = 0;
    for (const row of detail) {
      sum += row[key];
      if (!Number.isSafeInteger(sum)) return false;
    }
    if (sum !== summary[key]) return false;
  }
  return true;
}

/** Legacy store-only rows are controls, never additive spend. Reject ambiguous mixtures and unmatched types. */
function matchesLegacyDay(summaries: PreviousExpense[], rows: DailyExpense[]) {
  const byType = new Map<string, DailyExpense[]>();
  for (const row of rows) {
    const type = row.advObjectType ?? '';
    if (!byType.has(type)) byType.set(type, []);
    byType.get(type)!.push(row);
  }
  for (const row of summaries) {
    const [, type, date, extra] = row.campaignId.split(':');
    if (!type || date !== row.date || extra !== undefined) return false;
    const key = type.toUpperCase();
    if (key === 'UNKNOWN') return summaries.length === 1 && matchesSummary(row, rows);
    if (row.advObjectType && row.advObjectType.toUpperCase() !== key) return false;
    if (!matchesSummary(row, byType.get(key) ?? [])) return false;
    byType.delete(key);
  }
  return !byType.size;
}

/** A sparse period is normal. A key already seen for this shop, or spend from another source, is not optional. */
export function incompleteExpenses(
  previous: readonly PreviousExpense[],
  rows: readonly DailyExpense[],
  skuSpend: readonly { date: string; campaignId: string | null }[],
  cpoSpend: readonly { date: string }[],
  allSkuReport?: readonly DailyCpoReport[],
) {
  const partial = incompleteDays(previous.filter((r) => !legacyExpense(r)), rows, (r) => r.campaignId);
  const summaries = new Map<string, PreviousExpense[]>();
  for (const row of previous) {
    if (!legacyExpense(row)) continue;
    if (!summaries.has(row.date)) summaries.set(row.date, []);
    summaries.get(row.date)!.push(row);
  }
  const keys = new Set<string>();
  const byDate = new Map<string, DailyExpense[]>();
  const cpo = new Set<string>();
  const all = new Set<string>();
  for (const row of rows) {
    keys.add(row.date + ':' + row.campaignId);
    if (!byDate.has(row.date)) byDate.set(row.date, []);
    byDate.get(row.date)!.push(row);
    if (row.advObjectType === 'ALL_SKU_PROMO' || row.advObjectType === 'SEARCH_PROMO') cpo.add(row.date);
    if (row.advObjectType === 'ALL_SKU_PROMO' && row.totalSpentKopecks !== 0) all.add(row.date);
  }
  for (const [date, controls] of summaries) {
    if (!matchesLegacyDay(controls, byDate.get(date) ?? [])) partial.add(date);
  }
  for (const row of skuSpend) {
    if (row.campaignId ? !keys.has(row.date + ':' + row.campaignId) : !byDate.has(row.date)) {
      partial.add(row.date);
    }
  }
  for (const row of cpoSpend) if (!cpo.has(row.date)) partial.add(row.date);
  // SEARCH_PROMO and an unknown campaign are not evidence that an ALL_SKU charge was imported.
  // Undefined means this report was not requested, e.g. the owner disabled the CPO stage.
  if (allSkuReport) {
    const reported = new Set(allSkuReport.filter((r) => r.expenseRub !== 0).map((r) => r.date));
    for (const date of reported) if (!all.has(date)) partial.add(date);
    for (const date of all) if (!reported.has(date)) partial.add(date);
  }
  return partial;
}

export type CampaignCorrection = { kopecks: number; skuSum: number };
type Scope = Pick<StageContext, 'tenantId' | 'accountId'>;

export function correctionKey(scope: Scope, id: string, day: string) {
  return JSON.stringify([scope.tenantId, scope.accountId, id, day]);
}
export type PerfReportSnapshot = {
  queue?: PerformanceReportQueue;
  corrections?: Map<string, CampaignCorrection | null>;
  expense?: {
    key: string;
    pending: Promise<DailyExpense[]>;
    rejected: Set<string>;
    allSkuReport?: readonly DailyCpoReport[];
  };
};

function expenseKey(scope: Scope, span: PerfPeriod) {
  return JSON.stringify([scope.tenantId, scope.accountId, span.dateFrom, span.dateTo]);
}

/** Never start a download when inspecting evidence from a preceding enabled stage. */
export function expenseEvidence(snapshot: PerfReportSnapshot | undefined, scope: Scope, span: PerfPeriod) {
  const entry = snapshot?.expense;
  return entry?.key === expenseKey(scope, span) ? entry : undefined;
}

/** The runner owns one empty object per job. Cache even a rejection to avoid duplicate API attempts. */
export function expenseSnapshot(
  snapshot: PerfReportSnapshot | undefined, scope: Scope, span: PerfPeriod, load: () => Promise<DailyExpense[]>,
) {
  if (!snapshot) return load();
  const key = expenseKey(scope, span);
  if (snapshot.expense?.key !== key) snapshot.expense = { key, pending: load(), rejected: new Set() };
  return snapshot.expense.pending;
}

/** A partial expense day cannot replace an existing combined CPO daily total. */
export function cpoPlan(
  reports: readonly DailyCpoReport[],
  expenses: readonly DailyExpense[],
  excluded: ReadonlySet<string> = new Set(),
) {
  const byDate = new Map(reports.map((row) => [row.date, row]));
  verify(byDate.size === reports.length);
  const seen = new Set<string>();
  const parts = new Map<string, ExpensePart[]>();
  for (const row of expenses) {
    unique(seen, row.date + ':' + row.campaignId);
    const items = parts.get(row.date) ?? [];
    items.push({ advObjectType: row.advObjectType, kopecks: row.totalSpentKopecks });
    parts.set(row.date, items);
  }
  const rows = [];
  for (const date of new Set([...byDate.keys(), ...parts.keys()])) {
    if (excluded.has(date)) continue;
    const report = byDate.get(date);
    const result = resolveCpoDay(parts.get(date) ?? [], report ? rublesToKopecks(report.expenseRub) : undefined);
    if (!result) continue;
    rows.push({
      date, expenseKopecks: result.kopecks,
      ...(report ? {
        salesSearchKopecks: rublesToKopecks(report.salesSearchRub),
        salesRecoKopecks: rublesToKopecks(report.salesRecoRub),
        ordersSearch: report.ordersSearch, ordersReco: report.ordersReco, promotionStatus: report.status,
      } : {}),
      raw: {
        source: result.source, expenseRub: result.kopecks / 100,
        reportRub: report?.expenseRub ?? null,
        expenseRubOnly: result.source === 'expense' ? result.kopecks / 100 : null,
      },
    });
  }
  return rows;
}
