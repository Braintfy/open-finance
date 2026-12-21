// PURPOSE: HTTP-клиент Ozon Seller API.
// - Нативный fetch с таймаутом 30s
// - Заголовки Client-Id / Api-Key
// - Token-bucket rate-limit 40 RPS per Client-Id (Ozon allow 50 RPS, держим запас)
// - Exponential backoff на 429/5xx (max 3 retry)
// - Lenient Zod валидация по умолчанию (warning + raw json, не throw)
// - Никогда не логируем api_key

import type { ZodSchema } from 'zod';
import { foreignOzonCredential } from '@/lib/marketplaces/types';

const BASE_URL = 'https://api-seller.ozon.ru';
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 3;
const LIMITER_TTL_MS = 60 * 60 * 1000; // 1h: лимитеры, не использованные >1ч, выкидываем

/**
 * Per-clientId token-bucket. Живёт в памяти Node-процесса. При горизонтальном
 * масштабе мигрировать в Redis. См. CHANGELOG/MEMORY граблю «rate-limit
 * in-memory» (currency v0.16.0 уже это упоминает).
 *
 * Добавлен TTL-cleanup чтобы не копить ссылки на больше-не-используемые
 * клиенты (пользователь удалил аккаунт — лимитер тоже выкидываем спустя час).
 */
const RATE_LIMITERS = new Map<string, RateLimiter>();

class RateLimiter {
  private readonly capacity: number;
  private readonly refillPerMs: number;
  private tokens: number;
  private lastRefill: number;
  lastUsedAt: number;

  constructor(capacity = 40, refillPerSec = 40) {
    this.capacity = capacity;
    this.refillPerMs = refillPerSec / 1000;
    this.tokens = capacity;
    this.lastRefill = Date.now();
    this.lastUsedAt = Date.now();
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    this.lastUsedAt = Date.now();
    while (true) {
      signal?.throwIfAborted();
      this.refill();
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      const waitMs = Math.max(10, Math.ceil((1 - this.tokens) / this.refillPerMs));
      await sleep(waitMs, signal);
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
    if (now - limiter.lastUsedAt > LIMITER_TTL_MS) {
      RATE_LIMITERS.delete(key);
    }
  }
}

function getLimiter(clientId: string): RateLimiter {
  const existing = RATE_LIMITERS.get(clientId);
  if (existing) return existing;
  // Оппортунистический cleanup только при создании нового лимитера —
  // дёшево и не требует setInterval (плохо для serverless).
  if (RATE_LIMITERS.size > 0 && RATE_LIMITERS.size % 8 === 0) cleanupLimiters();
  const limiter = new RateLimiter();
  RATE_LIMITERS.set(clientId, limiter);
  return limiter;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    signal?.addEventListener('abort', cancel, { once: true });
  });
}

export type OzonCredentials = {
  clientId: string;
  apiKey: string;
};

export class OzonApiError extends Error {
  readonly status: number;
  readonly path: string;
  readonly body?: unknown;
  constructor(message: string, status: number, path: string, body?: unknown) {
    super(message);
    this.name = 'OzonApiError';
    this.status = status;
    this.path = path;
    this.body = body;
  }
}

export class OzonClient {
  private readonly creds: OzonCredentials;

  private readonly deadlineAt?: number;
  private readonly deadline?: AbortSignal;

  constructor(creds: OzonCredentials & { deadlineAt?: number }) {
    if (foreignOzonCredential(creds.apiKey) || foreignOzonCredential(creds.clientId)) {
      throw new Error('Проверьте данные Ozon Seller.');
    }
    this.creds = creds;
    this.deadlineAt = creds.deadlineAt;
    if (creds.deadlineAt !== undefined) {
      // One deadline covers throttling, in-flight fetches and every retry delay.
      const ms = Math.min(2_147_483_647, Math.max(0, creds.deadlineAt - Date.now()));
      this.deadline = AbortSignal.timeout(ms);
    }
  }

  /**
   * Низкоуровневый POST-вызов. Возвращает распарсенный JSON.
   * Прогоняет через Zod если schema передана.
   *
   * По умолчанию валидация **lenient**: при несовпадении схемы пишем warning
   * в console и возвращаем raw json (downstream код должен быть готов к
   * undefined-полям — у нас все поля .optional()). Это страхует от того,
   * что Ozon тихо добавит новое поле или поменяет тип — sync не упадёт
   * полностью, пропустит подозрительную запись и пойдёт дальше.
   *
   * Чтобы заставить падать жёстко (например, когда схема используется как
   * runtime-контракт критичного поля) — передать `strict: true`.
   */
  async post<T>(
    path: string,
    body: unknown,
    schema?: ZodSchema<T>,
    options?: { timeoutMs?: number; retry?: number; strict?: boolean; signal?: AbortSignal },
  ): Promise<T> {
    const signal = this.deadline && options?.signal ? AbortSignal.any([this.deadline, options.signal])
      : this.deadline ?? options?.signal;
    const limiter = getLimiter(this.creds.clientId);
    let attempt = 0;
    let lastError: unknown = null;
    const maxRetry = options?.retry ?? MAX_RETRIES;

    while (attempt <= maxRetry) {
      if (this.deadlineAt !== undefined && Date.now() >= this.deadlineAt) {
        throw new Error('Время синхронизации Ozon истекло.');
      }
      await limiter.acquire(signal);
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      );
      try {
        const res = await fetch(`${BASE_URL}${path}`, {
          method: 'POST',
          redirect: 'error',
          cache: 'no-store',
          headers: {
            'Client-Id': this.creds.clientId,
            'Api-Key': this.creds.apiKey,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(body ?? {}),
          signal: signal
            ? AbortSignal.any([controller.signal, signal])
            : controller.signal,
        });

        if (res.status === 429 || res.status >= 500) {
          const text = await res.text().catch(() => '');
          if (attempt < maxRetry) {
            await sleep(backoffMs(attempt), signal);
            attempt += 1;
            continue;
          }
          throw new OzonApiError(
            `Ozon ${res.status} on ${path}: ${text.slice(0, 200)}`,
            res.status,
            path,
            text,
          );
        }

        const json = (await res.json().catch(() => null)) as unknown;
        signal?.throwIfAborted();
        controller.signal.throwIfAborted();
        if (!res.ok) {
          throw new OzonApiError(
            `Ozon ${res.status} on ${path}: ${describeError(json)}`,
            res.status,
            path,
            json,
          );
        }

        if (!schema) return json as T;
        const parsed = schema.safeParse(json);
        if (!parsed.success) {
          const summary = parsed.error.issues
            .map((i) => i.path.join('.') + ': ' + i.message)
            .slice(0, 3)
            .join('; ');
          if (options?.strict) {
            throw new OzonApiError(
              `Ozon ${path}: ответ не прошёл валидацию (${summary})`,
              res.status,
              path,
              json,
            );
          }
          // Lenient: предупреждаем и возвращаем raw — downstream код
          // на наших .passthrough() схемах справится.
          console.warn('[ozon] schema mismatch, issue count', parsed.error.issues.length);
          return json as T;
        }
        return parsed.data;
      } catch (e) {
        signal?.throwIfAborted();
        lastError = e;
        // Сетевые ошибки (AbortError, fetch failed) — тоже ретраим.
        if (
          attempt < maxRetry &&
          !(e instanceof OzonApiError && e.status !== 0 && e.status < 500 && e.status !== 429)
        ) {
          await sleep(backoffMs(attempt), signal);
          attempt += 1;
          continue;
        }
        throw e;
      } finally {
        clearTimeout(timeout);
      }
    }
    throw lastError ?? new Error(`Ozon ${path}: exhausted retries`);
  }
}

function backoffMs(attempt: number): number {
  // 0 → 500ms, 1 → 1500ms, 2 → 4000ms (плюс джиттер 0..200ms)
  const base = [500, 1500, 4000][attempt] ?? 8000;
  return base + Math.floor(Math.random() * 200);
}

function describeError(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return 'unknown';
  const p = payload as Record<string, unknown>;
  if (typeof p.message === 'string') return p.message;
  if (typeof p.code === 'string') return p.code;
  return JSON.stringify(payload).slice(0, 200);
}
