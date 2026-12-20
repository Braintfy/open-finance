// PURPOSE: Утилиты для linkable ячеек юнит-калькуляторов.
// Хранит связи `{ fieldKey: UnitCellBinding }` рядом с inputs.

import type { UnitCellBinding } from './types';

export type BindingMap = Record<string, UnitCellBinding | undefined>;

export function isBindingActive(binding?: UnitCellBinding): binding is UnitCellBinding & {
  ref: NonNullable<UnitCellBinding['ref']>;
} {
  return Boolean(binding && binding.mode === 'block_ref' && binding.ref?.blockId);
}

export function bindingScopedKey(binding: UnitCellBinding): string | null {
  if (!isBindingActive(binding)) return null;
  const ref = binding.ref!;
  const field = ref.field ?? 'value';
  const local = field === 'value' ? ref.blockId : `${ref.blockId}.${field}`;
  if (!ref.pageKey || ref.pageKey === 'current') return local;
  return `${ref.pageKey}:${ref.blockId}.${field}`;
}

/**
 * Извлечь итоговое числовое значение для биндинга.
 * Аргумент `liveValues` — это плоская мапа { 'blockId.field' | 'pageKey:blockId.field' -> value }.
 */
export function resolveBindingValue(
  binding: UnitCellBinding | undefined,
  liveValues: Record<string, number | string | null>,
): number | null {
  if (!binding) return null;
  if (binding.mode === 'manual') {
    return typeof binding.fallbackValue === 'number' ? binding.fallbackValue : null;
  }
  const key = bindingScopedKey(binding);
  if (!key || !binding.ref) return null;
  const v = liveValues[key];
  // An unavailable linked value is not a manual number. The saved fallback is for unlinking.
  if (v == null) return null;
  const { pageKey, blockId, field } = binding.ref;
  const id = pageKey && pageKey !== 'current' ? `${pageKey}:${blockId}` : blockId;
  const formats = liveValues[`${id}.__money`];
  const money = typeof formats === 'string' ? formats.split(',').includes(field ?? 'value') : binding.money;
  if (typeof v === 'number' && Number.isFinite(v)) {
    // money flag: при привязке к денежному источнику конвертируем копейки в рубли,
    // потому что калькуляторы работают с рублями.
    return money ? v / 100 : v;
  }
  if (typeof v === 'string') {
    const parsed = v.trim() ? Number(v.replace(/\s/g, '').replace(',', '.')) : NaN;
    if (Number.isFinite(parsed)) return money ? parsed / 100 : parsed;
  }
  return null;
}

export function hasRemoteBindings(bindings: Record<string, unknown>): boolean {
  return Object.values(bindings).some(raw => {
    const b = raw as UnitCellBinding | undefined;
    return isBindingActive(b) && !!b.ref.pageKey && b.ref.pageKey !== 'current';
  });
}

export function hasMissingBindings(bindings: Record<string, unknown>, liveValues: Record<string, number | string | null>): boolean {
  return Object.values(bindings).some(raw => {
    const b = raw as UnitCellBinding | undefined;
    return b?.mode === 'block_ref' && resolveBindingValue(b, liveValues) === null;
  });
}

/** True если биндинг активен и ссылка resolved к конкретному значению. */
export function bindingHasValue(
  binding: UnitCellBinding | undefined,
  liveValues: Record<string, number | string | null>,
): boolean {
  if (!isBindingActive(binding)) return false;
  const key = bindingScopedKey(binding);
  if (!key) return false;
  return liveValues[key] !== undefined && liveValues[key] !== null;
}
