// PURPOSE: Remove one explicitly selected Ozon AI report in the active shop and block.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireTenantRoute } from '@/lib/auth/guards';
import { deleteReport, hasOzonAccount } from '@/lib/marketplaces/ozon/ai-insights-queries';

export const runtime = 'nodejs';

const ScopeSchema = z.object({
  blockId: z.string().trim().min(1).max(64),
  accountId: z.string().uuid(),
  reportId: z.string().uuid(),
});

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ reportId: string }> },
) {
  const auth = await requireTenantRoute();
  if (!auth.ok) return auth.response;
  const { tenantId, userId } = auth.ctx;
  const search = new URL(req.url).searchParams;
  const scope = ScopeSchema.safeParse({
    reportId: (await params).reportId, blockId: search.get('blockId'), accountId: search.get('accountId'),
  });
  if (!scope.success) return NextResponse.json({ ok: false }, { status: 400 });
  try {
    if (!await hasOzonAccount(tenantId, scope.data.accountId)) {
      return NextResponse.json({ ok: false }, { status: 404 });
    }
    const deleted = await deleteReport({ tenantId, userId, ...scope.data });
    return NextResponse.json({ ok: deleted }, { status: deleted ? 200 : 404 });
  } catch {
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
