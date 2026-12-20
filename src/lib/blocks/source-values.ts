// PURPOSE: Bind @-links to their own page, preserving missing values across display and export.
import type { SourceBlock, SourceField, SourcePage } from '@/components/blocks/settings/types';
import { OZON_DASHBOARD } from './analytics-layout';

export type FormulaValues = Record<string, number | string | null>;

export function ozonReference(name: string, currentPage?: string | null) {
  if (name.startsWith('__virtual:')) return false;
  const colon = name.indexOf(':');
  const page = colon < 0 ? currentPage : name.slice(0, colon);
  const id = name.slice(colon + 1).split('.')[0];
  return page === OZON_DASHBOARD || /(?:^|-)ozon(?:-|$)/i.test(id);
}

export function liveOnly(name: string, currentPage?: string | null) {
  if (name.startsWith('__virtual:')) return false;
  // Older UUID links contain no type information. A missing publisher cannot
  // establish the account or period to which the persisted number belonged.
  const id = name.slice(name.indexOf(':') + 1).split('.')[0];
  return ozonReference(name, currentPage) || /(?:^|-)(?:stock|cashflow)(?:-|$)/i.test(id) ||
    /^(?:default|dash)-(?:income|expense|balance|list|unit-my-store)$/.test(id) ||
    /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
}

/** Live financial links persist a key and a unit. Amounts must come from the selected reporting period. */
export function linkSnapshot(ref: string, block: SourceBlock, field: SourceField, page?: string | null) {
  return liveOnly(ref, page) || block.category === 'Аналитика Ozon' || ['Склад', 'Кэшфлоу', 'KPI', 'Юнит-экономика'].includes(block.category) ? null : field.value;
}

export function formulaValues(
  live: FormulaValues, pages: SourcePage[], saved: FormulaValues,
  currentPage?: string | null, livePageOnly = false,
) {
  const values: FormulaValues = { ...live };
  // Live primary fields use "id", while the source picker writes "page:id.value".
  for (const [key, value] of Object.entries(live)) {
    if (key.includes(':')) continue;
    if (currentPage === OZON_DASHBOARD && key.endsWith('.__periodKey')) {
      values[key.slice(0, -'.__periodKey'.length) + '.__ozon'] = 1;
    }
    const field = key.includes('.') ? key : key + '.value';
    if (!Object.hasOwn(values, field)) values[field] = value;
    if (currentPage && !Object.hasOwn(values, currentPage + ':' + field)) values[currentPage + ':' + field] = value;
  }
  for (const page of pages) {
    for (const block of page.blocks) {
      const here = block.pageKey === currentPage;
      // An open picker may still contain a deleted or newly reconfigured local block.
      if (here && livePageOnly) continue;
      const scopedId = block.pageKey + ':' + block.blockId;
      if (block.fields.some((f) => f.format)) {
        const money = block.fields.filter((f) => f.format === 'money').map((f) => f.name).join(',');
        values[scopedId + '.__money'] ??= money;
      }
      if (block.category === 'Аналитика Ozon') values[scopedId + '.__ozon'] = 1;
      for (const field of block.fields) {
        const key = block.blockId + '.' + field.name;
        const local = field.name === 'value' ? block.blockId : key;
        const scoped = block.pageKey + ':' + key;
        if (!Object.hasOwn(values, scoped)) values[scoped] = field.value;
        if (here || block.pageKey === '__virtual') {
          if (!Object.hasOwn(values, local)) values[local] = field.value;
          if (!Object.hasOwn(values, key)) values[key] = values[local];
        }
      }
    }
  }
  for (const [name, snapshot] of Object.entries(saved)) {
    if (!Object.hasOwn(values, name)) values[name] = liveOnly(name, currentPage) ? null : snapshot;
  }
  return values;
}

// IDs, even scoped IDs, may contain hyphens. First try an exact match, then
// the longest known prefix before a minus. Leave quoted Excel text untouched.
export function replaceRefs(raw: string, known: Record<string, unknown>, replace: (name: string) => string) {
  return raw.replace(/"(?:[^"]|"")*"|@([A-Za-z0-9_.:-]+)/g, (match, token?: string) => {
    if (!token) return match;
    if (token.length <= 512 && !Object.hasOwn(known, token)) {
      for (let i = token.lastIndexOf('-'); i > 0; i = token.lastIndexOf('-', i - 1)) {
        const name = token.slice(0, i);
        if (!Object.hasOwn(known, name)) continue;
        const tail = token.slice(i);
        if (/^-(?:$|[\d.-]|[A-Za-z]{1,3}\d|[A-Za-z]+$)/.test(tail)) return replace(name) + tail;
      }
      // The server may be discovering references before their values are loaded.
      // A minus after a field or before another @-link is arithmetic, not an ID separator.
      const dot = token.indexOf('.', token.lastIndexOf(':') + 1);
      const op = dot < 0 ? -1 : token.indexOf('-', dot + 1);
      if (op > 0 && /^-(?:$|[\d.-]|[A-Za-z]{1,3}\d)/.test(token.slice(op))) return replace(token.slice(0, op)) + token.slice(op);
      if (token.endsWith('-')) return replace(token.slice(0, -1)) + '-';
    }
    return replace(token);
  });
}

export function formulaRefs(raw: string, known: Record<string, unknown> = {}) {
  const refs: string[] = [];
  replaceRefs(raw, known, (name) => { refs.push(name); return ''; });
  return refs;
}

export function needsSourcePage(raw: string, page?: string | null) {
  return raw.startsWith('=') && formulaRefs(raw).some((ref) => {
    const colon = ref.indexOf(':');
    return colon > 0 && !ref.startsWith('__virtual:') && ref.slice(0, colon) !== page;
  });
}

/** Resizing a sheet may leave saved cells outside its visible rectangle. */
export function visibleSheetCells(config: Record<string, unknown>): string[][] {
  if (!Array.isArray(config.cells)) return [];
  const rows = typeof config.rows === 'number' ? Math.max(0, Math.min(200, config.rows)) : 200;
  const cols = typeof config.cols === 'number' ? Math.max(0, Math.min(26, config.cols)) : 26;
  return config.cells.slice(0, rows).map((row) => Array.isArray(row)
    ? row.slice(0, cols).map((cell) => String(cell ?? '')) : []);
}

/** Fetch remote values only for blocks that actually use a cross-page formula or binding. */
export function linkedPagesNeeded(type: string, config: Record<string, unknown>, page?: string | null) {
  const remote = (v: unknown) => typeof v === 'string' && needsSourcePage(v, page);
  if (type === 'excel.cell') return remote(config.value);
  if (type === 'sheet') {
    return visibleSheetCells(config).some((row) => row.some(remote)) ||
      (Array.isArray(config.headerCells) && config.headerCells.some((cell) => remote(cell?.value)));
  }
  if (type !== 'custom.data' || !Array.isArray(config.rows)) return false;
  return config.rows.some((row) => Object.values<{ ref?: string; v?: unknown }>(row?.cells ?? {}).some((cell) =>
    cell?.ref ? remote('=@' + cell.ref) : remote(cell?.v)));
}

export function moneyReference(name: string, values: FormulaValues, flags?: Record<string, boolean>, fallback?: boolean) {
  // Custom tables publish nested fields like rowId.columnId. Keep the
  // complete suffix when reading their unit from the live publisher.
  const dot = name.indexOf('.', name.lastIndexOf(':') + 1);
  const field = dot < 0 ? 'value' : name.slice(dot + 1);
  const id = dot < 0 ? name : name.slice(0, dot);
  const published = values[id + '.__money'];
  // A calculated field may have changed from kopecks to a unit count or ratio.
  // An explicitly published empty list is authoritative too.
  if (typeof published === 'string') {
    return published.split(',').includes(field);
  }
  if (flags && Object.hasOwn(flags, name)) return flags[name];
  return fallback ?? !/^(?:[A-Z]+\d+|count|raw|label)$/.test(field);
}

/**
 * Recover the display unit after arithmetic, never changing a formula's stored
 * expression or numeric result. Money / money is a ratio. Money / quantity
 * is a unit price. Unknown Excel syntax keeps the previous display unit.
 */
export function formulaMoney(
  raw: string, fallback: boolean, linked: FormulaValues, isMoney: (name: string) => boolean,
  moneyCells?: ReadonlySet<string>,
) {
  if (!fallback || !raw.includes('/') || raw.length > 8192) return fallback;
  const input = replaceRefs(raw, linked, (name) => isMoney(name) ? '₽' : '0').replace(/\s+/g, '');
  const tokens = input.match(/\d+(?:\.\d*)?(?:e[+-]?\d+)?|\$?[a-z]+\$?\d+|[a-z]+|./gi) ?? [];
  let i = 0;
  // Track currency powers only. The existing numeric parser handles values
  // and errors. Grouping and precedence matter for (payments - ad spend)/sales.
  function part(depth: number): number {
    if (depth > 48) return NaN;
    if (tokens[i] === '-' || tokens[i] === '+') i++;
    const t = tokens[i++]?.toUpperCase() ?? '';
    if (t === '₽') return 1;
    if (/^\d/.test(t)) return 0;
    if (/^\$?[A-Z]+\$?\d+$/.test(t)) return Number(moneyCells?.has(t.replaceAll('$', '')) ?? false);
    if (t !== '(' && (!/^(SUM|AVERAGE|MIN|MAX|ABS|ROUND|ROUNDUP|ROUNDDOWN)$/.test(t) || tokens[i++] !== '(')) return NaN;
    let unit = sum(depth + 1);
    while (tokens[i] === ',' || tokens[i] === ':') {
      i++;
      unit = Math.max(unit, sum(depth + 1));
    }
    return tokens[i++] === ')' ? unit : NaN;
  }
  function product(depth: number): number {
    let unit = part(depth);
    while (tokens[i] === '*' || tokens[i] === '/') {
      const direction = tokens[i++] === '/' ? -1 : 1;
      unit += direction * part(depth);
    }
    return unit;
  }
  function sum(depth: number): number {
    let unit = product(depth);
    while (tokens[i] === '+' || tokens[i] === '-') {
      i++;
      unit = Math.max(unit, product(depth));
    }
    return unit;
  }
  const result = sum(0);
  return i === tokens.length && Number.isFinite(result) ? result > 0 : fallback;
}

export function bindFormula(
  formula: string, values: FormulaValues, moneyRefs?: Record<string, boolean>,
) {
  let missing = false;
  let money = false;
  const expression = replaceRefs(formula, values, (name) => {
    money ||= moneyReference(name, values, moneyRefs);
    const v = Object.hasOwn(values, name) ? values[name] : null;
    if (typeof v !== 'string' && !Number.isFinite(v)) {
      missing = true;
      return 'NA()';
    }
    const number = typeof v === 'string' ? Number(v.trim().replace(/\s/g, '').replace(',', '.')) : Number(v);
    // A linked text field is an Excel string literal, never executable formula syntax.
    if (!Number.isFinite(number)) return '"' + String(v).replaceAll('"', '""') + '"';
    return number < 0 ? '(' + number + ')' : String(number);
  });
  return { expression, missing, money };
}

/** A live binding or a formula takes precedence over the saved manual input. */
export function configuredInput(row: Record<string, unknown>, key: string, bucket: 'inputs' | 'values' = 'inputs') {
  const bindings = row?.bindings as Record<string, { mode?: string }> | undefined;
  if (bindings?.[key]?.mode === 'block_ref') return null;
  const input = (row?.[bucket] as Record<string, unknown> | undefined)?.[key];
  if (typeof input !== 'number' && (typeof input !== 'string' || !input.trim())) return null;
  const n = Number(input);
  return Number.isFinite(n) ? n : null;
}

export function configuredStockTotal(rows: Array<Record<string, unknown>>, bucket: 'inputs' | 'values') {
  let sum = 0;
  for (const row of rows) {
    const qty = configuredInput(row, 'stock', bucket);
    if (qty === null || !Number.isSafeInteger(sum + qty)) return null;
    sum += qty;
  }
  return sum;
}
