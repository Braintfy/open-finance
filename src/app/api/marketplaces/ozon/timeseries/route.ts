// PURPOSE: Оплаты покупателей, проданные единицы, реклама и ДРР по дням, неделям и месяцам.
// Tenant-scoped. Период — MSC YYYY-MM-DD. Реклама — getOzonAdsTotals.

import { NextResponse, type NextRequest } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { getOzonSales, type SalesRange } from '@/lib/metrics/ozon-sales-query';
import { averageBuyerPrice, emptySales } from '@/lib/metrics/ozon-sales';
import { eachDay } from '@/lib/metrics/period';
import { getOzonAdsTotals, type OzonAdsSource } from '@/lib/marketplaces/ozon/ads-totals';
import {
  parseOzonPeriodFromRequest,
  validSalesRequest,
  type OzonQueryPeriod,
} from '@/lib/marketplaces/ozon/query-period';

export const runtime = 'nodejs';

export type Granularity = 'day' | 'week' | 'month';

export type OzonTimeseriesResponse = {
  ok: true;
  granularity: Granularity;
  points: Array<{
    date: string;
    revenueRub: number | null;
    orders: number | null;
    adsRub: number | null;
    drrPct: number | null;
    aovRub: number | null;
  }>;
  adsSource: OzonAdsSource;
  ordersSource: 'accruals';
  coverage: Awaited<ReturnType<typeof getOzonSales>>['coverage'];
  period: OzonQueryPeriod;
  reconciliationGapPct: number | null;
};

function parseGranularity(s: string | null): Granularity {
  if (s === 'week' || s === 'month') return s;
  return 'day';
}

function bucketKey(isoDate: string, gran: Granularity): string {
  const d = new Date(isoDate + 'T00:00:00Z');
  if (gran === 'day') return isoDate;
  if (gran === 'week') {
    const day = d.getUTCDay();
    const diff = day === 0 ? -6 : 1 - day;
    d.setUTCDate(d.getUTCDate() + diff);
    return d.toISOString().slice(0, 10);
  }
  return isoDate.slice(0, 7) + '-01';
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
    const gran = parseGranularity(url.searchParams.get('granularity'));
    if (!validSalesRequest(period, accountId)) {
      return NextResponse.json(
        { ok: false, error: 'fromDate/toDateExclusive required (YYYY-MM-DD MSC)' },
        { status: 400 },
      );
    }
    const { fromDate, toDateExclusive } = period;

    const range: SalesRange = { tenantId, accountId, fromDate, toDateExclusive };
    const [sales, ads] = await Promise.all([getOzonSales(range), getOzonAdsTotals(range)]);
    const adsByDay = new Map(ads.byDay.map((r) => [r.date, r.adsRub]));
    // Пропуски на графике оставляем пустыми.
    const dates = eachDay(period);
    const buckets = new Map<
      string,
      { sales: ReturnType<typeof emptySales>; ads: number; days: number; missing: boolean }
    >();
    for (const date of dates) {
      const key = bucketKey(date, gran);
      const bucket = buckets.get(key) ?? { sales: emptySales(), ads: 0, days: 0, missing: false };
      const day = sales.byDay.get(date);
      if (day) {
        bucket.sales.gross += day.gross;
        bucket.sales.units += day.units;
        bucket.days++;
      } else {
        bucket.missing = true;
      }
      bucket.ads += adsByDay.get(date) ?? 0;
      buckets.set(key, bucket);
    }

    const points = Array.from(buckets)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, bucket]) => {
        const revenueRub = bucket.days ? bucket.sales.gross / 100 : null;
        const adsRub = ads.adsSource === 'none' ? null : bucket.ads;
        return {
          date,
          revenueRub,
          orders: bucket.days ? bucket.sales.units : null,
          adsRub,
          drrPct:
            !bucket.missing && !sales.coverage.rejected && revenueRub && adsRub !== null
              ? (adsRub / revenueRub) * 100
              : null,
          aovRub: averageBuyerPrice(bucket.sales),
        };
      });

    const response: OzonTimeseriesResponse = {
      ok: true,
      granularity: gran,
      points,
      adsSource: ads.adsSource,
      ordersSource: 'accruals',
      coverage: sales.coverage,
      period,
      reconciliationGapPct: ads.reconciliationGapPct,
    };
    return NextResponse.json(response);
  } catch (e) {
    console.error('[marketplaces] GET /ozon/timeseries failed:', e);
    return NextResponse.json({ ok: false, error: 'Internal error' }, { status: 500 });
  }
}
