// PURPOSE: Оплаты, проданные товары и реклама Ozon по дате начисления.
// + delta vs прошлый период + sparkline по дням. Tenant-scoped.
//
// Период — MSC YYYY-MM-DD (`fromDate` / `toDateExclusive`).
// Реклама — единый модуль `getOzonAdsTotals`.

import { NextResponse, type NextRequest } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { getAggregateForRange, type OzonRangeTotals } from '@/lib/marketplaces/ozon/analytics-range';
import {
  comparisonPeriod,
  parseOzonPeriodFromRequest,
  validSalesRequest,
  type OzonQueryPeriod,
} from '@/lib/marketplaces/ozon/query-period';

export const runtime = 'nodejs';

export type CompareMode = 'previous' | 'week-ago' | 'month-ago';

export type OzonKpiResponse = {
  ok: true;
  current: OzonRangeTotals['kpi'];
  previous: OzonRangeTotals['kpi'];
  previousCoverage: OzonRangeTotals['coverage'];
  byDay: OzonRangeTotals['byDay'];
  adsSource: OzonRangeTotals['adsSource'];
  previousAdsSource: OzonRangeTotals['adsSource'];
  ordersSource: 'accruals';
  coverage: OzonRangeTotals['coverage'];
  compareMode: CompareMode;
  compareLabel: string;
  previousRange: { fromDate: string; toDateExclusive: string };
  period: OzonQueryPeriod;
  adsBreakdown: OzonRangeTotals['adsBreakdown'];
  reconciliationGapPct: number | null;
};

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
        { ok: false, error: 'Проверьте магазин и период от 1 до 400 дней.' },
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
    const prevPeriod = comparisonPeriod(period, compareMode);
    const compareLabel =
      compareMode === 'week-ago'
        ? 'Неделя назад'
        : compareMode === 'month-ago'
          ? 'Месяц назад'
          : 'Прошлый период';

    const [current, previous] = await Promise.all([
      getAggregateForRange({ tenantId, accountId, ...period }, 'day'),
      getAggregateForRange({ tenantId, accountId, ...prevPeriod }),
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
  } catch {
    return NextResponse.json({ ok: false, error: 'Не удалось загрузить показатели Ozon.' }, { status: 500 });
  }
}
