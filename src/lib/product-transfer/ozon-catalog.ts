// PURPOSE: Read a bounded Ozon page for product transfer. Includes archived offers, never writes to Ozon.
import { z } from 'zod';
import { OzonApiError, type OzonClient } from '@/lib/marketplaces/ozon/client';
import { OZON_API_VERSION_MAP } from '@/lib/marketplaces/ozon/endpoints';
import {
  categoryIds,
  description,
  id,
  rows,
  sourceProduct,
  text,
  type OzonRow,
  type SourceProduct,
} from './ozon-fields';

export type { SourceProduct } from './ozon-fields';

const paths = {
  list: OZON_API_VERSION_MAP.productList,
  info: OZON_API_VERSION_MAP.productInfoList,
  specs: '/v4/product/info/attributes',
  tree: '/v1/description-category/tree',
  dictionary: '/v1/description-category/attribute',
  description: '/v1/product/info/description',
} as const;
const limit = 50;
const pageOptions = { strict: true, timeoutMs: 15_000, retry: 1 };
const optionalOptions = { strict: true, timeoutMs: 6_000, retry: 0 };
const count = z.union([z.number().int().nonnegative().safe(), z.string().regex(/^\d{1,13}$/)]);
const listResponse = z.object({
  result: z.object({
    items: z
      .array(
        z.object({
          product_id: z.union([
            z.number().positive().int().safe(),
            z.string().regex(/^[1-9]\d{0,18}$/),
          ]),
          offer_id: z.string().max(200).nullish(),
          archived: z.boolean().nullish(),
          is_discounted: z.boolean().nullish(),
        }),
      )
      .max(limit)
      .optional(),
    last_id: z.string().max(1200).nullish(),
    total_items: count.nullish(),
    total: count.nullish(),
  }),
});
const data = z.array(z.record(z.unknown()));
const infoResponse = z.union([
  z.object({ items: data }),
  z.object({ result: z.object({ items: data }) }),
]);
const arrayResponse = z.object({ result: data });
const specsResponse = arrayResponse.extend({ last_id: z.string().max(1200).nullish() });
const descriptionResponse = z.object({
  result: z.object({
    id: z.unknown(),
    offer_id: z.string().nullish(),
    description: z.string().nullish(),
    name: z.string().nullish(),
  }),
});

const progress = z.number().int().min(0).max(10_000_000);
const cursorSchema = z
  .object({
    archived: z.boolean(),
    last: z
      .string()
      .max(1200)
      .regex(/^[!-~]*$/),
    seen: progress,
    active: progress,
  })
  .strict();

type Cursor = z.infer<typeof cursorSchema>;

function readCursor(raw?: string): Cursor {
  if (!raw) return { archived: false, last: '', seen: 0, active: 0 };
  try {
    if (/^[A-Za-z0-9_-]{1,2048}$/.test(raw)) {
      const cursor = cursorSchema.parse(JSON.parse(Buffer.from(raw, 'base64url').toString()));
      if ((cursor.archived || !cursor.active) && Boolean(cursor.seen) === Boolean(cursor.last))
        return cursor;
    }
  } catch {
    /* Do not echo untrusted cursors. */
  }
  throw new Error('Недействительный указатель страницы Ozon. Загрузите каталог заново.');
}

function encode(value: Cursor): string {
  const encoded = Buffer.from(JSON.stringify(cursorSchema.parse(value))).toString('base64url');
  if (encoded.length > 2048) throw new Error('Ozon вернул слишком длинный указатель страницы.');
  return encoded;
}

async function list(client: OzonClient, cursor: Cursor) {
  // ALL explicitly excludes archived offers. Each scope has its own last_id and total.
  const visibility = cursor.archived ? 'ARCHIVED' : 'ALL';
  const { result } = await client.post(
    paths.list,
    {
      filter: { visibility },
      last_id: cursor.last,
      limit,
    },
    listResponse,
    pageOptions,
  );
  const reported = result.total_items ?? result.total;
  const total = reported == null ? null : Number(reported);
  if (!result.items && total !== cursor.seen) throw new Error('Ozon не вернул список товаров.');
  const items = result.items ?? [];
  if (new Set(items.map((item) => id(item.product_id))).size !== items.length) {
    throw new Error('Ozon повторил идентификатор товара на странице. Повторите загрузку.');
  }
  const seen = cursor.seen + items.length;
  const last = result.last_id ?? '';
  if ((!items.length || !last) && total !== null && seen < total) {
    throw new Error('Ozon вернул неполный список товаров. Повторите загрузку.');
  }
  if (!last && items.length === limit && total == null) {
    throw new Error('Ozon не вернул указатель для продолжения выгрузки.');
  }
  let nextCursor: string | null = null;
  if (last && items.length && last === cursor.last)
    throw new Error('Ozon повторил указатель страницы. Повторите загрузку.');
  if (last && items.length && (items.length === limit || total == null || seen < total)) {
    nextCursor = encode({ ...cursor, last, seen });
  } else if (!cursor.archived) {
    nextCursor = encode({ archived: true, last: '', seen: 0, active: seen });
  }
  // Do not display the active-only count as the full catalog size.
  const count = nextCursor ? total : seen;
  const combined = cursor.archived && count != null ? cursor.active + count : null;
  return { visibility, items, nextCursor, total: combined };
}

type Labels = Map<string, string>;

// Only the public RU taxonomy crosses requests. No seller content or IDs are cached.
const taxonomy = new Map<string, { until: number; labels: Labels }>();

async function labels(client: OzonClient, key: string): Promise<Labels> {
  const cached = taxonomy.get(key);
  if (cached && cached.until > Date.now()) return cached.labels;
  const tree = key === 'tree';
  const [description_category_id, type_id] = key.split(':').map(Number);
  const body = tree ? { language: 'RU' } : { language: 'RU', description_category_id, type_id };
  const { result } = await client.post(
    tree ? paths.tree : paths.dictionary,
    body,
    arrayResponse,
    optionalOptions,
  );
  const map: Labels = new Map();
  function add(nodes: OzonRow[], parent = '', depth = 0) {
    for (const node of nodes) {
      const category = id(node.description_category_id) || parent;
      const type = id(node.type_id);
      if (category && text(node.category_name)) map.set(category, text(node.category_name));
      if (category && type && text(node.type_name))
        map.set(category + ':' + type, text(node.type_name));
      if (depth < 10 && node.children) add(rows(node.children), category, depth + 1);
    }
  }
  if (tree) add(result);
  else {
    for (const field of result) {
      if (id(field.id) && text(field.name)) map.set(id(field.id), text(field.name));
    }
  }
  if (map.size) {
    if (taxonomy.size >= 128) taxonomy.delete(taxonomy.keys().next().value!);
    taxonomy.set(key, { labels: map, until: Date.now() + 3_600_000 });
  }
  return map;
}

async function forGroups<T>(items: T[], run: (item: T) => Promise<void>) {
  // Preserve the API client's per-account rate limit while bounding in-flight requests.
  for (let i = 0; i < items.length; i += 5) await Promise.all(items.slice(i, i + 5).map(run));
}

async function details(
  client: OzonClient,
  requested: Map<string, string>,
  visibility: string,
  warnings: string[],
) {
  const product_id = [...requested.keys()];
  const info = new Map<string, OzonRow>();
  const specs = new Map<string, OzonRow>();
  function merge(into: Map<string, OzonRow>, items: OzonRow[]) {
    for (const item of items) {
      const key = id(item.id);
      const expected = requested.get(key);
      if (
        expected === undefined ||
        (expected && text(item.offer_id) && text(item.offer_id) !== expected)
      )
        continue;
      into.set(key, item);
    }
  }
  async function loadInfo() {
    const response = await client.post(paths.info, { product_id }, infoResponse, pageOptions);
    merge(info, 'items' in response ? response.items : response.result.items);
  }
  async function loadSpecs() {
    let last_id = '';
    while (specs.size < requested.size) {
      const before = specs.size;
      const result = await client.post(
        paths.specs,
        {
          filter: { product_id, visibility },
          limit,
          last_id,
        },
        specsResponse,
        pageOptions,
      );
      merge(specs, result.result);
      if (!result.last_id || result.last_id === last_id || specs.size === before) break;
      last_id = result.last_id;
    }
  }
  const [cards, attributes] = await Promise.allSettled([loadInfo(), loadSpecs()]);
  if (cards.status === 'rejected' && attributes.status === 'rejected' && !specs.size) {
    throw new Error(
      'Не удалось загрузить карточки и характеристики Ozon. Проверьте доступ к товарам.',
    );
  }
  if (info.size !== requested.size)
    warnings.push(
      'Часть карточек Ozon недоступна или изменилась. Проверьте товары с предупреждениями.',
    );
  if (specs.size !== requested.size)
    warnings.push('Не все характеристики Ozon доступны. Проверьте отмеченные товары.');
  return { info, specs };
}

async function missingDescriptions(client: OzonClient, products: SourceProduct[]) {
  // Most products have «Аннотация» in the bulk attributes response.
  let unavailable = false;
  await forGroups(
    products.filter((p) => !p.description),
    async (product) => {
      const canUseId = Number.isSafeInteger(Number(product.id));
      if (!unavailable && (canUseId || product.offerId)) {
        try {
          const { result } = await client.post(
            paths.description,
            canUseId ? { product_id: Number(product.id) } : { offer_id: product.offerId },
            descriptionResponse,
            optionalOptions,
          );
          if (
            (result.id == null || id(result.id) === product.id) &&
            (!product.offerId ||
              !text(result.offer_id) ||
              text(result.offer_id) === product.offerId)
          ) {
            product.description = description(result.description, product.warnings);
            if (!product.name) product.name = text(result.name);
            if (product.description) return;
          }
        } catch (e) {
          // A missing permission or an unavailable endpoint should not trigger 50 attempts.
          if (!(e instanceof OzonApiError) || ![400, 404].includes(e.status)) unavailable = true;
        }
      }
      product.warnings.push('У Ozon нет доступного описания товара.');
    },
  );
}

export async function readOzonPage(
  client: OzonClient,
  cursor?: string,
): Promise<{
  products: SourceProduct[];
  nextCursor: string | null;
  total: number | null;
  warnings: string[];
}> {
  const phase = readCursor(cursor);
  const { visibility, items, total, nextCursor } = await list(client, phase);
  const warnings: string[] = [];
  if (!items.length) return { products: [], nextCursor, total, warnings };
  const requested = new Map(items.map((item) => [id(item.product_id), text(item.offer_id)]));
  const { info, specs } = await details(client, requested, visibility, warnings);
  const categories = [...requested.keys()].map((key) =>
    categoryIds(info.get(key) ?? {}, specs.get(key) ?? {}),
  );
  const keys = new Set(categories.map((c) => c.key).filter(Boolean));
  const dictionaries = new Map<string, Labels>();
  if (categories.some((c) => c.categoryId)) {
    let unavailable = false;
    await forGroups(['tree', ...keys], async (key) => {
      if (unavailable) return;
      try {
        dictionaries.set(key, await labels(client, key));
      } catch (e) {
        /* Unknown fields remain visible with their Ozon IDs. */
        if (key !== 'tree' && e instanceof OzonApiError && [401, 403, 429].includes(e.status))
          unavailable = true;
      }
    });
    if (dictionaries.size < keys.size + 1)
      warnings.push(
        'Часть справочников Ozon недоступна. Проверьте названия характеристик и категории.',
      );
  }
  const tree = dictionaries.get('tree') ?? new Map<string, string>();
  const products = items.map((item) => {
    const key = id(item.product_id);
    const detail = info.get(key);
    const attributes = specs.get(key);
    const dictionary = dictionaries.get(categoryIds(detail ?? {}, attributes ?? {}).key);
    return sourceProduct(item, detail, attributes, tree, dictionary ?? new Map(), phase.archived);
  });
  await missingDescriptions(client, products);
  for (const product of products) {
    if (!product.name) product.warnings.push('Укажите название товара для WB.');
    if (!product.offerId) product.warnings.push('В карточке Ozon нет артикула продавца.');
    if (!product.photos.length) product.warnings.push('Нет доступных фотографий Ozon.');
    if (!product.barcodes.length)
      product.warnings.push('Нет штрихкода Ozon. Проверьте баркод для WB.');
  }
  return { products, nextCursor, total, warnings };
}
