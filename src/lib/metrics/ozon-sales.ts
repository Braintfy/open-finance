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
};

export function emptySales() {
  return { gross: 0, refunds: 0, units: 0, returnedUnits: 0, postings: new Set<string>() };
}
export type Sales = ReturnType<typeof emptySales>;

export function productKey(account: string, sku: string) {
  return account + ':' + sku;
}

function addLine(target: Sales, amount: number, quantity: number, posting: string | null) {
  // sale_price уже содержит сумму всей позиции, в том числе для нескольких штук.
  if (amount < 0) {
    target.refunds -= amount;
    target.returnedUnits += quantity;
  } else {
    target.gross += amount;
    target.units += quantity;
    if (posting) target.postings.add(posting);
  }
}

export function averageBuyerPrice(s: Sales): number | null {
  return s.units > 0 ? Math.round(s.gross / s.units) / 100 : null;
}

export function collectSales(lines: SaleLine[]) {
  const byDay = new Map<string, Sales>();
  const byProduct = new Map<string, Sales>();
  const total = emptySales();
  let rejected = 0;
  for (const line of lines) {
    const amount = parseAmountKopecks(line.amount);
    const qty = parseIntId(line.quantity, 1);
    if (line.currency !== 'RUB' || amount === null || qty === null || !line.sku?.trim()) {
      rejected++;
      continue;
    }
    const key = productKey(line.account, line.sku);
    const product = byProduct.get(key) ?? emptySales();
    const day = byDay.get(line.day) ?? emptySales();
    const posting = line.posting ? line.account + ':' + line.posting : null;
    for (const target of [product, day, total]) addLine(target, amount, qty, posting);
    byProduct.set(key, product);
    byDay.set(line.day, day);
  }
  return { byDay, byProduct, total, rejected };
}
