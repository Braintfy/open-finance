// PURPOSE: Проверить оплату покупателем, возвраты и границы магазинов без БД и сети.
import assert from 'node:assert/strict';
import {
  validSalesRequest,
  resolveOzonQueryPeriod,
} from '../src/lib/marketplaces/ozon/query-period';
import {
  averageBuyerPrice,
  collectSales,
  productKey,
  type SaleLine,
} from '../src/lib/metrics/ozon-sales';

function line(over: Partial<SaleLine> = {}): SaleLine {
  return {
    account: 'a',
    day: '2026-12-01',
    posting: '1',
    sku: '42',
    amount: '320.01',
    currency: 'RUB',
    quantity: '2',
    ...over,
  };
}

const sales = collectSales([
  line(),
  line({ sku: '43', quantity: 1, amount: 100 }),
  line({ account: 'b', quantity: 1, amount: '1.29' }),
  line({ day: '2026-12-02', quantity: '1', amount: '-160.01' }),
]);
const item = sales.byProduct.get(productKey('a', '42'))!;
assert.equal(item.units, 2);
assert.equal(item.gross, 32001); // price is already a line total
assert.equal(item.refunds, 16001);
assert.equal(item.returnedUnits, 1);
assert.equal(averageBuyerPrice(item), 160.01);
assert.equal(sales.total.gross, 42130);
assert.equal(sales.total.postings.size, 2);
assert.equal(sales.total.units, 4);
assert.equal(averageBuyerPrice(sales.total), 105.33);
assert.equal(sales.byProduct.size, 3);
assert.equal(sales.byDay.get('2026-12-01')!.refunds, 0);
const refund = sales.byDay.get('2026-12-02')!;
assert.equal(averageBuyerPrice(refund), null);
assert.equal(refund.refunds, 16001);
assert.equal(refund.postings.size, 0);
const invalid = collectSales([
  line({ amount: null }),
  line({ amount: '' }),
  line({ quantity: null }),
  line({ quantity: 0 }),
  line({ currency: 'KZT' }),
  line({ currency: null }),
  line({ sku: null }),
  line({ amount: 'NaN' }),
]);
assert.equal(invalid.rejected, 8);
assert.equal(invalid.total.units, 0);
assert.equal(invalid.total.gross, 0);
assert.equal(averageBuyerPrice(invalid.total), null);
assert.equal(averageBuyerPrice(collectSales([line({ amount: '0.00' })]).total), 0);
// Points covered the price. A signed seller amount determines direction only,
// never buyer cash. One return and one reversed shipment leave one unit sold.
const free = line({ amount: '0.00', sale: '100', saleCurrency: 'RUB', quantity: 1 });
const freeReturn = { ...free, sale: '-100', fee: '20', feeCurrency: 'RUB' };
const freeReversal = { ...freeReturn, delivery: '20', deliveryCurrency: 'RUB' };
const points = collectSales([free, free, freeReturn, freeReversal]);
assert.equal(points.rejected, 0);
assert.equal(points.total.units, 1);
assert.equal(points.total.returnedUnits, 1);
assert.equal(points.total.reversedUnits, 1);
assert.equal(points.total.gross, 0);
assert.equal(points.total.refunds, 0);
assert.equal(collectSales([free, freeReversal]).total.postings.size, 0);
assert.equal(collectSales([{ ...freeReturn, amount: '0.01' }]).total.gross, 1);
assert.equal(collectSales([{ ...free, amount: '-0.01' }]).total.refunds, 1);
for (const change of [
  { sale: 'bad' }, { saleCurrency: 'KZT' }, { deliveryCurrency: 'USD' }, { feeCurrency: null },
]) assert.equal(collectSales([{ ...freeReversal, ...change }]).rejected, 1);
const onlyFreight = line({
  commissionMissing: true, amount: null, currency: null, quantity: null, delivery: '0.00', deliveryCurrency: 'RUB',
});
assert.equal(collectSales([onlyFreight]).rejected, 0);
assert.equal(collectSales([onlyFreight]).byProduct.size, 0);
for (const change of [
  { delivery: null }, { delivery: '' }, { deliveryCurrency: null }, { deliveryCurrency: 'KZT' },
  { sku: null }, { sku: '0' }, { commissionMissing: false },
]) {
  const bad = collectSales([line(), { ...onlyFreight, ...change }]);
  assert.equal(bad.rejected, 1);
  assert.equal(bad.rejectedDays.has(onlyFreight.day), true);
}
// Two sales, one reversed with its freight. A normal same-day return stays separate.
const reversal = line({ amount: '-320.01', delivery: '15.04', deliveryCurrency: 'RUB', fee: '12' });
const corrected = collectSales([reversal, line(), line(), line({ amount: '-320.01' })]);
assert.equal(corrected.total.gross, 32001);
assert.equal(corrected.total.refunds, 32001);
assert.equal(corrected.total.reversedUnits, 2);
assert.equal(corrected.total.units, 2);
assert.equal(corrected.total.postings.size, 1);
assert.equal(collectSales([line(), reversal]).total.postings.size, 0);
const across = collectSales([line(), { ...reversal, day: '2026-12-02' }]);
assert.equal(across.byDay.get('2026-12-02')!.gross, -32001);
assert.equal(across.total.gross, 0);
assert.equal(across.total.refunds, 0);
assert.equal(collectSales([{ ...reversal, fee: -1 }]).total.refunds, 32001);
assert.equal(collectSales([{ ...reversal, deliveryCurrency: 'KZT' }]).rejected, 1);
assert.equal(collectSales([{ ...reversal, feeCurrency: 'KZT' }]).rejected, 1);
const period = resolveOzonQueryPeriod('custom', '2026-10-01', '2026-12-01');
assert.equal(validSalesRequest(period, null), true);
assert.equal(validSalesRequest(period, 'oops'), false);
assert.equal(validSalesRequest({ ...period, fromDate: '2026-02-30' }, null), false);
assert.equal(validSalesRequest({ ...period, fromDate: '2023-02-01' }, null), false);
console.log('OK · Buyer payments, refunds, units, rounding and store isolation');
