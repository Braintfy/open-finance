// PURPOSE: Authenticated read-only site stock and local mapping controls. No remote connections from HTTP.
import { NextResponse } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { rateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { requireStockWrite } from '@/lib/stock/access';
import { stockErrorResponse } from '@/lib/stock/http';
import type { StockCtx } from '@/lib/stock/queries';
import { editSite, readSite, refreshStorefront } from '@/lib/store-inventory/queries';
import { siteCommand, siteQuery } from '@/lib/store-inventory/request';

const ok = (data: unknown) => NextResponse.json({ ok: true, data }, { headers: { 'Cache-Control': 'private, no-store' } });
const allow = ({ tenantId, userId }: StockCtx, action: 'read' | 'edit') => rateLimit({
  key: ['stock:sites', action, tenantId, userId].join(':'), windowSec: 60, limit: action === 'read' ? 120 : 40,
});

export async function GET(req: Request) {
  try {
    const t = await requireTenantRoute();
    if (!t.ok) return t.response;
    const view = siteQuery(new URL(req.url));
    const gate = await allow(t.ctx, 'read');
    if (!gate.ok) return rateLimitResponse(gate);
    return ok(await readSite(t.ctx, view));
  } catch (error) { return stockErrorResponse('sites', error); }
}

export async function POST(req: Request) {
  try {
    const t = await requireStockWrite();
    if (!t.ok) return t.response;
    const gate = await allow(t.ctx, 'edit');
    if (!gate.ok) return rateLimitResponse(gate);
    const cmd = await siteCommand(req);
    if (cmd.action === 'catalog') {
      const external = await rateLimit({
        key: ['stock:storefront', t.ctx.tenantId, t.ctx.userId].join(':'), windowSec: 60, limit: 3,
      });
      if (!external.ok) return rateLimitResponse(external);
      return ok(await refreshStorefront(t.ctx, cmd));
    }
    return ok(await editSite(t.ctx, cmd));
  } catch (error) { return stockErrorResponse('sites', error); }
}
