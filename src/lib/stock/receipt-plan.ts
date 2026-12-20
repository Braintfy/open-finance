// PURPOSE: Parse only the data needed to match physical Ozon returns. Never retain the raw response.
import { addDays, isIsoDate } from '@/lib/metrics/period';
import { moscowDateString } from '@/lib/marketplaces/ozon/sync/perf-period';
import { z } from 'zod';

const positive = z.union([z.number().int().positive().safe(), z.string().regex(/^[1-9]\d{0,15}$/)])
  .transform(Number).refine(Number.isSafeInteger);
const pageSchema = z.object({
  has_next: z.boolean(),
  returns: z.array(z.object({ id: positive, schema: z.string().min(1) }).passthrough()).max(500),
});
const timestamp = z.string().datetime({ offset: true }).transform((s) => new Date(s)).refine((v) => Number.isFinite(v.getTime()));
const rowSchema = z.object({
  posting_number: z.string().trim().min(1).max(100),
  type: z.string().trim().min(1).max(64),
  visual: z.object({
    status: z.object({ sys_name: z.string().trim().min(1).max(96) }),
    change_moment: timestamp,
  }),
  product: z.object({ sku: positive, quantity: positive.refine((n) => n <= 100_000) }),
});

export type OzonReceipt = {
  returnId: string; posting: string; sku: string; qty: number;
  type: string; status: string; changedAt: Date;
};
export type ReceiptRange = { from: string; through: string };
type ReceiptQuery = {
  filter: { visual_status_change_moment: { time_from: string; time_to: string } };
  limit: number; last_id: number;
};

export function receiptWindows(range: ReceiptRange) {
  if (!isIsoDate(range.from) || !isIsoDate(range.through) || range.from > range.through ||
      range.through > addDays(range.from, 399)) throw new Error('Invalid receipt date range');
  const windows: ReceiptRange[] = [];
  for (let from = range.from; from <= range.through; from = addDays(from, 28)) {
    const end = addDays(from, 27);
    windows.push({ from, through: end < range.through ? end : range.through });
  }
  return windows;
}

export async function fetchOzonReceipts(range: ReceiptRange, request: (body: ReceiptQuery) => Promise<unknown>) {
  const rows = new Map<string, OzonReceipt>();
  let calls = 0;
  for (const { from, through } of receiptWindows(range)) {
    const filter = { visual_status_change_moment: {
      time_from: new Date(from + 'T00:00:00+03:00').toISOString(),
      time_to: new Date(through + 'T23:59:59.999+03:00').toISOString(),
    } };
    const visited = new Set<number>();
    let cursor = 0;
    for (;;) {
      if (++calls > 100 || visited.has(cursor)) throw new Error('Ozon receipt cursor did not converge');
      visited.add(cursor);
      const parsed = pageSchema.safeParse(await request({ filter, limit: 500, last_id: cursor }));
      if (!parsed.success) throw new Error('Invalid Ozon return page');
      const page = parsed.data;
      for (const raw of page.returns) {
        const scheme = raw.schema.toLowerCase();
        if (scheme === 'fbo' || scheme === 'rfbs') continue;
        if (scheme !== 'fbs') throw new Error('Unknown Ozon return schema');
        const row = rowSchema.safeParse(raw);
        if (!row.success) throw new Error('Invalid Ozon return position');
        const r = row.data;
        const changedAt = r.visual.change_moment;
        const day = moscowDateString(changedAt);
        if (day < from || day > through) throw new Error('Ozon return outside requested interval');
        const value: OzonReceipt = {
          returnId: String(raw.id), posting: r.posting_number, sku: String(r.product.sku),
          qty: r.product.quantity, type: r.type, status: r.visual.status.sys_name, changedAt,
        };
        const prior = rows.get(value.returnId);
        if (prior && (prior.sku !== value.sku || prior.posting !== value.posting || prior.qty !== value.qty || prior.type !== value.type ||
            (prior.changedAt.getTime() === changedAt.getTime() && prior.status !== value.status))) {
          throw new Error('Conflicting Ozon return positions');
        }
        if (!prior || prior.changedAt < changedAt) rows.set(value.returnId, value);
      }
      if (!page.has_next) break;
      const last = page.returns.at(-1);
      if (!last) throw new Error('Empty Ozon page before last cursor');
      cursor = last.id;
    }
  }
  return [...rows.values()];
}
