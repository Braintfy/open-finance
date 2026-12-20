// PURPOSE: Оплаты, проданные товары и реклама Ozon по дате начисления.
// + delta vs прошлый период + sparkline по дням. Tenant-scoped.
//
// Период — MSC YYYY-MM-DD (`fromDate` / `toDateExclusive`).
// Реклама — единый модуль `getOzonAdsTotals`.

import { NextResponse, type NextRequest } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { getOzonSales, type SalesRange } from '@/lib/metrics/ozon-sales-query';
import { averageBuyerPrice } from '@/lib/metrics/ozon-sales';
import { getOzonAdsTotals, type OzonAdsSource } from '@/lib/marketplaces/ozon/ads-totals';
import {
  getPreviousOzonQueryPeriod,
  parseOzonPeriodFromRequest,
  validSalesRequest,
  shiftOzonQueryPeriod,
  shiftOzonQueryPeriodMonths,
  type OzonQueryPeriod,
} from '@/lib/marketplaces/ozon/query-period';

export const runtime = 'nodejs';

export type CompareMode = 'previous' | 'week-ago' | 'month-ago';

export type OzonKpiResponse = {
  ok: true;
  current: {
    revenueRub: number;
    orders: number;
    adsRub: number;
    drrPct: number | null;
    aovRub: number | null;
    cpoRub: number | null;
  };
  previous: {
    revenueRub: number;
    orders: number;
    adsRub: number;
    drrPct: number | null;
    aovRub: number | null;
    cpoRub: number | null;
  };
  previousCoverage: Awaited<ReturnType<typeof getOzonSales>>['coverage'];
  byDay: Array<{ date: string; revenueRub: number; orders: number; adsRub: number }>;
  adsSource: OzonAdsSource;
  previousAdsSource: OzonAdsSource;
  ordersSource: 'accruals';
  coverage: Awaited<ReturnType<typeof getOzonSales>>['coverage'];
  compareMode: CompareMode;
  compareLabel: string;
  previousRange: { fromDate: string; toDateExclusive: string };
  period: OzonQueryPeriod;
  adsBreakdown: {
    expenseRub: number;
    cpcRub: number;
    cpoRub: number;
    moneyRub: number;
    bonusRub: number;
  };
  reconciliationGapPct: number | null;
};

// Сохраняем ключи привязок блоков. orders — число проданных единиц,
// aovRub и cpoRub рассчитаны на одну проданную единицу.
async function getAggregateForRange(args: SalesRange) {
  const [sales, ads] = await Promise.all([getOzonSales(args), getOzonAdsTotals(args)]);
  const adsByDay = new Map(ads.byDay.map((r) => [r.date, r.adsRub]));
  const byDay = Array.from(sales.byDay, ([date, day]) => ({
    date,
    revenueRub: day.gross / 100,
    orders: day.units,
    adsRub: adsByDay.get(date) ?? 0,
  })).sort((a, b) => a.date.localeCompare(b.date));
  const { gross, units } = sales.total;
  const revenueRub = gross / 100;
  const complete = sales.coverage.days === sales.coverage.requested && !sales.coverage.rejected;
  const hasAds = ads.adsSource !== 'none';
  return {
    kpi: {
      revenueRub,
      orders: units,
      adsRub: ads.adsRub,
      drrPct: complete && hasAds && gross > 0 ? (ads.adsRub / revenueRub) * 100 : null,
      aovRub: averageBuyerPrice(sales.total),
      cpoRub: complete && hasAds && units > 0 ? ads.adsRub / units : null,
    },
    byDay,
    coverage: sales.coverage,
    adsSource: ads.adsSource,
    adsBreakdown: ads.breakdown,
    reconciliationGapPct: ads.reconciliationGapPct,
  };
}

export async function GET(req: NextRequest) {
  try {
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const { tenantId } = tenant.ctx;
    const url = new URL(req.url);
    const accountId = url.searchParams.get('accountId');
    const period = parseOzonPeriodFromRequest(
      url.searchParams.get('fromDate'),
      url.searchParams.get('toDateExclusive'),
      url.searchParams.get('from'),
      url.searchParams.get('to'),
    );
    if (!validSalesRequest(period, accountId)) {
      return NextResponse.json(
        { ok: false, error: 'fromDate/toDateExclusive required (YYYY-MM-DD MSC)' },
        { status: 400 },
      );
    }

    const compareModeParam = url.searchParams.get('compareMode');
    const compareMode: CompareMode =
      compareModeParam === 'week-ago'
        ? 'week-ago'
        : compareModeParam === 'month-ago'
          ? 'month-ago'
          : 'previous';
    const prevPeriod =
      compareMode === 'week-ago'
        ? shiftOzonQueryPeriod(period, -7)
        : compareMode === 'month-ago'
          ? shiftOzonQueryPeriodMonths(period, -1)
          : getPreviousOzonQueryPeriod(period);
    const compareLabel =
      compareMode === 'week-ago'
        ? 'Неделя назад'
        : compareMode === 'month-ago'
          ? 'Месяц назад'
          : 'Прошлый период';

    const [current, previous] = await Promise.all([
      getAggregateForRange({
        tenantId,
        accountId,
        fromDate: period.fromDate,
        toDateExclusive: period.toDateExclusive,
      }),
      getAggregateForRange({
        tenantId,
        accountId,
        fromDate: prevPeriod.fromDate,
        toDateExclusive: prevPeriod.toDateExclusive,
      }),
    ]);

    const response: OzonKpiResponse = {
      ok: true,
      current: current.kpi,
      previous: previous.kpi,
      byDay: current.byDay,
      adsSource: current.adsSource,
      previousAdsSource: previous.adsSource,
      ordersSource: 'accruals',
      coverage: current.coverage,
      previousCoverage: previous.coverage,
      compareMode,
      compareLabel,
      previousRange: {
        fromDate: prevPeriod.fromDate,
        toDateExclusive: prevPeriod.toDateExclusive,
      },
      period,
      adsBreakdown: current.adsBreakdown,
      reconciliationGapPct: current.reconciliationGapPct,
    };

    return NextResponse.json(response);
  } catch (e) {
    console.error('[marketplaces] GET /ozon/kpi failed:', e);
    return NextResponse.json({ ok: false, error: 'Internal error' }, { status: 500 });
  }
}
