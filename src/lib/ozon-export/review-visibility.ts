// PURPOSE: Keep seller-only reviews, sensitive status changes and conflicting reports out of site drafts.
// https://docs.ozon.ru/global/work-with-customers/working-with-reviews/customer-reviews/
import type { ExportReview } from './reviews';

function normalized(status: unknown): string {
  return typeof status === 'string'
    ? status.trim().toLowerCase().replaceAll('ё', 'е').replace(/[_-]/g, ' ')
    : '';
}

export function confirmedDelivery(value: unknown) {
  return /^(?:(?:order )?(?:delivered|received)|(?:доставлен|получен|выкуплен)(?:о|а|ы|ные|ный|ная|ное)?)$/.test(
    normalized(value),
  );
}

export function reviewRestriction(item: ExportReview) {
  if (item.conflict) return 'Несовпадающие версии одного отзыва требуют ручной проверки.';
  const statuses: unknown[] = [item.orderStatus, item.status];
  // A newer response may omit a restriction present in the first snapshot.
  for (const value of [item.raw.list, item.raw.info]) {
    if (value && typeof value === 'object') {
      const row = value as Record<string, unknown>;
      statuses.push(row.order_status, row.status);
    }
  }
  for (const status of statuses.map(normalized)) {
    if (/cancel(?:l?ed|lation)?|отмен|не ?выкуп|не получен/.test(status))
      return 'Отзыв по отменённому заказу доступен только продавцу.';
    if (
      /reject|unpublish|not published|hidden|deleted|blocked|отклон|скрыт|удален|заблокирован|снят с публикации|не опубликован/.test(
        status,
      )
    )
      return 'Статус отзыва исключает его из черновиков сайта.';
  }
  return null;
}
