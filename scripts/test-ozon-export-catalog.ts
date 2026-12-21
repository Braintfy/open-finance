// PURPOSE: Round-trip saved catalog workbooks and verify Market YML identity, scope and safe failures offline.
import assert from 'node:assert/strict';
import { read, utils, type WorkBook } from 'xlsx';
import {
  createCatalogFile,
  type CatalogProduct as Product,
} from '../src/lib/ozon-export/catalog-formats';
import { catalogConflicts } from '../src/lib/ozon-export/catalog-fields';
import { ExportIssue } from '../src/lib/ozon-export/types';

const captured = '2024-04-21T21:02:03.000Z';
const marker = 'do-not-copy-example';
const signed = 'https://cdn.invalid/image?X-Amz-Signature=' + marker;
const attribute = (id: string, name: string, ...values: string[]) => ({
  id,
  name,
  source: 'attributes',
  values,
});
const sample: Product = {
  productId: '67220192000000111',
  offerId: '0001_x0041_',
  name: 'Тестовый набор <A> & B',
  skus: ['1111111111'],
  barcodes: ['OZN-1', '1111111111', '4006381333931', '4006381333931'],
  archived: false,
  description: '<p>Чай &amp; травы</p>',
  groupId: '3',
  price: '0199.90',
  oldPrice: '300.00',
  currency: 'RUB',
  categoryPath: ['Еда & напитки', 'Чай'],
  categoryId: '7728',
  typeId: '445566',
  attributes: [
    attribute('85', 'Бренд', 'Тест & Ко'),
    attribute('2', 'Состав', 'Листья', 'Цветы'),
    attribute('3', 'Страна-изготовитель', 'Россия'),
    attribute('4', 'ТН ВЭД', '0123.456.789'),
    attribute('11254', 'Rich', marker),
    attribute('6', 'Данные', signed),
    attribute('7', 'Контакт продавца', marker),
    attribute('8', 'Тег "а"', ']]> </offer><price>1'),
    {
      ...attribute('9', 'Объём', '500'),
      source: 'complex_attributes',
      group: 0,
      complexId: '3',
      dictionaryValueIds: ['0008'],
    },
  ],
  dimensions: {
    weight: '299,5',
    weightUnit: 'g',
    width: '120',
    height: '150',
    depth: '102',
    unit: 'mm',
  },
  photos: [
    { file: 'media/products/123/photos-2.jpg', status: 'saved' },
    { file: '../private/' + marker, status: 'saved' },
    { file: signed, status: 'failed' },
  ],
  videos: [{ file: 'media/products/11/videos-1.mp4', status: 'saved' }],
};
const second = {
  ...sample,
  productId: '56',
  offerId: '="&/>',
  name: '=2+2',
  archived: true,
  discounted: true,
  dimensions: { weight: '5', weightUnit: 'unknown', width: '12', unit: 'cm' },
  barcodes: ['2000000000008', '4006381333932'],
  description: signed,
  photos: [],
  videos: [],
  attributes: [
    attribute('85', 'Бренд', 'A', 'B'),
    attribute('2', 'Тест', '@SUM(1)'),
    attribute('3', 'Фото', marker),
    attribute('4', 'Справка', '/api/ozon-export/history?id=' + marker),
  ],
  raw: { hidden: marker },
  reviews: [{ author: marker }],
};
const rows = [sample, second];

function sheet(book: WorkBook, name: string) {
  return utils.sheet_to_json<Record<string, string | number>>(book.Sheets[name], { defval: '' });
}

async function workbook(format: 'xlsx' | 'wb', products = rows as Product[]) {
  const file = await createCatalogFile(format, products, captured);
  assert.match(file.mime, /spreadsheetml/);
  assert.equal(file.filename, (format === 'wb' ? 'wb-' : '') + 'catalog-2024-04-22.xlsx');
  assert.ok(Buffer.isBuffer(file.bytes));
  const book = read(file.bytes, { type: 'buffer', cellFormula: true });
  for (const ws of Object.values(book.Sheets)) {
    for (const key of Object.keys(ws).filter((k) => !k.startsWith('!'))) {
      const cell = ws[key];
      assert.ok(!cell.f && !cell.l);
      assert.ok(!String(cell.v).includes(marker));
    }
  }
  assert.equal(sheet(book, 'Товары').length, products.length);
  return book;
}

async function run() {
  const snapshot = JSON.stringify(rows);
  const wb = await workbook('wb');
  const [a, b] = sheet(wb, 'Товары');
  assert.equal(a['Артикул продавца'], sample.offerId);
  assert.equal(a['ID товара Ozon'], sample.productId);
  assert.equal(a['Предмет WB'], '');
  assert.equal(a['Бренд'], 'Тест & Ко');
  assert.equal(a['Описание'], 'Чай & травы');
  assert.equal(a['Баркоды'], '4006381333931');
  assert.equal(a['ТН ВЭД'], '0123456789');
  assert.equal(a['Страна производства'], 'Россия');
  assert.equal(a['Длина упаковки, см'], 11);
  assert.equal(a['Ширина упаковки, см'], 12);
  assert.equal(a['Высота упаковки, см'], 15);
  assert.equal(a['Вес с упаковкой, кг'], 0.3);
  assert.equal(b['Вес с упаковкой, кг'], '');
  assert.equal(b['Бренд'], '');
  assert.equal(b['Наименование'], '=2+2');
  assert.match(String(b['Проверить']), /архиве/);
  assert.equal(sheet(wb, 'Категории')[0]['Товаров'], 2);
  assert.equal(sheet(wb, 'Категории')[0]['Группа'], b['Группа']);
  const universal = await workbook('xlsx');
  const [first, other] = sheet(universal, 'Товары');
  assert.equal(first['Артикул'], sample.offerId);
  assert.equal(first['Цена карточки Ozon'], '0199.90');
  assert.equal(first['Валюта'], 'RUB');
  assert.equal(first['Описание'], sample.description);
  assert.equal(first['Длина'], '102');
  assert.equal(first['Ед. веса'], 'g');
  assert.equal(other['Артикул'], second.offerId);
  assert.equal(other['Архив Ozon'], 'Да');
  const attributes = sheet(universal, 'Характеристики');
  assert.equal(attributes.filter((r) => r['Свойство Ozon'] === 'Состав').length, 2);
  const prop = attributes.find((r) => r['ID свойства'] === '9')!;
  assert.equal(prop['ID значения'], '0008');
  assert.equal(prop['Группа'], 0);
  assert.deepEqual(
    sheet(universal, 'Медиа').map((r) => r['Путь внутри ZIP']),
    ['site/media/products/123/photos-2.jpg', '', '', 'site/media/products/11/videos-1.mp4'],
  );
  const text = 'x'.repeat(29999) + '🌱' + 'Б'.repeat(6000);
  const lengthy = await workbook('xlsx', [{ ...sample, description: text }]);
  assert.equal(
    sheet(lengthy, 'Тексты')
      .map((r) => r['Текст'])
      .join(''),
    text,
  );

  const xml = await createCatalogFile('yandex', rows, captured);
  assert.equal(xml.filename, 'yandex-catalog-2024-04-22.xml');
  assert.match(xml.mime, /application\/xml/);
  const yml = xml.bytes.toString('utf8');
  assert.ok(
    yml.startsWith(
      '<?xml version="1.0" encoding="UTF-8"?>\n<yml_catalog date="2024-04-22T00:02:03+03:00">',
    ),
  );
  assert.equal(yml.match(/<offer id=/g)?.length, 2);
  assert.ok(yml.includes('<category id="1">Еда &amp; напитки</category>'));
  assert.ok(yml.includes('<category id="2" parentId="1">Чай</category>'));
  assert.equal(yml.match(/<categoryId>2<\/categoryId>/g)?.length, 2);
  assert.ok(yml.includes('<offer id="=&quot;&amp;/&gt;">'));
  assert.ok(yml.includes('<name>Тестовый набор &lt;A&gt; &amp; B</name>'));
  assert.ok(
    yml.includes('<param name="Тег &quot;а&quot;">]]&gt; &lt;/offer&gt;&lt;price&gt;1</param>'),
  );
  assert.ok(yml.includes('<param name="Состав">Листья, Цветы</param>'));
  assert.ok(yml.includes('<description>Чай &amp; травы</description>'));
  assert.ok(yml.includes('<country_of_origin>Россия</country_of_origin>'));
  assert.ok(yml.includes('<barcode>4006381333931</barcode>'));
  assert.ok(yml.includes('<dimensions>10.2/12/15</dimensions>'));
  assert.ok(yml.includes('<weight>0.3</weight>'));
  for (const tag of ['vendor', 'weight', 'dimensions', 'barcode'])
    assert.equal(yml.split('<' + tag + '>').length, 2);
  assert.doesNotMatch(
    yml,
    /<price|<oldprice|<stock|<picture|<shop-sku|<market_category_id|<archive|\/api\/|OZN-1/,
  );
  assert.ok(!yml.includes(marker));
  assert.equal(JSON.stringify(rows), snapshot);

  const conflicting = { ...sample, productId: '2', offerId: 'new' };
  const repeated = await createCatalogFile('yandex', [sample, conflicting], captured);
  assert.ok(!repeated.bytes.toString().includes('<barcode>'));
  const acrossBatches = catalogConflicts([sample, { ...conflicting, archived: true }]);
  const partial = await createCatalogFile('yandex', [sample], captured, acrossBatches);
  assert.ok(!partial.bytes.toString().includes('<barcode>'));
  const splitWb = await createCatalogFile('wb', [sample], captured, acrossBatches);
  const [split] = sheet(read(splitWb.bytes, { type: 'buffer' }), 'Товары');
  assert.equal(split['Баркоды'], '');
  assert.match(String(split['Проверить']), /нескольких товаров этой версии/);
  const issues = (status: number) => (err: unknown) =>
    err instanceof ExportIssue && err.status === status && !err.message.includes(sample.offerId);
  for (const bad of [
    { offerId: '' },
    { offerId: sample.offerId },
    { name: '' },
    { offerId: 'X'.repeat(256) },
    { offerId: signed },
  ]) {
    await assert.rejects(
      createCatalogFile('yandex', [sample, { ...second, ...bad }], captured),
      issues(422),
    );
  }
  await assert.rejects(createCatalogFile('wb', [sample, sample], captured), issues(422));
  await assert.rejects(createCatalogFile('xlsx', [], captured), issues(422));
  await assert.rejects(createCatalogFile('yandex', rows, 'broken'), issues(422));
  await assert.rejects(createCatalogFile('xlsx', Array(2001).fill(sample), captured), issues(422));
  await assert.rejects(
    createCatalogFile(
      'xlsx',
      [
        {
          ...sample,
          attributes: Array(40).fill(attribute('33', 'Test', ...Array(4096).fill('1'))),
        },
      ],
      captured,
    ),
    issues(413),
  );
  console.log('OK · saved catalog files');
}

void run();
