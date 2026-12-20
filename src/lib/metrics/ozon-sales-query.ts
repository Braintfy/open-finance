// PURPOSE: Единый источник цен покупателей Ozon для таблицы, графиков, ABC и связей блоков.
import { sql, type SQL } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { analyticsAccountIds } from '@/lib/marketplaces/ozon/analytics-scope';
import { ozonAccruals } from '@/lib/db/schema/marketplaces';
import type { StockSaleLine } from '@/lib/stock/ozon-plan';
import { collectSales, emptySales } from './ozon-sales';

export type SalesRange = {
  tenantId: string;
  accountId: string | null;
  fromDate: string;
  toDateExclusive: string;
};

type SalesReader = Pick<typeof db, 'execute'>;

const items = sql`CASE WHEN jsonb_typeof(a.raw#>'{posting,products}') = 'array'
    THEN a.raw#>'{posting,products}' ELSE '[]'::jsonb END`;

function selectSaleLines(tx: SalesReader, scope: SQL) {
  return tx.execute<StockSaleLine>(sql`
      SELECT a.account_id::text AS account, a.accrual_date::text AS day, a.posting_number AS posting,
        a.delivery_schema AS scheme, a.accrual_id::text AS accrual, a.seq,
        item->>'sku' AS sku, item->>'quantity' AS quantity,
        coalesce(jsonb_typeof(item->'commission'), 'null') = 'null' AS "commissionMissing",
        item#>>'{commission,sale_price,amount}' AS amount,
        item#>>'{commission,sale_price,currency}' AS currency,
        item#>>'{commission,sale_amount,amount}' AS sale,
        item#>>'{commission,sale_amount,currency}' AS "saleCurrency",
        item#>>'{delivery,total_accrued,amount}' AS delivery,
        item#>>'{delivery,total_accrued,currency}' AS "deliveryCurrency",
        item#>>'{commission,commission,amount}' AS fee,
        item#>>'{commission,commission,currency}' AS "feeCurrency"
      FROM ${ozonAccruals} a
      CROSS JOIN LATERAL jsonb_array_elements(${items}) item
      WHERE ${scope} AND a.currency = 'RUB' AND a.accrued_category = 'POSTING'
    `);
}

// Fetch the original positions for financial returns, including purchases in earlier periods.
// The same projection as the primary sales source prevents a second definition of buyer price.
export async function relatedOzonSales(tenantId: string, tx: SalesReader, keys: { account: string; posting: string }[]) {
  if (!keys.length) return [];
  return selectSaleLines(tx, sql`a.tenant_id=${tenantId} AND a.line_kind='total' AND
    (a.account_id,a.posting_number) IN (SELECT account,posting FROM
      jsonb_to_recordset(${JSON.stringify(keys)}::jsonb) AS k(account uuid, posting text))`);
}

export async function getOzonSales(range: SalesRange, reader?: SalesReader) {
  if (reader) return readSales(range, reader);
  return db.transaction((tx) => readSales(range, tx), {
    isolationLevel: 'repeatable read', accessMode: 'read only',
  });
}

async function readSales({ tenantId, accountId, fromDate, toDateExclusive }: SalesRange, tx: SalesReader) {
  const accounts = analyticsAccountIds(tenantId, accountId);
  const scope = sql`a.tenant_id = ${tenantId}
    AND a.account_id IN (${accounts})
    AND a.accrual_date >= ${fromDate}::date
    AND a.accrual_date < ${toDateExclusive}::date AND a.line_kind = 'total'`;
  // Читаем только исходные объекты total. Стоимость услуг и повторы в разбивке не являются продажами.
  const [raw, dates] = await Promise.all([
    selectSaleLines(tx, scope),
    tx.execute<{ day: string; complete: boolean; invalid: number }>(sql`
      SELECT a.accrual_date::text AS day, count(DISTINCT a.account_id) FILTER (WHERE a.currency='RUB')
        = (SELECT count(*) FROM (${accounts}) eligible) AS complete,
        count(*) FILTER (WHERE a.currency IS DISTINCT FROM 'RUB' OR
          (a.accrued_category='POSTING' AND jsonb_array_length(${items}) = 0))::int AS invalid
      FROM ${ozonAccruals} a WHERE ${scope} GROUP BY a.accrual_date ORDER BY a.accrual_date
    `),
  ]);
  const sales = collectSales(raw);
  const incompleteDays = new Set(sales.rejectedDays);
  for (const r of dates) if (!r.complete || r.invalid) incompleteDays.add(r.day);
  const days = dates.filter((r) => !incompleteDays.has(r.day)).map((r) => r.day);
  for (const day of days) {
    if (!sales.byDay.has(day)) sales.byDay.set(day, emptySales());
  }
  return {
    ...sales,
    lines: raw,
    incompleteDays,
    coverage: {
      days: days.length,
      requested: Math.round((Date.parse(toDateExclusive) - Date.parse(fromDate)) / 86400000),
      from: days[0] ?? null,
      through: days.at(-1) ?? null,
      rejected: sales.rejected + dates.reduce((n, r) => n + r.invalid, 0),
      reversedUnits: sales.total.reversedUnits,
      reversedRub: sales.total.reversed / 100,
    },
  };
}
