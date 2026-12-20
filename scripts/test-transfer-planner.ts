// PURPOSE: Exercise Ozon → WB planning on synthetic data, without a database or live marketplace calls.
// Run with pnpm tsx scripts/test-transfer-planner.ts
import { deepStrictEqual as equal, ok } from 'node:assert/strict';
import {
  applyTemplate,
  replaceTemplate as changeTemplate,
} from '../src/lib/product-transfer/compare';
import { checkMarkingEdit, outgoingTnved } from '../src/lib/product-transfer/fields';
import {
  changeFieldValue,
  noPermits,
  permitName,
  wouldMixPermit,
} from '../src/lib/product-transfer/documents';
import type { ProductEdit, ProductPlan, SubjectInfo } from '../src/lib/product-transfer/model';
import type { SourceProduct } from '../src/lib/product-transfer/ozon-catalog';
import { planProduct } from '../src/lib/product-transfer/planner';
import { wbUploadSchema, type WbCharacteristic } from '../src/lib/product-transfer/wb-client';

const product: SourceProduct = {
  id: '1',
  offerId: 'EX-01',
  sku: '991',
  name: 'Тестовый набор',
  brand: 'Образец',
  description: 'Первая строка.\nВторая строка.',
  category: 'Наборы',
  categoryKey: '1:2',
  price: 1300,
  currency: 'RUB',
  lengthCm: 8,
  widthCm: 7,
  heightCm: 6,
  weightKg: 0.23,
  photos: ['https://cdn1.ozone.ru/example/1.jpg'],
  barcodes: ['00012345600012'],
  attributes: [],
  archived: false,
  warnings: [],
};
const subject = { id: 50, name: 'Наборы', parent: 'Товары' };
const today = '2026-06-01';
function attr(id: number, name: string, patch: Partial<WbCharacteristic> = {}): WbCharacteristic {
  return {
    id,
    name,
    type: 1,
    unit: '',
    maxCount: 1,
    required: false,
    existNamedField: false,
    ...patch,
  };
}
function plan(
  source: Partial<SourceProduct> = {},
  edit: Partial<ProductEdit> = {},
  info: Partial<SubjectInfo> = {},
) {
  return planProduct(
    { ...product, ...source },
    { manual: {}, template: {}, ...edit },
    { subject, fields: [], ...info },
    today,
  );
}
function field(plan: ProductPlan, key: string) {
  const result = plan.fields.find((f) => f.key === key);
  ok(result, 'Field missing from preview: ' + key);
  return result;
}
function ready(plan: ProductPlan) {
  equal(plan.issues, []);
  ok(plan.upload);
  equal(plan.upload.subjectID, subject.id);
  equal(plan.upload.variants.length, 1);
  equal(wbUploadSchema.parse(plan.upload), plan.upload);
  return plan.upload.variants[0];
}
function blocked(plan: ProductPlan, key?: string) {
  equal(plan.upload, null);
  ok(plan.issues.length, 'A blocked card needs an actionable message');
  if (key)
    ok(field(plan, key).issue, 'Missing field issue for ' + key + ' in ' + plan.issues.join(', '));
}
let passed = 0;
let failed = 0;
function test(name: string, run: () => void) {
  try {
    run();
    passed++;
  } catch (error) {
    failed++;
    console.error(name, error);
  }
}

test('One separate variant with exact preview fields, no guessed attestations', () => {
  const p = plan();
  equal(p.photos, product.photos);
  equal(ready(p), {
    vendorCode: product.offerId,
    title: product.name,
    brand: product.brand,
    description: product.description,
    dimensions: { length: 8, width: 7, height: 6, weightBrutto: 0.23 },
    characteristics: [],
    sizes: [{ price: 1300, skus: ['00012345600012'] }],
  });
  equal(field(p, 'brand').origin, 'ozon');
  equal(field(p, 'kizMarked').origin, 'empty');
});

test('Missing subject blocks but allows editing prior to selection', () => {
  const draft = planProduct(
    product,
    { template: {}, manual: { title: 'Изменено' } },
    undefined,
    today,
  );
  blocked(draft);
  equal(field(draft, 'title').value, 'Изменено');
});
test('Subject mismatch and stale edits', () => {
  blocked(plan({}, { subjectId: 13 }));
  blocked(plan({}, { template: { c777: 'Код прошлой категории' } }));
  blocked(plan({}, {}, { fields: [attr(2, 'Цвет'), attr(2, 'Материал')] }));
});
test('Primary and attribute precedence, visible sources, manual clear', () => {
  const template = { title: 'Шаблон', brand: 'Марка', c5: 'Зелёный', c6: 'Россия' };
  const info = { fields: [attr(5, 'Цвет'), attr(6, 'Страна производства')] };
  const source = { attributes: [{ name: 'Цвет товара', values: ['Красный'] }] };
  const fill = plan(source, { template }, info);
  equal(field(fill, 'title').origin, 'ozon');
  equal(field(fill, 'c5').value, 'Красный');
  equal(field(fill, 'c6').origin, 'template');
  const overwrite = plan(
    source,
    { template, replace: true, manual: { title: 'Мой набор', brand: '', c6: 'Китай' } },
    info,
  );
  equal(ready(overwrite).brand, undefined);
  equal(field(overwrite, 'title').value, 'Мой набор');
  equal(field(overwrite, 'c5').value, 'Зелёный');
  equal(field(overwrite, 'c6').origin, 'manual');
  equal(ready(overwrite).characteristics, [
    { id: 5, value: ['Зелёный'] },
    { id: 6, value: ['Китай'] },
  ]);
  blocked(plan({}, { template, manual: { title: '' } }), 'title');
});

test('WB size and text limits without silent truncation', () => {
  ready(plan({ offerId: 'A'.repeat(72), name: 'Я'.repeat(60), description: 'П'.repeat(5000) }));
  const long = plan({
    offerId: 'A'.repeat(73),
    name: 'Я'.repeat(61),
    description: 'П'.repeat(5001),
  });
  for (const key of ['vendorCode', 'title', 'description']) blocked(long, key);
  equal(field(long, 'title').value.length, 61);
});
test('Currency and fractional seller price', () => {
  blocked(plan({ currency: 'CNY' }), 'price');
  equal(ready(plan({ currency: 'CNY' }, { manual: { price: '500' } })).sizes[0].price, 500);
  const rounded = plan({ price: 501.65 });
  equal(ready(rounded).sizes[0].price, 502);
  ok(rounded.warnings.some((s) => s.includes('округлена')));
});
for (const [key, value] of [
  ['height', '0'],
  ['length', '1.5'],
  ['width', '-2'],
  ['price', ''],
  ['price', '1e3'],
  ['price', '5.09'],
  ['weight', '0,0075'],
  ['weight', '0'],
  ['weight', 'Infinity'],
]) {
  test('Invalid ' + key + ' ' + value, () => blocked(plan({}, { manual: { [key]: value } }), key));
}
test('Round up measurements, correctly handling floating point and Russian decimal comma', () => {
  const rounded = plan({ lengthCm: 10.01, widthCm: 0.4, weightKg: 0.2015 });
  equal(ready(rounded).dimensions, { length: 11, width: 1, height: 6, weightBrutto: 0.202 });
  ok(rounded.warnings.some((s) => s.includes('Округлено')));
  equal(ready(plan({ weightKg: 1.001 })).dimensions.weightBrutto, 1.001);
  equal(ready(plan({}, { manual: { weight: '0,09' } })).dimensions.weightBrutto, 0.09);
});
test('Merchant and Ozon internal codes are distinct from size barcodes', () => {
  const p = plan({
    barcodes: ['OZN123', product.sku, 'не подходит', 'ABC-00', 'ABC-00', '000012'],
  });
  equal(ready(p).sizes[0].skus, ['ABC-00', '000012']);
  equal(field(plan({ barcodes: [] }), 'barcode').origin, 'wb');
  equal(ready(plan({}, { manual: { barcode: '' } })).sizes[0].skus, undefined);
  for (const barcode of ['OZN123', 'КОД', 'a b', 'b;b', 'abc:def', 'x'.repeat(31)])
    blocked(plan({}, { manual: { barcode } }), 'barcode');
});
test('Optional explicit sizes must be paired', () => {
  blocked(plan({}, { manual: { techSize: 'M' } }), 'wbSize');
  equal(ready(plan({}, { manual: { techSize: 'M', wbSize: '46' } })).sizes[0].wbSize, '46');
});
test('Photos must be supported, from this offer and within the WB limit', () => {
  const photos = Array.from({ length: 31 }, (_, i) => 'https://cdn.ozon.ru/example/' + i + '.jpg');
  const p = plan({ photos });
  equal(p.photos.length, 30);
  ok(p.warnings.some((w) => w.includes('30')));
  blocked(plan({ photos }, { photos }));
  blocked(plan({ photos }, { photos: [product.photos[0]] }));
  blocked(plan({}, { photos: ['https://cdn.ozon.ru.example.org/1.jpg'] }));
  equal(plan({ photos }, { photos: [photos[4], photos[2]] }).photos, [photos[4], photos[2]]);
  equal(plan({}, { photos: [] }).photos, []);
});

test('Name alias matching preserves distinct quantity, dosage, net and gross weights', () => {
  const fields = [
    attr(1, 'Состав', { maxCount: 0 }),
    attr(2, 'Количество капсул/таблеток (шт.)', { type: 4 }),
    attr(3, 'Вес товара без упаковки (г)', { type: 4, unit: 'г' }),
    attr(4, 'Срок годности'),
    attr(5, 'Объем (мл)', { type: 4 }),
    attr(6, 'Количество упаковок (шт.)', { type: 4 }),
  ];
  const p = plan(
    {
      attributes: [
        { name: 'Состав продукта', values: ['А', 'Б'] },
        { name: 'Количество капсул, шт.', values: ['60'] },
        { name: 'Масса нетто, кг', values: ['0,02'] },
        { name: 'Срок годности, мес', values: ['24'] },
        { name: 'Объём, л', values: ['0.75'] },
        { name: 'Содержание вещества, мг', values: ['123'] },
      ],
    },
    {},
    { fields },
  );
  equal(ready(p).characteristics, [
    { id: 1, value: ['А', 'Б'] },
    { id: 2, value: 60 },
    { id: 3, value: 20 },
    { id: 4, value: ['24 мес.'] },
    { id: 5, value: 750 },
  ]);
  equal(field(p, 'c6').value, '');
  equal(p.unmapped, ['Содержание вещества, мг']);
});
test('Ozon duration in days keeps the exact unit, and single text preserves semicolons', () => {
  const fields = [attr(3, 'Срок годности'), attr(5, 'Состав')];
  const source = {
    attributes: [
      { name: 'Срок годности в днях', values: ['731'] },
      { name: 'Состав', values: ['Вода; сахар'] },
    ],
  };
  equal(ready(plan(source, {}, { fields })).characteristics, [
    { id: 3, value: ['731 дн.'] },
    { id: 5, value: ['Вода; сахар'] },
  ]);
  const several = { attributes: [{ name: 'Состав', values: ['Вода', 'Сахар'] }] };
  blocked(plan(several, {}, { fields }), 'c5');
  equal(ready(plan(several, { manual: { c5: 'Вода; сахар' } }, { fields })).characteristics, [
    { id: 5, value: ['Вода; сахар'] },
  ]);
});
test('Ambiguous, conflicting or missing units do not copy blindly', () => {
  const info = { fields: [attr(1, 'Масса нетто', { required: true, type: 4, unit: 'г' })] };
  for (const [name, value] of [
    ['Масса нетто, мл', '50'],
    ['Масса нетто, кг', '23 г'],
    ['Масса нетто', '12'],
  ]) {
    const p = plan({ attributes: [{ name, values: [value] }] }, {}, info);
    blocked(p, 'c1');
    equal(field(p, 'c1').value, '');
  }
  const p = plan(
    {
      attributes: [
        { name: 'Масса нетто, кг', values: ['12'] },
        { name: 'Масса нетто, г', values: ['15'] },
      ],
    },
    {},
    info,
  );
  blocked(p, 'c1');
  equal(field(p, 'c1').value, '');
});
test('Numeric, dictionary and cardinality checks', () => {
  const info = {
    fields: [
      attr(1, 'Страна производства', { required: true }),
      attr(2, 'Объём', { type: 4, maxCount: 0 }),
      attr(3, 'Материалы', { maxCount: 2 }),
    ],
    dictionaries: { '1': ['Россия', 'Китай'] },
  };
  blocked(plan({}, { manual: { c1: 'Нет такого значения', c2: '1;2' } }, info), 'c1');
  blocked(plan({}, { manual: { c1: 'Китай', c2: '1;2' } }, info), 'c2');
  blocked(plan({}, { manual: { c1: 'Китай', c3: 'а;б;в' } }, info), 'c3');
  const p = plan(
    { attributes: [{ name: 'Страна-изготовитель', values: ['россия'] }] },
    { manual: { c2: '0,01', c3: 'а; б' } },
    info,
  );
  equal(ready(p).characteristics, [
    { id: 1, value: ['Россия'] },
    { id: 2, value: 0.01 },
    { id: 3, value: ['а', 'б'] },
  ]);
  equal(field(p, 'c1').value, 'Россия');
});
test('Never duplicate named fields in characteristics', () => {
  const fields = [
    attr(1, 'Наименование', { type: 0, required: true }),
    attr(2, 'Вес с упаковкой (г)', { type: 4, existNamedField: true, required: true }),
  ];
  equal(ready(plan({}, {}, { fields })).characteristics, []);
  blocked(plan({}, {}, { fields: [attr(3, 'Новое поле', { type: 7, required: true })] }));
  blocked(
    plan({}, {}, { fields: [attr(4, 'Спецполе', { existNamedField: true, required: true })] }),
  );
});

const declaration = {
  docType: 'Декларация',
  docNumber: 'ТЕСТ Д-123',
  docStart: '2025-01-01',
  docEnd: '2027-01-01',
};
const documents = {
  fields: [
    attr(15001135, 'Декларация', { required: true }),
    attr(15001137, 'Дата'),
    attr(62945173, 'СГР'),
  ],
};
test('Declaration from template uses documents.items, not c15001135 or a fake ID', () => {
  const p = plan({}, { template: declaration }, documents);
  equal(ready(p).documents, {
    items: [
      {
        type: 2,
        number: 'ТЕСТ Д-123',
        startDate: '2025-01-01T00:00:00Z',
        endDate: '2027-01-01T00:00:00Z',
        isEndless: false,
      },
    ],
    excludeDocuments: false,
  });
  equal(field(p, 'docNumber').origin, 'template');
  equal(ready(p).characteristics, []);
  ok(field(p, 'docType2').choices?.includes('СГР'));
});
test('Required, incompatible, stale and incomplete permits', () => {
  blocked(plan({}, {}, documents), 'docType');
  blocked(plan({}, { manual: { docType: 'Документы не требуются' } }, documents), 'docType');
  blocked(plan({}, { manual: declaration }, { fields: [attr(15001136, 'Сертификат')] }), 'docType');
  blocked(plan({}, { manual: { docNumber: 'Номер' } }, documents), 'docType');
  blocked(plan({}, { manual: { ...declaration, docNumber: ' ' } }, documents), 'docNumber');
});
test('Certificate with indefinite duration and multiple document slots', () => {
  const info = { fields: [attr(15001136, 'Сертификат'), attr(62945173, 'СГР')] };
  const manual = {
    ...declaration,
    docType: 'Сертификат',
    docEnd: '',
    docEndless: 'Да',
    docType2: 'СГР',
    docNumber2: 'ТЕСТ-2',
    docTradeName2: 'Демонстрационный товар',
  };
  const docs = ready(plan({}, { manual }, info)).documents;
  equal(docs?.items?.[0].type, 1);
  equal(docs?.items?.[0].isEndless, true);
  equal(docs?.items?.[0].endDate, undefined);
  equal(docs?.items?.[1], { type: 3, number: 'ТЕСТ-2', tradeName: 'Демонстрационный товар' });
  blocked(plan({}, { manual: { ...manual, docTradeName2: '' } }, info), 'docTradeName2');
});
test('Optional permits never produce automatic seller confirmation', () => {
  const info = { fields: [attr(15001135, 'Декларация')] };
  equal(ready(plan({}, {}, info)).documents, undefined);
  equal(ready(plan({}, { manual: { docType: 'Документы не требуются' } }, info)).documents, {
    excludeDocuments: true,
  });
  blocked(
    plan({}, { manual: { ...declaration, docType: 'Документы не требуются' } }, info),
    'docType',
  );
});
for (const [key, value] of [
  ['docStart', '2025-02-29'],
  ['docStart', '2027-06-30'],
  ['docEnd', ''],
  ['docEnd', '2025-12-31'],
  ['docEnd', '2024-12-31'],
  ['docEnd', '01.01.2030'],
]) {
  test('Check permit date ' + key + ' ' + value, () =>
    blocked(plan({}, { template: declaration, manual: { [key]: value } }, documents), key),
  );
}
test('Reject conflicting duration and duplicate permits', () => {
  blocked(plan({}, { manual: { ...declaration, docEndless: 'Да' } }, documents), 'docEnd');
  blocked(
    plan(
      {},
      {
        manual: {
          ...declaration,
          docType2: declaration.docType,
          docNumber2: declaration.docNumber,
          docStart2: declaration.docStart,
          docEnd2: declaration.docEnd,
        },
      },
      documents,
    ),
    'docNumber2',
  );
});
test('Permit code and mandatory marking cannot be assumed', () => {
  const info = {
    fields: [...documents.fields, attr(11, 'Код ТН ВЭД')],
    dictionaries: { '11': ['0000000001'] },
    markedCodes: ['0000000001'],
  };
  blocked(plan({}, { template: declaration }, info), 'c11');
  const template = { ...declaration, c11: '0000.00.00.01' };
  blocked(plan({}, { template }, info), 'kizMarked');
  blocked(plan({ barcodes: [] }, { template, manual: { kizMarked: 'Да' } }, info), 'barcode');
  blocked(plan({}, { template, manual: { kizMarked: 'Нет' } }, info), 'kizMarked');
  const p = plan({}, { template, manual: { kizMarked: 'Да' } }, info);
  equal(ready(p).kizMarked, true);
  equal(ready(p).characteristics, [{ id: 11, value: ['0000000001'] }]);
});

test('Templates cannot inject identity values or a marking confirmation', () => {
  for (const key of ['vendorCode', 'barcode', 'gtin', 'kizMarked']) {
    blocked(plan({}, { template: { [key]: 'Да' }, replace: true }));
  }
});
test('Explicit count without a unit is pieces, never packaging or a fractional amount', () => {
  const fields = [attr(4, 'Количество капсул/таблеток (шт.)', { type: 4, required: true })];
  const source = { attributes: [{ name: 'Количество капсул', values: ['36'] }] };
  equal(ready(plan(source, {}, { fields })).characteristics, [{ id: 4, value: 36 }]);
  blocked(plan(source, { manual: { c4: '3,5' } }, { fields }), 'c4');
});
test('Duration units are not guessed and grams are distinct from kilograms', () => {
  const fields = [attr(1, 'Срок годности, дней', { type: 4, required: true })];
  blocked(
    plan({ attributes: [{ name: 'Срок годности, мес.', values: ['9'] }] }, {}, { fields }),
    'c1',
  );
  equal(
    ready(
      plan(
        { attributes: [{ name: 'Вес нетто', values: ['250 мг'] }] },
        {},
        { fields: [attr(2, 'Масса нетто, г', { type: 4, required: true })] },
      ),
    ).characteristics,
    [{ id: 2, value: 0.25 }],
  );
});
test('One template cannot reuse a declaration number as a certificate', () => {
  blocked(
    plan({}, { template: declaration, manual: { docType: 'Сертификат' } }, documents),
    'docNumber',
  );
});
test('Switching permit type must also clear the former dates and registry data', () => {
  const manual = { docType: 'СГР', docNumber: 'ТЕСТ-СГР', docTradeName: 'Образец' };
  const info = { fields: [attr(15001135, 'Декларация'), attr(62945173, 'СГР')] };
  const stale = plan({}, { template: declaration, manual }, info);
  blocked(stale, 'docStart');
  blocked(stale, 'docEnd');
  const reset = plan(
    {},
    { template: declaration, manual: { ...manual, docStart: '', docEnd: '' } },
    info,
  );
  equal(ready(reset).documents?.items, [{ type: 3, number: 'ТЕСТ-СГР', tradeName: 'Образец' }]);
});
const optionalPermits = {
  fields: [
    attr(15001135, 'Декларация'),
    attr(15001136, 'Сертификат'),
    attr(62945173, 'СГР'),
    attr(15001574, 'РУ на медицинское изделие'),
    attr(1897013, 'РУ на лекарственный препарат'),
  ],
};
const registration = { docType: 'СГР', docNumber: 'ТЕСТ-СГР', docTradeName: 'Образец' };
test('Permit names, type choices and absence confirmation use the same vocabulary', () => {
  equal(field(plan({}, {}, optionalPermits), 'docType').choices, [
    'Декларация',
    'Сертификат',
    'СГР',
    'РУ на медицинское изделие',
    'РУ на лекарственный препарат',
    noPermits,
  ]);
  equal(
    [2, 1, 3, 4, 9].map(permitName),
    optionalPermits.fields.map((f) => f.name),
  );
  ok(permitName(99).includes('99'));
});
test('Only the changed permit slot is cleared, including details hidden by its previous type', () => {
  const stable = {
    ...declaration,
    docType12: 'СГР',
    docNumber12: 'ТЕСТ-12',
    title: 'Личное',
    c1: 'Значение',
  };
  const edit = Object.freeze({
    ...stable,
    docType2: 'Декларация',
    docNumber2: 'ТЕСТ-2',
    docStart2: '2025-01-01',
    docEnd2: '2027-01-01',
    docEndless2: 'Нет',
    docTradeName2: 'Старое',
    docApplicant2: 'Старое',
    docProductNumber2: 'ТЕСТ-0',
  });
  for (const template of [true, false]) {
    equal(changeFieldValue(edit, 'docType2', 'СГР', template), { ...stable, docType2: 'СГР' });
    equal(changeFieldValue(edit, 'docType2', 'Декларация', template), edit);
    equal(changeFieldValue(edit, 'docType2', undefined, template), stable);
  }
  equal(changeFieldValue(edit, 'docType2', '', true), stable);
  equal(changeFieldValue(edit, 'docType2', '', false), { ...stable, docType2: '' });
  equal(changeFieldValue({ ...declaration, brand: 'Личное' }, 'brand', '', false), {
    ...declaration,
    brand: '',
  });
  equal(changeFieldValue({ ...declaration, brand: 'Личное' }, 'brand', '', true), declaration);
});
test('Changing the first permit type never silently reuses a number or dates from the template', () => {
  const template = Object.freeze({ ...declaration, docEndless: 'Нет' });
  const before = { title: 'Своё', docNumber: 'ТЕСТ-1' };
  const selected = changeFieldValue(before, 'docType', 'СГР', false, template);
  equal(selected, {
    title: 'Своё',
    docType: 'СГР',
    docNumber: '',
    docStart: '',
    docEnd: '',
    docEndless: '',
  });
  const empty = plan({}, { template, manual: selected }, optionalPermits);
  blocked(empty, 'docNumber');
  blocked(empty, 'docTradeName');
  ok(!empty.fields.some((f) => ['docStart', 'docEnd', 'docEndless'].includes(f.key)));
  const populated = { ...selected, ...registration };
  equal(ready(plan({}, { template, manual: populated }, optionalPermits)).documents?.items, [
    { type: 3, number: 'ТЕСТ-СГР', tradeName: 'Образец' },
  ]);
  const wrongSource = changeFieldValue(populated, 'docNumber', undefined, false, template);
  blocked(plan({}, { template, manual: wrongSource }, optionalPermits), 'docNumber');
  const reset = changeFieldValue(populated, 'docType', undefined, false, template);
  equal(reset, { title: 'Своё' });
  const restored = plan({}, { template, manual: reset }, optionalPermits);
  equal(field(restored, 'docNumber').origin, 'template');
  equal(ready(restored).documents?.items?.[0].number, template.docNumber);
});
test('Blank manual type masks inherited data, selecting the same type preserves individual values', () => {
  const manual = changeFieldValue({}, 'docType', '', false, declaration);
  equal(ready(plan({}, { template: declaration, manual }, optionalPermits)).documents, undefined);
  blocked(plan({}, { template: declaration, manual }, documents), 'docType');
  const excluded = changeFieldValue({}, 'docType', noPermits, false, declaration);
  equal(ready(plan({}, { template: declaration, manual: excluded }, optionalPermits)).documents, {
    excludeDocuments: true,
  });
  const custom = { docNumber: 'ТЕСТ-ИНОЙ' };
  const same = changeFieldValue(custom, 'docType', declaration.docType, false, declaration);
  equal(same.docNumber, custom.docNumber);
  equal(changeFieldValue(same, 'docType', undefined, false, declaration), {});
});
test('A manual number keeps its permit type across bulk replacements until the slot is reset', () => {
  const certificate = { ...declaration, docType: 'Сертификат', docNumber: 'ТЕСТ-С' };
  const manual = changeFieldValue({ title: 'Личное' }, 'docNumber', 'ТЕСТ-Д', false, declaration);
  equal(manual, { title: 'Личное', docType: declaration.docType, docNumber: 'ТЕСТ-Д' });
  const initial = { subjectId: subject.id, manual, template: declaration };
  equal(ready(plan({}, initial, optionalPermits)).documents?.items?.[0].number, 'ТЕСТ-Д');
  const replaceTemplate = (edit: ProductEdit) =>
    applyTemplate(
      { subjects: {}, templates: [], edits: { [product.id]: edit } },
      [{ product, proof: 'test' }],
      { id: 't', name: 'Новое', subjectId: subject.id, replace: true, values: certificate },
    ).draft.edits[product.id];
  const changed = replaceTemplate(initial);
  const conflict = plan({}, changed, optionalPermits);
  equal(field(conflict, 'docType').value, declaration.docType);
  equal(field(conflict, 'docNumber').value, 'ТЕСТ-Д');
  blocked(conflict, 'docStart');
  blocked(conflict, 'docEnd');
  // Reset either before or after applying the new template. A now-unbound
  // manual number must never resurface under a different type.
  for (const edit of [initial, changed]) {
    const reset = changeFieldValue(edit.manual, 'docType', undefined, false, edit.template);
    equal(reset, { title: 'Личное' });
    const restored = plan({}, replaceTemplate({ ...edit, manual: reset }), optionalPermits);
    const permit = ready(restored).documents?.items?.[0];
    equal([permit?.type, permit?.number], [1, certificate.docNumber]);
  }
});
test('Only a nonempty manual detail pins its own numbered type', () => {
  const inherited = { ...declaration, docType2: permitName(4) };
  const first = { docType: registration.docType, docNumber: registration.docNumber };
  for (const key of [
    'docNumber2',
    'docStart2',
    'docEnd2',
    'docEndless2',
    'docTradeName2',
    'docProductNumber2',
    'docApplicant2',
  ]) {
    equal(changeFieldValue(first, key, 'ТЕСТ', false, inherited), {
      ...first,
      [key]: 'ТЕСТ',
      docType2: inherited.docType2,
    });
    equal(changeFieldValue(first, key, '', false, inherited), { ...first, [key]: '' });
    equal(changeFieldValue(first, key, undefined, false, inherited), first);
    equal(changeFieldValue(first, key, 'ТЕСТ', true, inherited), { ...first, [key]: 'ТЕСТ' });
    const own = { ...first, docType2: 'Сертификат' };
    equal(changeFieldValue(own, key, 'ТЕСТ', false, inherited), { ...own, [key]: 'ТЕСТ' });
  }
});
test('Unbound details in a saved draft cannot be assigned to a different type by a template', () => {
  const manual = { docNumber: 'ТЕСТ-СТАРЫЙ' };
  blocked(plan({}, { manual, template: declaration }, optionalPermits), 'docType');
  const revised = changeFieldValue(manual, 'docNumber', 'ТЕСТ-НОВЫЙ', false, declaration);
  const confirmed = plan({}, { manual: revised, template: declaration }, optionalPermits);
  equal(ready(confirmed).documents?.items?.[0].number, 'ТЕСТ-НОВЫЙ');
  const untyped = { docNumber: 'ТЕСТ-СТАРЫЙ' };
  const typed = { docType: registration.docType, docTradeName: registration.docTradeName };
  blocked(plan({}, { manual: typed, template: untyped }, optionalPermits), 'docNumber');
});
test('A new certificate needs its own start and expiry, including in a later template slot', () => {
  const old = {
    ...registration,
    docType2: 'Декларация',
    docNumber2: 'ТЕСТ-Д',
    docStart2: declaration.docStart,
    docEnd2: declaration.docEnd,
  };
  const changed = changeFieldValue(old, 'docType2', 'Сертификат', true);
  equal(changed, { ...registration, docType2: 'Сертификат' });
  const template = { ...changed, docNumber2: 'ТЕСТ-С' };
  const incomplete = plan({}, { template }, optionalPermits);
  blocked(incomplete, 'docStart2');
  blocked(incomplete, 'docEnd2');
  const perpetual = { ...template, docEndless2: 'Да' };
  blocked(plan({}, { template: perpetual }, optionalPermits), 'docStart2');
  const done = plan(
    {},
    { template: { ...perpetual, docStart2: declaration.docStart } },
    optionalPermits,
  );
  equal(ready(done).documents?.items?.[1], {
    type: 1,
    number: 'ТЕСТ-С',
    startDate: '2025-01-01T00:00:00Z',
    isEndless: true,
  });
});
test('Inapplicable registry details and SGR dates in saved drafts block publication until cleared', () => {
  for (const [base, extras] of [
    [declaration, { docTradeName: 'Текст', docApplicant: 'Текст', docProductNumber: 'Номер' }],
    [registration, { docStart: '2025-01-01', docEnd: '2027-01-01', docEndless: 'Нет' }],
  ] as const) {
    for (const [key, value] of Object.entries(extras)) {
      const stale = { ...base, [key]: value };
      blocked(plan({}, { manual: stale }, optionalPermits), key);
      blocked(plan({}, { template: stale }, optionalPermits), key);
      const cleared = changeFieldValue({}, key, '', false, stale);
      ready(plan({}, { template: stale, manual: cleared }, optionalPermits));
    }
  }
});
test('Medical registration accepts applicant and product number only for the right permit', () => {
  const device = { ...declaration, docType: permitName(4), docProductNumber: 'ТЕСТ-2' };
  blocked(plan({}, { manual: device }, optionalPermits), 'docApplicant');
  const full = ready(plan({}, { manual: { ...device, docApplicant: 'Образец' } }, optionalPermits))
    .documents?.items?.[0];
  equal([full?.type, full?.applicant, full?.productNumber], [4, 'Образец', 'ТЕСТ-2']);
  const drug = { docType: permitName(9), docNumber: 'ТЕСТ-3', docProductNumber: 'ТЕСТ-4' };
  equal(ready(plan({}, { manual: drug }, optionalPermits)).documents?.items?.[0], {
    type: 9,
    number: 'ТЕСТ-3',
    productNumber: 'ТЕСТ-4',
  });
  blocked(
    plan({}, { manual: { ...drug, docApplicant: 'Лишнее' } }, optionalPermits),
    'docApplicant',
  );
});
test('A count for one dosage form is never a count for another', () => {
  const source = { attributes: [{ name: 'Количество капсул', values: ['40'] }] };
  const fields = [attr(1, 'Количество таблеток, шт.', { type: 4, required: true })];
  const p = plan(source, {}, { fields });
  blocked(p, 'c1');
  equal(field(p, 'c1').value, '');
  equal(p.unmapped, ['Количество капсул']);
});
test('Order of the WB directory does not change an approved payload', () => {
  const fields = [attr(7, 'Описание состава'), attr(3, 'Цвет')];
  const manual = { c7: 'состав', c3: 'зелёный' };
  equal(
    ready(plan({}, { manual }, { fields })),
    ready(plan({}, { manual }, { fields: fields.slice().reverse() })),
  );
});
test('Ambiguous and unavailable dictionaries are not accepted as validation', () => {
  const fields = [attr(3, 'Цвет')];
  for (const dictionary of [[], ['Зелёный', 'зелЕный']])
    blocked(
      plan({}, { manual: { c3: 'ЗЕЛЕНЫЙ' } }, { fields, dictionaries: { 3: dictionary } }),
      'c3',
    );
});
test('KIZ check applies to every supplied code', () => {
  const info = {
    fields: [attr(3, 'ТН ВЭД', { maxCount: 2 })],
    markedCodes: ['002'],
    dictionaries: { '3': ['001', '002'] },
  };
  blocked(plan({}, { manual: { c3: '001; 002' } }, info), 'kizMarked');
  const marked = ready(
    plan(
      { barcodes: [] },
      { manual: { c3: '002', kizMarked: 'Да', gtin: '00012345600012' } },
      info,
    ),
  );
  equal(marked.gtin, '00012345600012');
  equal(marked.sizes[0].skus, undefined);
});
const replacement = {
  id: 'replacement',
  name: 'Другой документ',
  subjectId: subject.id,
  replace: true,
  values: { ...declaration, docNumber: 'ТЕСТ Д-2', docStart: '2024-03-01', docEnd: '2028-03-01' },
};
test('A bulk template with the same type cannot cross-fill manual permit numbers or dates', () => {
  for (const [key, value] of [
    ['docNumber', 'ТЕСТ Д-3'],
    ['docStart', '2025-02-01'],
    ['docEnd', '2027-02-01'],
  ]) {
    const manual = Object.freeze(changeFieldValue({}, key, value, false, declaration));
    const edit = { subjectId: subject.id, template: declaration, manual };
    const expected = ready(plan({}, edit, optionalPermits)).documents;
    const draft = { subjects: {}, templates: [], edits: { [product.id]: edit } };
    const changed = applyTemplate(draft, [{ product, proof: 'test' }], replacement).draft.edits[
      product.id
    ];
    const detached = changeTemplate(edit);
    for (const after of [changed, detached, changeTemplate(detached, replacement)]) {
      equal(ready(plan({}, after, optionalPermits)).documents, expected);
    }
    equal(draft.edits[product.id].manual, manual);
    equal(wouldMixPermit(manual, key, declaration), false);
    equal(wouldMixPermit(changed.manual, 'docType', changed.template), false);
    for (const detail of ['docNumber', 'docStart', 'docEnd']) {
      equal(wouldMixPermit(changed.manual, detail, changed.template), true);
      const partial = changeFieldValue(changed.manual, detail, undefined, false, changed.template);
      blocked(plan({}, { ...changed, manual: partial }, optionalPermits), detail);
    }
    const reset = changeFieldValue(changed.manual, 'docType', undefined, false, changed.template);
    equal(reset, {});
    equal(
      ready(plan({}, { ...changed, manual: reset }, optionalPermits)).documents,
      ready(plan({}, { template: replacement.values }, optionalPermits)).documents,
    );
  }
});
test('A pinned numbered registration keeps only its own details while a clean first slot follows the template', () => {
  const template = {
    ...declaration,
    docType2: 'СГР',
    docNumber2: 'ТЕСТ-1',
    docTradeName2: 'Прежний',
  };
  const manual = changeFieldValue({}, 'docTradeName2', 'Свой', false, template);
  const changed = changeTemplate(
    { template, manual },
    {
      ...replacement,
      values: {
        ...replacement.values,
        docType2: 'СГР',
        docNumber2: 'ТЕСТ-2',
        docTradeName2: 'Новый',
      },
    },
  );
  const items = ready(plan({}, changed, optionalPermits)).documents?.items;
  equal(items?.[0].number, replacement.values.docNumber);
  equal(items?.[1], { type: 3, number: 'ТЕСТ-1', tradeName: 'Свой' });
});
test('A new permit cannot supply missing manual dates or turn a finite document into an endless one', () => {
  const partial = { manual: { docType: declaration.docType, docNumber: 'Свой' }, template: {} };
  const changed = plan({}, changeTemplate(partial, replacement), optionalPermits);
  blocked(changed, 'docStart');
  blocked(changed, 'docEnd');
  const edit = {
    manual: changeFieldValue({}, 'docEnd', '2027-06-30', false, declaration),
    template: declaration,
  };
  const endless = {
    ...replacement,
    values: { ...replacement.values, docEnd: '', docEndless: 'Да' },
  };
  equal(
    ready(plan({}, changeTemplate(edit, endless), optionalPermits)).documents,
    ready(plan({}, edit, optionalPermits)).documents,
  );
  const deliberateBlank = {
    manual: changeFieldValue({}, 'docEnd', '', false, declaration),
    template: declaration,
  };
  blocked(plan({}, changeTemplate(deliberateBlank, endless), optionalPermits), 'docEnd');
});
const identifiers: SubjectInfo = {
  subject,
  fields: [attr(11, 'ТН ВЭД'), attr(12, 'Цвет'), attr(13, 'ТН ВЭД')],
  markedCodes: ['001', '002'],
  dictionaries: { 11: ['001', '002'], 13: ['001', '002'] },
};
test('Every outgoing TN VED field is checked and shown exactly as sent, including leading zeros', () => {
  blocked(plan({}, { manual: { c13: '002' } }, identifiers), 'kizMarked');
  const inputs: ProductEdit['manual'][] = [{ c13: '002' }, { c11: '001', c13: '002' }];
  for (const manual of inputs) {
    const variant = ready(plan({}, { manual: { ...manual, kizMarked: 'Да' } }, identifiers));
    equal(outgoingTnved(identifiers, variant.characteristics), Object.values(manual));
  }
});
test('An answer about marking belongs to the current article, GTIN, barcode and TN VED', () => {
  const edit = { manual: Object.freeze({ c11: '001', kizMarked: 'Да' }), template: {} };
  for (const [key, value] of Object.entries({
    c11: '002',
    c13: '002',
    barcode: '',
    gtin: '00012345600012',
    vendorCode: 'ТЕСТ-2',
  })) {
    const manual = changeFieldValue(edit.manual, key, value, false);
    const changed = checkMarkingEdit(edit, { ...edit, manual }, identifiers);
    equal(changed.manual.kizMarked, undefined);
    blocked(plan({}, changed, identifiers), 'kizMarked');
  }
  const next = { ...edit, manual: { ...edit.manual, title: 'Новый', c12: 'Белый' } };
  equal(checkMarkingEdit(edit, next, identifiers).manual.kizMarked, 'Да');
  equal(checkMarkingEdit(edit, next).manual.kizMarked, undefined);
  equal(edit.manual.kizMarked, 'Да');
});
test('Replacing or detaching a TN VED template invalidates marking unless the code stays manually pinned', () => {
  const base = {
    subjectId: subject.id,
    template: { c11: '001' },
    replace: true,
    manual: { kizMarked: 'Да' },
  };
  const next = { ...replacement, values: { c11: '002' } };
  const bulk = (edit: ProductEdit) =>
    applyTemplate(
      { subjects: {}, templates: [], edits: { [product.id]: edit } },
      [{ product, proof: 'test' }],
      next,
      undefined,
      { [subject.id]: identifiers },
    ).draft.edits[product.id];
  const changed = bulk(base);
  equal(changed.manual.kizMarked, undefined);
  blocked(plan({}, changed, identifiers), 'kizMarked');
  equal(changeTemplate(base, undefined, identifiers).manual.kizMarked, undefined);
  equal(
    changeTemplate(base, { ...next, values: { c11: '001' } }, identifiers).manual.kizMarked,
    'Да',
  );
  equal(
    changeTemplate(base, { ...next, values: { c11: '001' }, replace: false }, identifiers).manual
      .kizMarked,
    undefined,
  );
  equal(bulk({ ...base, manual: { ...base.manual, c11: '001' } }).manual.kizMarked, 'Да');
});
test('Do not mutate source or edit data while planning', () => {
  const input = { manual: { title: '' }, template: { title: 'Набор' } };
  const before = JSON.stringify([product, input, documents]);
  planProduct(product, input, { subject, ...documents }, today);
  equal(JSON.stringify([product, input, documents]), before);
});
test('Source warnings and marketplace mentions are visible before export', () => {
  const p = plan({
    warnings: ['Проверьте упаковку'],
    description: 'Цена на Озоне',
    archived: true,
    groupId: '1',
  });
  ok(p.warnings.includes('Проверьте упаковку'));
  ok(p.warnings.some((w) => w.includes('площадок')));
  ok(p.warnings.some((w) => w.includes('архиве')));
  ok(p.warnings.some((w) => w.includes('отдельная карточка')));
});
console.log('Transfer planner: ' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exitCode = 1;
