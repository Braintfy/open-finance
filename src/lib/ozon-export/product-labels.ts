// PURPOSE: Label Ozon categories, ordinary and grouped characteristics without flattening distinct values.
import { categoryIds, id, rows, text, type OzonRow } from '../product-transfer/ozon-fields';
import { asRow, expectRows, type ProductParts, type ProductSource } from './product-source';

export type ExportAttribute = {
  id: string;
  name: string;
  source: 'attributes' | 'complex_attributes' | 'attributes_with_defaults';
  group?: number;
  complexId?: string;
  values: string[];
  dictionaryValueIds?: (string | null)[];
  catalogBrand?: boolean;
};

type Item = { field: OzonRow; source: ExportAttribute['source']; group?: number };

function allFields(data: OzonRow) {
  const result: Item[] = [];
  for (const source of ['attributes', 'complex_attributes', 'attributes_with_defaults'] as const) {
    const group = data[source];
    if (!Array.isArray(group)) continue;
    group.forEach((part, index) => {
      if (asRow(part) && Array.isArray(part.attributes)) {
        for (const field of rows(part.attributes)) result.push({ field, source, group: index });
      } else if (asRow(part)) result.push({ field: part, source });
      // A numeric entry in attributes_with_defaults is a marker, not a value or a missing label.
      else if (source !== 'attributes_with_defaults' && id(part))
        result.push({ field: { id: part }, source });
    });
  }
  return result;
}

const fallback = new Map([
  ['85', 'Бренд'],
  ['4180', 'Название'],
  ['4191', 'Аннотация'],
  ['8229', 'Тип'],
  ['21841', 'Видео'],
  ['21837', 'Название видео'],
  ['21845', 'Видеообложка'],
]);
function literal(value: unknown) {
  if (typeof value === 'string') return value;
  return typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
}
const asNumber = (key: string) => (Number.isSafeInteger(Number(key)) ? Number(key) : key);

export class ProductLabels {
  private brands = new Map<string, string | null>();
  private tree?: Map<string, OzonRow[]>;
  private definitions = new Map<string, Map<string, OzonRow>>();
  private resolved = new Map<string, OzonRow | null>();
  constructor(private readonly source: ProductSource) {}

  private async categories() {
    if (this.tree) return this.tree;
    const reply = await this.source.read('tree', { language: 'RU' });
    const tree = new Map<string, OzonRow[]>();
    const queue = (reply ? expectRows(reply.result) : []).map((node) => ({
      node,
      chain: [] as OzonRow[],
      category: '',
    }));
    for (const entry of queue) {
      const { children, ...node } = entry.node;
      const category = id(node.description_category_id) || entry.category;
      const type = id(node.type_id);
      const chain = [...entry.chain, node];
      if (category) tree.set(type ? category + ':' + type : category, chain);
      for (const child of rows(children)) queue.push({ node: child, chain, category });
    }
    this.tree = tree;
    return tree;
  }

  private async dictionary(key: string, base: OzonRow) {
    const cache = this.definitions.get(key);
    if (cache) return cache;
    const reply = await this.source.read('dictionary', base);
    const result = new Map<string, OzonRow>();
    if (reply)
      for (const item of expectRows(reply.result))
        result.set(id(item.id ?? item.attribute_id), item);
    if (this.definitions.size >= 128)
      this.definitions.delete(this.definitions.keys().next().value!);
    this.definitions.set(key, result);
    return result;
  }

  // Most attributes already carry the exact label. Fetch only missing values,
  // keep only requested IDs, and warn if the directory ends without a match.
  private async values(key: string, base: OzonRow, attributeId: string, wanted: Set<string>) {
    const found = new Map<string, OzonRow>();
    const prefix = key + ':' + attributeId + ':';
    for (const valueId of wanted) {
      const cached = this.resolved.get(prefix + valueId);
      if (cached) found.set(valueId, cached);
      if (cached !== undefined) wanted.delete(valueId);
    }
    let after = '0';
    for (let page = 0; wanted.size && page < 100; page++) {
      const reply = await this.source.read('values', {
        ...base,
        attribute_id: asNumber(attributeId),
        last_value_id: asNumber(after),
        limit: 2000,
      });
      if (!reply) break;
      const pageRows = expectRows(reply.result);
      for (const row of pageRows) {
        const code = id(row.id);
        if (wanted.delete(code)) found.set(code, row);
      }
      const next = id(pageRows.at(-1)?.id);
      if (!reply.has_next || !next || BigInt(next) <= BigInt(after)) break;
      after = next;
    }
    for (const code of [...wanted, ...found.keys()]) {
      if (this.resolved.size >= 20_000) this.resolved.delete(this.resolved.keys().next().value!);
      this.resolved.set(prefix + code, found.get(code) ?? null);
    }
    return found;
  }

  async describe(parts: ProductParts, warnings: Set<string>) {
    const specs = parts.attributes ?? {};
    const { categoryId, typeId, key } = categoryIds(parts.info ?? {}, specs);
    const tree = categoryId ? await this.categories() : undefined;
    const category = tree?.get(key) ?? tree?.get(categoryId) ?? [];
    const categoryPath = category
      .map((r) => text(r.type_name) || text(r.category_name))
      .filter(Boolean);
    if (!categoryPath.length || (key && !tree?.has(key)))
      warnings.add('Не найдено полное название категории или типа товара Ozon.');
    const base = {
      description_category_id: asNumber(categoryId),
      type_id: asNumber(typeId),
      language: 'RU',
    };
    const fields = allFields(specs);
    const labels =
      key && fields.length ? await this.dictionary(key, base) : new Map<string, OzonRow>();
    if (fields.length && !labels.size)
      warnings.add('Справочник характеристик Ozon недоступен. Значения сохранены в карточке.');
    const attributes: ExportAttribute[] = [];
    const used = new Set<OzonRow>();
    const resolved = new Map<string, { attributeId: string; value: OzonRow }>();
    for (const { field, source, group } of fields) {
      const code = id(field.id ?? field.attribute_id);
      const definition = labels.get(code);
      if (definition) used.add(definition);
      const name = text(definition?.name) || text(field.name) || fallback.get(code) || '';
      if (!name)
        warnings.add('Не у всех характеристик есть названия. Исходные идентификаторы сохранены.');
      const items = Array.isArray(field.values)
        ? field.values
        : field.value == null
          ? []
          : [field.value];
      const missing = new Set<string>();
      for (const value of items) {
        if (!asRow(value)) continue;
        const key = id(value.dictionary_value_id);
        if (!key) continue;
        const original = literal(value.value).trim();
        // Ozon's brand (attribute 85) has a shared dictionary. Some old archived cards
        // only have the ID. Reuse exact, consistent labels seen in this same store/export.
        if (code === '85' && original && (this.brands.size < 10000 || this.brands.has(key))) {
          const previous = this.brands.get(key);
          this.brands.set(key, previous === undefined || previous === original ? original : null);
        }
        if (!original && !(code === '85' && this.brands.get(key))) missing.add(key);
      }
      const lookup =
        key && code && missing.size
          ? await this.values(key, base, code, missing)
          : new Map<string, OzonRow>();
      let catalogBrand = false;
      const valueIds = items.map((item) =>
        asRow(item) ? id(item.dictionary_value_id) || null : null,
      );
      const values = items.map((item) => {
        if (!asRow(item)) return literal(item);
        const original = literal(item.value);
        const valueId = id(item.dictionary_value_id);
        if (original.trim() || !valueId) return original;
        const matchingBrand = code === '85' && this.brands.get(valueId);
        if (matchingBrand) {
          catalogBrand = true;
          return matchingBrand;
        }
        const row = lookup.get(valueId);
        if (row) resolved.set(code + ':' + valueId, { attributeId: code, value: row });
        const label = literal(row?.value);
        if (!label)
          warnings.add('Не все значения из справочников расшифрованы. Идентификаторы сохранены.');
        return label;
      });
      attributes.push({
        id: code,
        ...(valueIds.some(Boolean) && { dictionaryValueIds: valueIds }),
        catalogBrand: catalogBrand || undefined,
        name,
        source,
        group,
        complexId: id(field.complex_id) || undefined,
        values,
      });
    }
    return {
      categoryPath,
      attributes,
      category,
      dictionary: [...used],
      dictionaryValues: [...resolved.values()],
    };
  }
}
