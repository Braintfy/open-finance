// PURPOSE: Хук для unit-economics блоков — собирает плоскую мапу
// live block values { 'blockId.field' | 'pageKey:blockId.field' -> value }
// и подгружает источники с других страниц через /api/blocks/sources.
'use client';

import { useContext, useEffect, useMemo, useState } from 'react';
import { usePagePeriod } from '@/lib/blocks/page-period-context';
import { useBlockSources } from '@/lib/blocks/use-block-sources';
import { BlockValuesContext } from '@/lib/blocks/values';

export type SourceField = {
  name: string;
  label: string;
  value: number | string | null;
  format?: 'money' | 'number' | 'text';
  /**
   * L2-подкатегория поля внутри блока. Используется только для
   * `Аналитика Ozon` (`Текущий период` / `Прошлый период` / `Δ изменения` /
   * `Top-SKU` / `Остатки` / `Метаданные`). Для прочих блоков undefined →
   * UI рендерит плоский список без подзаголовков.
   */
  group?: string;
};

export type SourceBlock = {
  blockId: string;
  pageKey: string;
  pageLabel: string;
  type?: string;
  typeLabel: string;
  category: string;
  label: string;
  fields: SourceField[];
  /**
   * L1-метка экземпляра блока (например, `Ozon · аналитика · 7 дней
   * (Главная)`). Используется в модалке связей категории «Аналитика
   * Ozon» как заголовок группы блоков. Для не-Ozon блоков может быть
   * проставлено как `{label} — {pageLabel}` (фоллбек).
   */
  instanceLabel?: string;
};

export type SourcePage = {
  pageKey: string;
  pageLabel: string;
  blocks: SourceBlock[];
};

export function useAllBlockValuesFlat(remote = false): Record<string, number | string | null> {
  const api = useContext(BlockValuesContext);
  const { pageKey } = usePagePeriod();
  const { pages } = useBlockSources(remote);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!api) return;
    return api.subscribe(() => setTick((t) => t + 1));
  }, [api]);
  return useMemo(() => {
    const result: Record<string, number | string | null> = {};
    for (const page of pages) {
      if (page.pageKey === pageKey) continue;
      for (const block of page.blocks) {
        const money = block.fields.filter(f => f.format === 'money').map(f => f.name);
        if (money.length || block.fields.every(f => f.format)) {
          result[`${page.pageKey}:${block.blockId}.__money`] = money.join(',');
        }
        for (const field of block.fields) {
          result[`${page.pageKey}:${block.blockId}.${field.name}`] = field.value;
        }
      }
    }
    if (!api) return result;
    for (const [blockId, output] of api.get().values.entries()) {
      for (const [field, value] of Object.entries(output)) {
        const key = field === 'value' ? blockId : `${blockId}.${field}`;
        result[key] = value;
        if (pageKey) result[`${pageKey}:${blockId}.${field}`] = value;
      }
    }
    return result;
    // tick — обязательная reactive trigger зависимость для пересборки на изменения store
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, tick, pageKey, pages]);
}

export function useRemoteBlockSources(open: boolean): {
  pages: SourcePage[];
  loading: boolean;
} {
  return useBlockSources(open);
}
