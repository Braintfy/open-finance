// PURPOSE: ABC-анализ артикулов по оплатам покупателей Ozon на дату начисления.

import { NextResponse, type NextRequest } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { requireTenantRoute } from '@/lib/auth/guards';
import { getOzonSales } from '@/lib/metrics/ozon-sales-query';
import { productKey } from '@/lib/metrics/ozon-sales';
import {
  parseOzonPeriodFromRequest,
  validSalesRequest,
} from '@/lib/marketplaces/ozon/query-period';
import { db } from '@/lib/db/client';
import { unitProducts } from '@/lib/db/schema/unit-economics';

export const runtime = 'nodejs';

export type OzonAbcResponse = {
  ok: true;
  groups: Array<{
    label: 'A' | 'B' | 'C';
    threshold: number;
    revenueRub: number;
    productCount: number;
    sharePct: number;
  }>;
  rows: Array<{
    offerId: string;
    name: string | null;
    revenueRub: number;
    cumulativeSharePct: number;
    group: 'A' | 'B' | 'C';
  }>;
  totalRevenueRub: number;
  coverage: Awaited<ReturnType<typeof getOzonSales>>['coverage'];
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
      return NextResponse.json({ ok: false, error: 'Invalid date range' }, { status: 400 });
    }
    const [sales, catalog] = await Promise.all([
      getOzonSales({ tenantId, accountId, ...period }),
      db
        .select({
          account: unitProducts.marketplaceAccountId,
          sku: unitProducts.sku,
          article: unitProducts.article,
          name: unitProducts.name,
        })
        .from(unitProducts)
        .where(
          and(
            eq(unitProducts.tenantId, tenantId),
            eq(unitProducts.marketplace, 'ozon'),
            accountId ? eq(unitProducts.marketplaceAccountId, accountId) : undefined,
          ),
        ),
    ]);
    const productByKey = new Map<string, (typeof catalog)[number] | null>();
    for (const product of catalog) {
      if (product.account && product.sku?.trim()) {
        const key = productKey(product.account, product.sku.trim());
        productByKey.set(key, productByKey.has(key) ? null : product);
      }
    }
    // Возвраты не уменьшают оплаты. Без артикула оставляем в разборе сам SKU.
    const byArticle = new Map<string, { offerId: string; name: string | null; gross: number }>();
    for (const [key, item] of sales.byProduct) {
      if (item.gross <= 0) continue;
      const product = productByKey.get(key);
      const offerId = product?.article?.trim() || 'SKU ' + key.slice(key.indexOf(':') + 1);
      const row = byArticle.get(offerId) ?? { offerId, name: product?.name ?? null, gross: 0 };
      row.gross += item.gross;
      byArticle.set(offerId, row);
    }
    const ranked = Array.from(byArticle.values()).sort(
      (a, b) => b.gross - a.gross || a.offerId.localeCompare(b.offerId),
    );
    const totalRevenue = sales.total.gross;
    let cumulative = 0;
    const rows = ranked.map((r) => {
      // Позиция, пересекающая порог, завершает текущую группу.
      const group: 'A' | 'B' | 'C' =
        cumulative * 100 < totalRevenue * 80
          ? 'A'
          : cumulative * 100 < totalRevenue * 95
            ? 'B'
            : 'C';
      cumulative += r.gross;
      return {
        offerId: r.offerId,
        name: r.name,
        revenueRub: r.gross / 100,
        cumulativeSharePct: (cumulative / totalRevenue) * 100,
        group,
      };
    });

    const groups: OzonAbcResponse['groups'] = [
      {
        label: 'A',
        threshold: 80,
        revenueRub: 0,
        productCount: 0,
        sharePct: 0,
      },
      {
        label: 'B',
        threshold: 95,
        revenueRub: 0,
        productCount: 0,
        sharePct: 0,
      },
      {
        label: 'C',
        threshold: 100,
        revenueRub: 0,
        productCount: 0,
        sharePct: 0,
      },
    ];
    const groupGross = { A: 0, B: 0, C: 0 };
    for (const r of rows) {
      const g = groups.find((x) => x.label === r.group);
      if (g) {
        groupGross[g.label] += Math.round(r.revenueRub * 100);
        g.productCount += 1;
      }
    }
    for (const g of groups) {
      g.revenueRub = groupGross[g.label] / 100;
      g.sharePct = totalRevenue > 0 ? (groupGross[g.label] / totalRevenue) * 100 : 0;
    }

    return NextResponse.json({
      ok: true,
      groups,
      rows,
      totalRevenueRub: totalRevenue / 100,
      coverage: sales.coverage,
    });
  } catch (e) {
    console.error('[marketplaces] GET /ozon/abc failed:', e);
    return NextResponse.json({ ok: false, error: 'Internal error' }, { status: 500 });
  }
}
