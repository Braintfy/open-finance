// PURPOSE: HTTP-клиент Ozon Performance API.
// - OAuth client_credentials, токен кэшируется в Redis (fallback в memory).
// - Bearer-авторизация для всех запросов.
// - Token-bucket rate-limit на per-clientId (10 RPS — консервативно).
// - Lenient Zod валидация по умолчанию.
// - Никогда не логируем client_secret.

import { createHash } from 'node:crypto';
import type { ZodSchema } from 'zod';
import { foreignOzonCredential } from '@/lib/marketplaces/types';

const BASE_URL = 'https://api-performance.ozon.ru';
const TOKEN_PATH = '/api/client/token';
const DEFAULT_TIMEOUT_MS = 60_000; // некоторые отчётные endpoints отдают долго
const MAX_PERF_BYTES = 32 * 1024 * 1024;
const MAX_TOKEN_BYTES = 64 * 1024;
const MAX_RETRIES = 3;
const TOKEN_TTL_SAFETY_SEC = 60; // выписываем за минуту до истечения

// In-memory fallback токенов (когда Redis недоступен / dev-окружение).
const TOKEN_MEMORY = new Map<string, { value: string; expiresAt: number }>();

// In-memory token-bucket аналогично OzonClient.
const RATE_LIMITERS = new Map<string, PerfRateLimiter>();
const LIMITER_TTL_MS = 60 * 60 * 1000;

// Retry-After may be an HTTP date or an integer number of seconds. A bad header
// must not stall unrelated shops or block this account forever.
export function retryAfterMs(header: string | null, now = Date.now()) {
  const raw = header?.trim() ?? '';
  const delay = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now;
  return Number.isFinite(delay) && delay >= 0 ? Math.min(86_400_000, Math.max(1000, delay)) : 60_000;
}

class PerfRateLimiter {
  cooldown = 0;
  defer(response: Response) {
    this.cooldown = Math.max(this.cooldown, Date.now() + retryAfterMs(response.headers.get('retry-after')));
  }

  checkCooldown() {
    if (Date.now() < this.cooldown) throw new OzonPerfApiError('Ozon Performance ограничил частоту запросов.', 429, '');
  }
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private tokens: number;
  private lastRefill: number;
  lastUsedAt: number;

  constructor(capacity = 10, refillPerSec = 10) {
    this.capacity = capacity;
    this.refillPerMs = refillPerSec / 1000;
    this.tokens = capacity;
    this.lastRefill = Date.now();
    this.lastUsedAt = Date.now();
  }

  async acquire(deadlineAt?: number): Promise<void> {
    this.lastUsedAt = Date.now();
    while (true) {
      timeLeft(deadlineAt);
      this.checkCooldown();
      this.refill();
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      const waitMs = Math.max(10, Math.ceil((1 - this.tokens) / this.refillPerMs));
      await sleep(waitMs, deadlineAt);
    }
  }

  private refill() {
    const now = Date.now();
    const delta = (now - this.lastRefill) * this.refillPerMs;
    if (delta > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + delta);
      this.lastRefill = now;
    }
  }
}

function cleanupLimiters() {
  const now = Date.now();
  for (const [key, limiter] of RATE_LIMITERS) {
    if (now > limiter.cooldown && now - limiter.lastUsedAt > LIMITER_TTL_MS) RATE_LIMITERS.delete(key);
  }
}

function getLimiter(clientId: string): PerfRateLimiter {
  const existing = RATE_LIMITERS.get(clientId);
  if (existing) return existing;
  if (RATE_LIMITERS.size > 0 && RATE_LIMITERS.size % 8 === 0) cleanupLimiters();
  const limiter = new PerfRateLimiter();
  RATE_LIMITERS.set(clientId, limiter);
  return limiter;
}

export class OzonPerfDeadlineError extends Error {
  constructor() {
    super('Истекло время синхронизации Ozon Performance. Незавершённые отчёты требуют повторной загрузки.');
  }
}

function timeLeft(deadlineAt?: number, signal?: AbortSignal) {
  if (signal?.reason instanceof OzonPerfDeadlineError) throw signal.reason;
  if (deadlineAt === undefined) return Infinity;
  const ms = deadlineAt - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) throw new OzonPerfDeadlineError();
  return ms;
}

async function sleep(ms: number, deadlineAt?: number) {
  if (ms >= timeLeft(deadlineAt)) throw new OzonPerfDeadlineError();
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function requestTimer(deadlineAt?: number, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const left = timeLeft(deadlineAt);
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(left <= timeoutMs ? new OzonPerfDeadlineError() : undefined);
  }, Math.min(left, timeoutMs));
  return { signal: controller.signal, stop: () => clearTimeout(timer) };
}

export type OzonPerfCredentials = {
  /** Уникальный идентификатор аккаунта в нашей БД — для кэш-ключей. */
  accountId: string;
  clientId: string;
  clientSecret: string;
};

export class OzonPerfApiError extends Error {
  readonly status: number;
  readonly path: string;
  constructor(message: string, status: number, path: string) {
    super(message);
    this.name = 'OzonPerfApiError';
    this.status = status;
    this.path = path;
  }
}

/** Count bytes after fetch decompression, before creating a CSV string or a JSON tree. */
async function readText(res: Response, endpoint: string, signal: AbortSignal, maxBytes = MAX_PERF_BYTES) {
  const length = res.headers.get('content-length');
  const encoding = res.headers.get('content-encoding')?.toLowerCase();
  const invalid = () => new OzonPerfApiError('Неполный или слишком большой ответ Ozon Performance.', res.status, endpoint);
  if (!res.body || res.headers.has('content-range') ||
      (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBytes))) {
    void res.body?.cancel().catch(() => {});
    throw invalid();
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const decode = (chunk?: Uint8Array) => {
    try { return decoder.decode(chunk, { stream: chunk !== undefined }); } catch { throw invalid(); }
  };
  const reader = res.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    let size = 0;
    let text = '';
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw invalid();
      text += decode(value);
    }
    if (!size || (length !== null && (!encoding || encoding === 'identity') && size !== Number(length))) throw invalid();
    return text + decode();
  } catch (error) {
    cancel();
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function readJson(text: string, endpoint: string, status: number): unknown {
  try { return JSON.parse(text); } catch {
    throw new OzonPerfApiError('Неверный формат ответа Ozon Performance.', status, endpoint);
  }
}

/**
 * Парсит ответ OAuth /api/client/token. Pure-функция, тестируется отдельно.
 */
export function parseTokenResponse(payload: unknown): {
  token: string;
  expiresInSec: number;
} {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Performance API: пустой ответ токена');
  }
  const p = payload as Record<string, unknown>;
  const token = typeof p.access_token === 'string' ? p.access_token : null;
  const expires =
    typeof p.expires_in === 'number'
      ? p.expires_in
      : typeof p.expires_in === 'string'
        ? Number(p.expires_in)
        : NaN;
  if (!token || !/^[\x21-\x7e]{1,16384}$/.test(token)) {
    throw new Error('Performance API: неверный формат access_token');
  }
  if (!Number.isFinite(expires) || expires <= 0)
    throw new Error('Performance API: некорректный expires_in');
  return { token, expiresInSec: expires };
}

/**
 * Рассчитывает Redis-TTL для токена с учётом запаса:
 *   actualTtl = expiresIn - TOKEN_TTL_SAFETY_SEC
 * Никогда не <= 0 (как минимум 30 секунд — иначе нет смысла кэшировать).
 */
export function calcTokenTtl(expiresInSec: number): number {
  const ttl = expiresInSec - TOKEN_TTL_SAFETY_SEC;
  return Math.max(30, ttl);
}

export class OzonPerformanceClient {
  readonly #creds: OzonPerfCredentials;
  readonly #cacheKey: string;
  readonly #prefix: string;

  /** Absolute job deadline in Unix milliseconds. Never part of the token cache key. */
  readonly deadlineAt?: number;

  constructor(creds: OzonPerfCredentials & { deadlineAt?: number }) {
    if (foreignOzonCredential(creds.clientSecret) || foreignOzonCredential(creds.clientId)) {
      throw new Error('Проверьте данные Ozon Performance.');
    }
    this.#creds = { ...creds };
    this.deadlineAt = creds.deadlineAt;
    this.#cacheKey = `perf:token:${creds.accountId}`;
    // One entry per connection. A saved token is invalid immediately after a credential change.
    this.#prefix = createHash('sha256')
      .update(JSON.stringify([creds.accountId, creds.clientId, creds.clientSecret]))
      .digest('hex') + ':';
  }

  /**
   * Получить access_token из кэша или взять свежий через client_credentials.
   * Redis — основной кэш; in-memory — fallback.
   */
  async getAccessToken(): Promise<string> {
    timeLeft(this.deadlineAt);
    getLimiter(this.#creds.clientId).checkCooldown();
    const cacheKey = this.#cacheKey;
    const now = Date.now();

    // 1. Redis-like кэш (см. src/lib/redis.ts; пока in-memory shim).
    try {
      const { getRedis } = await import('@/lib/redis');
      const redis = getRedis();
      const cached = await redis.get(cacheKey);
      if (cached?.startsWith(this.#prefix)) return cached.slice(this.#prefix.length);
    } catch {
      // Cache недоступен — fallback на локальный Map.
    }

    // 2. Доп-fallback на локальный Map модуля.
    const mem = TOKEN_MEMORY.get(cacheKey);
    if (mem && mem.expiresAt > now && mem.value.startsWith(this.#prefix)) {
      return mem.value.slice(this.#prefix.length);
    }

    return (await this.issueToken()).token;
  }

  /** A connection check always contacts Ozon, even if the token cache is warm. */
  async testConnection(): Promise<number> {
    return (await this.issueToken()).expiresInSec;
  }

  private async invalidateToken() {
    if (TOKEN_MEMORY.get(this.#cacheKey)?.value.startsWith(this.#prefix)) {
      TOKEN_MEMORY.delete(this.#cacheKey);
    }
    try {
      const { getRedis } = await import('@/lib/redis');
      const redis = getRedis();
      if ((await redis.get(this.#cacheKey))?.startsWith(this.#prefix)) {
        await redis.del(this.#cacheKey);
      }
    } catch {
      // A cache failure must not mask the provider's authentication error.
    }
  }

  private async issueToken() {
    const timer = requestTimer(this.deadlineAt);
    try {
      const res = await fetch(`${BASE_URL}${TOKEN_PATH}`, {
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          client_id: this.#creds.clientId,
          client_secret: this.#creds.clientSecret,
          grant_type: 'client_credentials',
        }),
        signal: timer.signal,
      });
      if (res.status !== 200) {
        void res.body?.cancel().catch(() => {});
        if (res.status === 429) getLimiter(this.#creds.clientId).defer(res);
        if ([400, 401, 403].includes(res.status)) await this.invalidateToken();
        throw new OzonPerfApiError(
          `Performance API token: HTTP ${res.status}`,
          res.status,
          TOKEN_PATH,
        );
      }
      const text = await readText(res, TOKEN_PATH, timer.signal, MAX_TOKEN_BYTES);
      timeLeft(this.deadlineAt, timer.signal);
      const { token, expiresInSec } = parseTokenResponse(readJson(text, TOKEN_PATH, res.status));
      const ttl = calcTokenTtl(expiresInSec);

      const value = this.#prefix + token;
      const cacheKey = this.#cacheKey;
      try {
        const { getRedis } = await import('@/lib/redis');
        const redis = getRedis();
        await redis.set(cacheKey, value, 'EX', ttl);
      } catch {
        // ignore: упадём только на in-memory map
      }
      const oldest = TOKEN_MEMORY.keys().next().value;
      if (TOKEN_MEMORY.size >= 512 && oldest && !TOKEN_MEMORY.has(cacheKey)) TOKEN_MEMORY.delete(oldest);
      TOKEN_MEMORY.set(cacheKey, { value, expiresAt: Date.now() + ttl * 1000 });
      return { token, expiresInSec };
    } catch (error) {
      timeLeft(this.deadlineAt, timer.signal);
      if (error instanceof OzonPerfApiError) throw error;
      throw new OzonPerfApiError('Не удалось получить токен Ozon Performance.', 0, TOKEN_PATH);
    } finally {
      timer.stop();
    }
  }

  /**
   * Низкоуровневый POST-запрос к Performance API. Bearer-авторизация.
   * Lenient валидация (warning + raw).
   */
  async post<T>(
    path: string,
    body: unknown,
    schema?: ZodSchema<T>,
    options?: { timeoutMs?: number; retry?: number; strict?: boolean },
  ): Promise<T> {
    return this.request<T>('POST', path, undefined, body, schema, options);
  }

  /**
   * Низкоуровневый GET-запрос к Performance API. Bearer-авторизация.
   * Lenient валидация (warning + raw).
   */
  async get<T>(
    path: string,
    query?: Record<string, string | number | undefined | null>,
    schema?: ZodSchema<T>,
    options?: { timeoutMs?: number; retry?: number; strict?: boolean; binary?: boolean },
  ): Promise<T> {
    return this.request<T>('GET', path, query, undefined, schema, options);
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    query?: Record<string, string | number | undefined | null>,
    body?: unknown,
    schema?: ZodSchema<T>,
    options?: { timeoutMs?: number; retry?: number; strict?: boolean; binary?: boolean },
  ): Promise<T> {
    if (!path.startsWith('/') || path.startsWith('//') || /[\\\r\n]/.test(path)) {
      throw new OzonPerfApiError('Некорректный путь Ozon Performance.', 400, '');
    }
    const endpoint = path.split(/[?#]/, 1)[0];
    const limiter = getLimiter(this.#creds.clientId);
    let attempt = 0;
    let lastError: unknown = null;
    // A timeout can occur after Ozon queued the job. Its CPO generator also creates a job despite using GET.
    const createsReport = method === 'POST'
      ? endpoint === '/api/client/statistics' || endpoint === '/api/client/statistics/phrases'
      : endpoint === '/api/client/statistics/all_sku_promo/products/generate';
    const maxRetry = createsReport ? 0 : options?.retry ?? MAX_RETRIES;

    let url = `${BASE_URL}${path}`;
    if (query) {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null) continue;
        params.set(k, String(v));
      }
      const q = params.toString();
      if (q) url += `?${q}`;
    }

    while (attempt <= maxRetry) {
      await limiter.acquire(this.deadlineAt);
      const token = await this.getAccessToken();
      const timer = requestTimer(this.deadlineAt, options?.timeoutMs);
      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${token}`,
          Accept: options?.binary ? 'text/csv, application/octet-stream' : 'application/json',
        };
        if (method === 'POST' && body !== undefined) {
          headers['Content-Type'] = 'application/json';
        }
        const res = await fetch(url, {
          method,
          redirect: 'error',
          cache: 'no-store',
          headers,
          body: method === 'POST' && body !== undefined ? JSON.stringify(body) : undefined,
          signal: timer.signal,
        });

        if (!res.ok) {
          // The catch block handles temporary failures. Never expose an echoed credential.
          void res.body?.cancel().catch(() => {});
          if (res.status === 429) limiter.defer(res);
          if (res.status === 401) await this.invalidateToken();
          throw new OzonPerfApiError(`Ozon Performance: HTTP ${res.status}`, res.status, endpoint);
        }

        if (res.status !== 200 && !(createsReport && [201, 202].includes(res.status))) {
          void res.body?.cancel().catch(() => {});
          throw new OzonPerfApiError('Ozon Performance вернул неполный ответ.', res.status, endpoint);
        }
        const text = await readText(res, endpoint, timer.signal);
        timeLeft(this.deadlineAt, timer.signal);
        if (options?.binary) return text as T;
        const json = readJson(text, endpoint, res.status);
        if (!schema) return json as T;
        const parsed = schema.safeParse(json);
        if (!parsed.success) {
          if (options?.strict) {
            throw new OzonPerfApiError(
              'Ozon Performance вернул ответ неизвестного формата.',
              res.status,
              endpoint,
            );
          }
          console.warn('[ozon-perf] unexpected response format', parsed.error.issues.length);
          return json as T;
        }
        return parsed.data;
      } catch (e) {
        timeLeft(this.deadlineAt, timer.signal);
        lastError = e instanceof OzonPerfApiError
          ? e
          : new OzonPerfApiError('Нет ответа от Ozon Performance.', 0, endpoint);
        if (
          attempt < maxRetry &&
          !(
            e instanceof OzonPerfApiError &&
            e.status !== 0 &&
            e.status < 500
          )
        ) {
          timer.stop();
          await sleep(backoffMs(attempt), this.deadlineAt);
          attempt += 1;
          continue;
        }
        throw lastError;
      } finally {
        timer.stop();
      }
    }
    throw lastError ?? new Error('Ozon Performance: попытки исчерпаны');
  }
}

function backoffMs(attempt: number): number {
  const base = [500, 1500, 4000][attempt] ?? 8000;
  return base + Math.floor(Math.random() * 200);
}
