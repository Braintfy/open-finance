// PURPOSE: Настройки — видимость разделов навигации, общие предпочтения
import { redirect } from 'next/navigation';
import { auth } from '@/lib/auth';
import { canTransfer } from '@/lib/product-transfer/queries';
import { loadLayout } from '@/lib/blocks/queries';
import { getPageWorkspaceScope } from '@/lib/workspaces/active';
import { SettingsClient } from './settings-client';

export default async function SettingsPage() {
  const session = await auth();
  if (!session?.userId || !session.tenantId) redirect('/login');

  // 'nav' — ОБЩАЯ раскладка (сайдбар один на все кабинеты) → default-кабинет.
  const scope = await getPageWorkspaceScope(session.tenantId, session.userId, 'nav');
  const [navLayout, access] = await Promise.all([
    loadLayout({
      tenantId: session.tenantId,
      userId: session.userId,
      pageKey: 'nav',
      workspaceId: scope.workspaceId,
      workspaceTemplate: scope.template,
    }),
    canTransfer({ tenantId: session.tenantId, userId: session.userId }).catch(() => false),
  ]);

  return (
    <SettingsClient
      canTransfer={access}
      initialHidden={navLayout.hiddenSections ?? []}
      isAdmin={session.globalRole === 'admin' || session.globalRole === 'super_admin'}
    />
  );
}
