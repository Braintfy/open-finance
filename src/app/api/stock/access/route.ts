// PURPOSE: Resolve write access for stock blocks on any page without loading the price book.
import { NextResponse } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { canManageStock } from '@/lib/stock/access';
import { stockErrorResponse } from '@/lib/stock/http';

export async function GET() {
  try {
    const t = await requireTenantRoute();
    if (!t.ok) return t.response;
    const canEdit = await canManageStock(t.ctx);
    return NextResponse.json({ ok: true, tenantId: t.ctx.tenantId, canEdit }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    return stockErrorResponse('access', error);
  }
}
