// PURPOSE: Блок «Мой магазин» — кастомизируемая таблица товаров с
// настраиваемыми колонками (число/процент/деньги/текст/формула),
// привязками через MyStoreNumberCell (dumb-ячейка без подписки на стор) и
// формулами с защитой от циклов. Большие таблицы виртуализируются (окно строк),
// строки мемоизируются, ввод держит локальный draft (commit на blur) + Excel-протяжка.
// Базируется на структуре unit.ozon-multi-table (sticky шапка/колонки/итоги).
//
// Excel-режим (v0.39.0): тоггл `config.excelMode` включает sheet-style
// редактирование ЛЮБОЙ ячейки (как в блоках «Данные»/«Эксель ячейка»).
//   - per-cell формула = строка `row.values[colId]`, начинающаяся с `=`
//     (тот же контракт, что и `cell.v` в custom.data; XLSX-адаптер уже её
//     сохраняет/читает). Переменные формулы — id колонок ТОЙ ЖЕ строки +
//     `vatPct`/`taxRatePct` (как у колонок-формул), движок — `evalRowFormulas`.
//   - единый `EditSession` (один draft на активную ячейку) между inline-input
//     и formula bar; commit на blur/Enter/Tab, отмена на Escape.
//   - в обычном режиме блок работает как раньше; ячейка с per-cell формулой
//     рендерится read-only (computed + бейдж fx). Формулы редактируются только
//     в Excel-режиме. Формульные КОЛОНКИ остаются column-driven (read-only).
'use client';

import { ConfirmPlanRow } from '@/components/unit-economics/confirm-plan-row';

import { useDashboardSearch } from '../use-block-sources';

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Plus,
  Trash2,
  Copy,
  RotateCcw,
  Store,
  Settings2,
  Eye,
  EyeOff,
  Download,
  GripVertical,
  ArrowUp,
  ArrowDown,
  ArrowDownUp,
  Pin,
  PinOff,
  SlidersHorizontal,
  Check,
  Link2,
  Link2Off,
  FunctionSquare,
  Unlink,
  Table2,
  X,
  AlignLeft,
  AlignCenter,
  AlignRight,
  Sigma,
  Ban,
} from 'lucide-react';
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { z } from 'zod';
import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  closestCenter,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  horizontalListSortingStrategy,
  arrayMove,
  useSortable,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { BlockDef, BlockRenderProps } from '../types';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { UnitCellBindingDialog } from '@/components/unit-economics/unit-cell-binding-dialog';
import { useAllBlockValuesFlat } from '@/lib/unit-economics/use-live-block-values';
import { resolveBindingValue, isBindingActive, hasRemoteBindings } from '@/lib/unit-economics/bindings';
import type { UnitCellBinding } from '@/lib/unit-economics/types';
import { rublesToKopecks } from '@/lib/unit-economics/types';
import { useBlockValuePublisher } from '@/lib/blocks/values';
import { useFormatSettings, formatRublesWithSettings } from '@/lib/format-settings';
import { evalSingleFormula } from '@/lib/unit-economics/store-formula';
import Link from 'next/link';
import { warehouseCostsHref } from '@/lib/stock/cost-window';
import { computeRowValues, isCellFormulaValue, storeForecastTotals, UNKNOWN_VALUE } from '@/lib/unit-economics/my-store-compute';
import {
  OzonImportFromAnalyticsDialog,
  type OzonImportSettings,
} from '@/components/unit-economics/ozon-import-from-analytics-dialog';
import {
  OZON_TO_MY_STORE_COLUMN_MAP,
  mergeStoreObservations,
  type StoreImportSnapshot,
} from '@/lib/unit-economics/ozon-to-my-store';
import { SmartImportDialog } from '@/components/unit-economics/smart-import-dialog';
import type {
  ApplyResult,
  TargetColumn,
  TargetRow,
} from '@/lib/unit-economics/table-import';
import type { AnalyticsContext } from '@/lib/marketplaces/ozon/product-measures';
import type { OzonAnalyticsRow } from '@/lib/blocks/catalog/unit-ozon-analytics-types';
import type { TableColumnKey } from '@/components/unit-economics/ozon-analytics-table';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

const ColumnTypeEnum = z.enum(['number', 'percent', 'money', 'text', 'formula', 'identity']);
type ColumnType = z.infer<typeof ColumnTypeEnum>;

/**
 * id зарезервированных «identity»-колонок (Артикул и Название). Хранятся
 * в `config.columns` наравне с пользовательскими, но рендерятся специально
 * (input на `row.article`/`row.name`, без LinkableNumberCell и без формул).
 */
const IDENTITY_ARTICLE_ID = 'article';
const IDENTITY_NAME_ID = 'name';
const DEFAULT_IDENTITY_COLUMNS = [
  { id: IDENTITY_ARTICLE_ID, label: 'Артикул', type: 'identity' as const, width: 110 },
  { id: IDENTITY_NAME_ID, label: 'Название товара', type: 'identity' as const, width: 220 },
];

function isIdentityCol(col: Column): boolean {
  return col.type === 'identity';
}

/**
 * Цветовая шкала чисел (условное форматирование v0.40.0). Окрашивает ТЕКСТ
 * числа градиентом в зависимости от его значения относительно min/max колонки.
 * `min`/`mid`/`max` — `null`/`undefined` = авто (берётся из реальных данных
 * колонки); число — ручной якорь. `mid` задаёт точку «середины» палитры.
 */
const ColumnScaleSchema = z.object({
  palette: z.enum(['greenRed', 'redGreen', 'heat']).default('greenRed'),
  min: z.number().nullable().optional(),
  mid: z.number().nullable().optional(),
  max: z.number().nullable().optional(),
});
type ColumnScale = z.infer<typeof ColumnScaleSchema>;

const ColumnSchema = z.object({
  id: z.string(),
  label: z.string(),
  type: ColumnTypeEnum.default('number'),
  unit: z.string().optional(),
  default: z.union([z.number(), z.string()]).optional(),
  width: z.number().int().positive().optional(),
  formula: z.string().optional(),
  positive: z.boolean().optional(),
  hidden: z.boolean().optional(),
  /**
   * Знаков после запятой для отображения (Excel-style). `undefined` —
   * наследовать блочную настройку `config.decimals`; число — показывать ДО N
   * знаков (без лишних нулей), переопределяя округление «копеек».
   */
  decimals: z.number().int().min(0).max(6).optional(),
  // ── Вид колонки (v0.40.0) ──
  /** Акцент-цвет колонки (ключ из ACCENT_KEYS). Тинт шапки + обводка + опц. заливка. */
  color: z.string().optional(),
  /** Заливать фон ячеек колонки тинтом акцента. */
  fillCells: z.boolean().optional(),
  /** Цветная обводка колонки (боковые бордеры в цвет акцента). */
  outline: z.boolean().optional(),
  /** Горизонтальное выравнивание содержимого (по умолчанию: число вправо, текст влево). */
  align: z.enum(['left', 'center', 'right']).optional(),
  /** Жирный заголовок колонки. */
  headerBold: z.boolean().optional(),
  // ── Числа (v0.40.0) ──
  /** Цветовая шкала текста числа (условное форматирование). */
  scale: ColumnScaleSchema.optional(),
  /** Префикс значения (например `$`), показывается в ячейке перед числом. */
  prefix: z.string().optional(),
  /** Суффикс значения (например `kg`), показывается в ячейке после числа. */
  suffix: z.string().optional(),
  /** Подсказка-тултип к колонке (показывается на заголовке при наведении). */
  note: z.string().optional(),
  // ── Итоги (v0.40.0) ──
  /** Агрегат в строке «Итого». `undefined`/`none` — без итога. */
  aggregate: z.enum(['none', 'sum', 'avg', 'min', 'max', 'count']).optional(),
});

type Column = z.infer<typeof ColumnSchema>;

const RowSchema = z.object({
  id: z.string(),
  article: z.string().default(''),
  name: z.string().default(''),
  values: z.record(z.string(), z.union([z.number(), z.string()])).default({}),
  ozonProductId: z.string().optional(),
  bindings: z.record(z.string(), z.unknown()).default({}),
});

type Row = z.infer<typeof RowSchema>;

const GlobalSchema = z.object({
  vatPct: z.number().default(0),
  taxRatePct: z.number().default(6),
});
type GlobalParams = z.infer<typeof GlobalSchema>;

function defaultColumns(): Column[] {
  return [
    ...DEFAULT_IDENTITY_COLUMNS,
    { id: 'cost', label: 'Себестоимость', type: 'money', unit: '₽', width: 110 },
    { id: 'packaging', label: 'Упаковка', type: 'money', unit: '₽', width: 90 },
    { id: 'delivery', label: 'Доставка', type: 'money', unit: '₽', width: 90 },
    { id: 'priceRetail', label: 'Розница', type: 'money', unit: '₽', width: 100 },
    { id: 'priceWholesale', label: 'Опт', type: 'money', unit: '₽', width: 100 },
    {
      id: 'marginRetail',
      label: 'Маржа розница',
      type: 'formula',
      unit: '₽',
      width: 110,
      positive: true,
      aggregate: 'avg',
      formula: '=priceRetail - cost - packaging - delivery',
    },
    {
      id: 'marginWholesale',
      label: 'Маржа опт',
      type: 'formula',
      unit: '₽',
      width: 110,
      positive: true,
      formula: '=priceWholesale - cost - packaging - delivery',
    },
    { id: 'salesPerMonth', label: 'Продаж/мес', type: 'number', unit: 'шт', width: 90 },
    { id: 'stock', label: 'Остаток', type: 'number', unit: 'шт', width: 80, aggregate: 'sum' },
    {
      id: 'revenueMonth',
      label: 'План выручки/мес',
      type: 'formula',
      unit: '₽',
      width: 120,
      positive: true,
      aggregate: 'sum',
      formula: '=priceRetail * salesPerMonth',
    },
    {
      id: 'profitMonth',
      label: 'План прибыли/мес',
      type: 'formula',
      unit: '₽',
      width: 120,
      positive: true,
      aggregate: 'sum',
      formula: '=marginRetail * salesPerMonth',
    },
  ];
}

/** Конфиг импорта из Ozon Аналитика (v0.22.0). */
const ImportSourceSchema = z.object({
  blockId: z.string(),
  pageKey: z.string(),
  columns: z.array(z.string()).default([]),
  matchBy: z.enum(['article', 'sku']).default('article'),
  mode: z.enum(['merge', 'replace']).default('merge'),
  syncOnMount: z.boolean().default(false),
  lastImportedAt: z.string().optional(),
  accountId: z.string().optional(),
  accountName: z.string().optional(),
  fromDate: z.string().optional(),
  toDate: z.string().optional(),
  incomplete: z.boolean().optional(),
});

const ConfigSchema = z.object({
  title: z.string().default('Мой магазин'),
  global: GlobalSchema.default(GlobalSchema.parse({})),
  columns: z.array(ColumnSchema).default([]),
  rows: z.array(RowSchema).default([]),
  importSource: ImportSourceSchema.optional(),
  /**
   * id колонок, закреплённых слева (sticky), включая identity-колонки
   * (`'article'`, `'name'`). Pinned-колонки не участвуют в DnD-сортировке.
   * По умолчанию закреплены `article` и `name` — самые важные для идентификации.
   */
  pinnedColumns: z.array(z.string()).default([IDENTITY_ARTICLE_ID, IDENTITY_NAME_ID]),
  /**
   * Excel-режим: sheet-style редактирование любой ячейки (значение/формула)
   * через единый formula bar. Персистится, чтобы «точечная» сессия работы с
   * таблицей переживала перезагрузку. Дефолт `false` — обычный режим.
   */
  excelMode: z.boolean().default(false),
  /**
   * Блочная настройка знаков после запятой (Excel-style, упрощённо).
   * `null`/`undefined` — «Авто» (деньги уважают глобальную настройку «копейки»,
   * прочие — до 2 знаков). Число N — показывать ДО N знаков во всех ячейках
   * (целые остаются без дробной части). Перекрывается per-column `Column.decimals`.
   */
  decimals: z.number().int().min(0).max(6).nullable().optional(),
});

type Config = z.infer<typeof ConfigSchema>;

function makeId(prefix: string): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? `${prefix}_${crypto.randomUUID().slice(0, 8)}`
    : `${prefix}_${Math.random().toString(36).slice(2, 10)}_${Date.now()}`;
}

function emptyRow(): Row {
  return { id: makeId('r'), article: '', name: '', values: {}, bindings: {} };
}

function parseConfig(raw: unknown): Config {
  const parsed = ConfigSchema.safeParse(raw ?? {});
  const cfg = parsed.success ? parsed.data : ConfigSchema.parse({});
  if (cfg.columns.length === 0) cfg.columns = defaultColumns();

  // Migration (v0.24.2): article/name стали полноценными identity-колонками
  // в `config.columns`. Старые конфиги их не содержат — prepend и pin
  // по умолчанию. Уже мигрированные конфиги (с identity внутри columns)
  // пропускаем — уважаем пользовательские настройки pin/hide/width.
  const hasArticleCol = cfg.columns.some((c) => c.id === IDENTITY_ARTICLE_ID);
  const hasNameCol = cfg.columns.some((c) => c.id === IDENTITY_NAME_ID);
  if (!hasArticleCol || !hasNameCol) {
    const prepend: Column[] = [];
    if (!hasArticleCol) prepend.push(DEFAULT_IDENTITY_COLUMNS[0]);
    if (!hasNameCol) prepend.push(DEFAULT_IDENTITY_COLUMNS[1]);
    cfg.columns = [...prepend, ...cfg.columns];
    // Pin identity-колонок по дефолту, сохраняя порядок: article, name, ...existing.
    const pinned = [...cfg.pinnedColumns];
    if (!hasNameCol && !pinned.includes(IDENTITY_NAME_ID)) pinned.unshift(IDENTITY_NAME_ID);
    if (!hasArticleCol && !pinned.includes(IDENTITY_ARTICLE_ID)) pinned.unshift(IDENTITY_ARTICLE_ID);
    cfg.pinnedColumns = pinned;
  }

  // Migration (v0.40.0): итоги стали конфигурируемыми per-column (`aggregate`).
  // Раньше они были захардкожены под 4 встроенные колонки. Старым конфигам
  // (где `aggregate` ещё undefined) проставляем legacy-агрегаты, чтобы итоги
  // не пропали. Уже заданные пользователем агрегаты не трогаем.
  cfg.columns = cfg.columns.map((c) => {
    if (c.aggregate !== undefined) return c;
    const legacy = LEGACY_AGGREGATES[c.id];
    return legacy ? { ...c, aggregate: legacy } : c;
  });
  return cfg;
}

/** Захардкоженные ранее итоги (до v0.40.0) — для миграции старых конфигов. */
const LEGACY_AGGREGATES: Record<string, Column['aggregate']> = {
  revenueMonth: 'sum',
  profitMonth: 'sum',
  stock: 'sum',
  marginRetail: 'avg',
};

function isMoneyCol(col: Column): boolean {
  return col.type === 'money' || (col.type === 'formula' && (col.unit === '₽' || /руб|rub/i.test(col.unit ?? '')));
}

/**
 * Разрешение числа знаков после запятой для колонки: per-column override →
 * блочная настройка → `null` («Авто»). `null` означает дефолтное поведение
 * (деньги — глобальные «копейки», прочее — до 2 знаков).
 */
function resolveDecimals(col: Column, blockDecimals: number | null | undefined): number | null {
  if (typeof col.decimals === 'number') return col.decimals;
  if (typeof blockDecimals === 'number') return blockDecimals;
  return null;
}

/**
 * `decimals`:
 *  - `null` — дефолт: деньги через глобальные «копейки», процент до 1, прочее до 2;
 *  - число N — показывать ДО N знаков (целые без дробной части), перекрывая округление.
 */
function formatNumber(
  value: number,
  col: Column,
  showKopecks: boolean,
  decimals: number | null,
): string {
  if (!Number.isFinite(value)) return '—';
  if (decimals !== null) {
    const s = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: decimals }).format(value);
    if (isMoneyCol(col)) return `${s} ₽`;
    if (col.type === 'percent') return `${s}%`;
    return s;
  }
  if (isMoneyCol(col)) return formatRublesWithSettings(rublesToKopecks(value), showKopecks);
  if (col.type === 'percent') return `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(value)}%`;
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(value);
}

/** Краткое относительное время для чипа импорта: «сегодня» / «вчера» / «N дн. назад» / дата. */
function formatRelativeTime(iso: string): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  const days = Math.floor((Date.now() - then) / 86_400_000);
  if (days <= 0) return 'сегодня';
  if (days === 1) return 'вчера';
  if (days < 7) return `${days} дн. назад`;
  return new Date(iso).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}

// computeRowValues + isCellFormulaValue вынесены в чистый модуль
// `@/lib/unit-economics/my-store-compute` (тестируется в
// scripts/test-my-store-compute.ts). Здесь они импортируются.

/**
 * Форматирование значения числовой ячейки (деньги — через настройки, суффикс ₽
 * срезаем). `decimals` (число) показывает ДО N знаков, перекрывая округление.
 */
function formatCellValue(
  v: number,
  money: boolean,
  showKopecks: boolean,
  decimals: number | null,
): string {
  if (!Number.isFinite(v)) return '';
  if (decimals !== null) {
    return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: decimals }).format(v);
  }
  if (money) return formatRublesWithSettings(rublesToKopecks(v), showKopecks).replace(/\s?₽$/, '').trim();
  return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(v);
}

/** Парсинг ручного ввода числа ('1 000,5' → 1000.5). */
function parseCellInput(text: string): number {
  const normalized = text.replace(/\s/g, '').replace(',', '.');
  const parsed = Number.parseFloat(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Внешний вид колонки (v0.40.0): акцент-цвет, цветовая шкала, префикс/суффикс.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Палитра акцент-цветов колонки. Ключи статичны (Tailwind НЕ генерирует классы
 * из переменных `bg-${key}-50` — их purge'ит, поэтому классы перечислены
 * литералами). `border` — CSS-цвет для inline-обводки (box-sizing сохраняет
 * ширину, layout не плывёт). Тинты theme-aware через `dark:`-варианты.
 */
const ACCENT_KEYS = [
  'slate',
  'red',
  'orange',
  'amber',
  'green',
  'teal',
  'sky',
  'violet',
  'pink',
] as const;
type AccentKey = (typeof ACCENT_KEYS)[number];

type ColumnAccent = {
  /** Класс кружка-сэмпла в пикере. */
  swatch: string;
  /** Фон + текст заголовка. */
  header: string;
  /** Класс текста метки заголовка (перекрывает text-foreground). */
  headerText: string;
  /** Фон-заливка ячеек (полупрозрачная). */
  cell: string;
  /** CSS-цвет обводки (inline border). */
  border: string;
};

const ACCENT_STYLES: Record<AccentKey, ColumnAccent> = {
  slate: { swatch: 'bg-slate-400', header: 'bg-slate-100 dark:bg-slate-800/50', headerText: 'text-slate-700 dark:text-slate-300', cell: 'bg-slate-100/50 dark:bg-slate-800/25', border: 'rgb(148 163 184)' },
  red: { swatch: 'bg-red-500', header: 'bg-red-50 dark:bg-red-950/40', headerText: 'text-red-700 dark:text-red-300', cell: 'bg-red-50/60 dark:bg-red-950/25', border: 'rgb(248 113 113)' },
  orange: { swatch: 'bg-orange-500', header: 'bg-orange-50 dark:bg-orange-950/40', headerText: 'text-orange-700 dark:text-orange-300', cell: 'bg-orange-50/60 dark:bg-orange-950/25', border: 'rgb(251 146 60)' },
  amber: { swatch: 'bg-amber-500', header: 'bg-amber-50 dark:bg-amber-950/40', headerText: 'text-amber-700 dark:text-amber-300', cell: 'bg-amber-50/60 dark:bg-amber-950/25', border: 'rgb(251 191 36)' },
  green: { swatch: 'bg-green-500', header: 'bg-green-50 dark:bg-green-950/40', headerText: 'text-green-700 dark:text-green-300', cell: 'bg-green-50/60 dark:bg-green-950/25', border: 'rgb(74 222 128)' },
  teal: { swatch: 'bg-teal-500', header: 'bg-teal-50 dark:bg-teal-950/40', headerText: 'text-teal-700 dark:text-teal-300', cell: 'bg-teal-50/60 dark:bg-teal-950/25', border: 'rgb(45 212 191)' },
  sky: { swatch: 'bg-sky-500', header: 'bg-sky-50 dark:bg-sky-950/40', headerText: 'text-sky-700 dark:text-sky-300', cell: 'bg-sky-50/60 dark:bg-sky-950/25', border: 'rgb(56 189 248)' },
  violet: { swatch: 'bg-violet-500', header: 'bg-violet-50 dark:bg-violet-950/40', headerText: 'text-violet-700 dark:text-violet-300', cell: 'bg-violet-50/60 dark:bg-violet-950/25', border: 'rgb(167 139 250)' },
  pink: { swatch: 'bg-pink-500', header: 'bg-pink-50 dark:bg-pink-950/40', headerText: 'text-pink-700 dark:text-pink-300', cell: 'bg-pink-50/60 dark:bg-pink-950/25', border: 'rgb(244 114 182)' },
};

function getColumnAccent(col: Column): ColumnAccent | null {
  if (!col.color) return null;
  return ACCENT_STYLES[col.color as AccentKey] ?? null;
}

/**
 * Inline-стиль цветной обводки колонки. `edge` закрывает рамку сверху (шапка)
 * или снизу (итоги); тело строки — только боковые линии. box-sizing:border-box
 * + фиксированная ширина → добавление бордеров НЕ сдвигает layout.
 */
function outlineStyleFor(col: Column, edge?: 'top' | 'bottom'): React.CSSProperties | undefined {
  const accent = col.outline ? getColumnAccent(col) : null;
  if (!accent) return undefined;
  const s: React.CSSProperties = {
    borderLeft: `1px solid ${accent.border}`,
    borderRight: `1px solid ${accent.border}`,
  };
  if (edge === 'top') s.borderTop = `1px solid ${accent.border}`;
  if (edge === 'bottom') s.borderBottom = `1px solid ${accent.border}`;
  return s;
}

/** 3-стоповые палитры цветовой шкалы: [t=0, t=0.5, t=1] как RGB-триплеты. */
const SCALE_STOPS: Record<ColumnScale['palette'], [number[], number[], number[]]> = {
  // low=красный → mid=янтарный → high=зелёный
  greenRed: [[220, 38, 38], [217, 119, 6], [22, 163, 74]],
  // low=зелёный → mid=янтарный → high=красный
  redGreen: [[22, 163, 74], [217, 119, 6], [220, 38, 38]],
  // low=синий → mid=янтарный → high=красный (тепловая)
  heat: [[37, 99, 235], [217, 119, 6], [220, 38, 38]],
};

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Цвет ТЕКСТА числа по цветовой шкале. Нормализует значение в [0,1] с якорем
 * `mid` (→0.5), интерполирует по 3-стоповой палитре. Возвращает `rgb(...)` или
 * `undefined` (шкала выключена / диапазон вырожден / значение не число).
 * `stat` — авто-диапазон колонки (min/max реальных данных).
 */
function scaleTextColor(
  value: number,
  scale: ColumnScale | undefined,
  stat: { min: number; max: number } | undefined,
): string | undefined {
  if (!scale || !Number.isFinite(value)) return undefined;
  const min = scale.min ?? stat?.min;
  const max = scale.max ?? stat?.max;
  if (min == null || max == null || !(max > min)) return undefined;
  const mid = scale.mid ?? (min + max) / 2;
  let t: number;
  if (value <= mid) {
    const denom = mid - min;
    t = denom > 0 ? (0.5 * (value - min)) / denom : 0;
  } else {
    const denom = max - mid;
    t = denom > 0 ? 0.5 + (0.5 * (value - mid)) / denom : 1;
  }
  t = Math.max(0, Math.min(1, t));
  const [lo, midC, hi] = SCALE_STOPS[scale.palette];
  const [c0, c1, k] = t <= 0.5 ? [lo, midC, t / 0.5] : [midC, hi, (t - 0.5) / 0.5];
  const r = Math.round(lerp(c0[0], c1[0], k));
  const g = Math.round(lerp(c0[1], c1[1], k));
  const b = Math.round(lerp(c0[2], c1[2], k));
  return `rgb(${r}, ${g}, ${b})`;
}

/** Оборачивает форматированное значение в префикс/суффикс колонки. */
function applyAffix(s: string, col: Column): string {
  if (!s) return s;
  return `${col.prefix ?? ''}${s}${col.suffix ?? ''}`;
}

/** Класс выравнивания содержимого ячейки (flex justify). */
function alignJustify(col: Column): string | null {
  if (col.align === 'left') return 'justify-start';
  if (col.align === 'center') return 'justify-center';
  if (col.align === 'right') return 'justify-end';
  return null;
}

/** Класс выравнивания текста для `<input>`/`<span>` (text-align). */
function alignText(col: Column): string | null {
  if (col.align === 'left') return 'text-left';
  if (col.align === 'center') return 'text-center';
  if (col.align === 'right') return 'text-right';
  return null;
}

type AggregateKind = NonNullable<Column['aggregate']>;

/** Метаданные агрегатов для строки «Итого» и модалки. */
const AGG_META: Record<AggregateKind, { label: string; symbol: string }> = {
  none: { label: 'Нет', symbol: '' },
  sum: { label: 'Сумма', symbol: 'Σ' },
  avg: { label: 'Среднее', symbol: '⌀' },
  min: { label: 'Минимум', symbol: '↓' },
  max: { label: 'Максимум', symbol: '↑' },
  count: { label: 'Кол-во', symbol: '#' },
};

/** Чистое вычисление агрегата по массиву чисел. */
function aggregateOf(nums: number[], agg: AggregateKind): number {
  if (agg === 'count') return nums.length;
  if (nums.length === 0) return 0;
  switch (agg) {
    case 'sum':
      return nums.reduce((a, b) => a + b, 0);
    case 'avg':
      return nums.reduce((a, b) => a + b, 0) / nums.length;
    case 'min':
      return Math.min(...nums);
    case 'max':
      return Math.max(...nums);
    default:
      return 0;
  }
}

/** Эффективный агрегат колонки (`undefined` → 'none'). */
function effectiveAggregate(col: Column): AggregateKind {
  return col.aggregate ?? 'none';
}

/** Стабильный пустой ref статистики шкал (когда ни у одной колонки нет scale). */
const EMPTY_SCALE_STATS: Record<string, { min: number; max: number }> = {};

/**
 * Единая сессия редактирования (Excel-режим). Один `draft` шарится между
 * inline-input активной ячейки и formula bar. `isFormula(draft)` = начинается
 * с `=`. `dirty` — был ли draft изменён пользователем (если нет, commit не
 * перезаписывает ячейку → не ломает binding при простом проходе Tab'ом).
 * Зеркалит `EditSession` из custom.data (тот же проверенный паттерн).
 */
type EditSession = {
  rowId: string;
  columnId: string;
  draft: string;
  caretPos: number | null;
  lastFocused: 'inline' | 'bar';
  dirty: boolean;
};

function isFormulaDraft(draft: string): boolean {
  return draft.trim().startsWith('=');
}

/**
 * Стартовый draft ячейки: формула/текст как есть, число → строкой, привязанная
 * ячейка → пусто (печать переопределит привязку). Identity → article/name.
 */
function draftForCell(row: Row, col: Column): string {
  if (col.type === 'identity') {
    return col.id === IDENTITY_ARTICLE_ID ? row.article : row.name;
  }
  const raw = row.values[col.id];
  // Формульная колонка: override — ТОЛЬКО `=`-строка; иначе показываем
  // column-formula для правки. Сырые числа в row.values формульной колонки —
  // осиротевшие, их игнорируем (не показываем как draft).
  if (col.type === 'formula') {
    if (isCellFormulaValue(raw)) return String(raw).trim();
    return col.formula ?? '';
  }
  // Привязанная ячейка → пустой draft (печать переопределит привязку).
  if (isBindingActive(row.bindings[col.id] as UnitCellBinding | undefined)) return '';
  if (typeof raw === 'string') return raw; // per-cell формула / текст
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return '';
}

/**
 * Вставка `text` в draft на позиции каретки. forceFormula добавляет ведущий `=`
 * (вставка переменной/оператора переводит ячейку в режим формулы). Pure.
 */
function insertIntoDraft(
  prev: { draft: string; caretPos: number | null },
  text: string,
  forceFormula = false,
): { draft: string; caretPos: number } {
  let draft = prev.draft;
  let pos = prev.caretPos ?? draft.length;
  if (forceFormula && draft === '') {
    return { draft: `=${text}`, caretPos: text.length + 1 };
  }
  if (forceFormula && !draft.startsWith('=')) {
    draft = `=${draft}`;
    pos += 1;
  }
  pos = Math.max(0, Math.min(pos, draft.length));
  const next = draft.slice(0, pos) + text + draft.slice(pos);
  return { draft: next, caretPos: pos + text.length };
}

/** Высота строки/окна виртуализации. Виртуализируем только большие таблицы. */
const VIRTUALIZE_THRESHOLD = 60;
const ROW_OVERSCAN = 10;

const STICKY_INDEX_W = 32;
const ACTIONS_W = 80;
const HEADER_H = 32;
const ROW_H = 30;
const PIN_SHADOW = '1px 0 0 0 var(--border)';

/** Sticky-сортируемый ключ: `null` (без сортировки) → `desc` → `asc` → `null`. */
type SortDir = 'asc' | 'desc';
type SortState = { key: string; dir: SortDir } | null;

function nextSortState(prev: SortState, key: string): SortState {
  if (!prev || prev.key !== key) return { key, dir: 'desc' };
  if (prev.dir === 'desc') return { key, dir: 'asc' };
  return null;
}

/** Стабильный slug из article для per-row publish-ключей. */
function articleSlug(article: string, fallbackIdx: number): string {
  const cleaned = article
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_а-яё]+/gi, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || `idx${fallbackIdx}`;
}

/**
 * Анализирует зависимости формул.
 * Возвращает Map: colId → список {id, label} формульных колонок, которые его используют.
 * Используется для защиты от удаления колонок, задействованных в расчётах.
 */
function getFormulaUsages(columns: Column[]): Map<string, { id: string; label: string }[]> {
  const usages = new Map<string, { id: string; label: string }[]>();
  const colIdSet = new Set(columns.map((c) => c.id));
  const globalVars = new Set(['vatPct', 'taxRatePct']);
  for (const col of columns) {
    if (col.type !== 'formula' || !col.formula) continue;
    const tokens = col.formula.match(/[a-zA-Z_][a-zA-Z0-9_]*/g) ?? [];
    for (const token of tokens) {
      if (globalVars.has(token) || !colIdSet.has(token)) continue;
      if (!usages.has(token)) usages.set(token, []);
      usages.get(token)!.push({ id: col.id, label: col.label });
    }
  }
  return usages;
}

/**
 * id «встроенных» дефолтных колонок. Если такая колонка используется в формулах —
 * кнопка «Удалить» для неё полностью недоступна (onDelete=null в меню).
 * Пользовательские (не в этом множестве) колонки с зависимостями дают предупреждение,
 * но удаление возможно.
 */
const DEFAULT_COL_IDS = new Set([
  'cost', 'packaging', 'delivery', 'priceRetail', 'priceWholesale',
  'marginRetail', 'marginWholesale', 'salesPerMonth', 'stock',
  'revenueMonth', 'profitMonth',
]);

function RenderMyStoreTable({ instance, onConfigChange }: BlockRenderProps) {
  const config = useMemo(() => parseConfig(instance.config), [instance.config]);
  const liveValues = useAllBlockValuesFlat(config.rows.some(row => hasRemoteBindings(row.bindings)));
  const { settings } = useFormatSettings();
  const showKopecks = settings.showKopecks;
  const [newColumn, setNewColumn] = useState<Column | null>(null);
  const [editingCol, setEditingCol] = useState<string | null>(null);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [smartImportOpen, setSmartImportOpen] = useState(false);
  const [importInProgress, setImportInProgress] = useState(false);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  /** Controlled popover «Параметры» — открывается также по клику на чип НДС. */
  const [paramsOpen, setParamsOpen] = useState(false);
  const [importError, setImportError] = useState('');
  const activeImport = useRef<AbortController | null>(null);
  const noticeTimer = useRef<number | undefined>(undefined);
  const lastSyncRef = useRef('');
  useEffect(() => () => {
    activeImport.current?.abort();
    window.clearTimeout(noticeTimer.current);
  }, []);
  /** Локальный transient sort state — НЕ персистится в config. */
  const [sort, setSort] = useState<SortState>(null);
  /** Колонка, ожидающая подтверждения удаления (задействована в формулах). */
  const [deleteWarnCol, setDeleteWarnCol] = useState<Column | null>(null);
  /**
   * Локальный overlay ширин на время drag-resize. Базовый источник —
   * `Column.width` из config. После mouseup overrides записываются обратно
   * в config (один batched `persist`), а локальный state очищается.
   */
  const [widthOverrides, setWidthOverrides] = useState<Record<string, number>>({});
  const resizingRef = useRef<{ key: string; startX: number; startW: number; minW: number } | null>(null);
  // Виртуализация: ref на скролл-контейнер тела + измерения вьюпорта.
  const scrollRef = useRef<HTMLDivElement>(null);
  const [tableWidth, setTableWidth] = useState(0);
  const [viewport, setViewport] = useState({ scrollTop: 0, height: 0 });
  // Excel-протяжка (task 2): { colId, sourceIdx, hoverIdx } в индексах ВИДИМОГО порядка строк.
  const [fillState, setFillState] = useState<{ colId: string; sourceIdx: number; hoverIdx: number } | null>(null);
  const fillStateRef = useRef(fillState);
  fillStateRef.current = fillState;

  // ── Excel-режим: единая сессия редактирования ─────────────────────────────
  const excelMode = config.excelMode;
  const [session, setSession] = useState<EditSession | null>(null);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  // Refs на активный inline-input ячейки + на input formula bar (куда вернуть
  // focus/каретку после вставки переменной/оператора).
  const inlineInputRef = useRef<HTMLInputElement | null>(null);
  const formulaBarRef = useRef<HTMLInputElement | null>(null);
  // Ref на корневую Card — smart-blur: focus ушёл ВНУТРИ блока → не коммитим.
  const cardRef = useRef<HTMLDivElement | null>(null);
  // Восстановление каретки после programmatic-вставки (useLayoutEffect, до paint).
  const pendingCaretRef = useRef<{ target: 'inline' | 'bar'; caret: number } | null>(null);
  // Намерение клавиатурной навигации (Tab/Enter) — focus-эффект сфокусирует
  // целевую ячейку; при прямом клике namerenie=null → эффект не вмешивается.
  const navFocusRef = useRef<{ rowId: string; colId: string } | null>(null);

  // Стабильный id для DndContext — `useId()` SSR-safe, предотвращает
  // hydration mismatch на ARIA-описании (DndDescribedBy-N).
  const dndId = useId();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
  );

  // Стабильные refs на актуальный config / onConfigChange — чтобы row-колбэки
  // не меняли идентичность на каждый рендер (нужно для React.memo строк и
  // отсутствия лишних ре-рендеров при печати в большой таблице).
  const configRef = useRef(config);
  configRef.current = config;
  const onConfigChangeRef = useRef(onConfigChange);
  onConfigChangeRef.current = onConfigChange;

  const persist = useCallback((patch: Partial<Config>) => {
    onConfigChangeRef.current?.({ ...configRef.current, ...patch } as unknown as Record<string, unknown>);
  }, []);

  /**
   * Merge Ozon-аналитики в текущие columns/rows.
   *  - Колонки: для каждой выбранной Ozon-колонки добавляем в config.columns
   *    запись из OZON_TO_MY_STORE_COLUMN_MAP, если её ещё нет (по id).
   *  - Строки: ключ matchBy (article|sku). Существующая строка → обновить
   *    только values[colId] для импортируемых колонок. Новая строка →
   *    добавить с article/name из Ozon. Mode='replace' → стираем все строки
   *    перед merge.
   */
  const mergeOzonRowsIntoConfig = useCallback(
    (rows: OzonAnalyticsRow[], settingsArg: OzonImportSettings, measures: AnalyticsContext, source: StoreImportSnapshot) => {
      if (settingsArg.mode !== 'replace' && config.importSource?.accountId && config.importSource.accountId !== source.accountId) {
        throw new Error('Таблица связана с другим магазином. Для нового магазина создайте отдельную вкладку.');
      }
      const selected = new Set(settingsArg.columns);
      if (settingsArg.matchBy === 'sku') selected.add('sku');
      const importedKeys = Array.from(selected).filter(
        (k): k is TableColumnKey => Object.hasOwn(OZON_TO_MY_STORE_COLUMN_MAP, k),
      );

      // 1. Подготовим набор новых колонок (только тех, которых ещё нет).
      const existingIds = new Set(config.columns.map((c) => c.id));
      const newColumns: Column[] = [];
      for (const k of importedKeys) {
        const def = OZON_TO_MY_STORE_COLUMN_MAP[k];
        if (existingIds.has(def.id)) continue;
        newColumns.push({
          id: def.id,
          label: def.label,
          type: def.type,
          unit: def.unit,
          width: def.width,
        });
      }
      const nextColumns = [...config.columns, ...newColumns];

      const { rows: nextRows, updated } = mergeStoreObservations({
        current: config.rows, products: rows, keys: importedKeys, previousKeys: config.importSource?.columns ?? [],
        mode: settingsArg.mode, matchBy: settingsArg.matchBy, measures, makeId: () => makeId('r'),
      });

      persist({
        columns: nextColumns,
        rows: nextRows,
        importSource: {
          blockId: settingsArg.blockId,
          pageKey: settingsArg.pageKey,
          columns: importedKeys,
          accountId: source.accountId,
          accountName: source.accountName,
          fromDate: source.fromDate,
          toDate: source.toDate,
          incomplete: !measures.hasPaymentsData,
          matchBy: settingsArg.matchBy,
          mode: 'merge',
          syncOnMount: settingsArg.syncOnMount,
          lastImportedAt: new Date().toISOString(),
        },
      });

      return { rowsCount: updated, columnsAdded: newColumns.length };
    },
    [config.columns, config.rows, config.importSource, persist],
  );

  const dashboardSearch = useDashboardSearch();
  const dateQuery = useRef(dashboardSearch);
  dateQuery.current = dashboardSearch;
  const runOzonImport = useCallback(
    async (settingsArg: OzonImportSettings): Promise<void> => {
      activeImport.current?.abort();
      const request = new AbortController();
      activeImport.current = request;
      setImportInProgress(true);
      setImportError('');
      const original = configRef.current;
      try {
        const res = await fetch('/api/unit-economics/import/ozon-analytics' + dashboardSearch, {
          method: 'POST', signal: request.signal, cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sourceBlockId: settingsArg.blockId, sourcePageKey: settingsArg.pageKey }),
        });
        const data = await res.json();
        if (request.signal.aborted) return;
        if (!res.ok || !data.ok || !data.source || !data.measures || !Array.isArray(data.rows)) {
          throw new Error(data.error ?? 'Не удалось получить данные Ozon.');
        }
        if (configRef.current !== original || dashboardSearch !== dateQuery.current) {
          throw new Error('Таблица или период изменились. Повторите импорт.');
        }
        const stats = mergeOzonRowsIntoConfig(data.rows, settingsArg, data.measures, data.source);
        lastSyncRef.current = JSON.stringify([settingsArg.pageKey, settingsArg.blockId, dashboardSearch]);
        setImportNotice(`Загружено строк · ${stats.rowsCount}`);
        window.clearTimeout(noticeTimer.current);
        noticeTimer.current = window.setTimeout(() => setImportNotice(null), 3500);
      } catch (e) {
        if (request.signal.aborted) return;
        const message = e instanceof Error && !(e instanceof TypeError) ? e.message : 'Не удалось связаться с сервером.';
        setImportError(message);
        throw new Error(message);
      } finally {
        if (!request.signal.aborted) {
          activeImport.current = null;
          setImportInProgress(false);
        }
      }
    },
    [mergeOzonRowsIntoConfig, dashboardSearch],
  );

  const importSource = config.importSource;
  const syncKey = importSource?.syncOnMount
    ? JSON.stringify([importSource.pageKey, importSource.blockId, dashboardSearch])
    : '';
  // An explicit replace is a one-time user action. Automatic refresh must preserve manual rows.
  useEffect(() => {
    if (!syncKey || !importSource || syncKey === lastSyncRef.current) return;
    void runOzonImport({
      ...importSource, mode: 'merge', columns: importSource.columns as TableColumnKey[],
    }).catch(() => { /* The last dated snapshot stays visible with a warning. */ });
    // Re-run for a changed source or period only, never while the user edits a model.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncKey]);

  const updateGlobal = useCallback(
    <K extends keyof GlobalParams>(key: K, value: GlobalParams[K]) => {
      persist({ global: { ...config.global, [key]: value } });
    },
    [config.global, persist],
  );

  const saveColumn = (column: Column, pinned: boolean) => {
    const current = configRef.current;
    const columns = newColumn
      ? [...current.columns, column]
      : current.columns.map((c) => c.id === column.id ? column : c);
    const pins = current.pinnedColumns;
    const pinnedColumns = pinned
      ? (pins.includes(column.id) ? pins : [...pins, column.id])
      : pins.filter(id => id !== column.id);
    persist({ columns, pinnedColumns });
  };

  const updateColumn = useCallback(
    (colId: string, patch: Partial<Column>) => {
      persist({ columns: configRef.current.columns.map(c => c.id === colId ? { ...c, ...patch } : c) });
    },
    [persist],
  );

  const removeColumn = useCallback(
    (colId: string) => {
      persist({
        columns: config.columns.filter((c) => c.id !== colId),
        pinnedColumns: config.pinnedColumns.filter(id => id !== colId),
      });
    },
    [config.columns, config.pinnedColumns, persist],
  );

  /**
   * Зависимости формул — какие формулы ссылаются на каждую колонку.
   * Пересчитывается при изменении `config.columns`.
   */
  const formulaUsages = useMemo(() => getFormulaUsages(config.columns), [config.columns]);

  /**
   * All deletion paths confirm first. Protect built-in formula inputs in both menus.
   */
  const handleDeleteColumn = useCallback((colId: string) => {
    const col = config.columns.find(c => c.id === colId);
    if (!col || isIdentityCol(col) || (DEFAULT_COL_IDS.has(colId) && formulaUsages.get(colId)?.length)) return;
    setDeleteWarnCol(col);
  }, [config.columns, formulaUsages]);

  const handleSmartImport = useCallback(
    (result: ApplyResult, meta: { sourceLabel: string; sourceKind: 'xlsx' | 'block' }) => {
      persist({
        columns: result.columns as unknown as Column[],
        rows: result.rows as unknown as Row[],
      });
      const { columnsAdded, rowsAdded, rowsUpdated } = result.stats;
      setImportNotice(
        `Импорт из «${meta.sourceLabel}»: +${rowsAdded} строк` +
          (rowsUpdated > 0 ? `, обновлено ${rowsUpdated}` : '') +
          (columnsAdded > 0 ? `, +${columnsAdded} колонок` : ''),
      );
      setTimeout(() => setImportNotice(null), 4000);
    },
    [persist],
  );

  const addColumn = useCallback(() => {
    const id = makeId('c');
    const next: Column = {
      id,
      label: 'Новая колонка',
      type: 'number',
      width: 96,
    };
    setNewColumn(next);
  }, []);

  // Row-колбэки читают актуальный config через configRef → стабильны (deps [persist]).
  // Это позволяет React.memo строк не сбрасываться при печати и убирает лаги.
  const updateRow = useCallback(
    (rowId: string, patch: Partial<Row>) => {
      persist({ rows: configRef.current.rows.map((r) => (r.id === rowId ? { ...r, ...patch } : r)) });
    },
    [persist],
  );

  const updateRowValue = useCallback(
    (rowId: string, colId: string, value: number | string) => {
      const row = configRef.current.rows.find((r) => r.id === rowId);
      if (!row) return;
      updateRow(rowId, { values: { ...row.values, [colId]: value } });
    },
    [updateRow],
  );

  const updateRowBinding = useCallback(
    (rowId: string, colId: string, binding: UnitCellBinding | undefined) => {
      const row = configRef.current.rows.find((r) => r.id === rowId);
      if (!row) return;
      const next = { ...row.bindings };
      if (binding?.mode === 'block_ref') next[colId] = binding;
      else delete next[colId];
      const manual = binding?.mode === 'manual' ? binding.fallbackValue : null;
      updateRow(rowId, {
        bindings: next,
        ...(typeof manual === 'number' ? { values: { ...row.values, [colId]: manual } } : {}),
      });
    },
    [updateRow],
  );

  const addRows = useCallback(
    (count: number) => {
      const additions = Array.from({ length: count }, () => emptyRow());
      persist({ rows: [...configRef.current.rows, ...additions] });
    },
    [persist],
  );

  const [removeId, setRemoveId] = useState<string | null>(null);
  const removeRow = useCallback(
    (rowId: string) => {
      persist({ rows: configRef.current.rows.filter((r) => r.id !== rowId) });
    },
    [persist],
  );

  const duplicateRow = useCallback(
    (rowId: string) => {
      const rows = configRef.current.rows;
      const idx = rows.findIndex((r) => r.id === rowId);
      if (idx < 0) return;
      const copy: Row = {
        ...rows[idx],
        id: makeId('r'),
        values: { ...rows[idx].values },
        bindings: { ...rows[idx].bindings },
      };
      const next = [...rows];
      next.splice(idx + 1, 0, copy);
      persist({ rows: next });
    },
    [persist],
  );

  const resetBindings = useCallback(
    (rowId: string) => updateRow(rowId, { bindings: {} }),
    [updateRow],
  );

  /** Открыть модалку привязки для конкретной ячейки (единая на всю таблицу). */
  const [pickerCell, setPickerCell] = useState<{ rowId: string; colId: string } | null>(null);
  // Ref на pickerCell — smart-blur читает актуальное значение, оставаясь стабильным
  // колбэком (иначе открытие пикера ре-рендерит все строки).
  const pickerCellRef = useRef(pickerCell);
  pickerCellRef.current = pickerCell;
  const openPicker = useCallback((rowId: string, colId: string) => {
    setPickerCell({ rowId, colId });
  }, []);

  /**
   * Массовое заполнение колонки одинаковым значением во всех строках.
   * Привязанные ячейки пропускаются — биндинг не ломаем. Текстовые/числовые
   * колонки поддержаны через union; для формульных — bulk fill бессмыслен,
   * UI должен disable-ить кнопку.
   */
  const bulkFillColumn = useCallback(
    (colId: string, value: number | string): { applied: number; skipped: number } => {
      let applied = 0;
      let skipped = 0;
      const nextRows = config.rows.map((r) => {
        // Пропускаем привязанные ячейки И ячейки с per-cell формулой (`=…`) —
        // массовая заливка значением не должна молча затирать ни то, ни другое.
        if (r.bindings[colId] || isCellFormulaValue(r.values[colId])) {
          skipped += 1;
          return r;
        }
        applied += 1;
        return { ...r, values: { ...r.values, [colId]: value } };
      });
      persist({ rows: nextRows });
      return { applied, skipped };
    },
    [config.rows, persist],
  );

  /**
   * Видимые колонки в финальном порядке: сначала pinned (sticky-слева,
   * в порядке `pinnedColumns`), потом остальные в порядке `config.columns`.
   * pinned-id, которых нет в visibleColumns (скрыты / удалены), игнорируются.
   */
  const toggleSort = useCallback((key: string) => {
    setSort((prev) => nextSortState(prev, key));
  }, []);

  /** Явная установка направления сортировки (для пунктов меню). */
  const setExplicitSort = useCallback((key: string, dir: 'asc' | 'desc' | null) => {
    setSort(dir === null ? null : { key, dir });
  }, []);

  const togglePin = useCallback(
    (colId: string) => {
      const exists = config.pinnedColumns.includes(colId);
      const next = exists
        ? config.pinnedColumns.filter((id) => id !== colId)
        : [...config.pinnedColumns, colId];
      persist({ pinnedColumns: next });
    },
    [config.pinnedColumns, persist],
  );

  const handleHeaderDragEnd = useCallback(
    (e: DragEndEvent) => {
      const { active, over } = e;
      if (!over || active.id === over.id) return;
      const activeId = String(active.id);
      const overId = String(over.id);
      // Pinned колонки не двигаются и не принимают drop.
      if (config.pinnedColumns.includes(activeId) || config.pinnedColumns.includes(overId)) return;
      const oldIdx = config.columns.findIndex((c) => c.id === activeId);
      const newIdx = config.columns.findIndex((c) => c.id === overId);
      if (oldIdx < 0 || newIdx < 0) return;
      persist({ columns: arrayMove(config.columns, oldIdx, newIdx) });
    },
    [config.columns, config.pinnedColumns, persist],
  );

  /**
   * Drag-resize колонки. Во время drag обновляется только локальный
   * `widthOverrides` (без `persist`) — без этого был бы шторм записей
   * в config на каждое движение мыши. По `mouseup` один раз обновляем
   * `Column.width` в config и сбрасываем overlay.
   */
  const handleResizeStart = useCallback(
    (e: React.MouseEvent, colId: string) => {
      e.preventDefault();
      e.stopPropagation();
      const col = config.columns.find((c) => c.id === colId);
      if (!col) return;
      resizingRef.current = {
        key: colId,
        startX: e.clientX,
        startW: col.width ?? 96,
        minW: 40,
      };
      const onMove = (ev: MouseEvent) => {
        if (!resizingRef.current) return;
        const delta = ev.clientX - resizingRef.current.startX;
        const newW = Math.max(resizingRef.current.minW, resizingRef.current.startW + delta);
        setWidthOverrides((prev) => ({ ...prev, [resizingRef.current!.key]: newW }));
      };
      const onUp = () => {
        const ref = resizingRef.current;
        resizingRef.current = null;
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        if (ref) {
          setWidthOverrides((prev) => {
            const next = { ...prev };
            const finalW = next[ref.key];
            delete next[ref.key];
            if (typeof finalW === 'number' && finalW !== ref.startW) {
              persist({
                columns: config.columns.map((c) =>
                  c.id === ref.key ? { ...c, width: finalW } : c,
                ),
              });
            }
            return next;
          });
        }
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';
    },
    [config.columns, persist],
  );

  const visibleColumns = useMemo(() => {
    const visibleAll = config.columns.filter((c) => !c.hidden);
    const byId = new Map(visibleAll.map((c) => [c.id, c]));
    const pins = config.pinnedColumns
      .map((id) => byId.get(id))
      .filter((c): c is Column => Boolean(c));
    const pinIds = new Set(pins.map((c) => c.id));
    const rest = visibleAll.filter((c) => !pinIds.has(c.id));
    return [...pins, ...rest];
  }, [config.columns, config.pinnedColumns]);

  const pinnedSet = useMemo(() => new Set(config.pinnedColumns), [config.pinnedColumns]);

  /** id колонок, доступных для DnD (всё кроме pinned). */
  const reorderableIds = useMemo(
    () => visibleColumns.filter((c) => !pinnedSet.has(c.id)).map((c) => c.id),
    [visibleColumns, pinnedSet],
  );

  /** Ширина с учётом локального drag-overlay (для плавного resize). */
  const widthOf = useCallback(
    (col: Column): number => widthOverrides[col.id] ?? col.width ?? 96,
    [widthOverrides],
  );

  /**
   * Cumulative left-offset для подряд идущих pinned колонок, начиная от
   * правого края единственной hardcoded sticky-колонки `#` (`STICKY_INDEX_W`).
   * Identity-колонки (article/name) и dynamic pinned идут вперемешку в
   * `pinnedColumns` — sticky только пока в начале `visibleColumns` все pinned.
   */
  const stickyOffsets = useMemo(() => {
    const map = new Map<string, number>();
    let acc = STICKY_INDEX_W;
    for (const col of visibleColumns) {
      if (!pinnedSet.has(col.id) || acc + widthOf(col) > tableWidth - 180) break;
      map.set(col.id, acc);
      acc += widthOf(col);
    }
    return map;
  }, [visibleColumns, pinnedSet, widthOf, tableWidth]);

  /**
   * id ПОСЛЕДНЕЙ pinned колонки (если такие есть). Только она получает
   * PIN_SHADOW справа — иначе тень предыдущей sticky-cell перекрывается
   * фоном следующей и визуально пропадает (был баг до этой переработки).
   * `null` если pinned-колонок нет.
   */
  const lastPinnedId = Array.from(stickyOffsets.keys()).at(-1) ?? null;

  /** Стабильная карта ширин видимых колонок (меняется только при resize/правке колонок). */
  const colWidths = useMemo(() => {
    const m: Record<string, number> = {};
    for (const c of visibleColumns) m[c.id] = widthOf(c);
    return m;
  }, [visibleColumns, widthOf]);

  const formulasMap = useMemo(() => {
    const m: Record<string, string | undefined> = {};
    for (const c of config.columns) if (c.type === 'formula') m[c.id] = c.formula;
    return m;
  }, [config.columns]);

  /**
   * Сигнатура разрешённых block_ref-привязок (`rowId:colId=value;…`). Меняется
   * ТОЛЬКО когда добавили/убрали привязку или изменилось значение источника —
   * не на каждый чужой publish стора и не на каждый keystroke. На неё завязаны
   * `boundByRow`/`computedRows`, поэтому печать в ячейке (или публикации других
   * блоков) не пересчитывают формулы всей таблицы → главный фикс лагов.
   */
  const boundSig = useMemo(() => {
    let sig = '';
    for (const row of config.rows) {
      for (const colId in row.bindings) {
        const binding = row.bindings[colId] as UnitCellBinding | undefined;
        if (binding && binding.mode === 'block_ref') {
          sig += `${row.id}:${colId}=${resolveBindingValue(binding, liveValues)};`;
        }
      }
    }
    return sig;
  }, [config.rows, liveValues]);

  /** rowId → { colId → разрешённое значение привязки }. Стабилен пока стабилен boundSig. */
  const boundByRow = useMemo(() => {
    const m = new Map<string, Record<string, number>>();
    for (const row of configRef.current.rows) {
      let obj: Record<string, number> | undefined;
      for (const colId in row.bindings) {
        const binding = row.bindings[colId] as UnitCellBinding | undefined;
        if (binding && binding.mode === 'block_ref') {
          const v = resolveBindingValue(binding, liveValues);
          if (v !== null) (obj ??= {})[colId] = v;
        }
      }
      if (obj) m.set(row.id, obj);
    }
    return m;
    // boundSig инкапсулирует config.rows-привязки + liveValues; этого достаточно.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boundSig]);

  // Keep the last dated snapshot in storage, but never feed its observations to live bindings
  // when an automatic refresh for the effective period has not succeeded.
  const snapshotPending = !!syncKey && (lastSyncRef.current !== syncKey || importInProgress || !!importError);
  const calculationRows = useMemo(() => {
    if (!snapshotPending || !importSource) return config.rows;
    const ids = importSource.columns
      .filter(key => Object.hasOwn(OZON_TO_MY_STORE_COLUMN_MAP, key))
      .map(key => OZON_TO_MY_STORE_COLUMN_MAP[key as TableColumnKey])
      .filter(def => def.type !== 'text')
      .map(def => def.id);
    return config.rows.map(row => {
      const values = { ...row.values };
      for (const id of ids) {
        if (!row.bindings[id] && !isCellFormulaValue(values[id])) values[id] = UNKNOWN_VALUE;
      }
      return { ...row, values };
    });
  }, [snapshotPending, importSource, config.rows]);

  const computedRows = useMemo(() => {
    return calculationRows.map((row) => ({
      row,
      values: computeRowValues(
        row,
        config.columns,
        config.global.vatPct,
        config.global.taxRatePct,
        formulasMap,
        boundByRow.get(row.id),
      ),
    }));
  }, [calculationRows, config.columns, config.global.vatPct, config.global.taxRatePct, formulasMap, boundByRow]);

  /**
   * Авто-диапазоны цветовых шкал: colId → {min,max} по реальным данным колонки.
   * Считается ТОЛЬКО для колонок со `scale` → когда их нет, отдаём стабильный
   * пустой ref (`EMPTY_SCALE_STATS`), и `React.memo(MyStoreRow)` не страдает.
   * Когда шкалы есть, пересчёт на правках/публикациях штатен (как у Excel).
   */
  const scaleStats = useMemo(() => {
    const cols = config.columns.filter(
      (c) => c.scale && c.type !== 'text' && c.type !== 'identity',
    );
    if (cols.length === 0) return EMPTY_SCALE_STATS;
    const stats: Record<string, { min: number; max: number }> = {};
    for (const c of cols) {
      let min = Infinity;
      let max = -Infinity;
      for (const { values } of computedRows) {
        const n = Number(values[c.id]);
        if (Number.isFinite(n)) {
          if (n < min) min = n;
          if (n > max) max = n;
        }
      }
      if (min !== Infinity) stats[c.id] = { min, max };
    }
    return stats;
  }, [config.columns, computedRows]);

  /**
   * Сортированные строки. Если `sort=null` — отдаём `computedRows` в исходном
   * порядке. Сортировка применяется ПОСЛЕ расчёта формул и НЕ зависит от
   * totals (агрегаты считаются по `computedRows`).
   *
   * - `article`/`name` — `localeCompare` (ru).
   * - Остальные — числовое сравнение по `values[col.id]`. `'#CYCLE'/'#ERR'`
   *   и пустые/non-finite значения уходят в конец независимо от направления.
   */
  const sortedComputedRows = useMemo(() => {
    if (!sort) return computedRows;
    const colsById = new Map(config.columns.map((c) => [c.id, c]));
    const isTextSort = sort.key === 'article' || sort.key === 'name' || colsById.get(sort.key)?.type === 'text';
    const next = [...computedRows];
    next.sort((a, b) => {
      let av: string | number = 0;
      let bv: string | number = 0;
      if (sort.key === 'article') {
        av = a.row.article;
        bv = b.row.article;
      } else if (sort.key === 'name') {
        av = a.row.name;
        bv = b.row.name;
      } else {
        av = a.values[sort.key];
        bv = b.values[sort.key];
      }
      const aBad =
        av === undefined ||
        av === null ||
        av === '' ||
        av === '#CYCLE' ||
        av === '#ERR' ||
        (typeof av === 'number' && !Number.isFinite(av));
      const bBad =
        bv === undefined ||
        bv === null ||
        bv === '' ||
        bv === '#CYCLE' ||
        bv === '#ERR' ||
        (typeof bv === 'number' && !Number.isFinite(bv));
      if (aBad && bBad) return 0;
      if (aBad) return 1;
      if (bBad) return -1;
      if (isTextSort) {
        const as = String(av);
        const bs = String(bv);
        return sort.dir === 'asc' ? as.localeCompare(bs, 'ru') : bs.localeCompare(as, 'ru');
      }
      const na = Number(av);
      const nb = Number(bv);
      return sort.dir === 'asc' ? na - nb : nb - na;
    });
    return next;
  }, [computedRows, sort, config.columns]);

  // ── Виртуализация строк (только для больших таблиц) + drag-fill ──────────
  const sortedRowsRef = useRef(sortedComputedRows);
  sortedRowsRef.current = sortedComputedRows;

  // Измерение высоты вьюпорта тела (ResizeObserver) + слежение за скроллом.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      setTableWidth(el.clientWidth);
      setViewport((v) =>
        v.scrollTop === el.scrollTop && v.height === el.clientHeight
          ? v
          : { scrollTop: el.scrollTop, height: el.clientHeight },
      );
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const onBodyScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    setViewport((v) =>
      v.scrollTop === el.scrollTop && v.height === el.clientHeight
        ? v
        : { scrollTop: el.scrollTop, height: el.clientHeight },
    );
  }, []);

  const totalRows = sortedComputedRows.length;
  const virtualize = totalRows > VIRTUALIZE_THRESHOLD;
  const { startIdx, endIdx } = useMemo(() => {
    if (!virtualize || viewport.height === 0) return { startIdx: 0, endIdx: totalRows };
    // Шапка (HEADER_H) sticky сверху скролл-контейнера → вычитаем из scrollTop.
    const first = Math.max(0, Math.floor((viewport.scrollTop - HEADER_H) / ROW_H) - ROW_OVERSCAN);
    const count = Math.ceil(viewport.height / ROW_H) + ROW_OVERSCAN * 2;
    return { startIdx: first, endIdx: Math.min(totalRows, first + count) };
  }, [virtualize, viewport.scrollTop, viewport.height, totalRows]);
  const topSpacer = startIdx * ROW_H;
  const bottomSpacer = Math.max(0, (totalRows - endIdx) * ROW_H);
  const windowRows = virtualize ? sortedComputedRows.slice(startIdx, endIdx) : sortedComputedRows;

  // Excel-протяжка: копирование значения/привязки исходной ячейки вниз/вверх
  // по колонке (видимый порядок). Формульные/identity-колонки — без хэндла.
  const applyFill = useCallback(
    (fs: { colId: string; sourceIdx: number; hoverIdx: number }) => {
      const rows = sortedRowsRef.current;
      const src = rows[fs.sourceIdx];
      if (!src) return;
      const lo = Math.min(fs.sourceIdx, fs.hoverIdx);
      const hi = Math.max(fs.sourceIdx, fs.hoverIdx);
      if (lo === hi) return;
      const targetIds = new Set<string>();
      for (let i = lo; i <= hi; i++) {
        if (i === fs.sourceIdx) continue;
        const r = rows[i]?.row;
        if (r) targetIds.add(r.id);
      }
      if (targetIds.size === 0) return;
      const srcValue = src.row.values[fs.colId];
      const srcBinding = src.row.bindings[fs.colId];
      const nextRows = configRef.current.rows.map((r) => {
        if (!targetIds.has(r.id)) return r;
        const values = { ...r.values };
        const bindings = { ...r.bindings };
        if (srcBinding) {
          // Привязка — абсолютная ссылка на блок, копируется как есть.
          bindings[fs.colId] = srcBinding;
        } else {
          delete bindings[fs.colId];
          if (srcValue === undefined || srcValue === '') delete values[fs.colId];
          else values[fs.colId] = srcValue;
        }
        return { ...r, values, bindings };
      });
      persist({ rows: nextRows });
    },
    [persist],
  );

  /**
   * Старт протяжки. Document-level listeners (не pointer-capture на хэндле):
   * source-строка может уйти из окна виртуализации при авто-скролле, а хэндл
   * размонтироваться — глобальные слушатели это переживают.
   */
  const startFill = useCallback(
    (sourceIdx: number, colId: string, e: React.PointerEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const initial = { colId, sourceIdx, hoverIdx: sourceIdx };
      fillStateRef.current = initial;
      setFillState(initial);

      const onMove = (ev: PointerEvent) => {
        const fs = fillStateRef.current;
        if (!fs) return;
        // Авто-скролл у кромок — тянуть за пределы вьюпорта.
        const sc = scrollRef.current;
        if (sc) {
          const r = sc.getBoundingClientRect();
          if (ev.clientY < r.top + HEADER_H + 24) sc.scrollTop -= 14;
          else if (ev.clientY > r.bottom - 24) sc.scrollTop += 14;
        }
        let el = document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null;
        while (el && !el.hasAttribute('data-fill-row') && el !== scrollRef.current) el = el.parentElement;
        if (!el || !el.hasAttribute('data-fill-row')) return;
        const idx = Number.parseInt(el.getAttribute('data-fill-row') || '', 10);
        if (!Number.isFinite(idx) || idx === fs.hoverIdx) return;
        const next = { ...fs, hoverIdx: idx };
        fillStateRef.current = next;
        setFillState(next);
      };
      const onUp = () => {
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        const fs = fillStateRef.current;
        if (fs) applyFill(fs);
        fillStateRef.current = null;
        setFillState(null);
      };
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
    },
    [applyFill],
  );

  const fillColId = fillState?.colId ?? null;
  const fillFrom = fillState?.sourceIdx ?? null;
  const fillTo = fillState?.hoverIdx ?? null;

  // ── Excel-режим: контроллер сессии редактирования ─────────────────────────
  // id видимых колонок для навигации Tab/Enter — ВСЕ (включая формульные:
  // per-cell override) и identity (артикул/название).
  const editableColIds = useMemo(() => visibleColumns.map((c) => c.id), [visibleColumns]);
  const editableColsRef = useRef<string[]>(editableColIds);
  editableColsRef.current = editableColIds;

  /** Записать draft активной ячейки в config (без setState). */
  const writeSession = useCallback(
    (s: EditSession) => {
      const rows = configRef.current.rows;
      const row = rows.find((r) => r.id === s.rowId);
      const col = configRef.current.columns.find((c) => c.id === s.columnId);
      if (!row || !col) return;
      if (col.type === 'identity') {
        const patch =
          col.id === IDENTITY_ARTICLE_ID ? { article: s.draft } : { name: s.draft };
        persist({ rows: rows.map((r) => (r.id === s.rowId ? { ...r, ...patch } : r)) });
        return;
      }
      const trimmed = s.draft.trim();

      // Формульная КОЛОНКА: правка ячейки создаёт per-cell override (только эта
      // строка). Override ВСЕГДА хранится как `=`-строка — иначе сырое число не
      // отличить от осиротевшего и оно бы игнорировалось (см. computeRowValues).
      // Привязок у формульных колонок нет (не трогаем bindings).
      if (col.type === 'formula') {
        const nextValues = { ...row.values };
        const colFormula = (col.formula ?? '').trim();
        if (!trimmed || trimmed === '=' || trimmed === colFormula) {
          // Пусто / совпало с column-formula → убираем override (вернётся колоночная)
          // + заодно чистим осиротевшее число, если оно тут осталось.
          delete nextValues[col.id];
        } else if (trimmed.startsWith('=')) {
          nextValues[col.id] = trimmed; // per-cell формула-override
        } else {
          // Жёсткий литерал → оборачиваем как формулу `=N` (нормализуем число),
          // чтобы это был явный override, а не «осиротевшее» число.
          nextValues[col.id] = `=${parseCellInput(trimmed)}`;
        }
        persist({
          rows: rows.map((r) => (r.id === s.rowId ? { ...r, values: nextValues } : r)),
        });
        return;
      }

      const nextValues = { ...row.values };
      const nextBindings = { ...row.bindings };
      // Любой ручной ввод значения/формулы снимает привязку этой ячейки.
      delete nextBindings[col.id];
      if (!trimmed || trimmed === '=') {
        delete nextValues[col.id];
      } else if (trimmed.startsWith('=')) {
        nextValues[col.id] = trimmed; // per-cell формула (строка с `=`)
      } else if (col.type === 'text') {
        nextValues[col.id] = trimmed;
      } else {
        nextValues[col.id] = parseCellInput(trimmed);
      }
      persist({
        rows: rows.map((r) =>
          r.id === s.rowId ? { ...r, values: nextValues, bindings: nextBindings } : r,
        ),
      });
    },
    [persist],
  );

  /** Commit активной сессии (пишет, только если был ввод) + закрыть редактор. */
  const commitSession = useCallback(() => {
    const s = sessionRef.current;
    if (!s) return;
    if (s.dirty) writeSession(s);
    setSession(null);
  }, [writeSession]);

  const cancelEdit = useCallback(() => setSession(null), []);

  /** Активировать ячейку: закоммитить предыдущую и открыть новую сессию. */
  const activateCell = useCallback(
    (rowId: string, colId: string) => {
      const prev = sessionRef.current;
      if (prev && prev.dirty && (prev.rowId !== rowId || prev.columnId !== colId)) {
        writeSession(prev);
      }
      const row = configRef.current.rows.find((r) => r.id === rowId);
      const col = configRef.current.columns.find((c) => c.id === colId);
      if (!row || !col) {
        setSession(null);
        return;
      }
      setSession({
        rowId,
        columnId: colId,
        draft: draftForCell(row, col),
        caretPos: null,
        lastFocused: 'inline',
        dirty: false,
      });
    },
    [writeSession],
  );

  /**
   * Smart-blur: коммитим, ТОЛЬКО если focus уходит из блока полностью. Если
   * остаётся внутри (formula bar, operator toolbar, другая ячейка, picker) —
   * сессию сохраняем. Picker — Radix-портал вне cardRef → отдельная проверка.
   */
  const handleInputBlur = useCallback(
    (e: React.FocusEvent<HTMLInputElement>) => {
      if (pickerCellRef.current) return;
      const related = e.relatedTarget as HTMLElement | null;
      if (related && cardRef.current?.contains(related)) return;
      commitSession();
    },
    [commitSession],
  );

  /** Вставка текста в draft с восстановлением каретки после commit (useLayoutEffect). */
  const insertIntoDraftWithSession = useCallback((text: string, forceFormula = false) => {
    setSession((prev) => {
      if (!prev) return prev;
      const target = prev.lastFocused;
      const input = target === 'bar' ? formulaBarRef.current : inlineInputRef.current;
      const domCaret = input?.selectionStart;
      const caretPos =
        typeof domCaret === 'number' ? domCaret : prev.caretPos ?? prev.draft.length;
      const result = insertIntoDraft({ draft: prev.draft, caretPos }, text, forceFormula);
      pendingCaretRef.current = { target, caret: result.caretPos };
      return { ...prev, draft: result.draft, caretPos: result.caretPos, dirty: true };
    });
  }, []);

  const insertToken = useCallback(
    (token: string) => insertIntoDraftWithSession(token, true),
    [insertIntoDraftWithSession],
  );

  /**
   * Cell-pick (как в Excel/«Данных»): когда редактируется формула, клик по
   * ДРУГОЙ ячейке вставляет id её колонки в формулу (формулы строки-локальные —
   * ссылка по id колонки, не по A1). Активный input при этом не теряет фокус
   * (на ячейке-кнопке `onMouseDown preventDefault`), каретка восстанавливается
   * через `pendingCaretRef`/`useLayoutEffect`.
   */
  const handleCellPick = useCallback(
    (colId: string) => insertIntoDraftWithSession(colId, true),
    [insertIntoDraftWithSession],
  );

  /** Открыть picker привязки для активной ячейки. */
  const openBindingPickerForActive = useCallback(() => {
    const s = sessionRef.current;
    if (!s) return;
    setPickerCell({ rowId: s.rowId, colId: s.columnId });
  }, []);

  /** Очистить активную ячейку (значение + привязка). */
  const clearActiveCell = useCallback(() => {
    const s = sessionRef.current;
    if (!s) return;
    writeSession({ ...s, draft: '', dirty: true });
    setSession(null);
  }, [writeSession]);

  /** Снять привязку активной ячейки, не закрывая редактор. */
  const unlinkActiveCell = useCallback(() => {
    const s = sessionRef.current;
    if (!s) return;
    const rows = configRef.current.rows;
    const row = rows.find((r) => r.id === s.rowId);
    if (!row) return;
    const nextBindings = { ...row.bindings };
    delete nextBindings[s.columnId];
    persist({ rows: rows.map((r) => (r.id === s.rowId ? { ...r, bindings: nextBindings } : r)) });
  }, [persist]);

  /** Навигация Tab/Enter: commit + перейти на ячейку по видимому порядку. */
  const moveActive = useCallback(
    (dRow: number, dCol: number) => {
      const s = sessionRef.current;
      if (!s) return;
      if (s.dirty) writeSession(s);
      const rows = sortedRowsRef.current;
      const cols = editableColsRef.current;
      const rIdx = rows.findIndex((e) => e.row.id === s.rowId);
      const cIdx = cols.indexOf(s.columnId);
      if (rIdx < 0 || cIdx < 0) return;
      let rNext = rIdx;
      let cNext = cIdx;
      if (dCol !== 0) {
        cNext = cIdx + dCol;
        if (cNext >= cols.length) {
          cNext = 0;
          rNext = Math.min(rows.length - 1, rIdx + 1);
        } else if (cNext < 0) {
          cNext = cols.length - 1;
          rNext = Math.max(0, rIdx - 1);
        }
      }
      if (dRow !== 0) rNext = Math.max(0, Math.min(rows.length - 1, rIdx + dRow));
      const targetRow = rows[rNext];
      const targetColId = cols[cNext];
      if (!targetRow || !targetColId) return;
      navFocusRef.current = { rowId: targetRow.row.id, colId: targetColId };
      activateCell(targetRow.row.id, targetColId);
    },
    [writeSession, activateCell],
  );

  /** Общий keydown для inline-input и formula bar. */
  const handleInputKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        moveActive(e.shiftKey ? -1 : 1, 0);
      } else if (e.key === 'Tab') {
        e.preventDefault();
        moveActive(0, e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancelEdit();
      }
    },
    [moveActive, cancelEdit],
  );

  const toggleExcelMode = useCallback(() => {
    const next = !configRef.current.excelMode;
    if (!next) {
      const s = sessionRef.current;
      if (s?.dirty) writeSession(s);
      setSession(null);
    }
    persist({ excelMode: next });
  }, [persist, writeSession]);

  // Стабильные row-колбэки активации/ввода (для React.memo строк).
  const handleCellDraftChange = useCallback((draft: string, caret: number | null) => {
    setSession((prev) =>
      prev ? { ...prev, draft, caretPos: caret, lastFocused: 'inline', dirty: true } : prev,
    );
  }, []);
  const handleCellInlineFocus = useCallback(() => {
    setSession((prev) => (prev ? { ...prev, lastFocused: 'inline' } : prev));
  }, []);

  // Восстановление каретки СИНХРОННО после programmatic-вставки (до paint).
  useLayoutEffect(() => {
    const pending = pendingCaretRef.current;
    if (!pending) return;
    pendingCaretRef.current = null;
    const input = pending.target === 'bar' ? formulaBarRef.current : inlineInputRef.current;
    if (!input) return;
    if (typeof document !== 'undefined' && document.activeElement !== input) input.focus();
    try {
      input.setSelectionRange(pending.caret, pending.caret);
    } catch {
      // ignore
    }
  });

  // Фокус на целевую ячейку после клавиатурной навигации (+ scroll-into-view
  // для виртуализированных таблиц). Прямой клик не ставит navFocusRef → пропуск.
  useEffect(() => {
    const target = navFocusRef.current;
    if (!target) return;
    navFocusRef.current = null;
    const sc = scrollRef.current;
    const idx = sortedRowsRef.current.findIndex((e) => e.row.id === target.rowId);
    if (sc && idx >= 0) {
      const top = HEADER_H + idx * ROW_H;
      const bottom = top + ROW_H;
      if (top - HEADER_H < sc.scrollTop) sc.scrollTop = Math.max(0, top - HEADER_H);
      else if (bottom > sc.scrollTop + sc.clientHeight) sc.scrollTop = bottom - sc.clientHeight;
    }
    let raf = 0;
    let tries = 0;
    const tryFocus = () => {
      const el = sc?.querySelector(
        `[data-cell-input="${target.rowId}|${target.colId}"]`,
      ) as HTMLInputElement | null;
      if (el) {
        el.focus();
        el.select?.();
        return;
      }
      if (tries++ < 6) raf = requestAnimationFrame(tryFocus);
    };
    raf = requestAnimationFrame(tryFocus);
    return () => cancelAnimationFrame(raf);
  }, [session?.rowId, session?.columnId]);

  // Флаш недокоммиченной сессии при размонтировании блока.
  useEffect(
    () => () => {
      const s = sessionRef.current;
      if (s?.dirty) writeSession(s);
    },
    [writeSession],
  );

  const totals = useMemo(() => {
    // Конфигурируемые итоги (v0.40.0): агрегат на колонку (`col.aggregate`).
    // Текстовые колонки поддерживают только count (непустые значения).
    const agg: Record<string, number> = {};
    for (const col of config.columns) {
      const kind = effectiveAggregate(col);
      if (kind === 'none') continue;
      if (col.type === 'text') {
        let count = 0;
        for (const { values } of computedRows) {
          const v = values[col.id];
          if (typeof v === 'string' ? v.trim() !== '' : v != null) count += 1;
        }
        agg[col.id] = count;
        continue;
      }
      const nums: number[] = [];
      for (const { values } of computedRows) {
        const n = Number(values[col.id]);
        if (Number.isFinite(n)) nums.push(n);
      }
      if (kind === 'count' || nums.length === computedRows.length) agg[col.id] = aggregateOf(nums, kind);
    }
    return {
      rowsCount: computedRows.length,
      agg,
      ...storeForecastTotals(computedRows),
    };
  }, [computedRows, config.columns]);

  /**
   * Output для `useBlockValuePublisher`:
   *  - Агрегаты блока (rowsCount, totalRevenue, totalProfit, avgMargin, stockTotal).
   *  - Per-row значения каждой видимой строки: `r_<slug>_<colId>`,
   *    плюс служебные `r_<slug>_article` / `r_<slug>_name`. Это позволяет
   *    другим блокам (KPI, Chart, custom-data formulas) биндиться к
   *    конкретной строке через стандартный picker (он читает `__labels`).
   *  - Money-колонки публикуются в копейках и перечисляются в `__money`.
   *  - Лимит — top-50 строк по `revenueMonth` DESC (защита от взрыва
   *    keys-пространства при тысячах товаров). Slug формируется из
   *    article (или `idx{N}` для пустых article); коллизии разрешаются
   *    суффиксом `_idx`.
   */
  const publisherOutput = useMemo(() => {
    const out: Record<string, number | string | null> = {
      rowsCount: totals.rowsCount,
      totalRevenue: totals.totalRevenue === null ? null : rublesToKopecks(totals.totalRevenue),
      totalProfit: totals.totalProfit === null ? null : rublesToKopecks(totals.totalProfit),
      avgMargin: totals.avgMargin === null ? null : rublesToKopecks(totals.avgMargin),
      stockTotal: totals.stockTotal,
      label: instance.appearance?.title ?? config.title,
    };
    const moneyFields: string[] = ['totalRevenue', 'totalProfit', 'avgMargin'];
    const labelFields: string[] = [
      'rowsCount=Товаров',
      'totalRevenue=Плановая выручка за месяц',
      'totalProfit=Плановая прибыль за месяц',
      'avgMargin=Средняя плановая маржа (₽/шт.)',
      'stockTotal=Сумма остатков',
    ];

    // Top-50 строк по revenueMonth DESC.
    const ranked = computedRows
      .map((entry, idx) => ({
        entry,
        idx,
        revenue: Number(entry.values['revenueMonth'] ?? 0),
      }))
      .sort((a, b) => {
        const aOk = Number.isFinite(a.revenue);
        const bOk = Number.isFinite(b.revenue);
        if (!aOk && !bOk) return 0;
        if (!aOk) return 1;
        if (!bOk) return -1;
        return b.revenue - a.revenue;
      })
      .slice(0, 50);

    const seenSlugs = new Set<string>();
    for (const { entry, idx } of ranked) {
      const { row, values } = entry;
      let slug = articleSlug(row.article, idx);
      if (seenSlugs.has(slug)) slug = `${slug}_${idx}`;
      seenSlugs.add(slug);
      const rowLabel = row.article || row.name || `#${idx + 1}`;

      for (const col of visibleColumns) {
        const key = `r_${slug}_${col.id}`;
        // Identity-колонки: значение приходит напрямую из row.article/row.name,
        // а не из computedRows.values (там их нет). Раньше публиковались
        // отдельной веткой ДО цикла — теперь через единый проход.
        if (col.type === 'identity') {
          out[key] = col.id === IDENTITY_ARTICLE_ID ? row.article || '' : row.name || '';
          labelFields.push(`${key}=${rowLabel} · ${col.label}`);
          continue;
        }
        const raw = values[col.id];
        if (isMoneyCol(col)) moneyFields.push(key);
        if (raw === '#CYCLE' || raw === '#ERR' || raw === UNKNOWN_VALUE) {
          out[key] = null;
        } else if (col.type === 'text') {
          out[key] = typeof raw === 'string' ? raw : String(raw ?? '');
        } else {
          const num = Number(raw);
          if (!Number.isFinite(num)) {
            out[key] = null;
          } else if (isMoneyCol(col)) {
            out[key] = rublesToKopecks(num);
          } else {
            out[key] = num;
          }
        }
        labelFields.push(`${key}=${rowLabel} · ${col.label}`);
      }
    }

    out.__money = moneyFields.join(',');
    out.__labels = labelFields.join(',');
    return out;
  }, [
    totals.rowsCount,
    totals.totalRevenue,
    totals.totalProfit,
    totals.avgMargin,
    totals.stockTotal,
    computedRows,
    visibleColumns,
    instance.appearance?.title,
    config.title,
  ]);

  useBlockValuePublisher(instance.id, publisherOutput);

  const editingColumn = newColumn ?? (editingCol ? config.columns.find((c) => c.id === editingCol) ?? null : null);

  const totalRowWidth =
    STICKY_INDEX_W + visibleColumns.reduce((acc, c) => acc + widthOf(c), 0) + ACTIONS_W;

  // ── Formula bar: данные активной ячейки (Excel-режим) ─────────────────────
  const activeColumn = session ? config.columns.find((c) => c.id === session.columnId) ?? null : null;
  const activeRowEntry = session ? computedRows.find((e) => e.row.id === session.rowId) ?? null : null;
  const activeIsFormula = session ? isFormulaDraft(session.draft) : false;
  const activeIsIdentity = activeColumn?.type === 'identity';
  // Привязка к блоку доступна только для НЕ-identity и НЕ-формульных колонок.
  const activeAllowsBinding =
    !!activeColumn && activeColumn.type !== 'identity' && activeColumn.type !== 'formula';
  const activeIsLinked =
    session && activeRowEntry
      ? isBindingActive(activeRowEntry.row.bindings[session.columnId] as UnitCellBinding | undefined)
      : false;
  // Адрес ячейки для бара: «<артикул|название|#N> · <колонка>».
  const activeAddr = (() => {
    if (!session || !activeColumn || !activeRowEntry) return '';
    const row = activeRowEntry.row;
    const ord = sortedComputedRows.findIndex((e) => e.row.id === session.rowId);
    const rowLabel = row.article || row.name || (ord >= 0 ? `#${ord + 1}` : '#');
    return `${rowLabel} · ${activeColumn.label}`;
  })();
  // Живой предпросмотр результата draft (без коммита) — для «точечной» работы.
  const activePreview: { value: number | string; error: boolean } | null = (() => {
    if (!session || !activeColumn || activeIsIdentity) return null;
    const draft = session.draft.trim();
    if (!draft || draft === '=') return null;
    if (!draft.startsWith('=')) {
      return activeColumn.type === 'text'
        ? { value: draft, error: false }
        : { value: parseCellInput(draft), error: false };
    }
    const scope: Record<string, number | string> = { ...(activeRowEntry?.values ?? {}) };
    delete scope[session.columnId]; // избегаем мнимого self-ref в предпросмотре
    scope.vatPct = config.global.vatPct;
    scope.taxRatePct = config.global.taxRatePct;
    const res = evalSingleFormula(draft, scope);
    return typeof res === 'number'
      ? { value: res, error: false }
      : { value: res, error: true };
  })();
  // Переменные для подсказок formula bar: id колонок (кроме identity) + глобальные.
  const formulaVars = useMemo(() => {
    const vars = config.columns
      .filter((c) => c.type !== 'identity')
      .map((c) => ({ id: c.id, label: c.label }));
    vars.push({ id: 'vatPct', label: 'НДС %' }, { id: 'taxRatePct', label: 'Налог %' });
    return vars;
  }, [config.columns]);

  return (
    <Card ref={cardRef} className="flex h-full flex-col overflow-auto">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-1 text-xs text-muted-foreground">
        <span>Выручка и прибыль за месяц — план по вашим ценам и объёму.</span>
        <Link href={warehouseCostsHref({ accountId: importSource?.accountId || undefined })} className="text-primary hover:underline">Себестоимость на складе</Link>
        {importSource && (
          <span className="break-words">
            Ozon · {importSource.accountName || 'Снимок'}
            {importSource.fromDate && importSource.toDate
              ? ` · ${importSource.fromDate.split('-').reverse().join('.')} – ${importSource.toDate.split('-').reverse().join('.')} (МСК)`
              : ' · даты не сохранены, повторите импорт'}
            {importSource.incomplete && ' · неполные оплаты'}
          </span>
        )}
      </div>
      {importError && <p role="alert" className="px-3 py-1 text-xs text-amber-700 dark:text-amber-400">
        {importError} {snapshotPending ? 'Показатели Ozon временно недоступны.' : 'Сохранены предыдущие данные.'}
      </p>}
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Store className="h-4 w-4 shrink-0 text-muted-foreground" />
          <Input
            value={config.title}
            onChange={(e) => persist({ title: e.target.value })}
            className="h-7 w-44 min-w-0 border-0 bg-transparent px-0 text-sm font-semibold tracking-tight shadow-none focus-visible:ring-0"
          />
          {/* Тихий чип импорта: transient-уведомление, иначе дата последнего импорта. */}
          {importNotice ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
              <Check className="h-3 w-3" /> {importNotice}
            </span>
          ) : config.importSource?.lastImportedAt ? (
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  title="Импорт из Ozon Аналитики"
                  className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border/50 bg-background px-2 py-0.5 text-[10px] text-muted-foreground transition-colors hover:text-foreground"
                >
                  <RotateCcw className="h-2.5 w-2.5" />
                  {formatRelativeTime(config.importSource.lastImportedAt)}
                  {config.importSource.syncOnMount && (
                    <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
                  )}
                </button>
              </PopoverTrigger>
              <PopoverContent align="start" className="w-60 space-y-2 p-3 text-[12px]">
                <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  Импорт из Ozon Аналитики
                </div>
                <div className="text-muted-foreground">
                  {new Date(config.importSource.lastImportedAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })} МСК
                </div>
                {config.importSource.syncOnMount && (
                  <div className="text-[11px] text-sky-600 dark:text-sky-400">
                    Авто-синхронизация включена
                  </div>
                )}
                <Button variant="outline" size="sm" disabled={importInProgress} onClick={() => {
                  if (importSource) void runOzonImport({
                    ...importSource, mode: 'merge', columns: importSource.columns as TableColumnKey[],
                  }).catch(() => { /* inline status */ });
                }}>Обновить данные</Button>
                {importSource?.syncOnMount && (
                  <button type="button" disabled={importInProgress}
                    onClick={() => persist({ importSource: { ...importSource, syncOnMount: false } })}
                    className="text-xs text-muted-foreground hover:text-red-500">
                    Отключить автообновление
                  </button>
                )}
              </PopoverContent>
            </Popover>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            variant={excelMode ? 'default' : 'outline'}
            size="sm"
            onClick={toggleExcelMode}
            title={
              excelMode
                ? 'Excel-режим включён: кликните ячейку и введите значение или = для формулы. Выключить.'
                : 'Excel-режим: точечное редактирование значений и формул в любой ячейке (как в блоках «Данные» / «Эксель ячейка»)'
            }
            aria-pressed={excelMode}
          >
            <Table2 /> Excel
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setSmartImportOpen(true)}
            disabled={importInProgress}
            title="Умный импорт: XLSX-файл, другая таблица или Ozon Аналитика"
          >
            <Download /> Импорт
          </Button>
          <Button variant="outline" size="sm" onClick={() => addColumn()}>
            <Plus /> Колонка
          </Button>
          <Popover open={paramsOpen} onOpenChange={setParamsOpen}>
            <div className="flex items-center gap-1">
              {config.global.vatPct > 0 && (
                <button
                  type="button"
                  onClick={() => setParamsOpen(true)}
                  title="Параметры: НДС / налог"
                  className="inline-flex items-center rounded border border-border/50 bg-background px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-muted-foreground transition-colors hover:text-foreground"
                >
                  НДС {config.global.vatPct}%
                </button>
              )}
              <PopoverTrigger asChild>
                <Button variant="ghost" size="icon" className="h-8 w-8" title="Параметры таблицы">
                  <SlidersHorizontal className="h-4 w-4" />
                </Button>
              </PopoverTrigger>
            </div>
            <PopoverContent align="end" className="w-60 space-y-3 p-3 text-[12px]">
              <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                Параметры
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">НДС, %</span>
                <input
                  type="number"
                  value={config.global.vatPct}
                  step={1}
                  onChange={(e) => updateGlobal('vatPct', Number(e.target.value))}
                  className="h-7 w-20 rounded border border-border/60 bg-background px-1 text-right tabular-nums"
                />
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground">Налог, %</span>
                <input
                  type="number"
                  value={config.global.taxRatePct}
                  step={1}
                  onChange={(e) => updateGlobal('taxRatePct', Number(e.target.value))}
                  className="h-7 w-20 rounded border border-border/60 bg-background px-1 text-right tabular-nums"
                />
              </div>
              {/* Знаки после запятой (упрощённый Excel-формат). «Авто» — деньги
                  округляются по глобальной настройке; число N — показывать до N
                  знаков (целые без дробной части), напр. чтобы видеть 0,5. */}
              <div className="border-t border-border/40 pt-2">
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">Знаков после запятой</span>
                  <div className="flex items-center gap-0.5">
                    {([null, 0, 1, 2, 3] as const).map((d) => {
                      const active = (config.decimals ?? null) === d;
                      return (
                        <button
                          key={String(d)}
                          type="button"
                          onClick={() => persist({ decimals: d })}
                          className={cn(
                            'h-6 min-w-[26px] rounded px-1.5 text-[11px] tabular-nums transition-colors',
                            active
                              ? 'bg-primary text-primary-foreground'
                              : 'border border-border/60 bg-background text-muted-foreground hover:bg-accent',
                          )}
                        >
                          {d === null ? 'Авто' : d}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <p className="text-[10px] leading-snug text-muted-foreground">
                  Дробная часть для всех колонок (напр. 0,5). «Авто» — деньги округляются по
                  глобальной настройке. Колонку можно переопределить отдельно в её настройках.
                </p>
              </div>
              <div className="border-t border-border/40 pt-2 text-[11px] text-muted-foreground">
                Колонок: {config.columns.length} ({config.columns.filter((c) => c.hidden).length} скрыто)
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </div>

      {/* Import notice + live-sync indicator перенесены в шапку (тихий чип). */}

      {/* Formula bar (Excel-режим) — единый input активной ячейки + operator/
          variable toolbar; зеркалит UX блока «Данные». Вне excelMode не виден. */}
      {excelMode && (
        <div className="flex shrink-0 flex-col gap-1 border-b border-border/60 bg-muted/30 px-3 py-1.5">
          {session && activeColumn ? (
            <>
              <div className="flex items-center gap-2">
                <span
                  className="inline-flex h-5 shrink-0 items-center rounded bg-background px-1.5 font-mono text-[10px] font-semibold text-muted-foreground ring-1 ring-border/60"
                  title={activeAddr}
                >
                  <span className="max-w-[180px] truncate">{activeAddr}</span>
                </span>
                {activeIsIdentity ? (
                  <span className="shrink-0 text-[10px] font-semibold text-muted-foreground">Aa</span>
                ) : (
                  <FunctionSquare className="h-3 w-3 shrink-0 text-muted-foreground" />
                )}
                <input
                  ref={formulaBarRef}
                  value={session.draft}
                  onFocus={() =>
                    setSession((prev) => (prev ? { ...prev, lastFocused: 'bar' } : prev))
                  }
                  onChange={(e) =>
                    setSession((prev) =>
                      prev
                        ? {
                            ...prev,
                            draft: e.target.value,
                            caretPos: e.target.selectionStart,
                            lastFocused: 'bar',
                            dirty: true,
                          }
                        : prev,
                    )
                  }
                  onSelect={(e) =>
                    setSession((prev) =>
                      prev
                        ? { ...prev, caretPos: (e.target as HTMLInputElement).selectionStart }
                        : prev,
                    )
                  }
                  onKeyDown={handleInputKeyDown}
                  onBlur={handleInputBlur}
                  placeholder={
                    activeIsIdentity
                      ? 'Текст'
                      : activeIsFormula
                        ? 'Формула: id колонок / клик по ячейке вставит её колонку'
                        : 'Значение, или начните с = для формулы'
                  }
                  className="h-6 min-w-0 flex-1 border-0 bg-transparent p-0 font-mono text-[11px] outline-none focus:ring-0"
                />
                {activePreview && (
                  <span
                    className={cn(
                      'inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 font-mono text-[10px] font-semibold',
                      activePreview.error
                        ? 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300'
                        : 'bg-background text-muted-foreground ring-1 ring-border/60',
                    )}
                    title="Предпросмотр результата"
                  >
                    {!activePreview.error && <span className="text-muted-foreground/60">=</span>}
                    {typeof activePreview.value === 'number'
                      ? formatNumber(activePreview.value, activeColumn, showKopecks, resolveDecimals(activeColumn, config.decimals))
                      : String(activePreview.value)}
                  </span>
                )}
                {activeIsFormula && !activeIsIdentity && (
                  <span className="inline-flex h-5 shrink-0 items-center rounded bg-sky-100 px-1.5 text-[10px] font-semibold text-sky-700 dark:bg-sky-950 dark:text-sky-300">
                    fx
                  </span>
                )}
                {activeIsLinked && (
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={unlinkActiveCell}
                    className="inline-flex h-5 shrink-0 items-center gap-1 rounded bg-muted px-1.5 text-[10px] font-semibold text-muted-foreground transition hover:bg-accent"
                    title="Отвязать ячейку от источника"
                  >
                    <Unlink className="h-2.5 w-2.5" /> отвязать
                  </button>
                )}
                {activeAllowsBinding && (
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={openBindingPickerForActive}
                    className="inline-flex h-5 shrink-0 items-center gap-1 rounded bg-amber-50 px-1.5 text-[10px] font-semibold text-amber-700 transition hover:bg-amber-100 dark:bg-amber-950 dark:text-amber-300"
                    title="Привязать ячейку к источнику (другой блок)"
                  >
                    <Link2 className="h-2.5 w-2.5" /> привязать
                  </button>
                )}
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={clearActiveCell}
                  className="shrink-0 text-muted-foreground transition-colors hover:text-red-500"
                  title="Очистить ячейку"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={commitSession}
                  className="shrink-0 text-muted-foreground transition-colors hover:text-foreground"
                  title="Готово (Enter)"
                  aria-label="Сохранить и закрыть редактор"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
              {/* Operator + variable toolbar — только в режиме формулы для не-identity. */}
              {activeIsFormula && !activeIsIdentity && (
                <div className="flex items-center gap-1 overflow-x-auto">
                  <span className="shrink-0 text-[10px] text-muted-foreground">Вставить:</span>
                  {['+', '-', '*', '/', '(', ')'].map((op) => (
                    <button
                      key={op}
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => insertToken(op)}
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded bg-background font-mono text-[11px] ring-1 ring-border/60 transition hover:bg-accent"
                      title={`Вставить «${op}»`}
                    >
                      {op}
                    </button>
                  ))}
                  <div className="mx-0.5 h-3 w-px shrink-0 bg-border/50" />
                  {formulaVars.map((v) => (
                    <button
                      key={v.id}
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => insertToken(v.id)}
                      className="flex h-5 shrink-0 items-center rounded bg-sky-50 px-1.5 text-[10px] font-medium text-sky-700 transition hover:bg-sky-100 dark:bg-sky-950 dark:text-sky-300 dark:hover:bg-sky-900"
                      title={`Вставить переменную «${v.id}»`}
                    >
                      {v.label}
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
              <Table2 className="h-3.5 w-3.5 shrink-0" />
              <span className="min-w-0">
                Excel-режим. Кликните любую ячейку и введите значение или{' '}
                <code className="rounded bg-background px-1 ring-1 ring-border/50">=</code> для
                формулы (id колонок, <code className="rounded bg-background px-1 ring-1 ring-border/50">vatPct</code>,{' '}
                <code className="rounded bg-background px-1 ring-1 ring-border/50">taxRatePct</code>). Enter/Tab — переход,
                Esc — отмена.
              </span>
            </div>
          )}
        </div>
      )}

      {/* Table */}
      <div ref={scrollRef} onScroll={onBodyScroll} className="min-h-48 flex-1 overflow-auto">
        {computedRows.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 p-12 text-center text-xs text-muted-foreground">
            <p>Здесь будут товары вашего магазина с настраиваемыми формулами.</p>
            <Button size="sm" onClick={() => addRows(1)}>
              <Plus /> Добавить товар
            </Button>
          </div>
        ) : (
          <div className="min-w-full text-[11px]" style={{ minWidth: `${totalRowWidth}px` }}>
            {/* Header row.
                Единственная hardcoded sticky-cell — `#` (счётчик строки), без
                меню. Identity (Артикул, Название) и dynamic-колонки идут через
                единый цикл visibleColumns с DnD-контекстом. Pinned-колонки
                имеют disabled={true} в useSortable → не двигаются, но не
                ломают drop-зоны для unpinned. */}
            <div className="sticky top-0 z-40 flex border-b border-border/70 bg-card">
              <HeaderCell
                width={STICKY_INDEX_W}
                sticky
                stickyLeft={0}
                className="text-center font-semibold text-muted-foreground"
              >
                #
              </HeaderCell>
              <DndContext
                id={dndId}
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragEnd={handleHeaderDragEnd}
              >
                <SortableContext items={reorderableIds} strategy={horizontalListSortingStrategy}>
                  {visibleColumns.map((col) => {
                    const w = widthOf(col);
                    const stickyLeft = stickyOffsets.get(col.id);
                    const isPinned = stickyLeft !== undefined;
                    const isLastPinned = isPinned && col.id === lastPinnedId;
                    // Встроенные колонки, задействованные в формулах — без удаления.
                    // Пользовательские с зависимостями — с предупреждением (через handleDeleteColumn).
                    const colUsages = formulaUsages.get(col.id) ?? [];
                    const canDelete =
                      !isIdentityCol(col) &&
                      !(DEFAULT_COL_IDS.has(col.id) && colUsages.length > 0);
                    const colSortState = sort?.key === col.id ? sort.dir : null;
                    return (
                      <MyStoreSortableHeaderCell
                        key={col.id}
                        col={col}
                        width={w}
                        draggable={!isPinned}
                        stickyLeft={stickyLeft}
                        isLastPinned={isLastPinned}
                        isPinned={isPinned}
                        sortState={colSortState}
                        onSort={() => toggleSort(col.id)}
                        onSetSort={(dir) => setExplicitSort(col.id, dir)}
                        onResizeStart={(e) => handleResizeStart(e, col.id)}
                        onOpenSettings={() => setEditingCol(col.id)}
                        onTogglePin={() => togglePin(col.id)}
                        onToggleHidden={() =>
                          updateColumn(col.id, { hidden: !col.hidden })
                        }
                        onDelete={canDelete ? () => handleDeleteColumn(col.id) : null}
                      />
                    );
                  })}
                </SortableContext>
              </DndContext>
              <HeaderCell width={ACTIONS_W} className="text-center font-semibold text-muted-foreground">
                Действия
              </HeaderCell>
            </div>

            {/* Виртуализация: спейсер сверху + окно строк + спейсер снизу.
                Для таблиц ≤ VIRTUALIZE_THRESHOLD спейсеры = 0 и рендерятся все строки. */}
            {topSpacer > 0 && <div aria-hidden style={{ height: topSpacer }} />}
            {windowRows.map(({ row }, i) => (
              <MyStoreRow
                key={row.id}
                row={row}
                rowIdx={startIdx + i}
                columns={visibleColumns}
                vatPct={config.global.vatPct}
                taxRatePct={config.global.taxRatePct}
                formulasMap={formulasMap}
                boundForRow={boundByRow.get(row.id)}
                widths={colWidths}
                stickyOffsets={stickyOffsets}
                lastPinnedId={lastPinnedId}
                showKopecks={showKopecks}
                blockDecimals={config.decimals}
                scaleStats={scaleStats}
                onUpdateRow={updateRow}
                onUpdateRowValue={updateRowValue}
                onRemoveRow={setRemoveId}
                onDuplicateRow={duplicateRow}
                onResetBindings={resetBindings}
                onOpenPicker={openPicker}
                onFillStart={startFill}
                fillActive={fillState !== null}
                fillColId={fillColId}
                fillFrom={fillFrom}
                fillTo={fillTo}
                excelMode={excelMode}
                activeColId={session?.rowId === row.id ? session.columnId : null}
                sessionDraft={session?.rowId === row.id ? session.draft : null}
                pickMode={activeIsFormula}
                inlineInputRef={inlineInputRef}
                onCellActivate={activateCell}
                onCellPick={handleCellPick}
                onCellDraftChange={handleCellDraftChange}
                onCellInlineFocus={handleCellInlineFocus}
                onCellKeyDown={handleInputKeyDown}
                onCellBlur={handleInputBlur}
              />
            ))}
            {bottomSpacer > 0 && <div aria-hidden style={{ height: bottomSpacer }} />}

            {/* Totals row.
                Лейбл «Итого по N товарам» рендерится в первой видимой identity-
                колонке (если есть) — обычно это Артикул или Название. Если
                identity-колонок нет (пользователь скрыл обе), лейбл уходит в
                ячейку `#`. Остальные identity-cells в totals — пустые. */}
            {(() => {
              const firstIdentity = visibleColumns.find((c) => c.type === 'identity');
              const totalsLabel = `Итого · товаров ${totals.rowsCount}`;
              return (
                <div className="sticky bottom-0 z-[35] flex border-t border-border/70 bg-card text-[11px] font-semibold">
                  <BodyCell
                    width={STICKY_INDEX_W}
                    sticky
                    stickyLeft={0}
                    zIndex={36}
                    className="justify-center text-center text-muted-foreground tabular-nums"
                  >
                    {firstIdentity ? totals.rowsCount : ''}
                  </BodyCell>
                  {visibleColumns.map((col) => {
                    const w = widthOf(col);
                    const stickyLeft = stickyOffsets.get(col.id);
                    const isPinned = stickyLeft !== undefined;
                    const isLastPinned = isPinned && col.id === lastPinnedId;
                    const stickyProps = isPinned
                      ? { sticky: true, stickyLeft, stickyEdge: isLastPinned, zIndex: 36 }
                      : {};
                    // Акцент (заливка/обводка) тянется и в строку итогов; обводка
                    // закрывается снизу (edge='bottom').
                    const accent = getColumnAccent(col);
                    const accentCellCls = col.fillCells && accent ? accent.cell : '';
                    const outlineStyle = outlineStyleFor(col, 'bottom');
                    const justifyCls = alignJustify(col);
                    if (col.type === 'identity') {
                      if (col.id === firstIdentity?.id) {
                        return (
                          <BodyCell key={col.id} width={w} {...stickyProps} className={cn('justify-end px-3 text-muted-foreground', accentCellCls)} accentStyle={outlineStyle}>
                            {totalsLabel}
                          </BodyCell>
                        );
                      }
                      return <BodyCell key={col.id} width={w} {...stickyProps} className={cn('px-1.5', accentCellCls)} accentStyle={outlineStyle} />;
                    }
                    const kind = effectiveAggregate(col);
                    const value = totals.agg[col.id];
                    if (kind === 'none' || value === undefined) {
                      return <BodyCell key={col.id} width={w} {...stickyProps} className={cn('px-1.5', accentCellCls)} accentStyle={outlineStyle} />;
                    }
                    const formatted =
                      kind === 'count'
                        ? new Intl.NumberFormat('ru-RU').format(value)
                        : applyAffix(formatNumber(value, col, showKopecks, resolveDecimals(col, config.decimals)), col);
                    return (
                      <BodyCell
                        key={col.id}
                        width={w}
                        {...stickyProps}
                        className={cn('px-1.5 tabular-nums text-foreground', justifyCls ?? 'justify-end', accentCellCls)}
                        accentStyle={outlineStyle}
                      >
                        <span className="flex min-w-0 items-center gap-1">
                          <span className="text-[9px] font-normal text-muted-foreground/60">{AGG_META[kind].symbol}</span>
                          <span className="truncate">{formatted}</span>
                        </span>
                      </BodyCell>
                    );
                  })}
                  <BodyCell width={ACTIONS_W} className="px-1.5" />
                </div>
              );
            })()}
          </div>
        )}
      </div>

      {/*
        Нижняя панель действий. Левый отступ `pl-[76px]` зарезервирован под
        плавающие круглые кнопки блока (ИИ + Настройки из BlockChrome, которые
        рендерятся в `bottom-1 left-1`) — раньше они перекрывали sticky-футер
        «Итого». Теперь они ложатся в пустую левую зону панели.
      */}
      <div className="flex items-center gap-1.5 border-t border-border/60 bg-muted/20 py-1.5 pl-[76px] pr-3 text-[11px]">
        <span className="mr-0.5 text-muted-foreground">Добавить:</span>
        <Button variant="outline" size="sm" className="h-6 px-2" onClick={() => addRows(1)}>
          <Plus /> 1
        </Button>
        <Button variant="outline" size="sm" className="h-6 px-2" onClick={() => addRows(5)}>
          <Plus /> 5
        </Button>
        <Button variant="outline" size="sm" className="h-6 px-2" onClick={() => addRows(10)}>
          <Plus /> 10
        </Button>
        <span className="ml-auto text-[10px] tabular-nums text-muted-foreground">
          Строк · {totals.rowsCount} · Колонок · {visibleColumns.length}
        </span>
      </div>

      <ConfirmPlanRow
        row={removeId ? config.rows.find(row => row.id === removeId) : undefined}
        onCancel={() => setRemoveId(null)}
        onRemove={removeRow}
      />

      {editingColumn && (
        <ColumnEditDialog
          column={editingColumn}
          creating={!!newColumn}
          pinned={config.pinnedColumns.includes(editingColumn.id)}
          onClose={() => { setEditingCol(null); setNewColumn(null); }}
          onSave={saveColumn}
          onDelete={newColumn || (DEFAULT_COL_IDS.has(editingColumn.id) && formulaUsages.get(editingColumn.id)?.length)
            ? null
            : () => { handleDeleteColumn(editingColumn.id); setEditingCol(null); }}
          onBulkFill={(value) => bulkFillColumn(editingColumn.id, value)}
          aggPreview={(kind) => {
            if (kind === 'none') return null;
            const col = editingColumn;
            if (col.type === 'text') {
              let count = 0;
              for (const { values } of computedRows) {
                const v = values[col.id];
                if (typeof v === 'string' ? v.trim() !== '' : v != null) count += 1;
              }
              return new Intl.NumberFormat('ru-RU').format(count);
            }
            const nums: number[] = [];
            for (const { values } of computedRows) {
              const n = Number(values[col.id]);
              if (Number.isFinite(n)) nums.push(n);
            }
            if (kind !== 'count' && nums.length !== computedRows.length) return '—';
            const val = aggregateOf(nums, kind);
            if (kind === 'count') return new Intl.NumberFormat('ru-RU').format(val);
            return applyAffix(formatNumber(val, col, showKopecks, resolveDecimals(col, config.decimals)), col);
          }}
        />
      )}

      {/* Предупреждение при удалении колонки с формульными зависимостями */}
      {deleteWarnCol && (
        <Dialog open onOpenChange={(o) => !o && setDeleteWarnCol(null)}>
          <DialogContent className="sm:max-w-sm">
            <DialogHeader>
              <DialogTitle>Удалить колонку «{deleteWarnCol.label}»?</DialogTitle>
              <DialogDescription>
                {formulaUsages.get(deleteWarnCol.id)?.length
                  ? 'Удаление этой колонки нарушит расчёты в следующих формулах.'
                  : 'Значения этой колонки больше не будут доступны в расчёте.'}
              </DialogDescription>
            </DialogHeader>
            <ul className="space-y-1 pl-1 text-sm">
              {(formulaUsages.get(deleteWarnCol.id) ?? []).map((u) => (
                <li key={u.id} className="text-amber-700 dark:text-amber-300">
                  •{' '}
                  <strong>{u.label}</strong>{' '}
                  <code className="text-[11px] text-muted-foreground">({u.id})</code>
                </li>
              ))}
            </ul>
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setDeleteWarnCol(null)}>
                Отмена
              </Button>
              <Button
                variant="destructive"
                size="sm"
                onClick={() => {
                  removeColumn(deleteWarnCol.id);
                  setDeleteWarnCol(null);
                }}
              >
                Удалить колонку
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      <SmartImportDialog
        open={smartImportOpen}
        onClose={() => setSmartImportOpen(false)}
        existingColumns={config.columns as unknown as TargetColumn[]}
        existingRows={config.rows as unknown as TargetRow[]}
        makeId={makeId}
        onApply={handleSmartImport}
        onOpenOzon={() => setImportDialogOpen(true)}
      />

      {importDialogOpen && <OzonImportFromAnalyticsDialog
        open={importDialogOpen}
        onClose={() => setImportDialogOpen(false)}
        onImport={runOzonImport}
        initialSettings={
          config.importSource
            ? {
                blockId: config.importSource.blockId,
                pageKey: config.importSource.pageKey,
                columns: config.importSource.columns as TableColumnKey[],
                matchBy: config.importSource.matchBy,
                mode: config.importSource.mode,
                syncOnMount: config.importSource.syncOnMount,
              }
            : undefined
        }
      />}

      {/* Единая модалка привязки ячейки (lifted из ячеек ради перформанса —
          ячейки больше не подписываются на стор сами). */}
      {pickerCell &&
        (() => {
          const row = config.rows.find((r) => r.id === pickerCell.rowId);
          const col = config.columns.find((c) => c.id === pickerCell.colId);
          if (!row || !col) return null;
          const binding = row.bindings[col.id] as UnitCellBinding | undefined;
          return (
            <UnitCellBindingDialog
              open
              onOpenChange={(o) => {
                if (!o) setPickerCell(null);
              }}
              selfBlockId={instance.id}
              fieldLabel={col.label}
              binding={binding}
              money={isMoneyCol(col)}
              currentManualValue={typeof row.values[col.id] === 'number' ? Number(row.values[col.id]) : undefined}
              onSave={(b) => {
                updateRowBinding(row.id, col.id, b);
                setPickerCell(null);
                // Закрываем активную Excel-сессию этой ячейки: значение теперь
                // определяется привязкой, а не draft'ом (иначе commit мог бы
                // перетереть свежую привязку пустым/старым черновиком).
                setSession((prev) =>
                  prev && prev.rowId === row.id && prev.columnId === col.id ? null : prev,
                );
              }}
            />
          );
        })()}
    </Card>
  );
}

function HeaderCell({
  width,
  sticky,
  stickyLeft,
  stickyEdge,
  zIndex,
  className,
  accentStyle,
  children,
}: {
  width: number;
  sticky?: boolean;
  stickyLeft?: number;
  stickyEdge?: boolean;
  zIndex?: number;
  className?: string;
  /** Inline-стиль акцента (заливка/обводка колонки) — мерджится последним. */
  accentStyle?: React.CSSProperties;
  children?: React.ReactNode;
}) {
  return (
    <div
      data-sticky={sticky ? '' : undefined}
      className={cn(
        'group/header flex shrink-0 flex-col justify-center overflow-hidden border-r border-border/40 px-1.5 py-1.5 text-[10px] uppercase tracking-wider text-muted-foreground',
        sticky && 'isolate bg-card',
        className,
      )}
      style={{
        width,
        minWidth: width,
        maxWidth: width,
        height: HEADER_H,
        boxSizing: 'border-box',
        position: sticky ? 'sticky' : undefined,
        left: sticky ? stickyLeft : undefined,
        zIndex: sticky ? zIndex ?? 45 : zIndex,
        boxShadow: stickyEdge ? '1px 0 0 0 var(--border)' : undefined,
        ...accentStyle,
      }}
    >
      {children}
    </div>
  );
}

function BodyCell({
  width,
  sticky,
  stickyLeft,
  stickyEdge,
  zIndex,
  className,
  accentStyle,
  children,
}: {
  width: number;
  sticky?: boolean;
  stickyLeft?: number;
  stickyEdge?: boolean;
  zIndex?: number;
  className?: string;
  /** Inline-стиль акцента (заливка/обводка колонки) — мерджится последним. */
  accentStyle?: React.CSSProperties;
  children?: React.ReactNode;
}) {
  return (
    <div
      data-sticky={sticky ? '' : undefined}
      className={cn(
        'flex shrink-0 items-center overflow-hidden border-r border-border/30',
        sticky && 'isolate bg-card',
        className,
      )}
      style={{
        width,
        minWidth: width,
        maxWidth: width,
        height: ROW_H,
        boxSizing: 'border-box',
        position: sticky ? 'sticky' : undefined,
        left: sticky ? stickyLeft : undefined,
        zIndex: sticky ? zIndex ?? 30 : zIndex,
        boxShadow: stickyEdge ? '1px 0 0 0 var(--border)' : undefined,
        ...accentStyle,
      }}
    >
      {children}
    </div>
  );
}

/** Excel-хэндл протяжки в правом-нижнем углу ячейки. Pointer-capture стартует в startFill. */
function FillHandle({
  onPointerDown,
  active,
}: {
  onPointerDown: (e: React.PointerEvent) => void;
  active: boolean;
}) {
  return (
    <span
      data-fill-handle
      onPointerDown={onPointerDown}
      title="Протянуть значение вниз/вверх по колонке"
      className={cn(
        'absolute bottom-[1px] right-[1px] z-20 h-2 w-2 cursor-crosshair rounded-[1px] bg-primary ring-1 ring-background transition-opacity',
        active ? 'opacity-100' : 'opacity-0 group-hover/cell:opacity-100',
      )}
    />
  );
}

/**
 * Лёгкая числовая ячейка «Моего магазина». В ОТЛИЧИЕ от LinkableNumberCell
 * НЕ подписывается на стор (значение/формат приходят пропсами от родителя —
 * один подписчик на блок) и держит ЛОКАЛЬНЫЙ draft при редактировании: печать
 * не дёргает persist/ре-рендер таблицы, commit — на blur/Enter. Это и есть
 * главный фикс лагов ввода на больших таблицах.
 */
function MyStoreNumberCell({
  manualValue,
  isLinked,
  resolvedValue,
  money,
  showKopecks,
  decimals,
  fieldLabel,
  unit,
  prefix,
  suffix,
  align,
  textColor,
  bindingLabel,
  onCommit,
  onOpenPicker,
}: {
  manualValue: number | null;
  isLinked: boolean;
  resolvedValue: number | null | undefined;
  money: boolean;
  showKopecks: boolean;
  decimals: number | null;
  fieldLabel: string;
  unit?: string;
  /** Префикс/суффикс значения (adornments вокруг input). */
  prefix?: string;
  suffix?: string;
  /** Выравнивание (по умолчанию вправо). */
  align?: 'left' | 'center' | 'right';
  /** Цвет текста из цветовой шкалы (inline). */
  textColor?: string;
  bindingLabel?: string;
  onCommit: (v: number) => void;
  onOpenPicker: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  draftRef.current = draft;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  // Флаш недокоммиченного draft при размонтировании (напр. строка ушла из окна
  // виртуализации во время редактирования) — чтобы не потерять ввод.
  useEffect(
    () => () => {
      if (draftRef.current?.trim()) onCommitRef.current(parseCellInput(draftRef.current));
    },
    [],
  );

  const linkUnavailable = isLinked && (resolvedValue === null || resolvedValue === undefined);
  const display = isLinked
    ? linkUnavailable
      ? '—'
      : formatCellValue(resolvedValue as number, money, showKopecks, decimals)
    : manualValue === null ? '—' : formatCellValue(manualValue, money, showKopecks, decimals);
  const alignCls = align === 'left' ? 'text-left' : align === 'center' ? 'text-center' : 'text-right';
  // Цвет шкалы не применяем, когда показываем '—' (источник недоступен) — там амбер.
  const inlineColor = textColor && !linkUnavailable && draft === null ? textColor : undefined;
  const showAffix = (prefix || suffix) && !isLinked;

  return (
    <div
      className={cn(
        'group/cellnum relative flex h-full items-stretch overflow-hidden rounded border border-transparent text-[12px] transition-colors',
        isLinked ? 'bg-amber-50/60 dark:bg-amber-950/30' : 'bg-transparent',
        'focus-within:border-primary/60 hover:border-border/70',
      )}
      title={
        isLinked
          ? `Привязано: ${bindingLabel ?? 'блок'}${linkUnavailable ? ' (источник недоступен)' : ''}`
          : `Введите ${fieldLabel}${unit ? ', ' + unit : ''}`
      }
    >
      {showAffix && prefix && (
        <span className="flex h-full shrink-0 items-center pl-1.5 text-[11px] text-muted-foreground/70 select-none">
          {prefix}
        </span>
      )}
      <input
        type="text"
        inputMode={isLinked ? undefined : 'decimal'}
        readOnly={isLinked}
        tabIndex={isLinked ? -1 : 0}
        value={draft !== null ? draft : display}
        style={inlineColor ? { color: inlineColor } : undefined}
        onClick={isLinked ? onOpenPicker : undefined}
        onFocus={isLinked ? undefined : () => setDraft(manualValue === null ? '' : String(manualValue))}
        onChange={isLinked ? undefined : (e) => setDraft(e.target.value)}
        onBlur={
          isLinked
            ? undefined
            : () => {
                if (draftRef.current !== null && (manualValue !== null || draftRef.current.trim())) {
                  onCommit(parseCellInput(draftRef.current));
                }
                draftRef.current = null;
                setDraft(null);
              }
        }
        onKeyDown={
          isLinked
            ? undefined
            : (e) => {
                if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur();
                else if (e.key === 'Escape') {
                  draftRef.current = null;
                  setDraft(null);
                  (e.currentTarget as HTMLInputElement).blur();
                }
              }
        }
        className={cn(
          'h-full flex-1 min-w-0 border-0 bg-transparent px-1.5 tabular-nums outline-none placeholder:text-muted-foreground/60',
          alignCls,
          showAffix && prefix && 'pl-0.5',
          showAffix && suffix && 'pr-0.5',
          isLinked && 'cursor-pointer select-none',
          linkUnavailable && 'text-amber-700 dark:text-amber-400',
        )}
      />
      {showAffix && suffix && (
        <span className="flex h-full shrink-0 items-center pr-0.5 text-[11px] text-muted-foreground/70 select-none">
          {suffix}
        </span>
      )}
      <button
        type="button"
        onClick={onOpenPicker}
        title={isLinked ? 'Изменить или отменить привязку' : 'Привязать к блоку'}
        className={cn(
          'flex h-full w-5 shrink-0 items-center justify-center text-muted-foreground transition-colors hover:text-primary',
          isLinked ? 'opacity-100 text-amber-600 dark:text-amber-400' : 'opacity-0 group-hover/cellnum:opacity-100',
        )}
      >
        {isLinked ? <Link2 className="h-3 w-3" /> : <Link2Off className="h-3 w-3" />}
      </button>
    </div>
  );
}

/**
 * Ячейка Excel-режима (sheet-style). Когда активна — controlled `<input>`,
 * привязанный к общему `draft` сессии (родитель). Когда нет — кликабельный
 * дисплей (computed-значение / артикул-название) с бейджами fx (per-cell
 * формула) и Link2 (привязка). Зеркалит `CellTriggerButton`/inline-input из
 * блока «Данные», адаптировано под модель «Моего магазина».
 *
 * `onMouseDown preventDefault` на дисплее — чтобы клик по ячейке не уводил
 * focus с активного input'а раньше времени (commit при переключении делает
 * `activateCell`).
 */
function MyStoreExcelCell({
  col,
  isActive,
  draft,
  displayText,
  isIdentity,
  isLinked,
  hasFormula,
  bindingLabel,
  dataCellInput,
  inputRef,
  placeholder,
  tone,
  textColor,
  pickMode,
  onActivate,
  onPick,
  onDraftChange,
  onInlineFocus,
  onKeyDown,
  onBlur,
}: {
  col: Column;
  isActive: boolean;
  draft: string;
  displayText: string;
  isIdentity: boolean;
  isLinked: boolean;
  hasFormula: boolean;
  bindingLabel?: string;
  dataCellInput: string;
  inputRef?: React.MutableRefObject<HTMLInputElement | null>;
  placeholder?: string;
  /** Подсветка значения (для колонок с `positive` — +/−). */
  tone?: 'positive' | 'negative';
  /** Цвет текста из цветовой шкалы (inline, перекрывает tone). */
  textColor?: string;
  /** Идёт редактирование формулы → клик по этой ячейке вставит её колонку. */
  pickMode: boolean;
  onActivate: () => void;
  onPick: () => void;
  onDraftChange: (draft: string, caret: number | null) => void;
  onInlineFocus: () => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  onBlur: (e: React.FocusEvent<HTMLInputElement>) => void;
}) {
  const leftAlign = isIdentity || col.type === 'text';
  // Выравнивание: явная настройка колонки перекрывает дефолт (текст влево, число вправо).
  const inputAlign = col.align ? alignText(col)! : leftAlign ? 'text-left' : 'text-right';
  const btnJustify = col.align ? alignJustify(col)! : leftAlign ? 'justify-start' : 'justify-end';
  // В режиме формулы клик по НЕ-identity ячейке вставляет id её колонки в формулу
  // (cell-pick), а не активирует ячейку. Identity (артикул/название) — обычная
  // активация (их id не числовые, в формуле бесполезны).
  const isPickTarget = pickMode && !isIdentity;

  if (isActive) {
    return (
      <div className="relative flex h-full items-stretch overflow-hidden rounded border border-primary bg-background ring-1 ring-primary/40">
        <input
          ref={inputRef}
          data-cell-input={dataCellInput}
          type="text"
          inputMode={leftAlign ? undefined : 'decimal'}
          value={draft}
          autoFocus
          onFocus={onInlineFocus}
          onChange={(e) => onDraftChange(e.target.value, e.target.selectionStart)}
          onSelect={(e) =>
            onDraftChange(
              (e.target as HTMLInputElement).value,
              (e.target as HTMLInputElement).selectionStart,
            )
          }
          onKeyDown={onKeyDown}
          onBlur={onBlur}
          placeholder={placeholder}
          className={cn(
            'h-full w-full min-w-0 border-0 bg-transparent px-1.5 font-mono text-[12px] tabular-nums outline-none placeholder:text-muted-foreground/50',
            inputAlign,
          )}
        />
      </div>
    );
  }

  const isErr = displayText === '#CYCLE' || displayText === '#ERR';
  return (
    <button
      type="button"
      onMouseDown={(e) => e.preventDefault()}
      onClick={isPickTarget ? onPick : onActivate}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'F2') {
          e.preventDefault();
          (isPickTarget ? onPick : onActivate)();
        }
      }}
      title={
        isPickTarget
          ? 'Вставить эту колонку в формулу'
          : hasFormula
            ? 'Формула — кликните для правки'
            : isLinked
              ? `Привязано: ${bindingLabel ?? 'блок'}`
              : 'Кликните, чтобы редактировать'
      }
      className={cn(
        'flex h-full w-full min-w-0 items-center gap-1 rounded border border-transparent px-1.5 text-[12px] tabular-nums transition hover:border-border/70',
        btnJustify,
        isPickTarget && 'cursor-cell ring-1 ring-sky-400/60 hover:ring-sky-500',
        isErr
          ? 'text-amber-600 dark:text-amber-400'
          : isLinked
            ? 'bg-amber-50/60 dark:bg-amber-950/30'
            : hasFormula
              ? 'bg-sky-50/50 dark:bg-sky-950/30'
              : '',
      )}
    >
      {isLinked && <Link2 className="h-2.5 w-2.5 shrink-0 text-amber-600 dark:text-amber-400" />}
      {hasFormula && !isLinked && <FunctionSquare className="h-2.5 w-2.5 shrink-0 text-sky-500" />}
      {displayText ? (
        <span
          className={cn(
            'truncate',
            !isErr && !textColor && tone === 'positive' && 'text-emerald-600 dark:text-emerald-400',
            !isErr && !textColor && tone === 'negative' && 'text-red-600 dark:text-red-400',
          )}
          style={!isErr && textColor ? { color: textColor } : undefined}
        >
          {displayText}
        </span>
      ) : (
        <span className="text-muted-foreground/40">—</span>
      )}
    </button>
  );
}

type MyStoreRowProps = {
  row: Row;
  /** Абсолютный индекс в видимом (sorted) порядке — для `#`, data-fill-row и подсветки. */
  rowIdx: number;
  columns: Column[];
  vatPct: number;
  taxRatePct: number;
  formulasMap: Record<string, string | undefined>;
  boundForRow: Record<string, number> | undefined;
  widths: Record<string, number>;
  stickyOffsets: Map<string, number>;
  lastPinnedId: string | null;
  showKopecks: boolean;
  /** Блочная настройка знаков после запятой (per-column перекрывает). */
  blockDecimals: number | null | undefined;
  /**
   * Авто-диапазон цветовых шкал: colId → {min,max} по данным колонки. Стабильный
   * пустой ref когда ни у одной колонки нет шкалы → `React.memo` не страдает.
   */
  scaleStats: Record<string, { min: number; max: number }>;
  onUpdateRow: (rowId: string, patch: Partial<Row>) => void;
  onUpdateRowValue: (rowId: string, colId: string, value: number | string) => void;
  onRemoveRow: (rowId: string) => void;
  onDuplicateRow: (rowId: string) => void;
  onResetBindings: (rowId: string) => void;
  onOpenPicker: (rowId: string, colId: string) => void;
  onFillStart: (sourceIdx: number, colId: string, e: React.PointerEvent) => void;
  fillActive: boolean;
  fillColId: string | null;
  fillFrom: number | null;
  fillTo: number | null;
  /** Excel-режим (sheet-style редактирование любой ячейки). */
  excelMode: boolean;
  /** colId активной ячейки ЭТОЙ строки (или null) — стабилен для мемо. */
  activeColId: string | null;
  /** Draft активной ячейки ЭТОЙ строки (или null). Меняется только у активной строки. */
  sessionDraft: string | null;
  /** Идёт редактирование формулы → клик по ячейке вставляет её колонку (cell-pick). */
  pickMode: boolean;
  /** Общий ref на активный inline-input (родитель восстанавливает каретку/фокус). */
  inlineInputRef: React.MutableRefObject<HTMLInputElement | null>;
  onCellActivate: (rowId: string, colId: string) => void;
  /** Вставить id колонки в активную формулу (cell-pick). */
  onCellPick: (colId: string) => void;
  onCellDraftChange: (draft: string, caret: number | null) => void;
  onCellInlineFocus: () => void;
  onCellKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  onCellBlur: (e: React.FocusEvent<HTMLInputElement>) => void;
};

/**
 * Мемоизированная строка таблицы. Вычисляет свои значения через
 * `computeRowValues` (тот же helper, что и агрегаты) → ре-рендерится ТОЛЬКО
 * когда меняется её `row` (или колонки/привязки), а не на каждый keystroke
 * соседней строки или чужую публикацию стора.
 */
const MyStoreRow = memo(function MyStoreRow({
  row,
  rowIdx,
  columns,
  vatPct,
  taxRatePct,
  formulasMap,
  boundForRow,
  widths,
  stickyOffsets,
  lastPinnedId,
  showKopecks,
  blockDecimals,
  scaleStats,
  onUpdateRow,
  onUpdateRowValue,
  onRemoveRow,
  onDuplicateRow,
  onResetBindings,
  onOpenPicker,
  onFillStart,
  fillActive,
  fillColId,
  fillFrom,
  fillTo,
  excelMode,
  activeColId,
  sessionDraft,
  pickMode,
  inlineInputRef,
  onCellActivate,
  onCellPick,
  onCellDraftChange,
  onCellInlineFocus,
  onCellKeyDown,
  onCellBlur,
}: MyStoreRowProps) {
  // Мемо: при drag-fill меняются только fill*-пропсы — формулы не пересчитываем.
  const values = useMemo(
    () => computeRowValues(row, columns, vatPct, taxRatePct, formulasMap, boundForRow),
    [row, columns, vatPct, taxRatePct, formulasMap, boundForRow],
  );
  const fillLo =
    fillColId !== null && fillFrom !== null && fillTo !== null ? Math.min(fillFrom, fillTo) : null;
  const fillHi = fillLo !== null ? Math.max(fillFrom as number, fillTo as number) : null;

  return (
    <div
      data-fill-row={rowIdx}
      className="group flex border-b border-border/40 transition-colors hover:bg-accent/5"
      style={{ height: ROW_H }}
    >
      <BodyCell
        width={STICKY_INDEX_W}
        sticky
        stickyLeft={0}
        className="justify-center text-center text-muted-foreground tabular-nums"
      >
        {rowIdx + 1}
      </BodyCell>
      {columns.map((col) => {
        const w = widths[col.id] ?? 96;
        const stickyLeft = stickyOffsets.get(col.id);
        const isPinned = stickyLeft !== undefined;
        const isLastPinned = isPinned && col.id === lastPinnedId;
        const stickyProps = isPinned ? { sticky: true, stickyLeft, stickyEdge: isLastPinned } : {};
        const inFill =
          fillColId === col.id && fillLo !== null && rowIdx >= fillLo && rowIdx <= (fillHi as number);
        const fillCls = inFill ? 'bg-primary/5 ring-1 ring-inset ring-primary/40' : '';

        // Акцент колонки (v0.40.0): заливка ячеек + цветная обводка + выравнивание.
        const accent = getColumnAccent(col);
        const accentCellCls = col.fillCells && accent ? accent.cell : '';
        const outlineStyle = outlineStyleFor(col);
        const colStat = scaleStats[col.id];
        const justifyCls = alignJustify(col);
        const textAlignCls = alignText(col);

        // ── Excel-режим: единый sheet-style редактор для ЛЮБОЙ ячейки —
        //    identity / text / number / money / percent / formula (per-cell
        //    override колоночной формулы для одной строки). ──
        if (excelMode) {
          const isActive = activeColId === col.id;
          const isIdentity = col.type === 'identity';
          const isFormulaCol = col.type === 'formula';
          const binding =
            isIdentity || isFormulaCol
              ? undefined
              : (row.bindings[col.id] as UnitCellBinding | undefined);
          const linked = isBindingActive(binding);
          const rawVal = row.values[col.id];
          // fx-бейдж: per-cell формула (`=…`) ИЛИ формульная колонка (значение
          // всегда из формулы — колоночной или per-cell override).
          const cellFormula = isFormulaCol || isCellFormulaValue(rawVal);
          const computed = values[col.id];
          const isErr = computed === '#CYCLE' || computed === '#ERR' || computed === UNKNOWN_VALUE;
          let displayText: string;
          if (isIdentity) {
            displayText = col.id === IDENTITY_ARTICLE_ID ? row.article : row.name;
          } else if (isErr) {
            displayText = computed === UNKNOWN_VALUE ? '—' : String(computed);
          } else if (col.type === 'text') {
            displayText = typeof computed === 'string' ? computed : String(computed ?? '');
          } else {
            const n = Number(computed);
            displayText = Number.isFinite(n)
              ? applyAffix(formatCellValue(n, isMoneyCol(col), showKopecks, resolveDecimals(col, blockDecimals)), col)
              : '';
          }
          // Цветовая шкала текста (перекрывает +/− tone).
          const scaleColor =
            !isErr && !isIdentity && col.type !== 'text' && col.scale
              ? scaleTextColor(Number(computed), col.scale, colStat)
              : undefined;
          let tone: 'positive' | 'negative' | undefined;
          if (!scaleColor && !isErr && col.positive && !isIdentity && col.type !== 'text') {
            const n = Number(computed);
            if (n > 0) tone = 'positive';
            else if (n < 0) tone = 'negative';
          }
          return (
            <BodyCell
              key={col.id}
              width={w}
              {...stickyProps}
              className={cn('group/cell relative p-0.5', fillCls, accentCellCls)}
              accentStyle={outlineStyle}
            >
              <MyStoreExcelCell
                col={col}
                isActive={isActive}
                draft={isActive ? sessionDraft ?? '' : ''}
                displayText={displayText}
                isIdentity={isIdentity}
                isLinked={linked}
                hasFormula={cellFormula}
                bindingLabel={binding?.ref?.label}
                dataCellInput={`${row.id}|${col.id}`}
                inputRef={isActive ? inlineInputRef : undefined}
                placeholder={isIdentity || col.type === 'text' ? col.label : '0'}
                tone={tone}
                textColor={scaleColor}
                pickMode={pickMode}
                onActivate={() => onCellActivate(row.id, col.id)}
                onPick={() => onCellPick(col.id)}
                onDraftChange={onCellDraftChange}
                onInlineFocus={onCellInlineFocus}
                onKeyDown={onCellKeyDown}
                onBlur={onCellBlur}
              />
              {!isIdentity && (
                <FillHandle onPointerDown={(e) => onFillStart(rowIdx, col.id, e)} active={fillActive} />
              )}
            </BodyCell>
          );
        }

        if (col.type === 'identity') {
          const isArticle = col.id === IDENTITY_ARTICLE_ID;
          const value = isArticle ? row.article : row.name;
          return (
            <BodyCell key={col.id} width={w} {...stickyProps} className={cn('p-0', accentCellCls)} accentStyle={outlineStyle}>
              <input
                type="text"
                value={value}
                onChange={(e) =>
                  onUpdateRow(row.id, isArticle ? { article: e.target.value } : { name: e.target.value })
                }
                placeholder={col.label}
                className={cn(
                  'h-full w-full min-w-0 truncate border-0 bg-transparent px-1.5 text-[11px] outline-none placeholder:text-muted-foreground/60',
                  textAlignCls,
                )}
              />
            </BodyCell>
          );
        }

        const raw = values[col.id];
        if (col.type === 'formula') {
          const isErr = raw === '#CYCLE' || raw === '#ERR' || raw === UNKNOWN_VALUE;
          const num = Number(raw);
          const scaleColor = !isErr && col.scale ? scaleTextColor(num, col.scale, colStat) : undefined;
          const positive = !scaleColor && col.positive && num > 0;
          const negative = !scaleColor && col.positive && num < 0;
          return (
            <BodyCell
              key={col.id}
              width={w}
              {...stickyProps}
              className={cn('px-1.5 tabular-nums', justifyCls ?? 'justify-end', accentCellCls)}
              accentStyle={outlineStyle}
            >
              {isErr ? (
                <span className="truncate text-amber-600 dark:text-amber-400" title={String(raw)}>
                  {raw === UNKNOWN_VALUE ? '—' : String(raw)}
                </span>
              ) : (
                <span
                  className={cn(
                    'truncate',
                    positive && 'text-emerald-600 dark:text-emerald-400',
                    negative && 'text-red-600 dark:text-red-400',
                  )}
                  style={scaleColor ? { color: scaleColor } : undefined}
                >
                  {applyAffix(formatNumber(num, col, showKopecks, resolveDecimals(col, blockDecimals)), col)}
                </span>
              )}
            </BodyCell>
          );
        }

        // ── Обычный режим: ячейка с per-cell формулой (`=…`) → read-only computed
        //    + бейдж fx. Правка формулы доступна только в Excel-режиме. ──
        if (isCellFormulaValue(row.values[col.id])) {
          const isErr = raw === '#CYCLE' || raw === '#ERR' || raw === UNKNOWN_VALUE;
          const num = Number(raw);
          const scaleColor =
            !isErr && col.type !== 'text' && col.scale
              ? scaleTextColor(num, col.scale, colStat)
              : undefined;
          const positive = !scaleColor && col.positive && num > 0;
          const negative = !scaleColor && col.positive && num < 0;
          const display = isErr
            ? raw === UNKNOWN_VALUE ? '—' : String(raw)
            : col.type === 'text'
              ? typeof raw === 'string'
                ? raw
                : String(raw ?? '')
              : applyAffix(formatNumber(num, col, showKopecks, resolveDecimals(col, blockDecimals)), col);
          return (
            <BodyCell
              key={col.id}
              width={w}
              {...stickyProps}
              className={cn('group/cell relative px-1.5 tabular-nums', justifyCls ?? 'justify-end', fillCls, accentCellCls)}
              accentStyle={outlineStyle}
            >
              <span
                className="flex min-w-0 items-center gap-1"
                title={`Формула: ${String(row.values[col.id])} · включите Excel-режим для правки`}
              >
                <FunctionSquare className="h-2.5 w-2.5 shrink-0 text-sky-500" />
                <span
                  className={cn(
                    'truncate',
                    isErr
                      ? 'text-amber-600 dark:text-amber-400'
                      : positive
                        ? 'text-emerald-600 dark:text-emerald-400'
                        : negative
                          ? 'text-red-600 dark:text-red-400'
                          : '',
                  )}
                  style={scaleColor ? { color: scaleColor } : undefined}
                >
                  {display}
                </span>
              </span>
              <FillHandle onPointerDown={(e) => onFillStart(rowIdx, col.id, e)} active={fillActive} />
            </BodyCell>
          );
        }

        if (col.type === 'text') {
          const text = typeof raw === 'string' ? raw : String(raw ?? '');
          return (
            <BodyCell key={col.id} width={w} {...stickyProps} className={cn('group/cell relative p-0', fillCls, accentCellCls)} accentStyle={outlineStyle}>
              <input
                type="text"
                value={text}
                onChange={(e) => onUpdateRowValue(row.id, col.id, e.target.value)}
                placeholder={col.label}
                className={cn(
                  'h-full w-full min-w-0 truncate border-0 bg-transparent px-1.5 text-[11px] outline-none placeholder:text-muted-foreground/60',
                  textAlignCls,
                )}
              />
              <FillHandle onPointerDown={(e) => onFillStart(rowIdx, col.id, e)} active={fillActive} />
            </BodyCell>
          );
        }

        // number / money / percent
        const binding = row.bindings[col.id] as UnitCellBinding | undefined;
        const linked = isBindingActive(binding);
        const manualNum = Number(row.values[col.id]);
        const numForScale = linked ? boundForRow?.[col.id] ?? NaN : manualNum;
        const numScaleColor = col.scale ? scaleTextColor(numForScale, col.scale, colStat) : undefined;
        return (
          <BodyCell key={col.id} width={w} {...stickyProps} className={cn('group/cell relative p-0.5', fillCls, accentCellCls)} accentStyle={outlineStyle}>
            <MyStoreNumberCell
              manualValue={raw === UNKNOWN_VALUE ? null : Number.isFinite(manualNum) ? manualNum : 0}
              isLinked={linked}
              resolvedValue={linked ? (boundForRow?.[col.id] ?? null) : undefined}
              money={isMoneyCol(col)}
              showKopecks={showKopecks}
              decimals={resolveDecimals(col, blockDecimals)}
              fieldLabel={col.label}
              unit={col.unit}
              prefix={col.prefix}
              suffix={col.suffix}
              align={col.align}
              textColor={numScaleColor}
              bindingLabel={binding?.ref?.label}
              onCommit={(v) => onUpdateRowValue(row.id, col.id, v)}
              onOpenPicker={() => onOpenPicker(row.id, col.id)}
            />
            <FillHandle onPointerDown={(e) => onFillStart(rowIdx, col.id, e)} active={fillActive} />
          </BodyCell>
        );
      })}
      <BodyCell width={ACTIONS_W} className="justify-center">
        <div className="flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
          <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => onDuplicateRow(row.id)} title="Дублировать">
            <Copy className="h-3 w-3" />
          </Button>
          <Button variant="ghost" size="icon" className="h-6 w-6" onClick={() => onResetBindings(row.id)} title="Сбросить привязки">
            <RotateCcw className="h-3 w-3" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 text-red-600 hover:text-red-700"
            onClick={() => onRemoveRow(row.id)}
            title="Удалить"
          >
            <Trash2 className="h-3 w-3" />
          </Button>
        </div>
      </BodyCell>
    </div>
  );
});

/**
 * Меню действий с колонкой. Открывается кликом или ховером (400ms) на иконку
 * GripVertical, которая появляется в правой части ячейки при hover.
 *
 * DnD FIX (v0.24.3): Используется `PopoverAnchor asChild` вместо
 * `PopoverTrigger asChild`. `PopoverTrigger` добавлял свой `onPointerDown`
 * через Radix, который перехватывал события раньше @dnd-kit/PointerSensor →
 * drag не начинался. `PopoverAnchor` только позиционирует Popover
 * относительно якорного элемента, НЕ добавляя обработчики событий.
 *
 * Когда dnd-kit начинает drag (`isDragging=true`), меню принудительно
 * закрывается через `useEffect`.
 */
function HeaderActionsMenu({
  col,
  isPinned,
  isDragging,
  sortState,
  dragAttributes,
  dragListeners,
  onSetSort,
  onTogglePin,
  onToggleHidden,
  onOpenSettings,
  onDelete,
}: {
  col: Column;
  isPinned: boolean;
  /** Когда drag активен — меню принудительно закрывается. */
  isDragging: boolean;
  sortState: 'asc' | 'desc' | null | undefined;
  dragAttributes: React.HTMLAttributes<HTMLButtonElement> | undefined;
  dragListeners: Record<string, (e: unknown) => void> | undefined;
  onSetSort: (dir: 'asc' | 'desc' | null) => void;
  onTogglePin: () => void;
  onToggleHidden: () => void;
  onOpenSettings: () => void;
  /** null — удаление недоступно (identity или built-in referenced). */
  onDelete: (() => void) | null;
}) {
  const [open, setOpen] = useState(false);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);
  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const scheduleOpen = useCallback(() => {
    clearCloseTimer();
    if (open) return;
    clearOpenTimer();
    openTimerRef.current = window.setTimeout(() => setOpen(true), 400);
  }, [open, clearCloseTimer, clearOpenTimer]);

  const scheduleClose = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => setOpen(false), 200);
  }, [clearOpenTimer, clearCloseTimer]);

  // Закрыть меню, когда dnd-kit начинает drag.
  const closeNow = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
    setOpen(false);
  }, [clearOpenTimer, clearCloseTimer]);

  useEffect(() => {
    if (isDragging) closeNow();
  }, [isDragging, closeNow]);

  // Cleanup на unmount.
  useEffect(() => {
    return () => {
      clearOpenTimer();
      clearCloseTimer();
    };
  }, [clearOpenTimer, clearCloseTimer]);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {/*
        PopoverAnchor asChild — Radix позиционирует Popover относительно
        этого элемента, но НЕ добавляет onPointerDown/onClick.
        Это даёт dnd-kit полный контроль над pointer-событиями.
      */}
      <PopoverAnchor asChild>
        <button
          type="button"
          {...(dragAttributes ?? {})}
          {...(dragListeners ?? {})}
          onClick={(e) => {
            e.stopPropagation();
            clearOpenTimer();
            clearCloseTimer();
            setOpen((v) => !v);
          }}
          onMouseEnter={scheduleOpen}
          onMouseLeave={scheduleClose}
          // pointerDown отменяет hover-open — при реальном drag меню не появится.
          onPointerDown={(e) => {
            clearOpenTimer();
            // Пробрасываем dragListeners.onPointerDown если есть.
            (dragListeners as Record<string, (e: React.PointerEvent<HTMLButtonElement>) => void> | undefined)?.onPointerDown?.(e);
          }}
          className="inline-flex h-5 w-5 cursor-grab items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-hover/h:opacity-100 active:cursor-grabbing"
          title="Перетащите для смены порядка · кликните для меню"
          aria-label="Меню колонки"
        >
          <GripVertical className="h-3.5 w-3.5" />
        </button>
      </PopoverAnchor>
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={4}
        className="w-52 p-1"
        onMouseEnter={clearCloseTimer}
        onMouseLeave={scheduleClose}
      >
        {/* Сортировка */}
        <MenuItem
          icon={ArrowDown}
          active={sortState === 'desc'}
          onClick={() => { onSetSort('desc'); closeNow(); }}
        >
          По убыванию
        </MenuItem>
        <MenuItem
          icon={ArrowUp}
          active={sortState === 'asc'}
          onClick={() => { onSetSort('asc'); closeNow(); }}
        >
          По возрастанию
        </MenuItem>
        {sortState && (
          <MenuItem
            icon={ArrowDownUp}
            onClick={() => { onSetSort(null); closeNow(); }}
          >
            Сбросить сортировку
          </MenuItem>
        )}
        {/* Разделитель */}
        <div className="my-1 h-px bg-border/50" />
        {/* Управление колонкой */}
        <MenuItem
          icon={isPinned ? PinOff : Pin}
          onClick={() => { onTogglePin(); closeNow(); }}
        >
          {isPinned ? 'Открепить' : 'Закрепить слева'}
        </MenuItem>
        <MenuItem
          icon={col.hidden ? Eye : EyeOff}
          onClick={() => { onToggleHidden(); closeNow(); }}
        >
          {col.hidden ? 'Показать' : 'Скрыть'}
        </MenuItem>
        <MenuItem
          icon={Settings2}
          onClick={() => { onOpenSettings(); closeNow(); }}
        >
          Настройки…
        </MenuItem>
        {onDelete && (
          <MenuItem
            icon={Trash2}
            destructive
            onClick={() => { onDelete(); closeNow(); }}
          >
            Удалить колонку
          </MenuItem>
        )}
      </PopoverContent>
    </Popover>
  );
}

function MenuItem({
  icon: Icon,
  children,
  onClick,
  active,
  destructive,
}: {
  icon: React.ComponentType<{ className?: string }>;
  children: React.ReactNode;
  onClick: () => void;
  /** Подсветка активного пункта (напр. текущее направление сортировки). */
  active?: boolean;
  destructive?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[12px] text-foreground hover:bg-accent',
        active && 'bg-accent/60 font-medium text-primary',
        destructive && 'text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/30',
      )}
    >
      <Icon className={cn('h-3.5 w-3.5 shrink-0', active && 'text-primary')} />
      <span className="truncate">{children}</span>
    </button>
  );
}

/**
 * Sortable + resizable + sticky-pinnable заголовок колонки.
 *
 * Визуальный дизайн (v0.24.3):
 * - Idle: [sort-indicator?] [label................] [unit]
 * - Hover: [sort-indicator?] [label...............] [GripVertical → меню]
 *
 * Единица (unit/fx) и иконка grip занимают один слот — единица скрывается
 * при hover с CSS transition, grip появляется в том же пространстве.
 * Resize-handle 5px на правом крае. Клик по ячейке (вне grip) — sort-cycle.
 */
function MyStoreSortableHeaderCell({
  col,
  width,
  draggable,
  stickyLeft,
  isLastPinned,
  isPinned,
  sortState,
  onSort,
  onSetSort,
  onResizeStart,
  onOpenSettings,
  onTogglePin,
  onToggleHidden,
  onDelete,
}: {
  col: Column;
  width: number;
  draggable: boolean;
  stickyLeft?: number;
  isLastPinned?: boolean;
  isPinned: boolean;
  sortState?: 'asc' | 'desc' | null;
  onSort: () => void;
  onSetSort: (dir: 'asc' | 'desc' | null) => void;
  onResizeStart: (e: React.MouseEvent) => void;
  onOpenSettings: () => void;
  onTogglePin: () => void;
  onToggleHidden: () => void;
  onDelete: (() => void) | null;
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: col.id,
    disabled: !draggable,
  });
  const accent = getColumnAccent(col);
  const headerTitle = col.note ? `${col.label} — ${col.note}` : col.label;
  const style: React.CSSProperties = {
    width,
    minWidth: width,
    maxWidth: width,
    height: HEADER_H,
    boxSizing: 'border-box',
    transform: CSS.Translate.toString(transform),
    transition,
    zIndex: isDragging ? 50 : isPinned ? 46 : undefined,
    opacity: isDragging ? 0.85 : undefined,
    ...(isPinned
      ? {
          position: 'sticky',
          left: stickyLeft,
          // С акцентом фон даёт класс (accent.header), иначе — карточный.
          backgroundColor: accent ? undefined : 'hsl(var(--card))',
          boxShadow: isLastPinned ? PIN_SHADOW : undefined,
        }
      : {}),
    ...outlineStyleFor(col, 'top'),
  };
  const unitBadge = col.type === 'formula' ? 'fx' : (col.unit ?? '');
  return (
    <div
      ref={setNodeRef}
      style={style}
      onClick={onSort}
      title={headerTitle}
      className={cn(
        'group/h relative isolate flex shrink-0 items-center overflow-hidden border-r border-border/40 cursor-pointer bg-card',
        !isPinned && 'hover:bg-accent/30',
        accent?.header,
      )}
    >
      {/*
        `flex w-full min-w-0`: обязательно для truncate в flex-контексте.
        pr-1: отступ от resize-handle (5px справа).
      */}
      <span className="flex w-full min-w-0 items-center gap-0.5 px-1.5 pr-1 py-1 text-[10px] uppercase tracking-wider">
        {/* Активный индикатор сортировки — только когда sort активна. */}
        {sortState && (
          <span className="shrink-0 text-primary">
            {sortState === 'asc' ? (
              <ArrowUp className="h-2.5 w-2.5" />
            ) : (
              <ArrowDown className="h-2.5 w-2.5" />
            )}
          </span>
        )}
        {/* Метка — занимает всё оставшееся место. */}
        <span
          className={cn(
            'block min-w-0 flex-1 truncate',
            col.headerBold ? 'font-bold' : 'font-semibold',
            accent ? accent.headerText : 'text-foreground',
            alignText(col),
            col.note && 'underline decoration-dotted decoration-muted-foreground/40 underline-offset-2',
          )}
          title={headerTitle}
        >
          {col.label}
        </span>
        {/*
          Unit/grip слот: оба занимают одно место в правом краю.
          Unit виден в idle (group-hover/h:opacity-0),
          Grip появляется на hover (opacity-0 group-hover/h:opacity-100).
          Используем relative-обёртку чтобы не менять размер flex-контейнера.
        */}
        <span className="relative ml-0.5 inline-flex h-4 shrink-0 items-center justify-center">
          {/* Unit badge — скрывается при hover */}
          {unitBadge && (
            <span className="text-[9px] font-normal text-muted-foreground/70 transition-opacity duration-150 group-hover/h:opacity-0">
              {unitBadge}
            </span>
          )}
          {/* Grip / menu button — появляется при hover поверх unit badge */}
          <span className={cn(
            'absolute inset-0 flex items-center justify-center transition-opacity duration-150',
            'opacity-0 group-hover/h:opacity-100',
          )}>
            <HeaderActionsMenu
              col={col}
              isPinned={isPinned}
              isDragging={isDragging}
              sortState={sortState}
              dragAttributes={draggable ? (attributes as unknown as React.HTMLAttributes<HTMLButtonElement>) : undefined}
              dragListeners={draggable ? (listeners as unknown as Record<string, (e: unknown) => void>) : undefined}
              onSetSort={onSetSort}
              onTogglePin={onTogglePin}
              onToggleHidden={onToggleHidden}
              onOpenSettings={onOpenSettings}
              onDelete={onDelete}
            />
          </span>
        </span>
      </span>
      {/* Resize handle — правый край, 5px. Не мешает grip: grip позиционируется левее. */}
      <span
        onMouseDown={onResizeStart}
        onClick={(e) => e.stopPropagation()}
        className="absolute right-0 top-0 bottom-0 w-[5px] cursor-col-resize hover:bg-primary/20"
        aria-hidden
      />
    </div>
  );
}

/** Сегментированный переключатель (как кнопки «знаков после запятой»). */
function Segmented<T extends string | number | undefined>({
  value,
  options,
  onChange,
  className,
}: {
  value: T;
  options: { value: T; label: React.ReactNode; title?: string }[];
  onChange: (v: T) => void;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-wrap items-center gap-0.5', className)}>
      {options.map((o) => {
        const active = value === o.value;
        return (
          <button
            key={String(o.value)}
            type="button"
            title={o.title}
            onClick={() => onChange(o.value)}
            className={cn(
              'flex h-8 items-center gap-1 rounded px-2 text-xs tabular-nums transition-colors',
              active
                ? 'bg-primary text-primary-foreground'
                : 'border border-border/60 bg-background text-muted-foreground hover:bg-accent',
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** Строка-тоггл (Switch + подпись + опц. подсказка). */
function ToggleRow({
  label,
  hint,
  checked,
  onChange,
  disabled,
}: {
  label: React.ReactNode;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className={cn('flex items-start justify-between gap-3', disabled && 'opacity-50')}>
      <div className="min-w-0">
        <div className="text-sm">{label}</div>
        {hint && <p className="text-[11px] text-muted-foreground">{hint}</p>}
      </div>
      <Switch checked={checked} onCheckedChange={onChange} disabled={disabled} className="mt-0.5 shrink-0" />
    </div>
  );
}

/** Пикер акцент-цвета колонки (пресеты + «без цвета»). */
function ColorSwatchPicker({
  value,
  onChange,
}: {
  value?: string;
  onChange: (v: string | undefined) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <button
        type="button"
        title="Без цвета"
        onClick={() => onChange(undefined)}
        className={cn(
          'flex h-7 w-7 items-center justify-center rounded-full border bg-background text-muted-foreground transition',
          !value ? 'ring-2 ring-primary ring-offset-1 ring-offset-background' : 'border-border/60 hover:bg-accent',
        )}
      >
        <Ban className="h-3.5 w-3.5" />
      </button>
      {ACCENT_KEYS.map((k) => {
        const active = value === k;
        return (
          <button
            key={k}
            type="button"
            title={k}
            onClick={() => onChange(k)}
            className={cn(
              'flex h-7 w-7 items-center justify-center rounded-full transition-transform',
              ACCENT_STYLES[k].swatch,
              active ? 'scale-110 ring-2 ring-primary ring-offset-1 ring-offset-background' : 'hover:scale-110',
            )}
          >
            {active && <Check className="h-3.5 w-3.5 text-white" />}
          </button>
        );
      })}
    </div>
  );
}

/** CSS-градиент превью цветовой шкалы. */
function scaleGradientCss(palette: ColumnScale['palette']): string {
  const [a, b, c] = SCALE_STOPS[palette];
  return `linear-gradient(to right, rgb(${a.join(' ')}), rgb(${b.join(' ')}), rgb(${c.join(' ')}))`;
}

/** Парсинг опционального числа: пусто → null (авто), иначе число/предыдущее. */
function parseNullableNum(s: string): number | null {
  const t = s.trim();
  if (t === '') return null;
  const n = Number(t.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function ColumnEditDialog({
  column, creating, pinned, onClose, onSave, onDelete, onBulkFill, aggPreview,
}: {
  column: Column;
  creating: boolean;
  pinned: boolean;
  onClose: () => void;
  onSave: (column: Column, pinned: boolean) => void;
  onDelete: (() => void) | null;
  onBulkFill: (value: number | string) => { applied: number; skipped: number };
  /** Живой предпросмотр итога по текущим данным (считает родитель). */
  aggPreview?: (agg: AggregateKind) => string | null;
}) {
  const [draft, setDraft] = useState<Column>({ ...column });
  const [pin, setPin] = useState(pinned);
  const [bulkDraft, setBulkDraft] = useState('');
  const [bulkFeedback, setBulkFeedback] = useState<string | null>(null);
  const isFormula = draft.type === 'formula';
  const isText = draft.type === 'text';
  const isIdentity = column.type === 'identity';
  const isNumeric = !isIdentity && !isText; // number/money/percent/formula
  const showNumbersTab = isNumeric;
  const showTotalsTab = !isIdentity;
  const showDataTab = !isIdentity && !creating;

  function patch(p: Partial<Column>) {
    setDraft((d) => ({ ...d, ...p }));
  }

  function handleBulkApply() {
    if (isFormula) return;
    const trimmed = bulkDraft.trim();
    if (!trimmed) return;
    let value: number | string;
    if (isText) {
      value = trimmed;
    } else {
      const num = Number(trimmed.replace(',', '.'));
      if (!Number.isFinite(num)) {
        setBulkFeedback('Введите число');
        return;
      }
      value = num;
    }
    const { applied, skipped } = onBulkFill(value);
    setBulkFeedback(
      skipped > 0
        ? `Применено к ${applied} · пропущено ${skipped} (привязки сохранены)`
        : `Применено к ${applied}`,
    );
    setTimeout(() => setBulkFeedback(null), 2200);
    setBulkDraft('');
  }

  const aggOptions: { value: AggregateKind; label: React.ReactNode; title?: string }[] = isText
    ? [
        { value: 'none', label: 'Нет' },
        { value: 'count', label: '# Кол-во', title: 'Количество непустых' },
      ]
    : [
        { value: 'none', label: 'Нет' },
        { value: 'sum', label: 'Σ Сумма' },
        { value: 'avg', label: '⌀ Среднее' },
        { value: 'min', label: '↓ Мин' },
        { value: 'max', label: '↑ Макс' },
        { value: 'count', label: '# Кол-во', title: 'Количество непустых' },
      ];

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="grid-cols-1 max-h-[94dvh] w-[min(96vw,520px)] overflow-y-auto p-3 sm:p-5">
        <DialogHeader className="pr-6">
          <DialogTitle className="break-words">{creating ? 'Новая колонка' : `Колонка «${column.label}»`}</DialogTitle>
          <DialogDescription>Вид, формат чисел, цветовые шкалы и итоги.</DialogDescription>
        </DialogHeader>

        <Tabs defaultValue="main" className="min-w-0">
          <TabsList className="flex h-auto w-full flex-wrap">
            <TabsTrigger value="main">Основное</TabsTrigger>
            <TabsTrigger value="view">Вид</TabsTrigger>
            {showNumbersTab && <TabsTrigger value="num">Числа</TabsTrigger>}
            {showTotalsTab && <TabsTrigger value="totals">Итоги</TabsTrigger>}
            {showDataTab && <TabsTrigger value="data">Данные</TabsTrigger>}
          </TabsList>

          {/* ── Основное ── */}
          <TabsContent value="main" className="mt-3 space-y-3 text-sm">
            <Field label="Название">
              <Input value={draft.label} onChange={(e) => patch({ label: e.target.value })} />
            </Field>
            {!isIdentity && (
              <Field label="Тип">
                <select
                  value={draft.type}
                  onChange={(e) => patch({ type: e.target.value as ColumnType })}
                  className="h-9 w-full rounded border border-border/60 bg-background px-2 text-sm"
                >
                  <option value="number">Число</option>
                  <option value="percent">Процент</option>
                  <option value="money">Деньги</option>
                  <option value="text">Текст</option>
                  <option value="formula">Формула</option>
                </select>
              </Field>
            )}
            {!isIdentity && (
              <Field label="Единица (опц.)">
                <Input
                  value={draft.unit ?? ''}
                  onChange={(e) => patch({ unit: e.target.value || undefined })}
                  placeholder="₽, %, шт."
                />
              </Field>
            )}
            {draft.type === 'formula' && (
              <Field label="Формула">
                <Input
                  value={draft.formula ?? ''}
                  onChange={(e) => patch({ formula: e.target.value })}
                  placeholder="=priceRetail - cost"
                />
                <p className="mt-1 text-[11px] text-muted-foreground">
                  Доступны id колонок (например <code>priceRetail</code>) и глобальные переменные{' '}
                  <code>vatPct</code>, <code>taxRatePct</code>.
                </p>
              </Field>
            )}
            <Field label="Ширина, px">
              <Input
                type="number"
                value={draft.width ?? 96}
                onChange={(e) => patch({ width: Math.max(40, Number(e.target.value) || 96) })}
              />
            </Field>
            <Field label="Подсказка (тултип, опц.)">
              <Input
                value={draft.note ?? ''}
                onChange={(e) => patch({ note: e.target.value || undefined })}
                placeholder="Что значит колонка / как считается"
              />
            </Field>
          </TabsContent>

          {/* ── Вид ── */}
          <TabsContent value="view" className="mt-3 space-y-3.5 text-sm">
            <Field label="Акцент-цвет колонки">
              <ColorSwatchPicker value={draft.color} onChange={(c) => patch({ color: c })} />
              <p className="mt-1 text-[11px] text-muted-foreground">
                Тинт шапки + опц. заливка и обводка. Помогает группировать колонки визуально.
              </p>
            </Field>
            <ToggleRow
              label="Заливка ячеек"
              hint="Лёгкий фон цвета акцента на всех ячейках колонки."
              checked={!!draft.fillCells}
              disabled={!draft.color}
              onChange={(v) => patch({ fillCells: v })}
            />
            <ToggleRow
              label="Обводка колонки"
              hint="Цветная рамка по бокам колонки."
              checked={!!draft.outline}
              disabled={!draft.color}
              onChange={(v) => patch({ outline: v })}
            />
            <Field label="Выравнивание">
              <Segmented
                value={draft.align}
                onChange={(a) => patch({ align: a })}
                options={[
                  { value: undefined, label: 'Авто', title: 'По умолчанию (число вправо, текст влево)' },
                  { value: 'left', label: <AlignLeft className="h-3.5 w-3.5" />, title: 'Влево' },
                  { value: 'center', label: <AlignCenter className="h-3.5 w-3.5" />, title: 'По центру' },
                  { value: 'right', label: <AlignRight className="h-3.5 w-3.5" />, title: 'Вправо' },
                ]}
              />
            </Field>
            <ToggleRow
              label="Жирный заголовок"
              checked={!!draft.headerBold}
              onChange={(v) => patch({ headerBold: v })}
            />
            <ToggleRow
              label="Закрепить слева"
              hint="При прокрутке таблицы колонка останется на месте."
              checked={pin}
              onChange={setPin}
            />
          </TabsContent>

          {/* ── Числа ── */}
          {showNumbersTab && (
            <TabsContent value="num" className="mt-3 space-y-3.5 text-sm">
              <Field label="Знаков после запятой">
                <Segmented
                  value={draft.decimals}
                  onChange={(d) => patch({ decimals: d })}
                  options={[
                    { value: undefined, label: 'По умолч.' },
                    { value: 0, label: '0' },
                    { value: 1, label: '1' },
                    { value: 2, label: '2' },
                    { value: 3, label: '3' },
                  ]}
                />
                <p className="mt-1 text-[11px] text-muted-foreground">
                  Переопределяет блочную настройку. Число — показывать до N знаков (напр. 0,5).
                </p>
              </Field>
              <div className="grid grid-cols-2 gap-2">
                <Field label="Префикс (опц.)">
                  <Input
                    value={draft.prefix ?? ''}
                    onChange={(e) => patch({ prefix: e.target.value || undefined })}
                    placeholder="$"
                  />
                </Field>
                <Field label="Суффикс (опц.)">
                  <Input
                    value={draft.suffix ?? ''}
                    onChange={(e) => patch({ suffix: e.target.value || undefined })}
                    placeholder="kg, ×"
                  />
                </Field>
              </div>
              <ToggleRow
                label="Подсвечивать +/−"
                hint="Зелёный для положительных, красный для отрицательных."
                checked={!!draft.positive}
                onChange={(v) => patch({ positive: v })}
              />
              <div className="border-t border-border/40 pt-3">
                <ToggleRow
                  label="Цветовая шкала текста"
                  hint="Окрашивает число градиентом по значению (как Color Scales в Excel)."
                  checked={!!draft.scale}
                  onChange={(on) =>
                    patch({ scale: on ? draft.scale ?? { palette: 'greenRed' } : undefined })
                  }
                />
                {draft.scale && (
                  <div className="mt-2 space-y-2.5 rounded border border-border/50 bg-muted/20 p-2.5">
                    <Field label="Палитра">
                      <Segmented
                        value={draft.scale.palette}
                        onChange={(p) =>
                          patch({ scale: { ...draft.scale!, palette: p } })
                        }
                        options={[
                          { value: 'greenRed', label: 'Зел → Красн' },
                          { value: 'redGreen', label: 'Красн → Зел' },
                          { value: 'heat', label: 'Тепловая' },
                        ]}
                      />
                    </Field>
                    <div
                      className="h-2 w-full rounded"
                      style={{ background: scaleGradientCss(draft.scale.palette) }}
                    />
                    <div className="grid grid-cols-3 gap-2">
                      <Field label="Min">
                        <Input
                          type="number"
                          value={draft.scale.min ?? ''}
                          onChange={(e) =>
                            patch({ scale: { ...draft.scale!, min: parseNullableNum(e.target.value) } })
                          }
                          placeholder="Авто"
                          className="h-8"
                        />
                      </Field>
                      <Field label="Середина">
                        <Input
                          type="number"
                          value={draft.scale.mid ?? ''}
                          onChange={(e) =>
                            patch({ scale: { ...draft.scale!, mid: parseNullableNum(e.target.value) } })
                          }
                          placeholder="Авто"
                          className="h-8"
                        />
                      </Field>
                      <Field label="Max">
                        <Input
                          type="number"
                          value={draft.scale.max ?? ''}
                          onChange={(e) =>
                            patch({ scale: { ...draft.scale!, max: parseNullableNum(e.target.value) } })
                          }
                          placeholder="Авто"
                          className="h-8"
                        />
                      </Field>
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      Пусто — авто (мин/макс по данным колонки). Напр. для «% к плану»: Min 0, Max 100,
                      Середина 40.
                    </p>
                  </div>
                )}
              </div>
            </TabsContent>
          )}

          {/* ── Итоги ── */}
          {showTotalsTab && (
            <TabsContent value="totals" className="mt-3 space-y-3 text-sm">
              <Field label="Агрегат в строке «Итого»">
                <Segmented
                  value={effectiveAggregate(draft)}
                  onChange={(a) => patch({ aggregate: a })}
                  options={aggOptions}
                />
              </Field>
              {aggPreview && effectiveAggregate(draft) !== 'none' && (
                <div className="flex items-center gap-2 rounded bg-accent/40 px-2.5 py-1.5 text-xs">
                  <Sigma className="h-3.5 w-3.5 text-muted-foreground" />
                  <span className="text-muted-foreground">Текущий итог:</span>
                  <span className="font-semibold tabular-nums">
                    {aggPreview(effectiveAggregate(draft)) ?? '—'}
                  </span>
                </div>
              )}
              <p className="text-[11px] text-muted-foreground">
                Итог считается по всем строкам и показывается в нижней закреплённой строке таблицы.
              </p>
            </TabsContent>
          )}

          {/* ── Данные (массовое заполнение) ── */}
          {showDataTab && (
            <TabsContent value="data" className="mt-3 text-sm">
              <div className="mb-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                Массовое заполнение
              </div>
              {isFormula ? (
                <p className="text-[11px] text-muted-foreground">
                  Колонка типа «Формула» вычисляется автоматически — массовое заполнение недоступно.
                </p>
              ) : (
                <>
                  <p className="mb-2 text-[11px] text-muted-foreground">
                    Применит указанное значение ко всем строкам колонки. Привязанные ячейки будут
                    пропущены.
                  </p>
                  <div className="flex items-center gap-1.5">
                    <Input
                      type={isText ? 'text' : 'number'}
                      value={bulkDraft}
                      onChange={(e) => setBulkDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleBulkApply();
                        }
                      }}
                      placeholder={isText ? 'Текст' : 'Значение'}
                      className="h-8 flex-1 text-sm"
                    />
                    {draft.unit && !isText && (
                      <span className="text-xs text-muted-foreground">{draft.unit}</span>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      onClick={handleBulkApply}
                      disabled={bulkDraft.trim().length === 0}
                    >
                      Применить
                    </Button>
                  </div>
                  {bulkFeedback && (
                    <div className="mt-2 rounded bg-accent/50 px-2 py-1 text-[11px] text-foreground">
                      {bulkFeedback}
                    </div>
                  )}
                </>
              )}
            </TabsContent>
          )}
        </Tabs>

        <DialogFooter className="flex items-center justify-between gap-2 sm:justify-between">
          <div className="flex items-center gap-2">
            {!creating && (
              <Button variant="ghost" size="sm" onClick={() => patch({ hidden: !draft.hidden })}>
                {draft.hidden ? <Eye /> : <EyeOff />}
                {draft.hidden ? 'Показать' : 'Скрыть'}
              </Button>
            )}
            {!isIdentity && onDelete && (
              <Button variant="ghost" size="sm" className="text-red-600 hover:text-red-700" onClick={onDelete}>
                <Trash2 /> Удалить
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={onClose}>
              Отмена
            </Button>
            <Button
              size="sm"
              disabled={!draft.label.trim()}
              onClick={() => {
                onSave({ ...draft, label: draft.label.trim() }, pin);
                onClose();
              }}
            >
              Сохранить
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{label}</div>
      {children}
    </div>
  );
}

export const UnitMyStoreTableBlock: BlockDef = {
  type: 'unit.my-store-table',
  displayName: 'Мой магазин · таблица',
  description: 'Кастомизируемая таблица товаров: настраиваемые колонки, формулы, привязки.',
  category: 'tables',
  icon: Store,
  defaultSize: { w: 12, h: 10 },
  minSize: { w: 6, h: 5 },
  minContentSize: { w: 280, h: 240 },
  pages: ['unit-economics-my-store'],
  configSchema: ConfigSchema,
  defaultConfig: () => {
    const cfg = ConfigSchema.parse({});
    cfg.columns = defaultColumns();
    return cfg;
  },
  Render: RenderMyStoreTable,
};
