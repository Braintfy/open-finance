// PURPOSE: Share the single-shop default without silently replacing a saved selection.
// Callers supply only tenant-scoped Ozon analytics shops (never transfer-only credentials).
export function selectOzonShop<T extends { id: string; status: string }>(
  shops: readonly T[],
  selected: string | null | undefined,
): T | null {
  if (selected != null) return shops.find(shop => shop.id === selected) ?? null;
  const active = shops.filter(shop => shop.status === 'active');
  return active.length === 1 ? active[0] : null;
}
