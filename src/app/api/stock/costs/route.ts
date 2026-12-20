// PURPOSE: Edit dated prices and the per-store Ozon kit at one revision, without spreadsheets.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireTenantRoute } from '@/lib/auth/guards';
import { isIsoDate } from '@/lib/metrics/period';
import { canManageStock, requireStockWrite } from '@/lib/stock/access';
import { choosePrimaryOffer, getStockCosts, saveStockCosts } from '@/lib/stock/cost-editor';
import { MAX_PARTS, MAX_UNITS, PRICE_LIMIT } from '@/lib/stock/cost-plan';
import { stockErrorResponse } from '@/lib/stock/http';
import { reconcileAfterStockChange } from '@/lib/stock/ozon-sync';

const rev = z.string().min(1).max(64);
const editSchema = z.object({
  day: z.string().refine(isIsoDate),
  prices: z.array(z.object({
    itemId: z.string().uuid(), rev, kopecks: z.number().int().min(0).max(PRICE_LIMIT).nullable(),
    basis: z.enum(['gross', 'net']),
  }).strict()).max(100),
  priceLink: z.object({ linkId: z.string().uuid(), rev }).strict().optional(),
  recipe: z.object({
    linkId: z.string().uuid(), rev,
    parts: z.array(z.object({ itemId: z.string().uuid(), qty: z.number().int().min(1).max(MAX_UNITS) }).strict()).min(1).max(MAX_PARTS),
  }).strict().optional(),
}).strict();

const querySchema = z.object({
  accountId: z.string().uuid().optional(),
  month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  from: z.string().refine(isIsoDate).optional(),
  through: z.string().refine(isIsoDate).optional(),
}).strict();

export async function GET(req: Request) {
  try {
    const t = await requireTenantRoute();
    if (!t.ok) return t.response;
    const params = new URL(req.url).searchParams;
    const parsed = querySchema.safeParse(Object.fromEntries(params));
    if (!parsed.success || params.size !== Object.keys(parsed.data).length) {
      return NextResponse.json({ ok: false, error: 'Проверьте магазин и период для цен.' }, { status: 400 });
    }
    const [data, canEdit] = await Promise.all([getStockCosts(t.ctx, parsed.data), canManageStock(t.ctx)]);
    return NextResponse.json({ ok: true, data, canEdit }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return stockErrorResponse('costs', error);
  }
}

export async function POST(req: Request) {
  try {
    const t = await requireStockWrite();
    if (!t.ok) return t.response;
    const text = await req.text();
    if (text.length > 48000) return NextResponse.json({ ok: false, error: 'Слишком большой список.' }, { status: 413 });
    const payload: unknown = JSON.parse(text);
    const primary = z.object({ action: z.literal('chooseOffer'), linkId: z.string().uuid(), rev }).strict().safeParse(payload);
    if (primary.success) {
      const saved = await choosePrimaryOffer(t.ctx, primary.data);
      const warehouse = await reconcileAfterStockChange(t.ctx);
      return NextResponse.json({ ok: true, ...saved, warehouse });
    }
    const edit = editSchema.safeParse(payload);
    if (!edit.success) return NextResponse.json({ ok: false, error: 'Проверьте дату, цену и состав.' }, { status: 400 });
    const saved = await saveStockCosts(t.ctx, edit.data);
    const warehouse = edit.data.recipe ? await reconcileAfterStockChange(t.ctx) : null;
    return NextResponse.json({ ok: true, ...saved, warehouse });
  } catch (error) {
    return stockErrorResponse('costs', error);
  }
}
