// PURPOSE: Strict Ozon realization CSV contract. Never add the two views of a document together.
import Papa from 'papaparse';
import { parseAmountKopecks, parseIntId } from './accruals-map';
import type { RealizationCommission, RealizationRow } from './types';

export type ReportKind = 'summary' | 'posting';
export type ReportLine = RealizationRow & {
  rowNumber: number;
  postingNumber?: string;
  postingCreatedDate?: string;
};

export const MAX_REPORT_ROWS = 100_000;
const FIELDS = [
  'amount', 'bank_coinvestment', 'bonus', 'commission', 'compensation',
  'pick_up_point_coinvestment', 'price_per_instance', 'standard_fee', 'stars', 'total',
] as const;
type MoneyField = (typeof FIELDS)[number];
const SIDES = ['delivery_commission', 'return_commission'] as const;
const required = [
  'row_number', 'commission_ratio', 'seller_price_per_instance', 'item_sku', 'item_offer_id',
  ...SIDES.flatMap((side) => [...FIELDS, 'quantity'].map((key) => `${side}_${key}`)),
];

export class FinanceReportError extends Error {}

function bad(row: number, message: string): never {
  throw new FinanceReportError(`CSV Ozon, строка ${row}. ${message}`);
}

function amount(input: string, row: number) {
  const n = parseAmountKopecks(input);
  if (n === null || !/^[+-]?\d+(?:\.\d{1,2}0*)?$/.test(input.trim())) {
    bad(row, 'Ожидалась сумма с точностью до копейки.');
  }
  return n;
}

function sideOf(record: Record<string, string>, side: string, row: number): RealizationCommission {
  const quantity = parseIntId(record[`${side}_quantity`], 0);
  if (quantity === null || quantity > 2_147_483_647) bad(row, 'Некорректное количество.');
  const cents = {} as Record<MoneyField, number>;
  for (const f of FIELDS) cents[f] = amount(record[`${side}_${f}`], row);
  if (cents.price_per_instance * quantity !== cents.amount || cents.amount < 0) {
    bad(row, 'Цена покупателя и количество не дают сумму позиции.');
  }
  const value = cents.amount + cents.bonus + cents.bank_coinvestment + cents.stars +
    cents.compensation + cents.pick_up_point_coinvestment - cents.standard_fee - cents.commission;
  if (value !== cents.total || !Number.isSafeInteger(value)) {
    bad(row, 'Состав выплат и вознаграждения не сходится с итогом.');
  }
  return {
    quantity, price_per_instance: cents.price_per_instance / 100, amount: cents.amount / 100,
    bank_coinvestment: cents.bank_coinvestment / 100, bonus: cents.bonus / 100,
    commission: cents.commission / 100, compensation: cents.compensation / 100,
    pick_up_point_coinvestment: cents.pick_up_point_coinvestment / 100, stars: cents.stars / 100,
    standard_fee: cents.standard_fee / 100, total: cents.total / 100,
  };
}

export function parseRealizationCsv(text: string, kind: ReportKind): ReportLine[] {
  if (text.includes('\0')) throw new FinanceReportError('В файле Ozon есть недопустимые символы.');
  const result = Papa.parse<string[]>(text.replace(/^\uFEFF/, ''), {
    delimiter: ',', skipEmptyLines: true, preview: MAX_REPORT_ROWS + 2,
  });
  const [columns, ...records] = result.data;
  if (result.errors.length || !columns || !records.length || records.length > MAX_REPORT_ROWS) {
    throw new FinanceReportError('CSV Ozon пуст, повреждён или превышает лимит строк.');
  }
  const names = columns.map((n) => n.trim());
  if (new Set(names).size !== names.length || !required.every((f) => names.includes(f)) ||
      names.includes('posting_posting_number') !== (kind === 'posting') ||
      names.some((name) => /^(delivery|return)_commission_/.test(name) && !required.includes(name))) {
    throw new FinanceReportError('Изменились заголовки или тип отчёта Ozon.');
  }
  const seen = new Set<number>();
  const rows = records.map((values, i): ReportLine => {
    const row = i + 2;
    if (values.length !== columns.length) bad(row, 'Неверное число колонок.');
    const raw = Object.fromEntries(names.map((name, j) => [name, values[j]]));
    const no = parseIntId(raw.row_number, 1);
    if (no === null || no > records.length || seen.has(no)) bad(row, 'Повтор или пропуск номера строки.');
    seen.add(no);
    const sku = raw.item_sku.trim();
    const posting = raw.posting_posting_number?.trim();
    if (!/^[1-9]\d{0,29}$/.test(sku) || raw.item_offer_id.length > 200 ||
        (kind === 'posting' && (!posting || posting.length > 100)) ||
        !/^\d+(\.\d+)?$/.test(raw.commission_ratio) || !Number.isFinite(Number(raw.commission_ratio))) {
      bad(row, 'Некорректны SKU, отправление, артикул или ставка комиссии.');
    }
    const delivery = sideOf(raw, 'delivery_commission', row);
    const returned = sideOf(raw, 'return_commission', row);
    if (!delivery.quantity && !returned.quantity) bad(row, 'Пустая позиция.');
    return {
      rowNumber: no,
      item: { sku, offer_id: raw.item_offer_id, name: raw.item_name, barcode: raw.item_barcode, article: raw.item_article },
      commission_ratio: Number(raw.commission_ratio),
      seller_price_per_instance: amount(raw.seller_price_per_instance, row) / 100,
      delivery_commission: delivery, return_commission: returned,
      ...(posting ? { postingNumber: posting, postingCreatedDate: raw.posting_created_date } : {}),
    };
  });
  return rows.sort((a, b) => a.rowNumber - b.rowNumber);
}

export function emptyDocumentTotals() {
  return { units: 0, paid: 0, bonus: 0, partners: 0, fee: 0, net: 0 };
}
export type DocumentTotals = ReturnType<typeof emptyDocumentTotals>;

export function addCommission(out: DocumentTotals, c: RealizationCommission, sign = 1) {
  const cents = (n = 0) => sign * (parseAmountKopecks(n) ?? 0);
  out.units += sign * c.quantity;
  out.paid += cents(c.amount);
  out.bonus += cents(c.bonus);
  out.partners += cents(c.compensation) + cents(c.pick_up_point_coinvestment) + cents(c.stars) + cents(c.bank_coinvestment);
  out.fee -= cents(c.standard_fee) + cents(c.commission);
  out.net += cents(c.total);
  if (!Object.values(out).every(Number.isSafeInteger)) throw new FinanceReportError('Сумма отчёта вне допустимого диапазона.');
}

export function documentTotals(lines: ReportLine[]) {
  const result = { sales: emptyDocumentTotals(), returns: emptyDocumentTotals() };
  for (const line of lines) {
    if (line.delivery_commission) addCommission(result.sales, line.delivery_commission);
    if (line.return_commission) addCommission(result.returns, line.return_commission, -1);
  }
  return result;
}

/** Control each monetary column and quantity independently, not just their net. */
export function checkRealizationPair(summary: ReportLine[], posting: ReportLine[]) {
  const diff = new Map<string, number>();
  for (const [rows, sign] of [[summary, 1], [posting, -1]] as const) {
    for (const row of rows) {
      for (const side of SIDES) {
        const c = row[side];
        if (!c) continue;
        for (const name of ['quantity', ...FIELDS] as const) {
          if (name === 'price_per_instance') continue;
          const value = name === 'quantity' ? c.quantity : parseAmountKopecks(c[name]);
          if (value === null) throw new FinanceReportError('Нет суммы в документе Ozon.');
          const key = `${row.item.sku}:${side}:${name}`;
          const total = (diff.get(key) ?? 0) + sign * value;
          if (!Number.isSafeInteger(total)) throw new FinanceReportError('Переполнение при сверке.');
          diff.set(key, total);
        }
      }
    }
  }
  if (!summary.length || !posting.length || [...diff.values()].some((v) => v !== 0)) {
    throw new FinanceReportError('Сводный и позаказный отчёты расходятся по товарам. Предыдущая версия сохранена.');
  }
}
