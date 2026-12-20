// PURPOSE: GET /api/marketplaces/accounts/[id]/jobs/[jobId] — статус
// конкретного job-а (для polling прогресса).

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireTenantRoute } from '@/lib/auth/guards';
import { getSyncJob } from '@/lib/marketplaces/queries';

export const runtime = 'nodejs';

type RouteCtx = { params: Promise<{ id: string; jobId: string }> };

export async function GET(_req: Request, ctx: RouteCtx) {
  try {
    const { id, jobId } = await ctx.params;
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    if (!z.string().uuid().safeParse(id).success || !z.string().uuid().safeParse(jobId).success) {
      return NextResponse.json({ ok: false, error: 'Проверьте магазин и номер загрузки.' }, { status: 400 });
    }
    const job = await getSyncJob({ tenantId: tenant.ctx.tenantId, jobId });
    if (!job || job.accountId !== id) {
      return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 });
    }
    return NextResponse.json({
      ok: true,
      job: {
        id: job.id,
        kind: job.kind,
        status: job.status,
        startedAt: job.startedAt?.toISOString() ?? null,
        finishedAt: job.finishedAt?.toISOString() ?? null,
        itemsProcessed: job.itemsProcessed,
        itemsTotal: job.itemsTotal,
        stages: job.stages,
        errors: job.errors,
        createdAt: job.createdAt.toISOString(),
        updatedAt: job.updatedAt.toISOString(),
      },
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch {
    return NextResponse.json(
      { ok: false, error: 'Internal error' },
      { status: 500 },
    );
  }
}
