// PURPOSE: API для управления вкладками Юнит-экономики (CRUD).
// GET    — список вкладок (seed дефолтов если пусто).
// POST   — создать новую custom-вкладку (опционально клонировать существующую).

import { NextResponse, type NextRequest } from 'next/server';
import { requireTenantRoute } from '@/lib/auth/guards';
import { checkTabTarget, createTabInput } from '@/lib/unit-economics/tab-input';
import { listTabs, createTab } from '@/lib/unit-economics/tabs-queries';
import { getActiveWorkspacePageScope } from '@/lib/workspaces/active';

export async function GET() {
  try {
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const session = tenant.ctx;
    // Вкладки — per-workspace: у каждого кабинета свой набор.
    const workspace = await getActiveWorkspacePageScope(session.tenantId, session.userId);
    const tabs = await listTabs({
      tenantId: session.tenantId,
      userId: session.userId,
      workspace,
    });
    return NextResponse.json({ ok: true, tabs });
  } catch {
    console.error('[api/unit-economics/tabs] GET failed');
    return NextResponse.json({ ok: false, error: 'Internal error' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const session = tenant.ctx;
    const parsed = createTabInput.safeParse(await req.json().catch(() => null));
    const workspace = await getActiveWorkspacePageScope(session.tenantId, session.userId);
    if (!parsed.success || !checkTabTarget(workspace.workspaceId, req.nextUrl.searchParams.get('workspaceId'))) {
      return NextResponse.json({ ok: false, error: 'Проверьте название вкладки и кабинет.' }, { status: 400 });
    }
    const tab = await createTab({
      tenantId: session.tenantId, userId: session.userId, workspace, ...parsed.data,
    });
    if (!tab) {
      return NextResponse.json({ ok: false, error: 'Вкладка для копирования не найдена.' }, { status: 404 });
    }
    return NextResponse.json({ ok: true, tab });
  } catch {
    console.error('[api/unit-economics/tabs] POST failed');
    return NextResponse.json({ ok: false, error: 'Internal error' }, { status: 500 });
  }
}
