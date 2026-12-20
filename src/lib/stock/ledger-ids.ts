// PURPOSE: Keep large inventory replays below PostgreSQL's parameter limit without splitting the ledger.
import { inArray, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

export function ledgerIds(column: AnyPgColumn, ids: string[]) {
  if (ids.length <= 5000) return inArray(column, ids);
  return sql`${column} IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))`;
}
