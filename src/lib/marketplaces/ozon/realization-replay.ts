// PURPOSE: Repair a validated, same-version Seller replay without replacing correct facts or their row IDs.
import { sql } from 'drizzle-orm';
import { ozonRealization, type NewOzonRealizationRow } from '@/lib/db/schema/marketplaces';

/** Only after the month lock, full row-number check and exact source/batch match.
 * Compare JSONB directly: key order can differ, but every attached posting must match.
 * The two freshness fields are updated separately if row 1 needed no repair.
 */
export function realizationReplaySql(
  ctx: { tenantId: string; accountId: string }, from: string, rows: NewOzonRealizationRow[],
) {
  return sql`
    UPDATE ${ozonRealization} AS saved SET
      sku = incoming.sku, offer_id = incoming."offerId", qty = incoming.qty,
      gross_kopecks = incoming."grossKopecks", commission_kopecks = incoming."commissionKopecks",
      logistics_kopecks = incoming."logisticsKopecks", ads_kopecks = incoming."adsKopecks", raw = incoming.raw
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS incoming(
      "rowNo" integer, sku text, "offerId" text, qty integer, "grossKopecks" bigint,
      "commissionKopecks" bigint, "logisticsKopecks" bigint, "adsKopecks" bigint, raw jsonb
    )
    WHERE saved.tenant_id = ${ctx.tenantId} AND saved.account_id = ${ctx.accountId}
      AND saved.period_from = ${from}::timestamp AND saved.row_no = incoming."rowNo"
      AND (saved.sku, saved.offer_id, saved.qty, saved.gross_kopecks, saved.commission_kopecks,
           saved.logistics_kopecks, saved.ads_kopecks, saved.raw #- '{report,refreshFailed}' #- '{report,checkedAt}')
        IS DISTINCT FROM
          (incoming.sku, incoming."offerId", incoming.qty, incoming."grossKopecks", incoming."commissionKopecks",
           incoming."logisticsKopecks", incoming."adsKopecks", incoming.raw #- '{report,checkedAt}')
    RETURNING saved.row_no AS "rowNo"
  `;
}
