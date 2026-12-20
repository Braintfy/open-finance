// PURPOSE: Главный экран дашборда — Block-Grid
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { eq } from 'drizzle-orm';
import { auth } from '@/lib/auth';
import { db } from '@/lib/db/client';
import { tenants } from '@/lib/db/schema/tenants';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { getCashflowSummary } from '@/lib/cashflow/queries';
import { resolvePeriod } from '@/lib/blocks/period-resolver';
import { loadLayout } from '@/lib/blocks/queries';
import { getPageWorkspaceScope } from '@/lib/workspaces/active';
import { DashboardClient } from './dashboard-client';

export default async function DashboardPage() {
  const session = await auth();
  if (!session?.userId) redirect('/login');

  let tenant: typeof tenants.$inferSelect | undefined;
  if (session.tenantId) {
    const rows = await db.select().from(tenants).where(eq(tenants.id, session.tenantId)).limit(1);
    tenant = rows[0];
  }

  if (tenant && !tenant.onboardingCompleted) {
    redirect('/app/onboarding');
  }

  if (!session.tenantId) {
    return (
      <div className="mx-auto max-w-2xl">
        <Alert variant="warning">
          <AlertDescription>
            Организация не найдена. Обратитесь к администратору или завершите{' '}
            <Link href="/app/onboarding" className="underline">
              настройку организации
            </Link>
            .
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  const { from, to } = resolvePeriod('mtd');
  // Раскладка дашборда — из АКТИВНОГО кабинета (кука/users.settings).
  const scope = await getPageWorkspaceScope(session.tenantId, session.userId, 'dashboard');
  const [summary, layout] = await Promise.all([
    getCashflowSummary(session.tenantId, from, to),
    loadLayout({
      tenantId: session.tenantId,
      userId: session.userId,
      pageKey: 'dashboard',
      workspaceId: scope.workspaceId,
      workspaceTemplate: scope.template,
    }),
  ]);

  const hasData = summary.incomeCount + summary.expenseCount > 0;
  const greeting = session.email.split('@')[0];

  return (
    <DashboardClient
      tenantId={session.tenantId}
      workspaceId={scope.workspaceId}
      greeting={greeting}
      hasData={hasData}
      initialBlocks={layout.blocks}
    />
  );
}
