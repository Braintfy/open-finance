// PURPOSE: Catalog stock by type, scoped to the same Ozon shops as warehouse analytics.

import { NextResponse, type NextRequest } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { loadOzonStockByType } from '@/lib/marketplaces/ozon/cluster-stocks-query';
import { validStockAccount } from '@/lib/marketplaces/ozon/stock-analytics';

export const runtime = 'nodejs';
export type OzonStockClustersResponse = { ok: true } & Awaited<ReturnType<typeof loadOzonStockByType>>;

export async function GET(req: NextRequest) {
  try {
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const accountId = req.nextUrl.searchParams.get('accountId');
    if (!validStockAccount(accountId)) {
      return NextResponse.json({ ok: false, error: 'Проверьте магазин в настройках блока.' }, { status: 400 });
    }
    const stock = await loadOzonStockByType(tenant.ctx.tenantId, accountId);
    return NextResponse.json({ ok: true, ...stock } satisfies OzonStockClustersResponse);
  } catch {
    console.error('[marketplaces] GET /ozon/stock-clusters failed');
    return NextResponse.json({ ok: false, error: 'Не удалось получить остатки.' }, { status: 500 });
  }
}
