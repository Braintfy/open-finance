// PURPOSE: Универсальный селектор периода для Ozon-аналитики и других
// блоков с временным окном. Пресеты: сегодня / вчера / 7д / 14д / 30д /
// MTD / custom.
//
// v0.20.1: pure-функции вынесены в `@/lib/blocks/period-resolver` (SSR-safe).
// Этот файл — `'use client'` UI-пикер; функции переэкспортируются сюда для
// backward-compat существующих клиентских импортов.

'use client';

import { useId, useRef, useState } from 'react';
import { Calendar, ChevronDown } from 'lucide-react';
import { usePagePeriod } from '@/lib/blocks/page-period-context';
import {
  customPeriodError,
  formatPeriodDates,
  parsePeriodValue,
  PERIOD_PRESETS,
} from '@/lib/blocks/analytics-period';
import { resolveOzonPeriod } from '@/lib/blocks/period-resolver';
import { addDays } from '@/lib/metrics/period';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';

export {
  resolvePeriod,
  resolveOzonPeriod,
  getPreviousPeriod,
  describePeriod,
  ozonPeriodToSearchParams,
  type PeriodPreset,
  type Period,
  type PeriodValue,
  type ResolvePeriodOptions,
} from '@/lib/blocks/period-resolver';

import type { PeriodPreset, PeriodValue } from '@/lib/blocks/period-resolver';

const PRESET_LABELS: Record<Exclude<PeriodPreset, 'custom'>, string> = {
  today: 'Сегодня',
  yesterday: 'Вчера',
  '7d': '7 дней',
  '14d': '14 дней',
  '30d': '30 дней',
  mtd: 'Текущий месяц',
};

export type PeriodPickerProps = {
  value: PeriodValue;
  onChange: (v: PeriodValue) => void;
  /** Какие пресеты показывать (default: все). */
  presets?: PeriodPreset[];
  /** Компактный режим для маленьких блоков. */
  compact?: boolean;
  /** Включая обе даты. Наследуется от страницы, если здесь не указан. */
  maxDays?: number;
  /** Позволяет панели отключить массовое применение, пока даты редактируются. */
  onEditingChange?: (editing: boolean) => void;
  /**
   * Свёрнутый режим: одна кнопка-триггер с label текущего пресета, все
   * chips и custom-dates рендерятся в Popover. Применяется в in-block
   * headers (узкие блоки), чтобы 6 chips не выдавливали другие контролы.
   */
  collapsed?: boolean;
};

type DateDraft = { from: string; to: string };

function draftFor(value: PeriodValue): DateDraft {
  const selected = parsePeriodValue(value);
  if (!selected) return { from: '', to: '' };
  const { fromDate, toDateExclusive } = resolveOzonPeriod(
    selected.preset,
    selected.customFrom,
    selected.customTo,
  );
  return { from: fromDate, to: addDays(toDateExclusive, -1) };
}

const control = 'inline-flex min-h-8 items-center justify-center gap-1 rounded-md border px-2.5 py-1 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const activeControl = ' border-primary bg-primary/10 text-primary';
const inactiveControl = ' border-border/70 bg-background text-muted-foreground hover:bg-accent hover:text-foreground';

export function PeriodPicker({
  value,
  onChange,
  presets = PERIOD_PRESETS,
  compact = false,
  collapsed = false,
  maxDays,
  onEditingChange,
}: PeriodPickerProps) {
  const page = usePagePeriod();
  const limit = maxDays ?? page.maxDays;
  const id = useId();
  const customButton = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<DateDraft | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const dates = formatPeriodDates(value);
  const custom = value.preset === 'custom';
  const label = value.preset === 'custom' ? dates || 'Свои даты' : PRESET_LABELS[value.preset];
  const error = draft && customPeriodError(draft.from, draft.to, limit);

  function closeEditor(restoreFocus = false) {
    setDraft(null);
    onEditingChange?.(false);
    if (collapsed) setPopoverOpen(false);
    else if (restoreFocus) customButton.current?.focus({ preventScroll: true });
  }

  function selectPreset(preset: PeriodPreset) {
    if (preset === 'custom') {
      setDraft(draftFor(value));
      onEditingChange?.(true);
      return;
    }
    onChange({ preset });
    closeEditor();
  }

  function applyDates() {
    if (!draft || error) return;
    onChange({ preset: 'custom', customFrom: draft.from, customTo: draft.to });
    closeEditor(true);
  }

  const chipsAndCustom = (
    <div
      className={`flex min-w-0 max-w-full flex-wrap items-center gap-1.5 ${compact ? 'text-[11px]' : 'text-xs'}`}
      onKeyDown={(e) => {
        if (!draft) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          closeEditor(true);
        } else if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
          e.preventDefault();
          applyDates();
        }
      }}
    >
      <div role="group" aria-label="Период" className="flex min-w-0 flex-wrap items-center gap-1">
        {presets.map((preset) => {
          const active = value.preset === preset;
          const ownDates = preset === 'custom';
          return (
            <button
              key={preset}
              ref={ownDates ? customButton : undefined}
              type="button"
              aria-pressed={active}
              aria-controls={ownDates && draft ? id : undefined}
              aria-expanded={ownDates ? !!draft : undefined}
              onClick={() => selectPreset(preset)}
              className={control + (active ? activeControl : inactiveControl)}
            >
              {ownDates && <Calendar aria-hidden className="h-3.5 w-3.5" />}
              {preset === 'custom' ? (custom && dates && !collapsed ? dates : 'Свои даты') : PRESET_LABELS[preset]}
            </button>
          );
        })}
      </div>
      {draft && (
        <div id={id} className="flex w-full min-w-0 flex-wrap items-end gap-2">
          <label className="min-w-0 basis-[8.5rem] text-muted-foreground">
            С
            <Input
              type="date"
              aria-label="Начало периода"
              aria-invalid={!!error}
              aria-describedby={error ? id + '-error' : undefined}
              value={draft.from}
              onChange={(e) => setDraft({ ...draft, from: e.target.value })}
              className="mt-1 h-8 min-w-0 px-1.5 text-xs text-foreground"
            />
          </label>
          <label className="min-w-0 basis-[8.5rem] text-muted-foreground">
            По
            <Input
              type="date"
              aria-label="Конец периода включительно"
              aria-invalid={!!error}
              aria-describedby={error ? id + '-error' : undefined}
              value={draft.to}
              onChange={(e) => setDraft({ ...draft, to: e.target.value })}
              className="mt-1 h-8 min-w-0 px-1.5 text-xs text-foreground"
            />
          </label>
          <div className="flex flex-wrap gap-1">
            <button type="button" disabled={!!error} onClick={applyDates}
              className={control + ' border-primary bg-primary text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50'}>
              Выбрать
            </button>
            <button type="button" onClick={() => closeEditor(true)} className={control + inactiveControl}>
              Отмена
            </button>
          </div>
          {error && <span id={id + '-error'} role="status" className="w-full text-xs text-destructive">{error}</span>}
        </div>
      )}
    </div>
  );

  if (!collapsed) return chipsAndCustom;

  return (
    <Popover open={popoverOpen} onOpenChange={(open) => {
      if (open) setPopoverOpen(true);
      else closeEditor();
    }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          title={custom ? label : `${label} · ${dates}`}
          aria-label={`Период · ${label}`}
          className="inline-flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-md border border-border/60 bg-background px-2 text-[11px] font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Calendar aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate tabular-nums">{label}</span>
          <ChevronDown aria-hidden className="h-3 w-3 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} collisionPadding={8}
        className="max-h-[var(--radix-popover-content-available-height)] w-[22rem] max-w-[calc(100vw_-_1rem)] overflow-y-auto p-2.5">
        <div className="mb-2 text-xs font-medium tabular-nums">{dates || 'Период'}</div>
        {chipsAndCustom}
      </PopoverContent>
    </Popover>
  );
}
