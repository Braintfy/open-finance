// PURPOSE: Smoke-тесты для pure-функций Ozon Performance API:
//   - parseTokenResponse / calcTokenTtl
//   - parseCsv / parseSkuStatsRow / parseRuNumber
//   - mergeHistoricalAndOnDemand / periodIncludesToday / todayInMoscow
// Запуск: pnpm tsx scripts/test-ozon-perf-client.ts

import { strict as assert } from 'node:assert';
import {
  parseTokenResponse,
  calcTokenTtl,
  OzonPerfApiError,
  OzonPerfDeadlineError,
  type OzonPerformanceClient,
} from '../src/lib/marketplaces/ozon/performance/client';
import {
  parseCsv,
  parseSkuStatsRow,
  parseRuNumber,
  PerformanceReportError,
  PerformanceReportFailedError,
  PerformanceReportPendingError,
  waitForReport,
} from '../src/lib/marketplaces/ozon/performance/endpoints';
import { matchingReport, PerformanceReportQueue } from '../src/lib/marketplaces/ozon/performance/report-history';
import { phrasePlan, safePerfError } from '../src/lib/marketplaces/ozon/sync/perf-report-plan';
import {
  mergeHistoricalAndOnDemand,
  periodIncludesToday,
  todayInMoscow,
} from '../src/lib/marketplaces/ozon/performance/on-demand';

let failed = 0;
let passed = 0;

function expect(cond: boolean, name: string, hint?: string) {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${hint ? ' — ' + hint : ''}`);
  }
}

console.log('\n# OAuth token parser');

{
  const parsed = parseTokenResponse({
    access_token: 'abc.def',
    expires_in: 1800,
    token_type: 'Bearer',
  });
  expect(parsed.token === 'abc.def', 'token parsed');
  expect(parsed.expiresInSec === 1800, 'expiresInSec = 1800');
}

{
  let thrown = false;
  try {
    parseTokenResponse({ expires_in: 1800 });
  } catch {
    thrown = true;
  }
  expect(thrown, 'throws on missing access_token');
}

{
  let thrown = false;
  try {
    parseTokenResponse({ access_token: 'x', expires_in: -1 });
  } catch {
    thrown = true;
  }
  expect(thrown, 'throws on negative expires_in');
}

{
  // expires_in приходит как строка
  const parsed = parseTokenResponse({ access_token: 'x', expires_in: '900' });
  expect(parsed.expiresInSec === 900, 'string expires_in parsed');
}

console.log('\n# TTL calculation');

expect(calcTokenTtl(1800) === 1740, '1800 → 1740 (запас 60s)');
expect(calcTokenTtl(60) === 30, '60 → 30 (минимум 30s)');
expect(calcTokenTtl(120) === 60, '120 → 60');
expect(calcTokenTtl(30) === 30, '30 → 30 (минимум)');

console.log('\n# CSV parser');

{
  const text = '"sku";"date";"clicks"\n"123";"2025-01-15";"42"\n"456";"2025-01-16";"7"';
  const rows = parseCsv(text);
  expect(rows.length === 2, '2 rows parsed');
  expect(rows[0].sku === '123', 'row 0 sku');
  expect(rows[0].clicks === '42', 'row 0 clicks');
  expect(rows[1].date === '2025-01-16', 'row 1 date');
}

{
  // CSV с пробелами и пустыми значениями
  const text = '"sku";"clicks"\n"";"5"\n"99";""';
  const rows = parseCsv(text);
  expect(rows.length === 2, 'parses rows with empty values');
  expect(rows[0].sku === '', 'empty sku preserved');
  expect(rows[1].clicks === '', 'empty clicks preserved');
}

{
  // CSV с экранированными кавычками
  const text = '"name";"v"\n"Foo ""bar""";"1"';
  const rows = parseCsv(text);
  expect(rows[0].name === 'Foo "bar"', 'escaped quotes parsed');
}

{
  // Пустой текст
  const rows = parseCsv('');
  expect(rows.length === 0, 'empty CSV → empty array');
}

console.log('\n# Search report, logical CSV records');
{
  const span = { dateFrom: '2026-11-01', dateTo: '2026-11-02', windowDays: 2 };
  const header = 'День;SKU;Название товара;Поисковый запрос;Показы;Клики;CTR (%)';
  const row = (query: string) => '01.11.2026;007;"A;B";' + query + ';12;3;25,0';
  const parse = (data: string) => phrasePlan(header + '\n' + data, span, '001');
  for (const newline of ['\n', '\r\n', '\r']) {
    const phrase = 'тест; ""две' + newline + 'строки""';
    const csv = [
      '\uFEFF"Кампания";"Месяц"', '""', header, row('первая'),
      row('"' + phrase + '"'), row('последняя'), 'Всего', '',
    ].join(newline);
    const raw = parseCsv(csv, true);
    expect(raw.length === 3 && raw[1]['Поисковый запрос'] === 'тест; "две' + newline + 'строки"',
      'quoted line break and escaped quotes preserved in the raw cell');
    const items = phrasePlan(csv, span, '001');
    expect(items.map((r) => r.phrase).join('|') === 'первая|тест; "две строки"|последняя' &&
      items[1].sku === '007' && items[1].views === 12 && items[1].clicks === 3,
      'only the search query is normalized, adjacent records and counts stay intact');
  }
  for (const [label, data] of [
    ['unclosed quote', row('"начало\nпродолжение')],
    ['stray quote', row('до"после"')],
    ['text following a closing quote', row('"начало\nконец"х')],
    ['empty normalized query', row('"\r\n\t"')],
    ['unsupported control', row('"слово\n\u0001"')],
    ['leading control', row('"\u000bслово"')],
    ['oversized query', row('"' + 'а'.repeat(499) + '\nб"')],
    ['duplicate normalized query', row('"одно\r\nдва"') + '\n' + row('одно два')],
    ['duplicate with tab', row('"одно\nдва"') + '\n' + row('одно\tдва')],
    ['bad following row', row('"одно\nдва"') + '\n01.11.2026;007;обрыв'],
    ['broken count', row('текст').replace(';12;', ';"1\n2";')],
  ]) {
    let rejected = false;
    try { parse(data); } catch (error) { rejected = error instanceof PerformanceReportError; }
    expect(rejected, 'reject entire phrase report on ' + label);
  }
}

console.log('\n# RU number parser');

expect(parseRuNumber('1 234,56') === 1234.56, '"1 234,56" → 1234.56');
expect(parseRuNumber('0') === 0, '"0" → 0');
expect(parseRuNumber('') === 0, 'empty → 0');
expect(parseRuNumber(undefined) === 0, 'undefined → 0');
expect(parseRuNumber('abc') === 0, 'non-numeric → 0');
expect(parseRuNumber('123.45') === 123.45, 'dot decimal → 123.45');

console.log('\n# SKU stats row parser');

{
  const parsed = parseSkuStatsRow({
    sku: '12345',
    date: '2025-01-15',
    views: '1 234',
    clicks: '56',
    cartAdds: '12',
    orders: '8',
    ordersMoney: '15 990,50',
    moneySpent: '500,00',
  });
  expect(parsed.sku === '12345', 'sku extracted');
  expect(parsed.date === '2025-01-15', 'date extracted');
  expect(parsed.views === 1234, 'views = 1234');
  expect(parsed.expenseRub === 500, 'expense = 500');
  expect(parsed.ordersRub === 15990.5, 'ordersRub = 15990.50');
}

{
  // Русские названия колонок
  const parsed = parseSkuStatsRow({
    SKU: '999',
    Дата: '2025-02-01',
    Показы: '100',
    Клики: '5',
    'В корзину': '2',
    Заказы: '1',
    Выручка: '299',
    Расход: '50',
  });
  expect(parsed.sku === '999', 'rus SKU');
  expect(parsed.views === 100, 'rus views');
  expect(parsed.ordersRub === 299, 'rus revenue');
}

console.log('\n# On-demand: today in MSC');

{
  // 2025-01-15T23:00:00Z = 2025-01-16T02:00:00 МСК
  const moscow = todayInMoscow(new Date('2025-01-15T23:00:00Z'));
  expect(moscow === '2025-01-16', 'UTC late evening → next day MSC');
}

{
  // 2025-01-15T10:00:00Z = 2025-01-15T13:00:00 МСК
  const moscow = todayInMoscow(new Date('2025-01-15T10:00:00Z'));
  expect(moscow === '2025-01-15', 'UTC midday → same day MSC');
}

console.log('\n# Period includes today');

{
  const now = new Date('2025-01-15T12:00:00Z'); // = 15.01 MSC
  const period1 = {
    from: new Date('2025-01-10T00:00:00Z'),
    to: new Date('2025-01-15T23:59:59Z'),
  };
  expect(periodIncludesToday(period1, now), 'today inside period');

  const period2 = {
    from: new Date('2025-01-01T00:00:00Z'),
    to: new Date('2025-01-10T00:00:00Z'),
  };
  expect(!periodIncludesToday(period2, now), 'historical period does not include today');
}

console.log('\n# mergeHistoricalAndOnDemand');

{
  const historical = [
    {
      sku: 'A',
      views: 100,
      clicks: 10,
      cartAdds: 5,
      orders: 2,
      ordersKopecks: 100_000,
      expenseKopecks: 50_000,
    },
  ];
  const today = [
    {
      sku: 'A',
      views: 50,
      clicks: 5,
      cartAdds: 2,
      orders: 1,
      ordersKopecks: 50_000,
      expenseKopecks: 25_000,
    },
    {
      sku: 'B',
      views: 30,
      clicks: 3,
      cartAdds: 1,
      orders: 0,
      ordersKopecks: 0,
      expenseKopecks: 10_000,
    },
  ];
  const merged = mergeHistoricalAndOnDemand(historical, today);
  expect(merged.length === 2, 'merged 2 sku');
  const a = merged.find((m) => m.sku === 'A');
  const b = merged.find((m) => m.sku === 'B');
  expect(a?.views === 150, 'A views summed (100 + 50)');
  expect(a?.expenseKopecks === 75_000, 'A expense summed');
  expect(b?.views === 30, 'B from today only');
}

{
  // Только historical, нет today
  const merged = mergeHistoricalAndOnDemand(
    [{ sku: 'X', views: 1, clicks: 0, cartAdds: 0, orders: 0, ordersKopecks: 0, expenseKopecks: 0 }],
    [],
  );
  expect(merged.length === 1 && merged[0].views === 1, 'historical-only passthrough');
}

{
  // SKU с пустыми ключами игнорируются
  const merged = mergeHistoricalAndOnDemand(
    [{ sku: '', views: 5, clicks: 0, cartAdds: 0, orders: 0, ordersKopecks: 0, expenseKopecks: 0 }],
    [{ sku: '', views: 10, clicks: 0, cartAdds: 0, orders: 0, ordersKopecks: 0, expenseKopecks: 0 }],
  );
  expect(merged.length === 0, 'empty SKU skipped');
}

async function checkReportQueue() {
  const request = { kind: 'phrases' as const, campaignId: '007', dateFrom: '2025-02-01', dateTo: '2025-02-02' };
  const meta = {
    UUID: 'prior', state: 'OK', kind: 'SEARCH_PHRASES', createdAt: '2026-12-21T05:45:00+03:00',
    request: { campaigns: ['007'], groupBy: 'DATE', from: '2025-02-01T00:00:00+03:00', to: '2025-02-02T23:59:59+03:00' },
  };
  const history = { items: [{ meta }] };
  const run = new Date('2026-12-21T07:45:00+03:00');
  const now = run.getTime() + 30 * 60_000;
  assert.equal(matchingReport(history, request, now, run), 'prior');
  assert.equal(matchingReport(history, request, now), null);
  assert.equal(matchingReport(history, request, now + 2 * 3600_000, run), null);
  const midnight = new Date('2026-12-21T00:10:00+03:00');
  const yesterday = { items: [{ meta: { ...meta, createdAt: '2026-12-20T21:45:00+03:00' } }] };
  assert.equal(matchingReport(yesterday, request, midnight.getTime(), midnight), null);
  const today = { ...meta, createdAt: run.toISOString(), request: { ...meta.request, to: '2026-12-21T23:59:59+03:00' } };
  assert.equal(matchingReport({ items: [{ meta: today }] }, { ...request, dateTo: '2026-12-21' }, now, run), null);
  const late = { ...today, state: 'IN_PROGRESS', createdAt: '2026-12-21T23:59:00+03:00' };
  const nextDay = new Date('2026-12-22T00:10:00+03:00');
  assert.equal(matchingReport({ items: [{ meta: late }] }, { ...request, dateTo: '2026-12-21' },
    nextDay.getTime(), nextDay), null);
  expect(true, 'only an exact closed-day match qualifies for longer scheduled reuse');

  // A synthetic GET dispatcher has no transport, token or storage.
  function client(get: (path: string) => unknown) {
    return { get: async <T>(path: string) => get(path) as T } as OzonPerformanceClient;
  }
  const completed = (id: string) => ({ state: 'OK', UUID: id, link: '/api/client/statistics/report?UUID=' + id });
  let polls = 0;
  await assert.rejects(waitForReport(client(() => ({ state: ++polls === 1 ? 'NOT_STARTED' : 'IN_PROGRESS' })),
    'prior', { maxAttempts: 2, intervalMs: 0 }), PerformanceReportPendingError);
  assert.equal(polls, 2);
  await assert.rejects(waitForReport(client(() => ({ state: 'ERROR' })), 'prior'), PerformanceReportFailedError);
  await assert.rejects(waitForReport(client(() => ({ state: 'unknown' })), 'prior'), PerformanceReportError);
  await assert.rejects(waitForReport(client(() => assert.fail()), 'prior', { deadlineAt: 1 }), OzonPerfDeadlineError);
  const pending = new PerformanceReportPendingError();
  pending.message = 'private';
  assert.equal(safePerfError(pending), new PerformanceReportPendingError().message);
  assert.notEqual(safePerfError(pending), safePerfError(new PerformanceReportFailedError()));
  expect(true, 'bounded polling keeps timeout, terminal failure, bad status and scheduler deadline distinct');

  const calls: string[] = [];
  const prior = { ...meta, createdAt: new Date().toISOString(), state: 'IN_PROGRESS' };
  const queue = new PerformanceReportQueue(client((path) => {
    const key = path.split('/').at(-1)!;
    calls.push(key);
    if (key === 'externallist') return { items: [{ meta: prior }] };
    if (key.startsWith('report?')) return 'csv';
    return completed(key);
  }));
  await queue.csv(async () => { calls.push('submit'); return 'cpo'; });
  assert.equal(await queue.csv(async () => assert.fail(), request), 'csv');
  assert.deepEqual(calls, ['externallist', 'prior', 'submit', 'cpo', 'report?UUID=cpo', 'prior', 'report?UUID=prior']);
  expect(true, 'clear an outstanding report before CPO, reuse it only for the matching phrase request');

  const recovered: string[] = [];
  const afterFailure = new PerformanceReportQueue(client((path) => {
    const key = path.split('/').at(-1)!;
    recovered.push(key);
    if (key === 'externallist') return { items: [{ meta: prior }] };
    if (key === 'prior') return { state: 'ERROR' };
    if (key.startsWith('report?')) return 'csv';
    return completed(key);
  }));
  await afterFailure.csv(async () => 'cpo');
  await afterFailure.csv(async () => 'replacement', request);
  assert.deepEqual(recovered, ['externallist', 'prior', 'cpo', 'report?UUID=cpo', 'replacement', 'report?UUID=replacement']);
  expect(true, 'a known terminal failure is not reused by the next stage');

  const paused = new PerformanceReportQueue(client((path) => {
    if (path.endsWith('/externallist')) return { items: [{ meta: prior }] };
    throw new PerformanceReportPendingError();
  }));
  let submissions = 0;
  const submit = async () => { submissions++; return 'next'; };
  await assert.rejects(paused.csv(submit, request), PerformanceReportPendingError);
  await assert.rejects(paused.csv(submit), PerformanceReportPendingError);
  assert.equal(submissions, 0);
  const uncertain = new PerformanceReportQueue(client(() => ({ items: [] })));
  await assert.rejects(uncertain.csv(async () => { throw new OzonPerfApiError('private', 0, ''); }), OzonPerfApiError);
  await assert.rejects(uncertain.csv(submit), PerformanceReportPendingError);
  const expired = new PerformanceReportQueue(client(() => assert.fail()), { deadlineAt: 1 });
  await assert.rejects(expired.csv(submit), OzonPerfDeadlineError);
  const limited = new PerformanceReportQueue(client(() => { throw new OzonPerfApiError('private', 429, ''); }));
  await assert.rejects(limited.csv(submit), { status: 429 });
  assert.equal(submissions, 0);
  expect(true, 'pending poll and ambiguous submit both prevent another export during the job');

  const next = new PerformanceReportQueue(client((path) => {
    if (path.endsWith('/externallist')) return { items: [] };
    if (path.endsWith('/failed')) return { state: 'ERROR' };
    if (path.endsWith('/next')) return completed('next');
    return 'csv';
  }));
  await assert.rejects(next.csv(async () => 'failed'), PerformanceReportFailedError);
  await assert.rejects(next.csv(async () => { throw new OzonPerfApiError('range', 400, ''); }), OzonPerfApiError);
  assert.equal(await next.csv(submit), 'csv');
  assert.equal(submissions, 1);
  expect(true, 'terminal error and rejected range leave the slot free for another request');
}

checkReportQueue().catch((error: unknown) => {
  const line = error instanceof Error ? error.stack?.match(/test-ozon-perf-client\.ts:(\d+)/)?.[1] : undefined;
  expect(false, 'Performance queue assertions', line && 'line ' + line);
}).finally(() => {
  console.log(`\n## ${passed} PASS · ${failed} FAIL\n`);
  if (failed > 0) process.exitCode = 1;
});
