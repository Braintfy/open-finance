// PURPOSE: Offline regression tests for reviewed Ozon snapshots, WB matching, templates and first FBS stock.
// Run with pnpm tsx scripts/test-transfer-workflow.ts
import { deepStrictEqual as equal, ok, rejects, throws } from 'node:assert/strict';
import { review, prepareSelection } from '../src/components/product-transfer/review';
import { request as sendTransfer } from '../src/components/product-transfer/data';
import { requirementReader } from '../src/lib/product-transfer/directory';
import { planProduct } from '../src/lib/product-transfer/planner';
import { compatibleSubject } from '../src/lib/product-transfer/template-compatibility';
import {
  applyTemplate,
  articleKey,
  cardIndex,
  duplicateKeys,
  editFor,
  journalIndex,
  stockBlock,
  subjectHints,
  withSubject,
} from '../src/lib/product-transfer/compare';
import {
  MAX_BATCH,
  MAX_TRANSFER_BYTES,
  blankEdit,
  canConfirmGallery,
  storeLabel,
  emptyDraft,
  type JournalRow,
  type Receipt,
  type TransferSelection,
  type TransferTemplate,
} from '../src/lib/product-transfer/model';
import { isFresh, stamp } from '../src/lib/product-transfer/snapshot';
import { transferResponse, type TransferReply } from '../src/lib/product-transfer/long-response';
import {
  readRequest,
  transferRequest,
  TransferError,
} from '../src/lib/product-transfer/validation';
import type { WbCard, WbIssue, WbStockRead } from '../src/lib/product-transfer/wb-client';
import {
  assertStockUnchanged,
  awaitingWrite,
  compareStock,
  matchingCard,
  observedStock,
  prepareReceipts,
  reconcile,
  withEvent,
} from '../src/lib/product-transfer/workflow';

let passed = 0;
let failed = 0;
async function test(label: string, check: () => void | Promise<void>) {
  try {
    await check();
    passed++;
  } catch (error) {
    failed++;
    console.error(label, error);
  }
}
const hasStatus = (status: number) => (error: unknown) =>
  error instanceof TransferError && error.status === status;
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const pair = { ozonId: uuid(1), wbId: uuid(2) };
const workspace = { ...pair, workspaceId: uuid(3) };
const scope = { tenantId: uuid(4), userId: uuid(5), ozonId: pair.ozonId };
const at = Date.parse('2026-06-01T12:00:00Z');
const windowMs = 30 * 60 * 1000;
const iso = (offset = 0) => new Date(at + offset).toISOString();
const photo = 'https://cdn1.ozone.ru/example/test.jpg';
const vendor = 'WB-01';
const barcode = '00012345600012';
const original = '012345678905';
const subjectId = 12;
const nmId = 110;
const chrtId = 220;
const { userId } = scope;

function selection(id = '1', code = vendor, skus?: string[]): TransferSelection {
  const product = {
    id,
    offerId: 'OZ-' + id,
    sku: '88' + id,
    name: 'Тестовый товар',
    brand: 'Пример',
    description: 'Описание',
    category: 'Наборы',
    categoryKey: '3:7',
    price: 900,
    currency: 'RUB',
    lengthCm: 5,
    widthCm: 6,
    heightCm: 7,
    weightKg: 0.5,
    barcodes: [id === '1' ? original : '10000' + id],
    photos: [photo],
    attributes: [],
    archived: false,
    warnings: [],
  };
  return {
    ...stamp(scope, product, at),
    edit: {
      ...blankEdit(),
      subjectId,
      manual: { vendorCode: code, barcode: skus?.join(';') ?? '' },
    },
    photos: product.photos,
    upload: {
      subjectID: subjectId,
      variants: [
        {
          vendorCode: code,
          title: product.name,
          dimensions: { length: 5, width: 6, height: 7, weightBrutto: 0.5 },
          characteristics: [],
          sizes: [{ price: 950, ...(skus ? { skus } : {}) }],
        },
      ],
    },
  };
}

const item = selection('1', vendor, [barcode]);
const submit = (rows: TransferSelection[], cards: WbCard[] = [], quota = 10) =>
  prepareReceipts(rows, cards, quota, userId);
const receipt = (changes: Partial<Receipt> = {}): Receipt => ({
  ...submit([item])[0],
  submittedAt: iso(),
  status: 'submitted',
  ...changes,
});
const row = (r: Receipt): JournalRow => ({ id: uuid(6), revision: 1, receipt: r });
const wb = (changes: Partial<WbCard> = {}): WbCard => ({
  vendorCode: vendor,
  title: item.product.name,
  subjectId,
  nmId,
  sizes: [{ chrtId, barcodes: [barcode] }],
  trash: false,
  photos: 0,
  createdAt: iso(5000),
  ...changes,
});
const sync = (r: Receipt, cards: WbCard[], issues: WbIssue[] = []) =>
  reconcile(r, cardIndex(cards), issues, userId, at + windowMs * 2);
const ready = receipt({
  status: 'created',
  nmId,
  chrtId,
  wbBarcode: barcode,
  media: 'verified',
  photoCount: 1,
});
const stock = {
  warehouseId: 88,
  warehouseName: 'Тест',
  at: iso(),
  amount: 6,
  before: 0,
  status: 'sending',
} as const;
const price = { nmId, price: 999, discount: 15, clubDiscount: 5, currency: 'RUB' };
const current = { chrtId, amount: 0 };
const ref = { id: row(ready).id, revision: 1 };
const intent = {
  ...ref,
  amount: stock.amount,
  actual: 0,
  price: price.price,
  discount: 15,
  clubDiscount: 5,
  currency: 'RUB',
};
const save = { action: 'save', ...workspace, revision: 0 };
const stockWrite = { action: 'stock', ...pair, warehouseId: 88, confirmed: true, rows: [intent] };
const publish = { action: 'publish', ...workspace, confirmed: true, revision: 0, rows: [item] };
const template: TransferTemplate = {
  id: uuid(7),
  name: 'Общая декларация',
  subjectId,
  values: { docNumber: 'EXAMPLE-01', c9: 'Чёрный' },
  replace: true,
};

function request(body: string | null, headers: Record<string, string> = {}) {
  return new Request('https://example.invalid/api/product-transfer', {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-product-transfer': '1',
      'sec-fetch-site': 'same-origin',
      ...headers,
    },
  });
}

async function main() {
  await test('Cross-subject reuse is opt-in and requires every field, dictionary and permit to be compatible', () => {
    const field = { id: 9, name: 'Цвет', type: 1, unit: '', maxCount: 1, required: true };
    const permit = { ...field, id: 15001135, name: 'Декларация' };
    const base = {
      subject: { id: subjectId, name: 'Блокноты', parent: 'Товары' },
      fields: [field, permit],
      dictionaries: { 9: ['Чёрный'] },
    };
    const other = { ...base, subject: { ...base.subject, id: 77, name: 'Скетчбуки' } };
    const shared = {
      ...template,
      values: {
        ...template.values,
        docType: 'Декларация',
        docStart: '2025-01-01',
        docEnd: '2027-01-01',
      },
    };
    const today = '2026-02-01';
    ok(compatibleSubject(shared, base, other, today));
    ok(!compatibleSubject(shared, base, { ...other, dictionaries: { 9: ['Синий'] } }, today));
    ok(!compatibleSubject(shared, base, { ...other, fields: [field] }, today));
    ok(
      !compatibleSubject(
        shared,
        base,
        { ...other, fields: [{ ...field, type: 4 }, permit] },
        today,
      ),
    );
    ok(
      !compatibleSubject(
        shared,
        base,
        { ...other, fields: [{ ...field, unit: 'л' }, permit] },
        today,
      ),
    );
    ok(!compatibleSubject(shared, base, other, '2027-12-31'));
    ok(!compatibleSubject(shared, base, undefined, today));
    const draft = { ...emptyDraft(), subjects: { [item.product.categoryKey]: other.subject.id } };
    equal(applyTemplate(draft, [item], shared).applied, 0);
    const accepted = applyTemplate(draft, [item], shared, new Set([77]));
    equal(accepted.applied, 1);
    equal(accepted.draft.edits['1'].subjectId, 77);
  });
  await test('The subject directory and the planner use the same marking and country aliases', async () => {
    let lookups = 0;
    const resolve = requirementReader({
      characteristics: async () =>
        ['Код ТН ВЭД ЕАЭС', 'Страна-изготовитель'].map((name, i) => ({
          name,
          id: i + 1,
          unit: '',
          type: 1,
          required: false,
          maxCount: 1,
        })),
      dictionary: async (key) => {
        equal(key, 'countries');
        return ['Россия'];
      },
      tnved: async (id) => {
        equal(id, subjectId);
        lookups++;
        return [{ tnved: '1234567890', isKiz: true }];
      },
    });
    const info = await resolve(subjectId);
    equal(await resolve(subjectId), info);
    equal(lookups, 1);
    equal(info.dictionaries, { 1: ['1234567890'], 2: ['Россия'] });
    const plan = planProduct(
      item.product,
      { ...blankEdit(), manual: { c1: '1234567890' }, subjectId },
      info,
      '2026-06-01',
    );
    ok(plan.fields.find((f) => f.key === 'kizMarked')?.issue);
    equal(plan.upload, null);
  });
  await test('Correct a collision introduced by an edit, never unlock an original WB listing', () => {
    const subject = { id: subjectId, name: 'Наборы', parent: 'Дом' };
    const preview = {
      cards: [wb()],
      subjects: [subject],
      today: '2026-06-01',
      quota: 10,
      readOnly: false,
    };
    const infos = { [subjectId]: { subject, fields: [] } };
    const draft = { ...emptyDraft(), edits: { '1': item.edit } };
    const before = review([item], draft, preview, infos, []).rows[0];
    ok(before.correction && before.blocked && !before.canCreate);
    throws(() => prepareSelection([before], preview));
    const corrected = { ...draft, edits: { '1': { ...blankEdit(), subjectId } } };
    const after = review([item], corrected, preview, infos, []).rows[0];
    ok(after.canCreate && !after.blocked);
    equal(prepareSelection([after], preview).subjects, ['Наборы']);
    const original = review(
      [item],
      draft,
      { ...preview, cards: [wb({ vendorCode: item.product.offerId })] },
      infos,
      [],
    ).rows[0];
    ok(original.blocked && !original.correction);
    const rejected = row(receipt({ status: 'rejected' }));
    const retry = review([item], corrected, preview, infos, [rejected]).rows[0];
    equal(prepareSelection([retry], preview).rows[0].rejectedRevision, rejected.revision);
  });
  await test('A queued barcode from another offer cannot be selected a second time', () => {
    const subject = { id: subjectId, name: 'Наборы', parent: 'Дом' };
    const preview = {
      cards: [],
      subjects: [subject],
      today: '2026-06-01',
      quota: 10,
      readOnly: false,
    };
    const infos = { [subjectId]: { subject, fields: [] } };
    const draft = { ...emptyDraft(), edits: { '1': item.edit } };
    const other = receipt({ productId: '22', vendorCode: 'OTHER' });
    for (const r of [
      other,
      { ...other, barcodes: [], wbBarcode: barcode },
      { ...other, barcodes: [original] },
    ]) {
      const entry = review([item], draft, preview, infos, [row(r)]).rows[0];
      ok(entry.locked && entry.blocked && !entry.canCreate);
      throws(() => prepareSelection([entry], preview));
    }
    ok(
      review([item], draft, preview, infos, [row({ ...other, status: 'rejected' })]).rows[0]
        .canCreate,
    );
  });
  await test('Identically named stores remain distinguishable even with the same seller suffix', () => {
    const a = { id: uuid(1), marketplace: 'wb' as const, name: 'Магазин', sellerHint: '98989898' };
    for (const b of [
      { ...a, id: uuid(2) },
      { ...a, id: uuid(3), sellerHint: '01010101' },
    ]) {
      ok(storeLabel(a, [a, b]) !== storeLabel(b, [a, b]));
    }
  });
  await test('Long private transfers stay valid JSON through a proxy, including failures and disconnects', async () => {
    const failure = { ok: false as const, error: 'Ошибка', status: 409 };
    const quick = await transferResponse(Promise.resolve(failure));
    equal(quick.status, 409);
    equal(await quick.json(), failure);
    for (const payload of [failure, { ok: true as const, data: [1, 2] }]) {
      let done!: (payload: TransferReply) => void;
      const slow = await transferResponse(
        new Promise<TransferReply>((resolve) => {
          done = resolve;
        }),
        5,
      );
      ok(slow.headers.get('cache-control')?.includes('no-store'));
      const read = slow.text();
      done(payload);
      const text = await read;
      ok(text.startsWith('\n'));
      equal(JSON.parse(text), payload);
    }
    let finish!: (payload: TransferReply) => void;
    const abandoned = await transferResponse(
      new Promise<TransferReply>((resolve) => {
        finish = resolve;
      }),
      5,
    );
    await abandoned.body?.cancel();
    finish(failure);
  });
  await test('Marked cards and additional GTIN require a separate seller confirmation', () => {
    for (const extra of [{ kizMarked: true }, { gtin: original }]) {
      const entry = {
        ...item,
        upload: { ...item.upload, variants: [{ ...item.upload.variants[0], ...extra }] },
      };
      const body = { ...publish, rows: [entry] };
      ok(!transferRequest.safeParse(body).success);
      ok(!transferRequest.safeParse({ ...body, codesConfirmed: false }).success);
      ok(transferRequest.safeParse({ ...body, codesConfirmed: true }).success);
    }
  });
  await test('A paginated read can wait through one local throttle, and writes are never repeated', async () => {
    const prev = global.fetch;
    let calls = 0;
    try {
      const limited = () =>
        Response.json(
          { ok: false, error: 'Лимит' },
          { status: 429, headers: { 'Retry-After': '1' } },
        );
      global.fetch = async () =>
        ++calls === 1 ? limited() : Response.json({ ok: true, data: 'ok' });
      equal(await sendTransfer({ action: 'journal', ...pair }), 'ok');
      equal(calls, 2);
      global.fetch = async () => {
        calls++;
        return limited();
      };
      await rejects(sendTransfer(transferRequest.parse(publish)), /Лимит/);
      equal(calls, 3);
      const signal = new AbortController();
      const work = sendTransfer({ action: 'journal', ...pair }, signal.signal);
      signal.abort();
      await rejects(work, /приостановлена/);
      equal(calls, 4);
    } finally {
      global.fetch = prev;
    }
  });
  await test('No bulk declaration that permits are unnecessary', () => {
    const values = { docType: 'Документы не требуются' };
    ok(
      !transferRequest.safeParse({
        ...save,
        draft: { ...emptyDraft(), templates: [{ ...template, values }] },
      }).success,
    );
    ok(
      !transferRequest.safeParse({
        ...save,
        draft: { ...emptyDraft(), edits: { '1': { ...blankEdit(), template: values } } },
      }).success,
    );
    ok(
      transferRequest.safeParse({
        ...save,
        draft: { ...emptyDraft(), edits: { '1': { ...blankEdit(), manual: values } } },
      }).success,
    );
  });
  await test('A seller-confirmed manual gallery stays valid only while the card, count and video flag agree', () => {
    const manual = {
      ...ready,
      media: 'manual' as const,
      photos: [],
      photoCount: 3,
      hasVideo: true,
    };
    const same = wb({ photos: 3, video: true });
    equal(sync(manual, [same]).media, 'manual');
    equal(stockBlock(row(manual)), null);
    equal(compareStock([row(manual)], [same], [price], [current], at + windowMs)[0].actual, 0);
    for (const changed of [wb({ photos: 3, video: false }), wb({ photos: 2, video: true })]) {
      equal(sync(manual, [changed]).media, 'review');
      throws(() => compareStock([row(manual)], [changed], [price], [current], at + windowMs));
    }
    const confirm = {
      action: 'confirmGallery',
      ...pair,
      ...ref,
      nmId,
      photoCount: 3,
      confirmed: true,
    };
    ok(transferRequest.safeParse(confirm).success);
    ok(!transferRequest.safeParse({ ...confirm, confirmed: false }).success);
    ok(!transferRequest.safeParse({ ...confirm, photoCount: 0 }).success);
  });
  await test('Snapshot survives JSON but is bound to tenant, user, seller and all source fields', () => {
    ok(isFresh(scope, JSON.parse(JSON.stringify(item)), at));
    for (const key of ['tenantId', 'userId', 'ozonId'])
      ok(!isFresh({ ...scope, [key]: uuid(42) }, item, at));
    ok(!isFresh(scope, { ...item, product: { ...item.product, price: 1 } }, at));
    ok(!isFresh(scope, { ...item, product: { ...item.product, barcodes: [] } }, at));
    ok(!isFresh(scope, { ...item, product: { ...item.product, photos: [photo + '.png'] } }, at));
  });
  await test('Malformed, future and expired snapshot proofs are rejected', () => {
    for (const proof of ['', 'bad', 'a'.repeat(200), item.proof + 'x', item.proof.slice(1)]) {
      ok(!isFresh(scope, { ...item, proof }, at));
    }
    ok(!isFresh(scope, item, at - 1));
    ok(isFresh(scope, item, at + 86_400_000));
    ok(!isFresh(scope, item, at + 86_400_001));
  });
  await test('Require JSON, transfer header and same origin', async () => {
    const json = JSON.stringify({ action: 'preview', wbId: pair.wbId });
    equal(await readRequest(request(json)), JSON.parse(json));
    const invalidHeaders: Record<string, string>[] = [
      { 'content-type': 'text/plain' },
      { 'x-product-transfer': '0' },
      { 'sec-fetch-site': 'same-site' },
      { 'sec-fetch-site': 'cross-site' },
    ];
    for (const headers of invalidHeaders)
      await rejects(readRequest(request(json, headers)), hasStatus(403));
  });
  await test('Bound content length and actual bytes, reject invalid JSON and tenant injection', async () => {
    await rejects(
      readRequest(request('{}', { 'content-length': String(MAX_TRANSFER_BYTES + 1) })),
      hasStatus(413),
    );
    await rejects(readRequest(request('я'.repeat(MAX_TRANSFER_BYTES / 2 + 1))), hasStatus(413));
    for (const text of [
      null,
      '',
      '{',
      '[]',
      JSON.stringify({ ...save, draft: emptyDraft(), tenantId: scope.tenantId }),
      JSON.stringify({ ...publish, rows: [{ ...item, product: null }] }),
    ])
      await rejects(readRequest(request(text)), hasStatus(400));
  });
  await test('No unconfirmed writes, bad URLs, duplicate stock references or invalid amounts', () => {
    const media = { action: 'media', ...pair, ...ref, confirmed: true };
    for (const body of [publish, media, stockWrite]) {
      ok(transferRequest.safeParse(body).success);
      ok(!transferRequest.safeParse({ ...body, confirmed: false }).success);
      ok(!transferRequest.safeParse({ ...body, confirmed: undefined }).success);
    }
    for (const bad of [
      { amount: -1 },
      { amount: 0 },
      { amount: 1.5 },
      { amount: 100001 },
      { actual: -1 },
      { price: 0 },
      { currency: 'EUR' },
      { discount: 101 },
      { clubDiscount: -1 },
      { revision: 0 },
    ]) {
      ok(!transferRequest.safeParse({ ...stockWrite, rows: [{ ...intent, ...bad }] }).success);
    }
    ok(!transferRequest.safeParse({ ...stockWrite, rows: [intent, intent] }).success);
    ok(!transferRequest.safeParse({ ...publish, rows: Array(MAX_BATCH + 1).fill(item) }).success);
    ok(
      !transferRequest.safeParse({
        ...publish,
        rows: [{ ...item, photos: ['https://example.invalid/x.jpg'] }],
      }).success,
    );
  });
  await test('Only compatible templates and supported fields can be saved', () => {
    const valid = {
      ...save,
      draft: { ...emptyDraft(), templates: [template], edits: { '1': item.edit } },
    };
    ok(transferRequest.safeParse(valid).success);
    for (const key of ['barcode', 'vendorCode', 'gtin', 'kizMarked', 'tenantId', 'c0']) {
      const bad = { ...template, values: { ...template.values, [key]: 'one' } };
      ok(
        !transferRequest.safeParse({ ...save, draft: { ...emptyDraft(), templates: [bad] } })
          .success,
      );
      const edited = { ...item.edit, template: bad.values };
      ok(
        !transferRequest.safeParse({ ...save, draft: { ...emptyDraft(), edits: { '1': edited } } })
          .success,
      );
      ok(!transferRequest.safeParse({ ...publish, rows: [{ ...item, edit: edited }] }).success);
    }
    ok(
      !transferRequest.safeParse({
        ...save,
        draft: { ...emptyDraft(), templates: [template, template] },
      }).success,
    );
    ok(
      !transferRequest.safeParse({
        ...save,
        draft: { ...emptyDraft(), edits: { '1': { ...item.edit, manual: { title: 'a\0b' } } } },
      }).success,
    );
  });
  await test('A template preserves manual clears, edits and selections, and skips other subjects', () => {
    const manual = { title: 'Личное', brand: '', docNumber: 'Индивидуальная' };
    const draft = {
      ...emptyDraft(),
      subjects: { '3:7': subjectId },
      edits: {
        '1': { ...blankEdit(), manual, photos: [photo] },
        '3': { ...blankEdit(), subjectId: 98 },
      },
    };
    const third = selection('3');
    equal(editFor(third, draft).subjectId, 98);
    const changed = applyTemplate(draft, [item, selection('2'), third], template);
    equal(changed.applied, 2);
    // Legacy numbers without a known type must not inherit the new type.
    equal(changed.draft.edits['1'].manual, { ...manual, docType: '' });
    equal(changed.draft.edits['1'].photos, [photo]);
    equal(changed.draft.edits['2'].template, template.values);
    equal(changed.draft.edits['2'].replace, true);
    equal(changed.draft.edits['3'], draft.edits['3']);
    equal(draft.edits['1'].template, {});
    changed.draft.edits['1'].template.docNumber = 'Другая';
    equal(changed.draft.edits['2'].template.docNumber, 'EXAMPLE-01');
    equal(template.values.docNumber, 'EXAMPLE-01');
  });
  await test('Subject change drops inherited, size, document and marking fields only', () => {
    const stable = { title: 'Название', price: '500', barcode: original, brand: '' };
    const edit = {
      subjectId,
      manual: {
        ...stable,
        c1: 'red',
        docType: '1',
        docNumber2: 'x',
        wbSize: '46',
        techSize: 'M',
        gtin: '123',
        kizMarked: 'true',
      },
      template: template.values,
      replace: true,
      templateName: template.name,
      photos: [photo],
    };
    equal(withSubject(edit, subjectId), edit);
    equal(withSubject(edit, 99), { subjectId: 99, manual: stable, template: {}, photos: [photo] });
  });
  await test('Hints ignore trash and suppress conflicting category evidence', () => {
    const subjects = [
      { id: subjectId, name: 'Наборы', parent: 'Товары' },
      { id: 44, name: 'Чашки', parent: 'Дом' },
    ];
    const first = wb({ vendorCode: item.product.offerId, subjectId: 44 });
    const second = wb({ vendorCode: 'OZ-2' });
    const hint = (cards: WbCard[]) =>
      subjectHints([item, selection('2')], cardIndex(cards), subjects).get('3:7')?.id;
    equal(hint([]), subjectId);
    equal(hint([first]), 44);
    equal(hint([first, { ...second, trash: true }]), 44);
    equal(hint([first, second]), undefined);
  });
  await test('Whitespace and invisible characters do not disguise duplicate articles', () => {
    equal(articleKey('  ＷＢ-\u200B01 '), articleKey(vendor));
    equal(articleKey('\t\ufeffАрт\u00a0№\u200d1  \r\n'), articleKey('арт №1'));
    equal(articleKey(' АРТ \t \u00a0  01 '), articleKey('арт 01'));
    const repeated = duplicateKeys([
      { id: '1', vendor: 'Арт  01', codes: [] },
      { id: '2', vendor: 'арт\t01', codes: [] },
      { id: '3', vendor: 'арт01', codes: [] },
    ]);
    equal([...repeated.keys()], ['1', '2']);
    equal(articleKey('\n \u200d \ufeff'), '');
    ok(articleKey('A B') !== articleKey('AB'));
  });
  await test('WB duplicates include source and edited codes, both sets of barcodes, all sizes and trash', () => {
    for (const trash of [false, true]) {
      for (const code of ['oz-1', ' ＷＢ-\u200B01 ']) {
        throws(() => submit([item], [wb({ trash, vendorCode: code, sizes: [] })]), hasStatus(409));
      }
      for (const code of [barcode, original]) {
        const sizes = [
          { chrtId: 10, barcodes: ['other'] },
          { chrtId: 11, barcodes: [' ' + code + ' '] },
        ];
        throws(() => submit([item], [wb({ trash, vendorCode: 'other', sizes })]), hasStatus(409));
      }
    }
  });
  await test('No repeated selected products, outgoing codes or barcodes, enforce quota', () => {
    throws(() => submit([item], [], 0), hasStatus(409));
    throws(() => submit([item, selection('1', 'different')]), hasStatus(400));
    throws(() => submit([item, selection('2', ' wb-01 ')]), hasStatus(400));
    throws(() => submit([item, selection('2', 'other', [barcode])]), hasStatus(400));
    const rows = [
      { id: '1', vendor: 'A', codes: [] },
      { id: '2', vendor: 'a', codes: [] },
      { id: '3', vendor: 'B', codes: [] },
    ];
    equal([...duplicateKeys(rows).keys()], ['1', '2']);
    equal(submit([item, selection('2', 'other')], [], 2).length, 2);
  });
  await test('Reserve before submitting, preserve submitted price, cap history and exclude rejected rows', () => {
    const [initial] = submit([item]);
    equal(
      [initial.status, initial.media, initial.price, initial.barcodes, initial.events[0].userId],
      ['submitting', 'pending', 950, [barcode], userId],
    );
    const [empty] = submit([{ ...item, photos: [] }]);
    equal(empty.media, 'none');
    let r = initial;
    for (let i = 0; i < 35; i++) r = withEvent(r, userId, String(i));
    equal([r.events.length, r.events[0].action, r.events.at(-1)?.action], [20, '15', '34']);
    equal(journalIndex([row(receipt({ status: 'rejected' }))]).size, 0);
    equal(journalIndex([row(receipt({ status: 'unknown' }))]).get('1')?.id, ref.id);
  });
  const issue = { vendorCode: vendor, message: 'Проверьте поле', updatedAt: iso(1000) };
  await test('Only a fresh WB issue for this offer rejects a still-missing card', () => {
    const pending = receipt();
    for (const error of [
      { ...issue, updatedAt: iso(-90000) },
      { ...issue, updatedAt: iso(-1) },
      { ...issue, updatedAt: iso() },
      { ...issue, updatedAt: iso(windowMs + 1) },
      { ...issue, updatedAt: undefined },
      { ...issue, updatedAt: 'invalid' },
      { ...issue, vendorCode: vendor.toLowerCase() },
      { ...issue, vendorCode: vendor + ' ' },
      { ...issue, vendorCode: 'other' },
    ]) {
      equal(sync(pending, [], [error]).status, 'submitted');
    }
    const rejected = sync(pending, [], [issue]);
    equal([rejected.status, rejected.message], ['rejected', issue.message]);
    equal(sync(rejected, [wb()]), rejected);
    equal(sync(pending, [wb()], [issue]).status, 'created');
    equal(reconcile(pending, cardIndex([]), [issue], userId, at + 500).status, 'submitted');
    for (const status of ['unknown', 'submitting'] as const) {
      for (const error of [issue, { ...issue, updatedAt: iso(-1) }]) {
        const stillActive = sync(receipt({ status }), [], [error]);
        equal(stillActive.status, status);
        ok(journalIndex([row(stillActive)]).has(item.product.id));
      }
    }
    equal(sync(receipt({ status: 'submitting' }), [wb()]).status, 'created');
  });
  await test('Reject ambiguous, recycled, stale or mismatched WB cards even alongside an error', () => {
    const size = wb().sizes[0];
    for (const cards of [
      [wb(), wb({ nmId: 111 })],
      [wb({ trash: true })],
      [wb({ vendorCode: vendor.toLowerCase() })],
      [wb({ vendorCode: vendor + ' ' })],
      [wb({ subjectId: 99 })],
      [wb({ createdAt: iso(-120000) })],
      [wb({ createdAt: undefined })],
      [wb({ createdAt: 'bad' })],
      [wb({ sizes: [] })],
      [wb({ sizes: [size, size] })],
      [wb({ sizes: [{ ...size, barcodes: [] }] })],
      [wb({ sizes: [{ ...size, barcodes: [barcode, barcode] }] })],
      [wb({ sizes: [{ ...size, barcodes: [barcode, 'not-requested'] }] })],
      [wb({ sizes: [{ ...size, barcodes: ['other'] }] })],
    ]) {
      equal(matchingCard(receipt(), cardIndex(cards)), null);
      equal(sync(receipt(), cards, [issue]).status, 'unknown');
    }
    equal(sync(ready, [wb({ nmId: 33 })]).status, 'unknown');
    equal(sync(ready, [wb({ sizes: [{ ...size, chrtId: 55 }] })]).status, 'unknown');
    equal(sync(ready, [], [issue]).status, 'unknown');
    equal(sync(ready, [wb({ vendorCode: vendor.toLowerCase() })]).status, 'unknown');
    equal(sync({ ...ready, chrtId: undefined }, [wb()]).status, 'unknown');
  });
  await test('First binding enforces the submission window and ignores check time delays', () => {
    for (const offset of [-1000, 0, windowMs]) {
      equal(sync(receipt(), [wb({ createdAt: iso(offset) })]).status, 'created');
    }
    for (const offset of [-1001, windowMs + 1]) {
      equal(sync(receipt(), [wb({ createdAt: iso(offset) })]).status, 'unknown');
    }
    equal(sync(receipt({ submittedAt: 'unknown' }), [wb()]).status, 'unknown');
    equal(sync(receipt(), [wb({ createdAt: iso().slice(0, -1) })]).status, 'unknown');
    equal(matchingCard(receipt(), cardIndex([wb()]), at + 1000), null);
  });
  await test('Explicit size and barcode pairs must match before and after binding', () => {
    const selectionWithSize = selection('1', vendor, [barcode, 'OTHER']);
    const size = { techSize: 'M', wbSize: '46' };
    Object.assign(selectionWithSize.upload.variants[0].sizes[0], size);
    const [initial] = submit([selectionWithSize]);
    equal([initial.techSize, initial.wbSize], ['M', '46']);
    const sent = { ...initial, submittedAt: iso() };
    const entry = { ...size, chrtId, barcodes: ['OTHER', barcode] };
    const bound = sync(sent, [wb({ sizes: [entry] })]);
    equal(bound.status, 'created');
    for (const r of [sent, bound]) {
      for (const change of [
        { techSize: 'L' },
        { wbSize: '48' },
        { wbSize: undefined },
        { barcodes: [barcode] },
      ]) {
        equal(sync(r, [wb({ sizes: [{ ...entry, ...change }] })]).status, 'unknown');
      }
    }
    equal(
      sync(receipt(), [wb({ sizes: [{ ...wb().sizes[0], techSize: '0', wbSize: '' }] })]).status,
      'created',
    );
    equal(
      sync(receipt(), [wb({ sizes: [{ ...wb().sizes[0], techSize: 'M' }] })]).status,
      'unknown',
    );
    selectionWithSize.upload.variants[0].sizes.push({ price: 300 });
    throws(() => submit([selectionWithSize]), hasStatus(400));
  });
  await test('A second vendor using the same barcode blocks binding, including in trash', () => {
    for (const trash of [false, true]) {
      const conflict = wb({ vendorCode: 'another', nmId: 111, trash });
      for (const cards of [[wb(), conflict], [conflict, wb()], [conflict]]) {
        equal(sync(receipt(), cards, [issue]).status, 'unknown');
        equal(sync(ready, cards).status, 'unknown');
      }
    }
  });
  await test('New WB barcode and identifiers are observed only on a matching offer', () => {
    const auto = receipt({ barcodes: [] });
    for (const title of ['Другое название', undefined]) {
      equal(sync(auto, [wb({ title })]).status, 'unknown');
    }
    const created = sync(auto, [wb()]);
    equal(
      [created.nmId, created.chrtId, created.wbBarcode, created.media],
      [nmId, chrtId, barcode, 'pending'],
    );
    equal(sync(created, [wb({ createdAt: undefined })]).status, 'created');
    equal(sync({ ...created, wbBarcode: undefined }, [wb()]).status, 'unknown');
    equal(sync(created, [wb({ title: 'Другой товар' })]).status, 'unknown');
    equal(sync(created, [wb()]).events.length, created.events.length);
    equal(sync(created, [wb({ sizes: [{ chrtId, barcodes: ['changed'] }] })]).status, 'unknown');
    const reordered = sync(created, [wb({ sizes: [{ chrtId, barcodes: ['second', barcode] }] })]);
    equal(reordered.wbBarcode, barcode);
    equal(sync(reordered, [wb({ sizes: [{ chrtId, barcodes: ['second'] }] })]).status, 'unknown');
  });
  await test('Pre-existing media is never overwritten or credited as a new upload', () => {
    for (const card of [wb({ photos: 1 }), wb({ video: true })])
      equal(sync(receipt(), [card]).media, 'review');
    for (const media of ['accepted', 'sending'] as const) {
      equal(sync(receipt({ media }), [wb({ photos: 1 })]).media, 'review');
      const sent = { ...sync(receipt(), [wb()]), media };
      equal(sync(sent, [wb()]).media, media);
      equal(sync(sent, [wb({ photos: 1 })]).media, 'verified');
      equal(sync(sent, [wb({ photos: 2 })]).media, 'review');
      equal(sync(sent, [wb({ photos: 1, video: true })]).media, 'review');
    }
    equal(sync(ready, [wb()]).media, 'review');
    equal(sync(ready, [wb({ photos: 2 })]).media, 'review');
    equal(sync(receipt({ media: 'failed' }), [wb()]).media, 'failed');
  });
  await test('Simultaneous reads do not invalidate durable reservations before WB answers', () => {
    const entries = [
      receipt({ status: 'submitting' }),
      { ...ready, media: 'sending' as const, events: [{ userId, action: 'photos', at: iso() }] },
      { ...ready, stock },
    ];
    for (const r of entries) {
      ok(awaitingWrite(r, at + 100));
      ok(!awaitingWrite(r, at + 121000));
    }
    ok(!awaitingWrite(ready, at + 200));
    ok(!awaitingWrite({ ...ready, stock: { ...stock, status: 'review' } }, at + 200));
  });
  await test('WB can show a subset of accepted photos before completing the gallery', () => {
    const photos = [photo, photo.replace('test', 'second'), photo.replace('test', 'third')];
    const bound = sync(receipt({ photos }), [wb()]);
    const first = sync({ ...bound, media: 'accepted' }, [wb({ photos: 1 })]);
    equal([first.media, first.photoCount], ['accepted', 1]);
    ok(first.message.includes('1 из 3'));
    ok(stockBlock(row(first)));
    const next = sync(first, [wb({ photos: 2 })]);
    equal([next.media, next.photoCount], ['accepted', 2]);
    ok(canConfirmGallery(next));
    ok(!canConfirmGallery({ ...next, photoCount: 0 }));
    ok(!canConfirmGallery({ ...next, status: 'unknown' }));
    const complete = sync(next, [wb({ photos: 3 })]);
    equal([complete.media, complete.photoCount], ['verified', 3]);
    equal(stockBlock(row(complete)), null);
    ok(!canConfirmGallery(complete));
    for (const count of [0, 1, 4]) {
      const review = sync(next, [wb({ photos: count })]);
      equal(review.media, 'review');
      equal(sync(review, [wb({ photos: 3 })]).media, 'review');
    }
  });
  await test('FBS requires known IDs, verified photos, approved paperwork and no pending write', () => {
    for (const change of [
      { status: 'submitted' },
      { nmId: undefined },
      { chrtId: undefined },
      { media: 'accepted' },
      { photoCount: 0 },
      { documentStatus: 'rejected' },
      { hasDocuments: false, documentStatus: 'pending' },
      { hasDocuments: true, documentStatus: 'pending' },
      { hasDocuments: true },
      { stock },
      { stock: { ...stock, status: 'review' } },
      { stock: { ...stock, status: 'confirmed' } },
    ] as Partial<Receipt>[]) {
      ok(stockBlock(row({ ...ready, ...change })));
    }
    equal(stockBlock(row({ ...ready, hasDocuments: true, documentStatus: 'approved' })), null);
    equal(stockBlock(row({ ...ready, stock: { ...stock, status: 'failed' } })), null);
  });
  await test('Fresh FBS data is joined by nmId and chrtId, not position or draft price', () => {
    const card = wb({ photos: 1 });
    const checks = compareStock(
      [row(ready)],
      [card],
      [{ ...price, nmId: 1 }, price],
      [{ chrtId: 1, amount: 55 }, current],
    );
    equal(checks, [
      { id: ref.id, actual: 0, price: 999, currency: 'RUB', discount: 15, clubDiscount: 5 },
    ]);
    const [changed] = compareStock(
      [row(ready)],
      [card],
      [{ ...price, price: 1200, discount: 30, clubDiscount: undefined }],
      [{ chrtId, amount: 3 }],
    );
    equal(
      [changed.price, changed.discount, changed.clubDiscount, changed.actual],
      [1200, 30, 0, 3],
    );
  });
  await test('A missing WB row is distinct from a confirmed zero during initial synchronization', () => {
    const check = (stocks: WbStockRead[], elapsed: number) =>
      compareStock([row(ready)], [wb({ photos: 1 })], [price], stocks, at + elapsed)[0];
    const missing = { ...current, missing: true as const };
    equal(check([current], 6000).actual, 0);
    throws(() => check([], 6000), /30 минут/);
    throws(
      () => check([missing], windowMs - 1),
      (error: unknown) =>
        error instanceof TransferError && error.status === 409 && /30 минут/.test(error.message),
    );
    equal(check([missing], windowMs).actual, 0);
    equal(check([missing], windowMs).missing, true);
    const before = check([current], windowMs);
    const after = check([missing], windowMs);
    throws(() => assertStockUnchanged(after, before), hasStatus(409));
    throws(() => assertStockUnchanged(before, after), hasStatus(409));
    throws(() => check([], windowMs), hasStatus(409));
    throws(() => check([current, current], windowMs), hasStatus(409));
    throws(() => check([{ ...missing, amount: 1 }], windowMs), hasStatus(409));
    for (const amount of [-1, 0.1, Number.NaN, 100001])
      throws(() => check([{ chrtId, amount }], windowMs), hasStatus(409));
  });
  await test('Price, size, photos and document verdict are rechecked before stock publication', () => {
    const card = wb({ photos: 1 });
    for (const prices of [
      [],
      [{ ...price, nmId: 3 }],
      [{ ...price, price: 0 }],
      [{ ...price, currency: 'USD' }],
      [price, price],
      [{ ...price, price: Number.NaN }],
      [{ ...price, price: 1.1 }],
      [{ ...price, price: Number.MAX_SAFE_INTEGER + 1 }],
      [{ ...price, discount: -1 }],
      [{ ...price, discount: 100 }],
      [{ ...price, clubDiscount: 1.1 }],
      [{ ...price, clubDiscount: 100 }],
    ]) {
      throws(() => compareStock([row(ready)], [card], prices, [current]), hasStatus(409));
    }
    for (const changed of [
      wb(),
      wb({ photos: 2 }),
      { ...card, documentStatus: 'rejected' as const },
      { ...card, documentStatus: 'pending' as const },
      { ...card, trash: true },
      { ...card, video: true },
      { ...card, galleryUnknown: true as const },
    ]) {
      throws(() => compareStock([row(ready)], [changed], [price], [current]), hasStatus(409));
    }
    throws(
      () => compareStock([row(ready)], [card], [price], [{ ...current, chrtId: 7 }]),
      hasStatus(409),
    );
    const withDocs = row({ ...ready, hasDocuments: true, documentStatus: 'approved' });
    throws(() => compareStock([withDocs], [card], [price], [current]), hasStatus(409));
  });
  await test('Stock requires a matching live preview and a zero starting quantity', () => {
    const [live] = compareStock([row(ready)], [wb({ photos: 1 })], [price], [current]);
    assertStockUnchanged(live, intent);
    for (const change of [
      { id: uuid(77) },
      { actual: 1 },
      { price: 1000 },
      { discount: 0 },
      { clubDiscount: 0 },
      { currency: 'EUR' },
    ]) {
      throws(() => assertStockUnchanged({ ...live, ...change }, intent), hasStatus(409));
      throws(() => assertStockUnchanged(live, { ...intent, ...change }), hasStatus(409));
    }
    // An unchanged but invalid price or non-empty stock must still block the write.
    for (const change of [
      { price: 0 },
      { actual: 1 },
      { discount: 100 },
      { discount: -1 },
      { clubDiscount: 0.1 },
      { price: Number.POSITIVE_INFINITY },
      { price: Number.MAX_SAFE_INTEGER + 1 },
      { clubDiscount: 100 },
      { currency: 'EUR' },
    ]) {
      const invalid = { ...live, ...change };
      throws(() => assertStockUnchanged(invalid, invalid), hasStatus(409));
    }
  });
  await test('Missing stock can represent an empty initial warehouse but never confirms a write', () => {
    const sent = { ...ready, stock };
    const updated = { chrtId, amount: 6 };
    for (const observed of [
      undefined,
      { ...updated, missing: true },
      { ...updated, chrtId: 44 },
      { ...updated, amount: 5 },
      { ...updated, amount: 6.1 },
    ] as (WbStockRead | undefined)[]) {
      const review = observedStock(sent, observed, userId);
      equal(review.stock?.status, 'review');
      ok(review.stock?.reason);
      equal(review.stock?.observed, observed?.amount === 5 ? 5 : undefined);
      const confirmed = observedStock(review, updated, userId);
      equal(
        [confirmed.stock?.status, confirmed.stock?.observed, confirmed.stock?.reason],
        ['confirmed', 6, undefined],
      );
      equal(observedStock(confirmed, undefined, userId), confirmed);
    }
    equal(observedStock(ready, updated, userId), ready);
    const failedWrite = { ...ready, stock: { ...stock, status: 'failed' as const } };
    equal(observedStock(failedWrite, updated, userId), failedWrite);
  });
  console.log(passed + ' passed, ' + failed + ' failed');
  if (failed) process.exitCode = 1;
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
