// PURPOSE: Check verified Performance reports and atomic replacement plans on synthetic responses.
import { matchingReport } from '../src/lib/marketplaces/ozon/performance/report-history';
import { strict as assert } from 'node:assert';
import { OzonPerfApiError, OzonPerfDeadlineError, OzonPerformanceClient, retryAfterMs } from '../src/lib/marketplaces/ozon/performance/client';
import { summarizePerformance } from '../src/lib/marketplaces/ozon/perf-expense';
import {
  campaignBudgetKopecks, campaignPaymentType, campaignDate, downloadReport, getExpenseDaily, getReportStatus, listCampaigns, parseCsv, parseSkuStatsRow,
  submitCpoDailyReport, submitPhrasesReport, submitStatisticsReport, waitForReport,
} from '../src/lib/marketplaces/ozon/performance/endpoints';
import {
  campaignEligible, collectReports, cpoPlan, cpoReportPlan, expenseEvidence, expensePlan, expenseSnapshot,
  incompleteDays, incompleteExpenses,
  perfWindow, phrasePlan, safePerfError, skuPlan,
} from '../src/lib/marketplaces/ozon/sync/perf-report-plan';

const now = new Date('2026-12-19T21:10:00Z');
const december = perfWindow({ settings: { perfWindowDays: 30 } }, now);
assert.deepEqual(december, { dateFrom: '2026-11-01', dateTo: '2026-12-19', windowDays: 49 });
assert.equal(perfWindow({ settings: { } }, new Date('2026-03-01T10:00:00Z')).dateFrom, '2026-01-29');
assert.equal(perfWindow({ settings: { perfWindowDays: 7 } }, now).dateFrom, '2026-12-13');
assert.equal(perfWindow({ settings: { perfWindowDays: 45 } }, now).windowDays, 45);
const period = perfWindow({ settings: {}, overrideFromDate: '2026-11-01', overrideToDate: '2026-11-03' }, now);
assert.equal(period.windowDays, 3);
assert.throws(() => perfWindow({ settings: {}, overrideFromDate: '2026-02-30', overrideToDate: '2026-03-01' }, now));
assert.throws(() => perfWindow({ settings: {}, overrideFromDate: '2026-11-01' }, now));

const click = {
  campaignId: '001', state: 'CAMPAIGN_STATE_RUNNING', paymentType: null, advObjectType: 'SKU',
  raw: { PaymentType: 'CPC', placement: ['PLACEMENT_TOP_PROMOTION'] },
};
assert.ok(campaignEligible(click, 'phrases'));
assert.ok(!campaignEligible({ ...click, raw: {} }, 'phrases'));
assert.ok(!campaignEligible({ ...click, raw: { ...click.raw, PaymentType: 'CPM' } }, 'phrases'));
assert.ok(!campaignEligible({ ...click, advObjectType: 'SEARCH_PROMO' }, 'sku'));
assert.ok(!campaignEligible({ ...click, state: 'CAMPAIGN_STATE_ARCHIVED' }, 'phrases'));

assert.ok(campaignEligible({ ...click, state: 'RUNNING' }, 'phrases'));
const ended = { ...click, state: 'CAMPAIGN_STATE_FINISHED', endDate: '2026-10-31' };
assert.ok(!campaignEligible(ended, 'sku', period));
assert.ok(campaignEligible(ended, 'sku', period, true));
assert.ok(campaignEligible({ ...ended, endDate: period.dateFrom }, 'sku', period));
assert.ok(campaignEligible({ ...click, endDate: '2026-10-31' }, 'sku', period));
assert.ok(!campaignEligible({ ...click, startDate: '2026-11-04' }, 'sku', period));
assert.ok(!campaignEligible({ ...click, state: 'CAMPAIGN_STATE_ARCHIVED' }, 'phrases', period, true));
assert.ok(campaignEligible({ ...click, state: 'CAMPAIGN_STATE_ARCHIVED' }, 'sku', period, true));
assert.equal(campaignDate(undefined), undefined);
assert.equal(campaignDate(''), null);
assert.equal(campaignDate(null), null);
assert.equal(campaignDate('2026-11-01T15:15:00Z'), period.dateFrom);
assert.throws(() => campaignDate('2026-02-30'));

const request = {campaignId: '003', dateFrom: '2026-11-01', dateTo: '2026-11-30', kind: 'sku' as const};
const stamp = Date.parse('2026-12-02T10:00:00Z');
const meta = {UUID: 'sample', state: 'OK', kind: 'STATS', createdAt: '2026-12-02T09:00:00Z',
  request: {campaigns: ['003'], groupBy: 'DATE', from: '2026-10-31T21:00:00Z', to: '2026-11-30T20:59:59Z'}};
const history = {items:[{meta}]};
assert.equal(matchingReport(history, request, stamp), 'sample');
assert.equal(matchingReport(history, {...request, kind: 'phrases'}, stamp), null);
assert.equal(matchingReport(history, {...request, campaignId: '004'}, stamp), null);
assert.equal(matchingReport(history, {...request, dateTo:'2026-11-29'}, stamp), null);
assert.equal(matchingReport(history, request, stamp + 7200000), null);
assert.equal(matchingReport({items:[{meta:{...meta, state: 'IN_PROGRESS'}}]}, request, stamp + 7200000), 'sample');
const header = 'sku;День;Клики;Показы;Расход ₽ с НДС;Дата добавления;Продано товаров;Добавления в корзину;Продано товаров модели;Продажи в продвижении ₽;Продажи в продвижении с заказов модели ₽';
const valid = '007;01.11.2026;4;125;100,51;01.01.2000;2;5;3;1 234,01;9111,11';
const csv = [header, valid].join('\n');
const row = parseSkuStatsRow(parseCsv(csv, true)[0], true);
assert.equal(row.orders, 2);
assert.equal(row.ordersRub, 1234.01);
assert.equal(row.date, '2026-11-01');
const sku = skuPlan(csv, period, '001');
const correction = ';Корректировка;;;-1,42;;;;;;';
for (const invalid of ['1\n2', '1\r2', '1\r\n2', '1\t2']) {
  const line = correction.replace('-1,42', '"' + invalid + '"');
  assert.throws(() => skuPlan(csv + '\n' + line, period, '001'));
}
const seen: number[] = [];
assert.deepEqual(skuPlan(csv + '\n' + correction, period, '001', (kop) => seen.push(kop)), sku);
assert.deepEqual(seen, [-142]);
for (const bad of [correction.replace('-1,42', 'x'), '007' + correction, correction + '\n' + correction]) {
  assert.throws(() => skuPlan(csv + '\n' + bad, period, '001'));
}
assert.equal(Object.getPrototypeOf(sku[0].raw), Object.prototype);
assert.throws(() => skuPlan(header + ';constructor\n' + valid + ';x', period, '001'));
assert.equal(sku[0].campaignId, '001');
assert.equal(sku[0].expenseKopecks, 10051);
assert.equal(sku[0].ordersKopecks, 123401);
assert.equal(sku[0].sku, '007');
assert.equal(sku.length, 1);
const legacyHeader = 'sku;Дата добавления;День;Клики;Показы;Расход, ₽;Заказы;Добавления в корзину;Продажи с заказов модели, ₽;Продажи, ₽';
const legacyDay = '007;01.01.2000;01.11.2026;4;125;100,51;2;5;9887,00;157,21';
const legacy = skuPlan(legacyHeader + '\n' + legacyDay, period, '001')[0];
assert.equal(legacy.date, period.dateFrom);
assert.equal(legacy.orders, 2);
assert.equal(legacy.ordersKopecks, 15721);
const both = skuPlan(legacyHeader + ';Заказано на сумму, ₽\n' + legacyDay + ';123,45', period, '001');
assert.equal(both[0].ordersKopecks, 15721);
assert.throws(() => skuPlan(legacyHeader.replace(';Продажи, ₽', '') + '\n' + legacyDay.replace(';157,21', ''), period, '001'));
const current = csv.replace(/в продвижении( с заказов модели)? ₽/g, 'в продвижении$1, ₽');
assert.equal(skuPlan(current, period, '001')[0].ordersKopecks, 123401);
const footer = ';Всего;4;125;100,51;;2;5;3;1 234,01;9111,11';
assert.deepEqual(skuPlan(csv + '\n' + footer + '\n""', period, '001'), sku);
assert.throws(() => skuPlan(csv + '\n' + footer + '\n' + valid, period, '001'));
for (const bad of [
  csv.replace('01.11.2026', ''), csv.replace('01.11.2026', '31.10.2026'),
  csv.replace('007;', 'bad;'), csv.replace('100,51', 'bad'), csv.replace('125;', ';'),
  csv + '\n' + valid, csv + '\n1;2', csv + '\n"broken', 'bad;csv\n1;2',
  header + ';ID кампании\n' + valid + ';444',
]) assert.throws(() => skuPlan(bad, period, '001'));

const phraseHeader = 'День;SKU;Название товара;Поисковый запрос;Показы;Клики;CTR (%)';
const phraseRow = '01.11.2026;007;Alpha;"поиск; фраза";12;3;25,0';
const phraseText = phraseHeader + '\n' + phraseRow;
const phrases = phrasePlan(phraseText + '\n' + phraseRow.replace('007', '008'), period, '001');
assert.equal(phrases.length, 2);
assert.equal(phrases[0].phrase, 'поиск; фраза');
assert.equal(phrasePlan(phraseText.replace('поиск; фраза', 'один\tдва'), period, '001')[0].phrase, 'один два');
assert.throws(() => phrasePlan(phraseText.replace('поиск; фраза', 'один\u0001два'), period, '001'));
assert.equal(phrases[0].clicks, 3);
assert.equal(phrases[0].views, 12);
assert.deepEqual(phrases[0].raw, { source: 'SEARCH_PHRASES', hasOrders: false, hasExpense: false });
assert.ok(!('orders' in phrases[0]) && !('expenseKopecks' in phrases[0]));
for (const bad of [
  phraseText.replace('Поисковый запрос', 'unverified'), phraseText.replace('поиск; фраза', '  '),
  phraseText.replace('007', 'bad'), phraseText.replace(';12;', ';-1;'), phraseText + '\n' + phraseRow,
  phraseText.replace('01.11.2026', '04.11.2026'), phraseText.replace(';3;', ';1,5;'),
  phraseHeader + ';ID кампании\n' + phraseRow + ';002',
]) assert.throws(() => phrasePlan(bad, period, '001'));

const cpoHeader = 'Дата;Продвижение;Расход, ₽;Продажи из поиска, ₽;Продажи из рекомендаций, ₽;Заказы из поиска;Заказы из рекомендаций';
const cpoRow = '01.11.2026;Включено;3,05;110;42,25;3;5';
const cpoCsv = cpoHeader + '\n' + cpoRow;
const cpo = cpoReportPlan(cpoCsv, period);
assert.equal(cpo[0].status, 'Включено');
assert.deepEqual(cpoReportPlan('Отчёт за период\n' + cpoCsv + '\nИтого;;3,05;110;42,25;3;5', period), cpo);
assert.equal(cpoPlan(cpo, [])[0].expenseKopecks, 305);
assert.equal(cpoPlan(cpo, [])[0].salesRecoKopecks, 4225);
for (const bad of [
  cpoCsv.replace('3,05', ''), cpoCsv.replace('01.11.2026', '29.02.2026'),
  cpoCsv.replace('110', '-'), cpoCsv + '\n' + cpoRow, cpoCsv.replace('3;5', '3;bad'),
]) assert.throws(() => cpoReportPlan(bad, period));

const day = '2026-11-01';
const prior = [{ date: day, campaignId: '001' }, { date: day, campaignId: '002' }];
const partial = incompleteDays(prior, prior.slice(0, 1), (r) => r.campaignId);
assert.deepEqual([...partial], [day]);
assert.equal(incompleteDays(prior, [...prior].reverse(), (r) => r.campaignId).size, 0);

const tomorrow = '2026-11-02';
assert.deepEqual([...incompleteDays(prior, [], (r) => r.campaignId)], [day]);
assert.deepEqual([...incompleteDays([], prior, (r) => r.campaignId, [{ date: tomorrow }])], [tomorrow]);
assert.throws(() => incompleteDays([], [...prior, ...prior], (r) => r.campaignId));
assert.equal(incompleteExpenses([], [], [], []).size, 0);
assert.deepEqual([...incompleteExpenses([], [], prior, [{ date: tomorrow }])], [day, tomorrow]);
assert.deepEqual([...incompleteExpenses([{ date: day, campaignId: '__store__:sum' }], [], [], [])], [day]);
const paid = { accountId: 'A', date: day, source: 'expense' as const, advObjectType: 'SKU', kopecks: 50, money: 50, bonus: 0 };
const noCpc = summarizePerformance([paid, { ...paid, accountId: 'B' }]);
assert.equal(noCpc.missingCpcDays, 1);
assert.equal(noCpc.reconciliationGapPct, null);
assert.equal(noCpc.splitGap, -100);
assert.equal(noCpc.total, 100);
const zero = summarizePerformance([paid, { ...paid, source: 'cpc', kopecks: 0 }]);
assert.equal(zero.missingCpcDays, 0);
assert.equal(zero.reconciliationGapPct, 100);
assert.equal(summarizePerformance([{ ...paid, kopecks: 0 }]).missingCpcDays, 0);

const offsetDays = summarizePerformance([
  paid, { ...paid, source: 'cpc', kopecks: 40 },
  { ...paid, date: tomorrow }, { ...paid, date: tomorrow, source: 'cpc', kopecks: 60 },
]);
assert.equal(offsetDays.splitGap, 0);
assert.equal(offsetDays.absoluteSplitGap, 20);
assert.equal(offsetDays.absoluteResidual, 20);
assert.equal(summarizePerformance([
  { ...paid, correction: 10 }, { ...paid, source: 'cpc', kopecks: 40 },
  { ...paid, accountId: 'B', correction: -10 }, { ...paid, accountId: 'B', source: 'cpc', kopecks: 60 },
]).absoluteResidual, 0);
assert.equal(offsetDays.splitGapDays, 2);
assert.equal(offsetDays.reconciliationGapPct, 20);
assert.equal(noCpc.absoluteSplitGap, 100);
assert.equal(noCpc.splitGapDays, 1);
assert.equal(summarizePerformance([]).absoluteSplitGap, null);

const json = { rows: [{ id: '001', date: '2026-11-01', moneySpent: '1.05', bonusSpent: '0.05', prepaymentSpent: '2.00' }] };
const expenseCsv = 'ID;Дата;Название;Расход;Расход бонусов;Расход с абонентского счета\n001;01.11.2026;X;1,05;0,05;2';
const client = (source: unknown, csvText: string) => ({
  get: async (path: string) => path.endsWith('/json') ? source : csvText,
}) as unknown as OzonPerformanceClient;

async function main() {
  const directory = (source: unknown) => listCampaigns({ get: async () => source } as unknown as OzonPerformanceClient);
  const nullable = { id: 11, title: null, PaymentType: 'CPC', paymentType: null, toDate: '', placement: null };
  assert.deepEqual(await directory({ list: [nullable] }), [{ ...nullable, id: '11' }]);
  assert.deepEqual(await directory({ list: [] }), []);
  const [ref] = await directory({ total: '1', list: [{ ...nullable, advObjectType: 'REF_VK', PaymentType: 'CAMPAIGN_TYPE_INVALID' }] });
  assert.equal(campaignPaymentType(ref), null);
  assert.equal(ref.PaymentType, 'CAMPAIGN_TYPE_INVALID');
  assert.equal(campaignPaymentType(nullable), 'CPC');
  assert.equal(campaignBudgetKopecks('1000000'), 100);
  assert.equal(campaignBudgetKopecks(200005000), 20001);
  assert.equal(campaignBudgetKopecks('100004999'), 10000);
  assert.equal(campaignBudgetKopecks('0'), 0);
  assert.equal(campaignBudgetKopecks(undefined), null);
  for (const raw of ['1.23', -100, '18446744073709551616', 'xyz', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => campaignBudgetKopecks(raw));
  }
  await assert.rejects(directory({ total: '2', list: [nullable] }));
  for (const bad of [
    {}, { list: null }, { list: [{}] }, { list: [{ id: '0' }] }, { list: [{ id: 2 ** 60 }] },
    { list: [nullable, { id: '11' }] }, { list: [{ ...nullable, fromDate: '2026-04-31' }] },
    { list: [{ ...nullable, fromDate: '2026-11-20', toDate: '2026-11-01' }] },
  ]) await assert.rejects(directory(bad));
  const scope = { tenantId: 'tenant-a', accountId: 'shop-a' };
  const snapshot = {};
  let downloads = 0;
  const load = async () => { downloads++; return []; };
  const one = expenseSnapshot(snapshot, scope, period, load);
  assert.equal(one, expenseSnapshot(snapshot, scope, period, load));
  await one;
  await expenseSnapshot(snapshot, scope, period, load);
  assert.equal(downloads, 1);
  const known = expenseEvidence(snapshot, scope, period)!;
  known.allSkuReport = cpo;
  known.rejected.add(day);
  assert.equal(expenseEvidence(snapshot, scope, period)?.allSkuReport, cpo);
  assert.ok(expenseEvidence(snapshot, scope, period)?.rejected.has(day));
  assert.equal(expenseEvidence(snapshot, { ...scope, accountId: 'shop-b' }, period), undefined);
  assert.equal(expenseEvidence(snapshot, scope, december), undefined);
  await expenseSnapshot(snapshot, scope, december, load);
  assert.equal(expenseEvidence(snapshot, scope, december)?.rejected.size, 0);
  assert.equal(expenseEvidence(snapshot, scope, december)?.allSkuReport, undefined);
  await expenseSnapshot(snapshot, { ...scope, tenantId: 'tenant-b' }, december, load);
  await expenseSnapshot(snapshot, { ...scope, accountId: 'shop-b' }, december, load);
  await expenseSnapshot({}, scope, period, load);
  assert.equal(downloads, 5);
  const failed = {};
  await assert.rejects(expenseSnapshot(failed, scope, period, async () => { throw new Error('failed'); }));
  await assert.rejects(expenseSnapshot(failed, scope, period, load));
  assert.equal(downloads, 5);
  const omitted = { list: [{ campaign_id: '001', adv_object_type: 'SKU', daily_results: [{
    date: day, money_spent: '1.05', bonus_spent: null, prepaid_spent: '', total_spent: '3.10',
  }] }] };
  assert.deepEqual(await getExpenseDaily(client(omitted, expenseCsv), period), [{
    date: day, campaignId: '001', advObjectType: 'SKU', moneySpentRub: 3.05, bonusSpentRub: 0.05, totalSpentRub: 3.1,
  }]);
  assert.equal((await getExpenseDaily(client(json, expenseCsv.replace('0,05;2', ';')), period))[0].totalSpentRub, 3.1);
  const tiny = { rows: [{ id: '001', date: day, moneySpent: '200.00' }] };
  const smallBonus = expenseCsv.replace('1,05;0,05;2', '200,00;0,01;0');
  await assert.rejects(getExpenseDaily(client(tiny, ''), period));
  for (const missing of [{ prepaymentSpent: null }, { bonusSpent: '' }]) {
    await assert.rejects(getExpenseDaily(client({ rows: [{ ...json.rows[0], ...missing }] }, ''), period));
  }
  await assert.rejects(getExpenseDaily(client({}, 'ID;Дата;Расход\n001;01.11.2026;1'), period));
  const counted = { rows: [{ ...tiny.rows[0], totalSpent: '200.00' }] };
  assert.equal((await getExpenseDaily(client(counted, ''), period))[0].totalSpentRub, 200);
  await assert.rejects(getExpenseDaily(client({ rows: [{ ...tiny.rows[0], totalSpent: '201.00' }] }, ''), period));
  assert.equal((await getExpenseDaily(client(tiny, smallBonus), period))[0].totalSpentRub, 200.01);
  await assert.rejects(getExpenseDaily(client({ rows: [{ ...tiny.rows[0], bonusSpent: 0 }] }, smallBonus), period));
  await assert.rejects(getExpenseDaily(client({ rows: [...json.rows, ...json.rows] }, expenseCsv), period));
  await assert.rejects(getExpenseDaily(client(json, expenseCsv + '\n' + expenseCsv.split('\n')[1]), period));
  await assert.rejects(getExpenseDaily(client(json, expenseCsv.replace('01.11', '04.11')), period));
  await assert.rejects(getExpenseDaily(client(json, expenseCsv), { ...period, campaignIds: ['002'] }));
  const offset = { rows: [json.rows[0], { ...json.rows[0], date: tomorrow }] };
  const wrong = expenseCsv.replace('1,05', '1,04') + '\n' + expenseCsv.split('\n')[1].replace('01.11', '02.11').replace('1,05', '1,06');
  await assert.rejects(getExpenseDaily(client(offset, wrong), period));
  let rejected = 0;
  await assert.rejects(getExpenseDaily({ get: async () => {
    rejected++;
    throw new OzonPerfApiError('secret', 403, '/api/client/statistics/expense/json');
  } } as unknown as OzonPerformanceClient, period));
  assert.equal(rejected, 1);
  for (const sample of [client(json, expenseCsv), client({}, expenseCsv), client(json, '')]) {
    const daily = await getExpenseDaily(sample, period);
    assert.equal(daily[0].campaignId, '001');
    assert.equal(daily[0].moneySpentRub, 3.05);
    assert.equal(daily[0].totalSpentRub, 3.1);
    const rows = expensePlan(daily, period, [click]);
    assert.equal(rows[0].totalSpentKopecks, 310);
    assert.equal(rows[0].advObjectType, 'SKU');
    assert.throws(() => expensePlan([...daily, ...daily], period, [click]));
    assert.throws(() => expensePlan([{ ...daily[0], campaignId: null }], period, [click]));
    assert.throws(() => expensePlan([{ ...daily[0], date: '2026-11-04' }], period, [click]));
  }
  await assert.rejects(getExpenseDaily(client({}, expenseCsv.replace('1,05', 'bad')), period));
  await assert.rejects(getExpenseDaily(client({ rows: [{ ...json.rows[0], prepaymentSpent: 'bad' }] }, ''), period));
  const spans = await collectReports(december, async (window) => {
    if (window.windowDays > 30) throw new OzonPerfApiError('secret', 400, '/api/client/statistics');
    return [window];
  });
  assert.equal(spans[0].dateFrom, '2026-11-01');
  assert.equal(spans.at(-1)?.dateTo, '2026-12-19');
  assert.equal(spans.reduce((n, p) => n + p.windowDays, 0), december.windowDays);
  assert.equal(spans[1].dateFrom, '2026-12-01');
  let calls = 0;
  await assert.rejects(collectReports(december, async () => {
    calls++;
    throw new OzonPerfApiError('secret', 403, '/api/client/statistics');
  }));
  assert.equal(calls, 1);
  for (const error of [new Error('secret'), new OzonPerfApiError('secret', 403, 'secret')]) {
    assert.ok(!safePerfError(error).includes('secret'));
  }
  const submissions: string[] = [];
  const create = async (path: string, _payload: unknown, _schema: unknown, opts: { retry?: number }) => {
    assert.equal(opts.retry, 0);
    submissions.push(path);
    return { UUID: 'generated-report' };
  };
  const queued = { post: create, get: create } as unknown as OzonPerformanceClient;
  await submitStatisticsReport(queued, { ...period, campaigns: ['001'] });
  await submitCpoDailyReport(queued, period);
  await submitPhrasesReport(queued, { ...period, campaignId: '001' });
  assert.deepEqual(submissions, [
    '/api/client/statistics', '/api/client/statistics/all_sku_promo/products/generate', '/api/client/statistics/phrases',
  ]);
  const polling = { get: async (_path: string, _query: unknown, _schema: unknown, opts: { retry?: number }) => {
    assert.equal(opts.retry, undefined);
    return { state: 'IN_PROGRESS', link: null };
  } } as unknown as OzonPerformanceClient;
  assert.equal((await getReportStatus(polling, 'generated-report')).state, 'IN_PROGRESS');
  const reportPath = '/api/client/statistics/report';
  const expected = '00000000-0000-4000-8000-000000001111';
  const link = reportPath + '?UUID=' + expected;
  const status = (url: string, uuid?: string) => ({
    get: async () => ({ state: 'OK', link: url, UUID: expected, uuid }),
  }) as unknown as OzonPerformanceClient;
  for (const url of [link, 'https://api-performance.ozon.ru' + reportPath + '?uuid=' + expected]) {
    assert.equal(await waitForReport(status(url), expected), url);
  }
  for (const bad of [
    reportPath + '?UUID=other', link + '&UUID=' + expected, link + '&uuid=other',
    link + '&Uuid=other', link + '&%55UID=other', 'https://invalid.example' + link, reportPath, link + '#other',
  ]) await assert.rejects(waitForReport(status(bad), expected));
  await assert.rejects(waitForReport(status(link, 'other'), expected));
  let files = 0;
  const downloader = { get: async () => { files++; return 'csv'; } } as unknown as OzonPerformanceClient;
  await assert.rejects(downloadReport(downloader, link, 'other'));
  assert.equal(files, 0);
  assert.equal(await downloadReport(downloader, link, expected), 'csv');
  assert.equal(files, 1);
  const request = { campaignId: '001', dateFrom: period.dateFrom, dateTo: period.dateTo };
  let requested = false;
  const beta = { post: async (path: string, body: unknown) => {
    assert.equal(path, '/api/client/statistics/phrases');
    assert.deepEqual(body, { dateFrom: period.dateFrom, dateTo: period.dateTo, campaigns: ['001'], groupBy: 'DATE' });
    requested = true;
    return { UUID: 'generated-report' };
  } } as unknown as OzonPerformanceClient;
  await assert.rejects(submitPhrasesReport(beta, { ...request, dateFrom: '2025-01-01' }));
  await assert.rejects(submitPhrasesReport(beta, { ...request, campaignId: 'bad' }));
  assert.equal(requested, false);
  assert.equal(await submitPhrasesReport(beta, request), 'generated-report');
  assert.equal(requested, true);

  const response = await getExpenseDaily(client(json, expenseCsv), period);
  const campaignRows = expensePlan([
    { ...response[0], advObjectType: 'ALL_SKU_PROMO' },
    { ...response[0], campaignId: '002', advObjectType: 'SEARCH_PROMO' },
    { ...response[0], campaignId: '003', advObjectType: 'SKU' },
  ], period, [click]);
  const all = campaignRows[0], search = campaignRows[1], skuOnly = campaignRows[2];
  const oldAll = { ...all, campaignId: '__store__:ALL_SKU_PROMO:' + day };
  const oldSearch = { ...search, campaignId: '__store__:SEARCH_PROMO:' + day };
  const oldStore = {
    ...all, campaignId: '__store__:unknown:' + day, advObjectType: null,
    moneySpentKopecks: 610, bonusSpentKopecks: 10, totalSpentKopecks: 620,
  };
  const detail = [all, search];
  assert.equal(incompleteExpenses([oldAll, oldSearch], detail, [], []).size, 0);
  assert.equal(incompleteExpenses([oldStore], detail, [], []).size, 0);
  assert.equal(incompleteExpenses([oldStore, all], detail, [], []).size, 0);
  for (const previous of [
    [oldAll], [oldAll, oldAll], [oldAll, oldStore],
    [{ ...oldStore, bonusSpentKopecks: 9, moneySpentKopecks: 611 }],
    [{ ...oldStore, campaignId: '__store__:unknown:' + tomorrow }],
    [{ ...oldStore, campaignId: '__store__:SKU:' + day }],
    [oldStore, skuOnly],
  ]) assert.deepEqual([...incompleteExpenses(previous, detail, [], [])], [day]);
  assert.deepEqual([...incompleteExpenses([oldStore], [all], [], [])], [day]);
  assert.deepEqual([...incompleteExpenses([oldAll, oldSearch], [
    { ...all, moneySpentKopecks: 304, totalSpentKopecks: 309 },
    { ...search, moneySpentKopecks: 306, totalSpentKopecks: 311 },
  ], [], [])], [day]);
  const noAll = [[search], [skuOnly], [{ ...all, advObjectType: null }], [], [{ ...all, totalSpentKopecks: 0 }]];
  for (const missing of noAll) assert.deepEqual([...incompleteExpenses([], missing, [], [], cpo)], [day]);
  assert.deepEqual([...incompleteExpenses([], detail, [], [], [])], [day]);
  assert.equal(incompleteExpenses([], detail, [], [], cpo).size, 0);
  assert.equal(incompleteExpenses([], [search], [], [], []).size, 0);
  assert.equal(incompleteExpenses([], detail, [], []).size, 0);
  assert.throws(() => cpoPlan([...cpo, ...cpo], []));
  assert.throws(() => cpoPlan(cpo, [...campaignRows, ...campaignRows]));
  assert.equal(incompleteExpenses([], campaignRows, [], [{ date: day }]).size, 0);
  assert.deepEqual([...incompleteExpenses([], [campaignRows[2]], [], [{ date: day }])], [day]);
  assert.equal(cpoPlan(cpo, campaignRows)[0].expenseKopecks, 620);
  assert.equal(cpoPlan(cpo, campaignRows, partial).length, 0);
  assert.equal(cpoPlan(cpo, [{ ...campaignRows[0], totalSpentKopecks: 0 }])[0].expenseKopecks, 0);
  assert.equal(cpoPlan([], campaignRows)[0].salesSearchKopecks, undefined);
  const other = expenseCsv.replace('001;', '002;');
  await assert.rejects(getExpenseDaily(client(json, other), period));
  const complete = await getExpenseDaily(client(json, expenseCsv + '\n' + other.split('\n')[1]), period);
  assert.equal(complete.length, 2);
  const long = perfWindow({ settings: {}, overrideFromDate: '2026-01-01', overrideToDate: '2026-05-05' }, now);
  const chunks = await collectReports(long, async (p) => [p]);
  assert.deepEqual(chunks.map((p) => p.windowDays), [62, 62, 1]);
  assert.equal(chunks.at(-1)?.dateFrom, '2026-05-05');
  let attempts = 0;
  await assert.rejects(collectReports(december, async () => {
    attempts++;
    throw new OzonPerfApiError('bad', 400, '/api/client/statistics/report');
  }));
  assert.equal(attempts, 1);
  await assert.rejects(collectReports(long, async (p) => {
    if (p.dateFrom !== long.dateFrom) throw new Error('partial');
    return [p];
  }));
  assert.equal(retryAfterMs('75'), 75_000);
  assert.equal(retryAfterMs(new Date(now.getTime() + 120000).toUTCString(), now.getTime()), 120000);
  assert.equal(retryAfterMs(null), 60_000);
  assert.equal(retryAfterMs('999999999'), 86_400_000);
  const savedFetch = globalThis.fetch;
  let network = 0;
  const offline = (clientId: string, deadlineAt?: number) => {
    const p = new OzonPerformanceClient({ clientId, accountId: clientId, clientSecret: 'test-value', deadlineAt });
    p.getAccessToken = async () => 'test';
    return p;
  };
  try {
    globalThis.fetch = async () => {
      network++;
      return new Response('busy', { status: 429, headers: { 'Retry-After': '30' } });
    };
    const a = offline('shop-1');
    await assert.rejects(waitForReport(a, 'report', { deadlineAt: 1 }));
    assert.equal(network, 0);
    await assert.rejects(a.get('/api/client/campaign'), { status: 429 });
    await assert.rejects(offline('shop-1').post('/api/client/statistics', {}), { status: 429 });
    assert.equal(network, 1);
    globalThis.fetch = async () => { network++; return new Response('a,b', { status: 206 }); };
    await assert.rejects(offline('shop-2').get('/api/client/statistics/report', {}, undefined, { binary: true }), { status: 206 });
    assert.equal(network, 2);
    const expired = offline('expired', 1);
    await assert.rejects(expired.testConnection(), OzonPerfDeadlineError);
    await assert.rejects(expired.get('/api/client/campaign'), OzonPerfDeadlineError);
    await assert.rejects(waitForReport(expired, expected), OzonPerfDeadlineError);
    assert.equal(network, 2);
    globalThis.fetch = async () => { network++; return new Response('busy', { status: 503 }); };
    await assert.rejects(offline('backoff', Date.now() + 300).get(reportPath), OzonPerfDeadlineError);
    assert.equal(network, 3); // the minimum retry delay exceeds the remaining time
    let aborted = false;
    globalThis.fetch = async (_input, init) => {
      init?.signal?.addEventListener('abort', () => { aborted = true; }, { once: true });
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
    };
    let cancelled = false;
    await assert.rejects(downloadReport(offline('slow-stream', Date.now() + 100), link, expected), OzonPerfDeadlineError);
    assert.equal(aborted && cancelled, true);
    assert.match(safePerfError(new OzonPerfDeadlineError()), /Истекло время/);
    // Same streaming reader for token, CSV and JSON. Exercise the decoded cap using
    // the smaller token limit. A compressed transfer length does not prove decoded size.
    let pulls = 0;
    cancelled = false;
    globalThis.fetch = async () => new Response(new ReadableStream({
      pull(controller) {
        if (++pulls > 4) { controller.close(); return; }
        controller.enqueue(new Uint8Array(40 * 1024));
      },
      cancel() { cancelled = true; },
    }), { headers: { 'content-length': '123', 'content-encoding': 'gzip' } });
    await assert.rejects(offline('oversized-token').testConnection(), { status: 200 });
    assert.ok(cancelled && pulls < 4);
    const binary = offline('binary');
    for (const headers of [
      { 'content-length': '33554433' }, { 'content-length': 'bad' },
      { 'content-length': '5' }, { 'content-range': 'bytes 0-2/4' },
    ] as HeadersInit[]) {
      globalThis.fetch = async () => new Response('csv', { headers });
      await assert.rejects(downloadReport(binary, link, expected), { status: 200 });
    }
    globalThis.fetch = async () => new Response(new Uint8Array([0xd0]));
    await assert.rejects(downloadReport(binary, link, expected), { status: 200 });
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        const bytes = new TextEncoder().encode('ёж');
        controller.enqueue(bytes.slice(0, 1));
        controller.enqueue(bytes.slice(1));
        controller.close();
      },
    }), { headers: { 'content-length': '4' } });
    assert.equal(await downloadReport(binary, link, expected), 'ёж');
    globalThis.fetch = async () => new Response('{"rows":[]}', { headers: { 'content-length': '2', 'content-encoding': 'gzip' } });
    assert.deepEqual(await binary.get(reportPath), { rows: [] });
  } finally { globalThis.fetch = savedFetch; }
  console.log('OK · Performance windows, strict CSV/JSON, campaign isolation, legacy totals, CPO evidence and retries');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
