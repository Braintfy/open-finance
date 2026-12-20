// PURPOSE: Evaluate linked Excel cells and sheets with identical missing-data and money semantics.
import FormulaParser, { MAX_COLUMN, MAX_ROW } from 'fast-formula-parser';
import { bindFormula, formulaMoney, moneyReference, type FormulaValues } from './source-values';

type Value = number | string | null;
type Cell = { value: Value; money: boolean };
type MoneyRefs = Record<string, boolean>;
type Grid = { read: (row: number, col: number) => Cell; rows: number; cols: number };

function numeric(raw: string) {
  const value = Number.parseFloat(raw.trim().replace(/\s/g, '').replace(',', '.'));
  return Number.isFinite(value) ? value : null;
}

function address(row: number, col: number) {
  let label = '';
  for (let c = col; c > 0; c = Math.floor((c - 1) / 26)) {
    label = String.fromCharCode(65 + (c - 1) % 26) + label;
  }
  return label + row;
}

function compute(raw: string, links: FormulaValues, moneyRefs?: MoneyRefs, grid?: Grid): Cell {
  if (!raw.startsWith('=')) return { value: numeric(raw) ?? raw, money: false };
  const bound = bindFormula(raw.slice(1), links, moneyRefs);
  let { money, missing } = bound;
  const moneyCells = raw.includes('/') && grid ? new Set<string>() : undefined;
  const unit = () => formulaMoney(raw.slice(1), money, links, (name) => moneyReference(name, links, moneyRefs), moneyCells);
  if (missing) return { value: null, money: unit() };
  // Existing workbooks also accept numeric ** and remainder expressions.
  // Keep this path strictly arithmetic, without identifiers or linked text.
  if (/^[\d\s+*/().%\-]+$/.test(bound.expression) && !/\/[*\/]/.test(bound.expression)) {
    try {
      const n = new Function('return (' + bound.expression + ')')();
      if (typeof n === 'number' && Number.isFinite(n)) return { value: n, money: unit() };
    } catch {
      // Excel postfix percentages and other spreadsheet syntax go through the parser.
    }
  }

  function read(row: number, col: number) {
    const cell = grid!.read(row, col);
    money ||= cell.money;
    if (cell.money) moneyCells?.add(address(row, col));
    // Zero is only a parser placeholder. Never publish it for a missing dependency.
    if (cell.value === null) missing = true;
    return typeof cell.value === 'number' ? cell.value : numeric(cell.value ?? '') ?? 0;
  }

  try {
    const parser = new FormulaParser(grid ? {
      onCell: ({ row, col }) => read(row, col),
      onRange: ({ from, to }) => {
        const rows = (to.row >= MAX_ROW ? grid.rows : to.row) - from.row + 1;
        const cols = (to.col >= MAX_COLUMN ? grid.cols : to.col) - from.col + 1;
        // A whole row/column is bounded by the actual sheet. Reject huge explicit ranges.
        if (rows < 1 || cols < 1) return [];
        if (rows * cols > 10_000) throw new RangeError('Sheet range too large');
        return Array.from({ length: rows }, (_, r) =>
          Array.from({ length: cols }, (_, c) => read(from.row + r, from.col + c)));
      },
    } : undefined);
    const result = parser.parse(bound.expression, { row: 1, col: 1, sheet: 'Sheet1' });
    money = unit();
    if (missing) return { value: null, money };
    if (typeof result === 'number' && Number.isFinite(result)) return { value: result, money };
    if (typeof result === 'string') return { value: result, money };
    if (typeof result === 'boolean') return { value: Number(result), money };
  } catch {
    // Keep invalid formulas editable. A missing input remains unavailable even on a parser error.
  }
  return { value: missing ? null : '#ERR', money };
}

export function evaluateExcelCell(raw: string, links: FormulaValues, moneyRefs?: MoneyRefs) {
  return compute(raw, links, moneyRefs);
}

export function evaluateSheet(cells: string[][], links: FormulaValues, moneyRefs?: MoneyRefs) {
  const values = new Map<string, Value>();
  const moneyCells = new Set<string>();
  const visiting = new Set<string>();
  const grid: Grid = {
    rows: cells.length,
    cols: cells.reduce((max, row) => Math.max(max, row.length), 0),
    read(row, col) {
      const raw = cells[row - 1]?.[col - 1];
      if (raw === undefined) return { value: '', money: false };
      const key = address(row, col);
      if (values.has(key)) return { value: values.get(key)!, money: moneyCells.has(key) };
      if (visiting.has(key)) return { value: null, money: false };
      visiting.add(key);
      const cell = compute(raw, links, moneyRefs, grid);
      visiting.delete(key);
      values.set(key, cell.value);
      if (cell.money) moneyCells.add(key);
      return cell;
    },
  };
  const evaluate = (raw: string) => compute(raw, links, moneyRefs, grid);
  let sum = 0;
  let count = 0;
  let missing = false;
  cells.forEach((row, r) => row.forEach((_, c) => {
    const { value } = grid.read(r + 1, c + 1);
    if (value === null) { missing = true; return; }
    const n = typeof value === 'number' ? value : numeric(value);
    if (n !== null) { sum += n; count++; }
  }));
  return { values, moneyCells, sum: missing ? null : sum, count, evaluate };
}
