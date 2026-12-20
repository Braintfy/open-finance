// PURPOSE: Суммы реализации Ozon в копейках по дню начисления, отдельно от заказов и выплат.
import { parseAmountKopecks, parseIntId } from '@/lib/marketplaces/ozon/accruals-map';

export type SaleLine = {
  account: string;
  day: string;
  sku: string | null;
  quantity: unknown;
  amount: unknown;
  currency: string | null;
  posting: string | null;
  commissionMissing?: boolean;
  sale?: unknown;
  saleCurrency?: string | null;
  delivery?: unknown;
  deliveryCurrency?: string | null;
  fee?: unknown;
  feeCurrency?: string | null;
};

export function emptySales() {
  return {
    gross: 0, refunds: 0, units: 0, returnedUnits: 0,
    reversed: 0, reversedUnits: 0, postings: new Set<string>(),
  };
}
export type Sales = ReturnType<typeof emptySales>;

export function productKey(account: string, sku: string) {
  return account + ':' + sku;
}

/** Only a genuine freight-only product may be omitted from both sale ledgers. */
export function isDeliveryOnly(line: SaleLine) {
  return line.commissionMissing === true && parseIntId(line.sku, 1) !== null &&
    line.deliveryCurrency === 'RUB' && parseAmountKopecks(line.delivery) !== null;
}

/**
 * Ozon reduces sales on the day it cancels a posting together with delivery.
 * A customer return leaves the original outbound delivery in place. Comparing by
 * date, price or posting alone would drop genuine same-day returns and miss
 * cross-day reversals. Keep the signed sale even if its origin predates the slice.
 */
export function saleDirection(line: SaleLine, amount: number) {
  // A fully subsidised return has zero buyer cash. Use seller value only for
  // the missing sign, never for the buyer's payment or refund amount.
  let signed = amount;
  if (amount === 0 && line.sale !== undefined) {
    const sale = parseAmountKopecks(line.sale);
    if (sale === null || (line.saleCurrency !== undefined && line.saleCurrency !== 'RUB')) return null;
    signed = sale;
  }
  if (signed >= 0) return 'sale';
  if (line.delivery == null) return 'return';
  const delivery = parseAmountKopecks(line.delivery);
  if (line.deliveryCurrency !== 'RUB' || delivery === null) return null;
  if (delivery <= 0) return 'return';
  const fee = parseAmountKopecks(line.fee);
  if (fee === null || (line.feeCurrency !== undefined && line.feeCurrency !== 'RUB')) return null;
  return fee >= 0 ? 'reversal' : 'return';
}

export function averageBuyerPrice(s: Sales): number | null {
  return s.units > 0 ? Math.round(s.gross / s.units) / 100 : null;
}

export function collectSales(lines: SaleLine[]) {
  const byDay = new Map<string, Sales>();
  const byProduct = new Map<string, Sales>();
  const total = emptySales();
  const postingUnits = new Map<Sales, Map<string, number>>();
  const rejectedDays = new Set<string>();
  let rejected = 0;
  for (const line of lines) {
    if (isDeliveryOnly(line)) continue;
    const amount = parseAmountKopecks(line.amount);
    const qty = parseIntId(line.quantity, 1);
    const direction = amount === null ? null : saleDirection(line, amount);
    if (line.commissionMissing || line.currency !== 'RUB' || amount === null || qty === null ||
        !line.sku?.trim() || direction === null) {
      rejectedDays.add(line.day);
      rejected++;
      continue;
    }
    const key = productKey(line.account, line.sku);
    const product = byProduct.get(key) ?? emptySales();
    const day = byDay.get(line.day) ?? emptySales();
    const posting = line.posting ? line.account + ':' + line.posting : null;
    for (const target of [product, day, total]) {
      if (direction === 'return') {
        target.refunds -= amount;
        target.returnedUnits += qty;
        continue;
      }
      const signed = direction === 'reversal' ? -qty : qty;
      if (direction === 'reversal') {
        target.reversed -= amount;
        target.reversedUnits += qty;
      }
      target.gross += amount;
      target.units += signed;
      if (posting) {
        const counts = postingUnits.get(target) ?? new Map<string, number>();
        const units = (counts.get(posting) ?? 0) + signed;
        counts.set(posting, units);
        postingUnits.set(target, counts);
        if (units > 0) target.postings.add(posting);
        else target.postings.delete(posting);
      }
    }
    byProduct.set(key, product);
    byDay.set(line.day, day);
  }
  return { byDay, byProduct, total, rejected, rejectedDays };
}
