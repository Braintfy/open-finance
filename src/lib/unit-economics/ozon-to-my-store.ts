// PURPOSE: Mapping Ozon-Аналитики → колонки/строки блока «Мой магазин» (v0.22.0).
// Используется в OzonImportFromAnalyticsDialog для:
//   1. определения какие колонки добавить в config (если их ещё нет),
//   2. extract значений из OzonAnalyticsRow в row.values,
//   3. merge новых данных в существующие строки by article/sku.

import type { OzonAnalyticsRow } from '@/lib/blocks/catalog/unit-ozon-analytics-types';
import type { TableColumnKey } from '@/lib/blocks/catalog/unit-ozon-analytics-types';
import { isCellFormulaValue, UNKNOWN_VALUE } from './my-store-compute';
import { getCellValue, present, type AnalyticsContext } from '@/lib/marketplaces/ozon/product-measures';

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
  costOfSalesRub: { id: 'ozonCostOfSalesRub', label: 'Себестоимость продаж после возвратов', type: 'money', unit: '₽', width: 146 },
  marginRub: { id: 'ozonMarginRub', label: 'После себестоимости за штуку до возвратов', type: 'money', unit: '₽', width: 100 },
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
  'revenueRub', 'soldUnits', 'refundsRub', 'afterRefundsRub',
  'priceRub', 'costRub', 'costOfSalesRub', 'stock',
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

export type StoreImportRow = {
  id: string;
  article: string;
  name: string;
  values: Record<string, number | string>;
  bindings: Record<string, unknown>;
  ozonProductId?: string;
};

export type StoreImportSnapshot = {
  accountId: string;
  accountName: string;
  fromDate: string;
  toDate: string;
};

/** Keep model fields, formulas and linked cells independent of dated Ozon observations. */
export function mergeStoreObservations(args: {
  current: StoreImportRow[];
  products: OzonAnalyticsRow[];
  keys: TableColumnKey[];
  previousKeys: string[];
  matchBy: MatchBy;
  mode: ImportMode;
  measures: AnalyticsContext;
  makeId: () => string;
}) {
  const { products, keys, previousKeys, matchBy, mode, measures } = args;
  const rows = mode === 'replace' ? [] : args.current.slice();
  if (mode === 'replace' && (measures.hasPaymentsData === false || keys.some(k => !present(k, measures)))) {
    throw new Error('За выбранные даты данные неполные. Выберите другой период или обновите только совпадения.');
  }
  const keyOf = (article: string | null, sku: string | number | null | undefined) =>
    String((matchBy === 'sku' ? sku : article) ?? '').toLowerCase().trim();
  const ambiguous = () => new Error('Найдены повторы. Для сопоставления выберите уникальный артикул или SKU.');
  const byKey = new Map<string, number>();
  const byId = new Map<string, number>();
  const seen = new Set<string>();
  const updated = new Set<number>();
  const previous = previousKeys.filter(k => Object.hasOwn(OZON_TO_MY_STORE_COLUMN_MAP, k)) as TableColumnKey[];
  const imported = [...new Set([...previous, ...keys])].map(k => OZON_TO_MY_STORE_COLUMN_MAP[k]);
  function resetObservations(row: StoreImportRow) {
    const values = { ...row.values };
    for (const col of imported) {
      if (row.bindings[col.id] || isCellFormulaValue(values[col.id])) continue;
      if (col.type !== 'text') values[col.id] = UNKNOWN_VALUE;
    }
    return values;
  }

  for (const [i, row] of rows.entries()) {
    const key = keyOf(row.article, row.values.ozonSku);
    if (key && byKey.has(key)) throw ambiguous();
    if (key) byKey.set(key, i);
    if (row.ozonProductId) {
      if (byId.has(row.ozonProductId)) throw ambiguous();
      byId.set(row.ozonProductId, i);
    }
  }
  for (const product of products) {
    const key = keyOf(product.article, product.sku);
    if (!key) {
      if (mode === 'replace') throw new Error('Часть товаров без ключа. Проверьте артикулы или SKU.');
      continue;
    }
    if (seen.has(key)) throw ambiguous();
    seen.add(key);
    const i = byId.get(product.productId) ?? byKey.get(key) ?? rows.length;
    const existing = rows[i];
    if (updated.has(i) || (existing?.ozonProductId && existing.ozonProductId !== product.productId)
        || (byKey.has(key) && byKey.get(key) !== i)) throw ambiguous();
    updated.add(i);
    const row: StoreImportRow = existing ?? {
      id: args.makeId(), article: product.article ?? '', name: product.name ?? '', values: {}, bindings: {},
    };
    const values = resetObservations(row);
    for (const k of keys) {
      const col = OZON_TO_MY_STORE_COLUMN_MAP[k];
      if (row.bindings[col.id] || isCellFormulaValue(values[col.id])) continue;
      const value = extractOzonValue(product, k, measures);
      values[col.id] = value ?? (col.type === 'text' ? '' : UNKNOWN_VALUE);
    }
    rows[i] = { ...row, values, ozonProductId: product.productId };
  }
  if (!updated.size) throw new Error('Нет товаров с выбранным ключом. Проверьте артикулы или SKU.');
  for (const [i, row] of rows.entries()) {
    if (updated.has(i)) continue;
    if (row.ozonProductId || previous.some(k => row.values[OZON_TO_MY_STORE_COLUMN_MAP[k].id] !== undefined)) {
      rows[i] = { ...row, values: resetObservations(row) };
    }
  }
  return { rows, updated: updated.size };
}
