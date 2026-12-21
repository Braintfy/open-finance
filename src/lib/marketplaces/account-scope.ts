// PURPOSE: Keep read-only keys out of transfer and ordinary account CRUD. Count sellers, not keys.
import { and, eq, inArray, like, not, or } from 'drizzle-orm';
import { marketplaceAccounts as accounts } from '@/lib/db/schema/marketplaces';
import { tenants } from '@/lib/db/schema/tenants';
import type { db } from '@/lib/db/client';
import { isPremiumPlan } from './types';
import { READ_PROVIDERS, READER_PREFIX, ReadIssue, type ReadProvider } from './read-policy';

export const readerAccount = and(
  inArray(accounts.marketplace, Object.keys(READ_PROVIDERS) as ReadProvider[]),
  like(accounts.clientId, READER_PREFIX + '%'),
)!;
export const ordinaryAccount = not(readerAccount);

export async function reserveSeller(
  tx: Pick<typeof db, 'select'>,
  tenantId: string,
  provider: ReadProvider,
  seller: string,
) {
  // Account creation for both uses is serialized within the tenant, after vendor calls.
  const [tenant] = await tx
    .select({ plan: tenants.plan })
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .for('update');
  if (!tenant) throw new ReadIssue('Организация недоступна.', 403);
  if (isPremiumPlan(tenant.plan)) return;

  const [other] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(
      and(
        eq(accounts.tenantId, tenantId),
        eq(accounts.marketplace, provider),
        or(ordinaryAccount, not(eq(accounts.status, 'disabled'))),
        not(inArray(accounts.clientId, [seller, READER_PREFIX + seller])),
      ),
    )
    .limit(1);
  if (other) {
    throw new ReadIssue(
      'На этом тарифе уже подключён другой продавец. Несколько магазинов доступны с тарифа Pro.',
      409,
    );
  }
}
