// PURPOSE: Export published Ozon replies only, retaining thread structure and moderation privacy.
import { asRow, countOf, dateOf, reviewId, type ReviewExtras, type Row } from './review-api';

export type ReviewReply = {
  id: string;
  parentId: string;
  text: string;
  publishedAt: string;
  isOwner: boolean;
  isOfficial: boolean;
};

const limit = 100;
const maxPages = 1_000;

// https://docs.ozon.ru/api/seller/#operation/ReviewAPI_CommentList
// https://dev.ozon.ru/news/695-Obnovleniia-v-metodakh-dlia-raboty-s-otzyvami-i-voprosami-v-Seller-API/
// The endpoint also returns items awaiting moderation. Never include these even
// in the raw comment array. is_owner and is_official do not imply publication.
export async function publicReplies(
  source: ReviewExtras,
  review: string,
  expected: number | null,
  warnings: Set<string>,
) {
  const comments: Row[] = [];
  const replies: ReviewReply[] = [];
  const seen = new Map<string, Row | null>();
  let offset = 0;
  if (expected === 0) return { comments, replies };

  for (let page = 0; page < maxPages; page++) {
    const answer = await source.optional(
      'comments',
      { review_id: review, limit, offset, sort_dir: 'ASC' },
      warnings,
    );
    if (!answer) break;
    const items = answer.comments;
    if (!Array.isArray(items) || items.length > limit) {
      warnings.add('Неверный формат списка комментариев Ozon. Часть ответов может отсутствовать.');
      break;
    }
    const previous = seen.size;
    for (const value of items) {
      const item = asRow(value);
      const id = reviewId(item?.id);
      if (!item || !id || (item.review_id != null && reviewId(item.review_id) !== review)) {
        warnings.add('Некоторые комментарии не удалось связать с отзывом.');
        continue;
      }
      // If an overlapping page shows a moderation change, withhold both copies.
      const published =
        item.is_published === true && (item.is_rejected == null || item.is_rejected === false);
      if (!published && item.is_rejected !== true && item.is_published !== false)
        warnings.add('Пропущены комментарии с неизвестным статусом публикации.');
      if (seen.has(id) && Boolean(seen.get(id)) !== published) {
        seen.set(id, null);
        warnings.add('Статус публикации комментария изменился во время выгрузки. Ответ пропущен.');
      } else {
        seen.set(id, published ? item : null);
      }
    }
    if (answer.has_next === false) break;
    if (
      answer.has_next !== true &&
      items.length < limit &&
      (expected === null || seen.size >= expected)
    )
      break;
    // The Ozon example returns a next offset, its field description says page
    // size. Both agree on the number of raw items to skip, including hidden ones.
    const next = offset + items.length;
    const reported = countOf(answer.offset);
    if (
      seen.size === previous ||
      page + 1 === maxPages ||
      (answer.offset != null && reported !== next && reported !== items.length)
    ) {
      warnings.add(
        'Не удалось продолжить чтение комментариев Ozon. Часть ответов может отсутствовать.',
      );
      break;
    }
    offset = next;
  }
  if (expected !== null && expected !== seen.size)
    warnings.add('Количество полученных комментариев отличается от указанного Ozon.');
  for (const [id, item] of seen) {
    if (!item) continue;
    const publishedAt = dateOf(item.published_at);
    if (!publishedAt || typeof item.text !== 'string')
      warnings.add('Ozon не вернул дату или текст опубликованного комментария.');
    comments.push(item);
    replies.push({
      id,
      parentId: reviewId(item.parent_comment_id),
      text: typeof item.text === 'string' ? item.text : '',
      publishedAt,
      isOwner: item.is_owner === true,
      isOfficial: item.is_official === true,
    });
  }
  return { comments, replies };
}
