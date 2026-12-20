// PURPOSE: Offline regression tests for the three Ozon Performance blocks.
import { strict as assert } from 'node:assert';
import {
  adFields, adValues, campaignReport, parseAdRequest, rankedSummary, skuLabel, tableMetrics,
  type CampaignDay, type CampaignInfo, type RankedRow,
} from '../src/lib/marketplaces/ozon/ads-analytics';
import { resolveOzonQueryPeriod } from '../src/lib/marketplaces/ozon/query-period';
import { formulaSheet } from '../src/lib/blocks/import-export/adapters/sheet';

const accountId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const other = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const period = resolveOzonQueryPeriod('custom', '2026-11-01', '2026-11-03');
const params = new URLSearchParams({accountId, fromDate: period.fromDate, toDateExclusive: period.toDateExclusive});
const parse = (query: string) => parseAdRequest('top-ads', new URLSearchParams(query));
assert.deepEqual(parse(String(params))?.period, period);
assert.equal(parse(String(params) + '&limit=15')?.limit, 15);
for (const limit of ['-3', '0', '1.01', 'NaN', 'Infinity', '501']) assert.equal(parse(String(params) + '&limit=' + limit), null);
assert.equal(parse(String(params).replace(accountId, 'bad')), null);
assert.equal(parse(String(params).replace('2026-11-01', '2026-02-31')), null);
assert.equal(parse(String(params).replace('2026-11-01', '2026-11-04')), null);
assert.equal(parse(String(params).replace('2026-11-01', '2024-11-04')), null);
assert.equal(parse(String(params) + '&to=2026-12-10'), null);
assert.equal(parse(String(params) + '&accountId=' + other), null);
assert.equal(parse('from=2026-02-31T00:00:00Z&to=2026-03-10T00:00:00Z'), null);
assert.equal(parse('from=2026-02-11T00:00:00&to=2026-03-10T00:00:00'), null);
assert.equal(parseAdRequest('campaigns', new URLSearchParams()), null);
assert.equal(parseAdRequest('search-phrases', params)?.limit, 100);
assert.deepEqual(parse('accountId=' + accountId + '&from=2026-11-01T00:00:00Z&to=2026-11-04T00:00:00Z')?.period, period);

const common = { accountId, date: '2026-11-01', campaignId: '001' };
const sku: CampaignDay = {
  ...common, source: 'sku', expense: '105', orders: 3, ordered: '2100', views: 100, clicks: 5, carts: 2,
};
const expense: CampaignDay = { ...common, source: 'expense', money: 98, bonus: 2, expense: '100' };
const cpo: CampaignDay = { ...common, campaignId: null, source: 'cpo', expense: 700 };
const info: CampaignInfo = {
  accountId, campaignId: '001', title: 'First', state: 'CAMPAIGN_STATE_RUNNING', advObjectType: 'SKU',
  paymentType: null, dailyBudgetKopecks: 0, budgetKopecks: null, startDate: null, endDate: null,
};
const daily: CampaignDay[] = [
  sku, expense, cpo,
  { ...expense, campaignId: '123', money: 400, bonus: 50, expense: 450 },
  { ...expense, date: '2026-11-02', money: 0, bonus: 0, expense: 0 },
  { ...cpo, date: '2026-11-02' },
  { ...sku, date: '2026-11-03', expense: 55, views: 20, clicks: 7, orders: 1, ordered: 1100 },
  { ...cpo, date: '2026-11-03', expense: 20 },
  { ...sku, accountId: other, expense: 9, ordered: 0, orders: 0 },
];
const { rows, summary } = campaignReport(period, daily, [info, { ...info, accountId: other, title: 'Second', state: null }]);
assert.equal(rows.length, 4);
const first = rows.find((r) => r.accountId === accountId && r.campaignId === '001')!;
assert.equal(first.title, 'First');
assert.equal(first.expenseKopecks, 155);
assert.equal(first.ordersKopecks, 3200);
assert.equal(first.drrPct, 5); // SKU spend 105 + 55 over attributed orders 2100 + 1100.
assert.equal(first.ctrPct, 10);
assert.equal(first.cpcKopecks, 13);
assert.equal(first.cpoKopecks, 40);
assert.equal(first.dailyBudgetKopecks, 0);
assert.equal(rows.find((r) => r.accountId === other)?.title, 'Second');
assert.equal(rows.find((r) => r.campaignId === '123')?.orders, null);
assert.equal(rows.find((r) => r.campaignId === null)?.expenseKopecks, 20);
assert.equal(summary.expenseKopecks, 634); // 100 + 450 + 0 + (55 + 20) + 9
assert.equal(summary.count, 3);
assert.equal(summary.activeCount, 1);
assert.equal(summary.days, 3);
assert.equal(summary.source, 'mixed');
assert.equal(summary.moneyKopecks, null);
assert.equal(summary.bonusKopecks, null);
assert.equal(summary.ordersKopecks, 3200);
assert.equal(summary.attributionExpenseKopecks, 169);
const primary = campaignReport(period, [sku, expense, cpo], [info]).summary;
assert.equal(primary.source, 'expense');
assert.equal(primary.moneyKopecks, 98);
assert.equal(primary.bonusKopecks, 2);
const none = campaignReport(period, [], [info]).summary;
assert.equal(none.expenseKopecks, null);
assert.equal(none.orders, null);
assert.equal(none.drrPct, null);
assert.equal(none.count, null);
const zero = campaignReport(period, [{ ...expense, money: 0, bonus: 0, expense: 0 }], [info]).summary;
assert.equal(zero.expenseKopecks, 0);
assert.equal(zero.orders, null);
assert.equal(zero.drrPct, null);
assert.equal(campaignReport(period, [{ ...expense, campaignId: '__store__:x' }], [info]).rows[0].campaignId, null);

// Same synthetic shop, three Moscow days. Cabinet spend and SKU attribution are independent.
const dates = ['2026-11-01', '2026-11-02', '2026-11-03'];
const billed = dates.map((date) => ({ ...expense, date }));
const stats = dates.map((date) => ({ ...sku, date }));
const chargeOnly = campaignReport(period, [...billed, sku], [info]);
const charges = adValues('campaigns', chargeOnly.summary);
assert.equal(charges.value, 300);
assert.equal(charges.totalOrdersRub, null);
assert.equal(charges.totalOrders, null);
assert.equal(charges.avgDrrPct, null);
assert.equal(chargeOnly.summary.drrPct, null);
assert.equal(chargeOnly.rows[0].drrPct, null);
assert.equal(chargeOnly.summary.coverage?.expenseDays, 3);
assert.equal(chargeOnly.summary.coverage?.attributionDays, 1);
assert.equal(chargeOnly.rows[0].attributionComplete, false);
assert.equal(chargeOnly.rows[0].expenseComplete, true);
const noBill = campaignReport(period, [...stats, expense], [info]);
const attributed = adValues('campaigns', noBill.summary);
assert.equal(attributed.totalExpenseRub, null);
assert.equal(attributed.value, null);
assert.equal(attributed.totalOrdersRub, 6300);
assert.equal(attributed.totalOrders, 9);
assert.equal(attributed.avgDrrPct, 5);
assert.equal(noBill.rows[0].expenseComplete, false);
assert.equal(noBill.rows[0].attributionComplete, true);
assert.equal(adValues('campaigns', primary).value, null);
assert.equal(adValues('campaigns', primary).avgDrrPct, null);
const day = resolveOzonQueryPeriod('custom', dates[0], dates[0]);
const confirmed = campaignReport(day, [expense, sku, cpo], [info]);
assert.equal(adValues('campaigns', confirmed.summary).totalExpenseRub, 100);
assert.equal(adValues('campaigns', confirmed.summary).avgDrrPct, 5); // A campaign correction is not a SKU charge.
const noSpend = campaignReport(day, [{ ...expense, expense: 0, money: 0, bonus: 0 }], [info]);
assert.equal(adValues('campaigns', noSpend.summary).value, 0);
assert.equal(adValues('campaigns', noSpend.summary).totalOrdersRub, null);
const mixed = campaignReport(day, [{ ...expense, mixed: true }, sku], [info]);
assert.equal(mixed.summary.coverage?.mixedDays, 1);
assert.equal(adValues('campaigns', mixed.summary).value, null);
assert.equal(adValues('campaigns', mixed.summary).totalOrdersRub, 2100);
const legacy = campaignReport(day, [{ ...expense, campaignId: '__store__:SKU:' + dates[0] }, { ...sku, campaignId: null }], []);
assert.equal(adValues('campaigns', legacy.summary).value, 100);
assert.equal(adValues('campaigns', legacy.summary).avgDrrPct, 5);
// A second paid SKU campaign cannot borrow its first day's report from a neighbour.
const second = { ...info, campaignId: '002' };
const gap = campaignReport(period, [...billed, ...stats,
  ...billed.map((r) => ({ ...r, campaignId: '002' })), { ...stats[1], campaignId: '002' },
], [info, second]);
assert.equal(gap.summary.coverage?.attributionDays, 1);
assert.equal(adValues('campaigns', gap.summary).totalExpenseRub, 600);
assert.equal(adValues('campaigns', gap.summary).totalOrdersRub, null);
assert.equal(gap.rows.find((r) => r.campaignId === '001')?.drrPct, 5);
assert.equal(gap.rows.find((r) => r.campaignId === '002')?.drrPct, null);
const typed = campaignReport(day, [sku, expense, { ...expense, campaignId: '002', advObjectType: 'SEARCH_PROMO' }], [info, second]);
assert.equal(adValues('campaigns', typed.summary).avgDrrPct, 5); // No SKU report required for CPO.
const stores = campaignReport(period, [...stats, ...billed, { ...sku, accountId: other }], [info, { ...info, accountId: other }]);
assert.equal(adValues('campaigns', stores.summary).value, null);
assert.equal(adValues('campaigns', stores.summary).totalOrdersRub, null);
const absentShop = campaignReport(period, [...stats, ...billed], [info], 2);
assert.equal(adValues('campaigns', absentShop.summary).value, null);
assert.equal(adValues('campaigns', absentShop.summary).totalOrdersRub, null);
const sparse = campaignReport(period, [...stats, { ...sku, campaignId: '002' }], [info, second]);
assert.equal(sparse.summary.coverage?.attributionDays, 1); // No cabinet evidence for the gaps of campaign 002.
assert.equal(adValues('campaigns', sparse.summary).avgDrrPct, null);
assert.equal(sparse.rows.find((r) => r.campaignId === '001')?.drrPct, 5);
const paidButMissing = campaignReport(day, [expense, sku, { ...sku, campaignId: '002' }], [info, second]);
assert.equal(adValues('campaigns', paidButMissing.summary).value, null);
assert.equal(adValues('campaigns', paidButMissing.summary).totalOrdersRub, 4200);
const sameIds = campaignReport(day, [expense, sku, { ...expense, accountId: other }], [info, { ...info, accountId: other }]);
assert.equal(adValues('campaigns', sameIds.summary).totalExpenseRub, 200);
assert.equal(adValues('campaigns', sameIds.summary).totalOrdersRub, null);
assert.equal(sameIds.rows.find((r) => r.accountId === accountId)?.drrPct, 5);
assert.equal(sameIds.rows.find((r) => r.accountId === other)?.drrPct, null);
const beforeMerge = campaignReport(day, [expense, { ...expense, campaignId: '__store__:SKU:' + dates[0] }, sku], [info]);
assert.equal(beforeMerge.summary.expenseKopecks, 100);
assert.equal(adValues('campaigns', beforeMerge.summary).value, null);
// XLSX must keep the gap, even for a formula that subtracts two money fields.
const exported = formulaSheet([['=@campaigns.totalExpenseRub', '=@campaigns.totalOrdersRub', '=B1-A1']], {
  'campaigns.totalExpenseRub': charges.totalExpenseRub, 'campaigns.totalOrdersRub': charges.totalOrdersRub,
});
assert.equal(exported.A1.v, 300);
assert.equal(exported.B1.t, 'e');
assert.equal(exported.C1.t, 'e');

const row: RankedRow = {
  accountId, item: '42', expense: '1201', orders: '2', ordered: '5000', views: '100', clicks: 1,
  days: 3, through: '2026-11-03', rowCount: '12', allViews: '125', allClicks: '10',
  allOrders: '5', allOrdered: '14010', allExpense: '1401',
};
const all = rankedSummary('top-ads', row);
const longer = resolveOzonQueryPeriod('custom', '2026-11-01', '2026-11-04');
assert.equal(adValues('top-ads', all, period).value, 1401);
assert.ok(Object.values(adValues('top-ads', all, longer)).every((value) => value === null));
assert.ok(Object.values(adValues('search-phrases', rankedSummary('search-phrases', row), longer)).every((value) => value === null));
assert.equal(adValues('campaigns', confirmed.summary, longer).value, null);
assert.equal(all.count, 12);
assert.equal(all.expenseKopecks, 1401);
assert.equal(all.ctrPct, 8);
assert.equal(all.drrPct, 10);
assert.equal(tableMetrics(row).expenseKopecks, 1201);
assert.equal(tableMetrics({ ...row, orders: 0, ordered: 0, views: 0, clicks: 0 }).drrPct, null);
assert.equal(tableMetrics({ ...row, expense: 0 }).drrPct, 0);
assert.equal(tableMetrics({ ...row, orders: 0 }).cpoKopecks, null);
assert.equal(tableMetrics({ ...row, views: 0 }).ctrPct, null);
assert.equal(rankedSummary('search-phrases', undefined).count, null);
assert.equal(adValues('search-phrases', rankedSummary('search-phrases', row)).phrasesCount, 12);
assert.equal(adValues('top-ads', all).rowCount, 12);
assert.equal(adValues('top-ads', all).totalOrdersRub, 14010);
const phrases = rankedSummary('search-phrases', row);
assert.equal(phrases.expenseKopecks, null);
assert.equal(phrases.orders, null);
assert.equal(adValues('search-phrases', phrases).value, Number(row.allClicks));
assert.ok(!adFields('search-phrases').some((f) => f.format === 'money'));
for (const kind of ['campaigns', 'top-ads'] as const) {
  const values = adValues(kind, all);
  assert.equal(values.value, 1401);
  assert.equal(values.totalExpenseRub, 1401);
  assert.equal(values.totalOrders, 5);
  assert.equal(adFields(kind).find((f) => f.name === 'value')?.format, 'money');
  assert.ok(adFields(kind).every((f) => !f.label.includes(',') && !f.label.includes('=')));
  assert.deepEqual(Object.keys(values).sort(), adFields(kind).map((f) => f.name).sort());
  assert.ok(Object.values(adValues(kind, null)).every((v) => v === null));
}
const labels = [{ accountId: other, sku: '42', name: 'Other', article: 'Z' }, { accountId, sku: '42', name: 'This', article: 'X' }];
assert.equal(skuLabel(row, labels)?.name, 'This');
assert.equal(skuLabel(row, [labels[0]]), null);
assert.equal(skuLabel(row, [...labels, { ...labels[1], article: 'Y' }]), null);
assert.equal(skuLabel(row, [{ ...labels[1], sku: null, ozonSku: '42' }])?.name, 'This');
assert.equal(skuLabel({ ...row, offerId: 'X' }, [{ ...labels[1], sku: null }])?.name, 'This');
assert.equal(skuLabel({ ...row, articleRaw: 'Z' }, [labels[0]]), null);
console.log('OK · Ozon ad spending, attribution, full totals, money units, period and account isolation');
