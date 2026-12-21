// PURPOSE: Tenant-scoped запросы к таблицам marketplace_accounts и
// ozon_sync_jobs. Все запросы фильтруются по tenant_id. Plan-gate
// canAddAccount() ограничивает добавление >1 магазина на free/trial.

import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { ordinaryAccount, reserveSeller } from './account-scope';
import {
  lockSyncAccount, MIN_STALE_MINUTES, ownedJob, requireJobRecord, STALE_RUNNING_MINUTES, type SyncJobScope,
} from './ozon/sync/job-scope';
import {
  marketplaceAccounts,
  ozonAnalyticsDaily,
  ozonSyncJobs,
  type MarketplaceAccount,
  type NewMarketplaceAccount,
  type NewOzonSyncJob,
  type OzonSyncJob,
  type SyncStageState,
  type SyncJobKind,
  type AccountStatus,
  type OzonSyncSettings,
  type SyncSummary,
} from '@/lib/db/schema/marketplaces';
import { tenants } from '@/lib/db/schema/tenants';
import {
  encryptSecret,
  decryptSecret,
  maskSecret,
} from '@/lib/marketplaces/crypto';
import {
  planLastSyncUpdate,
  type LastSyncStatus,
} from '@/lib/marketplaces/last-sync-plan';
import {
  DEFAULT_OZON_SYNC_SETTINGS,
  isPremiumPlan,
  checkedMarketplaceKey,
  type AccountPublic,
  type MarketplaceKind,
} from '@/lib/marketplaces/types';

// ---------------------------------------------------------------------------
// Accounts CRUD
// ---------------------------------------------------------------------------

export async function listAccounts(args: {
  tenantId: string;
  marketplace?: MarketplaceKind;
}): Promise<MarketplaceAccount[]> {
  const conds = [eq(marketplaceAccounts.tenantId, args.tenantId), ordinaryAccount];
  if (args.marketplace) {
    conds.push(eq(marketplaceAccounts.marketplace, args.marketplace));
  }
  return db
    .select()
    .from(marketplaceAccounts)
    .where(and(...conds))
    .orderBy(desc(marketplaceAccounts.createdAt));
}

export async function getAccount(args: {
  tenantId: string;
  id: string;
}): Promise<MarketplaceAccount | null> {
  const [row] = await db
    .select()
    .from(marketplaceAccounts)
    .where(
      and(
        eq(marketplaceAccounts.tenantId, args.tenantId),
        eq(marketplaceAccounts.id, args.id),
        ordinaryAccount,
      ),
    )
    .limit(1);
  return row ?? null;
}

/**
 * Проверка plan-gate: можно ли добавить ещё один аккаунт.
 * free / trial_pro → max 1 (для текущего marketplace); pro+ → unlimited.
 */
export async function canAddAccount(args: {
  tenantId: string;
  marketplace: MarketplaceKind;
}): Promise<{ allowed: boolean; reason?: string }> {
  const [tenant] = await db
    .select({ plan: tenants.plan })
    .from(tenants)
    .where(eq(tenants.id, args.tenantId))
    .limit(1);
  if (!tenant) return { allowed: false, reason: 'Tenant not found' };
  if (isPremiumPlan(tenant.plan)) return { allowed: true };

  const existing = await db
    .select({ id: marketplaceAccounts.id })
    .from(marketplaceAccounts)
    .where(
      and(
        eq(marketplaceAccounts.tenantId, args.tenantId),
        eq(marketplaceAccounts.marketplace, args.marketplace),
      ),
    )
    .limit(2);

  if (existing.length === 0) return { allowed: true };
  return {
    allowed: false,
    reason: 'Добавление нескольких магазинов доступно в тарифе Pro и выше.',
  };
}

export async function createAccount(input: {
  tenantId: string;
  userId: string;
  marketplace: MarketplaceKind;
  name: string;
  clientId: string;
  apiKey: string;
  perfClientId?: string | null;
  perfClientSecret?: string | null;
  syncSettings?: OzonSyncSettings;
}): Promise<MarketplaceAccount> {
  const payload: NewMarketplaceAccount = {
    tenantId: input.tenantId,
    userId: input.userId,
    marketplace: input.marketplace,
    name: input.name,
    clientId: input.clientId,
    apiKeyEnc: encryptSecret(input.apiKey),
    perfClientId: input.perfClientId ?? null,
    perfClientSecretEnc:
      input.perfClientSecret && input.perfClientId
        ? encryptSecret(input.perfClientSecret)
        : null,
    status: 'active',
    syncSettings: { ...DEFAULT_OZON_SYNC_SETTINGS, ...(input.syncSettings ?? {}) },
  };
  if (input.marketplace === 'wb') {
    return db.transaction(async tx => {
      await reserveSeller(tx, input.tenantId, 'wb', input.clientId);
      const [row] = await tx.insert(marketplaceAccounts).values(payload).returning();
      return row;
    });
  }
  const [row] = await db.insert(marketplaceAccounts).values(payload).returning();
  return row;
}

export async function updateAccount(args: {
  tenantId: string;
  id: string;
  patch: {
    name?: string;
    clientId?: string;
    apiKey?: string;
    /** Передать null чтобы отвязать Performance API. */
    perfClientId?: string | null;
    /** Передать null чтобы стереть Performance secret. */
    perfClientSecret?: string | null;
    status?: AccountStatus;
    syncSettings?: OzonSyncSettings;
    companyInfo?: Record<string, unknown>;
  };
}): Promise<MarketplaceAccount | null> {
  const updates: Partial<NewMarketplaceAccount> = { updatedAt: new Date() };
  if (args.patch.name !== undefined) updates.name = args.patch.name;
  if (args.patch.clientId !== undefined) updates.clientId = args.patch.clientId;
  if (args.patch.apiKey !== undefined) {
    updates.apiKeyEnc = encryptSecret(args.patch.apiKey);
  }
  if (args.patch.perfClientId !== undefined) {
    updates.perfClientId = args.patch.perfClientId;
    // Если отключаем Performance API — стираем секрет.
    if (args.patch.perfClientId === null) {
      updates.perfClientSecretEnc = null;
      updates.perfStatus = null;
    }
  }
  if (args.patch.perfClientSecret !== undefined) {
    updates.perfClientSecretEnc = args.patch.perfClientSecret
      ? encryptSecret(args.patch.perfClientSecret)
      : null;
  }
  if (args.patch.status !== undefined) updates.status = args.patch.status;
  if (args.patch.companyInfo !== undefined) {
    updates.companyInfo = args.patch.companyInfo;
  }
  const [row] = await db
    .update(marketplaceAccounts)
    .set({
      ...updates,
      // Merge atomically. A stage-only change must preserve the transfer restriction,
      // and an explicit opt-in must preserve the owner's selected stages.
      ...(args.patch.syncSettings !== undefined && {
        syncSettings: sql`${marketplaceAccounts.syncSettings} || ${JSON.stringify(args.patch.syncSettings)}::jsonb`,
      }),
    })
    .where(
      and(
        eq(marketplaceAccounts.tenantId, args.tenantId),
        eq(marketplaceAccounts.id, args.id),
        ordinaryAccount,
      ),
    )
    .returning();
  return row ?? null;
}

/** Расшифровать Performance Client Secret. Только серверный код. */
export function decryptAccountPerfSecret(
  account: Pick<MarketplaceAccount, 'marketplace' | 'perfClientSecretEnc'>,
): string | null {
  const encoded = account.perfClientSecretEnc;
  if (account.marketplace !== 'ozon' || !encoded) return null;
  return checkedMarketplaceKey(account.marketplace, 'ozon', () => decryptSecret(encoded));
}

/**
 * Обновить лейбл «уровень доступа к аналитике» в companyInfo.
 * Хранится в JSONB чтобы не плодить миграции — это вспомогательная пометка
 * для UI (бейдж «basic/premium-plus») и API аналитики (нужен ли fallback
 * на ozon_orders для cancellations/returns).
 */
export async function setAccountAnalyticsTier(
  args: { tenantId: string; id: string; tier: 'basic' | 'premium-plus' },
  executor: Pick<typeof db, 'update'> = db,
): Promise<void> {
  await executor
    .update(marketplaceAccounts)
    .set({
      companyInfo: sql`jsonb_set(
        coalesce(${marketplaceAccounts.companyInfo}, '{}'::jsonb),
        '{_analyticsTier}',
        to_jsonb(${args.tier}::text),
        true
      )`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(marketplaceAccounts.tenantId, args.tenantId),
        eq(marketplaceAccounts.id, args.id),
      ),
    );
}

/** Обновить perf-статус после успешного теста / sync. */
export async function updateAccountPerfStatus(args: {
  tenantId: string;
  id: string;
  status: 'active' | 'error';
  error?: string | null;
  lastSyncAt?: Date | null;
}): Promise<void> {
  await db
    .update(marketplaceAccounts)
    .set({
      perfStatus: args.status,
      perfLastSyncError: args.error ?? null,
      perfLastSyncAt: args.lastSyncAt ?? null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(marketplaceAccounts.tenantId, args.tenantId),
        eq(marketplaceAccounts.id, args.id),
      ),
    );
}

export async function deleteAccount(args: {
  tenantId: string;
  id: string;
}): Promise<void> {
  await db
    .delete(marketplaceAccounts)
    .where(
      and(
        eq(marketplaceAccounts.tenantId, args.tenantId),
        eq(marketplaceAccounts.id, args.id),
        ordinaryAccount,
      ),
    );
}

/** Расшифровать api_key. Только внутри серверного кода. */
export function decryptAccountApiKey(
  account: Pick<MarketplaceAccount, 'marketplace' | 'apiKeyEnc'>,
  expected: MarketplaceKind = 'ozon',
): string {
  // Legacy diagnostics default to Ozon. Other callers must opt in to their own provider.
  return checkedMarketplaceKey(account.marketplace, expected, () => decryptSecret(account.apiKeyEnc));
}

/**
 * `max(date)` из `ozon_analytics_daily` по каждому аккаунту — фактическое
 * покрытие данными (в отличие от `last_sync_at`, который говорит лишь о том,
 * что sync запускался). Один запрос с GROUP BY на все аккаунты (без N+1).
 * Скоуп по `tenant_id` обязателен — `accountIds` приходят из строк tenant'а,
 * но фильтр по tenant остаётся вторым замком (docs/TENANT_SCOPING.md).
 */
export async function getAnalyticsCoverageByAccount(args: {
  tenantId: string;
  accountIds: string[];
}): Promise<Record<string, string>> {
  if (args.accountIds.length === 0) return {};
  const rows = await db
    .select({
      accountId: ozonAnalyticsDaily.accountId,
      coveredThrough: sql<string | null>`max(${ozonAnalyticsDaily.date})::text`,
    })
    .from(ozonAnalyticsDaily)
    .where(
      and(
        eq(ozonAnalyticsDaily.tenantId, args.tenantId),
        inArray(ozonAnalyticsDaily.accountId, args.accountIds),
      ),
    )
    .groupBy(ozonAnalyticsDaily.accountId);

  const out: Record<string, string> = {};
  for (const row of rows) {
    if (row.coveredThrough) out[row.accountId] = row.coveredThrough.slice(0, 10);
  }
  return out;
}

/**
 * Сериализация аккаунта для отдачи на клиент (без расшифровки api_key).
 * `analyticsCoveredThrough` подставляется вызывающим кодом — обычно через
 * `toPublicAccountsWithCoverage()`, который берёт его одним агрегатом.
 */
export function toPublicAccount(
  account: MarketplaceAccount,
  analyticsCoveredThrough: string | null = null,
): AccountPublic {
  return {
    analyticsCoveredThrough,
    id: account.id,
    marketplace: account.marketplace,
    name: account.name,
    clientId: account.clientId,
    apiKeyMasked: maskSecret(account.apiKeyEnc),
    perfConnected: Boolean(account.perfClientId && account.perfClientSecretEnc),
    perfClientId: account.perfClientId ?? null,
    perfSecretMasked: account.perfClientSecretEnc
      ? maskSecret(account.perfClientSecretEnc)
      : null,
    perfStatus: account.perfStatus ?? null,
    perfLastSyncAt: account.perfLastSyncAt
      ? account.perfLastSyncAt.toISOString()
      : null,
    perfLastSyncError: account.perfLastSyncError ?? null,
    status: account.status,
    syncSettings: account.syncSettings,
    companyInfo: account.companyInfo,
    lastSyncAt: account.lastSyncAt ? account.lastSyncAt.toISOString() : null,
    lastSyncStatus: account.lastSyncStatus,
    lastSyncError: account.lastSyncError,
    lastSyncSummary: account.lastSyncSummary,
    createdAt: account.createdAt.toISOString(),
    updatedAt: account.updatedAt.toISOString(),
  };
}

/**
 * Сериализация списка аккаунтов + подстановка фактического покрытия
 * аналитики. Coverage тянем одним GROUP BY-запросом на все ozon-аккаунты.
 */
export async function toPublicAccountsWithCoverage(args: {
  tenantId: string;
  accounts: MarketplaceAccount[];
}): Promise<AccountPublic[]> {
  const ozonIds = args.accounts
    .filter((a) => a.marketplace === 'ozon')
    .map((a) => a.id);
  const coverage = await getAnalyticsCoverageByAccount({
    tenantId: args.tenantId,
    accountIds: ozonIds,
  });
  return args.accounts.map((a) => toPublicAccount(a, coverage[a.id] ?? null));
}

// ---------------------------------------------------------------------------
// Sync jobs
// ---------------------------------------------------------------------------

export class SyncInProgressError extends Error {
  constructor() {
    super('Синхронизация магазина уже идёт. Дождитесь её завершения.');
  }
}

export async function createSyncJob(input: {
  tenantId: string;
  accountId: string;
  kind: SyncJobKind;
  stages: Record<string, SyncStageState>;
  /** Manual runs recover abandoned jobs. The daily CLI can opt out or supply its own threshold. */
  reclaimAfterMinutes?: number | false;
}): Promise<OzonSyncJob> {
  // Serialise only admission, never hold a transaction open during an API call.
  return db.transaction(async (tx) => {
    await lockSyncAccount(tx, input);
    if (input.reclaimAfterMinutes !== false) {
      await expireInactiveJobs(tx, {
        tenantId: input.tenantId,
        accountId: input.accountId,
        pendingMinutes: input.reclaimAfterMinutes ?? 10,
        runningMinutes: input.reclaimAfterMinutes ?? STALE_RUNNING_MINUTES,
      });
    }
    const [active] = await tx.select({ id: ozonSyncJobs.id }).from(ozonSyncJobs).where(and(
      eq(ozonSyncJobs.tenantId, input.tenantId), eq(ozonSyncJobs.accountId, input.accountId),
      inArray(ozonSyncJobs.status, ['pending', 'running']),
    )).limit(1);
    if (active) throw new SyncInProgressError();
    // Jobs use UTC instants in timestamp-without-time-zone columns. PostgreSQL default now()
    // uses the session's wall clock on a fresh pending row, unlike all later Drizzle heartbeats.
    const now = new Date();
    const payload: NewOzonSyncJob = {
      tenantId: input.tenantId,
      accountId: input.accountId,
      kind: input.kind,
      status: 'pending',
      stages: input.stages,
      createdAt: now,
      updatedAt: now,
    };
    const [row] = await tx.insert(ozonSyncJobs).values(payload).returning();
    return row;
  });
}

/** The UPDATE rechecks status and heartbeat after any concurrent row lock is released.
 * Running jobs can only be reclaimed by admission under the account lock. */
async function expireInactiveJobs(
  executor: Pick<typeof db, 'update'>,
  args: { tenantId: string; pendingMinutes: number } & (
    { accountId: string; runningMinutes: number } | { accountId?: never; runningMinutes?: never }
  ),
) {
  const now = new Date();
  const cutoff = (minutes: number) => {
    if (!Number.isSafeInteger(minutes) || minutes < MIN_STALE_MINUTES) throw new Error('Некорректный порог ожидания.');
    return new Date(now.getTime() - minutes * 60_000);
  };
  await executor
    .update(ozonSyncJobs)
    .set({
      status: 'error',
      finishedAt: now,
      errors: [{ message: 'Синхронизация прервана. Превышено время ожидания ответа от процесса.', at: now.toISOString() }],
      updatedAt: now,
    })
    .where(
      and(
        eq(ozonSyncJobs.tenantId, args.tenantId),
        args.accountId !== undefined ? eq(ozonSyncJobs.accountId, args.accountId) : undefined,
        or(
          and(eq(ozonSyncJobs.status, 'pending'), lt(ozonSyncJobs.updatedAt, cutoff(args.pendingMinutes))),
          args.runningMinutes !== undefined
            ? and(eq(ozonSyncJobs.status, 'running'), lt(ozonSyncJobs.updatedAt, cutoff(args.runningMinutes)))
            : undefined,
        ),
      ),
    );
}

/** The activity indicator can close orphaned pending jobs only, without admitting a replacement. */
export async function failStaleSyncJobs(args: { tenantId: string; olderThanMinutes?: number }) {
  await expireInactiveJobs(db, { tenantId: args.tenantId, pendingMinutes: args.olderThanMinutes ?? 10 });
}

export async function setSyncJobRunning(scope: SyncJobScope): Promise<void> {
  requireJobRecord(await db.update(ozonSyncJobs)
    .set({ status: 'running', startedAt: new Date(), updatedAt: new Date() })
    .where(ownedJob(scope, 'pending')).returning({ id: ozonSyncJobs.id }));
}

export async function refreshSyncJob(scope: SyncJobScope): Promise<void> {
  requireJobRecord(await db.update(ozonSyncJobs).set({ updatedAt: new Date() })
    .where(ownedJob(scope, 'running')).returning({ id: ozonSyncJobs.id }));
}

export async function updateSyncJobStage(args: SyncJobScope & {
  stage: string;
  state: SyncStageState;
}): Promise<void> {
  // Merge через jsonb_set, чтобы избежать гонок с другими стейджами.
  requireJobRecord(await db.update(ozonSyncJobs)
    .set({
      stages: sql`jsonb_set(${ozonSyncJobs.stages}, ${'{' + args.stage + '}'}::text[], ${JSON.stringify(
        args.state,
      )}::jsonb, true)`,
      updatedAt: new Date(),
    })
    .where(ownedJob(args, 'running')).returning({ id: ozonSyncJobs.id }));
}

export async function finishSyncJob(args: SyncJobScope & {
  status: LastSyncStatus;
  itemsProcessed?: number;
  itemsTotal?: number;
  errors?: Array<{ stage?: string; message: string; at: string }>;
  account?: {
    summary?: SyncSummary;
    sellerSucceeded: boolean;
    performance?: { error: string | null };
  };
}): Promise<void> {
  // Keep admission closed until both the owned job and its account summary commit.
  await db.transaction(async (tx) => {
    const now = new Date();
    requireJobRecord(await tx.update(ozonSyncJobs)
      .set({
        status: args.status,
        finishedAt: now,
        itemsProcessed: args.itemsProcessed ?? 0,
        itemsTotal: args.itemsTotal ?? 0,
        errors: args.errors ?? [],
        updatedAt: now,
      })
      .where(ownedJob(args, 'running')).returning({ id: ozonSyncJobs.id }));
    // Invalid account or transfer-only. Record the refused job without touching the account.
    if (!args.account) return;
    const patch = planLastSyncUpdate({
      status: args.status, summary: args.account.summary, error: args.errors?.[0]?.message, now,
    });
    // A Performance-only refresh or a failed Seller stage cannot indicate fresh Seller data.
    if (!args.account.sellerSucceeded) delete patch.lastSyncAt;
    const performance = args.account.performance;
    requireJobRecord(await tx.update(marketplaceAccounts).set({
      ...patch,
      ...(performance && {
        perfStatus: performance.error ? 'error' : 'active',
        perfLastSyncError: performance.error,
        ...(performance.error ? {} : { perfLastSyncAt: now }),
      }),
    }).where(and(
      eq(marketplaceAccounts.tenantId, args.tenantId), eq(marketplaceAccounts.id, args.accountId),
      eq(marketplaceAccounts.marketplace, 'ozon'),
    )).returning({ id: marketplaceAccounts.id }));
  });
}

export async function listSyncJobs(args: {
  tenantId: string;
  accountId: string;
  limit?: number;
}): Promise<OzonSyncJob[]> {
  return db
    .select()
    .from(ozonSyncJobs)
    .where(
      and(
        eq(ozonSyncJobs.tenantId, args.tenantId),
        eq(ozonSyncJobs.accountId, args.accountId),
      ),
    )
    // Older jobs may have a local creation time later than their UTC finish time.
    .orderBy(desc(ozonSyncJobs.updatedAt), desc(ozonSyncJobs.createdAt))
    .limit(args.limit ?? 20);
}

export async function getSyncJob(args: {
  tenantId: string;
  jobId: string;
}): Promise<OzonSyncJob | null> {
  const [row] = await db
    .select()
    .from(ozonSyncJobs)
    .where(
      and(eq(ozonSyncJobs.tenantId, args.tenantId), eq(ozonSyncJobs.id, args.jobId)),
    )
    .limit(1);
  return row ?? null;
}
