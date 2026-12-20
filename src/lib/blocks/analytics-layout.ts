// PURPOSE: Apply one page-period change without overwriting unrelated block and layout settings.
import type { Layout } from 'react-grid-layout';
import type { BlockInstance } from './types';
import { blockPeriodKey, ozonPeriodPatch, readStoredPeriod, type DashboardPeriod, type PeriodMode } from './analytics-period';

export const OZON_DASHBOARD = 'marketplaces-ozon-dashboard';

/** A mode-aware layout can contain a genuine pin saved before periodMode was introduced. */
export function layoutPeriodMode(mode: PeriodMode | undefined, pin: DashboardPeriod | null, managed: boolean) {
  return mode ?? (managed && pin ? 'override' : undefined);
}

/** Legacy v2 keys have neither tenant nor workspace and the same IDs recur in other dashboards. */
export function readBlockPin(
  storage: Pick<Storage, 'getItem'>, scope: string, id: string, managed: boolean, maxDays?: number,
) {
  const key = blockPeriodKey(scope, id);
  const [tenant, workspace] = scope.split(':');
  const scoped = managed && tenant && workspace;
  return readStoredPeriod(storage, key, scoped ? key : `block:${id}:period:v2`, maxDays);
}

/** Tombstone only this layout's existing keys. Never remove another page's defaults or a shared v2 key. */
export function clearLayoutPins(
  storage: Pick<Storage, 'getItem' | 'setItem'>, scope: string, blocks: Pick<BlockInstance, 'id'>[],
) {
  for (const id of new Set(blocks.map((block) => block.id))) {
    const key = blockPeriodKey(scope, id);
    if (storage.getItem(key) !== null) storage.setItem(key, 'null');
  }
}

/** The caller supplies usesPeriod from the client registry. Never modify source filters or bindings. */
export function inheritPagePeriod(blocks: BlockInstance[], usesPeriod: (type: string) => boolean) {
  let changed = false;
  const next = blocks.map((block) => {
    if (!usesPeriod(block.type)) return block;
    const cfg = block.config ?? {};
    const patch: Record<string, unknown> = {};
    if (block.type.startsWith('unit.ozon-')) {
      if (cfg.periodMode !== 'global') Object.assign(patch, ozonPeriodPatch(null));
    } else {
      if (cfg.periodOverride != null) patch.periodOverride = null;
      if (cfg.defaultPeriodOverride != null) patch.defaultPeriodOverride = null;
    }
    if (Object.keys(patch).length === 0) return block;
    changed = true;
    return { ...block, config: { ...cfg, ...patch } };
  });
  return changed ? next : blocks;
}

/** Derive a one-column tablet/phone layout, leaving the desktop geometry untouched. */
// Shared boards and the home page may contain exactly the same data-heavy tiles.
export function needsNarrowLayout(pageKey: string, blocks: Pick<BlockInstance, 'type'>[]) {
  return pageKey === OZON_DASHBOARD || pageKey === 'warehouse' || pageKey.startsWith('unit-economics-')
    || blocks.some(({ type }) => type.startsWith('unit.') || type.startsWith('stock.') || type === 'cashflow.transactions' || type === 'inbox.channel-feed');
}

export function narrowGridLayout(
  blocks: Pick<BlockInstance, 'id' | 'type'>[],
  desktop: Layout[],
  columns: number,
): Layout[] {
  const phone = columns === 2;
  const minRows: Record<string, number> = {
    'inbox.channel-feed': phone ? 16 : 14,
    'cashflow.transactions': phone ? 10 : 8,
    'cashflow.top-categories': 5,
    'chart.cashflow': 6,
    'stock.quick-entry': phone ? 6 : 5,
    'stock.expiry': phone ? 7 : 6,
    'stock.gaps': phone ? 10 : 8,
    'stock.balances': phone ? 12 : 10,
    'stock.docs': phone ? 12 : 10,
    'unit.ozon-calculator': phone ? 15 : 13,
    'unit.yandex-calculator': phone ? 14 : 12,
    'unit.my-store-table': phone ? 16 : 13,
    'unit.ozon-multi-table': phone ? 15 : 13,
    'unit.ozon-kpi': phone ? 13 : 9,
    'unit.ozon-chart': phone ? 9 : 8,
    'unit.ozon-analytics': phone ? 16 : 12,
    'unit.ozon-warehouse-clusters': phone ? 10 : 8,
    'unit.ozon-top-ads': 8,
    'unit.ozon-data-health': 6,
    'unit.ozon-campaigns': phone ? 10 : 8,
    'unit.ozon-search-phrases': 8,
    'unit.ozon-stock-clusters': 5,
    'unit.ozon-abc': 8,
    'unit.ozon-ai-insights': phone ? 11 : 9,
  };
  const types = new Map(blocks.map((b) => [b.id, b.type]));
  let top = 0;
  return [...desktop].sort((a, b) => a.y - b.y || a.x - b.x).map((item) => {
    const h = Math.max(item.h, minRows[types.get(item.i) ?? ''] ?? 1);
    const row = { ...item, x: 0, y: top, w: columns, minW: Math.min(item.minW ?? 1, columns), h };
    top += h;
    return row;
  });
}
