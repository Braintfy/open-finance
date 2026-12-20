// PURPOSE: Seller-scoped WB catalog, asynchronous card creation, media, prices and FBS inventory.
// Contract: https://dev.wildberries.ru/docs/openapi/item-management
import { z } from 'zod';

import { WbError, WbHttp } from './wb-http';
import { isTransferPhoto } from './wb-photo';

export { WbError } from './wb-http';

export type WbSubject = { id: number; name: string; parent: string };
export type WbCharacteristic = {
  id: number;
  name: string;
  required: boolean;
  type: number;
  maxCount: number;
  unit: string;
  popular?: boolean;
  existNamedField?: boolean;
};
export type WbCard = {
  nmId: number;
  vendorCode: string;
  title?: string;
  subjectId: number;
  subjectName?: string;
  trash: boolean;
  photos: number;
  video?: boolean;
  galleryUnknown?: true;
  createdAt?: string;
  sizes: { chrtId: number; barcodes: string[]; techSize?: string; wbSize?: string }[];
  documentStatus?: 'pending' | 'approved' | 'rejected';
  documentReason?: string;
};
export type WbIssue = { vendorCode: string; message: string; updatedAt?: string };
export type WbDictionary = 'colors' | 'countries' | 'seasons' | 'kinds' | 'vat' | 'tnved';
export type WbStock = { chrtId: number; amount: number };
export type WbStockRead = WbStock & { missing?: true };

const count = z.number().int().safe().nonnegative();
const id = count.positive();
const requiredText = z.string().min(1);
const document = z
  .object({
    type: id,
    number: requiredText,
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    isEndless: z.boolean().optional(),
    productNumber: z.string().optional(),
    tradeName: z.string().optional(),
    applicant: z.string().optional(),
  })
  .strict();
const variant = z
  .object({
    vendorCode: requiredText.max(72),
    title: requiredText.max(60),
    brand: z.string().optional(),
    description: z.string().optional(),
    gtin: z.string().optional(),
    kizMarked: z.boolean().optional(),
    dimensions: z
      .object({
        length: id,
        width: id,
        height: id,
        weightBrutto: z.number().finite().positive().multipleOf(0.001),
      })
      .strict(),
    characteristics: z.array(
      z
        .object({
          id,
          value: z.union([z.number().finite(), z.array(requiredText).min(1)]),
        })
        .strict(),
    ),
    sizes: z
      .array(
        z
          .object({
            techSize: z.string().optional(),
            wbSize: z.string().optional(),
            price: id,
            skus: z.array(requiredText).min(1).optional(),
          })
          .strict(),
      )
      .min(1),
    documents: z
      .object({
        items: z.array(document).optional(),
        excludeDocuments: z.boolean().optional(),
      })
      .strict()
      .refine((docs) => (docs.excludeDocuments ? !docs.items?.length : !!docs.items?.length))
      .optional(),
  })
  .strict();
export const wbUploadSchema = z
  .object({
    subjectID: id,
    variants: z.array(variant).min(1).max(30),
  })
  .strict();
export type WbDocument = z.infer<typeof document>;
export type WbUpload = z.infer<typeof wbUploadSchema>;

const subject = z.object({ subjectID: id, subjectName: requiredText, parentName: z.string() });
const characteristic = z.object({
  charcID: id,
  subjectID: id.optional(),
  name: requiredText,
  required: z.boolean(),
  charcType: count,
  maxCount: count,
  unitName: z.string().nullish(),
  popular: z.boolean().optional(),
  existNamedField: z.boolean().optional(),
});
const card = z.object({
  nmID: id,
  subjectID: id,
  vendorCode: z.string(),
  title: z.string().nullish(),
  subjectName: z.string().optional(),
  createdAt: z.string().optional(),
  photos: z.array(z.unknown()).nullish(),
  video: z.string().nullish(),
  sizes: z.array(
    z.object({
      chrtID: id,
      skus: z.array(z.string()).nullable(),
      techSize: z.string().nullish(),
      wbSize: z.string().nullish(),
    }),
  ),
  documents: z
    .object({
      overallVerdict: z
        .object({
          status: count.nullish(),
          isFullyChecked: z.boolean().optional(),
          reason: z.string().nullish(),
          createdAt: z.string().optional(),
        })
        .nullish(),
    })
    .nullish(),
});
const cardPageSize = 100;
const maxCards = 50_000;
// Two terminating pages are needed if both the live catalog and trash end on a full page.
const maxCardPages = Math.floor(maxCards / cardPageSize) + 2;
const cardScanMs = 10 * 60 * 1000; // 500 active pages take over six minutes at 80 requests/min.
const cardPage = z.object({
  cards: z.array(card).max(cardPageSize).nullable(),
  cursor: z.object({
    total: count,
    updatedAt: z.string().optional(),
    trashedAt: z.string().optional(),
    nmID: count.optional(),
  }),
});
const errorPage = z.object({
  items: z
    .array(
      z.object({
        updatedAt: z.string().optional(),
        errors: z.record(z.array(z.string())),
      }),
    )
    .max(100)
    .nullable(),
  cursor: z.object({
    next: z.boolean(),
    updatedAt: z.string().optional(),
    batchUUID: z.string().optional(),
  }),
});
const stock = z.object({ chrtId: id, amount: count });
const success = z.object({ error: z.literal(false) });

function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new WbError('Формат ответа WB изменился. Сверка остановлена.');
  return parsed.data;
}

function unwrap<T extends z.ZodTypeAny>(schema: T, response: unknown): z.infer<T> {
  return parse(success.extend({ data: schema }), response).data;
}

function checkIds(ids: number[]) {
  if (
    ids.length < 1 ||
    ids.length > 1000 ||
    new Set(ids).size !== ids.length ||
    ids.some((value) => !id.safeParse(value).success)
  ) {
    throw new WbError('Нужно от 1 до 1000 уникальных идентификаторов WB.', 400);
  }
}

function partial(): never {
  throw new WbError('WB вернул неполный список. Повторите сверку перед экспортом.');
}

const rejectionReasons = new Map([
  ['tnved_missing', 'Укажите код ТН ВЭД.'],
  ['supplier_inn_missing', 'Укажите ИНН продавца.'],
  ['supplier_not_registered', 'WB не нашёл продавца в реестре.'],
  ['supplier_inactive', 'Проверьте статус продавца в реестре.'],
  ['product_group_not_registered', 'Добавьте товарную группу в системе маркировки.'],
  ['kiz_required', 'WB требует код маркировки «Честный знак».'],
  ['kiz_certificate_missing', 'Подтвердите нанесение маркировки.'],
]);

// An individual permit verdict is not the overall listing decision. Incomplete checks may
// still show a previous status (WB guide 01a10373-573a-7830-9dd4-56c80fc1a096).
function verdict(row: z.infer<typeof card>): Pick<WbCard, 'documentStatus' | 'documentReason'> {
  if (!row.documents) return {};
  const decision = row.documents.overallVerdict;
  if (
    !decision ||
    decision.isFullyChecked === false ||
    (row.createdAt &&
      decision.createdAt &&
      Date.parse(decision.createdAt) < Date.parse(row.createdAt))
  ) {
    return { documentStatus: 'pending' };
  }
  if (decision.status === 1) return { documentStatus: 'approved' };
  if (decision.status !== 2) return { documentStatus: 'pending' };
  const reason = decision.reason ?? '';
  return {
    documentStatus: 'rejected',
    documentReason:
      rejectionReasons.get(reason) ?? (/^[a-z0-9_-]{1,64}$/i.test(reason) ? reason : undefined),
  };
}

function toCard(row: z.infer<typeof card>, trash: boolean, confirmedWithoutPhotos = false): WbCard {
  return {
    nmId: row.nmID,
    vendorCode: row.vendorCode,
    title: row.title ?? undefined,
    subjectId: row.subjectID,
    subjectName: row.subjectName,
    trash,
    photos: row.photos?.length ?? 0,
    video: !!row.video,
    ...(row.photos === undefined && !confirmedWithoutPhotos && { galleryUnknown: true as const }),
    createdAt: row.createdAt,
    sizes: row.sizes.map((item) => ({
      chrtId: item.chrtID,
      barcodes: item.skus ?? [],
      techSize: item.techSize ?? undefined,
      wbSize: item.wbSize ?? undefined,
    })),
    ...verdict(row),
  };
}

function confirmWrite(response: unknown) {
  if (!success.safeParse(response).success) {
    throw new WbError('WB не подтвердил операцию. Сверьте состояние в кабинете.', 502, true);
  }
}

export class WbClient {
  readonly #http: WbHttp;
  constructor(token: string) {
    this.#http = new WbHttp(token);
  }

  get permissions() {
    return this.#http.permissions;
  }

  async seller() {
    const data = parse(
      z.object({ sid: requiredText, name: z.string(), tradeMark: z.string().nullish() }),
      await this.#http.call('seller', '/api/v1/seller-info'),
    );
    return { id: data.sid, name: data.tradeMark || data.name };
  }

  async checkContent() {
    unwrap(
      z.array(subject),
      await this.#http.call('content', '/content/v2/object/all?locale=ru&limit=1&offset=0'),
    );
  }

  async subjects(search = ''): Promise<WbSubject[]> {
    const params = new URLSearchParams({ locale: 'ru', limit: '1000' });
    if (search.trim()) params.set('name', search.trim());
    const result = new Map<number, WbSubject>();
    for (let offset = 0; offset < 50_000; offset += 1000) {
      params.set('offset', String(offset));
      const data = unwrap(
        z.array(subject).max(1000),
        await this.#http.call('content', '/content/v2/object/all?' + params),
      );
      for (const row of data) {
        if (result.has(row.subjectID)) partial();
        result.set(row.subjectID, {
          id: row.subjectID,
          name: row.subjectName,
          parent: row.parentName,
        });
      }
      if (data.length < 1000) return [...result.values()];
    }
    partial();
  }

  async characteristics(subjectId: number): Promise<WbCharacteristic[]> {
    checkIds([subjectId]);
    const rows = unwrap(
      z.array(characteristic),
      await this.#http.call('content', `/content/v2/object/charcs/${subjectId}?locale=ru`),
    );
    return rows.map((row) => {
      if (row.subjectID !== undefined && row.subjectID !== subjectId) partial();
      return {
        id: row.charcID,
        name: row.name,
        type: row.charcType,
        required: row.required,
        maxCount: row.maxCount,
        unit: row.unitName ?? '',
        popular: row.popular,
        existNamedField: row.existNamedField,
      };
    });
  }

  async tnved(subjectId: number) {
    checkIds([subjectId]);
    return unwrap(
      z.array(z.object({ tnved: requiredText, isKiz: z.boolean() })),
      await this.#http.call(
        'content',
        `/content/v2/directory/tnved?subjectID=${subjectId}&locale=ru`,
      ),
    );
  }

  async dictionary(key: WbDictionary, subjectId?: number): Promise<string[]> {
    if (key === 'tnved' && subjectId) return (await this.tnved(subjectId)).map((row) => row.tnved);
    if (!['colors', 'countries', 'seasons', 'kinds', 'vat'].includes(key)) {
      throw new WbError('Неизвестный справочник или не выбран предмет WB.', 400);
    }
    const raw = await this.#http.call('dictionary', `/content/v2/directory/${key}?locale=ru`);
    return key === 'colors' || key === 'countries'
      ? unwrap(z.array(z.object({ name: requiredText })), raw).map((row) => row.name)
      : unwrap(z.array(requiredText), raw);
  }

  async #findGalleryCard(nmId: number, withPhoto: -1 | 2) {
    const settings = {
      cursor: { limit: cardPageSize },
      filter: { textSearch: String(nmId), withPhoto },
    };
    const data = parse(
      cardPage,
      await this.#http.call('cards', '/content/v2/get/cards/list?locale=ru', { settings }),
    );
    const rows = data.cards ?? [];
    if (data.cursor.total !== rows.length) partial();
    if (rows.length === 1 && rows[0].nmID === nmId) return toCard(rows[0], false, withPhoto === 2);
  }

  // Re-check a previously observed nmID immediately before media/save. A newly
  // created card may not yet be in the search index. Fall back to a full read.
  async galleryCards(nmId: number) {
    checkIds([nmId]);
    const exact = await this.#findGalleryCard(nmId, -1);
    const rows = exact ? [exact] : await this.cards();
    const index = rows.findIndex((row) => row.nmId === nmId && !row.trash);
    const target = rows[index];
    if (target?.galleryUnknown && !target.video) {
      // Since 16 June 2026, both 0 and -1 include cards with photos. Only 2 confirms absence.
      // https://dev.wildberries.ru/knowledge-base/articles/01a10373-58cd-7698-b5e3-9d6f6425ca45
      const checked = await this.#findGalleryCard(nmId, 2);
      if (
        checked &&
        checked.vendorCode === target.vendorCode &&
        checked.subjectId === target.subjectId
      )
        rows[index] = checked;
    }
    return rows;
  }

  // WB excludes trashed cards from /list, but they still consume quota and can collide.
  async cards(): Promise<WbCard[]> {
    const cards: WbCard[] = [];
    const seen = new Set<number>();
    const deadline = Date.now() + cardScanMs;
    let pages = 0;
    for (const trash of [false, true]) {
      const time = trash ? 'trashedAt' : 'updatedAt';
      const path = trash ? 'trash' : 'list';
      const cursor: Record<string, string | number> = { limit: cardPageSize };
      const cursors = new Set<string>();
      for (;;) {
        if (++pages > maxCardPages || Date.now() >= deadline) partial();
        const settings = {
          cursor,
          sort: { ascending: true },
          filter: trash ? undefined : { withPhoto: -1 },
        };
        const response = parse(
          cardPage,
          await this.#http.call(
            trash ? 'content' : 'cards',
            `/content/v2/get/cards/${path}?locale=ru`,
            { settings },
          ),
        );
        const rows = response.cards ?? [];
        if (Date.now() >= deadline || response.cursor.total !== rows.length) partial();
        if (seen.size + rows.length > maxCards)
          throw new WbError(
            'В магазине WB больше 50 000 карточек с учётом корзины. Сверка остановлена.',
            409,
          );
        for (const row of rows) {
          if (seen.has(row.nmID)) partial();
          seen.add(row.nmID);
          cards.push(toCard(row, trash));
        }
        if (rows.length < cardPageSize) break;
        const timestamp = response.cursor[time];
        const lastId = response.cursor.nmID;
        const next = timestamp + ':' + lastId;
        if (!timestamp || !lastId || cursors.has(next)) partial();
        cursors.add(next);
        cursor[time] = timestamp;
        cursor.nmID = lastId;
      }
    }
    return cards;
  }

  // GET /content/v2/cards/limits, https://dev.wildberries.ru/docs/openapi/item-management
  // Both limits are capacities. Subtract every active AND trashed card exactly once.
  async quota(cards?: WbCard[]): Promise<number> {
    const existing = cards ?? (await this.cards());
    const limits = unwrap(
      z.object({ freeLimits: count, paidLimits: count }),
      await this.#http.call('checks', '/content/v2/cards/limits'),
    );
    return Math.max(0, limits.freeLimits + limits.paidLimits - existing.length);
  }

  // HTTP 200 confirms submission only. WB can take up to 30 min to sync a new listing.
  async create(payload: WbUpload[]): Promise<void> {
    const checked = z.array(wbUploadSchema).min(1).max(100).safeParse(payload);
    if (!checked.success)
      throw new WbError('Проверьте параметры карточек WB и размер партии (до 100).', 400);
    confirmWrite(await this.#http.call('create', '/content/v2/cards/upload', checked.data, 'POST'));
  }

  async errors(): Promise<WbIssue[]> {
    const result: WbIssue[] = [];
    const cursor: Record<string, string | number> = { limit: 100 };
    const seen = new Set<string>();
    const started = Date.now();
    while (seen.size < 500 && Date.now() - started <= 100_000) {
      const response = unwrap(
        errorPage,
        await this.#http.call('checks', '/content/v2/cards/error/list?locale=ru', {
          cursor,
          order: { ascending: true },
        }),
      );
      for (const item of response.items ?? []) {
        for (const [vendorCode, errors] of Object.entries(item.errors)) {
          if (result.length >= 50_000) partial();
          result.push({
            vendorCode,
            message: this.#http.safeMessage(errors.join(' · ')),
            updatedAt: item.updatedAt,
          });
        }
      }
      const { next, updatedAt, batchUUID } = response.cursor;
      if (!next) return result;
      if (!updatedAt || !batchUUID || seen.has(batchUUID)) partial();
      seen.add(batchUUID);
      Object.assign(cursor, { updatedAt, batchUUID });
    }
    partial();
  }

  // This endpoint replaces ALL existing media. Caller must verify a newly created, empty card.
  async saveMedia(nmId: number, photos: string[]): Promise<void> {
    checkIds([nmId]);
    if (photos.length < 1 || photos.length > 30 || !photos.every(isTransferPhoto)) {
      throw new WbError('Для WB выберите от 1 до 30 прямых ссылок на фотографии Ozon.', 400);
    }
    confirmWrite(
      await this.#http.call('media', '/content/v3/media/save', { nmId, data: photos }, 'POST'),
    );
  }

  async getPrices(nmIds: number[]) {
    checkIds(nmIds);
    const response = unwrap(
      z.object({
        listGoods: z.array(
          z.object({
            nmID: id,
            currencyIsoCode4217: requiredText,
            discount: count.max(100),
            clubDiscount: count.max(100).optional(),
            sizes: z.array(z.object({ price: z.number().nonnegative().finite() })).min(1),
          }),
        ),
      }),
      await this.#http.call('prices', '/api/v2/list/goods/filter', { nmList: nmIds }),
    );
    const requested = new Set(nmIds);
    return response.listGoods.map((item) => {
      if (!requested.delete(item.nmID)) partial();
      const price = item.sizes[0].price;
      if (!item.sizes.every((row) => row.price === price)) {
        throw new WbError(
          'На WB у размеров разные цены. Проверьте их перед публикацией остатков.',
          409,
        );
      }
      return {
        nmId: item.nmID,
        price,
        discount: item.discount,
        clubDiscount: item.clubDiscount,
        currency: item.currencyIsoCode4217,
      };
    });
  }

  async warehouses(): Promise<{ id: number; name: string }[]> {
    const rows = parse(
      z.array(
        z.object({
          id,
          name: requiredText,
          deliveryType: id,
          isDeleting: z.boolean(),
          isProcessing: z.boolean(),
        }),
      ),
      await this.#http.call('marketplace', '/api/v3/warehouses'),
    );
    return rows
      .filter((row) => row.deliveryType === 1 && !row.isDeleting && !row.isProcessing)
      .map(({ id, name }) => ({ id, name }));
  }

  async readStocks(warehouseId: number, chrtIds: number[]): Promise<WbStockRead[]> {
    checkIds([warehouseId]);
    checkIds(chrtIds);
    const { stocks } = parse(
      z.object({ stocks: z.array(stock) }),
      await this.#http.call('marketplace', '/api/v3/stocks/' + warehouseId, { chrtIds }),
    );
    const requested = new Set(chrtIds);
    for (const item of stocks) if (!requested.delete(item.chrtId)) partial();
    // An unlisted size has no inventory row. Never equate this with a confirmed zero write.
    return [
      ...stocks,
      ...Array.from(requested, (chrtId) => ({ chrtId, amount: 0, missing: true as const })),
    ];
  }

  async setStocks(warehouseId: number, stocks: WbStock[]): Promise<void> {
    checkIds([warehouseId]);
    checkIds(stocks.map((row) => row.chrtId));
    const checked = z
      .array(stock.extend({ amount: count.max(100_000) }).strict())
      .safeParse(stocks);
    if (!checked.success) throw new WbError('Введите целое количество от 0 до 100 000.', 400);
    // Verify by readStocks after writing. A 204 alone is not proof of the resulting amount.
    await this.#http.call(
      'marketplace',
      '/api/v3/stocks/' + warehouseId,
      { stocks: checked.data },
      'PUT',
    );
  }
}
