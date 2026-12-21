// PURPOSE: Yandex Market catalog YML. Never include placement, price, availability or stock commands.
import { validGtin } from '../product-transfer/barcodes';
import {
  barcodeCandidates,
  brand,
  catalogText,
  contentAttribute,
  countryOfOrigin,
  descriptionText,
  packaging,
  type CatalogConflicts,
  roundedUp,
  singleField,
} from './catalog-fields';
import type { Product } from './history-cards';
import { ExportIssue } from './types';

function escape(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

// Only the seller's own hierarchy is available. Ozon identifiers are not Market category IDs.
// https://yandex.ru/support/marketplace/ru/assortment/auto/yml
function categoryTree(products: Product[], add: (line: string) => void) {
  const ids = new Map<string, number>();
  return products.map((p) => {
    const path = p.categoryPath.length
      ? p.categoryPath
      : [singleField(p, /^(?:тип|тип товара)$/i, '8229')];
    let parent = 0;
    for (const segment of path) {
      if (segment.length > 512) return 0;
      const label = catalogText(segment).trim();
      if (!label || label.includes('[ссылка скрыта]')) return 0;
      const key = parent + ':' + label;
      if (!ids.has(key)) {
        const id = ids.size + 1;
        ids.set(key, id);
        const rel = parent ? ' parentId="' + parent + '"' : '';
        add(`<category id="${id}"${rel}>${escape(label)}</category>`);
      }
      parent = ids.get(key)!;
    }
    return parent;
  });
}

// These names are only hints. Market accepts those matching the target category dictionary.
// Keep Ozon grouping, defaults, identifiers, media and rich content in the source archive.
function* parameters(p: Product) {
  const used = new Set<string>();
  for (const a of p.attributes) {
    if (
      a.source !== 'attributes' ||
      !contentAttribute(a) ||
      a.name.length > 200 ||
      ['85', '4180', '4191'].includes(a.id)
    )
      continue;
    const label = catalogText(a.name).trim().replace(/\s+/g, ' ');
    if (
      !label ||
      used.has(label) ||
      /^(?:бренд|торговая марка|страна[- ]|аннотация|описание|название|sku|id|артикул|штрихкод|баркод|цена|скидка|остаток|ндс|себестоимость|(?:код )?тн вэд)|ozon|озон/i.test(
        label,
      )
    )
      continue;
    const values = a.values.filter((v) => v.trim());
    if (
      !values.length ||
      values.reduce((s, v) => s + v.length, 0) > 2000 ||
      values.some((v) => /^\s*[{[]|https?:\/\//i.test(v))
    )
      continue;
    const value = catalogText(values.join(', ')).trim();
    if (value.length > 2000 || value.includes('[ссылка скрыта]')) continue;
    used.add(label);
    yield `<param name="${escape(label)}">${escape(value)}</param>`;
  }
}

export function yandexCatalog(products: Product[], date: string, conflicts: CatalogConflicts) {
  const sku = new Set<string>();
  const parts: string[] = [];
  let size = 0;
  const add = (line: string) => {
    size += Buffer.byteLength(line) + 1;
    if (size > 24 * 1024 ** 2)
      throw new ExportIssue('YML больше 24 МБ. Выгружайте карточки частями.', 413);
    parts.push(line);
  };
  add('<?xml version="1.0" encoding="UTF-8"?>');
  add(`<yml_catalog date="${date}">`);
  add(
    '<!-- Каталог без цен и остатков. Сверьте характеристики и добавьте ссылки на публичные фото. -->',
  );
  add('<shop><platform>Open Finance</platform><categories>');
  const leaves = categoryTree(products, add);
  add('</categories><offers>');
  for (const [i, p] of products.entries()) {
    const id = catalogText(p.offerId).trim();
    if (
      !id ||
      id !== p.offerId ||
      id.length > 255 ||
      /[\n\t\r]/.test(id) ||
      id.includes('[ссылка скрыта]') ||
      conflicts.offers.has(id) ||
      sku.has(id)
    )
      throw new ExportIssue(
        `Товар №${i + 1}. Для YML нужен уникальный артикул до 255 знаков без пробелов по краям. Проверьте выбор в XLSX.`,
        422,
      );
    sku.add(id);
    const name = catalogText(p.name).trim();
    if (!name || name.length > 4096 || name.includes('[ссылка скрыта]'))
      throw new ExportIssue(
        `Товар №${i + 1}. Для YML нужно корректное название. Проверьте выбор в XLSX.`,
        422,
      );
    add(`<offer id="${escape(id)}">`);
    add(`<name>${escape(name)}</name>`);
    const vendor = brand(p);
    if (vendor && vendor.length <= 255) add(`<vendor>${escape(vendor)}</vendor>`);
    else add('<!-- Проверьте бренд. -->');
    if (leaves[i]) add(`<categoryId>${leaves[i]}</categoryId>`);
    else add('<!-- Укажите категорию. -->');
    const body = descriptionText(p);
    if (
      body &&
      p.description.length <= 100_000 &&
      body.length <= 6000 &&
      !body.includes('[ссылка скрыта]')
    )
      add(`<description>${escape(body)}</description>`);
    else add('<!-- Добавьте описание до 6 000 знаков. -->');
    const country = countryOfOrigin(p);
    if (country) add(`<country_of_origin>${escape(country)}</country_of_origin>`);
    const codes = barcodeCandidates(p).filter(
      (code) => validGtin(code) && !/^0?2/.test(code) && !conflicts.barcodes.has(code),
    );
    for (const code of codes) add(`<barcode>${code}</barcode>`);
    if (!codes.length) add('<!-- Сверьте штрихкод производителя с упаковкой. -->');
    for (const param of parameters(p)) add(param);
    const { lengthCm, widthCm, heightCm, weightKg } = packaging(p);
    if (weightKg) add(`<weight>${roundedUp(weightKg)}</weight>`);
    if (lengthCm && widthCm && heightCm) {
      const cm = [lengthCm, widthCm, heightCm].map((v) => roundedUp(v)).join('/');
      add(`<dimensions>${cm}</dimensions>`);
    }
    if (!(lengthCm && widthCm && heightCm && weightKg))
      add('<!-- Уточните размеры и вес упаковки. -->');
    add('</offer>');
  }
  add('</offers></shop></yml_catalog>');
  return Buffer.from(parts.join('\n'), 'utf8');
}
