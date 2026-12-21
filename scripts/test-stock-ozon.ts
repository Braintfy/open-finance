// PURPOSE: Verify effective stock costs, complete kits, financial returns and the physical Ozon handoff.
import assert from 'node:assert/strict';
import { datedCost, editorItems, effectiveParts, kitPrice, missingAfterDateChange, nextVersionDay, type Recipe } from '../src/lib/stock/cost-plan';
import { costMonths, costWindow, reportCostQuery, warehouseCostsHref } from '../src/lib/stock/cost-window';
import { fetchOzonReceipts, receiptWindows } from '../src/lib/stock/receipt-plan';
import { assessOzonCase, fullyPurchased, type OzonCaseProof } from '../src/lib/stock/ozon-case-plan';
import { groupSales, matchReceipt, planSale, type Outbound, type StockSaleLine } from '../src/lib/stock/ozon-plan';

const today = '2026-12-20';
assert.deepEqual(costWindow(today, {}), { month: null, historical: false, fromDate: '2026-11-20', through: '2026-12-19' });
assert.deepEqual(costWindow(today, { month: '2026-11' }),
  { month: '2026-11', historical: true, fromDate: '2026-11-01', through: '2026-11-30' });
assert.equal(costWindow(today, { month: '2026-12' }).through, today);
assert.equal(costWindow(today, { month: '2024-02' }).through, '2024-02-29');
assert.equal(costMonths(today).length, 49);
assert.equal(costMonths(today).at(-1), '2022-12');
for (const invalid of [{ month: '' }, { month: '2022-11' }, { month: '2027-01' }, { month: '2026-14' },
  { from: today }, { through: today }, { from: today, through: '2026-12-21' }, { from: today, through: '2026-12-01' },
  { from: '2024-01-01', through: today }, { month: '2026-12', from: today, through: today }]) {
  assert.throws(() => costWindow(today, invalid), { code: 'bad_request' });
}
const previous = reportCostQuery({ fromDate: '2026-11-01', toDateExclusive: '2026-12-01' }, 'shop', today);
assert.equal(warehouseCostsHref(previous, 'missing'), '/app/warehouse?tab=costs&month=2026-11&accountId=shop&focus=missing');
const custom = reportCostQuery({ fromDate: '2026-11-29', toDateExclusive: '2026-12-12' }, 'shop', today);
assert.equal(costWindow(today, custom).through, '2026-12-11');
assert.equal(warehouseCostsHref(custom, undefined, 'a&b'), '/app/warehouse?tab=costs&from=2026-11-29&through=2026-12-11&accountId=shop&sku=a%26b');

const newItem = { id: 'box', rev: '1' };
assert.equal(editorItems([], [], newItem).get('box'), newItem);
assert.equal(editorItems([{ id: 'box', rev: '0' }], [newItem]).get('box'), newItem);
const rows: Recipe[] = [
  { day: '2026-11-01', parts: [{ itemId: 'A', qty: 2 }, { itemId: 'B', qty: 1 }] },
  { day: '2026-11-15', parts: [{ itemId: 'B', qty: 1 }] },
];
const parts = effectiveParts(rows, '2026-11-12', { itemId: 'kit', qty: 1 });
const fallback = { itemId: 'kit', qty: 1 };
assert.equal(nextVersionDay(rows, '2026-11-01'), '2026-11-15');
assert.equal(nextVersionDay(rows, '2026-11-15'), null);
assert.deepEqual(missingAfterDateChange(rows, '2026-11-15', fallback, ['A', 'B'], false), ['A']);
assert.deepEqual(missingAfterDateChange(rows, '2026-11-15', fallback, ['A'], true), []);
assert.deepEqual(missingAfterDateChange(rows, '2026-11-12', fallback, ['B'], false), []);
const prices = new Map([['A', 10010], ['B', 4999]]);
assert.equal(kitPrice(parts, prices), 25019);
assert.equal(kitPrice(effectiveParts(rows, '2026-11-15', { itemId: 'kit', qty: 1 }), prices), 4999);
assert.equal(kitPrice(parts, new Map([['A', 10010]])), null);
assert.equal(kitPrice(parts, new Map([['A', 0], ['B', 4999]])), 4999);
assert.equal(datedCost([{ day: '2026-11-03', kopecks: 2200 }], '2026-11-01'), undefined);
const sale: Outbound = { day: '2026-11-12', qty: 3, scheme: 'fbs', refunds: 1, reversed: 0 };
const ready = new Map([['A', '2026-10-01'], ['B', '2026-11-12']]);
assert.deepEqual(planSale(sale, parts, ready), { status: 'ready', lines: [
  { itemId: 'A', qty: 6 }, { itemId: 'B', qty: 3 },
] });
assert.equal(planSale(sale, parts, new Map([['A','2026-11-02']])).status, 'no-opening');
assert.equal(planSale({ ...sale, day: '2026-11-11' }, parts, ready).status, 'before-opening');
assert.equal(planSale({ ...sale, scheme: 'fbo' }, parts, ready).status, 'external');
const received = { type: 'ClientReturn', status: 'ReceivedBySeller', qty: 1, day: '2026-11-19' };
assert.equal(matchReceipt(received, sale, 0), 'ready');
assert.equal(matchReceipt({ ...received, status: 'MovingToSeller' }, sale, 0), 'in-transit');
assert.equal(matchReceipt({ ...received, status: 'ReturnedToOzon' }, sale, 0), 'external');
assert.equal(matchReceipt({ ...received, type: 'Cancellation' }, undefined, 0), 'cancelled');
assert.equal(matchReceipt({ ...received, type: 'PartialReturn' }, { ...sale, refunds: 0 }, 0), 'no-refund');
assert.equal(matchReceipt(received, sale, 1), 'excess');
assert.equal(matchReceipt({ ...received, type: 'Cancellation' }, sale, 0), 'check-receipt');
assert.equal(matchReceipt({ ...received, type: 'Cancellation', status: 'PotentiallyLost' }, undefined, 0), 'check-receipt');
assert.equal(matchReceipt({ ...received, day: '2026-11-10' }, sale, 0), 'check-receipt');
const event: StockSaleLine = {
  account: 'shop', sku: '110', scheme: 'Fbs', posting: 'shipment', quantity: 1, amount: '19.50', currency: 'RUB',
  day: '2026-11-12', seq: 1, accrual: '1',
};
const undo = {
  ...event, amount: '-19.50', accrual: '2', day: '2026-11-13',
  delivery: '1', deliveryCurrency: 'RUB', fee: '3', feeCurrency: 'RUB',
};
const group = (lines: StockSaleLine[], bad?: string) =>
  [...groupSales(lines, bad ? new Set([bad]) : undefined).byPosting.values()][0];
assert.equal(planSale(group([event, undo]), parts, ready).status, 'cancelled');
assert.equal(planSale(group([event, undo, { ...event, accrual: '3', day: '2026-11-16' }]), parts, ready).status, 'conflict');
assert.equal(group([event, { ...undo, delivery: undefined }], undo.day).invalid, true);
assert.equal(group([event, { ...event }]).invalid, true);
assert.equal(group([event, { ...event, accrual: '3' }]).qty, 2);
assert.equal(group([event, { ...undo, day: '2026-11-11' }]).invalid, true);

// A 3-unit order with one financial sale and two physical non-buyouts did not return a sold unit.
const first = {
  posting: 'box', sku: '111', returnId: '1', day: '2026-11-18', qty: 1,
  type: 'PartialReturn', status: 'ReceivedBySeller',
};
const second = { ...first, returnId: '2' };
const order = {
  day: '2026-10-30', scheme: 'fbs', status: 'delivering', rawPosting: 'box', products: [{ sku: 111, quantity: 3 }],
};
const evidence: OzonCaseProof = {
  today, receiptsFrom: '2026-10-01', accrualsFrom: '2026-10-01', fresh: true, conflict: false,
  order, sale: { ...sale, qty: 1, refunds: 0 }, receipts: [first, second], postings: [],
};
const result = assessOzonCase(first, evidence);
assert.equal(result.reason, 'non-buyout');
const backfill = { ...evidence, sale: { ...evidence.sale!, refunds: 1 }, receipts: [first] };
assert.equal(fullyPurchased(first, backfill), false);
assert.equal(fullyPurchased(first, { ...backfill, order: undefined }), false);
assert.equal(fullyPurchased(first, { ...backfill, sale: { ...backfill.sale, qty: 3 } }), true);
assert.deepEqual([result.ordered, result.sold, result.received], [3, 1, 2]);
assert.equal(assessOzonCase(second, evidence).reason, 'non-buyout');
for (const change of [
  { fresh: false }, { conflict: true }, { receiptsFrom: '2026-11-01' }, { accrualsFrom: '2026-11-01' },
  { order: undefined }, { order: { ...order, scheme: 'fbo' } }, { order: { ...order, rawPosting: 'other' } },
  { order: { ...order, products: [{ sku: 111, quantity: '3.0' }] } },
  { order: { ...order, products: [...order.products, ...order.products] } },
  { sale: undefined }, { sale: { ...evidence.sale!, invalid: true } }, { sale: { ...evidence.sale!, refunds: 1 } },
  { sale: { ...evidence.sale!, reversed: 1 } }, { sale: { ...evidence.sale!, day: '2026-11-19' } },
  { postings: [{ qty: 2, day: sale.day, returnId: '' }] },
  { postings: [{ qty: 1, day: first.day, returnId: '7' }] },
  { receipts: [first] }, { receipts: [first, first] }, { receipts: [first, { ...second, status: 'WaitingShipment' }] },
  { receipts: [first, { ...second, sku: '222' }] }, { receipts: [first, { ...second, type: 'ClientReturn' }] },
]) assert.notEqual(assessOzonCase(first, { ...evidence, ...change }).reason, 'non-buyout');
const cancellation = { ...first, type: 'Cancellation', status: 'Utilized' };
const noSale = { ...evidence, sale: undefined, order: undefined, receipts: [cancellation] };
assert.equal(assessOzonCase(cancellation, noSale).reason, 'utilized');
assert.equal(assessOzonCase(cancellation, noSale).sold, null);
assert.equal(assessOzonCase(cancellation, { ...noSale, stocked: true }).reason, 'loss');
assert.equal(assessOzonCase(cancellation, {
  ...noSale, order: { ...order, products: [{ sku: 111, quantity: 1 }] },
  receipts: [cancellation, { ...cancellation, returnId: '22' }],
}).reason, 'check');
for (const change of [
  { fresh: false }, { sale: evidence.sale }, { receipts: [cancellation, second] },
  { postings: [{ qty: 1, day: sale.day, returnId: '' }] }, { conflict: true },
]) assert.notEqual(assessOzonCase(cancellation, { ...noSale, ...change }).reason, 'utilized');
const lost = { ...cancellation, status: 'PotentiallyLost' };
assert.equal(assessOzonCase(lost, { ...noSale, receipts: [lost] }).reason, 'lost');
const waiting = { ...second, type: 'FullReturn', status: 'WaitingShipment' };
const missingUnit = assessOzonCase(waiting, {
  ...noSale, order: { ...order, products: [{ sku: '111', quantity: '2' }] }, receipts: [first, waiting],
});
assert.equal(missingUnit.reason, 'waiting');
assert.deepEqual([missingUnit.ordered, missingUnit.sold, missingUnit.received, missingUnit.firstReceivedDay], [2, 0, 1, first.day]);

async function receipts() {
  const range = { from: '2026-11-01', through: '2026-11-28' };
  assert.deepEqual(receiptWindows({ ...range, through: '2026-11-29' }), [
    range, { from: '2026-11-29', through: '2026-11-29' },
  ]);
  assert.throws(() => receiptWindows({ from: '2026-01-01', through: '2028-01-01' }));
  const raw = {
    id: 31, schema: 'Fbs', type: 'ClientReturn', posting_number: 'shipment',
    product: { qty: 99, sku: '110', quantity: '1' },
    visual: { status: { sys_name: 'ReceivedBySeller' }, change_moment: '2026-10-31T21:00:00Z' },
  };
  let calls = 0;
  const page = (rows: unknown[], more = false) => ({ has_next: more, returns: rows });
  const loaded = await fetchOzonReceipts(range, async (b) => {
    assert.equal(b.limit, 500);
    assert.deepEqual(b.filter.visual_status_change_moment, {
      time_from: '2026-10-31T21:00:00.000Z', time_to: '2026-11-28T20:59:59.999Z',
    });
    assert.equal(b.last_id, calls++ === 0 ? 0 : 40);
    return b.last_id ? page([raw]) : page([raw, { schema: 'Fbo', id: 40 }], true);
  });
  assert.equal(calls, 2);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].qty, 1);
  for (const invalid of [
    page([], true), page([raw], true), page([{ ...raw, schema: 'Unknown' }]), {},
    page([raw, { ...raw, type: 'Cancellation' }]), page([raw, { ...raw, posting_number: 'mismatch' }]),
    page([{ ...raw, product: { sku: '110', quantity: 0 } }]),
    page([{ ...raw, visual: { ...raw.visual, change_moment: '2026-11-28T21:00:00Z' } }]),
    page([raw, { ...raw, visual: { ...raw.visual, status: { sys_name: 'MovingToSeller' } } }]),
  ]) await assert.rejects(fetchOzonReceipts(range, async () => invalid));
}

receipts().then(() => console.log('OK: Ozon sales, receipts, corrections and pagination')).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
