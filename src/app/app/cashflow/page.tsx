// PURPOSE: Главная страница Cashflow модуля (Block-Grid)
import { redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { loadLayout } from '@/lib/blocks/queries';
import { getPageWorkspaceScope } from '@/lib/workspaces/active';
import { CashflowClient } from './cashflow-client';

export default async function CashflowPage({ searchParams }: { searchParams: Promise<{ action?: string }> }) {
  const session = await auth();
  if (!session?.tenantId || !session.userId) redirect('/login');

  const scope = await getPageWorkspaceScope(session.tenantId, session.userId, 'cashflow');
  const layout = await loadLayout({
    tenantId: session.tenantId,
    userId: session.userId,
    pageKey: 'cashflow',
    workspaceId: scope.workspaceId,
    workspaceTemplate: scope.template,
  });

  return (
    <CashflowClient
      openAdd={(await searchParams).action === 'add'}
      tenantId={session.tenantId}
      workspaceId={scope.workspaceId}
      initialBlocks={layout.blocks}
    />
  );
}
