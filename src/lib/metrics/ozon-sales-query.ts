// PURPOSE: Единый источник цен покупателей Ozon для таблицы, графиков, ABC и связей блоков.
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { ozonAccruals } from '@/lib/db/schema/marketplaces';
import { collectSales, emptySales, type SaleLine } from './ozon-sales';

export type SalesRange = {
  tenantId: string;
  accountId: string | null;
  fromDate: string;
  toDateExclusive: string;
};

export async function getOzonSales({ tenantId, accountId, fromDate, toDateExclusive }: SalesRange) {
  const scope = sql`a.tenant_id = ${tenantId}
    ${accountId ? sql`AND a.account_id = ${accountId}` : sql``}
    AND a.accrual_date >= ${fromDate}::date
    AND a.accrual_date < ${toDateExclusive}::date AND a.line_kind = 'total'`;
  // Читаем только исходные объекты total. Стоимость услуг и повторы в разбивке не являются продажами.
  const [raw, dates] = await Promise.all([
    db.execute<SaleLine>(sql`
      SELECT a.account_id::text AS account, a.accrual_date::text AS day, a.posting_number AS posting,
        item->>'sku' AS sku, item->>'quantity' AS quantity,
        item#>>'{commission,sale_price,amount}' AS amount,
        item#>>'{commission,sale_price,currency}' AS currency
      FROM ${ozonAccruals} a
      CROSS JOIN LATERAL jsonb_array_elements(a.raw#>'{posting,products}') item
      WHERE ${scope} AND a.accrued_category = 'POSTING'
        AND jsonb_typeof(item->'commission') = 'object'
    `),
    db.execute<{ day: string }>(sql`
      SELECT DISTINCT a.accrual_date::text AS day FROM ${ozonAccruals} a
      WHERE ${scope} ORDER BY day
    `),
  ]);
  const sales = collectSales(raw);
  const days = dates.map((r) => r.day);
  for (const day of days) {
    if (!sales.byDay.has(day)) sales.byDay.set(day, emptySales());
  }
  return {
    ...sales,
    coverage: {
      days: days.length,
      requested: Math.round((Date.parse(toDateExclusive) - Date.parse(fromDate)) / 86400000),
      from: days[0] ?? null,
      through: days.at(-1) ?? null,
      rejected: sales.rejected,
    },
  };
}
