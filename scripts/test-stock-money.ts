// PURPOSE: Smoke-тесты денежного парсера склада (src/lib/stock/money.ts).
// Регресс, ради которого файл существует: превью «Итого» в диалогах считало
// сумму своим выражением `Number(priceRub.replace(',', '.'))`, а payload —
// rublesToKopecks. На строке «1 200» (вставка из накладной / Excel, и тем более
// копипаст собственного вывода formatMoney с НЕРАЗРЫВНЫМ пробелом) превью
// показывало 0 ₽, а документ проводился на 1200 ₽.
// Запуск: pnpm tsx scripts/test-stock-money.ts

import { stockPrice, stockQuantity, validateStockDraft } from '../src/components/stock/document-input';
import { stockCount, validateMove } from '../src/components/stock/move-input';
import {
  formatMoney,
  kopecksToRublesInput,
  linesTotalKopecks,
  parseQty,
  parseSignedQty,
  rublesToKopecks,
} from '../src/lib/stock/money';

let passed = 0;
let failed = 0;

function eq(actual: unknown, expected: unknown, name: string): void {
  if (Object.is(actual, expected)) {
    passed += 1;
    return;
  }
  failed += 1;
  console.error(`FAIL: ${name}\n  ожидалось: ${String(expected)}\n  получено:  ${String(actual)}`);
}

// Юникодные пробелы задаём ЭСКЕЙПАМИ, а не литералами: в исходнике они
// неотличимы от обычного пробела, и тест «проходил» бы по ошибке.
const NBSP = '\u00A0'; // им Intl.NumberFormat('ru-RU') разделяет разряды
const NNBSP = '\u202F'; // узкий неразрывный — приходит из части источников
const THINSP = '\u2009'; // тонкий

// ── 1. Базовая конверсия ────────────────────────────────────────────────────
eq(rublesToKopecks('19,90'), 1990, 'запятая как разделитель');
eq(rublesToKopecks('19.90'), 1990, 'точка как разделитель');
eq(rublesToKopecks('1234,56'), 123456, 'без разрядов');
eq(rublesToKopecks('0'), 0, 'ноль');
eq(rublesToKopecks(''), 0, 'пустая строка');
eq(rublesToKopecks('-'), 0, 'один минус — не NaN');
eq(rublesToKopecks('abc'), 0, 'мусор — 0, а не NaN');
eq(rublesToKopecks('-19,90'), -1990, 'отрицательное');

// float-дрейф: 19.9 * 100 === 1989.9999999999998
eq(rublesToKopecks('19,90') * 3, 5970, 'нет float-дрейфа при умножении');

// ── 2. Разряды пробелами — ядро регресса ────────────────────────────────────
eq(rublesToKopecks('1 200'), 120000, 'обычный пробел: «1 200» → 1200 ₽');
eq(rublesToKopecks(`1${NBSP}200`), 120000, 'неразрывный пробел U+00A0');
eq(rublesToKopecks(`1${NNBSP}200`), 120000, 'узкий неразрывный пробел U+202F');
eq(rublesToKopecks(`1${THINSP}200`), 120000, 'тонкий пробел U+2009');
eq(rublesToKopecks(`1${NBSP}234,56`), 123456, 'разряды + копейки');
eq(rublesToKopecks(' 19,90 '), 1990, 'обрамляющие пробелы');

// Round-trip: то, что напечатал formatMoney, обязано вернуться тем же числом.
for (const kopecks of [120000, 123456, 100, 999999999, 5, 0]) {
  eq(
    rublesToKopecks(formatMoney(kopecks, true)),
    kopecks,
    `round-trip formatMoney(${kopecks}, true) → rublesToKopecks`,
  );
}
eq(
  formatMoney(120000, false).includes(NBSP) || formatMoney(120000, false).includes(NNBSP),
  true,
  'formatMoney действительно печатает неразрывный пробел (иначе тест выше холостой)',
);

// ── 2b. Юникод-минусы из чужих выгрузок ─────────────────────────────────────
// Регресс Релиза 2: parseSignedQty знал про эти символы, а rublesToKopecks —
// нет. Строка возврата со знаком U+2212 гасила ШТУКИ, но её сумма молча
// становилась 0 (Number с таким минусом даёт NaN, NaN → 0), и выручка после возврата
// оставалась завышенной. Символы — ЭСКЕЙПАМИ: литералы неотличимы от дефиса.
const MINUS = '\u2212'; // математический минус — им печатают Excel и кабинет WB
const NDASH = '\u2013';
const MDASH = '\u2014';
const FIGDASH = '\u2012'; // цифровое тире
const FWMINUS = '\uFF0D'; // полноширинный минус

eq(rublesToKopecks(`${MINUS}1200`), -120000, 'юникод-минус U+2212 в сумме');
eq(rublesToKopecks(`${NDASH}19,90`), -1990, 'тире U+2013 в сумме');
eq(rublesToKopecks(`${MDASH}19,90`), -1990, 'тире U+2014 в сумме');
eq(rublesToKopecks(`${FIGDASH}19,90`), -1990, 'цифровое тире U+2012 в сумме');
eq(rublesToKopecks(`${FWMINUS}19,90`), -1990, 'полноширинный минус U+FF0D в сумме');
eq(
  rublesToKopecks(`${MINUS}1${NBSP}200,50 ₽`),
  -120050,
  'юникод-минус + неразрывный пробел + валюта разом',
);
eq(rublesToKopecks(MINUS), 0, 'один юникод-минус — 0, а не NaN');

// Контроль: без нормализации это был бы NaN → 0. Тест выше не холостой.
eq(Number(`${MINUS}1200`), Number.NaN, 'контроль: Number() юникод-минус не понимает');

// Симметрия количества и денег — ради неё набор символов лежит в ОДНОМ месте.
for (const sign of [MINUS, NDASH, MDASH, FIGDASH, FWMINUS]) {
  eq(
    Math.sign(parseSignedQty(`${sign}1`)),
    Math.sign(rublesToKopecks(`${sign}1`)),
    `знак количества и знак суммы совпадают для U+${sign.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
eq(parseQty(`${MINUS}5`), 0, 'юникод-минус в количестве: отрицательное отбрасывается');

// ── 3. Копипаст с валютой ───────────────────────────────────────────────────
eq(rublesToKopecks(`1${NBSP}234,56 ₽`), 123456, 'хвост «₽» не ломает разбор');
eq(rublesToKopecks('1200 руб.'), 120000, 'хвост «руб.»');
eq(rublesToKopecks('1200р.'), 120000, 'хвост «р.»');

// ── 4. Количество ───────────────────────────────────────────────────────────
eq(parseQty('3'), 3, 'целое количество');
eq(parseQty('3,7'), 3, 'дробное усекается (сервер принимает int)');
eq(parseQty('0'), 0, 'ноль');
eq(parseQty('-5'), 0, 'отрицательное количество отбрасывается');
eq(parseQty(''), 0, 'пустое количество');
eq(parseQty('abc'), 0, 'мусор в количестве');

// ── 5. Итог строк = payload ─────────────────────────────────────────────────
eq(
  linesTotalKopecks([
    { qty: '2', priceRub: '1 200' },
    { qty: '3', priceRub: `1${NBSP}200` },
  ]),
  600000,
  'итог по строкам с разрядами: 2×1200 + 3×1200 = 6000 ₽',
);
eq(
  linesTotalKopecks([
    { qty: '1', priceRub: '19,90' },
    { qty: '0', priceRub: '999' },
    { qty: '', priceRub: '999' },
  ]),
  1990,
  'строки с нулевым/пустым количеством в итог не входят (как и в payload)',
);
eq(linesTotalKopecks([]), 0, 'пустой документ');

// Именно это расхождение и было багом: старое превью дало бы 0.
eq(
  Number(('1 200').replace(',', '.')) || 0,
  0,
  'контроль: старое выражение превью на «1 200» действительно давало 0',
);

// ── 6. Формат и обратный ввод ───────────────────────────────────────────────
eq(formatMoney(123456, true), `1${NBSP}234,56`, 'formatMoney с копейками');
eq(formatMoney(123456, false), `1${NBSP}235`, 'formatMoney без копеек — округление, не усечение');
eq(formatMoney(0, true), '0,00', 'ноль с копейками');
eq(kopecksToRublesInput(120000), '1200', 'целые рубли — без хвоста ,00');
eq(kopecksToRublesInput(123456), '1234.56', 'дробные — точкой (это value инпута)');
eq(kopecksToRublesInput(0), '', 'ноль → пустой инпут');
eq(
  rublesToKopecks(kopecksToRublesInput(123456)),
  123456,
  'round-trip kopecksToRublesInput → rublesToKopecks',
);

for (const invalid of ['', '-1', '1e3', '1.9', '0', '2,6', '1 20', '9999999999999']) {
  eq(stockQuantity(invalid), null, 'invalid quantity ' + invalid);
}
eq(stockQuantity(`3${NBSP}456`), 3456, 'grouped quantity');
for (const invalid of ['', '-', '-0.01', '2,009', '0,01.2', '1e5', '3 1', '€15']) {
  eq(stockPrice(invalid), null, 'invalid price ' + invalid);
}
eq(stockPrice(`3${NBSP}456,20 ₽`), 345620, 'invoice price');
eq(stockPrice('0,00'), 0, 'intentional zero');
const line = { itemId: 'synthetic', start: null, qty: '2', priceRub: '11,50', isEstimated: false };
const draft = { kind: 'opening' as const, today: '2026-11-30', docDate: '2026-11-25', lines: [line] };
eq(validateStockDraft({ ...draft, docDate: '2026-12-01' }).ok, false, 'no future opening');
eq(validateStockDraft({ ...draft, docDate: '2026-02-29' }).ok, false, 'invalid date');
eq(validateStockDraft({ ...draft, lines: [{ ...line, start: '2026-11-01' }] }).ok, false, 'posted opening cannot be repeated');
eq(validateStockDraft({ ...draft, lines: [line, line] }).ok, false, 'one opening per item');
eq(validateStockDraft({ ...draft, lines: [line, { ...line, itemId: 'b', priceRub: '' }] }).ok, false, 'incomplete rows cannot be silently omitted');
const opened = validateStockDraft({ ...draft, lines: [line, { ...line, itemId: 'b', qty: '0', priceRub: '' }] });
eq(opened.ok && opened.lines.length, 1, 'empty rows skipped');
eq(opened.ok && opened.totalKopecks, 2300, 'opening total matches payload');
const free = validateStockDraft({ ...draft, lines: [{ ...line, priceRub: '0' }] });
eq(free.ok && free.lines[0].isEstimated, false, 'intentional zero has independent estimate flag');
const purchase = validateStockDraft({ ...draft, kind: 'purchase', lines: [{ ...line, start: '2026-10-15' }],
  priceIncludesVat: false, vatRateBp: 1000, extraRub: '1,09' });
eq(purchase.ok && purchase.totalKopecks, 2639, 'purchase after opening includes VAT and delivery');
const noAllocation = validateStockDraft({ ...draft, kind: 'purchase', extraAlloc: 'none', extraRub: '1,09' });
eq(noAllocation.ok && noAllocation.totalKopecks, 2300, 'unallocated delivery excluded');
eq(validateStockDraft({ ...draft, kind: 'purchase', extraRub: 'n/a' }).ok, false, 'malformed delivery blocked');
const writeoff = validateStockDraft({ ...draft, kind: 'writeoff', lines: [{ ...line, priceRub: '' }] });
eq(writeoff.ok && writeoff.lines[0].direction, 'out', 'writeoff uses server value');

const move = { itemId: 'a', qty: '2', toItemId: 'b', acceptedQty: '', factQty: '0', priceRub: '' };
const known = { itemId: 'a', qty: 3, unitPriceKopecks: 123, basis: 'net' as const, estimated: true };
const balances = new Map([['a', known]]);
for (const bad of ['-1', '1.5', '1,5', '0.01', '2e3', '2 3', '2147483648', 'x']) {
  eq(stockCount(bad), null, 'no implicit count ' + bad);
  eq(validateMove('accept', [{ ...move, acceptedQty: bad }], balances, 'gross').ok, false, 'invalid acceptance ' + bad);
}
eq(stockCount('0'), 0, 'intentional zero count');
eq(stockCount(''), null, 'missing count');
eq(validateMove('adjust', [move], new Map(), 'gross').ok, false, 'missing balance is not zero');
eq(validateMove('adjust', [move, move], balances, 'gross').ok, false, 'duplicate recount');
eq(validateMove('transfer', [move, { ...move, itemId: 'b', qty: '2.1' }], balances, 'gross').ok, false, 'no dropped bad rows');
eq(validateMove('regrade', [{ ...move, toItemId: move.itemId }], balances, 'gross').ok, false, 'same SKU regrade');
const none = validateMove('accept', [{ ...move, acceptedQty: '0' }], balances, 'gross');
eq(none.ok && none.shortage, 2, 'actual zero acceptance books shortage');
const all = validateMove('accept', [move], balances, 'gross');
eq(all.ok && all.shortage, 0, 'empty acceptance field means all accepted');
const loss = validateMove('adjust', [move], balances, 'gross');
eq(loss.ok && loss.lines[0].qty, 3, 'zero count books full difference');
eq(loss.ok && loss.lines[0].direction, 'out', 'positive balance minus zero count is an outbound');
const aligned = validateMove('adjust', [{ ...move, factQty: '3' }], balances, 'gross');
eq(aligned.ok && aligned.lines[0]?.qty, 0, 'matching physical count has no movement');
eq(aligned.ok && aligned.lines[0]?.countedQty, 3, 'matching physical count preserved');
const surplus = { ...move, factQty: '5' };
const found = validateMove('adjust', [surplus], balances, 'gross');
eq(found.ok && found.costBasis, 'net', 'old VAT basis follows dated pool');
eq(found.ok && found.lines[0].unitPriceKopecks, 123, 'displayed prior average');
eq(found.ok && found.lines[0].isEstimated, true, 'estimate preserved');
const missing = new Map([['a', { ...known, unitPriceKopecks: null }]]);
eq(validateMove('adjust', [surplus], missing, 'gross').ok, false, 'surplus needs cost');
eq(validateMove('adjust', [{ ...surplus, priceRub: '0' }], missing, 'gross').ok, true, 'intentional zero price');

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
