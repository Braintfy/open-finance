// PURPOSE: GET /api/stock/gaps — единый карантин для блока stock.gaps
// (§7 блок 6, инвариант §1.10 «молчаливого нуля не бывает»): продажи без
// сшивки и без себестоимости (с суммой выручки), позиции канала без товара,
// товары с остатком но без цены, отрицательные пулы, непокрытые движения и
// открытые расхождения сверки.
//
// ?from=YYYY-MM-DD&to=YYYY-MM-DD (по умолчанию — последние 30 дней по МСК)

import { NextResponse, type NextRequest } from 'next/server';
import { isIsoDate, diffDays } from '@/lib/metrics/period';
import { requireTenantRoute } from '@/lib/auth/guards';
import { ensureStockSetup, getStockGaps, todayIsoDate } from '@/lib/stock/queries';
import { shiftIsoDate } from '@/lib/marketplaces/ozon/sync/perf-period';
import { stockErrorResponse } from '@/lib/stock/http';

export type StockGapsResponse = Awaited<ReturnType<typeof getStockGaps>> & { ok: true };



export async function GET(req: NextRequest) {
  try {
    const t = await requireTenantRoute();
    if (!t.ok) return t.response;
    const ctx = { tenantId: t.ctx.tenantId, userId: t.ctx.userId };
    const url = new URL(req.url);

    await ensureStockSetup(ctx);

    const toRaw = url.searchParams.get('to');
    const fromRaw = url.searchParams.get('from');
    // Границы — календарные дни МОСКВЫ (как фильтр ленты документов).
    const to = toRaw ?? todayIsoDate();
    const from = fromRaw ?? (isIsoDate(to) ? shiftIsoDate(to, -29) : '');
    if (!isIsoDate(from) || !isIsoDate(to) || from > to || diffDays(from, to) >= 400) {
      return NextResponse.json({ ok: false, error: 'Выберите корректный период до 400 дней.' }, { status: 400 });
    }
    const result = await getStockGaps(ctx, { from, to });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return stockErrorResponse('gaps', error);
  }
}
