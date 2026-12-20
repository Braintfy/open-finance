// PURPOSE: API для одной вкладки Юнит-экономики.
// PATCH — переименовать (label, icon).
// DELETE — soft-delete default или hard-delete custom (+ cascade блоков).

import { NextResponse, type NextRequest } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { checkTabTarget, updateTabInput } from '@/lib/unit-economics/tab-input';
import { renameTab, restoreDefaultTab, deleteTab } from '@/lib/unit-economics/tabs-queries';
import { getActiveWorkspacePageScope } from '@/lib/workspaces/active';

type Ctx = { params: Promise<{ id: string }> };

export async function PATCH(req: NextRequest, ctx: Ctx) {
  try {
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const session = tenant.ctx;
    const { id } = await ctx.params;
    const workspace = await getActiveWorkspacePageScope(session.tenantId, session.userId);
    const parsed = updateTabInput.safeParse(await req.json().catch(() => null));
    if (!parsed.success || !checkTabTarget(workspace.workspaceId, req.nextUrl.searchParams.get('workspaceId'), id)) {
      return NextResponse.json({ ok: false, error: 'Проверьте вкладку и кабинет.' }, { status: 400 });
    }
    const target = { tenantId: session.tenantId, userId: session.userId, workspace, id };
    const tab = 'restore' in parsed.data
      ? await restoreDefaultTab(target)
      : await renameTab({ ...target, ...parsed.data });
    if (!tab) {
      return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 });
    }
    return NextResponse.json({ ok: true, tab });
  } catch {
    console.error('[api/unit-economics/tabs/:id] PATCH failed');
    return NextResponse.json({ ok: false, error: 'Internal error' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest, ctx: Ctx) {
  try {
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const session = tenant.ctx;
    const { id } = await ctx.params;
    const workspace = await getActiveWorkspacePageScope(session.tenantId, session.userId);
    if (!checkTabTarget(workspace.workspaceId, req.nextUrl.searchParams.get('workspaceId'), id)) {
      return NextResponse.json({ ok: false, error: 'Проверьте вкладку и кабинет.' }, { status: 400 });
    }
    const result = await deleteTab({
      tenantId: session.tenantId,
      userId: session.userId,
      id,
      workspace,
    });
    if (!result.deleted) {
      return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 });
    }
    return NextResponse.json({ ok: true, kind: result.kind });
  } catch {
    console.error('[api/unit-economics/tabs/:id] DELETE failed');
    return NextResponse.json({ ok: false, error: 'Internal error' }, { status: 500 });
  }
}
