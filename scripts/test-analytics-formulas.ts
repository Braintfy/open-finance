// PURPOSE: Offline regression for missing Ozon links, scoped formulas, money and both XLSX exports.
import assert from 'node:assert/strict';
import { stockSource } from '../src/lib/blocks/stock-sources';
import { configuredInput, configuredStockTotal, liveOnly } from '../src/lib/blocks/source-values';
import { read } from 'xlsx';
import { sourcePeriodLabel, previewSourceValue } from '../src/components/blocks/settings/source-field-label';
import type { SourcePage } from '../src/components/blocks/settings/types';
import type { BlockDef, BlockInstance, BlockDependencies } from '../src/lib/blocks/types';
import { OZON_DASHBOARD } from '../src/lib/blocks/analytics-layout';
import {
  dashboardPeriodSearch, dashboardPeriodSelector, effectiveOzonConfig, periodScope, pagePeriodKey, storedSourcePeriods,
} from '../src/lib/blocks/analytics-period';
import { dependencyValues, sourcePage } from '../src/lib/blocks/computed-values';
import { formulaSourceFields } from '../src/lib/blocks/formula-sources';
import { formulaValues, formulaRefs, linkSnapshot, needsSourcePage, linkedPagesNeeded, type FormulaValues } from '../src/lib/blocks/source-values';
import { evaluateExcelCell, evaluateSheet } from '../src/lib/blocks/sheet-formulas';
import { excelCellAdapter } from '../src/lib/blocks/import-export/adapters/excel-cell';
import { customDataAdapter } from '../src/lib/blocks/import-export/adapters/custom-data';
import { evalSingleFormula } from '../src/lib/unit-economics/store-formula';
import { evaluateAllCells, evalFormulaVars, simpleMathEval, type FormulaEvalContext } from '../src/lib/blocks/custom-data-formulas';
import { formulaSheet, sheetAdapter } from '../src/lib/blocks/import-export/adapters/sheet';

// Production CSP blocks dynamic code. Missing operands must stay missing, even after substitution.
assert.equal(evalFormulaVars('a * 4', { a: 3 }), 12);
assert.equal(evalFormulaVars('(a + b) * 0,13', { a: 60, b: 40 }), 13);
assert.equal(evalFormulaVars('a + b', { a: 5 }), null);
assert.equal(evalFormulaVars('a + b', { a: 5, b: 0 }), 5);
assert.equal(evalFormulaVars('2**3**2', {}), 512);
assert.equal(evalFormulaVars('2**(-2)', {}), 0.25);
assert.equal(evalFormulaVars('-3 * (-2) + 8%3', {}), 8);
assert.equal(evalFormulaVars('aa / a - 2 - 1', { a: 2, aa: 10 }), 2);
assert.equal(evalFormulaVars('a+1e-7', { a: 1e-7 }), 2e-7);
assert.equal(simpleMathEval('1,2 + .3'), 1.5);
assert.equal(simpleMathEval('1 + 2 * 3 / 2'), 4);
for (const bad of ['1/0', '1 / 0 ** 2', '0/0', '3%0', '3+', '1,2,3', '1 2', '1 abc', '()', '2(2)',
  '(1', '1)', '2/*3*/+4', '1e999', 'a + b', 'toString', 'a()', '('.repeat(120) + '2' + ')'.repeat(120),
  '1'.repeat(65537)]) assert.equal(simpleMathEval(bad), null);
assert.equal(evalSingleFormula('=cost * 0,13', { cost: 100 }), 13);
assert.equal(evalSingleFormula('=2**3+8%3', {}), 10);
assert.equal(evaluateExcelCell('=2,5*4', {}).value, 10);
assert.equal(evaluateExcelCell('=1+25%', {}).value, 1.25);

const configured = { inputs: { stock: 5, price: 3.25 }, bindings: { price: { mode: 'block_ref' } } };
assert.equal(configuredInput(configured, 'price'), null);
assert.equal(configuredInput(configured, 'stock'), 5);
assert.equal(configuredStockTotal([configured, {}], 'inputs'), null);
assert.equal(configuredStockTotal([{ values: { stock: '=A1' } }], 'values'), null);
assert.equal(configuredStockTotal([{ values: { stock: 0 } }], 'values'), 0);

// Warehouse amounts are raw kopecks. Current and cross-page publishers share units and missing markers.
for (const key of ['balances', 'docs', 'gaps', 'quick-entry', 'expiry']) {
  const entry = stockSource('stock.' + key, null);
  assert.ok(entry.fields.length > 1);
  for (const field of entry.fields) {
    assert.equal(field.value, null);
    assert.equal(entry.values[field.name], field.value);
    assert.equal(entry.published.__money.split(',').includes(field.name), field.format === 'money');
    assert.ok(entry.published.__labels.split(',').includes(field.name + '=' + field.label));
  }
  assert.equal(liveOnly('warehouse:default-stock-' + key + '.value'), true);
}
const balances = { rows: [{ totalQty: 3, ledgerQty: 2 }], totals: { totalQty: 3, totalValueKopecks: 12345, ledgerValueKopecks: 8230, unmatchedCount: 0, noCostCount: 0 } };
assert.equal(stockSource('stock.balances', balances).values.value, 12345);
for (const data of [
  { ...balances, truncated: true }, { ...balances, rows: [{ ledgerQty: -1, totalQty: 2 }] },
  { ...balances, totals: { ...balances.totals, noCostCount: 1 } },
  { ...balances, totals: { ...balances.totals, unmatchedCount: 1 } },
]) assert.equal(stockSource('stock.balances', data).values.value, null);
const expiry = stockSource('stock.expiry', { totals: { valueKopecks: 340, noCostCount: 2, expiredCount: 1 } });
assert.equal(expiry.values.value, null);
assert.equal(expiry.values.expiredCount, 1);
const docs = { totals: { purchasesKopecks: 0, docsCount: 0, lossKopecks: 600, mpShortageKopecks: 175 }, rows: [{ status: 'draft' }, { status: 'posted', reversesDocId: 'doc' }] };
assert.equal(stockSource('stock.docs', docs).values.otherLossKopecks, 425);
assert.equal(stockSource('stock.docs', docs, { showReversals: false }).values.rowsCount, 1);
assert.equal(stockSource('stock.quick-entry', docs).values.draftsCount, 1);
assert.equal(stockSource('stock.quick-entry', { ...docs, rows: Array(200).fill(docs.rows[0]) }).values.draftsCount, null);
assert.equal(stockSource('stock.quick-entry', docs).values.value, 0);
const gaps = { totals: { gapsCount: 2, quarantineRevenueKopecks: -404, unlinkedCount: 1 } };
assert.equal(stockSource('stock.gaps', gaps).values.value, null);
assert.equal(stockSource('stock.gaps', { ...gaps, salesComplete: false }).values.gapsCount, null);
assert.equal(stockSource('stock.gaps', { ...gaps, salesComplete: true }).values.value, -404);
assert.equal(stockSource('stock.gaps', { ...gaps, salesComplete: true, truncated: { unmatched: true } }).values.gapsCount, null);

assert.equal(sourcePeriodLabel('custom:2026-02-01:2026-02-28'), '01.02.2026 – 28.02.2026');
assert.equal(sourcePeriodLabel('custom::'), 'Период не задан');
assert.equal(previewSourceValue({ name: 'drr', label: 'ДРР %', format: 'number', value: 3.156565656565 }, true), '3,16');
assert.equal(previewSourceValue({ name: 'drr', label: 'ДРР %', format: 'number', value: null }, true), '—');
assert.equal(previewSourceValue({ name: 'ads', label: 'Расход', format: 'money', value: 315 }, true).replace(/\s/g, ''), '3,15₽');
const id = 'mp-ozon-kpi';
const revenue = id + '.revenue';
const scoped = OZON_DASHBOARD + ':' + revenue;
const qty = 'mp-ozon-kpi.orders';
const uuid = '11111111-2222-4333-8444-555555555555';
const cash = '__virtual:cashflow.kpi.income.current';

function page(pageKey: string, amount: number | null): SourcePage {
  return {
    pageKey, pageLabel: 'Test',
    blocks: [{
      pageKey, pageLabel: 'Test', blockId: id, typeLabel: 'KPI', category: 'Test', label: 'Test',
      fields: [{ name: 'value', value: amount, label: 'Total' }, { name: 'revenue', value: amount, label: 'Sales' }],
    }],
  };
}

const remote = page(OZON_DASHBOARD, 12345);
const other = page('other', 98765);
assert.equal(linkSnapshot(scoped, remote.blocks[0], remote.blocks[0].fields[1], 'other'), null);
assert.equal(linkSnapshot('external.x', other.blocks[0], other.blocks[0].fields[1], 'other'), 98765);
const saved = { [scoped]: 99999, [revenue]: 88888, [uuid]: 77, 'external.x': 90, [cash]: 123 };
const local = formulaValues({ [id]: 0, [revenue]: null }, [other, remote], saved, OZON_DASHBOARD);
assert.equal(local[scoped], null);
assert.equal(local[OZON_DASHBOARD + ':' + id + '.value'], 0);
assert.equal(local[id + '.value'], 0);
assert.equal(local['other:' + revenue], 98765);
assert.equal(local[cash], 123);
assert.equal(formulaValues({ [cash]: 0 }, [], saved, 'cashflow')[cash], 0);
assert.equal(formulaValues({}, [], saved)['external.x'], 90);
assert.equal(formulaValues({}, [], saved)[uuid], null);
const deleted = formulaValues({}, [remote], saved, OZON_DASHBOARD, true);
assert.equal(deleted[revenue], null);
assert.equal(deleted[scoped], null);
assert.equal(formulaValues({}, [remote], {}, 'another')[revenue], undefined);
assert.equal(formulaValues({}, [other, remote], {}, OZON_DASHBOARD)[revenue], 12345);
assert.equal(formulaValues({}, [page(OZON_DASHBOARD, null)], saved, 'another')[scoped], null);
assert.equal(formulaValues({}, [], saved, 'another')[scoped], null);
assert.equal(needsSourcePage('=@' + scoped, 'another'), true);
assert.equal(needsSourcePage('=@' + scoped, OZON_DASHBOARD), false);
assert.equal(needsSourcePage('=@' + cash, 'another'), false);
assert.equal(needsSourcePage('="@' + scoped + '"', 'another'), false);

// Single shop, one SKU, one day. 123.45 ₽ paid, 12.30 ₽ refunded, −2.00 ₽ ad correction.
const links = formulaValues({
  [revenue]: 12345, [qty]: 1, [id + '.refundsRub']: 1230, [id + '.ads']: -200,
  [id + '.__money']: 'revenue,refundsRub,ads', 'sku-2': 55, sku: 12,
}, [], saved, OZON_DASHBOARD);
const net = '=@' + scoped + '-@mp-ozon-kpi.refundsRub-@mp-ozon-kpi.ads';
assert.deepEqual(formulaRefs(net, links), [scoped, id + '.refundsRub', id + '.ads']);
assert.deepEqual(formulaRefs(net + '-100'), [scoped, id + '.refundsRub', id + '.ads']);
assert.deepEqual(formulaRefs('=@' + uuid + '-@' + scoped + '-100'), [uuid, scoped]);
assert.deepEqual(evaluateExcelCell(net, links), { value: 11315, money: true });
assert.equal(evaluateExcelCell('=@' + scoped + '-100', links).value, 12245);
assert.deepEqual(evaluateExcelCell('=@' + qty + '-1', links), { value: 0, money: false });
assert.equal(evaluateExcelCell('=@sku-2-5', links).value, 50);
assert.equal(evaluateExcelCell('=SUM(@' + scoped + ',5)', links).value, 12350);
assert.equal(evaluateExcelCell('="A @' + revenue + '"', links).value, 'A @' + revenue);
assert.equal(evaluateExcelCell('=2**3', {}).value, 8);
assert.equal(evaluateExcelCell('=8%3', {}).value, 2);
assert.equal(evaluateExcelCell('=1+2', {}).value, 3);
assert.equal(evaluateExcelCell('', {}).value, '');
assert.equal(evaluateExcelCell('=@' + scoped, deleted).value, null);
assert.equal(evaluateExcelCell('=@' + scoped, {}).value, null);
assert.equal(evaluateExcelCell('=@' + scoped, { [scoped]: 0 }).value, 0);
assert.equal(evaluateExcelCell('=@' + cash + '-1', { ...local, [cash]: 501 }).value, 500);

const cells = [['=B1+1', '=@' + scoped + '-100', '=SUM(A1:B1)', '=C1/2'], ['', '=A2+2', '0', '=SUM(A2:C2)']];
const gap = evaluateSheet(cells, deleted);
for (const key of ['A1', 'B1', 'C1', 'D1']) assert.equal(gap.values.get(key), null);
assert.equal(gap.values.get('A2'), '');
assert.equal(gap.values.get('B2'), 2);
assert.equal(gap.values.get('C2'), 0);
assert.equal(gap.values.get('D2'), 2);
assert.equal(gap.sum, null);
assert.equal(gap.count, 3);
assert.equal(gap.evaluate('=SUM(A1:D2)').value, null);
assert.equal(evaluateSheet([['=SUM(A1:A1)']], {}).values.get('A1'), null);
const clear = evaluateSheet(cells, links);
assert.equal(clear.values.get('A1'), 12246);
assert.equal(clear.values.get('C1'), 24491);
assert.equal(clear.values.get('D1'), 12245.5);
for (const key of ['A1', 'B1', 'C1', 'D1']) assert(clear.moneyCells.has(key));
assert.deepEqual(clear.evaluate('=D1-100'), { value: 12145.5, money: true });
assert.equal(evaluateSheet([['2', '=@' + scoped + '-A1']], links).values.get('B1'), 12343);
assert.equal(evaluateSheet([['=SUM(B:B)', '=20'], ['', '=10']], {}).values.get('A1'), 30);
assert.deepEqual(evaluateExcelCell('=@' + qty + '-1', { [qty]: 5 }, { [qty]: false }), { value: 4, money: false });

// A ratio of two money fields has no currency, even through A1 cells or arithmetic.
const spend = id + '.ads';
const amounts = formulaValues({ [revenue]: 10000, [spend]: 2000, [qty]: 4,
  [id + '.__money']: 'revenue,ads' }, [], {}, OZON_DASHBOARD);
const drr = '=@' + spend + '/@' + revenue + '*100';
assert.deepEqual(evaluateExcelCell(drr, amounts), { value: 20, money: false });
assert.deepEqual(evaluateExcelCell('=100*(@' + scoped + '-@' + spend + ')/@' + scoped, amounts), { value: 80, money: false });
assert.deepEqual(evaluateExcelCell('=@' + revenue + '/@' + qty, amounts), { value: 2500, money: true });
assert.deepEqual(evaluateExcelCell('=@' + revenue + '*2/100', amounts), { value: 200, money: true });
const ratios = evaluateSheet([['=@' + spend, '=@' + revenue, '=100*A1/B1', '=100*(A1+B1)/SUM(B1)', '=B1/2']], amounts);
assert.deepEqual([...ratios.moneyCells], ['A1', 'B1', 'E1']);
assert.equal(ratios.values.get('C1'), 20);
assert.equal(ratios.values.get('D1'), 120);
assert.equal(ratios.evaluate('=A1/B1*100').money, false);

function exportSheet(type: 'sheet' | 'excel.cell', liveValues?: FormulaValues) {
  const config = { value: cells[0][1], cells, blockRefs: saved, headerCells: [{ label: 'Total', value: cells[0][1] }] };
  const instance: BlockInstance = { id: 'test', type, x: 0, y: 0, w: 4, h: 3, config };
  const adapter = type === 'sheet' ? sheetAdapter : excelCellAdapter;
  const bytes = adapter.exportXlsx!(instance, { type } as BlockDef, { liveValues });
  const book = read(bytes, { type: 'array', cellFormula: true });
  return book.Sheets[book.SheetNames[0]];
}

for (const type of ['sheet', 'excel.cell'] as const) {
  const key = type === 'sheet' ? 'B1' : 'A1';
  for (const input of [undefined, { [scoped]: null }]) {
    const ws = exportSheet(type, input);
    assert.equal(ws[key].f, 'NA()-100');
    assert.equal(ws[key].w, '#N/A');
    if (type === 'sheet') {
      assert.equal(ws.A1.w, '#N/A');
      assert.equal(ws.C1.w, '#N/A');
      assert.equal(ws.D1.f, 'C1/2');
      assert.equal(ws.D1.w, '#N/A');
      assert.equal(ws.A2, undefined);
      assert.equal(ws.B2.v, 2);
    }
  }
  const ws = exportSheet(type, links);
  assert.equal(ws[key].f, '12345-100');
  assert.equal(ws[key].v, 12245);
  assert.equal(exportSheet(type, { [scoped]: 0 })[key].v, -100);
}
assert.equal(formulaSheet(cells, links).B1.f, '12345-100');
assert.equal(cells[0][1], '=@' + scoped + '-100');

// Shrink the grid in settings without erasing the hidden input matrix.
// Both hidden links and hidden literals stay out of the data sheet.
const smallGrid = { rows: 1, cols: 1, cells: [['=SUM(B1:B2)', '=@' + scoped], ['=@' + scoped, '400']] };
assert.equal(linkedPagesNeeded('sheet', smallGrid, 'dashboard'), false);
const smallSheet: BlockInstance = { id: 'trim', type: 'sheet', x: 0, y: 0, w: 4, h: 3, config: smallGrid };
const file = sheetAdapter.exportXlsx!(smallSheet, { type: 'sheet' } as BlockDef, { liveValues: links });
const smallData = read(file, { type: 'array', cellFormula: true }).Sheets.Data;
assert.equal(smallData.A1.f, 'SUM(B1:B2)');
for (const address of ['A2', 'B1', 'B2']) assert.equal(smallData[address], undefined);
assert.equal(smallGrid.cells[0][1], '=@' + scoped);

// Calculated aggregates cannot turn partial coverage into zero or treat percentages as money.
const selected = [{ blockId: id, field: 'revenue' }, { blockId: id, field: 'ads' }];
function aggregate(aggregation: BlockDependencies['aggregation'], amount: number | null, money = true, formulaExpression?: string) {
  return dependencyValues({ sources: selected, aggregation, formulaExpression }, (ref) => ref.field === 'revenue'
    ? { value: 10000, money: true } : { value: amount, money });
}
for (const mode of ['sum', 'avg', 'min', 'max', 'median', 'variance', 'formula'] as const) {
  const gap = aggregate(mode, null);
  assert.equal(gap.value, null, mode);
  assert.equal(gap.missing, 1);
}
assert.equal(aggregate('count', null).value, 1);
assert.equal(aggregate('first', null).value, 10000);
assert.equal(aggregate('last', null).value, 10000);
assert.equal(aggregate('sum', 0).value, 10000);
assert.equal(aggregate('sum', 4, false).value, null);
assert.equal(aggregate('sum', 4, false).mixed, true);
assert.equal(aggregate('formula', null, true, 'a-b').value, null);
assert.equal(aggregate('formula', 4, false, 'a/b').money, true);
assert.equal(aggregate('formula', 4, false, 'a/b').value, 2500);
assert.equal(aggregate('formula', 2000, true, '100*b/a').money, false);
assert.equal(aggregate('formula', 2000, true, '100*b/a').value, 20);
assert.equal(sourcePage('current', 'dashboard'), undefined);
assert.equal(sourcePage('dashboard', 'dashboard'), undefined);
assert.equal(sourcePage('board-1', 'dashboard'), 'board-1');
assert.deepEqual(evaluateExcelCell('=@volume', { volume: 5, 'volume.__money': '' }, { volume: true }),
  { value: 5, money: false });
assert.deepEqual(evaluateExcelCell('=@volume', { volume: 500 }, { volume: true }),
  { value: 500, money: true });

// Export receives the identical resolved map used by the visible page. An open
// source picker must never replace an explicitly missing local value.
const remotePage = page(OZON_DASHBOARD, 12345);
remotePage.blocks[0].category = 'Аналитика Ozon';
remotePage.blocks[0].fields.forEach((f) => { f.format = 'money'; });
remotePage.blocks[0].fields.push({ name: 'orders', label: 'Units', format: 'number', value: 3 });
const remoteValues = formulaValues({ [revenue]: 99 }, [remotePage], saved, 'dashboard', true);
const localValues = formulaValues({ [revenue]: 7500 }, [remotePage], saved, OZON_DASHBOARD, true);
for (const type of ['sheet', 'excel.cell'] as const) {
  const key = type === 'sheet' ? 'B1' : 'A1';
  assert.equal(exportSheet(type, remoteValues)[key].v, 12245);
  assert.equal(exportSheet(type, localValues)[key].v, 7400);
  assert.equal(exportSheet(type, formulaValues({}, [], saved, 'dashboard', true))[key].w, '#N/A');
}
assert.equal(linkedPagesNeeded('excel.cell', { value: '=@' + scoped }, 'dashboard'), true);
assert.equal(linkedPagesNeeded('excel.cell', { value: '=@' + scoped }, OZON_DASHBOARD), false);
assert.equal(linkedPagesNeeded('sheet', { cells }, 'dashboard'), true);
assert.equal(linkedPagesNeeded('sheet', { headerCells: [{ value: '=@' + scoped }] }, 'dashboard'), true);
assert.equal(linkedPagesNeeded('sheet', { cells: [['=@' + id]] }, 'dashboard'), false);
assert.equal(evaluateExcelCell('=@' + OZON_DASHBOARD + ':' + qty, remoteValues).money, false);

const linked: FormulaEvalContext = {
  rows: [{ id: 'item', label: 'SKU', cells: {
    paid: { ref: scoped, v: 99999, isMoney: true },
    net: { v: '=@' + scoped + '-20' },
    nested: { v: '=SUM(A1:B1)' },
    share: { v: '=100*A1/B1' },
  } }],
  columns: [
    { id: 'paid', label: 'Paid', format: 'rubles' }, { id: 'net', label: 'Net', format: 'rubles' },
    { id: 'nested', label: 'Nested', format: 'rubles' }, { id: 'share', label: 'Share', format: 'percent' },
  ],
};
assert.equal(linkedPagesNeeded('custom.data', { rows: linked.rows }, 'dashboard'), true);
assert.equal(linkedPagesNeeded('custom.data', { rows: linked.rows }, OZON_DASHBOARD), false);
const liveCustom = evaluateAllCells({ ...linked, liveValues: remoteValues });
assert.equal(liveCustom.get('A1')?.value, 123.45);
assert.equal(liveCustom.get('B1')?.value, 103.45);
assert.equal(liveCustom.get('C1')?.value, 226.9);
assert.equal(liveCustom.get('D1')?.money, false);
const zeroCustom = evaluateAllCells({ ...linked, liveValues: { [scoped]: 0, [OZON_DASHBOARD + ':' + id + '.__money']: 'revenue' } });
assert.equal(zeroCustom.get('A1')?.value, 0);
assert.equal(zeroCustom.get('B1')?.value, -20);
function exportedCustom(liveValues: FormulaValues, config = linked) {
  const type = 'custom.data';
  const instance: BlockInstance = { id: 'test', type, x: 0, y: 0, w: 4, h: 3, config: { ...config } };
  const bytes = customDataAdapter.exportXlsx!(instance, { type } as BlockDef, { liveValues });
  const book = read(bytes, { type: 'array', cellFormula: true });
  return book.Sheets[book.SheetNames[0]];
}
const customFile = exportedCustom(remoteValues);
assert.equal(customFile.B2.v, 123.45);
assert.equal(customFile.C2.f, '123.45-20');
assert.equal(customFile.C2.v, 103.45);
assert.equal(customFile.D2.f, 'SUM(B2:C2)');
assert.equal(customFile.D2.v, 226.9);
for (const liveValues of [{}, { [scoped]: null }]) {
  const cache = evaluateAllCells({ ...linked, liveValues });
  for (const addr of ['A1', 'B1', 'C1', 'D1']) {
    assert.equal(cache.get(addr)?.value, null);
    assert.equal(cache.get(addr)?.missing, true);
  }
  const ws = exportedCustom(liveValues);
  for (const addr of ['B2', 'C2', 'D2', 'E2']) assert.equal(ws[addr].w, '#N/A');
}
assert.equal(linked.rows[0].cells.paid?.v, 99999);

// A custom intermediary may have a generic ID. A currently missing field
// still wins over a saved snapshot, whereas a live zero is valid.
const intermediate = 'dashboard:orders-view.item.net';
const chain: FormulaEvalContext = {
  columns: linked.columns.slice(0, 2),
  rows: [{ id: 'chain', label: 'Chain', cells: {
    paid: { ref: intermediate, v: 99999, isMoney: true }, net: { v: '=A1+1' },
  } }],
};
for (const paid of [null, 0, 1005]) {
  const liveValues = { [intermediate]: paid, 'dashboard:orders-view.__money': 'item.net' };
  const cache = evaluateAllCells({ ...chain, liveValues });
  const ws = exportedCustom(liveValues, chain);
  assert.equal(cache.get('A1')?.value, paid === null ? null : paid / 100);
  assert.equal(cache.get('B1')?.value, paid === null ? null : paid / 100 + 1);
  if (paid === null) {
    assert.equal(ws.B2.w, '#N/A');
    assert.equal(ws.C2.w, '#N/A');
  } else {
    assert.equal(ws.B2.v, paid / 100);
    assert.equal(ws.C2.v, paid / 100 + 1);
  }
}

// Dashboard selections travel in one bounded query. Dates and pinned blocks never cross pages.
const month = { preset: 'custom', customFrom: '2026-11-01', customTo: '2026-11-30' } as const;
const search = dashboardPeriodSearch(month, { preset: '7d' });
const select = dashboardPeriodSelector(search, OZON_DASHBOARD);
assert(select);
assert.deepEqual(select(OZON_DASHBOARD), month);
assert.equal(select('dashboard')?.preset, '7d');
assert.equal(select('arbitrary-tab')?.preset, 'mtd');
assert.equal(dashboardPeriodSelector('', OZON_DASHBOARD)?.('dashboard')?.preset, 'mtd');
assert.equal(dashboardPeriodSelector('?ozonPreset=14d', OZON_DASHBOARD)?.('dashboard')?.preset, 'mtd');
assert.equal(dashboardPeriodSelector('?homePreset=yesterday', OZON_DASHBOARD)?.(OZON_DASHBOARD)?.preset, 'mtd');
const scopePrefix = periodScope('', 'example', 'shop');
const records = new Map([
  [pagePeriodKey(scopePrefix + 'board-1'), JSON.stringify(month)],
  [pagePeriodKey(scopePrefix + 'board-2'), JSON.stringify({ preset: 'yesterday' })],
  [pagePeriodKey(scopePrefix + 'dashboard'), JSON.stringify({ preset: 'today' })],
  [pagePeriodKey(periodScope('board-1', 'example', 'other')), JSON.stringify({ preset: 'today' })],
  ['page:board-1:period:v1', JSON.stringify({ preset: 'today' })],
]);
const storage = {
  get length() { return records.size; },
  key: (n: number) => [...records.keys()][n] ?? null,
  getItem: (key: string) => records.get(key) ?? null,
};
function extraSearch() {
  return dashboardPeriodSearch({ preset: '14d' }, { preset: '7d' }, storedSourcePeriods(storage, scopePrefix, OZON_DASHBOARD));
}
const scopedPeriod = dashboardPeriodSelector(extraSearch(), OZON_DASHBOARD);
assert(scopedPeriod);
assert.deepEqual(scopedPeriod('board-1'), month);
assert.equal(scopedPeriod('board-2')?.preset, 'yesterday');
assert.equal(scopedPeriod('dashboard')?.preset, '7d');
assert.equal(scopedPeriod(OZON_DASHBOARD)?.preset, '14d');
assert.equal(extraSearch().includes('example'), false);
assert.equal(effectiveOzonConfig('unit.ozon-kpi', {}, scopedPeriod('board-1')).customFrom, month.customFrom);
for (let i = 0; i < 32; i++) records.set(pagePeriodKey(scopePrefix + 'board-xxxxxxxxxxxxxxxx-' + i), JSON.stringify(month));
const partialSearch = extraSearch();
assert(partialSearch.length <= 512);
const limited = dashboardPeriodSelector(partialSearch, OZON_DASHBOARD);
assert(limited);
assert.equal(limited('board-xxxxxxxxxxxxxxxx-31'), null);
assert.equal(limited('dashboard')?.preset, '7d');
assert.equal(effectiveOzonConfig('unit.ozon-kpi', {}, limited('board-xxxxxxxxxxxxxxxx-31')).periodPreset, null);
assert.equal(effectiveOzonConfig('unit.ozon-kpi', {
  periodMode: 'override', periodPreset: '7d',
}, limited('board-xxxxxxxxxxxxxxxx-31')).periodPreset, '7d');
assert.equal(effectiveOzonConfig('unit.ozon-analytics', { periodPreset: '30d' }, select('dashboard')).periodPreset, '7d');
assert.equal(effectiveOzonConfig('unit.ozon-analytics', {
  periodPreset: '30d', periodMode: 'override',
}, select('dashboard')).periodPreset, '30d');
assert.equal(effectiveOzonConfig('unit.ozon-kpi', { periodPreset: '7d' }, select(OZON_DASHBOARD)).customFrom, month.customFrom);
assert.equal(effectiveOzonConfig('unit.ozon-kpi', {
  periodPreset: 'today', periodMode: 'global',
}, select(OZON_DASHBOARD)).customTo, month.customTo);
for (const invalid of [
  '?unknown=1', '?tenantId=other', '?homePreset=today&homePreset=today', '?ozonPreset=custom&ozonFrom=2026-01-01',
  '?homePreset=custom&homeTo=2026-01-02', '?homePreset=30d&homeFrom=2026-01-01', '?homePreset=bad',
  '?ozonPreset=custom&ozonFrom=2024-11-01&ozonTo=2026-11-30', '?homePreset=custom&homeFrom=2026-02-29&homeTo=2026-03-01',
  '?homePreset=' + 'x'.repeat(33), '?' + '&'.repeat(600),
  '?p.board-1=2026-11-01_2026-11-31', '?p.board-1=2024-01-01_2026-01-01',
  '?p.board-1=14d&p.board-1=7d', '?p.board-1=bad', '?p.board.1=mtd',
  '?p.dashboard=today', '?p.' + OZON_DASHBOARD + '=today', '?partial=0',
]) assert.equal(dashboardPeriodSelector(invalid, OZON_DASHBOARD), null);

// Server sources must resolve references to freshly authorized fields, even in reverse order.
type ServerSource = Parameters<typeof formulaSourceFields>[0][number];
function source(pageKey: string, blockId: string, type = 'excel.cell'): ServerSource {
  return { pageKey, blockId, type, fields: [] };
}
const shop: ServerSource = {
  ...source(OZON_DASHBOARD, id, 'unit.ozon-kpi'),
  fields: [
    { name: 'value', label: 'Sales', value: 12345, format: 'money' },
    { name: 'revenue', label: 'Sales', value: 12345, format: 'money' },
    { name: 'orders', label: 'Qty', value: 5, format: 'number' },
    { name: 'ads', label: 'Ads', value: null, format: 'money' },
  ],
};
const differentShop: ServerSource = { ...shop, pageKey: 'dashboard', fields: [
  { name: 'revenue', label: 'Sales', value: 175, format: 'money' },
] };
const linkedSheet = source('dashboard', 'linked-sheet', 'sheet');
const linkedNumber = source(OZON_DASHBOARD, 'linked-number');
const withGap = source('dashboard', 'gap');
const afterGap = source('dashboard', 'after-gap');
const localSales = source('dashboard', 'local-sales');
const subtract = source('dashboard', 'subtract');
const unknown = source('third', 'missing');
const blocked = source('third', 'blocked');
const loopA = source('dashboard', 'loop-a');
const loopB = source('dashboard', 'loop-b');
const loopC = source(OZON_DASHBOARD, 'loop-c');
const self = source('third', 'self');
const repeated = source('other', 'local-sales-100');
const virtual: ServerSource = { ...source('__virtual', '__virtual:cashflow.kpi.income', 'cashflow.virtual-kpi'),
  fields: [{ name: 'current', label: 'Income', value: 350, format: 'money' }] };
{
  const localMoney = { ...virtual, fields: [{ name: 'current', label: 'Income', value: 0, format: 'money' as const }] };
  const first = source('dashboard', 'cash-in');
  const last = source('warehouse', 'cash-in');
  const stalePage = source('other', 'cash-in');
  const results = formulaSourceFields([first, last, stalePage, virtual],
    new Map([first, last, stalePage].map((s) => [s, { value: '=@' + cash }])),
    new Map([['dashboard', [localMoney]], ['warehouse', [virtual]]]));
  assert.equal(results.get(first)?.[0].value, 0);
  assert.equal(results.get(last)?.[0].value, 350);
  assert.equal(results.get(stalePage)?.[0].value, null);
}
const customView = source('dashboard', 'orders-view', 'custom.data');
const fromCustom = source('dashboard', 'linked-result');
const missingCustom = source('dashboard', 'missing-view', 'custom.data');
const fromMissing = source(OZON_DASHBOARD, 'from-missing');
const customCycle = source('dashboard', 'custom-cycle', 'custom.data');
const cycleBack = source('dashboard', 'cycle-back');
const legacyCustom = source('dashboard', 'legacy-view', 'custom.data');
const mixed = source('dashboard', 'mixed-view', 'custom.data');
const calc = source('dashboard', 'aggregate', 'computed.sum');
const fromCalc = source('other', 'after-aggregate');
const missingCalc = source('dashboard', 'aggregate-gap', 'computed.sum');
const volume = source('dashboard', 'volume', 'computed.sum');
const afterVolume = source('dashboard', 'after-volume');
const unit = source('dashboard', 'unit-price', 'computed.sum');
const trimmed = source('dashboard', 'trimmed', 'sheet');
const remotePaid = { pageKey: OZON_DASHBOARD, blockId: id, field: 'revenue' };
const remoteQty = { ...remotePaid, field: 'orders' };
const configs = new Map<ServerSource, Record<string, unknown>>([
  [calc, { dependencies: { aggregation: 'sum', sources: [remotePaid, selected[0]] } }],
  [fromCalc, { value: '=@dashboard:aggregate.value' }],
  [missingCalc, { dependencies: { aggregation: 'sum', sources: [remotePaid, { ...remotePaid, field: 'ads' }] } }],
  [volume, { dependencies: { aggregation: 'sum', sources: [remoteQty] } }],
  [afterVolume, { value: '=@volume', moneyRefs: { volume: true } }],
  [unit, { dependencies: { aggregation: 'formula', sources: [remotePaid, remoteQty] }, expression: 'a / b' }],
  [trimmed, smallGrid],
  [customView, { ...linked, publishColumnId: 'net' }],
  [fromCustom, { value: '=@orders-view.item.paid-@orders-view.net' }],
  [missingCustom, { columns: linked.columns, rows: [
    { id: 'first', cells: { paid: { v: 150 }, nested: { v: 0 } } },
    { id: 'second', cells: {
      paid: { v: 99999, ref: OZON_DASHBOARD + ':' + spend, isMoney: true },
      net: { v: '=SUM(A1:A2)' }, share: { v: 95, ref: 'unavailable.unknown' },
    } },
  ] }],
  [fromMissing, { value: '=@dashboard:missing-view.net+10' }],
  [customCycle, { columns: [linked.columns[0]], rows: [{ id: 'row', cells: { paid: { ref: 'cycle-back', v: 123 } } }] }],
  [cycleBack, { value: '=@custom-cycle.value+10' }],
  [legacyCustom, { format: 'rubles', rows: [{ id: 'legacy', value: 10.25 }] }],
  [mixed, { columns: linked.columns, rows: [{ id: 'row', cells: {
    paid: { ref: 'linked-sheet.B1', v: 3 }, net: { ref: 'orders-view.item.net', v: 4 },
    nested: { v: '=A1-B1' }, share: { ref: OZON_DASHBOARD + ':' + qty, v: 5 },
  } }] }],
  [linkedNumber, { value: '=@dashboard:linked-sheet.B1-100', blockRefs: { 'dashboard:linked-sheet.B1': 5000 } }],
  [linkedSheet, { cells: [['=@' + scoped, '=A1+10', '=@' + revenue, '=@' + OZON_DASHBOARD + ':' + qty + '-1', '']],
    blockRefs: saved }],
  [afterGap, { value: '=@gap+10', blockRefs: { gap: 5000 } }],
  [withGap, { value: '=@' + OZON_DASHBOARD + ':' + id + '.ads', blockRefs: { [OZON_DASHBOARD + ':' + id + '.ads']: 110 } }],
  [subtract, { value: '=@local-sales-100' }],
  [localSales, { value: '=@' + revenue }],
  [repeated, { value: '9000' }],
  [unknown, { value: '=@' + revenue, blockRefs: saved }],
  [blocked, { value: '=@' + cash, cashflowOverride: { enabled: true } }],
  [loopA, { value: '=@loop-b+1', blockRefs: { 'loop-b': 7500 } }],
  [loopB, { value: '=@loop-a+1', blockRefs: { 'loop-a': 4500 } }],
  [loopC, { value: '=@dashboard:loop-a.value+1' }],
  [self, { value: '=@self+1' }],
]);
const sources = [...configs.keys(), shop, differentShop, virtual];
for (const ordered of [sources, [...sources].reverse()]) {
  const fields = formulaSourceFields(ordered, configs);
  const pick = (block: ServerSource, key = 'value') => fields.get(block)?.find((f) => f.name === key);
  assert.equal(pick(calc)?.value, 12345 + 175);
  assert.equal(pick(calc)?.format, 'money');
  assert.equal(pick(fromCalc)?.value, 12345 + 175);
  assert.equal(pick(missingCalc)?.value, null);
  assert.equal(pick(missingCalc, 'missing')?.value, 1);
  assert.equal(pick(volume)?.value, 5);
  assert.equal(pick(volume)?.format, 'number');
  assert.equal(pick(afterVolume)?.format, 'number');
  assert.equal(pick(unit)?.value, 2469);
  assert.equal(pick(unit)?.format, 'money');
  assert.equal(pick(trimmed, 'B1'), undefined);
  assert.equal(pick(trimmed, 'A1')?.value, 0);
  assert.equal(pick(customView)?.value, 10345);
  assert.equal(pick(customView, 'paid')?.value, 12345);
  assert.equal(pick(customView, 'item.paid')?.value, 12345);
  assert.equal(pick(customView, 'nested')?.value, 22690);
  assert.equal(pick(customView, 'item.net')?.format, 'money');
  assert.equal(pick(fromCustom)?.value, 2000);
  assert.equal(pick(missingCustom, 'first.paid')?.value, 15000);
  assert.equal(pick(missingCustom, 'second.paid')?.value, null);
  assert.equal(pick(missingCustom, 'nested')?.value, 0);
  assert.equal(pick(missingCustom, 'share')?.value, null);
  assert.equal(pick(legacyCustom)?.value, 1025);
  assert.equal(pick(mixed, 'paid')?.value, 12355);
  assert.equal(pick(mixed, 'net')?.value, 10345);
  assert.equal(pick(mixed, 'nested')?.value, 2010);
  assert.equal(pick(mixed, 'share')?.value, 5);
  for (const unavailable of [missingCustom, fromMissing, customCycle, cycleBack]) {
    assert.equal(pick(unavailable)?.value, null, unavailable.blockId);
  }
  assert.equal(pick(linkedNumber)?.value, 12255);
  assert.equal(pick(linkedNumber)?.format, 'money');
  assert.equal(pick(linkedSheet, 'A1')?.value, 12345);
  assert.equal(pick(linkedSheet, 'B1')?.value, 12355);
  assert.equal(pick(linkedSheet, 'C1')?.value, 175);
  assert.equal(pick(linkedSheet, 'D1')?.value, 4);
  assert.equal(pick(linkedSheet, 'D1')?.format, 'number');
  assert.equal(pick(linkedSheet, 'E1'), undefined);
  assert.equal(pick(subtract)?.value, 75);
  for (const unavailable of [withGap, afterGap, loopA, loopB, loopC, self, unknown, blocked]) {
    assert.equal(pick(unavailable)?.value, null, unavailable.blockId);
  }
}
assert.equal(linkedSheet.fields.length, 0);
const duplicate = { ...shop };
const ambiguous = formulaSourceFields([...sources, duplicate], configs);
assert.equal(ambiguous.get(linkedNumber)?.[0].value, null);

console.log('OK: scoped Ozon formula chains, dashboard periods, cycles, missing inputs and XLSX');
