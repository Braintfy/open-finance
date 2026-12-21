// PURPOSE: Страница интеграций маркетплейсов (`/app/settings/integrations`).
// SSR-загрузка списка аккаунтов + plan для tenant'а; всё остальное —
// в client-компоненте IntegrationsClient.

import { redirect } from 'next/navigation';
import { eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { tenants } from '@/lib/db/schema/tenants';
import { requireTenant } from '@/lib/auth/guards';
import { readerSettings } from '@/lib/marketplaces/read-accounts';
import {
  listAccounts,
  toPublicAccountsWithCoverage,
} from '@/lib/marketplaces/queries';
import type { AccountPublic } from '@/lib/marketplaces/types';
import { IntegrationsClient } from './integrations-client';

export default async function IntegrationsPage() {
  const session = await requireTenant().catch(() => redirect('/login'));

  const [tenant] = await db
    .select({ plan: tenants.plan })
    .from(tenants)
    .where(eq(tenants.id, session.tenantId))
    .limit(1);

  let accountsPublic: AccountPublic[] = [];
  try {
    const rows = await listAccounts({ tenantId: session.tenantId });
    accountsPublic = await toPublicAccountsWithCoverage({
      tenantId: session.tenantId,
      accounts: rows,
    });
  } catch {
    // Таблица marketplace_accounts может ещё не существовать (manual SQL не применили).
    accountsPublic = [];
  }

  // Preserve the Ozon page if the additional list is temporarily unavailable.
  const readers = await readerSettings(session).catch(() => undefined);

  return (
    <IntegrationsClient
      initialAccounts={accountsPublic}
      readers={readers}
      tenantPlan={tenant?.plan ?? 'free'}
    />
  );
}
