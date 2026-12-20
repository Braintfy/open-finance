// PURPOSE: Унифицированный hook для управления периодом блока.
// Обёртка над `usePersistedPeriodWithGlobal` + `useEffectivePeriod` с единым
// API. Поддерживает:
//   - Глобальный режим (override = null) — блок наследует page-level period
//     от `PagePeriodProvider` через `useEffectivePeriod`.
//   - Override-режим — блок имеет свой период, сохранённый в localStorage
//     в пределах текущей страницы и кабинета.
//   - Sync с config (optional `onConfigChange`) — для блоков, где период
//     хранится в layout config (т.е. виден другим пользователям дашборда).
//   - Авто-регистрация в `PagePeriodContext.registerBlock` для счётчика
//     overridden блоков и массового сброса (`resetAllOverrides`) из header'а.
//
// Использование:
//   const { period, source, override, setOverride, resetToGlobal, isOverride } =
//     useBlockPeriod({
//       instanceId: instance.id,
//       configOverride: cfg.periodOverride,                  // seed из config
//       onConfigChange: (next) => onConfigChange?.({ ...cfg, periodOverride: next }),
//       defaultMode: 'global',                                // дефолт: global
//     });
//
// Тогда:
//   - `period` — итоговый effective (PagePeriodValue) для fetch / UI.
//   - `source === 'override'` → блок имеет свой период (показать lock-badge).
//   - `setOverride({ preset, customFrom, customTo })` → перейти в override-mode.
//   - `resetToGlobal()` → вернуться к page-level period.

'use client';

import { useCallback } from 'react';
import { parsePeriodValue, type PeriodMode } from './analytics-period';
import type { OzonAnalyticsPeriodPreset } from './catalog/unit-ozon-analytics-types';
import {
  usePagePeriod,
  useEffectivePeriod,
  type PagePeriodValue,
} from './page-period-context';
import { usePersistedPeriodWithGlobal } from './use-persisted-period';

export type PeriodOverride = {
  preset: OzonAnalyticsPeriodPreset;
  customFrom: string | null;
  customTo: string | null;
};

export type UseBlockPeriodOptions = {
  instanceId: string;
  /** Seed из layout config (если блок хранит периoдов конфиг). */
  configOverride?: PeriodOverride | null;
  /** Передавайте поле и для старых раскладок Ozon без режима. Приоритет у периода из раскладки. */
  configMode?: PeriodMode;
  /** Callback при изменении override — синхронизируется обратно в config. */
  onConfigChange?: (next: PeriodOverride | null) => void;
  /**
   * Дефолтное поведение при первом mount.
   *   - 'global' (default): блок начинает в global-режиме.
   *   - 'override': блок начинает в override-режиме с `defaultOverride`.
   */
  defaultMode?: 'global' | 'override';
  /** Если defaultMode='override' — этот override используется как initial. */
  defaultOverride?: PeriodOverride;
};

export type UseBlockPeriodResult = {
  /** Effective period: либо override блока, либо global page period. */
  period: PagePeriodValue;
  /** Откуда взят effective period (для UI lock-badge). */
  source: 'global' | 'override';
  /** Текущий override (null = global mode). */
  override: PeriodOverride | null;
  /** Переключить блок в override-режим со значением `next`. null → global. */
  setOverride: (next: PeriodOverride | null) => void;
  /** Shortcut: setOverride(null). */
  resetToGlobal: () => void;
  /** Удобный shortcut: `override !== null`. */
  isOverride: boolean;
  /**
   * `true` после того как localStorage hydration завершился (блок-level и page-level).
   *
   * Используйте для gating первого fetch — иначе блок сделает fetch с дефолтным
   * (config) периодом до гидратации, а потом ещё раз с правильным (flash). Гарантия:
   *   `useEffect(() => { if (ready) fetchData(); }, [fetchData, ready]);`
   */
  ready: boolean;
};

export function useBlockPeriod(
  options: UseBlockPeriodOptions,
): UseBlockPeriodResult {
  const {
    instanceId,
    configOverride,
    onConfigChange,
    defaultMode = 'global',
    defaultOverride,
  } = options;

  const page = usePagePeriod();
  const seed = configOverride ?? (defaultMode === 'override' ? defaultOverride : null);
  const local = usePersistedPeriodWithGlobal({
    instanceId,
    configMode: options.configMode,
    layoutManaged: 'configMode' in options,
    initial: seed ? { ...seed, mode: 'override' } : { mode: 'global' },
  });
  const { override, isOverride, setOverride: setLocal } = local;
  const { value: period, source } = useEffectivePeriod(instanceId, override);

  const setOverride = useCallback(
    (next: PeriodOverride | null) => {
      const parsed = parsePeriodValue(next, page.maxDays);
      if (next !== null && !parsed) return;
      setLocal(parsed);
      onConfigChange?.(parsed);
    },
    [setLocal, onConfigChange, page.maxDays],
  );
  const resetToGlobal = useCallback(() => setOverride(null), [setOverride]);
  const ready = page.ready && local.ready;

  return {
    period,
    source,
    override,
    setOverride,
    resetToGlobal,
    isOverride,
    ready,
  };
}
