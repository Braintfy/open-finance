// PURPOSE: Validate small, same-origin saved catalog requests and select products from one owned version.
import { z } from 'zod';
import { catalogConflicts } from './catalog-fields';
import { bounded, guardRequest } from './request';
import { ExportIssue } from './types';
import type { Scope } from './cache';
import type { CardReader } from './history';

const maxProducts = 2000;
const productId = z.string().regex(/^[1-9]\d{0,31}$/);
const shared = {
  ozonId: z.string().uuid(), id: z.string().uuid(), format: z.enum(['wb', 'yandex', 'xlsx']),
};
const schema = z.discriminatedUnion('selection', [
  z.object({ ...shared, selection: z.literal('active') }).strict(),
  z.object({ ...shared, selection: z.literal('all') }).strict(),
  z.object({ ...shared, selection: z.literal('selected'), productIds: z.array(productId).min(1).max(maxProducts) }).strict(),
]);
type Selection = z.infer<typeof schema>;
const invalid = () => new ExportIssue('Проверьте версию и выбор карточек для экспорта.');

export async function catalogRequest(req: Request): Promise<Selection> {
  guardRequest(req);
  if (new URL(req.url).search || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers.get('content-type') ?? ''))
    throw invalid();
  const body = await bounded(req, 80 * 1024, () => new ExportIssue('Выберите до 2 000 карточек для одного файла.', 413));
  let input: unknown;
  try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)); } catch { throw invalid(); }
  const result = schema.safeParse(input);
  if (!result.success) throw invalid();
  const parsed = result.data;
  if (parsed.selection === 'selected' && new Set(parsed.productIds).size !== parsed.productIds.length) throw invalid();
  return parsed;
}

export async function selectCatalog(reader: Pick<CardReader, 'catalogue'>, scope: Scope, input: Selection) {
  if (input.ozonId !== scope.ozonId) throw invalid();
  const { data, capturedAt } = await reader.catalogue(scope, input.id);
  const selected = input.selection === 'selected' ? new Set(input.productIds) : null;
  const products = [];
  for (const { product } of data.cards.values()) {
    if (selected && !selected.has(product.productId)) continue;
    if (input.selection === 'active' && product.archived) continue;
    if (products.length >= maxProducts)
      throw new ExportIssue('В файле может быть до 2 000 карточек. Выберите часть товаров.', 413);
    products.push(product);
  }
  if (selected && products.length !== selected.size)
    throw new ExportIssue('Часть карточек отсутствует в выбранной версии. Проверьте выбор.', 409);
  if (!products.length) throw new ExportIssue('В выбранной версии нет подходящих карточек.', 422);
  const conflicts = catalogConflicts(Array.from(data.cards.values(), ({ product }) => product));
  return { products, capturedAt, conflicts };
}
