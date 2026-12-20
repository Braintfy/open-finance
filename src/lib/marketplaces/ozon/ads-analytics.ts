// PURPOSE: Keep Ozon Performance periods, expense attribution and block bindings consistent.
import { isIsoDate } from '@/lib/metrics/period';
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
export type AdSummary = AdMetrics & {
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
  | { source: 'expense'; money: Numeric; bonus: Numeric }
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

// One source of spend per account and Moscow day, including explicit zero expense.
// SKU attribution is retained on those days without adding its spend a second time.
export function campaignReport(period: OzonQueryPeriod, daily: CampaignDay[], campaigns: CampaignInfo[]) {
  const scope = (entry: CampaignDay) => entry.accountId + ':' + entry.date;
  const expenses = new Set(daily.filter((d) => d.source === 'expense').map(scope));
  const dates = new Set<string>();
  const metadata = new Map(campaigns.map((c) => [c.accountId + ':' + c.campaignId, c]));
  const grouped = new Map<string, {
    accountId: string;
    campaignId: string | null;
    totals: ReturnType<typeof blankTotals>;
  }>();
  const total = blankTotals();
  let money = 0;
  let bonus = 0;
  let fallback = false;
  for (const day of daily) {
    const primary = expenses.has(scope(day));
    if (primary && day.source === 'cpo') continue;
    if (!primary) fallback = true;
    dates.add(day.date);
    const campaignId = day.campaignId && !day.campaignId.startsWith('__store__:') ? day.campaignId : null;
    const key = day.accountId + ':' + (campaignId ?? '');
    const entry = grouped.get(key) ?? { accountId: day.accountId, campaignId, totals: blankTotals() };
    grouped.set(key, entry);
    if (day.source === 'expense') {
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
    return {
      ...tableMetrics(entry.totals), accountId: entry.accountId, campaignId: entry.campaignId,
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
    ...tableMetrics(total),
    count: identified.length || null,
    activeCount: identified.some((r) => r.state) ? identified.filter((r) => isActiveCampaign(r.state)).length : null,
    source: expenses.size ? (fallback ? 'mixed' : 'expense') : fallback ? 'fallback' : null,
    moneyKopecks: expenses.size && !fallback ? money : null,
    bonusKopecks: expenses.size && !fallback ? bonus : null,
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

export function adValues(kind: AdKind, summary: AdSummary | null): Record<string, number | null> {
  return Object.fromEntries(fields(kind).map(({ name, key }) => [name, summary?.[key] ?? null]));
}
