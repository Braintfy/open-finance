// PURPOSE: Resolve configured cashflow KPIs from a trusted layout, using the same units as their tiles.
import { parsePeriodValue, type DashboardPeriod } from './analytics-period';
import { readSourceBinding } from './source-binding';
import type { BlockInstance } from './types';

type Metric = 'balance' | 'income' | 'expense';
type Read = { current: number; previous: number; deltaPct: number | null; count: number; prevCount: number };
type Layout = { pageKey: string; blocks: BlockInstance[] };
type Selection = (page: string) => DashboardPeriod | null;
type Filter = { period: DashboardPeriod; type: Exclude<Metric, 'balance'> | null; source: string | null; counterparty?: string; categoryName?: string };
export type CashflowRequest = Omit<Filter, 'type'> & { metric: Metric };

function text(value: unknown) {
  return typeof value === 'string' && value.length ? value : undefined;
}

export function transactionSelection(
  tx: BlockInstance, page: string, periodFor: Selection, sourceFor: (page: string) => string | null,
): Filter | null {
  if (tx.type !== 'cashflow.transactions') return null;
  const cfg = tx.config ?? {};
  const period = cfg.defaultPeriodOverride == null ? periodFor(page) : parsePeriodValue(cfg.defaultPeriodOverride, 400);
  if (!period) return null;
  return {
    period,
    source: cfg.defaultSourceOverride === undefined ? sourceFor(page) : text(cfg.defaultSourceOverride) ?? null,
    type: cfg.defaultType === 'income' || cfg.defaultType === 'expense' ? cfg.defaultType : null,
    counterparty: text(cfg.defaultCounterparty), categoryName: text(cfg.defaultCategoryName),
  };
}

export function cashflowSelection(
  block: BlockInstance, pageKey: string, pages: Layout[], periodFor: Selection, sourceFor: (page: string) => string | null,
): CashflowRequest | null {
  const config = block.config ?? {};
  const binding = readSourceBinding(config);
  if (!binding || binding.mode === 'empty') return null;
  let filters: Filter | null = null;
  if (binding.mode === 'block') {
    const page = binding.pageKey ?? pageKey;
    const matches = pages.find((item) => item.pageKey === page)?.blocks.filter((item) => item.id === binding.blockId);
    if (!matches || matches.length !== 1) return null;
    filters = transactionSelection(matches[0], page, periodFor, sourceFor);
    if (!filters) return null;
  }
  const custom = block.type === 'stat.custom';
  const period = filters?.period ?? (config.periodOverride == null ? periodFor(pageKey) : parsePeriodValue(config.periodOverride, 400));
  const metric = custom ? config.metric ?? 'income' : block.type.slice('stat.'.length);
  if (!period || !['income', 'expense', 'balance', 'count'].includes(String(metric))) return null;
  const override = config.sourceOverride === undefined && custom ? config.source : config.sourceOverride;
  const source = filters ? filters.source : override === undefined ? sourceFor(pageKey) : text(override) ?? null;
  return {
    period,
    metric: metric === 'count' ? filters?.type ?? 'balance' : metric as Metric,
    source,
    counterparty: (custom && text(config.counterparty)) || filters?.counterparty,
    categoryName: (custom && text(config.categoryName)) || filters?.categoryName,
  };
}

export function cashflowFields(data: Read | null, asCount: boolean) {
  const format = asCount ? 'number' as const : 'money' as const;
  const delta = !data ? null : !asCount ? data.deltaPct :
    data.prevCount ? ((data.count - data.prevCount) / data.prevCount) * 100 : null;
  return [
    { name: 'value', label: asCount ? 'Операций за период' : 'Сумма за период', value: !data ? null : asCount ? data.count : data.current, format },
    { name: 'valuePrev', label: 'Прошлый период', value: !data ? null : asCount ? data.prevCount : data.previous, format },
    { name: 'count', label: 'Количество операций', value: data?.count ?? null, format: 'number' as const },
    { name: 'deltaPct', label: 'Изменение (%)', value: delta, format: 'number' as const },
  ];
}

/** In CSV, quoted labels starting with a formula prefix may execute in spreadsheet applications. */
export function transactionCsvCell(raw: string, numeric = false) {
  const safe = !numeric && /^\s*[=+@-]/.test(raw) ? "'" + raw : raw;
  return '"' + safe.replace(/"/g, '""') + '"';
}

/** Match the block width, including narrow dashboard columns on a wide screen. */
export function transactionListLayout(width: number, count: number) {
  const compact = width < 640;
  return { compact, rowHeight: compact ? 88 : 56, virtualize: count > 100 };
}
