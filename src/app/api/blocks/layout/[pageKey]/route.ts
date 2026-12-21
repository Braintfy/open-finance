// PURPOSE: Personal layout reads, saves, beacon flushes and resets in a single validated workspace.
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireTenantRoute } from '@/lib/auth/guards';
import { loadLayout, saveLayout, deleteLayout } from '@/lib/blocks/queries';
import { getDefaultLayout } from '@/lib/blocks/default-layouts';
import { layoutBody, requestedLayoutScope } from '@/lib/blocks/layout-input';
import { getWorkspaceScope } from '@/lib/workspaces/active';
import { getWorkspaceById } from '@/lib/workspaces/queries';

const PageKey = z.string().min(1).max(64).regex(/^[a-z0-9_-]+$/i);
type Context = { params: Promise<{ pageKey: string }> };

async function layoutTarget(req: Request, { params }: Context) {
  const tenant = await requireTenantRoute();
  if (!tenant.ok) return tenant;
  const { tenantId, userId } = tenant.ctx;
  const key = PageKey.safeParse((await params).pageKey);
  if (!key.success) {
    return {
      ok: false as const,
      response: NextResponse.json({ ok: false, error: 'Invalid pageKey' }, { status: 400 }),
    };
  }
  const scope = await requestedLayoutScope(
    await getWorkspaceScope(tenantId, userId),
    key.data,
    new URL(req.url).searchParams,
    (id) => getWorkspaceById({ tenantId, userId, id }),
  );
  if (!scope) {
    return {
      ok: false as const,
      response: NextResponse.json(
        { ok: false, error: 'Кабинет недоступен. Обновите страницу и проверьте выбранный кабинет.' },
        { status: 409 },
      ),
    };
  }
  return {
    ok: true as const,
    target: { tenantId, userId, pageKey: key.data, workspaceId: scope.workspaceId },
    template: scope.template,
  };
}

export async function GET(req: Request, context: Context) {
  try {
    const result = await layoutTarget(req, context);
    if (!result.ok) return result.response;
    const layout = await loadLayout({ ...result.target, workspaceTemplate: result.template });
    return NextResponse.json({ ok: true, ...layout });
  } catch {
    console.error('[api/blocks/layout] GET failed');
    return NextResponse.json({ ok: false, error: 'Internal error' }, { status: 500 });
  }
}

export async function PUT(req: Request, context: Context) {
  try {
    const result = await layoutTarget(req, context);
    if (!result.ok) return result.response;
    // Both fetch and the legacy sendBeacon Blob carry JSON. Read the stream exactly once.
    const body = layoutBody.safeParse(await req.json().catch(() => null));
    if (!body.success) {
      return NextResponse.json(
        { ok: false, error: body.error.issues[0]?.message ?? 'Bad request' },
        { status: 400 },
      );
    }
    await saveLayout({ ...result.target, ...body.data });
    return NextResponse.json({ ok: true });
  } catch {
    console.error('[api/blocks/layout] save failed');
    return NextResponse.json({ ok: false, error: 'Internal error' }, { status: 500 });
  }
}

export const POST = PUT;

export async function DELETE(req: Request, context: Context) {
  try {
    const result = await layoutTarget(req, context);
    if (!result.ok) return result.response;
    await deleteLayout(result.target);
    const defaults = getDefaultLayout(result.target.pageKey, result.template);
    return NextResponse.json({ ok: true, ...defaults });
  } catch {
    console.error('[api/blocks/layout] DELETE failed');
    return NextResponse.json({ ok: false, error: 'Internal error' }, { status: 500 });
  }
}
