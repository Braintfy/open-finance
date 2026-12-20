// PURPOSE: Контракт sync-стейджа Ozon.
// Каждый стейдж — pure-функция: получает client+ctx+settings,
// возвращает StageResult (для записи в ozon_sync_jobs.stages JSONB).

import { OzonApiError, type OzonClient } from '../client';
import type { OzonPerformanceClient } from '../performance/client';
import type { OzonSyncSettings } from '@/lib/db/schema/marketplaces';
import type { UpsertContext } from '../upsert';

export type StageContext = UpsertContext & {
  /** Only Seller stages may access this client. Performance stages use perfClient exclusively. */
  client: OzonClient;
  /** Use the same Moscow calendar anchor throughout a job, including across midnight. */
  jobStartedAt?: Date;
  /** Epoch milliseconds. Leave the Mac watchdog time to record a partial result. */
  deadlineAt?: number;
  /** Present only for enabled Performance stages with valid credentials. */
  perfClient: OzonPerformanceClient | null;
  /** Job-local only. Never persist report contents or share them across shops. */
  perfSnapshot?: import('./perf-report-plan').PerfReportSnapshot;
  settings: OzonSyncSettings;
  /** Callback для inline progress reporting (не обязателен). */
  onProgress?: (processed: number, total?: number) => void;
  /**
   * v0.22.1: Override sliding-window для date-aware стейджей
   * (analyticsData / orders / transactions / perf-*). Если задано — стейдж
   * использует [overrideFromDate, overrideToDate] вместо `settings.*WindowDays`.
   * Формат: YYYY-MM-DD в Europe/Moscow, включительно.
   * Стейджи без даты (products / prices / stocks / turnover / clusters /
   * warehouseStocks) override игнорируют. Реализация берёт все затронутые месяцы.
   */
  overrideFromDate?: string;
  overrideToDate?: string;
  /** Request new realization files. Does not change Performance report reuse. */
  force?: boolean;
};

export type StageResult = {
  ok: boolean;
  itemsProcessed: number;
  itemsTotal?: number;
  durationMs: number;
  error?: string;
  warnings?: string[];
};

/** Only application-authored diagnostics without API values, identifiers or SQL parameters. */
export class SyncStageError extends Error {}

export function safeStageError(error: unknown): string {
  if (error instanceof SyncStageError) return error.message.slice(0, 500);
  if (error instanceof OzonApiError && Number.isInteger(error.status)) {
    if (error.status >= 400 && error.status <= 599) return `Ошибка Ozon Seller API (HTTP ${error.status}).`;
    if (error.status >= 200 && error.status <= 299) return 'Ozon вернул данные в неожиданном формате.';
  }
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return 'Время ожидания ответа Ozon истекло. Повторите загрузку.';
  }
  return 'Не удалось получить или сохранить данные Ozon. Повторите загрузку.';
}

export async function runStageWithTiming(
  fn: () => Promise<Omit<StageResult, 'durationMs' | 'ok'> & { ok?: boolean }>,
): Promise<StageResult> {
  const startedAt = Date.now();
  try {
    const res = await fn();
    return {
      ok: res.ok !== false,
      itemsProcessed: res.itemsProcessed,
      itemsTotal: res.itemsTotal,
      durationMs: Date.now() - startedAt,
      warnings: res.warnings?.slice(0, 30).map((warning) => warning.slice(0, 500)),
      error: res.error?.slice(0, 1500),
    };
  } catch (e) {
    return {
      ok: false,
      itemsProcessed: 0,
      durationMs: Date.now() - startedAt,
      error: safeStageError(e),
    };
  }
}
