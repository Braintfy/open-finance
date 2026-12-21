// PURPOSE: Tenant-scoped site stock reads and explicit owner mappings. No stock journal or remote writes.
import { createHash, randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { stockSiteSources as sources, stockSiteLinks as links } from '@/lib/db/schema/stock-sites';
import { memberships } from '@/lib/db/schema/users';
import { analyticsAccountIds } from '@/lib/marketplaces/ozon/analytics-scope';
import { moscowDateString } from '@/lib/marketplaces/ozon/sync/perf-period';
import { loadCostCatalog } from '@/lib/stock/cost-catalog';
import { StockError } from '@/lib/stock/errors';
import type { StockCtx } from '@/lib/stock/queries';
import type { SiteCommand, SiteItems, SitePage, SiteStatus, SiteTarget } from './contract';
import { counts, identity, manualTarget, pageOf, rowsFor, type Fbs } from './model';
import { siteTenant } from './pin';
import type { SiteQuery } from './request';
import { intervalMinutes, parseFeed, SITE, stale, type PullProblem } from './snapshot';

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Source = typeof sources.$inferSelect;
const problem: Record<PullProblem, string> = {
  connection: 'Источник недоступен. Повторим при следующем обновлении.',
  invalid: 'Не удалось проверить новый снимок. Сохранены предыдущие данные.',
  behind: 'Источник прислал устаревшие данные. Ждём новый снимок.',
};
const conflict = () => new StockError('wrong_status', 'Состав, права или привязка изменились. Обновите раздел.');
const denied = () => new StockError('period_locked', 'Проверьте доступ к остаткам сайта.');
const scope = (ctx: StockCtx) => createHash('sha256').update([SITE, ctx.tenantId, ctx.userId].join(':')).digest('hex');
const sourceWhere = (tenantId: string) => and(eq(sources.tenantId, tenantId), eq(sources.site, SITE));
const linksWhere = (tenantId: string, sourceId: string) => and(eq(links.tenantId, tenantId), eq(links.sourceId, sourceId));
const maxLinks = 10_000;

async function permission(tx: Tx, ctx: StockCtx, write: boolean) {
  const lookup = tx.select({ role: memberships.role }).from(memberships).where(and(
    eq(memberships.tenantId, ctx.tenantId), eq(memberships.userId, ctx.userId),
  ));
  const [member] = await (write ? lookup.for('share') : lookup);
  const manager = member?.role === 'owner' || member?.role === 'admin';
  if (!member || (write && !manager)) throw denied();
  return manager;
}

function isCurrent(source: Source) {
  return source.enabled && !!source.fetchedAt && source.fetchedAt >= source.updatedAt && !stale(source.generatedAt);
}

// Settings and Pause stay available even if the catalog is too large to compare.
function present(ctx: StockCtx, canEdit: boolean, configured: boolean, source: Source | undefined): SiteStatus {
  return {
    configured, canEdit, scope: scope(ctx), enabled: !!source?.enabled && configured, revision: source?.revision ?? null,
    generatedAt: source?.generatedAt?.toISOString() ?? null, fetchedAt: source?.fetchedAt?.toISOString() ?? null,
    attemptedAt: source?.attemptedAt?.toISOString() ?? null,
    stale: !configured || !source || !isCurrent(source),
    issue: source?.enabled && source.issue ? problem[source.issue] : null, refreshMinutes: intervalMinutes,
    poolCount: source?.snapshot?.pools?.length ?? 0,
  };
}

async function loadRows(tx: Tx, tenantId: string, source: Source) {
  const feed = parseFeed(source.snapshot);
  const bindings = await tx.select().from(links).where(linksWhere(tenantId, source.id)).limit(maxLinks + 1);
  const stocks = await tx.execute<Fbs>(sql`
    SELECT account_id AS account, sku, offer_id AS offer, warehouse_id::text AS warehouse
    FROM ozon_warehouse_stocks
    WHERE tenant_id=${tenantId} AND source='FBS' AND warehouse_id IS NOT NULL AND offer_id IS NOT NULL
      AND account_id IN (${analyticsAccountIds(tenantId, null)})
    LIMIT 100001
  `);
  if (stocks.length > 100000 || bindings.length > maxLinks) {
    throw new StockError('wrong_status', 'Превышен лимит остатков. Проверьте данные склада.');
  }
  const catalog = await loadCostCatalog(tenantId, tx);
  const now = Date.now();
  const rows = rowsFor(feed.pools, bindings, catalog, stocks, moscowDateString(new Date(now)), now);
  return { bindings, feed, rows, catalog };
}

async function searchItems(tx: Tx, tenantId: string, q: string): Promise<SiteItems> {
  const catalog = await loadCostCatalog(tenantId, tx);
  const items: SiteTarget[] = [];
  const query = q.toLowerCase();
  for (const item of catalog.items.values()) {
    if (!item.active || (query && ![item.sku, item.name, item.brand].some(t => t?.toLowerCase().includes(query)))) continue;
    if (items.length >= 40) return { items, more: true };
    items.push(manualTarget(item, 1, catalog)!);
  }
  return { items, more: false };
}

export async function readSite(ctx: StockCtx, view: SiteQuery): Promise<SitePage | SiteStatus | SiteItems> {
  const configured = await siteTenant() === ctx.tenantId;
  return db.transaction(async tx => {
    const canEdit = await permission(tx, ctx, false);
    const [source] = await tx.select().from(sources).where(sourceWhere(ctx.tenantId));
    if (view.view === 'items') {
      if (!canEdit || !configured || !source || !isCurrent(source)) throw denied();
      return searchItems(tx, ctx.tenantId, view.q);
    }
    const status = present(ctx, canEdit, configured, source);
    if (view.view === 'status') return status;
    const rows = source?.snapshot ? (await loadRows(tx, ctx.tenantId, source)).rows : [];
    return { status, counts: counts(rows), ...pageOf(rows, view) };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

export async function editSite(ctx: StockCtx, cmd: SiteCommand): Promise<SiteStatus> {
  const { tenantId, userId } = ctx;
  if (scope(ctx) !== cmd.scope) throw conflict();
  if (await siteTenant() !== tenantId) throw denied();
  return db.transaction(async tx => {
    await permission(tx, ctx, true);
    const where = sourceWhere(tenantId);
    const [source] = await tx.select().from(sources).where(where).for('update');
    if ((source?.revision ?? null) !== cmd.revision) throw conflict();
    const edit = { userId, revision: randomUUID(), updatedAt: new Date() };
    if (!('poolId' in cmd)) {
      const enabled = cmd.action === 'connect';
      if (!!source?.enabled === enabled) throw conflict();
      const [next] = source
        ? await tx.update(sources).set({ ...edit, enabled, issue: null }).where(where).returning()
        : await tx.insert(sources).values({ ...edit, enabled, tenantId, site: SITE }).onConflictDoNothing().returning();
      if (!next) throw conflict();
      return present(ctx, true, true, next);
    }
    if (!source?.snapshot) throw conflict();
    const { rows, feed, bindings, catalog } = await loadRows(tx, tenantId, source);
    const i = rows.findIndex(r => r.poolId === cmd.poolId);
    const row = rows[i];
    const current = bindings.find(b => b.poolId === cmd.poolId);
    if (!row || row.fingerprint !== cmd.fingerprint || row.linkRevision !== cmd.linkRevision) throw conflict();
    const binding = and(linksWhere(tenantId, source.id), eq(links.poolId, cmd.poolId));
    if (cmd.action === 'unlink') {
      if (!current?.active) throw conflict();
      await tx.update(links).set({ ...edit, active: false }).where(binding);
    } else {
      if (!isCurrent(source) || row.status !== 'ready') throw conflict();
      const target = cmd.kind === 'item'
        ? manualTarget(catalog.items.get(cmd.id), cmd.qty, catalog)
        : row.suggested ?? (row.linked?.kind === 'ozon' ? row.linked : null);
      if (!target || target.id !== cmd.id || target.qty !== cmd.qty || target.kind !== cmd.kind) throw conflict();
      const data = {
        ...edit, active: true, identity: identity(feed.pools[i]), qty: cmd.qty,
        itemId: cmd.kind === 'item' ? cmd.id : null, linkId: cmd.kind === 'ozon' ? cmd.id : null,
      };
      if (current) await tx.update(links).set(data).where(binding);
      else {
        if (bindings.length >= maxLinks) throw new StockError('wrong_status', 'Достигнут лимит привязок сайта.');
        await tx.insert(links).values({ ...data, tenantId, sourceId: source.id, poolId: row.poolId });
      }
    }
    return present(ctx, true, true, source);
  });
}
