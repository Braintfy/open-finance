// PURPOSE: CRUD queries для unit_economics_tabs + seed-логика дефолтов.
// Используется страницей /unit-economics и API роутами /api/unit-economics/tabs.
//
// Воркспейсы (Этап 3): вкладки скоупятся на АКТИВНЫЙ кабинет — у каждого свой
// набор вкладок и свои раскладки. Скоуп резолвится вызывающим кодом
// (getActiveWorkspacePageScope) и передаётся сюда параметром `workspace`.
// Без него — фолбэк на default-кабинет (обратная совместимость).
// Legacy-строки с workspace_id IS NULL (до миграций 0010/0011) видны только в
// default-кабинете — см. workspaceScopeCondition.

import { and, asc, eq } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import {
  unitEconomicsTabs,
  DEFAULT_UNIT_TABS,
  type UnitEconomicsTab,
} from '@/lib/db/schema/unit-economics-tabs';
import { getDefaultLayout } from '@/lib/blocks/default-layouts';
import type { BlockInstance } from '@/lib/blocks/types';
import { blockLayouts } from '@/lib/db/schema/block-layouts';
import {
  getOrCreateDefaultWorkspace,
  workspaceScopeCondition,
} from '@/lib/workspaces/queries';
import type { PageWorkspaceScope } from '@/lib/workspaces/scope';

export type TabRecord = {
  id: string;
  pageKey: string;
  label: string;
  icon: string | null;
  order: number;
  kind: 'default' | 'custom';
  defaultKey: string | null;
  hidden?: boolean;
};

function toRecord(row: UnitEconomicsTab): TabRecord {
  return {
    id: row.id,
    pageKey: row.pageKey,
    label: row.label,
    icon: row.icon,
    order: row.order,
    kind: row.kind === 'default' ? 'default' : 'custom',
    defaultKey: row.defaultKey,
    hidden: row.hidden,
  };
}

/** Резолвит скоуп кабинета: явный аргумент или DEFAULT-кабинет пары (tenant,user). */
async function resolveScope(args: {
  tenantId: string;
  userId: string;
  workspace?: PageWorkspaceScope;
}): Promise<PageWorkspaceScope> {
  if (args.workspace) return args.workspace;
  const def = await getOrCreateDefaultWorkspace(args.tenantId, args.userId);
  return { workspaceId: def.id, template: def.template, includeLegacy: true };
}

/** Возвращает все НЕ-скрытые вкладки кабинета. Делает seed дефолтов
 * если в этом кабинете пока ничего не было. */
export async function listTabs(args: {
  tenantId: string;
  userId: string;
  workspace?: PageWorkspaceScope;
  includeHidden?: boolean;
}): Promise<TabRecord[]> {
  const scope = await resolveScope(args);
  const scoped = and(
    eq(unitEconomicsTabs.tenantId, args.tenantId),
    eq(unitEconomicsTabs.userId, args.userId),
    workspaceScopeCondition(unitEconomicsTabs.workspaceId, scope),
  );

  const rows = await db
    .select()
    .from(unitEconomicsTabs)
    .where(scoped)
    .orderBy(asc(unitEconomicsTabs.order));

  if (rows.length === 0) {
    // Seed дефолтов в текущем кабинете.
    await db.insert(unitEconomicsTabs).values(
      DEFAULT_UNIT_TABS.map((t) => ({
        tenantId: args.tenantId,
        userId: args.userId,
        workspaceId: scope.workspaceId,
        pageKey: t.pageKey,
        label: t.label,
        icon: t.icon,
        order: t.order,
        kind: 'default' as const,
        defaultKey: t.defaultKey,
      })),
    ).onConflictDoNothing();
    const seeded = await db
      .select()
      .from(unitEconomicsTabs)
      .where(scoped)
      .orderBy(asc(unitEconomicsTabs.order));
    return seeded.filter((r) => args.includeHidden || !r.hidden).map(toRecord);
  }

  return rows.filter((r) => args.includeHidden || !r.hidden).map(toRecord);
}

/** Создаёт custom-вкладку. cloneFromPageKey — если задан, копирует layout
 * из указанной страницы в новую. */
export async function createTab(args: {
  tenantId: string;
  userId: string;
  label: string;
  icon?: string | null;
  cloneFromPageKey?: string;
  workspace?: PageWorkspaceScope;
}): Promise<(TabRecord & { blocks: BlockInstance[] }) | null> {
  const newPageKey = `unit-economics-custom-${nanoid8()}`;
  const scope = await resolveScope(args);

  const workspaceId = scope.workspaceId;
  const { tenantId, userId } = args;
  return db.transaction(async tx => {
    const existing = await tx
      .select({ order: unitEconomicsTabs.order, pageKey: unitEconomicsTabs.pageKey, hidden: unitEconomicsTabs.hidden })
      .from(unitEconomicsTabs)
      .where(and(
        eq(unitEconomicsTabs.tenantId, tenantId), eq(unitEconomicsTabs.userId, userId),
        workspaceScopeCondition(unitEconomicsTabs.workspaceId, scope),
      )).for('share');
    const source = args.cloneFromPageKey;
    if (source && !existing.some(t => !t.hidden && t.pageKey === source)) return null;
    const [row] = await tx.insert(unitEconomicsTabs).values({
      tenantId, userId, workspaceId, pageKey: newPageKey, label: args.label,
      icon: args.icon ?? null, order: existing.reduce((m, r) => Math.max(m, r.order), -1) + 1,
      kind: 'custom', defaultKey: null,
    }).returning();
    let blocks: BlockInstance[] = [];
    if (source) {
      const [saved] = await tx.select().from(blockLayouts).where(and(
        eq(blockLayouts.tenantId, tenantId), eq(blockLayouts.userId, userId),
        eq(blockLayouts.workspaceId, workspaceId), eq(blockLayouts.pageKey, source),
      )).limit(1);
      const src = saved ?? getDefaultLayout(source, scope.template);
      blocks = (src.blocks ?? []) as BlockInstance[];
      await tx.insert(blockLayouts).values({
        tenantId, userId, workspaceId, pageKey: newPageKey, blocks, hiddenSections: src.hiddenSections ?? [],
      });
    }
    return { ...toRecord(row), blocks };
  });
}

export async function renameTab(args: {
  tenantId: string;
  userId: string;
  id: string;
  workspace?: PageWorkspaceScope;
  label: string;
  icon?: string | null;
}): Promise<TabRecord | null> {
  const scope = await resolveScope(args);
  const [row] = await db
    .update(unitEconomicsTabs)
    .set({
      label: args.label,
      ...(args.icon !== undefined ? { icon: args.icon } : {}),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(unitEconomicsTabs.tenantId, args.tenantId),
        eq(unitEconomicsTabs.userId, args.userId),
        eq(unitEconomicsTabs.id, args.id),
        workspaceScopeCondition(unitEconomicsTabs.workspaceId, scope),
        eq(unitEconomicsTabs.hidden, false),
      ),
    )
    .returning();
  return row ? toRecord(row) : null;
}

export async function restoreDefaultTab(args: {
  tenantId: string;
  userId: string;
  workspace: PageWorkspaceScope;
  id: string;
}) {
  const [row] = await db.update(unitEconomicsTabs)
    .set({ hidden: false, updatedAt: new Date() })
    .where(and(
      eq(unitEconomicsTabs.tenantId, args.tenantId), eq(unitEconomicsTabs.userId, args.userId),
      workspaceScopeCondition(unitEconomicsTabs.workspaceId, args.workspace),
      eq(unitEconomicsTabs.id, args.id), eq(unitEconomicsTabs.kind, 'default'),
    )).returning();
  return row ? toRecord(row) : null;
}

export async function reorderTabs(args: {
  tenantId: string;
  userId: string;
  orderedIds: string[];
  workspace?: PageWorkspaceScope;
}): Promise<void> {
  const scope = await resolveScope(args);
  for (let i = 0; i < args.orderedIds.length; i++) {
    await db
      .update(unitEconomicsTabs)
      .set({ order: i, updatedAt: new Date() })
      .where(
        and(
          eq(unitEconomicsTabs.tenantId, args.tenantId),
          eq(unitEconomicsTabs.userId, args.userId),
          eq(unitEconomicsTabs.id, args.orderedIds[i]),
          workspaceScopeCondition(unitEconomicsTabs.workspaceId, scope),
        ),
      );
  }
}

/** Soft-delete для default, hard-delete для custom (cascade чистит block_layouts). */
export async function deleteTab(args: {
  tenantId: string;
  userId: string;
  id: string;
  workspace?: PageWorkspaceScope;
}): Promise<{ deleted: boolean; kind: 'default' | 'custom' | null }> {
  const scope = await resolveScope(args);
  const target = and(
    eq(unitEconomicsTabs.tenantId, args.tenantId), eq(unitEconomicsTabs.userId, args.userId),
    eq(unitEconomicsTabs.id, args.id), workspaceScopeCondition(unitEconomicsTabs.workspaceId, scope),
    eq(unitEconomicsTabs.hidden, false),
  );
  return db.transaction(async tx => {
    const [tab] = await tx.select().from(unitEconomicsTabs).where(target).limit(1).for('update');
    if (!tab) return { deleted: false, kind: null };
    if (tab.kind === 'default') {
      await tx.update(unitEconomicsTabs).set({ hidden: true, updatedAt: new Date() }).where(target);
      return { deleted: true, kind: 'default' as const };
    }
    await tx.delete(blockLayouts).where(and(
      eq(blockLayouts.tenantId, args.tenantId), eq(blockLayouts.userId, args.userId),
      eq(blockLayouts.workspaceId, scope.workspaceId), eq(blockLayouts.pageKey, tab.pageKey),
    ));
    await tx.delete(unitEconomicsTabs).where(target);
    return { deleted: true, kind: 'custom' as const };
  });
}

/** nanoid из 8 символов (a-z0-9). Без внешней зависимости. */
function nanoid8(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 8; i++) {
    s += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return s;
}
