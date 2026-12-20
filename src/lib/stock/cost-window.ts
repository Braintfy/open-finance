// PURPOSE: Carry the applied Ozon interval into the warehouse with the same Moscow day boundaries.
import { addDays, addMonths, isIsoDate, lastDayOfMonth, monthOf } from '@/lib/metrics/period';
import { StockError } from './errors';

export type CostWindow = { month?: string; from?: string; through?: string };
export type CostQuery = CostWindow & { accountId?: string };
export const costMonths = (today: string) =>
  Array.from({ length: 49 }, (_, i) => addMonths(monthOf(today), -i).slice(0, 7));

export function costWindow(today: string, { month, from, through }: CostWindow) {
  if (month !== undefined) {
    if (from !== undefined || through !== undefined || !costMonths(today).includes(month)) {
      throw new StockError('bad_request', 'Выберите один из доступных месяцев.');
    }
    const fromDate = month + '-01';
    const last = lastDayOfMonth(fromDate);
    return { month, fromDate, through: last > today ? today : last, historical: true };
  }
  if (from !== undefined || through !== undefined) {
    if (!isIsoDate(from) || !isIsoDate(through) || from > through || through > today ||
        from < '2000-01-01' || through > addDays(from, 399)) {
      throw new StockError('bad_request', 'Проверьте даты аналитики. Доступно до 400 дней по сегодня.');
    }
    return { month: null, fromDate: from, through, historical: true };
  }
  return { month: null, fromDate: addDays(today, -30), through: addDays(today, -1), historical: false };
}

export function costSearch(query: CostQuery) {
  const params = new URLSearchParams();
  for (const key of ['month', 'from', 'through', 'accountId'] as const) {
    const value = query[key];
    if (value !== undefined) params.set(key, value);
  }
  return params;
}

export function warehouseCostsHref(query: CostQuery, focus?: 'missing', sku?: string) {
  const params = new URLSearchParams({ tab: 'costs' });
  for (const [k, v] of costSearch(query)) params.set(k, v);
  if (focus) params.set('focus', focus);
  if (sku) params.set('sku', sku);
  return '/app/warehouse?' + params.toString();
}

export function warehouseOzonHref(accountId: string | null) {
  return '/app/warehouse?tab=ozon' + (accountId ? '&accountId=' + encodeURIComponent(accountId) : '');
}

export function reportCostQuery(period: { fromDate: string; toDateExclusive: string }, accountId: string | undefined, today: string): CostQuery {
  const from = period.fromDate;
  const through = addDays(period.toDateExclusive, -1);
  const month = from.slice(0, 7);
  if (from.endsWith('-01') && costMonths(today).includes(month) && costWindow(today, { month }).through === through) {
    return { month, accountId };
  }
  return { from, through, accountId };
}
