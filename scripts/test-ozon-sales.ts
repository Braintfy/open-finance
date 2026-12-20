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
const period = resolveOzonQueryPeriod('custom', '2026-10-01', '2026-12-01');
assert.equal(validSalesRequest(period, null), true);
assert.equal(validSalesRequest(period, 'oops'), false);
assert.equal(validSalesRequest({ ...period, fromDate: '2026-02-30' }, null), false);
assert.equal(validSalesRequest({ ...period, fromDate: '2023-02-01' }, null), false);
console.log('OK · Buyer payments, refunds, units, rounding and store isolation');
