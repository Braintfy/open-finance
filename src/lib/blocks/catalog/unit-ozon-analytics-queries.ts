// PURPOSE: Связи блоков Ozon используют ровно ту же выборку продаж, что и таблица.
import { getProductAnalytics } from '@/lib/marketplaces/ozon/product-analytics';
import {
  getPreviousOzonQueryPeriod,
  resolveOzonQueryPeriod,
} from '@/lib/marketplaces/ozon/query-period';
import { type OzonAnalyticsPeriodPreset } from './unit-ozon-analytics-types';

export type OzonAnalyticsTotals = {
  hasPaymentsData: boolean;
  comparable: boolean;
  revenueRub: number;
  adsRub: number;
  totalCostRub: number | null;
  totalProfitRub: number | null;
  soldUnits: number;
  refundsRub: number;
  delivered: number;
  cancelled: number;
  returned: number;
  qtyDelivered: number;
  productsWithSales: number;
  rowsCount: number;
  stockTotal: number;
  avgBuyoutPct: number | null;
  drrPct: number | null;

  // --- Top-SKU метрики (для модалки связей) ----------------------------
  /** ₽ выручки топ-1 товара (DESC by revenue). */
  top1Revenue: number;
  /** Артикул топ-1 товара. */
  top1Article: string | null;
  /** Название топ-1 товара. */
  top1Name: string | null;
  /** ДРР по топ-1 товару (%, null если ads = 0). */
  top1Drr: number | null;
  /** Расход на топ-1 товара. */
  top1Ads: number;
  /** Средний ДРР по SKU с продажами. */
  avgDrr: number | null;
  /** Максимальный ДРР среди SKU с продажами. */
  maxDrr: number | null;
  /** Стоимость остатков (cost × qty stock) в ₽. */
  totalStockValueRub: number;

  // --- Previous period (опц., только если includePrevious=true) --------
  /** Выручка за тот же диапазон сдвинутый назад. */
  revenuePrev: number | null;
  /** Расход за тот же диапазон сдвинутый назад. */
  adsPrev: number | null;
  /** Заказы за тот же диапазон сдвинутый назад. */
  ordersPrev: number | null;
  /** Δ% выручка к прошлому периоду. */
  deltaRevenuePct: number | null;
  /** Δ% расход к прошлому периоду. */
  deltaAdsPct: number | null;
  /** Δ% заказы к прошлому периоду. */
  deltaOrdersPct: number | null;

  /** Какой источник использован для adsRub. */
  adsSource: 'expense' | 'performance' | 'transactions-heuristic' | 'none';
};

/**
 * Быстрый серверный расчёт агрегатов аналитики Ozon.
 * Возвращает totals + top-1 SKU + опц. previous period.
 */
export async function getOzonAnalyticsTotals(
  tenantId: string,
  accountId: string | null,
  periodPreset: OzonAnalyticsPeriodPreset = '30d',
  customFrom: string | null = null,
  customTo: string | null = null,
  options: { includePrevious?: boolean; countUnits?: boolean; excludeToday?: boolean } = {},
): Promise<OzonAnalyticsTotals> {
  const msc = resolveOzonQueryPeriod(periodPreset, customFrom, customTo);
  if (options.excludeToday) {
    const today = resolveOzonQueryPeriod('today').fromDate;
    if (msc.toDateExclusive > today) msc.toDateExclusive = today;
  }
  const totals = await runAggregate(tenantId, accountId, msc.fromDate, msc.toDateExclusive);

  // --- Previous period (опционально) ------------------------------------
  let revenuePrev: number | null = null;
  let adsPrev: number | null = null;
  let ordersPrev: number | null = null;
  let deltaRevenuePct: number | null = null;
  let deltaAdsPct: number | null = null;
  let deltaOrdersPct: number | null = null;
  if (options.includePrevious) {
    const prev = getPreviousOzonQueryPeriod(msc);
    const prevTotals = await runAggregate(tenantId, accountId, prev.fromDate, prev.toDateExclusive);
    revenuePrev = prevTotals.hasPaymentsData ? prevTotals.revenueRub : null;
    adsPrev = prevTotals.adsRub;
    ordersPrev = options.countUnits
      ? prevTotals.hasPaymentsData
        ? prevTotals.soldUnits
        : null
      : prevTotals.delivered;
    if (totals.comparable && prevTotals.comparable)
      deltaRevenuePct = computeDeltaPct(totals.revenueRub, revenuePrev);
    deltaAdsPct = computeDeltaPct(totals.adsRub, adsPrev);
    if (!options.countUnits || (totals.comparable && prevTotals.comparable))
      deltaOrdersPct = computeDeltaPct(
        options.countUnits ? totals.soldUnits : totals.delivered,
        ordersPrev,
      );
  }

  return {
    ...totals,
    revenuePrev,
    adsPrev,
    ordersPrev,
    deltaRevenuePct,
    deltaAdsPct,
    deltaOrdersPct,
  };
}

function computeDeltaPct(curr: number, prev: number | null): number | null {
  if (prev === null || !Number.isFinite(prev) || prev === 0) return null;
  return Math.round(((curr - prev) / prev) * 1000) / 10;
}

type CoreTotals = Omit<
  OzonAnalyticsTotals,
  'revenuePrev' | 'adsPrev' | 'ordersPrev' | 'deltaRevenuePct' | 'deltaAdsPct' | 'deltaOrdersPct'
>;

async function runAggregate(
  tenantId: string,
  accountId: string | null,
  fromDate: string,
  toDateExclusive: string,
): Promise<CoreTotals> {
  const {
    totals: t,
    rows,
    adsSource,
    coverage,
  } = await getProductAnalytics(tenantId, accountId, {
    fromDate,
    toDateExclusive,
    timezone: 'Europe/Moscow',
  });
  const ratios = rows.flatMap((r) => (r.drrPct === null ? [] : [r.drrPct]));
  const buyouts = rows.flatMap((r) => (r.buyoutPct === null ? [] : [r.buyoutPct]));
  const mean = (ns: number[]) =>
    ns.length ? Math.round((ns.reduce((sum, n) => sum + n, 0) * 10) / ns.length) / 10 : null;
  const top = rows.find((r) => r.revenueRub > 0);
  // Пока нет исторической себестоимости, итог затрат и прибыль не публикуем как факты.
  return {
    ...t,
    adsSource,
    totalCostRub: null,
    totalProfitRub: null,
    hasPaymentsData: coverage.days > 0,
    comparable: coverage.days === coverage.requested && coverage.rejected === 0,
    rowsCount: rows.length,
    avgBuyoutPct: mean(buyouts),
    stockTotal: rows.reduce((s, r) => s + r.stockMarketplace + r.stockOwn, 0),
    totalStockValueRub: rows.reduce((s, r) => s + r.costRub * (r.stockMarketplace + r.stockOwn), 0),
    qtyDelivered: rows.reduce((s, r) => s + r.qtyDelivered, 0),
    top1Revenue: top?.revenueRub ?? 0,
    top1Article: top?.article ?? null,
    top1Name: top?.name ?? null,
    top1Drr: top?.drrPct ?? null,
    top1Ads: top?.adsRub ?? 0,
    avgDrr: mean(ratios),
    maxDrr: ratios.length ? Math.max(...ratios) : null,
  };
}
