// PURPOSE: POST /api/marketplaces/accounts/[id]/test-perf — пробный
// OAuth-запрос для Performance API. Если получаем access_token —
// возвращаем ok+expiresIn. Не логируем секрет ни при каких условиях.

import { NextResponse } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { canTransfer } from '@/lib/product-transfer/queries';
import {
  decryptAccountPerfSecret,
  getAccount,
  updateAccountPerfStatus,
} from '@/lib/marketplaces/queries';
import { OzonPerfApiError, OzonPerformanceClient } from '@/lib/marketplaces/ozon/performance/client';

export const runtime = 'nodejs';

type RouteCtx = { params: Promise<{ id: string }> };

export async function POST(_req: Request, ctx: RouteCtx) {
  try {
    const { id } = await ctx.params;
    const t = await requireTenantRoute();
    if (!t.ok) return t.response;
    if (!await canTransfer(t.ctx)) {
      return NextResponse.json({ ok: false, error: 'Подключениями управляет владелец или администратор.' }, { status: 403 });
    }

    const { tenantId } = t.ctx;
    const account = await getAccount({ tenantId, id });
    if (!account || account.marketplace !== 'ozon') {
      return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 });
    }
    if (!account.perfClientId || !account.perfClientSecretEnc) {
      return NextResponse.json(
        {
          ok: false,
          error: 'Performance API не подключён для этого аккаунта.',
        },
        { status: 400 },
      );
    }

    const secret = decryptAccountPerfSecret(account);
    if (!secret) {
      return NextResponse.json(
        { ok: false, error: 'Проверьте настройки Ozon Performance.' },
        { status: 500 },
      );
    }

    const client = new OzonPerformanceClient({
      accountId: account.id,
      clientId: account.perfClientId,
      clientSecret: secret,
    });

    try {
      const expiresIn = await client.testConnection();
      await updateAccountPerfStatus({
        tenantId,
        id,
        status: 'active',
        error: null,
        lastSyncAt: account.perfLastSyncAt,
      });
      return NextResponse.json({ ok: true, expiresIn });
    } catch (err) {
      const message = err instanceof OzonPerfApiError && [400, 401, 403].includes(err.status)
        ? 'Проверьте Client ID, секрет и права Ozon Performance.'
        : 'Не удалось проверить Ozon Performance. Повторите позже.';
      await updateAccountPerfStatus({
        tenantId,
        id,
        status: 'error',
        error: message,
      });
      return NextResponse.json({ ok: false, error: message }, { status: 400 });
    }
  } catch {
    return NextResponse.json(
      { ok: false, error: 'Проверьте настройки Ozon Performance.' },
      { status: 500 },
    );
  }
}
