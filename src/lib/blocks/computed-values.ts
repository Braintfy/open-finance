// PURPOSE: Calculate the same linked aggregates in computed.sum and the server's Ozon source graph.
import type { BlockDependencies, BlockInstance, BlockRef } from './types';
import { evalFormulaVars } from './custom-data-formulas';
import { formulaMoney, moneyReference } from './source-values';

export function computedFormat(value: unknown): 'int' | 'rub' | 'percent' | 'auto' {
  switch (value) {
    case 'int': case 'number': return 'int';
    case 'rub': case 'rubles': case 'money': return 'rub';
    case 'percent': return 'percent';
    default: return 'auto';
  }
}

export function sourcePage(page: string | undefined, current?: string | null) {
  return page === 'current' || page === current || page === '__virtual' ? undefined : page;
}

// Older layouts store the authoritative expression on dependencies. The settings form
// reads and edits config.expression, so preserve that precedence when editing those layouts.
export function blockSettingsConfig({ type, config = {}, dependencies }: BlockInstance) {
  if (type !== 'computed.sum') {
    return { config, patch: (next: Record<string, unknown>) => ({ config: next }) };
  }
  const expression = dependencies?.formulaExpression;
  return {
    config: expression === undefined ? config : { ...config, expression },
    patch(next: Record<string, unknown>): Partial<BlockInstance> {
      const patch: Partial<BlockInstance> = { config: { ...config, ...next } };
      if (dependencies && expression !== undefined && Object.hasOwn(next, 'expression')) {
        patch.dependencies = {
          ...dependencies,
          formulaExpression: typeof next.expression === 'string' ? next.expression : undefined,
        };
      }
      return patch;
    },
  };
}

export function dependencyName(ref: BlockRef) {
  const page = sourcePage(ref.pageKey);
  return (page ? page + ':' : '') + ref.blockId + '.' + (ref.field ?? 'value');
}

type Input = { value: string | number | null; money?: boolean };

export function dependencyValues(
  deps: BlockDependencies | undefined, read: (ref: BlockRef) => Input | undefined,
) {
  const sources = deps?.sources ?? [];
  const sourceMoney: boolean[] = [];
  const sourceValues = sources.map((ref) => {
    const input = read(ref);
    sourceMoney.push(input?.money ?? moneyReference(dependencyName(ref), {}));
    const n = typeof input?.value === 'string' ? Number.parseFloat(input.value) : input?.value;
    return typeof n === 'number' && Number.isFinite(n) ? n : null;
  });
  const numeric = sourceValues.filter((v): v is number => v !== null);
  const missing = sources.length - numeric.length;
  const kind = deps?.aggregation;
  const expr = kind === 'formula' ? deps?.formulaExpression?.trim() : undefined;
  let value: number | null = null;
  let money = sourceMoney.some(Boolean);
  let mixed = false;

  // count, first and last deliberately operate on available values. Other
  // aggregates must never treat a gap in Ozon coverage as a sale of zero.
  if (kind === 'count') {
    money = false;
    if (sources.length) value = numeric.length;
  } else if (kind === 'first' || kind === 'last') {
    const index = kind === 'first' ? sourceValues.findIndex((n) => n !== null)
      : sourceValues.findLastIndex((n) => n !== null);
    if (index >= 0) { value = sourceValues[index]; money = sourceMoney[index]; }
  } else if (expr) {
    const vars: Record<string, number> = {};
    const units: Record<string, boolean> = {};
    sourceValues.slice(0, 26).forEach((n, i) => {
      const name = String.fromCharCode(97 + i);
      if (n !== null) vars[name] = n;
      units[name] = sourceMoney[i];
    });
    // evalFormulaVars rejects missing variables. Unused selections need not block a formula.
    value = evalFormulaVars(expr, vars);
    const bound = expr.replace(/\b[a-z]\b/g, (v) => '@' + v);
    const usesMoney = Object.keys(units).some((name) => units[name] && bound.includes('@' + name));
    money = formulaMoney(bound, usesMoney, vars, (name) => units[name]);
  } else if (!missing && numeric.length) {
    mixed = money && sourceMoney.includes(false);
    if (!mixed) {
      const sum = numeric.reduce((s, n) => s + n, 0);
      switch (kind) {
        case 'sum': case 'ai': case 'formula': value = sum; break;
        case 'avg': value = sum / numeric.length; break;
        case 'min': value = Math.min(...numeric); break;
        case 'max': value = Math.max(...numeric); break;
        case 'median': {
          numeric.sort((a, b) => a - b);
          const mid = Math.floor(numeric.length / 2);
          value = numeric.length % 2 ? numeric[mid] : (numeric[mid - 1] + numeric[mid]) / 2;
          break;
        }
        case 'variance': {
          const mean = sum / numeric.length;
          value = numeric.reduce((s, n) => s + (n - mean) ** 2, 0) / numeric.length;
          break;
        }
      }
    }
  }
  return { value: Number.isFinite(value) ? value : null, sourceValues, missing, money, sourceMoney, mixed };
}
