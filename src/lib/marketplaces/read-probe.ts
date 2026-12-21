// PURPOSE: Verify an on-premise WB or Market reader against the issuer. Only three fixed read endpoints.
import { decodeJwt } from 'jose';
import { z } from 'zod';
import { READ_PROVIDERS, ReadIssue, type ReadProvider } from './read-policy';

export async function limitedJson(message: Request | Response, limit: number): Promise<unknown> {
  const stream = message.body?.getReader();
  if (!stream) throw new Error();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    if (Number(message.headers.get('content-length')) > limit) throw new Error();
    while (true) {
      const { value, done } = await stream.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit || chunks.length >= 2048) throw new Error();
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    await stream.cancel().catch(() => {});
  }
}

const wbInfo = 'https://common-api.wildberries.ru/api/v1/seller-info';
const marketInfo = 'https://api.partner.market.yandex.ru/v2/auth/token';
const marketStores = 'https://api.partner.market.yandex.ru/v2/campaigns';

async function request(
  url: typeof wbInfo | typeof marketInfo | typeof marketStores,
  token: string,
  signal: AbortSignal,
  cursor?: string,
) {
  const target = new URL(url);
  const wb = url === wbInfo;
  const name = wb ? 'Wildberries' : 'Яндекс Маркет';
  if (url === marketStores) {
    target.searchParams.set('limit', '100');
    if (cursor) target.searchParams.set('pageToken', cursor);
  }
  const res = await fetch(target, {
    method: url === marketInfo ? 'POST' : 'GET',
    headers: { Accept: 'application/json', [wb ? 'Authorization' : 'Api-Key']: token },
    cache: 'no-store',
    redirect: 'error',
    credentials: 'omit',
    signal,
  });
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    if (res.status === 401 || res.status === 403) {
      throw new ReadIssue(name + ' отклонил ключ. Проверьте срок действия и права доступа.', 422);
    }
    if (res.status === 429)
      throw new ReadIssue(name + ' ограничил проверки. Повторите позже.', 429);
    throw new Error();
  }
  return limitedJson(res, url === marketStores ? 256 * 1024 : 16 * 1024);
}

function title(value: string | null | undefined, fallback: string, token: string) {
  const text = value?.replace(/\s+/g, ' ').trim();
  return text && !text.includes(token) && !/ACMA:|\S+\.\S+\.\S+/i.test(text)
    ? text.slice(0, 100)
    : fallback;
}
const mismatch = () =>
  new ReadIssue('Ключ принадлежит другому продавцу. Выберите нужный кабинет.', 409);
const wbSeller = z
  .string()
  .regex(/^[0-9a-z-]{8,64}$/i)
  .transform((s) => s.toLowerCase());

// https://dev.wildberries.ru/openapi/api-information — personal credentials and bit positions.
// Token claims preflight the request. Only WB can authenticate the token and identify the seller.
async function wildberries(token: string, signal: AbortSignal, expected?: string) {
  let claims;
  try {
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new Error();
    claims = decodeJwt(token);
  } catch {
    throw new ReadIssue('Вставьте персональный токен Wildberries целиком.');
  }
  if (claims.acc !== 3 || claims.t !== false || claims.for !== 'self') {
    throw new ReadIssue('Нужен персональный токен WB для собственной системы.');
  }
  const { s, exp } = claims;
  const seller = wbSeller.safeParse(claims.sid);
  if (
    !seller.success ||
    typeof s !== 'number' ||
    !Number.isSafeInteger(s) ||
    s < 0 ||
    typeof exp !== 'number' ||
    !Number.isSafeInteger(exp) ||
    exp > 8_640_000_000_000
  ) {
    throw new ReadIssue('Проверьте формат персонального токена WB.');
  }
  if (expected && expected !== seller.data) throw mismatch();
  if (exp * 1000 <= Date.now()) throw new ReadIssue('Токен WB истёк. Создайте новый.');
  const has = (bit: number) => Boolean(s & (1 << bit));
  if (!has(30))
    throw new ReadIssue('Ключ разрешает запись. Создайте отдельный токен WB «Только чтение».');
  const missing = [!has(1) && 'Контент', !has(4) && 'Маркетплейс', !has(2) && 'Аналитика'].filter(
    Boolean,
  );
  if (missing.length) throw new ReadIssue('Добавьте категории WB — ' + missing.join(', ') + '.');
  const info = z
    .object({ sid: wbSeller, tradeMark: z.string().nullish() })
    .parse(await request(wbInfo, token, signal));
  if (info.sid !== seller.data) throw mismatch();
  return {
    seller: info.sid,
    name: title(info.tradeMark, 'Wildberries', token),
    expiresAt: new Date(exp * 1000).toISOString(),
    sales: has(5),
    finance: has(13),
    ads: has(6),
    available: 1,
    total: 1,
  };
}

// https://yandex.ru/dev/market/partner-api/doc/ru/reference/auth/getAuthTokenInfo
// FINANCE_AND_ACCOUNTING is the documented view-only reporting scope despite its name.
const viewScopes = new Set([
  'ALL_METHODS_READ_ONLY',
  'OFFERS_AND_CARDS_MANAGEMENT_READ_ONLY',
  'INVENTORY_AND_ORDER_PROCESSING_READ_ONLY',
  'PRICING_READ_ONLY',
  'PROMOTION_READ_ONLY',
  'SUPPLIES_MANAGEMENT_READ_ONLY',
  'FINANCE_AND_ACCOUNTING',
]);
const keyInfo = z.object({
  status: z.literal('OK'),
  result: z.object({ apiKey: z.object({ authScopes: z.array(z.string()).min(1).max(50) }) }),
});
const numeric = z.number().int().positive().safe();
const stores = z.object({
  campaigns: z
    .array(
      z.object({
        id: numeric,
        business: z.object({ id: numeric, name: z.string().optional() }),
        apiAvailability: z.string(),
      }),
    )
    .max(100),
  paging: z.object({ nextPageToken: z.string().max(2048).nullish() }).nullish(),
  pager: z.object({ total: z.number().int().nonnegative().optional() }).nullish(),
});

async function yandex(token: string, signal: AbortSignal, expected?: string) {
  if (!/^ACMA:[\w.+=/:-]{16,}$/.test(token)) {
    throw new ReadIssue('Вставьте Api-Key Яндекс Маркета целиком, начиная с ACMA.');
  }
  const response = keyInfo.parse(await request(marketInfo, token, signal));
  const scopes = response.result.apiKey.authScopes;
  if (scopes.some((scope) => !viewScopes.has(scope))) {
    throw new ReadIssue(
      'В ключе Маркета есть лишние права. Оставьте только доступы для просмотра.',
    );
  }
  const all = scopes.includes('ALL_METHODS_READ_ONLY');
  if (!all && !scopes.includes('OFFERS_AND_CARDS_MANAGEMENT_READ_ONLY')) {
    throw new ReadIssue(
      'Добавьте доступ «Просмотр товаров и карточек». После изменения прав подождите до 10 минут.',
    );
  }

  // One Api-Key belongs to one business. Enumerate campaigns without selecting a random first store.
  // https://yandex.ru/dev/market/partner-api/doc/ru/reference/campaigns/getCampaigns
  const ids = new Set<number>();
  const pages = new Set<string>();
  let seller = '',
    name = '',
    available = 0,
    cursor: string | undefined;
  do {
    const page = stores.parse(await request(marketStores, token, signal, cursor));
    for (const store of page.campaigns) {
      const id = String(store.business.id);
      if ((seller && seller !== id) || (expected && expected !== id)) throw mismatch();
      if (ids.has(store.id)) throw new Error();
      ids.add(store.id);
      seller = id;
      name = title(store.business.name, 'Яндекс Маркет', token);
      if (store.apiAvailability === 'AVAILABLE') available++;
    }
    cursor = page.paging?.nextPageToken || undefined;
    if (cursor) {
      if (!page.campaigns.length || pages.has(cursor) || pages.size >= 9) throw new Error();
      pages.add(cursor);
    } else if (page.pager?.total != null && page.pager.total > ids.size) throw new Error();
  } while (cursor);
  if (!available) {
    throw new ReadIssue(
      'Нет магазинов с доступом к API. Проверьте подключение и договор в кабинете Маркета.',
    );
  }
  return {
    seller,
    name,
    expiresAt: null,
    available,
    total: ids.size,
    sales: all || scopes.includes('INVENTORY_AND_ORDER_PROCESSING_READ_ONLY'),
    finance: all || scopes.includes('FINANCE_AND_ACCOUNTING'),
    ads: all || scopes.includes('PROMOTION_READ_ONLY'),
  };
}

export async function probeReader(provider: ReadProvider, token: string, expected?: string) {
  try {
    const signal = AbortSignal.timeout(15_000);
    const result =
      provider === 'wb'
        ? await wildberries(token, signal, expected)
        : await yandex(token, signal, expected);
    if (expected && result.seller !== expected) throw mismatch();
    return result;
  } catch (e) {
    if (e instanceof ReadIssue) throw e;
    throw new ReadIssue(
      'Не удалось проверить ответ ' + READ_PROVIDERS[provider].name + '. Повторите позже.',
      502,
    );
  }
}
