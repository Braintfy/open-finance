// PURPOSE: Чистый UI настроек синхронизации с Ozon (без Dialog-обёртки).
// Используется:
//   - в BlockDef.SettingsForm для блока unit.ozon-multi-table
//     (рендерится в табе «Параметры» Settings-диалога блок-грид движка),
//   - старый OzonSyncSettingsDialog тоже использует этот компонент внутри
//     (back-compat для существующих вызовов в toolbar).

'use client';

import { useEffect, useMemo } from 'react';
import {
  AlertTriangle,
  Info,
  Link as LinkIcon,
  Loader2,
  Plug,
  ShoppingBag,
} from 'lucide-react';
import Link from 'next/link';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import type {
  OzonBlockSyncColumnMap,
  OzonBlockSyncSettings,
} from './ozon-sync-diff';
import { useMarketplaceAccounts } from '@/lib/marketplaces/use-accounts';

type FieldDescriptor = {
  key: keyof OzonBlockSyncColumnMap;
  label: string;
  source: string;
  note?: string;
  category: 'identity' | 'core' | 'advanced';
};

const FIELD_DESCRIPTORS: FieldDescriptor[] = [
  {
    key: 'article',
    label: 'Артикул',
    source: 'Артикул продавца из Ozon',
    category: 'identity',
  },
  {
    key: 'name',
    label: 'Название',
    source: 'Название из карточки Ozon',
    category: 'identity',
  },
  {
    key: 'price',
    label: 'Цена до скидки',
    source: 'Базовая цена продавца из каталога Ozon',
    note: 'В модели скидка применяется к базовой цене один раз. Оплаты покупателей смотрите в аналитике.',
    category: 'core',
  },
  {
    key: 'discountPct',
    label: 'Скидка %',
    source: '(Базовая цена - Актуальная) / Базовая × 100',
    note: 'Рассчитывается автоматически из разницы между базовой и актуальной ценой.',
    category: 'core',
  },
  {
    key: 'stock',
    label: 'Остаток',
    source: 'Данные Ozon по выбранной схеме',
    category: 'core',
  },
  {
    key: 'volumeL',
    label: 'Объём, л',
    source: 'Объём по габаритам товара в упаковке',
    category: 'core',
  },
  {
    key: 'cost',
    label: 'Себестоимость',
    source: 'Склад или ручной ввод в каталоге',
    note: 'Пропуски в каталоге сохраняют вашу плановую цену. Чтобы сохранить свой расчёт, оставьте поле выключенным.',
    category: 'core',
  },
  {
    key: 'commissionPct',
    label: 'Комиссия %',
    source: 'Ставка Ozon для текущей схемы продаж',
    category: 'advanced',
  },
  {
    key: 'buyoutPct',
    label: 'Выкуп %',
    source: 'Доставленные / завершённые отправления за 90 дней',
    note: 'Минимум 5 завершённых отправлений. Отправления в пути исключены.',
    category: 'advanced',
  },
  {
    key: 'drrPct',
    label: 'ДРР %',
    source: 'Реклама / оплаты покупателей за 30 дней',
    note: 'За 30 дней по вчера включительно. CPO распределяется по оплатам до возвратов. Неполные данные не заменяют ваш расчёт.',
    category: 'advanced',
  },
  {
    key: 'salesPerMonth',
    label: 'Продаж/мес',
    source: 'Количество проданных штук за 30 дней по начислениям',
    note: 'С учётом сторно, до возвратов, только при полном покрытии начислений.',
    category: 'advanced',
  },
];

type Policy = OzonBlockSyncSettings['conflictPolicy'];
type MatchBy = OzonBlockSyncSettings['matchBy'];
type StockSource = OzonBlockSyncSettings['stockSource'];

const POLICY_OPTIONS: Array<{ value: Policy; title: string; hint: string }> = [
  {
    value: 'fill-empty',
    title: 'Дополнить пустые ячейки',
    hint: 'Сохраняет уже заполненные значения. Проверьте настройку для нулей.',
  },
  {
    value: 'overwrite',
    title: 'Перезаписать все значения',
    hint: 'Данные Ozon заменят ручные значения в выбранных колонках. Формулы и привязки сохранятся.',
  },
  {
    value: 'skip',
    title: 'Пропустить заполненные строки',
    hint: 'Пропустить всю строку, если хотя бы одна выбранная ячейка заполнена. Артикул и название не учитываются.',
  },
];

const STOCK_SOURCE_OPTIONS: Array<{ value: StockSource; title: string; hint: string }> = [
  {
    value: 'mode-aware',
    title: 'Авто по режиму блока',
    hint: 'Использовать остаток FBO или FBS из Ozon в зависимости от схемы расчёта.',
  },
  {
    value: 'fbo',
    title: 'Только склад Ozon (FBO)',
    hint: 'Для товаров со склада Ozon.',
  },
  {
    value: 'fbs',
    title: 'Остаток FBS по данным Ozon',
    hint: 'Это доступное количество в кабинете Ozon. Физический остаток проверяйте в разделе «Склад».',
  },
  {
    value: 'sum',
    title: 'Сумма всех остатков',
    hint: 'Сумма FBO и FBS по данным Ozon.',
  },
];

export type OzonSyncSettingsFormProps = {
  value: OzonBlockSyncSettings;
  blockMode: 'fbo' | 'fbs';
  onChange: (next: OzonBlockSyncSettings) => void;
  /** Кнопка «Сохранить» — для legacy dialog; в Settings-диалоге блок-грида сохранение через apply этого диалога. */
  trailing?: React.ReactNode;
};

export function OzonSyncSettingsForm({
  value,
  blockMode,
  onChange,
  trailing,
}: OzonSyncSettingsFormProps) {
  const { accounts, loading } = useMarketplaceAccounts({ marketplace: 'ozon' });

  // Never rebind a saved shop to another account without explicit selection.
  useEffect(() => {
    if (!loading && !value.accountId && accounts.length === 1 && accounts[0].status !== 'disabled') {
      onChange({ ...value, accountId: accounts[0].id });
    }
  }, [loading, accounts, value, onChange]);

  const accountSelected = accounts.find((a) => a.id === value.accountId);
  const accountInvalid = !!(value.accountId && !accountSelected);

  function updateColumn(key: keyof OzonBlockSyncColumnMap, v: boolean) {
    onChange({ ...value, columnMap: { ...value.columnMap, [key]: v } });
  }

  function selectAll(category: FieldDescriptor['category'], v: boolean) {
    const patch: Partial<OzonBlockSyncColumnMap> = {};
    for (const f of FIELD_DESCRIPTORS.filter((d) => d.category === category)) {
      patch[f.key] = v;
    }
    onChange({ ...value, columnMap: { ...value.columnMap, ...patch } });
  }

  // Inline-подсказка для stockSource: какой буфер реально окажется в Stock-колонке.
  const stockSourceHint = useMemo(() => {
    switch (value.stockSource) {
      case 'mode-aware':
        return blockMode === 'fbo'
          ? 'В текущем режиме блока (FBO) подставится остаток FBO-складов Ozon.'
          : 'Для FBS используется заявленный остаток из Ozon.';
      case 'fbo':
        return 'Всегда подставляется остаток FBO-складов Ozon.';
      case 'fbs':
        return 'Используется заявленный остаток FBS из Ozon.';
      case 'sum':
        return 'Суммарный остаток FBO и FBS из Ozon.';
      default:
        return '';
    }
  }, [value.stockSource, blockMode]);

  return (
    <div className="space-y-4">
      <Section title="Магазин" icon={<ShoppingBag className="h-3.5 w-3.5" />}>
        {loading ? (
          <div className="flex items-center gap-2 rounded border border-border/60 bg-muted/20 p-2 text-[12px] text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Загрузка магазинов…
          </div>
        ) : accounts.length === 0 ? (
          <div className="space-y-2 rounded border border-amber-400/50 bg-amber-50 p-2 text-[12px] dark:bg-amber-950/40">
            <div className="flex items-center gap-1.5 text-amber-700 dark:text-amber-300">
              <AlertTriangle className="h-3.5 w-3.5" />
              Ни один Ozon-магазин не подключён.
            </div>
            <Link
              href="/app/settings/integrations"
              className="inline-flex items-center gap-1.5 text-[12px] font-medium text-primary hover:underline"
            >
              <LinkIcon className="h-3 w-3" />
              Подключить в Настройках → Интеграции
            </Link>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap gap-1.5">
              {accounts.map((a) => {
                const active = value.accountId === a.id;
                return (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => onChange({ ...value, accountId: a.id })}
                    className={
                      'inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[12px] transition-colors ' +
                      (active
                        ? 'border-primary bg-primary/10 text-primary'
                        : 'border-border/60 bg-background hover:bg-accent')
                    }
                  >
                    <span
                      className={
                        'h-2 w-2 rounded-full ' +
                        (a.status === 'active'
                          ? 'bg-emerald-500'
                          : a.status === 'error'
                            ? 'bg-red-500'
                            : 'bg-muted')
                      }
                    />
                    <span className="font-medium">{a.name}</span>
                    <span className="text-muted-foreground">· {a.clientId}</span>
                  </button>
                );
              })}
            </div>
            {accountInvalid && (
              <div className="mt-2 flex items-center gap-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                <AlertTriangle className="h-3 w-3" />
                Сохранённый аккаунт удалён. Выберите другой выше.
              </div>
            )}
          </>
        )}
      </Section>

      <Section title="Политика конфликтов">
        <div className="space-y-1.5">
          {POLICY_OPTIONS.map((opt) => {
            const active = value.conflictPolicy === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => onChange({ ...value, conflictPolicy: opt.value })}
                className={
                  'flex w-full items-start gap-2 rounded-md border p-2 text-left transition-colors ' +
                  (active
                    ? 'border-primary bg-primary/5'
                    : 'border-border/60 bg-card hover:bg-accent/30')
                }
              >
                <div
                  className={
                    'mt-0.5 h-4 w-4 shrink-0 rounded-full border-2 transition-colors ' +
                    (active
                      ? 'border-primary bg-primary'
                      : 'border-border bg-background')
                  }
                />
                <div className="min-w-0 flex-1">
                  <div className="text-[12px] font-medium">{opt.title}</div>
                  <div className="text-[11px] text-muted-foreground">{opt.hint}</div>
                </div>
              </button>
            );
          })}
        </div>
        <div className="mt-2 flex items-center justify-between rounded-md border border-border/60 bg-muted/20 p-2 text-[12px]">
          <div>
            <div className="font-medium">Считать «0» пустым значением</div>
            <div className="text-[11px] text-muted-foreground">
              При заполнении пустых ячеек и пропуске строк нули можно будет заменить данными Ozon.
            </div>
          </div>
          <Switch
            checked={value.treatZeroAsEmpty}
            onCheckedChange={(v) => onChange({ ...value, treatZeroAsEmpty: v })}
          />
        </div>
      </Section>

      <Section title="Источник остатка">
        <div className="space-y-1.5">
          {STOCK_SOURCE_OPTIONS.map((opt) => {
            const active = value.stockSource === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => onChange({ ...value, stockSource: opt.value })}
                className={
                  'flex w-full items-start gap-2 rounded-md border p-2 text-left transition-colors ' +
                  (active
                    ? 'border-primary bg-primary/5'
                    : 'border-border/60 bg-card hover:bg-accent/30')
                }
              >
                <div
                  className={
                    'mt-0.5 h-4 w-4 shrink-0 rounded-full border-2 transition-colors ' +
                    (active ? 'border-primary bg-primary' : 'border-border bg-background')
                  }
                />
                <div className="min-w-0 flex-1">
                  <div className="text-[12px] font-medium">{opt.title}</div>
                  <div className="text-[11px] text-muted-foreground">{opt.hint}</div>
                </div>
              </button>
            );
          })}
        </div>
        <div className="mt-2 flex items-start gap-1.5 rounded border border-border/40 bg-muted/20 p-2 text-[11px] text-muted-foreground">
          <Info className="mt-0.5 h-3 w-3 shrink-0" />
          <span>
            {stockSourceHint}{' '}
            Для переноса в план включите колонку «Остаток».
          </span>
        </div>
      </Section>

      <Section title="Как сопоставлять строки">
        <div className="flex flex-wrap gap-1.5">
          {(['article', 'sku'] as MatchBy[]).map((mb) => {
            const active = value.matchBy === mb;
            return (
              <button
                key={mb}
                type="button"
                onClick={() => onChange({ ...value, matchBy: mb })}
                className={
                  'inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[12px] transition-colors ' +
                  (active
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border/60 bg-background hover:bg-accent')
                }
              >
                {mb === 'article' ? 'По артикулу (offer_id)' : 'По связи с товаром'}
              </button>
            );
          })}
        </div>
        <p className="mt-1 text-[11px] text-muted-foreground">
          По артикулу сопоставляются только уникальные значения. По связи с товаром используются уже привязанные строки каталога.
        </p>
      </Section>

      <Section
        title="Какие колонки заполнять"
        badge={
          <span className="text-[10px] text-muted-foreground">
            FBO/FBS режим блока: <b>{blockMode.toUpperCase()}</b>
          </span>
        }
      >
        <ColumnGroup
          title="Идентификаторы"
          fields={FIELD_DESCRIPTORS.filter((f) => f.category === 'identity')}
          columnMap={value.columnMap}
          onChange={updateColumn}
          onAll={(v) => selectAll('identity', v)}
        />
        <ColumnGroup
          title="Базовые данные"
          fields={FIELD_DESCRIPTORS.filter((f) => f.category === 'core')}
          columnMap={value.columnMap}
          onChange={updateColumn}
          onAll={(v) => selectAll('core', v)}
        />
        <ColumnGroup
          title="Расширенные (из аналитики)"
          fields={FIELD_DESCRIPTORS.filter((f) => f.category === 'advanced')}
          columnMap={value.columnMap}
          onChange={updateColumn}
          onAll={(v) => selectAll('advanced', v)}
        />
        <div className="mt-1 flex items-start gap-1.5 rounded border border-border/40 bg-muted/20 p-2 text-[11px] text-muted-foreground">
          <Info className="mt-0.5 h-3 w-3 shrink-0" />
          <span>
            «Из каталога» использует уже загруженные данные. «Синхронизировать» сначала обновляет их из Ozon.
            Проверьте изменения в предпросмотре и нажмите «Применить», чтобы записать их в таблицу.
          </span>
        </div>
      </Section>

      {trailing}
    </div>
  );
}

function Section({
  title,
  icon,
  badge,
  children,
}: {
  title: string;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="space-y-1.5">
      <div className="flex items-center gap-2">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            {icon ?? <Plug className="h-3 w-3" />}
            {title}
          </span>
        </div>
        {badge && <div className="ml-auto">{badge}</div>}
      </div>
      {children}
    </section>
  );
}

function ColumnGroup({
  title,
  fields,
  columnMap,
  onChange,
  onAll,
}: {
  title: string;
  fields: FieldDescriptor[];
  columnMap: OzonBlockSyncColumnMap;
  onChange: (key: keyof OzonBlockSyncColumnMap, value: boolean) => void;
  onAll: (value: boolean) => void;
}) {
  const allEnabled = fields.every((f) => columnMap[f.key]);
  return (
    <div className="rounded-md border border-border/60 bg-card">
      <div className="flex items-center justify-between border-b border-border/40 px-2 py-1">
        <Label className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          {title}
        </Label>
        <button
          type="button"
          onClick={() => onAll(!allEnabled)}
          className="text-[10px] text-primary hover:underline"
        >
          {allEnabled ? 'выключить все' : 'включить все'}
        </button>
      </div>
      <div className="divide-y divide-border/40">
        {fields.map((f) => (
          <div key={f.key} className="flex items-center gap-2 px-2 py-1.5">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12px] font-medium">{f.label}</div>
              <div className="break-words text-[11px] text-muted-foreground" title={f.source}>
                {f.source}
              </div>
              {f.note && (
                <div className="mt-0.5 flex items-start gap-1 text-[10px] leading-snug text-amber-700 dark:text-amber-400">
                  <AlertTriangle className="mt-0.5 h-2.5 w-2.5 shrink-0" />
                  <span>{f.note}</span>
                </div>
              )}
            </div>
            <Switch
              checked={columnMap[f.key]}
              onCheckedChange={(v) => onChange(f.key, v)}
            />
          </div>
        ))}
      </div>
    </div>
  );
}
