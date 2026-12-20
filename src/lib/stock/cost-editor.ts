// PURPOSE: Edit prices and Ozon bills of materials atomically, without rewriting booked movements.
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db/client';
import { stockItems, type StockCostBasis } from '@/lib/db/schema/stock';
import { stockCostVersions, stockRecipeParts, stockRecipes } from '@/lib/db/schema/stock-ozon';
import { getOzonSales } from '@/lib/metrics/ozon-sales-query';
import { productKey } from '@/lib/metrics/ozon-sales';
import { addDays, isIsoDate } from '@/lib/metrics/period';
import { itemPrice, linkParts, loadCostCatalog, preserveLegacyPrices, priceForParts, type CostCatalog } from './cost-catalog';
import { activeVersion, kitAvailable, PRICE_LIMIT, sameParts, validParts, type Part } from './cost-plan';
import { getCostOfSales } from './cost-of-sales';
import { costWindow, type CostQuery } from './cost-window';
import { stockShops } from './ozon-sync';
import { StockError } from './errors';
import { lockStockLedger } from './ledger-lock';
import { getStockSettings, todayIsoDate, type StockCtx, type StockDb } from './queries';
import { applyCostWriteback } from './writeback';

type EditPrice = { itemId: string; kopecks: number | null; rev: string; basis: StockCostBasis };
type EditRecipe = { linkId: string; rev: string; parts: Part[] };
export type CostEdit = {
  day: string; prices: EditPrice[]; recipe?: EditRecipe;
  priceLink?: Pick<EditRecipe, 'linkId' | 'rev'>;
};

function assertOpen(day: string, locked: string | null) {
  if (!isIsoDate(day) || day > todayIsoDate() || day < '2000-01-01') {
    throw new StockError('bad_request', 'Выберите дату начала действия не позднее сегодняшнего дня.');
  }
  if (locked && day <= locked) throw new StockError('period_locked', 'Этот период уже закрыт.');
}

function assertCurrent(record: { rev: string } | undefined, rev: string) {
  if (!record) throw new StockError('not_found', 'Товар или привязка не найдены в этом магазине.');
  if (record.rev !== rev) throw new StockError('wrong_status', 'Карточка изменилась. Обновите данные перед сохранением.');
}

export async function recordStockPrice(ctx: StockCtx, tx: StockDb, day: string, change: Omit<EditPrice, 'rev'>) {
  const { itemId, kopecks, basis } = change;
  if (kopecks !== null && (!Number.isSafeInteger(kopecks) || kopecks < 0 || kopecks > PRICE_LIMIT)) {
    throw new StockError('bad_request', 'Проверьте себестоимость единицы.');
  }
  const { tenantId, userId } = ctx;
  await preserveLegacyPrices(tenantId, tx, [itemId]);
  await tx.insert(stockCostVersions).values({ itemId, tenantId, userId, costKopecks: kopecks, startsOn: day, basis })
    .onConflictDoUpdate({
      target: [stockCostVersions.tenantId, stockCostVersions.itemId, stockCostVersions.startsOn],
      set: { costKopecks: kopecks, basis, userId, updatedAt: sql`clock_timestamp()` },
    });
  await tx.update(stockItems).set({
    costOverrideKopecks: sql`(SELECT v.cost_kopecks FROM stock_cost_versions v
      WHERE v.tenant_id=${tenantId} AND v.item_id=${itemId} AND v.starts_on<=${todayIsoDate()}::date
      ORDER BY v.starts_on DESC LIMIT 1)`,
    updatedAt: sql`clock_timestamp()`,
  }).where(and(eq(stockItems.tenantId, tenantId), eq(stockItems.id, itemId)));
}

async function saveRecipe(ctx: StockCtx, tx: StockDb, catalog: CostCatalog, day: string, change: EditRecipe) {
  const { linkId, rev, parts } = change;
  const link = catalog.links.get(linkId);
  assertCurrent(link, rev);
  if (!link || link.ambiguous || link.shadowed) throw new StockError('wrong_status', 'Сначала проверьте привязку SKU в этом магазине.');
  if (!validParts(parts) || !parts.every((p) => catalog.items.get(p.itemId)?.active)) {
    throw new StockError('bad_request', 'Выберите активные складские товары без повторов и укажите целое количество.');
  }
  const { tenantId, userId } = ctx;
  const next = link.recipes.filter((v) => v.day > day).map((v) => v.day).sort()[0];
  if (!sameParts(linkParts(link, day), parts)) {
    const frozen = await tx.execute(sql`
      SELECT 1 FROM stock_ozon_postings
      WHERE tenant_id=${tenantId} AND account_id=${link.account} AND sku=${link.sku} AND return_id=''
        AND day>=${day}::date ${next ? sql`AND day<${next}::date` : sql``} LIMIT 1
    `);
    if (frozen.length) throw new StockError('wrong_status',
      'По этому составу уже были автоматические списания. Выберите дату после последнего списания.');
  }
  const [recipe] = await tx.insert(stockRecipes).values({ tenantId, userId, linkId, startsOn: day })
    .onConflictDoUpdate({
      target: [stockRecipes.tenantId, stockRecipes.linkId, stockRecipes.startsOn],
      set: { userId, updatedAt: sql`clock_timestamp()` },
    }).returning({ id: stockRecipes.id });
  // Replace only the parts of the submitted version. Earlier versions and document lines stay intact.
  await tx.delete(stockRecipeParts).where(and(
    eq(stockRecipeParts.tenantId, tenantId), eq(stockRecipeParts.recipeId, recipe.id),
  ));
  await tx.insert(stockRecipeParts).values(parts.map(({ itemId, qty }) => ({ tenantId, recipeId: recipe.id, itemId, qty })));
  return link.itemId;
}

export async function saveStockCosts(ctx: StockCtx, edit: CostEdit) {
  const { prices, recipe, day } = edit;
  if ((!prices.length && !recipe) || prices.length > 100 || new Set(prices.map((v) => v.itemId)).size !== prices.length) {
    throw new StockError('bad_request', 'Выберите до 100 товаров без повторов.');
  }
  return db.transaction(async (tx) => {
    await lockStockLedger(ctx, tx);
    const settings = await getStockSettings(ctx, tx);
    assertOpen(day, settings.lockedThrough);
    const catalog = await loadCostCatalog(ctx.tenantId, tx);
    if (edit.priceLink) {
      const original = catalog.links.get(edit.priceLink.linkId);
      assertCurrent(original, edit.priceLink.rev);
      const members = new Set(linkParts(original, day).map(part => part.itemId));
      if (recipe || !members.size || prices.some(price => !members.has(price.itemId))) {
        throw new StockError('wrong_status', 'Состав изменился. Обновите карточку и проверьте цены компонентов.');
      }
    }
    const affected = new Set<string>();
    for (const price of prices) {
      const item = catalog.items.get(price.itemId);
      assertCurrent(item, price.rev);
      if (!item?.active) throw new StockError('bad_request', 'Нельзя менять цену архивного товара.');
      await recordStockPrice(ctx, tx, day, price);
      affected.add(price.itemId);
    }
    if (recipe) affected.add(await saveRecipe(ctx, tx, catalog, day, recipe));
    const writeback = await applyCostWriteback(ctx, tx, [...affected]);
    return { prices: prices.length, recipe: !!recipe, writeback };
  });
}

// An Ozon offer can be renamed. Never infer the active local alias from stock, newest timestamp or price.
export async function choosePrimaryOffer(ctx: StockCtx, selection: { linkId: string; rev: string }) {
  return db.transaction(async (tx) => {
    await lockStockLedger(ctx, tx);
    const catalog = await loadCostCatalog(ctx.tenantId, tx);
    const chosen = catalog.links.get(selection.linkId);
    assertCurrent(chosen, selection.rev);
    if (!chosen?.sku || !chosen.duplicate || !catalog.items.get(chosen.itemId)?.active) {
      throw new StockError('wrong_status', 'Проверьте выбранный артикул и обновите список.');
    }
    const others = [...catalog.links.values()].filter((l) => l.account === chosen.account && l.sku === chosen.sku);
    const [posted] = await tx.execute(sql`
      SELECT 1 FROM stock_ozon_postings WHERE tenant_id=${ctx.tenantId}
        AND account_id=${chosen.account} AND sku=${chosen.sku} LIMIT 1
    `);
    if (posted || others.some((l) => l.id !== chosen.id && l.recipes.length)) {
      throw new StockError('wrong_status', 'Этот SKU уже связан с документом или составом другого артикула. Сверьте историю перед сменой.');
    }
    const ids = others.map((l) => l.id);
    await tx.execute(sql`
      UPDATE stock_item_links
      SET match_source=CASE WHEN id=${chosen.id}::uuid THEN 'primary' WHEN match_source='primary' THEN 'manual' ELSE match_source END,
        updated_at=clock_timestamp()
      WHERE tenant_id=${ctx.tenantId} AND account_id=${chosen.account} AND channel='ozon' AND external_sku=${chosen.sku}
        AND id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb))
    `);
    return { writeback: await applyCostWriteback(ctx, tx, others.map((l) => l.itemId)) };
  });
}

export async function getStockCosts(ctx: StockCtx, query: CostQuery = {}) {
  const today = todayIsoDate();
  const period = costWindow(today, query);
  const { tenantId } = ctx;
  const { fromDate, through, historical } = period;
  const accountId = query.accountId?.toLowerCase() ?? null;
  const settings = await getStockSettings(ctx);
  return db.transaction(async (tx) => {
    const shops = await stockShops(ctx, tx);
    if (accountId !== null && !shops.some((shop) => shop.id === accountId)) {
      throw new StockError('not_found', 'Активный магазин Ozon не найден.');
    }
    const sales = await getOzonSales({ tenantId, accountId, fromDate, toDateExclusive: addDays(through, 1) }, tx);
    const costs = historical ? await getCostOfSales(tenantId, sales, tx) : null;
    const catalog = costs?.catalog ?? await loadCostCatalog(tenantId, tx, true);
    const own = new Map([...catalog.items.values()].map((i) => [i.id, i.own]));
    const priceGaps = new Map<string, string>();
    const links = [...catalog.links.values()].filter(l => !accountId || l.account === accountId).map((link) => {
      // Show an unresolved duplicate once in the period, but keep both offers available for matching.
      const key = link.sku ? productKey(link.account, link.sku) : null;
      const primary = key && catalog.bySku.get(key)?.id === link.id;
      const sale = key && primary && !link.ambiguous ? sales.byProduct.get(key) : null;
      const cost = key && primary ? costs?.byProduct.get(key) : null;
      const gaps = cost ? [...cost.gapDays].sort() : [];
      const day = gaps[0] ?? cost?.firstSaleDay ?? (historical ? fromDate : today);
      const parts = linkParts(link, day);
      for (const gap of gaps) {
        for (const { itemId } of linkParts(link, gap)) {
          if (itemPrice(catalog.items.get(itemId), gap)?.kopecks != null) continue;
          const old = priceGaps.get(itemId);
          if (!old || old > gap) priceGaps.set(itemId, gap);
        }
      }
      const price = priceForParts(catalog, parts, day);
      return {
        ...link, parts, price, day, available: kitAvailable(parts, own),
        cost: cost ? {
          net: cost.net, basis: cost.basis, estimated: cost.estimated, mixed: cost.mixed,
          unresolved: cost.unresolvedReturns, conflict: cost.conflict, gaps,
        } : null,
        units: sale?.units ?? 0, paidKopecks: sale?.gross ?? 0, returnedUnits: sale?.returnedUnits ?? 0,
        effective: activeVersion(link.recipes, day)?.day ?? null,
      };
    }).sort((a, b) => b.paidKopecks - a.paidKopecks || a.offer.localeCompare(b.offer, 'ru'));
    const unmatched = costs ? [...costs.byProduct.keys()] : [...sales.byProduct].filter(([, s]) => s.units > 0).map(([key]) => key);
    const unlinked = unmatched.filter(key => !catalog.bySku.has(key) || catalog.bySku.get(key)?.ambiguous);
    return {
      today, ...period, shops, accountId, summary: costs?.summary ?? null,
      lockedThrough: settings.lockedThrough, basis: settings.costBasis,
      salesDays: sales.coverage.days, requested: sales.coverage.requested, rejected: sales.coverage.rejected,
      salesComplete: sales.coverage.days === sales.coverage.requested && !sales.coverage.rejected,
      items: [...catalog.items.values()].map((i) => ({
        ...i, current: itemPrice(i, today), gap: priceGaps.get(i.id) ?? null,
      })),
      links, unlinked: unlinked.length,
      unmapped: unlinked.filter(key => !catalog.bySku.has(key)).map(key => key.slice(key.indexOf(':') + 1)),
    };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

export type CostView = Awaited<ReturnType<typeof getStockCosts>>;
