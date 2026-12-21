// PURPOSE: Resolve formula and aggregate sources once per request, using only fields in authorized layouts.
import type { SourceField } from '@/components/blocks/settings/types';
import type { BlockDependencies } from './types';
import { computedFormat, dependencyName, dependencyValues } from './computed-values';
import { formulaRefs, visibleSheetCells, type FormulaValues } from './source-values';
import { evaluateExcelCell, evaluateSheet } from './sheet-formulas';
import { cellAddress, customColumnTotal, customPublished, evaluateAllCells, resultAsNumber } from './custom-data-formulas';

type Source = { pageKey: string; blockId: string; type: string; fields: SourceField[] };
type Config = Record<string, unknown>;
type Calculation = {
  source: Source;
  config: Config;
  cells: string[][];
  custom?: ReturnType<typeof customLayout>;
  dependencies?: BlockDependencies;
  refs: Set<string>;
  remaining: number;
  consumers: Calculation[];
};

/** Normalize the saved custom.data layout without importing client components. */
function customLayout(cfg: Config) {
  const rawColumns = Array.isArray(cfg.columns) && cfg.columns.length ? cfg.columns :
    [{ id: 'amount', label: 'Сумма', format: cfg.format }];
  const rawRows = Array.isArray(cfg.rows) ? cfg.rows : [];
  const publishMode = (typeof cfg.publishMode === 'string'
    ? cfg.publishMode
    : 'sum') as 'sum' | 'avg' | 'count' | 'last';

  type Col = { id: string; label: string; format: 'rubles' | 'number' | 'percent' | 'text'; publish?: boolean };
  const columns: Col[] = rawColumns
    .filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null)
    .map((c) => ({
      id: String(c.id ?? ''),
      label: typeof c.label === 'string' ? c.label : '',
      format: (c.format === 'number' || c.format === 'percent' || c.format === 'text'
        ? c.format
        : 'rubles') as Col['format'],
      publish: c.publish !== false,
    }))
    .filter((c) => c.id);

  type Row = { id: string; label: string; cells: Record<string, { v: number | string | null; ref?: string; isMoney?: boolean } | undefined> };
  const rows: Row[] = rawRows
    .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null)
    .map((r) => {
      const cells: Row['cells'] = Object.create(null);
      const rawCells = (r.cells ?? {}) as Record<string, unknown>;
      for (const [k, v] of Object.entries(rawCells)) {
        if (typeof v !== 'object' || v === null) continue;
        const cv = v as Record<string, unknown>;
        cells[k] = {
          v: (typeof cv.v === 'number' || typeof cv.v === 'string' ? cv.v : null) as number | string | null,
          ref: typeof cv.ref === 'string' ? cv.ref : undefined,
          isMoney: typeof cv.isMoney === 'boolean' ? cv.isMoney : undefined,
        };
      }
      if (columns.length && !cells[columns[0].id] && (typeof r.value === 'number' || typeof r.value === 'string')) {
        cells[columns[0].id] = { v: r.value };
      }
      return {
        id: String(r.id ?? ''),
        label: typeof r.label === 'string' ? r.label : '',
        cells,
      };
    })
    .filter((r) => r.id);

  return { rows, columns, publishMode };
}

function computeCustomDataFields(
  cfg: Config, custom: ReturnType<typeof customLayout>, liveValues: FormulaValues, moneyRefs: Record<string, boolean>,
): SourceField[] {
  const { rows, columns, publishMode } = custom;
  const cache = evaluateAllCells({ rows, columns, liveValues, moneyRefs, strictLinks: true });
  function aggregate(colIdx: number) {
    const format = columns[colIdx].format;
    return format === 'text' ? 0 : customPublished(customColumnTotal(cache, rows.length, colIdx, publishMode), format);
  }
  const publishColIdx = columns.findIndex((c) => c.id === cfg.publishColumnId);
  const primaryIdx = publishColIdx >= 0 ? publishColIdx : columns.findIndex((c) => c.publish);
  const primaryColumn = primaryIdx >= 0 ? columns[primaryIdx] : columns[0];
  const primaryValue = primaryColumn ? aggregate(primaryIdx >= 0 ? primaryIdx : 0) : 0;
  const primaryIsMoney = primaryColumn?.format === 'rubles';

  const fields: SourceField[] = [
    {
      name: 'value',
      label: primaryColumn?.label ? `Итог: ${primaryColumn.label}` : 'Значение',
      value: primaryValue,
      format: primaryIsMoney ? 'money' : 'number',
    },
    { name: 'count', label: 'Количество строк', value: rows.length, format: 'number' },
  ];
  const publishedCols: Array<{ col: (typeof columns)[0]; cIdx: number }> = [];
  for (let cIdx = 0; cIdx < columns.length; cIdx++) {
    const col = columns[cIdx];
    if (!col.publish) continue;
    const v = aggregate(cIdx);
    fields.push({
      name: col.id,
      label: col.label || col.id,
      value: v,
      format: col.format === 'rubles' ? 'money' : col.format === 'text' ? 'text' : 'number',
    });
    publishedCols.push({ col, cIdx });
  }

  // Per-cell fields exposed with group: 'Ячейки' for collapsible section in picker.
  // Only for tables with <= 200 cells to avoid heavy payloads.
  const totalCells = rows.length * publishedCols.length;
  if (totalCells > 0 && totalCells <= 200) {
    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const row = rows[rIdx];
      for (const { col, cIdx } of publishedCols) {
        const result = cache.get(cellAddress(rIdx, cIdx));
        const n = result !== undefined ? resultAsNumber(result) : null;
        fields.push({
          name: `${row.id}.${col.id}`,
          label: `${row.label} · ${col.label || col.id}`,
          value: customPublished(n, col.format),
          format: col.format === 'rubles' ? 'money' : col.format === 'text' ? 'text' : 'number',
          group: 'Ячейки',
        });
      }
    }
  }

  return fields;
}

function sourceCells(type: string, config: Config): string[][] {
  if (type === 'excel.cell') return [[typeof config.value === 'string' ? config.value : '']];
  return visibleSheetCells(config);
}

function scoped(source: Source, reference: string) {
  return reference.includes(':') ? reference : source.pageKey + ':' + reference;
}

function calculate(node: Calculation, published: Map<string, SourceField>, virtualByPage: boolean): SourceField[] {
  const { source, config, cells, refs } = node;
  const lookup = (ref: string) => published.get(virtualByPage && ref.startsWith('__virtual:')
    ? source.pageKey + ':' + ref : scoped(source, ref));
  if (source.type === 'computed.sum') {
    const result = dependencyValues(node.dependencies, (ref) => {
      const field = lookup(dependencyName(ref));
      return field && { value: field.value, money: field.format ? field.format === 'money' : undefined };
    });
    const format = computedFormat(config.format);
    const money = format === 'auto' ? result.money : format === 'rub';
    return [
      { name: 'value', label: 'Результат', value: result.value, format: money ? 'money' : 'number' },
      { name: 'count', label: 'Источников', value: result.sourceValues.length, format: 'number' },
      { name: 'missing', label: 'Недоступно', value: result.missing, format: 'number' },
    ];
  }
  const values: FormulaValues = Object.create(null);
  const moneyRefs: Record<string, boolean> = Object.create(null);
  const formats = config.moneyRefs as Record<string, unknown> | undefined;
  const override = (config.cashflowOverride as { enabled?: boolean } | undefined)?.enabled;
  for (const ref of refs) {
    // Local cashflow overrides are calculated in the browser. The MTD virtual field is not equivalent.
    const field = override && ref.startsWith('__virtual:') ? undefined : lookup(ref);
    values[ref] = field?.value ?? null;
    const money = formats?.[ref];
    if (field?.format) moneyRefs[ref] = field.format === 'money';
    else if (typeof money === 'boolean') moneyRefs[ref] = money;
  }
  if (node.custom) return computeCustomDataFields(config, node.custom, values, moneyRefs);
  if (source.type === 'excel.cell') {
    const raw = cells[0][0];
    const { value, money } = evaluateExcelCell(raw, values, moneyRefs);
    return [
      { name: 'value', label: 'Значение', value: typeof value === 'number' ? value : null, format: money ? 'money' : 'number' },
      { name: 'raw', label: 'Формула/текст', value: raw, format: 'text' },
    ];
  }

  const result = evaluateSheet(cells, values, moneyRefs);
  const format = result.moneyCells.size ? 'money' : 'number';
  const fields: SourceField[] = [
    { name: 'value', label: 'Сумма', value: result.sum, format },
    { name: 'sum', label: 'Сумма', value: result.sum, format },
    { name: 'count', label: 'Числовые ячейки', value: result.count, format: 'number' },
  ];
  for (const [name, value] of result.values) {
    if (value === '') continue;
    fields.push({ name, label: name, value,
      format: result.moneyCells.has(name) ? 'money' : typeof value === 'string' ? 'text' : 'number' });
  }
  return fields;
}

/** Topological order avoids recursion and repeated work, even with long chains or shared dependencies. */
export function formulaSourceFields(sources: Source[], configs: ReadonlyMap<Source, Config>, virtuals?: ReadonlyMap<string, Source[]>) {
  const results = new Map<Source, SourceField[]>();
  if (!configs.size) return results;
  const published = new Map<string, SourceField>();
  for (const [page, blocks] of virtuals ?? []) {
    for (const block of blocks) {
      const key = page + ':' + block.blockId;
      for (const field of block.fields) {
        published.set(key + '.' + field.name, field);
        if (field.name === 'value') published.set(key, field);
      }
    }
  }
  const owners = new Map<string, Source | null>();
  const nodes = new Map<Source, Calculation>();
  const fullIds: Record<string, boolean> = Object.create(null);
  const localIds = new Map<string, string[]>();
  for (const source of sources) {
    const key = source.pageKey + ':' + source.blockId;
    owners.set(key, owners.has(key) ? null : source);
    fullIds[key] = true;
    const ids = localIds.get(source.pageKey) ?? [];
    ids.push(source.blockId);
    localIds.set(source.pageKey, ids);
  }
  function publish(source: Source, fields: SourceField[]) {
    const key = source.pageKey + ':' + source.blockId;
    if (owners.get(key) !== source) return;
    const aliases = source.pageKey === '__virtual' ? [key, source.blockId] : [key];
    for (const alias of aliases) {
      for (const field of fields) {
        published.set(alias + '.' + field.name, field);
        if (field.name === 'value') published.set(alias, field);
      }
    }
  }

  // Only the source page's own IDs may disambiguate bare references such as @sales-100.
  let currentPage: string | undefined;
  let ids: Record<string, boolean> = {};
  for (const source of sources) {
    publish(source, source.fields);
    const config = configs.get(source);
    if (!config) continue;
    if (currentPage !== source.pageKey) {
      currentPage = source.pageKey;
      ids = { ...fullIds };
      for (const name of localIds.get(currentPage) ?? []) ids[name] = true;
    }
    const custom = source.type === 'custom.data' ? customLayout(config) : undefined;
    const refs = new Set<string>();
    let dependencies: BlockDependencies | undefined;
    if (source.type === 'computed.sum') {
      const deps = config.dependencies as BlockDependencies | undefined;
      if (Array.isArray(deps?.sources)) {
        const expression = typeof config.expression === 'string' ? config.expression : undefined;
        dependencies = { ...deps, formulaExpression: deps.formulaExpression ?? expression };
        for (const ref of deps.sources) refs.add(dependencyName(ref));
      }
    }
    const cells = custom ? custom.rows.map((row) => custom.columns.map((col) => {
      const cell = row.cells[col.id];
      if (cell?.ref) refs.add(cell.ref);
      return !cell?.ref && typeof cell?.v === 'string' ? cell.v : '';
    })) : sourceCells(source.type, config);
    for (const row of cells) for (const raw of row) {
      if (!raw.startsWith('=') || !raw.includes('@')) continue;
      for (const ref of formulaRefs(raw, ids)) refs.add(ref);
    }
    nodes.set(source, { source, config, cells, custom, dependencies, refs, remaining: 0, consumers: [] });
  }

  const ready: Calculation[] = [];
  for (const node of nodes.values()) {
    const dependencies = new Set<Calculation>();
    for (const ref of node.refs) {
      const key = scoped(node.source, ref);
      if (published.has(key)) continue;
      const dot = key.indexOf('.', key.indexOf(':') + 1);
      const owner = owners.get(dot < 0 ? key : key.slice(0, dot));
      const dependency = owner && nodes.get(owner);
      if (dependency) dependencies.add(dependency);
    }
    node.remaining = dependencies.size;
    if (!node.remaining) ready.push(node);
    for (const dependency of dependencies) dependency.consumers.push(node);
  }
  for (const node of ready) {
    const fields = calculate(node, published, !!virtuals);
    results.set(node.source, fields);
    publish(node.source, fields);
    for (const consumer of node.consumers) {
      if (--consumer.remaining === 0) ready.push(consumer);
    }
  }
  // Cyclic and dependent references remain missing, never seeded by a saved amount.
  // Independent cells in those same sheets can still be shown.
  for (const node of nodes.values()) {
    if (node.remaining) results.set(node.source, calculate(node, published, !!virtuals));
  }
  return results;
}
