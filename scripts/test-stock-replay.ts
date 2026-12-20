// PURPOSE: Smoke-тесты правила реплея ленты движений (src/lib/stock/replay-plan.ts).
// Арифметику пула проверяет scripts/test-stock-costing.ts; здесь проверяется
// РЕШЕНИЕ, какое значение подаётся в applyEvent для каждого движения:
//   1. сторно → обратная ПЕРЕСЧИТАННАЯ стоимость оригинала (а не снимок с диска);
//   2. приход → landed-сумма строки документа;
//   3. расход → считает пул;
//   4. парная нога (pair_move_id) → ровно то, что списала её расходная нога.
// Именно эти правила держат §4.8.8 (Σ оригинала + сторно == 0) и §4.5
// (Σ по документу перемещения == 0) при вводе документов задним числом —
// самый дорогой способ ошибиться молча.
//
// Раскладку документа на ноги и сквозные сценарии перемещения/приёмки/
// пересортицы проверяет соседний scripts/test-stock-doc-plan.ts.
// Запуск: pnpm tsx scripts/test-stock-replay.ts

import { createRequire } from 'node:module';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { StockError } from '../src/lib/stock/errors';
import type { StockDb } from '../src/lib/stock/queries';
import type { OzonPosting } from '../src/lib/stock/ozon-posting';
import { assertDocumentDate, assertManualLine, assertOwnOpening } from '../src/lib/stock/doc-plan';
import { inventoryAt, priceCount } from '../src/lib/stock/inventory';
import { reserveStockSales } from '../src/lib/stock/stock-reservations';
import {
  replayLedger,
  replayLedgerMulti,
  replayStockLots,
  reserveKitReturn,
  sortLedgerRows,
  type LedgerMoveRow,
} from '../src/lib/stock/replay-plan';

let passed = 0;
let failed = 0;

function ok(label: string, cond: boolean, hint?: string) {
  if (cond) {
    console.log(`  ✓ ${label}`);
    passed += 1;
  } else {
    console.log(`  ✗ ${label}${hint ? ` — ${hint}` : ''}`);
    failed += 1;
  }
}

function eq(label: string, actual: unknown, expected: unknown) {
  ok(label, Object.is(actual, expected), `получено ${String(actual)}, ожидалось ${String(expected)}`);
}

let autoSeq = 0;
function row(patch: Partial<LedgerMoveRow> & { qtyDelta: number }): LedgerMoveRow {
  autoSeq += 1;
  return {
    id: patch.id ?? `m${autoSeq}`,
    seq: patch.seq ?? autoSeq,
    docDate: patch.docDate ?? '2026-01-01',
    qtyDelta: patch.qtyDelta,
    valueDeltaKopecks: patch.valueDeltaKopecks ?? 0,
    unitValueKopecks: patch.unitValueKopecks ?? 0,
    uncoveredQty: patch.uncoveredQty ?? 0,
    deficitSettledKopecks: patch.deficitSettledKopecks ?? 0,
    kind: patch.kind ?? (patch.qtyDelta > 0 ? 'purchase' : 'writeoff'),
    reason: patch.reason ?? null,
    reversesMoveId: patch.reversesMoveId ?? null,
    returnOfMoveId: patch.returnOfMoveId,
    isOwn: patch.isOwn,
    automatic: patch.automatic,
    lineId: patch.lineId,
    voided: patch.voided,
    lotAlloc: patch.lotAlloc,
    pairMoveId: patch.pairMoveId ?? null,
    itemId: patch.itemId ?? null,
    lineValueKopecks: patch.lineValueKopecks ?? null,
    lineIsEstimated: patch.lineIsEstimated ?? null,
    docCostBasis: patch.docCostBasis ?? 'gross',
  };
}

function sumDelta(moves: Array<{ valueDeltaKopecks: number }>): number {
  return moves.reduce((s, m) => s + m.valueDeltaKopecks, 0);
}

function rejects(label: string, run: () => unknown) {
  try {
    run();
    ok(label, false);
  } catch (error) {
    ok(label, error instanceof Error && error.name === 'StockError');
  }
}

// ===========================================================================
console.log('\n=== Правило 2: приход берёт landed-сумму СТРОКИ, а не снимок движения ===');
// ===========================================================================
{
  // Снимок на диске врёт (0) — реплей обязан взять сумму строки документа.
  const rows = [
    row({ id: 'in1', qtyDelta: 10, lineValueKopecks: 100_000, valueDeltaKopecks: 0 }),
  ];
  const res = replayLedger(rows);
  eq('value_delta из строки документа', res.moves[0].valueDeltaKopecks, 100_000);
  eq('unit_value = round(value/qty)', res.moves[0].unitValueKopecks, 10_000);
  eq('пул: штук', res.pool.qty, 10);
  eq('пул: стоимость', res.pool.valueKopecks, 100_000);
  ok('движение помечено как изменённое', res.moves[0].changed);
}

// ===========================================================================
console.log('\n=== Правило 3: расход считает пул (доля от ОСТАТОЧНОЙ стоимости) ===');
// ===========================================================================
{
  autoSeq = 0;
  const rows = [
    row({ id: 'in1', qtyDelta: 10, lineValueKopecks: 100_000 }),
    row({ id: 'out1', qtyDelta: -3 }),
  ];
  const res = replayLedger(rows);
  eq('списано 3/10 стоимости', res.moves[1].valueDeltaKopecks, -30_000);
  eq('пул после: штук', res.pool.qty, 7);
  eq('пул после: стоимость', res.pool.valueKopecks, 70_000);
  eq('средняя не поехала', res.pool.avgCostKopecks, 10_000);
}

{
  autoSeq = 0;
  // Нулевой дрейф: два прихода по нечётной цене, полное исчерпание пула.
  const rows = [
    row({ id: 'in1', qtyDelta: 3, lineValueKopecks: 10_000 }),
    row({ id: 'in2', qtyDelta: 3, lineValueKopecks: 20_001 }),
    row({ id: 'out1', qtyDelta: -1 }),
    row({ id: 'out2', qtyDelta: -5 }),
  ];
  const res = replayLedger(rows);
  eq('пул исчерпан по штукам', res.pool.qty, 0);
  eq('пул исчерпан по деньгам (нулевой дрейф)', res.pool.valueKopecks, 0);
  eq('Σ value_delta == 0', sumDelta(res.moves), 0);
}

// ===========================================================================
console.log('\n=== Правило 1: сторно гасит оригинал РОВНО (§4.8.8) ===');
// ===========================================================================
{
  autoSeq = 0;
  const rows = [
    row({ id: 'in1', qtyDelta: 10, lineValueKopecks: 100_000 }),
    // Сторно прихода: направление перевёрнуто, ссылка на оригинал.
    row({ id: 'rev1', qtyDelta: -10, reversesMoveId: 'in1' }),
  ];
  const res = replayLedger(rows);
  eq('сторно прихода = минус оригинал', res.moves[1].valueDeltaKopecks, -100_000);
  eq('Σ == 0', sumDelta(res.moves), 0);
  eq('пул пуст по штукам', res.pool.qty, 0);
  eq('пул пуст по деньгам', res.pool.valueKopecks, 0);
}

{
  autoSeq = 0;
  const rows = [
    row({ id: 'in1', qtyDelta: 10, lineValueKopecks: 100_000 }),
    row({ id: 'out1', qtyDelta: -4 }),
    // Сторно расхода: приход обратно на ту же сумму.
    row({ id: 'rev1', qtyDelta: 4, reversesMoveId: 'out1' }),
  ];
  const res = replayLedger(rows);
  eq('расход списал 40 000', res.moves[1].valueDeltaKopecks, -40_000);
  eq('сторно расхода вернуло ровно 40 000', res.moves[2].valueDeltaKopecks, 40_000);
  eq('пул вернулся к исходному', res.pool.valueKopecks, 100_000);
  eq('штуки вернулись', res.pool.qty, 10);
}

// ===========================================================================
console.log('\n=== Ключевой случай: документ ЗАДНИМ ЧИСЛОМ перед оригиналом ===');
// ===========================================================================
{
  // Сценарий из §4.7: расход провели, потом сторнировали, а ПОТОМ ввели
  // забытую поставку задним числом. Она меняет среднюю, значит и стоимость
  // расхода — сторно обязано пересчитаться вместе с ним, иначе Σ != 0.
  autoSeq = 0;
  const original = [
    row({ id: 'in1', docDate: '2026-03-10', seq: 1, qtyDelta: 10, lineValueKopecks: 100_000 }),
    row({ id: 'out1', docDate: '2026-03-20', seq: 2, qtyDelta: -4 }),
    row({ id: 'rev1', docDate: '2026-03-20', seq: 3, qtyDelta: 4, reversesMoveId: 'out1' }),
  ];
  const before = replayLedger(original);
  eq('до вставки: расход 40 000', before.moves[1].valueDeltaKopecks, -40_000);

  // Забытая поставка от 5 марта (seq больше — введена позже, но дата раньше).
  const withBackdated = [
    ...original,
    row({ id: 'in0', docDate: '2026-03-05', seq: 4, qtyDelta: 10, lineValueKopecks: 60_000 }),
  ];
  const after = replayLedger(withBackdated);
  const byId = new Map(after.moves.map((m) => [m.id, m]));

  eq('порядок: задним числом идёт первым', after.moves[0].id, 'in0');
  // Пул на момент расхода: 10 шт по 60 000 + 10 шт по 100 000 = 20 шт / 160 000.
  // Расход 4 шт = round(160000 * 4 / 20) = 32 000.
  eq('расход пересчитан по новой средней', byId.get('out1')?.valueDeltaKopecks, -32_000);
  eq(
    'сторно пересчиталось ВМЕСТЕ с оригиналом',
    byId.get('rev1')?.valueDeltaKopecks,
    32_000,
  );
  eq(
    'Σ оригинала + сторно == 0 (§4.8.8)',
    (byId.get('out1')?.valueDeltaKopecks ?? 0) + (byId.get('rev1')?.valueDeltaKopecks ?? 0),
    0,
  );
  eq('итоговая стоимость пула', after.pool.valueKopecks, 160_000);
  eq('итоговые штуки', after.pool.qty, 20);
  ok(
    'сторно помечено изменённым (снимок на диске устарел)',
    byId.get('rev1')?.changed === true,
  );
}

// ===========================================================================
console.log('\n=== Детерминизм и порядок ===');
// ===========================================================================
{
  autoSeq = 0;
  const rows = [
    row({ id: 'c', docDate: '2026-02-02', seq: 30, qtyDelta: -2 }),
    row({ id: 'a', docDate: '2026-01-01', seq: 20, qtyDelta: 5, lineValueKopecks: 50_000 }),
    row({ id: 'b', docDate: '2026-01-01', seq: 10, qtyDelta: 3, lineValueKopecks: 33_000 }),
  ];
  const sorted = sortLedgerRows(rows).map((r) => r.id);
  eq('сортировка (doc_date, seq)', sorted.join(','), 'b,a,c');

  const first = replayLedger(rows);
  const second = replayLedger([...rows].reverse());
  eq(
    'реплей не зависит от порядка входа',
    JSON.stringify(first.moves),
    JSON.stringify(second.moves),
  );
  eq(
    'повторный реплей даёт тот же пул (§4.8.7)',
    JSON.stringify(first.pool),
    JSON.stringify(second.pool),
  );
}

{
  // Идемпотентность: если значения уже верные, changed=false и UPDATE не нужен.
  autoSeq = 0;
  const rows = [row({ id: 'in1', qtyDelta: 10, lineValueKopecks: 100_000 })];
  const first = replayLedger(rows);
  const applied: LedgerMoveRow[] = rows.map((r) => ({
    ...r,
    valueDeltaKopecks: first.moves[0].valueDeltaKopecks,
    unitValueKopecks: first.moves[0].unitValueKopecks,
    uncoveredQty: first.moves[0].uncoveredQty,
    deficitSettledKopecks: first.moves[0].deficitSettledKopecks,
  }));
  const second = replayLedger(applied);
  ok('второй прогон не помечает движение изменённым', second.moves[0].changed === false);
}

// ===========================================================================
console.log('\n=== Карантин: расход без покрытия не даёт «COGS = 0» молча (§1.10) ===');
// ===========================================================================
{
  autoSeq = 0;
  const rows = [row({ id: 'out1', qtyDelta: -5 })];
  const res = replayLedger(rows);
  eq('непокрытых штук', res.moves[0].uncoveredQty, 5);
  eq('пул ушёл в минус по штукам', res.pool.qty, -5);
  eq('пул НЕ ушёл в минус по деньгам', res.pool.valueKopecks, 0);
  ok(
    'есть предупреждение uncovered_qty',
    res.warnings.some((w) => w.code === 'uncovered_qty'),
  );
}

{
  // Приход, закрывающий отрицательный пул: часть суммы — ретро-COGS, не остаток.
  autoSeq = 0;
  const rows = [
    row({ id: 'out1', qtyDelta: -4 }),
    row({ id: 'in1', qtyDelta: 10, lineValueKopecks: 100_000 }),
  ];
  const res = replayLedger(rows);
  eq('дефицит закрыт на 4/10 суммы', res.moves[1].deficitSettledKopecks, 40_000);
  eq('в пул легло только 60 000', res.moves[1].valueDeltaKopecks, 60_000);
  eq('штук в пуле', res.pool.qty, 6);
  eq('стоимость пула', res.pool.valueKopecks, 60_000);
  ok(
    'есть предупреждение deficit_settled',
    res.warnings.some((w) => w.code === 'deficit_settled'),
  );
}

// ===========================================================================
console.log('\n=== Мусорный ввод не роняет пересчёт всего товара ===');
// ===========================================================================
{
  autoSeq = 0;
  const rows = [
    row({ id: 'zero', qtyDelta: 0, lineValueKopecks: 999 }),
    row({ id: 'in1', qtyDelta: 2, lineValueKopecks: 20_000 }),
  ];
  const res = replayLedger(rows);
  eq('движение с qty=0 пропущено', res.moves.length, 1);
  eq('остальные посчитаны', res.pool.valueKopecks, 20_000);
}

{
  // Сторно, чей оригинал не попал в выборку: fallback на снимок движения.
  autoSeq = 0;
  const rows = [
    row({ id: 'in1', qtyDelta: 10, lineValueKopecks: 100_000 }),
    row({ id: 'orphan', qtyDelta: -2, reversesMoveId: 'missing', valueDeltaKopecks: -15_000 }),
  ];
  const res = replayLedger(rows);
  eq('использован снимок оригинала', res.moves[1].valueDeltaKopecks, -15_000);
}

// ===========================================================================
console.log('\n=== Правило 4: парная нога забирает РОВНО списанное (§4.5) ===');
// ===========================================================================
{
  // Перемещение внутри одного товара: расход по средней, приход — на ту же
  // сумму. Пул не должен заметить, что товар сменил место.
  autoSeq = 0;
  const rows = [
    row({ id: 'in1', qtyDelta: 10, lineValueKopecks: 100_000 }),
    row({ id: 'out1', qtyDelta: -4, kind: 'transfer' }),
    row({ id: 'in2', qtyDelta: 4, kind: 'transfer', pairMoveId: 'out1' }),
  ];
  const res = replayLedger(rows);
  eq('расходная нога списала 40 000', res.moves[1].valueDeltaKopecks, -40_000);
  eq('приходная нога взяла ровно её', res.moves[2].valueDeltaKopecks, 40_000);
  eq('Σ по документу == 0', sumDelta(res.moves.slice(1)), 0);
  eq('пул по деньгам не изменился', res.pool.valueKopecks, 100_000);
  eq('пул по штукам не изменился', res.pool.qty, 10);
}

{
  // Парная нога НЕ обновляет «цену последней закупки»: перемещение — не закупка.
  autoSeq = 0;
  const rows = [
    row({ id: 'in1', qtyDelta: 10, lineValueKopecks: 100_000, kind: 'purchase' }),
    row({ id: 'out1', qtyDelta: -10, kind: 'transfer' }),
    row({ id: 'in2', qtyDelta: 10, kind: 'transfer', pairMoveId: 'out1' }),
  ];
  const res = replayLedger(rows);
  eq('цена последней закупки прежняя', res.pool.lastCostKopecks, 10_000);
  eq('Σ == 0 при переносе всего пула', sumDelta(res.moves.slice(1)), 0);
}

{
  // Парная нога поверх lineValueKopecks: если строка документа что-то несёт,
  // побеждает ПАРА — иначе стоимость взялась бы из двух источников сразу.
  autoSeq = 0;
  const rows = [
    row({ id: 'in1', qtyDelta: 6, lineValueKopecks: 60_000 }),
    row({ id: 'out1', qtyDelta: -2, kind: 'regrade' }),
    row({
      id: 'in2',
      qtyDelta: 2,
      kind: 'regrade',
      pairMoveId: 'out1',
      lineValueKopecks: 999_999,
    }),
  ];
  const res = replayLedger(rows);
  eq('строка документа проигнорирована', res.moves[2].valueDeltaKopecks, 20_000);
}

{
  // Мультитоварный проход: пересортица A → B. Донор в ленте ДРУГОГО товара.
  autoSeq = 0;
  const rows = [
    row({ id: 'inA', itemId: 'A', qtyDelta: 10, lineValueKopecks: 100_000, seq: 1 }),
    row({ id: 'outA', itemId: 'A', qtyDelta: -4, kind: 'regrade', seq: 2 }),
    row({ id: 'inB', itemId: 'B', qtyDelta: 4, kind: 'regrade', pairMoveId: 'outA', seq: 3 }),
  ];
  const res = replayLedgerMulti(rows);
  eq('A отдал 40 000', res.moves[1].valueDeltaKopecks, -40_000);
  eq('B получил 40 000', res.moves[2].valueDeltaKopecks, 40_000);
  eq('пул A', res.pools.get('A')?.valueKopecks, 60_000);
  eq('пул B', res.pools.get('B')?.valueKopecks, 40_000);
  eq('Σ по документу == 0', sumDelta(res.moves.slice(1)), 0);
}

{
  // Сторно документа с парными ногами: обе ноги гасятся своими сторно,
  // и общий итог остаётся нулевым (§4.8.8 + §4.5 вместе).
  autoSeq = 0;
  const rows = [
    row({ id: 'in1', qtyDelta: 10, lineValueKopecks: 100_000, seq: 1 }),
    row({ id: 'out1', qtyDelta: -4, kind: 'transfer', seq: 2 }),
    row({ id: 'in2', qtyDelta: 4, kind: 'transfer', pairMoveId: 'out1', seq: 3 }),
    row({ id: 'rev-out', qtyDelta: 4, kind: 'transfer', reversesMoveId: 'out1', seq: 4 }),
    row({ id: 'rev-in', qtyDelta: -4, kind: 'transfer', reversesMoveId: 'in2', seq: 5 }),
  ];
  const res = replayLedger(rows);
  const byId = new Map(res.moves.map((m) => [m.id, m]));
  eq('сторно расходной ноги', byId.get('rev-out')?.valueDeltaKopecks, 40_000);
  eq('сторно приходной ноги', byId.get('rev-in')?.valueDeltaKopecks, -40_000);
  eq('Σ всех четырёх ног == 0', sumDelta(res.moves.slice(1)), 0);
  eq('пул вернулся к поставке', res.pool.valueKopecks, 100_000);
  eq('штуки на месте', res.pool.qty, 10);
}

// ===========================================================================
console.log('\n=== Базис НДС документа доходит до пула (§12.2) ===');
// ===========================================================================
{
  autoSeq = 0;
  const rows = [
    row({ id: 'in1', qtyDelta: 5, lineValueKopecks: 50_000, docCostBasis: 'gross' }),
    row({ id: 'in2', qtyDelta: 5, lineValueKopecks: 40_000, docCostBasis: 'net' }),
  ];
  const res = replayLedger(rows);
  eq('пул помечен смешанным', res.pool.basis, 'mixed');
  ok('флаг basisMixed выставлен', res.pool.basisMixed === true);
  ok(
    'есть предупреждение mixed_cost_basis',
    res.warnings.some((w) => w.code === 'mixed_cost_basis'),
  );
}

console.log('\n=== Начальный остаток на своём складе ===');
{
  const day = '2026-01-02';
  const first = { itemId: 'item', direction: 'in' as const, batchNumber: 'LOT', expiresAt: null };
  const opening = { itemId: 'item', kind: 'opening' as const, day };
  const purchase = { ...opening, kind: 'purchase' as const };
  rejects('повторная партия в документе', () => assertOwnOpening(day, [first, first], []));
  rejects('повторный ввод в тот же день', () => assertOwnOpening(day, [first], [opening]));
  rejects('повторный ввод задним числом', () => assertOwnOpening('2026-01-01', [first], [opening]));
  rejects('повторный ввод на следующий день', () => assertOwnOpening('2026-01-03', [first], [opening]));
  rejects('день первой закупки уже занят', () => assertOwnOpening(day, [first], [purchase]));
  rejects('остаток после первой закупки', () => assertOwnOpening('2026-01-03', [first], [purchase]));
  assertOwnOpening('2026-01-01', [
    first, { ...first, batchNumber: 'LOT 2' }, { ...first, expiresAt: '2027-05-20' },
  ], [purchase, { ...opening, itemId: 'other' }]);
  ok('разные партии в одном документе до первой закупки', true);
}

console.log('\n=== Ozon FBS, возвраты, партии и документы задним числом ===');
{
  const own = { itemId: 'A', isOwn: true };
  const inbound = [
    row({ ...own, id: 'p1', kind: 'opening', qtyDelta: 2, lineId: 'l1', lineValueKopecks: 201 }),
    row({ ...own, id: 'p2', qtyDelta: 1, lineId: 'l2', lineValueKopecks: 100 }),
  ];
  const sale = row({ ...own, id: 's', qtyDelta: -3, automatic: true, kind: 'sale' });
  const refill = row({ ...own, id: 'p3', qtyDelta: 1, lineId: 'l3', lineValueKopecks: 900,
    docDate: '2026-01-02', docCostBasis: 'net' });
  const returns = [3, 4, 5].map((day) => row({
    ...own, id: 'r' + day, qtyDelta: 1, returnOfMoveId: 's', automatic: true,
    kind: 'return_in', lineValueKopecks: 9999, docDate: '2026-01-0' + day,
  }));
  const rows = [...inbound, sale, refill, ...returns];
  const depletion = replayLedger([...inbound, sale]);
  eq('исчерпание в ноль', depletion.pool.valueKopecks, 0);
  eq('липкая средняя', depletion.pool.avgCostKopecks, 100);
  const res = replayLedger([...rows].reverse());
  eq('сумма продажи комплекта', res.moves[2].valueDeltaKopecks, -301);
  eq('накопительные доли, а не текущие 900 коп.', res.moves.slice(-3).map((m) => m.valueDeltaKopecks).join(','), '100,101,100');
  eq('все возвраты закрыли стоимость до копейки', res.pool.valueKopecks, 1201);
  eq('последняя закупка не подменена возвратом', res.pool.lastCostKopecks, 900);
  eq('возврат сохраняет базис продажи', res.pool.basis, 'mixed');
  eq('базис на дату продажи не зависит от последующих закупок', res.moves[2].basisAtMove, 'gross');
  const estimated = replayLedger([{ ...inbound[0], lineIsEstimated: true }, ...rows.slice(1)]);
  ok('оценка переходит в продажу', estimated.moves[2].estimatedAtMove);
  ok('новая закупка после исчерпания не наследует оценку', !estimated.moves[3].estimatedAtMove);
  ok('возврат возвращает исходную оценочность', estimated.moves[4].estimatedAtMove);
  const sameDay = replayLedger([...inbound, sale, { ...returns[0], docDate: sale.docDate }]);
  eq('возврат в день продажи', sameDay.pool.valueKopecks, 100);
  const extra = row({ ...own, qtyDelta: 1, lineValueKopecks: 501, docDate: '2025-12-31' });
  const changed = replayLedger([...rows, extra]);
  eq('пересчёт стоимости продажи задним числом', changed.moves.find((m) => m.id === 's')?.valueDeltaKopecks, -602);
  eq('все возвраты также переоценены', sumDelta(changed.moves.slice(-3)), 602);
  const repeated = replayLedger(rows.map((r, i) => ({ ...r, ...res.moves[i] })));
  ok('повтор расчёта не меняет данные', repeated.moves.every((m) => !m.changed));
  rejects('превышение количества запрещено', () => replayLedger([...rows, { ...returns[0], id: 'extra' }]));
  rejects('чужой товар не может получить возврат', () => replayLedgerMulti([...inbound, sale, { ...returns[0], itemId: 'B' }]));
  rejects('неподтверждённая продажа', () => replayLedger([...inbound, { ...sale, automatic: false }, returns[0]]));
  rejects('товар в пути не на своём складе', () => replayLedger([{ ...inbound[0], isOwn: false }, inbound[1], sale]));
  rejects('склад нельзя списать в минус задним числом', () => replayLedger([...inbound, sale, { ...extra, qtyDelta: -1, kind: 'writeoff' }]));
  const cancelled = { ...inbound[1], voided: true };
  const reversal = row({ ...own, id: 'void', qtyDelta: -1, reversesMoveId: 'p2' });
  rejects('сторно поставки делает продажу невозможной', () => replayLedger([inbound[0], cancelled, sale, reversal]));
  rejects('инвентаризация не заменяет сторнированный начальный приход', () => replayLedger([
    { ...inbound[0], kind: 'adjust', qtyDelta: 5 }, cancelled, sale, reversal,
  ]));
  const voidOnly = replayLedger([cancelled, reversal]);
  eq('сумма сторно и прихода', sumDelta(voidOnly.moves), 0);
  eq('сторнированная поставка не оставляет липкую цену', voidOnly.pool.lastCostKopecks, 0);

  const batches = [...inbound, refill].map((r, i) => ({
    id: 'b' + (i + 1), lineId: r.lineId!, itemId: 'A', receivedAt: r.docDate,
    expiresAt: ['2026-06-01', '2026-03-01', '2026-02-01'][i], qtyIn: r.qtyDelta, qtyLeft: 0,
  }));
  const lots = replayStockLots(rows, batches, 'fefo');
  eq('FEFO по доступным на дату партиям', JSON.stringify(lots.allocations.get('s')),
    JSON.stringify([{ batchId: 'b2', qty: 1 }, { batchId: 'b1', qty: 2 }]));
  eq('первый возврат восстановил исходную партию', lots.allocations.get('r3')?.[0].batchId, 'b2');
  eq('второй возврат восстановил другую партию', lots.allocations.get('r4')?.[0].batchId, 'b1');
  eq('нет новых партий при возврате', lots.batches.size, 3);
  eq('штуки в партиях совпали с пулом', [...lots.batches.values()].reduce((s, b) => s + b.qtyLeft, 0), res.pool.qty);
  const saved = rows.map((r) => ({ ...r, lotAlloc: lots.allocations.get(r.id) }));
  const fifo = replayStockLots(saved, batches, 'fifo');
  eq('изменение политики не меняет фактический подбор', fifo.allocations.get('s')?.[0].batchId, 'b2');
  const shortage = row({ ...own, qtyDelta: -1, docDate: '2025-12-10' });
  const paid = replayStockLots([shortage, inbound[1]], [batches[1]], 'fefo');
  eq('приход в покрытие долга не создаёт свободные штуки', paid.batches.get('b2')?.qtyLeft, 0);
  rejects('нет партии на дату продажи', () => replayStockLots([inbound[0], sale, refill], batches, 'fefo'));
  const transfer = [
    row({ ...own, qtyDelta: -1, kind: 'transfer', id: 't1' }),
    row({ ...own, qtyDelta: 1, kind: 'transfer', isOwn: false, pairMoveId: 't1' }),
  ];
  const moved = replayStockLots([...inbound, ...transfer], batches.slice(0, 2), 'fefo');
  eq('перемещение внутри журнала не расходует партии', moved.batches.get('b2')?.qtyLeft, 1);
}

{
  const day = '2026-01-01';
  const sales = new Map([
    ['a', { docId: 's', day, itemId: 'A', qty: 4, returned: 0, components: 2 }],
    ['b', { docId: 's', day, itemId: 'B', qty: 2, returned: 0, components: 2 }],
    ['x', { docId: 'x', day, itemId: 'B', qty: 2, returned: 0, components: 2 }],
  ]);
  const a = { itemId: 'A', qty: 2, returnOfMoveId: 'a' };
  const b = { itemId: 'B', qty: 1, returnOfMoveId: 'b' };
  ok('без одной позиции', !reserveKitReturn(sales, day, [a]));
  ok('неверная пропорция', !reserveKitReturn(sales, day, [{ ...a, qty: 1 }, b]));
  ok('из разных документов', !reserveKitReturn(sales, day, [a, { ...b, returnOfMoveId: 'x' }]));
  ok('возврат до продажи', !reserveKitReturn(sales, '2025-12-30', [a, b]));
  eq('отказы не резервируют компоненты', sales.get('a')?.returned, 0);
  ok('возврат первого набора', reserveKitReturn(sales, day, [a, b]));
  ok('возврат второго набора', reserveKitReturn(sales, day, [b, a]));
  ok('повторное превышение отклонено', !reserveKitReturn(sales, day, [a, b]));

  const history = [
    { itemId: 'A', docDate: day, qtyDelta: 5, isOwn: true, kind: 'opening' },
    { itemId: 'A', docDate: day, qtyDelta: 8, isOwn: false, kind: 'purchase' },
    { itemId: 'A', docDate: '2026-01-04', qtyDelta: -4, isOwn: true, kind: 'sale' },
    { itemId: 'A', docDate: '2026-01-04', qtyDelta: 9, isOwn: true, kind: 'purchase' },
    { itemId: 'B', docDate: '2026-01-04', qtyDelta: 4, isOwn: false, kind: 'purchase' },
  ];
  const canSell = (itemId: string, at: string, qty: number) => reserveStockSales(history, [
    { ref: 'one', day: at, kind: 'sale', lines: [{ itemId, qty }] },
  ]).has('one');
  ok('нет аванса за будущие поступления', !canSell('A', '2025-12-31', 1));
  ok('зарезервирован минимум внутри следующего дня', canSell('A', day, 1) && !canSell('A', day, 2));
  ok('открытие и поступление до продажи в тот же день',
    canSell('A', '2026-01-04', 10) && !canSell('A', '2026-01-04', 11));
  ok('чужой остаток не доступен', !canSell('B', '2026-01-04', 1));
  history.push({ itemId: 'A', docDate: '2026-01-05', qtyDelta: -18, isOwn: false, kind: 'sale' });
  ok('при исчерпанном общем пуле нельзя расходовать свой склад', !canSell('A', '2026-01-04', 1));
}

{
  const day = '2026-03-01';
  const line = { itemId: 'a', qty: 2, direction: 'in' as const };
  rejects('дата не существует', () => assertDocumentDate('2026-02-29', day));
  rejects('будущая дата', () => assertDocumentDate('2026-03-02', day));
  rejects('дата до начала учёта', () => assertDocumentDate('2026-02-28', day, day));
  assertDocumentDate(day, day, day);
  for (const kind of ['purchase', 'opening', 'return_in'] as const) {
    rejects('пропущена цена ' + kind, () => assertManualLine(kind, line, 1));
    rejects('приход не меняется на расход ' + kind, () =>
      assertManualLine(kind, { ...line, direction: 'out', unitPriceKopecks: 100 }, 1));
    assertManualLine(kind, { ...line, unitPriceKopecks: 0 }, 1);
  }
  rejects('нельзя списать в плюс', () => assertManualLine('writeoff', line, 1));
  rejects('дробное количество', () => assertManualLine('transfer', { itemId: 'a', qty: 1.4 }, 1));
  for (const count of [-1, 2.5, NaN, Infinity, 3]) {
    rejects('некорректная приёмка ' + count, () =>
      assertManualLine('accept', { itemId: 'a', qty: 2, countedQty: count }, 1));
  }
  rejects('факт обязателен', () => assertManualLine('adjust', line, 1));
  const dated = inventoryAt([
    { ...row({ itemId: 'a', qtyDelta: 2, lineValueKopecks: 200, docCostBasis: 'net' }), placeId: 'own' },
    { ...row({ itemId: 'a', qtyDelta: 1, lineValueKopecks: 101, docCostBasis: 'net',
      lineIsEstimated: true }), placeId: 'transit' },
  ], ['a', 'b'], 'own');
  const counted = { ...line, countedQty: 4 };
  const valued = priceCount([counted], dated);
  eq('по месту физически две штуки', dated.get('a')?.qty, 2);
  eq('излишек оценён по всему пулу с точностью до копейки', valued.prices[0].valueKopecks, 201);
  eq('базис восстановлен на дату', valued.basis, 'net');
  eq('сохранена оценка', valued.prices[0].isEstimated, true);
  rejects('расчётный остаток изменился', () => priceCount([{ ...counted, countedQty: 5 }], dated));
  rejects('средняя изменилась', () => priceCount([{ ...counted, unitPriceKopecks: 101 }], dated));
  rejects('базис не совпадает', () => priceCount([counted], dated, 'gross'));
  rejects('повтор одного товара', () => priceCount([counted, { ...counted, itemId: 'A' }], dated));
  const unknown = { ...line, itemId: 'b', countedQty: 2 };
  rejects('нет средней и явной цены', () => priceCount([unknown], dated));
  eq('осознанно бесплатная партия', priceCount([{ ...unknown, unitPriceKopecks: 0 }], dated).prices[0].valueKopecks, 0);
}

/** Настоящие запросы Drizzle через локальный pg-proxy с синтетическими ответами.
 * Ключи, конфигурация приложения и сетевой клиент не загружаются. */
async function batchTest() {
  const load = createRequire(__filename);
  const undo: (() => void)[] = [];
  function stub(path: string, exports: object) {
    const filename = load.resolve('../src/lib/' + path + '.ts');
    const old = load.cache[filename];
    undo.push(() => { load.cache[filename] = old; });
    load.cache[filename] = { ...module, filename, id: filename, loaded: true, exports };
  }

  const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
  const ctx = { tenantId: uuid(1), userId: uuid(2) };
  const [a, b, own, oldDoc, original] = [3, 4, 5, 6, 7].map(uuid);
  let recalcs = 0;
  let writebacks = 0;
  const inserts: string[] = [];
  let queries = 0;
  let payloadsScoped = true;
  let countsScoped = true;
  let counts: string[][] = [];
  let history: (string | boolean | number)[][] = [['2026-01-03', a, 488, true, 'opening']];
  let insertedMoves: unknown[] = [];
  const tx = drizzle(async (sql, params) => {
    queries++;
    if (/pg_advisory_xact_lock/.test(sql)) {
      eq('блокировка журнала до чтения', queries, 1);
      eq('ключ ограничен продавцом', params[0], 'stock-ledger:' + ctx.tenantId);
      return { rows: [] };
    }
    if (!params.includes(ctx.tenantId)) payloadsScoped = false;
    if (/insert into/.test(sql)) {
      inserts.push(sql.split('"')[1]);
      if (sql.includes('"stock_moves"')) insertedMoves = params;
      return { rows: [] };
    }
    if (/from "stock_doc_lines"/.test(sql)) {
      countsScoped &&= params.includes(own) && params.includes('adjust') && params.includes('posted') &&
        sql.includes('"counted_qty" is not null') && sql.includes('"reverses_doc_id" is null') &&
        sql.includes('"from_place_id"') && sql.includes('"to_place_id"') && /max\(.*"doc_date"\)/.test(sql);
      return { rows: counts };
    }
    if (/from "stock_docs"/.test(sql)) return { rows: [['repeat', oldDoc, 'posted', original, a, -2]] };
    if (/from "stock_places"/.test(sql)) return { rows: [[own]] };
    if (/from "stock_items"/.test(sql)) return { rows: [[a], [b]] };
    if (/count\(\*\) over/.test(sql)) {
      return { rows: [[original, oldDoc, '2026-01-03', a, -2, own, 'sale', null, '1']] };
    }
    if (/sum\(/.test(sql)) return { rows: [[original, '1']] };
    if (/from "stock_moves"/.test(sql)) return { rows: history };
    throw new Error('Неожиданный запрос в тесте журнала');
  }) as unknown as StockDb;

  stub('db/client', { db: {} });
  stub('stock/queries', { todayIsoDate: () => '2026-01-04', getStockSettings: async () => ({
    costBasis: 'gross', ledgerStartDate: '2026-01-03', lockedThrough: '2026-01-01', allowNegative: true,
  }) });
  stub('stock/posting', { recalcItemsInTx: async () => { recalcs++; return { itemIds: [a] }; } });
  stub('stock/writeback', { applyCostWriteback: async () => { writebacks++; } });
  try {
    const { postOzonBatch } = load('../src/lib/stock/ozon-posting.ts') as typeof import('../src/lib/stock/ozon-posting');
    const sale: OzonPosting = { ref: 'one', kind: 'sale', day: '2026-01-03', lines: [{ itemId: a, qty: 1 }] };
    const returned: OzonPosting = {
      ref: 'back', kind: 'return_in', day: '2026-01-04', lines: [{ ...sale.lines[0], returnOfMoveId: original }],
    };
    const batch: OzonPosting[] = [
      { ...sale, ref: 'repeat', lines: [{ itemId: b, qty: 100 }] },
      { ...sale, ref: 'lock', day: '2026-01-01' },
      { ...sale, ref: 'kit', lines: [...sale.lines, { itemId: b, qty: 1 }] },
      sale, sale,
      ...Array.from({ length: 487 }, (_, i) => ({ ...sale, ref: String(i) })),
      { ...sale, ref: 'empty' },
      returned, { ...returned, ref: 'over' },
      { ...returned, ref: 'no-origin', lines: sale.lines },
      { ...returned, ref: 'future', day: '2026-01-05' },
      { ...sale, ref: 'future-sale', day: '2026-01-05' },
      { ...sale, ref: 'history', day: '2026-01-02' },
      { ...returned, ref: 'foreign', lines: [{ itemId: a, qty: 1, returnOfMoveId: uuid(9) }] },
    ];
    const out = await postOzonBatch(ctx, tx, batch);
    eq('результат на каждое событие', out.length, 500);
    eq('сохранённый документ не меняет состав при повторе', out[0].moves[0]?.qty, 2);
    eq('закрытый день, нехватка и дубль', out.slice(0, 5).map((r) => r.status).join(','),
      'duplicate,locked,shortage,posted,duplicate');
    eq('дубль внутри пакета возвращает прежний документ', out[4].docId, out[3].docId);
    eq('комплект не резервирует доступный компонент при отказе',
      out.filter((r) => r.status === 'posted').length, 489);
    eq('лимит возвратов, будущие события, начало журнала и чужие ссылки',
      out.slice(-8).map((r) => r.status).join(','),
      'shortage,posted,invalid-return,invalid-return,locked,locked,locked,invalid-return');
    ok('при отказе документа нет', out.filter((r) => !r.docId).every((r) => !r.moves.length));
    eq('одна вставка на таблицу', inserts.join(','), 'stock_docs,stock_doc_lines,stock_moves');
    eq('пакет из 500 событий, без запросов по одному заказу', queries, 11);
    ok('все запросы ограничены продавцом', payloadsScoped);
    eq('один пересчёт', recalcs, 1);
    eq('один перенос себестоимости', writebacks, 1);

    const preview = { lockedThrough: null, ledgerStartDate: null };
    const badRefs = await postOzonBatch(ctx, tx, [
      { ...sale, kind: 'return_in', ref: 'orphan', returnOfRef: 'repeat' },
      { ...sale, kind: 'return_in', ref: 'circular', returnOfRef: 'circular' },
      { ...sale, kind: 'return_in', ref: 'second', returnOfRef: 'first' },
      { ...sale, kind: 'return_in', ref: 'first', returnOfRef: 'new-sale' },
      { ...sale, ref: 'new-sale' },
      { ...sale, ref: 'repeat' },
    ], preview);
    eq('плохие ссылки не теряются из расчёта в день продажи', badRefs.map(r => r.status).join(','),
      'invalid-return,invalid-return,invalid-return,posted,posted,duplicate');
    eq('предпросмотр не пишет документы', inserts.length, 3);
    const first = '2026-01-01', second = '2026-01-02', third = sale.day, fourth = returned.day;
    const backfill = { ...sale, ref: 'past', day: second };
    const receipt: OzonPosting = { ...sale, ref: 'arrival', kind: 'return_in', returnOfRef: backfill.ref };
    const planned = async (...entries: OzonPosting[]) =>
      (await postOzonBatch(ctx, tx, entries, preview)).map(r => r.status).join(',');
    history = [[first, a, 1, true, 'opening'], [fourth, a, -1, true, 'sale']];
    eq('поздняя продажа не блокирует уже вернувшийся комплект', await planned(backfill, receipt), 'posted,posted');
    eq('заранее проведённая продажа в день возврата идёт до нового прихода',
      await planned(backfill, { ...receipt, day: fourth }), 'shortage,invalid-return');
    eq('ссылка до продажи не освобождает остаток',
      await planned(backfill, { ...receipt, day: first }), 'shortage,invalid-return');
    eq('лишняя единица в возврате не освобождает остаток',
      await planned(backfill, { ...receipt, lines: [{ itemId: a, qty: 2 }] }), 'shortage,invalid-return');
    eq('товар нельзя продать ещё раз до приёмки',
      await planned(backfill, { ...backfill, ref: 'collision' }, receipt), 'posted,shortage,posted');
    const double = { ...backfill, lines: [{ itemId: a, qty: 2 }] };
    history = [[first, a, 2, true, 'opening'], [fourth, a, -1, true, 'sale']];
    eq('частичный возврат освобождает ровно одну штуку', await planned(double, receipt), 'posted,posted');
    history[1][2] = -2;
    eq('частичный возврат не даёт кредит за вторую штуку', await planned(double, receipt), 'shortage,invalid-return');
    eq('частичные приёмки в разные дни', await planned(double, receipt, { ...receipt, ref: 'immediate', day: second }),
      'posted,posted,posted');
    eq('повторная приёмка сверх продажи не финансирует новую',
      await planned(double, receipt, { ...receipt, ref: 'again' }, { ...receipt, ref: 'excess' }, sale),
      'posted,posted,posted,invalid-return,shortage');
    const kit = { ...backfill, lines: [...double.lines, { itemId: b, qty: 1 }] };
    history.splice(1, 0, [first, b, 1, true, 'purchase']);
    eq('неполный комплект не разблокирует продажу', await planned(kit, receipt), 'shortage,invalid-return');
    eq('нарушение пропорции нельзя резервировать',
      await planned(kit, { ...receipt, lines: [...receipt.lines, { itemId: b, qty: 1 }] }), 'shortage,invalid-return');
    counts = [[b, second]];
    eq('пересчёт одной позиции блокирует весь набор, но не другие товары',
      await planned(kit, { ...receipt, lines: kit.lines }, { ...backfill, ref: 'individual' },
        { ...receipt, ref: 'separate', returnOfRef: 'individual' }),
      'recount,invalid-return,posted,posted');
    counts = [[a, fourth]];
    eq('инвентаризация блокирует продажи, новые и ранее проданные возвраты',
      await planned(backfill, receipt, returned), 'recount,recount,recount');
    counts = [[a, third]];
    eq('возврат после инвентаризации восстанавливает остаток', await planned(returned), 'posted');
    queries = 0;
    const quarantined = await postOzonBatch(ctx, tx, [sale, { ...returned, day: third }]);
    ok('продажа и приёмка в день пересчёта не получили документов',
      quarantined.every(r => r.status === 'recount' && !r.docId && !r.moves.length));
    eq('карантин не меняет склад', inserts.length, 3);
    eq('карантин не вызывает пересчёт', recalcs, 1);
    counts = [];
    history = [[first, a, 1, true, 'opening'], [third, a, -1, true, 'sale']];
    eq('приход к проведённой продаже не финансирует вчерашнюю отгрузку',
      await planned(backfill, returned, { ...sale, day: fourth }), 'shortage,posted,posted');
    history = [[third, a, 1, true, 'opening'], [fourth, a, -1, true, 'sale']];
    queries = 0;
    const written = await postOzonBatch(ctx, tx, [
      { ...receipt, ref: 'ret2', returnOfRef: 's2' }, { ...receipt, returnOfRef: sale.ref }, sale, { ...sale, ref: 's2' },
    ]);
    eq('две продажи с приёмкой в тот же день', written.map(r => r.status).join(','), 'posted,posted,posted,posted');
    const ids = [2, 1, 3, 0].map((i) => written[i].moves[0]?.id);
    ok('вставка в порядке продажи, приёмки, повторной продажи и приёмки',
      ids.every((id, i) => !!id && insertedMoves.indexOf(id) > (i ? insertedMoves.indexOf(ids[i - 1]) : -1)));
    ok('возвраты ссылаются на движения проведённых продаж',
      [0, 2].every(i => insertedMoves.filter(p => p === ids[i]).length === 2 &&
        insertedMoves.lastIndexOf(ids[i]) > insertedMoves.indexOf(ids[i + 1])));
    ok('отсечки по продавцу сохранены', payloadsScoped);
    ok('отсечка по строкам пересчёта своего склада', countsScoped);
    const { ledgerIds } = load('../src/lib/stock/ledger-ids.ts') as typeof import('../src/lib/stock/ledger-ids');
    const { stockItems } = load('../src/lib/db/schema/stock.ts') as typeof import('../src/lib/db/schema/stock');
    const largeQuery = tx.select({ id: stockItems.id }).from(stockItems)
      .where(ledgerIds(stockItems.id, Array.from({ length: 70_000 }, (_, i) => uuid(i)))).toSQL();
    eq('массовый пересчёт использует один параметр с UUID', largeQuery.params.length, 1);
    // У старого товара может быть только ручная цена (в том числе 0), без строк истории.
    const itemTx = drizzle(async (sql, params) => {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
      if (!params.includes(ctx.tenantId) || !params.includes(a)) throw new Error('Нарушена область товара');
      if (sql.includes('from "stock_moves"')) return { rows: [['0']] };
      if (sql.includes('FROM stock_items i')) {
        return { rows: /i\.cost_override_kopecks IS NOT NULL/i.test(sql) ? [[1]] : [] };
      }
      throw new Error('Товар с ручной ценой нельзя удалить');
    }) as unknown as StockDb;
    stub('db/client', { db: { transaction: (run: (client: StockDb) => unknown) => run(itemTx) } });
    stub('stock/cost-catalog', {});
    stub('stock/cost-editor', {});
    const { deleteStockItem } = load('../src/lib/stock/items.ts') as typeof import('../src/lib/stock/items');
    const blocked = await deleteStockItem(ctx, a).catch((e: unknown) => e);
    ok('ручная цена без версии защищена', blocked instanceof StockError && blocked.code === 'wrong_status');

    let changes = 0;
    stub('auth/guards', {});
    stub('stock/access', { requireStockWrite: async () => ({ ok: true, ctx }) });
    stub('stock/queries', { updateStockSettings: async () => { changes++; return {}; } });
    const { PATCH } = load('../src/app/api/stock/settings/route.ts') as typeof import('../src/app/api/stock/settings/route');
    const patch = (body: object) => PATCH({ json: async () => body } as Parameters<typeof PATCH>[0]);
    const fifoCost = await patch({ costingMode: 'fifo' });
    const forbid = await patch({ allowNegative: false, costBasis: 'net' });
    ok('FIFO не применяется к оценке', fifoCost.status === 400 && (await fifoCost.json()).error.includes('FIFO'));
    ok('отрицательные остатки нельзя запретить', forbid.status === 400 && (await forbid.json()).error.includes('остатков'));
    eq('недоступный режим не меняет остальные настройки', changes, 0);
    eq('подбор партий FIFO работает со средней оценкой',
      (await patch({ costingMode: 'avg', lotPolicy: 'fifo', allowNegative: true })).status, 200);
    eq('частичное обновление настроек', (await patch({ lotPolicy: 'fefo' })).status, 200);
    eq('сохранены только поддерживаемые настройки', changes, 2);
  } finally {
    for (const restore of undo.reverse()) restore();
  }
}

batchTest().then(() => {
  console.log(`\n${failed === 0 ? '✅' : '❌'} passed: ${passed}, failed: ${failed}\n`);
  process.exitCode = failed === 0 ? 0 : 1;
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
