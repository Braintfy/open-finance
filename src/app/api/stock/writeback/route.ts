// PURPOSE: /api/stock/writeback — диалог «Перевести себестоимость на склад» (§6.1).
// GET  [?itemIds=a,b]                       → превью «было ₽ / станет ₽ / Δ%»
// POST {unitProductIds, source}             → переключить cost_source (+writeback)
// POST {apply:true[, itemIds]}              → прогнать writeback по 'inventory'
//
// Источник меняет только плановую цену карточки. Стоимость фактических продаж определяется на их дату.

import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { requireTenantRoute } from '@/lib/auth/guards';
import { requireStockWrite } from '@/lib/stock/access';
import {
  applyCostWriteback,
  previewCostWriteback,
  setCostSource,
} from '@/lib/stock/writeback';
import { stockErrorResponse } from '@/lib/stock/http';

const BodySchema = z.union([
  z.object({
    unitProductIds: z.array(z.string().uuid()).min(1).max(5000),
    source: z.enum(['manual', 'inventory']),
    expected: z.array(z.object({
      unitProductId: z.string().uuid(), revision: z.string().regex(/^[a-f0-9]{64}$/),
    }).strict()).min(1).max(5000),
  }).strict(),
  z.object({
    apply: z.literal(true),
    itemIds: z.array(z.string().uuid()).min(1).max(5000),
  }).strict(),
]);

export async function GET(req: NextRequest) {
  try {
    const t = await requireTenantRoute();
    if (!t.ok) return t.response;
    const ctx = { tenantId: t.ctx.tenantId, userId: t.ctx.userId };
    const raw = new URL(req.url).searchParams.get('itemIds');
    const scope = raw === null ? undefined : z.array(z.string().uuid()).min(1).max(5000)
      .safeParse(raw.split(',').map((s) => s.trim()));
    if (scope && !scope.success) {
      return NextResponse.json({ ok: false, error: 'Проверьте список товаров.' }, { status: 400 });
    }
    const itemIds = scope?.data;

    const preview = await previewCostWriteback(ctx, { itemIds });
    return NextResponse.json({ ok: true, ...preview });
  } catch (error) {
    return stockErrorResponse('writeback', error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const t = await requireStockWrite();
    if (!t.ok) return t.response;
    const ctx = { tenantId: t.ctx.tenantId, userId: t.ctx.userId };

    const parsed = BodySchema.safeParse(await req.json());
    if (!parsed.success) {
      return NextResponse.json(
        { ok: false, error: 'Обновите список и проверьте выбранные карточки.' },
        { status: 400 },
      );
    }

    if ('apply' in parsed.data) {
      const result = await applyCostWriteback(ctx, undefined, parsed.data.itemIds);
      return NextResponse.json({ ok: true, ...result });
    }

    const result = await setCostSource(ctx, parsed.data);
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return stockErrorResponse('writeback', error);
  }
}
