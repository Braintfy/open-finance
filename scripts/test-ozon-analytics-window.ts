// PURPOSE: Проверка пагинации Ozon без сети. Запускать через pnpm tsx scripts/test-ozon-analytics-window.ts.
import assert from 'node:assert/strict';
import { analyticsStockOnWarehouses } from '../src/lib/marketplaces/ozon/endpoints';
import { loadAnalyticsWindow } from '../src/lib/marketplaces/ozon/analytics-window';
import { OzonApiError, OzonClient } from '../src/lib/marketplaces/ozon/client';

const date = '2026-01-20';
const range = { dateFrom: date, dateTo: date };
const row = (sku: number) => ({
  dimensions: [{ id: String(sku) }, { id: date }],
  metrics: [100, 1, 0, 0, 0],
});

function mockPage(fetch: (offset: number, metrics: string[]) => unknown) {
  const client = new OzonClient({ clientId: 'test', apiKey: 'test' });
  client.post = async <T>(_path: string, body: unknown): Promise<T> => {
    const { offset, metrics } = body as { offset: number; metrics: string[] };
    return fetch(offset, metrics) as T;
  };
  return client;
}

const noDelay = async () => {};
const page = (offset: number, length: number) => ({
  result: { data: Array.from({ length }, (_, i) => row(offset + i)) },
});

async function main() {
  for (const size of [0, 999, 1000, 5000, 5001, 7219]) {
    const offsets: number[] = [];
    let pauses = 0;
    const client = mockPage((offset) => {
      offsets.push(offset);
      return page(offset, Math.min(size - offset, 1000));
    });
    const result = await loadAnalyticsWindow(client, range, undefined, async () => {
      pauses++;
    });
    assert.equal(result.rows.length, size);
    assert.equal(pauses, Math.floor(size / 1000));
    assert.deepEqual(
      offsets,
      Array.from({ length: pauses + 1 }, (_, i) => i * 1000),
    );
  }
  const invalid = [
    {},
    { result: {} },
    { result: { data: [row(1), row(1)] } },
    { result: { data: [{ ...row(1), metrics: [1] }] } },
    { result: { data: [{ ...row(1), metrics: [1, 2, 3, 4, NaN] }] } },
    { result: { data: [{ ...row(1), dimensions: [{ id: '1' }, { id: '2025-01-01' }] }] } },
  ];
  for (const response of invalid) {
    await assert.rejects(
      loadAnalyticsWindow(
        mockPage(() => response),
        range,
        undefined,
        noDelay,
      ),
    );
  }
  const repeat = mockPage(() => page(0, 1000));
  await assert.rejects(loadAnalyticsWindow(repeat, range, undefined, noDelay), /повторил/);
  const full = mockPage((offset) => page(offset, 1000));
  await assert.rejects(loadAnalyticsWindow(full, range, undefined, noDelay), /слишком большое/);
  const interrupted = mockPage((offset) => {
    if (offset) throw new Error('offline');
    return page(0, 1000);
  });
  await assert.rejects(loadAnalyticsWindow(interrupted, range, undefined, noDelay), /offline/);
  const calls: number[] = [];
  const basic = mockPage((offset, metrics) => {
    calls.push(metrics.length);
    if (metrics.length > 2) throw new OzonApiError('subscription', 403, '/test');
    const { result } = page(offset, offset ? 1 : 1000);
    return { result: { data: result.data.map((r) => ({ ...r, metrics: [1, 2] })) } };
  });
  const result = await loadAnalyticsWindow(basic, range, undefined, noDelay);
  assert.equal(result.tier, 'basic');
  assert.equal(result.rows.length, 1001);
  assert.deepEqual(calls, [5, 2, 2]);
  await assert.rejects(loadAnalyticsWindow(full, range, undefined, noDelay, Date.now() + 500), /времени/);
  const stock = { sku: 42, warehouse_name: 'Склад', free_to_sell_amount: 2, reserved_amount: 0, promised_amount: 1 };
  const load = (response: unknown) => analyticsStockOnWarehouses(mockPage(() => response), { limit: 1 });
  for (const response of [
    {}, { result: {} }, { rows: [stock, stock] }, { rows: [{ ...stock, sku: 0 }] },
    { rows: [{ ...stock, warehouse_name: ' ' }] }, { rows: [{ ...stock, promised_amount: undefined }] },
    { rows: [{ ...stock, sku: Number.MAX_SAFE_INTEGER + 1 }] }, { rows: [{ ...stock, reserved_amount: 0.5 }] },
  ]) await assert.rejects(load(response), /FBO/);
  assert.deepEqual((await load({ result: { rows: [stock] } })).rows, [stock]);
  assert.deepEqual((await load({ rows: [] })).rows, []);
  console.log('OK: analytics pagination and FBO snapshots');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
