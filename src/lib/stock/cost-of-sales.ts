// PURPOSE: Price buyer movements at the original sale. Keep revenue, financial returns and stock receipts separate.
import { sql } from 'drizzle-orm';
import { parseAmountKopecks, parseIntId } from '@/lib/marketplaces/ozon/accruals-map';
import { isDeliveryOnly, productKey, saleDirection } from '@/lib/metrics/ozon-sales';
import { relatedOzonSales, type getOzonSales } from '@/lib/metrics/ozon-sales-query';
import { linkParts, loadCostCatalog, priceForParts, type CatalogReader } from './cost-catalog';
import { mulDivRound } from './costing';
import { groupSales, type SaleGroup, type StockSaleLine } from './ozon-plan';

type Source = Awaited<ReturnType<typeof getOzonSales>>;
type BookedSale = {
  account: string; sku: string; posting: string; day: string; qty: number; amount: string | null;
  restored: number; disputed: boolean; mixed: boolean; basis: string; estimated: boolean; components: (string | null)[];
};
type ProductCost = {
  sold: number; refunds: number; net: number | null; missing: boolean; estimated: boolean;
  missingGross: number; missingQty: number; unresolvedReturns: number; mixed: boolean;
  unlinked: boolean; basis: string | null;
  firstSaleDay: string | null; gapDays: Set<string>; conflict: boolean;
};
const emptyCost = (): ProductCost => ({
  sold: 0, refunds: 0, net: null, missing: false, estimated: false, missingGross: 0,
  missingQty: 0, unresolvedReturns: 0, mixed: false, unlinked: false, basis: null,
  firstSaleDay: null, gapDays: new Set<string>(), conflict: false,
});
const keyOf = (line: Pick<StockSaleLine, 'account' | 'posting' | 'sku'>) => JSON.stringify([line.account, line.posting, line.sku]);
const postingKey = (line: Pick<StockSaleLine, 'account' | 'posting'>) => JSON.stringify([line.account, line.posting]);
const direction = (line: StockSaleLine) => {
  const price = parseAmountKopecks(line.amount);
  return price == null || line.currency !== 'RUB' ? null : saleDirection(line, price);
};

async function bookedSales(tenantId: string, tx: CatalogReader, lines: StockSaleLine[]) {
  const postings = new Map<string, { account: string; posting: string }>();
  const history = new Map<string, { account: string; posting: string }>();
  for (const line of lines) {
    if (!line.posting || isDeliveryOnly(line)) continue;
    const pair = { account: line.account, posting: line.posting };
    const key = postingKey(pair);
    // A new Seller revision can replace the SKU or reclassify a previously posted FBS sale as FBO.
    postings.set(key, pair);
    if (direction(line) !== 'sale') history.set(key, pair);
  }
  const ledger = !postings.size ? [] : await tx.execute<BookedSale>(sql`
      WITH matches AS (
        SELECT p.* FROM stock_ozon_postings p
        JOIN jsonb_to_recordset(${JSON.stringify([...postings.values()])}::jsonb) AS k(account uuid, posting text)
          ON p.account_id=k.account AND p.posting=k.posting
        WHERE p.tenant_id=${tenantId}
      ), returns AS (
        SELECT p.account_id,p.posting,p.sku,sum(p.qty)::int AS restored,
          bool_or(r.id IS NULL OR d.id IS NULL OR k.id IS NULL OR p.qty<=0) AS disputed
        FROM matches p
        LEFT JOIN stock_ozon_receipts r ON r.tenant_id=p.tenant_id AND r.account_id=p.account_id
          AND r.return_id=p.return_id AND r.posting=p.posting AND r.sku=p.sku AND r.qty=p.qty
          AND r.status='ReceivedBySeller' AND r.type IN ('ClientReturn','FullReturn','PartialReturn')
          AND (r.changed_at AT TIME ZONE 'Europe/Moscow')::date=p.day
        LEFT JOIN stock_ozon_checks k ON k.tenant_id=p.tenant_id AND k.account_id=p.account_id
          AND k.receipts_through>=p.day
        LEFT JOIN stock_docs d ON d.tenant_id=p.tenant_id AND d.id=p.doc_id AND d.kind='return_in'
          AND d.doc_date=p.day AND d.status='posted' AND d.source='ozon-auto'
        WHERE p.tenant_id=${tenantId} AND p.return_id<>'' GROUP BY 1,2,3
      )
      SELECT p.account_id AS account,p.sku,p.posting,p.day::text AS day,p.qty,d.total_kopecks::text AS amount,
        coalesce(r.restored,0) AS restored,coalesce(r.disputed,false) AS disputed,
        bool_or(m.basis_at_move IS NULL OR m.basis_at_move='mixed') OR count(DISTINCT m.basis_at_move)>1 AS mixed,
        min(m.basis_at_move) AS basis, bool_or(m.estimated_at_move IS NOT FALSE) AS estimated,
        jsonb_agg(CASE WHEN m.qty_delta<0 AND m.value_delta_kopecks<=0 THEN
          (-m.value_delta_kopecks)::text END ORDER BY m.seq) AS components
      FROM matches p
      LEFT JOIN stock_docs d ON d.tenant_id=p.tenant_id AND d.id=p.doc_id AND d.status='posted'
        AND d.source='ozon-auto' AND d.kind='sale' AND d.doc_date=p.day
      LEFT JOIN stock_moves m ON m.tenant_id=d.tenant_id AND m.doc_id=d.id AND m.kind='sale' AND m.doc_date=p.day
      LEFT JOIN returns r ON r.account_id=p.account_id AND r.posting=p.posting AND r.sku=p.sku
      WHERE p.tenant_id=${tenantId} AND p.return_id='' GROUP BY 1,2,3,4,5,6,7,8
    `);
  const posted = new Map(ledger.map((r) => [keyOf(r), r]));
  // Check full postings in one batch. A missing booked SKU can be on an earlier day of the
  // same posting, and a later signed reversal can change the quantity even on a sale-only view.
  for (const row of ledger) history.set(postingKey(row), { account: row.account, posting: row.posting });
  const anchor = await relatedOzonSales(tenantId, tx, [...history.values()]);
  const byAccount = new Map<string, StockSaleLine[]>();
  const originals = new Map<string, SaleGroup>();
  const earlier = new Map<string, number>();
  const splitReversals = new Set<string>();
  const start = lines.reduce((day, l) => l.day < day ? l.day : day, '9999-12-31');
  for (const line of anchor) {
    if (isDeliveryOnly(line)) continue;
    const batch = byAccount.get(line.account) ?? [];
    batch.push(line);
    byAccount.set(line.account, batch);
    const key = keyOf(line);
    const dir = direction(line);
    if (dir === 'return' && line.day < start) {
      earlier.set(key, (earlier.get(key) ?? 0) + (parseIntId(line.quantity, 1) ?? 0));
    }
    const actual = posted.get(key);
    if (actual && dir === 'reversal' && actual.day !== line.day) splitReversals.add(key);
  }
  for (const [account, batch] of byAccount) {
    for (const sale of groupSales(batch).byPosting.values()) {
      originals.set(keyOf({ account, posting: sale.posting, sku: sale.sku }), sale);
    }
  }
  const changedPostings = new Set<string>();
  for (const [key, actual] of posted) {
    const original = originals.get(key);
    if (!original || original.invalid || original.scheme !== 'fbs' || original.day !== actual.day ||
        actual.qty <= 0 || original.qty - original.reversed !== actual.qty) {
      changedPostings.add(postingKey(actual));
    }
  }
  return { posted, originals, earlier, changedPostings, splitReversals };
}

function bookedAmount(actual: BookedSale, refund: { before: number; after: number } | null) {
  const valid = (part: string | null) => part !== null && /^\d+$/.test(part) && Number.isSafeInteger(Number(part));
  if (actual.mixed || !valid(actual.amount) || !actual.components.length || !actual.components.every(valid)) return null;
  const components = actual.components.map(Number);
  const total = components.reduce((sum, part) => sum + part, 0);
  if (total !== Number(actual.amount)) return null;
  if (!refund) return total;
  if (refund.after > actual.qty) return null;
  // Replay rounds a partial physical return per original component. Rounding the kit
  // total instead can shift a kopeck between periods and disagree with the books.
  return components.reduce((sum, part) => sum +
    (mulDivRound(part, refund.after, actual.qty) - mulDivRound(part, refund.before, actual.qty)), 0);
}

export async function getCostOfSales(tenantId: string, source: Source, tx: CatalogReader) {
  const [catalog, { posted, originals, earlier, changedPostings, splitReversals }] = await Promise.all([
    loadCostCatalog(tenantId, tx, true), bookedSales(tenantId, tx, source.lines),
  ]);
  const byProduct = new Map<string, ProductCost>();
  const accounted = new Set<string>();
  const currentUnits = new Map<string, number>();
  for (const l of source.lines) {
    if (!l.posting || isDeliveryOnly(l)) continue;
    const id = keyOf(l);
    if (!posted.has(id)) continue;
    const dir = direction(l);
    if (dir !== 'sale' && dir !== 'reversal') continue;
    const qty = parseIntId(l.quantity, 1) ?? 0;
    currentUnits.set(id, (currentUnits.get(id) ?? 0) + (dir === 'sale' ? qty : -qty));
  }
  const bases = new Set<string>();
  let mixed = false;
  const sorted = [...source.lines].sort((a, b) => a.day.localeCompare(b.day) || a.seq - b.seq);
  for (const line of sorted) {
    if (!line.sku || isDeliveryOnly(line)) continue;
    const amount = parseAmountKopecks(line.amount);
    const qty = parseIntId(line.quantity, 1);
    const dir = direction(line);
    const key = productKey(line.account, line.sku);
    const row = byProduct.get(key) ?? emptyCost();
    byProduct.set(key, row);
    if (!dir || !qty || amount == null) { row.missing = true; row.conflict = true; continue; }
    const id = keyOf(line);
    const actual = posted.get(id);
    const original = originals.get(id);
    const link = catalog.bySku.get(key);
    const saleDay = actual?.day || (dir === 'sale' ? line.day : original?.day);
    if (saleDay && (!row.firstSaleDay || row.firstSaleDay > saleDay)) row.firstSaleDay = saleDay;
    const previous = earlier.get(id) ?? 0;
    const after = previous + qty;
    if (dir === 'return') earlier.set(id, after);
    const insufficient = original?.invalid || (dir !== 'sale' && !original) ||
      changedPostings.has(postingKey(line)) || (dir !== 'return' && splitReversals.has(id)) ||
      (dir === 'return' && after > (original ? original.qty - original.reversed : 0)) ||
      (actual && (line.scheme?.toLowerCase() !== 'fbs' ||
        (dir !== 'return' && (line.day !== actual.day || currentUnits.get(id) !== actual.qty))));
    let cost: number | null = null;
    let basis: string | undefined;
    if (actual && !insufficient) {
      // The booking covers only units that left stock. Price same-day net sales once.
      // A different-day reversal cannot be split out, but a genuine refund of the
      // remaining booked units still has an exact component cost.
      cost = bookedAmount(actual, dir === 'return' ? { before: previous, after } : null);
      if (cost !== null && dir !== 'return') {
        if (dir === 'reversal' || accounted.has(id)) cost = 0;
        else accounted.add(id);
      }
      if (actual.estimated) row.estimated = true;
      basis = actual.basis;
    } else if (saleDay && !insufficient && !actual) {
      const parts = linkParts(link, saleDay);
      row.unlinked ||= !parts.length;
      const price = priceForParts(catalog, parts, saleDay);
      if (price.kopecks !== null) cost = price.kopecks * qty;
      else if (parts.length) row.gapDays.add(saleDay);
      row.estimated ||= price.estimated;
      row.mixed ||= price.mixed;
      basis = price.basis;
    }
    if (dir === 'return' && (actual || line.scheme?.toLowerCase() === 'fbs')) {
      // A financial refund has no receipt ID. Ambiguous receipt totals cannot clear
      // an arbitrary earlier refund and make a disputed warehouse entry look final.
      const restored = actual && !insufficient && !actual.disputed && original && actual.restored <= original.refunds
        ? actual.restored : 0;
      row.unresolvedReturns += Math.min(qty, Math.max(0, after - restored));
    }
    if (actual?.mixed) row.mixed = true;
    if (basis && cost != null) {
      bases.add(basis);
      if (row.basis && row.basis !== basis) row.mixed = true;
      row.basis = basis;
    }
    if (cost === null || !Number.isSafeInteger(cost)) {
      row.missing = true;
      if (actual || insufficient || !saleDay) row.conflict = true;
      if (dir !== 'return') {
        row.missingGross += amount;
        row.missingQty += dir === 'sale' ? qty : -qty;
      }
    } else if (dir === 'return') row.refunds += cost;
    else row.sold += dir === 'sale' ? cost : -cost;
  }
  let total = 0, missing = 0, estimated = 0, unresolvedReturns = 0;
  for (const r of byProduct.values()) {
    mixed ||= r.mixed;
    if (r.missing || r.mixed || !Number.isSafeInteger(r.sold - r.refunds)) missing++;
    else {
      r.net = r.sold - r.refunds;
      total += r.net;
      if (r.estimated) estimated++;
    }
    unresolvedReturns += r.unresolvedReturns;
  }
  mixed ||= bases.size > 1;
  const complete = source.coverage.days === source.coverage.requested && !source.coverage.rejected && !missing && !mixed && Number.isSafeInteger(total);
  return { byProduct, catalog, summary: {
    netKopecks: complete ? total : null, missing, estimated, mixed, unresolvedReturns, products: byProduct.size,
    basis: !mixed && bases.size === 1 ? [...bases][0] : null,
  } };
}
