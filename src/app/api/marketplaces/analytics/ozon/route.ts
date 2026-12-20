// PURPOSE: Отдать аналитику выбранного магазина Ozon в границах текущего арендатора.
import { NextResponse, type NextRequest } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { getProductAnalytics } from '@/lib/marketplaces/ozon/product-analytics';
import {
  parseOzonPeriodFromRequest,
  resolveOzonQueryPeriod,
  validSalesRequest,
} from '@/lib/marketplaces/ozon/query-period';
export type { OzonAnalyticsRow } from '@/lib/blocks/catalog/unit-ozon-analytics-types';
export type { OzonAnalyticsResponse } from '@/lib/marketplaces/ozon/product-analytics';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  try {
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const url = new URL(req.url);
    const accountId = url.searchParams.get('accountId');
    const requested = ['fromDate', 'toDateExclusive', 'from', 'to'].some((key) =>
      url.searchParams.has(key),
    );
    const resolvedPeriod = requested
      ? parseOzonPeriodFromRequest(
          url.searchParams.get('fromDate'),
          url.searchParams.get('toDateExclusive'),
          url.searchParams.get('from'),
          url.searchParams.get('to'),
        )
      : resolveOzonQueryPeriod('30d');
    if (!validSalesRequest(resolvedPeriod, accountId)) {
      return NextResponse.json(
        { ok: false, error: 'Проверьте магазин и период от 1 до 400 дней' },
        { status: 400 },
      );
    }
    return NextResponse.json(
      await getProductAnalytics(tenant.ctx.tenantId, accountId, resolvedPeriod, url.searchParams.get('compare') === 'previous'),
      { headers: { 'Cache-Control': 'private, no-store' } },
    );
  } catch {
    return NextResponse.json(
      { ok: false, error: 'Не удалось загрузить аналитику' },
      { status: 500 },
    );
  }
}
