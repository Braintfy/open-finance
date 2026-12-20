// PURPOSE: Resolve dated prices and physical kit parts. Missing, explicit zero and ledger pricing are distinct.
export type Part = { itemId: string; qty: number };
export type Recipe = { day: string; parts: Part[] };
export type DatedPrice = { day: string; kopecks: number | null };
export type PricePoint = DatedPrice & { basis: 'gross' | 'net' | 'mixed'; estimated?: boolean };
export const PRICE_LIMIT = 2_000_000_000;
export const MAX_PARTS = 40;
export const MAX_UNITS = 10_000;

// The price editor freezes the original catalog while edits are pending. Newly created
// products arrive separately, before the parent list has finished refreshing.
export function editorItems<T extends { id: string }>(snapshot: T[], created: T[], target?: T) {
  const items = new Map(snapshot.map((p) => [p.id, p]));
  if (target) items.set(target.id, target);
  for (const item of created) items.set(item.id, item);
  return items;
}

export function activeVersion<T extends { day: string }>(versions: readonly T[], day: string): T | undefined {
  let best: T | undefined;
  for (const v of versions) if (v.day <= day && (!best || v.day > best.day)) best = v;
  return best;
}

export function nextVersionDay(versions: readonly { day: string }[], day: string) {
  let next: string | null = null;
  for (const v of versions) if (v.day > day && (!next || v.day < next)) next = v.day;
  return next;
}

// Price-only edits must follow the composition on the target date. Never copy today's kit by accident.
export function missingAfterDateChange(
  versions: readonly Recipe[], day: string, fallback: Part, changedItems: string[], recipeEdited: boolean,
) {
  if (recipeEdited) return [];
  const active = new Set(effectiveParts(versions, day, fallback).map((p) => p.itemId));
  return changedItems.filter(id => !active.has(id));
}

export function datedCost(versions: readonly DatedPrice[], day: string) {
  return activeVersion(versions, day)?.kopecks;
}

export function effectiveParts(versions: readonly Recipe[], day: string, fallback: Part): Part[] {
  return activeVersion(versions, day)?.parts ?? [fallback];
}

export function validParts(parts: readonly Part[]) {
  return parts.length > 0 && parts.length <= MAX_PARTS &&
    new Set(parts.map((p) => p.itemId)).size === parts.length &&
    parts.every((p) => p.itemId && Number.isSafeInteger(p.qty) && p.qty >= 1 && p.qty <= MAX_UNITS);
}

export function kitPrice(parts: readonly Part[], costs: ReadonlyMap<string, number | null>) {
  if (!validParts(parts)) return null;
  let total = 0;
  for (const { itemId, qty } of parts) {
    const cost = costs.get(itemId);
    if (cost == null || !Number.isSafeInteger(cost) || cost < 0) return null;
    total += cost * qty;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

export function kitAvailable(parts: readonly Part[], onHand: ReadonlyMap<string, number>) {
  if (!validParts(parts)) return 0;
  return Math.max(0, Math.min(...parts.map((p) => Math.floor((onHand.get(p.itemId) ?? 0) / p.qty))));
}

export function sameParts(left: readonly Part[], right: readonly Part[]) {
  const byId = new Map(right.map((p) => [p.itemId, p.qty]));
  return left.length === right.length && left.every((p) => byId.get(p.itemId) === p.qty);
}
