// PURPOSE: One contract for warehouse tiles, cross-page formulas, source pickers and exports.
type Amount = number | null;
type StockField = { name: string; label: string; format: 'money' | 'number'; value: Amount };
type StockRow = { status?: string; reversesDocId?: string | null; totalQty?: number; ledgerQty?: number };
type StockReading = {
  totals: Record<string, unknown>;
  rows?: readonly unknown[];
  truncated?: boolean | { unmatched?: boolean };
  salesComplete?: boolean;
  reconOpenCount?: number;
};

const numberOrNull = (value: unknown): Amount =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export function stockSource(
  type: string,
  data: StockReading | null,
  config: { showReversals?: boolean } = {},
) {
  const fields: StockField[] = [];
  const values: Record<string, Amount> = {};
  const get = (name: string) => numberOrNull(data?.totals[name]);
  function add(name: string, label: string, value: Amount = get(name), format: StockField['format'] = 'number') {
    values[name] = value;
    fields.push({ name, label, format, value });
  }
  function money(name: string, label: string, value: Amount = get(name), primary = false) {
    const safe = Number.isSafeInteger(value) ? value : null;
    if (primary) add('value', label, safe, 'money');
    add(name, label, safe, 'money');
  }
  const rows = data?.rows as readonly StockRow[] | undefined;
  const capped = !rows || rows.length >= 200;
  if (type === 'stock.balances') {
    const cut = data?.truncated === true || (data?.truncated == null && (rows?.length ?? 0) >= 1000);
    const costKnown = !cut && get('noCostCount') === 0 && !!rows &&
      rows.every((row) => (row.ledgerQty ?? 0) >= 0 && (row.totalQty ?? 0) >= 0);
    money('stockValueKopecks', 'Оценка запаса (учёт и FBO)', costKnown && get('unmatchedCount') === 0 ? get('totalValueKopecks') : null, true);
    money('ledgerValueKopecks', 'Стоимость запаса по журналу', costKnown ? get('ledgerValueKopecks') : null);
    add('itemsCount', 'Позиций', cut ? null : get('itemsCount'));
    add('totalQty', 'Остаток по учёту и FBO (шт.)', cut ? null : get('totalQty'));
    add('ledgerQty', 'Остаток по журналу (шт.)', cut ? null : get('ledgerQty'));
    add('lowCount', 'Заканчивается', cut ? null : get('lowCount'));
    add('noCostCount', 'Без себестоимости', cut ? null : get('noCostCount'));
    add('unmatchedCount', 'Не сопоставлено');
  } else if (type === 'stock.docs') {
    const loss = get('lossKopecks');
    const shortage = get('mpShortageKopecks');
    money('purchasesKopecks', 'Закуплено за период', get('purchasesKopecks'), true);
    add('docsCount', 'Проведённых закупок');
    add('rowsCount', 'Документов в ленте (до 200)', rows
      ? rows.filter((row) => config.showReversals !== false || !row.reversesDocId).length : null);
    money('lossKopecks', 'Потери за период (всего)');
    money('mpShortageKopecks', 'В том числе недостача при приёмке');
    money('otherLossKopecks', 'Прочие потери', loss == null || shortage == null ? null : loss - shortage);
    money('salesCogsKopecks', 'Себестоимость по журналу за вычетом возвратов');
  } else if (type === 'stock.quick-entry') {
    money('purchasedTodayKopecks', 'Закуплено сегодня', get('purchasesKopecks'), true);
    add('docsToday', 'Документов за сегодня', capped ? null : rows.length);
    add('draftsCount', 'Черновиков сегодня', capped ? null : rows.filter((row) => row.status === 'draft').length);
    add('purchaseCount', 'Проведённых закупок сегодня', get('docsCount'));
  } else if (type === 'stock.expiry') {
    const complete = get('noCostCount') === 0;
    money('expiringValueKopecks', 'Оценка партий под риском (с просрочкой)', complete ? get('valueKopecks') : null, true);
    money('expiredValueKopecks', 'В том числе в просрочке', complete || get('expiredCount') === 0 ? get('expiredValueKopecks') : null);
    add('expiredCount', 'Просроченных партий');
    add('criticalCount', 'Партий с критическим сроком');
    add('soonCount', 'Партий с истекающим сроком');
    add('noCostCount', 'Партий без себестоимости');
    add('qtyLeft', 'Под риском (шт.)');
  } else if (type === 'stock.gaps') {
    // Only the canonical sales read supplies this marker. Older payloads used order prices.
    const complete = data?.salesComplete === true;
    const unmatchedCapped = typeof data?.truncated === 'object' && data.truncated?.unmatched;
    money('quarantineRevenueKopecks', 'Оплаты до возвратов без расчёта затрат', complete ? get('quarantineRevenueKopecks') : null, true);
    money('unlinkedRevenueKopecks', 'Оплаты до возвратов без сопоставления', complete ? get('unlinkedRevenueKopecks') : null);
    money('withoutCostRevenueKopecks', 'Оплаты до возвратов без себестоимости', complete ? get('withoutCostRevenueKopecks') : null);
    add('unlinkedCount', 'Позиций продаж без сопоставления', complete ? get('unlinkedCount') : null);
    add('withoutCostCount', 'Позиций продаж без себестоимости', complete ? get('withoutCostCount') : null);
    add('gapsCount', 'Всего пробелов', complete && !unmatchedCapped ? get('gapsCount') : null);
    add('unmatchedCount', 'Позиций канала без товара', unmatchedCapped ? null : get('unmatchedCount'));
    add('noCostItemsCount', 'Товаров без себестоимости');
    add('negativeCount', 'Отрицательных остатков');
    add('uncoveredCount', 'Движений без покрытия');
    add('uncoveredQty', 'Штук без покрытия');
    add('reconOpenCount', 'Открытых расхождений сверки', numberOrNull(data?.reconOpenCount));
  }
  return {
    fields,
    values,
    published: {
      ...values,
      __money: fields.filter((f) => f.format === 'money').map((f) => f.name).join(','),
      __labels: fields.map((f) => `${f.name}=${f.label}`).join(','),
    },
  };
}
