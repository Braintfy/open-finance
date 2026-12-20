// PURPOSE: Pure-function smart-filters для Ozon-аналитики.
// Тестируется отдельно, без React. UI компонент тонкий — мапит chip → filter id.

import type { OzonAnalyticsRow } from '@/lib/blocks/catalog/unit-ozon-analytics-types';

export type AnalyticsFilterId =
  | 'all'
  | 'with-ads'
  | 'high-drr'
  | 'low-stock'
  | 'no-stock'
  | 'no-orders'
  | 'no-ads'
  | 'unprofitable';

/**
 * Smart-rules: что-нибудь полезное за 1 клик.
 * Все правила — pure, безопасны (нет деления на 0, всегда возвращают boolean).
 */
export const ANALYTICS_FILTERS: Array<{
  id: AnalyticsFilterId;
  label: string;
  hint: string;
  /** Цвет chip'а — для визуальной семантики. */
  tone: 'neutral' | 'warning' | 'danger' | 'success';
}> = [
  { id: 'all', label: 'Все товары', hint: 'Без фильтра', tone: 'neutral' },
  {
    id: 'with-ads',
    label: 'Есть расход',
    hint: 'Есть расход или корректировка по товару за период',
    tone: 'neutral',
  },
  {
    id: 'high-drr',
    label: 'ДРР > 20%',
    hint: 'Расходы на рекламу превышают 20% оплат',
    tone: 'warning',
  },
  {
    id: 'no-ads',
    label: 'Продажи без затрат',
    hint: 'Проданы товары с нулевым расходом по детализации из рекламных отчётов',
    tone: 'success',
  },
  {
    id: 'low-stock',
    label: 'Запас < 14 дней',
    hint: 'Положительный остаток, хватит меньше чем на 14 дней по выбранному источнику',
    tone: 'warning',
  },
  {
    id: 'no-stock',
    label: 'Нет запаса',
    hint: 'Нет доступных остатков на складах Ozon и продавца',
    tone: 'danger',
  },
  {
    id: 'no-orders',
    label: 'Без отправлений',
    hint: 'Нет активных отправлений по дате оформления',
    tone: 'warning',
  },
  {
    id: 'unprofitable',
    label: 'ДРР выше 100%',
    hint: 'Расход на рекламу превышает оплаты покупателей',
    tone: 'danger',
  },
];

const LOW_STOCK_DAYS_THRESHOLD = 14;
const HIGH_DRR_THRESHOLD = 20;

export function resolveEffectiveDays(row: OzonAnalyticsRow, useOzonTurnover: boolean) {
  const candidates: Array<[number | null | undefined, string]> = [
    [useOzonTurnover ? row.daysOfStockOzon : null, 'По данным Ozon об оборачиваемости'],
    [row.daysOfStock, 'По количеству штук в заказах за выбранный период'],
    [row.daysOfStockFallback30d, 'По количеству штук в заказах за последние 30 дней'],
  ];
  for (const [days, source] of candidates) {
    if (days != null && Number.isFinite(days) && days >= 0) return { days, source };
  }
  return { days: null, source: 'Недостаточно данных для прогноза' };
}

type FilterOptions = {
  useOzonTurnover?: boolean;
  hasAdsData?: boolean;
  hasDrrData?: boolean;
  hasPaymentsData?: boolean;
};

export function filterAvailable(filter: AnalyticsFilterId, options: FilterOptions) {
  if (filter === 'with-ads') return options.hasAdsData !== false;
  if (filter === 'high-drr' || filter === 'unprofitable' || filter === 'no-ads') {
    return options.hasDrrData !== false && options.hasAdsData !== false && options.hasPaymentsData !== false;
  }
  return true;
}

export function applyAnalyticsFilter(
  rows: OzonAnalyticsRow[],
  filter: AnalyticsFilterId,
  options: FilterOptions = {},
): OzonAnalyticsRow[] {
  if (!filterAvailable(filter, options)) return [];
  switch (filter) {
    case 'all':
      return rows;
    case 'with-ads':
      return rows.filter((r) => r.adsRub !== 0 || r.adsCpcRub !== 0 || r.adsCpoAllocRub !== 0);
    case 'high-drr':
      return rows.filter((r) => r.drrPct !== null && r.drrPct > HIGH_DRR_THRESHOLD);
    case 'no-ads':
      return rows.filter((r) => !r.adsRub && !r.adsCpcRub && !r.adsCpoAllocRub && r.soldUnits > 0);
    case 'low-stock':
      return rows.filter((r) => {
        const { days } = resolveEffectiveDays(r, options.useOzonTurnover ?? true);
        return days !== null && days < LOW_STOCK_DAYS_THRESHOLD && r.stockMarketplace + r.stockOwn > 0;
      });
    case 'no-stock':
      return rows.filter((r) => r.stockMarketplace + r.stockOwn <= 0);
    case 'no-orders':
      return rows.filter((r) => r.delivered === 0);
    case 'unprofitable':
      return rows.filter((r) => r.drrPct !== null && r.drrPct > 100);
  }
}

export function countFilterMatches(
  rows: OzonAnalyticsRow[],
  filter: AnalyticsFilterId,
  options: FilterOptions = {},
): number {
  return applyAnalyticsFilter(rows, filter, options).length;
}

export function searchProducts(rows: OzonAnalyticsRow[], query: string): OzonAnalyticsRow[] {
  const term = query.trim().toLocaleLowerCase('ru');
  return !term ? rows : rows.filter((row) =>
    [row.article, row.sku, row.name].some((value) => value?.toLocaleLowerCase('ru').includes(term)),
  );
}
