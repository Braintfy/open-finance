// PURPOSE: Оплаты покупателей, проданные единицы, реклама и ДРР по дням, неделям и месяцам.
// Tenant-scoped. Период — MSC YYYY-MM-DD. Реклама — getOzonAdsTotals.

import { NextResponse, type NextRequest } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { getAggregateForRange, type OzonRangeTotals } from '@/lib/marketplaces/ozon/analytics-range';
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
  points: OzonRangeTotals['byDay'];
  totals: OzonRangeTotals['kpi'];
  adsSource: OzonRangeTotals['adsSource'];
  ordersSource: 'accruals';
  coverage: OzonRangeTotals['coverage'];
  period: OzonQueryPeriod;
  reconciliationGapPct: number | null;
};

function parseGranularity(s: string | null): Granularity {
  if (s === 'week' || s === 'month') return s;
  return 'day';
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
        { ok: false, error: 'Проверьте магазин и период от 1 до 400 дней.' },
        { status: 400 },
      );
    }
    const current = await getAggregateForRange({ tenantId, accountId, ...period }, gran);
    const response: OzonTimeseriesResponse = {
      ok: true,
      granularity: gran,
      points: current.byDay,
      totals: current.kpi,
      adsSource: current.adsSource,
      ordersSource: 'accruals',
      coverage: current.coverage,
      period,
      reconciliationGapPct: current.reconciliationGapPct,
    };
    return NextResponse.json(response);
  } catch {
    return NextResponse.json({ ok: false, error: 'Не удалось загрузить динамику Ozon.' }, { status: 500 });
  }
}
