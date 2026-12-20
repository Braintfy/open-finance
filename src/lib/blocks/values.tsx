// PURPOSE: Block Values Registry — реактивный store для значений блоков.
// Каждый блок может ПУБЛИКОВАТЬ свои output-значения (KPI value, list count, etc),
// а computed-блоки (sum/formula/AI) ПОДПИСЫВАЮТСЯ на них и реактивно пересчитываются.
//
// Архитектура:
// - BlockValuesProvider — context на уровне страницы
// - useBlockValuePublisher(blockId, fields) — блок-источник публикует свои значения
// - useBlockValue(ref) — блок-потребитель читает значение по ссылке
// - useBlockDependencyResult(deps) — computed-блок получает агрегированный результат
'use client';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { BlockDependencies, BlockRef } from './types';
import type { SourcePage } from '@/components/blocks/settings/types';
import { dependencyValues, sourcePage } from './computed-values';

/** Опубликованные значения одного блока. Ключ — field name, значение — number/string/null */
export type BlockOutput = Record<string, number | string | null>;

type Store = {
  /** blockId → output fields */
  values: Map<string, BlockOutput>;
  /** Версия для триггера ре-рендера подписчиков (увеличивается на любое изменение) */
  version: number;
};

type StoreApi = {
  get: () => Store;
  publish: (blockId: string, output: BlockOutput) => void;
  unpublish: (blockId: string) => void;
  subscribe: (listener: () => void) => () => void;
};

export const BlockValuesContext = createContext<StoreApi | null>(null);

/**
 * Провайдер реактивного store для значений блоков на странице.
 * Оборачивайте корень страницы (внутри BlockGrid).
 */
export function BlockValuesProvider({ children }: { children: ReactNode }) {
  const storeRef = useRef<Store>({ values: new Map(), version: 0 });
  const listenersRef = useRef<Set<() => void>>(new Set());
  // Cycle guard: prevents a block from publishing twice in the same synchronous call stack.
  // Primary protection is shallowEqual (unchanged value → no notification); this is secondary.
  const inFlightRef = useRef<Set<string>>(new Set());

  const api = useMemo<StoreApi>(
    () => ({
      get: () => storeRef.current,
      publish: (blockId, output) => {
        // Secondary cycle guard — same block can't publish twice in one sync propagation
        if (inFlightRef.current.has(blockId)) return;
        const prev = storeRef.current.values.get(blockId);
        // Primary protection: skip if values unchanged (shallow compare)
        if (prev && shallowEqual(prev, output)) return;
        inFlightRef.current.add(blockId);
        storeRef.current.values.set(blockId, output);
        storeRef.current.version += 1;
        listenersRef.current.forEach((l) => l());
        // Clear guard after current call stack settles (microtask)
        queueMicrotask(() => inFlightRef.current.delete(blockId));
      },
      unpublish: (blockId) => {
        if (!storeRef.current.values.has(blockId)) return;
        storeRef.current.values.delete(blockId);
        storeRef.current.version += 1;
        listenersRef.current.forEach((l) => l());
      },
      subscribe: (listener) => {
        listenersRef.current.add(listener);
        return () => {
          listenersRef.current.delete(listener);
        };
      },
    }),
    []
  );

  return <BlockValuesContext.Provider value={api}>{children}</BlockValuesContext.Provider>;
}

function shallowEqual(a: BlockOutput, b: BlockOutput): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (a[k] !== b[k]) return false;
  }
  return true;
}

/**
 * Хук для блока-источника: публикует свои output-значения в store.
 * При размонтировании автоматически удаляет публикацию.
 *
 * Использование:
 * ```tsx
 * useBlockValuePublisher(instance.id, { value: summary.incomeTotal });
 * ```
 */
export function useBlockValuePublisher(blockId: string, output: BlockOutput): void {
  const api = useContext(BlockValuesContext);
  // Стабильная сериализация для сравнения зависимостей
  const outputKey = JSON.stringify(output);
  useEffect(() => {
    if (!api) return; // нет провайдера — silent noop (для блоков вне страницы)
    api.publish(blockId, output);
    return () => {
      api.unpublish(blockId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, blockId, outputKey]);
}

/**
 * Хук для подписки на одно значение по BlockRef.
 * Возвращает текущее значение или null если источник не публикует.
 */
export function useBlockValue(ref: BlockRef): number | string | null {
  const api = useContext(BlockValuesContext);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!api) return;
    return api.subscribe(() => setTick((t) => t + 1));
  }, [api]);

  // FIX: tick — это явный re-render trigger, а не просто счётчик.
  // Без этого useMemo не пересчитывается на изменения store.
  void tick;
  if (!api) return null;
  const output = api.get().values.get(ref.blockId);
  if (!output) return null;
  const field = ref.field ?? 'value';
  return output[field] ?? null;
}

/**
 * Хук: вернуть весь опубликованный output блока по его id (реактивно).
 * Используется мини-превью в режиме «Карта» для чтения ключевой метрики.
 */
export function useBlockOutput(blockId: string): BlockOutput | undefined {
  const api = useContext(BlockValuesContext);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!api) return;
    return api.subscribe(() => setTick((t) => t + 1));
  }, [api]);

  void tick;
  if (!api) return undefined;
  return api.get().values.get(blockId);
}

/**
 * Хук для computed-блока: возвращает агрегированный результат на основе всех зависимостей.
 * Реактивно пересчитывается при изменении любого источника.
 */
export function useBlockDependencyResult(
  deps: BlockDependencies | undefined, current: string | null, pages: SourcePage[],
) {
  const api = useContext(BlockValuesContext);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!api) return;
    return api.subscribe(() => setTick((t) => t + 1));
  }, [api]);

  return useMemo(() => {
    void tick;
    return dependencyValues(deps, (ref) => {
      const name = ref.field ?? 'value';
      const page = sourcePage(ref.pageKey, current);
      if (page) {
        // A remote block can share its ID with a local one. Never fall back to the latter.
        const blocks = pages.find((p) => p.pageKey === page)?.blocks.filter((b) => b.blockId === ref.blockId);
        const field = blocks?.length === 1 ? blocks[0].fields.find((f) => f.name === name) : undefined;
        return field && { value: field.value, money: field.format ? field.format === 'money' : undefined };
      }
      const output = api?.get().values.get(ref.blockId);
      if (!output || !Object.hasOwn(output, name)) return;
      return {
        value: output[name],
        money: typeof output.__money === 'string' ? parseMoneyString(output.__money).has(name) : undefined,
      };
    });
  }, [api, deps, current, pages, tick]);
}

/**
 * Парсит строку `__labels` формата `"key=Label,key2=Label2"` в map.
 * Convention для блоков, публикующих много полей с техническими именами
 * (totalProfitMonth, avgMargin, …) — чтобы picker показывал человеческие
 * названия вместо ключей.
 */
function parseLabelsString(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string' || raw.length === 0) return {};
  const result: Record<string, string> = {};
  for (const pair of raw.split(',')) {
    const [k, ...rest] = pair.split('=');
    if (!k || rest.length === 0) continue;
    const key = k.trim();
    const value = rest.join('=').trim();
    if (key && value) result[key] = value;
  }
  return result;
}

/**
 * Хук для UI: получить список всех опубликованных блоков
 * (для BlockReferencePicker — подсказывает доступные источники).
 *
 * `labels` — map fieldName → человекочитаемый label, собранный из
 * `__labels` convention блока-источника. Picker должен использовать его
 * через `labels[field] ?? defaultLabel(field)`.
 */
export function useAvailableBlockSources(): Array<{
  blockId: string;
  fields: string[];
  labels: Record<string, string>;
  moneyFields: Set<string>;
  /** Период источника, если опубликован через __periodKey (напр. «30d», «7d», «custom:…»). */
  periodKey: string | null;
}> {
  const api = useContext(BlockValuesContext);
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!api) return;
    return api.subscribe(() => setTick((t) => t + 1));
  }, [api]);

  if (!api) return [];
  return Array.from(api.get().values.entries()).map(([blockId, output]) => ({
    blockId,
    fields: Object.keys(output).filter((field) => !field.startsWith('__')),
    labels: parseLabelsString(output.__labels),
    moneyFields: parseMoneyString(output.__money),
    periodKey: typeof output.__periodKey === 'string' && output.__periodKey ? output.__periodKey : null,
  }));
}

function parseMoneyString(raw: unknown): Set<string> {
  if (typeof raw !== 'string' || raw.length === 0) return new Set();
  return new Set(raw.split(',').map((s) => s.trim()).filter(Boolean));
}

/**
 * Сериализует числовую серию в CSV для публикации в `__spark` (мини-спарклайн
 * на «Карте»). Downsample до maxPoints точек, округление (форма важнее точности).
 */
export function serializeSpark(values: number[], maxPoints = 40): string {
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length === 0) return '';
  if (clean.length <= maxPoints) return clean.map((v) => Math.round(v)).join(',');
  const step = clean.length / maxPoints;
  const out: number[] = [];
  for (let i = 0; i < maxPoints; i += 1) {
    out.push(clean[Math.min(clean.length - 1, Math.floor(i * step))]);
  }
  return out.map((v) => Math.round(v)).join(',');
}

/**
 * Форматирует ключ периода для публикации в __periodKey.
 * Convention: блоки с периодом публикуют __periodKey чтобы модалка связей
 * показывала тег периода рядом с источником (например «30d», «7d», «custom:…»).
 *
 * Использование в блоке:
 * ```tsx
 * useBlockValuePublisher(instance.id, { value: ..., __periodKey: formatPeriodKey(period) });
 * ```
 */
export function formatPeriodKey(period: {
  preset?: string | null;
  customFrom?: string | null;
  customTo?: string | null;
}): string {
  if (period.preset && period.preset !== 'custom') return period.preset;
  const from = period.customFrom ?? '';
  const to = period.customTo ?? '';
  return `custom:${from}:${to}`;
}
