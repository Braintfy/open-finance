// PURPOSE: Parse the independent seller balance and reconcile both sides in integer kopecks.
import { z } from 'zod';
import { parseAmountKopecks } from './accruals-map';
import { FinanceReportError, type DocumentTotals } from './realization-csv';

const money = z.object({ currency_code: z.literal('RUB'), value: z.union([z.string(), z.number()]) });
const flow = z.object({
  amount: money, fee: money,
  amount_details: z.object({
    revenue: money, partner_programs: money,
    points_for_discounts: z.union([z.string(), z.number()]),
  }),
});
const schema = z.object({
  total: z.object({ opening_balance: money, closing_balance: money, accrued: money, payments: z.array(money) }),
  cashflows: z.object({
    sales: flow, returns: flow,
    services: z.array(z.object({ name: z.string().regex(/^[a-zA-Z_0-9-]{1,160}$/), amount: money })).max(2000),
  }),
});

export type BalanceSide = Omit<DocumentTotals, 'units'>;
export type FinanceBalance = {
  opening: number;
  closing: number;
  accrued: number;
  payments: number[];
  sales: BalanceSide;
  returns: BalanceSide;
  services: { name: string; amount: number }[];
};

export function sumMoney(values: number[]) {
  return values.reduce((s, v) => {
    if (!Number.isSafeInteger(v) || !Number.isSafeInteger(s + v)) {
      throw new FinanceReportError('Некорректная сумма в сверке Ozon.');
    }
    return s + v;
  }, 0);
}

export function parseFinanceBalance(input: unknown): FinanceBalance {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new FinanceReportError('Неизвестный формат баланса или валюта Ozon.');
  const { total, cashflows } = parsed.data;
  function cents(v: unknown) {
    const k = parseAmountKopecks(v);
    if (k === null) throw new FinanceReportError('Не распознана сумма в балансе Ozon.');
    return k;
  }
  function side(f: z.infer<typeof flow>): BalanceSide {
    const { revenue, partner_programs, points_for_discounts } = f.amount_details;
    const paid = cents(revenue.value);
    const partners = cents(partner_programs.value);
    // The new tariff sends "" instead of points. Service discounts stay under services.
    const bonus = points_for_discounts === '' ? 0 : cents(points_for_discounts);
    const fee = cents(f.fee.value);
    const base = cents(f.amount.value);
    if (sumMoney([paid, partners, bonus]) !== base) {
      throw new FinanceReportError('Оплаты, баллы и партнёрские выплаты не объясняют сумму Ozon.');
    }
    return { paid, partners, bonus, fee, net: sumMoney([base, fee]) };
  }
  const balance = {
    opening: cents(total.opening_balance.value), closing: cents(total.closing_balance.value),
    accrued: cents(total.accrued.value), payments: total.payments.map((p) => cents(p.value)),
    sales: side(cashflows.sales), returns: side(cashflows.returns),
    services: cashflows.services.map((s) => ({ name: s.name, amount: cents(s.amount.value) }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  };
  if (sumMoney([balance.sales.net, balance.returns.net, ...balance.services.map((s) => s.amount)]) !== balance.accrued ||
      sumMoney([balance.opening, balance.accrued, ...balance.payments]) !== balance.closing) {
    throw new FinanceReportError('Начисления, услуги или сальдо Ozon не сходятся до копейки.');
  }
  return balance;
}

export function compareDocumentBalance(
  docs: { sales: DocumentTotals; returns: DocumentTotals },
  balance: FinanceBalance,
) {
  const differences: string[] = [];
  for (const side of ['sales', 'returns'] as const) {
    for (const field of ['paid', 'partners', 'bonus', 'fee', 'net'] as const) {
      if (docs[side][field] !== balance[side][field]) differences.push(`${side}.${field}`);
    }
  }
  return differences;
}
