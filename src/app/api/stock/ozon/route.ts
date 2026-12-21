// PURPOSE: Read a scoped stock review, or retry eligible local postings using the already imported facts.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireTenantRoute } from '@/lib/auth/guards';
import { canManageStock, requireStockWrite } from '@/lib/stock/access';
import { stockErrorResponse } from '@/lib/stock/http';
import { reconcileOzonStock, stockShops } from '@/lib/stock/ozon-sync';

const invalid = () => NextResponse.json({ ok: false, error: 'Выберите активный магазин Ozon.' }, { status: 400 });

export async function GET(req: Request) {
  try {
    const t = await requireTenantRoute();
    if (!t.ok) return t.response;
    const [shops, canEdit] = await Promise.all([stockShops(t.ctx), canManageStock(t.ctx)]);
    const view = z.object({
      accountId: z.string().uuid().optional(),
      tab: z.enum(['review', 'automatic', 'pending', 'journal']).default('review'),
      page: z.coerce.number().int().min(1).max(100000).default(1),
      kind: z.enum(['all', 'sale', 'return', 'cases']).default('all'),
      q: z.string().trim().max(100).default(''),
    }).strict().safeParse(Object.fromEntries(new URL(req.url).searchParams));
    if (!view.success) return NextResponse.json({ ok: false, error: 'Проверьте фильтры журнала.' }, { status: 400 });
    const accountId = view.data.accountId ?? shops[0]?.id;
    if (accountId && !shops.some((s) => s.id === accountId)) return invalid();
    const data = accountId ? await reconcileOzonStock({ ...t.ctx, accountId }, false, true, view.data) : null;
    return NextResponse.json({ ok: true, shops, canEdit, data }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) { return stockErrorResponse('ozon', error); }
}

export async function POST(req: Request) {
  try {
    const t = await requireStockWrite();
    if (!t.ok) return t.response;
    const parsed = z.object({ accountId: z.string().uuid() }).strict().safeParse(await req.json());
    if (!parsed.success) return invalid();
    const data = await reconcileOzonStock({ ...t.ctx, accountId: parsed.data.accountId }, true);
    return NextResponse.json({ ok: true, data }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) { return stockErrorResponse('ozon', error); }
}
