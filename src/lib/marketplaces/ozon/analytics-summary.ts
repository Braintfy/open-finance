// PURPOSE: Compute Ozon buyer KPIs and chart buckets from the same signed facts and coverage.
import { averageBuyerPrice, emptySales, type Sales } from '@/lib/metrics/ozon-sales';
import type { getOzonSales } from '@/lib/metrics/ozon-sales-query';
import { containsDay, eachDay, mskDayOf, type Period } from '@/lib/metrics/period';
import type { OzonAdsTotals } from './ads-totals';

type SalesReport = Pick<Awaited<ReturnType<typeof getOzonSales>>, 'byDay' | 'incompleteDays' | 'total' | 'coverage'>;
type AdsReport = Pick<OzonAdsTotals, 'coveredDates' | 'adsRub' | 'byDay' | 'adsSource'>;
export type Granularity = 'day' | 'week' | 'month';

function measures(s: Sales, adsRub: number, comparable: boolean) {
  const revenueRub = s.gross / 100;
  // Keep old link keys. "orders" is the signed quantity sold, unrelated to orders in transit.
  return {
    revenueRub,
    orders: s.units,
    refundsRub: s.refunds / 100,
    returnedUnits: s.returnedUnits,
    afterRefundsRub: (s.gross - s.refunds) / 100,
    adsRub,
    drrPct: comparable && s.gross > 0 ? (adsRub / revenueRub) * 100 : null,
    aovRub: averageBuyerPrice(s),
    cpoRub: comparable && s.units > 0 ? adsRub / s.units : null,
  };
}

export function periodMeasures(period: Period, sales: SalesReport, ads: AdsReport, now = new Date()) {
  const salesComplete = sales.coverage.days === sales.coverage.requested && !sales.coverage.rejected;
  const adsComplete = ads.coveredDates.length === sales.coverage.requested && ads.adsSource === 'expense';
  const comparable = salesComplete && adsComplete;
  return {
    coverage: {
      ...sales.coverage,
      adsDays: ads.coveredDates.length,
      adsThrough: ads.coveredDates.at(-1) ?? null,
      salesComplete,
      adsComplete,
      comparable,
      currentDay: containsDay(period, mskDayOf(now)),
    },
    kpi: measures(sales.total, ads.adsRub, comparable),
  };
}

function bucketKey(date: string, granularity: Granularity) {
  if (granularity === 'day') return date;
  if (granularity === 'month') return date.slice(0, 7);
  const day = new Date(date + 'T00:00:00Z');
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7);
  return day.toISOString().slice(0, 10);
}

export function chartPoints(period: Period, sales: SalesReport, ads: AdsReport, granularity: Granularity) {
  const calendar = new Set(ads.coveredDates);
  const spend = new Map(ads.byDay.map((r) => [r.date, Math.round(r.adsRub * 100)]));
  function start(date: string) {
    return { date, lastDate: date, sold: emptySales(), expense: 0, days: 0, salesDays: 0, adsDays: 0, hasAds: false };
  }
  const buckets = new Map<string, ReturnType<typeof start>>();
  for (const date of eachDay(period)) {
    const key = bucketKey(date, granularity);
    const b = buckets.get(key) ?? start(date);
    b.lastDate = date;
    b.days++;
    const sale = sales.byDay.get(date);
    if (sale) {
      if (!sales.incompleteDays.has(date)) b.salesDays++;
      b.sold.gross += sale.gross;
      b.sold.units += sale.units;
      b.sold.refunds += sale.refunds;
      b.sold.returnedUnits += sale.returnedUnits;
    }
    if (calendar.has(date)) b.adsDays++;
    if (spend.has(date)) {
      b.hasAds = true;
      b.expense += spend.get(date)!;
    }
    buckets.set(key, b);
  }
  return Array.from(buckets.values(), (b) => {
    const salesOk = b.salesDays === b.days;
    const adsOk = b.adsDays === b.days && b.hasAds && ads.adsSource === 'expense';
    const m = measures(b.sold, b.expense / 100, salesOk && adsOk);
    // Never draw a zero for a missing day, or a partial week as a full week.
    return {
      date: b.date,
      lastDate: b.lastDate,
      revenueRub: salesOk ? m.revenueRub : null,
      orders: salesOk ? m.orders : null,
      refundsRub: salesOk ? m.refundsRub : null,
      returnedUnits: salesOk ? m.returnedUnits : null,
      afterRefundsRub: salesOk ? m.afterRefundsRub : null,
      adsRub: adsOk ? m.adsRub : null,
      drrPct: m.drrPct,
      aovRub: salesOk ? m.aovRub : null,
      cpoRub: m.cpoRub,
    };
  });
}
