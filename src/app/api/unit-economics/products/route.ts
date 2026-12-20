// PURPOSE: API для unit_products — list/create. Tenant-scoped.
// GET ?marketplace=ozon[&accountId=...][&include=aggregates]
//   include=aggregates uses buyer payments for DRR and sold units for sales/month.
import { NextResponse, type NextRequest } from 'next/server';
import { sql } from 'drizzle-orm';
import { requireTenantRoute } from '@/lib/auth/guards';
import { analyticsAccountIds } from '@/lib/marketplaces/ozon/analytics-scope';
import { getProductAnalytics } from '@/lib/marketplaces/ozon/product-analytics';
import { resolveOzonQueryPeriod, validSalesRequest } from '@/lib/marketplaces/ozon/query-period';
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
    const limit = Number.isFinite(limitRaw) ? Math.min(500, Math.max(1, limitRaw)) : 200;
    const accountId = url.searchParams.get('accountId');
    const includeAggregates = url.searchParams.get('include') === 'aggregates';

    const period = resolveOzonQueryPeriod('30d');
    if (!validSalesRequest(period, accountId)) {
      return NextResponse.json({ ok: false, error: 'Некорректный магазин.' }, { status: 400 });
    }
    const products = await listUnitProducts({ tenantId: session.tenantId, marketplace, limit, accountId });
    if (!includeAggregates || marketplace !== 'ozon' || products.length === 0) {
      return NextResponse.json({ ok: true, products });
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
        salesPerMonth: row && metrics.coverage.salesComplete && !metrics.coverage.unmatched ? row.soldUnits : null,
        buyoutPct: p.marketplaceAccountId && p.article ?
          byOffer.get(productKey(p.marketplaceAccountId, p.article)) ?? null : null,
        drrPct: row?.drrPct == null ? null : Math.round(row.drrPct * 10) / 10,
      };
    });

    return NextResponse.json({ ok: true, products: enriched });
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
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const session = tenant.ctx;
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return NextResponse.json({ ok: false, error: 'Invalid body' }, { status: 400 });
    const mp = String(body.marketplace ?? '');
    if (!(ALLOWED_MP as string[]).includes(mp)) {
      return NextResponse.json({ ok: false, error: 'Invalid marketplace' }, { status: 400 });
    }
    const product = await upsertUnitProduct({
      tenantId: session.tenantId,
      userId: session.userId,
      marketplace: mp as UnitMarketplace,
      article: typeof body.article === 'string' ? body.article : null,
      sku: typeof body.sku === 'string' ? body.sku : null,
      barcode: typeof body.barcode === 'string' ? body.barcode : null,
      name: typeof body.name === 'string' ? body.name : '',
      status: typeof body.status === 'string' ? body.status : null,
      visibility: typeof body.visibility === 'string' ? body.visibility : null,
      stockMarketplace: typeof body.stockMarketplace === 'number' ? body.stockMarketplace : 0,
      stockOwn: typeof body.stockOwn === 'number' ? body.stockOwn : 0,
      priceKopecks: typeof body.priceKopecks === 'number' ? body.priceKopecks : 0,
      costKopecks: typeof body.costKopecks === 'number' ? body.costKopecks : 0,
      volumeL: typeof body.volumeL === 'number' ? Math.round(body.volumeL * 100) : 0,
      metadata: (body.metadata && typeof body.metadata === 'object'
        ? (body.metadata as Record<string, unknown>)
        : {}),
    });
    return NextResponse.json({ ok: true, product });
  } catch {
    console.error('[unit-economics] POST /products failed');
    return NextResponse.json(
      { ok: false, error: 'Internal error' },
      { status: 500 },
    );
  }
}
