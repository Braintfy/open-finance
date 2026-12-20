// PURPOSE: Validate stock document drafts before either previewing or posting, keeping blank and zero distinct.
import { isIsoDate } from '@/lib/metrics/period';
import { computeDocTotals, type ExtraAllocMethod } from '@/lib/stock/costing';
import { parseQty, rublesToKopecks } from '@/lib/stock/money';

const integer = /^(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)$/;
const price = /^((?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+))(?:[.,](\d{1,2}))?(?:\s*(?:₽|руб\.?|р\.|rub))?$/iu;

// The shared parser is deliberately permissive for external imports. Refuse input it would truncate.
export function stockQuantity(raw: string): number | null {
  if (!integer.test(raw.trim())) return null;
  const qty = parseQty(raw);
  return qty > 0 && qty <= 1_000_000 ? qty : null;
}

export function stockPrice(raw: string): number | null {
  const parts = price.exec(raw.trim());
  if (!parts) return null;
  const amount = rublesToKopecks(raw);
  const expected = Number(parts[1].replace(/\s/g, '')) * 100 + Number((parts[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(amount) && amount <= 2_000_000_000 && amount === expected ? amount : null;
}

type DraftLine = {
  itemId: string;
  qty: string;
  priceRub: string;
  isEstimated: boolean;
  expiresAt?: string;
  start?: string | null;
};

type DocumentDraft = {
  kind: 'opening' | 'purchase' | 'writeoff' | 'return_in';
  docDate: string;
  today: string;
  lines: DraftLine[];
  extraRub?: string;
  extraAlloc?: ExtraAllocMethod;
  vatRateBp?: number;
  priceIncludesVat?: boolean;
};

export function validateStockDraft(draft: DocumentDraft) {
  const { kind, docDate, today } = draft;
  const fail = (error: string, index = -1) => ({ ok: false as const, error, index });
  if (!isIsoDate(docDate) || docDate > today) return fail('Укажите сегодняшнюю или более раннюю дату по Москве.');
  const extraCostKopecks = kind === 'purchase' && draft.extraRub?.trim() ? stockPrice(draft.extraRub) : 0;
  if (extraCostKopecks === null) return fail('Проверьте доставку. Допустимо до двух знаков после запятой.');
  const outbound = kind === 'writeoff';
  const lines = [];
  const opened = new Set<string>();
  let subtotal = 0;
  for (const [index, line] of draft.lines.entries()) {
    if (kind === 'opening') {
      if ((!line.qty.trim() || /^0+$/.test(line.qty.trim())) && !line.priceRub.trim()) continue;
      if (line.start !== null || opened.has(line.itemId)) {
        return fail('Начальный остаток уже внесён. Для новой партии оформите поступление.', index);
      }
      opened.add(line.itemId);
    }
    if (!line.itemId) return fail('Выберите товар.', index);
    const qty = stockQuantity(line.qty);
    if (qty === null) return fail('Количество должно быть целым и больше нуля.', index);
    const unitPriceKopecks = outbound ? 0 : stockPrice(line.priceRub);
    if (unitPriceKopecks === null) {
      return fail(line.priceRub.trim()
        ? 'Цена за единицу должна быть неотрицательной, до двух знаков после запятой.'
        : 'Укажите цену за единицу. Для бесплатной партии введите 0.', index);
    }
    if (line.expiresAt && !isIsoDate(line.expiresAt)) return fail('Проверьте срок годности.', index);
    subtotal += qty * unitPriceKopecks;
    if (!Number.isSafeInteger(subtotal + extraCostKopecks)) return fail('Сумма слишком велика. Проверьте количество и цену.', index);
    lines.push({
      itemId: line.itemId, qty, unitPriceKopecks,
      direction: outbound ? 'out' as const : 'in' as const,
      vatRateBp: outbound ? 0 : draft.vatRateBp ?? 0,
      isEstimated: !outbound && line.isEstimated,
      expiresAt: outbound ? null : line.expiresAt || null,
    });
  }
  if (!lines.length) return fail('Заполните хотя бы одну строку.');
  if (lines.length > 1000) return fail('В одном документе допустимо до 1 000 строк.');
  // Show the invoice gross amount. The ledger's configured gross/net basis is left to the server.
  const total = computeDocTotals({
    costBasis: 'gross', priceIncludesVat: draft.priceIncludesVat ?? true, extraCostKopecks,
    extraAlloc: draft.extraAlloc ?? 'by_value',
  }, lines.map((line, index) => ({ ...line, lineNo: index + 1 })));
  if (!Number.isSafeInteger(total.totalKopecks)) return fail('Сумма слишком велика. Проверьте документ.');
  return { ok: true as const, lines, extraCostKopecks, totalKopecks: total.totalKopecks, vatKopecks: total.vatTotalKopecks };
}
