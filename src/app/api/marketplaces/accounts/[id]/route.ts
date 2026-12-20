// PURPOSE: GET/PATCH/DELETE одного marketplace-аккаунта.
// PATCH принимает только разрешённые поля (см. UpdateAccountSchema).
// apiKey шифруется в queries.updateAccount; в ответе никогда не отдаём raw.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireTenantRoute } from '@/lib/auth/guards';
import { canTransfer } from '@/lib/product-transfer/queries';
import {
  deleteAccount,
  getAccount,
  toPublicAccountsWithCoverage,
  updateAccount,
} from '@/lib/marketplaces/queries';
import { UpdateAccountSchema } from '@/lib/marketplaces/types';

export const runtime = 'nodejs';

type RouteCtx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: RouteCtx) {
  try {
    const { id } = await ctx.params;
    const t = await requireTenantRoute();
    if (!t.ok) return t.response;
    const account = await getAccount({ tenantId: t.ctx.tenantId, id });
    if (!account) {
      return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 });
    }
    const [publicAccount] = await toPublicAccountsWithCoverage({
      tenantId: t.ctx.tenantId,
      accounts: [account],
    });
    return NextResponse.json({ ok: true, account: publicAccount });
  } catch (e) {
    console.error('[marketplaces] GET /accounts/[id] failed:', e);
    return NextResponse.json(
      { ok: false, error: 'Internal error' },
      { status: 500 },
    );
  }
}

export async function PATCH(req: Request, ctx: RouteCtx) {
  try {
    const { id } = await ctx.params;
    const t = await requireTenantRoute();
    if (!t.ok) return t.response;

    if (!await canTransfer(t.ctx)) {
      return NextResponse.json({ok:false,error:'Управлять магазинами может владелец или администратор.'},{status:403});
    }
    const existing = await getAccount({ tenantId: t.ctx.tenantId, id });
    if (existing?.marketplace === 'wb') {
      return NextResponse.json({ ok: false, error: 'Обновите токен в разделе «Перенос товаров» для проверки продавца.' }, { status: 409 });
    }
    let body: z.infer<typeof UpdateAccountSchema>;
    try {
      body = UpdateAccountSchema.parse(await req.json());
    } catch (e) {
      const msg = e instanceof z.ZodError ? e.issues[0]?.message : 'Invalid body';
      return NextResponse.json({ ok: false, error: msg }, { status: 400 });
    }

    if (body.clientId !== undefined && body.clientId !== existing?.clientId) {
      return NextResponse.json({ok:false,error:'Чтобы сменить продавца, подключите новый магазин.'},{status:409});
    }
    if (body.syncSettings?.transferOnly === false && existing?.marketplace !== 'ozon') {
      return NextResponse.json({ ok: false, error: 'Выберите магазин Ozon.' }, { status: 409 });
    }
    const updated = await updateAccount({
      tenantId: t.ctx.tenantId,
      id,
      patch: body,
    });
    if (!updated) {
      return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 });
    }
    const [publicAccount] = await toPublicAccountsWithCoverage({
      tenantId: t.ctx.tenantId,
      accounts: [updated],
    });
    return NextResponse.json({ ok: true, account: publicAccount });
  } catch {
    console.error('[marketplaces] PATCH /accounts/[id] failed');
    return NextResponse.json(
      { ok: false, error: 'Internal error' },
      { status: 500 },
    );
  }
}

export async function DELETE(_req: Request, ctx: RouteCtx) {
  try {
    const { id } = await ctx.params;
    const t = await requireTenantRoute();
    if (!t.ok) return t.response;
    if (!await canTransfer(t.ctx)) {
      return NextResponse.json({ok:false,error:'Управлять магазинами может владелец или администратор.'},{status:403});
    }
    await deleteAccount({ tenantId: t.ctx.tenantId, id });
    return NextResponse.json({ ok: true });
  } catch (e) {
    type DbError = { code?: string; constraint_name?: string };
    const failure = e as DbError & { cause?: DbError };
    const err = failure.cause ?? failure;
    if (err?.code === '23503') {
      if (err.constraint_name?.startsWith('stock_ozon_postings_')) {
        return NextResponse.json({ ok: false, error: 'По магазину уже есть складские проводки. Можно отключить синхронизацию, сохранив историю продаж и возвратов.' }, { status: 409 });
      }
      return NextResponse.json({ok:false,error:'Магазин связан с журналом переноса. Удаление заблокировано.'},{status:409});
    }
    console.error('[marketplaces] DELETE /accounts/[id] failed');
    return NextResponse.json(
      { ok: false, error: 'Internal error' },
      { status: 500 },
    );
  }
}
