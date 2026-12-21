// PURPOSE: Tenant-scoped lifecycle of read-only WB and Market keys, independent from WB catalog transfers.
import { createHash, randomUUID } from 'node:crypto';
import { and, count, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/lib/db/client';
import {
  marketplaceAccounts as accounts,
  type MarketplaceAccount,
} from '@/lib/db/schema/marketplaces';
import { memberships } from '@/lib/db/schema/users';
import { readerAccount, reserveSeller } from './account-scope';
import { decryptSecret, encryptSecret } from './crypto';
import { checkedMarketplaceKey } from './types';
import { MAX_READ_ACCOUNTS, READER_PREFIX, ReadIssue, type ReadAccount } from './read-policy';
import { probeReader } from './read-probe';
import type { ReadCommand } from './read-request';

type Actor = { tenantId: string; userId: string };
type Reader = Pick<
  MarketplaceAccount,
  'id' | 'name' | 'clientId' | 'marketplace' | 'companyInfo' | 'status'
>;
const fields = {
  id: accounts.id,
  name: accounts.name,
  clientId: accounts.clientId,
  marketplace: accounts.marketplace,
  companyInfo: accounts.companyInfo,
  status: accounts.status,
};
const metadata = z.object({
  revision: z.string().uuid(),
  checkedAt: z.string().datetime(),
  expiresAt: z.string().datetime().nullable(),
  available: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  sales: z.boolean(),
  finance: z.boolean(),
  ads: z.boolean(),
});
const denied = () => new ReadIssue('Подключениями управляет владелец или администратор.', 403);
const stale = () => new ReadIssue('Подключение изменилось. Обновите страницу перед повтором.', 409);

// A stale tab must not connect credentials to another organization after an account switch.
// Authorization always comes from the current session and DB membership.
function formScope({ tenantId, userId }: Actor) {
  return createHash('sha256')
    .update(tenantId + ':' + userId)
    .digest('hex')
    .slice(0, 32);
}

function manager({ tenantId, userId }: Actor) {
  return and(
    eq(memberships.tenantId, tenantId),
    eq(memberships.userId, userId),
    inArray(memberships.role, ['owner', 'admin']),
  );
}

function present(row: Reader): ReadAccount {
  if (row.marketplace === 'ozon' || !row.clientId.startsWith(READER_PREFIX)) throw stale();
  const seller = row.clientId.slice(READER_PREFIX.length);
  const info = metadata.parse(row.companyInfo);
  return {
    id: row.id,
    name: row.name,
    provider: row.marketplace,
    sellerHint: row.marketplace === 'wb' ? '…' + seller.slice(-8) : seller,
    disabled: row.status === 'disabled',
    ...info,
    expired: !!info.expiresAt && Date.parse(info.expiresAt) <= Date.now(),
  };
}

export async function readerSettings(actor: Actor) {
  const [member] = await db
    .select({ id: memberships.id })
    .from(memberships)
    .where(manager(actor))
    .limit(1);
  if (!member) return null;
  const rows = await db
    .select(fields)
    .from(accounts)
    .where(and(eq(accounts.tenantId, actor.tenantId), readerAccount))
    .orderBy(desc(accounts.updatedAt), accounts.id)
    .limit(MAX_READ_ACCOUNTS * 2);
  return { scope: formScope(actor), accounts: rows.map(present) };
}

export async function changeReader(actor: Actor, input: ReadCommand): Promise<ReadAccount> {
  const { provider, action } = input;
  const { tenantId, userId } = actor;
  if (input.scope !== formScope(actor)) throw stale();
  const [member] = await db
    .select({ id: memberships.id })
    .from(memberships)
    .where(manager(actor))
    .limit(1);
  if (!member) throw denied();

  const scope = and(
    eq(accounts.tenantId, tenantId),
    eq(accounts.marketplace, provider),
    readerAccount,
  );
  const target =
    action === 'connect'
      ? undefined
      : and(
          scope,
          eq(accounts.id, input.id),
          sql`${accounts.companyInfo}->>'revision' = ${input.revision}`,
        );
  let seller: string | undefined;
  let reactivating = false;
  let token = 'token' in input ? input.token : '';
  if (target) {
    const [row] = await db
      .select({
        ...fields,
        ...(action === 'verify' ? { apiKeyEnc: accounts.apiKeyEnc } : {}),
      })
      .from(accounts)
      .where(target)
      .limit(1);
    if (!row || (row.status === 'disabled' && action !== 'replace')) throw stale();
    reactivating = row.status === 'disabled';
    seller = row.clientId.slice(READER_PREFIX.length);
    if (action === 'verify') {
      try {
        token = checkedMarketplaceKey(row.marketplace, provider, () =>
          decryptSecret(row.apiKeyEnc!),
        );
      } catch {
        throw new ReadIssue('Не удалось прочитать сохранённый ключ. Замените его.', 409);
      }
    }
  }
  if (provider === 'wb') token = token.replace(/^Bearer +/i, '');
  // Do not hold a transaction across the network. A failed test or rotation preserves the prior key.
  const verified = action === 'disconnect' ? null : await probeReader(provider, token, seller);
  const now = new Date();
  const revision = randomUUID();
  return db.transaction(async (tx) => {
    const [permitted] = await tx
      .select({ id: memberships.id })
      .from(memberships)
      .where(manager(actor))
      .limit(1)
      .for('share');
    if (!permitted) throw denied();
    if (action === 'disconnect' && target) {
      // Retain the unique seller binding and future journal references. Destroy only the local token.
      const [row] = await tx
        .update(accounts)
        .set({
          status: 'disabled',
          apiKeyEnc: encryptSecret('disconnected'),
          updatedAt: now,
          companyInfo: sql`${accounts.companyInfo} || ${JSON.stringify({ revision })}::jsonb`,
        })
        .where(target)
        .returning(fields);
      if (!row) throw stale();
      return present(row);
    }
    if (!verified) throw stale();
    const { seller: identity, name, ...access } = verified;
    const clientId = READER_PREFIX + identity;
    const companyInfo = { ...access, revision, checkedAt: now.toISOString() };
    if (action === 'connect' || reactivating) await reserveSeller(tx, tenantId, provider, identity);
    if (target) {
      const [row] = await tx
        .update(accounts)
        .set({
          status: 'active',
          companyInfo,
          name,
          updatedAt: now,
          ...(action === 'replace' && { apiKeyEnc: encryptSecret(token) }),
        })
        .where(and(target, eq(accounts.clientId, clientId)))
        .returning(fields);
      if (!row) throw stale();
      return present(row);
    }
    const [existing] = await tx.select({ size: count() }).from(accounts).where(scope);
    if (existing.size >= MAX_READ_ACCOUNTS)
      throw new ReadIssue('Достигнут лимит подключений площадки.', 409);

    const [row] = await tx
      .insert(accounts)
      .values({
        tenantId,
        userId,
        name,
        marketplace: provider,
        clientId,
        apiKeyEnc: encryptSecret(token),
        companyInfo,
        updatedAt: now,
        syncSettings: {},
      })
      .onConflictDoNothing({
        target: [accounts.tenantId, accounts.marketplace, accounts.clientId],
      })
      .returning(fields);
    if (!row)
      throw new ReadIssue(
        'Этот продавец уже есть в списке. Откройте его карточку, чтобы заменить ключ.',
        409,
      );
    return present(row);
  });
}
