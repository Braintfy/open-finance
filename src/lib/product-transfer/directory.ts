// PURPOSE: Load only the WB directories used by a subject. Re-fetch the same requirements before a write.
import { TransferError } from './validation';
import { codeField } from './fields';
import type { WbClient, WbDictionary } from './wb-client';
import type { SubjectInfo } from './model';

function directory(label: string): WbDictionary | undefined {
  switch (codeField(label)) {
    case 'тн вэд':
      return 'tnved';
    case 'цвет':
      return 'colors';
    case 'страна производства':
      return 'countries';
    case 'сезон':
      return 'seasons';
    case 'пол':
      return 'kinds';
    case 'ндс':
      return 'vat';
  }
}

export function requirementReader(wb: Pick<WbClient, 'characteristics' | 'tnved' | 'dictionary'>) {
  // Shares public directories only within the current request, including batches with multiple subjects.
  const lists = new Map<WbDictionary, string[]>();
  const cache = new Map<number, SubjectInfo>();
  return async (subjectId: number): Promise<SubjectInfo> => {
    const cached = cache.get(subjectId);
    if (cached) return cached;
    const fields = await wb.characteristics(subjectId);
    if (!fields.length)
      throw new TransferError('В WB нет характеристик этого предмета. Уточните выбор.', 409);
    const dictionaries: Record<string, string[]> = {};
    let markedCodes: string[] | undefined;
    for (const field of fields) {
      const key = directory(field.name);
      if (!key) continue;
      if (key === 'tnved') {
        const codes = await wb.tnved(subjectId);
        markedCodes = codes.filter((row) => row.isKiz).map((row) => row.tnved);
        dictionaries[field.id] = codes.map((row) => row.tnved);
      } else {
        const list = lists.get(key) ?? (await wb.dictionary(key));
        lists.set(key, list);
        dictionaries[field.id] = list;
      }
    }
    // Labels for display come from /object/all in preview. The characteristic endpoint verifies the ID.
    const info = {
      subject: { id: subjectId, name: '', parent: '' },
      fields,
      dictionaries,
      markedCodes,
    };
    cache.set(subjectId, info);
    return info;
  };
}
