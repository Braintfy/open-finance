// PURPOSE: ABC analysis by Ozon shop and SKU on Moscow accrual dates.

import { NextResponse, type NextRequest } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { getOzonAbc, parseAbcRequest } from '@/lib/marketplaces/ozon/abc-analytics';

export const runtime = 'nodejs';
export type OzonAbcResponse = { ok: true } & Awaited<ReturnType<typeof getOzonAbc>>;

export async function GET(req: NextRequest) {
  try {
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const input = parseAbcRequest(req.nextUrl.searchParams);
    if (!input) {
      return NextResponse.json({ ok: false, error: 'Проверьте магазин и период до 400 дней.' }, { status: 400 });
    }
    const result = await getOzonAbc(tenant.ctx.tenantId, input.accountId, input.period);
    return NextResponse.json({ ok: true, ...result } satisfies OzonAbcResponse);
  } catch {
    console.error('[marketplaces] GET /ozon/abc failed');
    return NextResponse.json({ ok: false, error: 'Не удалось получить данные ABC.' }, { status: 500 });
  }
}
