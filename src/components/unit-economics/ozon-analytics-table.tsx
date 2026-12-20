// PURPOSE: One measure definition for product display, ordering, filtered totals and XLSX.
'use client';

import { formatAnalyticsPercent } from '@/lib/marketplaces/ozon/analytics-values';
import { useBlockSize } from '@/components/blocks/block-size';
import React, { useCallback, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUp,
  ArrowDownUp,
  Check,
  Copy,
  GripVertical,
  ImageOff,
} from 'lucide-react';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  closestCenter,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  arrayMove,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { OzonAnalyticsRow, TableColumnKey } from '@/lib/blocks/catalog/unit-ozon-analytics-types';
import { getCellValue, present, money, ratio, type AnalyticsContext } from '@/lib/marketplaces/ozon/product-measures';
export { getCellValue, type AnalyticsContext };
import { cn } from '@/lib/utils';

import { resolveEffectiveDays } from './ozon-analytics-filters';
export { resolveEffectiveDays };
export type { TableColumnKey };

export type TableSort = { key: TableColumnKey; dir: 'asc' | 'desc' };
type Unit = 'text' | 'rub' | 'percent' | 'number' | 'days';
type ColumnDef = {
  key: TableColumnKey;
  label: string;
  hint: string;
  unit: Unit;
  align: 'left' | 'right';
  minPx: number;
  defaultPx: number;
};

function column(key: TableColumnKey, label: string, unit: Unit, width: number, hint: string): ColumnDef {
  return { key, label, hint, unit, align: unit === 'text' ? 'left' : 'right', minPx: Math.min(width, 88), defaultPx: width };
}

export const COLUMN_DEFS: ColumnDef[] = [
  column('name', 'Товар', 'text', 212, 'Название на Ozon.'),
  column('article', 'Артикул', 'text', 136, 'Артикул продавца.'),
  column('sku', 'SKU', 'text', 124, 'Код товара на Ozon. Открывает карточку.'),
  column('revenueRub', 'Оплачено, ₽', 'rub', 144, 'Сумма оплат с учётом скидок по дате начисления, до возвратов.'),
  column('soldUnits', 'Продано, шт.', 'number', 104, 'Штуки в оплаченных позициях до возвратов.'),
  column('priceRub', 'Цена покупки, ₽', 'rub', 129, 'Оплаты покупателей до возвратов, делённые на проданные штуки.'),
  column('refundsRub', 'Возвраты, ₽', 'rub', 128, 'Возвраты по дате начисления, в том числе за покупки прошлых периодов.'),
  column('returnedUnits', 'Возвраты, шт.', 'number', 110, 'Возвращённые штуки по начислениям Ozon.'),
  column('afterRefundsRub', 'После возвратов, ₽', 'rub', 148, 'Оплаты минус возвраты. Услуги, закупки и налоги ещё не вычтены.'),
  column('sellerPriceRub', 'Цена сейчас, ₽', 'rub', 124, 'Цена продавца в карточке на момент последнего обновления.'),
  column('costRub', 'Себестоимость сейчас, ₽', 'rub', 145, 'Текущая себестоимость одной штуки. На дату продажи она могла быть другой.'),
  column('costOfSalesRub', 'Себестоимость продаж, ₽', 'rub', 152, 'Стоимость проданного за вычетом возвратов по исходной продаже. Для FBS приоритет у проведённого списания. Прочерк означает, что расчёт неполный.'),
  column('marginRub', 'После себест., ₽/шт.', 'rub', 138, 'Оплаты минус себестоимость с НДС на дату продажи в расчёте на штуку. При другой или неизвестной базе НДС расчёт недоступен. До возвратов, услуг, рекламы и налогов.'),
  column('delivered', 'Отправления', 'number', 126, 'Активные отправления по дате заказа, включая товары в пути. Отправление с несколькими SKU учитывается в каждой строке.'),
  column('deliveredFbo', 'FBO', 'number', 85, 'Активные отправления со склада Ozon.'),
  column('deliveredFbs', 'FBS', 'number', 85, 'Активные отправления со склада продавца.'),
  column('qtyDelivered', 'В заказах, шт.', 'number', 108, 'Штуки в активных отправлениях по дате заказа, включая товары в пути.'),
  column('cancelled', 'Отмены', 'number', 98, 'Отправления со статусом отмены по дате заказа.'),
  column('returned', 'Статус возврата', 'number', 124, 'Отправления со статусом возврата по дате заказа. Возвращённые по начислениям штуки показаны отдельно.'),
  column('returnPct', 'Возвраты, %', 'percent', 108, 'Оценка по статусам. Возвраты делятся на сумму активных отправлений и возвратов.'),
  column('buyoutPct', 'Активные, %', 'percent', 110, 'Оценка от 5 наблюдений. Доля активных отправлений среди активных, отмен и возвратов. Включает товары в пути, фактический выкуп пока неизвестен.'),
  column('adsRub', 'Реклама, ₽', 'rub', 134, 'Прямой расход по SKU и оценка CPO. Сумма по товарам может отличаться от расхода магазина.'),
  column('adsCpcRub', 'По SKU, ₽', 'rub', 124, 'Прямые расходы по отчёту SKU без распределения CPO.'),
  column('adsCpoAllocRub', 'Оценка CPO, ₽', 'rub', 132, 'Оплата за заказ распределена по доле товара в положительных оплатах до возвратов.'),
  column('drrPct', 'ДРР, %', 'percent', 100, 'Реклама товара с оценкой CPO, делённая на оплаты до возвратов. Только за сопоставимые дни.'),
  column('views', 'Показы', 'number', 105, 'Рекламные показы по отчёту SKU.'),
  column('clicks', 'Клики', 'number', 92, 'Клики по рекламе товара.'),
  column('ctr', 'CTR, %', 'percent', 94, 'Доля кликов в рекламных показах.'),
  column('cartAdds', 'В корзину', 'number', 110, 'Добавления из рекламы по отчёту SKU.'),
  column('cpc', 'CPC, ₽', 'rub', 105, 'Расход по SKU без CPO на один рекламный клик.'),
  column('cpm', 'CPM, ₽', 'rub', 114, 'Расход по SKU без CPO на 1 000 рекламных показов.'),
  column('stock', 'Остаток, шт.', 'number', 110, 'Остатки FBO и FBS на момент последнего обновления.'),
  column('stockFbo', 'Запас FBO, шт.', 'number', 108, 'Текущий остаток на складе Ozon.'),
  column('stockFbs', 'Запас FBS, шт.', 'number', 108, 'Текущий остаток на складе продавца.'),
  column('daysOfStock', 'Запас, дней', 'days', 108, 'Оценка Ozon или прогноз по заказам за период. При нехватке данных берутся последние 30 дней.'),
  column('salesPerDay', 'Штук в день', 'number', 103, 'Проданные штуки до возвратов, делённые на число дней периода.'),
  column('salesShare', 'Доля оплат, %', 'percent', 111, 'Оплаты товара до возвратов в общей сумме оплат магазина, включая товары вне фильтра.'),
];

const byKey = new Map(COLUMN_DEFS.map((c) => [c.key, c]));
export function orderedProductColumns(enabled: TableColumnKey[], pinned: TableColumnKey[] = []) {
  const ordered = new Set([...pinned.filter((key) => enabled.includes(key)), ...enabled]);
  return [...ordered].flatMap((key) => byKey.get(key) ?? []);
}

const numeric = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const currency = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });

export function formatProductValue(value: number | string | null, unit: Unit): string {
  if (value === null || value === '') return '—';
  if (typeof value === 'string') return value;
  if (!Number.isFinite(value)) return '—';
  if (unit === 'rub') return currency.format(value) + ' ₽';
  if (unit === 'percent') return formatAnalyticsPercent(value);
  return numeric.format(value) + (unit === 'days' ? ' дн.' : '');
}

export function sortRows(rows: OzonAnalyticsRow[], sort: TableSort, context: AnalyticsContext = {}) {
  const sign = sort.dir === 'asc' ? 1 : -1;
  const keyed = rows.map((row) => ({ row, value: getCellValue(row, sort.key, context) }));
  keyed.sort(({ value: a }, { value: b }) => {
    if (a == null || a === '') return b == null || b === '' ? 0 : 1;
    if (b == null || b === '') return -1;
    return sign * (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'ru'));
  });
  return keyed.map(({ row }) => row);
}

export function computeAnalyticsTotals(rows: OzonAnalyticsRow[]) {
  const sum = (read: (row: OzonAnalyticsRow) => number) => rows.reduce((s, r) => s + read(r), 0);
  const rub = (read: (row: OzonAnalyticsRow) => number) => sum((r) => money(read(r))) / 100;
  const stockFbo = sum((r) => r.stockMarketplace);
  const stockFbs = sum((r) => r.stockOwn);
  const revenueRub = rub((r) => r.revenueRub);
  const refundsRub = rub((r) => r.refundsRub);
  const buyouts = rows.flatMap((r) => r.buyoutPct === null ? [] : [r.buyoutPct]);
  return {
    count: rows.length, revenueRub, refundsRub, cpoAllocated: rows.every((row) => row.cpoAllocated !== false),
    costOfSalesRub: rows.every((r) => r.salesComplete !== false && r.costOfSalesRub != null) &&
      new Set(rows.map((r) => r.costBasis).filter(Boolean)).size <= 1 ? rub((r) => r.costOfSalesRub ?? 0) : null,
    soldUnits: sum((r) => r.soldUnits),
    returnedUnits: rows.every((r) => r.returnedUnits != null) ? sum((r) => r.returnedUnits ?? 0) : null,
    afterRefundsRub: (money(revenueRub) - money(refundsRub)) / 100,
    delivered: sum((r) => r.delivered),
    deliveredFbo: sum((r) => r.deliveredFbo), deliveredFbs: sum((r) => r.deliveredFbs),
    qtyDelivered: sum((r) => r.qtyDelivered), cancelled: sum((r) => r.cancelled), returned: sum((r) => r.returned),
    adsRub: rub((r) => r.adsRub), adsCpcRub: rub((r) => r.adsCpcRub), adsCpoAllocRub: rub((r) => r.adsCpoAllocRub),
    views: sum((r) => r.views), clicks: sum((r) => r.clicks), cartAdds: sum((r) => r.cartAdds),
    stockFbo, stockFbs, stock: stockFbo + stockFbs,
    buyoutPctAvg: buyouts.length ? Math.round(buyouts.reduce((s, n) => s + n, 0) * 10 / buyouts.length) / 10 : null,
  };
}
export type AnalyticsTotals = ReturnType<typeof computeAnalyticsTotals>;

export function getTotalValue(t: AnalyticsTotals, key: TableColumnKey, context: AnalyticsContext) {
  if (!present(key, context)) return null;
  if (!t.cpoAllocated && (key === 'adsRub' || key === 'adsCpoAllocRub' || key === 'drrPct')) return null;
  switch (key) {
    case 'name': case 'sku': case 'article': case 'costRub': case 'marginRub':
    case 'sellerPriceRub': case 'daysOfStock': return null;
    case 'costOfSalesRub': return context.salesComplete === false ? null : t.costOfSalesRub;
    case 'priceRub': return ratio(t.revenueRub, t.soldUnits);
    case 'returnPct': return ratio(t.returned, t.delivered + t.returned, 100);
    case 'drrPct': return ratio(t.adsRub, t.revenueRub, 100);
    case 'ctr': return ratio(t.clicks, t.views, 100);
    case 'cpc': return ratio(t.adsCpcRub, t.clicks);
    case 'cpm': return ratio(t.adsCpcRub, t.views, 1000);
    case 'salesPerDay': return ratio(t.soldUnits, context.periodDays ?? 0);
    case 'salesShare': return ratio(t.revenueRub, context.totalRevenue ?? 0, 100);
    case 'buyoutPct': {
      const count = t.delivered + t.cancelled + t.returned;
      return count >= 5 ? ratio(t.delivered, count, 100) : null;
    }
    default: return t[key];
  }
}

type ProductView = {
  rows: OzonAnalyticsRow[];
  enabledColumns: TableColumnKey[];
  pinnedColumns?: TableColumnKey[];
  sort: TableSort | null;
  showTotalsRow?: boolean;
} & AnalyticsContext;

/** Build with the same getters and pinned order as the visible grid. Percentages remain numeric Excel percentages. */
export function productWorksheet(utils: typeof import('xlsx')['utils'], view: ProductView) {
  const cols = orderedProductColumns(view.enabledColumns, view.pinnedColumns);
  const rows = view.sort ? sortRows(view.rows, view.sort, view) : view.rows;
  const labelAt = cols.findIndex((c) => c.unit === 'text');
  const toCell = (col: ColumnDef, value: string | number | null) => {
    if (value === null) return null;
    if (typeof value === 'string') return { t: 's', v: value };
    if (!Number.isFinite(value)) return null;
    const z = col.unit === 'percent' ? '0.00%' : col.unit === 'rub' ? '#,##0.00 "₽"' :
      col.unit === 'days' || col.key === 'salesPerDay' ? '#,##0.00' : '#,##0';
    return { t: 'n', v: col.unit === 'percent' ? value / 100 : value, z };
  };
  const body = rows.map((row) => cols.map((col) => toCell(col, getCellValue(row, col.key, view))));
  if (view.showTotalsRow !== false && rows.length) {
    const totals = computeAnalyticsTotals(rows);
    body.push(cols.map((col, i) => toCell(col, i === labelAt ? 'Итого по строкам' : getTotalValue(totals, col.key, view))));
  }
  const sheet = utils.aoa_to_sheet([cols.map((c) => c.label), ...body]);
  sheet['!cols'] = cols.map((c) => ({ wch: Math.max(c.label.length + 4, c.key === 'name' ? 50 : c.unit === 'text' ? 21 : 16) }));
  if (cols.length && rows.length) {
    sheet['!autofilter'] = { ref: utils.encode_range({ r: 0, c: 0 }, { r: rows.length, c: cols.length - 1 }) };
  }
  return sheet;
}

type DrrTone = 'good' | 'ok' | 'warning' | 'danger';

function drrTone(drr: number | null): DrrTone {
  if (drr === null || drr < 0) return 'ok';
  if (drr < 10) return 'good';
  if (drr < 20) return 'ok';
  if (drr < 50) return 'warning';
  return 'danger';
}

function stockTone(daysOfStock: number | null, stock: number): DrrTone {
  if (stock <= 0) return 'danger';
  if (daysOfStock === null) return 'ok';
  if (daysOfStock < 7) return 'danger';
  if (daysOfStock < 14) return 'warning';
  if (daysOfStock < 30) return 'ok';
  return 'good';
}

const tones: Record<DrrTone, string> = {
  good: 'bg-emerald-50 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-200',
  ok: '',
  warning: 'bg-orange-50 text-orange-800 dark:bg-orange-900/35 dark:text-orange-200',
  danger: 'bg-rose-50 text-rose-800 dark:bg-rose-900/35 dark:text-rose-200',
};

const PREVIEW_W = 200;

function ProductThumb({ url, name }: { url: string | null; name: string }) {
  const [errored, setErrored] = useState(false);
  const [previewStyle, setPreviewStyle] = useState<React.CSSProperties | null>(null);

  function show(e: React.SyntheticEvent<HTMLElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const OFFSET = 12;
    const MAX_H = 220;

    let left = rect.right + OFFSET;
    // Если не влезает справа — показываем слева
    if (left + PREVIEW_W > window.innerWidth - 8) {
      left = rect.left - PREVIEW_W - OFFSET;
    }
    // Вертикально: стараемся выровнять по верху иконки, прижимаем к краям viewport
    let top = rect.top;
    if (top + MAX_H > window.innerHeight - 8) {
      top = window.innerHeight - MAX_H - 8;
    }
    if (top < 8) top = 8;

    setPreviewStyle({ left: Math.max(8, left), top });
  }

  function handleMouseLeave() {
    setPreviewStyle(null);
  }

  if (!url || !/^https:\/\//i.test(url) || errored) {
    return (
      <div
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
        title={name || 'Без изображения'}
      >
        <ImageOff className="h-3 w-3" />
      </div>
    );
  }

  return (
    <>
      <button type="button" className="shrink-0 rounded" aria-label={'Увеличить фото ' + name}
        onMouseEnter={show} onMouseLeave={handleMouseLeave} onFocus={show} onBlur={handleMouseLeave}
        onKeyDown={(e) => { if (e.key === 'Escape') handleMouseLeave(); }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={url}
          alt={name}
          width={28}
          height={28}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setErrored(true)}
          className="h-7 w-7 cursor-zoom-in rounded-md bg-muted object-cover"
        />
      </button>
      {previewStyle &&
        createPortal(
          <div
            className="pointer-events-none fixed z-[9999] overflow-hidden rounded-xl border border-border/50 bg-card shadow-2xl"
            style={{ ...previewStyle, width: PREVIEW_W }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={url}
              alt={name}
              referrerPolicy="no-referrer"
              className="block w-full object-contain"
              style={{ maxHeight: 180 }}
            />
            {name && (
              <div className="border-t border-border/40 px-2.5 py-1.5 text-[11px] leading-snug text-muted-foreground line-clamp-2">
                {name}
              </div>
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

type TableProps = ProductView & {
  onReorderColumns?: (next: TableColumnKey[]) => void;
  onSortChange: (sort: TableSort | null) => void;
  showProductImage?: boolean;
  showDrrColor?: boolean;
  showStockColor?: boolean;
};

function stickyStyle(left: number | undefined, last: boolean): React.CSSProperties {
  return left === undefined ? {} : {
    position: 'sticky', left, zIndex: 2, backgroundColor: 'hsl(var(--card))',
    boxShadow: last ? '2px 0 4px -2px rgb(0 0 0 / 0.14)' : undefined,
  };
}

export function OzonAnalyticsTable(props: TableProps) {
  // Anchor off-screen live regions and drag descriptions inside the scrollport.
  // Otherwise an unpinned SKU column can expand the entire dashboard by several screens.
  return (
    <div className="relative min-h-40 w-full min-w-0 flex-1 overflow-auto focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      role="region" tabIndex={0} aria-label="Товары и итоги по видимым строкам">
      <ProductGrid {...props} />
    </div>
  );
}

function ProductGrid(props: TableProps) {
  const { rows, enabledColumns, pinnedColumns, sort, onSortChange, onReorderColumns } = props;
  const columns = useMemo(() => orderedProductColumns(enabledColumns, pinnedColumns), [enabledColumns, pinnedColumns]);
  const { width } = useBlockSize();
  const [widths, setWidths] = useState<Partial<Record<TableColumnKey, number>>>({});
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const dndId = useId();
  const sorted = sort ? sortRows(rows, sort, props) : rows;
  const totals = useMemo(() => computeAnalyticsTotals(rows), [rows]);
  const labelAt = columns.findIndex((c) => c.unit === 'text');
  const pins = new Set(pinnedColumns);
  const movable = columns.map((c) => c.key).filter((k) => !pins.has(k));
  const sizes = columns.map((col) => widths[col.key] ??
    (col.key === 'name' && width > 0 ? Math.max(116, Math.min(width - 158, col.defaultPx)) : col.defaultPx));
  const offsets: number[] = [];
  let left = 0;
  for (const [i, col] of columns.entries()) {
    if (!pins.has(col.key) || width <= 0 || left + sizes[i] > width - 146) break;
    offsets.push(left);
    left += sizes[i];
  }

  function dragEnd({ active, over }: DragEndEvent) {
    if (!over || active.id === over.id || !onReorderColumns) return;
    const from = movable.indexOf(active.id as TableColumnKey);
    const to = movable.indexOf(over.id as TableColumnKey);
    if (from < 0 || to < 0) return;
    const order = arrayMove(movable, from, to);
    let index = 0;
    onReorderColumns(enabledColumns.map((key) => pins.has(key) ? key : order[index++]));
  }

  function toggleSort(key: TableColumnKey) {
    if (sort?.key !== key) onSortChange({ key, dir: 'desc' });
    else if (sort.dir === 'desc') onSortChange({ key, dir: 'asc' });
    else onSortChange(null);
  }

  function styleAt(i: number) {
    return stickyStyle(offsets[i], i === offsets.length - 1);
  }

  return (
    <DndContext id={dndId} sensors={sensors} collisionDetection={closestCenter} onDragEnd={dragEnd}>
      <SortableContext items={movable} strategy={horizontalListSortingStrategy}>
        <table className="min-w-full table-fixed border-separate border-spacing-0 text-xs tabular-nums"
          style={{ width: sizes.reduce((total, w) => total + w, 0) }}>
          <caption className="sr-only">Товары Ozon. Сортировка по заголовкам. Итоги по показанным строкам.</caption>
          <colgroup>{columns.map((col, i) => <col key={col.key} style={{ width: sizes[i] }} />)}</colgroup>
          <thead className="sticky top-0 z-10 bg-card">
            <tr>
              {columns.map((col, i) => (
                <Header key={col.key} col={col} width={sizes[i]} sticky={styleAt(i)}
                  direction={sort?.key === col.key ? sort.dir : undefined}
                  draggable={Boolean(onReorderColumns) && movable.length > 1 && !pins.has(col.key)}
                  onSort={() => toggleSort(col.key)}
                  onResize={(next) => setWidths((prev) => ({
                    ...prev, [col.key]: Math.min(600, Math.max(col.minPx, next)),
                  }))} />
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.map((row) => (
              <tr key={row.productId} className="group/row hover:bg-muted/40 focus-within:bg-muted/40">
                {columns.map((col, i) => (
                  <td key={col.key} style={styleAt(i)} className={cn(
                    'border-b border-border/40 px-2.5 py-2 align-middle [overflow-wrap:anywhere]',
                    col.align === 'right' ? 'text-right' : 'text-left',
                  )}>
                    <ProductCell row={row} col={col} view={props} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
          {props.showTotalsRow !== false && sorted.length > 0 && (
            <tfoot className="sticky bottom-0 z-10 bg-card">
              <tr aria-label="Итого по показанным строкам">
                {columns.map((col, i) => (
                  <td key={col.key} style={styleAt(i)}
                    className={cn('border-t border-border bg-card px-2.5 py-2 font-semibold [overflow-wrap:anywhere]',
                      col.align === 'right' ? 'text-right' : 'text-left')}>
                    {i === labelAt ? 'Итого · ' + numeric.format(totals.count)
                      : formatProductValue(getTotalValue(totals, col.key, props), col.unit)}
                  </td>
                ))}
              </tr>
            </tfoot>
          )}
        </table>
      </SortableContext>
    </DndContext>
  );
}

function ProductCell({ row, col, view }: { row: OzonAnalyticsRow; col: ColumnDef; view: TableProps }) {
  const key = col.key;
  const value = getCellValue(row, key, view);
  if (key === 'name') return (
    <div className="flex min-w-0 items-center gap-2">
      {view.showProductImage && <ProductThumb key={row.primaryImage} url={row.primaryImage} name={row.name} />}
      <span className="line-clamp-2 font-medium leading-4" title={row.name}>{row.name || '—'}</span>
    </div>
  );
  if (value === null || value === '') return <span className="text-muted-foreground">—</span>;
  if (typeof value === 'string') return (
    <span className="flex min-w-0 items-center gap-1">
      {key === 'sku' && /^\d+$/.test(value) ?
        <a className="text-blue-700 hover:underline dark:text-blue-300"
          href={'https://www.ozon.ru/product/' + value} target="_blank" rel="noopener noreferrer"
          title="Открыть на Ozon">{value}</a> : <span className="min-w-0">{value}</span>}
      <CopyButton text={value} label={key === 'sku' ? 'SKU' : 'артикул'} />
    </span>
  );
  let title: string | undefined;
  let tone: DrrTone = 'ok';
  const estimate = row.adsCpoAllocRub !== 0 && (key === 'adsCpoAllocRub' || key === 'adsRub' || key === 'drrPct');
  if (estimate) {
    title = 'Прямой расход ' + formatProductValue(row.adsCpcRub, 'rub') +
      ' · оценка CPO ' + formatProductValue(row.adsCpoAllocRub, 'rub');
  }
  if (key === 'drrPct' && view.showDrrColor !== false) tone = drrTone(value);
  if (key === 'stock' || key === 'daysOfStock') {
    const effective = resolveEffectiveDays(row, view.useOzonTurnover ?? true);
    title = key === 'stock' ? 'FBO ' + row.stockMarketplace + ' · FBS ' + row.stockOwn : effective.source;
    if (view.showStockColor !== false) tone = stockTone(effective.days, row.stockMarketplace + row.stockOwn);
  }
  return (
    <span title={title} className={cn(
      tone !== 'ok' && 'rounded px-1.5 py-0.5 font-medium', tones[tone],
      value < 0 && key === 'afterRefundsRub' && 'text-rose-700 dark:text-rose-300',
    )}>
      {estimate && <span aria-label="Оценка">≈ </span>}
      {formatProductValue(value, col.unit)}
    </span>
  );
}

function Header({ col, width, sticky, direction, draggable, onSort, onResize }: {
  col: ColumnDef; width: number; sticky: React.CSSProperties; direction?: TableSort['dir'];
  draggable: boolean; onSort: () => void; onResize: (width: number) => void;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: col.key, disabled: !draggable });
  const resize = useRef<{ x: number; width: number } | null>(null);
  const SortIcon = direction === 'asc' ? ArrowUp : direction === 'desc' ? ArrowDown : ArrowDownUp;
  return (
    <th ref={setNodeRef} scope="col"
      aria-sort={direction === 'desc' ? 'descending' : direction === 'asc' ? 'ascending' : 'none'}
      className="group/col relative border-b border-border bg-card px-1.5 py-1.5 text-[11px] font-medium text-muted-foreground"
      style={{ ...sticky, transform: CSS.Translate.toString(transform), transition, opacity: isDragging ? 0.75 : 1 }}>
      <div className="flex min-w-0 items-center gap-0.5">
        {draggable && (
          <button type="button" {...attributes} {...listeners} className="shrink-0 cursor-grab touch-none rounded py-1 opacity-40 hover:opacity-100 focus-visible:opacity-100"
            aria-label={'Переместить колонку «' + col.label + '»'} title="Изменить порядок колонок">
            <GripVertical className="size-3" aria-hidden />
          </button>
        )}
        <button type="button" onClick={onSort} title={col.hint + ' Сортировка по убыванию, по возрастанию и сброс.'}
          className={cn('flex min-h-7 min-w-0 flex-1 items-center gap-1 rounded leading-4 hover:text-foreground',
            col.align === 'right' ? 'justify-end text-right' : 'text-left', direction && 'text-blue-700 dark:text-blue-300')}>
          <span className="[overflow-wrap:anywhere]">{col.label}</span>
          <SortIcon className={cn('size-3 shrink-0', !direction && 'opacity-50')} aria-hidden />
        </button>
      </div>
      <span role="separator" tabIndex={0} aria-orientation="vertical" aria-label={'Ширина колонки «' + col.label + '»'}
        aria-valuenow={width} aria-valuemin={col.minPx} aria-valuemax={600}
        className="absolute inset-y-0 right-0 w-1.5 cursor-col-resize touch-none hover:bg-primary/15 focus-visible:bg-primary/25"
        onPointerDown={(e) => {
          e.preventDefault();
          resize.current = { x: e.clientX, width };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (resize.current) onResize(resize.current.width + e.clientX - resize.current.x);
        }}
        onLostPointerCapture={() => { resize.current = null; }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault();
            onResize(width + (e.key === 'ArrowRight' ? 12 : -12));
          }
        }}
        onDoubleClick={() => onResize(col.defaultPx)} />
    </th>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [result, setResult] = useState<string | null>(null);
  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(text);
      setResult('Скопировано');
    } catch {
      setResult('Не удалось скопировать');
    }
    window.setTimeout(() => setResult(null), 1500);
  }, [text]);
  return (
    <button type="button" onClick={copy} aria-label={'Скопировать ' + label}
      title={result ?? 'Скопировать ' + label}
      className="shrink-0 rounded p-1 text-muted-foreground opacity-70 hover:bg-muted hover:text-foreground focus-visible:opacity-100">
      {result === 'Скопировано' ? <Check className="size-3 text-emerald-700" /> : <Copy className="size-3" />}
      <span className="sr-only" role="status">{result}</span>
    </button>
  );
}
