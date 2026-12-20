// PURPOSE: Stream all Ozon reviews and ratings by SKU, preserving media, statuses and public replies.
import type { OzonClient } from '../marketplaces/ozon/client';
import { id as skuOf, text } from '../product-transfer/ozon-fields';
import {
  asRow,
  checkAbort,
  countOf,
  dateOf,
  read,
  reviewId,
  ReviewExtras,
  ReviewReadError,
  type Row,
} from './review-api';
import { publicReplies, type ReviewReply } from './review-comments';

export { reviewCount, ReviewAccessError, ReviewReadError } from './review-api';
export type { ReviewReply } from './review-comments';

export type ExportReview = {
  conflict?: boolean;
  id: string;
  sku: string;
  rating: number | null;
  text: string;
  publishedAt: string;
  orderStatus: string;
  status: string;
  isRatingParticipant: boolean | null;
  photos: string[];
  videos: string[];
  replies: ReviewReply[];
  raw: Record<string, unknown>;
  warnings: string[];
};

const pageLimit = 100;
const maxPages = 10_000;

function ratingOf(value: unknown): number | null {
  const n = countOf(value);
  return n && n <= 5 ? n : null;
}

function mediaUrls(items: unknown): string[] {
  const urls = new Set<string>();
  if (Array.isArray(items)) {
    for (const item of items) {
      const url = text(asRow(item)?.url ?? item);
      if (!/^https:\/\/[^\s\\]+$/i.test(url) || !URL.canParse(url)) continue;
      const parsed = new URL(url);
      // Preserve original paths and queries in the archive. Downloads have
      // their own, stricter CDN checks. A video preview is not the original.
      if (!parsed.username && !parsed.password) urls.add(url);
    }
  }
  return [...urls];
}

function media(key: 'photos' | 'videos', row: Row, info: Row | undefined, warnings: Set<string>) {
  // A later gallery is a replacement, including an explicit empty gallery. Do not
  // download deleted media from the older list response. Keep both snapshots in raw.
  const previous = mediaUrls(row[key]);
  const initial = countOf(row[key + '_amount']);
  const detailed = countOf(info?.[key + '_amount']);
  const expected = detailed ?? initial;
  const replaced = info && Object.hasOwn(info, key);
  const countChanged = detailed !== null && initial !== null && detailed !== initial;
  const items = replaced ? info[key] : row[key];
  const urls =
    detailed === 0
      ? []
      : replaced
        ? mediaUrls(items)
        : countChanged || (detailed !== null && previous.length !== detailed)
          ? []
          : previous;
  if (
    countChanged ||
    (previous.length &&
      (previous.length !== urls.length || previous.some((url, i) => url !== urls[i])))
  ) {
    warnings.add(
      key === 'photos'
        ? 'Состав фотографий отзыва изменился. Предыдущие фотографии исключены из черновика.'
        : 'Состав видео отзыва изменился. Предыдущие видео исключены из черновика.',
    );
  }
  if (
    (expected === null && !Array.isArray(items)) ||
    (expected !== null && urls.length !== expected) ||
    (replaced && !Array.isArray(items)) ||
    (Array.isArray(items) && items.length > urls.length)
  ) {
    warnings.add(
      key === 'photos'
        ? 'Проверьте фотографии отзыва. Количество или ссылки не подтверждены Ozon.'
        : 'Проверьте видео отзыва. Количество или ссылки не подтверждены Ozon.',
    );
  }
  return urls;
}

// https://docs.ozon.ru/api/seller/#operation/ReviewInfoV2
// Even a textless rating can have detail-only metadata such as like counts.
async function details(source: ReviewExtras, id: string, row: Row, warnings: Set<string>) {
  const info = await source.optional('info', { review_id: id }, warnings);
  if (!info) return;
  const sku = skuOf(row.sku);
  if (reviewId(info.id) !== id || (sku && info.sku != null && skuOf(info.sku) !== sku)) {
    warnings.add(
      'Идентификатор отзыва или SKU в подробном ответе Ozon не совпадает. Данные не объединены.',
    );
    return;
  }
  return info;
}

// Inline comments have no publication guarantee. The dedicated endpoint is
// the only source of replies in both the raw archive and the public projection.
function withoutComments(row: Row) {
  const copy = { ...row };
  delete copy.comments;
  delete copy.replies;
  return copy;
}

async function enrich(source: ReviewExtras, id: string, row: Row): Promise<ExportReview> {
  const warnings = new Set<string>();
  const info = await details(source, id, row, warnings);
  const sku = skuOf(row.sku) || skuOf(info?.sku);
  // Missing fields may fall back to the list. A deliberate edit or removal must supersede it.
  const current = (key: string) => (info && Object.hasOwn(info, key) ? info[key] : row[key]);
  if (
    info &&
    ['text', 'advantages', 'disadvantages'].some(
      (key) => Object.hasOwn(info, key) && typeof row[key] === 'string' && row[key] !== info[key],
    )
  ) {
    warnings.add('Текст отзыва изменился. Для черновика использованы более поздние данные Ozon.');
  }
  const rating = ratingOf(current('rating'));
  if (
    info &&
    Object.hasOwn(info, 'rating') &&
    ratingOf(row.rating) &&
    ratingOf(row.rating) !== rating
  )
    warnings.add('Оценка отзыва изменилась. Предыдущая оценка исключена из черновика.');
  const publishedAt = dateOf(info?.published_at) || dateOf(row.published_at);
  const body = current('text');
  const participant =
    typeof info?.is_rating_participant === 'boolean'
      ? info.is_rating_participant
      : row.is_rating_participant;
  const status = text(info?.status) || text(row.status);
  const orderStatus = text(info?.order_status) || text(row.order_status);
  if (!sku) warnings.add('Нет точного SKU для связи отзыва с товаром.');
  if (!rating) warnings.add('Ozon не вернул корректную оценку.');
  if (!publishedAt) warnings.add('Ozon не вернул дату публикации отзыва.');
  if (typeof body !== 'string') warnings.add('В ответе Ozon отсутствует поле текста отзыва.');
  if (!status || !orderStatus || typeof participant !== 'boolean')
    warnings.add('Ozon не вернул все статусы отзыва, заказа или участия в рейтинге.');
  const photos = media('photos', row, info, warnings);
  const videos = media('videos', row, info, warnings);
  const initial = countOf(row.comments_amount);
  const detailed = countOf(info?.comments_amount);
  const changed = initial !== null && detailed !== null && initial !== detailed;
  if (changed) warnings.add('Количество комментариев изменилось во время выгрузки.');
  // A zero in one snapshot cannot disprove replies seen in another.
  const expected = changed ? null : (detailed ?? initial);
  const { comments, replies } = await publicReplies(source, id, expected, warnings);
  return {
    id,
    sku,
    rating,
    publishedAt,
    orderStatus,
    status,
    photos,
    videos,
    replies,
    isRatingParticipant: typeof participant === 'boolean' ? participant : null,
    text: typeof body === 'string' ? body : '',
    raw: { list: withoutComments(row), ...(info && { info: withoutComments(info) }), comments },
    warnings: [...warnings],
  };
}

// https://docs.ozon.ru/api/seller/#operation/ReviewListV2
// No date / order / processing / SKU filter. Oldest first keeps appends at
// the end of the scan. The archive writer supplies backpressure per review.
export async function* exportReviews(
  client: OzonClient,
  signal: AbortSignal,
): AsyncGenerator<ExportReview> {
  // One in-flight request per scan, in addition to OzonClient's per-account limiter.
  const source = new ReviewExtras(client, signal);
  const seen = new Map<string, string>();
  const cursors = new Set<string>();
  let cursor = '';
  for (let page = 0; page < maxPages; page++) {
    const answer = await read(
      client,
      'list',
      {
        limit: pageLimit,
        sort_dir: 'ASC',
        ...(cursor && { last_id: cursor }),
      },
      signal,
    );
    const rows = answer.reviews;
    if (!Array.isArray(rows) || rows.length > pageLimit || typeof answer.has_next !== 'boolean')
      throw new ReviewReadError('Неверный формат страницы отзывов Ozon. Выгрузка неполная.');
    const before = seen.size;
    for (const value of rows) {
      checkAbort(signal);
      const row = asRow(value);
      const id = reviewId(row?.id);
      if (!row || !id)
        throw new ReviewReadError(
          'Ozon вернул отзыв без точного идентификатора. Выгрузка неполная.',
        );
      const previous = seen.get(id);
      if (previous !== undefined) {
        const sku = skuOf(row.sku);
        if (sku && sku !== previous)
          throw new ReviewReadError('Один отзыв связан с разными SKU. Проверьте выгрузку Ozon.');
        continue;
      }
      const review = await enrich(source, id, row);
      checkAbort(signal);
      seen.set(id, review.sku);
      yield review;
    }
    checkAbort(signal);
    if (!answer.has_next) return;
    const next = answer.last_id;
    if (
      typeof next !== 'string' ||
      !next.trim() ||
      next.length > 1024 ||
      /[\u0000-\u001f\u007f]/.test(next) ||
      cursors.has(next) ||
      before === seen.size
    )
      throw new ReviewReadError('Ozon не вернул следующую страницу отзывов. Выгрузка неполная.');
    cursor = next;
    cursors.add(next);
  }
  throw new ReviewReadError('Достигнут предел страниц отзывов Ozon. Выгрузка неполная.');
}
