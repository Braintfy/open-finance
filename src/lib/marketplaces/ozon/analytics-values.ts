// PURPOSE: Identical KPI and chart bindings on the dashboard and in the server-side source picker.
import type { OzonRangeTotals } from './analytics-range';

export type Overview = Pick<OzonRangeTotals, 'kpi' | 'coverage'>;
type Field = { name: string; label: string; value: number | null; format: 'money' | 'number' };

const percent = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
export function formatAnalyticsPercent(n: number | null): string {
  return n == null || !Number.isFinite(n) ? '—' : percent.format(n) + ' %';
}

function roundedChange(points: number) {
  // Neutral changes should never be formatted as “−0 %”.
  const rounded = Math.round(Math.abs(points) * 10) / 10;
  return rounded && points < 0 ? -rounded : rounded;
}

export function changePct(current: number | null, prior: number | null) {
  return current == null || prior == null || prior <= 0 ? null : roundedChange((current - prior) / prior * 100);
}

export function changePoints(current: number | null, prior: number | null) {
  return current == null || prior == null ? null : roundedChange(current - prior);
}

/** Use null for incomplete data in formulas. The dashboard may also display a marked partial sum. */
export function overviewFields(current: Overview | null, previous?: Overview | null) {
  const sales = current?.coverage.salesComplete ? current.kpi : null;
  const ads = current?.coverage.adsComplete ? current.kpi.adsRub : null;
  const result: Field[] = [];
  const money = (name: string, label: string, v?: number | null) =>
    result.push({ name, label, value: v == null ? null : Math.round(v * 100), format: 'money' });
  const num = (name: string, label: string, v?: number | null) =>
    result.push({ name, label, value: v ?? null, format: 'number' });
  money('value', 'Оплаты покупателей', sales?.revenueRub);
  money('revenue', 'Оплаты до возвратов', sales?.revenueRub);
  money('refundsRub', 'Возвраты покупателям', sales?.refundsRub);
  money('afterRefundsRub', 'После возвратов', sales?.afterRefundsRub);
  num('orders', 'Продано шт.', sales?.orders);
  num('returnedUnits', 'Возвращено шт.', sales?.returnedUnits);
  money('ads', 'Расход на рекламу', ads);
  num('drr', 'ДРР %', sales?.drrPct);
  money('aov', 'Средняя цена покупки', sales?.aovRub);
  money('cpo', 'Реклама на штуку', sales?.cpoRub);
  if (previous !== undefined) {
    const prior = previous?.coverage.salesComplete ? previous.kpi : null;
    const priorAds = previous?.coverage.adsComplete ? previous.kpi.adsRub : null;
    money('revenuePrev', 'Оплаты за период сравнения', prior?.revenueRub);
    num('ordersPrev', 'Продано за период сравнения', prior?.orders);
    money('adsPrev', 'Реклама за период сравнения', priorAds);
    num('deltaRevenuePct', 'Δ Оплаты %', changePct(sales?.revenueRub ?? null, prior?.revenueRub ?? null));
    num('deltaOrdersPct', 'Δ Продано шт. %', changePct(sales?.orders ?? null, prior?.orders ?? null));
    num('deltaAdsPct', 'Δ Реклама %', changePct(ads, priorAds));
  }
  return result;
}

export function overviewValues(current: Overview | null, previous?: Overview | null) {
  const fields = overviewFields(current, previous);
  return {
    ...Object.fromEntries(fields.map((f) => [f.name, f.value])),
    __labels: fields.map((f) => f.name + '=' + f.label).join(','),
    __money: fields.filter((f) => f.format === 'money').map((f) => f.name).join(','),
  };
}
