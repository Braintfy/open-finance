// PURPOSE: Reserve whole FBS kits between sale and physical receipt without displacing booked movements.

type Movement = {
  itemId: string; docDate: string; qtyDelta: number; isOwn: boolean; kind: string;
};
type Entry = {
  ref: string; day: string; kind: 'sale' | 'return_in'; returnOfRef?: string;
  lines: readonly { itemId: string; qty: number }[];
};
type Point = { day: string; qty: number; index: number; releases?: Point[] };
type Timeline = {
  own: number; pool: number; start?: string; points: Point[]; next: number; end: number;
};

// Range add and minimum on [from,to). Offsets stay on the covered node so a partial
// query must add the offsets of its ancestors. No scan per day or per order.
class Balances {
  private readonly low: Float64Array;
  private readonly offset: Float64Array;
  private readonly size: number;

  constructor(values: Float64Array) {
    let size = 1;
    while (size < values.length) size *= 2;
    this.size = size;
    this.low = new Float64Array(2 * size);
    this.offset = new Float64Array(size);
    this.low.set(values, size);
    for (let i = size - 1; i; i--) this.low[i] = Math.min(this.low[i * 2], this.low[i * 2 + 1]);
  }

  add(from: number, to: number, delta: number, i = 1, left = 0, right = this.size): number {
    if (from <= left && right <= to) {
      if (i < this.size) this.offset[i] += delta;
      return this.low[i] += delta;
    }
    const mid = (left + right) >>> 1;
    const a = from < mid ? this.add(from, to, delta, i * 2, left, mid) : Infinity;
    const b = to > mid ? this.add(from, to, delta, i * 2 + 1, mid, right) : Infinity;
    this.low[i] = this.offset[i] + Math.min(this.low[i * 2], this.low[i * 2 + 1]);
    return this.offset[i] + Math.min(a, b);
  }
}

/**
 * History is sorted by (doc_date, seq), excluding both sides of voids. Entries
 * follow actual insertion order. Validate all receipt sources and proportions
 * first. A receipt for an already posted sale is unconditional. A receipt linked
 * to a new sale may only shorten that sale's reservation, never finance it.
 *
 * Each point represents the interval from the new movement up to the next one
 * for this item. Its minimum includes EVERY intervening posted movement, even
 * the earlier movements on the date of the next receipt. Adjacent events on the
 * same day retain a point each so a kit must still exist at the instant of sale.
 * H posted movements and L new component lines cost O(H + L log L), O(L) space.
 */
export function reserveStockSales(history: readonly Movement[], entries: readonly Entry[]) {
  const items = new Map<string, Timeline>();
  const sales = new Map<string, Map<string, Point>>();
  const receipts: { item: Timeline; point: Point }[] = [];
  for (const e of entries) {
    if (e.kind === 'sale') sales.set(e.ref, new Map());
    for (const { itemId, qty } of e.lines) {
      let item = items.get(itemId);
      if (!item) {
        item = { own: 0, pool: 0, points: [], next: 0, end: 0 };
        items.set(itemId, item);
      }
      const point: Point = { day: e.day, qty, index: 0 };
      item.points.push(point);
      if (e.kind === 'sale') sales.get(e.ref)!.set(itemId, point);
      else if (e.returnOfRef) {
        const origin = sales.get(e.returnOfRef)?.get(itemId);
        if (!origin) throw new Error('Missing validated sale component');
        (origin.releases ??= []).push(point);
      } else receipts.push({ item, point });
    }
  }

  // Flatten per-item points into disjoint ranges in one tree. A new movement
  // always follows the already booked movements of its day.
  let length = 0;
  for (const item of items.values()) {
    for (const point of item.points) point.index = length++;
    item.end = length;
  }
  const base = new Float64Array(length);
  function advance(item: Timeline, before?: string) {
    while (item.next < item.points.length) {
      const point = item.points[item.next];
      if (before && point.day >= before) break;
      base[point.index] = Math.min(item.own, item.pool);
      item.next++;
    }
  }
  for (const row of history) {
    const item = items.get(row.itemId);
    if (!item) continue;
    advance(item, row.docDate);
    if (row.isOwn) {
      item.own += row.qtyDelta;
      if (!item.start && row.qtyDelta > 0 && (row.kind === 'opening' || row.kind === 'purchase')) {
        item.start = row.docDate;
      }
    }
    item.pool += row.qtyDelta;
    if (item.next) {
      const index = item.points[item.next - 1].index;
      base[index] = Math.min(base[index], item.own, item.pool);
    }
  }
  for (const item of items.values()) advance(item);
  const balances = new Balances(base);
  for (const { point, item } of receipts) balances.add(point.index, item.end, point.qty);

  const accepted = new Set<string>();
  for (const [ref, lines] of sales) {
    const changes: { from: number; to: number; qty: number }[] = [];
    const hold = (from: number, to: number, qty: number) => {
      changes.push({ from, to, qty });
      return balances.add(from, to, -qty) >= 0;
    };
    let fits = true;
    for (const [itemId, point] of lines) {
      const item = items.get(itemId)!;
      if (!item.start || point.day < item.start) { fits = false; break; }
      let from = point.index, qty = point.qty;
      for (const release of point.releases ?? []) {
        if (!hold(from, release.index, qty)) { fits = false; break; }
        qty -= release.qty;
        from = release.index;
      }
      if (!fits || (qty > 0 && !hold(from, item.end, qty))) { fits = false; break; }
    }
    if (fits) accepted.add(ref);
    else for (const { from, to, qty } of changes) balances.add(from, to, qty);
  }
  return accepted;
}
