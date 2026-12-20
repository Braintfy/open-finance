// PURPOSE: Smoke-тесты для Ozon-аналитики — pure functions (filters, sort,
// resolvePeriod). Не покрывает SQL-агрегацию (это интеграционный тест).
// Запуск: pnpm tsx scripts/test-ozon-analytics.ts

import {
  applyAnalyticsFilter,
  ANALYTICS_FILTERS,
  countFilterMatches,
} from '../src/components/unit-economics/ozon-analytics-filters';
import {
  OzonAnalyticsBlockConfigSchema,
  resolvePeriod,
  DEFAULT_VISIBLE_COLUMNS,
  type OzonAnalyticsRow,
} from '../src/lib/blocks/catalog/unit-ozon-analytics-types';
import {
  detectHeaderIndex,
  parseCsv,
  isSkuStatsHeader,
  isCpoDailyHeader,
  parseSkuStatsRow,
  parseCpoDailyRow,
  normalizeDate,
} from '../src/lib/marketplaces/ozon/performance/endpoints';
import {
  COLUMN_DEFS,
  sortRows,
  type TableColumnKey,
} from '../src/components/unit-economics/ozon-analytics-table';

let passed = 0;
let failed = 0;

function expect(cond: boolean, name: string, hint?: string) {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${hint ? ' — ' + hint : ''}`);
  }
}

function row(over: Partial<OzonAnalyticsRow>): OzonAnalyticsRow {
  return {
    sellerPriceRub: over.sellerPriceRub ?? 0, soldUnits: over.soldUnits ?? 0, refundsRub: over.refundsRub ?? 0,
    productId: over.productId ?? 'p_' + Math.random().toString(36).slice(2, 8),
    article: over.article ?? 'SKU',
    sku: over.sku ?? null,
    name: over.name ?? 'Товар',
    primaryImage: over.primaryImage ?? null,
    stockMarketplace: over.stockMarketplace ?? 0,
    stockOwn: over.stockOwn ?? 0,
    priceRub: over.priceRub ?? 0,
    costRub: over.costRub ?? 0,
    delivered: over.delivered ?? 0,
    deliveredFbo: over.deliveredFbo ?? 0,
    deliveredFbs: over.deliveredFbs ?? 0,
    cancelled: over.cancelled ?? 0,
    returned: over.returned ?? 0,
    qtyDelivered: over.qtyDelivered ?? 0,
    revenueRub: over.revenueRub ?? 0,
    adsRub: over.adsRub ?? 0,
    adsCpcRub: over.adsCpcRub ?? 0,
    adsCpoAllocRub: over.adsCpoAllocRub ?? 0,
    adsHasCpo: over.adsHasCpo ?? false,
    drrPct: over.drrPct ?? null,
    buyoutPct: over.buyoutPct ?? null,
    daysOfStock: over.daysOfStock ?? null,
    daysOfStockOzon: over.daysOfStockOzon ?? null,
    daysOfStockFallback30d: over.daysOfStockFallback30d ?? null,
    views: over.views ?? 0,
    clicks: over.clicks ?? 0,
    cartAdds: over.cartAdds ?? 0,
  };
}

console.log('\n# applyAnalyticsFilter');

const rows: OzonAnalyticsRow[] = [
  row({ article: 'A', revenueRub: 1000, adsRub: 50, drrPct: 5, stockMarketplace: 100, stockOwn: 0, delivered: 20, daysOfStock: 50 }),
  row({ article: 'B', revenueRub: 2000, adsRub: 600, drrPct: 30, stockMarketplace: 5, stockOwn: 0, delivered: 5, daysOfStock: 5 }),
  row({ article: 'C', revenueRub: 0, adsRub: 0, drrPct: null, stockMarketplace: 0, stockOwn: 0, delivered: 0, daysOfStock: null }),
  row({ article: 'D', revenueRub: 500, adsRub: 1000, drrPct: 200, stockMarketplace: 30, stockOwn: 0, delivered: 3, daysOfStock: 15 }),
  row({ article: 'E', soldUnits: 8, revenueRub: 800, adsRub: 0, drrPct: null, stockMarketplace: 100, stockOwn: 0, delivered: 10, daysOfStock: 100 }),
];

// 1. 'all' filter
expect(applyAnalyticsFilter(rows, 'all').length === 5, 'all → 5');

// 2. 'with-ads' — rows with adsRub > 0
{
  const r = applyAnalyticsFilter(rows, 'with-ads');
  expect(r.length === 3, 'with-ads → 3 (A,B,D)');
  expect(r.every((x) => x.adsRub > 0), 'все with-ads имеют ads');
}

// 3. 'high-drr' — drr > 20%
{
  const r = applyAnalyticsFilter(rows, 'high-drr');
  expect(r.length === 2, 'high-drr → 2 (B,D)');
  expect(r.every((x) => (x.drrPct ?? 0) > 20), 'все high-drr имеют drr>20');
}

// 4. 'no-ads' — без рекламы но с продажами
{
  const r = applyAnalyticsFilter(rows, 'no-ads');
  expect(r.length === 1, 'no-ads → 1 (E)');
  expect(r[0].article === 'E', 'no-ads = E');
  const ordersOnly = row({ delivered: 7, soldUnits: 0 });
  const salesOnly = row({ delivered: 0, soldUnits: 3 });
  expect(applyAnalyticsFilter([ordersOnly, salesOnly], 'no-ads')[0] === salesOnly, 'no-ads uses confirmed sales');
}

// 5. 'low-stock' — < 14 дней
{
  const r = applyAnalyticsFilter(rows, 'low-stock');
  // B (5d) — да. D (15d) — нет. A (50d) — нет. C (no stock) — нет (stock=0).
  expect(r.length === 1, 'low-stock → 1 (B)');
  expect(r[0].article === 'B', 'low-stock = B');
}

// 6. 'no-stock' — stock=0
{
  const r = applyAnalyticsFilter(rows, 'no-stock');
  expect(r.length === 1, 'no-stock → 1 (C)');
}

// 7. 'no-orders' — delivered=0
{
  const r = applyAnalyticsFilter(rows, 'no-orders');
  expect(r.length === 1, 'no-orders → 1 (C)');
}

// 8. 'unprofitable' — drr > 100
{
  const r = applyAnalyticsFilter(rows, 'unprofitable');
  expect(r.length === 1, 'unprofitable → 1 (D)');
  expect(r[0].article === 'D', 'unprofitable = D');
}

// 9. countFilterMatches sanity
expect(countFilterMatches(rows, 'with-ads') === 3, 'count helper sanity');
expect(countFilterMatches([], 'all') === 0, 'empty rows → 0');

// 10. ANALYTICS_FILTERS неизменяемая константа — все id уникальны
{
  const ids = new Set(ANALYTICS_FILTERS.map((f) => f.id));
  expect(ids.size === ANALYTICS_FILTERS.length, 'все filter ids уникальны');
}

console.log('\n# OzonAnalyticsBlockConfigSchema');

// 11. parse default
{
  const cfg = OzonAnalyticsBlockConfigSchema.parse({});
  expect(cfg.periodPreset === '30d', 'default periodPreset = 30d');
  expect(cfg.defaultFilter === 'all', 'default filter = all');
  expect(cfg.accountId === null, 'default accountId = null');
  expect(cfg.visibleColumns.length === DEFAULT_VISIBLE_COLUMNS.length, 'default visibleColumns matches');
  expect(cfg.showProductImage === false, 'default showProductImage = false');
  expect(cfg.showDrrColor === true, 'default showDrrColor = true');
  expect(cfg.showStockColor === true, 'default showStockColor = true');
}

// 12. backward compat — unknown keys в config не ломают парсинг (через passthrough или ignore)
{
  const cfg = OzonAnalyticsBlockConfigSchema.parse({ legacyField: 'x', periodPreset: '7d' });
  expect(cfg.periodPreset === '7d', 'periodPreset из payload');
}

// 12b. явные настройки appearance прокидываются.
{
  const cfg = OzonAnalyticsBlockConfigSchema.parse({
    showProductImage: true,
    showDrrColor: false,
    showStockColor: false,
  });
  expect(cfg.showProductImage === true, 'showProductImage опция работает');
  expect(cfg.showDrrColor === false, 'showDrrColor опция работает');
  expect(cfg.showStockColor === false, 'showStockColor опция работает');
}

// 12c. primaryImage на row проходит через builder.
{
  const r = row({ primaryImage: 'https://cdn.ozone.ru/some.jpg' });
  expect(r.primaryImage === 'https://cdn.ozone.ru/some.jpg', 'primaryImage сохраняется на row');
  const r2 = row({});
  expect(r2.primaryImage === null, 'primaryImage по умолчанию null');
}

// 12d. pinnedColumns по умолчанию = ['name'] (v0.18.20).
{
  const cfg = OzonAnalyticsBlockConfigSchema.parse({});
  expect(
    Array.isArray(cfg.pinnedColumns) && cfg.pinnedColumns.includes('name'),
    'pinnedColumns по умолчанию закрепляет name',
  );
  // С v0.18.21 default = true (закрывает массово пустую колонку «Дней» на 7d).
  expect(cfg.useOzonTurnover === true, 'useOzonTurnover дефолт = true (v0.18.21)');
}

// 12e. pinnedColumns кастомизируется (опция «закрепить article»).
{
  const cfg = OzonAnalyticsBlockConfigSchema.parse({
    pinnedColumns: ['name', 'article'],
    useOzonTurnover: true,
  });
  expect(
    cfg.pinnedColumns.length === 2 && cfg.pinnedColumns.includes('article'),
    'pinnedColumns поддерживает мульти-pin (name + article)',
  );
  expect(cfg.useOzonTurnover === true, 'useOzonTurnover опция работает');
}

console.log('\n# resolvePeriod');

// Конвенция границ (канон — src/lib/marketplaces/ozon/query-period.ts):
//   • период — ПОЛУОТКРЫТЫЙ интервал [fromDate, toDateExclusive) по календарю
//     Europe/Moscow; SQL везде `date >= fromDate AND date < toDateExclusive`
//     (см. unit-ozon-analytics-queries.ts);
//   • legacy-пара `{ from, to }` — те же границы как UTC-полночь MSC-дат, то
//     есть `to` ТОЖЕ эксклюзивная (первый день ПОСЛЕ периода);
//   • пользовательский `customTo` — наоборот ВКЛЮЧИТЕЛЬНЫЙ последний день
//     (в пикере это `<input type="date">`), резолвер сам делает +1 день.
// Отсюда правила для тестов ниже:
//   1. `now` замораживаем — иначе тест мигает на границе суток MSC;
//   2. сверяем MSC-строки `p.msc.*` и UTC-геттеры, НИКОГДА не локальные
//      `getDate()`/`new Date(y, m, d)`: они дают верный ответ только на машине
//      с TZ=UTC (исторически тесты 15 и 18 были написаны так и падали везде,
//      кроме UTC-бокса).
const NOW = new Date('2026-05-18T12:00:00Z'); // 15:00 MSC 18 мая 2026

// 13. preset '7d' даёт ровно 7 календарных дней MSC
{
  const p = resolvePeriod('7d', null, null, { now: NOW });
  const diffDays = (p.to.getTime() - p.from.getTime()) / (24 * 3600 * 1000);
  expect(diffDays === 7, `7d = ровно 7 дней (got ${diffDays})`);
  expect(
    p.msc.fromDate === '2026-05-12' && p.msc.toDateExclusive === '2026-05-19',
    `7d = [2026-05-12, 2026-05-19) — сегодня включён целиком (got ${p.msc.fromDate}..${p.msc.toDateExclusive})`,
  );
}

// 14. preset 'today' → 1 день
{
  const p = resolvePeriod('today', null, null, { now: NOW });
  const diffDays = (p.to.getTime() - p.from.getTime()) / (24 * 3600 * 1000);
  expect(diffDays === 1, `today gives 1 day (got ${diffDays})`);
  expect(
    p.msc.fromDate === '2026-05-18' && p.msc.toDateExclusive === '2026-05-19',
    'today = [сегодня, завтра) MSC',
  );
}

// 15. preset 'mtd' начинается с 1-го числа месяца ПО MSC.
{
  const p = resolvePeriod('mtd', null, null, { now: NOW });
  expect(p.msc.fromDate === '2026-05-01', `mtd starts at day 1 MSC (got ${p.msc.fromDate})`);
  // Legacy-граница — UTC-полночь MSC-даты, поэтому геттер обязан быть UTC-ным:
  // локальный getDate() на машине западнее UTC вернёт 30/31 предыдущего месяца.
  expect(p.from.getUTCDate() === 1, 'mtd: legacy from — UTC-полночь 1-го числа');
  // Первые часы месяца по MSC ещё вчерашние по UTC — mtd обязан быть майским.
  const pRollover = resolvePeriod('mtd', null, null, { now: new Date('2026-04-30T21:30:00Z') });
  expect(
    pRollover.msc.fromDate === '2026-05-01',
    `mtd на 00:30 MSC 1 мая = май, не апрель (got ${pRollover.msc.fromDate})`,
  );
}

// 16. preset 'custom' с заданными датами.
// `customTo` — ВКЛЮЧИТЕЛЬНЫЙ последний день периода, а возвращается
// эксклюзивная граница, поэтому `to` = customTo + 1 день. Возврат «как есть»
// (что ожидал этот тест до перехода на полуоткрытые MSC-интервалы) молча
// отрезал бы последний день КАЖДОГО произвольного периода — в деньгах это
// систематически потерянные сутки выручки/расхода.
{
  const from = new Date('2025-01-15').toISOString();
  const to = new Date('2025-02-05').toISOString();
  const p = resolvePeriod('custom', from, to);
  expect(p.from.toISOString() === from, 'custom from preserved');
  expect(
    p.msc.fromDate === '2025-01-15' && p.msc.toDateExclusive === '2025-02-06',
    `custom → [2025-01-15, 2025-02-06): 5 февраля включено (got ${p.msc.fromDate}..${p.msc.toDateExclusive})`,
  );
  expect(
    p.to.toISOString() === '2025-02-06T00:00:00.000Z',
    `custom to = customTo + 1 день (эксклюзив), got ${p.to.toISOString()}`,
  );
}

// 17. preset 'custom' без дат — фолбэк на 30d
{
  const p = resolvePeriod('custom', null, null, { now: NOW });
  const diffDays = (p.to.getTime() - p.from.getTime()) / (24 * 3600 * 1000);
  expect(diffDays >= 30 && diffDays <= 31.5, `custom без дат → ~30d (got ${diffDays})`);
}

// 18. preset 'yesterday' = [вчера, сегодня): сегодняшняя полночь MSC — это
// ЭКСКЛЮЗИВНАЯ правая граница, последний включённый день = вчера.
{
  const p = resolvePeriod('yesterday', null, null, { now: NOW });
  expect(
    p.msc.toDateExclusive === '2026-05-18',
    `yesterday.to = сегодня MSC (эксклюзив, got ${p.msc.toDateExclusive})`,
  );
  expect(p.msc.fromDate === '2026-05-17', `yesterday.from = вчера MSC (got ${p.msc.fromDate})`);
  // Legacy-пара — UTC-полночи тех же MSC-дат (не локальные полуночи!).
  expect(
    p.to.toISOString() === '2026-05-18T00:00:00.000Z' &&
      p.from.toISOString() === '2026-05-17T00:00:00.000Z',
    'yesterday: legacy границы — UTC-полночь MSC-дат',
  );
  // 22:30Z = 01:30 MSC следующего дня: «вчера» обязано ехать по MSC-календарю,
  // иначе окно отстаёт на сутки каждый вечер после 21:00 UTC.
  const pLate = resolvePeriod('yesterday', null, null, { now: new Date('2026-05-18T22:30:00Z') });
  expect(
    pLate.msc.fromDate === '2026-05-18' && pLate.msc.toDateExclusive === '2026-05-19',
    `yesterday после MSC-полуночи = [18, 19) (got ${pLate.msc.fromDate}..${pLate.msc.toDateExclusive})`,
  );
}

console.log('\n# Ozon Performance CSV parser');

// 19. normalizeDate понимает оба формата.
{
  expect(normalizeDate('2026-05-19') === '2026-05-19', 'ISO без времени');
  expect(normalizeDate('2026-05-19T10:00:00Z') === '2026-05-19', 'ISO с временем');
  expect(normalizeDate('19.05.2026') === '2026-05-19', 'RU 19.05.2026');
  expect(normalizeDate('') === null, 'empty → null');
  expect(normalizeDate('junk') === null, 'junk → null');
  expect(normalizeDate(null) === null, 'null → null');
}

// 20. parseCsv детектит реальный header, пропуская метастроки кампании.
{
  // Реальный формат Ozon Performance CSV (Перфоманс 2.0, стра 1775):
  // строка 0 — campaign name + period (метадата)
  // строка 1 — пустая
  // строка 2 — настоящий header
  // строки 3+ — данные
  const ozonCsv = [
    '"Кампания 12345 (CPC)";"01.05.2026-31.05.2026"',
    '""',
    'sku;"Название товара";"Цена товара, ₽";Показы;Клики;"CTR (%)";"В корзину";"Расход, ₽, с НДС";"Дата"',
    '1275993197;"Спермидин 5мг 60 шт";"2900,00";"100";"5";"5.0";"3";"125,50";"19.05.2026"',
    '3417910233;"Экстракт зародышей";"1261,00";"50";"2";"4.0";"1";"42,10";"19.05.2026"',
  ].join('\n');

  const lines = ozonCsv.split('\n').filter((l) => l.length > 0);
  expect(detectHeaderIndex(lines) === 2, `detectHeaderIndex → 2 (got ${detectHeaderIndex(lines)})`);

  const rows = parseCsv(ozonCsv);
  expect(rows.length === 2, `parseCsv → 2 data rows (got ${rows.length})`);
  expect(isSkuStatsHeader(rows[0]) === true, 'isSkuStatsHeader = true');

  const parsed = parseSkuStatsRow(rows[0]);
  expect(parsed.sku === '1275993197', `sku = 1275993197 (got ${parsed.sku})`);
  expect(parsed.views === 100, `views = 100 (got ${parsed.views})`);
  expect(parsed.clicks === 5, `clicks = 5 (got ${parsed.clicks})`);
  expect(parsed.cartAdds === 3, `cartAdds = 3 (got ${parsed.cartAdds})`);
  expect(parsed.expenseRub === 125.5, `expenseRub = 125.50 (got ${parsed.expenseRub})`);
  expect(parsed.date === '2026-05-19', `date нормализована в ISO (got ${parsed.date})`);
}

// 21. Старый формат без метастрок — backward compat.
{
  const plainCsv = [
    'sku;Показы;Клики;"Расход, ₽, с НДС"',
    '99999;10;1;5,00',
  ].join('\n');
  const rows = parseCsv(plainCsv);
  expect(rows.length === 1, 'без метастрок → 1 row');
  const parsed = parseSkuStatsRow(rows[0]);
  expect(parsed.sku === '99999', 'plain CSV: sku парсится');
}

// 22. CSV без валидного header — fallback на line[0].
{
  const csv = 'garbage_a;garbage_b\nval1;val2';
  const rows = parseCsv(csv);
  expect(rows.length === 1, 'fallback на line[0] для unknown header');
  expect(isSkuStatsHeader(rows[0]) === false, 'garbage header не считается sku stats');
}

// 23. CPO CSV (без SKU, только агрегат по дням).
{
  const cpoCsv = [
    '"Кампания 99 (CPO)";"01.05.2026-31.05.2026"',
    'Дата;"Статус продвижения";"Расход, ₽";"Продажи из поиска, ₽";"Продажи из рекомендаций, ₽";"Заказы из поиска";"Заказы из рекомендаций"',
    '19.05.2026;Активна;"1500,00";"50000,00";"10000,00";20;3',
  ].join('\n');
  const rows = parseCsv(cpoCsv);
  expect(rows.length === 1, 'CPO CSV: 1 data row');
  expect(isCpoDailyHeader(rows[0]) === true, 'isCpoDailyHeader = true');
  expect(isSkuStatsHeader(rows[0]) === false, 'CPO header NOT sku stats');

  const parsed = parseCpoDailyRow(rows[0]);
  expect(parsed !== null, 'parseCpoDailyRow не null');
  if (parsed) {
    expect(parsed.date === '2026-05-19', `CPO date RU → ISO (got ${parsed.date})`);
    expect(parsed.expenseRub === 1500, `expense = 1500 (got ${parsed.expenseRub})`);
    expect(parsed.salesSearchRub === 50000, `salesSearch = 50000 (got ${parsed.salesSearchRub})`);
    expect(parsed.ordersSearch === 20, `ordersSearch = 20 (got ${parsed.ordersSearch})`);
  }
}

// 24. SKU не числовой → не записывается.
{
  const csv = [
    'sku;Показы',
    'rm-sesame-60-10;100',
  ].join('\n');
  const rows = parseCsv(csv);
  const parsed = parseSkuStatsRow(rows[0]);
  expect(parsed.sku === '', 'не-числовой SKU отбрасывается');
}

// 25. Пустой CSV → 0 rows.
{
  expect(parseCsv('').length === 0, 'пустой CSV → 0 rows');
  expect(parseCsv('\n\n').length === 0, 'только переносы → 0 rows');
}

console.log('\n# OzonAnalyticsTable column order & sort');

// 26. Column order: visibleColumns диктует order, не COLUMN_DEFS.
{
  // Симулируем `columns = enabledColumns.map(key => byKey.get(key))` — тот же
  // алгоритм что в OzonAnalyticsTable после v0.18.19.
  const byKey = new Map(COLUMN_DEFS.map((c) => [c.key, c]));
  const enabled: TableColumnKey[] = ['sku', 'article', 'revenueRub'];
  const ordered = enabled.map((k) => byKey.get(k)?.key);
  expect(
    ordered.join(',') === 'sku,article,revenueRub',
    'enabled order сохраняется',
    `got ${ordered.join(',')}`,
  );

  // Reverse порядок тоже работает.
  const reversed: TableColumnKey[] = ['revenueRub', 'article', 'sku'];
  const orderedRev = reversed.map((k) => byKey.get(k)?.key);
  expect(
    orderedRev.join(',') === 'revenueRub,article,sku',
    'reverse order сохраняется (DnD reorder)',
  );

  // Несуществующий ключ filter'ится.
  const garbageKeys: TableColumnKey[] = [
    'sku',
    'nonexistent' as unknown as TableColumnKey,
    'article',
  ];
  const withGarbage = garbageKeys.map((k) => byKey.get(k));
  const filtered = withGarbage.filter(Boolean);
  expect(filtered.length === 2, 'unknown key отфильтрован');
}

// 27. FBO/FBS labels.
{
  const fbo = COLUMN_DEFS.find((c) => c.key === 'deliveredFbo');
  const fbs = COLUMN_DEFS.find((c) => c.key === 'deliveredFbs');
  expect(fbo?.label === 'FBO', 'deliveredFbo label = FBO');
  expect(fbs?.label === 'FBS', 'deliveredFbs label = FBS');
}

// 27b. Pinned columns reordering — pinned всегда первыми.
{
  const byKey = new Map(COLUMN_DEFS.map((c) => [c.key, c]));
  const enabled: TableColumnKey[] = ['sku', 'article', 'name', 'revenueRub'];
  const pinned: TableColumnKey[] = ['name'];
  // Same algorithm as in OzonAnalyticsTable.
  const ordered = [
    ...pinned.filter((k) => enabled.includes(k)),
    ...enabled.filter((k) => !pinned.includes(k)),
  ];
  expect(
    ordered.join(',') === 'name,sku,article,revenueRub',
    'pinned name выносится в начало',
  );

  // Когда пин на двух колонках — порядок pinned сохраняется.
  const pinned2: TableColumnKey[] = ['name', 'article'];
  const ordered2 = [
    ...pinned2.filter((k) => enabled.includes(k)),
    ...enabled.filter((k) => !pinned2.includes(k)),
  ];
  expect(
    ordered2.join(',') === 'name,article,sku,revenueRub',
    'multi-pin — порядок pinned [name,article] сохраняется',
  );
  // sanity: byKey не должен потерять метаданные после переупорядочивания.
  for (const key of ordered2) expect(byKey.has(key), `byKey знает ${key}`);
}

// 28. sort=null → pass-through (rows возвращаются как есть).
{
  const rowA = row({ productId: 'A', revenueRub: 100 });
  const rowB = row({ productId: 'B', revenueRub: 999 });
  const rowC = row({ productId: 'C', revenueRub: 50 });
  const original = [rowA, rowB, rowC];
  // Симулируем логику OzonAnalyticsTable: `sort ? sortRows(rows, sort) : rows`.
  // Используем переменную `sortState`, чтобы TS не схлопывал null до false.
  const sortState: { key: 'revenueRub'; dir: 'desc' } | null = null;
  const passThrough = sortState
    ? sortRows(original, sortState)
    : original;
  expect(
    passThrough.map((r) => r.productId).join(',') === 'A,B,C',
    'sort=null → исходный порядок',
  );
  // С сортировкой — desc.
  const sorted = sortRows(original, { key: 'revenueRub', dir: 'desc' });
  expect(
    sorted.map((r) => r.productId).join(',') === 'B,A,C',
    'sort desc по revenueRub → B,A,C',
  );
}

// 29. v0.18.21: default useOzonTurnover = true (исправляет массово пустую
// колонку «Дней» на коротких окнах 7d).
{
  const cfg = OzonAnalyticsBlockConfigSchema.parse({});
  expect(
    cfg.useOzonTurnover === true,
    'v0.18.21: default useOzonTurnover = true',
  );
}

// 30. v0.18.21: OzonAnalyticsRow содержит поле daysOfStockFallback30d
// (тип-уровень тест: компиляция = тест).
{
  const r = row({
    daysOfStock: null,
    daysOfStockOzon: null,
    daysOfStockFallback30d: 12.5,
  });
  expect(
    r.daysOfStockFallback30d === 12.5,
    'v0.18.21: daysOfStockFallback30d из API доступен в row',
  );
}

// 31. v0.18.21: expense endpoint URL переключён на /json
// (читаем сам файл endpoints.ts и проверяем что в нём есть `/expense/json`).
{
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  const src = fs.readFileSync(
    'src/lib/marketplaces/ozon/performance/endpoints.ts',
    'utf-8',
  );
  expect(
    src.includes('/api/client/statistics/expense/json'),
    'v0.18.21: expense endpoint url = /expense/json (JSON, не CSV)',
  );
  expect(
    src.includes('parseExpenseCsv'),
    'v0.18.21: CSV-fallback parser для expense есть',
  );
  expect(
    /money_spent.*z\.string\(\)\.or\(z\.number\(\)\)/s.test(src) ||
      src.includes('money_spent: z.string()'),
    'v0.18.21: схема expense принимает snake_case money_spent',
  );
}

// 32. v0.18.21: DndContext не находится внутри <table> (фикс hydration).
// Парсим ozon-analytics-table.tsx и проверяем что строка `<table` идёт
// ПОСЛЕ `<DndContext` в JSX.
{
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  const src = fs.readFileSync(
    'src/components/unit-economics/ozon-analytics-table.tsx',
    'utf-8',
  );
  const dndIdx = src.indexOf('<DndContext');
  const tableIdx = src.indexOf('<table ');
  expect(
    dndIdx > 0 && tableIdx > 0 && dndIdx < tableIdx,
    'v0.18.21: <DndContext> размещён ПЕРЕД <table> (hydration fix)',
  );
}

// 33. v0.18.22: hydration fix через useId() в DndContext.
{
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const fs = require('node:fs') as typeof import('node:fs');
  const src = fs.readFileSync(
    'src/components/unit-economics/ozon-analytics-table.tsx',
    'utf-8',
  );
  expect(
    src.includes('useId') && /<DndContext\s+id=\{dndId\}/.test(src),
    'v0.18.22: DndContext получает детерминированный id из useId()',
  );
}

function printSummaryAndExit() {
  console.log(`\n## ${passed} PASS · ${failed} FAIL\n`);
  if (failed > 0) process.exit(1);
  process.exit(0);
}

// 34. v0.18.22: getExpenseDaily — live проба (опционально, по флагу --live).
// Запуск: pnpm tsx scripts/test-ozon-analytics.ts --live <accountId>
//
// Дёргает /expense/json без БД-агрегации, чтобы воспроизвести пустой
// ответ. НЕ часть автоматических CI-тестов — просто диагностический
// блок, который выводит rows.length и сумму расхода.
async function expenseLiveProbe() {
  const accountId = process.argv.find(
    (a, i) => i > 1 && !a.startsWith('--'),
  );
  if (!accountId) {
    console.error('\n--live требует <accountId> аргументом.');
    return;
  }
  console.log('\n# --live: getExpenseDaily probe');

  const { db } = await import('../src/lib/db/client');
  const { marketplaceAccounts } = await import(
    '../src/lib/db/schema/marketplaces'
  );
  const { decryptAccountPerfSecret } = await import(
    '../src/lib/marketplaces/queries'
  );
  const { OzonPerformanceClient } = await import(
    '../src/lib/marketplaces/ozon/performance/client'
  );
  const { getExpenseDaily } = await import(
    '../src/lib/marketplaces/ozon/performance/endpoints'
  );
  const { eq } = await import('drizzle-orm');

  const accounts = await db
    .select()
    .from(marketplaceAccounts)
    .where(eq(marketplaceAccounts.id, accountId));
  const acc = accounts[0];
  if (!acc) {
    console.error(`Account ${accountId} не найден.`);
    return;
  }
  const perfSecret = decryptAccountPerfSecret(acc);
  if (!acc.perfClientId || !perfSecret) {
    console.error(
      'У аккаунта не настроены perf_client_id / perf_client_secret_enc.',
    );
    return;
  }
  const client = new OzonPerformanceClient({
    accountId: acc.id,
    clientId: acc.perfClientId,
    clientSecret: perfSecret,
  });

  const today = new Date();
  const dateTo = today.toISOString().slice(0, 10);
  const from = new Date(today.getTime() - 7 * 24 * 3600 * 1000);
  const dateFrom = from.toISOString().slice(0, 10);

  console.log(`  dateRange: ${dateFrom}..${dateTo}`);
  const rows = await getExpenseDaily(client, { dateFrom, dateTo });
  const total = rows.reduce((s, r) => s + r.totalSpentRub, 0);
  console.log(
    `  rows.length=${rows.length}, sum(totalSpentRub)=${total.toFixed(2)}₽`,
  );
  console.log(
    '  sample[0]:',
    rows[0]
      ? {
          date: rows[0].date,
          campaignId: rows[0].campaignId,
          advObjectType: rows[0].advObjectType,
          total: rows[0].totalSpentRub,
        }
      : '(empty)',
  );
  console.log('  (live probe — не assertion)');
}

if (process.argv.includes('--live')) {
  expenseLiveProbe()
    .catch((e) => {
      console.error('  live probe failed:', e);
    })
    .finally(() => {
      printSummaryAndExit();
    });
} else {
  printSummaryAndExit();
}
