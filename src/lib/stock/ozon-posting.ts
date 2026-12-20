// PURPOSE: Внутренняя проводка подтверждённых отгрузок и физических возвратов Ozon FBS.
// Вызывает только серверный синхронизатор внутри одной уже открытой транзакции.
// Продажа FBO и финансовый возврат без приёмки на свой склад сюда не поступают.

import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { stockItems, stockPlaces } from '@/lib/db/schema/stock';
import { stockDocLines, stockDocs, stockMoves } from '@/lib/db/schema/stock-ledger';
import { StockError } from './errors';
import { ledgerIds } from './ledger-ids';
import { lockStockLedger } from './ledger-lock';
import { OWN_PLACE_CODE } from './places';
import { recalcItemsInTx } from './posting';
import { getStockSettings, todayIsoDate, type StockCtx, type StockDb } from './queries';
import { reserveKitReturn, stockAvailability, type SoldComponent } from './replay-plan';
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
  status: 'posted' | 'duplicate' | 'shortage' | 'locked' | 'invalid-return';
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

/** Разрешён только свой склад. Остаток «в пути», FBO и зеркало FBS не дают
 * права ещё раз списать товар со своей полки. */
export async function salesCapacity(ctx: StockCtx, tx: StockDb, ownId: string, ids: string[]) {
  if (!ids.length) return () => 0;
  const rows = await tx.select({
    docDate: stockMoves.docDate, itemId: stockMoves.itemId, qtyDelta: stockMoves.qtyDelta,
    isOwn: sql<boolean>`${stockMoves.placeId} = ${ownId}`, kind: stockMoves.kind,
  }).from(stockMoves)
    .innerJoin(stockDocs, and(eq(stockDocs.id, stockMoves.docId), eq(stockDocs.tenantId, stockMoves.tenantId)))
    .where(and(eq(stockMoves.tenantId, ctx.tenantId), ledgerIds(stockMoves.itemId, ids),
      eq(stockDocs.status, 'posted'), isNull(stockDocs.reversesDocId), isNull(stockMoves.reversesMoveId)))
    .orderBy(asc(stockMoves.docDate), asc(stockMoves.seq));

  const start = new Map<string, string>();
  for (const row of rows) {
    if (row.isOwn && row.qtyDelta > 0 && (row.kind === 'opening' || row.kind === 'purchase') &&
        !start.has(row.itemId)) start.set(row.itemId, row.docDate);
  }
  const available = stockAvailability(rows);
  return (itemId: string, day: string) => {
    const since = start.get(itemId);
    return since && day >= since ? available(itemId, day) : 0;
  };
}

/** Порядок результата как на входе. Отказы не оставляют ни черновика, ни
 * занятого ключа. Повторный вызов возвращает движения исходного документа. */
export async function postOzonBatch(
  ctx: StockCtx,
  tx: StockDb,
  entries: readonly OzonPosting[],
  preview?: { lockedThrough: string | null; ledgerStartDate: string | null },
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
  const saleIds = new Set<string>();
  const sourceIds = new Set<string>();
  function refuse(ref: string, status: 'locked' | 'shortage' | 'invalid-return') {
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
    for (const line of lines) {
      if (kind === 'sale') saleIds.add(line.itemId);
      else if (line.returnOfMoveId) sourceIds.add(line.returnOfMoveId);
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
    if ([...saleIds].some((id) => !inTenant.has(id))) {
      throw new StockError('bad_request', 'Не все компоненты продажи Ozon найдены на складе.');
    }
    const capacity = await salesCapacity(ctx, tx, own.id, [...saleIds]);
    const sales = new Map<string, SoldComponent>();
    const originals = [...sourceIds];
    for (let i = 0; i < originals.length; i += 5000) {
      const group = await returnSources(ctx, tx, own.id, originals.slice(i, i + 5000));
      for (const [id, sale] of group) if (sourceIds.has(id) && (!sales.has(id) || sale.returned > sales.get(id)!.returned)) sales.set(id, sale);
    }
    const reserved = new Map<string, number>();
    const docs: (typeof stockDocs.$inferInsert)[] = [];
    const lines: (typeof stockDocLines.$inferInsert)[] = [];
    const moves: (typeof stockMoves.$inferInsert)[] = [];
    const postedAt = new Date();
    // Новые проводки идут в конец своего дня после уже проведённых документов.
    // Apply earlier receipts before later sales, including a return of a sale
    // first discovered during this very run. Keep same-day pairs adjacent.
    const sameDay = new Map<string, OzonPosting[]>();
    const validSales = new Set(valid.filter(e => e.kind === 'sale' && !e.returnOfRef).map(e => e.ref));
    const ordered: OzonPosting[] = [];
    for (const entry of valid) {
      if (entry.returnOfRef && entry.kind === 'return_in' && validSales.has(entry.returnOfRef) &&
          distinct.get(entry.returnOfRef)?.day === entry.day) {
        const group = sameDay.get(entry.returnOfRef) ?? [];
        group.push(entry);
        sameDay.set(entry.returnOfRef, group);
      } else ordered.push(entry);
    }
    ordered.sort((a, b) => a.day.localeCompare(b.day) || Number(a.kind === 'sale') - Number(b.kind === 'sale'));
    for (const item of ordered.flatMap((e) => [e, ...(sameDay.get(e.ref) ?? [])])) {
      const { ref, day, kind, returnOfRef } = item;
      const sale = kind === 'sale';
      let entry = item;
      if (returnOfRef) {
        const parent = results.get(returnOfRef);
        if (sale || parent?.status !== 'posted' || !parent.docId) {
          refuse(ref, 'invalid-return');
          continue;
        }
        entry = { ...item, lines: item.lines.map((line) => ({
          ...line, returnOfMoveId: parent.moves.find((m) => m.itemId === line.itemId)?.id,
        })) };
      }
      if (sale && entry.lines.some((l) =>
        capacity(l.itemId, day) < l.qty + (reserved.get(l.itemId) ?? 0))) {
        refuse(ref, 'shortage');
        continue;
      }
      if (!sale && (entry.lines.some((l) => !inTenant.has(l.itemId)) ||
          !reserveKitReturn(sales, day, entry.lines))) {
        refuse(ref, 'invalid-return');
        continue;
      }
      const docId = randomUUID();
      if (!preview) docs.push({
        id: docId, tenantId: ctx.tenantId, userId: ctx.userId, kind, status: 'posted',
        number: (sale ? 'ОП-' : 'ОВ-') + docId.replaceAll('-', ''),
        postedAt, docDate: day, costBasis: settings.costBasis, source: SOURCE, sourceRef: ref,
        fromPlaceId: sale ? own.id : null, toPlaceId: sale ? null : own.id,
      });
      const result: OzonPostingResult = { ref, docId, status: 'posted', moves: [] };
      for (const [index, line] of entry.lines.entries()) {
        const { itemId, qty } = line;
        const id = randomUUID();
        const qtyDelta = sale ? -qty : qty;
        reserved.set(itemId, (reserved.get(itemId) ?? 0) - qtyDelta);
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
        if (sale) sales.set(id, { docId, day, itemId, qty, returned: 0, components: entry.lines.length });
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
      const replay = await recalcItemsInTx(ctx, tx, [...reserved.keys()]);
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
