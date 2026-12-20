// PURPOSE: Bind all analytics reads to the same Ozon shop set, including aggregate dashboards.
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { marketplaceAccounts, ozonPerfExpenseDaily, ozonPerfSkuStats } from '@/lib/db/schema/marketplaces';
import { validStockAccount } from './stock-analytics';

export function analyticsAccountPredicate(tenantId: string, accountId: string | null) {
  if (!validStockAccount(accountId)) throw new Error('Invalid account');
  return and(
    eq(marketplaceAccounts.tenantId, tenantId),
    eq(marketplaceAccounts.marketplace, 'ozon'),
    sql`(${marketplaceAccounts.syncSettings}->>'transferOnly') IS DISTINCT FROM 'true'`,
    accountId ? eq(marketplaceAccounts.id, accountId) : eq(marketplaceAccounts.status, 'active'),
  );
}

export function analyticsAccountIds(tenantId: string, accountId: string | null) {
  return sql`SELECT id FROM ${marketplaceAccounts} WHERE ${analyticsAccountPredicate(tenantId, accountId)}`;
}

/** Historical null campaign rows may represent all campaigns. Never combine them with detail. */
export function performanceSkuRows(scope: SQL) {
  return sql`(SELECT * FROM (
    SELECT s.*, first_value(s.id) OVER (PARTITION BY s.account_id, s.sku, s.date
      ORDER BY (s.campaign_id IS NOT NULL) DESC, s.created_at DESC, s.id) AS preferred_id
    FROM ${ozonPerfSkuStats} s WHERE ${scope}
  ) ranked WHERE campaign_id IS NOT NULL OR preferred_id = id)`;
}

/** Prefer identified campaigns to old overlapping shop aggregates. Mixed dates remain incomplete. */
export function performanceExpenseRows(scope: SQL) {
  return sql`(SELECT * FROM (
    SELECT s.*,
      bool_or(starts_with(s.campaign_id, '__store__:')) OVER d AS has_summary,
      bool_or(not starts_with(s.campaign_id, '__store__:')) OVER d AS has_detail
    FROM ${ozonPerfExpenseDaily} s WHERE ${scope}
    WINDOW d AS (PARTITION BY s.account_id, s.date)
  ) scoped_expense WHERE NOT has_detail OR NOT starts_with(campaign_id, '__store__:'))`;
}
