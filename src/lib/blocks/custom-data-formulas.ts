// PURPOSE: Portable formula engine для блока custom.data — расчёт ячеек
// с поддержкой A1-нотации, именованной ссылки [row].col, cross-block
// @blockId.field, циклических ссылок и money-detection. Используется
// как на клиенте (CustomDataBlock render), так и на сервере
// (/api/blocks/sources route).
//
// Контракт ячейки:
//   - cell.v === null|undefined       → пусто
//   - typeof cell.v === 'number'      → числовой литерал
//   - typeof cell.v === 'string' && !v.startsWith('=') → текстовый литерал
//   - typeof cell.v === 'string' && v.startsWith('=')  → формула
//   - cell.ref присутствует           → binding (приоритет над v)
//
// Адресация:
//   - A1, B2, ... — column letter (A=первая колонка) + row number (1=первая строка)
//   - [Row Label].col_id — именованный alias (case-insensitive trim по row.label, exact по column.id или column.label)
//   - @blockId.field или @blockId — cross-block (резолвится через liveValues)

import FormulaParser, { MAX_ROW, MAX_COLUMN } from 'fast-formula-parser';
import { formulaMoney, liveOnly, moneyReference, ozonReference, replaceRefs } from './source-values';

// ============================================================================
// Public types
// ============================================================================

export type CellFormat = 'rubles' | 'number' | 'percent' | 'text';

export type FormulaCell = {
  v: number | string | null;
  ref?: string;
  isMoney?: boolean;
};

export type FormulaColumn = {
  id: string;
  label: string;
  format: CellFormat;
};

export type FormulaRow = {
  id: string;
  label: string;
  cells: Record<string, FormulaCell | undefined>;
};

export type FormulaEvalContext = {
  rows: FormulaRow[];
  columns: FormulaColumn[];
  /** Cross-block live values: ключ = blockId либо blockId.field. */
  liveValues?: Record<string, number | string | null>;
  /** Money-флаги для @-ссылок (ключ совпадает с ключом liveValues). */
  moneyRefs?: Record<string, boolean>;
  /** Only the currently authorized fields are available to the server-side resolver. */
  strictLinks?: boolean;
};

export type FormulaResult = {
  /** Литерал (raw value cell) или результат вычисления. */
  value: number | string | null;
  /** Является ли результат денежным (для форматирования). */
  money: boolean;
  /** Тип ячейки: literal | formula | binding. */
  kind: 'literal' | 'formula' | 'binding' | 'empty';
  /** Ошибка вычисления, если есть. */
  error?: '#CYCLE' | '#ERR';
  /** A missing live link differs from an empty cell when evaluating dependent formulas. */
  missing?: boolean;
};

// ============================================================================
// Address helpers
// ============================================================================

export function colLabel(i: number): string {
  let s = '';
  let n = i;
  while (n >= 0) {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  }
  return s;
}

export function colIndex(label: string): number {
  let n = 0;
  for (let i = 0; i < label.length; i++) {
    n = n * 26 + (label.charCodeAt(i) - 64);
  }
  return n - 1;
}

export function cellAddress(rowIdx: number, colIdx: number): string {
  return `${colLabel(colIdx)}${rowIdx + 1}`;
}

// ============================================================================
// Parsing helpers
// ============================================================================

/**
 * Парсит число из пользовательского ввода / формульного результата.
 * Поддерживает ru (1 234,56) и en (16.666) — точка НЕ удаляется слепо
 * (старый баг: `16.666…` превращался в `16666…`).
 */
export function parseNumberLoose(value: string): number | null {
  let s = value.trim().replace(/\s/g, '').replace(/[₽рруб]/gi, '');
  if (!s) return null;

  const hasComma = s.includes(',');
  const hasDot = s.includes('.');

  if (hasComma && !hasDot) {
    s = s.replace(',', '.');
  } else if (hasDot && !hasComma) {
    const dotCount = (s.match(/\./g) ?? []).length;
    if (dotCount > 1) s = s.replace(/\./g, '');
  } else if (hasComma && hasDot) {
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    if (lastComma > lastDot) {
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      s = s.replace(/,/g, '');
    }
  }

  const parsed = Number.parseFloat(s);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Приводит cell.v к числу. null → 0, "abc" → 0, "1 234,56 ₽" → 1234.56. */
function cellRawAsNumber(v: number | string | null | undefined): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    if (!v) return 0;
    const n = parseNumberLoose(v);
    return n ?? 0;
  }
  return 0;
}

// ============================================================================
// Pre-process: [Row Label].col_id → A1
// ============================================================================

/** Нормализация строки для сравнения labels: trim + lower + collapse-spaces. */
function normalizeLabel(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Заменяет именованные ссылки `[Row Label].col_id` или `[Row].[col]` на A1.
 * Возвращает преобразованную формулу и набор найденных coords для anti-cycle.
 *
 * Алгоритм матчинга колонки:
 *   1) точное совпадение с column.id (предпочтительно)
 *   2) case-insensitive совпадение с column.label (если id не найден)
 *
 * Алгоритм матчинга строки:
 *   1) case-insensitive совпадение с row.label (normalize)
 *   2) точное совпадение с row.id (для программных ссылок)
 */
export function preprocessNamedRefs(
  formula: string,
  ctx: FormulaEvalContext,
): { transformed: string; resolvedCoords: Array<{ rowIdx: number; colIdx: number }> } {
  if (!formula.includes('[')) return { transformed: formula, resolvedCoords: [] };
  const rowLabelMap = new Map<string, number>();
  const rowIdMap = new Map<string, number>();
  ctx.rows.forEach((row, idx) => {
    if (row.label) rowLabelMap.set(normalizeLabel(row.label), idx);
    rowIdMap.set(row.id, idx);
  });
  const colIdMap = new Map<string, number>();
  const colLabelMap = new Map<string, number>();
  ctx.columns.forEach((col, idx) => {
    colIdMap.set(col.id, idx);
    if (col.label) colLabelMap.set(normalizeLabel(col.label), idx);
  });

  const coords: Array<{ rowIdx: number; colIdx: number }> = [];

  // Pattern 1: [Row Label].col_id  или  [Row Label].[col with spaces]
  const pattern = /\[([^\]]+)\]\s*\.\s*(?:\[([^\]]+)\]|([A-Za-z_][A-Za-z0-9_]*))/g;
  const transformed = formula.replace(pattern, (match, rowRaw: string, colBracketed: string | undefined, colBare: string | undefined) => {
    const rowKey = normalizeLabel(rowRaw);
    let rowIdx = rowLabelMap.get(rowKey);
    if (rowIdx === undefined) rowIdx = rowIdMap.get(rowRaw.trim());
    if (rowIdx === undefined) return match;

    const colRaw = colBracketed ?? colBare ?? '';
    let colIdx = colIdMap.get(colRaw);
    if (colIdx === undefined) colIdx = colLabelMap.get(normalizeLabel(colRaw));
    if (colIdx === undefined) return match;

    coords.push({ rowIdx, colIdx });
    return cellAddress(rowIdx, colIdx);
  });

  return { transformed, resolvedCoords: coords };
}

// ============================================================================
// Pre-process: @blockId.field → numeric value
// ============================================================================

type LinkContext = Pick<FormulaEvalContext, 'liveValues' | 'moneyRefs' | 'strictLinks'>;

/** custom.data stores rubles. Ozon blocks publish integer kopecks.
 * Older generic bindings retain their own value convention and snapshot behavior. */
export function customLinkedValue(ref: string, ctx: LinkContext, cell?: FormulaCell) {
  const values = ctx.liveValues ?? {};
  const id = ref.split('.')[0];
  const ozon = values[id + '.__ozon'] === 1 || ozonReference(ref);
  // A published null is an explicit gap, even if a custom table or sheet
  // sits between this table and Ozon. Only absent legacy links may fall back.
  const requireLive = ctx.strictLinks || ozon || liveOnly(ref) || Object.hasOwn(values, ref);
  const money = moneyReference(ref, values, ctx.moneyRefs, cell?.isMoney ?? false);
  const live = Object.hasOwn(values, ref) ? values[ref] : undefined;
  const raw = live ?? (requireLive ? null : cell?.v ?? null);
  const missing = requireLive && (raw == null || (typeof raw === 'number' && !Number.isFinite(raw)));
  // Only verified publisher metadata identifies a money field on a generic
  // block. A legacy saved isMoney flag alone never changes the cached unit.
  const kopecks = ozon || ctx.strictLinks || (live != null && typeof values[id + '.__money'] === 'string');
  const value = missing ? null : money && kopecks && typeof raw === 'number' ? raw / 100 : raw;
  return { value, money, missing };
}

export function preprocessBlockRefs(formula: string, ctx: LinkContext) {
  let hasMoneyRef = false;
  let missing = false;
  const transformed = replaceRefs(formula, ctx.liveValues ?? {}, (ref) => {
    const link = customLinkedValue(ref, ctx);
    hasMoneyRef ||= link.money;
    if (link.missing) {
      missing = true;
      return 'NA()';
    }
    const n = typeof link.value === 'number' ? link.value : parseNumberLoose(String(link.value));
    if (n === null || !Number.isFinite(n)) return '0';
    return n < 0 ? '(' + n + ')' : String(n);
  });
  return { transformed, hasMoneyRef, missing };
}

// ============================================================================
// Simple math eval (fast path for =1+2, =A1*B1 after substitution)
// ============================================================================

export function simpleMathEval(expr: string): number | null {
  if (!/^[\d\s+\-*/().,%-]+$/.test(expr)) return null;
  try {
    const fn = new Function('return (' + expr + ')');
    const result = fn();
    return typeof result === 'number' && Number.isFinite(result) ? result : null;
  } catch {
    return null;
  }
}

/**
 * Evaluate простое выражение с подстановкой переменных a, b, c, ... → значения.
 * Используется в computed.sum aggregation='formula' для выражений типа `(a + b) * 0.13`.
 *
 * Безопасность: только латинские буквы как переменные, операторы + - * / ( ) % и числа.
 * Возвращает `null` если выражение невалидно, переменная не определена или результат не finite.
 */
export function evalFormulaVars(
  expression: string,
  vars: Record<string, number>,
): number | null {
  if (!expression || typeof expression !== 'string') return null;
  if (!/^[a-zA-Z\d\s+\-*/().,%-]+$/.test(expression)) return null;
  let substituted = expression;
  const varNames = Object.keys(vars).sort((a, b) => b.length - a.length);
  for (const name of varNames) {
    if (!/^[a-zA-Z]+$/.test(name)) return null;
    const re = new RegExp(`\\b${name}\\b`, 'g');
    substituted = substituted.replace(re, `(${vars[name]})`);
  }
  if (/[a-zA-Z]/.test(substituted)) return null;
  return simpleMathEval(substituted);
}

// ============================================================================
// A1-cell lookup + recursive evaluation
// ============================================================================

type EvalCache = Map<string, FormulaResult>;

function evaluateA1Address(
  rowIdx: number,
  colIdx: number,
  ctx: FormulaEvalContext,
  cache: EvalCache,
  visiting: Set<string>,
): number {
  const addr = cellAddress(rowIdx, colIdx);
  if (visiting.has(addr)) return 0;
  const cached = cache.get(addr);
  if (cached) {
    if (cached.error) return 0;
    if (typeof cached.value === 'number') return cached.value;
    if (typeof cached.value === 'string') return parseNumberLoose(cached.value) ?? 0;
    return 0;
  }
  const row = ctx.rows[rowIdx];
  if (!row) return 0;
  const col = ctx.columns[colIdx];
  if (!col) return 0;
  const cell = row.cells[col.id];
  const newVisiting = new Set(visiting);
  newVisiting.add(addr);
  const result = evaluateCellInternal(cell, { rowIdx, colIdx }, ctx, cache, newVisiting);
  cache.set(addr, result);
  if (result.error) return 0;
  if (typeof result.value === 'number') return result.value;
  if (typeof result.value === 'string') return parseNumberLoose(result.value) ?? 0;
  return 0;
}

// ============================================================================
// Main evaluator (internal — used recursively)
// ============================================================================

function evaluateCellInternal(
  cell: FormulaCell | undefined,
  coord: { rowIdx: number; colIdx: number },
  ctx: FormulaEvalContext,
  cache: EvalCache,
  visiting: Set<string>,
): FormulaResult {
  const col = ctx.columns[coord.colIdx];
  const columnIsMoney = col?.format === 'rubles';

  if (!cell || (cell.v === null && !cell.ref)) {
    return { value: null, money: columnIsMoney, kind: 'empty' };
  }

  if (cell.ref) {
    const link = customLinkedValue(cell.ref, ctx, cell);
    const money = cell.isMoney ?? (link.money || columnIsMoney);
    return { value: link.value, money, kind: 'binding', ...(link.missing && { missing: true }) };
  }

  // Literal (число/строка без =)
  if (typeof cell.v === 'number') {
    return { value: cell.v, money: columnIsMoney, kind: 'literal' };
  }
  if (typeof cell.v !== 'string') {
    return { value: null, money: columnIsMoney, kind: 'empty' };
  }
  if (!cell.v.startsWith('=')) {
    const trimmed = cell.v.trim();
    if (!trimmed) return { value: null, money: columnIsMoney, kind: 'empty' };
    const num = parseNumberLoose(trimmed);
    if (num !== null) return { value: num, money: columnIsMoney, kind: 'literal' };
    return { value: cell.v, money: false, kind: 'literal' };
  }

  // Formula
  const raw = cell.v.slice(1);
  return evaluateFormulaString(raw, coord, ctx, cache, visiting, columnIsMoney);
}

function evaluateFormulaString(
  raw: string,
  coord: { rowIdx: number; colIdx: number },
  ctx: FormulaEvalContext,
  cache: EvalCache,
  visiting: Set<string>,
  columnIsMoney: boolean,
): FormulaResult {
  try {
    // 1) Named refs → A1
    const named = preprocessNamedRefs(raw, ctx);
    // 2) @blockId.field → numbers
    const blockSub = preprocessBlockRefs(named.transformed, ctx);

    let missing = blockSub.missing;
    const moneyCells = new Set<string>();
    const unavailable = (): FormulaResult => ({ value: null, money: columnIsMoney, kind: 'formula', missing: true });
    if (missing) return unavailable();
    const unit = () => columnIsMoney || formulaMoney(
      named.transformed, blockSub.hasMoneyRef || moneyCells.size > 0, ctx.liveValues ?? {},
      (ref) => customLinkedValue(ref, ctx).money, moneyCells,
    );
    function read(row: number, col: number) {
      const n = evaluateA1Address(row - 1, col - 1, ctx, cache, visiting);
      const addr = cellAddress(row - 1, col - 1);
      const result = cache.get(addr);
      if (result?.missing) missing = true;
      if (result?.money || ctx.columns[col - 1]?.format === 'rubles') moneyCells.add(addr);
      return n;
    }

    // 3) Fast path — простая математика без cell-refs
    const simple = simpleMathEval(blockSub.transformed);
    if (simple !== null) {
      return { value: simple, money: unit(), kind: 'formula' };
    }

    // 4) fast-formula-parser с onCell/onRange callbacks
    const maxRowConst = MAX_ROW ?? FormulaParser.MAX_ROW ?? 1048576;
    const maxColConst = MAX_COLUMN ?? FormulaParser.MAX_COLUMN ?? 16384;

    const parser = new FormulaParser({
      onCell: ({ row, col }: { sheet: string; row: number; col: number }) =>
        read(row, col),
      onRange: (ref: { from: { row: number; col: number }; to: { row: number; col: number } }) => {
        const maxRow = ref.to.row >= maxRowConst ? ctx.rows.length : ref.to.row;
        const maxCol = ref.to.col >= maxColConst ? ctx.columns.length : ref.to.col;
        if ((maxRow - ref.from.row + 1) * (maxCol - ref.from.col + 1) > 10000) throw new RangeError('Sheet range too large');
        const arr: number[][] = [];
        for (let r = ref.from.row; r <= maxRow; r++) {
          const inner: number[] = [];
          for (let c = ref.from.col; c <= maxCol; c++) {
            inner.push(read(r, c));
          }
          arr.push(inner);
        }
        return arr;
      },
    });

    const position = {
      row: coord.rowIdx + 1,
      col: coord.colIdx + 1,
      sheet: 'CustomData',
    };
    const parsed = parser.parse(blockSub.transformed, position);
    if (missing) return unavailable();
    const money = unit();

    if (typeof parsed === 'number') {
      if (!Number.isFinite(parsed)) return { value: '#ERR', money, kind: 'formula', error: '#ERR' };
      return { value: parsed, money, kind: 'formula' };
    }
    if (typeof parsed === 'string') {
      return { value: parsed, money: false, kind: 'formula' };
    }
    if (typeof parsed === 'boolean') {
      return { value: parsed ? 1 : 0, money, kind: 'formula' };
    }
    if (parsed === null || parsed === undefined) {
      return { value: 0, money, kind: 'formula' };
    }
    if (parsed instanceof Error || (typeof parsed === 'object' && 'message' in (parsed as object))) {
      return { value: '#ERR', money, kind: 'formula', error: '#ERR' };
    }
    return { value: String(parsed), money: false, kind: 'formula' };
  } catch {
    // Fallback last-chance simple math
    const fallback = simpleMathEval(raw);
    if (fallback !== null) {
      return { value: fallback, money: columnIsMoney, kind: 'formula' };
    }
    return { value: '#ERR', money: false, kind: 'formula', error: '#ERR' };
  }
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Вычисляет одну ячейку. Для batch-расчёта всей таблицы используйте
 * `evaluateAllCells` — он переиспользует кэш между вызовами.
 */
export function evaluateCustomCell(
  cell: FormulaCell | undefined,
  coord: { rowIdx: number; colIdx: number },
  ctx: FormulaEvalContext,
  cache?: EvalCache,
): FormulaResult {
  const c = cache ?? new Map();
  return evaluateCellInternal(cell, coord, ctx, c, new Set());
}

/**
 * Batch-расчёт всех ячеек таблицы. Возвращает Map { "A1" → FormulaResult }.
 * Использует общий кэш и cycle-detection для всех формул.
 */
export function evaluateAllCells(ctx: FormulaEvalContext): EvalCache {
  const cache: EvalCache = new Map();
  for (let r = 0; r < ctx.rows.length; r++) {
    for (let c = 0; c < ctx.columns.length; c++) {
      const addr = cellAddress(r, c);
      if (cache.has(addr)) continue;
      const cell = ctx.rows[r].cells[ctx.columns[c].id];
      const result = evaluateCellInternal(cell, { rowIdx: r, colIdx: c }, ctx, cache, new Set());
      cache.set(addr, result);
    }
  }
  return cache;
}

/**
 * Удобный хелпер: вернуть только числовое значение (для агрегатов).
 * Возвращает null для текста, ошибок и пустых ячеек.
 */
export function resultAsNumber(result: FormulaResult): number | null {
  if (result.error) return null;
  if (result.value === null || result.value === undefined) return null;
  if (typeof result.value === 'number') return Number.isFinite(result.value) ? result.value : null;
  if (typeof result.value === 'string') {
    return parseNumberLoose(result.value);
  }
  return null;
}

/** Keep a missing linked amount distinct from an intentionally empty column. */
export function customColumnTotal(
  cache: EvalCache, rows: number, colIdx: number, mode: 'sum' | 'avg' | 'count' | 'last',
) {
  let count = 0;
  let sum = 0;
  let last = 0;
  for (let row = 0; row < rows; row++) {
    const cell = cache.get(cellAddress(row, colIdx));
    if (!cell) continue;
    if (cell.missing) return null;
    const n = resultAsNumber(cell);
    if (n === null) continue;
    count++;
    sum += n;
    last = n;
  }
  if (mode === 'count') return count;
  if (mode === 'avg') return count ? sum / count : 0;
  return mode === 'last' ? last : sum;
}

export function customPublished(value: number | null, format: CellFormat) {
  return value !== null && format === 'rubles' ? Math.round(value * 100) : value;
}

/** Удобный хелпер: вернуть строку для отображения (без форматирования). */
export function resultAsRaw(result: FormulaResult): number | string | null {
  if (result.error) return result.error;
  return result.value;
}

// Re-export для удобства потребителей
export { cellRawAsNumber };
