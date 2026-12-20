// PURPOSE: BlockGrid — react-grid-layout обёртка с edit mode, settings dialog, persist API
'use client';

import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { Responsive, WidthProvider, type Layout } from 'react-grid-layout';
import { Plus, Pencil, Check, RotateCcw, Network, LayoutGrid } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import type { BlockInstance } from '@/lib/blocks/types';
import { getBlockDef, sanitizeBlocks } from '@/lib/blocks/registry';
import { createLayoutWriter, type LayoutWriteStatus } from '@/lib/blocks/layout-writer';
import { clearLayoutPins, inheritPagePeriod, narrowGridLayout, needsNarrowLayout, OZON_DASHBOARD } from '@/lib/blocks/analytics-layout';
import { OZON_MAX_PERIOD_DAYS } from '@/lib/blocks/analytics-period';
import { BlockChrome } from './block-chrome';
import { AddBlockDialog, type AddBlockResult } from './add-block-dialog';
import { BlockSettingsDialog } from './block-settings-dialog';
import { BlockSizeProvider } from './block-size';
import { BlockValuesProvider, BlockValuesContext } from '@/lib/blocks/values';
import { PageSnapshotPublisher } from './page-snapshot-publisher';
import {
  PagePeriodContext,
  PagePeriodProvider,
  usePagePeriod,
} from '@/lib/blocks/page-period-context';
import {
  PageSourceContext,
  PageSourceProvider,
} from '@/lib/blocks/page-source-context';
import { PagePeriodHeader } from './page-period-header';
import { VirtualSourcesBridge } from '@/lib/blocks/virtual-sources';
import { MicroAgentDialog } from '@/components/micro-agent/micro-agent-dialog';
import type { BlockContext, SuggestedAction } from '@/lib/ai/micro-agent/types';
import { collectBlockRelationIds } from '@/lib/blocks/relations';
import { blockMindmapPosition, isBlockCollapsed } from '@/lib/blocks/mindmap-layout';

import 'react-grid-layout/css/styles.css';
import 'react-resizable/css/styles.css';
import './block-grid.css';

const ResponsiveGridLayout = WidthProvider(Responsive);

// React Flow тяжёлый и client-only → грузим карту связей лениво,
// отдельным чанком, только когда пользователь открывает режим «Связи».
const BlockMindmap = dynamic(
  () => import('./block-mindmap').then((m) => m.BlockMindmap),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-[78vh] min-h-[560px] w-full items-center justify-center rounded-xl border border-slate-800 bg-[#0b1220] text-sm text-slate-400">
        Загрузка карты связей…
      </div>
    ),
  },
);

function EmptyState({ onAdd, onReset }: { onAdd: () => void; onReset: () => void }) {
  return (
    <div className="flex min-h-[320px] flex-col items-center justify-center rounded-lg border border-dashed border-border/60 bg-muted/30 p-10 text-center">
      <div className="mb-1 text-sm font-semibold">Пусто</div>
      <p className="mb-4 max-w-sm text-xs text-muted-foreground">
        На этой странице нет блоков. Добавьте свои или восстановите исходную раскладку.
      </p>
      <div className="flex gap-2">
        <Button variant="outline" size="sm" onClick={onReset}>
          <RotateCcw /> Вернуть по умолчанию
        </Button>
        <Button size="sm" onClick={onAdd}>
          <Plus /> Добавить блок
        </Button>
      </div>
    </div>
  );
}

const AI_MUTABLE_BLOCK_TYPES = new Set(['sheet', 'custom.data', 'navigate.card', 'ai.micro-agent']);

function makeId(prefix: string): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${prefix}_${Math.random().toString(36).slice(2)}_${Date.now()}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return 0;
  const hasCurrency = /₽|руб/i.test(value);
  const normalized = value
    .replace(/\s/g, '')
    .replace(/[₽рруб.]/gi, '')
    .replace(',', '.');
  const parsed = Number.parseFloat(normalized);
  if (!Number.isFinite(parsed)) return 0;
  return hasCurrency ? Math.round(parsed * 100) : parsed;
}

function normalizeCustomDataConfig(
  raw: Record<string, unknown>,
  current: Record<string, unknown> = {},
): Record<string, unknown> {
  const sourceRows = Array.isArray(raw.rows)
    ? raw.rows
    : Array.isArray(raw.items)
      ? raw.items
      : Array.isArray(raw.data)
        ? raw.data
        : ('label' in raw || 'value' in raw || 'amount' in raw)
          ? [raw]
          : Array.isArray(current.rows)
            ? current.rows
            : [];

  // Колонки: новый формат имеет приоритет, иначе наследуем из current, иначе дефолт.
  const sourceColumns = Array.isArray(raw.columns)
    ? raw.columns
    : Array.isArray(current.columns)
      ? current.columns
      : null;
  const columns = (sourceColumns ?? [
    { id: 'amount', label: 'Сумма', format: raw.format ?? current.format ?? 'rubles', publish: true },
  ]).map((c, index) => {
    const obj = isRecord(c) ? c : {};
    const id = typeof obj.id === 'string' ? obj.id : `col_${index}`;
    const formatRaw = String(obj.format ?? 'rubles');
    const format = ['rubles', 'number', 'percent', 'text'].includes(formatRaw)
      ? formatRaw
      : 'rubles';
    return {
      id,
      label: String(obj.label ?? `Колонка ${index + 1}`),
      format,
      publish: typeof obj.publish === 'boolean' ? obj.publish : true,
      ...(typeof obj.width === 'number' ? { width: obj.width } : {}),
    };
  });
  const primaryColId = columns[0]?.id ?? 'amount';

  const rows = sourceRows.map((row, index) => {
    if (isRecord(row)) {
      const id = typeof row.id === 'string' ? row.id : makeId('ai_row');
      const label = String(
        row.label ??
          row.name ??
          row.title ??
          row.category ??
          row.description ??
          `Строка ${index + 1}`,
      );
      const cells: Record<string, { v: number | string | null; ref?: string; isMoney?: boolean }> = {};
      // Новый формат: row.cells
      if (isRecord(row.cells)) {
        for (const [colId, cell] of Object.entries(row.cells)) {
          if (isRecord(cell)) {
            const v = cell.v;
            cells[colId] = {
              v: typeof v === 'number' || typeof v === 'string' || v === null ? v : null,
              ...(typeof cell.ref === 'string' ? { ref: cell.ref } : {}),
              ...(typeof cell.isMoney === 'boolean' ? { isMoney: cell.isMoney } : {}),
            };
          } else if (typeof cell === 'number' || typeof cell === 'string') {
            cells[colId] = { v: cell };
          }
        }
      }
      // Legacy: row.value → cells[primary].v
      if (
        cells[primaryColId] === undefined &&
        ('value' in row || 'amount' in row || 'total' in row || 'sum' in row)
      ) {
        cells[primaryColId] = {
          v: toNumber(row.value ?? row.amount ?? row.total ?? row.sum ?? 0),
        };
      }
      return { id, label, cells };
    }
    return {
      id: makeId('ai_row'),
      label: String(row),
      cells: {},
    };
  });

  const publishMode = ['sum', 'avg', 'count', 'last'].includes(String(raw.publishMode))
    ? raw.publishMode
    : current.publishMode ?? 'sum';

  return {
    ...current,
    ...raw,
    columns,
    rows,
    publishMode,
    publishColumnId:
      typeof raw.publishColumnId === 'string'
        ? raw.publishColumnId
        : typeof current.publishColumnId === 'string'
          ? current.publishColumnId
          : primaryColId,
    showKopecks: typeof raw.showKopecks === 'boolean' || raw.showKopecks === null
      ? raw.showKopecks
      : current.showKopecks ?? null,
  };
}

function columnIndex(label: string): number {
  return label
    .toUpperCase()
    .split('')
    .reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
}

function normalizeSheetCells(rawCells: unknown, rows: number, cols: number): string[][] {
  const cells = Array.from({ length: rows }, () => Array.from({ length: cols }, () => ''));
  if (Array.isArray(rawCells)) {
    rawCells.forEach((row, r) => {
      if (!Array.isArray(row)) return;
      row.forEach((cell, c) => {
        if (r < rows && c < cols) cells[r][c] = String(cell ?? '');
      });
    });
    return cells;
  }
  if (isRecord(rawCells)) {
    Object.entries(rawCells).forEach(([addr, value]) => {
      const match = addr.match(/^([A-Z]+)(\d+)$/i);
      if (!match) return;
      const c = columnIndex(match[1]);
      const r = Number.parseInt(match[2], 10) - 1;
      if (r >= 0 && r < rows && c >= 0 && c < cols) cells[r][c] = String(value ?? '');
    });
  }
  return cells;
}

function normalizeSheetConfig(
  raw: Record<string, unknown>,
  current: Record<string, unknown> = {},
): Record<string, unknown> {
  const rawCells = raw.cells;
  const rowCountFromCells = Array.isArray(rawCells) ? rawCells.length : 0;
  const colCountFromCells = Array.isArray(rawCells)
    ? Math.max(1, ...rawCells.map((row) => Array.isArray(row) ? row.length : 0))
    : isRecord(rawCells)
      ? Math.max(1, ...Object.keys(rawCells).map((addr) => {
          const match = addr.match(/^([A-Z]+)(\d+)$/i);
          return match ? columnIndex(match[1]) + 1 : 1;
        }))
      : 0;
  const maxRowFromAddress = isRecord(rawCells)
    ? Math.max(1, ...Object.keys(rawCells).map((addr) => {
        const match = addr.match(/^([A-Z]+)(\d+)$/i);
        return match ? Number.parseInt(match[2], 10) : 1;
      }))
    : 0;
  const requestedRows = Number(raw.rows ?? raw.rowCount ?? current.rows ?? 10);
  const requestedCols = Number(raw.cols ?? raw.colCount ?? current.cols ?? 5);
  const rows = Math.min(
    200,
    Math.max(
      1,
      Number.isFinite(requestedRows) ? requestedRows : 10,
      rowCountFromCells,
      maxRowFromAddress,
    ),
  );
  const cols = Math.min(
    26,
    Math.max(
      1,
      Number.isFinite(requestedCols) ? requestedCols : 5,
      colCountFromCells,
    ),
  );

  return {
    ...current,
    ...raw,
    title: String(raw.title ?? current.title ?? 'Таблица'),
    rows,
    cols,
    cells: normalizeSheetCells(rawCells ?? current.cells, rows, cols),
    colWidths: normalizeNumberArray(raw.colWidths, current.colWidths, cols, 100),
    rowHeights: normalizeNumberArray(raw.rowHeights, current.rowHeights, rows, 28),
    headerCells: normalizeHeaderCells(raw.headerCells ?? current.headerCells, rows),
  };
}

function normalizeNumberArray(
  raw: unknown,
  current: unknown,
  length: number,
  fallback: number,
): number[] {
  const source = Array.isArray(raw) ? raw : Array.isArray(current) ? current : [];
  return Array.from({ length }, (_, index) => {
    const value = Number(source[index]);
    return Number.isFinite(value) ? value : fallback;
  });
}

function normalizeHeaderCells(raw: unknown, rows: number): Array<Record<string, unknown>> {
  if (!Array.isArray(raw) || raw.length === 0) {
    return [
      { id: makeId('ai_header'), label: 'Название', value: 'Таблица', width: 200 },
      { id: makeId('ai_header'), label: 'Итого', value: `=SUM(A1:A${rows})`, width: 150 },
    ];
  }

  return raw.map((cell, index) => {
    const source = isRecord(cell) ? cell : {};
    const width = Number(source.width);
    return {
      id: typeof source.id === 'string' ? source.id : makeId('ai_header'),
      label: String(source.label ?? `Поле ${index + 1}`),
      value: String(source.value ?? ''),
      ...(Number.isFinite(width) ? { width } : {}),
    };
  });
}

function inferBlockTypeFromAiConfig(raw: Record<string, unknown>): string {
  if ('cells' in raw || 'cols' in raw || 'colCount' in raw) return 'sheet';
  return 'custom.data';
}

function normalizeAiConfigForBlock(
  blockType: string,
  raw: Record<string, unknown>,
  current: Record<string, unknown> = {},
): Record<string, unknown> {
  if (blockType === 'sheet') return normalizeSheetConfig(raw, current);
  if (blockType === 'custom.data') return normalizeCustomDataConfig(raw, current);
  return { ...current, ...raw };
}

function shouldCreateInsteadOfUpdate(blockType: string, payload: Record<string, unknown>): boolean {
  if (!AI_MUTABLE_BLOCK_TYPES.has(blockType)) return true;
  if (blockType !== 'ai.micro-agent') return false;
  return Object.keys(payload).some(
    (key) => !['blockPrompt', 'model', 'lastResult', 'lastActionType'].includes(key),
  );
}

const COLS = { lg: 12, md: 12, sm: 6, xs: 4, xxs: 2 };
const BREAKPOINTS = { lg: 1200, md: 996, sm: 768, xs: 480, xxs: 0 };

type Props = {
  pageKey: string;
  tenantId: string;
  /**
   * Кабинет (воркспейс), в котором отрисована эта раскладка. Передаётся в
   * load/save/delete как `?workspaceId=` — иначе отложенный (debounce/unmount)
   * save после переключения кабинета попал бы уже в НОВЫЙ кабинет: сервер
   * резолвит активный кабинет по куке, а она к тому моменту уже сменилась.
   * Сервер валидирует принадлежность id паре (tenant,user).
   */
  workspaceId?: string;
  initialBlocks: BlockInstance[];
  /** Tabs can await the mounted layout's pending save before switching, cloning or deleting. */
  onLayoutFlushReady?: (flush: (() => Promise<BlockInstance[] | null>) | null) => void;
  /** Обёртка для контекста данных страницы (например CashflowDataProvider) */
  children?: (rendered: React.ReactNode) => React.ReactNode;
  /**
   * v0.22.0: панель «Период и источник». Default `'auto'` — показываем, если
   * на странице есть bound-блоки (stat/chart/top-categories/kpi.grid c
   * sourceBinding.mode='global' или cashflow.transactions без period override).
   * `'never'` — никогда (например для inbox без cashflow-блоков).
   * `'always'` — всегда (для cashflow).
   */
  periodPanel?: 'auto' | 'always' | 'never';
  /** Показывать чипы выбора источника (transactions.source). */
  showSourceFilter?: boolean;
  /** Подпись над панелью периода (default — generic). */
  periodPanelDescription?: string;
};

export function BlockGrid(props: Props) {
  // Если внешний код уже обернул в PagePeriodProvider/PageSourceProvider
  // (например cashflow-client передаёт собственный wrap для совместимости) —
  // не создаём дублирующих провайдеров, иначе inner state перебьёт outer.
  const hasPagePeriod = useContext(PagePeriodContext) !== null;
  const hasPageSource = useContext(PageSourceContext) !== null;
  const key = JSON.stringify([props.tenantId, props.workspaceId, props.pageKey]);
  const inner = <BlockGridInner key={key} {...props} />;
  let wrapped = inner;
  if (!hasPageSource) {
    wrapped = (
      <PageSourceProvider pageKey={props.pageKey} defaultValue={null}>
        {wrapped}
      </PageSourceProvider>
    );
  }
  if (!hasPagePeriod) {
    const hasOzonPeriod = props.pageKey === OZON_DASHBOARD || props.initialBlocks.some(
      (block) => block.type.startsWith('unit.ozon-') && getBlockDef(block.type)?.usesPeriod,
    );
    wrapped = (
      <PagePeriodProvider
        pageKey={props.pageKey}
        tenantId={props.tenantId}
        workspaceId={props.workspaceId}
        maxDays={hasOzonPeriod ? OZON_MAX_PERIOD_DAYS : undefined}
        defaultPreset="mtd"
      >
        {wrapped}
      </PagePeriodProvider>
    );
  }
  return wrapped;
}

function BlockGridInner({
  pageKey,
  tenantId,
  workspaceId,
  initialBlocks,
  onLayoutFlushReady,
  children,
  periodPanel = 'auto',
  showSourceFilter = false,
  periodPanelDescription,
}: Props) {
  const [blocks, setBlocks] = useState<BlockInstance[]>(() => sanitizeBlocks(initialBlocks));
  const blockValuesApi = useContext(BlockValuesContext);
  const [editMode, setEditMode] = useState(false);
  const [showAdd, setShowAdd] = useState(false);
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const [settingsId, setSettingsId] = useState<string | null>(null);
  const [aiBlockId, setAiBlockId] = useState<string | null>(null);

  // Глобальный mount-time листенер: блоки внутри (через EmptySourcePlaceholder
  // или иные UI-элементы) могут кинуть `block-open-settings` событие — это
  // открывает Settings dialog для указанного blockId. Дёшево + не требует
  // прокидывать prop в каждый Render.
  useEffect(() => {
    function onOpenSettings(e: Event) {
      const detail = (e as CustomEvent<{ blockId?: string }>).detail;
      if (detail?.blockId) setSettingsId(detail.blockId);
    }
    window.addEventListener('block-open-settings', onOpenSettings as EventListener);
    return () => {
      window.removeEventListener('block-open-settings', onOpenSettings as EventListener);
    };
  }, []);
  const [writeStatus, setWriteStatus] = useState<LayoutWriteStatus>('idle');
  const resetting = writeStatus === 'resetting';
  /**
   * Режим визуализации: 'grid' — react-grid-layout, 'map' — node-editor
   * (React Flow) с раскладкой связей. Переключается кнопкой «Связи».
   */
  const [viewMode, setViewMode] = useState<'grid' | 'map'>('grid');
  /** Активный drag/resize — для усиления фон-сетки */
  const [gridActive, setGridActive] = useState(false);
  const gridContainerRef = useRef<HTMLDivElement | null>(null);
  /**
   * Геометрия фон-сетки. Точки рисуются строго в центре каждого margin-gap
   * между ячейками RGL — то есть точно туда, куда блок «прилипнет».
   *  - sizeX/sizeY  → background-size (тайл = colW+marginX × rowH+marginY)
   *  - posX/posY   → background-position (offset = colW × rowH, чтобы дот в радиальном
   *    градиенте at(5px,5px) попадал в центр гэпа между cell(0,0) и cell(1,1))
   * Пересчитывается ResizeObserver'ом по реальной ширине .block-grid-surface.
   * Дефолтные значения нужны до первого measure (SSR + first paint).
   */
  const [gridMetrics, setGridMetrics] = useState({
    sizeX: 100,
    sizeY: 50,
    posX: 90,
    posY: 40,
  });
  /**
   * SAFEGUARD против критического бага «блоки исчезают»: если хоть раз были
   * не-пустые blocks, мы НЕ позволяем сохранять [] без явного намерения user'а
   * (Reset / поочерёдное удаление через X). Защита от race condition в RGL,
   * где onLayoutChange может прислать [] во время mount/unmount.
   */
  const hadBlocksRef = useRef<boolean>((initialBlocks?.length ?? 0) > 0);
  const explicitClearRef = useRef<boolean>(false);
  /** Set ID блоков, участвующих в связях (source или target) — для микро-иконки */
  const participatingIds = useMemo(() => {
    return collectBlockRelationIds(blocks, pageKey);
  }, [blocks, pageKey]);
  /** Map blockId → label для BlockReferencePicker в settings dialog */
  const blockLabels = useMemo(() => {
    const m: Record<string, string> = {};
    for (const b of blocks) {
      const def = getBlockDef(b.type);
      m[b.id] = b.appearance?.title ?? def?.displayName ?? b.id;
    }
    return m;
  }, [blocks]);

  // showPanel: показывать ли inline-контрол периода в тулбаре.
  //  - 'never' — скрыт (страницы без page-period)
  //  - 'always' / 'auto' — виден в тулбаре как компактная кнопка
  const showPanel = periodPanel !== 'never';
  // Bound-блоки → нужны cashflow virtual sources (income/expense/balance KPI).
  const needsVirtualSources = useMemo(() => {
    if (periodPanel === 'never') return false;
    // pageHasGlobalBoundBlocks был вызван внутри hook'а — reuse через !collapsed default.
    // Простее: ставим bridge если есть любые bound-блоки на странице.
    return blocks.some((b) => {
      const cfg = (b.config ?? {}) as Record<string, unknown>;
      const isBound =
        b.type === 'stat.income' ||
        b.type === 'stat.expense' ||
        b.type === 'stat.balance' ||
        b.type === 'stat.custom' ||
        b.type === 'cashflow.top-categories' ||
        b.type === 'chart.cashflow' ||
        b.type === 'kpi.grid' ||
        b.type === 'cashflow.transactions';
      void cfg;
      return isBound;
    });
  }, [blocks, periodPanel]);
  /** URL раскладки с явным кабинетом (см. Props.workspaceId). */
  const layoutUrl = useMemo(
    () =>
      `/api/blocks/layout/${pageKey}${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ''}`,
    [pageKey, workspaceId],
  );
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /**
   * Текущий breakpoint react-grid-layout. Нужен чтобы НЕ перезаписывать «канонический»
   * lg-layout позициями, авто-сгенерированными для узких экранов. Иначе после
   * sm→lg блоки оставались бы в одну колонку. Sync'ится из двух мест:
   *   1) RGL.onBreakpointChange (при ресайзе окна)
   *   2) recompute() в ResizeObserver-effect — для начальной инициализации.
   * Стартовое значение 'lg' безопасно для SSR (server не знает ширину).
   */
  const currentBreakpointRef = useRef<string>('lg');

  const { scope: periodScopeKey, resetAllOverrides } = usePagePeriod();
  const mounted = useRef(false);
  const currentBlocks = useRef(blocks);
  const layoutStatus = useRef<LayoutWriteStatus>('idle');
  const editVersion = useRef(0);
  useEffect(() => { currentBlocks.current = blocks; }, [blocks]);

  const writer = useMemo(() => createLayoutWriter<BlockInstance[]>({
    status: (status) => {
      layoutStatus.current = status;
      if (mounted.current) setWriteStatus(status);
    },
    async put(next) {
      const body = JSON.stringify({ blocks: next });
      // A single acknowledged PUT also covers flushes. Browsers cap keepalive bodies at 64 KiB.
      const response = await fetch(layoutUrl, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: new TextEncoder().encode(body).byteLength < 64 * 1024,
      });
      return response.ok && (await response.json())?.ok === true;
    },
    async reset() {
      const response = await fetch(layoutUrl, { method: 'DELETE', keepalive: true });
      if (!response.ok) return false;
      const data = await response.json();
      if (data?.ok !== true || !Array.isArray(data.blocks)) return false;
      const next = inheritPagePeriod(sanitizeBlocks(data.blocks), (type) => !!getBlockDef(type)?.usesPeriod);
      try {
        clearLayoutPins(window.localStorage, periodScopeKey, [...currentBlocks.current, ...next]);
      } catch {
        // Explicit global modes in the defaults work even when browser storage is blocked.
      }
      if (mounted.current) {
        resetAllOverrides();
        hadBlocksRef.current = next.length > 0;
        explicitClearRef.current = false;
        setBlocks(next);
      }
      return true;
    },
  }), [layoutUrl, periodScopeKey, resetAllOverrides]);

  const cancelSaveTimer = useCallback(() => {
    if (saveTimer.current !== null) clearTimeout(saveTimer.current);
    saveTimer.current = null;
  }, []);

  const scheduleSave = useCallback((next: BlockInstance[]) => {
    // RGL can report an empty layout during mount. Only explicit removal may clear an occupied page.
    if (writer.isResetting() || (!next.length && hadBlocksRef.current && !explicitClearRef.current)) return;
    hadBlocksRef.current = next.length > 0;
    explicitClearRef.current = false;
    editVersion.current += 1;
    writer.stage(next);
    cancelSaveTimer();
    saveTimer.current = setTimeout(() => {
      saveTimer.current = null;
      void writer.flush();
    }, 300);
  }, [writer, cancelSaveTimer]);

  const flushSave = useCallback(() => {
    cancelSaveTimer();
    void writer.flush();
  }, [cancelSaveTimer, writer]);

  useEffect(() => {
    if (!onLayoutFlushReady) return;
    onLayoutFlushReady(async () => {
      if (writer.isResetting()) return null;
      cancelSaveTimer();
      const version = editVersion.current;
      await writer.flush();
      // Another edit during the request still has its own scheduled save. Keep the grid mounted.
      if (!mounted.current || version !== editVersion.current || layoutStatus.current === 'save-error'
        || writer.isResetting()) return null;
      return currentBlocks.current;
    });
    return () => onLayoutFlushReady(null);
  }, [cancelSaveTimer, onLayoutFlushReady, writer]);

  useEffect(() => {
    mounted.current = true;
    window.addEventListener('beforeunload', flushSave);
    return () => {
      mounted.current = false;
      window.removeEventListener('beforeunload', flushSave);
      flushSave();
    };
  }, [flushSave]);

  // Точные метрики фон-сетки. Должны полностью совпадать с math RGL:
  //   colW       = (containerWidth - margin[0] * (cols - 1)) / cols
  //   stepX      = colW + margin[0]   (один тайл = одна колонка + один gap)
  //   stepY      = rowHeight + margin[1] = 50
  //   positionX  = colW                (чтобы дот at(5,5) ушёл в центр первого гэпа)
  //   positionY  = rowHeight           (аналогично по вертикали)
  // Брейкпоинты cols берутся из BREAKPOINTS/COLS — точно как в RGL.
  useEffect(() => {
    const el = gridContainerRef.current;
    if (!el) return;
    const MARGIN_X = 10;
    const MARGIN_Y = 10;
    const ROW_H = 40;

    const recompute = () => {
      const width = el.clientWidth;
      if (width <= 0) return;
      let cols = COLS.lg;
      let bp = 'lg';
      if (width < BREAKPOINTS.xs) {
        cols = COLS.xxs;
        bp = 'xxs';
      } else if (width < BREAKPOINTS.sm) {
        cols = COLS.xs;
        bp = 'xs';
      } else if (width < BREAKPOINTS.md) {
        cols = COLS.sm;
        bp = 'sm';
      } else if (width < BREAKPOINTS.lg) {
        cols = COLS.md;
        bp = 'md';
      } else {
        cols = COLS.lg;
        bp = 'lg';
      }
      // Синхронизируем breakpoint ref — onLayoutChange использует его, чтобы
      // решить, можно ли перезаписывать blocks (см. комментарий у ref'а).
      currentBreakpointRef.current = bp;
      const colW = (width - MARGIN_X * (cols - 1)) / cols;
      const sizeX = colW + MARGIN_X;
      const sizeY = ROW_H + MARGIN_Y;
      const posX = colW;
      const posY = ROW_H;
      setGridMetrics((prev) =>
        prev.sizeX === sizeX && prev.sizeY === sizeY && prev.posX === posX && prev.posY === posY
          ? prev
          : { sizeX, sizeY, posX, posY }
      );
    };

    recompute();
    const ro = new ResizeObserver(recompute);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const layouts = useMemo((): Record<string, Layout[]> => {
    const lg = blocks.map((b) => ({
      i: b.id,
      x: b.x,
      y: b.y,
      w: b.w,
      h: b.h,
      // По умолчанию разрешаем 1x1 — блоки могут override через minSize
      minW: getBlockDef(b.type)?.minSize.w ?? 1,
      minH: getBlockDef(b.type)?.minSize.h ?? 1,
    }));
    const stack = needsNarrowLayout(pageKey, blocks);
    if (!stack) return { lg, md: lg };
    return {
      lg,
      md: lg,
      sm: narrowGridLayout(blocks, lg, COLS.sm),
      xs: narrowGridLayout(blocks, lg, COLS.xs),
      xxs: narrowGridLayout(blocks, lg, COLS.xxs),
    };
  }, [blocks, pageKey]);

  function onLayoutChange(layout: Layout[]) {
    if (writer.isResetting()) return;
    // CRITICAL: на узких breakpoint'ах (sm/xs/xxs) RGL авто-генерирует layout
    // из lg (12-col → 6/4/2 cols), и onLayoutChange приходит с этими «сжатыми»
    // позициями. Если их сохранить в blocks, оригинальный lg-layout будет
    // потерян: при ресайзе окна обратно в lg блоки останутся в одну колонку
    // (это был баг, который пользователь увидел на скриншоте). Поэтому
    // персистим ТОЛЬКО на канонических breakpoint'ах (lg/md — оба 12 cols).
    // На узких экранах изменения остаются в state RGL и сбросятся при
    // возврате к широкому экрану — то, что нужно.
    const bp = currentBreakpointRef.current;
    if (bp !== 'lg' && bp !== 'md') return;
    // При первом измерении ResizeObserver может ещё не успеть обновить bp.
    // RGL may report a compact layout before its breakpoint callback. Never save
    // the phone/tablet geometry into the workspace's desktop arrangement.
    if ((gridContainerRef.current?.clientWidth ?? 0) < BREAKPOINTS.md) return;

    setBlocks((prev) => {
      // SAFETY: если RGL прислал пустой layout, а блоки есть — игнорируем (баг RGL во время mount)
      if (layout.length === 0 && prev.length > 0) return prev;

      const byId = new Map(layout.map((l) => [l.i, l]));
      let changed = false;
      const next = prev.map((b) => {
        const l = byId.get(b.id);
        if (!l) return b;
        if (l.x === b.x && l.y === b.y && l.w === b.w && l.h === b.h) return b;
        changed = true;
        return { ...b, x: l.x, y: l.y, w: l.w, h: l.h };
      });
      // Сохраняем только если действительно что-то изменилось — иначе бесконечные ре-рендеры
      if (!changed) return prev;
      scheduleSave(next);
      return next;
    });
  }

  function onBreakpointChange(newBreakpoint: string) {
    currentBreakpointRef.current = newBreakpoint;
  }

  function onAddBlock(result: AddBlockResult) {
    const def = getBlockDef(result.type);
    if (!def) return;
    const id = makeId('b');
    const maxY = blocks.reduce((m, b) => Math.max(m, b.y + b.h), 0);
    const newBlock: BlockInstance = {
      id,
      type: result.type,
      x: 0,
      y: maxY,
      w: result.size.w,
      h: result.size.h,
      config: result.config,
      appearance: result.appearance,
    };
    setBlocks((prev) => {
      const next = [...prev, newBlock];
      scheduleSave(next);
      return next;
    });
    setShowAdd(false);
  }

  function onRemoveBlock(id: string) {
    setBlocks((prev) => {
      const next = prev.filter((b) => b.id !== id);
      // Если user удалил ПОСЛЕДНИЙ блок — это явное намерение очистить страницу
      if (next.length === 0 && prev.length > 0) {
        explicitClearRef.current = true;
      }
      scheduleSave(next);
      return next;
    });
  }

  function onConfigChange(id: string, config: Record<string, unknown>) {
    updateBlock(id, { config });
  }

  /* ── Mindmap (режим «Карта связей») ── */

  /** Сохранить позицию узла после drag (не трогает грид-поля x/y/w/h). */
  const handleMindmapMove = useCallback(
    (id: string, position: { x: number; y: number }) => {
      setBlocks((prev) => {
        const next = prev.map((b) =>
          b.id === id
            ? { ...b, mindmap: { x: position.x, y: position.y, collapsed: b.mindmap?.collapsed } }
            : b,
        );
        scheduleSave(next);
        return next;
      });
    },
    [scheduleSave],
  );

  /** Свернуть/развернуть узел; позицию сохраняем (выводим из грида, если её нет). */
  const handleToggleCollapse = useCallback(
    (id: string) => {
      setBlocks((prev) => {
        const next = prev.map((b) => {
          if (b.id !== id) return b;
          const pos = blockMindmapPosition(b);
          return { ...b, mindmap: { x: pos.x, y: pos.y, collapsed: !isBlockCollapsed(b) } };
        });
        scheduleSave(next);
        return next;
      });
    },
    [scheduleSave],
  );

  /** Стабильный config-колбек для узлов карты (для редактирования внутри блока). */
  const handleMapConfigChange = useCallback(
    (id: string, config: Record<string, unknown>) => {
      setBlocks((prev) => {
        const next = prev.map((b) => (b.id === id ? { ...b, config } : b));
        scheduleSave(next);
        return next;
      });
    },
    [scheduleSave],
  );

  function applyAiConfigToBlock(id: string, blockType: string, payload: Record<string, unknown>) {
    setBlocks((prev) => {
      const next = prev.map((b) => {
        if (b.id !== id) return b;
        return {
          ...b,
          config: normalizeAiConfigForBlock(blockType, payload, b.config ?? {}),
        };
      });
      scheduleSave(next);
      return next;
    });
  }

  function createBlockFromAi(blockType: string, rawConfig: Record<string, unknown>) {
    const fallbackType = inferBlockTypeFromAiConfig(rawConfig);
    const def = getBlockDef(blockType) ?? getBlockDef(fallbackType);
    if (!def) return;

    setBlocks((prev) => {
      const maxY = prev.reduce((m, b) => Math.max(m, b.y + b.h), 0);
      const config = normalizeAiConfigForBlock(
        def.type,
        rawConfig,
        def.defaultConfig?.() ?? {},
      );
      const newBlock: BlockInstance = {
        id: makeId('ai_block'),
        type: def.type,
        x: 0,
        y: maxY,
        w: def.defaultSize.w,
        h: def.defaultSize.h,
        config,
        appearance: typeof config.title === 'string' ? { title: config.title } : undefined,
      };
      const next = [...prev, newBlock];
      scheduleSave(next);
      return next;
    });
  }

  function applyAiAction(action: SuggestedAction) {
    if (!aiBlockId) return;
    const target = blocks.find((b) => b.id === aiBlockId);
    if (!target) return;

    if (action.type === 'update_block') {
      if (shouldCreateInsteadOfUpdate(target.type, action.payload)) {
        createBlockFromAi(inferBlockTypeFromAiConfig(action.payload), action.payload);
        return;
      }
      applyAiConfigToBlock(target.id, target.type, action.payload);
      return;
    }

    if (action.type === 'create_block') {
      createBlockFromAi(action.payload.blockType, action.payload.config);
    }
  }

  function updateBlock(id: string, patch: Partial<BlockInstance>) {
    setBlocks((prev) => {
      const next = prev.map((b) => (b.id === id ? { ...b, ...patch } : b));
      scheduleSave(next);
      return next;
    });
  }

  function applyPeriodToAll() {
    // Один снимок текущей раскладки, без перезаписи колонок, фильтров или оформления.
    setBlocks((prev) => {
      const next = inheritPagePeriod(prev, (type) => !!getBlockDef(type)?.usesPeriod);
      if (next !== prev) scheduleSave(next);
      return next;
    });
  }

  async function performReset() {
    cancelSaveTimer();
    await writer.reset();
    if (mounted.current) setShowResetConfirm(false);
  }

  function resetToDefaults() {
    setShowResetConfirm(true);
  }

  const settingsBlock = blocks.find((b) => b.id === settingsId) ?? null;
  const settingsDef = settingsBlock ? getBlockDef(settingsBlock.type) : null;

  const grid = (
    <div
      ref={gridContainerRef}
      className="block-grid-surface relative"
      data-edit={editMode ? 'true' : 'false'}
      data-active={gridActive ? 'true' : 'false'}
      style={{
        backgroundSize: `${gridMetrics.sizeX}px ${gridMetrics.sizeY}px`,
        backgroundPosition: `${gridMetrics.posX}px ${gridMetrics.posY}px`,
      }}
    >
      <ResponsiveGridLayout
        className="layout"
        layouts={layouts}
        breakpoints={BREAKPOINTS}
        cols={COLS}
        rowHeight={40}
        isDraggable={true}
        isResizable={true}
        onLayoutChange={onLayoutChange}
        onBreakpointChange={onBreakpointChange}
        onDragStart={() => setGridActive(true)}
        onDragStop={() => setGridActive(false)}
        onResizeStart={() => setGridActive(true)}
        onResizeStop={() => setGridActive(false)}
        draggableHandle=".block-drag-handle"
        margin={[10, 10]}
        containerPadding={[0, 0]}
      >
        {blocks.map((b) => {
          const def = getBlockDef(b.type);
          if (!def) return null;
          const Render = def.Render;
          return (
            <div key={b.id} data-block-id={b.id} data-block-type={b.type} className={editMode ? 'block-edit-mode' : undefined}>
              <BlockChrome
                editMode={editMode}
                appearance={b.appearance}
                block={b}
                currentPageKey={pageKey}
                hasRelations={participatingIds.has(b.id)}
                skeletonVariant={def.skeletonVariant}
                onRemove={() => onRemoveBlock(b.id)}
                onOpenSettings={() => setSettingsId(b.id)}
                onOpenAi={() => setAiBlockId(b.id)}
              >
                <BlockSizeProvider minContent={def.minContentSize}>
                  <Render
                    instance={b}
                    tenantId={tenantId}
                    onConfigChange={(cfg) => onConfigChange(b.id, cfg)}
                  />
                </BlockSizeProvider>
              </BlockChrome>
            </div>
          );
        })}
      </ResponsiveGridLayout>
    </div>
  );

  // Режим «Карта связей» — node-editor (React Flow). Рендерится вместо грида.
  const mapEl = (
    <BlockMindmap
      blocks={blocks}
      pageKey={pageKey}
      tenantId={tenantId}
      onMindmapMove={handleMindmapMove}
      onToggleCollapse={handleToggleCollapse}
      onConfigChange={handleMapConfigChange}
      onOpenSettings={(id) => setSettingsId(id)}
      onOpenAi={(id) => setAiBlockId(id)}
    />
  );

  const content = viewMode === 'map' ? mapEl : grid;
  const periodHeader = viewMode === 'grid' && showPanel && (
    <PagePeriodHeader
      description={periodPanelDescription}
      showSourceFilter={showSourceFilter}
      onApplyToAll={applyPeriodToAll}
    />
  );

  return (
    <BlockValuesProvider>
      <PageSnapshotPublisher pageKey={pageKey} blocks={blocks} />
      <div className="min-w-0 space-y-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {pageKey === OZON_DASHBOARD && periodHeader}
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-[11px] text-muted-foreground empty:hidden">
            {writeStatus === 'saving' && <span role="status">Сохранение…</span>}
            {(writeStatus === 'save-error' || writeStatus === 'reset-error') && (
              <div role="alert" className="flex flex-wrap items-center gap-x-2 text-xs text-destructive">
                <span>{writeStatus === 'reset-error'
                  ? 'Не удалось сбросить раскладку.'
                  : 'Изменения не сохранены.'}</span>
                <button type="button" className="min-h-8 font-medium underline underline-offset-2"
                  onClick={writeStatus === 'reset-error' ? resetToDefaults : flushSave}>
                  Повторить
                </button>
              </div>
            )}
            {editMode && (
              <span className="inline-flex h-5 items-center rounded-full bg-amber-50 px-2 font-medium text-amber-700 ring-1 ring-inset ring-amber-200 dark:bg-amber-950 dark:text-amber-400 dark:ring-amber-800">
                Редактирование
              </span>
            )}
          </div>
        <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end gap-1.5">
          {pageKey !== OZON_DASHBOARD && periodHeader}
          {/* Переключатель Грид ↔ Карта связей */}
          {blocks.length > 0 && (
            <Button
              variant={viewMode === 'map' ? 'default' : 'ghost'}
              size="sm"
              onClick={() => {
                if (editMode) {
                  flushSave();
                  setEditMode(false);
                }
                setViewMode((v) => (v === 'map' ? 'grid' : 'map'));
              }}
              title={
                viewMode === 'map'
                  ? 'Вернуться к сетке'
                  : 'Карта блоков и связей'
              }
            >
              {viewMode === 'map' ? (
                <>
                  <LayoutGrid /> Сетка
                </>
              ) : (
                <>
                  <Network /> Карта
                </>
              )}
            </Button>
          )}
          {viewMode === 'grid' && editMode && (
            <>
              <Button variant="ghost" size="sm" onClick={resetToDefaults}>
                <RotateCcw /> Сбросить
              </Button>
              <Button variant="outline" size="sm" onClick={() => setShowAdd(true)}>
                <Plus /> Добавить
              </Button>
            </>
          )}
          {viewMode === 'grid' && (
            <Button
              variant={editMode ? 'default' : 'outline'}
              size="sm"
              onClick={() => {
                if (editMode) flushSave();
                setEditMode((v) => !v);
              }}
            >
              {editMode ? (
                <>
                  <Check /> Готово
                </>
              ) : (
                <>
                  <Pencil /> Настроить
                </>
              )}
            </Button>
          )}
        </div>
      </div>

      {/* Virtual sources bridge — фетчит cashflow KPI с page-level period/source
          и публикует как `__virtual:cashflow.kpi.*` для cross-block bindings. */}
      {needsVirtualSources && <VirtualSourcesBridge />}

      {blocks.length === 0 ? (
        <EmptyState
          onAdd={() => {
            setEditMode(true);
            setShowAdd(true);
          }}
          onReset={resetToDefaults}
        />
      ) : children ? (
        children(content)
      ) : (
        content
      )}

      <AddBlockDialog
        open={showAdd}
        pageKey={pageKey}
        existingTypes={blocks.map((b) => b.type)}
        onAdd={onAddBlock}
        onClose={() => setShowAdd(false)}
      />

      {settingsBlock && settingsDef && (
        <BlockSettingsDialog
          open={settingsId !== null}
          onClose={() => setSettingsId(null)}
          def={settingsDef}
          instance={settingsBlock}
          blockLabels={blockLabels}
          allBlocks={blocks}
          pageKey={pageKey}
          onChange={(patch) => updateBlock(settingsBlock.id, patch)}
        />
      )}

      {/* AI Micro-Agent Dialog */}
      <MicroAgentDialog
        open={aiBlockId !== null}
        onOpenChange={(o) => { if (!o) setAiBlockId(null); }}
        blockContext={aiBlockId ? (() => {
          const target = blocks.find((b) => b.id === aiBlockId);
          const def = target ? getBlockDef(target.type) : undefined;
          // Приоритет: aiPromptSupplement > legacy aiPrompt > config.blockPrompt (ai.micro-agent)
          const legacyPrompt =
            target?.type === 'ai.micro-agent' && typeof target?.config?.blockPrompt === 'string'
              ? (target.config.blockPrompt as string)
              : undefined;
          // Live values из BlockValuesStore (если блок публикует значения)
          const liveOutput = aiBlockId ? (() => {
            try {
              // BlockValuesContext доступен через useContext только в хуках —
              // используем уже подключённый blockValuesApi из хука ниже
              return blockValuesApi?.get().values.get(aiBlockId);
            } catch { return undefined; }
          })() : undefined;
          return {
            blockId: aiBlockId,
            blockType: target?.type,
            blockTitle: target?.appearance?.title ?? def?.displayName,
            blockData: target?.config as Record<string, unknown> | undefined,
            pageKey,
            aiPromptSupplement: target?.aiPromptSupplement,
            aiPrompt: target?.aiPrompt ?? legacyPrompt,
            publishedValue: liveOutput ? Object.fromEntries(
              Object.entries(liveOutput).filter(([k]) => !k.startsWith('__'))
            ) : undefined,
            publishedMoney: typeof liveOutput?.__money === 'string' ? liveOutput.__money : undefined,
            publishedPeriodKey: typeof liveOutput?.__periodKey === 'string' ? liveOutput.__periodKey : undefined,
          } satisfies BlockContext;
        })() : undefined}
        onApply={applyAiAction}
      />

      <AlertDialog open={showResetConfirm} onOpenChange={(open) => {
        if (!writer.isResetting()) setShowResetConfirm(open);
      }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Сбросить раскладку к исходной?</AlertDialogTitle>
            <AlertDialogDescription>
              Блоки и их настройки вернутся к исходному виду. Выбранный период страницы сохранится.
              Отменить сброс нельзя.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={resetting}>Отмена</AlertDialogCancel>
            <AlertDialogAction
              disabled={resetting}
              onClick={(event) => {
                event.preventDefault();
                void performReset();
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {resetting ? 'Сбрасываем…' : 'Сбросить'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      </div>
    </BlockValuesProvider>
  );
}
