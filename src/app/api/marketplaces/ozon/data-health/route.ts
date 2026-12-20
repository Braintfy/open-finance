// PURPOSE: Read-only per-store sync status and actual rows over 30 completed Moscow days.
// Return stage flags and dates only, without credentials, product or raw API error data.

import { NextResponse, type NextRequest } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { dataHealth } from '@/lib/marketplaces/ozon/data-health';
import { validStockAccount } from '@/lib/marketplaces/ozon/stock-analytics';
export type { OzonDataHealthResponse } from '@/lib/marketplaces/ozon/data-health';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  try {
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const accountId = req.nextUrl.searchParams.get('accountId');
    if (!validStockAccount(accountId)) {
      return NextResponse.json({ ok: false, error: 'Проверьте магазин в настройках блока.' }, { status: 400 });
    }
    return NextResponse.json(await dataHealth(tenant.ctx.tenantId, accountId));
  } catch {
    console.error('[marketplaces] GET /ozon/data-health failed');
    return NextResponse.json({ ok: false, error: 'Не удалось проверить данные Ozon.' }, { status: 500 });
  }
}
