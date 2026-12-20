// PURPOSE: API для unit_products — list/create. Tenant-scoped.
// GET ?marketplace=ozon[&accountId=...][&include=aggregates]
//   include=aggregates uses buyer payments for DRR and sold units for sales/month.
import { NextResponse, type NextRequest } from 'next/server';
import { sql } from 'drizzle-orm';
import { requireStockWrite } from '@/lib/stock/access';
import { requireTenantRoute } from '@/lib/auth/guards';
import { analyticsAccountIds } from '@/lib/marketplaces/ozon/analytics-scope';
import { getProductAnalytics } from '@/lib/marketplaces/ozon/product-analytics';
import { manualProductInput } from '@/lib/unit-economics/product-write';
import { invalidateOzonAnalyticsCache } from '@/lib/marketplaces/ozon/analytics-cache';
import { healthWindow, periodLabel } from '@/lib/marketplaces/ozon/stock-analytics';
import { validSalesRequest } from '@/lib/marketplaces/ozon/query-period';
import { productKey } from '@/lib/metrics/ozon-sales';
import { db } from '@/lib/db/client';
import {
  listUnitProducts,
  upsertUnitProduct,
} from '@/lib/unit-economics/queries';
import type { UnitMarketplace } from '@/lib/db/schema/unit-economics';
import { ozonOrders } from '@/lib/db/schema/marketplaces';

const ALLOWED_MP: UnitMarketplace[] = ['ozon', 'yandex'];

export async function GET(req: NextRequest) {
  try {
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const session = tenant.ctx;
    const url = new URL(req.url);
    const mp = url.searchParams.get('marketplace');
    const marketplace =
      mp && (ALLOWED_MP as string[]).includes(mp) ? (mp as UnitMarketplace) : undefined;
    const limitRaw = Number(url.searchParams.get('limit') ?? 200);
    const limit = Number.isInteger(limitRaw) ? Math.min(500, Math.max(1, limitRaw)) : 200;
    const accountId = url.searchParams.get('accountId');
    const includeAggregates = url.searchParams.get('include') === 'aggregates';

    const period = healthWindow(new Date());
    if (!validSalesRequest(period, accountId)) {
      return NextResponse.json({ ok: false, error: 'Некорректный магазин.' }, { status: 400 });
    }
    const query = url.searchParams.get('q')?.trim().slice(0, 160);
    const result = await listUnitProducts({ tenantId: session.tenantId, marketplace, limit: limit + 1, accountId, query });
    const products = result.slice(0, limit);
    const hasMore = result.length > limit;
    if (!includeAggregates || marketplace !== 'ozon' || products.length === 0) {
      return NextResponse.json({ ok: true, products, hasMore }, { headers: { 'Cache-Control': 'private, no-store' } });
    }

    // Keep the 90-day buyout window separate. An order still in transit has no final outcome.
    const eligible = analyticsAccountIds(session.tenantId, accountId);
    const [metrics, outcomes] = await Promise.all([
      getProductAnalytics(session.tenantId, accountId, period),
      db.execute<{ account_id: string; article: string; buyout: number | null }>(sql`
        WITH resolved AS (
          SELECT DISTINCT o.account_id, o.id, coalesce(it->>'offerId', it->>'offer_id') AS article,
            CASE
              WHEN o.cancelled_at IS NOT NULL OR o.returned_at IS NOT NULL
                OR lower(o.status) LIKE '%cancel%' OR lower(o.status) LIKE '%return%' THEN 0
              WHEN o.delivered_at IS NOT NULL OR lower(o.status) = 'delivered' THEN 1
            END AS kept
          FROM ${ozonOrders} o CROSS JOIN LATERAL jsonb_array_elements(o.items) AS it
          WHERE o.tenant_id = ${session.tenantId} AND o.account_id IN (${eligible})
            AND o.order_created_at >= ${period.toDateExclusive}::timestamp - interval '90 days 3 hours'
            AND o.order_created_at < ${period.toDateExclusive}::timestamp - interval '3 hours'
        )
        SELECT account_id, article, CASE WHEN count(kept) >= 5 THEN (100 * avg(kept))::float8 END AS buyout
        FROM resolved WHERE article <> '' GROUP BY account_id, article
      `),
    ]);
    const byProduct = new Map(metrics.rows.map((r) => [r.productId, r]));
    const byOffer = new Map(outcomes.map((r) => [productKey(r.account_id, r.article), r.buyout]));
    const enriched = products.map((p) => {
      const row = byProduct.get(p.id);
      return {
        ...p,
        salesPerMonth: row && row.soldUnits >= 0 && metrics.coverage.salesComplete && !metrics.coverage.unmatched ? row.soldUnits : null,
        buyoutPct: p.marketplaceAccountId && p.article ?
          byOffer.get(productKey(p.marketplaceAccountId, p.article)) ?? null : null,
        drrPct: row?.drrPct == null ? null : Math.round(row.drrPct * 10) / 10,
      };
    });

    return NextResponse.json({ ok: true, products: enriched, hasMore, periodLabel: periodLabel(period) },
      { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    console.error('[unit-economics] GET /products failed');
    return NextResponse.json(
      { ok: false, error: 'Internal error' },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const tenant = await requireStockWrite();
    if (!tenant.ok) return tenant.response;
    const session = tenant.ctx;
    const body = manualProductInput.safeParse(await req.json().catch(() => null));
    if (!body.success) {
      return NextResponse.json({ ok: false, error: 'Проверьте реквизиты товара. Для подключённого магазина укажите только площадку, магазин, артикул и себестоимость.' }, { status: 400 });
    }
    const product = await upsertUnitProduct({
      ...body.data,
      tenantId: session.tenantId,
      userId: session.userId,
    });
    if (!product) {
      return NextResponse.json({ ok: false, error: 'Проверьте магазин и артикул. Себестоимость из склада редактируется на складе.' }, { status: 409 });
    }
    if (product.marketplace === 'ozon') {
      await invalidateOzonAnalyticsCache(session.tenantId, product.marketplaceAccountId);
    }
    return NextResponse.json({ ok: true, product });
  } catch {
    console.error('[unit-economics] POST /products failed');
    return NextResponse.json(
      { ok: false, error: 'Internal error' },
      { status: 500 },
    );
  }
}
