// PURPOSE: Read one shop and calendar month from local facts. No Seller requests from dashboard renders.
import { sql, type SQL } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { marketplaceAccounts, ozonAccruals, ozonAccrualTypes, ozonRealization } from '@/lib/db/schema/marketplaces';
import { addMonths, diffDays, lastDayOfMonth } from '@/lib/metrics/period';
import { stockAccountPredicate } from './cluster-stocks-sql';
import { getOzonAdsTotals } from './ads-totals';
import { checkPostingLedger, reconcileServices, type AccrualSale, type PostingCheck } from './settlement';
import { isRealizationStale, REPORT_SOURCE } from './realization-batch';
import { existingRealization } from './upsert';
import { getCostOfSales } from '@/lib/stock/cost-of-sales';
import { getOzonSales } from '@/lib/metrics/ozon-sales-query';
import { sumMoney } from './finance-balance';

type Control = { events: number; uniqueIds: number; days: number; net: string; failed: number; deliveryGaps: number };
type Service = { code: string; debit: string; credit: string; count: number };

// Null and malformed fields must become an invalid ledger row, never zero or a failed SQL cast.
function cents(value: SQL) {
  return sql`CASE WHEN btrim(${value}) ~ '^[+-]?[0-9]{1,14}([.][0-9]{1,32})?$'
    THEN round((${value})::numeric * 100) END`;
}

function postingAmounts(side: 'delivery_commission' | 'return_commission') {
  const sum = (...fields: string[]) => sql`(${sql.join(fields.map((field) =>
    cents(sql`p->${side}::text->>${field}::text`)), sql` + `)})`;
  return {
    paid: sum('amount'), bonus: sum('bonus'), fee: sum('standard_fee', 'commission'),
    partners: sum('compensation', 'pick_up_point_coinvestment', 'stars', 'bank_coinvestment'),
  };
}

export async function getOzonSettlement(tenantId: string, selectedId: string | null, from: string) {
  // A month replacement can commit between any two reads, including the Performance breakdown.
  return db.transaction((tx) => readSettlement(tx, tenantId, selectedId, from), {
    isolationLevel: 'repeatable read', accessMode: 'read only',
  });
}

async function readSettlement(
  tx: Pick<typeof db, 'execute' | 'select'>, tenantId: string, selectedId: string | null, from: string,
) {
  const shops = await tx.select({ id: marketplaceAccounts.id }).from(marketplaceAccounts)
    .where(stockAccountPredicate(tenantId, selectedId)).limit(2);
  if (shops.length !== 1) return null;
  const accountId = shops[0].id;
  const to = addMonths(from, 1);
  const period = { tenantId, accountId, fromDate: from, toDateExclusive: to };
  const scope = sql`a.tenant_id = ${tenantId} AND a.account_id = ${accountId}
    AND a.accrual_date >= ${from}::date AND a.accrual_date < ${to}::date`;
  const documentScope = sql`r.tenant_id = ${tenantId} AND r.account_id = ${accountId}
    AND r.period_from = ${from}::timestamp AND r.raw #>> '{header,source}' = ${REPORT_SOURCE}`;
  const products = sql`CASE WHEN jsonb_typeof(a.raw#>'{posting,products}') = 'array'
    THEN a.raw#>'{posting,products}' ELSE '[]'::jsonb END`;
  const sale = postingAmounts('delivery_commission');
  const refund = postingAmounts('return_commission');
  const [control, fees, lines, snapshot, postings, perf] = await Promise.all([
    tx.execute<Control>(sql`
      WITH parts AS (
        SELECT a.accrual_date, a.seq, max(accrual_id) AS id,
          max(amount_kopecks) FILTER (WHERE line_kind='total') AS total,
          bool_and(currency IS NOT DISTINCT FROM 'RUB') AS rub,
          coalesce(sum(amount_kopecks) FILTER (WHERE line_kind IN
            ('item_fee','non_item_fee','commission_sale_amount','commission_commission','delivery_total')),0) AS subtotal,
          coalesce(sum(amount_kopecks) FILTER (WHERE line_kind='delivery_total'),0) AS freight,
          coalesce(sum(amount_kopecks) FILTER (WHERE line_kind='delivery_service'),0) AS details
        FROM ${ozonAccruals} a WHERE ${scope} GROUP BY a.accrual_date, a.seq
      ), discounts AS (
        SELECT a.accrual_date, a.seq, sum(${cents(sql`p#>>'{commission,bonus,amount}'`)}) AS extra
        FROM ${ozonAccruals} a CROSS JOIN LATERAL jsonb_array_elements(${products}) p
        WHERE ${scope} AND a.line_kind='total' AND a.accrued_category='POSTING'
          AND p#>>'{commission,sale_commission,amount}' IS NULL
          AND ${cents(sql`p#>>'{commission,sale_price,amount}'`)} + ${cents(sql`p#>>'{commission,coinvestment,amount}'`)}
            = ${cents(sql`p#>>'{commission,sale_amount,amount}'`)}
        GROUP BY a.accrual_date, a.seq
      )
      SELECT count(*)::int events, count(DISTINCT id)::int AS "uniqueIds",
        count(DISTINCT accrual_date)::int AS days, coalesce(sum(total),0)::text AS net,
        count(*) FILTER (WHERE NOT rub OR total IS DISTINCT FROM subtotal + coalesce(extra,0))::int AS failed,
        count(*) FILTER (WHERE freight <> details)::int AS "deliveryGaps"
      FROM parts LEFT JOIN discounts USING (accrual_date, seq)
    `),
    tx.execute<Service>(sql`
      SELECT coalesce(nullif(t.name, ''), 'Код ' || a.fee_type_id::text, 'Без кода') AS code,
        sum(least(a.amount_kopecks, 0))::text debit, sum(greatest(a.amount_kopecks, 0))::text credit,
        count(*)::int count
      FROM ${ozonAccruals} a LEFT JOIN ${ozonAccrualTypes} t ON t.tenant_id=a.tenant_id
        AND t.account_id=a.account_id AND t.type_id=a.fee_type_id
      WHERE ${scope} AND a.currency='RUB' AND a.line_kind IN ('item_fee','non_item_fee','delivery_service')
      GROUP BY 1
    `),
    tx.execute<AccrualSale>(sql`
      SELECT a.account_id::text AS account, a.accrual_date::text AS day, a.posting_number AS posting,
        p->>'sku' AS sku, p->>'quantity' AS quantity, p#>>'{commission,sale_price,amount}' AS amount,
        coalesce(jsonb_typeof(p->'commission'), 'null') = 'null' AS "commissionMissing",
        p#>>'{commission,sale_price,currency}' AS currency, p#>>'{commission,sale_amount,amount}' AS sale,
        p#>>'{commission,sale_amount,currency}' AS "saleCurrency",
        p#>>'{commission,sale_commission,amount}' AS "saleCommission",
        p#>>'{commission,commission,currency}' AS "feeCurrency",
        p#>>'{commission,commission,amount}' AS fee, p#>>'{commission,bonus,amount}' AS bonus,
        p#>>'{commission,coinvestment,amount}' AS partners, p#>>'{delivery,total_accrued,amount}' AS delivery,
        p#>>'{delivery,total_accrued,currency}' AS "deliveryCurrency"
      -- Missing products must reach the ledger. Only validated delivery-only products are skipped there.
      FROM ${ozonAccruals} a LEFT JOIN LATERAL jsonb_array_elements(${products}) p ON TRUE
      WHERE ${scope} AND a.line_kind='total' AND a.accrued_category='POSTING'
    `),
    existingRealization({ tenantId, accountId }, new Date(`${from}T00:00:00Z`), tx),
    tx.execute<PostingCheck>(sql`
      SELECT p->>'postingNumber' AS posting, p#>>'{item,sku}' AS sku,
        ${sale.paid} AS paid, ${refund.paid} AS refunds,
        p#>>'{delivery_commission,quantity}' AS sold, p#>>'{return_commission,quantity}' AS returned,
        -${sale.fee} AS "salesFee", ${refund.fee} AS "returnFee",
        ${sale.bonus} AS "salesBonus", -${refund.bonus} AS "returnBonus",
        ${sale.partners} AS "salesPartners", -${refund.partners} AS "returnPartners"
      FROM ${ozonRealization} r CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(r.raw->'postingsBySku') = 'array' THEN r.raw->'postingsBySku' ELSE '[]'::jsonb END) p
      WHERE ${documentScope}
    `),
    getOzonAdsTotals(period, tx),
  ]);
  const { report, checkedAt, refreshFailed } = snapshot;
  const stale = isRealizationStale(from, snapshot);
  const full = snapshot.intact && report?.from === from && report.to === lastDayOfMonth(from);
  const balance = full ? report.balance : null;
  const check = checkPostingLedger(lines, postings, full ? report.totals : null, balance);
  const services = fees.map((x) => ({ ...x, debit: Number(x.debit), credit: Number(x.credit) }));
  if (check.discount.count) services.push(check.discount);
  const detail = reconcileServices(services, balance);
  const chargedAds = -sumMoney(detail.filter((s) => ['PayPerClick', 'Promotion'].includes(s.code)).map((s) => s.net));
  const verify = control[0];
  const deducted = sumMoney(detail.map((s) => s.debit));
  const credited = sumMoney(detail.map((s) => s.credit));
  const net = Number(verify.net);
  const serviceNet = deducted + credited;
  const delta = sumMoney([check.sales.net, check.returns.net, serviceNet, -net]);
  const status = full && !stale && !!balance && balance.accrued === net && verify.uniqueIds === verify.events &&
    report.postingCount === postings.length &&
    check.ok && detail.every((r) => r.checked) && !delta && !verify.failed && !verify.deliveryGaps &&
    verify.days === diffDays(from, to);
  const source = await getOzonSales(period, tx);
  const { summary: costs } = await getCostOfSales(tenantId, source, tx);
  const resultAfterGoods = status && !refreshFailed && costs.netKopecks != null && !costs.unresolvedReturns &&
    costs.basis === 'gross' && !costs.estimated ? sumMoney([net, -costs.netKopecks]) : null;
  return {
    accountId, costs, resultAfterGoods,
    verified: status, checkedAt, stale, refreshFailed, from, to: lastDayOfMonth(from), reportThrough: report?.to ?? null,
    expectedRows: report?.summaryCount ?? null, expectedPostings: report?.postingCount ?? null,
    documents: report?.documents ?? 0, rows: snapshot.count, postings: postings.length,
    requested: diffDays(from, to), ...verify, net, check, balance, detail, deducted, credited, serviceNet, delta,
    balanceGap: balance ? net - balance.accrued : null, chargedAds,
    performance: perf.adsSource === 'expense' ? {
      money: Math.round(perf.breakdown.moneyRub * 100), bonus: Math.round(perf.breakdown.bonusRub * 100),
      total: Math.round(perf.breakdown.expenseRub * 100),
      days: perf.coveredDates.length,
      cpc: Math.round(perf.breakdown.comparableCpcRub * 100),
      cpo: Math.round(perf.breakdown.comparableCpoRub * 100),
      splitGap: Math.round((perf.breakdown.splitGapRub ?? 0) * 100),
      splitGapDays: perf.breakdown.splitGapDays,
      missingCpcDays: perf.breakdown.missingCpcDays,
      adjustments: perf.breakdown.corrections,
      adjustment: Math.round(perf.breakdown.correctionRub * 100),
      residual: perf.breakdown.residualRub === null ? null : Math.round(perf.breakdown.residualRub * 100),
    } : null,
  };
}
export type OzonSettlement = NonNullable<Awaited<ReturnType<typeof getOzonSettlement>>>;
