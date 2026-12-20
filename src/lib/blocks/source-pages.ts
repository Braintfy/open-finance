// PURPOSE: Resolve the same accessible layouts and display names for source values and links.
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { blockLayouts } from '@/lib/db/schema/block-layouts';
import { boards } from '@/lib/db/schema/boards';
import { unitEconomicsTabs } from '@/lib/db/schema/unit-economics-tabs';
import { boardPageKey } from '@/lib/boards/utils';
import { getWorkspaceScope } from '@/lib/workspaces/active';
import { workspaceScopeCondition } from '@/lib/workspaces/queries';
import { activeWorkspaceScope, pageWorkspaceScope } from '@/lib/workspaces/scope';
import { DEFAULT_PAGE_KEYS, pageLabel } from './page-links';
import { getDefaultLayout } from './default-layouts';
import type { BlockInstance } from './types';

export async function sourcePages(tenantId: string, userId: string) {
  const scope = await getWorkspaceScope(tenantId, userId);
  const [tabs, boardRows, layouts] = await Promise.all([
    db.select({ pageKey: unitEconomicsTabs.pageKey, label: unitEconomicsTabs.label, hidden: unitEconomicsTabs.hidden })
      .from(unitEconomicsTabs)
      .where(and(
        eq(unitEconomicsTabs.tenantId, tenantId), eq(unitEconomicsTabs.userId, userId),
        workspaceScopeCondition(unitEconomicsTabs.workspaceId, activeWorkspaceScope(scope)),
      )),
    db.select({ id: boards.id, name: boards.name }).from(boards)
      .where(and(eq(boards.tenantId, tenantId), eq(boards.userId, userId))),
    db.select({ pageKey: blockLayouts.pageKey, workspaceId: blockLayouts.workspaceId, blocks: blockLayouts.blocks })
      .from(blockLayouts)
      .where(and(
        eq(blockLayouts.tenantId, tenantId), eq(blockLayouts.userId, userId),
        inArray(blockLayouts.workspaceId, [scope.activeId, scope.defaultId]),
      )),
  ]);
  // A deleted board may still have a saved layout. Only return live pages owned by this user.
  const labels: Record<string, string> = Object.create(null);
  for (const tab of tabs) if (!tab.hidden) labels[tab.pageKey] = 'Юнит-экономика · ' + tab.label;
  for (const board of boardRows) labels[boardPageKey(board.id)] = 'Доска · ' + board.name;
  const saved = new Map<string, BlockInstance[]>();
  for (const row of layouts) {
    if (row.workspaceId === pageWorkspaceScope(scope, row.pageKey).workspaceId) {
      saved.set(row.pageKey, (row.blocks ?? []) as BlockInstance[]);
    }
  }
  // Default unit tabs exist before seeding. Afterwards the persisted set, including hidden tabs, is authoritative.
  const base = DEFAULT_PAGE_KEYS.filter((key) => !tabs.length || !key.startsWith('unit-economics-'));
  const keys = new Set([...base, ...Object.keys(labels).filter((key) => !key.startsWith('board-') || saved.has(key))]);
  return [...keys].map((pageKey) => {
    const page = pageWorkspaceScope(scope, pageKey);
    const blocks = saved.get(pageKey) ?? getDefaultLayout(pageKey, page.template).blocks;
    return { pageKey, label: pageLabel(pageKey, labels), blocks };
  });
}
