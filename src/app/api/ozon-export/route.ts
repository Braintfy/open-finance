// PURPOSE: Owner/admin-only Ozon exports. No WB clients, seller writes or browser-visible credentials.
import { NextResponse } from 'next/server';
import { requireTenantRoute, type TenantContext } from '@/lib/auth/guards';
import { getAccount, decryptAccountApiKey } from '@/lib/marketplaces/queries';
import { OzonClient } from '@/lib/marketplaces/ozon/client';
import { canTransfer } from '@/lib/product-transfer/queries';
import { rateLimit } from '@/lib/rate-limit';
import { exportsService, probeReviews } from '@/lib/ozon-export/jobs';
import { downloadId, isUpload, readExportRequest } from '@/lib/ozon-export/request';
import { archiveResponse, privateHeaders } from '@/lib/ozon-export/download';
import { ExportIssue, type ExportResponse } from '@/lib/ozon-export/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function failure(error: unknown) {
  const safe = error instanceof ExportIssue;
  return NextResponse.json(
    {
      ok: false,
      error: safe ? error.message : 'Не удалось выполнить операцию с архивом. Повторите позже.',
    },
    { status: safe ? error.status : 500, headers: privateHeaders },
  );
}
async function limit(actor: TenantContext, key: string, requests: number) {
  const result = await rateLimit({
    key: 'ozon-export:' + actor.tenantId + ':' + actor.userId + ':' + key,
    limit: requests,
    windowSec: 60,
  });
  if (!result.ok) throw new ExportIssue('Слишком много запросов. Повторите через минуту.', 429);
}

async function authorize() {
  const auth = await requireTenantRoute();
  if (!auth.ok) throw new ExportIssue('Войдите в Open Finance.', 401);
  await limit(auth.ctx, 'request', 100);
  if (!(await canTransfer(auth.ctx)))
    throw new ExportIssue('Выгрузка доступна владельцу и администратору.', 403);
  return auth.ctx;
}

async function source(ctx: TenantContext, ozonId: string) {
  const store = await getAccount({ tenantId: ctx.tenantId, id: ozonId });
  if (!store || store.marketplace !== 'ozon' || store.status === 'disabled')
    throw new ExportIssue('Выберите действующее подключение Ozon.', 404);
  return {
    scope: { tenantId: ctx.tenantId, userId: ctx.userId, ozonId, clientId: store.clientId },
    client: () => new OzonClient({ clientId: store.clientId, apiKey: decryptAccountApiKey(store) }),
  };
}

export async function POST(req: Request) {
  try {
    const actor = await authorize();
    if (isUpload(req)) await limit(actor, 'upload', 5);
    const { input, files } = await readExportRequest(req);
    const { scope, client } = await source(actor, input.ozonId);
    let probe;
    if (input.action === 'start') {
      await limit(actor, 'start', 6);
      await exportsService.start(scope, input.options, client(), files);
    }
    if (input.action === 'probe') {
      await limit(actor, 'probe', 6);
      probe = await probeReviews(client(), req.signal);
    }
    if (input.action === 'cancel') exportsService.cancel(scope, input.id);
    const data: ExportResponse = { jobs: await exportsService.list(scope), probe };
    return NextResponse.json({ ok: true, data }, { headers: privateHeaders });
  } catch (error) {
    return failure(error);
  }
}

export async function GET(req: Request) {
  try {
    const actor = await authorize();
    const id = downloadId(req);
    const { job, file } = await exportsService.download(
      actor,
      id,
      async (account) => (await source(actor, account)).scope,
    );
    return await archiveResponse(req, job, file);
  } catch (error) {
    return failure(error);
  }
}

export const HEAD = GET;
