// PURPOSE: Check Ozon insight coverage, privacy, date persistence and NDJSON generation offline.
import assert from 'node:assert/strict';
import type { OzonKpiResponse } from '../src/app/api/marketplaces/ozon/kpi/route';
import type { OzonAnalyticsResponse } from '../src/app/api/marketplaces/analytics/ozon/route';
import {
  buildInsightContext,
  computeInsightMetrics,
  generateAllInsights,
  OzonInsightRequestSchema,
  ozonInsightSnapshot,
  parseAiInsightsReport,
  parseOzonAiInsightsConfig,
  reportPeriodKey,
  reportPeriodLabel,
  reportTimeLabel,
  validReportPeriodKey,
} from '../src/lib/blocks/catalog/unit-ozon-ai-insights-types';
import { ozonPeriodOverride, ozonPeriodPatch } from '../src/lib/blocks/analytics-period';
import { readOzonEvents, reportStream } from '../src/lib/marketplaces/ozon/ai-insights-stream';

const now = new Date('2025-03-04T10:00:00Z');
const period = { fromDate: '2025-03-01', toDateExclusive: '2025-03-03', timezone: 'Europe/Moscow' };
const coverage = { days: 2, requested: 2, rejected: 0, adsDays: 2, reversedRub: 35, reversedUnits: 1 };
const current = { revenueRub: 210, orders: 4, adsRub: 21, returnedUnits: 2, refundsRub: 44.50, afterRefundsRub: 165.50 };
const kpi = {
  ok: true, period, current, coverage, adsSource: 'expense',
  previous: { revenueRub: 150, orders: 3 },
  previousCoverage: coverage,
  previousRange: { fromDate: '2025-02-27', toDateExclusive: '2025-03-01' },
} as unknown as OzonKpiResponse;
const analytics = {
  ok: true, period, adsSource: 'expense',
  coverage: { ...coverage, missingCosts: 1, unmatched: 0 },
  totals: { ...current, soldUnits: 4, delivered: 70, productsWithSales: 1 },
  rows: [{ article: 'PRIVATE', name: 'SECRET', sku: 'DO_NOT_SEND', soldUnits: 4, stockMarketplace: 0, stockOwn: 0 }],
} as unknown as OzonAnalyticsResponse;

const snapshot = ozonInsightSnapshot(kpi, analytics, now);
assert.ok(snapshot);
assert.equal(snapshot.current.soldUnits, 4);
assert.equal(snapshot.current.revenueRub, 210);
assert.equal(snapshot.afterRefundsRub, 165.5);
assert.equal(snapshot.reversedUnits, 1);
assert.equal(snapshot.returnedUnits, 2);
assert.equal(snapshot.previous?.revenueRub, 150);
assert.equal(snapshot.ads?.spendRub, 21);
const context = buildInsightContext(snapshot);
assert.doesNotMatch(context + JSON.stringify(snapshot), /PRIVATE|SECRET|DO_NOT_SEND|sku|70 шт/);
assert.match(context, /Себестоимость и прибыль за период не рассчитаны/);
assert.match(context, /27\.02\.2025 – 28\.02\.2025/);
const facts = generateAllInsights(kpi, analytics);
assert.ok(facts.some((i) => i.title.includes('PRIVATE')));
assert.ok(facts.some((i) => i.title.includes('себестоимость')));
assert.ok(facts.some((i) => i.title.includes('Отмены доставки уже учтены')));
assert.equal(computeInsightMetrics(kpi, analytics).find((m) => m.key === 'drr')?.value, '10 %');

const key = reportPeriodKey(period);
assert.equal(key, 'custom:2025-03-01:2025-03-02');
assert.equal(reportPeriodLabel(key), '01.03.2025 – 02.03.2025 · МСК');
assert.equal(reportPeriodLabel('custom:2025-03-01T00:00:00.000Z:2025-03-02T00:00:00.000Z'), reportPeriodLabel(key));
assert.equal(reportPeriodLabel('30d'), 'Точные даты периода не сохранены');
assert.equal(reportPeriodLabel(null), reportPeriodLabel('mtd'));
assert.match(reportTimeLabel('2025-03-02T21:33:00Z'), /03\.03\..*00:33 МСК/);
assert.ok(validReportPeriodKey(key));
for (const invalid of ['7d', 'custom:2025-02-29:2025-03-02', 'custom:2025-03-02:2025-03-01', 'custom:2023-01-01:2025-01-01']) {
  assert.equal(validReportPeriodKey(invalid), false);
}
assert.equal(ozonPeriodOverride(parseOzonAiInsightsConfig({}), '30d'), null);
assert.equal(ozonPeriodOverride(parseOzonAiInsightsConfig(ozonPeriodPatch({ preset: '30d' })), '30d')?.preset, '30d');
assert.equal(ozonPeriodOverride(parseOzonAiInsightsConfig(ozonPeriodPatch(null)), '30d'), null);

for (const broken of [{ days: 0 }, { days: 1 }, { rejected: 1 }, { requested: 3 }]) {
  const partialKpi = { ...kpi, coverage: { ...kpi.coverage, ...broken } };
  const partialRows = { ...analytics, coverage: { ...analytics.coverage, ...broken } };
  assert.equal(ozonInsightSnapshot(partialKpi, analytics, now), null);
  assert.equal(ozonInsightSnapshot(kpi, partialRows, now), null);
  assert.deepEqual(computeInsightMetrics(kpi, partialRows), []);
  assert.deepEqual(generateAllInsights(partialKpi, analytics).map((i) => i.category), ['general']);
  assert.equal(ozonInsightSnapshot({ ...kpi, previousCoverage: partialKpi.coverage }, analytics, now)?.previous, undefined);
}
for (const broken of [{ revenueRub: 209.99 }, { soldUnits: 3 }, { refundsRub: 44.49 }, { afterRefundsRub: 165.51 }]) {
  assert.equal(ozonInsightSnapshot(kpi, { ...analytics, totals: { ...analytics.totals, ...broken } }, now), null);
}
assert.equal(ozonInsightSnapshot(kpi, {
  ...analytics, period: { ...analytics.period, fromDate: '2025-03-02' },
}, now), null);
const openPeriod = ozonInsightSnapshot(kpi, analytics, new Date('2025-03-02T20:59:59Z'));
assert.ok(openPeriod?.inProgress);
assert.equal(openPeriod.previous, undefined);
assert.ok(ozonInsightSnapshot(kpi, analytics, new Date('2025-03-02T21:00:00Z'))?.previous);
const unknownRows = { ...analytics, coverage: { ...analytics.coverage, unmatched: 1 } };
assert.equal(ozonInsightSnapshot(kpi, unknownRows, now)?.productsWithSales, undefined);
assert.ok(!generateAllInsights(kpi, unknownRows).some((i) => i.category === 'stock'));
const adsGap = { ...analytics, coverage: { ...analytics.coverage, adsDays: 1 } };
assert.equal(ozonInsightSnapshot(kpi, adsGap, now)?.ads, undefined);
assert.equal(ozonInsightSnapshot({ ...kpi, coverage: adsGap.coverage }, analytics, now)?.ads, undefined);
assert.equal(ozonInsightSnapshot({ ...kpi, adsSource: 'transactions-heuristic' }, analytics, now)?.ads, undefined);
assert.equal(ozonInsightSnapshot(kpi, { ...analytics, totals: { ...analytics.totals, adsRub: 0 } }, now)?.ads, undefined);
assert.equal(computeInsightMetrics(kpi, adsGap).find((m) => m.key === 'ads')?.value, '—');
assert.equal(computeInsightMetrics(kpi, adsGap).find((m) => m.key === 'drr')?.value, '—');
for (const net of [0, -1]) {
  const values = { revenueRub: 10 * net, afterRefundsRub: 10 * net - current.refundsRub };
  const a = { ...analytics, totals: { ...analytics.totals, soldUnits: net, ...values } };
  const k = { ...kpi, current: { ...kpi.current, orders: net, ...values } };
  const checked = ozonInsightSnapshot(k, a, now);
  assert.equal(checked?.current.soldUnits, net);
  assert.equal(computeInsightMetrics(k, a).find((m) => m.key === 'drr')?.value, '—');
  if (net < 0) assert.equal(checked?.previous, undefined);
}

assert.ok(OzonInsightRequestSchema.safeParse({ consent: true, snapshot }).success);
for (const invalid of [
  { snapshot }, { consent: false, snapshot }, { consent: true, snapshot, context: 'PRIVATE' },
  { consent: true, snapshot, userQuery: 'x'.repeat(1001) },
  { consent: true, snapshot: { ...snapshot, rows: analytics.rows } },
  { consent: true, snapshot: { ...snapshot, ads: { days: 1, spendRub: 21 } } },
  { consent: true, snapshot: { ...snapshot, afterRefundsRub: 0 } },
  { consent: true, snapshot: { ...snapshot, current: { ...snapshot.current, rejected: 1 } } },
]) {
  assert.equal(OzonInsightRequestSchema.safeParse(invalid).success, false);
}

async function collect(body: ReadableStream<Uint8Array>) {
  const events = [];
  for await (const event of readOzonEvents(body)) events.push(event);
  return events;
}

async function checkStreams() {
  async function* mock() {
    yield { done: false, delta: '{"summary":"Тест' };
    yield { done: true, delta: '"}' };
  }
  const events = await collect(reportStream('demo', new AbortController(), mock()));
  assert.deepEqual(events.map((e) => e.type), ['start', 'token', 'token', 'done']);
  assert.equal(parseAiInsightsReport(String(events.at(-1)?.content))?.summary, 'Тест');

  async function* interrupted() {
    yield { done: false, delta: 'partial' };
    throw new Error('PRIVATE PROVIDER TEXT');
  }
  const failure = await collect(reportStream('mock', new AbortController(), interrupted()));
  assert.deepEqual(failure.at(-1), { type: 'error' });
  const ctrl = new AbortController();
  async function* cancelled() {
    ctrl.abort();
    yield { done: true, delta: 'late' };
  }
  assert.deepEqual((await collect(reportStream('mock', ctrl, cancelled()))).at(-1), { type: 'aborted' });
  const bytes = new TextEncoder().encode('{"type":"done","content":"Тест"}');
  const split = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  assert.deepEqual(await collect(split), [{ type: 'done', content: 'Тест' }]);
  assert.equal(parseAiInsightsReport('{'.repeat(32001)), null);
}

checkStreams().then(() => console.log('OK: Ozon insights, date scope, consent, coverage and stream tests')).catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
