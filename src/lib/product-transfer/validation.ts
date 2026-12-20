// PURPOSE: Strict input boundaries for a private seller tool. No tenant identity or API hosts in requests.
import { z } from 'zod';
import { MAX_BATCH, MAX_TEMPLATES, MAX_TRANSFER_BYTES, type CatalogItem } from './model';
import { wbUploadSchema } from './wb-client';
import { noPermits } from './documents';
import { isTransferPhoto } from './wb-photo';

export class TransferError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'TransferError';
  }
}

const uuid = z.string().uuid();
const integer = z.number().int().safe().positive();
const revision = z.number().int().nonnegative().max(2147483646);
const clean = z
  .string()
  .max(100000)
  .refine((v) => !v.includes('\0'));
const fieldName = z
  .string()
  .regex(
    /^(?:title|vendorCode|brand|description|price|barcode|length|width|height|weight|techSize|wbSize|gtin|kizMarked|c[1-9]\d{0,12}|doc[A-Z][A-Za-z]{1,25}\d{0,2})$/,
  );
const values = z.record(fieldName, clean).refine((o) => Object.keys(o).length <= 1000);
const appliedValues = values.refine((o) =>
  Object.keys(o).every(
    (key) =>
      !['barcode', 'vendorCode', 'gtin', 'kizMarked'].includes(key) &&
      !(key.startsWith('docType') && o[key].trim() === noPermits),
  ),
);
const templateValues = appliedValues.refine((o) => Object.values(o).some((v) => v.trim()));
const photos = z.array(z.string().max(2048).refine(isTransferPhoto)).max(30);
const edit = z
  .object({
    subjectId: integer.optional(),
    manual: values,
    template: appliedValues,
    replace: z.boolean().optional(),
    templateName: z.string().trim().min(1).max(80).optional(),
    photos: photos.optional(),
  })
  .strict();
const template = z
  .object({
    id: uuid,
    name: z.string().trim().min(1).max(80),
    subjectId: integer,
    values: templateValues,
    replace: z.boolean(),
  })
  .strict();
const draft = z
  .object({
    templates: z
      .array(template)
      .max(MAX_TEMPLATES)
      .refine((all) => new Set(all.map((t) => t.id)).size === all.length),
    edits: z.record(z.string().regex(/^[1-9]\d{0,18}$/), edit),
    subjects: z.record(
      z.string().regex(/^(?:[0-9]{1,20}:[0-9]{1,20}|product-[0-9]{1,20})$/),
      integer,
    ),
  })
  .strict();
const pair = { ozonId: uuid, wbId: uuid };
const inWorkspace = { ...pair, workspaceId: uuid };
const row = z.object({ id: uuid, revision: integer }).strict();
const rows = z
  .array(row)
  .min(1)
  .max(MAX_BATCH)
  .refine((v) => new Set(v.map((r) => r.id)).size === v.length);
const quantity = z.number().int().min(0).max(100000);
const selection = z
  .object({
    // Verify the exact, server-issued Ozon snapshot before accessing ANY of its properties.
    product: z.custom<CatalogItem['product']>(
      (v) => !!v && typeof v === 'object' && !Array.isArray(v),
    ),
    proof: z.string().max(90),
    edit,
    upload: wbUploadSchema,
    photos,
    rejectedRevision: integer.optional(),
  })
  .strict();
const stock = row
  .extend({
    amount: quantity.positive(),
    actual: quantity,
    missing: z.literal(true).optional(),
    price: z.number().positive().finite(),
    discount: z.number().min(0).max(100),
    clubDiscount: z.number().min(0).max(100),
    currency: z.literal('RUB'),
  })
  .strict();

export const transferRequest = z
  .discriminatedUnion('action', [
    z
      .object({
        action: z.literal('connect'),
        token: z.string().trim().min(12).max(16384),
        name: z.string().trim().max(120),
        accountId: uuid.optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal('catalog'),
        ozonId: uuid,
        cursor: z.string().max(2048).optional(),
      })
      .strict(),
    z.object({ action: z.literal('draft'), ...inWorkspace }).strict(),
    z.object({ action: z.literal('save'), ...inWorkspace, draft, revision }).strict(),
    z.object({ action: z.literal('preview'), wbId: uuid }).strict(),
    z.object({ action: z.literal('subject'), wbId: uuid, subjectId: integer }).strict(),
    z
      .object({
        action: z.literal('publish'),
        ...inWorkspace,
        confirmed: z.literal(true),
        codesConfirmed: z.literal(true).optional(),
        revision,
        rows: z.array(selection).min(1).max(MAX_BATCH),
      })
      .strict(),
    z.object({ action: z.literal('journal'), ...pair, after: uuid.optional() }).strict(),
    z.object({ action: z.literal('check'), ...pair, rows }).strict(),
    z
      .object({ action: z.literal('media'), ...pair, ...row.shape, confirmed: z.literal(true) })
      .strict(),
    z
      .object({
        action: z.literal('confirmGallery'),
        ...pair,
        ...row.shape,
        nmId: integer,
        photoCount: integer,
        confirmed: z.literal(true),
      })
      .strict(),
    z.object({ action: z.literal('warehouses'), ...pair }).strict(),
    z.object({ action: z.literal('checkStock'), ...pair, warehouseId: integer, rows }).strict(),
    z
      .object({
        action: z.literal('stock'),
        ...pair,
        warehouseId: integer,
        confirmed: z.literal(true),
        rows: z
          .array(stock)
          .min(1)
          .max(MAX_BATCH)
          .refine((v) => new Set(v.map((r) => r.id)).size === v.length),
      })
      .strict(),
    z.object({ action: z.literal('verifyStock'), ...pair, ...row.shape }).strict(),
  ])
  .refine(
    (input) =>
      input.action !== 'publish' ||
      input.codesConfirmed === true ||
      !input.rows.some((row) => row.upload.variants.some((v) => v.kizMarked || v.gtin)),
    'Проверьте и подтвердите коды маркировки и GTIN.',
  );
export type TransferRequest = z.infer<typeof transferRequest>;
export type StockRequest = z.infer<typeof stock>;
export type RevisionRef = z.infer<typeof row>;

export async function readRequest(req: Request): Promise<TransferRequest> {
  if (
    req.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
    req.headers.get('x-product-transfer') !== '1' ||
    ['cross-site', 'same-site'].includes(req.headers.get('sec-fetch-site') ?? '')
  ) {
    throw new TransferError('Откройте перенос товаров в Open Finance.', 403);
  }
  const tooLarge = () => new TransferError('Слишком много данных. Выберите меньше товаров.', 413);
  if (Number(req.headers.get('content-length')) > MAX_TRANSFER_BYTES) throw tooLarge();
  const reader = req.body?.getReader();
  if (!reader) throw new TransferError('Пустой запрос.');
  const parts: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > MAX_TRANSFER_BYTES) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    parts.push(chunk.value);
  }
  try {
    return transferRequest.parse(JSON.parse(Buffer.concat(parts).toString('utf8')));
  } catch {
    throw new TransferError('Не удалось проверить поля. Обновите данные и повторите.');
  }
}
