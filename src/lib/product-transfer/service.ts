// PURPOSE: Server orchestration. Rebuild a reviewed batch, reserve it before sending and reconcile each operation by reading WB.
import { isDeepStrictEqual } from 'node:util';
import { articleKey, cardIndex, editFor, stockBlock } from './compare';
import { requirementReader } from './directory';
import { canConfirmGallery, type JournalRow, type TransferSelection } from './model';
import { planProduct } from './planner';
import {
  getTransfers,
  loadDraft,
  reserve,
  saveReceipts,
  stale,
  type DraftScope,
  type PairScope,
} from './queries';
import { isFresh } from './snapshot';
import { TransferError, type RevisionRef, type StockRequest } from './validation';
import { WbClient, WbError } from './wb-client';
import {
  assertStockUnchanged,
  awaitingWrite,
  compareStock,
  matchingCard,
  observedStock,
  prepareReceipts,
  reconcile,
  withEvent,
} from './workflow';

export function todayMoscow() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date());
}

function checkWritable(wb: WbClient, stocks = false) {
  const p = wb.permissions;
  if (p?.readOnly || (p && !p.content))
    throw new TransferError('Для экспорта нужен токен WB с правом записи в «Контент».', 403);
  if (stocks && p && (!p.marketplace || !p.prices))
    throw new TransferError('Для склада нужны права WB «Маркетплейс» и «Цены и скидки».', 403);
}
function failedWrite(error: unknown) {
  return error instanceof WbError && !error.uncertain;
}
function writeMessage(error: unknown) {
  return error instanceof WbError
    ? error.message
    : 'Ответ WB не подтверждён. Сверьте статус перед продолжением.';
}

export async function publish(
  wb: WbClient,
  scope: DraftScope,
  revision: number,
  rows: TransferSelection[],
) {
  checkWritable(wb);
  const saved = await loadDraft(scope);
  if (saved.revision !== revision) stale();
  const requirements = requirementReader(wb);
  const today = todayMoscow();
  const payload = [];
  for (const row of rows) {
    if (!isFresh(scope, row))
      throw new TransferError('Данные Ozon устарели. Загрузите каталог заново.', 409);
    const edit = editFor(row, saved.draft);
    if (!edit.subjectId || !isDeepStrictEqual(JSON.parse(JSON.stringify(edit)), row.edit)) stale();
    const plan = planProduct(row.product, edit, await requirements(edit.subjectId), today);
    if (
      !plan.upload ||
      plan.issues.length ||
      !isDeepStrictEqual(JSON.parse(JSON.stringify(plan.upload)), row.upload) ||
      !isDeepStrictEqual(plan.photos, row.photos)
    ) {
      throw new TransferError(
        'Поля WB для «' + row.product.offerId + '» изменились. Повторите предпросмотр.',
        409,
      );
    }
    payload.push(plan.upload);
  }
  const cards = await wb.cards();
  const receipts = prepareReceipts(rows, cards, await wb.quota(cards), scope.userId);
  const staged = await reserve(
    scope,
    revision,
    receipts,
    new Map(rows.map((row) => [row.product.id, row.rejectedRevision])),
  );
  let outcome: 'submitted' | 'rejected' | 'unknown' = 'submitted';
  let message = 'WB принял запрос. Дождитесь появления артикула WB.';
  try {
    await wb.create(payload);
  } catch (error) {
    outcome = failedWrite(error) ? 'rejected' : 'unknown';
    message = writeMessage(error);
  }
  // If this DB commit fails, the durable reservation remains recoverable via check().
  return saveReceipts(
    scope,
    staged.map((row) => ({
      ...row,
      receipt: withEvent({ ...row.receipt, status: outcome, message }, scope.userId, message),
    })),
  );
}

export async function check(wb: WbClient, scope: PairScope, refs: RevisionRef[]) {
  const rows = await getTransfers(scope, refs);
  const eligible = rows.filter(
    ({ receipt }) => !awaitingWrite(receipt) && receipt.status !== 'rejected',
  );
  if (!eligible.length) return rows;
  const cards = cardIndex(await wb.cards());
  const pending = eligible.some(
    ({ receipt: r }) =>
      r.status === 'submitted' && !r.nmId && !cards.vendors.has(articleKey(r.vendorCode)),
  );
  const errors = pending ? await wb.errors() : [];
  const updates = eligible.map((row) => ({
    ...row,
    receipt: reconcile(row.receipt, cards, errors, scope.userId),
  }));
  const changed = updates.filter(
    (row, i) => !isDeepStrictEqual(JSON.parse(JSON.stringify(row.receipt)), eligible[i].receipt),
  );
  if (!changed.length) return rows;
  const written = await saveReceipts(scope, changed);
  return rows.map((row) => written.find((v) => v.id === row.id) ?? row);
}

export async function media(wb: WbClient, scope: PairScope, ref: RevisionRef) {
  checkWritable(wb);
  const [row] = await getTransfers(scope, [ref]);
  const r = row.receipt;
  if (
    r.status !== 'created' ||
    !r.nmId ||
    !r.photos.length ||
    !['pending', 'failed'].includes(r.media)
  )
    throw new TransferError('Повторная отправка фото отключена. Обновите статус WB.', 409);
  const card = matchingCard(r, cardIndex(await wb.galleryCards(r.nmId)));
  if (card?.galleryUnknown)
    throw new TransferError(
      'WB не подтвердил, что галерея пуста. Сначала проверьте фотографии в кабинете.',
      409,
    );
  if (!card || card.photos || card.video)
    throw new TransferError(
      'Фото или видео уже есть либо карточка изменилась. Замена отключена.',
      409,
    );
  const [locked] = await saveReceipts(scope, [
    {
      ...row,
      receipt: withEvent(
        { ...r, media: 'sending', message: 'Загрузка фото в WB.' },
        scope.userId,
        'Передача фото подтверждена',
      ),
    },
  ]);
  let state: 'accepted' | 'failed' | 'sending' = 'accepted';
  let message = 'Фото переданы. Проверьте их появление в WB.';
  try {
    await wb.saveMedia(r.nmId, r.photos);
  } catch (error) {
    state = failedWrite(error) ? 'failed' : 'sending';
    message = writeMessage(error);
  }
  return saveReceipts(scope, [
    {
      ...locked,
      receipt: withEvent({ ...locked.receipt, media: state, message }, scope.userId, message),
    },
  ]);
}

// Explicit seller attestation for a gallery completed in the WB cabinet. This never writes media.
export async function confirmGallery(
  wb: WbClient,
  scope: PairScope,
  ref: RevisionRef & { nmId: number; photoCount: number },
) {
  const [row] = await getTransfers(scope, [ref]);
  const r = row.receipt;
  if (
    !canConfirmGallery(r) ||
    r.nmId !== ref.nmId ||
    !r.photoCount ||
    r.photoCount !== ref.photoCount
  )
    stale();
  const card = matchingCard(r, cardIndex(await wb.cards()));
  if (
    !card ||
    card.galleryUnknown ||
    card.photos !== r.photoCount ||
    !!card.video !== !!r.hasVideo
  ) {
    throw new TransferError(
      'Галерея или карточка изменились. Сверьте WB и проверьте фотографии заново.',
      409,
    );
  }
  return saveReceipts(scope, [
    {
      ...row,
      receipt: withEvent(
        {
          ...r,
          media: 'manual',
          message: 'Галерея подтверждена продавцом.',
          documentStatus: card.documentStatus,
        },
        scope.userId,
        'Продавец подтвердил галерею WB № ' + r.nmId + ' · фото ' + r.photoCount,
      ),
    },
  ]);
}

async function inspectStock(wb: WbClient, rows: JournalRow[], warehouseId: number) {
  checkWritable(wb, true);
  for (const row of rows) {
    const reason = stockBlock(row);
    if (reason) throw new TransferError(reason, 409);
  }
  const warehouse = (await wb.warehouses()).find((w) => w.id === warehouseId);
  if (!warehouse) throw new TransferError('Выберите доступный склад продавца FBS.', 409);
  const cards = await wb.cards();
  const prices = await wb.getPrices(rows.map((r) => r.receipt.nmId!));
  const stocks = await wb.readStocks(
    warehouseId,
    rows.map((r) => r.receipt.chrtId!),
  );
  return { warehouse, checks: compareStock(rows, cards, prices, stocks) };
}

export async function checkStock(
  wb: WbClient,
  scope: PairScope,
  warehouse: number,
  refs: RevisionRef[],
) {
  return inspectStock(wb, await getTransfers(scope, refs), warehouse);
}

export async function stock(
  wb: WbClient,
  scope: PairScope,
  warehouseId: number,
  refs: StockRequest[],
) {
  const rows = await getTransfers(scope, refs);
  const { warehouse, checks } = await inspectStock(wb, rows, warehouseId);
  const changes = rows.map((row, i) => {
    const requested = refs[i];
    const current = checks[i];
    assertStockUnchanged(current, requested);
    return { chrtId: row.receipt.chrtId!, amount: requested.amount };
  });
  const locked = await saveReceipts(
    scope,
    rows.map((row, i) => ({
      ...row,
      receipt: withEvent(
        {
          ...row.receipt,
          stock: {
            warehouseId,
            warehouseName: warehouse.name,
            amount: changes[i].amount,
            status: 'sending',
            at: new Date().toISOString(),
            before: 0,
          },
        },
        scope.userId,
        'Подтверждён остаток ' + changes[i].amount + ' на складе «' + warehouse.name + '»',
      ),
    })),
  );
  try {
    await wb.setStocks(warehouseId, changes);
  } catch (error) {
    if (!failedWrite(error)) return readBack(wb, scope, warehouseId, locked);
    const status = 'failed';
    return saveReceipts(
      scope,
      locked.map((row) => ({
        ...row,
        receipt: withEvent(
          { ...row.receipt, stock: { ...row.receipt.stock!, status, reason: writeMessage(error) } },
          scope.userId,
          writeMessage(error),
        ),
      })),
    );
  }
  // An acknowledgement from WB can arrive before the stock actually changes.
  return readBack(wb, scope, warehouseId, locked);
}

async function readBack(wb: WbClient, scope: PairScope, warehouseId: number, rows: JournalRow[]) {
  const amounts = await wb
    .readStocks(
      warehouseId,
      rows.map((r) => r.receipt.chrtId!),
    )
    .catch(() => []);
  return saveReceipts(
    scope,
    rows.map((row) => ({
      ...row,
      receipt: observedStock(
        row.receipt,
        amounts.find((s) => s.chrtId === row.receipt.chrtId),
        scope.userId,
      ),
    })),
  );
}

export async function verifyStock(wb: WbClient, scope: PairScope, ref: RevisionRef) {
  const [row] = await getTransfers(scope, [ref]);
  const change = row.receipt.stock;
  if (awaitingWrite(row.receipt))
    throw new TransferError('Идёт отправка остатков. Повторите сверку через две минуты.', 409);
  if (!change || !['sending', 'review'].includes(change.status))
    throw new TransferError('Нет неподтверждённого остатка.');
  return readBack(wb, scope, change.warehouseId, [row]);
}
