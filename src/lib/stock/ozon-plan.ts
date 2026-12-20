// PURPOSE: Distinguish buyer sales, financial refunds and actual receipt by the seller before posting stock.
import { parseAmountKopecks, parseIntId } from '@/lib/marketplaces/ozon/accruals-map';
import { isDeliveryOnly, saleDirection, type SaleLine } from '@/lib/metrics/ozon-sales';
import { validParts, type Part } from './cost-plan';

export type Outbound = {
  day: string; qty: number; scheme: string; refunds: number; reversed: number; invalid?: boolean;
};
export type StockSaleLine = SaleLine & { scheme: string | null; accrual: string | null; seq: number };
export type Receipt = { type: string; status: string; qty: number; day: string };
export type SaleGroup = Outbound & { sku: string; posting: string; lastDay: string };

export function physicalKey(posting: string, sku: string) {
  return JSON.stringify([posting, sku]);
}

// Group by the immutable physical identity, not price or the revision-dependent financial operation ID.
// If delivery was reversed then re-billed, only its remaining positive quantity can leave stock once.
export function groupSales(lines: readonly StockSaleLine[], incompleteDays: ReadonlySet<string> = new Set()) {
  const byPosting = new Map<string, SaleGroup>();
  const events = new Map<string, SaleGroup>();
  const firstCorrection = new Map<SaleGroup, string>();
  let invalid = 0;
  for (const line of lines) {
    if (isDeliveryOnly(line)) continue;
    const { posting, sku, day, accrual } = line;
    const key = physicalKey(posting ?? '', sku ?? '');
    if (!sku || !posting || sku.length > 64 || posting.length > 100) { invalid++; continue; }
    const scheme = line.scheme?.toLowerCase() ?? '';
    const sale = byPosting.get(key) ?? {
      sku, posting, scheme, day, lastDay: day, qty: 0, refunds: 0, reversed: 0,
    } as SaleGroup;
    byPosting.set(key, sale);
    const event = JSON.stringify([accrual, sku]);
    const price = parseAmountKopecks(line.amount);
    const qty = parseIntId(line.quantity, 1);
    const dir = price == null ? null : saleDirection(line, price);
    const previous = events.get(event);
    if (previous) previous.invalid = true;
    if (line.commissionMissing || !accrual || !/^[1-9]\d*$/.test(accrual) || events.has(event) ||
        !dir || !qty || line.currency !== 'RUB' || sale.scheme !== scheme || !['fbs', 'fbo'].includes(scheme)) {
      sale.invalid = true;
      invalid++;
      continue;
    }
    events.set(event, sale);
    if (incompleteDays.has(day)) sale.invalid = true;
    if (dir !== 'sale' && (firstCorrection.get(sale) ?? '9999-12-31') > day) firstCorrection.set(sale, day);
    if (day > sale.lastDay) sale.lastDay = day;
    if (dir === 'return') sale.refunds += qty;
    if (dir === 'reversal') sale.reversed += qty;
    if (dir === 'sale') {
      // One physical posting cannot choose between distinct billable dates or recipes.
      if (sale.qty && day !== sale.day) sale.invalid = true;
      if (sale.qty === 0 || day < sale.day) sale.day = day;
      sale.qty += qty;
    }
  }
  for (const s of byPosting.values()) {
    if ((firstCorrection.get(s) ?? s.day) < s.day || s.reversed > s.qty || s.refunds > s.qty - s.reversed || s.qty > 100_000) s.invalid = true;
  }
  return { byPosting, invalid };
}

export function planSale(sale: Outbound, parts: readonly Part[], starts: ReadonlyMap<string, string>) {
  if (sale.scheme === 'fbo') return { status: 'external' } as const;
  const qty = sale.qty - sale.reversed;
  if (sale.invalid || sale.scheme !== 'fbs' || !Number.isSafeInteger(qty) || qty < 0 || qty > 100_000) {
    return { status: 'conflict' } as const;
  }
  if (!qty) return { status: 'cancelled' } as const;
  if (!validParts(parts)) return { status: 'no-link' } as const;
  if (parts.some((p) => !starts.has(p.itemId))) return { status: 'no-opening' } as const;
  if (parts.some((p) => starts.get(p.itemId)! > sale.day)) return { status: 'before-opening' } as const;
  return { status: 'ready', lines: parts.map((p) => ({ itemId: p.itemId, qty: p.qty * qty })) } as const;
}

export function matchReceipt(receipt: Receipt, sale: Outbound | undefined, returned: number) {
  if (receipt.status === 'ReturnedToOzon') return 'external';
  if (receipt.type === 'Cancellation') {
    if (sale?.qty || sale?.invalid || ['PotentiallyLost', 'Utilized'].includes(receipt.status)) return 'check-receipt';
    return 'cancelled';
  }
  if (sale?.scheme === 'fbo') return 'external';
  if (!sale?.qty || sale.invalid || sale.scheme !== 'fbs') return 'no-sale';
  if (receipt.status !== 'ReceivedBySeller') {
    return ['MovingToSeller', 'WaitingShipment', 'ArrivedAtReturnPlace', 'OnTheWay'].includes(receipt.status)
      ? 'in-transit' : 'check-receipt';
  }
  if (receipt.day < sale.day || !Number.isSafeInteger(receipt.qty) || receipt.qty < 1) return 'check-receipt';
  if (!['ClientReturn', 'FullReturn', 'PartialReturn'].includes(receipt.type)) return 'check-receipt';
  if (!sale.refunds) return 'no-refund';
  if (returned + receipt.qty > Math.min(sale.refunds, sale.qty - sale.reversed)) return 'excess';
  return 'ready';
}
