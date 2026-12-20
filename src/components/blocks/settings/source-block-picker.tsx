// PURPOSE: Shared source-block picker panel used in:
//   • BlockReferencePicker (inline inside "Связи" tab)
//   • ExcelCellSettings / RenderExcelCell / SheetSettings / SheetPicker (@связать dialog body)
// Renders sidebar (page/group filter) + main area (block cards with field chips, cells, period badges).
'use client';

import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { useAvailableBlockSources, BlockValuesContext } from '@/lib/blocks/values';
import { useFormatSettings } from '@/lib/format-settings';
import {
  sourceFieldLabel,
  sourcePeriodLabel,
  previewSourceValue,
  cellFieldSet,
  moneyFieldSet,
  mergeLiveFields,
} from './source-field-label';
import type { SourceField, SourceBlock, SourcePage } from './types';

export type { SourceField, SourceBlock, SourcePage };

import { useBlockSources } from '@/lib/blocks/use-block-sources';
import { usePagePeriod } from '@/lib/blocks/page-period-context';
import { sourcePage } from '@/lib/blocks/computed-values';

/**
 * Returns a flat map of all currently published block values from the reactive store.
 * Keys: field === 'value' → blockId, otherwise → `blockId.field`.
 */
export function useAllBlockValues(): Record<string, number | string | null> {
  const api = useContext(BlockValuesContext);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!api) return;
    return api.subscribe(() => setTick((t) => t + 1));
  }, [api]);
  return useMemo(() => {
    if (!api) return {};
    const result: Record<string, number | string | null> = {};
    for (const [blockId, output] of api.get().values.entries()) {
      for (const [field, value] of Object.entries(output)) {
        const key = field === 'value' ? blockId : `${blockId}.${field}`;
        result[key] = value;
      }
    }
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, tick]);
}

type Props = {
  /** Block IDs to exclude from list (e.g. the block that owns this picker). */
  excludeBlockIds?: Set<string>;
  /**
   * { blockId, field } pairs already added — field chip rendered as disabled/checked.
   * Useful for BlockReferencePicker to prevent duplicates.
   */
  alreadyAdded?: Array<{ blockId: string; field: string; pageKey?: string }>;
  /**
   * Block IDs that would create dependency cycles — shown with warning badge,
   * their field chips are disabled.
   */
  cycleBlockIds?: Set<string>;
  /** For value preview formatting. Defaults to global setting. */
  showKopecks?: boolean;
  /** Called when user clicks a field chip. */
  onPick: (block: SourceBlock, field: SourceField) => void;
  /**
   * Controls when the API fetch is triggered (analogous to Dialog open state).
   * Set to false when the picker is hidden to avoid unnecessary fetches.
   * Default: true.
   */
  open?: boolean;
  /**
   * Whether to fetch cross-page sources from /api/blocks/sources.
   * Set to false to show only live (current-page) blocks.
   * Default: true.
   */
  fetchCrossPage?: boolean;
};

export function SourceBlockPicker({
  excludeBlockIds,
  alreadyAdded,
  cycleBlockIds,
  showKopecks,
  onPick,
  open = true,
  fetchCrossPage = true,
}: Props) {
  const availableBlocks = useAvailableBlockSources();
  const { pageKey } = usePagePeriod();
  const liveValues = useAllBlockValues();
  const { settings: globalSettings } = useFormatSettings();
  const effectiveShowKopecks = showKopecks ?? globalSettings.showKopecks;

  const { pages: sourcePages, loading: sourceLoading } = useBlockSources(open && fetchCrossPage);
  const [blockSearch, setBlockSearch] = useState('');
  const [selectedGroup, setSelectedGroup] = useState('all');
  const [expandedBlocks, setExpandedBlocks] = useState<Set<string>>(new Set());

  const toggleExpand = useCallback((blockId: string) => {
    setExpandedBlocks((prev) => {
      const next = new Set(prev);
      if (next.has(blockId)) next.delete(blockId);
      else next.add(blockId);
      return next;
    });
  }, []);

  // Merge live blocks (current page) with API-fetched pages (cross-page)
  const blockSourcePages = useMemo<SourcePage[]>(() => {
    const liveById = new Map(availableBlocks.map((b) => [b.blockId, b.fields]));
    const labelsById = new Map(availableBlocks.map((b) => [b.blockId, b.labels]));
    const liveBlocks: SourceBlock[] = availableBlocks
      .filter((b) => !excludeBlockIds?.has(b.blockId))
      .map((b) => {
        const cellFields = cellFieldSet(b.blockId, liveValues);
        const moneyFields = moneyFieldSet(b.blockId, liveValues);
        return {
          blockId: b.blockId,
          pageKey: 'current',
          pageLabel: 'Текущая страница',
          typeLabel: 'Live block',
          category: 'Текущая страница',
          label: String(
            liveValues[`${b.blockId}.label`] ?? `Блок ${b.blockId.slice(0, 8)}`,
          ),
          fields: b.fields.map((field) => ({
            name: field,
            label: b.labels[field] ?? sourceFieldLabel(field),
            value:
              liveValues[field === 'value' ? b.blockId : `${b.blockId}.${field}`] ??
              null,
            format: moneyFields.has(field) ? ('money' as const)
              : typeof liveValues[`${b.blockId}.__money`] === 'string' ? ('number' as const) : undefined,
            group: cellFields.has(field) ? 'Ячейки' : undefined,
          })),
        };
      });
    const pages = sourcePages
      .map((page) => ({
        ...page,
        blocks: page.blocks
          .filter((block) => sourcePage(block.pageKey, pageKey) || !excludeBlockIds?.has(block.blockId))
          .map((block) =>
            mergeLiveFields(
              block,
              sourcePage(block.pageKey, pageKey) ? undefined : liveById.get(block.blockId),
              liveValues,
              labelsById.get(block.blockId),
            ),
          ),
      }))
      .filter((page) => page.blocks.length > 0);
    return liveBlocks.length > 0
      ? [{ pageKey: 'current', pageLabel: 'Текущая страница', blocks: liveBlocks }, ...pages]
      : pages;
  }, [availableBlocks, excludeBlockIds, liveValues, sourcePages, pageKey]);

  const sourceGroups = useMemo(() => {
    const total = blockSourcePages.reduce((acc, p) => acc + p.blocks.length, 0);
    return [
      { id: 'all', label: 'Все блоки', count: total },
      ...blockSourcePages
        .filter((p) => p.blocks.length > 0)
        .map((p) => ({
          id: `page:${p.pageKey}`,
          label: p.pageLabel,
          count: p.blocks.length,
        })),
    ];
  }, [blockSourcePages]);

  const filteredPages = useMemo(() => {
    const q = blockSearch.trim().toLowerCase();
    return blockSourcePages
      .map((page) => ({
        ...page,
        blocks: page.blocks.flatMap((block) => {
          if (selectedGroup.startsWith('page:') && selectedGroup.slice(5) !== page.pageKey) return [];
          const blockText = [page.pageLabel, block.category, block.typeLabel, block.label].join(' ').toLowerCase();
          if (!q || blockText.includes(q)) return [block];
          const fields = block.fields.filter((f) => f.label.toLowerCase().includes(q));
          return fields.length ? [{ ...block, fields }] : [];
        }),
      }))
      .filter((p) => p.blocks.length > 0);
  }, [blockSearch, blockSourcePages, selectedGroup]);

  return (
    <div className="grid min-h-[280px] min-w-0 grid-cols-1 content-start md:grid-cols-[148px_minmax(0,1fr)]">
      {/* Sidebar — page/group filter */}
      <aside className="min-w-0 border-b border-border/60 bg-muted/20 md:border-b-0 md:border-r">
        <div className="border-b border-border/40 px-3 py-2">
          <Input
            aria-label="Поиск источников"
            placeholder="Поиск..."
            value={blockSearch}
            onChange={(e) => setBlockSearch(e.target.value)}
            className="h-7 text-xs"
          />
        </div>
        <div className="flex gap-1 overflow-x-auto p-2 md:max-h-[368px] md:flex-col md:overflow-y-auto">
          {sourceGroups.map((group) => (
            <button
              key={group.id}
              type="button"
              aria-pressed={selectedGroup === group.id}
              onClick={() => setSelectedGroup(group.id)}
              className={
                'flex min-h-8 shrink-0 items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs transition md:w-full ' +
                (selectedGroup === group.id
                  ? 'bg-background font-medium text-foreground shadow-sm ring-1 ring-border/70'
                  : 'text-muted-foreground hover:bg-background/60 hover:text-foreground')
              }
            >
              <span className="whitespace-nowrap md:whitespace-normal md:[overflow-wrap:anywhere]">{group.label}</span>
              <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                {group.count}
              </span>
            </button>
          ))}
        </div>
      </aside>

      {/* Main area — block cards */}
      <div className="max-h-[420px] min-w-0 overflow-y-auto">
        {filteredPages.length === 0 ? (
          <p className="py-12 text-center text-xs text-muted-foreground">
            {sourceLoading ? 'Загружаю источники…' : 'Нет доступных блоков.'}
          </p>
        ) : (
          filteredPages.map((page) => (
            <section key={page.pageKey}>
              <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-border/40 bg-muted px-3 py-1.5">
                <span className="text-[11px] font-semibold text-muted-foreground">
                  {page.pageLabel}
                </span>
                {sourceLoading && page.pageKey !== 'current' && (
                  <span className="text-[10px] text-muted-foreground/60">загрузка…</span>
                )}
              </div>
              {page.blocks.map((block) => {
                const remote = sourcePage(block.pageKey, pageKey);
                const periodKey =
                  !remote && typeof liveValues[`${block.blockId}.__periodKey`] === 'string'
                    ? (liveValues[`${block.blockId}.__periodKey`] as string)
                    : block.periodKey ?? null;
                const mainFields = block.fields.filter(
                  (f) =>
                    f.name !== 'label' && f.name !== 'raw' && f.group !== 'Ячейки',
                );
                const cellFieldsList = block.fields.filter((f) => f.group === 'Ячейки');
                const hasCells = cellFieldsList.length > 0;
                const instance = block.pageKey + ':' + block.blockId;
                const isExpanded = expandedBlocks.has(instance);
                const createsCycle = !remote && !!cycleBlockIds?.has(block.blockId);
                const addedField = (field: SourceField) => alreadyAdded?.some((a) =>
                  a.pageKey === remote && a.blockId === block.blockId && a.field === field.name);

                return (
                  <div
                    key={`${block.pageKey}:${block.blockId}`}
                    className="border-b border-border/30 px-3 py-2 last:border-b-0"
                  >
                    {/* Block header */}
                    <div className="mb-1.5 flex items-start gap-1">
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-medium text-foreground [overflow-wrap:anywhere]">
                          {block.label}
                        </div>
                        <div className="flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                          {block.typeLabel !== block.label && <span>{page.pageKey === 'current' ? page.pageLabel : block.typeLabel}</span>}
                          {periodKey && (
                            <span className="max-w-full rounded bg-sky-50 px-1 py-0.5 font-medium text-sky-700 [overflow-wrap:anywhere] dark:bg-sky-950/50 dark:text-sky-400">
                              {sourcePeriodLabel(periodKey)}
                            </span>
                          )}
                          {createsCycle && (
                            <span className="shrink-0 rounded bg-amber-50 px-1 py-0.5 text-[10px] font-medium text-amber-600 dark:bg-amber-950/50 dark:text-amber-400">
                              цикл
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Main fields */}
                    {mainFields.length > 0 && (
                      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-1.5">
                        {mainFields.map((field) => {
                          const preview = previewSourceValue(field, effectiveShowKopecks);
                          const added = addedField(field);
                          return (
                            <button
                              key={field.name}
                              type="button"
                              disabled={createsCycle || added}
                              onClick={() => onPick(block, field)}
                              title={`${field.label} = ${preview}`}
                              className={
                                'flex min-h-8 min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 rounded text-left [overflow-wrap:anywhere] px-1.5 py-0.5 text-[11px] ring-1 ring-border/60 transition ' +
                                (createsCycle || added
                                  ? 'cursor-not-allowed bg-muted/40 text-muted-foreground opacity-60'
                                  : 'bg-background hover:bg-primary/10 hover:ring-primary/40')
                              }
                            >
                              <span className="min-w-0 font-medium text-primary">
                                {field.label}
                              </span>
                              <span className="min-w-0 text-xs tabular-nums text-muted-foreground">
                                {preview}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {/* Cells section (collapsible) */}
                    {hasCells && (
                      <div className="mt-1.5">
                        <button
                          type="button"
                          onClick={() => toggleExpand(instance)}
                          className="flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] text-muted-foreground transition hover:bg-muted/60 hover:text-foreground"
                        >
                          {isExpanded ? (
                            <ChevronDown className="h-3 w-3 shrink-0" />
                          ) : (
                            <ChevronRight className="h-3 w-3 shrink-0" />
                          )}
                          <span>Ячейки ({cellFieldsList.length})</span>
                        </button>
                        {isExpanded && (
                          <div className="mt-1 grid grid-cols-[repeat(auto-fit,minmax(min(100%,17rem),1fr))] gap-1.5">
                            {cellFieldsList.map((field) => {
                              const preview = previewSourceValue(
                                field,
                                effectiveShowKopecks,
                              );
                              const added = addedField(field);
                              return (
                                <button
                                  key={field.name}
                                  type="button"
                                  disabled={createsCycle || added}
                                  onClick={() => onPick(block, field)}
                                  title={`${field.label} = ${preview}`}
                                  className={
                                    'flex min-h-8 min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-0.5 rounded text-left [overflow-wrap:anywhere] bg-muted/40 px-1.5 py-0.5 text-[11px] ring-1 ring-border/50 transition ' +
                                    (createsCycle || added
                                      ? 'cursor-not-allowed opacity-60'
                                      : 'hover:bg-primary/10 hover:ring-primary/40')
                                  }
                                >
                                  <span className="min-w-0 font-medium text-primary/80">
                                    {field.label}
                                  </span>
                                  <span className="min-w-0 text-xs tabular-nums text-muted-foreground">
                                    {preview}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </section>
          ))
        )}
      </div>
    </div>
  );
}
