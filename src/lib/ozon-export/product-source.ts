// PURPOSE: Stream both Ozon visibility scopes and join raw, untrimmed Seller API records by product ID.
import { ExportIssue } from './types';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { OzonApiError, type OzonClient } from '../marketplaces/ozon/client';
import { OZON_API_VERSION_MAP } from '../marketplaces/ozon/endpoints';
import { id, text, type OzonRow } from '../product-transfer/ozon-fields';

const paths = {
  list: OZON_API_VERSION_MAP.productList,
  info: OZON_API_VERSION_MAP.productInfoList,
  attributes: '/v4/product/info/attributes',
  pictures: '/v2/product/pictures/info',
  prices: OZON_API_VERSION_MAP.productInfoPrices,
  stocks: OZON_API_VERSION_MAP.productInfoStocks,
  description: '/v1/product/info/description',
  discounted: '/v1/product/info/discounted',
  relatedSkus: '/v1/product/related-sku/get',
  fbsStocks: OZON_API_VERSION_MAP.productStocksByWarehouseFbs,
  fboStocks: '/v1/analytics/stocks',
  contentRatings: '/v1/product/rating-by-sku',
  tree: '/v1/description-category/tree',
  dictionary: '/v1/description-category/attribute',
  values: '/v1/description-category/attribute/values',
} as const;
type Endpoint = keyof typeof paths;
export type Visibility = 'ALL' | 'ARCHIVED';
const limit = 100;
const incomplete = () => new ExportIssue('Неполный каталог Ozon. Повторите выгрузку с начала.');
const inconsistent = () => new ExportIssue('Данные товара Ozon изменились. Повторите выгрузку.');
export function asRow(input: unknown): input is OzonRow {
  return input !== null && typeof input === 'object' && !Array.isArray(input);
}
// Zod object shapes from the WB preview strip fields. Keep every JSON key, including future additions.
const rawResponse = z.custom<OzonRow>(asRow);

export function expectRows(value: unknown): OzonRow[] {
  if (!Array.isArray(value) || !value.every(asRow)) throw incomplete();
  return value;
}

export type ProductClock = {
  now(): number;
  wait(ms: number, signal: AbortSignal): Promise<void>;
};
const systemClock: ProductClock = {
  now: () => performance.now(),
  wait: (ms, signal) => delay(ms, undefined, { signal }),
};

export class ProductSource {
  private denied = new Set<Endpoint>();
  private nextFbo = 0;

  constructor(
    private readonly client: OzonClient,
    private readonly signal: AbortSignal,
    private readonly clock: ProductClock = systemClock,
  ) {}

  check() {
    if (this.signal.aborted) throw new DOMException('Выгрузка отменена.', 'AbortError');
  }

  // Sequential batches share a local cooldown across catalog pages. Ozon does not publish
  // a reliable fixed rate for this method. Avoid stacking the client's short retries on top.
  private async analytics(body: OzonRow) {
    const options = { strict: true, retry: 0, timeoutMs: 30_000, signal: this.signal };
    for (let attempt = 0; ; attempt++) {
      const wait = Math.ceil(this.nextFbo - this.clock.now());
      if (wait > 0) await this.clock.wait(wait, this.signal);
      this.check();
      this.nextFbo = this.clock.now() + 8_000;
      try {
        return await this.client.post(paths.fboStocks, body, rawResponse, options);
      } catch (error) {
        this.check();
        if (error instanceof OzonApiError && error.status !== 429 && error.status < 500)
          throw error;
        this.nextFbo = this.clock.now() + 15_000;
        if (attempt) throw error;
      }
    }
  }

  async read(key: Endpoint, body: OzonRow): Promise<OzonRow | null> {
    this.check();
    if (this.denied.has(key)) return null;
    try {
      const options = { strict: true, retry: 2, timeoutMs: 30_000, signal: this.signal };
      const result =
        key === 'fboStocks'
          ? await this.analytics(body)
          : await this.client.post(paths[key], body, rawResponse, options);
      this.check();
      return result;
    } catch (error) {
      this.check();
      // Never leak a request, seller response, credentials, URL or cancellation reason.
      const status = error instanceof OzonApiError ? error.status : 0;
      if (key !== 'list' && status === 403) {
        this.denied.add(key);
        return null;
      }
      if (key !== 'list' && [400, 404].includes(status)) return null;
      if (status === 429)
        throw new ExportIssue('Ozon ограничил частоту запросов. Повторите выгрузку позже.');
      if (status === 401 || status === 403)
        throw new ExportIssue('Проверьте права на чтение каталога Ozon.');
      throw new ExportIssue(
        'Не удалось получить данные Ozon из ' + paths[key] + '. Повторите выгрузку.',
      );
    }
  }
}

export function cursor(value: unknown) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || !/^[!-~]{1,4096}$/.test(value)) throw incomplete();
  return value;
}

function count(row: OzonRow) {
  const n = row.total_items ?? row.total;
  if (n == null) return;
  if (
    (typeof n === 'number' || typeof n === 'string') &&
    /^\d+$/.test(String(n)) &&
    Number.isSafeInteger(Number(n))
  )
    return Number(n);
  throw incomplete();
}

export async function* offerPages(source: ProductSource) {
  const seen = new Map<string, string>();
  for (const visibility of ['ALL', 'ARCHIVED'] as const) {
    const cursors = new Set<string>();
    const scope = new Set<string>();
    let last_id = '';
    let expected = 0;
    while (true) {
      const result = (await source.read('list', { filter: { visibility }, last_id, limit }))
        ?.result;
      if (!asRow(result)) throw incomplete();
      const total = count(result);
      expected = Math.max(expected, total ?? 0);
      const items = expectRows(
        result.items ?? (total === scope.size || total === 0 ? [] : undefined),
      );
      const pending = new Map<string, OzonRow>();
      for (const row of items) {
        const key = id(row.product_id);
        if (!key) throw incomplete();
        const article = text(row.offer_id);
        scope.add(key);
        if (seen.has(key)) {
          if (article && seen.get(key) && seen.get(key) !== article) throw inconsistent();
          continue;
        }
        seen.set(key, article);
        pending.set(key, row);
      }
      const next = cursor(result.last_id);
      const more = Boolean(
        items.length && next && (items.length >= limit || total == null || scope.size < expected),
      );
      if (!more && (scope.size < expected || (total == null && items.length >= limit && !next)))
        throw incomplete();
      if (more && (cursors.has(next) || cursors.size >= 100_000)) throw incomplete();
      if (pending.size) yield { visibility, pending };
      if (!more) break;
      cursors.add(next);
      last_id = next;
    }
  }
}

const kinds = ['info', 'attributes', 'pictures', 'prices', 'stocks'] as const;
type Kind = (typeof kinds)[number];
export type ProductParts = Record<Kind, OzonRow | null> & { list: OzonRow };

function validateOffer(row: OzonRow, stub: OzonRow) {
  if (text(row.offer_id) && text(stub.offer_id) && row.offer_id !== stub.offer_id)
    throw inconsistent();
}

export async function productParts(
  source: ProductSource,
  pending: Map<string, OzonRow>,
  visibility: Visibility,
  methods: readonly Kind[] = kinds,
) {
  const parts = new Map<string, ProductParts>();
  for (const [key, list] of pending)
    parts.set(key, {
      list,
      info: null,
      attributes: null,
      pictures: null,
      prices: null,
      stocks: null,
    });
  const product_id = [...pending.keys()];
  for (const kind of methods) {
    const paged = kind === 'attributes' || kind === 'prices' || kind === 'stocks';
    const key = kind === 'attributes' ? 'last_id' : 'cursor';
    const cursors = new Set<string>();
    let after = '';
    let found = 0;
    while (true) {
      const body = paged
        ? { filter: { visibility, product_id }, limit, [key]: after }
        : { product_id };
      const reply = await source.read(kind, body);
      if (!reply) break;
      const data = asRow(reply.result) ? reply.result : reply;
      const records = expectRows(
        Array.isArray(data.result)
          ? data.result
          : (data.items ?? (count(data) === 0 ? [] : undefined)),
      );
      for (const record of records) {
        // Ozon sometimes returns a placeholder with no ID. Never join it by position.
        if (record.product_id == null && record.id == null) continue;
        const entry = parts.get(id(record.product_id ?? record.id));
        if (!entry) throw inconsistent();
        for (const previous of Object.values(entry)) if (previous) validateOffer(record, previous);
        if (entry[kind]) {
          if (!isDeepStrictEqual(entry[kind], record)) throw inconsistent();
          continue;
        }
        entry[kind] = record;
        found++;
      }
      if (!paged || found === parts.size || !records.length) break;
      const next = cursor(data[key]);
      if (!next) break; // Missing per-product rows surface as warnings on the affected cards.
      if (cursors.has(next) || cursors.size >= limit) throw incomplete();
      cursors.add(next);
      after = next;
    }
  }
  return parts;
}

export async function productDescription(
  source: ProductSource,
  productId: string,
  offerId: string,
) {
  const body = Number.isSafeInteger(Number(productId))
    ? { product_id: Number(productId) }
    : offerId
      ? { offer_id: offerId }
      : { product_id: productId };
  const result = (await source.read('description', body))?.result;
  if (!asRow(result)) return null;
  const actual = result.product_id ?? result.id;
  if (actual != null && id(actual) !== productId) throw inconsistent();
  validateOffer(result, { offer_id: offerId });
  if (actual == null && (!offerId || result.offer_id !== offerId)) return null;
  return result;
}

export async function markdownDetails(source: ProductSource, skus: string[]) {
  const result = new Map<string, OzonRow>();
  for (let i = 0; i < skus.length; i += limit) {
    const discounted_skus = skus.slice(i, i + limit);
    const reply = await source.read('discounted', { discounted_skus });
    if (!reply) continue;
    for (const row of expectRows(reply.items ?? reply.result)) {
      const key = id(row.discounted_sku);
      if (!discounted_skus.includes(key)) throw inconsistent();
      if (result.has(key) && !isDeepStrictEqual(result.get(key), row)) throw inconsistent();
      result.set(key, row);
    }
  }
  return result;
}
