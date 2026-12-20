// PURPOSE: Перенос пользователя с бумаги, шаги 1-4 (docs/STOCK_MODULE_DESIGN.md §8):
// импорт номенклатуры из Ozon одной кнопкой, экран сопоставления «товар ↔ SKU канала»
// и шаблон стартового документа `opening`.
//
// ГЛАВНОЕ ОГРАНИЧЕНИЕ (§10 риск 6): stock_items НИКОГДА не создаётся из канала
// автоматически. Ошибка в qty_per_unit портит остатки и себестоимость КРАТНО,
// поэтому каждая создаваемая позиция и каждая сшивка проходят через явный
// список id, пришедший с экрана подтверждения. Фоновой ветки «синк увидел новый
// offer_id → завёл товар» в модуле нет и быть не должно.
//
// Автоподбор кандидатов — чистый src/lib/stock/links.ts (64 теста в
// scripts/test-stock-matching.ts). Здесь только доступ к БД и запись.

import { and, eq, inArray, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { db } from '@/lib/db/client';
import { stockItemLinks, stockItems } from '@/lib/db/schema/stock';
import { analyticsAccountIds } from '@/lib/marketplaces/ozon/analytics-scope';
import { marketplaceAccounts } from '@/lib/db/schema/marketplaces';
import { stockAccountRef, stockLinkMatches, type StockLinkRefs } from '@/lib/marketplaces/stock-link';
import { isTransferOnly, type MarketplaceKind } from '@/lib/marketplaces/types';
import { unitProducts } from '@/lib/db/schema/unit-economics';
import {
  extractPackQty,
  suggestLinks,
  type MatchCandidate,
  type MatchItem,
  type MatchRow,
} from './links';
import type { StockCtx, StockDb } from './queries';
import { StockError } from './errors';
import { loadCostCatalog, itemPrice } from './cost-catalog';
import { readOzonBalances } from './external-balances';
import { guardShop } from './ozon-evidence';
import { lockSyncAccount } from '@/lib/marketplaces/ozon/sync/job-scope';
import { lockStockLedger } from './ledger-lock';
import { applyCostWriteback } from './writeback';
import { moscowDateString } from '@/lib/marketplaces/ozon/sync/perf-period';

// ---------------------------------------------------------------------------
// Шаг 1 — номенклатура из Ozon
// ---------------------------------------------------------------------------

export interface OzonImportCandidate {
  shop: string;
  revision: string;
  unavailable: string | null;
  unitProductId: string;
  /** Артикул продавца (offer_id) — станет sku нашего товара. */
  article: string | null;
  /** Числовой sku Ozon — второй ключ сшивки. */
  sku: string | null;
  name: string;
  barcode: string | null;
  accountId: string | null;
  /** Себестоимость, которая уже стоит в карточке (ручная) — подсказка для opening. */
  costKopecks: number;
  /** Остаток на складах Ozon по данным синка (для стартового документа). */
  stockMarketplace: number;
  stockOwn: number;
  /** Сшивка уже есть — импорт такую позицию пропустит. */
  linkedItemId: string | null;
  linkedItemSku: string | null;
  /** Наш товар с таким же sku уже существует — будет только сшивка, без создания. */
  existingItemId: string | null;
  /** Сколько базовых единиц в карточке: «3 банки» → 3 (§2.3). */
  suggestedQtyPerUnit: number;
}

/**
 * Что даст кнопка «Импортировать номенклатуру из Ozon». Ничего не пишет —
 * это превью для диалога подтверждения (§8 шаг 1: 1 клик, 5 секунд, но клик
 * осознанный).
 */
export async function previewOzonImport(
  ctx: StockCtx,
  client: StockDb = db, selected?: string[],
): Promise<{
  truncated: boolean;
  candidates: OzonImportCandidate[];
  totals: { total: number; willCreate: number; willLinkOnly: number; alreadyLinked: number };
}> {
  const rows = await client.execute<{
    id: string;
    article: string | null;
    sku: string | null;
    name: string;
    barcode: string | null;
    account_id: string | null;
    shop: string;
    active: boolean | null;
    cost_kopecks: number | string;
    stock_marketplace: number | string;
    stock_own: number | string;
    linked_item_id: string | null;
    linked_item_sku: string | null;
    existing_item_id: string | null;
  }>(sql`
    SELECT
      up.id, a.name AS shop, ei.is_active AS active,
      up.article,
      up.sku,
      up.name,
      up.barcode,
      up.marketplace_account_id::text AS account_id,
      up.cost_kopecks,
      up.stock_marketplace,
      up.stock_own,
      l.item_id::text  AS linked_item_id,
      li.sku           AS linked_item_sku,
      ei.id::text      AS existing_item_id
    FROM unit_products up
    JOIN marketplace_accounts a ON a.tenant_id=up.tenant_id AND a.id=up.marketplace_account_id
    LEFT JOIN LATERAL (
      SELECT sl.item_id FROM stock_item_links sl
      WHERE sl.tenant_id=up.tenant_id AND sl.channel='ozon' AND sl.account_id=up.marketplace_account_id
        AND sl.scope_key=up.marketplace_account_id::text
        AND (sl.unit_product_id=up.id OR sl.external_id=COALESCE(NULLIF(up.article,''),up.sku))
      ORDER BY sl.id LIMIT 1
    ) l ON TRUE
    LEFT JOIN stock_items li
      ON li.id = l.item_id AND li.tenant_id = ${ctx.tenantId}
    LEFT JOIN stock_items ei
      ON ei.tenant_id = ${ctx.tenantId}
     AND ei.sku = COALESCE(NULLIF(up.article, ''), NULLIF(up.sku, ''))
    WHERE up.tenant_id = ${ctx.tenantId}
      AND up.marketplace = 'ozon' AND up.marketplace_account_id IN (${analyticsAccountIds(ctx.tenantId, null)})
      ${selected ? sql`AND up.id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(selected)}::jsonb))` : sql``}
    ORDER BY (l.item_id IS NULL) DESC, up.name, up.id
    LIMIT 2001
    ${selected ? sql`FOR UPDATE OF up` : sql``}
  `);

  const truncated = rows.length > 2000;
  const candidates = Array.from(rows).slice(0, 2000).map<OzonImportCandidate>((r) => {
    const offer = r.article || r.sku || '';
    const unavailable = !offer || offer !== offer.trim() || offer.length > 80 ? 'Выберите складской товар в сопоставлении'
      : r.active === false ? 'Артикул в архиве' : null;
    return {
      unavailable, shop: r.shop,
      revision: createHash('sha256').update(JSON.stringify([
        r.id, r.account_id, r.article, r.sku, r.name, r.barcode, r.linked_item_id, r.existing_item_id, r.active,
      ])).digest('hex'),
      unitProductId: r.id,
      article: r.article,
      sku: r.sku,
      name: r.name,
      barcode: r.barcode,
      accountId: r.account_id,
      costKopecks: Number(r.cost_kopecks) || 0,
      stockMarketplace: Number(r.stock_marketplace) || 0,
      stockOwn: Number(r.stock_own) || 0,
      linkedItemId: r.linked_item_id,
      linkedItemSku: r.linked_item_sku,
      existingItemId: r.existing_item_id,
      suggestedQtyPerUnit: extractPackQty(r.name),
    };
  });
  return {
    truncated, candidates,
    totals: {
      total: candidates.length,
      alreadyLinked: candidates.filter((c) => c.linkedItemId).length,
      willLinkOnly: candidates.filter((c) => !c.linkedItemId && !c.unavailable && c.existingItemId).length,
      willCreate: candidates.filter((c) => !c.linkedItemId && !c.unavailable && !c.existingItemId).length,
    },
  };
}

export interface OzonImportResult {
  itemsCreated: number;
  linksCreated: number;
  skipped: number;
  /** Позиции, которые нельзя импортировать (нет ни article, ни sku). */
  problems: Array<{ unitProductId: string; name: string; reason: string }>;
}

/**
 * Создаёт номенклатуру и сшивку по ЯВНО выбранным карточкам Ozon (§8 шаг 1).
 * Одна транзакция: полуимпорт (товары есть, сшивки нет) означал бы, что остатки
 * Ozon повиснут в группе «Не сопоставлено», а пользователь будет уверен, что
 * всё связано.
 *
 * qty_per_unit по умолчанию 1 и берётся из явного поля вызова: автоподстановка
 * «3 банки» здесь запрещена (§10 риск 6) — её предлагает экран сопоставления,
 * где человек это подтверждает.
 */
export async function runOzonImport(
  ctx: StockCtx,
  args: {
    /** Явный список карточек. Пустой список = ничего не делаем (не «всё»). */
    unitProductIds: string[];
    /** qty_per_unit, подтверждённый человеком: unitProductId → множитель. */
    qtyPerUnit: Record<string, number>;
    revisions: Record<string, string>;
  },
): Promise<OzonImportResult> {
  const ids = Array.from(new Set(args.unitProductIds)).filter(Boolean);
  if (ids.length === 0) {
    return { itemsCreated: 0, linksCreated: 0, skipped: 0, problems: [] };
  }

  return db.transaction(async (tx) => {
    await lockStockLedger(ctx, tx);
    if (ids.length > 2000 || ids.length !== args.unitProductIds.length) throw new StockError('bad_request', 'Проверьте список карточек Ozon.');
    const { candidates: products } = await previewOzonImport(ctx, tx, ids);
    if (products.length !== ids.length) throw new StockError('bad_request', 'Проверьте выбранные карточки и подключение магазинов Ozon.');
    for (const p of products) {
      if (p.linkedItemId || p.unavailable || args.revisions[p.unitProductId] !== p.revision) {
        throw new StockError('wrong_status', 'Карточка или привязка изменилась. Откройте список заново.');
      }
      const qty = args.qtyPerUnit[p.unitProductId];
      if (!Number.isSafeInteger(qty) || qty < 1 || qty > 999) throw new StockError('bad_request', 'Укажите от 1 до 999 единиц на продажу.');
    }
    const problems: OzonImportResult['problems'] = [];
    let itemsCreated = 0;
    let linksCreated = 0;
    const skipped = 0;

    // Resolve an exact seller article once, including cards from different shops.
    const itemIdBySku = new Map<string, string>();
    for (const p of products) {
      const sku = p.article || p.sku!;
      let itemId = p.existingItemId || itemIdBySku.get(sku);
      if (!itemId) {
        const [created] = await tx
          .insert(stockItems)
          .values({
            tenantId: ctx.tenantId,
            userId: ctx.userId,
            sku,
            name: p.name.slice(0, 500),
            barcode: p.barcode?.slice(0, 200) ?? null,
          })
          .returning({ id: stockItems.id });
        itemId = created.id;
        itemIdBySku.set(sku, itemId);
        itemsCreated += 1;
      }

      const qtyPerUnit = args.qtyPerUnit[p.unitProductId];
      const inserted = await tx
        .insert(stockItemLinks)
        .values({
          tenantId: ctx.tenantId,
          itemId,
          channel: 'ozon',
          // scope_key NOT NULL сознательно (§2.3): nullable-колонка в уникальном
          // индексе Postgres пропускает дубли.
          scopeKey: p.accountId ?? '-',
          externalId: sku,
          externalSku: p.sku?.slice(0, 200) ?? null,
          qtyPerUnit,
          unitProductId: p.unitProductId,
          accountId: p.accountId,
          matchSource: 'sku',
          matchConfidence: 100,
        })
        .onConflictDoNothing({
          target: [
            stockItemLinks.tenantId,
            stockItemLinks.channel,
            stockItemLinks.scopeKey,
            stockItemLinks.externalId,
          ],
        })
        .returning({ id: stockItemLinks.id });
      if (!inserted.length) throw new StockError('wrong_status', 'Этот артикул уже привязан. Проверьте выбор карточек.');
      linksCreated += 1;
    }

    if (linksCreated) await applyCostWriteback(ctx, tx);
    return { itemsCreated, linksCreated, skipped, problems };
  });
}

// ---------------------------------------------------------------------------
// Шаг 3 — экран сопоставления
// ---------------------------------------------------------------------------

export interface MatchingScreenRow {
  revision: string;
  /** Позиция канала. */
  externalId: string;
  externalSku: string | null;
  name: string | null;
  barcode: string | null;
  accountId: string;
  shop: string;
  unitProductId: string | null;
  linkedQty: number;
  needsRepair: boolean;
  /** Остаток по данным канала (подсказка «это живой товар, не архив»). */
  fbo: number | null;
  fbs: number | null;
  /** Уже сшито — строка показывается только при includeLinked. */
  linkedItemId: string | null;
  /** Однозначный автоподбор; null — решает человек (§8 шаг 3). */
  suggestion: (MatchCandidate & { ambiguous: boolean }) | null;
  /** Все правдоподобные кандидаты для выпадающего списка. */
  candidates: MatchCandidate[];
}

async function channelOffers(
  ctx: StockCtx, client: StockDb, limit: number, includeLinked: boolean,
  selected?: Array<{ store: string; offer: string }>,
) {
  const accounts = analyticsAccountIds(ctx.tenantId, null);
  return client.execute<{
    link_id: string | null; stamp: string | null;
    external_id: string; external_sku: string | null; name: string | null; barcode: string | null;
    account_id: string; unit_id: string | null; shop: string; fbo: string | null; fbs: string | null; linked_item_id: string | null; linked_qty: number; repair: boolean;
  }>(sql`
    WITH cards AS (
      SELECT up.marketplace_account_id AS account_id,coalesce(nullif(up.article,''),up.sku) AS offer,
        up.sku,up.id,up.name,up.barcode
      FROM unit_products up WHERE up.tenant_id=${ctx.tenantId}
        AND up.marketplace='ozon' AND up.marketplace_account_id IN (${accounts})
    ), skus AS (
      SELECT account_id,sku,CASE WHEN count(*)=1 THEN min(offer) END offer FROM cards GROUP BY 1,2
    ), positions AS (
      SELECT ws.account_id, coalesce(nullif(ws.offer_id,''),s.offer,ws.sku) AS offer,ws.sku,
        SUM(ws.free_to_sell_amount::bigint + ws.reserved_amount) FILTER (WHERE ws.source='FBO') AS fbo,
        SUM(ws.free_to_sell_amount::bigint + ws.reserved_amount) FILTER (WHERE ws.source='FBS') AS fbs
      FROM ozon_warehouse_stocks ws LEFT JOIN skus s ON s.account_id=ws.account_id AND s.sku=ws.sku
      WHERE ws.tenant_id=${ctx.tenantId} AND ws.account_id IN (${accounts})
        AND (nullif(ws.offer_id,'') IS NOT NULL OR s.sku IS NULL OR s.offer IS NOT NULL)
      GROUP BY 1,2,3
    ), channel AS (
      SELECT coalesce(c.account_id,p.account_id) AS account_id,coalesce(c.offer,p.offer) AS offer,
        coalesce(c.sku,p.sku) AS sku,c.id,c.name,c.barcode,sum(p.fbo) fbo,sum(p.fbs) fbs
      FROM positions p FULL JOIN cards c ON c.account_id=p.account_id AND c.offer=p.offer
      GROUP BY 1,2,3,4,5,6
    )
    SELECT l.id AS link_id,l.updated_at::text AS stamp,c.offer external_id,c.sku external_sku,c.name,c.barcode,c.account_id,c.id unit_id,
      a.name shop,c.fbo,c.fbs,l.item_id linked_item_id,coalesce(l.qty_per_unit,1) linked_qty,
      l.id IS NOT NULL AND (l.external_sku IS DISTINCT FROM c.sku OR l.unit_product_id IS DISTINCT FROM c.id OR NOT EXISTS (
        SELECT 1 FROM stock_items i WHERE i.tenant_id=l.tenant_id AND i.id=l.item_id AND i.is_active
      )) AS repair
    FROM channel c
    JOIN marketplace_accounts a ON a.tenant_id=${ctx.tenantId} AND a.id=c.account_id
    LEFT JOIN stock_item_links l ON l.tenant_id=a.tenant_id AND l.account_id=a.id AND l.scope_key=a.id::text
      AND l.channel='ozon' AND l.external_id=c.offer
    WHERE c.offer IS NOT NULL AND c.offer<>'' AND c.offer IS NOT DISTINCT FROM trim(c.offer)
      ${includeLinked ? sql`` : sql`AND (l.id IS NULL OR l.external_sku IS DISTINCT FROM c.sku)`}
      ${selected ? sql`AND (c.account_id,c.offer) IN (SELECT store,offer FROM
        jsonb_to_recordset(${JSON.stringify(selected)}::jsonb) k(store uuid,offer text))` : sql``}
    ORDER BY (l.id IS NULL) DESC,repair DESC,c.fbo DESC NULLS LAST,c.offer,c.account_id,c.sku LIMIT ${limit + 1}
  `);

}

function offerRevision(row: Awaited<ReturnType<typeof channelOffers>>[number]) {
  return createHash('sha256').update(JSON.stringify([
    row.account_id, row.external_id, row.external_sku, row.unit_id, row.link_id,
    row.linked_item_id, row.linked_qty, row.stamp, row.repair,
  ])).digest('hex');
}

/**
 * Данные экрана сопоставления: строки канала × кандидаты нашей номенклатуры.
 * Источник строк — ozon_warehouse_stocks (то, что реально лежит на складах) плюс
 * карточки unit_products без сшивки: вместе они закрывают и «товар есть в
 * каталоге, но не на складе», и «лежит на складе, но карточки у нас нет».
 */
export async function getMatchingScreen(
  ctx: StockCtx,
  opts: { includeLinked?: boolean; limit?: number } = {},
  client: StockDb = db,
): Promise<{ rows: MatchingScreenRow[]; items: MatchItem[]; truncated: boolean }> {
  const limit = Math.min(1000, Math.max(1, Number.isInteger(opts.limit) ? opts.limit! : 300));

  const itemRows = await client
    .select({
      id: stockItems.id,
      sku: stockItems.sku,
      name: stockItems.name,
      barcode: stockItems.barcode,
      brand: stockItems.brand,
    })
    .from(stockItems)
    .where(and(eq(stockItems.tenantId, ctx.tenantId), eq(stockItems.isActive, true)))
    .limit(2000);
  const items: MatchItem[] = itemRows;

  const source = await channelOffers(ctx, client, limit, opts.includeLinked ?? false);
  const truncated = source.length > limit;
  if (truncated) source.pop();
  const matchRows: MatchRow[] = source.map((r) => ({
    externalId: r.external_id,
    externalSku: r.external_sku,
    name: r.name,
    barcode: r.barcode,
    sku: r.external_id,
  }));
  const suggestions = suggestLinks(matchRows, items);

  const rows: MatchingScreenRow[] = source.map((r, i) => ({
    revision: offerRevision(r),
    externalId: r.external_id,
    externalSku: r.external_sku,
    name: r.name,
    barcode: r.barcode,
    accountId: r.account_id,
    shop: r.shop, unitProductId: r.unit_id, linkedQty: r.linked_qty, needsRepair: r.repair,
    fbo: r.fbo == null ? null : Number(r.fbo), fbs: r.fbs == null ? null : Number(r.fbs),
    linkedItemId: r.linked_item_id,
    suggestion: r.linked_item_id ? null : suggestions[i].suggestion,
    candidates: suggestions[i].candidates,
  }));

  return { rows, items, truncated };
}

export interface SaveLinkInput extends StockLinkRefs {
  revision?: string;
  itemId: string;
  externalId: string;
  externalSku?: string | null;
  /** Подтверждённый человеком множитель «3 банки» → 3. */
  qtyPerUnit?: number;
  matchSource?: 'manual' | 'barcode' | 'name' | 'sku';
  matchConfidence?: number;
}

/** Транзакционный клиент внутри db.transaction — тип берём у самого Drizzle. */
type StockTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Все id из тела запроса, которые попадут в чужие FK-колонки, обязаны
 * принадлежать тенанту сессии. `itemId` проверяется отдельно (он обязателен),
 * здесь — `unit_product_id` и `account_id`: сами по себе они не дают чтения
 * чужих данных (writeback фильтрует unit_products по tenant_id), но записать
 * в свою строку ссылку на чужую карточку без этой проверки можно, а канон
 * security.mdc/TENANT_SCOPING.md требует не принимать id из body на веру.
 */
async function assertLinkRefsBelongToTenant(
  tx: StockTx,
  ctx: StockCtx,
  links: ReadonlyArray<Omit<SaveLinkInput, 'itemId'>>,
): Promise<void> {
  const products = new Map<string, { marketplace: MarketplaceKind; accountId: string | null }>();
  const accounts = new Map<string, MarketplaceKind>();
  const productIds = Array.from(
    new Set(links.map((l) => l.unitProductId).filter((v): v is string => Boolean(v))),
  );
  if (productIds.length > 0) {
    const known = await tx
      .select({
        id: unitProducts.id,
        marketplace: unitProducts.marketplace,
        accountId: unitProducts.marketplaceAccountId,
      })
      .from(unitProducts)
      .where(
        and(eq(unitProducts.tenantId, ctx.tenantId), inArray(unitProducts.id, productIds)),
      ).orderBy(unitProducts.id).for('share');
    if (known.length !== productIds.length) {
      throw new StockError(
        'bad_request',
        'В сшивке указана карточка товара из другого аккаунта',
      );
    }
    for (const product of known) products.set(product.id, product);
  }

  const accountIds = Array.from(
    new Set(links.map(stockAccountRef).filter((v): v is string => Boolean(v))),
  );
  if (accountIds.length > 0) {
    const known = await tx
      .select({
        id: marketplaceAccounts.id,
        marketplace: marketplaceAccounts.marketplace,
        syncSettings: marketplaceAccounts.syncSettings,
        status: marketplaceAccounts.status,
      })
      .from(marketplaceAccounts)
      .where(
        and(
          eq(marketplaceAccounts.tenantId, ctx.tenantId),
          inArray(marketplaceAccounts.id, accountIds),
        ),
      );
    if (known.length !== accountIds.length) {
      throw new StockError('bad_request', 'В сшивке указан магазин из другого аккаунта');
    }
    for (const store of known) {
      if (!isTransferOnly(store.syncSettings) && (store.marketplace !== 'ozon' || store.status === 'active')) {
        accounts.set(store.id, store.marketplace);
      }
    }
  }
  if (!links.every((link) => stockLinkMatches(link, accounts, products))) {
    throw new StockError(
      'bad_request',
      'Проверьте площадку, магазин и карточку товара. Магазин только для переноса привязать к складу нельзя.',
    );
  }
  const ozon = links.filter((l) => (l.channel ?? 'ozon') === 'ozon');
  if (!ozon.length) return;
  if (ozon.some((l) => !l.revision || !l.accountId || l.externalId !== l.externalId.trim())) {
    throw new StockError('bad_request', 'Обновите список карточек и проверьте магазин Ozon.');
  }
  const selection = ozon.map((l) => ({ store: l.accountId!, offer: l.externalId }));
  const rows = await channelOffers(ctx, tx, ozon.length, true, selection);
  const key = (account: string, offer: string) => JSON.stringify([account, offer]);
  const current = new Map(rows.map((row) => [key(row.account_id, row.external_id), row]));
  if (rows.length !== ozon.length || current.size !== ozon.length || ozon.some((l) => {
    const row = current.get(key(l.accountId!, l.externalId));
    return !row || offerRevision(row) !== l.revision || row.unit_id !== (l.unitProductId ?? null) ||
      row.external_sku !== (l.externalSku ?? null);
  })) throw new StockError('wrong_status', 'Карточка или привязка изменилась. Обновите список и повторите выбор.');
  if (rows.some((row) => row.linked_item_id && !row.repair)) {
    throw new StockError('wrong_status', 'Для уже привязанного товара измените состав с нужной даты в разделе «Себестоимость и комплекты».');
  }
}

async function lockLinkShops(ctx: StockCtx, tx: StockTx, links: ReadonlyArray<StockLinkRefs>) {
  const stores = new Set(links.filter((l) => (l.channel ?? 'ozon') === 'ozon').map(stockAccountRef));
  const sorted = [...stores].sort();
  if (stores.size > 1) for (const accountId of sorted) {
    if (accountId) await lockSyncAccount(tx, { ...ctx, accountId });
  }
  for (const accountId of sorted) {
    if (accountId) await guardShop({ ...ctx, accountId }, tx, true);
  }
  if (!stores.size || stores.has(null)) await lockStockLedger(ctx, tx);
}

/**
 * Сохраняет подтверждённые сшивки. Идемпотентно по уникальному ключу
 * (tenant, channel, scope_key, external_id): повторное подтверждение той же
 * строки обновляет товар и qty_per_unit, а не плодит дубль.
 */
export async function saveLinks(
  ctx: StockCtx,
  links: SaveLinkInput[],
): Promise<{ saved: number }> {
  if (!Array.isArray(links) || links.length === 0) return { saved: 0 };

  return db.transaction(async (tx) => {
    await lockLinkShops(ctx, tx, links);
    const itemIds = Array.from(new Set(links.map((l) => l.itemId)));
    const known = await tx
      .select({ id: stockItems.id })
      .from(stockItems)
      .where(and(eq(stockItems.tenantId, ctx.tenantId), eq(stockItems.isActive, true), inArray(stockItems.id, itemIds)));
    if (known.length !== itemIds.length) {
      throw new StockError('bad_request', 'В сшивке указан товар из другого аккаунта');
    }
    await assertLinkRefsBelongToTenant(tx, ctx, links);

    let saved = 0;
    const offers = new Set<string>();
    for (const link of links) {
      const externalId = link.externalId?.trim();
      const key = JSON.stringify([link.channel ?? 'ozon', link.scopeKey || link.accountId || '-', externalId]);
      if (!externalId || offers.has(key)) throw new StockError('bad_request', 'Проверьте артикулы. В одном магазине они не должны повторяться.');
      offers.add(key);
      const qtyPerUnit = Math.max(1, Math.trunc(link.qtyPerUnit ?? 1));
      if ((link.channel ?? 'ozon') === 'ozon') {
        await assertEditableLink(ctx, tx, { scope: link.scopeKey?.trim() || link.accountId || '-', offer: externalId });
      }
      await tx
        .insert(stockItemLinks)
        .values({
          tenantId: ctx.tenantId,
          itemId: link.itemId,
          channel: link.channel ?? 'ozon',
          scopeKey: link.scopeKey?.trim() || link.accountId || '-',
          externalId: externalId.slice(0, 200),
          externalSku: link.externalSku?.slice(0, 200) ?? null,
          qtyPerUnit,
          unitProductId: link.unitProductId ?? null,
          accountId: link.accountId ?? null,
          matchSource: link.matchSource ?? 'manual',
          matchConfidence: Math.min(100, Math.max(0, link.matchConfidence ?? 100)),
        })
        .onConflictDoUpdate({
          target: [
            stockItemLinks.tenantId,
            stockItemLinks.channel,
            stockItemLinks.scopeKey,
            stockItemLinks.externalId,
          ],
          // COALESCE-семантика (drizzle.mdc → «onConflictDoUpdate — conditional
          // updates»): поля, которых во входе НЕТ, не перечисляются в set и
          // потому сохраняют прежнее значение. Безусловное `?? null` затирало
          // привязку к карточке товара и магазину при любой повторной сшивке
          // (экран сопоставления шлёт их не всегда) — а `unit_product_id` это
          // единственная нить, по которой себестоимость доезжает до аналитики.
          set: {
            itemId: link.itemId,
            qtyPerUnit,
            ...(link.externalSku != null
              ? { externalSku: link.externalSku.slice(0, 200) }
              : {}),
            ...(link.unitProductId != null
              ? { unitProductId: link.unitProductId }
              : {}),
            ...(link.accountId != null ? { accountId: link.accountId } : {}),
            matchSource: link.matchSource ?? 'manual',
            matchConfidence: Math.min(100, Math.max(0, link.matchConfidence ?? 100)),
            updatedAt: new Date(),
          },
        });
      saved += 1;
    }
    await applyCostWriteback(ctx, tx);
    return { saved };
  });
}

async function assertEditableLink(ctx: StockCtx, tx: StockDb, key: { id: string } | { scope: string; offer: string }) {
  const target = 'id' in key ? sql`l.id=${key.id}::uuid` : sql`l.channel='ozon' AND l.scope_key=${key.scope} AND l.external_id=${key.offer}`;
  const rows = await tx.execute(sql`SELECT 1 FROM stock_item_links l WHERE l.tenant_id=${ctx.tenantId} AND ${target}
    AND (l.match_source='primary' OR EXISTS (SELECT 1 FROM stock_recipes r WHERE r.tenant_id=l.tenant_id AND r.link_id=l.id)
      OR EXISTS (SELECT 1 FROM stock_ozon_postings p WHERE p.tenant_id=l.tenant_id AND p.account_id=l.account_id AND p.sku=l.external_sku)
      OR (l.channel='ozon' AND l.external_sku IS NOT NULL AND EXISTS (
        SELECT 1 FROM ozon_accruals a WHERE a.tenant_id=l.tenant_id AND a.account_id=l.account_id
          AND a.accrued_category='POSTING' AND a.line_kind='total' AND (a.sku=l.external_sku OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.raw#>'{posting,products}')='array'
              THEN a.raw#>'{posting,products}' ELSE '[]'::jsonb END) part WHERE part->>'sku'=l.external_sku
          )))))
    LIMIT 1`);
  if (rows.length) throw new StockError('wrong_status', 'У привязки есть история. Измените состав с нужной даты в разделе «Себестоимость и комплекты».');
}

export async function deleteLink(ctx: StockCtx, linkId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lockStockLedger(ctx, tx);
    await assertEditableLink(ctx, tx, { id: linkId });
    await tx.delete(stockItemLinks).where(and(eq(stockItemLinks.tenantId, ctx.tenantId), eq(stockItemLinks.id, linkId)));
    await applyCostWriteback(ctx, tx);
  });
}

export async function createItemFromOffer(
  ctx: StockCtx,
  args: {
    sku: string;
    name: string;
    barcode?: string | null;
    brand?: string | null;
    category?: string | null;
    minQty?: number;
    /** Сразу сшить с позицией канала. */
    link?: Omit<SaveLinkInput, 'itemId'>;
  },
): Promise<{ itemId: string }> {
  const sku = args.sku?.trim();
  if (!sku) throw new StockError('bad_request', 'Не задан внутренний артикул товара');

  return db.transaction(async (tx) => {
    await lockLinkShops(ctx, tx, args.link ? [args.link] : []);
    if (args.link) await assertLinkRefsBelongToTenant(tx, ctx, [args.link]);

    const [existing] = await tx
      .select({ id: stockItems.id })
      .from(stockItems)
      .where(and(eq(stockItems.tenantId, ctx.tenantId), eq(stockItems.sku, sku)))
      .limit(1);

    if (existing && args.link) throw new StockError('wrong_status', 'Артикул уже есть на складе. Выберите этот товар вручную или создайте другой артикул.');
    let itemId = existing?.id;
    if (!itemId) {
      const [created] = await tx
        .insert(stockItems)
        .values({
          tenantId: ctx.tenantId,
          userId: ctx.userId,
          sku: sku.slice(0, 80),
          name: (args.name ?? '').slice(0, 500),
          barcode: args.barcode?.slice(0, 200) ?? null,
          brand: args.brand?.slice(0, 120) ?? null,
          category: args.category?.slice(0, 160) ?? null,
          minQty: Math.max(0, Math.trunc(args.minQty ?? 0)),
        })
        .returning({ id: stockItems.id });
      itemId = created.id;
    }

    if (args.link?.externalId) {
      const qtyPerUnit = Math.max(1, Math.trunc(args.link.qtyPerUnit ?? 1));
      const inserted = await tx
        .insert(stockItemLinks)
        .values({
          tenantId: ctx.tenantId,
          itemId,
          channel: args.link.channel ?? 'ozon',
          scopeKey: args.link.scopeKey?.trim() || args.link.accountId || '-',
          externalId: args.link.externalId.slice(0, 200),
          externalSku: args.link.externalSku?.slice(0, 200) ?? null,
          qtyPerUnit,
          unitProductId: args.link.unitProductId ?? null,
          accountId: args.link.accountId ?? null,
          matchSource: args.link.matchSource ?? 'manual',
          matchConfidence: Math.min(100, Math.max(0, args.link.matchConfidence ?? 100)),
        })
        .onConflictDoNothing({
          target: [
            stockItemLinks.tenantId,
            stockItemLinks.channel,
            stockItemLinks.scopeKey,
            stockItemLinks.externalId,
          ],
        }).returning({ id: stockItemLinks.id });
      if (!inserted.length) throw new StockError('wrong_status', 'Привязка уже существует. Обновите список товаров.');
      await applyCostWriteback(ctx, tx, [itemId]);
    }
    return { itemId };
  });
}

// ---------------------------------------------------------------------------
// Шаг 4 — стартовый документ `opening`
// ---------------------------------------------------------------------------

export interface OpeningTemplateRow {
  itemId: string;
  sku: string;
  name: string;
  brand: string | null;
  /** Что уже лежит на своём складе по журналу (обычно 0 — журнал только начался). */
  ledgerQty: number;
  /** Факт по данным Ozon — справочно, в ledger-остаток НЕ попадает (§3). */
  ozonQty: number;
  start: string | null;
  unit: string;
  suggestedCostKopecks: number | null;
  suggestedUnitPriceKopecks: number;
  /** Цена неизвестна — строку придётся пометить «оценочно» (§8 шаг 4). */
  priceUnknown: boolean;
}

/**
 * Шаблон стартового документа: список товаров с подсказками цен и фактическими
 * остатками Ozon. Количества по СВОЕМУ складу пользователь вводит руками —
 * их не знает никто, кроме него (в этом и был смысл бумаги).
 *
 * Строки с qty=0 сохранять не нужно (§8 шаг 4) — это делает вызывающий UI.
 */
export async function getOpeningTemplate(
  ctx: StockCtx,
  client: StockDb = db,
): Promise<{ rows: OpeningTemplateRow[] }> {
  const catalog = await loadCostCatalog(ctx.tenantId, client);
  const snapshot = await readOzonBalances(ctx.tenantId, client, catalog);
  const fbo = new Map(snapshot.balances.filter((r) => r.source === 'FBO').map((r) => [r.itemId, r.qty]));
  const today = moscowDateString(new Date());
  return { rows: [...catalog.items.values()].filter((i) => i.active).map((item) => {
    const price = itemPrice(item, today);
    const suggested = price?.estimated ? null : price?.kopecks ?? null;
    return {
      itemId: item.id, sku: item.sku, name: item.name, brand: item.brand, unit: item.unit,
      ledgerQty: item.own, ozonQty: fbo.get(item.id) ?? 0, start: item.start,
      suggestedCostKopecks: suggested, suggestedUnitPriceKopecks: suggested ?? 0,
      priceUnknown: suggested === null,
    };
  }) };
}
