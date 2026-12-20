// PURPOSE: Оркестратор полной синхронизации Ozon-аккаунта.
// Последовательно прогоняет стейджи, обновляет ozon_sync_jobs.stages
// и финализирует job/account.last_sync_*.
//
// Стейджи запускаются в фиксированном порядке (см. OZON_FULL_STAGES в
// lib/marketplaces/types.ts). Каждый стейдж — отдельный пункт в settings;
// если settings[stage] === false → стейдж помечается 'skipped'.

import {
  decryptAccountApiKey,
  decryptAccountPerfSecret,
  finishSyncJob,
  getAccount,
  setSyncJobRunning,
  refreshSyncJob,
  updateSyncJobStage,
} from '@/lib/marketplaces/queries';
import { OzonClient } from '../client';
import { OzonPerformanceClient } from '../performance/client';
import { syncProductsStage } from './products';
import { syncPricesStage } from './prices';
import { syncStocksStage } from './stocks';
import { syncOrdersStage } from './orders';
import { syncRealizationStage } from './realization';
import { syncTransactionsStage } from './transactions';
import { syncAccrualsStage } from './accruals';
import { syncTurnoverStage } from './turnover';
import { syncPerfCampaignsStage } from './perf-campaigns';
import { syncPerfSkuStatsStage } from './perf-sku-stats';
import { syncPerfCpoDailyStage } from './perf-cpo-daily';
import { syncPerfExpenseDailyStage } from './perf-expense-daily';
import { syncPerfPhrasesStage } from './perf-phrases';
import { syncAnalyticsDataStage } from './analytics-data';
import { syncClustersStage } from './clusters';
import { syncWarehouseStocksStage } from './warehouse-stocks';
import { syncFbsWarehouseStocksStage } from './fbs-warehouse-stocks';
import { HEARTBEAT_MS } from './job-scope';
import type { StageContext, StageResult } from './types';
import {
  OZON_FULL_STAGES,
  OZON_LEGACY_STAGES,
  DEFAULT_OZON_SYNC_SETTINGS,
  isTransferOnly,
  TRANSFER_ONLY_MESSAGE,
  type OzonStageKind,
} from '@/lib/marketplaces/types';
import type {
  SyncStageState,
  SyncJobStatus,
} from '@/lib/db/schema/marketplaces';

const STAGE_RUNNERS: Record<OzonStageKind, (ctx: StageContext) => Promise<StageResult>> = {
  products: syncProductsStage,
  prices: syncPricesStage,
  stocks: syncStocksStage,
  analyticsData: syncAnalyticsDataStage,
  orders: syncOrdersStage,
  realization: syncRealizationStage,
  accruals: syncAccrualsStage,
  // LEGACY (OZON_LEGACY_STAGES): только явный запуск.
  transactions: syncTransactionsStage,
  turnover: syncTurnoverStage,
  clusters: syncClustersStage,
  warehouseStocks: syncWarehouseStocksStage,
  fbsWarehouseStocks: syncFbsWarehouseStocksStage,
  perfCampaigns: syncPerfCampaignsStage,
  perfSkuStats: syncPerfSkuStatsStage,
  perfCpoDaily: syncPerfCpoDailyStage,
  perfExpenseDaily: syncPerfExpenseDailyStage,
  perfPhrases: syncPerfPhrasesStage,
};

const PERF_STAGES: ReadonlySet<OzonStageKind> = new Set([
  'perfCampaigns',
  'perfSkuStats',
  'perfCpoDaily',
  'perfExpenseDaily',
  'perfPhrases',
  // Note: `clusters` ушёл из этого списка в v0.18.22 — `/v1/cluster/list`
  // живёт в Seller API, Performance API клиент для него не нужен.
]);

export type RunFullSyncArgs = {
  tenantId: string;
  userId: string;
  accountId: string;
  jobId: string;
  /** Если задан — синхронизирует только этот стейдж (игнорируя тогглы). */
  onlyStage?: OzonStageKind;
  /**
   * Дополнительный override на per-stage флаги enabled. Используется UI
   * блока аналитики, чтобы пользователь мог выбрать набор стейджей не
   * меняя постоянные `account.syncSettings`. Передаётся как
   * `Partial<Record<OzonStageKind, boolean>>` — true включает, false
   * выключает, отсутствие ключа = взять из `settings`.
   */
  stagesOverride?: Partial<Record<OzonStageKind, boolean>>;
  /**
   * v0.22.1: Override sliding-window для date-aware стейджей. Прокидывается
   * в `StageContext.overrideFromDate/ToDate`. Если не задано — стейджи
   * используют `settings.*WindowDays`.
   */
  overrideFromDate?: string;
  overrideToDate?: string;
  /** Request fresh numbered realization exports. Never forces changes to ad reports. */
  force?: boolean;
  /** Mac scheduler soft limit. Never inferred from the requested report dates. */
  deadlineAt?: number;
};

/**
 * Набор стейджей прогона: `onlyStage` — ровно он; иначе OZON_FULL_STAGES плюс
 * устаревшие стейджи, которые явно включены в `stagesOverride` (true). Флаг
 * `settings.transactions` устаревший стейдж НЕ включает: на проде он стоял у
 * аккаунтов и делал каждый синк «partial» из-за отключённого метода.
 */
export function resolveStagesToRun(
  args: Pick<RunFullSyncArgs, 'onlyStage' | 'stagesOverride'>,
): OzonStageKind[] {
  if (args.onlyStage) return [args.onlyStage];
  const legacy = OZON_LEGACY_STAGES.filter((s) => args.stagesOverride?.[s] === true);
  return [...OZON_FULL_STAGES, ...legacy];
}

export async function runFullSync(args: RunFullSyncArgs): Promise<void> {
  const jobStartedAt = new Date();
  await setSyncJobRunning(args);
  // Report generation can outlast a stale-job threshold. Do not keep a SQL transaction open.
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await refreshSyncJob(args);
    } catch {
      // Each stage transition and destructive write checks the current owner independently.
      console.warn('[marketplaces] sync heartbeat unavailable');
    } finally {
      busy = false;
    }
  }, HEARTBEAT_MS);
  timer.unref();
  try {
    await runFullSyncInner(args, jobStartedAt);
  } catch {
    const message = 'Синхронизация прервана. Проверьте подключение магазина и повторите запуск.';
    try {
      await finishSyncJob({
        ...args,
        status: 'error',
        errors: [{ message, at: new Date().toISOString() }],
        account: { sellerSucceeded: false },
      });
    } catch {
      console.error('[marketplaces] sync could not be finalized');
    }
    throw new Error(message);
  } finally {
    clearInterval(timer);
  }
}

const SELLER_ACCESS_ERROR = 'Проверьте ключ и подключение Ozon Seller.';
const PERF_ACCESS_ERROR = 'Проверьте Client ID и секрет Ozon Performance.';

async function runFullSyncInner(args: RunFullSyncArgs, jobStartedAt: Date): Promise<void> {
  const account = await getAccount({ tenantId: args.tenantId, id: args.accountId });
  if (!account || account.marketplace !== 'ozon') {
    await finishSyncJob({
      ...args,
      status: 'error',
      errors: [{ message: 'Account not found', at: new Date().toISOString() }],
    });
    return;
  }

  // Recheck before decrypting, even for background callers or forced single stages.
  if (isTransferOnly(account.syncSettings)) {
    await finishSyncJob({
      ...args,
      status: 'error',
      errors: [{ message: TRANSFER_ONLY_MESSAGE, at: new Date().toISOString() }],
    });
    return;
  }
  const settings = { ...DEFAULT_OZON_SYNC_SETTINGS, ...(account.syncSettings ?? {}) };
  const stagesToRun = resolveStagesToRun(args);
  const requested = (stage: OzonStageKind) => args.onlyStage === stage || args.stagesOverride?.[stage] === true;
  const enabled = (stage: OzonStageKind) => args.onlyStage === stage ||
    (args.stagesOverride?.[stage] ?? (settings as Record<string, unknown>)[stage] !== false);
  // Do not open the other family's secret for a scoped refresh. Report credential failures
  // only on that family's enabled stages, without logging the decryption error.
  let seller: OzonClient | null = null;
  if (stagesToRun.some((stage) => !PERF_STAGES.has(stage) && enabled(stage))) {
    try {
      const apiKey = decryptAccountApiKey(account);
      if (apiKey && account.clientId) seller = new OzonClient({ clientId: account.clientId, apiKey, deadlineAt: args.deadlineAt });
    } catch {
      seller = null;
    }
  }
  const hasPerfConfig = Boolean(account.perfClientId || account.perfClientSecretEnc);
  let perfClient: OzonPerformanceClient | null = null;
  if (account.perfClientId && account.perfClientSecretEnc &&
      stagesToRun.some((stage) => PERF_STAGES.has(stage) && enabled(stage))) {
    try {
      const clientSecret = decryptAccountPerfSecret(account);
      if (clientSecret) perfClient = new OzonPerformanceClient({
        accountId: account.id, clientId: account.perfClientId, clientSecret, deadlineAt: args.deadlineAt,
      });
    } catch {
      perfClient = null;
    }
  }

  const perfSnapshot: NonNullable<StageContext['perfSnapshot']> = {};
  const baseCtx = {
    jobId: args.jobId,
    jobStartedAt,
    deadlineAt: args.deadlineAt,
    perfSnapshot,
    tenantId: args.tenantId,
    userId: args.userId,
    accountId: args.accountId,
  };

  const errors: Array<{ stage?: string; message: string; at: string }> = [];
  let totalProcessed = 0;
  let anyFailure = false;
  let anySuccess = false;
  let sellerStageSucceeded = false;
  let sellerStageFailed = false;
  let perfStageSucceeded = false;
  let perfStageFailedMessage: string | null = null;
  // Собираем per-stage метрики для lastSyncSummary — UI читает оттуда
  // быстрее, чем из ozon_sync_jobs.
  const stageSummary: Record<
    string,
    {
      ok: boolean;
      itemsProcessed: number;
      itemsTotal?: number;
      warnings?: string[];
      error?: string;
    }
  > = {};

  for (const stage of stagesToRun) {
    const isPerfStage = PERF_STAGES.has(stage);
    const skipPerfNoCreds = isPerfStage && !hasPerfConfig && !requested(stage);

    if (!enabled(stage) || skipPerfNoCreds) {
      const state: SyncStageState = {
        status: 'skipped',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 0,
        error: enabled(stage) && skipPerfNoCreds ? 'Ozon Performance не подключён.' : undefined,
      };
      await updateSyncJobStage({ ...args, stage, state });
      // The job already records the skipped stage. Publishing it as OK makes a
      // Performance-only manual refresh appear to have updated seller finances.
      continue;
    }

    const runningState: SyncStageState = {
      status: 'running',
      startedAt: new Date().toISOString(),
    };
    await updateSyncJobStage({ ...args, stage, state: runningState });

    let unavailable: string | undefined;
    if (args.deadlineAt !== undefined && Date.now() >= args.deadlineAt) {
      unavailable = 'Время ночной синхронизации истекло. Этап не запускался.';
    } else if (isPerfStage && !perfClient) {
      unavailable = hasPerfConfig ? PERF_ACCESS_ERROR : 'Ozon Performance не подключён.';
    } else if (!isPerfStage && !seller) {
      unavailable = SELLER_ACCESS_ERROR;
    }
    const result: StageResult = unavailable
      ? { ok: false, error: unavailable, itemsProcessed: 0, durationMs: 0 }
      : await STAGE_RUNNERS[stage]({
          ...baseCtx,
          // Performance stages do not need Seller credentials. Fail closed on accidental access.
          get client() {
            if (!seller || isPerfStage) throw new Error(SELLER_ACCESS_ERROR);
            return seller;
          },
          perfClient: isPerfStage ? perfClient : null,
          settings,
          overrideFromDate: args.overrideFromDate,
          overrideToDate: args.overrideToDate,
          force: args.force,
        });
    totalProcessed += result.itemsProcessed;

    if (isPerfStage) {
      if (result.ok) perfStageSucceeded = true;
      else if (!perfStageFailedMessage)
        perfStageFailedMessage = result.error ?? 'Performance API stage error';
    } else if (result.ok) {
      sellerStageSucceeded = true;
    } else {
      sellerStageFailed = true;
    }

    if (!result.ok) {
      anyFailure = true;
      errors.push({
        stage,
        message: result.error ?? 'unknown error',
        at: new Date().toISOString(),
      });
    } else {
      anySuccess = true;
    }

    const finishedState: SyncStageState = {
      status: result.ok ? 'success' : 'error',
      itemsProcessed: result.itemsProcessed,
      itemsTotal: result.itemsTotal,
      startedAt: runningState.startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: result.durationMs,
      error: result.error,
      warnings: result.warnings && result.warnings.length > 0 ? result.warnings : undefined,
    };
    await updateSyncJobStage({ ...args, stage, state: finishedState });
    stageSummary[stage] = {
      ok: result.ok,
      itemsProcessed: result.itemsProcessed,
      itemsTotal: result.itemsTotal,
      warnings: result.warnings && result.warnings.length > 0 ? result.warnings : undefined,
      error: result.error,
    };
  }

  if (!anySuccess && !anyFailure) {
    errors.push({ message: 'Нет доступных этапов для синхронизации.', at: new Date().toISOString() });
    anyFailure = true;
  }
  const jobStatus: SyncJobStatus = anyFailure
    ? anySuccess
      ? 'partial'
      : 'error'
    : 'success';

  await finishSyncJob({
    ...args,
    status: jobStatus,
    itemsProcessed: totalProcessed,
    errors,
    account: {
      summary: { stages: stageSummary, totalItems: totalProcessed, totalErrors: errors.length },
      sellerSucceeded: sellerStageSucceeded && !sellerStageFailed,
      performance: hasPerfConfig && (perfStageSucceeded || perfStageFailedMessage)
        ? { error: perfStageFailedMessage }
        : undefined,
    },
  });
}
