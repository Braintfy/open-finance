// PURPOSE: Value a physical count at the selected ledger date, independently of later purchases and prices.
import { divRound, mulDivRound, type CostBasis } from './costing';
import { StockError } from './errors';
import { replayLedgerMulti, type LedgerMoveRow } from './replay-plan';

export type InventoryRow = {
  itemId: string; qty: number; unitPriceKopecks: number | null;
  basis: CostBasis | null; estimated: boolean;
};

type Snapshot = InventoryRow & { poolQty: number; poolValue: number };

/** Location quantity and the pooled cost across ALL controlled locations are intentionally different. */
export function inventoryAt(
  rows: readonly (LedgerMoveRow & { placeId: string })[], ids: string[], placeId: string,
) {
  const { pools, moves } = replayLedgerMulti(rows);
  const units = new Map<string, number>(), estimates = new Map<string, boolean>();
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const m of moves) {
    const row = byId.get(m.id)!;
    if (row.placeId === placeId) units.set(m.itemId, (units.get(m.itemId) ?? 0) + row.qtyDelta);
    if (!row.voided && !row.reversesMoveId) estimates.set(m.itemId, m.estimatedAtMove);
  }
  const result = new Map<string, Snapshot>();
  for (const itemId of ids) {
    const pool = pools.get(itemId);
    const poolQty = pool?.qty ?? 0, poolValue = pool?.valueKopecks ?? 0;
    const basis = pool && poolQty > 0 && pool.basis !== 'mixed' ? pool.basis : null;
    const priced = !!basis && poolValue > 0 && Number.isSafeInteger(poolValue);
    result.set(itemId, {
      itemId, qty: units.get(itemId) ?? 0, poolQty, poolValue, basis,
      unitPriceKopecks: priced ? divRound(poolValue, poolQty) : null,
      estimated: !priced || estimates.get(itemId) === true,
    });
  }
  return result;
}

type CountLine = {
  itemId: string; qty: number; countedQty?: number | null; direction?: 'in' | 'out';
  unitPriceKopecks?: number; isEstimated?: boolean;
};

export function priceCount(
  lines: readonly CountLine[], balances: ReadonlyMap<string, Snapshot>, requestedBasis?: CostBasis,
) {
  const seen = new Set<string>();
  let basis = requestedBasis;
  const prices = lines.map((line, i) => {
    const id = line.itemId.toLowerCase();
    if (seen.has(id)) throw new StockError('bad_request', 'Один товар можно пересчитать только один раз в документе.');
    seen.add(id);
    const row = balances.get(id);
    const delta = line.direction === 'out' ? -line.qty : line.qty;
    if (!row || row.qty + delta !== line.countedQty) {
      throw new StockError('wrong_status', `Строка ${i + 1}. Остаток изменился. Обновите расчёт и проверьте факт.`);
    }
    if (delta <= 0) return { unitPriceKopecks: 0, valueKopecks: 0, isEstimated: false };
    if (row.basis && basis && row.basis !== basis) {
      throw new StockError('wrong_status', 'Проверьте учёт НДС. Для излишков с НДС и без НДС нужны отдельные документы.');
    }
    basis ??= row.basis ?? undefined;
    if (row.unitPriceKopecks !== null && line.unitPriceKopecks !== undefined &&
        line.unitPriceKopecks !== row.unitPriceKopecks) {
      throw new StockError('wrong_status', 'Средняя стоимость изменилась. Обновите расчёт перед проводкой.');
    }
    const unitPriceKopecks = row.unitPriceKopecks ?? line.unitPriceKopecks;
    if (unitPriceKopecks == null) {
      throw new StockError('bad_request', `Строка ${i + 1}. Укажите стоимость излишка за единицу. Для бесплатного товара введите 0.`);
    }
    // Round the entire excess once. A rounded unit multiplied by qty creates drift.
    const valueKopecks = row.unitPriceKopecks === null
      ? unitPriceKopecks * delta : mulDivRound(row.poolValue, delta, row.poolQty);
    if (!Number.isSafeInteger(valueKopecks) || unitPriceKopecks > 2_000_000_000) {
      throw new StockError('bad_request', 'Сумма излишка слишком велика. Проверьте количество и цену.');
    }
    return { unitPriceKopecks, valueKopecks, isEstimated: row.estimated || !!line.isEstimated };
  });
  return { basis, prices };
}
