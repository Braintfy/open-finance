// PURPOSE: Exercise the offline Ozon review CSV importer using synthetic, non-personal fixtures.
import assert from 'node:assert/strict';
import { parseReviewFiles, ReviewCsvError } from '../src/lib/ozon-export/review-csv';

const encode = (text: string) => new TextEncoder().encode(text);
function windows1251(text: string) {
  const table = [
    ...new TextDecoder('windows-1251').decode(Uint8Array.from({ length: 256 }, (_, i) => i)),
  ];
  return Uint8Array.from(
    [...text].map((c) => {
      const n = table.indexOf(c);
      assert.ok(n >= 0);
      return n;
    }),
  );
}
const uuid = '01234567-89ab-4cde-a123-456789abcdef';
const photo = 'https://ir-27.ozone.ru/s3/test/1.jpg';
const photo2 = 'https://cdn1.ozone.ru/s3/test/2.jpg';
const video = 'https://cdnvideo.v.ozone.ru/s3/test/3.mp4';
const sku = '000000987654321098765432100';
const excel = encode(
  [
    '\ufeffsep=;',
    'ID отзыва;Ozon SKU ID;Артикул;Оценка;Текст отзыва;Дата и время отзыва (МСК);Лайки;Дизлайки;Фото № 1;Фото 2;Видео;Ответ продавца;Статус ответа;Статус заказа;Влияет на рейтинг;Дополнительно',
    uuid +
      ';"=""' +
      sku +
      '""";="0008";5,0;"Текст; ""цитата""\r\nвторая строка";10.10.2026 12:45;3;0;"' +
      photo +
      ';' +
      photo2 +
      '";' +
      photo +
      ';' +
      video +
      ';Тест;Опубликован;Выкуплен;Да;private-sentinel',
  ].join('\r\n'),
);
const cp = windows1251(
  'Артикул продавца;Звёзды;Отзыв;Ответ;Достоинства;Недостатки\r\nАРТ-01;4;;private-sentinel;Вес;Размер\r\n',
);
const english = encode(
  'review_id,sku,offer_id,rating,review_text,published_at,photos,order_status,is_rating_participant,status\n' +
    'review-2,123,ART,3,"A, B",2026-01-01T00:00:00Z,"[""' +
    photo +
    '"" , ""' +
    photo2 +
    '""]",DELIVERED,false,PROCESSED\n',
);
const tsv = encode('Review ID\tSKU\tRating\tText\tPhotos amount\ntextless\t\t5\t\t1\n');
const result = parseReviewFiles([excel, cp, english, tsv, excel]);
assert.equal(result.rows.length, 4);
assert.equal(result.duplicates, 1);
const [a, b, c, d] = result.rows;
assert.equal(a.sku, sku);
assert.equal(a.id, uuid);
assert.equal(a.offerId, '0008');
assert.equal(a.rating, 5);
assert.equal(a.text, 'Текст; "цитата"\r\nвторая строка');
assert.equal(a.publishedAt, '10.10.2026 12:45');
assert.equal(a.likes, 3);
assert.equal(a.dislikes, 0);
assert.equal(a.raw['Дополнительно'], 'private-sentinel');
assert.equal(a.isRatingParticipant, true);
assert.equal(a.orderStatus, 'Выкуплен');
assert.equal(a.replies[0].text, 'Тест');
assert.deepEqual(a.photos, [photo, photo2]);
assert.deepEqual(a.videos, [video]);
assert.equal(b.offerId, 'АРТ-01');
assert.equal(b.rating, 4);
assert.equal(b.text, '');
assert.equal(b.advantages, 'Вес');
assert.equal(b.disadvantages, 'Размер');
assert.equal(b.replies.length, 0);
assert.equal(b.raw['Ответ'], 'private-sentinel');
assert.ok(b.warnings.some((message) => message.includes('публикац')));
assert.equal(c.text, 'A, B');
assert.equal(c.isRatingParticipant, false);
assert.equal(c.status, 'PROCESSED');
assert.deepEqual(c.photos, [photo, photo2]);
assert.equal(d.id, 'textless');
assert.equal(d.sku, '');
assert.equal(d.text, '');
assert.equal(d.rating, 5);
assert.ok(d.warnings.some((message) => message.includes('SKU')));
assert.ok(d.warnings.some((message) => message.includes('медиа')));
assert.doesNotMatch(JSON.stringify(result.warnings), /private-sentinel|https:/);

// Missing IDs never collapse, even for repeated imports of identical textless reviews.
const repeated = parseReviewFiles([cp, cp]);
assert.equal(repeated.duplicates, 0);
assert.equal(repeated.rows.length, 2);
assert.notEqual(repeated.rows[0].id, repeated.rows[1].id);
assert.deepEqual(parseReviewFiles([cp, cp]), repeated);
assert.ok(repeated.warnings.some((message) => message.includes('повтор')));
const missing = parseReviewFiles([encode('Review ID;SKU;Article;Rating\n—;—;A;4\n—;—;B;5')]);
assert.equal(missing.rows.length, 2);
assert.notEqual(missing.rows[0].id, missing.rows[1].id);
assert.equal(missing.rows[0].sku, '');
const conflict = encode('Review ID,SKU,Text\nreview-2,999,private-sentinel\n');
const changed = parseReviewFiles([english, conflict, conflict, english]);
assert.equal(changed.rows.length, 1);
assert.equal(changed.duplicates, 3);
assert.equal(changed.rows[0].sku, '123');
assert.equal(changed.rows[0].conflict, true);
const replyHeader = 'Review ID;SKU;Rating;Reply;Reply status;Photo\n';
const replyA = encode(replyHeader + 'x;11;5;private-sentinel;published;' + photo);
const replyB = encode(replyHeader + 'x;22;5;private-sentinel;rejected;' + photo2);
for (const reports of [
  [replyA, replyB],
  [replyB, replyA],
]) {
  const [row] = parseReviewFiles(reports).rows;
  assert.equal(row.conflict, true);
  assert.deepEqual(row.replies, []);
  assert.deepEqual(new Set(row.photos), new Set([photo, photo2]));
}
const mixed = parseReviewFiles([
  encode(
    'SKU;Rating;Reply;Reply status;Ответ продавца;Статус ответа\n12;5;ok;published;private-sentinel;',
  ),
]);
assert.equal(mixed.rows[0].replies.length, 0);
for (const column of ['Ссылка на фото отзыва', 'Фотографии отзыва', 'Фото к отзыву']) {
  const data = parseReviewFiles([encode('SKU;' + column + '\n12;' + photo)]);
  assert.deepEqual(data.rows[0].photos, [photo]);
}
const unknown = parseReviewFiles([encode('SKU;Оценка;Внешнее фото товара 1\n12;5;' + photo)]);
assert.ok(unknown.rows[0].warnings.some((w) => w.includes('столбец с медиа')));
assert.equal((changed.rows[0].raw.alternatives as unknown[]).length, 1);
assert.ok(changed.warnings.some((message) => message.includes('разные данные')));
assert.doesNotMatch(JSON.stringify(changed.warnings), /private-sentinel/);
const twins = parseReviewFiles([encode('ID отзыва;SKU;Отзыв\n1;12;Хорошо\n2;12;Хорошо\n')]);
assert.deepEqual(
  twins.rows.map((row) => row.id),
  ['1', '2'],
);
assert.equal(twins.rows[0].rating, null);
const unsafe = parseReviewFiles([
  encode(
    'SKU;Оценка;Фото;Видео\n123;5;https://private-sentinel.invalid/p.jpg;http://127.0.0.1/v.mp4',
  ),
]);
assert.deepEqual(unsafe.rows[0].photos, []);
assert.deepEqual(unsafe.rows[0].videos, []);
assert.doesNotMatch(JSON.stringify(unsafe.warnings), /private-sentinel|127\.0\.0\.1/);

const longText = 'abc\n'.repeat(14000);
const chunked = parseReviewFiles([
  encode(
    'SKU;Text\n' + Array.from({ length: 6 }, (_, n) => n + ';"' + longText + 'fin"').join('\n'),
  ),
]);
assert.equal(chunked.rows.length, 6);
assert.equal(chunked.rows[5].text, longText + 'fin');

function rejected(files: Uint8Array[]) {
  assert.throws(
    () => parseReviewFiles(files),
    (error: Error) => {
      assert.ok(error instanceof ReviewCsvError);
      assert.match(error.message, /CSV/);
      assert.doesNotMatch(error.message + JSON.stringify(error), /private-sentinel|https:/);
      return true;
    },
  );
}
for (const bad of [
  '',
  'SKU;Text\n',
  'SKU;Цена\n12;100',
  'Review ID;SKU\nr1;10',
  'Review ID;SKU;Rating\n;;5',
  'Review ID;SKU;Text\nr1;10;',
  'SKU;Rating;Photos count\n12;;0',
  'SKU;Rating;Text;Order status;Статус получения\n12;5;ok;DELIVERED;Отменённый',
  'ID;sku;date;price\n9;123;12.12.2026;42',
  'Без заголовка\nprivate-sentinel',
  'SKU;Отзывы;Фото\n12;private-sentinel',
  'SKU;Text\n12;private-sentinel;extra',
  'SKU;Text\n12;"private-sentinel',
  'SKU;Text\n12;valid\n"',
  'SKU;Text\n12;"private-sentinel"broken',
  'SKU;Rating\n12;6',
  'SKU;Rating\n1.005E+21;5',
  'SKU;Rating\n12;private-sentinel',
  'SKU;Text;Text\n12;private-sentinel;test',
  'SKU;Text;__proto__\n12;private-sentinel;test',
  'SKU;Text\nSKU;Text',
  'SKU;Text\n12;foo\0bar',
  'SKU;Text\n12;' + 'x'.repeat(65537),
  'SKU;Text\n12;' + ';'.repeat(300000),
  'SKU;Text\n12;valid\n13;private-sentinel;extra',
  'SKU;Text;Photos\n12;;"' +
    Array.from({ length: 101 }, (_, i) => 'https://ir.ozone.ru/' + i + '.jpg').join('|') +
    '"',
])
  rejected([excel, encode(bad)]);
rejected([]);
rejected(Array(61).fill(english));
rejected(Array(33).fill(new Uint8Array(1024 ** 2)));
rejected([Uint8Array.of(0xef, 0xbb, 0xbf, 0xff)]);
assert.throws(() => parseReviewFiles([english, encode('SKU;Text\n12;valid\n"')]), /Файл №2/);
rejected([encode('Review ID;SKU;Text\n' + 'id;1;fine\n'.repeat(50001))]);
console.log('OK · Ozon review CSV checks passed');
