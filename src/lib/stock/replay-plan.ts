// PURPOSE: Чистый реплей ленты движений — правило «откуда берётся стоимость
// каждого движения». Вынесено из posting.ts отдельным модулем БЕЗ импорта db,
// чтобы это можно было проверить тестом: scripts/test-stock-replay.ts.
//
// Почему именно это вынесено: арифметику пула считает costing.ts (98 тестов), но
// РЕШЕНИЕ, какое значение подать в applyEvent, живёт здесь — и ошибиться в нём
// так же дорого. Особенно в сторно: если брать стоимость сторно-движения из
// снимка на диске, то после ввода документа ЗАДНИМ ЧИСЛОМ (он меняет среднюю, а
// значит и стоимость исходного расхода) сторно перестанет гасить оригинал, и
// инвариант §4.8.8 «Σ оригинала + сторно == 0» тихо развалится.
//
// ПРАВИЛА (docs/STOCK_MODULE_DESIGN.md §4):
//   1. сторно (reverses_move_id) → стоимость, обратная ПЕРЕСЧИТАННОЙ стоимости
//      оригинала в этом же прогоне, а не его снимку;
//   2. приход → landed-сумма СТРОКИ документа (stock_doc_lines.value_kopecks):
//      она не зависит от пула, поэтому реплей воспроизводим;
//   3. расход → стоимость НЕ задаётся: её считает пул (доля от остаточной
//      стоимости, §4.2);
//   4. ПАРНАЯ НОГА (pair_move_id, Релиз 2) → стоимость, равная ПЕРЕСЧИТАННОЙ
//      стоимости своей расходной ноги. Так стоимость ПЕРЕНОСИТСЯ между местами
//      (own → transit_ozon) и между позициями (пересортица), а Σ value_delta
//      по документу остаётся нулём даже после ввода поставки задним числом.
//   5. Возврат Ozon FBS → разница округлённых долей исходной продажи
//      накопительным итогом. Последний возврат закрывает остаток до копейки.
//
// Порядок — строго (doc_date, seq), тот же, что sortEvents() в costing.ts.
//
// МУЛЬТИТОВАРНЫЙ ПРОХОД. Пересортица связывает ленты РАЗНЫХ товаров: приходная
// нога товара B берёт стоимость у расходной ноги товара A. Поэтому реплей умеет
// идти по нескольким товарам одним хронологическим проходом, держа по пулу на
// товар (replayLedgerMulti). Реплей одного товара — частный случай.

import {
  applyEvent,
  compareLots,
  createPool,
  mulDivRound,
  type BatchRef,
  type CostBasis,
  type CostingDocKind,
  type CostingReason,
  type CostingWarning,
  type LotAllocEntry,
  type LotPolicy,
  type PoolState,
} from './costing';
import { StockError } from './errors';

/** Строка stock_moves + подтянутые поля строки документа и шапки. */
export interface LedgerMoveRow {
  id: string;
  seq: number;
  /** 'YYYY-MM-DD' */
  docDate: string;
  /** Знаковое: > 0 приход, < 0 расход. */
  qtyDelta: number;
  /** Снимок на диске — используется только как fallback. */
  valueDeltaKopecks: number;
  unitValueKopecks: number;
  uncoveredQty: number;
  deficitSettledKopecks: number;
  kind: CostingDocKind;
  reason: CostingReason | null;
  /** id оригинального движения, если это сторно. */
  reversesMoveId: string | null;
  /** stock_doc_lines.value_kopecks — landed-сумма приходной строки. */
  lineValueKopecks: number | null;
  lineIsEstimated: boolean | null;
  /** stock_docs.cost_basis — базис НДС документа (§12.2). */
  docCostBasis: CostBasis | null;
  /**
   * id расходной ноги-пары (stock_moves.pair_move_id). Заполнен только у
   * ПРИХОДНОЙ ноги перемещения/приёмки/пересортицы — правило 4.
   */
  pairMoveId?: string | null;
  /** Только возврат, частичный или полный. Не сторно и не парная нога. */
  returnOfMoveId?: string | null;
  automatic?: boolean;
  isOwn?: boolean;
  lineId?: string | null;
  lotAlloc?: readonly LotAllocEntry[];
  /** Шапка оригинала помечена void, обе ноги остаются в аудите. */
  voided?: boolean;
  /**
   * Товар движения. Обязателен для мультитоварного прохода (пересортица);
   * при реплее одного товара его подставляет replayLedger().
   */
  itemId?: string | null;
}

/** Пересчитанные costing-поля одного движения. */
export interface ReplayedMove {
  id: string;
  itemId: string;
  valueDeltaKopecks: number;
  unitValueKopecks: number;
  uncoveredQty: number;
  deficitSettledKopecks: number;
  /** Отличается ли от того, что лежит в БД — только такие строки надо UPDATE'ить. */
  /** Basis and precision of the cost pool associated with this movement. */
  basisAtMove: PoolState['basis'];
  estimatedAtMove: boolean;
  changed: boolean;
}

export interface LedgerReplayResult {
  pool: PoolState;
  moves: ReplayedMove[];
  warnings: CostingWarning[];
}

export interface LedgerMultiReplayResult {
  /** itemId → итоговый пул (ложится в кэш stock_items через poolToCache). */
  pools: Map<string, PoolState>;
  /** Все пересчитанные движения в хронологическом порядке. */
  moves: ReplayedMove[];
  warnings: CostingWarning[];
}

/** Тот же порядок, что sortEvents() в costing.ts: (doc_date, seq). */
export function sortLedgerRows(rows: readonly LedgerMoveRow[]): LedgerMoveRow[] {
  return [...rows].sort((a, b) => {
    if (a.docDate !== b.docDate) return a.docDate < b.docDate ? -1 : 1;
    return a.seq - b.seq;
  });
}

/**
 * Мультитоварный реплей: один хронологический проход, по пулу на товар.
 *
 * Порядок общий по (doc_date, seq), а не по товарам, ровно ради правила 4:
 * приходная нога пересортицы обязана увидеть УЖЕ пересчитанную стоимость своей
 * расходной ноги, которая лежит в ленте ДРУГОГО товара. Внутри одного товара
 * результат при этом побитово совпадает с одиночным реплеем — сортировка
 * стабильна относительно подмножества.
 *
 * ЧИСТАЯ функция: ничего не пишет и не читает БД.
 */
export function replayLedgerMulti(
  rows: readonly LedgerMoveRow[],
  opts: { initialByItem?: ReadonlyMap<string, PoolState> } = {},
): LedgerMultiReplayResult {
  const pools = new Map<string, PoolState>();
  const moves: ReplayedMove[] = [];
  const warnings: CostingWarning[] = [];
  /** id движения → его ПЕРЕСЧИТАННАЯ value_delta (нужна сторно и парной ноге). */
  const computedDelta = new Map<string, number>();
  const sales = new Map<string, {
    itemId: string;
    qty: number;
    returned: number;
    value: number;
    basis: PoolState['basis'];
    estimated: boolean;
  }>();
  const estimates = new Set<string>();
  const provenance = new Map<string, { basis: PoolState['basis']; estimated: boolean }>();
  const own = new Map<string, number>();
  const started = new Set<string>();
  const voided = new Set(rows.filter((r) => r.voided).map((r) => r.id));

  for (const row of sortLedgerRows(rows)) {
    const qty = Math.abs(row.qtyDelta);
    // Движение с нулевым количеством — данные повреждены; молча пропускаем,
    // иначе applyEvent бросит и пересчёт всего товара станет невозможен.
    if (qty === 0 && !row.automatic) continue;

    const itemId = row.itemId ?? '';
    const pool = pools.get(itemId) ?? createPool(opts.initialByItem?.get(itemId) ?? {});

    const direction = row.qtyDelta > 0 ? 'in' : 'out';
    const isReversal = row.reversesMoveId != null;
    const isPaired = !isReversal && direction === 'in' && row.pairMoveId != null;
    // Сторно проводится той же датой и может иметь seq ПОСЛЕ других документов
    // за день. Нельзя дать этим документам израсходовать отменённое поступление.
    const cancelled = row.voided || (row.reversesMoveId && voided.has(row.reversesMoveId));
    const ownBefore = own.get(itemId) ?? 0;
    if (row.isOwn && !cancelled && !isReversal && direction === 'in' &&
        (row.kind === 'opening' || row.kind === 'purchase')) started.add(itemId);
    if (row.automatic && (
      !row.isOwn || cancelled || isReversal || row.pairMoveId || qty === 0 ||
      (row.kind === 'sale'
        ? direction !== 'out' || row.returnOfMoveId
        : row.kind !== 'return_in' || direction !== 'in' || !row.returnOfMoveId)
    )) {
      throw new StockError('wrong_status', 'Нарушена связь складского документа с продажей Ozon.');
    }
    if (row.automatic && row.kind === 'sale' && !started.has(itemId)) {
      throw new StockError(
        'wrong_status',
        `Для продажи Ozon ${row.docDate} требуется начальный остаток или поступление на свой склад.`,
      );
    }
    if (row.automatic && row.kind === 'sale' && (ownBefore < qty || pool.qty < qty)) {
      throw new StockError(
        'wrong_status',
        `После этой операции на дату продажи Ozon ${row.docDate} товара на своём складе не хватит. Проверьте поступления.`,
      );
    }

    let valueKopecks: number | null = null;
    let returnBasis: PoolState['basis'] | undefined;
    let incomingEstimate = row.lineIsEstimated === true;
    const donorCost = isPaired ? provenance.get(row.pairMoveId!) : undefined;
    if (row.returnOfMoveId) {
      const sale = sales.get(row.returnOfMoveId);
      if (!row.automatic || !sale || sale.itemId !== itemId || sale.returned + qty > sale.qty) {
        throw new StockError(
          'wrong_status',
          'Возврат Ozon не соответствует исходной продаже или превышает проданное количество.',
        );
      }
      const before = mulDivRound(sale.value, sale.returned, sale.qty);
      sale.returned += qty;
      valueKopecks = mulDivRound(sale.value, sale.returned, sale.qty) - before;
      returnBasis = sale.basis;
      incomingEstimate = sale.estimated;
    } else if (isReversal) {
      // Правило 1. Fallback на снимок — только если оригинал не попал в выборку
      // (не должно случаться: FK cascade держит их в одной ленте товара).
      const originalDelta =
        computedDelta.get(row.reversesMoveId as string) ?? -row.valueDeltaKopecks;
      // applyEvent даёт valueDelta = -value для расхода и +value для прихода,
      // поэтому знак подбирается так, чтобы сумма с оригиналом была ровно 0.
      valueKopecks = direction === 'out' ? originalDelta : -originalDelta;
    } else if (isPaired) {
      // Правило 4. Расходная нога уже посчитана в этом же проходе: её
      // value_delta отрицательна, приходная забирает её по модулю.
      const donor = computedDelta.get(row.pairMoveId as string);
      if (donor === undefined) {
        // Пара вне выборки — считать по средней нельзя (это создало бы
        // стоимость из воздуха), поэтому берём снимок и громко предупреждаем:
        // реплей запущен по неполному замыканию товаров.
        valueKopecks = row.valueDeltaKopecks;
        warnings.push({
          code: 'pair_unresolved',
          seq: row.seq,
          qty,
          valueKopecks: row.valueDeltaKopecks,
          message:
            'приходная нога не нашла свою расходную (реплей по неполному набору ' +
            'товаров) — взят снимок с диска, Σ по документу может не сойтись в ноль',
        });
      } else {
        valueKopecks = -donor;
      }
    } else if (direction === 'in') {
      // Правило 2.
      valueKopecks = row.lineValueKopecks ?? row.valueDeltaKopecks;
    }
    // Правило 3: для расхода valueKopecks остаётся null — считает пул.

    const applied = applyEvent(pool, {
      docDate: row.docDate,
      seq: row.seq,
      direction,
      qty,
      kind: row.kind,
      reason: row.reason,
      valueKopecks,
      costBasis: returnBasis === 'mixed' ? pool.lastInBasis : returnBasis ?? row.docCostBasis ?? undefined,
      isEstimated: incomingEstimate,
      isReversal,
      isPaired,
      itemId: itemId || undefined,
    });

    // A moving average remains an estimate until the affected pool is fully depleted.
    // Transfers carry the donor's basis even if the first leg exhausted its pool.
    const wasEstimated = estimates.has(itemId);
    const afterEstimated = direction === 'out' ? wasEstimated
      : (pool.qty > 0 && wasEstimated) || (isPaired ? donorCost?.estimated ?? true : incomingEstimate);
    if (donorCost) {
      const basis = pool.qty <= 0 || pool.basis === donorCost.basis ? donorCost.basis : 'mixed';
      applied.pool.basis = basis;
      applied.pool.basisMixed = basis === 'mixed';
      if (basis !== 'mixed') applied.pool.lastInBasis = basis;
    }
    if (cancelled) {
      // У отменённого расхода больше нет непокрытых штук в карантине.
      applied.move.uncoveredQty = 0;
      applied.move.deficitSettledKopecks = 0;
    } else {
      if (row.automatic && row.kind === 'sale') {
        sales.set(row.id, {
          itemId,
          qty,
          returned: 0,
          value: -applied.move.valueDeltaKopecks,
          basis: pool.basis,
          estimated: wasEstimated,
        });
      }
      if (returnBasis === 'mixed' && applied.pool.qty > 0) {
        applied.pool.basis = 'mixed';
        applied.pool.basisMixed = true;
      }
      if (row.isOwn) own.set(itemId, ownBefore + row.qtyDelta);
      if (applied.pool.qty <= 0 || !afterEstimated) estimates.delete(itemId);
      else estimates.add(itemId);
      pools.set(itemId, applied.pool);
      warnings.push(...applied.move.warnings);
    }
    const basisAtMove = direction === 'out' ? pool.basis : applied.pool.basis;
    provenance.set(row.id, { basis: basisAtMove, estimated: afterEstimated });
    computedDelta.set(row.id, applied.move.valueDeltaKopecks);

    moves.push({
      id: row.id,
      itemId,
      valueDeltaKopecks: applied.move.valueDeltaKopecks,
      unitValueKopecks: applied.move.unitValueKopecks,
      uncoveredQty: applied.move.uncoveredQty,
      deficitSettledKopecks: applied.move.deficitSettledKopecks,
      basisAtMove,
      estimatedAtMove: afterEstimated,
      changed:
        applied.move.valueDeltaKopecks !== row.valueDeltaKopecks ||
        applied.move.unitValueKopecks !== row.unitValueKopecks ||
        applied.move.uncoveredQty !== row.uncoveredQty ||
        applied.move.deficitSettledKopecks !== row.deficitSettledKopecks,
    });
  }

  return { pools, moves, warnings };
}

/**
 * Реплей ленты ОДНОГО товара — частный случай replayLedgerMulti.
 * Возвращает итоговый пул и пересчитанные значения его движений.
 */
export function replayLedger(
  rows: readonly LedgerMoveRow[],
  opts: { itemId?: string; initial?: PoolState } = {},
): LedgerReplayResult {
  const key = opts.itemId ?? '';
  const result = replayLedgerMulti(
    rows.map((r) => ({ ...r, itemId: key })),
    opts.initial ? { initialByItem: new Map([[key, opts.initial]]) } : {},
  );
  return {
    pool: result.pools.get(key) ?? createPool(opts.initial ?? {}),
    moves: result.moves,
    warnings: result.warnings,
  };
}

export interface LedgerBatch extends BatchRef {
  itemId: string;
  lineId: string | null;
  qtyIn: number;
}

export interface StockTimelineEntry {
  itemId: string;
  docDate: string;
  qtyDelta: number;
  isOwn: boolean;
}

/** Снимок исходной продажи. Количество уже подтверждённых возвратов включает
 * последующие по дате события, даже если новый возврат заносится задним числом. */
export interface SoldComponent {
  docId: string;
  day: string;
  itemId: string;
  qty: number;
  returned: number;
  components: number;
}

/** Сначала проверяем весь комплект и лишь потом резервируем его для возврата. */
export function reserveKitReturn(
  sales: ReadonlyMap<string, SoldComponent>,
  day: string,
  lines: readonly { itemId: string; qty: number; returnOfMoveId?: string }[],
): boolean {
  const first = sales.get(lines[0]?.returnOfMoveId ?? '');
  if (!first || lines.length !== first.components) return false;
  const matched = new Set<string>();
  for (const line of lines) {
    const sale = sales.get(line.returnOfMoveId ?? '');
    if (!sale || sale.docId !== first.docId || sale.day > day || sale.itemId !== line.itemId ||
        matched.has(line.itemId) || !Number.isSafeInteger(line.qty) || line.qty <= 0 ||
        sale.returned + line.qty > sale.qty ||
        BigInt(line.qty) * BigInt(first.qty) !== BigInt(lines[0].qty) * BigInt(sale.qty)) {
      return false;
    }
    matched.add(line.itemId);
  }
  for (const line of lines) sales.get(line.returnOfMoveId!)!.returned += line.qty;
  return true;
}

/**
 * Максимум для новой продажи в конце каждого дня. Ранее проведённые движения
 * имеют приоритет. Важен минимум после КАЖДОЙ последующей проводки, а не
 * только конечный остаток дня. Вход отсортирован по (doc_date, seq), без сторно.
 */
export function stockAvailability(history: readonly StockTimelineEntry[]) {
  const items = new Map<string, {
    own: number;
    pool: number;
    days: { day: string; low: number; available: number }[];
  }>();
  for (const row of history) {
    if (!items.has(row.itemId)) items.set(row.itemId, { own: 0, pool: 0, days: [] });
    const item = items.get(row.itemId)!;
    if (row.isOwn) item.own += row.qtyDelta;
    item.pool += row.qtyDelta;
    const balance = Math.min(item.own, item.pool);
    const last = item.days.at(-1);
    if (last?.day === row.docDate) {
      last.low = Math.min(last.low, balance);
      last.available = balance;
    } else {
      item.days.push({ day: row.docDate, low: balance, available: balance });
    }
  }
  for (const { days } of items.values()) {
    let future = Infinity;
    for (let i = days.length - 1; i >= 0; i--) {
      days[i].available = Math.min(days[i].available, future);
      future = Math.min(future, days[i].low);
    }
  }
  return (itemId: string, day: string) => {
    const days = items.get(itemId)?.days ?? [];
    let lo = 0;
    let hi = days.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (days[mid].day <= day) lo = mid + 1;
      else hi = mid;
    }
    return days[lo - 1]?.available ?? 0;
  };
}

/** Активные партии одного товара. Новая партия и возврат в закрытую партию
 * добавляются за O(log n), продажа не сортирует всю историю заново. */
class LotQueue {
  private heap: LedgerBatch[] = [];
  private queued = new Set<string>();
  private deficit = 0;

  constructor(private policy: LotPolicy) {}

  receive(batch: LedgerBatch, qty: number) {
    const covered = Math.min(this.deficit, qty);
    this.deficit -= covered;
    batch.qtyLeft += qty - covered;
    if (!batch.qtyLeft || this.queued.has(batch.id)) return;
    this.queued.add(batch.id);
    let i = this.heap.length;
    while (i > 0) {
      const p = Math.floor((i - 1) / 2);
      if (compareLots(this.heap[p], batch, this.policy) <= 0) break;
      this.heap[i] = this.heap[p];
      i = p;
    }
    this.heap[i] = batch;
  }

  private removeFirst() {
    this.queued.delete(this.heap[0].id);
    const tail = this.heap.pop()!;
    if (!this.heap.length) return;
    let i = 0;
    while (2 * i + 1 < this.heap.length) {
      let child = 2 * i + 1;
      if (child + 1 < this.heap.length &&
          compareLots(this.heap[child + 1], this.heap[child], this.policy) < 0) child++;
      if (compareLots(tail, this.heap[child], this.policy) <= 0) break;
      this.heap[i] = this.heap[child];
      i = child;
    }
    this.heap[i] = tail;
  }

  take(qty: number, automatic: boolean): LotAllocEntry[] {
    const alloc: LotAllocEntry[] = [];
    while (qty > 0 && this.heap.length) {
      const first = this.heap[0];
      const take = Math.min(first.qtyLeft, qty);
      if (take) alloc.push({ batchId: first.id, qty: take });
      qty -= take;
      first.qtyLeft -= take;
      if (first.qtyLeft === 0) this.removeFirst();
    }
    if (qty && automatic) {
      throw new StockError('wrong_status', 'Для продажи Ozon не хватает товара в партиях. Проверьте поставки и начальные остатки.');
    }
    this.deficit += qty;
    return alloc;
  }
}

/** Физика партий в том же порядке, что деньги. Внутреннее перемещение не
 * меняет общий пул. Сторно исключает обе ноги из активных остатков. */
export function replayStockLots(
  rows: readonly LedgerMoveRow[],
  batches: readonly LedgerBatch[],
  policy: LotPolicy,
) {
  const byLine = new Map<string, LedgerBatch>();
  const byId = new Map<string, LedgerBatch>();
  for (const batch of batches) {
    if (!batch.lineId) continue;
    const lot = { ...batch, qtyLeft: 0 };
    byLine.set(batch.lineId, lot);
    byId.set(batch.id, lot);
  }
  const queues = new Map<string, LotQueue>();
  const allocations = new Map<string, LotAllocEntry[]>();
  const internal = new Set<string>();
  const cursors = new Map<string, { index: number; offset: number }>();
  for (const row of rows) {
    if (row.pairMoveId && (row.kind === 'transfer' || row.kind === 'accept')) {
      internal.add(row.id);
      internal.add(row.pairMoveId);
    }
  }
  for (const row of sortLedgerRows(rows)) {
    if (row.reversesMoveId || row.voided || internal.has(row.id) || !row.qtyDelta) continue;
    const itemId = row.itemId ?? '';
    let queue = queues.get(itemId);
    if (!queue) {
      queue = new LotQueue(policy);
      queues.set(itemId, queue);
    }
    if (row.qtyDelta < 0) {
      const qty = -row.qtyDelta;
      // Сохраняем фактический подбор, пока он физически возможен. Переключение
      // FEFO/FIFO не должно задним числом менять уже отгруженные партии.
      const saved = row.lotAlloc ?? [];
      const seen = new Set<string>();
      const valid = saved.reduce((sum, a) => sum + a.qty, 0) === qty && saved.every((a) => {
        const lot = byId.get(a.batchId);
        if (seen.has(a.batchId) || !lot || lot.itemId !== itemId ||
            !Number.isInteger(a.qty) || a.qty <= 0 || a.qty > lot.qtyLeft) return false;
        seen.add(a.batchId);
        return true;
      });
      if (valid) {
        for (const a of saved) byId.get(a.batchId)!.qtyLeft -= a.qty;
        allocations.set(row.id, [...saved]);
      } else {
        allocations.set(row.id, queue.take(qty, Boolean(row.automatic)));
      }
    } else if (row.returnOfMoveId) {
      const original = allocations.get(row.returnOfMoveId);
      const cursor = cursors.get(row.returnOfMoveId) ?? { index: 0, offset: 0 };
      const restored: LotAllocEntry[] = [];
      let remaining = row.qtyDelta;
      while (remaining > 0) {
        const part = original?.[cursor.index];
        const batch = part && byId.get(part.batchId);
        if (!part || !batch || batch.itemId !== itemId || cursor.offset >= part.qty) {
          throw new StockError('wrong_status', 'Возврат Ozon не удалось сопоставить с партиями исходной продажи.');
        }
        const qty = Math.min(remaining, part.qty - cursor.offset);
        queue.receive(batch, qty);
        restored.push({ batchId: batch.id, qty });
        remaining -= qty;
        cursor.offset += qty;
        if (cursor.offset === part.qty) {
          cursor.index++;
          cursor.offset = 0;
        }
      }
      cursors.set(row.returnOfMoveId, cursor);
      allocations.set(row.id, restored);
    } else {
      const batch = row.lineId && byLine.get(row.lineId);
      if (!batch || batch.itemId !== itemId || batch.qtyIn !== row.qtyDelta) {
        throw new StockError('wrong_status', 'Партия не соответствует поступлению. Проверьте складской документ.');
      }
      queue.receive(batch, row.qtyDelta);
    }
  }
  return { allocations, batches: byId };
}
