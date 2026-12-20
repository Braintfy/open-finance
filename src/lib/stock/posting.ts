// PURPOSE: ЗАПИСЬ модуля «Склад · Поставки · Себестоимость» — черновики, проводка,
// сторно и пересчёт себестоимости. Канон — docs/STOCK_MODULE_DESIGN.md §1 (инварианты),
// §4 (модель себестоимости), §4.7 (ввод задним числом и блокировка периода).
// Чтение — соседний queries.ts, чистая арифметика — costing.ts.
//
// ЖЁСТКИЕ ПРАВИЛА ЭТОГО ФАЙЛА:
//   1. postDoc / voidDoc / recalcFrom работают СТРОГО В ОДНОЙ ТРАНЗАКЦИИ.
//      Полупроведённый документ (движения есть, кэш не пересчитан) — это тихо
//      неверные «Деньги в товаре» на годы вперёд.
//   2. Физического удаления проведённого НЕТ (§1.4): только void → сторно.
//      DELETE разрешён лишь для draft — у него нет движений.
//   3. Арифметика НЕ дублируется в SQL. Любая копейка считается функциями
//      costing.ts и replay-plan.ts. Проверки в scripts/test-stock-{costing,replay}.ts.
//   4. Кэш stock_items (qty_pool / value_pool / avg_cost / basis) ВСЕГДА пишется
//      из результата реплея (poolToCache), а не инкрементально «на лету».
//   5. tenantId только из сессии; каждый UPDATE/DELETE содержит tenant_id.
//
// ПОЧЕМУ ПОЛНЫЙ РЕПЛЕЙ, А НЕ ИНКРЕМЕНТ: «липкая» средняя при пустом пуле,
// цена последней закупки и базис НДС (§12.2) не восстанавливаются из SUM() —
// они зависят от ПОРЯДКА событий. Единственный способ получить те же числа при
// вводе задним числом (инвариант §4.8.7 «повторный реплей побайтово равен») —
// переиграть ленту товара с начала. Поэтому recalcFrom(fromDate) использует
// дату только для сообщения пользователю, а считает всегда с начала журнала.

import { createHash } from 'node:crypto';
import { and, asc, eq, gt, inArray, isNull, lte, or, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '@/lib/db/client';
import { stockItems, stockPlaces } from '@/lib/db/schema/stock';
import {
  stockBatches,
  stockDocLines,
  stockDocs,
  stockMoves,
  type StockDocKind,
  type StockDocReason,
  type StockExtraAlloc,
  type StockLineDirection,
} from '@/lib/db/schema/stock-ledger';
import {
  computeDocTotals,
  createPool,
  divRound,
  poolToCache,
  type CostBasis,
  type CostingWarning,
  type DocLineInput,
  type PoolState,
} from './costing';
import { replayLedgerMulti, replayStockLots } from './replay-plan';
import {
  assertDocumentDate,
  assertManualLine,
  assertOwnOpening,
  defaultDirectionFor,
  planDocLegs,
  type PlanPlace,
} from './doc-plan';
import { LOSS_PLACE_CODE, OWN_PLACE_CODE } from './places';
import { getStockSettings, todayIsoDate, type StockCtx, type StockDb } from './queries';
import { applyCostWriteback } from './writeback';
import { StockError } from './errors';
import { preserveLegacyPrices } from './cost-catalog';
import { ledgerIds } from './ledger-ids';
import { lockStockLedger } from './ledger-lock';
import { inventoryAt, priceCount, type InventoryRow } from './inventory';

// Ошибка живёт в отдельном errors.ts (её бросают и чистые модули), но исторически
// импортируется отсюда — ре-экспорт держит старые импорты рабочими.
export { StockError } from './errors';
export type { StockErrorCode } from './errors';

// ---------------------------------------------------------------------------
// Что умеет проводить движок
// ---------------------------------------------------------------------------

/**
 * Все виды документов проводятся с Релиза 2: односторонние (Релиз 1) и
 * с ПАРНЫМИ ногами — transfer / accept / regrade, где приходная нога получает
 * РОВНО ту стоимость, что списана с расходной (§4.5). Раскладку документа на
 * ноги считает чистый planDocLegs() (doc-plan.ts), перенос стоимости —
 * правило 4 реплея (replay-plan.ts).
 */
const POSTABLE_KINDS: readonly StockDocKind[] = [
  'opening',
  'purchase',
  'return_in',
  'writeoff',
  'adjust',
  'sale',
  'transfer',
  'accept',
  'regrade',
];

function assertPostableKind(kind: StockDocKind): void {
  if (POSTABLE_KINDS.includes(kind)) return;
  throw new StockError('bad_request', `Неизвестный тип документа: ${kind}`);
}

// ---------------------------------------------------------------------------
// Ввод документа
// ---------------------------------------------------------------------------

export interface DocLinePayload {
  itemId: string;
  direction?: StockLineDirection;
  qty: number;
  /** Цена как в накладной, КОПЕЙКИ (UI умножает рубли на 100). */
  unitPriceKopecks?: number;
  /** Базисные пункты: 500 = 5 %. */
  vatRateBp?: number;
  batchNumber?: string | null;
  expiresAt?: string | null;
  /** «Цена по памяти» — тянется в партию и подсвечивается в отчётах (§8 шаг 4). */
  isEstimated?: boolean;
  /**
   * `adjust` — фактически пересчитанный остаток;
   * `accept` — сколько маркетплейс принял ФАКТИЧЕСКИ (при qty = сколько
   * отгружено). Разница уходит отдельной ногой потерь reason='mp_shortage'.
   */
  countedQty?: number | null;
  /** `regrade`: номер расходной строки, чью стоимость забирает эта приходная. */
  pairLineNo?: number | null;
  comment?: string | null;
}

export interface DocPayload {
  kind: StockDocKind;
  /** 'YYYY-MM-DD'. Единственное обязательное поле формы (§2.4). */
  docDate: string;
  supplier?: string;
  supplierInn?: string | null;
  docNumber?: string | null;
  /** Код места-источника (расход). По умолчанию — свой склад. */
  fromPlaceCode?: string | null;
  /** Код места-приёмника (приход). По умолчанию — свой склад. */
  toPlaceCode?: string | null;
  currency?: string;
  priceIncludesVat?: boolean;
  /** §12.2: базис ЭТОГО документа. Если не задан — дефолт из настроек. */
  costBasis?: CostBasis;
  extraCostKopecks?: number;
  extraAlloc?: StockExtraAlloc;
  reason?: StockDocReason | null;
  source?: string;
  sourceRef?: string | null;
  comment?: string | null;
  lines: DocLinePayload[];
}

/**
 * Направление строки по умолчанию для типа документа. Расход — у списания,
 * продажи, перемещения и приёмки: во всех четырёх пользователь вводит «что
 * ушло», а приходную ногу (если она есть) создаёт сервер.
 */
function defaultDirection(kind: StockDocKind): StockLineDirection {
  return defaultDirectionFor(kind);
}

function normalizeLines(
  kind: StockDocKind,
  lines: DocLinePayload[],
): Array<Required<Pick<DocLinePayload, 'itemId' | 'qty'>> & {
  direction: StockLineDirection;
  unitPriceKopecks: number | undefined;
  vatRateBp: number;
  batchNumber: string | null;
  expiresAt: string | null;
  isEstimated: boolean;
  countedQty: number | null;
  pairLineNo: number | null;
  comment: string | null;
}> {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new StockError('bad_request', 'В документе нет ни одной строки');
  }
  if (lines.length > 1000) throw new StockError('bad_request', 'В одном документе допустимо до 1 000 строк.');
  return lines.map((line, i) => {
    assertManualLine(kind, line, i + 1);
    return {
      itemId: line.itemId.toLowerCase(),
      direction: line.direction ?? defaultDirection(kind),
      qty: line.qty,
      unitPriceKopecks: line.unitPriceKopecks,
      vatRateBp: line.vatRateBp ?? 0,
      batchNumber: line.batchNumber?.trim() || null,
      expiresAt: line.expiresAt || null,
      isEstimated: Boolean(line.isEstimated),
      countedQty: line.countedQty ?? null,
      pairLineNo: line.pairLineNo ?? null,
      comment: line.comment?.trim() || null,
    };
  });
}

async function resolvePlaceIdByCode(
  ctx: StockCtx,
  client: StockDb,
  code: string,
): Promise<PlanPlace> {
  const [place] = await client
    .select({
      id: stockPlaces.id,
      code: stockPlaces.code,
      authority: stockPlaces.authority,
    })
    .from(stockPlaces)
    .where(and(eq(stockPlaces.tenantId, ctx.tenantId), eq(stockPlaces.code, code), eq(stockPlaces.isActive, true)))
    .limit(1);
  if (!place) {
    throw new StockError(
      'bad_request',
      `Место «${code}» не найдено. Откройте раздел «Склад» — встроенные места создаются автоматически.`,
    );
  }
  return place;
}

/**
 * То же по id (шапка документа хранит id, а не код). tenant_id обязателен:
 * без него чужое место подставилось бы в наш документ по угаданному uuid.
 */
async function resolvePlaceById(
  ctx: StockCtx,
  client: StockDb,
  placeId: string,
): Promise<PlanPlace> {
  const [place] = await client
    .select({
      id: stockPlaces.id,
      code: stockPlaces.code,
      authority: stockPlaces.authority,
    })
    .from(stockPlaces)
    .where(and(eq(stockPlaces.tenantId, ctx.tenantId), eq(stockPlaces.id, placeId), eq(stockPlaces.isActive, true)))
    .limit(1);
  if (!place) {
    throw new StockError('bad_request', 'Место документа не найдено или удалено');
  }
  return place;
}

async function inventorySnapshot(ctx: StockCtx, tx: StockDb, day: string, place: PlanPlace, ids: string[]) {
  if (place.authority !== 'ledger' || place.code === LOSS_PLACE_CODE) {
    throw new StockError('bad_request', 'Выберите место хранения, где остаток ведёт склад.');
  }
  const closure = await expandPairedItems(ctx, tx, ids);
  const rows = await readLedgerRows(ctx, tx, closure, day);
  return inventoryAt(rows, ids, place.id);
}

/** Preview only the selected items. Neither the Ozon mirror nor the current balance is a dated count. */
export async function previewInventory(ctx: StockCtx, day: string, code: string, itemIds: string[]) {
  assertDocumentDate(day, todayIsoDate());
  const ids = [...new Set(itemIds.map((id) => id.toLowerCase()))];
  if (!ids.length || ids.length > 50) throw new StockError('bad_request', 'Проверьте список товаров.');
  return db.transaction(async (tx) => {
    await assertItemsBelongToTenant(ctx, tx, ids);
    const place = await resolvePlaceIdByCode(ctx, tx, code);
    const balances = await inventorySnapshot(ctx, tx, day, place, ids);
    return [...balances.values()].map<InventoryRow>(({ itemId, qty, unitPriceKopecks, basis, estimated }) =>
      ({ itemId, qty, unitPriceKopecks, basis, estimated }));
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

/** Called under the tenant lock for both drafts and actual posting. Never trust a preview delta. */
async function prepareDocument(
  ctx: StockCtx, tx: StockDb, header: Omit<DocPayload, 'lines'>,
  lines: Array<ReturnType<typeof normalizeLines>[number] & { id?: string; lineNo?: number }>,
  settings: Awaited<ReturnType<typeof getStockSettings>>, fromPlace: PlanPlace | null, toPlace: PlanPlace | null,
) {
  const { kind, docDate } = header;
  assertPostableKind(kind);
  assertDocumentDate(docDate, todayIsoDate(), settings.ledgerStartDate);
  lines.forEach((line, i) => assertManualLine(kind, line, i + 1));
  const ids = lines.map((l) => l.itemId);
  await assertItemsBelongToTenant(ctx, tx, ids);
  const ownPlace = await resolvePlaceIdByCode(ctx, tx, OWN_PLACE_CODE);
  const lossPlace = await resolvePlaceIdByCode(ctx, tx, LOSS_PLACE_CODE);
  if (kind === 'opening' && (!toPlace || toPlace.id === ownPlace.id)) {
    await checkOpening(ctx, tx, docDate, lines);
  }
  const legs = planDocLegs(
    { kind, reason: header.reason, fromPlace, toPlace, ownPlace, lossPlace },
    lines.map((line, i) => ({ ...line, lineNo: line.lineNo ?? i + 1, lineId: line.id })),
  );

  const extraCostKopecks = header.extraCostKopecks ?? 0;
  if (!Number.isSafeInteger(extraCostKopecks) || extraCostKopecks < 0 ||
      (kind === 'adjust' && extraCostKopecks !== 0)) {
    throw new StockError('bad_request', 'Проверьте дополнительные расходы.');
  }
  const adjustment = kind === 'adjust'
    ? priceCount(lines, await inventorySnapshot(ctx, tx, docDate, fromPlace ?? ownPlace, ids), header.costBasis)
    : null;
  const costBasis: CostBasis = adjustment?.basis ?? header.costBasis ?? settings.costBasis;
  adjustment?.prices.forEach((p, i) => {
    lines[i].unitPriceKopecks = p.unitPriceKopecks;
    lines[i].isEstimated = p.isEstimated;
  });
  // Physical counts carry the exact dated value of a surplus. No tax or extra
  // allocation applies. Equal quantities remain as evidence without any value.
  const costed = adjustment ? {
    lines: adjustment.prices.map(({ valueKopecks }) => ({ valueKopecks, vatKopecks: 0, extraAllocKopecks: 0 })),
    totalKopecks: adjustment.prices.reduce((sum, row) => sum + row.valueKopecks, 0), vatTotalKopecks: 0,
  } : computeDocTotals({
    priceIncludesVat: header.priceIncludesVat ?? true, costBasis,
    extraCostKopecks, extraAlloc: header.extraAlloc ?? 'by_value',
  }, lines.map<DocLineInput>((line, i) => ({
    ...line, lineNo: line.lineNo ?? i + 1, unitPriceKopecks: line.unitPriceKopecks ?? 0,
  })));
  if (!Number.isSafeInteger(costed.totalKopecks) || !Number.isSafeInteger(costed.vatTotalKopecks)) {
    throw new StockError('bad_request', 'Сумма документа слишком велика. Проверьте количество и цены.');
  }
  return { costed, costBasis, legs };
}

/**
 * Создаёт ЧЕРНОВИК документа со строками и посчитанными суммами.
 * Движений не порождает: черновик можно править и удалять (§1.4).
 */
export async function createDraftDoc(
  ctx: StockCtx,
  payload: DocPayload,
): Promise<{ docId: string }> {
  return db.transaction((tx) => createDraftInTx(ctx, tx, payload));
}

type ExpirySelection = { batchId: string; valueKopecks: number };

/** A failure anywhere through replay and writeback rolls back this draft as well. */
export async function createAndPostDoc(
  ctx: StockCtx, payload: DocPayload, expiry?: ExpirySelection, countSubmission?: string,
): Promise<PostDocResult> {
  return db.transaction(async (tx) => {
    if (countSubmission) {
      if (payload.kind !== 'adjust' || (payload.source && payload.source !== 'manual') || payload.sourceRef ||
          !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(countSubmission)) {
        throw new StockError('bad_request', 'Проверьте номер отправки инвентаризации.');
      }
      // A client may retry after a lost response. A fresh form deliberately gets another identity.
      await lockStockLedger(ctx, tx);
      const prefix = 'count:' + ctx.userId + ':' + countSubmission.toLowerCase() + ':';
      const ref = prefix + createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      const [previous] = await tx.select({ id: stockDocs.id, number: stockDocs.number, status: stockDocs.status,
        ref: stockDocs.sourceRef }).from(stockDocs).where(and(eq(stockDocs.tenantId, ctx.tenantId),
        eq(stockDocs.userId, ctx.userId), eq(stockDocs.source, 'manual'), eq(stockDocs.kind, 'adjust'),
        sql`${stockDocs.sourceRef} LIKE ${prefix + '%'}`)).limit(1);
      if (previous) {
        if (previous.ref !== ref || previous.status !== 'posted') {
          throw new StockError('wrong_status', 'Эта инвентаризация уже отправлена. Проверьте документ в журнале.');
        }
        const moves = await tx.select({ itemId: stockMoves.itemId }).from(stockMoves)
          .where(and(eq(stockMoves.tenantId, ctx.tenantId), eq(stockMoves.docId, previous.id)));
        return { docId: previous.id, number: previous.number, movesCount: moves.length,
          itemIds: [...new Set(moves.map(m => m.itemId))], warnings: [], writebackUpdated: 0 };
      }
      payload = { ...payload, sourceRef: ref };
    }
    const { docId } = await createDraftInTx(ctx, tx, payload);
    return postDocInTx(ctx, tx, docId, { expiry });
  });
}

async function createDraftInTx(ctx: StockCtx, tx: StockDb, payload: DocPayload) {
  if (payload.source === 'ozon-auto') {
    throw new StockError('bad_request', 'Документы Ozon создаёт только синхронизация склада.');
  }
  const lines = normalizeLines(payload.kind, payload.lines);
  await lockStockLedger(ctx, tx);
  const settings = await getStockSettings(ctx, tx);
  const fromPlace = payload.fromPlaceCode
    ? await resolvePlaceIdByCode(ctx, tx, payload.fromPlaceCode) : null;
  const toPlace = payload.toPlaceCode
    ? await resolvePlaceIdByCode(ctx, tx, payload.toPlaceCode) : null;
  const { costed, costBasis } = await prepareDocument(ctx, tx, payload, lines, settings, fromPlace, toPlace);

  const [doc] = await tx
    .insert(stockDocs)
    .values({
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      kind: payload.kind,
      status: 'draft',
      docDate: payload.docDate,
      fromPlaceId: fromPlace?.id ?? null,
      toPlaceId: toPlace?.id ?? null,
      supplier: payload.supplier?.trim() ?? '',
      supplierInn: payload.supplierInn?.trim() || null,
      docNumber: payload.docNumber?.trim() || null,
      currency: payload.currency ?? 'RUB',
      priceIncludesVat: payload.priceIncludesVat ?? true,
      costBasis,
      extraCostKopecks: payload.extraCostKopecks ?? 0,
      extraAlloc: payload.extraAlloc ?? 'by_value',
      totalKopecks: costed.totalKopecks,
      vatTotalKopecks: costed.vatTotalKopecks,
      reason: payload.reason ?? null,
      source: payload.source ?? 'manual',
      sourceRef: payload.sourceRef?.trim() || null,
      comment: payload.comment?.trim() || null,
    })
    .returning({ id: stockDocs.id });

  await tx.insert(stockDocLines).values(
    lines.map((l, i) => ({
      tenantId: ctx.tenantId,
      docId: doc.id,
      lineNo: i + 1,
      itemId: l.itemId,
      direction: l.direction,
      qty: l.qty,
      unitPriceKopecks: l.unitPriceKopecks,
      vatRateBp: l.vatRateBp,
      vatKopecks: costed.lines[i].vatKopecks,
      extraAllocKopecks: costed.lines[i].extraAllocKopecks,
      valueKopecks: costed.lines[i].valueKopecks,
      batchNumber: l.batchNumber,
      expiresAt: l.expiresAt,
      isEstimated: l.isEstimated,
      countedQty: l.countedQty,
      pairLineNo: l.pairLineNo,
      comment: l.comment,
    })),
  );

  return { docId: doc.id };
}

/** Полная замена черновика (шапка + строки). Проведённый документ не трогает. */
export async function updateDraftDoc(
  ctx: StockCtx,
  docId: string,
  payload: DocPayload,
): Promise<{ docId: string }> {
  const lines = normalizeLines(payload.kind, payload.lines);
  return db.transaction(async (tx) => {
    await lockStockLedger(ctx, tx);
    const doc = await lockDoc(ctx, tx, docId);
    if (doc.status !== 'draft') {
      throw new StockError(
        'wrong_status',
        'Проведённый документ править нельзя — сторнируйте его и введите новый (§1.4)',
      );
    }
    const settings = await getStockSettings(ctx, tx);
    const fromPlace = payload.fromPlaceCode
      ? await resolvePlaceIdByCode(ctx, tx, payload.fromPlaceCode) : null;
    const toPlace = payload.toPlaceCode
      ? await resolvePlaceIdByCode(ctx, tx, payload.toPlaceCode) : null;
    const { costed, costBasis } = await prepareDocument(ctx, tx, payload, lines, settings, fromPlace, toPlace);

    await tx
      .update(stockDocs)
      .set({
        kind: payload.kind,
        docDate: payload.docDate,
        fromPlaceId: fromPlace?.id ?? null,
        toPlaceId: toPlace?.id ?? null,
        supplier: payload.supplier?.trim() ?? '',
        supplierInn: payload.supplierInn?.trim() || null,
        docNumber: payload.docNumber?.trim() || null,
        priceIncludesVat: payload.priceIncludesVat ?? true,
        costBasis,
        extraCostKopecks: payload.extraCostKopecks ?? 0,
        extraAlloc: payload.extraAlloc ?? 'by_value',
        totalKopecks: costed.totalKopecks,
        vatTotalKopecks: costed.vatTotalKopecks,
        reason: payload.reason ?? null,
        comment: payload.comment?.trim() || null,
        updatedAt: new Date(),
      })
      .where(and(eq(stockDocs.tenantId, ctx.tenantId), eq(stockDocs.id, docId)));

    await tx
      .delete(stockDocLines)
      .where(
        and(eq(stockDocLines.tenantId, ctx.tenantId), eq(stockDocLines.docId, docId)),
      );
    await tx.insert(stockDocLines).values(
      lines.map((l, i) => ({
        tenantId: ctx.tenantId,
        docId,
        lineNo: i + 1,
        itemId: l.itemId,
        direction: l.direction,
        qty: l.qty,
        unitPriceKopecks: l.unitPriceKopecks,
        vatRateBp: l.vatRateBp,
        vatKopecks: costed.lines[i].vatKopecks,
        extraAllocKopecks: costed.lines[i].extraAllocKopecks,
        valueKopecks: costed.lines[i].valueKopecks,
        batchNumber: l.batchNumber,
        expiresAt: l.expiresAt,
        isEstimated: l.isEstimated,
        countedQty: l.countedQty,
        pairLineNo: l.pairLineNo,
        comment: l.comment,
      })),
    );

    return { docId };
  });
}

/** DELETE разрешён ТОЛЬКО для черновика (§1.4) — у проведённого есть движения. */
export async function deleteDraftDoc(ctx: StockCtx, docId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lockStockLedger(ctx, tx);
    const doc = await lockDoc(ctx, tx, docId);
    if (doc.status !== 'draft') {
      throw new StockError(
        'wrong_status',
        'Удалить можно только черновик. Проведённый документ сторнируется (void), ' +
          'иначе исчезнут движения, на которых стоит вся себестоимость.',
      );
    }
    // stock_doc_lines удаляются каскадом (FK on delete cascade).
    await tx
      .delete(stockDocs)
      .where(and(eq(stockDocs.tenantId, ctx.tenantId), eq(stockDocs.id, docId)));
  });
}

// ---------------------------------------------------------------------------
// Проводка
// ---------------------------------------------------------------------------

export interface PostDocResult {
  docId: string;
  number: string | null;
  movesCount: number;
  itemIds: string[];
  warnings: CostingWarning[];
  /** Товары, у которых writeback обновил себестоимость в unit_products. */
  writebackUpdated: number;
}

/**
 * Проводка документа — ОДНА транзакция, порядок шагов важен:
 *
 *   1. блокируем документ (FOR UPDATE) и проверяем статус/период;
 *   2. пересчитываем деньги строк через computeDocTotals (НДС + разнесение
 *      доп. расходов методом наибольших остатков);
 *   3. создаём партии по приходным строкам (носители штук, срока, базиса);
 *   4. вставляем движения с НУЛЕВОЙ стоимостью — им нужен только seq;
 *   5. подбор партий откладываем до общего реплея;
 *   6. помечаем документ проведённым и присваиваем номер;
 *   7. ПОЛНЫЙ РЕПЛЕЙ затронутых товаров → он и проставляет реальные
 *      value_delta / unit_value / uncovered / deficit и кэш stock_items;
 *   8. writeback себестоимости в unit_products (только cost_source='inventory').
 *
 * Почему стоимость движений проставляет шаг 7, а не шаг 4: документ мог быть
 * введён ЗАДНИМ ЧИСЛОМ. Тогда пересчитать нужно не только его движения, но и
 * все последующие — а это ровно тот же реплей. Один код вместо двух ветвей,
 * которые обязаны совпадать до копейки.
 */
export async function postDoc(
  ctx: StockCtx,
  docId: string,
  opts: { skipWriteback?: boolean } = {},
): Promise<PostDocResult> {
  return db.transaction((tx) => postDocInTx(ctx, tx, docId, opts));
}

// A later physical count already includes everything on that shelf at end of day.
// Run under the same tenant lock as posting and voiding. Other items and places remain independent.
async function guardCountedBalances(ctx: StockCtx, tx: StockDb, docId: string, day: string,
  movements: { itemId: string; placeId: string }[]) {
  if (!movements.length) return;
  const keys = movements.map(({ itemId, placeId }) => ({ itemId, placeId }));
  const [count] = await tx.execute<{ day: string }>(sql`
    SELECT d.doc_date::text AS day FROM jsonb_to_recordset(${JSON.stringify(keys)}::jsonb)
      AS k("itemId" uuid, "placeId" uuid)
    JOIN stock_places p ON p.tenant_id=${ctx.tenantId} AND p.id=k."placeId"
    JOIN stock_doc_lines l ON l.tenant_id=p.tenant_id AND l.item_id=k."itemId" AND l.counted_qty IS NOT NULL
    JOIN stock_docs d ON d.tenant_id=l.tenant_id AND d.id=l.doc_id AND d.id<>${docId}
    WHERE d.tenant_id=${ctx.tenantId} AND d.kind='adjust' AND d.status='posted' AND d.reverses_doc_id IS NULL
      AND d.doc_date>=${day}::date AND (coalesce(d.from_place_id,d.to_place_id)=p.id
        OR (d.from_place_id IS NULL AND d.to_place_id IS NULL AND p.code='own'))
    ORDER BY d.doc_date DESC LIMIT 1
  `);
  if (count) {
    const date = count.day.split('-').reverse().join('.');
    throw new StockError('wrong_status', `На конец ${date} уже зафиксирован остаток. Проверьте инвентаризацию до изменения движений за эту дату или раньше.`);
  }
}

async function postDocInTx(
  ctx: StockCtx, tx: StockDb, docId: string, opts: { skipWriteback?: boolean; expiry?: ExpirySelection } = {},
): Promise<PostDocResult> {
  await lockStockLedger(ctx, tx);
  const doc = await lockDoc(ctx, tx, docId);
  if (doc.status === 'posted') {
    throw new StockError('wrong_status', 'Документ уже проведён');
  }
  if (doc.status === 'void') {
    throw new StockError('wrong_status', 'Документ сторнирован — проводить нечего');
  }
  assertPostableKind(doc.kind);

  const settings = await getStockSettings(ctx, tx);
  assertPeriodOpen(doc.docDate, settings.lockedThrough);

  const lines = await tx
    .select()
    .from(stockDocLines)
    .where(and(eq(stockDocLines.tenantId, ctx.tenantId), eq(stockDocLines.docId, docId)))
    .orderBy(asc(stockDocLines.lineNo));
  if (lines.length === 0) {
    throw new StockError('bad_request', 'В документе нет строк — проводить нечего');
  }
  const fromPlace = doc.fromPlaceId ? await resolvePlaceById(ctx, tx, doc.fromPlaceId) : null;
  const toPlace = doc.toPlaceId ? await resolvePlaceById(ctx, tx, doc.toPlaceId) : null;
  const { legs, costed } = await prepareDocument(ctx, tx, doc, lines, settings, fromPlace, toPlace);
  await guardCountedBalances(ctx, tx, docId, doc.docDate, legs);

  for (let i = 0; i < lines.length; i += 1) {
    const c = costed.lines[i];
    await tx
      .update(stockDocLines)
      .set({
        unitPriceKopecks: lines[i].unitPriceKopecks,
        isEstimated: lines[i].isEstimated,
        vatKopecks: c.vatKopecks,
        extraAllocKopecks: c.extraAllocKopecks,
        valueKopecks: c.valueKopecks,
      })
      .where(
        and(
          eq(stockDocLines.tenantId, ctx.tenantId),
          eq(stockDocLines.id, lines[i].id),
        ),
      );
  }

  // --- 3. партии по приходным строкам ---
  const lotSeqStart = await nextLotSequence(ctx, tx, doc.docDate.slice(0, 4));
  let lotOffset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.direction !== 'in' || !line.qty) continue;
    const value = costed.lines[i].valueKopecks;
    await tx
      .insert(stockBatches)
      .values({
        tenantId: ctx.tenantId,
        itemId: line.itemId,
        docId: doc.id,
        lineId: line.id,
        lotNo: `LOT-${doc.docDate.slice(0, 4)}-${String(lotSeqStart + lotOffset).padStart(4, '0')}`,
        batchNumber: line.batchNumber,
        supplier: doc.supplier,
        receivedAt: doc.docDate,
        expiresAt: line.expiresAt,
        qtyIn: line.qty,
        qtyLeft: line.qty,
        unitCostKopecks: line.qty > 0 ? Math.round(value / line.qty) : 0,
        valueInKopecks: value,
        vatKopecks: costed.lines[i].vatKopecks,
        // §12.2: базис фиксируется в момент прихода и больше не меняется.
        costBasis: doc.costBasis,
        isEstimated: line.isEstimated,
      });
    lotOffset += 1;
  }

  // --- 4. движения (стоимость проставит реплей на шаге 7) ---
  // Порядок вставки = порядок ног из планировщика, а он гарантирует, что
  // расходная нога пары идёт РАНЬШЕ приходной. seq (identity) наследует этот
  // порядок, и реплей находит донора уже посчитанным (правило 4).
  // Expiry is a physical selection, not a generic FIFO/FEFO request. The draft,
  // batch check, cost replay and final verification share the same transaction.
  const { expiry } = opts;
  if (expiry) {
    const leg = legs[0];
    const own = await resolvePlaceIdByCode(ctx, tx, OWN_PLACE_CODE);
    if (doc.kind !== 'writeoff' || doc.reason !== 'expired' || doc.docDate !== todayIsoDate() ||
        legs.length !== 1 || leg.direction !== 'out' || leg.placeId !== own.id) {
      throw new StockError('bad_request', 'Для партии нужно списание со своего склада сегодняшним днём.');
    }
    const [lot] = await tx.select({ qty: stockBatches.qtyLeft, expiry: stockBatches.expiresAt,
      mixed: stockItems.costBasisMixed, pool: stockItems.qtyPool })
      .from(stockBatches).innerJoin(stockItems, and(eq(stockItems.id, stockBatches.itemId),
        eq(stockItems.tenantId, stockBatches.tenantId)))
      .where(and(eq(stockBatches.tenantId, ctx.tenantId), eq(stockBatches.itemId, leg.itemId),
        eq(stockBatches.id, expiry.batchId)));
    if (!lot?.expiry || lot.mixed || lot.pool < leg.qty || lot.qty !== leg.qty) {
      throw new StockError('wrong_status', 'Состав или остаток партии изменился. Обновите сроки годности и повторите выбор.');
    }
    const [available] = await tx.select({ qty: sql<number>`coalesce(sum(${stockMoves.qtyDelta}),0)`.mapWith(Number) })
      .from(stockMoves).where(and(eq(stockMoves.tenantId, ctx.tenantId), eq(stockMoves.itemId, leg.itemId),
        eq(stockMoves.placeId, own.id)));
    if (available.qty < leg.qty) throw new StockError('wrong_status', 'Для списания партии недостаточно товара на своём складе.');
  }
  const movedIds: string[] = [];
  for (let i = 0; i < legs.length; i += 1) {
    const leg = legs[i];
    const pairMoveId =
      leg.pairLegIndex != null ? (movedIds[leg.pairLegIndex] ?? null) : null;
    if (leg.pairLegIndex != null && !pairMoveId) {
      // Планировщик обязан ссылаться только назад; если это не так —
      // ошибка кода, а не ввода: без пары приходная нога не знает стоимости.
      throw new StockError(
        'bad_request',
        `Строка ${leg.lineNo}: расходная нога пары не найдена — документ не проведён`,
      );
    }
    const [move] = await tx
      .insert(stockMoves)
      .values({
        tenantId: ctx.tenantId,
        docId: doc.id,
        lineId: leg.lineId ?? null,
        itemId: leg.itemId,
        placeId: leg.placeId,
        counterPlaceId:
          leg.counterPlaceId === leg.placeId ? null : (leg.counterPlaceId ?? null),
        qtyDelta: leg.direction === 'in' ? leg.qty : -leg.qty,
        valueDeltaKopecks: 0,
        unitValueKopecks: 0,
        kind: leg.kind,
        reason: leg.reason,
        docDate: doc.docDate,
        ...(expiry ? { lotAlloc: [{ batchId: expiry.batchId, qty: leg.qty }] } : {}),
        pairMoveId,
      })
      .returning({ id: stockMoves.id });
    movedIds.push(move.id);
  }

  // Партии распределяются в общем хронологическом реплее на шаге 7.

  // --- 6. статус и номер ---
  const number = doc.number ?? (await generateDocNumber(ctx, tx, doc.kind, doc.docDate));
  await tx
    .update(stockDocs)
    .set({
      status: 'posted',
      number,
      postedAt: new Date(),
      totalKopecks: costed.totalKopecks,
      vatTotalKopecks: costed.vatTotalKopecks,
      updatedAt: new Date(),
    })
    .where(and(eq(stockDocs.tenantId, ctx.tenantId), eq(stockDocs.id, docId)));

  // --- 7. реплей затронутых товаров ---
  const itemIds = Array.from(new Set(legs.map((l) => l.itemId)));
  const replay = await recalcItemsInTx(ctx, tx, itemIds);

  // --- 8. writeback себестоимости в unit_products ---
  // Writeback по ЗАМЫКАНИЮ пересчёта, а не по строкам документа: цепочка
  // пересортиц могла втянуть соседний товар, и его цена в unit_products
  // осталась бы прежней.
  if (expiry) {
    const [row] = await tx.select({ alloc: stockMoves.lotAlloc, amount: stockMoves.valueDeltaKopecks })
      .from(stockMoves).where(and(eq(stockMoves.tenantId, ctx.tenantId), eq(stockMoves.id, movedIds[0])));
    if (row?.alloc?.length !== 1 || row.alloc[0].batchId !== expiry.batchId ||
        row.alloc[0].qty !== legs[0].qty || row.amount !== -expiry.valueKopecks) {
      throw new StockError('wrong_status', 'Партия или сумма потерь изменилась. Обновите данные и проверьте списание.');
    }
  }
  const writeback = opts.skipWriteback
    ? { updated: 0 }
    : await applyCostWriteback(ctx, tx, replay.itemIds);

  return {
    docId,
    number,
    movesCount: movedIds.length,
    itemIds,
    warnings: replay.warnings,
    writebackUpdated: writeback.updated,
  };
}

// ---------------------------------------------------------------------------
// Сторно
// ---------------------------------------------------------------------------

export interface VoidDocResult {
  docId: string;
  reversalDocId: string;
  movesCount: number;
  itemIds: string[];
  warnings: CostingWarning[];
  writebackUpdated: number;
}

/**
 * Сторно проведённого документа (§1.4): оригинал НЕ удаляется и не правится,
 * создаётся зеркальный документ со сторно-движениями. Инвариант §4.8.8:
 * Σ value_delta оригинала + сторно == 0 — он держится не «по договорённости»,
 * а потому что реплей выводит стоимость сторно-движения из ПЕРЕСЧИТАННОЙ
 * стоимости оригинала (см. replayItemsLedger), а не из снимка на диске.
 *
 * Сторно проводится ТОЙ ЖЕ ДАТОЙ, что оригинал: иначе «Закуплено за март»
 * осталось бы завышенным навсегда. Если период закрыт — 403 с текстом,
 * предлагающим корректирующий документ текущей датой (§4.7).
 */
export async function voidDoc(
  ctx: StockCtx,
  docId: string,
  opts: { skipWriteback?: boolean } = {},
): Promise<VoidDocResult> {
  return db.transaction(async (tx) => {
    await lockStockLedger(ctx, tx);
    const doc = await lockDoc(ctx, tx, docId);
    if (doc.reversesDocId) {
      throw new StockError('wrong_status', 'Документ сторно нельзя отменять повторно.');
    }
    if (doc.status !== 'posted') {
      throw new StockError(
        'wrong_status',
        doc.status === 'draft'
          ? 'Черновик не сторнируют — его можно просто удалить'
          : 'Документ уже сторнирован',
      );
    }
    const settings = await getStockSettings(ctx, tx);
    assertPeriodOpen(doc.docDate, settings.lockedThrough);

    const moves = await tx
      .select()
      .from(stockMoves)
      .where(and(eq(stockMoves.tenantId, ctx.tenantId), eq(stockMoves.docId, docId)))
      .orderBy(asc(stockMoves.seq));
    await guardCountedBalances(ctx, tx, docId, doc.docDate, moves);
    if (moves.length === 0) {
      const counts = doc.kind === 'adjust' ? await tx.select({
        qty: stockDocLines.qty, fact: stockDocLines.countedQty,
      }).from(stockDocLines)
        .where(and(eq(stockDocLines.tenantId, ctx.tenantId), eq(stockDocLines.docId, docId))) : [];
      if (!counts.length || counts.some(c => c.qty !== 0 || c.fact == null)) {
        throw new StockError('bad_request', 'Не найдены движения проведённого документа. Проверьте журнал.');
      }
    }

    const [reversal] = await tx
      .insert(stockDocs)
      .values({
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        kind: doc.kind,
        status: 'posted',
        // Номер оригинала уникален, поэтому суффикс тоже уникален.
        number: doc.number ? `${doc.number}/СТОРНО` : null,
        docDate: doc.docDate,
        postedAt: new Date(),
        fromPlaceId: doc.toPlaceId,
        toPlaceId: doc.fromPlaceId,
        supplier: doc.supplier,
        docNumber: doc.docNumber,
        currency: doc.currency,
        priceIncludesVat: doc.priceIncludesVat,
        costBasis: doc.costBasis,
        totalKopecks: -doc.totalKopecks,
        vatTotalKopecks: -doc.vatTotalKopecks,
        reason: doc.reason,
        reversesDocId: doc.id,
        source: doc.source,
        // source_ref НЕ копируется: он ключ идемпотентности импорта (§4.8.9),
        // и дубль сломал бы частичный уникальный индекс stock_docs_source_idx.
        sourceRef: null,
        comment: `Сторно документа ${doc.number ?? doc.id}`,
      })
      .returning({ id: stockDocs.id });

    for (const m of moves) {
      await tx.insert(stockMoves).values({
        tenantId: ctx.tenantId,
        docId: reversal.id,
        lineId: null,
        itemId: m.itemId,
        placeId: m.placeId,
        counterPlaceId: m.counterPlaceId,
        qtyDelta: -m.qtyDelta,
        // Реплей перепишет: значение выводится из пересчитанного оригинала.
        valueDeltaKopecks: -m.valueDeltaKopecks,
        unitValueKopecks: m.unitValueKopecks,
        kind: m.kind,
        reason: m.reason,
        docDate: m.docDate,
        reversesMoveId: m.id,
      });
    }

    // Пересобираем партии после отмены в том же реплее, что и суммы.
    await tx
      .update(stockDocs)
      .set({
        status: 'void',
        voidedAt: new Date(),
        // Сторно ОСВОБОЖДАЕТ ключ идемпотентности импорта (§4.8.9). Уникальный
        // индекс stock_docs_source_idx не смотрит на статус, поэтому пока
        // source_ref висит на сторнированном документе, повторно загрузить
        // исправленный файл за тот же день физически нельзя — вставка упадёт на
        // уникальности. Сам ключ при этом не теряется: он уходит в комментарий.
        sourceRef: doc.source === 'manual' && doc.sourceRef?.startsWith('count:') ? doc.sourceRef : null,
        comment: doc.sourceRef && !(doc.source === 'manual' && doc.sourceRef.startsWith('count:'))
          ? `${doc.comment ? `${doc.comment}\n` : ''}Сторнирован; ключ импорта ${doc.sourceRef} освобождён для повторной загрузки`
          : doc.comment,
        updatedAt: new Date(),
      })
      .where(and(eq(stockDocs.tenantId, ctx.tenantId), eq(stockDocs.id, docId)));

    const itemIds = Array.from(new Set(moves.map((m) => m.itemId)));
    const replay = await recalcItemsInTx(ctx, tx, itemIds);
    const writeback = opts.skipWriteback
      ? { updated: 0 }
      : await applyCostWriteback(ctx, tx, replay.itemIds);

    return {
      docId,
      reversalDocId: reversal.id,
      movesCount: moves.length,
      itemIds,
      warnings: replay.warnings,
      writebackUpdated: writeback.updated,
    };
  });
}

// ---------------------------------------------------------------------------
// Пересчёт (реплей)
// ---------------------------------------------------------------------------

export interface RecalcResult {
  itemsRecalced: number;
  movesUpdated: number;
  warnings: CostingWarning[];
  /**
   * Товары, которые реально были пересчитаны — это ЗАМЫКАНИЕ входного списка по
   * парным ногам, а не он сам. Writeback обязан идти по нему: цепочка
   * пересортиц могла втянуть товар, которого в документе не было, и его
   * себестоимость в unit_products осталась бы старой.
   */
  itemIds: string[];
}

/**
 * Публичная точка пересчёта. `fromDate` НЕ сужает реплей (см. шапку файла:
 * «липкая» средняя и базис не восстанавливаются из SUM), а используется только
 * для текста предупреждения в UI: «себестоимость и прибыль с DD.MM.YYYY будут
 * пересчитаны» (§4.7).
 */
export async function recalcFrom(
  ctx: StockCtx,
  args: { itemIds?: string[]; fromDate?: string },
): Promise<RecalcResult> {
  return db.transaction(async (tx) => {
    await lockStockLedger(ctx, tx);
    const itemIds =
      args.itemIds && args.itemIds.length > 0
        ? args.itemIds
        : (
            await tx
              .select({ id: stockItems.id })
              .from(stockItems)
              .where(eq(stockItems.tenantId, ctx.tenantId))
          ).map((r) => r.id);
    const result = await recalcItemsInTx(ctx, tx, itemIds);
    await applyCostWriteback(ctx, tx, result.itemIds);
    return result;
  });
}

/** Пересчёт ВНУТРИ уже открытой транзакции (используется postDoc/voidDoc). */
export async function recalcItemsInTx(
  ctx: StockCtx,
  tx: StockDb,
  itemIds: string[],
): Promise<RecalcResult> {
  await lockStockLedger(ctx, tx);
  const unique = Array.from(new Set(itemIds)).filter(Boolean);
  if (unique.length === 0) {
    return { itemsRecalced: 0, movesUpdated: 0, warnings: [], itemIds: [] };
  }

  // Пересортица связывает ленты РАЗНЫХ товаров: приходная нога товара B берёт
  // стоимость у расходной ноги товара A. Пересчитать B без A нельзя — донор
  // окажется вне выборки, реплей возьмёт снимок с диска и Σ по документу
  // перестанет быть нулём. Поэтому набор расширяется по связям пар до
  // неподвижной точки, и весь он переигрывается ОДНИМ хронологическим проходом.
  const closure = await expandPairedItems(ctx, tx, unique);
  return replayItemsLedger(ctx, tx, closure);
}

/**
 * Замыкание набора товаров по парным ногам (stock_moves.pair_move_id).
 * Обход в обе стороны: и «кто взял стоимость у моего товара», и «у кого взял
 * стоимость мой товар». Итераций мало (пересортица связывает две позиции), но
 * цикл идёт до неподвижной точки — цепочки A→B→C возможны.
 */
async function expandPairedItems(
  ctx: StockCtx,
  tx: StockDb,
  itemIds: readonly string[],
): Promise<string[]> {
  const known = new Set(itemIds);
  const partner = alias(stockMoves, 'pair_partner');
  // Нельзя применять неполный пересчёт к данным за пределами выбранных позиций.
  for (let round = 0; round < 8; round += 1) {
    const frontier = Array.from(known);
    const rows = await tx
      .selectDistinct({ itemId: partner.itemId })
      .from(stockMoves)
      .innerJoin(
        partner,
        and(
          eq(partner.tenantId, stockMoves.tenantId),
          or(
            eq(partner.pairMoveId, stockMoves.id),
            eq(partner.id, stockMoves.pairMoveId),
          ),
        ),
      )
      .where(
        and(
          eq(stockMoves.tenantId, ctx.tenantId),
          ledgerIds(stockMoves.itemId, frontier),
        ),
      );
    let added = 0;
    for (const r of rows) {
      if (r.itemId && !known.has(r.itemId)) {
        known.add(r.itemId);
        added += 1;
      }
    }
    if (added === 0) return Array.from(known);
  }
  throw new StockError('wrong_status', 'Слишком длинная цепочка пересортиц. Выполните полный пересчёт склада.');
}

async function readLedgerRows(ctx: StockCtx, tx: StockDb, unique: string[], through?: string) {
  return tx
    .select({
      id: stockMoves.id,
      itemId: stockMoves.itemId,
      docId: stockMoves.docId,
      lineId: stockMoves.lineId,
      placeId: stockMoves.placeId,
      seq: stockMoves.seq,
      docDate: stockMoves.docDate,
      qtyDelta: stockMoves.qtyDelta,
      valueDeltaKopecks: stockMoves.valueDeltaKopecks,
      unitValueKopecks: stockMoves.unitValueKopecks,
      uncoveredQty: stockMoves.uncoveredQty,
      deficitSettledKopecks: stockMoves.deficitSettledKopecks,
      kind: stockMoves.kind,
      reason: stockMoves.reason,
      reversesMoveId: stockMoves.reversesMoveId,
      pairMoveId: stockMoves.pairMoveId,
      returnOfMoveId: stockMoves.returnOfMoveId,
      basisAtMove: stockMoves.basisAtMove,
      estimatedAtMove: stockMoves.estimatedAtMove,
      lotAlloc: stockMoves.lotAlloc,
      lineValueKopecks: stockDocLines.valueKopecks,
      lineUnitPrice: stockDocLines.unitPriceKopecks,
      lineIsEstimated: stockDocLines.isEstimated,
      docCostBasis: stockDocs.costBasis,
      automatic: sql<boolean>`${stockDocs.source} = 'ozon-auto'`,
      voided: sql<boolean>`${stockDocs.status} = 'void'`,
      isOwn: sql<boolean>`${stockPlaces.code} = ${OWN_PLACE_CODE} AND ${stockPlaces.authority} = 'ledger'`,
    })
    .from(stockMoves)
    .leftJoin(stockDocLines, and(
      eq(stockDocLines.tenantId, stockMoves.tenantId),
      eq(stockDocLines.docId, stockMoves.docId),
      eq(stockDocLines.id, stockMoves.lineId),
    ))
    .innerJoin(stockDocs, and(eq(stockDocs.tenantId, stockMoves.tenantId), eq(stockDocs.id, stockMoves.docId)))
    .innerJoin(stockPlaces, and(eq(stockPlaces.tenantId, stockMoves.tenantId), eq(stockPlaces.id, stockMoves.placeId)))
    .where(and(eq(stockMoves.tenantId, ctx.tenantId), ledgerIds(stockMoves.itemId, unique),
      through ? lte(stockMoves.docDate, through) : undefined))
    .orderBy(asc(stockMoves.docDate), asc(stockMoves.seq));
}

/**
 * Детерминированный реплей лент НАБОРА товаров по (doc_date, seq) — один
 * хронологический проход, по пулу на товар.
 *
 * Источник значения для события:
 *   - сторно-движение (reverses_move_id) → стоимость, ОБРАТНАЯ уже
 *     пересчитанному оригиналу (не снимку на диске!). Так Σ == 0 держится
 *     даже после ввода документа задним числом перед оригиналом;
 *   - ПАРНАЯ НОГА (pair_move_id) → стоимость, равная пересчитанной стоимости
 *     своей расходной ноги: перемещение и пересортица ПЕРЕНОСЯТ стоимость,
 *     а не создают её (§4.5);
 *   - приход → landed-сумма СТРОКИ документа (stock_doc_lines.value_kopecks):
 *     она не зависит от пула, поэтому реплей воспроизводим;
 *   - расход → стоимость НЕ задаётся: её считает пул (доля от остаточной
 *     стоимости, §4.2 — единственно верный способ).
 *
 * Почему набор товаров, а не по одному: приходная нога пересортицы живёт в
 * ленте ДРУГОГО товара, чем её донор. Общий хронологический проход — то
 * единственное, что даёт ей увидеть донора уже пересчитанным.
 *
 * Количества, места и даты неизменны. Восстанавливает подбор партий по
 * датам и суммы зависимых от пула строк, в том числе при возврате Ozon.
 */
async function replayItemsLedger(
  ctx: StockCtx,
  tx: StockDb,
  itemIds: readonly string[],
): Promise<RecalcResult> {
  const unique = Array.from(new Set(itemIds)).filter(Boolean);
  if (unique.length === 0) {
    return { itemsRecalced: 0, movesUpdated: 0, warnings: [], itemIds: [] };
  }

  const settings = await getStockSettings(ctx, tx);
  const rows = await readLedgerRows(ctx, tx, unique);
  const batches = await tx.select({
    id: stockBatches.id,
    itemId: stockBatches.itemId,
    lineId: stockBatches.lineId,
    qtyIn: stockBatches.qtyIn,
    qtyLeft: stockBatches.qtyLeft,
    receivedAt: stockBatches.receivedAt,
    expiresAt: stockBatches.expiresAt,
    valueInKopecks: stockBatches.valueInKopecks,
    unitCostKopecks: stockBatches.unitCostKopecks,
  }).from(stockBatches)
    .where(and(eq(stockBatches.tenantId, ctx.tenantId), ledgerIds(stockBatches.itemId, unique)));

  const result = replayLedgerMulti(rows);
  const lots = replayStockLots(rows, batches, settings.lotPolicy);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const changedMoves = [];
  const changedLines = [];
  const changedBatches = [];
  const transfers = new Map<string, number>();
  for (const move of result.moves) {
    const prior = byId.get(move.id)!;
    const alloc = lots.allocations.get(move.id) ?? prior.lotAlloc;
    const lotsChanged = alloc.length !== prior.lotAlloc.length || alloc.some((a, i) =>
      a.batchId !== prior.lotAlloc[i].batchId || a.qty !== prior.lotAlloc[i].qty,
    );
    const provenanceChanged = prior.basisAtMove !== move.basisAtMove || prior.estimatedAtMove !== move.estimatedAtMove;
    // Legacy snapshots in a closed period stay untouched. New automatic docs always have both fields.
    const canStamp = !settings.lockedThrough || prior.docDate > settings.lockedThrough;
    if (move.changed || lotsChanged || (canStamp && provenanceChanged && !prior.voided && !prior.reversesMoveId)) {
      assertPeriodOpen(prior.docDate, settings.lockedThrough);
      changedMoves.push({
        id: move.id, amount: move.valueDeltaKopecks, unit: move.unitValueKopecks,
        uncovered: move.uncoveredQty, settled: move.deficitSettledKopecks, alloc,
        basis: move.basisAtMove, estimated: move.estimatedAtMove,
      });
    }
    if (prior.voided || prior.reversesMoveId) continue;
    const incomingPair = prior.kind === 'regrade' && prior.qtyDelta > 0 && prior.pairMoveId;
    if (!prior.automatic && !incomingPair) continue;
    if (!prior.lineId || prior.lineValueKopecks == null) {
      throw new StockError('wrong_status', 'В движении склада не найдена исходная строка документа.');
    }
    const value = Math.abs(move.valueDeltaKopecks) + move.deficitSettledKopecks;
    if (incomingPair) transfers.set(prior.lineId, value);
    const unit = prior.automatic ? move.unitValueKopecks : prior.lineUnitPrice;
    if (value !== prior.lineValueKopecks || unit !== prior.lineUnitPrice) {
      assertPeriodOpen(prior.docDate, settings.lockedThrough);
      changedLines.push({ id: prior.lineId, doc: prior.docId, amount: value, unit });
    }
  }
  for (const b of batches) {
    const lot = lots.batches.get(b.id);
    if (!lot) continue;
    const amount = (b.lineId ? transfers.get(b.lineId) : null) ?? b.valueInKopecks;
    const unit = divRound(amount, b.qtyIn);
    if (lot.qtyLeft !== b.qtyLeft || amount !== b.valueInKopecks || unit !== b.unitCostKopecks) {
      changedBatches.push({ id: b.id, qty: lot.qtyLeft, amount, unit });
    }
  }

  // Изменения за весь пакет одним запросом на таблицу, без циклов по заказам.
  if (changedMoves.length) await tx.execute(sql`
    UPDATE stock_moves AS m
    SET value_delta_kopecks = u.amount, unit_value_kopecks = u.unit,
        uncovered_qty = u.uncovered, deficit_settled_kopecks = u.settled, lot_alloc = u.alloc,
        basis_at_move = u.basis, estimated_at_move = u.estimated
    FROM jsonb_to_recordset(${JSON.stringify(changedMoves)}::jsonb)
      AS u(id uuid, amount bigint, unit bigint, uncovered integer, settled bigint, alloc jsonb, basis text, estimated boolean)
    WHERE m.tenant_id = ${ctx.tenantId} AND m.id = u.id
  `);
  if (changedBatches.length) await tx.execute(sql`
    UPDATE stock_batches AS b
    SET qty_left = u.qty, value_in_kopecks = u.amount, unit_cost_kopecks = u.unit,
        closed_at = CASE WHEN u.qty > 0 THEN NULL ELSE COALESCE(b.closed_at, now()) END,
        updated_at = now()
    FROM jsonb_to_recordset(${JSON.stringify(changedBatches)}::jsonb)
      AS u(id uuid, qty integer, amount bigint, unit bigint)
    WHERE b.tenant_id = ${ctx.tenantId} AND b.id = u.id
  `);
  if (changedLines.length) {
    await tx.execute(sql`
      UPDATE stock_doc_lines AS l
      SET value_kopecks = u.amount, unit_price_kopecks = u.unit
      FROM jsonb_to_recordset(${JSON.stringify(changedLines)}::jsonb)
        AS u(id uuid, doc uuid, amount bigint, unit bigint)
      WHERE l.tenant_id = ${ctx.tenantId} AND l.id = u.id AND l.doc_id = u.doc
    `);
    // Суммируем ВСЕ строки документа, даже если пересчитан только один компонент.
    const ids = [...new Set(changedLines.map((l) => l.doc))];
    await tx.execute(sql`
      UPDATE stock_docs AS d SET total_kopecks = u.amount, updated_at = now()
      FROM (
        SELECT l.doc_id, SUM(l.value_kopecks)::bigint AS amount
        FROM stock_doc_lines AS l
        WHERE l.tenant_id = ${ctx.tenantId}
          AND l.doc_id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
        GROUP BY l.doc_id
      ) AS u
      WHERE d.tenant_id = ${ctx.tenantId} AND d.id = u.doc_id AND d.status = 'posted'
        AND d.total_kopecks IS DISTINCT FROM u.amount
    `);
  }

  // Включаем пустые пулы. Сторнирование последнего прихода должно очистить кэш.
  const caches = unique.map((id) => {
    const pool: PoolState = result.pools.get(id) ?? createPool();
    const cache = poolToCache(pool);
    return {
      id, qty: cache.qtyPool, amount: cache.valuePoolKopecks, avg_cost: cache.avgCostKopecks,
      last_cost: cache.lastCostKopecks, basis: cache.costBasis, mixed: cache.costBasisMixed,
    };
  });
  await preserveLegacyPrices(ctx.tenantId, tx, unique);
  await tx.execute(sql`
    UPDATE stock_items AS i
    SET qty_pool = u.qty, value_pool_kopecks = u.amount, avg_cost_kopecks = u.avg_cost,
        last_cost_kopecks = u.last_cost, cost_basis = u.basis, cost_basis_mixed = u.mixed,
        cost_updated_at = now(), updated_at = now()
    FROM jsonb_to_recordset(${JSON.stringify(caches)}::jsonb)
      AS u(id uuid, qty integer, amount bigint, avg_cost bigint, last_cost bigint, basis text, mixed boolean)
    WHERE i.tenant_id = ${ctx.tenantId} AND i.id = u.id
      AND (i.qty_pool, i.value_pool_kopecks, i.avg_cost_kopecks, i.last_cost_kopecks, i.cost_basis, i.cost_basis_mixed)
      IS DISTINCT FROM (u.qty, u.amount, u.avg_cost, u.last_cost, u.basis, u.mixed)
  `);

  return {
    itemsRecalced: unique.length,
    movesUpdated: changedMoves.length,
    warnings: result.warnings,
    itemIds: unique,
  };
}

// ---------------------------------------------------------------------------
// Вспомогательное
// ---------------------------------------------------------------------------

async function lockDoc(ctx: StockCtx, tx: StockDb, docId: string) {
  const [doc] = await tx
    .select()
    .from(stockDocs)
    .where(and(eq(stockDocs.tenantId, ctx.tenantId), eq(stockDocs.id, docId)))
    .limit(1)
    // FOR UPDATE: два параллельных «Провести» по одному документу иначе создали
    // бы два комплекта движений — деньги в товаре удвоились бы молча.
    .for('update');
  if (!doc) throw new StockError('not_found', 'Документ не найден');
  if (doc.source === 'ozon-auto') {
    throw new StockError('wrong_status', 'Проводки Ozon нельзя изменять или сторнировать вручную.');
  }
  return doc;
}

/** §4.7: проводка в закрытый период — 403 с готовым текстом для пользователя. */
function assertPeriodOpen(docDate: string, lockedThrough: string | null): void {
  if (!lockedThrough) return;
  if (docDate > lockedThrough) return;
  const [y, m, d] = lockedThrough.split('-');
  throw new StockError(
    'period_locked',
    `Период закрыт по ${d}.${m}.${y} — введите корректирующим документом текущей датой`,
  );
}

async function assertItemsBelongToTenant(
  ctx: StockCtx,
  tx: StockDb,
  itemIds: string[],
): Promise<void> {
  const unique = Array.from(new Set(itemIds));
  if (unique.length === 0) return;
  const rows = await tx
    .select({ id: stockItems.id })
    .from(stockItems)
    .where(and(eq(stockItems.tenantId, ctx.tenantId), eq(stockItems.isActive, true), ledgerIds(stockItems.id, unique)));
  if (rows.length !== unique.length) {
    throw new StockError('bad_request', 'Один из товаров не найден на складе или отправлен в архив.');
  }
}

/** Вызывается под lockStockLedger. Черновики, отменённые поступления и
 * зеркальные документы не занимают дату начала учёта. */
async function checkOpening(
  ctx: StockCtx,
  tx: StockDb,
  day: string,
  lines: Parameters<typeof assertOwnOpening>[1],
): Promise<void> {
  const ids = [...new Set(lines.map((line) => line.itemId))];
  const history = await tx.select({
    itemId: stockMoves.itemId,
    kind: stockMoves.kind,
    day: sql<string>`min(${stockMoves.docDate})`.mapWith(stockMoves.docDate),
  }).from(stockMoves)
    .innerJoin(stockDocs, and(eq(stockDocs.tenantId, stockMoves.tenantId), eq(stockDocs.id, stockMoves.docId)))
    .innerJoin(stockPlaces, and(eq(stockPlaces.tenantId, stockMoves.tenantId), eq(stockPlaces.id, stockMoves.placeId)))
    .where(and(
      eq(stockMoves.tenantId, ctx.tenantId), ledgerIds(stockMoves.itemId, ids),
      eq(stockPlaces.code, OWN_PLACE_CODE), eq(stockPlaces.authority, 'ledger'),
      eq(stockDocs.status, 'posted'), isNull(stockDocs.reversesDocId), isNull(stockMoves.reversesMoveId),
      inArray(stockMoves.kind, ['opening', 'purchase']), gt(stockMoves.qtyDelta, 0),
    ))
    .groupBy(stockMoves.itemId, stockMoves.kind);
  assertOwnOpening(day, lines, history);
}

// §3 («place_id всегда ledger») проверяет чистый planDocLegs → assertLedger:
// он один знает, какие места документ РЕАЛЬНО использует под движения, а какие
// стоят в шапке справочно (приёмник отгрузки на склад Ozon — external, и это
// нормально). Отдельной SQL-проверки больше нет, чтобы два условия не разъехались.

const DOC_NUMBER_PREFIX: Record<StockDocKind, string> = {
  opening: 'ОСТ',
  purchase: 'ПОСТ',
  transfer: 'ПЕР',
  accept: 'ПРМ',
  writeoff: 'СПИС',
  adjust: 'ИНВ',
  return_in: 'ВОЗВ',
  regrade: 'ПЕРЕС',
  sale: 'ПРОД',
};

/**
 * Человекочитаемый номер ПОСТ-2026-0001. Advisory-lock на (tenant, prefix, year)
 * держится до конца транзакции: без него два одновременных «Провести» взяли бы
 * один и тот же max+1 и второй упал бы на уникальном индексе.
 */
async function generateDocNumber(
  ctx: StockCtx,
  tx: StockDb,
  kind: StockDocKind,
  docDate: string,
): Promise<string> {
  const settings = await getStockSettings(ctx, tx);
  const prefix = settings.numberPrefixes?.[kind] ?? DOC_NUMBER_PREFIX[kind] ?? 'ДОК';
  const year = docDate.slice(0, 4);
  const lockKey = `stock-doc-number:${ctx.tenantId}:${prefix}:${year}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

  const like = `${prefix}-${year}-%`;
  // Берём ТОЛЬКО хвост из цифр и только у номеров, которые им заканчиваются:
  // сторно-документ называется «ПОСТ-2026-0001/СТОРНО», и наивное
  // regexp_replace('^.*-','') отдало бы «0001/СТОРНО» → ::int упал бы с
  // invalid input syntax ровно после первого сторно.
  // В шаблонной строке нужен ДВОЙНОЙ слеш: '\d' в JS схлопывается в 'd'.
  const rows = await tx.execute<{ max_seq: string | null }>(sql`
    SELECT MAX(substring(number from '(\\d+)$')::int) AS max_seq
    FROM stock_docs
    WHERE tenant_id = ${ctx.tenantId}
      AND number LIKE ${like}
      AND number ~ '\\d+$'
  `);
  const maxSeq = Number(Array.from(rows)[0]?.max_seq ?? 0) || 0;
  return `${prefix}-${year}-${String(maxSeq + 1).padStart(4, '0')}`;
}

/** Следующий свободный номер партии LOT-YYYY-NNNN в пределах tenant и года. */
async function nextLotSequence(
  ctx: StockCtx,
  tx: StockDb,
  year: string,
): Promise<number> {
  const lockKey = `stock-lot-number:${ctx.tenantId}:${year}`;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);
  const like = `LOT-${year}-%`;
  // Тот же приём, что и в generateDocNumber: только цифровой хвост.
  const rows = await tx.execute<{ max_seq: string | null }>(sql`
    SELECT MAX(substring(lot_no from '(\\d+)$')::int) AS max_seq
    FROM stock_batches
    WHERE tenant_id = ${ctx.tenantId}
      AND lot_no LIKE ${like}
      AND lot_no ~ '\\d+$'
  `);
  return (Number(Array.from(rows)[0]?.max_seq ?? 0) || 0) + 1;
}

/** Утилита для роутов: собрать WHERE по списку id с обязательным tenant_id. */
export function tenantScoped(table: { tenantId: unknown }, tenantId: string): SQL {
  return eq(table.tenantId as never, tenantId);
}
