// PURPOSE: Reconcile current and two recent closed Ozon months by document number in the daily sync.
import { addDays, addMonths, isIsoDate, lastDayOfMonth, monthOf, monthsInPeriod, mskDayOf } from '@/lib/metrics/period';
import { OZON_API_VERSION_MAP as api } from '../endpoints';
import { OzonApiError } from '../client';
import { parseFinanceBalance } from '../finance-balance';
import { FinanceReportError, MAX_REPORT_ROWS } from '../realization-csv';
import { getNumberedReports, parseDocumentList, retryCachedMismatch, type ReportPair } from '../realization-reports';
import { prepareRealizationBatch, realizationRefreshSince } from '../realization-batch';
import { existingRealization, insertRealizationBatch, markRealizationRefreshFailed } from '../upsert';
import { runStageWithTiming, type StageContext, type StageResult } from './types';

const STAGE_WAIT_MS = 15 * 60_000;

function syncMonths(ctx: StageContext, today: string) {
  const { overrideFromDate: from, overrideToDate: to } = ctx;
  const current = monthOf(today);
  if (from == null && to == null) return [addMonths(current, -1), addMonths(current, -2), current];
  if (!isIsoDate(from) || !isIsoDate(to) || from > to || from > today || from < addMonths(current, -13)) {
    throw new FinanceReportError('Для реализации выберите даты за последние 14 месяцев.');
  }
  return monthsInPeriod({ fromDate: from, toDateExclusive: addDays(to < today ? to : today, 1) }).reverse();
}

function safeReason(e: unknown) {
  if (e instanceof FinanceReportError) return e.message;
  if (e instanceof OzonApiError) return `Ответ Seller API, HTTP ${e.status}.`;
  // Upstream errors may contain report codes, signed links or a failed SQL statement.
  return 'Не удалось загрузить или сохранить документы.';
}

export async function syncRealizationStage(ctx: StageContext): Promise<StageResult> {
  return runStageWithTiming(async () => {
    const today = mskDayOf(ctx.jobStartedAt ?? new Date());
    const deadline = Math.min(ctx.deadlineAt ?? Infinity, Date.now() + STAGE_WAIT_MS);
    const signal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
    const warnings: string[] = [];
    const failures: string[] = [];
    let processed = 0;
    let total = 0;
    for (const from of syncMonths(ctx, today)) {
      if (Date.now() >= deadline) {
        failures.push('Остальные месяцы будут проверены при следующей синхронизации.');
        break;
      }
      const key = from.slice(0, 7);
      const month = new Date(`${from}T00:00:00Z`);
      let saved: Awaited<ReturnType<typeof existingRealization>> | undefined;
      try {
        const end = lastDayOfMonth(from);
        const to = today < end ? today : end;
        // Capture the revision before any network call. A concurrent write invalidates this attempt.
        saved = await existingRealization(ctx, month);
        const docs = parseDocumentList(await ctx.client.post(api.realizationNumbers, { from, to }, undefined, { signal }), from, to);
        if (!docs.length) {
          if (saved.count) throw new FinanceReportError('Список пуст. Сохранена предыдущая версия.');
          if (to < today) warnings.push(`${key} · Ozon пока не выпустил отчёт.`);
          continue;
        }
        const through = docs.reduce((last, d) => d.to > last ? d.to : last, from);
        if (saved.last && through < saved.last) throw new FinanceReportError('Новый список документов неполный.');
        if (through < end) warnings.push(`${key} · Документы по ${through} включительно. Месяц ещё не закрыт.`);
        let balance: ReturnType<typeof parseFinanceBalance> | null = null;
        try {
          balance = parseFinanceBalance(await ctx.client.post(api.financeBalance, { date_from: from, date_to: through }, undefined, { signal }));
        } catch (e) {
          // The beta balance endpoint requires separate permissions. Do not downgrade verified data.
          if (!(e instanceof OzonApiError) || e.status !== 403) throw e;
        }
        const earliest = realizationRefreshSince(docs, balance, saved, ctx.force);
        if (!balance) warnings.push(`${key} · Нет доступа к балансу Ozon. Доступна только сверка двух отчётов.`);
        if (earliest === null) {
          processed += saved.count;
          total += saved.count;
          ctx.onProgress?.(processed, total);
          continue;
        }
        // Transport failures reuse ready files next time. A proven mismatch gets one fresh pair.
        const batch = await retryCachedMismatch(earliest, deadline, async (since) => {
          const pairs: ReportPair[] = [];
          let count = 0;
          for (const doc of docs) {
            const pair = await getNumberedReports(ctx.client, doc, deadline, since);
            count += pair.summary.length + pair.posting.length;
            if (count > MAX_REPORT_ROWS * 2) throw new FinanceReportError('Месяц превышает лимит строк.');
            pairs.push(pair);
          }
          return prepareRealizationBatch(ctx, pairs, balance);
        });
        if (Date.now() >= deadline) throw new FinanceReportError('Время сверки истекло до записи документов.');
        await insertRealizationBatch(ctx, batch, saved.stamp);
        processed += batch.rows.length;
        total += batch.rows.length;
        ctx.onProgress?.(processed, total);
      } catch (e) {
        failures.push(`${key} · ${safeReason(e)}`);
        if (saved?.intact && saved.stamp) {
          try {
            if (await markRealizationRefreshFailed(ctx, month, saved.stamp)) {
              warnings.push(`${key} · Обновить отчёт не удалось. Прежние данные требуют повторной сверки.`);
            }
          } catch {
            warnings.push(`${key} · Не удалось сохранить отметку о сбое сверки.`);
          }
        }
      }
    }
    return {
      ok: failures.length === 0, itemsProcessed: processed, itemsTotal: total,
      error: failures.length ? failures.join(' ') : undefined, warnings,
    };
  });
}
