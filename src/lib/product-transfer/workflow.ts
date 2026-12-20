// PURPOSE: State transitions for asynchronous WB operations. Acknowledgement, observation and confirmation are distinct.
import {
  articleKey,
  barcodeList,
  cardIndex,
  duplicateKeys,
  existingCard,
  stockBlock,
  type CardIndex,
} from './compare';
import type { JournalRow, Receipt, StockCheck, TransferSelection } from './model';
import { TransferError } from './validation';
import type { WbCard, WbIssue, WbStockRead } from './wb-client';

export function withEvent(r: Receipt, userId: string, action: string): Receipt {
  return {
    ...r,
    events: [...r.events, { userId, action, at: new Date().toISOString() }].slice(-20),
  };
}

export function prepareReceipts(
  rows: TransferSelection[],
  cards: WbCard[],
  quota: number,
  userId: string,
) {
  const index = cardIndex(cards);
  if (rows.length > quota)
    throw new TransferError('Не хватает свободных карточек WB. Доступно ' + quota + '.', 409);
  if (new Set(rows.map((row) => row.product.id)).size !== rows.length)
    throw new TransferError('Один товар Ozon выбран несколько раз.');
  if (
    rows.some(({ upload }) => upload.variants.length !== 1 || upload.variants[0].sizes.length !== 1)
  )
    throw new TransferError('Ожидается один вариант и один размер на карточку.');
  const seen = duplicateKeys(
    rows.map(({ product, upload }) => ({
      id: product.id,
      vendor: upload.variants[0].vendorCode,
      codes: barcodeList(upload),
    })),
  );
  if (seen.size) throw new TransferError([...seen.values()][0] + '. Проверьте выбранные товары.');
  return rows.map(({ product, upload, photos }) => {
    const v = upload.variants[0];
    const { techSize, wbSize, price } = v.sizes[0];
    const barcodes = barcodeList(upload);
    const existing = existingCard(index, product.offerId, v.vendorCode, [
      ...barcodes,
      ...product.barcodes,
    ]);
    if (existing)
      throw new TransferError(
        'На WB уже есть артикул или баркод «' +
          v.vendorCode +
          '» (№ ' +
          existing.nmId +
          '). Обновите предпросмотр.',
        409,
      );
    return withEvent(
      {
        productId: product.id,
        offerId: product.offerId,
        vendorCode: v.vendorCode,
        title: v.title,
        barcodes,
        price,
        techSize,
        wbSize,
        subjectId: upload.subjectID,
        status: 'submitting',
        message: 'Отправка начата. Если связь прервалась, проверьте WB.',
        hasDocuments: !!v.documents?.items?.length,
        photos,
        media: photos.length ? 'pending' : 'none',
        photoCount: 0,
        submittedAt: new Date().toISOString(),
        events: [],
      },
      userId,
      'Подтверждено создание карточки',
    );
  });
}

const syncWindow = 30 * 60 * 1000;
const clockSkew = 1000; // WB can truncate creation times to seconds.
const validId = (n: number) => Number.isSafeInteger(n) && n > 0;

function timestamp(value?: string) {
  // Do not parse a date without a zone using the server's local time.
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value))
    return NaN;
  return Date.parse(value);
}

// A second tab can see a durable reservation before its writer has received
// WB's response. A status refresh must not advance the revision of that row.
// A write and the optional stock read-back each have 20 s + at most 10 s
// of throttling. Allow for scheduling and a DB commit, then permit recovery.
export function awaitingWrite(r: Receipt, now = Date.now()) {
  const start =
    r.status === 'submitting'
      ? r.submittedAt
      : r.stock?.status === 'sending'
        ? r.stock.at
        : r.media === 'sending'
          ? r.events.at(-1)?.at
          : undefined;
  const since = timestamp(start);
  return Number.isFinite(since) && now - since < 120_000;
}

function sameSize(r: Receipt, size: WbCard['sizes'][number]) {
  if (r.techSize || r.wbSize) return r.techSize === size.techSize && r.wbSize === size.wbSize;
  // For size-free goods WB may fill an empty size with "0".
  return (!size.techSize || size.techSize === '0') && (!size.wbSize || size.wbSize === '0');
}

export function matchingCard(r: Receipt, index: CardIndex, now = Date.now()): WbCard | null {
  // The lookup treats case/space variants as collisions. They are never proof of identity.
  const matching = index.vendors.get(articleKey(r.vendorCode)) ?? [];
  if (r.status === 'rejected' || matching.length !== 1) return null;
  const card = matching[0];
  if (
    card.trash ||
    card.vendorCode !== r.vendorCode ||
    card.subjectId !== r.subjectId ||
    !validId(card.nmId) ||
    card.sizes.length !== 1
  )
    return null;
  const size = card.sizes[0];
  if (!validId(size.chrtId) || !sameSize(r, size)) return null;
  const known = r.nmId !== undefined || r.chrtId !== undefined || r.wbBarcode !== undefined;
  if (known && (r.nmId !== card.nmId || r.chrtId !== size.chrtId)) return null;
  if (!known && r.status === 'created') return null;

  const submitted = timestamp(r.submittedAt);
  if (!Number.isFinite(submitted) || !Number.isFinite(now) || submitted > now) return null;
  if (!known || card.createdAt !== undefined) {
    const created = timestamp(card.createdAt);
    if (
      !Number.isFinite(created) ||
      created < submitted - clockSkew ||
      created > submitted + syncWindow ||
      created > now + clockSkew
    )
      return null;
  }

  const codes = new Set(size.barcodes);
  if (
    !codes.size ||
    codes.size !== size.barcodes.length ||
    size.barcodes.some(
      (code) => !code.trim() || code.trim() !== code || index.ambiguousBarcodes.has(code),
    )
  )
    return null;
  if (r.barcodes.some((code) => !codes.has(code)) || (r.wbBarcode && !codes.has(r.wbBarcode)))
    return null;
  if (!r.barcodes.length && (!r.title || r.title !== card.title)) return null;
  if (known && !r.barcodes.length && !r.wbBarcode) return null;
  if (!known && codes.size !== (r.barcodes.length || 1)) return null;
  return card;
}

function freshIssue(r: Receipt, errors: WbIssue[], now: number) {
  // WB errors are indexed by vendor code, not request ID. Never release an uncertain
  // reservation or credit an error from a preceding attempt with the same article.
  if (r.status !== 'submitted') return;
  const submitted = timestamp(r.submittedAt);
  return errors.find((error) => {
    if (error.vendorCode !== r.vendorCode) return false;
    const updated = timestamp(error.updatedAt);
    return updated > submitted && updated <= now && updated <= submitted + syncWindow;
  });
}

export function reconcile(
  r: Receipt,
  index: CardIndex,
  errors: WbIssue[],
  userId: string,
  now = Date.now(),
): Receipt {
  if (r.status === 'rejected') return r;
  const card = matchingCard(r, index, now);
  if (!card) {
    const collision =
      index.vendors.has(articleKey(r.vendorCode)) ||
      !!r.nmId ||
      !!r.chrtId ||
      !!r.wbBarcode ||
      r.barcodes.some((code) => index.barcodes.has(code));
    const issue = !collision && freshIssue(r, errors, now);
    if (issue)
      return withEvent(
        {
          ...r,
          message: issue.message || 'Ошибка создания. Проверьте данные в WB.',
          status: 'rejected',
        },
        userId,
        'WB отклонил карточку',
      );
    return {
      ...r,
      status: collision ? 'unknown' : r.status,
      message: collision
        ? 'Нет однозначного совпадения с новой карточкой. Проверьте артикул, название, дату, размер, баркод и корзину WB.'
        : now - timestamp(r.submittedAt) >= syncWindow
          ? 'Карточка не появилась за 30 минут. Проверьте каталог и ошибки создания в WB. Повторная отправка заблокирована.'
          : 'Пока нет карточки в каталоге WB. Синхронизация занимает до 30 минут. Повторная отправка заблокирована.',
    };
  }
  const size = card.sizes[0];
  const observed: Receipt = {
    ...r,
    status: 'created',
    nmId: card.nmId,
    chrtId: size.chrtId,
    wbBarcode: r.wbBarcode ?? size.barcodes[0],
    photoCount: card.photos,
    hasVideo: !!card.video,
    documentStatus: card.documentStatus,
    message: 'Карточка создана в WB.',
  };
  const expected = r.photos.length;
  const uploading = r.media === 'sending' || r.media === 'accepted';
  const previouslyBound = r.nmId === card.nmId && r.chrtId === size.chrtId;
  if (card.photos || card.video) {
    // WB media/save replaces the gallery. Credit only our own pending upload to a
    // previously observed empty listing. Another seller-side edit needs manual review.
    const ours = previouslyBound && !card.video && expected > 0 && card.photos >= r.photoCount;
    if (
      r.media === 'manual' &&
      previouslyBound &&
      card.photos === r.photoCount &&
      !!card.video === !!r.hasVideo
    ) {
      observed.message = 'Галерея подтверждена продавцом.';
    } else if (ours && card.photos === expected && (uploading || r.media === 'verified')) {
      observed.media = 'verified';
      observed.message = 'WB показывает все переданные фото.';
    } else if (ours && uploading && card.photos < expected) {
      observed.message =
        'WB показывает ' + card.photos + ' из ' + expected + ' фото. Обновите статус позже.';
    } else {
      observed.media = 'review';
      observed.message = 'На WB уже есть медиа. Проверьте их в кабинете. Замена отключена.';
    }
  } else if (r.media === 'verified' || r.media === 'review' || r.photoCount) {
    observed.media = 'review';
    observed.message = 'Состав фото изменился. Проверьте карточку в WB.';
  } else if (uploading) {
    observed.message = 'Проверяем появление фото. WB ещё не показывает их в карточке.';
  } else if (r.media === 'failed') {
    observed.message = 'WB не принял фотографии. Проверьте ссылки или загрузите фото в кабинете.';
  } else if (expected) {
    observed.message = 'Карточка создана. Осталось передать фотографии.';
  } else {
    observed.message = 'Карточка создана без фотографий. Добавьте их в кабинете WB.';
  }
  if (observed.documentStatus === 'rejected') {
    observed.message =
      'WB не одобрил карточку. ' +
      (card.documentReason ?? 'Проверьте документы, ТН ВЭД и маркировку.');
  }
  if (r.status !== 'created')
    return withEvent(observed, userId, 'WB создал карточку № ' + card.nmId);
  if (r.media !== observed.media && observed.media === 'verified')
    return withEvent(observed, userId, 'WB показывает фото');
  return observed;
}

type Price = {
  nmId: number;
  price: number;
  currency: string;
  discount: number;
  clubDiscount?: number;
};
const validAmount = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 100_000;
const validDiscount = (n: number) => Number.isInteger(n) && n >= 0 && n < 100;

function safePrice(check: StockCheck) {
  return (
    check.currency === 'RUB' &&
    Number.isSafeInteger(check.price) &&
    check.price > 0 &&
    validDiscount(check.discount) &&
    validDiscount(check.clubDiscount)
  );
}

export function compareStock(
  rows: JournalRow[],
  cards: WbCard[],
  prices: Price[],
  stocks: WbStockRead[],
  now = Date.now(),
): StockCheck[] {
  const index = cardIndex(cards);
  return rows.map((row) => {
    const r = row.receipt;
    const reason = stockBlock(row);
    if (reason) throw new TransferError(reason, 409);
    const card = matchingCard(r, index, now);
    if (
      !card ||
      card.galleryUnknown ||
      (r.media === 'manual' ? !!card.video !== !!r.hasVideo : card.video) ||
      !card.photos ||
      card.photos !== r.photoCount ||
      (r.media !== 'manual' && card.photos !== r.photos.length) ||
      card.documentStatus === 'rejected' ||
      card.documentStatus === 'pending' ||
      (r.hasDocuments && card.documentStatus !== 'approved')
    ) {
      throw new TransferError(
        'Карточка «' + r.vendorCode + '» изменилась. Обновите статус WB.',
        409,
      );
    }
    const inventory = stocks.filter((value) => value.chrtId === r.chrtId);
    const offers = prices.filter((value) => value.nmId === r.nmId);
    if (
      (!inventory.length || inventory[0].missing) &&
      now - timestamp(r.submittedAt) < syncWindow
    ) {
      throw new TransferError(
        'WB ещё не показывает остаток «' +
          r.vendorCode +
          '». После отправки карточки подождите 30 минут и повторите проверку.',
        409,
      );
    }
    if (inventory.length !== 1 || offers.length !== 1) {
      throw new TransferError(
        'Для «' +
          r.vendorCode +
          '» пока нет однозначных данных о цене и остатке. Сверьте WB позже.',
        409,
      );
    }
    const stock = inventory[0];
    const price = offers[0];
    const check = {
      id: row.id,
      actual: stock.amount,
      ...(stock.missing && { missing: true as const }),
      price: price.price,
      discount: price.discount,
      clubDiscount: price.clubDiscount === undefined ? 0 : price.clubDiscount,
      currency: price.currency,
    };
    if (!safePrice(check) || !validAmount(check.actual) || (stock.missing && stock.amount !== 0)) {
      throw new TransferError(
        'Проверьте цену в рублях, скидки и остаток «' + r.vendorCode + '» в WB.',
        409,
      );
    }
    return check;
  });
}

export function assertStockUnchanged(current: StockCheck, requested: StockCheck) {
  if (
    !safePrice(current) ||
    current.id !== requested.id ||
    current.actual !== 0 ||
    current.actual !== requested.actual ||
    current.missing !== requested.missing ||
    current.price !== requested.price ||
    current.discount !== requested.discount ||
    current.clubDiscount !== requested.clubDiscount ||
    current.currency !== requested.currency
  )
    throw new TransferError(
      'Цена, скидка или остаток на WB изменились. Можно заполнить только пустой склад с ненулевой ценой.',
      409,
    );
}

export function observedStock(
  r: Receipt,
  observed: WbStockRead | undefined,
  userId: string,
): Receipt {
  if (!r.stock || !['sending', 'review'].includes(r.stock.status)) return r;
  const amount =
    observed && !observed.missing && observed.chrtId === r.chrtId && validAmount(observed.amount)
      ? observed.amount
      : undefined;
  const ok = amount !== undefined && amount > 0 && amount === r.stock.amount;
  const updated: Receipt = {
    ...r,
    stock: {
      ...r.stock,
      status: ok ? 'confirmed' : 'review',
      observed: amount,
      reason: ok ? undefined : 'Количество не подтверждено. Проверьте склад, не повторяйте запись.',
    },
  };
  return withEvent(
    updated,
    userId,
    ok ? 'Склад подтвердил остаток ' + r.stock.amount : 'Нужна сверка остатка',
  );
}
