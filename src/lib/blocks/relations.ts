// PURPOSE: Shared relation detection for BlockGrid icons and relation overlay.
import type { BlockInstance } from './types';
import { formulaRefs } from './source-values';
import { collectSourceBindingEdges } from './source-binding';

export type BlockRelationEdge = {
  fromId: string;
  toId: string;
  label?: string;
  kind: 'dependency' | 'formula' | 'data-source';
  /**
   * Если связь cross-page (источник на другой странице) — здесь pageKey
   * источника. `undefined` для same-page связей. Используется overlay'ем,
   * чтобы рендерить пунктирные edges с external-маркером.
   */
  pageKey?: string;
};

export function collectBlockRelationEdges(blocks: BlockInstance[], currentPageKey?: string): BlockRelationEdge[] {
  const blockIds = new Set(blocks.map((block) => block.id));
  const edges: BlockRelationEdge[] = [];
  const seen = new Set<string>();

  function addEdge(
    fromId: string | null | undefined,
    toId: string,
    label: string | undefined,
    kind: BlockRelationEdge['kind'],
    pageKey?: string,
  ) {
    if (!fromId || fromId === toId) return;
    // Для same-page edges обязательна локальная регистрация обоих блоков.
    // Для cross-page (pageKey !== undefined) — `fromId` может отсутствовать в blockIds.
    if (!pageKey && (!blockIds.has(fromId) || !blockIds.has(toId))) return;
    if (pageKey && !blockIds.has(toId)) return;
    const key = `${kind}:${fromId}:${toId}:${label ?? ''}:${pageKey ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ fromId, toId, label, kind, pageKey });
  }

  for (const block of blocks) {
    for (const source of block.dependencies?.sources ?? []) {
      if (!source.pageKey || source.pageKey === currentPageKey) {
        addEdge(source.blockId, block.id, block.dependencies?.aggregation, 'dependency');
      }
    }

    for (const ref of collectConfigRefs(block.config)) {
      addEdge(localBlockIdFromRef(ref, currentPageKey, blockIds), block.id, 'формула', 'formula');
    }
  }

  // data-source edges (cashflow.transactions → bound block).
  for (const edge of collectSourceBindingEdges(blocks, currentPageKey)) {
    addEdge(edge.fromId, edge.toId, 'источник данных', 'data-source', edge.pageKey);
  }

  return edges;
}

export function collectBlockRelationIds(blocks: BlockInstance[], currentPageKey?: string): Set<string> {
  const blockIds = new Set(blocks.map((block) => block.id));
  const ids = new Set<string>();

  for (const edge of collectBlockRelationEdges(blocks, currentPageKey)) {
    if (!edge.pageKey) ids.add(edge.fromId);
    ids.add(edge.toId);
  }

  for (const block of blocks) {
    const dependencySources = block.dependencies?.sources ?? [];
    if (dependencySources.length > 0) ids.add(block.id);
    for (const source of dependencySources) {
      if ((!source.pageKey || source.pageKey === currentPageKey) && blockIds.has(source.blockId)) ids.add(source.blockId);
    }

    const refs = collectConfigRefs(block.config);
    if (refs.length > 0) ids.add(block.id);
    for (const ref of refs) {
      const sourceId = localBlockIdFromRef(ref, currentPageKey, blockIds);
      if (sourceId) ids.add(sourceId);
    }
  }

  return ids;
}

function collectConfigRefs(config: BlockInstance['config']): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();

  function add(ref: string) {
    if (seen.has(ref)) return;
    seen.add(ref);
    refs.push(ref);
  }

  function scan(value: unknown, depth: number) {
    if (depth > 6 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      if (value.startsWith('=') || value.startsWith('@')) formulaRefs(value).forEach(add);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => scan(item, depth + 1));
      return;
    }
    if (typeof value === 'object') {
      const objectValue = value as Record<string, unknown>;
      if (objectValue.mode === 'block_ref' && objectValue.ref && typeof objectValue.ref === 'object') {
        const { pageKey, blockId, field } = objectValue.ref as Record<string, unknown>;
        const page = typeof pageKey === 'string' && pageKey && pageKey !== 'current' ? pageKey + ':' : '';
        if (typeof blockId === 'string' && blockId) {
          add(page + blockId + '.' + (typeof field === 'string' && field ? field : 'value'));
        }
      }
      if (typeof objectValue.ref === 'string' && /^@?[A-Za-z0-9_.:-]+$/.test(objectValue.ref)) {
        add(objectValue.ref.replace(/^@/, ''));
      }
      Object.entries(objectValue).forEach(([key, item]) => {
        if (key === 'moneyRefs' || key === 'blockRefs') return;
        scan(item, depth + 1);
      });
    }
  }

  scan(config, 0);
  return refs;
}

function localBlockIdFromRef(ref: string, currentPageKey: string | undefined, blockIds: Set<string>): string | null {
  const colon = ref.lastIndexOf(':');
  if (colon >= 0) {
    const pageKey = ref.slice(0, colon);
    if (currentPageKey && pageKey !== currentPageKey) return null;
  }

  const source = colon >= 0 ? ref.slice(colon + 1) : ref;
  const dot = source.indexOf('.');
  const blockId = dot >= 0 ? source.slice(0, dot) : source;
  return blockIds.has(blockId) ? blockId : null;
}

/** Definitions are shared by the inline pin and the server map. Nested cells use block.row.column. */
export function blockOutgoingRefs(block: BlockInstance, current: string) {
  const refs = new Map<string, { pageKey: string; blockId: string; field: string; label?: string }>();
  function add(pageKey: string, blockId: string, field: string, label?: string) {
    if (!blockId || pageKey === '__virtual' || (pageKey === current && block.id === blockId)) return;
    const key = `${pageKey}:${blockId}.${field}`;
    if (!refs.has(key)) refs.set(key, { pageKey, blockId, field, label });
  }
  for (const dep of block.dependencies?.sources ?? []) add(dep.pageKey ?? current, dep.blockId, dep.field ?? 'value', dep.label);
  for (const ref of collectConfigRefs(block.config)) {
    const colon = ref.indexOf(':');
    const page = colon >= 0 ? ref.slice(0, colon) : current;
    const [blockId, ...field] = ref.slice(colon + 1).split('.');
    add(page, blockId, field.join('.') || 'value');
  }
  for (const edge of collectSourceBindingEdges([block], current)) add(edge.pageKey ?? current, edge.fromId, '__txFilters');
  return Array.from(refs.values());
}
