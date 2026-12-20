// PURPOSE: Keep one vocabulary for manual refresh, account settings and background Ozon jobs.
import type { OZON_FULL_STAGES } from '@/lib/marketplaces/types';

export type StageKey = (typeof OZON_FULL_STAGES)[number];

export type StageMeta = {
  key: StageKey;
  label: string;
  /** Зависит от диапазона дат. catalog/snapshot стейджи — false. */
  dateAware: boolean;
  /** Performance API стейдж. */
  perf?: boolean;
  recommended?: boolean;
  hint?: string;
};

export const STAGES_CATALOG: StageMeta[] = [
  {
    key: 'products',
    label: 'Каталог товаров',
    dateAware: false,
    hint: 'Артикулы, названия, SKU, штрихкоды, габариты. Не зависит от даты.',
  },
  {
    key: 'prices',
    label: 'Цены и комиссии',
    dateAware: false,
    hint: 'Текущие цены и комиссии FBO/FBS. Не зависит от даты.',
  },
  {
    key: 'stocks',
    label: 'Остатки',
    dateAware: false,
    hint: 'Текущие остатки FBO + FBS. Не зависит от даты.',
  },
  {
    key: 'turnover',
    label: 'Оборачиваемость',
    dateAware: false,
    hint: 'Метаданные оборачиваемости. Не зависит от даты.',
  },
  {
    key: 'clusters',
    label: 'Кластеры регионов',
    dateAware: false,
    hint: 'Справочник кластеров. Не зависит от даты.',
  },
  {
    key: 'warehouseStocks',
    label: 'Остатки по складам (FBO)',
    dateAware: false,
    hint: 'Снимок остатков по складам фулфилмента Ozon. Не зависит от даты.',
  },
  {
    key: 'fbsWarehouseStocks',
    label: 'Остатки по своим складам (FBS)',
    dateAware: false,
    hint: 'Снимок остатков на складах продавца (FBS/rFBS). Не зависит от даты.',
  },
];

export const STAGES_SALES: StageMeta[] = [
  {
    key: 'analyticsData',
    label: 'Статистика заказов',
    dateAware: true,
    hint: 'Справочные показатели Seller API по дате заказа. Оплаты покупателей берём из начислений.',
  },
  {
    key: 'orders',
    label: 'Заказы FBO/FBS',
    dateAware: true,
    hint: 'Отправления по дате оформления, в том числе в пути. Показываем FBO и FBS отдельно.',
  },
  {
    key: 'accruals',
    label: 'Начисления',
    dateAware: true,
    recommended: true,
    hint: 'Оплаты покупателей, возвраты, комиссии и услуги Ozon по дням. Основа сводки и графика.',
  },
  {
    key: 'realization',
    label: 'Реализация и баланс',
    dateAware: true,
    recommended: true,
    hint: 'Сводный и позаказный отчёты за месяц с проверкой баланса. При ежедневной загрузке проверяем текущий месяц и два предыдущих.',
  },
];

export const STAGES_ADS: StageMeta[] = [
  {
    key: 'perfCampaigns',
    label: 'Рекламные кампании',
    dateAware: false,
    perf: true,
    hint: 'Кампании, тип оплаты, статус и текущие бюджеты.',
  },
  {
    key: 'perfSkuStats',
    label: 'Статистика рекламы по товарам',
    dateAware: true,
    perf: true,
    recommended: true,
    hint: 'Показы, клики, продажи по рекламе и детализация расхода по товарам.',
  },
  {
    key: 'perfCpoDaily',
    label: 'CPO рекламы',
    dateAware: true,
    perf: true,
    hint: 'Расход на оплату за заказ по дням, включая поиск и рекомендации.',
  },
  {
    key: 'perfExpenseDaily',
    label: 'Дневной расход',
    dateAware: true,
    perf: true,
    recommended: true,
    hint: 'Общий расход магазина по дням, с разделением на деньги и бонусы. Используем для ДРР.',
  },
  {
    key: 'perfPhrases',
    label: 'Поисковые фразы',
    dateAware: true,
    perf: true,
    hint: 'Показы, клики и CTR для доступных кампаний с оплатой за клик в поиске.',
  },
];

export const ALL_STAGES = [...STAGES_CATALOG, ...STAGES_SALES, ...STAGES_ADS];

export function stageLabel(key: string) {
  if (key === 'full') return 'Полная синхронизация';
  if (key === 'transactions') return 'Транзакции (устарело)';
  return ALL_STAGES.find((s) => s.key === key)?.label ?? 'Дополнительный этап';
}
