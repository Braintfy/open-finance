// PURPOSE: Private, tenant-scoped, read-only monthly Ozon reconciliation.
import { NextResponse, type NextRequest } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { addMonths, isIsoDate, monthOf, mskDayOf } from '@/lib/metrics/period';
import { getOzonSettlement } from '@/lib/marketplaces/ozon/settlement-query';
import { validStockAccount } from '@/lib/marketplaces/ozon/stock-analytics';

export const runtime = 'nodejs';
export async function GET(req: NextRequest) {
  const tenant = await requireTenantRoute();
  if (!tenant.ok) return tenant.response;
  const params = new URL(req.url).searchParams;
  const id = params.get('accountId');
  const from = `${params.get('month')}-01`;
  const current = monthOf(mskDayOf(new Date()));
  if (!validStockAccount(id) || !isIsoDate(from) || from > current || from < addMonths(current, -48) ||
      [...params.keys()].some((key) => !['accountId', 'month'].includes(key) || params.getAll(key).length !== 1)) {
    return NextResponse.json({ error: 'Проверьте месяц и магазин.' }, { status: 400 });
  }
  try {
    const data = await getOzonSettlement(tenant.ctx.tenantId, id, from);
    if (!data) return NextResponse.json({ error: 'Выберите один магазин Ozon.' }, { status: 404 });
    return NextResponse.json(data, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return NextResponse.json({ error: 'Не удалось сверить начисления за месяц.' }, { status: 500 });
  }
}
