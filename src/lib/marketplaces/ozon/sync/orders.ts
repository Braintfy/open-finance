// PURPOSE: Стейдж синхронизации заказов Ozon (FBO + FBS) за окно.
// Окно настраивается в OzonSyncSettings.ordersWindowDays (default 30).

import { postingFbsList, postingFboList } from '../endpoints';
import { upsertMappedOrder } from '../upsert';
import {
  forEachPostingPage,
  mapFboPosting,
  mapFbsPosting,
  postingWindow,
  splitDateWindow,
} from '../orders-map';
import { runStageWithTiming, safeStageError, type StageContext, type StageResult } from './types';

/** Сколько причин пропуска кладём в warnings (остальные — счётчиком). */
const MAX_SKIP_WARNINGS = 5;

export async function syncOrdersStage(ctx: StageContext): Promise<StageResult> {
  return runStageWithTiming(async () => {
    const { since, to } = postingWindow(
      ctx.jobStartedAt ?? new Date(), ctx.settings.ordersWindowDays ?? 30,
      ctx.overrideFromDate, ctx.overrideToDate,
    );

    let processed = 0;
    const warnings: string[] = [];
    const errors: string[] = [];
    let skipped = 0;
    const skip = (scheme: string, reason: string) => {
      skipped += 1;
      if (warnings.length < MAX_SKIP_WARNINGS) {
        warnings.push(`${scheme} — отправление пропущено: ${reason}`);
      }
    };

    // Методы принимают период не длиннее года — длинное окно режем на куски.
    const windows = splitDateWindow(since, to);
    const label = (w: { since: Date; to: Date }) =>
      windows.length > 1 ? ` [${w.since.toISOString().slice(0, 10)}..${w.to.toISOString().slice(0, 10)}]` : '';

    // Схемы независимы: падение FBS (напр. смена контракта) не должно
    // прятать FBO и наоборот; сбой одного куска окна не отменяет остальные —
    // ошибка уходит в StageResult.error.
    for (const w of windows) {
      try {
        await forEachPostingPage(
          (cursor) => postingFbsList(ctx.client, { since: w.since, to: w.to, cursor }),
          async (postings) => {
            for (const p of postings) {
              const m = mapFbsPosting(p);
              if (!m.ok) {
                skip('fbs', m.reason);
                continue;
              }
              await upsertMappedOrder(ctx, m.order, p);
              processed += 1;
            }
            ctx.onProgress?.(processed);
          },
        );
      } catch (e) {
        errors.push(`FBS${label(w)} ${safeStageError(e)}`);
      }
    }

    for (const w of windows) {
      try {
        await forEachPostingPage(
          (cursor) => postingFboList(ctx.client, { since: w.since, to: w.to, cursor }),
          async (postings) => {
            for (const p of postings) {
              const m = mapFboPosting(p);
              if (!m.ok) {
                skip('fbo', m.reason);
                continue;
              }
              await upsertMappedOrder(ctx, m.order, p);
              processed += 1;
            }
            ctx.onProgress?.(processed);
          },
        );
      } catch (e) {
        errors.push(`FBO${label(w)} ${safeStageError(e)}`);
      }
    }

    if (skipped > MAX_SKIP_WARNINGS) {
      warnings.push(`... и ещё ${skipped - MAX_SKIP_WARNINGS} отправлений пропущено`);
    }
    // Любой пропуск или обрыв — не «тихий успех»: ok=false, чтобы синк не рапортовал зелёным.
    const failed = errors.length > 0 || skipped > 0;
    return {
      ok: !failed,
      itemsProcessed: processed,
      error: errors.length > 0 ? errors.join('; ') : skipped > 0 ? `пропущено отправлений: ${skipped}` : undefined,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  });
}
