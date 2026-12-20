// PURPOSE: Bound Seller catalog pagination and stop before starting work beyond the job deadline.
import { SyncStageError, type StageContext } from './types';

type Budget = Pick<StageContext, 'deadlineAt'>;
type Page<T> = { items?: T[]; cursor?: string; total?: number };
const MAX_PAGES = 2000;

export function checkSellerTime(ctx: Budget) {
  if (ctx.deadlineAt !== undefined && Date.now() >= ctx.deadlineAt) {
    throw new SyncStageError('Время синхронизации истекло. Данные загружены не полностью.');
  }
}

/** Products use last_id, other Seller lists use cursor. Never echo opaque cursors to the UI. */
export async function* sellerPages<T>(
  ctx: Budget, limit: number, read: (cursor: string) => Promise<Page<T>>,
) {
  const seen = new Set<string>();
  let cursor = '';
  let received = 0;
  let total: number | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    checkSellerTime(ctx);
    const response = await read(cursor);
    const items = response?.items;
    const next = response?.cursor ?? '';
    if (!Array.isArray(items) || items.length > limit || typeof next !== 'string') {
      throw new SyncStageError('Ozon вернул страницу товаров в неожиданном формате.');
    }
    if (page === 0 && Number.isSafeInteger(response.total)) total = response.total;
    if (items.length && next && seen.has(next)) {
      throw new SyncStageError('Ozon повторил страницу товаров. Повторите загрузку.');
    }
    received += items.length;
    if ((!next || !items.length) && total !== undefined && received < total) {
      throw new SyncStageError('Ozon вернул не все товары. Повторите загрузку.');
    }
    if (items.length) yield items;
    if (!items.length || !next || (received === total && items.length < limit)) return;
    seen.add(next);
    cursor = next;
  }
  throw new SyncStageError('Достигнут лимит страниц Ozon. Список товаров загружен не полностью.');
}
