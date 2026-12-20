// PURPOSE: POST /api/marketplaces/accounts/[id]/test — проверка
// подключения к Ozon API через /v1/seller/info. Возвращает короткий
// summary компании или текст ошибки.

import { NextResponse } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { canTransfer } from '@/lib/product-transfer/queries';
import {
  decryptAccountApiKey,
  getAccount,
  updateAccount,
} from '@/lib/marketplaces/queries';
import { OzonApiError, OzonClient } from '@/lib/marketplaces/ozon/client';
import { sellerInfo } from '@/lib/marketplaces/ozon/endpoints';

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
    if (!account) {
      return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 });
    }

    if (account.marketplace !== 'ozon') {
      return NextResponse.json(
        { ok: false, error: 'Тест поддерживается только для Ozon в текущей версии.' },
        { status: 400 },
      );
    }

    const apiKey = decryptAccountApiKey(account);
    const client = new OzonClient({ clientId: account.clientId, apiKey });

    try {
      const info = await sellerInfo(client);
      // Ozon отдаёт seller-info в двух формах: с обёрткой result или плоско.
      // Допускаем обе, берём первую с полезным содержимым.
      // Keep the same explicit allowlist for both response shapes.
      const seller = info.result ?? info;
      const companyInfo = {
        company_id: typeof seller.company_id === 'number' ? seller.company_id : undefined,
        name: typeof seller.name === 'string' ? seller.name : undefined,
        is_enabled: typeof seller.is_enabled === 'boolean' ? seller.is_enabled : undefined,
      };
      await updateAccount({
        tenantId,
        id,
        patch: { status: 'active', companyInfo },
      });
      return NextResponse.json({ ok: true, companyInfo });
    } catch (e) {
      const msg = e instanceof OzonApiError && [401, 403].includes(e.status)
        ? 'Проверьте Client ID, ключ Ozon и права доступа.'
        : 'Не удалось проверить подключение к Ozon. Повторите позже.';
      await updateAccount({
        tenantId,
        id,
        patch: { status: 'error' },
      });
      return NextResponse.json({ ok: false, error: msg }, { status: 502 });
    }
  } catch {
    return NextResponse.json(
      { ok: false, error: 'Проверьте настройки подключения Ozon.' },
      { status: 500 },
    );
  }
}
