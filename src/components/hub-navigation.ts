// PURPOSE: Shared destinations for the sidebar, visibility settings and command palette.
import {
  ArrowRightLeft, BarChart3, Calculator, Cpu, FileArchive, Inbox, LayoutDashboard, LayoutGrid,
  Settings, Shield, Sparkles, Store, UserRoundX, Wallet, Warehouse,
} from 'lucide-react';

export type NavItem = {
  key: string;
  href: string;
  label: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
  protected?: boolean;
};

const MAIN_NAV: NavItem[] = [
  { key: 'dashboard', href: '/app/dashboard', label: 'Дашборд', icon: LayoutDashboard, description: 'Главная страница с показателями', protected: true },
  { key: 'inbox', href: '/app/inbox', label: 'Входящие', icon: Inbox, description: 'Почта, Telegram и документы' },
  { key: 'cashflow', href: '/app/cashflow', label: 'Денежный поток', icon: Wallet, description: 'Поступления, расходы, импорт выписок' },
  { key: 'unit-economics', href: '/app/unit-economics', label: 'Юнит-экономика', icon: Calculator, description: 'Калькулятор маржи и плановой прибыли' },
  { key: 'warehouse', href: '/app/warehouse', label: 'Склад', icon: Warehouse, description: 'Остатки, документы и себестоимость товаров' },
  { key: 'marketplaces-ozon', href: '/app/marketplaces/ozon', label: 'Аналитика', icon: BarChart3, description: 'Ozon · оплаты покупателей, возвраты и расходы' },
  { key: 'ozon-export', href: '/app/marketplaces/transfer/export', label: 'Импорт и экспорт', icon: FileArchive, description: 'Карточки Ozon, версии на сервере, файлы для WB и Яндекс Маркета, выгрузка отзывов, фото, видео, ZIP, CSV, YML, XLSX' },
  { key: 'product-transfer', href: '/app/marketplaces/transfer', label: 'Перенос товаров', icon: ArrowRightLeft, description: 'Карточки из Ozon в Wildberries, шаблоны и остатки' },
  { key: 'boards', href: '/app/boards', label: 'Мои доски', icon: LayoutGrid, description: 'Персональные страницы с блоками' },
  { key: 'marketplace', href: '/app/marketplace', label: 'Маркет блоков', icon: Store, description: 'Каталог блоков и шаблонов' },
  { key: 'settings', href: '/app/settings', label: 'Настройки', icon: Settings, description: 'Параметры и интеграции', protected: true },
];

export const ADMIN_NAV: NavItem[] = [
  { key: 'admin', href: '/app/admin', label: 'Панель', icon: Shield, description: 'Управление платформой' },
  { key: 'admin-ai-models', href: '/app/admin/ai/local-models', label: 'Модели ИИ', icon: Cpu, description: 'Локальные модели и внешние провайдеры' },
  { key: 'admin-ai-prompt', href: '/app/admin/ai/system-prompt', label: 'Инструкции для ИИ', icon: Sparkles, description: 'Системный промпт' },
  { key: 'admin-deletions', href: '/app/admin/deletion-requests', label: 'Заявки на удаление', icon: UserRoundX, description: 'Запросы на удаление аккаунтов' },
];

export function mainNavigation(canTransfer: boolean) {
  return MAIN_NAV.filter((item) => canTransfer || (item.key !== 'product-transfer' && item.key !== 'ozon-export'));
}
