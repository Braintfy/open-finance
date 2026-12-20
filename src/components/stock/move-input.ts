// PURPOSE: Reject ambiguous movements before submission. A blank count is different from a counted zero.
import type { InventoryRow } from '@/lib/stock/inventory';
import type { DocLinePayload } from '@/lib/stock/posting';
import { stockPrice, stockQuantity } from './document-input';

export type StockMoveKind = 'transfer' | 'accept' | 'regrade' | 'adjust';
export type MoveLine = {
  itemId: string; qty: string; acceptedQty: string; toItemId: string; factQty: string; priceRub: string;
};

export function stockCount(text: string): number | null {
  const value = text.trim();
  if (!/^(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)$/.test(value)) return null;
  const count = Number(value.replace(/\s/g, ''));
  return Number.isSafeInteger(count) && count <= 2_147_483_647 ? count : null;
}

export function validateMove(
  kind: StockMoveKind, draft: MoveLine[], inventory: ReadonlyMap<string, InventoryRow>,
  defaultBasis: 'gross' | 'net',
) {
  const fail = (error: string, i = -1) => ({ ok: false as const, error: i < 0 ? error : `Строка ${i + 1}. ${error}` });
  const lines: DocLinePayload[] = [], pairs: DocLinePayload[] = [];
  const seen = new Set<string>();
  let shortage = 0;
  let costBasis: 'gross' | 'net' | undefined;
  if (draft.length > (kind === 'regrade' ? 500 : 1000)) return fail('В документе слишком много строк.');
  for (const [i, row] of draft.entries()) {
    const { itemId, toItemId } = row;
    if (!itemId) return fail('Выберите товар.', i);
    const key = kind === 'regrade' ? itemId + ':' + toItemId : itemId;
    if (seen.has(key)) return fail('Объедините повторяющиеся строки.', i);
    seen.add(key);
    if (kind === 'adjust') {
      const prior = inventory.get(itemId);
      if (!prior) return fail('Нет расчётного остатка. Обновите данные.', i);
      const countedQty = stockCount(row.factQty);
      if (countedQty === null) return fail('Укажите целый остаток. Если товара нет, введите 0.', i);
      const delta = countedQty - prior.qty;
      if (!delta) {
        lines.push({ itemId, qty: 0, direction: 'out', countedQty });
        continue;
      }
      if (Math.abs(delta) > 1_000_000) return fail('Расхождение превышает 1 000 000 единиц.', i);
      if (delta < 0) {
        lines.push({ itemId, qty: -delta, direction: 'out', countedQty });
        continue;
      }
      const basis = prior.basis ?? defaultBasis;
      if (costBasis && costBasis !== basis) return fail('Оформите излишки с НДС и без НДС отдельными документами.', i);
      costBasis = basis;
      const price = prior.unitPriceKopecks ?? stockPrice(row.priceRub);
      if (price === null) return fail('Укажите цену за единицу. Для бесплатного товара введите 0.', i);
      lines.push({ itemId, qty: delta, direction: 'in', countedQty, unitPriceKopecks: price, isEstimated: prior.estimated });
      continue;
    }
    const qty = stockQuantity(row.qty);
    if (qty === null) return fail('Укажите целое количество от 1 до 1 000 000.', i);
    if (kind === 'accept') {
      const accepted = row.acceptedQty.trim() === '' ? qty : stockCount(row.acceptedQty);
      if (accepted === null || accepted > qty) return fail('Укажите целое число от нуля до отгруженного количества.', i);
      shortage += qty - accepted;
      lines.push({ itemId, qty, direction: 'out', countedQty: accepted });
    } else {
      lines.push({ itemId, qty, direction: 'out' });
      if (kind === 'regrade') {
        if (!toItemId || toItemId === itemId) return fail('Выберите другой товар для оприходования.', i);
        pairs.push({ itemId: toItemId, qty, direction: 'in', pairLineNo: lines.length });
      }
    }
  }
  if (!lines.length) return fail('Добавьте хотя бы один товар.');
  return { ok: true as const, lines: [...lines, ...pairs], shortage, costBasis };
}
