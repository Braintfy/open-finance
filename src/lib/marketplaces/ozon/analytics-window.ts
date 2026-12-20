// PURPOSE: Собрать полное окно Ozon по SKU и дням до замены снимка в базе.
import type { OzonClient } from './client';
import { analyticsData, analyticsDataWithFallback } from './endpoints';
import type { AnalyticsDataRow } from './types';

const PAGE_SIZE = 1000;
// Минутные паузы не должны занять весь час, отведённый на ночной синк.
const MAX_PAGES = 30;
const waitForNextPage = () => new Promise<void>((resolve) => setTimeout(resolve, 60_000));

export async function loadAnalyticsWindow(
  client: OzonClient,
  range: { dateFrom: string; dateTo: string },
  onProgress?: (count: number) => void,
  pause = waitForNextPage,
) {
  const query = { ...range, limit: PAGE_SIZE, dimension: ['sku', 'day'] as const };
  const { tier, metrics, response } = await analyticsDataWithFallback(client, {
    ...query,
    offset: 0,
  });
  const rows: Array<{ sku: string; date: string; values: number[]; raw: AnalyticsDataRow }> = [];
  const keys = new Set<string>();
  let page = response;

  for (let n = 0; n < MAX_PAGES; n++) {
    if (n > 0) {
      await pause();
      // После первой страницы сохраняем тот же набор и порядок метрик.
      page = await analyticsData(client, { ...query, metrics, offset: n * PAGE_SIZE });
    }
    const data = page?.result?.data;
    if (!Array.isArray(data) || data.length > PAGE_SIZE) {
      throw new Error('Ozon вернул некорректную страницу аналитики');
    }
    for (const raw of data) {
      const sku = raw?.dimensions?.[0]?.id?.trim();
      const date = raw?.dimensions?.[1]?.id?.trim();
      const values = raw?.metrics;
      if (
        !sku ||
        !date ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        date < range.dateFrom ||
        date > range.dateTo ||
        !Array.isArray(values) ||
        values.length !== metrics.length ||
        !values.every(Number.isFinite)
      ) {
        throw new Error('Ozon вернул некорректную строку аналитики');
      }
      const key = date + ':' + sku;
      if (keys.has(key)) throw new Error('Ozon повторил SKU и день при загрузке аналитики');
      keys.add(key);
      rows.push({ sku, date, values, raw });
    }
    onProgress?.(rows.length);
    if (data.length < PAGE_SIZE) return { tier, metrics, rows };
  }
  throw new Error('Окно аналитики Ozon слишком большое. Выберите меньший период.');
}
