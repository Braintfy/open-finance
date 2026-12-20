// PURPOSE: POST /api/marketplaces/accounts/[id]/sync — запуск ручной
// синхронизации. Создаёт job, запускает runFullSync асинхронно (не блокируем
// ответ — клиент поллит /jobs/[jobId]). Опциональный body: { stage }
// — синхронизировать только один стейдж.

import { NextResponse } from 'next/server';
import { z } from 'zod';
import { requireTenantRoute } from '@/lib/auth/guards';
import { canTransfer } from '@/lib/product-transfer/queries';
import { diffDays, isIsoDate } from '@/lib/metrics/period';
import { createSyncJob, getAccount, SyncInProgressError } from '@/lib/marketplaces/queries';
import { resolveStagesToRun, runFullSync } from '@/lib/marketplaces/ozon/sync/full';
import {
  isTransferOnly,
  OZON_ALL_STAGES,
  TRANSFER_ONLY_MESSAGE,
  type OzonStageKind,
} from '@/lib/marketplaces/types';
import type { SyncStageState } from '@/lib/db/schema/marketplaces';

export const runtime = 'nodejs';
export const maxDuration = 300; // запас на Vercel-deploy

type RouteCtx = { params: Promise<{ id: string }> };

const syncDay = z.string().refine(isIsoDate, 'Неверная календарная дата.');

const BodySchema = z
  .object({
    /**
     * Запустить только один стейдж (все остальные — skipped). Допускаются и
     * устаревшие (OZON_LEGACY_STAGES) — для ручной диагностики.
     */
    stage: z.enum(OZON_ALL_STAGES).optional(),
    /**
     * Полный sync, но только с включёнными стейджами. UI блока аналитики
     * отправляет это, чтобы пользователь мог выбрать набор стейджей.
     * Незаявленные стейджи останутся со значением из account.syncSettings.
     */
    stages: z.record(z.enum(OZON_ALL_STAGES), z.boolean()).optional(),
    /**
     * v0.22.1: Override sliding-window для date-aware стейджей. Если задано
     * (оба поля) — стейдж analyticsData/orders/transactions/perf-* загружает
     * только этот диапазон, а не settings.*WindowDays. Формат YYYY-MM-DD MSC.
     * Для catalog/snapshot-стейджей (products/prices/stocks/turnover/clusters/
     * warehouseStocks) — игнорируется. Реализация берёт календарные месяцы целиком.
     */
    fromDate: syncDay.optional(),
    toDate: syncDay.optional(),
    /**
     * v0.22.1: Принудительная перезапись существующих rows в окне (DELETE+INSERT).
     * Сейчас daily-таблицы и так перезаписывают окно — флаг зарезервирован под
     * будущую оптимизацию skip-if-already-loaded.
     */
    force: z.boolean().optional(),
    /** Декоративное поле от UI, нам не нужно. */
    kind: z.string().optional(),
  })
  .passthrough()
  .optional();

export async function POST(req: Request, ctx: RouteCtx) {
  try {
    const { id } = await ctx.params;
    const tenant = await requireTenantRoute();
    if (!tenant.ok) return tenant.response;
    const session = tenant.ctx;
    if (!z.string().uuid().safeParse(id).success) {
      return NextResponse.json({ ok: false, error: 'Некорректный магазин.' }, { status: 400 });
    }
    if (!await canTransfer(session)) {
      return NextResponse.json({ ok: false, error: 'Синхронизацию запускает владелец или администратор.' }, { status: 403 });
    }
    const account = await getAccount({ tenantId: session.tenantId, id });
    if (!account || account.marketplace !== 'ozon') {
      return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404 });
    }
    if (isTransferOnly(account.syncSettings)) {
      return NextResponse.json({ ok: false, error: TRANSFER_ONLY_MESSAGE }, { status: 409 });
    }

    let body: z.infer<typeof BodySchema> = undefined;
    try {
      const raw = await req.text();
      if (raw.length > 4096) return NextResponse.json({ ok: false, error: 'Invalid body' }, { status: 413 });
      body = raw ? BodySchema.parse(JSON.parse(raw)) : undefined;
    } catch (e) {
      const msg = e instanceof z.ZodError ? e.issues[0]?.message : 'Invalid body';
      return NextResponse.json({ ok: false, error: msg }, { status: 400 });
    }

    const onlyStage = body?.stage as OzonStageKind | undefined;
    const stagesOverride = body?.stages as
      | Partial<Record<OzonStageKind, boolean>>
      | undefined;
    const overrideFromDate = body?.fromDate;
    const overrideToDate = body?.toDate;
    const force = body?.force === true;

    if (onlyStage && stagesOverride) {
      return NextResponse.json({ ok: false, error: 'Укажите один этап или список этапов.' }, { status: 400 });
    }
    // Если задано одно из date-полей — нужны оба.
    if ((overrideFromDate && !overrideToDate) || (!overrideFromDate && overrideToDate)) {
      return NextResponse.json(
        { ok: false, error: 'fromDate и toDate должны быть заданы вместе' },
        { status: 400 },
      );
    }
    if (overrideFromDate && overrideToDate &&
        (overrideFromDate > overrideToDate || diffDays(overrideFromDate, overrideToDate) >= 400)) {
      return NextResponse.json({ ok: false, error: 'Выберите от 1 до 400 дней.' }, { status: 400 });
    }

    const initStages = resolveStagesToRun({ onlyStage, stagesOverride }).reduce<
      Record<string, SyncStageState>
    >((acc, s) => {
      acc[s] = { status: 'pending' };
      return acc;
    }, {});

    const job = await createSyncJob({
      tenantId: session.tenantId,
      accountId: account.id,
      kind: onlyStage ?? 'full',
      stages: initStages,
    });

    // Запускаем в фоне (в том же процессе), не блокируем ответ.
    // Ошибки логируем — финальный статус будет записан в БД оркестратором.
    runFullSync({
      tenantId: session.tenantId,
      userId: session.userId,
      accountId: account.id,
      jobId: job.id,
      onlyStage,
      stagesOverride,
      overrideFromDate,
      overrideToDate,
      force,
    }).catch(() => {
      console.error('[marketplaces] runFullSync background error');
    });

    return NextResponse.json({ ok: true, jobId: job.id });
  } catch (e) {
    if (e instanceof SyncInProgressError) return NextResponse.json({ ok: false, error: e.message }, { status: 409 });
    console.error('[marketplaces] POST /accounts/[id]/sync failed');
    return NextResponse.json(
      { ok: false, error: 'Internal error' },
      { status: 500 },
    );
  }
}
