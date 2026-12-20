// PURPOSE: Parse monthly Ozon seller review CSVs offline. Raw cells belong only in the private archive.
import { maxCsvBytes, maxCsvFiles } from './types';
import { createHash } from 'node:crypto';
import Papa from 'papaparse';
import { allowedPhotoUrl, allowedVideoUrl } from './media';
import type { ExportReview } from './reviews';

export type ImportedReview = ExportReview & {
  offerId: string;
  likes: number | null;
  dislikes: number | null;
  advantages: string;
  disadvantages: string;
};

export class ReviewCsvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewCsvError';
  }
}

// The seller help documents monthly exports but does not guarantee a fixed schema.
// https://docs.ozon.ru/global/work-with-customers/working-with-reviews/customer-reviews/
const aliases = {
  id: 'ID отзыва|ID отзыва Ozon|Идентификатор отзыва|Код отзыва|Номер отзыва|№ отзыва|UUID отзыва|Review ID|Review UUID|ID|UUID',
  sku: 'SKU|SKU ID|Ozon SKU|Ozon SKU ID|Ozon ID|SKU товара|SKU Ozon|SKU ID товара|Артикул Ozon|Артикул Озон|Product SKU|Ozon SKU товара',
  offerId:
    'Артикул|Артикул товара|Артикул продавца|Артикул продавца (Offer ID)|Ваш артикул|Код товара продавца|Offer ID|Seller SKU|Seller article|Article',
  rating:
    'Оценка|Оценка товара|Оценка отзыва|Оценка покупателя|Рейтинг|Звёзды|Rating|Review rating|Stars|Score',
  text: 'Текст отзыва|Отзыв|Отзыв покупателя|Комментарий|Текст|Текст комментария|Review text|Text|Review|Comment',
  advantages: 'Достоинства|Плюсы|Преимущества|Advantages|Pros',
  disadvantages: 'Недостатки|Минусы|Disadvantages|Cons',
  publishedAt:
    'Дата отзыва|Дата публикации|Дата публикации отзыва|Дата и время отзыва|Дата и время публикации|Дата и время создания отзыва|Дата создания отзыва|Дата создания|Дата и время|Дата|Published at|Created at|Review date|Date',
  likes: 'Лайки|Количество лайков|Нравится|Полезно|Likes|Likes count|Likes amount|Upvotes',
  dislikes:
    'Дизлайки|Количество дизлайков|Не нравится|Бесполезно|Dislikes|Dislikes count|Dislikes amount|Downvotes',
  photos:
    'Фото|Фото отзыва|Фотографии|Фотография|Фотографии отзыва|Фотографии к отзыву|Фото к отзыву|Фото покупателя|Ссылки на фото|Ссылка на фото|Ссылки на фото отзыва|Ссылка на фото отзыва|Ссылка на фотографию отзыва|Ссылки на фотографии отзыва|Ссылки на фотографии|Ссылки на изображения|URL фото|Фото URL|Photo|Photos|Photo URL|Photo URLs|Images|Image URLs',
  videos:
    'Видео|Видео отзыва|Видео к отзыву|Ссылки на видео отзыва|Ссылка на видео отзыва|Ссылки на видео|Ссылка на видео|URL видео|Видео URL|Videos|Video|Video URL|Video URLs',
  media: 'Вложения|Медиа|Медиафайлы|Фото и видео|Фото видео|Media|Attachments|Media URLs',
  photosCount:
    'Количество фото|Количество фотографий|Фото шт|Photos count|Photos amount|Photo count',
  videosCount: 'Количество видео|Видео шт|Videos count|Videos amount|Video count',
  replies:
    'Ответ|Ответы|Текст ответа|Текст ответа продавца|Ответ продавца|Ответ магазина|Комментарий продавца|Seller reply|Reply|Replies|Reply text|Seller response|Answer',
  replyStatus:
    'Статус ответа|Статус ответа продавца|Ответ опубликован|Reply status|Reply published|Is reply published',
  replyDate: 'Дата ответа|Дата ответа продавца|Reply date|Reply published at',
  status: 'Статус|Статус отзыва|Status|Review status',
  orderStatus:
    'Статус заказа|Статус получения|Статус получения товара|Статус получения заказа|Order status',
  isRatingParticipant:
    'Участвует в рейтинге|Учитывается в рейтинге|Влияет на рейтинг|Is rating participant',
};
type Field = keyof typeof aliases;
const normalize = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replaceAll('ё', 'е')
    .replace(/[^a-zа-я0-9]/g, '');
const headers = new Map<string, Field>();
for (const field of Object.keys(aliases) as Field[]) {
  for (const name of aliases[field].split('|')) headers.set(normalize(name), field);
}

function fieldOf(header: string) {
  const key = normalize(header).replace(/(?:мск|msk|utc)$/, '');
  const numbered = headers.get(key.replace(/(?:no)?\d+$/, ''));
  return (
    headers.get(key) ?? (numbered === 'photos' || numbered === 'videos' ? numbered : undefined)
  );
}

const invalid =
  'Проверьте CSV. Нужен исходный отчёт Ozon об отзывах с заголовками и строками одинаковой длины.';
const limit = 'В CSV слишком много данных. Разделите выгрузку на несколько частей.';
const missingId =
  'В CSV есть отзывы без ID. Им присвоены локальные номера, повторяющиеся строки сохранены.';
const collision = 'В CSV совпали данные отзывов без ID. Проверьте возможные повторы.';
const changed = 'У одного ID отзыва разные данные. Проверьте версии в исходных отчётах.';
const noProduct = 'Нет SKU и артикула продавца. Отзыв сохранён без привязки к товару.';
const noMedia = 'Часть медиа отзыва недоступна. Проверьте прямые ссылки в CSV.';
const privateReply = 'В CSV не подтверждена публикация ответа. Он исключён из черновика.';

function decode(bytes: Uint8Array) {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
      throw new ReviewCsvError(invalid);
    text = new TextDecoder('windows-1251', { fatal: true }).decode(bytes);
  }
  if (text.includes('\0') || text.includes('\ufffd')) throw new ReviewCsvError(invalid);
  return text.replace(/^(?:[ \t]*\r?\n)+/, '');
}

function unbox(value: string) {
  // Excel exports long numbers as ="000123". Never evaluate spreadsheet expressions.
  const s = value.trim();
  return s.match(/^="([^"]*)"$/)?.[1] ?? s.replace(/^'(?=\d+$)/, '');
}

function identifier(value: string) {
  const key = unbox(value).trim();
  return /^(?:-|—|–|n\/a|null)$/i.test(key) ? '' : key;
}

function numberOf(value: string) {
  const clean = unbox(value)
    .replace(/[ \u00a0]/g, '')
    .replace(/[,.]0+$/, '');
  return /^\d+$/.test(clean) && Number.isSafeInteger(Number(clean)) ? Number(clean) : null;
}

function bool(value: string) {
  if (/^(?:1|да|yes|true)$/i.test(value)) return true;
  if (/^(?:0|нет|no|false)$/i.test(value)) return false;
  return null;
}

function media(fields: Map<Field, string[]>, warnings: Set<string>) {
  const photos = new Set<string>();
  const videos = new Set<string>();
  for (const key of ['photos', 'videos', 'media'] as const) {
    for (const cell of fields.get(key) ?? []) {
      if (/^(?:0|нет|no|false|-|—|\[\])$/i.test(cell)) continue;
      const links = cell.replaceAll('\\/', '/').match(/https?:\/\/[^\s,;|"'<>()[\]{}]+/gi);
      if (!links) warnings.add(noMedia);
      for (const link of links ?? []) {
        if (allowedPhotoUrl(link)) photos.add(link);
        else if (allowedVideoUrl(link)) videos.add(link);
        else warnings.add(noMedia);
        if (photos.size + videos.size > 100) throw new ReviewCsvError(limit);
      }
    }
  }
  for (const [key, count] of [
    ['photosCount', photos.size],
    ['videosCount', videos.size],
  ] as const) {
    const cell = fields.get(key)?.[0];
    if (cell && numberOf(cell) !== count) warnings.add(noMedia);
  }
  return { photos: [...photos], videos: [...videos] };
}

function convert(names: string[], keys: (Field | undefined)[], cells: string[]): ImportedReview {
  const fields = new Map<Field, string[]>();
  const warnings = new Set<string>();
  keys.forEach((key, i) => {
    const value = cells[i].trim();
    if (!value) return;
    if (!key) {
      if (
        /(?:фото|видео|изображен|медиа|вложени|photo|video|image|media|attachment)/i.test(names[i])
      )
        warnings.add('Неизвестный столбец с медиа. Проверьте названия и ссылки в CSV.');
      return;
    }
    const values = fields.get(key) ?? [];
    values.push(value);
    fields.set(key, values);
  });
  const get = (field: Field) => fields.get(field)?.[0] ?? '';
  for (const key of ['sku', 'offerId', 'id', 'rating', 'orderStatus', 'status'] as const) {
    const values = fields.get(key);
    if (values && new Set(values.map(unbox)).size > 1) throw new ReviewCsvError(invalid);
  }
  // A repeated missing-value marker must never turn distinct reviews into one ID.
  const id = identifier(get('id'));
  const sku = identifier(get('sku'));
  const offerId = identifier(get('offerId'));
  if ([id, sku, offerId].some((s) => /[\r\n]/.test(s) || s.length > 256))
    throw new ReviewCsvError(invalid);
  if ([id, sku].some((s) => /^\d+(?:[.,]\d+)?e[+-]?\d+$/i.test(s))) {
    throw new ReviewCsvError(
      'В CSV утрачена точность ID или SKU. Загрузите исходный файл Ozon без пересохранения в Excel.',
    );
  }
  if (!id && !sku && !offerId)
    throw new ReviewCsvError('Укажите ID отзыва, SKU или артикул для каждой строки CSV.');
  if (!sku && !offerId) warnings.add(noProduct);
  if (!id) warnings.add(missingId);
  const rating = numberOf(get('rating'));
  if (get('rating') && !/^(?:-|—)$/.test(get('rating')) && (!rating || rating > 5))
    throw new ReviewCsvError(
      'Проверьте оценки в CSV. Ожидаются целые числа от 1 до 5 или пустое поле.',
    );
  const files = media(fields, warnings);
  if (
    !rating &&
    !get('text') &&
    !get('advantages') &&
    !get('disadvantages') &&
    !files.photos.length &&
    !files.videos.length &&
    !numberOf(get('photosCount')) &&
    !numberOf(get('videosCount'))
  )
    throw new ReviewCsvError('В строке CSV нет оценки, текста или медиа отзыва.');
  const replies = fields.get('replies') ?? [];
  // A single approval flag must not implicitly authorize multiple reply columns.
  const published =
    keys.filter((k) => k === 'replies').length === 1 &&
    keys.filter((k) => k === 'replyStatus').length === 1 &&
    (bool(get('replyStatus')) === true ||
      /^(?:опубликован[оа]?|published)$/i.test(get('replyStatus')));
  if (replies.length && !published) warnings.add(privateReply);
  return {
    id,
    sku,
    offerId,
    rating: rating || null,
    text: (fields.get('text') ?? []).join('\n'),
    publishedAt: get('publishedAt'),
    advantages: get('advantages'),
    disadvantages: get('disadvantages'),
    likes: numberOf(get('likes')),
    dislikes: numberOf(get('dislikes')),
    status: get('status'),
    orderStatus: get('orderStatus'),
    isRatingParticipant: bool(get('isRatingParticipant')),
    ...files,
    replies: published
      ? replies.map((text) => ({
          id: '',
          parentId: '',
          text,
          publishedAt: get('replyDate'),
          isOwner: true,
          isOfficial: false,
        }))
      : [],
    raw: Object.fromEntries(names.map((name, i) => [name, cells[i]])),
    warnings: [...warnings],
  };
}

function parseTable(
  bytes: Uint8Array,
  consume: (review: ImportedReview) => void,
  budget: { rows: number; cells: number },
) {
  const input = decode(bytes);
  const directive = input.match(/^sep=([;,\t])(?:\r\n?|\n)/i);
  const data = input.slice(directive?.[0].length ?? 0);
  const lineEnd = data.search(/[\r\n]/);
  if (lineEnd < 0 || lineEnd > 16384) throw new ReviewCsvError(invalid);
  // Reject delimiter floods before Papa allocates an array for a giant physical line.
  for (let start = 0; start < data.length; ) {
    const end = data.indexOf(data[lineEnd], start);
    if ((end < 0 ? data.length : end) - start > 256 * 1024) throw new ReviewCsvError(limit);
    if (end < 0) break;
    start = end + 1;
  }
  // Guess from the header alone. A review can contain many commas, URLs and quoted newlines.
  const delimiter =
    directive?.[1] ??
    Papa.parse<string[]>(data.slice(0, lineEnd), {
      delimitersToGuess: [';', ',', '\t'],
    }).meta.delimiter;
  const before = budget.rows;
  let names: string[] = [];
  let keys: (Field | undefined)[] = [];
  Papa.parse<string[]>(data, {
    delimiter,
    header: false,
    dynamicTyping: false,
    // Inspect quote errors before dropping empty lines, including a truncated final quote.
    skipEmptyLines: false,
    chunkSize: 256 * 1024,
    step({ data: cells, errors }) {
      if (errors.length) throw new ReviewCsvError(invalid);
      if (cells.length === 1 && !cells[0].trim()) return;
      if (cells.length > 128 || cells.some((s) => s.length > 65536))
        throw new ReviewCsvError(limit);
      if (!names.length) {
        names = cells.map((s) => s.trim());
        keys = names.map(fieldOf);
        // A report that only identifies the review cannot supply its content.
        const reviewData = keys.some(
          (key) =>
            key &&
            [
              'rating',
              'text',
              'advantages',
              'disadvantages',
              'photos',
              'videos',
              'media',
              'photosCount',
              'videosCount',
            ].includes(key),
        );
        if (
          names.some(
            (s) => !s || s.length > 256 || /^(?:__proto__|constructor|prototype)$/i.test(s),
          ) ||
          new Set(names).size !== names.length ||
          !keys.some((k) => k === 'sku' || k === 'offerId' || k === 'id') ||
          !reviewData ||
          new Set(keys.filter(Boolean)).size < 2
        ) {
          throw new ReviewCsvError(
            'В CSV не найдены столбцы отзывов Ozon. Нужны ID отзыва, SKU или артикул и данные отзыва.',
          );
        }
        return;
      }
      if (cells.length !== names.length || cells.every((s, i) => s.trim() === names[i]))
        throw new ReviewCsvError(invalid);
      budget.cells += cells.length;
      if (++budget.rows > 50000 || budget.cells > 1500000) throw new ReviewCsvError(limit);
      consume(convert(names, keys, cells));
    },
  });
  if (budget.rows === before) throw new ReviewCsvError('В CSV нет строк с отзывами.');
}

export function parseReviewFiles(files: Uint8Array[]) {
  if (!Array.isArray(files) || !files.length || files.length > maxCsvFiles)
    throw new ReviewCsvError('Выберите от 1 до 60 CSV-файлов с отзывами Ozon.');
  if (files.some((bytes) => !(bytes instanceof Uint8Array) || !bytes.length))
    throw new ReviewCsvError(invalid);
  if (files.reduce((sum, file) => sum + file.byteLength, 0) > maxCsvBytes)
    throw new ReviewCsvError(
      'Общий размер CSV превышает 22 МиБ. Разделите выгрузку на несколько частей.',
    );
  const rows: ImportedReview[] = [];
  const explicit = new Map<string, ImportedReview>();
  const variants = new Map<string, Set<string>>();
  const digest = (value: unknown) =>
    createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const warnings = new Set<string>();
  const budget = { rows: 0, cells: 0 };
  let duplicates = 0;
  function consume(row: ImportedReview) {
    const previous = explicit.get(row.id);
    if (previous) {
      duplicates++;
      let seen = variants.get(row.id);
      if (!seen) {
        seen = new Set([digest(previous.raw)]);
        variants.set(row.id, seen);
      }
      const fingerprint = digest(row.raw);
      if (!seen.has(fingerprint)) {
        if (seen.size === 1) {
          previous.warnings.push(changed);
          previous.conflict = true;
          previous.replies = [];
          previous.raw = { first: previous.raw, alternatives: [] };
        }
        seen.add(fingerprint);
        (previous.raw.alternatives as unknown[]).push(row.raw);
        // Preserve every disputed asset in the private copy, with a bounded per-ID union.
        for (const field of ['photos', 'videos'] as const) {
          previous[field] = [...new Set([...previous[field], ...row[field]])];
          if (previous[field].length > 500) throw new ReviewCsvError(limit);
        }
        for (const message of row.warnings) {
          if (!previous.warnings.includes(message)) previous.warnings.push(message);
          warnings.add(message);
        }
        warnings.add(changed);
      }
      return;
    }
    if (row.id) explicit.set(row.id, row);
    for (const warning of row.warnings) warnings.add(warning);
    rows.push(row);
  }
  for (const [index, bytes] of files.entries()) {
    try {
      parseTable(bytes, consume, budget);
    } catch (error) {
      // Parser errors can include arbitrary cell content. Never return those to the caller.
      const reason = error instanceof ReviewCsvError ? error.message : invalid;
      throw new ReviewCsvError('Файл №' + (index + 1) + '. ' + reason);
    }
  }
  // Generate IDs after all explicit IDs are known. Matching text is never a deduplication key.
  const occurrences = new Map<string, number>();
  for (const row of rows) {
    if (row.id) continue;
    const key = digest([
      row.sku,
      row.offerId,
      row.publishedAt,
      row.rating,
      row.text,
      row.advantages,
      row.disadvantages,
      row.photos,
      row.videos,
    ]).slice(0, 24);
    let index = occurrences.get(key) ?? 0;
    do {
      row.id = 'csv-' + key + '-' + ++index;
    } while (explicit.has(row.id));
    if (index > 1) {
      row.warnings.push(collision);
      warnings.add(collision);
    }
    occurrences.set(key, index);
  }
  return { rows, duplicates, warnings: [...warnings] };
}
