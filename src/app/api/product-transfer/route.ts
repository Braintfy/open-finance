// PURPOSE: Authenticated, same-origin entry point for Ozon read, WB preview and explicitly confirmed writes.
import { NextResponse } from 'next/server';
import { createHash } from 'node:crypto';
import { requireTenantRoute, type TenantContext } from '@/lib/auth/guards';
import { rateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { getWorkspaceScope } from '@/lib/workspaces/active';
import {
  canAddAccount,
  createAccount,
  decryptAccountApiKey,
  getAccount,
  updateAccount,
} from '@/lib/marketplaces/queries';
import { OzonApiError, OzonClient } from '@/lib/marketplaces/ozon/client';
import { readOzonPage } from '@/lib/product-transfer/ozon-catalog';
import { WbClient, WbError } from '@/lib/product-transfer/wb-client';
import {
  canTransfer,
  journalPage,
  loadDraft,
  saveDraft,
  stale,
} from '@/lib/product-transfer/queries';
import {
  readRequest,
  TransferError,
  type TransferRequest,
} from '@/lib/product-transfer/validation';
import { requirementReader } from '@/lib/product-transfer/directory';
import { stamp } from '@/lib/product-transfer/snapshot';
import { transferResponse, type TransferReply } from '@/lib/product-transfer/long-response';
import {
  check,
  checkStock,
  media,
  confirmGallery,
  publish,
  stock,
  todayMoscow,
  verifyStock,
} from '@/lib/product-transfer/service';

export const runtime = 'nodejs';
export const maxDuration = 900;

async function account(tenantId: string, id: string, marketplace: 'wb' | 'ozon') {
  const row = await getAccount({ tenantId, id });
  if (!row || row.marketplace !== marketplace) throw new TransferError('Магазин не найден.', 404);
  if (row.status === 'disabled')
    throw new TransferError('Подключение отключено. Выберите активный магазин.', 409);
  return row;
}

// A token always belongs to one seller. Cache only the digest and verified seller ID.
const verified = new Map<string, { id: string; until: number }>();
async function verifySeller(wb: WbClient, token: string, expected?: string) {
  if (!wb.permissions)
    throw new TransferError('Ожидается токен API Wildberries. Проверьте площадку и формат ключа.');
  if (!wb.permissions.content) throw new TransferError('Нужна категория токена WB «Контент».', 403);
  const key = createHash('sha256').update(token).digest('hex');
  const known = verified.get(key);
  if (expected && known?.id === expected && known.until > Date.now())
    return { id: expected, name: '' };
  const seller = await wb.seller();
  if (expected !== undefined && expected !== seller.id)
    throw new TransferError('Токен принадлежит другому продавцу. Проверьте подключение WB.', 409);
  if (verified.size >= 256) verified.delete(verified.keys().next().value!);
  verified.set(key, { id: seller.id, until: Date.now() + 86_400_000 });
  return seller;
}

async function connect(ctx: TenantContext, input: Extract<TransferRequest, { action: 'connect' }>) {
  const { tenantId, userId } = ctx;
  const previous = input.accountId ? await account(tenantId, input.accountId, 'wb') : null;
  if (!previous) {
    const gate = await canAddAccount({ tenantId, marketplace: 'wb' });
    if (!gate.allowed)
      throw new TransferError(gate.reason ?? 'Достигнут лимит подключений WB.', 409);
  }
  const apiKey = input.token.replace(/^Bearer +/i, '');
  const wb = new WbClient(apiKey);
  const seller = await verifySeller(wb, apiKey, previous?.clientId);
  // Seller-info alone works even without access to the content catalog.
  await wb.checkContent();
  const name = input.name || previous?.name || seller.name.slice(0, 120) || 'Wildberries';
  const saved = previous
    ? await updateAccount({ tenantId, id: previous.id, patch: { apiKey, name, status: 'active' } })
    : await createAccount({
        tenantId,
        userId,
        marketplace: 'wb',
        clientId: seller.id,
        name,
        apiKey,
      });
  if (!saved) throw new TransferError('Подключение не сохранено.', 409);
  return {
    account: { id: saved.id, name: saved.name, marketplace: 'wb', sellerHint: seller.id.slice(-8) },
    readOnly: wb.permissions?.readOnly ?? false,
  };
}

async function dispatch(ctx: TenantContext, input: TransferRequest) {
  const { tenantId, userId } = ctx;
  if (input.action === 'connect') return connect(ctx, input);
  if (input.action === 'catalog') {
    const source = await account(tenantId, input.ozonId, 'ozon');
    const client = new OzonClient({
      clientId: source.clientId,
      apiKey: decryptAccountApiKey(source),
    });
    const { products, ...rest } = await readOzonPage(client, input.cursor);
    return {
      ...rest,
      items: products.map((product) => stamp({ tenantId, userId, ozonId: source.id }, product)),
    };
  }
  const destination = await account(tenantId, input.wbId, 'wb');
  async function connectedSeller() {
    const token = decryptAccountApiKey(destination, 'wb');
    const wb = new WbClient(token);
    await verifySeller(wb, token, destination.clientId);
    return wb;
  }
  if (input.action === 'preview') {
    const wb = await connectedSeller();
    const cards = await wb.cards();
    const quota = await wb.quota(cards);
    return {
      cards,
      quota,
      subjects: await wb.subjects(),
      today: todayMoscow(),
      readOnly: wb.permissions?.readOnly ?? false,
      stockPermissions: {
        marketplace: !!wb.permissions?.marketplace,
        prices: !!wb.permissions?.prices,
      },
    };
  }
  if (input.action === 'subject')
    return requirementReader(await connectedSeller())(input.subjectId);
  const source = await account(tenantId, input.ozonId, 'ozon');
  const pair = { tenantId, userId, ozonId: source.id, wbId: destination.id };
  if ('workspaceId' in input) {
    const { activeId } = await getWorkspaceScope(tenantId, userId);
    if (activeId !== input.workspaceId) stale();
    const scope = { ...pair, workspaceId: activeId };
    if (input.action === 'draft') return loadDraft(scope);
    if (input.action === 'save') return saveDraft(scope, input);
    return publish(await connectedSeller(), scope, input.revision, input.rows);
  }
  if (input.action === 'journal') return journalPage(pair, input.after);
  const wb = await connectedSeller();
  switch (input.action) {
    case 'check':
      return check(wb, pair, input.rows);
    case 'media':
      return media(wb, pair, input);
    case 'confirmGallery':
      return confirmGallery(wb, pair, input);
    case 'warehouses':
      return wb.warehouses();
    case 'checkStock':
      return checkStock(wb, pair, input.warehouseId, input.rows);
    case 'stock':
      return stock(wb, pair, input.warehouseId, input.rows);
    case 'verifyStock':
      return verifyStock(wb, pair, input);
  }
}

export async function POST(req: Request) {
  const headers = { 'Cache-Control': 'private, no-store' };
  try {
    const t = await requireTenantRoute();
    if (!t.ok) return t.response;
    const { tenantId, userId } = t.ctx;
    const throttle = await rateLimit({
      key: 'transfer:' + tenantId + ':' + userId,
      limit: 180,
      windowSec: 60,
    });
    if (!throttle.ok) return rateLimitResponse(throttle);
    if (!(await canTransfer(t.ctx)))
      throw new TransferError('Перенос доступен владельцу и администратору магазина.', 403);
    const input = await readRequest(req);
    if (['connect', 'publish', 'stock'].includes(input.action)) {
      const burst = await rateLimit({
        key: 'transfer:' + tenantId + ':' + userId + ':' + input.action,
        limit: 10,
        windowSec: 60,
      });
      if (!burst.ok) return rateLimitResponse(burst);
    }
    return await transferResponse(
      dispatch(t.ctx, input).then((data) => ({ ok: true as const, data }), failure),
    );
  } catch (error) {
    const result = failure(error);
    return NextResponse.json(result, { status: result.status, headers });
  }
}

function failure(error: unknown): Extract<TransferReply, { ok: false }> {
  // Neither raw HTTP responses nor SQL/driver errors are safe to forward or log.
  let status = 500;
  let message = 'Не удалось завершить операцию. Перед повтором сверьте журнал переноса.';
  if (error instanceof TransferError || error instanceof WbError) {
    status = error.status >= 400 && error.status < 600 ? error.status : 502;
    message = error.message;
  } else if (error instanceof OzonApiError) {
    status = error.status === 429 ? 429 : 502;
    message = [401, 403].includes(error.status)
      ? 'Проверьте ключ Ozon и право чтения товаров.'
      : status === 429
        ? 'Ozon ограничил запросы. Продолжите загрузку позже.'
        : 'Не получены данные Ozon. Повторите загрузку с последней страницы.';
  } else {
    const db = error as { code?: string; cause?: { code?: string } };
    const code = db?.cause?.code ?? db?.code;
    if (code === '23505') {
      status = 409;
      message = 'Магазин или артикул уже зарегистрирован. Обновите данные.';
    } else if (code === '42P01') {
      status = 503;
      message = 'Хранилище переноса ещё не установлено на сервере. Требуется обновление базы.';
    }
  }
  return { ok: false, status, error: message };
}
