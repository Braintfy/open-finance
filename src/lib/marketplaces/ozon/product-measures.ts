// PURPOSE: Shared product measures for the Ozon table, XLSX and My Store imports.
import type { OzonAnalyticsRow, TableColumnKey } from '@/lib/blocks/catalog/unit-ozon-analytics-types';
import { resolveEffectiveDays } from '@/components/unit-economics/ozon-analytics-filters';

const paymentKeys = new Set<TableColumnKey>([
  'revenueRub', 'soldUnits', 'priceRub', 'refundsRub', 'returnedUnits', 'afterRefundsRub',
  'marginRub', 'costOfSalesRub', 'salesPerDay', 'salesShare', 'drrPct',
]);
const adsKeys = new Set<TableColumnKey>([
  'adsRub', 'adsCpcRub', 'adsCpoAllocRub', 'views', 'clicks', 'cartAdds', 'ctr', 'cpc', 'cpm', 'drrPct',
]);
export type AnalyticsContext = {
  totalRevenue?: number;
  periodDays?: number;
  useOzonTurnover?: boolean;
  hasPaymentsData?: boolean;
  salesComplete?: boolean;
  matched?: boolean;
  hasAdsData?: boolean;
  cpoAllocated?: boolean;
  hasDrrData?: boolean;
};

export const money = (rub: number) => Math.round(rub * 100);
export const ratio = (n: number, d: number, scale = 1) => d > 0 && Number.isFinite(n) ? n * scale / d : null;

export function present(key: TableColumnKey, context: AnalyticsContext) {
  if (context.cpoAllocated === false && (key === 'adsRub' || key === 'adsCpoAllocRub' || key === 'drrPct')) return false;
  if (key === 'salesPerDay' && context.salesComplete === false) return false;
  if (key === 'salesShare' && (context.salesComplete === false || context.matched === false)) return false;
  return !(context.hasPaymentsData === false && paymentKeys.has(key)) &&
    !(context.hasAdsData === false && adsKeys.has(key)) &&
    !(context.hasDrrData === false && key === 'drrPct');
}

export function getCellValue(
  row: OzonAnalyticsRow, key: TableColumnKey, context: AnalyticsContext = {},
): string | number | null {
  if (!present(key, context)) return null;
  if (row.cpoAllocated === false && (key === 'adsRub' || key === 'adsCpoAllocRub' || key === 'drrPct')) return null;
  if (row.salesComplete === false && (key === 'salesPerDay' || key === 'salesShare')) return null;
  switch (key) {
    case 'sellerPriceRub': return row.sellerPriceRub > 0 ? row.sellerPriceRub : null;
    case 'priceRub': return row.soldUnits > 0 ? row.priceRub : null;
    case 'costRub': return (row.currentCostKnown ?? row.costRub > 0) ? row.costRub : null;
    case 'costOfSalesRub': return row.salesComplete === false || context.salesComplete === false ? null : row.costOfSalesRub ?? null;
    case 'marginRub': return row.salesComplete !== false && context.salesComplete !== false &&
      row.soldUnits > 0 && row.soldCostRub != null && row.costBasis === 'gross'
      ? Math.round((money(row.revenueRub) - money(row.soldCostRub)) / row.soldUnits) / 100 : null;
    case 'returnedUnits': return row.returnedUnits ?? null;
    case 'afterRefundsRub': return row.afterRefundsRub ?? (money(row.revenueRub) - money(row.refundsRub)) / 100;
    case 'returnPct': return ratio(row.returned, row.delivered + row.returned, 100);
    case 'drrPct': return row.revenueRub > 0 ? row.drrPct : null;
    case 'stock': return row.stockMarketplace + row.stockOwn;
    case 'stockFbo': return row.stockMarketplace;
    case 'stockFbs': return row.stockOwn;
    case 'daysOfStock': return resolveEffectiveDays(row, context.useOzonTurnover ?? true).days;
    case 'ctr': return ratio(row.clicks, row.views, 100);
    case 'cpc': return ratio(row.adsCpcRub, row.clicks);
    case 'cpm': return ratio(row.adsCpcRub, row.views, 1000);
    case 'salesPerDay': return ratio(row.soldUnits, context.periodDays ?? 0);
    case 'salesShare': return ratio(row.revenueRub, context.totalRevenue ?? 0, 100);
    default: return row[key];
  }
}
