// PURPOSE: Only the current tenant's owner and administrators can change the stock ledger or pricing.
import { and, eq, inArray } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { db } from '@/lib/db/client';
import { memberships } from '@/lib/db/schema/users';
import type { StockCtx } from './queries';

export async function canManageStock({ tenantId, userId }: StockCtx): Promise<boolean> {
  const [row] = await db.select({ id: memberships.id }).from(memberships).where(and(
    eq(memberships.tenantId, tenantId), eq(memberships.userId, userId), inArray(memberships.role, ['owner', 'admin']),
  )).limit(1);
  return !!row;
}

export async function requireStockWrite(): ReturnType<typeof requireTenantRoute> {
  const t = await requireTenantRoute();
  if (!t.ok || await canManageStock(t.ctx)) return t;
  return { ok: false, response: NextResponse.json({ ok: false, error: 'Изменять склад может владелец или администратор.' }, { status: 403 }) };
}
