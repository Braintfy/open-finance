// PURPOSE: Offline coverage of numbered realization, downloads, corrections and settlement controls.
import assert from 'node:assert/strict';
import { PgDialect } from 'drizzle-orm/pg-core';
import { realizationReplaySql } from '../src/lib/marketplaces/ozon/realization-replay';
import { parseFinanceBalance } from '../src/lib/marketplaces/ozon/finance-balance';
import {
  checkRealizationPair, parseRealizationCsv, type ReportKind,
} from '../src/lib/marketplaces/ozon/realization-csv';
import {
  allowedReportUrl, CachedReportMismatch, downloadFinanceFile, getNumberedReports, parseDocumentList, retryCachedMismatch,
} from '../src/lib/marketplaces/ozon/realization-reports';
import {
  assertRealizationBatch, inspectRealization, isRealizationStale, planRealizationWrite,
  prepareRealizationBatch, realizationRefreshSince, RECHECK_MS, type RealizationEvidence,
} from '../src/lib/marketplaces/ozon/realization-batch';
import { checkPostingLedger, reconcileServices } from '../src/lib/marketplaces/ozon/settlement';
import { OzonClient } from '../src/lib/marketplaces/ozon/client';

const doc = { number: 'A', from: '2026-02-01', to: '2026-02-28' };
const list = (reports: typeof doc[]) => parseDocumentList({ reports }, doc.from, doc.to);
assert.deepEqual(list([{ ...doc, from: '2026-2-1' }]), [doc]);
const a = { ...doc, to: '2026-02-14' };
const b = { ...doc, number: 'B', from: '2026-02-15' };
assert.deepEqual(list([b, a]), [a, b]);
assert.throws(() => list([a, a]));
assert.throws(() => list([a, { ...b, from: '2026-02-14' }]));
assert.throws(() => list([a, { ...b, from: '2026-02-16' }]));
assert.throws(() => list([{ ...doc, to: '2026-02-29' }]));
assert.throws(() => list([{ ...doc, number: '  ' }]));
assert.deepEqual(list([]), []);

function csv(kind: ReportKind, no = 1, sku = 100, price = '80.010000') {
  const input = {
    row_number: no, item_sku: sku, item_offer_id: 'ABC', item_name: '"Модель, первая"',
    commission_ratio: '0.20', seller_price_per_instance: '100.01',
    ...(kind === 'posting' ? { posting_posting_number: 'P-1' } : {}),
  };
  const side = (name: string, qty: number) => Object.fromEntries(Object.entries({
    quantity: qty, amount: 80.01 * qty, price_per_instance: price,
    compensation: 0, bank_coinvestment: 2 * qty, pick_up_point_coinvestment: 0,
    bonus: 18 * qty, standard_fee: 20 * qty, commission: 0, stars: 0, total: 80.01 * qty,
  }).map(([k, v]) => [`${name}_commission_${k}`, v]));
  const row = { ...input, ...side('return', 1), ...side('delivery', 2) };
  return `\uFEFF${Object.keys(row).join(',')}\r\n${Object.values(row).join(',')}\r\n`;
}
const posting = parseRealizationCsv(csv('posting'), 'posting');
const summary = parseRealizationCsv(csv('summary'), 'summary');
assert.equal(posting[0].item.name, 'Модель, первая');
assert.equal(posting[0].delivery_commission?.amount, 160.02);
checkRealizationPair(summary, posting);
assert.throws(() => checkRealizationPair(summary, parseRealizationCsv(csv('posting', 1, 101), 'posting')));
assert.throws(() => parseRealizationCsv(csv('summary'), 'posting'));
assert.throws(() => parseRealizationCsv(csv('summary', 2), 'summary'));
assert.throws(() => parseRealizationCsv(csv('posting', 1, 100, ''), 'posting'));
assert.throws(() => parseRealizationCsv(csv('posting', 1, 100, '80.011'), 'posting'));
assert.throws(() => parseRealizationCsv(csv('posting', 1, 100, '100.01'), 'posting'));
assert.throws(() => parseRealizationCsv(csv('summary').replace('delivery_commission_bonus', 'delivery_commission_credit'), 'summary'));
assert.throws(() => parseRealizationCsv('row_number,item_sku\n', 'summary'));
const m = (value: number) => ({ value, currency_code: 'RUB' });
const rawBalance = {
  total: { opening_balance: m(5), closing_balance: m(70), payments: [m(-5.01)], accrued: m(70.01) },
  cashflows: {
    sales: { amount: m(200.02), fee: m(-40), amount_details: {
      revenue: m(160.02), partner_programs: m(4), points_for_discounts: '36' } },
    returns: { amount: m(-100.01), fee: m(20), amount_details: {
      revenue: m(-80.01), partner_programs: m(-2), points_for_discounts: '-18' } },
    services: [{ name: 'acquiring', amount: m(-10) }],
  },
};
const balance = parseFinanceBalance(rawBalance);
assert.throws(() => parseFinanceBalance({ ...rawBalance, total: { ...rawBalance.total, closing_balance: m(69.99) } }));
assert.throws(() => parseFinanceBalance({ ...rawBalance, total: { ...rawBalance.total, closing_balance: { value: 70, currency_code: 'EUR' } } }));
const updated = structuredClone(rawBalance);
updated.cashflows.sales.amount_details.points_for_discounts = '';
updated.cashflows.sales.amount = m(164.02);
updated.cashflows.services.push({ name: 'service_discount', amount: m(36) });
assert.equal(parseFinanceBalance(updated).sales.bonus, 0);

const ctx = { tenantId: 'fixture', accountId: 'shop' };
const pair = { ...doc, summary, posting, version: 'v1', postingVersion: 'v2' };
const { rows, report } = prepareRealizationBatch(ctx, [pair], balance);
assert.equal(rows.length, 1);
assert.equal(rows[0].qty, 1);
assert.equal(rows[0].grossKopecks, 10001);
assert.equal(rows[0].commissionKopecks, 2000);
assert.equal(report.totals.sales.paid, 16002);
assert.equal(report.totals.returns.paid, -8001);
assert.equal(prepareRealizationBatch(ctx, [pair], balance).report.batch, report.batch);
assert.notEqual(prepareRealizationBatch(ctx, [{...pair, version: 'v3'}], balance).report.batch, report.batch);
assert.throws(() => prepareRealizationBatch(ctx, [], balance));
assert.throws(() => prepareRealizationBatch(ctx, [pair], parseFinanceBalance(updated)));
assert.throws(() => prepareRealizationBatch(ctx, [{...pair, ...a}, {...pair, ...b}], null));

// Deliberately reorder JSON keys as PostgreSQL JSONB does. Header metadata and file versions
// must agree independently with the report fingerprint, even when row counts are unchanged.
const batch = prepareRealizationBatch(ctx, [pair], balance);
assert.doesNotThrow(() => assertRealizationBatch(ctx, batch));
const header = batch.rows[0].raw!.header as Record<string, unknown>;
const evidence: RealizationEvidence = {
  count: 1, postingCount: 1, summaryValid: true, postingsValid: true, reports: 1, verified: true,
  last: doc.to, revision: 'fixture:1', report, headers: [header], units: '1', gross: '10001', commission: '2000',
};
const inspect = (change: Partial<RealizationEvidence> = {}) => inspectRealization(doc.from, { ...evidence, ...change });
const stored = inspect();
assert.equal(stored.intact, true);
assert.equal(stored.checkedAt, report.checkedAt);
assert.equal(inspect({ report: { ...report, balance: Object.fromEntries(Object.entries(balance).reverse()) } }).intact, true);
assert.notEqual(stored.stamp, inspect({ report: { ...report, checkedAt: report.checkedAt - 1 } }).stamp);
assert.notEqual(stored.stamp, inspect({ revision: 'fixture:2' }).stamp);
for (const damaged of [
  { units: 2 }, { gross: '10002' }, { commission: 2001 },
  { count: 2 }, { postingCount: 2 }, { reports: 2 }, { summaryValid: false }, { postingsValid: false },
  { report: null }, { last: a.to }, { headers: [] }, { headers: [{ ...header, currency_sys_name: 'USD' }] },
  { headers: [{ ...header, number: 'B' }] }, { headers: [{ ...header, postingVersion: 'v3' }] },
  { headers: [{ ...header, version: 'v4' }] }, { headers: [{ ...header, start_date: '2026-02-02' }] },
  { report: { ...report, batch: 'bad' } }, { report: { ...report, key: 'other' } },
  { report: { ...report, checkedAt: -1 } }, { report: { ...report, checkedAt: Date.now() + 1_000_000 } },
  { report: { ...report, checkedAt: null } }, { report: { ...report, summaryCount: '1' } },
  { report: { ...report, documents: 2 } }, { report: { ...report, source: 'legacy' } },
  { report: { ...report, totals: null } }, { report: { ...report, balance: {} } },
]) assert.equal(inspect(damaged).intact, false);
const first = { ...pair, ...a, summary: [{ ...summary[0], rowNumber: 42 }], posting: [{ ...posting[0], rowNumber: 7 }] };
const second = { ...first, ...b, posting: [{ ...first.posting[0], postingNumber: 'P-2' }] };
const split = prepareRealizationBatch(ctx, [first, second], null);
assert.doesNotThrow(() => assertRealizationBatch(ctx, split));
const headers = split.rows.map((r) => r.raw!.header).reverse();
assert.equal(inspect({
  report: split.report, count: 2, postingCount: 2, verified: false, headers, units: 2, gross: 20002, commission: 4000,
}).intact, true);
function rejectBatch(change: (value: typeof split) => void) {
  const copy = structuredClone(split);
  change(copy);
  assert.throws(() => assertRealizationBatch(ctx, copy));
}
rejectBatch((x) => { x.rows[1].rowNo = 1; });
rejectBatch((x) => { x.rows[1].rowNo = 3; });
rejectBatch((x) => { x.rows[1].accountId = 'other'; });
rejectBatch((x) => { x.rows[1].tenantId = 'other'; });
rejectBatch((x) => { x.rows[1].grossKopecks = 0; });
rejectBatch((x) => { x.rows[1].logisticsKopecks = 1; });
rejectBatch((x) => { x.rows[1].adsKopecks = 1; });
rejectBatch((x) => { x.rows[1].periodTo = x.periodFrom; });
rejectBatch((x) => { x.rows[1].raw!.report = x.report; });
rejectBatch((x) => { delete x.rows[0].raw!.report; });
rejectBatch((x) => { x.rows[1].raw!.header = x.rows[0].raw!.header; });
rejectBatch((x) => { x.rows[1].raw!.postingsBySku = []; });
rejectBatch((x) => { x.rows[1].raw!.postingsBySku = [{ ...second.posting[0], item: { sku: 123 } }]; });
rejectBatch((x) => { x.report.batch = 'different'; });
rejectBatch((x) => { x.report.totals.sales.units += 1; });
const pairOnly = prepareRealizationBatch(ctx, [pair], null);
const unverified = inspect({ report: pairOnly.report, verified: false });
const checked = pairOnly.report.checkedAt;
const denied = (saved = unverified, docs = [doc], force = false, now = checked + 1) =>
  realizationRefreshSince(docs, null, saved, force, now);
assert.equal(denied(), null);
assert.equal(denied(unverified, [doc], true), checked + 1);
assert.equal(denied(unverified, [doc], false, checked + RECHECK_MS), checked);
assert.equal(denied({ ...unverified, refreshFailed: true }), checked);
assert.throws(() => denied(stored));
assert.throws(() => denied(stored, [doc], true));
assert.throws(() => denied({ ...unverified, intact: false }));
assert.throws(() => denied(unverified, [a]));
assert.throws(() => denied(unverified, [a, b]));
const empty = inspect({ count: 0, report: null, verified: false, last: null });
assert.equal(denied(empty), 0);
assert.throws(() => denied(empty, [a, b]));
assert.equal(realizationRefreshSince([doc], balance, unverified, false, checked + 1), checked);
assert.equal(realizationRefreshSince([doc], balance, stored, false, checked + 1), null);
assert.equal(planRealizationWrite(stored, batch.report, stored.stamp), 'replay');
// Matching metadata cannot prove the stored postings or each SKU amount are intact.
// The conditional repair compares the full incoming JSONB and each column in the exact shop/month.
const statement = new PgDialect().sqlToQuery(realizationReplaySql(ctx, doc.from, split.rows));
assert.deepEqual(statement.params.slice(1), [ctx.tenantId, ctx.accountId, doc.from]);
assert.match(statement.sql, /UPDATE "ozon_realization" AS saved/);
assert.match(statement.sql, /saved\.tenant_id = \$2 AND saved\.account_id = \$3/);
assert.match(statement.sql, /saved\.period_from = \$4::timestamp AND saved\.row_no = incoming\."rowNo"/);
assert.match(statement.sql, /saved\.gross_kopecks[\s\S]*saved\.raw #-[\s\S]*IS DISTINCT FROM[\s\S]*incoming\."grossKopecks"[\s\S]*incoming\.raw #-/);
assert.doesNotMatch(statement.sql, /\b(?:DELETE|INSERT|id\s*=)\b/i);
const payload = JSON.parse(statement.params[0] as string);
assert.equal(payload[1].raw.postingsBySku[0].postingNumber, 'P-2');
assert.equal(payload[1].raw.postingsBySku[0].delivery_commission.amount, 160.02);
assert.equal(payload[1].grossKopecks, 10001);
assert.equal(planRealizationWrite(empty, pairOnly.report, null), 'replace');
assert.equal(planRealizationWrite(unverified, pairOnly.report, unverified.stamp), 'replay');
assert.throws(() => planRealizationWrite(stored, pairOnly.report, stored.stamp));
assert.throws(() => planRealizationWrite(stored, batch.report, null));
assert.throws(() => planRealizationWrite(unverified, { ...pairOnly.report, summaryCount: 0 }, unverified.stamp));
assert.throws(() => planRealizationWrite(unverified, { ...pairOnly.report, postingCount: 0 }, unverified.stamp));
assert.throws(() => planRealizationWrite(unverified, { ...pairOnly.report, to: a.to }, unverified.stamp));
assert.throws(() => planRealizationWrite(unverified, { ...pairOnly.report, checkedAt: checked - 1 }, unverified.stamp));
const now = Date.parse('2026-04-30T20:59:59.999Z');
const recent = { count: 1, intact: true, refreshFailed: false, checkedAt: now - RECHECK_MS };
assert.equal(isRealizationStale(doc.from, recent, now - 1), false);
assert.equal(isRealizationStale(doc.from, recent, now), true);
assert.equal(isRealizationStale(doc.from, recent, now + 1), false); // May in Moscow, February is historical.
assert.equal(isRealizationStale(doc.from, { ...recent, checkedAt: null }, now + 1), true);
assert.equal(isRealizationStale(doc.from, { ...recent, intact: false }, now + 1), true);
assert.equal(isRealizationStale(doc.from, { count: 0, checkedAt: null, intact: false, refreshFailed: false }, now), false);

const failed = inspect({ report: { ...report, refreshFailed: true } });
assert.equal(failed.intact, true);
assert.equal(failed.refreshFailed, true);
assert.equal(failed.checkedAt, stored.checkedAt);
assert.notEqual(failed.stamp, stored.stamp);
assert.equal(isRealizationStale(doc.from, failed, now + 1), true);
assert.equal(isRealizationStale(doc.from, { ...failed, refreshFailed: false, checkedAt: now }, now + 1), false);
assert.equal(realizationRefreshSince([doc], balance, failed, false, checked + 1), stored.checkedAt);

const accrual = { account: 'shop', sku: '100', posting: 'P-1', quantity: '2', amount: '160.02',
  currency: 'RUB', day: doc.from, sale: '200.02', bonus: '36', partners: '4', fee: '-40' };
const refund = { ...accrual, amount: '-80.01', quantity: '1', sale: '-100.01', bonus: '-18', partners: '-2', fee: '20' };
const position = {
  posting: 'P-1', sku: '100', paid: 16002, refunds: 8001, sold: 2, returned: 1, salesFee: -4000, returnFee: 2000,
  salesBonus: 3600, returnBonus: -1800, salesPartners: 400, returnPartners: -200,
};
assert.equal(checkPostingLedger([accrual, refund], [position], report.totals, balance).ok, true);
assert.equal(checkPostingLedger([accrual, refund], [{...position, refunds: 8000}], report.totals, balance).ok, false);
assert.equal(checkPostingLedger([accrual, refund], [{...position, sku: '101'}], report.totals, balance).mismatches, 2);
// Same total buyer payment, same gross, same monthly points and partner funding.
// Swapping a kopeck across shipments or across directions must still block verification.
const part = { ...accrual, amount: '80.01', quantity: '1', fee: '-20', sale: '100.01', bonus: '18', partners: '2' };
const item1 = { ...position, paid: 8001, sold: 1, salesFee: -2000, salesBonus: 1800, salesPartners: 200 };
const item2 = { ...item1, posting: 'P-2', refunds: 0, returned: 0, returnFee: 0, returnBonus: 0, returnPartners: 0 };
const sales = [part, { ...part, posting: 'P-2' }, refund];
assert.equal(checkPostingLedger(sales, [item1, item2], report.totals, balance).ok, true);
const swapped = checkPostingLedger(sales, [
  { ...item1, salesBonus: 1799, salesPartners: 201 }, { ...item2, salesBonus: 1801, salesPartners: 199 },
], report.totals, balance);
assert.equal(swapped.printOk && swapped.balanceOk, true);
assert.equal(swapped.mismatches, 2);
assert.equal(swapped.ok, false);
for (const change of [
  { returnPartners: -201 }, { returnBonus: -1799 }, { salesPartners: 399 }, { salesBonus: 3601 },
  { salesBonus: 3601, returnBonus: -1801, salesPartners: 399, returnPartners: -199 },
]) assert.equal(checkPostingLedger([accrual, refund], [{ ...position, ...change }], report.totals, balance).mismatches, 1);
const malformed = checkPostingLedger([
  ...sales, { ...part, sku: null, currency: null, quantity: null, amount: null },
], [item1, item2], report.totals, balance);
assert.equal(malformed.invalid, 1);
assert.equal(malformed.ok, false);
const withReversal = checkPostingLedger([
  accrual, refund, part, { ...refund, delivery: '1.00', deliveryCurrency: 'RUB' },
], [position], report.totals, balance);
assert.equal(withReversal.ok, true);
assert.equal(withReversal.reversedUnits, 1);
const zeroPayment = { ...part, amount: '0', sale: '100', partners: '0', bonus: '100' };
const zeroRefund = { ...zeroPayment, sale: '-100', bonus: '-100', fee: '20' };
const zeroReversal = { ...zeroRefund, delivery: '1.00', deliveryCurrency: 'RUB' };
const zeroCheck = checkPostingLedger([zeroPayment, zeroRefund, zeroReversal], [], null, null);
assert.equal(zeroCheck.invalid, 0);
assert.equal(zeroCheck.sales.units, 0);
assert.equal(zeroCheck.returns.units, -1);
assert.equal(zeroCheck.returns.bonus, -10000);
assert.equal(zeroCheck.reversedUnits, 1);
assert.equal(checkPostingLedger([{ ...zeroReversal, deliveryCurrency: 'KZT' }], [], null, null).invalid, 1);
const freight = { ...part, commissionMissing: true, amount: null, currency: null, delivery: '-12', deliveryCurrency: 'RUB' };
assert.equal(checkPostingLedger([freight], [], null, null).invalid, 0);
assert.equal(checkPostingLedger([{ ...freight, delivery: '' }], [], null, null).invalid, 1);
const serviceBonus = { ...part, amount: '100', sale: '100', bonus: '5', partners: '0' };
assert.equal(checkPostingLedger([serviceBonus], [], null, null).discount.credit, 500);
for (const saleCommission of ['-20', '0']) {
  const old = checkPostingLedger([{ ...serviceBonus, saleCommission }], [], null, null);
  assert.equal(old.discount.count, 0);
  assert.equal(old.sales.net, 8000);
}
assert.equal(checkPostingLedger([{ ...serviceBonus, saleCommission: null }], [], null, null).discount.credit, 500);
assert.equal(checkPostingLedger([{ ...serviceBonus, sale: '105' }], [], null, null).discount.count, 0);

const check = reconcileServices([{ code: 'Acquiring', count: 2, debit: -1011, credit: 11 }], balance);
assert.equal(check[0].checked, true);
assert.equal(reconcileServices([], balance)[0].checked, false);
assert.equal(reconcileServices([{ code: 'NewType', count: 1, debit: 0, credit: 0 }], null)[0].checked, false);

const entry = (code: string, debit: number) => ({ code, debit, credit: 0, count: 1 });
const service = (name: string, amount: number) => ({ name, amount });
const fees = reconcileServices([
  entry('Drop-Off', -300), entry('Drop-Off Agent', -200), entry('Код 101', -70), entry('Без кода', -60),
  entry('Agent', -40), entry('SellerReturns', -15), entry('SellerReturnDelivery', -35),
], { ...balance, services: [
  service('drop_off_processing', -300), service('drop_off_processing_by_partners', -200),
  service('ozon_warehouse_pickup_assortment', -15), service('seller_return_delivery', -35),
] });
assert.deepEqual(fees.map((f) => [f.code, f.net, f.checked]), [
  ['Drop-Off', -300, true], ['Drop-Off Agent', -200, true], ['Код 101', -70, false], ['Без кода', -60, false],
  ['SellerReturns SellerReturnDelivery', -50, true], ['Agent', -40, false],
]);
assert.equal(checkPostingLedger([accrual, refund], [{ ...position, sold: Number.NaN }], report.totals, balance).invalid, 1);

async function testLifecycle() {
  const since = Date.now();
  const cutoffs: number[] = [];
  const recovered = await retryCachedMismatch(0, since + 5000, async (earliest) => {
    cutoffs.push(earliest);
    return prepareRealizationBatch(ctx, [{ ...pair, reused: !earliest }], earliest ? balance :
      { ...balance, sales: { ...balance.sales, paid: balance.sales.paid + 1 } });
  });
  assert.equal(cutoffs.length, 2);
  assert.ok(cutoffs[1] >= since);
  assert.equal(recovered.report.key, batch.report.key);
  for (const err of [new Error('network'), new CachedReportMismatch('content')]) {
    let calls = 0;
    await assert.rejects(() => retryCachedMismatch(0, since + 5000, async () => { calls++; throw err; }), err);
    assert.equal(calls, err instanceof CachedReportMismatch ? 2 : 1);
  }
  // No network on expired jobs. An in-flight retry delay also respects the same deadline.
  const realFetch = global.fetch;
  let requests = 0;
  global.fetch = async () => { requests++; return new Response('retry', { status: 503 }); };
  try {
    const client = (deadlineAt: number) => new OzonClient({ clientId: 'fake', apiKey: 'fake', deadlineAt });
    await assert.rejects(() => client(Date.now() - 100).post('/demo', {}), /истекло/);
    assert.equal(requests, 0);
    await assert.rejects(() => client(Date.now() + 90).post('/demo', {}), { name: 'TimeoutError' });
    assert.equal(requests, 1);
  } finally {
    global.fetch = realFetch;
  }

  const url = 'https://ir-25.ozone.ru/example.csv';
  assert.ok(allowedReportUrl(url));
  for (const address of ['http://ir.ozone.ru/report', 'https://ir.ozone.ru.example.org/',
    'https://bad:host@ir.ozone.ru/', 'https://ir.ozone.ru:3000/', 'http://127.0.0.1/']) {
    await assert.rejects(() => downloadFinanceFile(address, async () => { assert.fail('unexpected network'); }));
  }
  await assert.rejects(() => downloadFinanceFile(url, async () => new Response('x', { headers: { 'content-length': '35000000' } })));
  // A prefix ending on a CSV row boundary can pass the CSV parser. Reject it at the transport boundary.
  for (const init of [
    { status: 206 }, { headers: { 'content-range': 'bytes 0-2/100' } }, { headers: { 'content-length': '4' } },
    { headers: { 'content-length': '2' } }, { headers: { 'content-length': 'bad' } },
  ] as ResponseInit[]) await assert.rejects(() => downloadFinanceFile(url, async () => new Response('csv', init)));
  for (const headers of [
    { 'content-length': '4' }, { 'content-length': '25', 'content-encoding': 'gzip' },
  ] as HeadersInit[]) {
    const file = await downloadFinanceFile(url, async () => new Response('ёж', { headers }));
    assert.equal(file.text, 'ёж');
  }
  await assert.rejects(() => downloadFinanceFile(url, async () => { throw new Error('signed data'); }), (e) => !String(e).includes('signed data'));
  let invalid = false;
  let infoTimes: { created_at?: string; expires_at?: string } = {};
  let created = 0;
  let polls = 0;
  const fake = { async post(path: string, body: { code?: string; number?: string }) {
    if (path === '/v1/report/list') return { result: { reports: [] } };
    if (path.endsWith('/create')) {
      assert.equal(body.number, 'A');
      created++;
      return { code: path.includes('/posting/') ? 'posting' : 'summary' };
    }
    assert.equal(path, '/v1/report/info');
    return { result: {
      ...infoTimes, code: body.code, file: `${url}?${body.code}`, status: polls++ < 2 ? 'processing' : 'success',
      report_type: 'finance_realization_number' + (body.code === 'posting' ? '_posting' : ''),
      additional_data: Object.entries({ Number: invalid ? 'other' : 'A', StartDate: doc.from, StopDate: doc.to,
        CurrencySysName: 'RUB' }).map(([key, value]) => ({ key, value })),
    } };
  } } as Pick<OzonClient, 'post'>;
  const run = (deadline = Date.now() + 5_000, earliest = 0) => getNumberedReports(fake, doc, deadline, earliest,
    async (file) => ({ version: 'demo', text: csv(file.endsWith('posting') ? 'posting' : 'summary') }),
    async () => undefined);
  assert.equal((await run()).posting.length, 1);
  assert.equal(created, 2);
  assert.equal(polls, 4);
  await assert.rejects(() => run(0));
  assert.equal(created, 2);
  const cutoff = Date.now();
  const expired = new Date(cutoff - 60_000).toISOString();
  infoTimes = { created_at: expired };
  await assert.rejects(() => run(undefined, cutoff), /устаревший/);
  infoTimes = { expires_at: expired };
  await assert.rejects(() => run(), /устаревший/);
  infoTimes = { created_at: new Date(Math.floor(cutoff / 1000) * 1000).toISOString() };
  assert.equal((await run(undefined, cutoff)).posting.length, 1);
  invalid = true;
  await assert.rejects(() => run());
  const existing = (kind: ReportKind) => ({
    code: kind, status: 'success', report_type: 'finance_realization_number' + (kind === 'posting' ? '_posting' : ''),
    created_at: new Date(Date.now() - 1000).toISOString(), expires_at: new Date(Date.now() + 600_000).toISOString(),
    file: url + '?' + kind, additional_data: Object.entries({
      Number: doc.number, StartDate: doc.from, StopDate: doc.to, CurrencySysName: 'RUB',
    }).map(([key, value]) => ({ key, value })),
  });
  const fillers = (page: number) => Array.from({ length: 100 }, (_, i) => ({
    code: page + '-' + i, status: 'success', report_type: 'another_report',
  }));
  const pages: number[] = [];
  let duplicateRequests = 0;
  const fromHistory = (listPage: (page: number) => { reports: unknown[]; total?: number }, malformed = false) => {
    const cached = { async post(path: string, body: { page: number; page_size: number; code: ReportKind }) {
      if (path === '/v1/report/list') {
        pages.push(body.page);
        assert.equal(body.page_size, 100);
        return { result: listPage(body.page) };
      }
      if (path !== '/v1/report/info') {
        duplicateRequests++;
        assert.fail('Must not generate an already available or unconfirmed report');
      }
      return { result: existing(body.code) };
    } } as Pick<OzonClient, 'post'>;
    return getNumberedReports(cached, doc, Date.now() + 5_000, 0,
      async (file) => ({ version: 'cached', text: malformed ? 'broken' : csv(file.endsWith('posting') ? 'posting' : 'summary') }),
      async () => undefined);
  };
  const ready = [existing('summary'), existing('posting')];
  await assert.rejects(() => fromHistory(() => ({ reports: ready }), true), CachedReportMismatch);
  assert.deepEqual(pages.splice(0), [1]);
  const pending = { ...ready[0], status: 'processing', additional_data: [] };
  for (const bad of [
    { ...pending, code: undefined }, { ...pending, code: ' ' }, { ...pending, status: '' },
    { ...pending, status: 'undetermined' }, { ...ready[0], additional_data: [] },
    { ...pending, created_at: 'bad' }, { ...pending, created_at: undefined },
    { ...ready[0], expires_at: 'bad' }, { ...pending, report_type: null },
  ]) {
    await assert.rejects(() => fromHistory(() => ({ reports: [bad, ready[1]] })), /очеред/);
    assert.equal(duplicateRequests, 0);
    assert.deepEqual(pages.splice(0), [1]);
  }
  await fromHistory(() => ({ reports: [{ report_type: 'other_kind' }, ...ready] }));
  assert.deepEqual(pages.splice(0), [1]);
  let pendingSeen = false;
  await fromHistory(() => {
    const reports = pendingSeen ? ready : [pending, ready[1]];
    pendingSeen = true;
    return { reports };
  });
  assert.deepEqual(pages.splice(0), [1, 1]);
  assert.equal(duplicateRequests, 0);
  assert.equal((await fromHistory((n) => ({ total: 102, reports: n === 1 ? fillers(n) : ready }))).version, 'cached');
  assert.deepEqual(pages.splice(0), [1, 2]);
  await fromHistory((n) => ({ total: 2, reports: [ready[n - 1]] }));
  assert.deepEqual(pages.splice(0), [1, 2]);
  await fromHistory((n) => ({ reports: n === 1 ? fillers(n) : ready }));
  assert.deepEqual(pages.splice(0), [1, 2]);
  await assert.rejects(() => fromHistory(() => ({ total: 101, reports: fillers(1) })));
  assert.deepEqual(pages.splice(0), [1, 2]);
  await assert.rejects(() => fromHistory(() => ({ total: 1, reports: [] })));
  assert.deepEqual(pages.splice(0), [1]);
  await assert.rejects(() => fromHistory((n) => ({ total: 500000, reports: fillers(n) })));
  assert.ok(pages.length > 0 && pages.length <= 20);
  assert.equal(duplicateRequests, 0);
  console.log('OK · numbered documents, two exports, balance, signed services and shipment ledger');
}
void testLifecycle().catch((err) => { console.error(err); process.exitCode = 1; });
