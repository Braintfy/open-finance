// PURPOSE: Внутренняя проводка подтверждённых отгрузок и физических возвратов Ozon FBS.
// Вызывает только серверный синхронизатор внутри одной уже открытой транзакции.
// Продажа FBO и финансовый возврат без приёмки на свой склад сюда не поступают.

import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { stockItems, stockPlaces } from '@/lib/db/schema/stock';
import { stockDocLines, stockDocs, stockMoves } from '@/lib/db/schema/stock-ledger';
import { StockError } from './errors';
import { ledgerIds } from './ledger-ids';
import { lockStockLedger } from './ledger-lock';
import { OWN_PLACE_CODE } from './places';
import { recalcItemsInTx } from './posting';
import { getStockSettings, todayIsoDate, type StockCtx, type StockDb } from './queries';
import { reserveKitReturn, type SoldComponent } from './replay-plan';
import { reserveStockSales } from './stock-reservations';
import { applyCostWriteback } from './writeback';

export type OzonPosting = {
  ref: string;
  /** Origin in the same reconciliation, before it has persistent movement IDs. */
  returnOfRef?: string;
  day: string;
  kind: 'sale' | 'return_in';
  lines: { itemId: string; qty: number; returnOfMoveId?: string }[];
};

export type OzonPostingResult = {
  ref: string;
  docId: string | null;
  status: 'posted' | 'duplicate' | 'shortage' | 'locked' | 'recount' | 'invalid-return';
  moves: { itemId: string; id: string; qty: number }[];
};

const SOURCE = 'ozon-auto';
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Читаем зафиксированный состав, не подменяем его текущей настройкой SKU. */
async function postedByRef(ctx: StockCtx, tx: StockDb, refs: string[]) {
  const rows = await tx.select({
    ref: stockDocs.sourceRef, docId: stockDocs.id, status: stockDocs.status,
    id: stockMoves.id, itemId: stockMoves.itemId, qty: stockMoves.qtyDelta,
  }).from(stockDocs)
    .leftJoin(stockMoves, and(eq(stockMoves.tenantId, stockDocs.tenantId), eq(stockMoves.docId, stockDocs.id)))
    .where(and(eq(stockDocs.tenantId, ctx.tenantId), eq(stockDocs.source, SOURCE),
      inArray(stockDocs.sourceRef, refs)))
    .orderBy(asc(stockMoves.seq));

  const results = new Map<string, OzonPostingResult>();
  for (const { ref, docId, status, id, itemId, qty } of rows) {
    if (!ref || status !== 'posted' || !id || !itemId || !qty) {
      throw new StockError('wrong_status', 'Проводка Ozon уже существует, но состав движений неполный.');
    }
    const result: OzonPostingResult = results.get(ref) ?? { ref, docId, status: 'duplicate', moves: [] };
    result.moves.push({ itemId, id, qty: Math.abs(qty) });
    results.set(ref, result);
  }
  return results;
}

/** Загружаем все компоненты найденных документов, чтобы нельзя было вернуть
 * неполный набор. Идентификаторы движений из чужого tenant не разрешаются. */
async function returnSources(ctx: StockCtx, tx: StockDb, ownId: string, ids: string[]) {
  const sales = new Map<string, SoldComponent>();
  if (!ids.length) return sales;
  const docs = tx.select({ id: stockMoves.docId }).from(stockMoves)
    .where(and(eq(stockMoves.tenantId, ctx.tenantId), inArray(stockMoves.id, ids)));
  const rows = await tx.select({
    id: stockMoves.id, docId: stockMoves.docId, day: stockMoves.docDate,
    itemId: stockMoves.itemId, qty: stockMoves.qtyDelta, placeId: stockMoves.placeId,
    kind: stockMoves.kind, reverses: stockMoves.reversesMoveId,
    components: sql<number>`count(*) over (partition by ${stockMoves.docId})`.mapWith(Number),
  }).from(stockMoves)
    .innerJoin(stockDocs, and(eq(stockDocs.id, stockMoves.docId), eq(stockDocs.tenantId, stockMoves.tenantId)))
    .where(and(eq(stockMoves.tenantId, ctx.tenantId), inArray(stockMoves.docId, docs),
      eq(stockDocs.source, SOURCE), eq(stockDocs.kind, 'sale'), eq(stockDocs.status, 'posted'),
      isNull(stockDocs.reversesDocId)));
  for (const row of rows) {
    if (row.kind !== 'sale' || row.qty >= 0 || row.placeId !== ownId || row.reverses) continue;
    sales.set(row.id, { ...row, qty: -row.qty, returned: 0 });
  }
  const returned = await tx.select({
    original: stockMoves.returnOfMoveId,
    qty: sql<number>`sum(${stockMoves.qtyDelta})`.mapWith(Number),
  }).from(stockMoves).where(and(eq(stockMoves.tenantId, ctx.tenantId), inArray(stockMoves.returnOfMoveId, ids)))
    .groupBy(stockMoves.returnOfMoveId);
  for (const row of returned) {
    const sale = row.original && sales.get(row.original);
    if (sale) sale.returned = row.qty;
  }
  return sales;
}

/** Даже если расхождение нулевое и движения нет, пересчитанное количество
 * уже учитывает физическое состояние товара на конец этого дня. */
async function lastOwnCounts(ctx: StockCtx, tx: StockDb, ownId: string, ids: string[]) {
  const rows = await tx.select({
    itemId: stockDocLines.itemId, day: sql<string>`max(${stockDocs.docDate})::text`,
  }).from(stockDocLines)
    .innerJoin(stockDocs, and(eq(stockDocs.id, stockDocLines.docId), eq(stockDocs.tenantId, stockDocLines.tenantId)))
    .where(and(eq(stockDocLines.tenantId, ctx.tenantId), ledgerIds(stockDocLines.itemId, ids),
      eq(stockDocs.status, 'posted'), eq(stockDocs.kind, 'adjust'), isNull(stockDocs.reversesDocId),
      isNotNull(stockDocLines.countedQty),
      or(isNull(stockDocs.fromPlaceId), eq(stockDocs.fromPlaceId, ownId)),
      or(isNull(stockDocs.toPlaceId), eq(stockDocs.toPlaceId, ownId))))
    .groupBy(stockDocLines.itemId);
  return new Map(rows.map(r => [r.itemId, r.day]));
}

/** Остаток «в пути», FBO и зеркало FBS не дают права продать товар со своей полки. */
async function saleHistory(ctx: StockCtx, tx: StockDb, ownId: string, ids: string[]) {
  if (!ids.length) return [];
  return tx.select({
    docDate: stockMoves.docDate, itemId: stockMoves.itemId, qtyDelta: stockMoves.qtyDelta,
    isOwn: sql<boolean>`${stockMoves.placeId} = ${ownId}`, kind: stockMoves.kind, docId: stockMoves.docId,
    // Shared components may come from another shop. Check the actual receipt, not only this shop's preview.
    unverified: sql<boolean>`${stockDocs.source}='ozon-auto' AND ${stockMoves.kind}='return_in' AND NOT EXISTS (
      SELECT 1 FROM stock_ozon_postings p
      JOIN stock_ozon_receipts r ON r.tenant_id=p.tenant_id AND r.account_id=p.account_id AND r.return_id=p.return_id
        AND r.posting=p.posting AND r.sku=p.sku AND r.qty=p.qty AND r.status='ReceivedBySeller'
        AND r.type IN ('ClientReturn','FullReturn','PartialReturn')
        AND (r.changed_at AT TIME ZONE 'Europe/Moscow')::date=p.day
      JOIN stock_ozon_checks c ON c.tenant_id=p.tenant_id AND c.account_id=p.account_id AND c.receipts_through>=p.day
      WHERE p.tenant_id=${ctx.tenantId} AND p.doc_id=${stockMoves.docId} AND p.return_id<>''
    )`,
  }).from(stockMoves)
    .innerJoin(stockDocs, and(eq(stockDocs.id, stockMoves.docId), eq(stockDocs.tenantId, stockMoves.tenantId)))
    .where(and(eq(stockMoves.tenantId, ctx.tenantId), ledgerIds(stockMoves.itemId, ids),
      eq(stockDocs.status, 'posted'), isNull(stockDocs.reversesDocId), isNull(stockMoves.reversesMoveId)))
    .orderBy(asc(stockMoves.docDate), asc(stockMoves.seq));
}

/** Порядок результата как на входе. Отказы не оставляют ни черновика, ни
 * занятого ключа. Повторный вызов возвращает движения исходного документа. */
export async function postOzonBatch(
  ctx: StockCtx,
  tx: StockDb,
  entries: readonly OzonPosting[],
  preview?: { lockedThrough: string | null; ledgerStartDate: string | null },
  disputedReceipts?: ReadonlySet<string>,
): Promise<OzonPostingResult[]> {
  if (entries.length === 0) return [];
  if (entries.length > 100_000 || entries.reduce((sum, entry) => sum + entry.lines.length, 0) > 300_000) {
    throw new StockError('bad_request', 'Слишком много складских операций за одну сверку. Проверьте состав комплектов и период.');
  }
  if (!preview) await lockStockLedger(ctx, tx);
  const distinct = new Map<string, OzonPosting>();
  for (const entry of entries) {
    if (!entry.ref || entry.ref.trim() !== entry.ref || entry.ref.length > 200) {
      throw new StockError('bad_request', 'Неверный ключ складской операции Ozon.');
    }
    if (!distinct.has(entry.ref)) distinct.set(entry.ref, entry);
  }
  const results = new Map<string, OzonPostingResult>();
  const refs = [...distinct.keys()];
  for (let i = 0; i < refs.length; i += 5000) {
    for (const [key, result] of await postedByRef(ctx, tx, refs.slice(i, i + 5000))) results.set(key, result);
  }
  const settings = preview ? { ...preview, costBasis: 'gross' as const } : await getStockSettings(ctx, tx);
  const today = todayIsoDate();
  const valid: OzonPosting[] = [];
  function refuse(ref: string, status: 'locked' | 'shortage' | 'recount' | 'invalid-return') {
    results.set(ref, { ref, docId: null, status, moves: [] });
  }
  for (const entry of distinct.values()) {
    const { ref, day, lines, kind } = entry;
    if (results.has(ref)) continue;
    const date = new Date(day + 'T00:00:00Z');
    if (!/^[1-9]\d{3}-\d\d-\d\d$/.test(day) || !Number.isFinite(date.getTime()) ||
        date.toISOString().slice(0, 10) !== day || (kind !== 'sale' && kind !== 'return_in')) {
      throw new StockError('bad_request', 'Неверная дата или тип складской операции Ozon.');
    }
    if (day > today || (settings.lockedThrough && day <= settings.lockedThrough) ||
        (settings.ledgerStartDate && day < settings.ledgerStartDate)) {
      refuse(ref, 'locked');
      continue;
    }
    if (!lines.length || new Set(lines.map((l) => l.itemId)).size !== lines.length ||
        lines.some((l) => !UUID.test(l.itemId) || !Number.isSafeInteger(l.qty) ||
          l.qty <= 0 || l.qty > 2_147_483_647 ||
          (kind === 'sale' || entry.returnOfRef ? l.returnOfMoveId != null : !UUID.test(l.returnOfMoveId ?? '')))) {
      if (kind === 'return_in') {
        refuse(ref, 'invalid-return');
        continue;
      }
      throw new StockError('bad_request', 'Проверьте состав и количество товаров в продаже Ozon.');
    }
    valid.push(entry);
  }
  if (valid.length) {
    const [own] = await tx.select({ id: stockPlaces.id }).from(stockPlaces)
      .where(and(eq(stockPlaces.tenantId, ctx.tenantId), eq(stockPlaces.code, OWN_PLACE_CODE),
        eq(stockPlaces.authority, 'ledger'), eq(stockPlaces.isActive, true))).limit(1);
    if (!own) throw new StockError('wrong_status', 'Для обработки Ozon нужен активный собственный склад.');
    const allItems = new Set(valid.flatMap((entry) => entry.lines.map((l) => l.itemId)));
    const items = await tx.select({ id: stockItems.id }).from(stockItems)
      .where(and(eq(stockItems.tenantId, ctx.tenantId), ledgerIds(stockItems.id, [...allItems])));
    const inTenant = new Set(items.map((item) => item.id));
    const counts = await lastOwnCounts(ctx, tx, own.id, [...allItems]);
    const saleIds = new Set<string>();
    const sourceIds = new Set<string>();
    const linkedRefs = new Set<string>();
    const candidates: OzonPosting[] = [];
    for (const entry of valid) {
      if (entry.lines.some(l => !inTenant.has(l.itemId))) {
        if (entry.kind === 'sale') {
          throw new StockError('bad_request', 'Не все компоненты продажи Ozon найдены на складе.');
        }
        refuse(entry.ref, 'invalid-return');
        continue;
      }
      if (entry.lines.some(l => entry.day <= (counts.get(l.itemId) ?? ''))) {
        refuse(entry.ref, 'recount');
        continue;
      }
      if (entry.returnOfRef) linkedRefs.add(entry.returnOfRef);
      for (const line of entry.lines) {
        if (entry.kind === 'sale') saleIds.add(line.itemId);
        else if (line.returnOfMoveId) sourceIds.add(line.returnOfMoveId);
      }
      candidates.push(entry);
    }
    const history = await saleHistory(ctx, tx, own.id, [...saleIds]);
    // Withhold only disputed inbound quantity. Keep the posted ledger intact and respect a subsequent count.
    for (const move of history) {
      if (move.kind === 'return_in' && move.qtyDelta > 0 && (move.unverified || disputedReceipts?.has(move.docId)) &&
          move.docDate > (counts.get(move.itemId) ?? '')) move.qtyDelta = 0;
    }
    const sales = new Map<string, SoldComponent>();
    const originals = [...sourceIds];
    for (let i = 0; i < originals.length; i += 5000) {
      const group = await returnSources(ctx, tx, own.id, originals.slice(i, i + 5000));
      for (const [id, sale] of group) if (sourceIds.has(id) && (!sales.has(id) || sale.returned > sales.get(id)!.returned)) sales.set(id, sale);
    }
    const touched = new Set<string>();
    const docs: (typeof stockDocs.$inferInsert)[] = [];
    const lines: (typeof stockDocLines.$inferInsert)[] = [];
    const moves: (typeof stockMoves.$inferInsert)[] = [];
    const postedAt = new Date();
    // Новые проводки идут в конец своего дня после уже проведённых документов.
    // Apply earlier receipts before later sales, including a return of a sale
    // first discovered during this very run. Keep same-day pairs adjacent.
    const sameDay = new Map<string, OzonPosting[]>();
    const validSales = new Set(candidates.filter(e => e.kind === 'sale' && !e.returnOfRef).map(e => e.ref));
    const ordered: OzonPosting[] = [];
    for (const entry of candidates) {
      if (entry.returnOfRef && entry.kind === 'return_in' && validSales.has(entry.returnOfRef) &&
          distinct.get(entry.returnOfRef)?.day === entry.day) {
        const group = sameDay.get(entry.returnOfRef) ?? [];
        group.push(entry);
        sameDay.set(entry.returnOfRef, group);
      } else ordered.push(entry);
    }
    ordered.sort((a, b) => a.day.localeCompare(b.day) || Number(a.kind === 'sale') - Number(b.kind === 'sale'));
    // Validate receipt links and quantities before releasing any future stock.
    // Provisional IDs become real only when the entire parent kit fits.
    const provisional = new Map<string, { docId: string; ids: Map<string, string> }>();
    const eligible: OzonPosting[] = [];
    for (const item of ordered.flatMap((e) => [e, ...(sameDay.get(e.ref) ?? [])])) {
      const { ref, day, kind, returnOfRef } = item;
      if (kind === 'sale') {
        if (returnOfRef) {
          refuse(ref, 'invalid-return');
          continue;
        }
        if (linkedRefs.has(ref)) {
          const docId = randomUUID();
          const ids = new Map<string, string>();
          for (const { itemId, qty } of item.lines) {
            const id = randomUUID();
            ids.set(itemId, id);
            sales.set(id, { docId, day, itemId, qty, returned: 0, components: item.lines.length });
          }
          provisional.set(ref, { docId, ids });
        }
        eligible.push(item);
        continue;
      }
      const parent = returnOfRef ? provisional.get(returnOfRef) : undefined;
      const linked = returnOfRef ? item.lines.map(l => ({
        ...l, returnOfMoveId: parent?.ids.get(l.itemId),
      })) : item.lines;
      if (!reserveKitReturn(sales, day, linked)) {
        refuse(ref, 'invalid-return');
        continue;
      }
      eligible.push({ ...item, lines: linked });
    }

    const accepted = reserveStockSales(history, eligible);
    for (const entry of eligible) {
      const { ref, day, kind, returnOfRef } = entry;
      const sale = kind === 'sale';
      if (sale && !accepted.has(ref)) {
        refuse(ref, 'shortage');
        continue;
      }
      if (returnOfRef && !accepted.has(returnOfRef)) {
        refuse(ref, 'invalid-return');
        continue;
      }
      const pending = provisional.get(ref);
      const docId = pending?.docId ?? randomUUID();
      if (!preview) docs.push({
        id: docId, tenantId: ctx.tenantId, userId: ctx.userId, kind, status: 'posted',
        number: (sale ? 'ОП-' : 'ОВ-') + docId.replaceAll('-', ''),
        postedAt, docDate: day, costBasis: settings.costBasis, source: SOURCE, sourceRef: ref,
        fromPlaceId: sale ? own.id : null, toPlaceId: sale ? null : own.id,
      });
      const result: OzonPostingResult = { ref, docId, status: 'posted', moves: [] };
      for (const [index, line] of entry.lines.entries()) {
        const { itemId, qty } = line;
        const id = pending?.ids.get(itemId) ?? randomUUID();
        const qtyDelta = sale ? -qty : qty;
        touched.add(itemId);
        if (!preview) {
          const lineId = randomUUID();
          lines.push({
            id: lineId, tenantId: ctx.tenantId, docId, lineNo: index + 1, itemId, qty,
            direction: sale ? 'out' : 'in',
          });
          moves.push({
            id, tenantId: ctx.tenantId, itemId, docId, lineId, placeId: own.id, kind,
            qtyDelta, docDate: day, valueDeltaKopecks: 0, returnOfMoveId: line.returnOfMoveId ?? null,
          });
        }
        result.moves.push({ id, itemId, qty });
      }
      results.set(ref, result);
    }
    if (docs.length && !preview) {
      for (let i = 0; i < docs.length; i += 500) await tx.insert(stockDocs).values(docs.slice(i, i + 500));
      // Ограничиваем число параметров запроса даже для многокомпонентных комплектов.
      for (let i = 0; i < lines.length; i += 1000) {
        await tx.insert(stockDocLines).values(lines.slice(i, i + 1000));
        await tx.insert(stockMoves).values(moves.slice(i, i + 1000));
      }
      const replay = await recalcItemsInTx(ctx, tx, [...touched]);
      await applyCostWriteback(ctx, tx, replay.itemIds);
    }
  }

  const seen = new Set<string>();
  return entries.map(({ ref }) => {
    const result = results.get(ref)!;
    if (seen.has(ref) && result.status === 'posted') return { ...result, status: 'duplicate' };
    seen.add(ref);
    return result;
  });
}
