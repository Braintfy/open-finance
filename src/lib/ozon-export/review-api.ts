// PURPOSE: Read-only Ozon review endpoints, safe diagnostics and subscription checks.
import { OzonApiError, type OzonClient } from '../marketplaces/ozon/client';

// https://dev.ozon.ru/news/695-Obnovleniia-v-metodakh-dlia-raboty-s-otzyvami-i-voprosami-v-Seller-API/
// https://docs.ozon.ru/global/work-with-customers/working-with-reviews/customer-reviews/
const paths = {
  count: '/v2/review/count',
  list: '/v2/review/list',
  info: '/v2/review/info',
  comments: '/v1/review/comment/list',
} as const;
const guidance = {
  subscription:
    'Для чтения отзывов через API нужна подписка Ozon «Управление отзывами» или Premium Pro. Проверьте её в кабинете продавца.',
  scope:
    'Ключу Ozon Seller API не хватает прав на чтение отзывов. Проверьте доступ к отзывам и комментариям в настройках ключа.',
  auth: 'Ozon не принял ключ. Проверьте Client-Id и ключ Seller API выбранного магазина.',
  offer: 'Ozon ограничил доступ к API. Проверьте актуальную оферту в кабинете продавца.',
  denied:
    'Ozon закрыл доступ к отзывам. Проверьте права ключа Seller API и подписку «Управление отзывами» или Premium Pro.',
};

export class ReviewAccessError extends Error {
  constructor(
    readonly reason: keyof typeof guidance,
    readonly status = 403,
  ) {
    super(guidance[reason]);
    this.name = 'ReviewAccessError';
  }
}

export class ReviewReadError extends Error {
  constructor(message = 'Не удалось получить полную выгрузку отзывов Ozon. Повторите позже.') {
    super(message);
    this.name = 'ReviewReadError';
  }
}

export type Row = Record<string, unknown>;
export function asRow(value: unknown): Row | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Row;
}
export function countOf(value: unknown): number | null {
  if (typeof value === 'string' && /^\d{1,16}$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function reviewId(value: unknown): string {
  if (typeof value === 'number' && countOf(value)) return String(value);
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(value) ? value : '';
}

export function dateOf(value: unknown): string {
  return typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT/.test(value) &&
    Number.isFinite(Date.parse(value))
    ? value
    : '';
}

export function checkAbort(signal?: AbortSignal) {
  // The caller's abort reason may contain internal details.
  if (signal?.aborted) throw new DOMException('Выгрузка отзывов остановлена.', 'AbortError');
}

function rejectResponse(status: number, hint: string): never {
  // Use the response only to classify the error. Never propagate a seller ID,
  // request body, header, private review text or the original exception.
  if (status === 401) throw new ReviewAccessError('auth', status);
  if (status === 402 || /premium|subscription|subscrib|премиум|подписк/i.test(hint))
    throw new ReviewAccessError('subscription', status);
  if (/offer.{0,12}(?:not|un)[ _-]?signed|оферт/i.test(hint))
    throw new ReviewAccessError('offer', status);
  if (
    /scope|role|insufficient[ _-]?(?:rights|permission)|no[ _-]?permission|(?:недостаточно|нет) прав|рол[ьи]/i.test(
      hint,
    )
  )
    throw new ReviewAccessError('scope', status);
  if (status === 403) throw new ReviewAccessError('denied', status);
  if (status === 429)
    throw new ReviewReadError('Ozon ограничил частоту запросов отзывов. Повторите позже.');
  throw new ReviewReadError();
}

export async function read(
  client: OzonClient,
  method: keyof typeof paths,
  body: Row,
  signal?: AbortSignal,
): Promise<Row> {
  checkAbort(signal);
  let answer: unknown;
  try {
    answer = await client.post<unknown>(paths[method], body, undefined, {
      signal,
      strict: true,
      retry: 2,
      timeoutMs: 15_000,
    });
  } catch (error) {
    checkAbort(signal);
    if (error instanceof OzonApiError)
      rejectResponse(
        error.status,
        error.message + ' ' + JSON.stringify(error.body ?? '').slice(0, 4096),
      );
    throw new ReviewReadError();
  }
  checkAbort(signal);
  const envelope = asRow(answer);
  if (!envelope) throw new ReviewReadError();
  if (envelope.error || (envelope.code && envelope.code !== '0'))
    rejectResponse(countOf(envelope.code) ?? 502, JSON.stringify(envelope).slice(0, 4096));
  return asRow(envelope.result) ?? envelope;
}

// A key may read the list but lack permission for one of the additional
// endpoints. Remember permanent denials only within this one account/export.
export class ReviewExtras {
  private readonly denied = new Map<string, string>();

  constructor(
    private readonly client: OzonClient,
    private readonly signal: AbortSignal,
  ) {}

  async optional(
    method: 'info' | 'comments',
    body: Row,
    warnings: Set<string>,
  ): Promise<Row | undefined> {
    checkAbort(this.signal);
    const previous = this.denied.get(method);
    if (previous) {
      warnings.add(previous);
      return;
    }
    try {
      return await read(this.client, method, body, this.signal);
    } catch (error) {
      const prefix =
        method === 'info'
          ? 'Не удалось получить подробные данные отзыва Ozon. Сохранены данные из списка.'
          : 'Не удалось получить все комментарии к отзыву.';
      if (error instanceof ReviewAccessError) {
        const reason = prefix + ' ' + error.message;
        this.denied.set(method, reason);
        warnings.add(reason);
      } else if (error instanceof ReviewReadError) {
        warnings.add(prefix);
      } else throw error;
    }
  }
}

// https://docs.ozon.ru/api/seller/#operation/ReviewCountV2
export async function reviewCount(
  client: OzonClient,
  signal?: AbortSignal,
): Promise<number | null> {
  try {
    return countOf((await read(client, 'count', {}, signal)).total);
  } catch (error) {
    if (error instanceof ReviewReadError) return null;
    throw error;
  }
}
