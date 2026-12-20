// PURPOSE: Универсальная модалка синхронизации Ozon-аккаунта (v0.22.1).
// Поддерживает incremental backfill (диапазон дат), выбор стейджей по группам,
// force-перезапись, polling job-status с прогрессом.
//
// Используется в toolbar блоков unit.ozon-* для inplace-sync без ухода в Settings.
// Пример: «Догрузить вчерашний день» одним кликом.

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CalendarDays,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CloudDownload,
  Loader2,
  Sparkles,
  Zap,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Switch } from '@/components/ui/switch';
import { Input } from '@/components/ui/input';
import { useMarketplaceAccounts } from '@/lib/marketplaces/use-accounts';
import type { AccountPublic } from '@/lib/marketplaces/types';
import {
  describePreset,
  diffDaysInclusive,
  moscowToday,
  PRESET_LABELS,
  resolvePresetRange,
  shiftIsoDate,
  type DateRangePreset,
} from './ozon-sync-presets';

import {
  ALL_STAGES, STAGES_ADS, STAGES_CATALOG, STAGES_SALES, stageLabel, type StageKey, type StageMeta,
} from './ozon-sync-stages';

/** Стейджи, которые автоматически включаются в режиме «Догрузить день/диапазон». */
const DATE_AWARE_DEFAULT: StageKey[] = [
  'analyticsData',
  'orders',
  'accruals',
  'realization',
  'perfCampaigns',
  'perfExpenseDaily',
  'perfSkuStats',
  'perfCpoDaily',
];

// ---------------------------------------------------------------------------
// Date helpers переехали в `./ozon-sync-presets.ts` (pure-функции, тестируемые).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Job polling
// ---------------------------------------------------------------------------

type JobStatus = 'pending' | 'running' | 'success' | 'partial' | 'error';
type Job = {
  id: string;
  status: JobStatus;
  itemsProcessed: number;
  itemsTotal: number;
  stages: Record<string, { status: string; itemsProcessed?: number }>;
  errors: Array<{ message: string; stage?: string }>;
};

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

export type OzonSyncDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Аккаунт по умолчанию (если задан — disabled-выбор). */
  accountId: string | null;
  /** Дефолтный preset диапазона. По умолчанию `yesterday`. */
  defaultPreset?: DateRangePreset;
  /** Callback при успешном завершении (для refetch блока). */
  onCompleted?: (args: { accountId: string; status: JobStatus }) => void | Promise<void>;
};

export function OzonSyncDialog({
  open,
  onOpenChange,
  accountId: pinnedAccountId,
  defaultPreset = 'yesterday',
  onCompleted,
}: OzonSyncDialogProps) {
  const { accounts, loading: accountsLoading } = useMarketplaceAccounts({ marketplace: 'ozon' });

  const account = useMemo<AccountPublic | null>(() => {
    if (!pinnedAccountId) return accounts[0] ?? null;
    return accounts.find((a) => a.id === pinnedAccountId) ?? null;
  }, [accounts, pinnedAccountId]);

  const withPhrases = account?.syncSettings?.perfPhrases === true;
  const [preset, setPreset] = useState<DateRangePreset>(defaultPreset);
  const [customFrom, setCustomFrom] = useState<string>(() => shiftIsoDate(moscowToday(), -1));
  const [customTo, setCustomTo] = useState<string>(() => shiftIsoDate(moscowToday(), -1));
  const [force, setForce] = useState(false);
  const [stagesOpen, setStagesOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);

  // Stage selection — defaults в зависимости от preset.
  const [enabled, setEnabled] = useState<Record<StageKey, boolean>>(() => initialStages(defaultPreset));
  // Пользователь вручную менял тогглы — тогда не сбрасываем их при смене пресета.
  const manuallyEditedRef = useRef(false);

  // Смена preset: применяем дефолты ТОЛЬКО если пользователь не настраивал вручную.
  useEffect(() => {
    if (manuallyEditedRef.current) return;
    setEnabled(initialStages(preset, withPhrases));
  }, [preset, withPhrases]);

  // Загрузка сохранённых тогглов из localStorage при открытии / смене аккаунта.
  // SSR-safe: localStorage читаем только в эффекте. Должен идти ПОСЛЕ preset-эффекта,
  // чтобы при открытии сохранённый выбор перекрывал дефолты пресета.
  useEffect(() => {
    if (!open || !account) return;
    const saved = loadSavedStages(account.id, preset, withPhrases);
    if (saved) {
      manuallyEditedRef.current = true;
      setEnabled(saved);
    } else {
      manuallyEditedRef.current = false;
      setEnabled(initialStages(preset, withPhrases));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, account?.id]);

  // Обновление выбора + persist в localStorage (помечаем как ручное изменение).
  const updateEnabled = useCallback(
    (next: Record<StageKey, boolean>) => {
      manuallyEditedRef.current = true;
      setEnabled(next);
      if (account) saveStages(account.id, next);
    },
    [account],
  );

  // Сбросить к дефолтам текущего пресета (и очистить сохранённое).
  const resetStagesToPreset = useCallback(() => {
    manuallyEditedRef.current = false;
    setEnabled(initialStages(preset, withPhrases));
    if (account) clearSavedStages(account.id);
  }, [account, preset, withPhrases]);

  // Reset когда модалка закрывается.
  useEffect(() => {
    if (!open) {
      setActiveJobId(null);
      setForce(false);
      setProgress(0);
      setError(null);
      setSuccess(null);
      setSubmitting(false);
    }
  }, [open]);

  // Sync job
  const [submitting, setSubmitting] = useState(false);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [progressStage, setProgressStage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // `analyticsCoveredThrough` = max(date) в ozon_analytics_daily. Без него
  // `auto` считает окно от таймстампа sync'а и не видит дыр в данных.
  const coveredThrough = account?.analyticsCoveredThrough ?? null;
  const autoHint = describePreset(
    'auto',
    account?.lastSyncAt ?? null,
    undefined,
    coveredThrough,
  );
  const resolvedRange = resolvePresetRange(
    preset,
    account?.lastSyncAt ?? null,
    undefined,
    coveredThrough,
  );
  const effectiveFrom = preset === 'custom' ? customFrom : (resolvedRange?.from ?? null);
  const effectiveTo = preset === 'custom' ? customTo : (resolvedRange?.to ?? null);
  const sendDateOverride = preset !== 'window';
  const dateRangeInvalid = sendDateOverride && (!effectiveFrom || !effectiveTo || effectiveFrom > effectiveTo ||
    effectiveTo > moscowToday() || diffDaysInclusive(effectiveFrom, effectiveTo) > 400);

  const selectedStages = ALL_STAGES.filter((s) => enabled[s.key] && (!s.perf || account?.perfConnected)).map((s) => s.key);
  const selectedCount = selectedStages.length;

  const runSync = useCallback(async () => {
    if (!account) {
      setError('Магазин не выбран');
      return;
    }
    if (selectedCount === 0) {
      setError('Выберите хотя бы один этап');
      return;
    }
    if (dateRangeInvalid) {
      setError('Некорректный диапазон дат');
      return;
    }
    setSubmitting(true);
    setError(null);
    setSuccess(null);
    setProgress(0);
    setProgressStage(null);
    try {
      // Omitting unchecked keys would let the server enable them again from account defaults.
      const stages = Object.fromEntries(ALL_STAGES.map(({ key }) => [key, selectedStages.includes(key)]));
      const body: Record<string, unknown> = { stages, kind: 'full' };
      if (sendDateOverride && effectiveFrom && effectiveTo) {
        body.fromDate = effectiveFrom;
        body.toDate = effectiveTo;
      }
      if (force && selectedStages.includes('realization')) body.force = true;

      const res = await fetch(`/api/marketplaces/accounts/${account.id}/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!mountedRef.current) return;
      if (!data.ok) {
        setError(data.error ?? 'Не удалось запустить синхронизацию');
        setSubmitting(false);
        return;
      }
      setActiveJobId(data.jobId);
    } catch {
      if (!mountedRef.current) return;
      setError('Не удалось получить ответ сервера. Проверьте состояние загрузки в интеграциях.');
      setSubmitting(false);
    }
  }, [
    account,
    selectedStages,
    selectedCount,
    sendDateOverride,
    effectiveFrom,
    effectiveTo,
    dateRangeInvalid,
    force,
  ]);

  // Poll active job
  useEffect(() => {
    if (!activeJobId || !account) return;
    let cancelled = false;
    let timer: number | undefined;
    const controller = new AbortController();
    let misses = 0;
    const tick = async () => {
      try {
        const res = await fetch(`/api/marketplaces/accounts/${account.id}/jobs/${activeJobId}`, {
          cache: 'no-store', signal: controller.signal,
        });
        const data = await res.json();
        if (cancelled || !mountedRef.current) return;
        if (!data.ok || data.job?.id !== activeJobId) throw new Error();
        misses = 0;
        const job: Job = data.job;
        setProgress(job.itemsProcessed);
        const running = Object.entries(job.stages ?? {}).find(([, s]) => s.status === 'running');
        setProgressStage(running ? stageLabel(running[0]) : null);
        if (['success', 'partial', 'error'].includes(job.status)) {
          setActiveJobId(null);
          setSubmitting(false);
          if (job.status === 'success') {
            setSuccess(`Готово · обработано строк ${job.itemsProcessed}`);
          } else {
            const failed = Object.entries(job.stages ?? {}).filter(([, s]) => s.status === 'error');
            const list = failed.map(([key]) => stageLabel(key)).join(', ');
            setError((job.status === 'partial' ? 'Данные загружены частично.' : 'Сбой загрузки.') +
              (list ? ' Проверьте этапы · ' + list : ' Проверьте журнал синхронизации.'));
          }
          if (onCompleted) void Promise.resolve(onCompleted({ accountId: account.id, status: job.status })).catch(() => {});
          return;
        }
      } catch {
        if (cancelled || !mountedRef.current) return;
        if (++misses >= 4) {
          setActiveJobId(null);
          setSubmitting(false);
          setError('Нет связи с сервером. Загрузка может продолжаться. Проверьте журнал в интеграциях.');
          return;
        }
      }
      if (!cancelled) timer = window.setTimeout(tick, misses ? 4000 : 2000);
    };
    void tick();
    return () => {
      cancelled = true;
      controller.abort();
      if (timer) window.clearTimeout(timer);
    };
  }, [activeJobId, account, onCompleted]);

  const lastSync = account?.lastSyncAt
    ? new Date(account.lastSyncAt).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })
    : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90dvh] w-[calc(100%-1rem)] max-w-xl flex-col gap-3 p-4 sm:p-6">
        <DialogHeader className="shrink-0">
          <DialogTitle className="flex flex-wrap items-center gap-2 pr-6 [overflow-wrap:anywhere]">
            <CloudDownload className="h-4 w-4" />
            Синхронизация Ozon
            {account && <span className="text-muted-foreground">· {account.name}</span>}
          </DialogTitle>
          <DialogDescription>
            Выберите период и данные для загрузки. В отчётах реализации проверяем месяцы целиком.
          </DialogDescription>
        </DialogHeader>

        <div className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1">
        {accountsLoading ? (
          <div className="flex items-center gap-2 text-[12px] text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" /> Загрузка магазинов…
          </div>
        ) : !account ? (
          <div className="rounded border border-amber-400/60 bg-amber-50 p-3 text-[12px] text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            Ozon-магазин не подключён. Откройте Настройки → Интеграции.
          </div>
        ) : (
          <div className="space-y-3">
            {/* Section 1 — Диапазон дат */}
            <section className="space-y-1.5">
              <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                <span className="inline-flex items-center gap-1.5">
                  <CalendarDays className="h-3 w-3" />
                  Диапазон дат
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {(Object.keys(PRESET_LABELS) as DateRangePreset[]).map((p) => {
                  const tooltipText = p === 'auto' ? autoHint : PRESET_LABELS[p];
                  return (
                    <button
                      key={p}
                      type="button"
                      aria-pressed={preset === p}
                      onClick={() => setPreset(p)}
                      title={tooltipText}
                      className={
                        'rounded-md border px-2 py-1 text-[11px] transition ' +
                        (preset === p
                          ? 'border-primary bg-primary/10 text-primary'
                          : 'border-border/60 text-muted-foreground hover:border-border hover:text-foreground')
                      }
                    >
                      {p === 'auto' ? (
                        <span className="inline-flex items-center gap-1">
                          <Sparkles className="h-3 w-3" />
                          {PRESET_LABELS[p]}
                        </span>
                      ) : (
                        PRESET_LABELS[p]
                      )}
                    </button>
                  );
                })}
              </div>
              {preset === 'custom' && (
                <div className="flex items-center gap-2 pt-1">
                  <Input
                    type="date"
                    aria-label="Загрузить с"
                    value={customFrom}
                    onChange={(e) => setCustomFrom(e.target.value)}
                    max={moscowToday()}
                    className="h-8 min-w-0 flex-1 px-1 text-[11px]"
                  />
                  <span className="text-muted-foreground">→</span>
                  <Input
                    type="date"
                    aria-label="Загрузить по"
                    value={customTo}
                    onChange={(e) => setCustomTo(e.target.value)}
                    max={moscowToday()}
                    className="h-8 min-w-0 flex-1 px-1 text-[11px]"
                  />
                </div>
              )}
              <div className="text-[10px] text-muted-foreground">
                {preset === 'window'
                  ? 'Даты берутся из настроек магазина. Отчёты о реализации проверяются за текущий и два предыдущих месяца.'
                  : dateRangeInvalid ? 'Выберите от 1 до 400 дней по сегодня включительно.'
                  : preset === 'auto' ? autoHint + ' · МСК'
                  : `${effectiveFrom} – ${effectiveTo} · МСК`}
              </div>
            </section>

            {/* Section 2 — Стейджи (collapsible) */}
            <section className="rounded border border-border/60 bg-card/50">
              <button
                type="button"
                aria-expanded={stagesOpen}
                onClick={() => setStagesOpen(!stagesOpen)}
                className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-[11px] font-medium hover:bg-accent/40"
              >
                {stagesOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                <Zap className="h-3 w-3" />
                <span>
                  Данные · <strong>{selectedCount}</strong> из {ALL_STAGES.length}
                </span>
                <span className="ml-auto text-[10px] text-muted-foreground">
                  {selectedCount === 0 ? 'выберите этап' : 'настроить'}
                </span>
              </button>
              {stagesOpen && (
                <div className="max-h-[50vh] space-y-3 overflow-y-auto border-t border-border/40 px-2 py-2">
                  <StageGroup
                    title="Каталог и остатки на сегодня"
                    stages={STAGES_CATALOG}
                    enabled={enabled}
                    setEnabled={updateEnabled}
                    perfConnected={account.perfConnected}
                  />
                  <StageGroup
                    title="Продажи / финансы"
                    stages={STAGES_SALES}
                    enabled={enabled}
                    setEnabled={updateEnabled}
                    perfConnected={account.perfConnected}
                  />
                  <StageGroup
                    title="Реклама (Performance API)"
                    stages={STAGES_ADS}
                    enabled={enabled}
                    setEnabled={updateEnabled}
                    perfConnected={account.perfConnected}
                  />
                  {!account.perfConnected && (
                    <div className="rounded border border-amber-400/40 bg-amber-50 p-2 text-[10px] text-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
                      Данные о рекламе недоступны без Performance API.
                      Подключите в Настройки → Интеграции для полной аналитики.
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2 border-t border-border/40 pt-2 text-[10px] text-muted-foreground">
                    <span>Выбор для ручной загрузки сохранится в браузере.</span>
                    <button
                      type="button"
                      onClick={resetStagesToPreset}
                      className="shrink-0 rounded px-1.5 py-0.5 font-medium text-primary transition hover:bg-accent/40"
                    >
                      Сбросить выбор
                    </button>
                  </div>
                </div>
              )}
            </section>

            {/* Section 3 — Опции (collapsible) */}
            <section className="rounded border border-border/60 bg-card/50">
              <button
                type="button"
                aria-expanded={optionsOpen}
                onClick={() => setOptionsOpen(!optionsOpen)}
                className="flex w-full items-center gap-2 px-2 py-1.5 text-left text-[11px] font-medium hover:bg-accent/40"
              >
                {optionsOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                <span>Опции</span>
                <span className="ml-auto text-[10px] text-muted-foreground">
                  {enabled.realization && force ? 'повторная проверка' : 'по умолчанию'}
                </span>
              </button>
              {optionsOpen && (
                <div className="space-y-2 border-t border-border/40 px-2 py-2">
                  <label className="flex cursor-pointer items-start gap-2 text-[11px]">
                    <Switch aria-label="Запросить новые файлы реализации" disabled={!enabled.realization} checked={enabled.realization && force} onCheckedChange={setForce} />
                    <span className="flex-1">
                      <span className="font-medium">Запросить новые файлы реализации</span>
                      <span className="block text-[10px] text-muted-foreground">
                        Повторно запросить финансовые отчёты, даже если номера и баланс не менялись.
                        При ошибке проверки прежние данные останутся в базе.
                      </span>
                    </span>
                  </label>
                </div>
              )}
            </section>

            {/* Status line */}
            <div className="flex items-center justify-between gap-2 border-t border-border/40 pt-2 text-[10px] text-muted-foreground">
              <span>
                {lastSync
                  ? `Последняя загрузка · ${lastSync} МСК`
                  : 'Ещё не синхронизировано'}
              </span>
              {submitting && progressStage && (
                <span className="inline-flex items-center gap-1 text-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {progressStage} · {progress}
                </span>
              )}
            </div>

            {error && (
              <div className="flex items-start gap-2 rounded border border-rose-400/60 bg-rose-50 p-2 text-[11px] text-rose-700 dark:bg-rose-950/40 dark:text-rose-300">
                <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
                <span>{error}</span>
              </div>
            )}
            {success && (
              <div className="flex items-start gap-2 rounded border border-emerald-400/60 bg-emerald-50 p-2 text-[11px] text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300">
                <CheckCircle2 className="mt-0.5 h-3 w-3 shrink-0" />
                <span>{success}</span>
              </div>
            )}
          </div>
        )}
        </div>

        <DialogFooter className="shrink-0">
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={submitting}>
            {success ? 'Закрыть' : 'Отмена'}
          </Button>
          <Button
            size="sm"
            onClick={runSync}
            disabled={!account || submitting || dateRangeInvalid || selectedCount === 0}
          >
            {submitting ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin" />
                Синхронизация…
              </>
            ) : success ? (
              <>
                <Check className="h-3 w-3" />
                Запустить ещё раз
              </>
            ) : (
              <>
                <CloudDownload className="h-3 w-3" />
                Запустить
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Ключ localStorage для сохранённого выбора стейджей по аккаунту. */
function stagesStorageKey(accountId: string): string {
  return `of:ozon-sync-stages:${accountId}`;
}

/** SSR-safe чтение сохранённого выбора стейджей. Валидирует против ALL_STAGES. */
/**
 * Сохранённый выбор стейджей. Ключи, которых в сохранённом объекте НЕТ (стейдж
 * появился позже — напр. `accruals`), берутся из дефолта пресета, а не false:
 * иначе у пользователя со старым выбором новый стейдж молча не запускался бы.
 * Устаревшие ключи (`transactions`) отбрасываются — их нет в ALL_STAGES.
 */
function loadSavedStages(
  accountId: string,
  preset: DateRangePreset,
  withPhrases: boolean,
): Record<StageKey, boolean> | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(stagesStorageKey(accountId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    const defaults = initialStages(preset, withPhrases);
    const out = ALL_STAGES.reduce<Record<StageKey, boolean>>((acc, s) => {
      acc[s.key] = typeof parsed[s.key] === 'boolean' ? parsed[s.key] as boolean : defaults[s.key];
      return acc;
    }, {} as Record<StageKey, boolean>);
    return out;
  } catch {
    return null;
  }
}

function saveStages(accountId: string, enabled: Record<StageKey, boolean>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(stagesStorageKey(accountId), JSON.stringify(enabled));
  } catch {
    /* ignore quota/serialization errors */
  }
}

function clearSavedStages(accountId: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(stagesStorageKey(accountId));
  } catch {
    /* ignore */
  }
}

function initialStages(preset: DateRangePreset, withPhrases = false): Record<StageKey, boolean> {
  const out = ALL_STAGES.reduce<Record<StageKey, boolean>>((acc, s) => {
    acc[s.key] = false;
    return acc;
  }, {} as Record<StageKey, boolean>);
  if (preset === 'window') {
    // Full sync — все стейджи включены.
    for (const s of ALL_STAGES) out[s.key] = true;
  } else {
    // Incremental (auto / yesterday / last3 / last7 / last30 / custom) —
    // только date-aware (analyticsData/orders/perf*). Каталог-стейджи
    // (products/prices/stocks) — opt-in, обычно их не нужно перегружать
    // при «догрузить вчера».
    for (const k of DATE_AWARE_DEFAULT) out[k] = true;
  }
  out.perfPhrases = withPhrases;
  return out;
}

function StageGroup({
  title,
  stages,
  enabled,
  setEnabled,
  perfConnected,
}: {
  title: string;
  stages: StageMeta[];
  enabled: Record<StageKey, boolean>;
  setEnabled: (n: Record<StageKey, boolean>) => void;
  perfConnected: boolean;
}) {
  return (
    <div className="space-y-1">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        {title}
      </div>
      <div className="divide-y divide-border/40">
        {stages.map((opt) => {
          const disabled = opt.perf && !perfConnected;
          return (
            <label
              key={opt.key}
              className="flex cursor-pointer items-center gap-2 py-1.5 first:pt-0 last:pb-0"
              title={opt.hint}
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium">
                  <span>{opt.label}</span>
                  {!opt.dateAware && (
                    <span className="rounded-full bg-slate-100 px-1.5 text-[9px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                      без даты
                    </span>
                  )}
                  {opt.perf && (
                    <span className="rounded-full bg-violet-100 px-1.5 text-[9px] font-medium text-violet-700 dark:bg-violet-950 dark:text-violet-300">
                      Performance
                    </span>
                  )}
                  {opt.recommended && (
                    <span className="rounded-full bg-emerald-100 px-1.5 text-[9px] font-medium text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300">
                      Рекомендуется
                    </span>
                  )}
                </div>
                {opt.hint && (
                  <div className="mt-0.5 text-[10px] text-muted-foreground">{opt.hint}</div>
                )}
              </div>
              <Switch
                aria-label={opt.label}
                checked={enabled[opt.key] && !disabled}
                disabled={disabled}
                onCheckedChange={(on) => setEnabled({ ...enabled, [opt.key]: on })}
              />
            </label>
          );
        })}
      </div>
    </div>
  );
}

