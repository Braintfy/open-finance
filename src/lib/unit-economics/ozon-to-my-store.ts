// PURPOSE: Mapping Ozon-Аналитики → колонки/строки блока «Мой магазин» (v0.22.0).
// Используется в OzonImportFromAnalyticsDialog для:
//   1. определения какие колонки добавить в config (если их ещё нет),
//   2. extract значений из OzonAnalyticsRow в row.values,
//   3. merge новых данных в существующие строки by article/sku.

import type { OzonAnalyticsRow } from '@/lib/blocks/catalog/unit-ozon-analytics-types';
import type { TableColumnKey } from '@/lib/blocks/catalog/unit-ozon-analytics-types';
import { getCellValue, type AnalyticsContext } from '@/lib/marketplaces/ozon/product-measures';

/** Описание целевой колонки в config.columns my-store-table. */
export type MyStoreColumnDef = {
  id: string;
  label: string;
  type: 'number' | 'percent' | 'money' | 'text';
  unit?: string;
  width?: number;
};

/** Map Ozon-колонок → my-store-колонок (id = ключ Ozon, без префикса). */
export const OZON_TO_MY_STORE_COLUMN_MAP: Record<TableColumnKey, MyStoreColumnDef> = {
  article: { id: 'ozonArticle', label: 'Артикул Ozon', type: 'text', width: 120 },
  name: { id: 'ozonName', label: 'Название Ozon', type: 'text', width: 200 },
  sku: { id: 'ozonSku', label: 'SKU Ozon', type: 'text', width: 110 },
  sellerPriceRub: { id: 'ozonSellerPriceRub', label: 'Цена продавца', type: 'money', unit: '₽', width: 130 },
  soldUnits: { id: 'ozonSoldUnits', label: 'Продано Ozon', type: 'number', unit: 'шт', width: 90 },
  returnedUnits: { id: 'ozonReturnedUnits', label: 'Возвращено по начислениям', type: 'number', unit: 'шт', width: 112 },
  afterRefundsRub: { id: 'ozonAfterRefundsRub', label: 'Оплаты после возвратов', type: 'money', unit: '₽', width: 140 },
  adsCpcRub: { id: 'ozonAdsCpcRub', label: 'Реклама по SKU', type: 'money', unit: '₽', width: 115 },
  adsCpoAllocRub: { id: 'ozonAdsCpoAllocRub', label: 'Оценка CPO', type: 'money', unit: '₽', width: 115 },
  refundsRub: { id: 'ozonRefundsRub', label: 'Сумма возвратов Ozon', type: 'money', unit: '₽', width: 132 },
  priceRub: { id: 'ozonPriceRub', label: 'Цена покупки Ozon', type: 'money', unit: '₽', width: 100 },
  costRub: { id: 'ozonCostRub', label: 'Текущая себестоимость', type: 'money', unit: '₽', width: 100 },
  marginRub: { id: 'ozonMarginRub', label: 'Цена минус текущая себестоимость', type: 'money', unit: '₽', width: 100 },
  delivered: { id: 'ozonDelivered', label: 'Активные отправления Ozon', type: 'number', unit: 'шт', width: 80 },
  deliveredFbo: { id: 'ozonDeliveredFbo', label: 'FBO', type: 'number', unit: 'шт', width: 70 },
  deliveredFbs: { id: 'ozonDeliveredFbs', label: 'FBS', type: 'number', unit: 'шт', width: 70 },
  qtyDelivered: {
    id: 'ozonQtyDelivered',
    label: 'Шт. в заказах',
    type: 'number',
    unit: 'шт',
    width: 90,
  },
  cancelled: { id: 'ozonCancelled', label: 'Отмены', type: 'number', unit: 'шт', width: 80 },
  returned: { id: 'ozonReturned', label: 'Возвраты', type: 'number', unit: 'шт', width: 80 },
  returnPct: { id: 'ozonReturnPct', label: '% возвратов', type: 'percent', width: 90 },
  revenueRub: { id: 'ozonRevenueRub', label: 'Оплаты до возвратов', type: 'money', unit: '₽', width: 120 },
  adsRub: { id: 'ozonAdsRub', label: 'Реклама с оценкой CPO', type: 'money', unit: '₽', width: 100 },
  drrPct: { id: 'ozonDrrPct', label: 'ДРР Ozon', type: 'percent', width: 80 },
  stock: { id: 'ozonStock', label: 'Остаток Ozon', type: 'number', unit: 'шт', width: 80 },
  stockFbo: { id: 'ozonStockFbo', label: 'Ост. FBO', type: 'number', unit: 'шт', width: 80 },
  stockFbs: { id: 'ozonStockFbs', label: 'Ост. FBS', type: 'number', unit: 'шт', width: 80 },
  daysOfStock: { id: 'ozonDaysOfStock', label: 'Дней Ozon', type: 'number', width: 70 },
  buyoutPct: { id: 'ozonBuyoutPct', label: 'Доля активных, оценка', type: 'percent', width: 80 },
  views: { id: 'ozonViews', label: 'Показы', type: 'number', unit: 'шт', width: 80 },
  clicks: { id: 'ozonClicks', label: 'Клики', type: 'number', unit: 'шт', width: 80 },
  ctr: { id: 'ozonCtr', label: 'CTR', type: 'percent', width: 70 },
  cartAdds: { id: 'ozonCartAdds', label: 'В корзину', type: 'number', unit: 'шт', width: 80 },
  cpc: { id: 'ozonCpc', label: 'CPC', type: 'money', unit: '₽', width: 80 },
  cpm: { id: 'ozonCpm', label: 'CPM', type: 'money', unit: '₽', width: 80 },
  salesPerDay: { id: 'ozonSalesPerDay', label: 'Штук в день', type: 'number', unit: 'шт', width: 80 },
  salesShare: { id: 'ozonSalesShare', label: 'Доля оплат, %', type: 'percent', width: 70 },
};

/** Extract значение для my-store колонки из OzonAnalyticsRow. */
export function extractOzonValue(
  row: OzonAnalyticsRow,
  key: TableColumnKey,
  context: AnalyticsContext = {},
): number | string | null {
  return getCellValue(row, key, {
    ...context,
    hasPaymentsData: context.hasPaymentsData !== false && row.salesComplete !== false,
    hasAdsData: context.hasAdsData !== false && row.adsComplete !== false,
  });
}

/** Default набор колонок при первом импорте. */
export const DEFAULT_IMPORT_COLUMNS: TableColumnKey[] = [
  'priceRub',
  'costRub',
  'delivered',
  'revenueRub',
  'stock',
];

export type ImportMode = 'replace' | 'merge';
export type MatchBy = 'article' | 'sku';

/**
 * Конфигурация source-блока (snapshot из @blocks/sources API или live config).
 * Минимум что нужно для re-fetch: accountId + период.
 */
export type OzonAnalyticsSourceConfig = {
  accountId: string | null;
  periodPreset: string;
  customFrom: string | null;
  customTo: string | null;
};
