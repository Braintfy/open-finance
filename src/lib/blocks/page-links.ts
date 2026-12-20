// PURPOSE: Known BlockGrid pages, readable block names and safe links shared by sources and relations.
import type { BlockInstance } from './types';

export const DEFAULT_PAGE_KEYS = [
  'dashboard',
  'cashflow',
  'inbox',
  'marketplaces-ozon-dashboard',
  'unit-economics-ozon',
  'unit-economics-ozon-multi',
  'unit-economics-yandex',
  'unit-economics-my-store',
  'warehouse',
];

const PAGE_LABELS: Record<string, string> = {
  dashboard: 'Главная',
  cashflow: 'Денежный поток',
  inbox: 'Входящие',
  settings: 'Настройки',
  'marketplaces-ozon-dashboard': 'Аналитика Ozon',
  'unit-economics-ozon': 'Юнит-экономика · Ozon',
  'unit-economics-ozon-multi': 'Юнит-экономика · Ozon мульти',
  'unit-economics-yandex': 'Юнит-экономика · Яндекс',
  'unit-economics-my-store': 'Юнит-экономика · Мой магазин',
  warehouse: 'Склад',
};

const TYPE_LABELS: Record<string, { label: string; category: string }> = {
  'stat.income': { label: 'Доходы', category: 'KPI' },
  'stat.expense': { label: 'Списания', category: 'KPI' },
  'stat.balance': { label: 'Баланс', category: 'KPI' },
  'stat.custom': { label: 'Кастомный KPI', category: 'KPI' },
  sheet: { label: 'Таблица', category: 'Таблицы' },
  'excel.cell': { label: 'Excel-ячейка', category: 'Таблицы' },
  'custom.data': { label: 'Данные', category: 'Данные' },
  'computed.sum': { label: 'Вычисление', category: 'Вычисления' },
  'inbox.channel-feed': { label: 'Каналы входящих', category: 'Входящие' },
  'cashflow.top-categories': { label: 'Топ категорий', category: 'Кэшфлоу' },
  'cashflow.transactions': { label: 'Операции', category: 'Кэшфлоу' },
  'chart.cashflow': { label: 'Денежный поток', category: 'Графики' },
  'kpi.grid': { label: 'Набор показателей', category: 'KPI' },
  'cashflow.chart': { label: 'График', category: 'Графики' },
  'navigate.card': { label: 'Навигация', category: 'Навигация' },
  'ai.micro-agent': { label: 'AI агент', category: 'AI' },
  'unit.ozon-calculator': { label: 'Ozon · калькулятор', category: 'Юнит-экономика' },
  'unit.ozon-multi-table': { label: 'Ozon · юнит-таблица', category: 'Юнит-экономика' },
  // Все аналитические Ozon-блоки объединены под общую категорию «Аналитика Ozon»
  // для удобной группировки/сортировки в модалке привязок.
  'unit.ozon-analytics': { label: 'Ozon · аналитика', category: 'Аналитика Ozon' },
  'unit.ozon-kpi': { label: 'Ozon · KPI', category: 'Аналитика Ozon' },
  'unit.ozon-chart': { label: 'Ozon · Динамика', category: 'Аналитика Ozon' },
  'unit.ozon-top-ads': { label: 'Ozon · Топ рекламы', category: 'Аналитика Ozon' },
  'unit.ozon-stock-clusters': { label: 'Ozon · Остатки по типу склада', category: 'Аналитика Ozon' },
  'unit.ozon-warehouse-clusters': { label: 'Ozon · Остатки по кластерам', category: 'Аналитика Ozon' },
  'unit.ozon-search-phrases': { label: 'Ozon · Поисковые фразы', category: 'Аналитика Ozon' },
  'unit.ozon-campaigns': { label: 'Ozon · Кампании', category: 'Аналитика Ozon' },
  'unit.ozon-data-health': { label: 'Ozon · Состояние данных', category: 'Аналитика Ozon' },
  'unit.ozon-abc': { label: 'Ozon · ABC-анализ', category: 'Аналитика Ozon' },
  'unit.ozon-ai-insights': { label: 'Ozon · AI инсайты', category: 'Аналитика Ozon' },
  'unit.yandex-calculator': { label: 'Яндекс · калькулятор', category: 'Юнит-экономика' },
  'unit.my-store-table': { label: 'Мой магазин · таблица', category: 'Юнит-экономика' },
  'currency.rates': { label: 'Курсы валют', category: 'Финансы' },
  'stock.balances': { label: 'Склад · Остатки', category: 'Склад' },
  'stock.docs': { label: 'Склад · Документы', category: 'Склад' },
  'stock.quick-entry': { label: 'Склад · Быстрый ввод', category: 'Склад' },
  'stock.expiry': { label: 'Склад · Сроки годности', category: 'Склад' },
  'stock.gaps': { label: 'Склад · Пробелы', category: 'Склад' },
};


export function pageLabel(pageKey: string, customLabels?: Record<string, string>): string {
  if (customLabels && Object.hasOwn(customLabels, pageKey) && customLabels[pageKey]) return customLabels[pageKey];
  if (Object.hasOwn(PAGE_LABELS, pageKey)) return PAGE_LABELS[pageKey];
  if (pageKey.startsWith('board-')) return 'Доска';
  // v0.22.0: custom unit-economics-вкладки. Если label не найден в БД —
  // fallback на "Юнит-экономика · <hash>".
  if (pageKey.startsWith('unit-economics-custom-')) {
    return `Юнит-экономика · ${pageKey.slice('unit-economics-custom-'.length)}`;
  }
  return pageKey;
}

export function typeMeta(type: string): { label: string; category: string } {
  return Object.hasOwn(TYPE_LABELS, type) ? TYPE_LABELS[type] : { label: type, category: 'Другое' };
}

export function titleOf(block: BlockInstance): string {
  const cfg = block.config ?? {};
  return String(block.appearance?.title ?? cfg.title ?? typeMeta(block.type).label);
}


export function pageHref(pageKey: string): string {
  if (['dashboard', 'cashflow', 'inbox', 'settings', 'warehouse'].includes(pageKey)) return '/app/' + pageKey;
  if (pageKey === 'marketplaces-ozon-dashboard') return '/app/marketplaces/ozon';
  if (/^unit-economics-[a-z0-9_-]{1,100}$/i.test(pageKey)) return '/app/unit-economics?tab=' + encodeURIComponent(pageKey);
  if (/^board-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(pageKey)) return '/app/boards/' + pageKey.slice(6);
  return '#';
}
