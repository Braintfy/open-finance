// PURPOSE: Проверить сверку CPO с расходом Ozon без БД и сети.
// pnpm tsx scripts/test-ozon-perf-expense.ts

import { deepStrictEqual, strictEqual } from 'node:assert';
import {
  expenseTypeResolver,
  resolveCpoDay,
  summarizePerformance,
  type PerfSpendRow,
} from '../src/lib/marketplaces/ozon/perf-expense';

const resolve = expenseTypeResolver([
  { campaignId: '01', advObjectType: 'ALL_SKU_PROMO' },
  { campaignId: '1', advObjectType: 'SEARCH_PROMO' },
  { campaignId: '2', advObjectType: 'SKU' },
  { campaignId: '3', advObjectType: 'SKU' },
  { campaignId: '4', advObjectType: 'SEARCH_PROMO' },
  { campaignId: '4', advObjectType: 'SKU' },
  { campaignId: '__store__:unknown:2026-04-01', advObjectType: 'SEARCH_PROMO' },
]);
const typeOf = (campaignId: string | null, advObjectType: string | null = null) =>
  resolve({ campaignId, advObjectType });
strictEqual(typeOf('01'), 'ALL_SKU_PROMO');
strictEqual(typeOf('1', '  '), 'SEARCH_PROMO');
strictEqual(typeOf('1', ' banner '), 'BANNER');
strictEqual(typeOf('4'), null);
strictEqual(typeOf('5'), null);
strictEqual(typeOf(null), null);
strictEqual(typeOf('__store__:unknown:2026-04-01'), null);

const first = '2026-04-01';
function row(
  source: PerfSpendRow['source'],
  kopecks: number,
  advObjectType: string | null = null,
  date = first,
  accountId = 'A',
  bonus = 0,
): PerfSpendRow {
  return {
    source, date, accountId, advObjectType, kopecks: String(kopecks),
    money: source === 'expense' ? String(kopecks - bonus) : 0,
    bonus,
  };
}

// 120 строк expense без типа. 30 дней, два CPO и два CPC за день.
const month: PerfSpendRow[] = [];
for (let i = 1; i <= 30; i++) {
  const date = `2026-04-${String(i).padStart(2, '0')}`;
  month.push(
    row('expense', 110, typeOf('01'), date, 'A', 10),
    row('expense', 30, typeOf('1'), date),
    row('expense', 20, typeOf('2'), date),
    row('expense', 14, typeOf('3'), date),
    row('cpc', 34, null, date),
    row('cpo', 110, null, date),
  );
}
const result = summarizePerformance(month);
strictEqual(result.expense, 174 * 30);
strictEqual(result.total, 174 * 30);
strictEqual(result.money, 164 * 30);
strictEqual(result.bonus, 10 * 30);
strictEqual(result.cpo, 140 * 30);
strictEqual(result.cpc, 34 * 30);
strictEqual(result.reconciliationGapPct, 0);
deepStrictEqual(result.byType, [['ALL_SKU_PROMO', 3300], ['SKU', 1020], ['SEARCH_PROMO', 900]]);
strictEqual(result.byDate.length, 30);
strictEqual(result.byDate.every(([, spent]) => spent === 174), true);

const all = { advObjectType: 'ALL_SKU_PROMO', kopecks: 15 };
const search = { advObjectType: 'SEARCH_PROMO', kopecks: 2 };
const missing = { advObjectType: null, kopecks: 30 };
deepStrictEqual(resolveCpoDay([all, search], 100), { source: 'expense', kopecks: 17 });
deepStrictEqual(resolveCpoDay([search]), { source: 'expense', kopecks: 2 });
deepStrictEqual(resolveCpoDay([all, missing], 28), { source: 'all_sku_report', kopecks: 28 });
deepStrictEqual(resolveCpoDay([], 0), { source: 'all_sku_report', kopecks: 0 });
strictEqual(resolveCpoDay([]), null);
strictEqual(resolveCpoDay([missing]), null);
strictEqual(resolveCpoDay([{ ...all, kopecks: 0 }], 15)?.kopecks, 0);
strictEqual(resolveCpoDay([{ ...missing, advObjectType: 'BANNER' }]), null);

// Ноль в A не должен заглушить B и другой день. И наоборот: отчёт из B не заменяет A.
const second = '2026-04-02';
const partial = summarizePerformance([
  row('expense', 0, 'ALL_SKU_PROMO'),
  row('cpo', 300),
  row('cpo', 50, null, first, 'B'),
  row('cpc', 5, null, first, 'B'),
  row('cpo', 20, null, second),
  row('cpc', 7, null, second),
]);
strictEqual(partial.hasExpense, true);
strictEqual(partial.expense, 0);
strictEqual(partial.cpo, 70);
strictEqual(partial.total, 82);
deepStrictEqual(partial.byDate, [[first, 55], [second, 27]]);
strictEqual(partial.reconciliationGapPct, null);
const noExpense = summarizePerformance([row('cpo', 70), row('cpc', 12)]);
strictEqual(noExpense.hasExpense, false);
strictEqual(noExpense.total, 82);
deepStrictEqual(summarizePerformance([]).byDate, []);
deepStrictEqual(summarizePerformance([row('cpo', 0)]).byDate, [[first, 0]]);

const otherTypes = summarizePerformance([
  row('expense', 140, 'SEARCH_PROMO'),
  row('expense', 60, 'VIDEO_BANNER'),
  row('cpo', 100),
  row('expense', 100, null, second),
  row('cpo', 70, null, second),
]);
strictEqual(otherTypes.total, 300);
strictEqual(otherTypes.cpo, 210);
strictEqual(otherTypes.reconciliationGapPct, 30);
console.log('Ozon Performance: all expense and CPO checks passed');
