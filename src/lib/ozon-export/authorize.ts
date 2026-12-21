// PURPOSE: Apply the same authorization and fixed Ozon account scope to exports, history, media and downloads.
import { NextResponse } from 'next/server';
import { requireTenantRoute, type TenantContext } from '@/lib/auth/guards';
import { getAccount, decryptAccountApiKey } from '@/lib/marketplaces/queries';
import { OzonClient } from '@/lib/marketplaces/ozon/client';
import { canTransfer } from '@/lib/product-transfer/queries';
import { rateLimit } from '@/lib/rate-limit';
import { privateHeaders } from './download';
import { ExportIssue } from './types';

export function failure(error: unknown) {
  const safe = error instanceof ExportIssue;
  return NextResponse.json(
    {
      ok: false,
      error: safe ? error.message : 'Не удалось выполнить операцию с архивом. Повторите позже.',
    },
    { status: safe ? error.status : 500, headers: privateHeaders },
  );
}
export async function limit(actor: TenantContext, key: string, requests: number) {
  const result = await rateLimit({
    key: 'ozon-export:' + actor.tenantId + ':' + actor.userId + ':' + key,
    limit: requests,
    windowSec: 60,
  });
  if (!result.ok) throw new ExportIssue('Слишком много запросов. Повторите через минуту.', 429);
}

export async function authorize(media = false) {
  const auth = await requireTenantRoute();
  if (!auth.ok) throw new ExportIssue('Войдите в Open Finance.', 401);
  await limit(auth.ctx, media ? 'media' : 'request', media ? 480 : 100);
  if (!(await canTransfer(auth.ctx)))
    throw new ExportIssue('Выгрузка доступна владельцу и администратору.', 403);
  return auth.ctx;
}

export async function source(ctx: TenantContext, ozonId: string) {
  const store = await getAccount({ tenantId: ctx.tenantId, id: ozonId });
  if (!store || store.marketplace !== 'ozon' || store.status === 'disabled')
    throw new ExportIssue('Выберите действующее подключение Ozon.', 404);
  return {
    scope: { tenantId: ctx.tenantId, userId: ctx.userId, ozonId, clientId: store.clientId },
    client: () => new OzonClient({ clientId: store.clientId, apiKey: decryptAccountApiKey(store) }),
  };
}
