// PURPOSE: Keep Ozon Performance periods, expense attribution and block bindings consistent.
import { isIsoDate, periodDays } from '@/lib/metrics/period';
import {
  parseOzonPeriodFromRequest, resolveOzonQueryPeriod, validSalesRequest, type OzonQueryPeriod,
} from './query-period';

export type AdKind = 'campaigns' | 'top-ads' | 'search-phrases';
type RankedKind = Exclude<AdKind, 'campaigns'>;
type Numeric = string | number;

export function parseAdRequest(kind: AdKind, params: URLSearchParams) {
  const accountId = params.get('accountId');
  const keys = ['accountId', 'fromDate', 'toDateExclusive', 'from', 'to', 'limit'];
  if (keys.some((key) => params.getAll(key).length > 1)) return null;
  const modern = params.has('fromDate') || params.has('toDateExclusive');
  const legacy = params.has('from') || params.has('to');
  if (modern && legacy) return null;
  if (legacy && ['from', 'to'].some((key) => {
    const value = params.get(key) ?? '';
    return !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))?$/.test(value)
      || !isIsoDate(value.slice(0, 10));
  })) return null;
  const period = !modern && !legacy && kind === 'top-ads'
    ? resolveOzonQueryPeriod('30d')
    : parseOzonPeriodFromRequest(params.get('fromDate'), params.get('toDateExclusive'), params.get('from'), params.get('to'));
  if (!validSalesRequest(period, accountId)) return null;
  const raw = params.get('limit');
  if (raw !== null && !/^[1-9]\d{0,2}$/.test(raw)) return null;
  const limit = raw === null ? (kind === 'search-phrases' ? 100 : 50) : Number(raw);
  if (limit > 500) return null;
  return { accountId, period, limit };
}

type MetricsInput = {
  expense: Numeric | null;
  orders: Numeric | null;
  ordered: Numeric | null;
  views: Numeric | null;
  clicks: Numeric | null;
  carts?: Numeric | null;
  attributionExpense?: Numeric | null;
};

const numberOrNull = (v: Numeric | undefined | null) => v == null ? null : Number(v);
const rub = (v: number | null) => v === null ? null : v / 100;
const pct = (v: number | null, base: number | null) =>
  v !== null && base !== null && base > 0 ? (v / base) * 100 : null;
const perUnit = (v: number | null, count: number | null) =>
  v !== null && count !== null && count > 0 ? Math.round(v / count) : null;

// The campaign report can include CPO or banner spending with no SKU attribution.
// Ratios always use the numerator from the same report as their denominator.
export function tableMetrics(input: MetricsInput) {
  const expenseKopecks = numberOrNull(input.expense);
  const attributionExpenseKopecks = input.attributionExpense === undefined
    ? expenseKopecks : numberOrNull(input.attributionExpense);
  const ordersKopecks = numberOrNull(input.ordered);
  const orders = numberOrNull(input.orders);
  const views = numberOrNull(input.views);
  const clicks = numberOrNull(input.clicks);
  const cpcKopecks = perUnit(attributionExpenseKopecks, clicks);
  const cpoKopecks = perUnit(attributionExpenseKopecks, orders);
  return {
    expenseKopecks, attributionExpenseKopecks, ordersKopecks, orders, views, clicks,
    cartAdds: numberOrNull(input.carts), ctrPct: pct(clicks, views),
    cpcKopecks, cpoKopecks, drrPct: pct(attributionExpenseKopecks, ordersKopecks),
    // Existing public API fields remain rubles. UI and bindings consume only integer kopecks.
    expenseRub: rub(expenseKopecks), ordersRub: rub(ordersKopecks),
    cpcRub: rub(cpcKopecks), cpoRub: rub(cpoKopecks),
  };
}

export type AdMetrics = ReturnType<typeof tableMetrics>;
export type CampaignCoverage = {
  requested: number;
  expenseDays: number;
  attributionDays: number;
  mixedDays: number;
};
export type AdSummary = AdMetrics & {
  coverage?: CampaignCoverage;
  count: number | null;
  activeCount: number | null;
  days: number;
  through: string | null;
  source: 'expense' | 'mixed' | 'fallback' | 'sku' | 'phrase' | null;
  moneyKopecks: number | null;
  bonusKopecks: number | null;
  statsAreAccountWide: boolean;
};

export type RankedRow = MetricsInput & {
  accountId: string;
  item: string;
  offerId?: string | null;
  articleRaw?: string | null;
  days: Numeric;
  through: string;
  rowCount: Numeric;
  allViews: Numeric;
  allClicks: Numeric;
  allOrders: Numeric;
  allOrdered: Numeric | null;
  allExpense: Numeric;
};

export function rankedSummary(kind: RankedKind, first: RankedRow | undefined): AdSummary {
  return {
    ...tableMetrics({
      expense: kind === 'top-ads' ? first?.allExpense ?? null : null,
      orders: kind === 'top-ads' ? first?.allOrders ?? null : null,
      ordered: kind === 'top-ads' ? first?.allOrdered ?? null : null,
      views: first?.allViews ?? null, clicks: first?.allClicks ?? null,
    }),
    days: Number(first?.days ?? 0), through: first?.through ?? null,
    count: numberOrNull(first?.rowCount), activeCount: null,
    source: first ? (kind === 'top-ads' ? 'sku' : 'phrase') : null,
    moneyKopecks: null, bonusKopecks: null, statsAreAccountWide: false,
  };
}

export type SkuLabel = {
  accountId: string;
  sku: string | null;
  name: string;
  article: string | null;
  ozonSku?: string | null;
  productId?: string | null;
};

// Label joins run after ranking. Multiple indistinguishable matches leave a bare SKU.
export function skuLabel(row: RankedRow, candidates: readonly SkuLabel[]) {
  let best: SkuLabel | null = null;
  let score = 0;
  for (const product of candidates) {
    if (product.accountId !== row.accountId) continue;
    const rank = product.sku === row.item ? 4 : product.ozonSku === row.item ? 3 :
      product.productId === row.item ? 2 :
      product.article && (product.article === row.offerId || product.article === row.articleRaw) ? 1 : 0;
    if (rank > score) {
      best = product;
      score = rank;
    } else if (rank === score) best = null;
  }
  return best;
}

export type CampaignDay = { accountId: string; date: string; campaignId: string | null; expense: Numeric } & (
  | { source: 'expense'; money: Numeric; bonus: Numeric; advObjectType?: string | null; mixed?: boolean }
  | { source: 'cpo' }
  | { source: 'sku'; orders: Numeric; ordered: Numeric; views: Numeric; clicks: Numeric; carts: Numeric }
);
export type CampaignInfo = {
  accountId: string;
  campaignId: string;
  title: string | null;
  state: string | null;
  advObjectType: string | null;
  paymentType: string | null;
  dailyBudgetKopecks: number | null;
  budgetKopecks: number | null;
  startDate: string | null;
  endDate: string | null;
};

export function isActiveCampaign(state: string | null) {
  return state === 'CAMPAIGN_STATE_RUNNING' || state === 'RUNNING';
}

function blankTotals() {
  return {
    expense: null as number | null, attributionExpense: null as number | null,
    orders: null as number | null, ordered: null as number | null,
    clicks: null as number | null, views: null as number | null, carts: null as number | null,
  };
}

const dayKey = (d: CampaignDay) => d.accountId + ':' + d.date;
const campaignIdOf = (d: CampaignDay) => d.campaignId && !d.campaignId.startsWith('__store__:') ? d.campaignId : null;

// A date observed in any report is not proof that both reports arrived. Track the
// two calendars separately and check each paid SKU campaign within its own shop.
function campaignCalendar(
  period: OzonQueryPeriod, daily: CampaignDay[], metadata: Map<string, CampaignInfo>, accountCount?: number,
) {
  const requested = periodDays(period);
  const accounts = new Set<string>();
  const observedCampaigns = new Map<string, Set<string>>();
  const days = new Map<string, {
    date: string; accountId: string; bills: Set<string>; stats: Set<string>;
    mixed: boolean; missingSku: boolean; missingBill: boolean;
  }>();
  for (const d of daily) {
    accounts.add(d.accountId);
    const key = dayKey(d);
    const day = days.get(key) ?? {
      date: d.date, accountId: d.accountId, bills: new Set<string>(), stats: new Set<string>(),
      mixed: false, missingSku: false, missingBill: false,
    };
    const id = campaignIdOf(d) ?? '';
    if (d.source === 'expense') {
      day.bills.add(id);
      if (d.mixed || (day.bills.has('') && day.bills.size > 1)) day.mixed = true;
    } else if (d.source === 'sku') {
      day.stats.add(id);
      if (id) {
        if (!observedCampaigns.has(d.accountId)) observedCampaigns.set(d.accountId, new Set());
        observedCampaigns.get(d.accountId)!.add(id);
      }
    }
    days.set(key, day);
  }
  const missing = new Set<string>();
  for (const d of daily) {
    if (d.source === 'cpo' || !Number(d.expense)) continue;
    const day = days.get(dayKey(d))!;
    const id = campaignIdOf(d) ?? '';
    if (d.source === 'sku') {
      if (id && !day.bills.has('') && !day.bills.has(id)) day.missingBill = true;
      continue;
    }
    const key = d.accountId + ':' + id;
    const type = d.advObjectType?.trim().toUpperCase() || metadata.get(key)?.advObjectType?.trim().toUpperCase();
    // A legacy shop-only report can substantiate the shop total, never a named campaign.
    if (type && type !== 'SKU') continue;
    if (id ? day.stats.has(id) : day.stats.size > 0) continue;
    missing.add(key);
    if (!(day.stats.size === 1 && day.stats.has(''))) day.missingSku = true;
  }
  const shops = accountCount ?? accounts.size;
  const mixed = new Set<string>();
  const detailed = new Set<string>();
  const bills = new Map<string, number>();
  const stats = new Map<string, number>();
  const detailDays = new Map<string, number>();
  const legacyDays = new Map<string, number>();
  for (const [key, d] of days) {
    if (d.mixed) mixed.add(d.date);
    if (d.bills.size && !d.mixed && !d.missingBill) {
      bills.set(d.date, (bills.get(d.date) ?? 0) + 1);
      const legacy = d.bills.has('');
      const map = legacy ? legacyDays : detailDays;
      map.set(d.accountId, (map.get(d.accountId) ?? 0) + 1);
      if (!legacy) detailed.add(key);
    }
    // Without a detailed bill we cannot distinguish an idle campaign from a
    // missed report. One campaign's rows do not fill another campaign's gaps.
    const named = d.stats.size - Number(d.stats.has(''));
    if (d.stats.size && !d.missingSku &&
        (detailed.has(key) || !named || named === observedCampaigns.get(d.accountId)?.size)) {
      stats.set(d.date, (stats.get(d.date) ?? 0) + 1);
    }
  }
  const covered = (map: Map<string, number>) => [...map.values()].filter((n) => n === shops).length;
  return {
    primary: (day: CampaignDay) => !!days.get(dayKey(day))?.bills.size,
    overlaps: (day: CampaignDay) => day.source === 'expense' && !campaignIdOf(day) && days.get(dayKey(day))!.bills.size > 1,
    detailed, missing, detailDays, legacyDays,
    coverage: { requested, expenseDays: covered(bills), attributionDays: covered(stats), mixedDays: mixed.size },
  };
}

// Retain observed amounts for the labelled partial view, never a partial ratio.
function campaignMetrics(input: MetricsInput, complete: boolean) {
  const values = tableMetrics(input);
  return complete ? values : {
    ...values, drrPct: null, ctrPct: null, cpcKopecks: null, cpcRub: null, cpoKopecks: null, cpoRub: null,
  };
}

// One source of spend per account and Moscow day, including explicit zero expense.
// SKU attribution is retained on those days without adding its spend a second time.
export function campaignReport(period: OzonQueryPeriod, daily: CampaignDay[], campaigns: CampaignInfo[], accountCount?: number) {
  const dates = new Set<string>();
  const metadata = new Map(campaigns.map((c) => [c.accountId + ':' + c.campaignId, c]));
  const calendar = campaignCalendar(period, daily, metadata, accountCount);
  const { coverage } = calendar;
  const grouped = new Map<string, {
    accountId: string;
    campaignId: string | null;
    totals: ReturnType<typeof blankTotals>;
    skuWithoutDetail: Set<string>;
  }>();
  const total = blankTotals();
  let money = 0;
  let bonus = 0;
  let hasExpense = false;
  let fallback = false;
  for (const day of daily) {
    const primary = calendar.primary(day);
    if ((primary && day.source === 'cpo') || calendar.overlaps(day)) continue;
    if (!primary) fallback = true;
    dates.add(day.date);
    const campaignId = campaignIdOf(day);
    const key = day.accountId + ':' + (campaignId ?? '');
    const entry = grouped.get(key) ?? {
      accountId: day.accountId, campaignId, totals: blankTotals(), skuWithoutDetail: new Set<string>(),
    };
    grouped.set(key, entry);
    if (day.source === 'sku' && !calendar.detailed.has(dayKey(day))) entry.skuWithoutDetail.add(day.date);
    if (day.source === 'expense') {
      hasExpense = true;
      money += Number(day.money);
      bonus += Number(day.bonus);
    }
    for (const t of [entry.totals, total]) {
      if (day.source === 'expense' || !primary) t.expense = (t.expense ?? 0) + Number(day.expense);
      if (day.source === 'sku') {
        t.attributionExpense = (t.attributionExpense ?? 0) + Number(day.expense);
        for (const k of ['orders', 'ordered', 'clicks', 'views', 'carts'] as const) {
          t[k] = (t[k] ?? 0) + Number(day[k]);
        }
      }
    }
  }
  const rows = [...grouped].map(([key, entry]) => {
    const c = entry.campaignId ? metadata.get(key) : undefined;
    const dailyBudgetKopecks = c?.dailyBudgetKopecks ?? null;
    const budgetKopecks = c?.budgetKopecks ?? null;
    const billed = calendar.detailDays.get(entry.accountId) ?? 0;
    const expenseDays = entry.campaignId ? billed : calendar.legacyDays.get(entry.accountId);
    const expenseComplete = expenseDays === coverage.requested && entry.totals.expense !== null;
    // A paused campaign can have confirmed zero-spend days with no SKU rows.
    const attributionComplete = entry.totals.attributionExpense !== null && !calendar.missing.has(key) &&
      billed + entry.skuWithoutDetail.size === coverage.requested;
    return {
      ...campaignMetrics(entry.totals, attributionComplete), accountId: entry.accountId, campaignId: entry.campaignId,
      expenseComplete, attributionComplete,
      title: c?.title ?? null, state: c?.state ?? null, advObjectType: c?.advObjectType ?? null,
      paymentType: c?.paymentType ?? null, startDate: c?.startDate ?? null, endDate: c?.endDate ?? null,
      dailyBudgetKopecks, budgetKopecks,
      dailyBudgetRub: rub(dailyBudgetKopecks), budgetRub: rub(budgetKopecks),
    };
  });
  rows.sort((a, b) => (b.expenseKopecks ?? -Infinity) - (a.expenseKopecks ?? -Infinity) ||
    (a.campaignId ?? '').localeCompare(b.campaignId ?? ''));
  const identified = rows.filter((r) => r.campaignId !== null);
  const summary: AdSummary = {
    ...campaignMetrics(total, coverage.attributionDays === coverage.requested), coverage,
    count: identified.length || null,
    activeCount: identified.some((r) => r.state) ? identified.filter((r) => isActiveCampaign(r.state)).length : null,
    source: hasExpense ? (fallback ? 'mixed' : 'expense') : fallback ? 'fallback' : null,
    moneyKopecks: hasExpense && !fallback ? money : null,
    bonusKopecks: hasExpense && !fallback ? bonus : null,
    statsAreAccountWide: identified.length < rows.length,
    days: dates.size, through: [...dates].sort().at(-1) ?? null,
  };
  return { ok: true as const, rows, period, summary };
}

export type AdReport<K extends AdKind> = {
  ok: true;
  period: OzonQueryPeriod;
  summary: AdSummary;
  rows: K extends 'campaigns' ? ReturnType<typeof campaignReport>['rows'] :
    K extends 'search-phrases' ? (AdMetrics & { accountId: string; phrase: string })[] :
    (AdMetrics & { accountId: string; sku: string; name: string | null; article: string | null; buyerKopecks: number | null })[];
  buyerCoverage?: { days: number; requested: number; rejected: number };
};

type AdField = { name: string; label: string; format: 'number' | 'money'; key: keyof AdMetrics | 'count' | 'activeCount' };

function fields(kind: AdKind): AdField[] {
  const spend = kind === 'campaigns' ? 'Расход кампаний' : 'Расход по SKU';
  const list: AdField[] = kind === 'search-phrases' ? [
    { name: 'value', label: 'Клики по запросам', key: 'clicks', format: 'number' },
  ] : [
    { name: 'value', label: spend, key: 'expenseKopecks', format: 'money' },
    { name: 'totalExpenseRub', label: spend, key: 'expenseKopecks', format: 'money' },
    { name: 'totalOrders', label: 'Продано по рекламе (шт.)', key: 'orders', format: 'number' },
  ];
  if (kind !== 'campaigns') list.push(
    { name: 'totalClicks', label: 'Клики', key: 'clicks', format: 'number' },
    { name: 'totalViews', label: 'Показы', key: 'views', format: 'number' },
    { name: 'avgCtrPct', label: 'CTR (%)', key: 'ctrPct', format: 'number' },
  );
  if (kind !== 'search-phrases') list.push(
    { name: 'totalOrdersRub', label: 'Продажи по рекламе SKU', key: 'ordersKopecks', format: 'money' },
    { name: 'avgDrrPct', label: 'ДРР по рекламе SKU (%)', key: 'drrPct', format: 'number' },
  );
  if (kind === 'campaigns') list.push(
    { name: 'campaignsCount', label: 'Кампании за период', key: 'count', format: 'number' },
    { name: 'activeCampaignsCount', label: 'Активны сейчас', key: 'activeCount', format: 'number' },
  );
  if (kind === 'top-ads') list.push({ name: 'rowCount', label: 'Товары за период', key: 'count', format: 'number' });
  if (kind === 'search-phrases') list.push({ name: 'phrasesCount', label: 'Поисковые фразы', key: 'count', format: 'number' });
  return list;
}

export function adFields(kind: AdKind) {
  return fields(kind).map(({ name, label, format }) => ({ name, label, format }));
}

export function adValues(kind: AdKind, summary: AdSummary | null, period?: OzonQueryPeriod): Record<string, number | null> {
  const c = summary?.coverage;
  const requested = period ? periodDays(period) : c?.requested;
  const complete = (days?: number) => requested == null || days === requested;
  return Object.fromEntries(fields(kind).map(({ name, key }) => {
    const attribution = key === 'ordersKopecks' || key === 'orders' || key === 'drrPct';
    const days = kind === 'campaigns' ? (attribution ? c?.attributionDays : c?.expenseDays) : summary?.days;
    return [name, complete(days) ? summary?.[key] ?? null : null];
  }));
}
