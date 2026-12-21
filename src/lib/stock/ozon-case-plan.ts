// PURPOSE: Explain disputed FBS returns without turning order quantities or status labels into stock movements.
import { isIsoDate } from '@/lib/metrics/period';
import type { Outbound, Receipt } from './ozon-plan';

export type CaseReceipt = Receipt & { posting: string; sku: string; returnId: string };
export type CaseOrder = {
  scheme: string; status: string; day: string | null; rawPosting: string | null; products: unknown;
};
export type OzonCaseProof = {
  today: string; receiptsFrom: string | null; accrualsFrom: string | null;
  fresh: boolean; conflict: boolean; stocked?: boolean;
  order?: CaseOrder; sale?: Outbound;
  receipts: readonly CaseReceipt[];
  postings: readonly { day: string; qty: number; returnId: string }[];
};
export type OzonCaseReason = 'non-buyout' | 'utilized' | 'lost' | 'waiting' | 'check' | 'incomplete' |
  'closed' | 'posted' | 'pending' | 'loss';
export type OzonCaseSnapshot = {
  reason: OzonCaseReason; day: string; status: string;
  ordered: number | null; sold: number | null; received: number | null;
  orderDay: string | null; saleDay: string | null; firstReceivedDay: string | null;
  // Never use a later financial refund as permission to restock an already identified non-buyout.
  wasNonBuyout: boolean;
};

export function automaticallyExplained(reason: OzonCaseReason) {
  return reason === 'non-buyout' || reason === 'utilized' || reason === 'closed';
}

function positive(value: unknown) {
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Use the original raw FBS order. Repeated SKU rows, substituted postings and malformed counts are ambiguous. */
function originalQuantity(order: CaseOrder | undefined, receipt: CaseReceipt) {
  if (!order || order.scheme !== 'fbs' || order.rawPosting !== receipt.posting || !isIsoDate(order.day) ||
      order.day > receipt.day || !Array.isArray(order.products)) return null;
  const quantities = new Map<string, number>();
  for (const product of order.products) {
    const sku = positive(product?.sku);
    const qty = positive(product?.quantity);
    if (!sku || !qty || qty > 100_000 || quantities.has(String(sku))) return null;
    quantities.set(String(sku), qty);
  }
  return quantities.get(receipt.sku) ?? null;
}

// A later financial refund can concern a different unit than the one refused on delivery.
// First-run imports must be as conservative as replays with a recorded non-buyout.
export function fullyPurchased(row: CaseReceipt, proof: OzonCaseProof) {
  const { sale, order, receiptsFrom, accrualsFrom } = proof;
  const ordered = originalQuantity(order, row);
  return !!(ordered && order?.day && ['delivering', 'delivered'].includes(order.status) &&
    receiptsFrom && receiptsFrom <= order.day && accrualsFrom && accrualsFrom <= order.day &&
    proof.fresh && !proof.conflict && sale && !sale.invalid && sale.scheme === 'fbs' &&
    sale.day >= order.day && sale.day <= row.day && sale.qty === ordered && !sale.reversed &&
    proof.receipts.every(r => r.day >= sale.day && r.day <= proof.today && !r.status.startsWith('Unverified') &&
      r.type !== 'Cancellation') && proof.receipts.reduce((n, r) => n + r.qty, 0) <= ordered);
}

export function assessOzonCase(row: CaseReceipt, proof: OzonCaseProof, prior?: OzonCaseSnapshot): OzonCaseSnapshot {
  const { order, sale, postings, receipts, receiptsFrom, accrualsFrom, today } = proof;
  const ordered = originalQuantity(order, row);
  const orderDay = ordered ? order!.day : null;
  const receivedRows = receipts.filter((r) => r.status === 'ReceivedBySeller');
  const received = receivedRows.reduce((n, r) => n + r.qty, 0);
  const complete = !!accrualsFrom && accrualsFrom <= (orderDay ?? row.day) && !proof.conflict;
  const valid = receipts.every((r) => r.posting === row.posting && r.sku === row.sku &&
    isIsoDate(r.day) && r.day <= today && positive(r.qty) && r.qty <= 100_000) &&
    new Set(receipts.map((r) => r.returnId)).size === receipts.length &&
    receipts.some((r) => r.returnId === row.returnId && r.qty === row.qty && r.day === row.day &&
      r.type === row.type && r.status === row.status);
  const verified = proof.fresh && valid && !!receiptsFrom && receiptsFrom <= row.day &&
    receipts.every((r) => !r.status.startsWith('Unverified'));
  const sold = complete && !sale?.invalid ? (sale ? sale.qty - sale.reversed : ordered ? 0 : null) : null;
  const snapshot = (reason: OzonCaseReason): OzonCaseSnapshot => ({
    day: row.day, status: row.status, reason, ordered, orderDay, sold,
    saleDay: sale?.qty ? sale.day : null, received: verified ? received : null,
    firstReceivedDay: verified ? receivedRows.map((r) => r.day).sort()[0] ?? null : null,
    wasNonBuyout: !!prior?.wasNonBuyout || reason === 'non-buyout',
  });
  if (!verified) return snapshot('incomplete');
  if (row.type === 'Cancellation' && row.status === 'PotentiallyLost') return snapshot('lost');
  if (row.type === 'FullReturn' && row.status === 'WaitingShipment') return snapshot('waiting');
  if (!complete) return snapshot('incomplete');
  if (order && !ordered) return snapshot('check');
  if (ordered && receipts.reduce((n, r) => n + r.qty, 0) > ordered) return snapshot('check');
  if (row.type === 'Cancellation' && row.status === 'Utilized') {
    return snapshot(!sale && !postings.length && !received &&
      receipts.every((r) => r.type === 'Cancellation' && r.status === 'Utilized') ? (proof.stocked ? 'loss' : 'utilized') : 'check');
  }
  if (row.type === 'PartialReturn' && row.status === 'ReceivedBySeller') {
    if (!order || !ordered || !orderDay || !receiptsFrom || receiptsFrom > orderDay) return snapshot('incomplete');
    if (!['delivering', 'delivered'].includes(order.status) || !sale || sale.invalid || sale.scheme !== 'fbs' ||
        !positive(sale.qty) || sale.refunds !== 0 || sale.reversed !== 0 || sale.day < orderDay ||
        postings.length > 1 || postings.some((p) => p.returnId || p.qty !== sale.qty || p.day !== sale.day) ||
        receipts.some((r) => r.type !== 'PartialReturn' || r.status !== 'ReceivedBySeller' || r.day < sale.day) ||
        ordered !== sale.qty + received) return snapshot('check');
    return snapshot('non-buyout');
  }
  if (prior && !postings.length && !sale && (row.status === 'ReturnedToOzon' ||
      (row.type === 'Cancellation' && row.status === 'ReceivedBySeller'))) return snapshot('closed');
  return snapshot('check');
}
