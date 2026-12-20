// PURPOSE: Выбор периода страницы и явное применение ко всем блокам текущей раскладки.
'use client';

import { useState, useSyncExternalStore } from 'react';
import { ChevronDown, Layers3, Unlock } from 'lucide-react';
import { closedMonthSelection, formatPeriodDates } from '@/lib/blocks/analytics-period';
import { OZON_DASHBOARD } from '@/lib/blocks/analytics-layout';
import { PeriodPicker, type PeriodValue } from '@/components/blocks/period-picker';
import { usePagePeriod } from '@/lib/blocks/page-period-context';
import { usePageSource } from '@/lib/blocks/page-source-context';
import { SourceFilterChips, SOURCE_LABELS } from '@/components/blocks/source-filter-chips';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

export function PagePeriodHeader({
  showSourceFilter = false,
  onApplyToAll,
}: {
  onApplyToAll: () => void;
  description?: string;
  showSourceFilter?: boolean;
  /** @deprecated Ignored — layout is now always inline. */
  collapsed?: boolean;
  /** @deprecated Ignored — layout is now always inline. */
  onToggleCollapsed?: (next: boolean) => void;
}) {
  const {
    value,
    pageKey,
    ready,
    setValue,
    countOverridden,
    subscribeRegistry,
    resetAllOverrides,
  } = usePagePeriod();
  const sourceCtx = usePageSource();
  const [sourceOpen, setSourceOpen] = useState(false);

  const overriddenCount = useSyncExternalStore(
    subscribeRegistry,
    countOverridden,
    () => 0,
  );

  const analytics = pageKey === OZON_DASHBOARD;
  const [editing, setEditing] = useState(false);

  function onChange(v: PeriodValue) {
    setValue({
      preset: v.preset,
      customFrom: v.customFrom ?? null,
      customTo: v.customTo ?? null,
    });
  }

  const currentSourceLabel =
    sourceCtx.value
      ? (SOURCE_LABELS[sourceCtx.value]?.label ?? sourceCtx.value)
      : 'Все источники';

  const resetControl = (
    <div className="flex flex-wrap items-center gap-2 text-xs" aria-live="polite">
      {overriddenCount > 0 ? (
        <>
          <span className="text-amber-800 dark:text-amber-300">
            Свой период · {overriddenCount}
          </span>
          <button
            type="button"
            disabled={editing || !ready}
            onClick={() => {
              resetAllOverrides();
              onApplyToAll();
            }}
            className="inline-flex min-h-8 items-center justify-center gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 font-medium text-amber-900 transition hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200 dark:hover:bg-amber-900"
            title={editing ? 'Сначала выберите даты или отмените ввод' : 'Все блоки этой страницы будут следовать общему периоду'}
          >
            <Unlock aria-hidden className="h-3.5 w-3.5" />
            Применить ко всем
          </button>
        </>
      ) : analytics && ready ? (
        <span className="text-muted-foreground">Общий период для всех блоков с датами</span>
      ) : null}
    </div>
  );

  if (analytics) {
    return (
      <section aria-label="Период страницы" className="flex min-w-0 flex-1 basis-[48rem] flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-card px-3 py-2.5">
        <div className="flex min-w-0 flex-1 basis-[32rem] flex-col gap-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
            <span className="font-semibold">Период страницы</span>
            <span className="tabular-nums text-muted-foreground">
              {ready && `${formatPeriodDates(value)} · МСК`}
            </span>
          </div>
          <div className="flex flex-wrap items-start gap-1">
            <PeriodPicker value={value} onChange={onChange} onEditingChange={setEditing} maxDays={400} />
            {(['previous', 'throughYesterday'] as const).map((key) => {
              const range = closedMonthSelection(key);
              if (key === 'throughYesterday' && range.customFrom === closedMonthSelection('previous').customFrom) return null;
              return (
                <button type="button" key={key} disabled={editing || !ready}
                  onClick={() => setValue(closedMonthSelection(key))}
                  className="inline-flex min-h-8 items-center rounded-md border border-border/70 bg-background px-2.5 py-1 text-xs font-medium hover:bg-accent disabled:opacity-50"
                  title={formatPeriodDates(range) + ' · МСК'}>
                  {key === 'previous' ? 'Прошлый месяц' : 'С начала месяца по вчера'}
                </button>
              );
            })}
          </div>
        </div>
        {resetControl}
      </section>
    );
  }

  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
      <PeriodPicker value={value} onChange={onChange} onEditingChange={setEditing} compact collapsed />

      {/* Источник — только для cashflow-страниц */}
      {showSourceFilter && sourceCtx.pageKey && (
        <Popover open={sourceOpen} onOpenChange={setSourceOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border/60 bg-background px-2 text-[11px] font-medium text-foreground hover:bg-accent"
            >
              <Layers3 className="h-3 w-3 text-muted-foreground" />
              <span>{currentSourceLabel}</span>
              <ChevronDown className="h-3 w-3 text-muted-foreground" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" className="w-auto p-2">
            <div className="mb-1.5 px-1 text-[10px] uppercase tracking-wider text-muted-foreground">
              Источник
            </div>
            <SourceFilterChips
              value={sourceCtx.value}
              onChange={(v) => {
                sourceCtx.setValue(v);
                setSourceOpen(false);
              }}
              size="xs"
            />
          </PopoverContent>
        </Popover>
      )}

      {overriddenCount > 0 && resetControl}
    </div>
  );
}
