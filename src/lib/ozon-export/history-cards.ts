// PURPOSE: Compare complete seller snapshots by product identity, independent of file names or media deduplication.
import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { z } from 'zod';
import { ExportIssue } from './types';
import type { CardDetail, CardHeader, VersionDetail, VersionFilter, VersionPage, VersionRow } from './history-types';
import { directory, ensureArchive, jsonEntry, type Entry } from './history-zip';
import type { ExportJob } from './types';

const mib = 1024 ** 2;
const id = z.string().regex(/^[1-9]\d{0,31}$/);
const words = z.array(z.string()).max(4096);
const gallery = z.array(z.object({ file: z.string().nullable(), status: z.string() })).max(2048);
const schema = z.object({
  productId: id, offerId: z.string(), skus: words, name: z.string(), archived: z.boolean(),
  description: z.string(), barcodes: words, discounted: z.boolean().optional(), groupId: z.string().nullish(),
  price: z.string().nullish(), currency: z.string().nullish(), oldPrice: z.string().nullish(),
  categoryId: z.string().nullish(), typeId: z.string().nullish(), categoryPath: words,
  attributes: z.array(z.object({
    id: z.string(), name: z.string(), source: z.string(), group: z.number().optional(), complexId: z.string().optional(),
    values: words, dictionaryValueIds: z.array(z.string().nullable()).optional(),
  })).max(4096),
  defaultAttributeIds: words.optional(), dimensions: z.record(z.string(), z.string().nullable()).optional(),
  photos: gallery, videos: gallery,
});
// Server-only projection of site/products.json. Do not export original vendor envelopes or media URLs.
export type Product = z.infer<typeof schema>;
type Card = {
  product: Product; header: CardHeader; detail: CardDetail; original?: Entry; stamps: Record<string, string>; search: string;
};
export type Catalogue = {
  cards: Map<string, Card>; media: Entry[]; weight: number;
};

function fingerprint(input: unknown) {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}
function createCard(p: Product, zip: Map<string, Entry>, out: Catalogue, base: string): Card {
  const { productId, offerId, skus, name, archived, attributes, description, barcodes, categoryPath } = p;
  const warnings: string[] = [];
  const files = (kind: 'photos' | 'videos') => {
    const entries = new Map<string, string>();
    let unavailable = 0;
    for (const { file, status } of p[kind]) {
      if (!file || status !== 'saved') { unavailable++; continue; }
      const entry = zip.get('site/' + file);
      const match = /^media\/products\/[1-9]\d*\/(photos|videos)-[1-9]\d*\.(jpg|png|webp|gif|bmp|avif|mp4)$/.exec(file);
      ensureArchive(entry && match?.[1] === kind && (kind === 'videos') === (match[2] === 'mp4') &&
        entry.method === 0 && entry.size > 0);
      // Earlier exports kept multiple identical files for different CDN URLs of the same picture.
      const key = entry.crc + ':' + entry.size;
      if (!entries.has(key)) entries.set(key, base + '&media=' + (out.media.push(entry) - 1));
    }
    if (unavailable) warnings.push((kind === 'photos' ? 'Недоступно фото' : 'Недоступно видео') + ' · ' + unavailable);
    return { content: [[...entries.keys()], unavailable], urls: [...entries.values()] };
  };
  const photos = files('photos'), videos = files('videos');
  const header: CardHeader = {
    productId, offerId, skus, name, archived, photoCount: photos.urls.length, videoCount: videos.urls.length,
    price: p.price ?? null, currency: p.currency ?? null, cover: photos.urls[0] ?? null,
  };
  const fields = {
    Название: name, Артикул: offerId, SKU: [...skus].sort(), Описание: description, Фото: photos.content, Видео: videos.content,
    Характеристики: [attributes.map(a => JSON.stringify(a)).sort(), [...(p.defaultAttributeIds ?? [])].sort()],
    Цена: [p.price, p.oldPrice, p.currency], Категория: [p.categoryId, p.typeId, categoryPath],
    Габариты: p.dimensions ?? null, 'Штрихкоды': [...barcodes].sort(), 'Группа': p.groupId ?? null,
    'Статус': [archived, !!p.discounted],
  };
  return {
    product: p, header, search: [productId, offerId, name, ...skus].join('\n').toLocaleLowerCase('ru'),
    original: zip.get('private/products/' + productId + '.json'),
    detail: {
      ...header, description, photos: photos.urls, videos: videos.urls, warnings, barcodes, categoryPath, oldPrice: p.oldPrice ?? null,
      attributes: attributes.map(a => ({ name: a.name || 'ID ' + a.id, values: a.values })),
    },
    stamps: Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, fingerprint(value)])),
  };
}

export async function readCatalogue(file: FileHandle, job: ExportJob, ozonId: string): Promise<Catalogue> {
  const zip = await directory(file, job.bytes);
  const meta = z.object({
    schema: z.literal(1), products: words, includesProducts: z.literal(true), includesReviews: z.literal(false),
    startedAt: z.literal(job.startedAt), counts: z.object({ products: z.literal(job.counts.products) }),
    options: z.object({ scope: z.literal('products'), photos: z.literal(true), videos: z.literal(true), raw: z.literal(true) }),
  }).safeParse(await jsonEntry(file, zip.get('manifest.json'), mib));
  ensureArchive(meta.success && meta.data.products.length > 0);
  const tooLarge = () => new ExportIssue(
    'Для этой версии доступен только ZIP. Для просмотра и выгрузки по частям поддерживается до 25 000 карточек и 48 МБ данных о товарах.', 413,
  );
  if (job.counts.products > 25_000) throw tooLarge();
  const out: Catalogue = { media: [], cards: new Map(), weight: 0 };
  const base = '/api/ozon-export/history?' + new URLSearchParams({ ozonId, id: job.id });
  for (const [i, part] of meta.data.products.entries()) {
    ensureArchive(part === (i ? 'products-' + (i + 1) + '.json' : 'products.json'));
    const entry = zip.get('site/' + part);
    ensureArchive(entry);
    out.weight += entry.size;
    if (entry.size > 16 * mib || out.weight > 48 * mib) throw tooLarge();
    const items = z.array(schema).max(250).safeParse(await jsonEntry(file, entry, 16 * mib));
    ensureArchive(items.success);
    for (const row of items.data) {
      ensureArchive(!out.cards.has(row.productId) && out.cards.size < 25_000);
      out.cards.set(row.productId, createCard(row, zip, out, base));
    }
  }
  ensureArchive(out.cards.size === job.counts.products);
  return out;
}

function changes(current?: Card, before?: Card) {
  if (!current || !before) return [];
  return Object.keys(current.stamps).filter(key => current.stamps[key] !== before.stamps[key]);
}

export function compareCards(current: Catalogue, before: Catalogue | null,
  args: { page: number; filter: VersionFilter; q: string }, previousId: string | null): VersionPage {
  const q = args.q.trim().toLocaleLowerCase('ru');
  const counts = { all: 0, added: 0, removed: 0, changed: 0, unchanged: 0 };
  const matches: VersionRow[] = [];
  const keys = new Set([...current.cards.keys(), ...(before?.cards.keys() ?? [])]);
  for (const key of keys) {
    const a = current.cards.get(key), b = before?.cards.get(key);
    if (q && !a?.search.includes(q) && !b?.search.includes(q)) continue;
    const fields = changes(a, b);
    const change = !before ? 'initial' : !a ? 'removed' : !b ? 'added' : fields.length ? 'changed' : 'unchanged';
    counts.all++;
    if (change !== 'initial') counts[change]++;
    if (args.filter === 'all' || change === args.filter) matches.push({ ...(a ?? b)!.header, change, fields });
  }
  const order = { changed: 0, added: 1, removed: 2, unchanged: 3, initial: 4 };
  matches.sort((a, b) => order[a.change] - order[b.change] || +a.archived - +b.archived ||
    a.name.localeCompare(b.name, 'ru') || a.productId.localeCompare(b.productId));
  const pages = Math.max(1, Math.ceil(matches.length / 24));
  const page = Math.min(pages, args.page);
  return { previousId, page, pages, found: matches.length, counts, rows: matches.slice((page - 1) * 24, page * 24) };
}

export type OpenCard = { catalogue: Catalogue; file: FileHandle };
export async function showCard(current: OpenCard, previous: OpenCard | null, productId: string): Promise<VersionDetail> {
  const a = current.catalogue.cards.get(productId), b = previous?.catalogue.cards.get(productId);
  const detail = async (card: Card | undefined, source: OpenCard | null) => {
    if (!card || !source) return null;
    if (!card.original) return card.detail;
    // The private object never leaves the server. Only local, exporter-generated warnings are projected.
    const data = z.object({ productId: z.literal(productId), warnings: z.array(z.string()).max(500) })
      .safeParse(await jsonEntry(source.file, card.original, 64 * mib));
    ensureArchive(data.success);
    return { ...card.detail, warnings: [...new Set([...card.detail.warnings, ...data.data.warnings])] };
  };
  const selected = await detail(a, current);
  try {
    return { current: selected, previous: await detail(b, previous), fields: changes(a, b) };
  } catch (error) {
    if (!selected || !(error instanceof ExportIssue) || error.status !== 422) throw error;
    return { current: selected, previous: null, fields: [],
      comparisonWarning: 'Предыдущая карточка повреждена. Показана выбранная версия.' };
  }
}
