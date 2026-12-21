// PURPOSE: Produce an editable WB category worksheet or a portable XLSX from one saved Ozon version.
import {
  brand,
  catalogText,
  contentAttribute,
  type CatalogConflicts,
  wbFields,
} from './catalog-fields';
import type { Product } from './history-cards';
import { ExportIssue } from './types';

type Cell = string | number | null | undefined;

function workbook() {
  const sheets: { name: string; widths: number[]; rows: Cell[][] }[] = [];
  let cells = 0,
    bytes = 0;
  function sheet(name: string, columns: Record<string, number>) {
    const rows: Cell[][] = [Object.keys(columns)];
    sheets.push({ name, widths: Object.values(columns), rows });
    return (...items: Cell[]) => {
      // Typed strings keep leading zeros and literal '=' text. Never accept a formula, URL or cell object.
      const row = items.map((item) => {
        if (item == null || typeof item === 'number') return item ?? '';
        // OOXML reserves _xHHHH_ sequences. Escape the underscore rather than changing an article.
        const value = catalogText(item).replace(/_(?=x[\da-f]{4}_)/gi, '_x005F_');
        if (value.length > 32767)
          throw new ExportIssue(
            'Одно из полей не помещается в ячейку Excel. Скачайте ZIP версии.',
            422,
          );
        bytes += Buffer.byteLength(value);
        return value;
      });
      cells += row.length;
      if (cells > 360_000 || bytes > 16 * 1024 ** 2)
        throw new ExportIssue(
          'Слишком много ячеек или текста для одного XLSX. Выгружайте по частям.',
          413,
        );
      rows.push(row);
    };
  }
  async function encode(): Promise<Buffer> {
    const { utils, writeXLSX } = await import('xlsx');
    const book = utils.book_new();
    for (const { name, widths, rows } of sheets) {
      const page = utils.aoa_to_sheet(rows, { dense: true });
      page['!cols'] = widths.map((wch) => ({ wch }));
      if (rows.length > 1 && name !== 'Памятка') page['!autofilter'] = { ref: page['!ref']! };
      utils.book_append_sheet(book, page, name);
    }
    return writeXLSX(book, { type: 'buffer', compression: true, bookSST: true });
  }
  return { sheet, encode };
}

const wbHead = {
  'Артикул продавца': 24,
  Наименование: 46,
  Проверить: 60,
  'Предмет WB': 22,
  Группа: 12,
  'Категория Ozon': 44,
  Бренд: 22,
  Описание: 60,
  Баркоды: 28,
  'Длина упаковки, см': 22,
  'Ширина упаковки, см': 24,
  'Высота упаковки, см': 24,
  'Вес с упаковкой, кг': 22,
  'Страна производства': 26,
  'ТН ВЭД': 16,
  'ID товара Ozon': 20,
};

const portableHead = {
  Артикул: 24,
  Название: 46,
  'ID товара Ozon': 20,
  'SKU Ozon': 26,
  Бренд: 22,
  'Категория Ozon': 44,
  Описание: 60,
  Штрихкоды: 30,
  'Цена карточки Ozon': 23,
  'Прежняя цена Ozon': 23,
  Валюта: 12,
  Длина: 12,
  Ширина: 12,
  Высота: 12,
  'Ед. длины': 14,
  Вес: 12,
  'Ед. веса': 12,
  'ID категории': 16,
  'ID типа': 16,
  'ID группы': 17,
  'Архив Ozon': 15,
  Уценка: 12,
};

function mediaPath(file: string | null, kind: 'photos' | 'videos') {
  // A duplicate may point to a file under another product ID in the same authorized ZIP.
  const match =
    file &&
    /^media\/products\/[1-9]\d*\/(photos|videos)-[1-9]\d*\.(jpg|png|webp|gif|bmp|avif|mp4)$/.exec(
      file,
    );
  return match && match[1] === kind && (kind === 'videos') === (match[2] === 'mp4')
    ? 'site/' + file
    : '';
}

export function catalogWorkbook(products: Product[], date: string, wb: boolean, conflicts: CatalogConflicts) {
  const { sheet, encode } = workbook();
  const item = sheet('Товары', wb ? wbHead : portableHead);
  const group = wb
    ? sheet('Категории', {
        Группа: 12,
        'Категория Ozon': 46,
        'ID категории': 16,
        'ID типа': 16,
        Товаров: 14,
        'Предмет WB': 26,
        'Поля шаблона WB': 44,
      })
    : null;
  const field = sheet('Характеристики', {
    Артикул: 24,
    'ID товара Ozon': 20,
    'Свойство Ozon': 36,
    Значение: 54,
    ...(wb ? { 'Поле шаблона WB': 24 } : {}),
    'ID свойства': 16,
    'ID значения': 16,
    Источник: 28,
    Группа: 12,
    'ID комплекса': 18,
    'По умолчанию': 18,
  });
  const media = sheet('Медиа', {
    Артикул: 24,
    'ID товара Ozon': 20,
    Тип: 14,
    '№': 8,
    'Путь внутри ZIP': 64,
    Статус: 24,
  });
  const groups = new Map<string, { id: string; path: string; sample: Product; count: number }>();
  let textSheet: ReturnType<typeof sheet> | undefined;
  let seq = 0;
  function longText(value: string, p: Product, label: string) {
    if (value.length <= 32767) return value;
    textSheet ??= sheet('Тексты', { '№': 8, 'ID товара Ozon': 20, Поле: 28, Часть: 10, Текст: 80 });
    seq++;
    const safe = catalogText(value);
    for (let i = 0, part = 1; i < safe.length; part++) {
      let end = Math.min(i + 30000, safe.length);
      if (/[\uD800-\uDBFF]/.test(safe[end - 1])) end--;
      textSheet(seq, p.productId, label, part, safe.slice(i, end));
      i = end;
    }
    return 'См. лист «Тексты», № ' + seq;
  }

  for (const p of products) {
    const path = p.categoryPath.join(' → ');
    if (wb) {
      const key = JSON.stringify([p.categoryId, p.typeId, p.categoryPath]);
      const cat = groups.get(key) ?? { id: 'K' + (groups.size + 1), path, sample: p, count: 0 };
      cat.count++;
      groups.set(key, cat);
      const w = wbFields(p);
      if (conflicts.offers.has(p.offerId.trim())) w.notes.push('Артикул повторяется в версии.');
      const barcodes = w.barcodes.filter((code) => !conflicts.barcodes.has(code));
      if (barcodes.length !== w.barcodes.length)
        w.notes.push('Исключён баркод, который встречается у нескольких товаров этой версии.');
      if (!path) w.notes.push('Не определена категория Ozon.');
      item(
        w.vendorCode,
        w.title,
        w.notes.join(' '),
        '',
        cat.id,
        path,
        w.brand,
        longText(w.description, p, 'Описание'),
        barcodes.join('; '),
        w.length,
        w.width,
        w.height,
        w.weight,
        w.country,
        w.tnved,
        p.productId,
      );
    } else {
      const d = p.dimensions;
      item(
        p.offerId,
        p.name,
        p.productId,
        p.skus.join('; '),
        brand(p),
        path,
        longText(p.description, p, 'Описание'),
        p.barcodes.join('; '),
        p.price,
        p.oldPrice,
        p.currency,
        d?.depth,
        d?.width,
        d?.height,
        d?.unit,
        d?.weight,
        d?.weightUnit,
        p.categoryId,
        p.typeId,
        p.groupId,
        p.archived ? 'Да' : 'Нет',
        p.discounted ? 'Да' : 'Нет',
      );
    }
    const defaults = new Set(p.defaultAttributeIds);
    for (const a of p.attributes) {
      if (!contentAttribute(a)) continue;
      const values = a.values.length ? a.values : [''];
      const fallback = defaults.has(a.id) || a.source === 'attributes_with_defaults';
      for (const [i, value] of values.entries()) {
        field(
          p.offerId,
          p.productId,
          a.name,
          longText(value, p, a.name),
          ...(wb ? [''] : []),
          a.id,
          a.dictionaryValueIds?.[i],
          a.source,
          a.group,
          a.complexId,
          fallback ? 'Да' : '',
        );
      }
    }
    for (const kind of ['photos', 'videos'] as const) {
      for (const [i, entry] of p[kind].entries()) {
        const local = entry.status === 'saved' ? mediaPath(entry.file, kind) : '';
        media(
          p.offerId,
          p.productId,
          kind === 'photos' ? 'Фото' : 'Видео',
          i + 1,
          local,
          local ? 'В архиве' : 'Файл недоступен',
        );
      }
    }
  }
  for (const g of groups.values())
    group?.(g.id, g.path, g.sample.categoryId, g.sample.typeId, g.count, '', '');

  const tip = sheet('Памятка', { Тема: 24, Действие: 114 });
  tip('Версия Ozon', date + ' · Карточек ' + products.length);
  if (wb) {
    tip(
      'Подготовка',
      'В «Категориях» укажите предмет WB для каждой группы. Скачайте свежий шаблон в кабинете WB.',
    );
    tip(
      'Проверка',
      'В «Товарах» отфильтруйте группу, проверьте замечания, маркировку, документы, размеры и баркоды.',
    );
    tip(
      'Перенос',
      'Сопоставьте характеристики и перенесите проверенные поля в шаблон WB. Туда же добавьте цену.',
    );
    tip(
      'Упаковка',
      'Длина, ширина и высота округлены вверх до целого сантиметра, вес до грамма. Проверьте замеры.',
    );
  } else {
    tip(
      'Значения',
      'Цены и единицы упаковки взяты из карточки Ozon. Пропуски нужно проверить отдельно.',
    );
    tip(
      'Характеристики',
      'Для связи листов используйте ID товара Ozon. Каждое значение хранится в своей строке.',
    );
  }
  tip(
    'Медиа',
    'Распакуйте ZIP той же версии. Пути на листе «Медиа» отсчитываются от корня архива.',
  );
  tip(
    'Содержимое',
    'Ссылки с доступом скрыты. Фотографии, видео и rich-контент смотрите в ZIP версии.',
  );
  tip('Публикация', 'Файл предназначен для проверки. Данные на площадках остаются без изменений.');
  return encode();
}
