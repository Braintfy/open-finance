// PURPOSE: Distinguish absent plan prices from an explicit free item across all calculators.

export function planFieldEmpty(inputs: Record<string, unknown>, field: string): boolean {
  if (field !== 'cost' && field !== 'price' && field !== 'sellerPrice') return false;
  const raw = inputs[field];
  if ((typeof raw !== 'number' && typeof raw !== 'string') || !String(raw).trim()) return true;
  const n = Number(raw);
  return !Number.isFinite(n) || n < 0 || (field !== 'cost' && n === 0);
}

export function missingPlanPrices(inputs: Record<string, unknown>, bindings: Record<string, unknown>, price: 'price' | 'sellerPrice' = 'price') {
  return ([price, 'cost'] as const).some((field) =>
    (bindings[field] as { mode?: string } | undefined)?.mode !== 'block_ref' && planFieldEmpty(inputs, field));
}
