// PURPOSE: Prevent a superseded Ozon worker from publishing results into a newer sync.
import { and, eq, sql } from 'drizzle-orm';
import type { db } from '@/lib/db/client';
import { ozonSyncJobs as jobs } from '@/lib/db/schema/marketplaces';

export type SyncJobScope = { jobId: string; tenantId: string; accountId: string };

export const HEARTBEAT_MS = 30_000;
export const STALE_RUNNING_MINUTES = 90;
// Even an operator override must allow multiple heartbeats before an active job can be reclaimed.
export const MIN_STALE_MINUTES = 4 * HEARTBEAT_MS / 60_000;

/** An explicit empty/malformed selector must never turn a single-shop sync into a global run. */
export function validSyncScopeId(value: string) {
  return /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
}

/** Exit 3 is free to retry hourly. A mixed run already spent requests and must count against the cap. */
export function dailySyncExitCode(result: {
  strict: boolean; dryRun: boolean; failed: number; partial: number; skipped: number; synced: number;
}) {
  if (result.failed || (result.strict && result.partial)) return 1;
  if (result.strict && !result.dryRun && result.skipped) return result.synced ? 1 : 3;
  return 0;
}

export function ownedJob(scope: SyncJobScope, status: 'pending' | 'running') {
  return and(eq(jobs.tenantId, scope.tenantId), eq(jobs.accountId, scope.accountId),
    eq(jobs.id, scope.jobId), eq(jobs.status, status));
}

export function requireJobRecord(rows: readonly unknown[]) {
  if (rows.length !== 1) throw new Error('Синхронизация больше не активна.');
}

/** Transaction-local lock. Standalone imports without a queue job keep their own guards. */
export async function lockSyncAccount(
  tx: Pick<typeof db, 'execute'>, scope: { tenantId: string; accountId: string },
) {
  const key = `ozon-sync:${scope.tenantId}:${scope.accountId}`.toLowerCase();
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

export async function guardSyncWrite(
  tx: Pick<typeof db, 'execute'>,
  scope: { tenantId: string; accountId: string; jobId?: string },
) {
  if (!scope.jobId) return;
  // The caller may supply a complete StageContext. Only read ownership fields, never API clients.
  const owned = ownedJob({ tenantId: scope.tenantId, accountId: scope.accountId, jobId: scope.jobId }, 'running');
  requireJobRecord(await tx.execute(sql`select 1 from ${jobs} where ${owned} for update`));
}
