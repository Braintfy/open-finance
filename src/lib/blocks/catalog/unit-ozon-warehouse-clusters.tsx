// PURPOSE: Ozon warehouse snapshot and active posting value by creation day in Moscow.

'use client';

import { useCallback, useMemo, useState } from 'react';
import { z } from 'zod';
import {
  Map as MapIcon, Lock, ArrowUp, ArrowDown, ArrowUpDown, ChevronRight, ChevronDown,
} from 'lucide-react';
import { Card } from '@/components/ui/card';
import { useBlockSize } from '@/components/blocks/block-size';
import { PeriodPicker } from '@/components/blocks/period-picker';
import { formatPeriodKey, useBlockValuePublisher } from '@/lib/blocks/values';
import { useBlockPeriod, type PeriodOverride } from '@/lib/blocks/use-block-period';
import { formatPeriodDates, ozonPeriodOverride, ozonPeriodPatch } from '@/lib/blocks/analytics-period';
import { useEffectivePeriod } from '@/lib/blocks/page-period-context';
import {
  ozonPeriodToSearchParams, resolveOzonQueryPeriod,
} from '@/lib/marketplaces/ozon/query-period';
import {
  isStale, moscowTime, periodLabel, publishWarehouseTotals, storeLabel, validStockDates,
} from '@/lib/marketplaces/ozon/stock-analytics';
import {
  isWarehouseSortKey, DEFAULT_WAREHOUSE_LIMIT, MAX_WAREHOUSE_LIMIT, stockDays,
  type WarehouseAggRow, type HiddenWarehousesAgg,
} from '@/lib/marketplaces/ozon/cluster-agg';
import type {
  OzonClusterStocksResponse, OzonClusterStocksRow,
} from '@/app/api/marketplaces/ozon/cluster-stocks-v2/route';
import { StockAccountSetting, StockNotice, StockReload, useStockData } from './unit-ozon-stock-clusters';
import type { BlockDef, BlockRenderProps, BlockSettingsFormProps } from '../types';

const CLUSTER_COLUMN_KEYS = [
  'clusterName',
  'warehouseName',
  'totalStock',
  'freeStock',
  'reservedStock',
  'promisedStock',
  'skuCount',
  'sharePct',
  'ordersInPeriod',
  'unitsInPeriod',
  'revenueInPeriod',
  'dsiDays',
] as const;
export type ClusterColumnKey = (typeof CLUSTER_COLUMN_KEYS)[number];

export const OzonWarehouseClustersBlockConfigSchema = z.object({
  accountId: z.string().nullable().default(null),
  periodMode: z.enum(['global', 'override']).optional(),
  periodPreset: z
    .enum(['today', 'yesterday', '7d', '14d', '30d', 'mtd', 'custom'])
    .default('30d'),
  customFrom: z.string().nullable().default(null),
  customTo: z.string().nullable().default(null),
  visibleColumns: z
    .array(z.enum(CLUSTER_COLUMN_KEYS))
    .default([
      'clusterName',
      'totalStock',
      'freeStock',
      'reservedStock',
      'sharePct',
      'ordersInPeriod',
      'revenueInPeriod',
      'dsiDays',
    ]),
  showShareBar: z.boolean().default(true),
  /** Разрез таблицы. Дефолт 'cluster' — поведение до Этапа 2a. */
  groupBy: z.enum(['cluster', 'warehouse']).default('cluster'),
  /**
   * Источник остатков (Этап 2b): фулфилмент Ozon, свои склады продавца или
   * оба сразу. Дефолт 'all' — поведение до появления FBS-стейджа.
   */
  source: z.enum(['all', 'FBO', 'FBS']).default('all'),
  /** rowKey кластеров, раскрытых в режиме складов. */
  expandedClusters: z.array(z.string()).default([]),
  /** Топ-N складов на кластер (у крупных продавцов складов сотни). */
  warehouseLimit: z
    .number()
    .int()
    .min(1)
    .max(MAX_WAREHOUSE_LIMIT)
    .default(DEFAULT_WAREHOUSE_LIMIT),
});
export type OzonWarehouseClustersBlockConfig = z.infer<
  typeof OzonWarehouseClustersBlockConfigSchema
>;
export type GroupBy = OzonWarehouseClustersBlockConfig['groupBy'];
export type SourceFilter = OzonWarehouseClustersBlockConfig['source'];

const SOURCE_OPTIONS: Array<{ key: SourceFilter; label: string; title: string }> = [
  { key: 'all', label: 'Все', title: 'Остатки Ozon (FBO) и склады продавца (FBS) вместе' },
  { key: 'FBO', label: 'FBO', title: 'Только фулфилмент Ozon' },
  { key: 'FBS', label: 'FBS', title: 'Только собственные склады продавца (FBS/rFBS)' },
];

function parseConfig(raw: unknown): OzonWarehouseClustersBlockConfig {
  return OzonWarehouseClustersBlockConfigSchema.parse(raw ?? {});
}

const LABELS: Record<ClusterColumnKey, string> = {
  clusterName: 'Кластер',
  warehouseName: 'Склад',
  totalStock: 'Всего, шт.',
  freeStock: 'Свободно, шт.',
  reservedStock: 'Резерв, шт.',
  promisedStock: 'Ожидается, шт.',
  skuCount: 'SKU',
  sharePct: 'Доля, %',
  ordersInPeriod: 'Отправления',
  unitsInPeriod: 'Заказано, шт.',
  revenueInPeriod: 'Сумма заказов',
  dsiDays: 'Запас, дн.',
};

const GROUP_OPTIONS = [
  { key: 'cluster', label: 'Кластеры', title: 'Географические кластеры Ozon' },
  { key: 'warehouse', label: 'Склады', title: 'Развернуть состав кластеров по складам' },
] as const;

function Segments<K extends string>({ label, value, onChange, items }: {
  label: string; value: K; onChange: (key: K) => void;
  items: ReadonlyArray<{ key: K; label: string; title: string }>;
}) {
  return (
    <div role="group" aria-label={label} className="inline-flex shrink-0 rounded-md bg-muted p-0.5">
      {items.map((item) => (
        <button key={item.key} type="button" aria-pressed={value === item.key} title={item.title}
          onClick={() => onChange(item.key)}
          className={`min-h-7 rounded px-2 text-xs transition ${value === item.key
            ? 'bg-background font-medium text-blue-700 shadow-sm dark:text-blue-300'
            : 'text-muted-foreground hover:text-foreground'}`}>
          {item.label}
        </button>
      ))}
    </div>
  );
}

type Metric = Exclude<ClusterColumnKey, 'clusterName' | 'warehouseName'>;
type Sort = { key: Metric | 'clusterName'; dir: 'asc' | 'desc' };
type Figures = OzonClusterStocksRow | WarehouseAggRow | HiddenWarehousesAgg;
type DisplayRow = {
  key: string; name: string; kind: 'cluster' | 'warehouse' | 'rest';
  figures: Figures; warehouseCount?: number; expanded?: boolean;
};

function valueFor(row: Figures, key: Metric) {
  if (key === 'dsiDays') return row.unitsInPeriod ? row.freeStock / row.unitsInPeriod : null;
  return key === 'revenueInPeriod' ? row.orderValueKopecks : row[key];
}

function sortedRows(rows: OzonClusterStocksRow[], sort: Sort) {
  return [...rows].sort((a, b) => {
    const key = sort.key;
    const direction = sort.dir === 'asc' ? 1 : -1;
    if (key === 'clusterName') return direction * a.clusterName.localeCompare(b.clusterName, 'ru');
    const left = valueFor(a, key);
    const right = valueFor(b, key);
    if (left === null || right === null) return left === right ? 0 : left === null ? 1 : -1;
    return direction * (left - right) || a.clusterName.localeCompare(b.clusterName, 'ru');
  });
}

function displayRows(rows: OzonClusterStocksRow[], expanded: Set<string>): DisplayRow[] {
  const out: DisplayRow[] = [];
  for (const row of rows) {
    const open = Boolean(row.warehousesTotal && expanded.has(row.rowKey));
    out.push({
      key: row.rowKey, name: row.clusterName, figures: row, kind: 'cluster',
      expanded: open, warehouseCount: row.warehousesTotal,
    });
    if (!open) continue;
    for (const wh of row.warehouses ?? []) {
      out.push({ key: `${row.rowKey}:warehouse:${wh.warehouseName}`, name: wh.warehouseName, figures: wh, kind: 'warehouse' });
    }
    const rest = row.hiddenWarehouses;
    if (rest) out.push({
      key: `${row.rowKey}:rest`, name: `Прочие склады · ${rest.count}`, figures: rest, kind: 'rest',
    });
  }
  return out;
}

const rub = new Intl.NumberFormat('ru-RU', {
  style: 'currency', currency: 'RUB', minimumFractionDigits: 2, maximumFractionDigits: 2,
});
const count = new Intl.NumberFormat('ru-RU');
const pct = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

function Figure({ metric, row, data, days, showShareBar }: {
  metric: Metric; row: DisplayRow; data: OzonClusterStocksResponse; days: number; showShareBar: boolean;
}) {
  const { figures: v } = row;
  const { meta } = data;
  const orders = meta.storesWithOrders > 0;
  const stock = meta.warehouseStocksCount > 0;
  if (metric === 'ordersInPeriod') return orders ? count.format(v.ordersInPeriod) : '—';
  if (metric === 'unitsInPeriod') return orders && !meta.invalidLines ? count.format(v.unitsInPeriod) : '—';
  if (metric === 'revenueInPeriod') return orders && !meta.invalidLines ? rub.format(v.orderValueKopecks / 100) : '—';
  if (!stock) return '—';
  if (metric === 'dsiDays') {
    const dsi = stockDays(v.freeStock, v.unitsInPeriod, days);
    return dsi === null || meta.invalidLines ? '—' : count.format(dsi);
  }
  if (metric === 'sharePct') return data.totals.totalStock ? (
    <span className="inline-flex items-center justify-end gap-1.5">
      {showShareBar && (
        <span className="h-1 w-9 overflow-hidden rounded-full bg-muted">
          <span className="block h-full rounded-full bg-blue-500/75" style={{ width: `${v.sharePct}%` }} />
        </span>
      )}
      {pct.format(v.sharePct)}
    </span>
  ) : '—';
  // Unique SKUs cannot be summed for the collapsed warehouse tail.
  if (metric === 'skuCount' && row.kind === 'rest') return '—';
  return count.format(v[metric]);
}

function RowName({ row, toggle }: { row: DisplayRow; toggle: (key: string) => void }) {
  if (row.kind !== 'cluster') return <span className="block pl-4 text-muted-foreground">{row.name}</span>;
  if (!row.warehouseCount) return <span className="font-medium">{row.name}</span>;
  return (
    <button type="button" aria-expanded={row.expanded} onClick={() => toggle(row.key)}
      className="inline-flex min-h-8 w-full items-center gap-1 text-left font-medium hover:text-blue-700 dark:hover:text-blue-300">
      {row.expanded ? <ChevronDown className="shrink-0" size={14} /> : <ChevronRight className="shrink-0" size={14} />}
      <span className="min-w-0">{row.name}</span>
      <span className="text-[11px] text-muted-foreground">{row.warehouseCount}</span>
    </button>
  );
}

function Summary({ data }: { data: OzonClusterStocksResponse }) {
  const { meta } = data;
  const totals = publishWarehouseTotals(data);
  const fmt = (v: number | null) => v === null ? '—' : count.format(v);
  const figures = [
    ['Свободно, шт.', fmt(totals.freeStock)],
    ['Всего с ожидаемым, шт.', fmt(totals.totalStock)],
    ['Отправления', fmt(totals.ordersInPeriod)],
    ['Сумма заказов', totals.revenueInPeriod === null ? '—' : rub.format(totals.revenueInPeriod / 100)],
  ];
  const old = meta.firstWarehouseStocksFetchAt && isStale(meta.firstWarehouseStocksFetchAt, new Date());
  const noCluster = meta.unresolved.unknownWarehouseOrders;
  const noWarehouse = meta.unresolved.noWarehouseOrders;
  return (
    <div className="space-y-2 border-b border-border/50 px-3 py-2">
      <dl className="flex flex-wrap gap-x-5 gap-y-2">
        {figures.map(([title, value]) => (
          <div key={title} className="min-w-28 flex-1">
            <dt className="text-[11px] text-muted-foreground">{title}</dt>
            <dd className="text-sm font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="space-y-0.5 text-[11px] text-muted-foreground">
        <div className="break-words font-medium text-foreground">
          {storeLabel(data.stores)}{data.stores.some((s) => s.status !== 'active') && ' · магазин неактивен'}
        </div>
        <div className={old ? 'text-amber-700 dark:text-amber-300' : ''}>
          {meta.lastWarehouseStocksFetchAt ? (
            <>Остатки · {moscowTime(meta.firstWarehouseStocksFetchAt)}
              {meta.lastWarehouseStocksFetchAt !== meta.firstWarehouseStocksFetchAt && ` – ${moscowTime(meta.lastWarehouseStocksFetchAt)}`} МСК
              {old && ' · есть данные старше суток'}</>
          ) : 'Нет снимка остатков для выбранных складов'}
        </div>
        {data.period && <div>Заказы по дате создания · {periodLabel(data.period)} МСК · без отмен и возвратов</div>}
        {meta.storesWithOrders === 0 && <p>В периоде нет записей об отправлениях.</p>}
        {data.stores.length > 1 && (meta.storesWithOrders < data.stores.length || meta.storesWithStock < data.stores.length) && (
          <p className="text-amber-700 dark:text-amber-300">
            Магазинов с остатками · {meta.storesWithStock} из {data.stores.length} · с отправлениями · {meta.storesWithOrders} из {data.stores.length}
          </p>
        )}
        {meta.invalidLines > 0 && <p className="text-amber-700 dark:text-amber-300">Сумма скрыта. Строк без цены или количества · {meta.invalidLines}</p>}
        {(noCluster > 0 || noWarehouse > 0) && (
          <p className="text-amber-700 dark:text-amber-300">
            Отправлений без кластера · {noCluster} · без названия склада · {noWarehouse}
          </p>
        )}
        {meta.source !== 'FBS' && meta.bySource.fbo > 0 && !meta.clustersCount && (
          <p className="text-amber-700 dark:text-amber-300">Обновите справочник кластеров Ozon для привязки складов.</p>
        )}
        <details>
          <summary className="cursor-pointer py-0.5 text-blue-700 hover:underline dark:text-blue-300">Как считаем</summary>
          <p>Сумма заказов — цена из отправления × количество. Учтены заказы в пути. Фактические оплаты смотрите в аналитике продаж.</p>
          <p>Всего — свободно, в резерве и в пути на склад. Запас в днях — свободный остаток, делённый на среднее число заказанных единиц в день.</p>
          {meta.unresolved.warehouses.length > 0 && <p className="break-words">Склады без кластера · {meta.unresolved.warehouses.join(', ')}</p>}
        </details>
      </div>
    </div>
  );
}

function RenderOzonWarehouseClusters({ instance, onConfigChange }: BlockRenderProps) {
  const config = useMemo(() => parseConfig(instance.config), [instance.config]);
  const { width } = useBlockSize();
  const compact = width > 0 && width < 580;
  const patchPeriod = useCallback((next: PeriodOverride | null) => {
    onConfigChange?.({ ...config, ...ozonPeriodPatch(next) });
  }, [config, onConfigChange]);
  const { period, setOverride, resetToGlobal, isOverride, ready } = useBlockPeriod({
    instanceId: instance.id, configMode: config.periodMode,
    configOverride: ozonPeriodOverride(config, '30d'), onConfigChange: patchPeriod, defaultMode: 'global',
  });

  // When editing is enabled, shared config is authoritative. The local state
  // only makes preview controls usable without persisting preview changes.
  const [preview, setPreview] = useState<Partial<OzonWarehouseClustersBlockConfig>>({});
  const patch = (delta: Partial<OzonWarehouseClustersBlockConfig>) => {
    if (onConfigChange) onConfigChange({ ...config, ...delta });
    else setPreview((prev) => ({ ...prev, ...delta }));
  };
  const { groupBy, source, expandedClusters } = onConfigChange ? config : { ...config, ...preview };
  const expanded = useMemo(() => new Set(expandedClusters), [expandedClusters]);
  const toggle = (key: string) => patch({
    expandedClusters: expanded.has(key) ? expandedClusters.filter((k) => k !== key) : [...expandedClusters, key],
  });
  const metrics = useMemo(() => {
    const keys = config.visibleColumns.filter((key): key is Metric => key !== 'clusterName' && key !== 'warehouseName');
    return keys.length ? Array.from(new Set(keys)) : ['totalStock' as const];
  }, [config.visibleColumns]);
  const [sort, setSort] = useState<Sort>({ key: 'totalStock', dir: 'desc' });
  const activeSort: Sort = sort.key === 'clusterName' || metrics.includes(sort.key) ? sort : { key: metrics[0], dir: 'desc' };
  const chooseSort = (key: Sort['key']) => setSort({
    key, dir: key === activeSort.key ? (activeSort.dir === 'desc' ? 'asc' : 'desc') : key === 'clusterName' ? 'asc' : 'desc',
  });
  const valid = period.preset !== 'custom' || validStockDates(period.customFrom, period.customTo);
  const range = valid ? resolveOzonQueryPeriod(period.preset, period.customFrom, period.customTo) : null;
  const days = range ? (Date.parse(range.toDateExclusive) - Date.parse(range.fromDate)) / 86_400_000 : 0;
  const params = range ? ozonPeriodToSearchParams(range, { groupBy, source }) : new URLSearchParams();
  if (config.accountId !== null) params.set('accountId', config.accountId);
  if (groupBy === 'warehouse') {
    params.set('warehouseLimit', String(config.warehouseLimit));
    const key = activeSort.key === 'sharePct' ? 'totalStock' :
      activeSort.key === 'clusterName' ? 'warehouseName' : activeSort.key;
    if (isWarehouseSortKey(key)) {
      params.set('warehouseSort', key);
      params.set('warehouseSortDir', activeSort.dir);
    }
  }
  const request = useStockData<OzonClusterStocksResponse>(
    ready && range ? `/api/marketplaces/ozon/cluster-stocks-v2?${params}` : null,
  );
  const { data } = request;
  const rows = sortedRows(data?.rows ?? [], activeSort);
  const tableRows = displayRows(rows, expanded);
  const expandable = rows.filter((r) => r.warehousesTotal).map((r) => r.rowKey);
  const allExpanded = expandable.length > 0 && expandable.every((k) => expanded.has(k));
  const totals = publishWarehouseTotals(data);
  useBlockValuePublisher(instance.id, {
    value: totals.totalStock,
    totalStock: totals.totalStock, freeStock: totals.freeStock,
    reservedStock: totals.reservedStock, promisedStock: totals.promisedStock,
    skuCount: totals.skuCount, ordersInPeriod: totals.ordersInPeriod,
    revenueInPeriod: totals.revenueInPeriod, clustersCount: totals.clustersCount,
    warehousesCount: totals.warehousesCount,
    label: instance.appearance?.title ?? 'Ozon · Остатки по кластерам',
    __money: 'revenueInPeriod', __periodKey: formatPeriodKey(period),
    __labels: 'value=Всего с ожидаемым (шт),totalStock=Всего с ожидаемым (шт),' +
      'freeStock=Свободно (шт),reservedStock=В резерве (шт),promisedStock=Ожидается (шт),skuCount=SKU,' +
      'ordersInPeriod=Отправления по дате создания,revenueInPeriod=Сумма заказов по дате создания (МСК),' +
      'clustersCount=Строк кластеров,warehousesCount=Складов',
  });

  const nameLabel = groupBy === 'warehouse' ? 'Кластер и склад' : 'Кластер';
  const columns: Sort['key'][] = ['clusterName', ...metrics];
  const figure = (row: DisplayRow, metric: Metric) => data && (
    <Figure data={data} days={days} metric={metric} row={row} showShareBar={config.showShareBar} />
  );
  return (
    <Card className="h-full min-w-0 overflow-auto text-xs">
      <div className="sticky left-0 flex w-full flex-wrap items-center gap-1.5 border-b border-border/60 bg-card px-3 py-2">
        <PeriodPicker value={period} compact collapsed maxDays={400}
          onChange={(next) => setOverride({
            preset: next.preset, customFrom: next.customFrom ?? null, customTo: next.customTo ?? null,
          })} />
        {!isOverride && ready && period.preset !== 'custom' && (
          <span className="text-[11px] tabular-nums text-muted-foreground">{formatPeriodDates(period)}</span>
        )}
        {isOverride && (
          <button type="button" onClick={resetToGlobal} title="Вернуть период страницы"
            className="inline-flex h-8 items-center gap-1 rounded-md bg-blue-50 px-2 text-[11px] text-blue-700 hover:underline dark:bg-blue-950/50 dark:text-blue-300">
            <Lock size={11} /> Вернуть общий
          </button>
        )}
        <Segments label="Тип склада" value={source} items={SOURCE_OPTIONS} onChange={(next) => patch({ source: next })} />
        <Segments label="Группировка" value={groupBy} items={GROUP_OPTIONS} onChange={(next) => patch({ groupBy: next })} />
        {expandable.length > 0 && (
          <button type="button" onClick={() => patch({ expandedClusters: allExpanded ? [] : expandable })}
            className="h-8 rounded-md border px-2 text-[11px] hover:bg-muted">
            {allExpanded ? 'Свернуть все' : 'Раскрыть все'}
          </button>
        )}
        <div className="ml-auto">
          <StockReload {...request} disabled={!range || !ready} />
        </div>
      </div>
      {!valid ? (
        <p className="p-3 text-amber-700 dark:text-amber-300">Выберите корректный период до 400 дней.</p>
      ) : !ready ? <p className="p-3 text-muted-foreground">Загрузка…</p> : !data?.stores.length ? (
        <StockNotice {...request} />
      ) : (
        <>
          <div className="sticky left-0 w-full"><Summary data={data} /></div>
          {rows.length === 0 ? (
            <StockNotice {...request} message={source === 'FBS'
              ? 'Нет отправлений или остатков по своим складам. Проверьте загрузку FBS.'
              : 'Нет данных для выбранных складов и периода. Проверьте загрузку остатков и заказов.'} />
          ) : compact ? (
            <div className="divide-y divide-border/60">
              <div className="flex items-center gap-1 px-3 py-1.5">
                <label className="flex min-w-0 flex-1 items-center gap-1 text-[11px] text-muted-foreground">
                  Сортировка
                  <select className="h-8 min-w-0 flex-1 rounded-md border bg-background px-1 text-xs text-foreground"
                    value={activeSort.key} onChange={(e) => chooseSort(e.target.value as Sort['key'])}>
                    {columns.map((key) => <option key={key} value={key}>{key === 'clusterName' ? nameLabel : LABELS[key]}</option>)}
                  </select>
                </label>
                <button type="button" aria-label={activeSort.dir === 'desc' ? 'По возрастанию' : 'По убыванию'}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-md border" onClick={() => chooseSort(activeSort.key)}>
                  {activeSort.dir === 'desc' ? <ArrowDown size={14} /> : <ArrowUp size={14} />}
                </button>
              </div>
              {tableRows.map((row) => (
                <section key={row.key} className={`px-3 py-2 ${row.kind === 'cluster' ? '' : 'bg-muted/30'}`}>
                  <h4 className="mb-1 break-words"><RowName row={row} toggle={toggle} /></h4>
                  <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,7.5rem),1fr))] gap-1.5">
                    {metrics.map((key) => (
                      <div key={key}>
                        <dt className="text-[11px] text-muted-foreground">{LABELS[key]}</dt>
                        <dd className="font-medium tabular-nums">{figure(row, key)}</dd>
                      </div>
                    ))}
                  </dl>
                </section>
              ))}
            </div>
          ) : (
            <table className="w-full text-right tabular-nums">
              <thead className="sticky top-0 z-10 bg-muted text-[11px] text-muted-foreground">
                <tr>
                  {columns.map((key) => {
                    const sorted = activeSort.key === key;
                    const Icon = !sorted ? ArrowUpDown : activeSort.dir === 'asc' ? ArrowUp : ArrowDown;
                    return (
                      <th key={key} scope="col" aria-sort={sorted ? (activeSort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
                        className={key === 'clusterName' ? 'sticky left-0 min-w-44 max-w-64 bg-muted px-3 text-left font-medium' : 'px-2 font-medium'}>
                        <button type="button" onClick={() => chooseSort(key)}
                          className={`inline-flex min-h-9 items-center gap-1 whitespace-nowrap hover:text-foreground ${sorted ? 'text-foreground' : ''}`}>
                          {key === 'clusterName' ? nameLabel : LABELS[key]}
                          <Icon size={12} className={sorted ? '' : 'opacity-50'} />
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody className="divide-y divide-border/60">
                {tableRows.map((row) => (
                  <tr key={row.key} className={`group hover:bg-muted/50 ${row.kind === 'cluster' ? '' : 'bg-muted/20 text-muted-foreground'}`}>
                    <th scope="row" className="sticky left-0 min-w-44 max-w-64 break-words bg-card px-3 py-1.5 text-left font-normal group-hover:bg-muted">
                      <RowName row={row} toggle={toggle} />
                    </th>
                    {metrics.map((key) => (
                      <td key={key} className="whitespace-nowrap px-2 py-2">{figure(row, key)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
              <tfoot className="sticky bottom-0 bg-muted font-medium">
                <tr>
                  <th scope="row" className="sticky left-0 bg-muted px-3 py-2 text-left font-semibold">Всего</th>
                  {metrics.map((key) => (
                    <td key={key} className="whitespace-nowrap px-2 py-2">
                      {figure({ key: 'total', kind: 'cluster', name: 'Всего',
                        figures: { ...data.totals, warehouseName: '', sharePct: 100 } }, key)}
                    </td>
                  ))}
                </tr>
              </tfoot>
            </table>
          )}
        </>
      )}
    </Card>
  );
}

function SettingsForm({ config, onChange }: BlockSettingsFormProps) {
  const parsed = parseConfig(config);
  const patch = (delta: Partial<OzonWarehouseClustersBlockConfig>) => onChange({ ...parsed, ...delta });
  const picked = ozonPeriodOverride(parsed, '30d');
  const { value } = useEffectivePeriod('warehouse-settings', picked);
  const metrics = CLUSTER_COLUMN_KEYS.filter((key) => key !== 'clusterName' && key !== 'warehouseName');
  const checked = metrics.filter((key) => parsed.visibleColumns.includes(key));
  return (
    <div className="space-y-4 text-xs">
      <StockAccountSetting value={parsed.accountId} onChange={(accountId) => patch({ accountId, expandedClusters: [] })} />
      <div className="space-y-1.5">
        <p className="font-medium">Период заказов</p>
        <div className="flex flex-wrap items-center gap-2">
          <PeriodPicker compact collapsed maxDays={400}
            value={value} onChange={(next) => patch(ozonPeriodPatch(next))} />
          {picked ? (
            <button type="button" onClick={() => patch(ozonPeriodPatch(null))}
              className="rounded px-1 py-1 text-blue-700 hover:underline dark:text-blue-300">
              Вернуть период страницы
            </button>
          ) : <span className="text-[11px] text-muted-foreground">Период страницы · {formatPeriodDates(value)}</span>}
        </div>
      </div>
      <div className="space-y-1.5">
        <p className="font-medium">Группировка и тип склада</p>
        <div className="flex flex-wrap gap-2">
          <Segments items={GROUP_OPTIONS} label="Группировка" value={parsed.groupBy} onChange={(groupBy) => patch({ groupBy })} />
          <Segments items={SOURCE_OPTIONS} label="Тип склада" value={parsed.source} onChange={(source) => patch({ source })} />
        </div>
        <p className="text-[11px] text-muted-foreground">FBO — склады Ozon. FBS — склады продавца. Фильтр применяется к остаткам и отправлениям.</p>
      </div>
      <label className="flex flex-wrap items-center gap-2">
        Складов на кластер
        <select value={parsed.warehouseLimit} className="h-8 rounded-md border bg-background px-2"
          onChange={(e) => patch({ warehouseLimit: Number(e.target.value) })}>
          {Array.from(new Set([10, 20, 50, 100, MAX_WAREHOUSE_LIMIT, parsed.warehouseLimit]))
            .sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
      <div className="space-y-1">
        <p className="font-medium">Показатели</p>
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8.5rem),1fr))] gap-1">
          {metrics.map((key) => (
            <label key={key} className="flex cursor-pointer items-center gap-1.5 rounded px-1 py-1 hover:bg-muted">
              <input type="checkbox" className="accent-primary" checked={checked.includes(key)}
                disabled={checked.length === 1 && checked.includes(key)}
                onChange={(e) => patch({ visibleColumns: e.target.checked
                  ? [...parsed.visibleColumns, key] : parsed.visibleColumns.filter((k) => k !== key) })} />
              {LABELS[key]}
            </label>
          ))}
        </div>
        <label className="flex cursor-pointer items-center gap-1.5 px-1 py-1">
          <input type="checkbox" checked={parsed.showShareBar} className="accent-primary"
            onChange={(e) => patch({ showShareBar: e.target.checked })} />
          Показывать долю полосой
        </label>
        <p className="text-[11px] text-muted-foreground">Сумма заказов по дате создания в Москве. Запас рассчитан по свободным остаткам и количеству заказанных единиц.</p>
      </div>
    </div>
  );
}

export const UnitOzonWarehouseClustersBlock: BlockDef = {
  type: 'unit.ozon-warehouse-clusters',
  displayName: 'Ozon · Остатки по кластерам',
  description: 'Текущие остатки FBO и FBS, запас в днях и сумма заказов по дате создания в Москве с разбивкой по кластерам и складам.',
  category: 'tables',
  icon: MapIcon,
  defaultSize: { w: 12, h: 6 },
  minSize: { w: 6, h: 4 },
  pages: ['marketplaces-ozon-dashboard', '*'],
  configSchema: OzonWarehouseClustersBlockConfigSchema,
  defaultConfig: () => OzonWarehouseClustersBlockConfigSchema.parse({}),
  SettingsForm,
  Render: RenderOzonWarehouseClusters,
};
