// PURPOSE: Authenticated requests to fixed WB API hosts. No implicit write retries or raw WB error bodies.
import { createHash } from 'node:crypto';
import { decodeJwt } from 'jose';

const hosts = {
  content: 'https://content-api.wildberries.ru',
  marketplace: 'https://marketplace-api.wildberries.ru',
  prices: 'https://discounts-prices-api.wildberries.ru',
  common: 'https://common-api.wildberries.ru',
} as const;

// Personal tokens. https://dev.wildberries.ru/docs/openapi/item-management (interval ms, burst).
// The error-list and quota methods share a limit. Keep the stricter published rate.
const limits = {
  content: [610, 5],
  cards: [760, 5],
  create: [6010, 5],
  checks: [7510, 5],
  media: [610, 5],
  marketplace: [210, 20],
  prices: [610, 5],
  seller: [60_000, 10],
  dictionary: [610, 5],
} as const;
type Bucket = keyof typeof limits;
const slots = new Map<string, { next: number; blockedUntil: number }>();

export class WbError extends Error {
  constructor(
    message: string,
    readonly status = 502,
    readonly uncertain = false,
  ) {
    super(message);
    this.name = 'WbError';
  }
}

function throttleError(wait: number) {
  return new WbError(
    `WB ограничил частоту запросов. Повторите через ${Math.ceil(wait / 1000)} с.`,
    429,
  );
}

// One process per hub. The map holds no credentials and does not grow with unused tokens.
async function acquire(key: string, bucket: Bucket) {
  const now = Date.now();
  let slot = slots.get(key);
  if (!slot) {
    for (const [id, item] of slots) {
      if (item.next <= now && item.blockedUntil <= now) slots.delete(id);
    }
    const oldest = slots.keys().next().value;
    if (slots.size >= 1024 && oldest) slots.delete(oldest);
    slot = { next: now, blockedUntil: 0 };
    slots.set(key, slot);
  }
  const [interval, burst] = limits[bucket];
  const wait = Math.max(0, slot.blockedUntil - now, slot.next - (burst - 1) * interval - now);
  if (wait > 10_000) throw throttleError(wait);
  slot.next = Math.max(now + wait, slot.next) + interval;
  if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
  if (slot.blockedUntil > Date.now()) throw throttleError(slot.blockedUntil - Date.now());
  return slot;
}

const messages: Record<number, string> = {
  400: 'WB не принял данные. Проверьте поля и формат запроса.',
  401: 'WB отклонил токен. Проверьте его срок действия и подключение.',
  402: 'WB ограничил доступ по тарифу сервиса. Проверьте тип токена.',
  403: 'У токена WB недостаточно прав. Проверьте категорию и разрешение на запись.',
  404: 'WB не нашёл запрошенный объект. Обновите сведения из кабинета.',
  406: 'WB не может изменить остатки для этого склада.',
  408: 'WB не успел подтвердить запрос. Сверьте результат в кабинете.',
  409: 'Данные на WB изменились или ещё синхронизируются. Сверьте состояние перед повтором.',
  413: 'Запрос слишком велик для WB. Уменьшите количество товаров.',
  422: 'WB отклонил параметры. Проверьте соответствие данных карточке.',
};

export class WbHttp {
  readonly #token: string;
  readonly #key: string;
  readonly permissions: {
    personal: boolean;
    readOnly: boolean;
    marketplace: boolean;
    prices: boolean;
    content: boolean;
  } | null = null;

  constructor(token: string) {
    this.#token = token.trim().replace(/^Bearer +/i, '');
    if (!/^[\x21-\x7e]{1,16384}$/.test(this.#token)) {
      throw new WbError('Проверьте формат токена WB.', 400);
    }
    this.#key = createHash('sha256').update(this.#token).digest('hex');
    // Claims are only hints. Authentication and authorization are always performed by WB.
    let claims;
    try {
      claims = decodeJwt(this.#token);
    } catch {
      claims = null;
    }
    if (claims?.t === true || claims?.acc === 2) {
      throw new WbError(
        'Для переноса нужен персональный токен WB. Тестовый токен работает только в песочнице.',
        400,
      );
    }
    // Token classes are listed at https://dev.wildberries.ru/docs/openapi/api-information.
    if (claims && claims.acc !== 3) {
      const kind =
        claims.acc === 1 ? 'Базовый токен' : claims.acc === 4 ? 'Сервисный токен' : 'Этот токен';
      throw new WbError(
        kind +
          ' не подходит для переноса. В кабинете WB откройте «Интеграции по API» и создайте персональный токен с доступом к «Контенту».',
        400,
      );
    }
    const mask = claims?.s;
    if (typeof mask === 'number' && Number.isSafeInteger(mask) && mask >= 0) {
      this.permissions = {
        personal: claims?.acc === 3,
        readOnly: Boolean(mask & (1 << 30)),
        content: Boolean(mask & (1 << 1)),
        marketplace: Boolean(mask & (1 << 4)),
        prices: Boolean(mask & (1 << 3)),
      };
    }
  }

  // Only for individual validation messages, never the entire response or exception.
  safeMessage(message: string): string {
    return message
      .replaceAll(this.#token, '[скрыто]')
      .slice(0, 2048)
      .replace(/(?:bearer\s+\S+|[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,})/gi, '[скрыто]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500);
  }

  async call(
    bucket: Bucket,
    path: string,
    body?: unknown,
    write?: 'POST' | 'PUT',
  ): Promise<unknown> {
    if (write && this.permissions?.readOnly) {
      throw new WbError('Токен WB доступен только для чтения. Для экспорта разрешите запись.', 403);
    }
    const host =
      bucket === 'seller'
        ? hosts.common
        : bucket === 'marketplace' || bucket === 'prices'
          ? hosts[bucket]
          : hosts.content;
    if (!path.startsWith('/') || path.startsWith('//') || /[\\\r\n]/.test(path)) {
      throw new WbError('Некорректный путь запроса к WB.', 400);
    }
    const encoded = body === undefined ? undefined : JSON.stringify(body);
    if (encoded && Buffer.byteLength(encoded) > 10_000_000) throw new WbError(messages[413], 413);
    const slot = await acquire(this.#key + ':' + bucket, bucket);
    try {
      const response = await fetch(host + path, {
        headers: {
          Authorization: this.#token,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        method: write ?? (encoded ? 'POST' : 'GET'),
        body: encoded,
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(20_000),
      });
      const status = response.status;
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        // A 4xx inventory response costs ten requests including the one already reserved.
        if (
          bucket === 'marketplace' &&
          path.startsWith('/api/v3/stocks/') &&
          status >= 400 &&
          status < 500
        )
          slot.next = Math.max(slot.next, Date.now()) + 9 * limits.marketplace[0];
        if (status === 429) {
          const retry = Number(
            response.headers.get('X-Ratelimit-Retry') ?? response.headers.get('Retry-After'),
          );
          const wait = Number.isFinite(retry) && retry > 0 ? Math.min(86400, retry) * 1000 : 10_000;
          slot.blockedUntil = Date.now() + wait;
          throw throttleError(wait);
        }
        // Timeout, conflict and unknown codes do not prove that every row was rejected.
        const rejected = [400, 401, 402, 403, 404, 406, 413, 422].includes(status);
        throw new WbError(
          messages[status] ?? 'Сервис WB не ответил. Сверьте состояние операции в кабинете.',
          status,
          !!write && !rejected,
        );
      }
      if (write === 'PUT' && status === 204) return;
      if (status !== 200 || write === 'PUT')
        throw new WbError('Неожиданный ответ WB. Сверьте состояние операции.', 502, !!write);
      const data: unknown = await response.json();
      if (data && typeof data === 'object' && 'error' in data && data.error === true) {
        if (write && Array.isArray(body) && body.length > 1) {
          throw new WbError('WB сообщил об ошибке в партии. Сверьте каждую карточку.', 422, true);
        }
        throw new WbError('WB отклонил запрос. Проверьте данные и список ошибок в кабинете.', 422);
      }
      return data;
    } catch (error) {
      if (error instanceof WbError) throw error;
      throw new WbError(
        write
          ? 'Не удалось подтвердить ответ WB. Перед повтором сверьте состояние в кабинете.'
          : 'Не удалось получить ответ WB. Проверьте подключение.',
        502,
        !!write,
      );
    }
  }
}
