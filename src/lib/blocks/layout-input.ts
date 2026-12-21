// PURPOSE: Validate layout writes and keep delayed saves scoped to the workspace that rendered the page.
import { z } from 'zod';
import {
  isSharedPageKey,
  isUuid,
  pageWorkspaceScope,
  type ActiveWorkspaceScope,
  type PageWorkspaceScope,
} from '../workspaces/scope';
import { BLOCK_AGGREGATIONS, MAX_BLOCK_FORMULA, MAX_BLOCK_SOURCES, type PageLayout } from './types';

const AppearanceSchema = z
  .object({
    title: z.string().max(200).optional(),
    borderColor: z.string().max(40).optional(),
    accentColor: z.string().max(40).optional(),
    icon: z.string().max(40).optional(),
  })
  .optional();

const BlockRefSchema = z.object({
  blockId: z.string().min(1).max(64),
  pageKey: z.string().max(64).optional(),
  // custom.data publishes rowId.columnId, including UUID pairs.
  field: z.string().max(129).optional(),
  label: z.string().max(200).optional(),
});

const BlockDependenciesSchema = z
  .object({
    sources: z.array(BlockRefSchema).max(MAX_BLOCK_SOURCES),
    aggregation: z.enum(BLOCK_AGGREGATIONS),
    formulaExpression: z.string().max(MAX_BLOCK_FORMULA).optional(),
  })
  .optional();

export const BlockInstanceSchema = z.object({
  id: z.string().min(1).max(64),
  type: z.string().min(1).max(64),
  x: z.number().int().min(0).max(50),
  y: z.number().int().min(0).max(1000),
  w: z.number().int().min(1).max(50),
  h: z.number().int().min(1).max(100),
  config: z.record(z.string(), z.unknown()).optional(),
  appearance: AppearanceSchema,
  dependencies: BlockDependenciesSchema,
  aiPrompt: z.string().max(8000).optional(),
  aiPromptSupplement: z.string().max(500).optional(),
  // Раскладка узла в режиме «Карта связей». Координаты canvas (px, могут быть < 0).
  // Без этого поля PUT вырезал бы mindmap-позиции (jsonb round-trip).
  mindmap: z
    .object({
      x: z.number().min(-100000).max(100000),
      y: z.number().min(-100000).max(100000),
      collapsed: z.boolean().optional(),
    })
    .optional(),
});

export const layoutBody = z.object({
  blocks: z.array(BlockInstanceSchema).max(100),
  hiddenSections: z.array(z.string().max(64)).max(50).optional(),
});

// Grid saves only submit blocks. Only an explicit [] should clear the navigation preferences.
export function layoutFields({ blocks, hiddenSections }: Pick<PageLayout, 'blocks' | 'hiddenSections'>) {
  return hiddenSections === undefined ? { blocks } : { blocks, hiddenSections };
}

export async function requestedLayoutScope(
  scope: ActiveWorkspaceScope,
  pageKey: string,
  params: URLSearchParams,
  findOwned: (id: string) => Promise<{ id: string; template: string } | null>,
): Promise<PageWorkspaceScope | null> {
  const target = pageWorkspaceScope(scope, pageKey);
  const ids = params.getAll('workspaceId');
  if (!ids.length) return target;
  if (ids.length !== 1 || !isUuid(ids[0])) return null;
  const id = ids[0].toLowerCase();
  if (id === target.workspaceId) return target;
  // Shared pages only exist in the default workspace. Never redirect a stale explicit target.
  if (isSharedPageKey(pageKey)) return null;
  const workspace = await findOwned(id);
  if (workspace?.id !== id) return null;
  return { workspaceId: id, template: workspace.template, includeLegacy: id === scope.defaultId };
}
