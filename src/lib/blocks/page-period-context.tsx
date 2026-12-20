// PURPOSE: Page-level period context — единый источник «текущего периода» для
// всех блоков страницы. Конкретный блок может либо слушать глобальный период
// (`null` override), либо переопределить его per-block через `useBlockPeriod`.
//
// Контракт:
//   • `PagePeriodProvider` оборачивает страницу (например `/cashflow`), хранит
//     `{value, setValue}` для period + опциональный default preset.
//   • `usePagePeriod()` — для page-level UI (sticky header сверху страницы).
//     Возвращает `{value, setValue, ...registry}`. Если провайдера нет —
//     fallback на MTD + no-op методы.
//   • `useEffectivePeriod(instanceId, blockOverride?)` — слив page-level и
//     per-block override:
//       - если `blockOverride` указан и !== null → используем его,
//       - иначе → page-level value.
//     Возвращает `{value, source: 'global' | 'override'}`, чтобы UI мог
//     показать lock-иконку для overridden блоков.
//   • Registry (v0.22.5): блоки автоматически регистрируются через
//     `useBlockPeriod` и могут быть массово сброшены к global через
//     `resetAllOverrides()`. Header показывает счётчик overridden блоков.
//   • Настройки периода изолированы по организации, кабинету и странице.

'use client';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  pagePeriodKey,
  parsePeriodValue,
  periodScope,
  readStoredPeriod,
  type DashboardPeriod,
} from './analytics-period';
import type { PeriodPreset } from './period-resolver';

export type PagePeriodValue = DashboardPeriod;

const DEFAULT_VALUE: PagePeriodValue = {
  preset: 'mtd',
  customFrom: null,
  customTo: null,
};

/**
 * Registry entry для блока, использующего `useBlockPeriod`. `isOverride`
 * нужен provider'у для счётчика overridden-блоков (`countOverridden`).
 * `reset` — callback от блока: при вызове блок должен переключиться на global.
 */
type BlockRegistryEntry = {
  isOverride: boolean;
  reset: () => void;
};

type PagePeriodCtx = {
  pageKey: string | null;
  scope: string;
  maxDays?: number;
  ready: boolean;
  value: PagePeriodValue;
  setValue: (v: PagePeriodValue) => void;
  reset: () => void;
  /** Регистрация блока (idempotent: повторный вызов обновляет entry). */
  registerBlock: (instanceId: string, entry: BlockRegistryEntry) => void;
  unregisterBlock: (instanceId: string) => void;
  /** Количество overridden блоков на странице. Реактивно через subscriber. */
  countOverridden: () => number;
  /** Подписка на изменения registry (для header'а — счётчик / disabled state). */
  subscribeRegistry: (cb: () => void) => () => void;
  /** Сбросить все overrides → блоки переключаются на global. */
  resetAllOverrides: () => void;
};

export const PagePeriodContext = createContext<PagePeriodCtx | null>(null);

export function PagePeriodProvider({
  pageKey,
  tenantId,
  workspaceId,
  maxDays,
  defaultPreset = 'mtd',
  children,
}: {
  pageKey: string;
  tenantId?: string;
  workspaceId?: string;
  maxDays?: number;
  defaultPreset?: PeriodPreset;
  children: ReactNode;
}) {
  const scope = periodScope(pageKey, tenantId, workspaceId);
  const key = pagePeriodKey(scope);
  const fallback = useMemo(() => parsePeriodValue({ preset: defaultPreset }) ?? DEFAULT_VALUE, [defaultPreset]);
  const [selection, setSelection] = useState<{ key: string; value: PagePeriodValue } | null>(null);
  const ready = selection?.key === key;
  const value = ready ? selection.value : fallback;

  useEffect(() => {
    let stored: PagePeriodValue | null | undefined;
    try {
      const scopedOnly = (pageKey === 'marketplaces-ozon-dashboard' || pageKey === 'dashboard') && (tenantId || workspaceId);
      stored = readStoredPeriod(window.localStorage, key, scopedOnly ? key : `page:${pageKey}:period:v1`, maxDays);
    } catch {
      // Браузер может запретить даже чтение свойства localStorage.
    }
    setSelection({ key, value: stored ?? fallback });
  }, [key, pageKey, fallback, maxDays, tenantId, workspaceId]);

  const setValue = useCallback((next: PagePeriodValue) => {
    const parsed = parsePeriodValue(next, maxDays);
    if (!parsed) return;
    setSelection({ key, value: parsed });
    try {
      window.localStorage.setItem(key, JSON.stringify(parsed));
    } catch {
      // С закрытым хранилищем период остаётся доступен до перезагрузки.
    }
  }, [key, maxDays]);

  const reset = useCallback(() => setValue(fallback), [setValue, fallback]);

  // ── Block registry (v0.22.5) ──
  // Хранится в ref'е, чтобы избежать re-render всего поддерева при
  // регистрации/отрегистрации блоков. Subscriber'ы (header) вызывают
  // forceUpdate через `subscribeRegistry`.
  const registryRef = useRef<Map<string, BlockRegistryEntry>>(new Map());
  const subscribersRef = useRef<Set<() => void>>(new Set());

  const notifyRegistry = useCallback(() => {
    for (const cb of subscribersRef.current) cb();
  }, []);

  const registerBlock = useCallback(
    (instanceId: string, entry: BlockRegistryEntry) => {
      const prev = registryRef.current.get(instanceId);
      const changed =
        !prev || prev.isOverride !== entry.isOverride || prev.reset !== entry.reset;
      registryRef.current.set(instanceId, entry);
      if (changed) notifyRegistry();
    },
    [notifyRegistry],
  );

  const unregisterBlock = useCallback(
    (instanceId: string) => {
      if (registryRef.current.delete(instanceId)) notifyRegistry();
    },
    [notifyRegistry],
  );

  const countOverridden = useCallback(() => {
    let n = 0;
    for (const entry of registryRef.current.values()) {
      if (entry.isOverride) n += 1;
    }
    return n;
  }, []);

  const subscribeRegistry = useCallback((cb: () => void) => {
    subscribersRef.current.add(cb);
    return () => {
      subscribersRef.current.delete(cb);
    };
  }, []);

  const resetAllOverrides = useCallback(() => {
    // Snapshot — на случай если reset() удаляет entry из registry
    // и Map.values() стал бы invalid.
    const entries = Array.from(registryRef.current.values());
    for (const entry of entries) {
      if (entry.isOverride) {
        try {
          entry.reset();
        } catch {
          // ignore — индивидуальный блок мог уже unmount'нуться
        }
      }
    }
  }, []);

  const ctx = useMemo<PagePeriodCtx>(
    () => ({
      pageKey,
      scope,
      maxDays,
      ready,
      value,
      setValue,
      reset,
      registerBlock,
      unregisterBlock,
      countOverridden,
      subscribeRegistry,
      resetAllOverrides,
    }),
    [
      pageKey,
      scope,
      maxDays,
      ready,
      value,
      setValue,
      reset,
      registerBlock,
      unregisterBlock,
      countOverridden,
      subscribeRegistry,
      resetAllOverrides,
    ],
  );

  return <PagePeriodContext.Provider value={ctx}>{children}</PagePeriodContext.Provider>;
}

const NOOP = () => {};

export function usePagePeriod(): PagePeriodCtx {
  const ctx = useContext(PagePeriodContext);
  if (!ctx) {
    return {
      pageKey: null,
      scope: '',
      ready: true,
      value: DEFAULT_VALUE,
      setValue: NOOP,
      reset: NOOP,
      registerBlock: NOOP,
      unregisterBlock: NOOP,
      countOverridden: () => 0,
      subscribeRegistry: () => NOOP,
      resetAllOverrides: NOOP,
    };
  }
  return ctx;
}

/**
 * Effective period for a block.
 *
 * @param instanceId — id блока (для будущих логов / per-block overrides).
 * @param blockOverride — override от `usePersistedPeriodValue` (или null если
 *   блок слушает global).
 *
 * Если override === null → возвращаем page-level. Если override объект — он.
 * `source` показывает откуда взяли период: для UI (lock-иконка).
 */
export function useEffectivePeriod(
  instanceId: string,
  blockOverride: PagePeriodValue | null,
): { value: PagePeriodValue; source: 'global' | 'override' } {
  void instanceId; // зарезервировано для будущих логов
  const page = useContext(PagePeriodContext);

  if (blockOverride) {
    return { value: blockOverride, source: 'override' };
  }
  return {
    value: page?.value ?? DEFAULT_VALUE,
    source: 'global',
  };
}
