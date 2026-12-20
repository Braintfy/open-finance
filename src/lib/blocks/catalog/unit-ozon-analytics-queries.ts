// PURPOSE: One product block field contract for the live dashboard and server-side formula sources.
import type { OzonAnalyticsResponse } from '@/lib/marketplaces/ozon/product-analytics';
import { changePct } from '@/lib/marketplaces/ozon/analytics-values';

type Field = { name: string; label: string; format: 'money' | 'number' | 'text'; value: number | string | null };
const kopecks = (rub?: number | null) => rub == null ? null : Math.round(rub * 100);
const mean = (ns: number[]) => ns.length ? Math.round(ns.reduce((s, n) => s + n, 0) * 10 / ns.length) / 10 : null;

export function productCostSummary(report: OzonAnalyticsResponse | null) {
  const c = report?.coverage;
  const costs = c?.costs;
  return {
    amountRub: c?.salesComplete && costs?.netKopecks != null ? costs.netKopecks / 100 : null,
    missing: costs?.missing ?? null,
    estimated: costs?.estimated ?? null,
    unresolvedReturns: costs?.unresolvedReturns ?? null,
    basis: costs?.mixed ? 'Смешанная' : costs?.basis === 'gross' ? 'С НДС' : costs?.basis === 'net' ? 'Без НДС' : null,
  };
}

export function productFields(report: OzonAnalyticsResponse | null): Field[] {
  const fields: Field[] = [];
  const num = (name: string, label: string, value?: number | null) =>
    fields.push({ name, label, value: value ?? null, format: 'number' });
  const money = (name: string, label: string, rub?: number | null) =>
    fields.push({ name, label, value: kopecks(rub), format: 'money' });
  const rows = report?.rows;
  const t = report?.totals;
  const c = report?.coverage;
  const paid = c?.salesComplete ? t : null;
  const ads = c?.adsComplete ? t?.adsRub : null;
  const prev = report?.previous;
  const matched = paid && !c?.unmatched;
  const top = matched ? rows?.find((r) => r.revenueRub > 0) : null;
  const bySku = matched && c?.comparable && c.productAdsComplete;
  const ratios = bySku ? rows?.flatMap((r) => r.drrPct == null ? [] : [r.drrPct]) ?? [] : [];
  const buyouts = rows?.flatMap((r) => r.buyoutPct == null ? [] : [r.buyoutPct]) ?? [];
  const unknown = rows?.some((r) => !(r.currentCostKnown ?? r.costRub > 0) && (r.stockMarketplace > 0 || r.stockOwn > 0));
  const cost = unknown ? null : rows?.reduce((sum, r) => sum + Math.round(r.costRub * 100) * (r.stockMarketplace + r.stockOwn), 0);
  money('value', 'Оплаты покупателей', paid?.revenueRub);
  money('revenue', 'Оплаты покупателей', paid?.revenueRub);
  money('ads', 'Реклама магазина', ads);
  num('soldUnits', 'Продано (шт.)', paid?.soldUnits);
  money('afterRefundsRub', 'После возвратов', paid?.afterRefundsRub);
  num('returnedUnits', 'Возвращено (шт.)', paid?.returnedUnits);
  money('refundsRub', 'Возвраты покупателям', paid?.refundsRub);
  money('totalCostRub', 'Себестоимость продаж после возвратов', productCostSummary(report).amountRub);
  money('totalProfitRub', 'Прибыль (нет расчёта)');
  num('drr', 'ДРР %', c?.comparable ? t?.drrPct : null);
  num('orders', 'Активные отправления', t?.delivered);
  num('cancelled', 'Отменённые отправления', t?.cancelled);
  num('returned', 'Возвращённые отправления', t?.returned);
  num('qtyDelivered', 'Штук в заказах', rows?.reduce((s, r) => s + r.qtyDelivered, 0));
  num('productsWithSales', 'Товары с продажами', matched ? paid.productsWithSales : null);
  num('rowsCount', 'Товаров в каталоге', rows?.length);
  num('stockTotal', 'Витрина Ozon FBO и FBS (шт.)', rows?.reduce((s, r) => s + r.stockMarketplace + r.stockOwn, 0));
  num('avgBuyoutPct', 'Средняя доля активных отправлений %', mean(buyouts));
  money('top1Revenue', 'Оплаты топ-1 SKU', top?.revenueRub);
  fields.push({ name: 'top1Article', label: 'Артикул топ-1 SKU', value: top?.article ?? null, format: 'text' });
  fields.push({ name: 'top1Name', label: 'Название топ-1 SKU', value: top?.name ?? null, format: 'text' });
  num('top1Drr', 'ДРР топ-1 SKU %', bySku ? top?.drrPct : null);
  money('top1Ads', 'Реклама топ-1 SKU', bySku ? top?.adsRub : null);
  num('avgDrr', 'Средний ДРР по SKU %', mean(ratios));
  num('maxDrr', 'Максимальный ДРР %', ratios.length ? ratios.reduce((a, b) => Math.max(a, b)) : null);
  fields.push({ name: 'totalStockValueRub', label: 'Витрина Ozon FBO и FBS по текущей себестоимости', value: cost ?? null, format: 'money' });
  money('revenuePrev', 'Оплаты за прошлый период', prev?.revenueRub);
  money('adsPrev', 'Реклама за прошлый период', prev?.adsRub);
  num('ordersPrev', 'Активные отправления за прошлый период', prev?.delivered);
  num('deltaRevenuePct', 'Δ Оплаты %', changePct(paid?.revenueRub ?? null, prev?.revenueRub ?? null));
  num('deltaAdsPct', 'Δ Реклама %', changePct(ads ?? null, prev?.adsRub ?? null));
  num('deltaOrdersPct', 'Δ Активные отправления %', changePct(t?.delivered ?? null, prev?.delivered ?? null));
  return fields;
}
