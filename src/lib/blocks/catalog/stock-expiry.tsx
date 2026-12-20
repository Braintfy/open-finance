// PURPOSE: Preview a dated lot and confirm its physical quantity and exact loss before writing off.

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { CalendarClock, Loader2, PackageMinus, RefreshCw } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { moscowDateString } from '@/lib/marketplaces/ozon/sync/perf-period';
import { useStockRead } from '@/lib/blocks/use-stock-read';
import { useStockAccess } from '@/lib/blocks/use-stock-access';
import { stockSource } from '@/lib/blocks/stock-sources';
import Link from 'next/link';
import {
  KopecksRow,
  SettingsSection,
  SettingsSegmented,
  SettingsSliderRow,
} from '@/components/blocks/settings';
import { useFormatSettings } from '@/lib/format-settings';
import { useBlockValuePublisher } from '@/lib/blocks/values';
import { emitStockChanged } from '@/lib/blocks/use-stock-changed';
import { formatMoney, stockFetch } from '@/components/stock/stock-api';
import type { StockExpiryResponse } from '@/app/api/stock/expiry/route';
import type { BlockDef, BlockRenderProps, BlockSettingsFormProps } from '../types';

/** Горизонты витрины. Больше 180 дней смысла нет: это уже не «скоро протухнет». */
const HORIZONS = [30, 60, 90, 180] as const;

export const StockExpiryConfigSchema = z.object({
  /** Сколько дней вперёд смотреть. Просроченное показывается всегда. */
  horizonDays: z
    .union([z.literal(30), z.literal(60), z.literal(90), z.literal(180)])
    .default(90),
  /** Порог «красной зоны» в днях — до него партия критическая, после «скоро». */
  criticalDays: z.number().int().min(0).max(90).default(14),
  /** tri-state: true/false — настройка блока, null — глобальная (blocks.mdc). */
  showKopecks: z.boolean().nullable().default(null),
});

export type StockExpiryConfig = z.infer<typeof StockExpiryConfigSchema>;

function parseConfig(raw: unknown): StockExpiryConfig {
  return StockExpiryConfigSchema.parse(raw ?? {});
}

// Форма ответа берётся ИЗ РОУТА через `import type`: он стирается компилятором
// и серверный модуль в клиентский бандл не тянет (так же сделаны все
// unit-ozon-* блоки). Локальная копия типов молча расходилась бы с API при
// первой же правке — а расхождение здесь означает «поле есть, но undefined».
type ExpiryResponse = Omit<StockExpiryResponse, 'ok'>;
type ExpiryRow = ExpiryResponse['rows'][number];

const STATUS_STYLE: Record<string, string> = {
  expired: 'bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300',
  critical: 'bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-300',
  soon: 'bg-muted text-muted-foreground',
  ok: 'bg-muted text-muted-foreground',
};

const STATUS_LABEL: Record<string, string> = {
  expired: 'просрочено',
  critical: 'горит',
  soon: 'скоро',
  ok: 'в норме',
};

/** Подсветка строки: просрочка должна быть видна периферийным зрением. */
const ROW_STYLE: Record<string, string> = {
  expired: 'bg-rose-50/50 dark:bg-rose-950/20',
  critical: 'bg-amber-50/50 dark:bg-amber-950/20',
  soon: '',
  ok: '',
};

function formatDate(iso: string): string {
  return iso.split('-').reverse().join('.');
}

/** «-3» читается хуже, чем «просрочено 3 дн.» — светофор должен объяснять себя. */
function formatDaysLeft(daysLeft: number): string {
  if (daysLeft < 0) return `просрочено ${Math.abs(daysLeft)} дн.`;
  if (daysLeft === 0) return 'сегодня';
  return `${daysLeft} дн.`;
}

function RenderStockExpiry({ instance, tenantId, onConfigChange }: BlockRenderProps) {
  const { canEdit, retryAccess } = useStockAccess(tenantId);
  const config = useMemo(() => parseConfig(instance.config), [instance.config]);
  const { settings: globalSettings } = useFormatSettings();

  const configRef = useRef(config);
  configRef.current = config;
  const onConfigChangeRef = useRef(onConfigChange);
  onConfigChangeRef.current = onConfigChange;
  const patchConfig = useCallback((patch: Partial<StockExpiryConfig>) => {
    onConfigChangeRef.current?.({
      ...configRef.current,
      ...patch,
    } as unknown as Record<string, unknown>);
  }, []);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ExpiryRow | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Персист выбора горизонта в config: голый useState сбросился бы на дефолт
  // при первом же ре-рендере грида (грабля compareMode в Ozon KPI). Когда
  // onConfigChange нет (превью в маркете блоков, карта связей), включается
  // локальная тень: фильтр работает, но не сохраняется. Тень НЕ используется
  // при наличии persist'а — иначе она навсегда замаскировала бы внешние правки
  // конфига (форма настроек, AI-tool update_block_config).
  const canPersist = Boolean(onConfigChange);
  const [uiHorizon, setUiHorizon] = useState<StockExpiryConfig['horizonDays'] | null>(
    null,
  );
  const horizonDays = canPersist ? config.horizonDays : (uiHorizon ?? config.horizonDays);

  const setHorizonDays = useCallback(
    (next: StockExpiryConfig['horizonDays']) => {
      if (canPersist) patchConfig({ horizonDays: next });
      else setUiHorizon(next);
    },
    [canPersist, patchConfig],
  );

  const criticalDays = config.criticalDays;

  const params = new URLSearchParams({ horizon: String(horizonDays), critical: String(criticalDays), limit: '300' });
  const { data, loading, error, setError, fetchData } = useStockRead<ExpiryResponse>(
    `/api/stock/expiry?${params}`, instance.id,
  );

  // Списание партии: обычный документ writeoff/expired, проводится сразу.
  // Дата — календарный день Москвы: локальные геттеры Date у пользователя
  // западнее UTC отправили бы документ во вчера, то есть в чужой период.
  const writeOff = useCallback(
    async (row: ExpiryRow) => {
      if (!canEdit || busyId) return;
      setBusyId(row.batchId);
      setError(null);
      const res = await stockFetch(`/api/stock/docs`, {
        method: 'POST',
        body: JSON.stringify({
          kind: 'writeoff',
          reason: 'expired',
          expiry: { batchId: row.batchId, valueKopecks: row.valueKopecks },
          docDate: moscowDateString(new Date()),
          lines: [{ itemId: row.itemId, qty: row.qtyLeft }],
          post: true,
        }),
      });
      if (!mountedRef.current) return;
      setBusyId(null);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      fetchData();
      // Списание меняет остаток, себестоимость и потери периода — соседние
      // блоки (остатки, документы, пробелы) обязаны это увидеть.
      emitStockChanged(instance.id);
    },
    [canEdit, busyId, fetchData, instance.id, setError],
  );

  // useMemo, а не `data?.rows ?? []`: голое выражение даёт новый массив каждый
  // рендер и пересобирает __aiContext (JSON.stringify) на каждый тик.
  const rows = useMemo(() => data?.rows ?? [], [data]);
  const totals = data?.totals;
  const source = stockSource('stock.expiry', data);
  const { expiringValueKopecks, expiredValueKopecks } = source.values;

  // Снимок для ИИ: ровно то, что блок реально знает. Skill-промпт обещает
  // анализ только по этим полям — обещание без данных превращает ассистента
  // в генератор догадок.
  const aiContext = useMemo(
    () =>
      !data ? null : JSON.stringify({
        module: 'stock',
        block: 'stock.expiry',
        today: data?.today ?? null,
        horizonDays,
        criticalDays,
        // Суммы и счётчики — по ВСЕМ партиям под фильтр (агрегат в SQL),
        // независимо от того, сколько строк влезло в витрину.
        valueKopecks: expiringValueKopecks,
        valueIncludesExpired: true,
        expiredValueKopecks,
        expiredCount: totals?.expiredCount ?? 0,
        criticalCount: totals?.criticalCount ?? 0,
        soonCount: totals?.soonCount ?? 0,
        qtyAtRisk: totals?.qtyLeft ?? 0,
        batchesTotal: data?.totalCount ?? 0,
        batchesShown: rows.length,
        rowsTruncated: data?.truncated ?? false,
        lotPolicy: data?.lotPolicy ?? 'fefo',
        // Партии товаров без известной себестоимости: их вклад в деньги — ноль,
        // и без этой цифры сумма выглядит полной, хотя занижена.
        noCostBatches: totals?.noCostCount ?? 0,
        // Топ-5 по деньгам под риском: с этого списка начинается любая акция
        // распродажи остатков, и именно его ИИ должен уметь назвать.
        topBatches: rows
          .slice()
          .sort((a, b) => b.valueKopecks - a.valueKopecks)
          .slice(0, 5)
          .map((r) => ({
            sku: r.sku,
            name: r.name,
            lot: r.lotNo ?? r.batchNumber,
            expiresAt: r.expiresAt,
            daysLeft: r.daysLeft,
            qtyLeft: r.qtyLeft,
            valueKopecks: !r.noCost ? r.valueKopecks : null,
            status: r.status,
          })),
      }),
    [rows, totals, data, horizonDays, criticalDays, expiringValueKopecks, expiredValueKopecks],
  );

  useBlockValuePublisher(instance.id, {
    ...source.published,
    label: instance.appearance?.title ?? 'Склад · Сроки годности',
    __aiContext: aiContext,
  });

  // tri-state: настройка блока перекрывает глобальную (blocks.mdc / KopecksRow).
  const showKopecks = config.showKopecks ?? globalSettings.showKopecks;

  return (
    <Card className="flex h-full min-w-0 flex-col overflow-hidden p-0">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/40 px-3 py-2">
        <CalendarClock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <Select
          value={String(horizonDays)}
          onValueChange={(v) =>
            setHorizonDays(Number(v) as StockExpiryConfig['horizonDays'])
          }
        >
          <SelectTrigger className="h-6 w-[110px] text-[11px]">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {HORIZONS.map((h) => (
              <SelectItem key={h} value={String(h)}>
                {h} дней
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        {totals && totals.expiredCount > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded bg-rose-50 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 ring-1 ring-rose-200 dark:bg-rose-950 dark:text-rose-300 dark:ring-rose-900">
            просрочено: {totals.expiredCount} ·{' '}
            {expiredValueKopecks == null ? '—' : `${formatMoney(expiredValueKopecks, showKopecks)} ₽`}
          </span>
        )}
        {totals && totals.criticalCount > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200 dark:bg-amber-950 dark:text-amber-300 dark:ring-amber-900">
            горит: {totals.criticalCount}
          </span>
        )}
        {totals && totals.noCostCount > 0 && (
          <Link href="/app/warehouse?tab=costs" className="text-[11px] text-primary underline" title="Посмотреть себестоимость">
            Проверить партии · {totals.noCostCount}
          </Link>
        )}

        <div className="ml-auto flex min-w-0 flex-wrap items-center gap-1">
          <span className="mr-1 text-[11px] tabular-nums text-muted-foreground">
            Под риском с просрочкой: {expiringValueKopecks == null ? '—' : `${formatMoney(expiringValueKopecks, showKopecks)} ₽`}
          </span>
          <Button
            size="sm"
            variant="ghost"
            className="h-6 px-1.5"
            onClick={fetchData}
            title="Обновить"
          >
            <RefreshCw className={'h-3 w-3' + (loading ? ' animate-spin' : '')} />
          </Button>
        </div>
      </div>

      {retryAccess}
      {error && (
        <div className="shrink-0 border-b border-border/40 bg-rose-50 px-3 py-1.5 text-[11px] text-rose-700 dark:bg-rose-950 dark:text-rose-300">
          {error}
        </div>
      )}

      <div className="min-h-0 min-w-0 flex-1 overflow-auto">
        {!data ? (
          <div className="flex h-full items-center justify-center text-[12px] text-muted-foreground">
            {loading ? 'Загрузка…' : 'Нет данных'}
          </div>
        ) : rows.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 px-6 text-center">
            <p className="text-[12px] text-muted-foreground">
              Партий с близким сроком нет: ближайшие {horizonDays} дней ничего не
              истекает.
            </p>
            <p className="text-[11px] text-muted-foreground/80">
              Срок берётся из партий поставки — если он не заполнялся при приёмке,
              товар сюда не попадёт.
            </p>
          </div>
        ) : (
          <table className="w-full text-[12px]">
            {/* Sticky-заголовок: bg-card (не /50, не blur), isolate, z-45 —
                blocks.mdc §Sticky cells. На полупрозрачном фоне строки
                просвечивают сквозь шапку при скролле. */}
            <thead className="sticky top-0 z-[45] isolate bg-card text-[10px] uppercase tracking-wider text-muted-foreground">
              <tr className="border-b border-border/60">
                <th className="px-2 py-1.5 text-left font-medium">Товар</th>
                <th className="px-2 py-1.5 text-left font-medium">Партия</th>
                <th className="px-2 py-1.5 text-left font-medium">Годен до</th>
                <th className="px-2 py-1.5 text-right font-medium">Осталось</th>
                <th className="px-2 py-1.5 text-right font-medium">Штук</th>
                <th className="px-2 py-1.5 text-right font-medium">Стоимость</th>
                {canEdit && <th className="w-24 px-2 py-1.5" />}
              </tr>
            </thead>
            <tbody className="divide-y divide-border/40">
              {rows.map((row) => (
                <tr key={row.batchId} className={ROW_STYLE[row.status] ?? ''}>
                  <td className="min-w-0 px-2 py-1.5">
                    {/* flex + min-w-0 внутри ячейки, а не на самой <td>:
                        display:flex на ячейке ломает раскладку таблицы. */}
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate">{row.name || row.sku}</span>
                      <span className="truncate font-mono text-[10px] text-muted-foreground">
                        {row.sku}
                      </span>
                    </div>
                  </td>
                  <td className="min-w-0 px-2 py-1.5 text-muted-foreground">
                    <div className="flex min-w-0 flex-col">
                      <span className="truncate font-mono text-[11px]">
                        {row.batchNumber ?? row.lotNo ?? '—'}
                      </span>
                      {row.supplier && (
                        <span className="truncate text-[10px]">{row.supplier}</span>
                      )}
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 tabular-nums">
                    {formatDate(row.expiresAt)}
                    {row.isEstimated && (
                      <span
                        className="ml-1 text-[9px] text-muted-foreground"
                        title="Срок проставлен оценкой, а не из документа поставки"
                      >
                        ≈
                      </span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right">
                    <span
                      className={
                        'rounded px-1.5 py-0.5 text-[10px] tabular-nums ' +
                        (STATUS_STYLE[row.status] ?? '')
                      }
                      title={STATUS_LABEL[row.status] ?? row.status}
                    >
                      {formatDaysLeft(row.daysLeft)}
                    </span>
                  </td>
                  <td className="px-2 py-1.5 text-right tabular-nums">
                    {row.qtyLeft.toLocaleString('ru-RU')}
                  </td>
                  <td
                    className="px-2 py-1.5 text-right tabular-nums"
                    title={
                      (row.noCost ? 'Проверьте остаток и базу НДС. ' : `Текущая себестоимость · ${formatMoney(row.unitCostKopecks, true)} ₽/шт. `) +
                      `Цена прихода этой партии: ${formatMoney(row.batchUnitCostKopecks, true)} ₽/шт`
                    }
                  >
                    {!row.noCost ? formatMoney(row.valueKopecks, showKopecks) : '—'}
                  </td>
                  {canEdit && <td className="px-2 py-1.5 text-right">
                    {busyId === row.batchId ? (
                      <Loader2 className="ml-auto h-3.5 w-3.5 animate-spin text-muted-foreground" />
                    ) : (
                      <button
                        type="button"
                        disabled={busyId !== null || row.noCost}
                        className="inline-flex items-center gap-1 text-[11px] text-muted-foreground transition hover:text-destructive"
                        title={row.noCost ? 'Проверьте остаток и базу НДС на складе' : 'Списать выбранную партию по причине «просрочка»'}
                        onClick={() => setConfirm(row)}
                      >
                        <PackageMinus className="h-3.5 w-3.5" /> Списать
                      </button>
                    )}
                  </td>}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {/* Усечение витрины — словами. Суммы в шапке при этом ПОЛНЫЕ: они
            считаются агрегатом по всем партиям, а не по показанным строкам. */}
        {data?.truncated && (
          <div className="border-t border-border/40 px-3 py-1.5 text-[11px] text-muted-foreground">
            Показаны первые {rows.length} партий из{' '}
            {data.totalCount.toLocaleString('ru-RU')} — сортировка по сроку, поэтому
            вверху самое срочное. Суммы и счётчики в шапке посчитаны по всем партиям.
          </div>
        )}
      </div>

      <AlertDialog open={canEdit && confirm !== null} onOpenChange={(o) => !o && setConfirm(null)}>
        <AlertDialogContent className="max-h-[92dvh] w-[min(94vw,460px)] overflow-y-auto">
          <AlertDialogHeader>
            <AlertDialogTitle>Списать выбранную партию?</AlertDialogTitle>
            <AlertDialogDescription className="break-words">
              {confirm && (
                <>
                  {confirm.name || confirm.sku} · {confirm.batchNumber || confirm.lotNo || 'без номера'}.
                  {' '}Годен до {formatDate(confirm.expiresAt)}.
                  {confirm.daysLeft >= 0 && <strong className="my-2 block text-amber-700 dark:text-amber-300">
                    Срок годности ещё не истёк. Проверьте дату и причину списания.
                  </strong>}
                  {' '}Со своего склада спишется {confirm.qtyLeft.toLocaleString('ru-RU')} шт.
                  {' '}В потери по причине «просрочка» войдёт {formatMoney(confirm.valueKopecks, true)} ₽
                  по средней стоимости на складе. Документ будет проведён сразу.
                  {' '}Отменить его можно через «Сторно» в журнале документов.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Отмена</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (!confirm) return;
                writeOff(confirm);
                setConfirm(null);
              }}
            >
              Списать
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

function SettingsForm({ config, onChange }: BlockSettingsFormProps) {
  const parsed = parseConfig(config);
  const set = <K extends keyof StockExpiryConfig>(key: K, value: StockExpiryConfig[K]) =>
    onChange({ ...parsed, [key]: value } as unknown as Record<string, unknown>);

  return (
    <div className="space-y-4">
      <SettingsSection label="Горизонт">
        <SettingsSegmented
          value={String(parsed.horizonDays)}
          onChange={(v) =>
            set('horizonDays', Number(v) as StockExpiryConfig['horizonDays'])
          }
          options={HORIZONS.map((h) => ({ value: String(h), label: `${h} дн.` }))}
          cols={4}
        />
      </SettingsSection>

      <SettingsSection label="Светофор">
        <SettingsSliderRow
          label="Красная зона, дней"
          value={parsed.criticalDays}
          min={0}
          max={90}
          onChange={(v) => set('criticalDays', v)}
        />
        <KopecksRow value={parsed.showKopecks} onChange={(v) => set('showKopecks', v)} />
      </SettingsSection>
    </div>
  );
}

export const StockExpiryBlock: BlockDef = {
  type: 'stock.expiry',
  displayName: 'Склад · Сроки годности',
  description:
    'Партии с истекающим сроком годности: светофор «просрочено / горит / скоро», деньги под риском и списание выбранной партии после подтверждения с причиной «просрочка». Горизонт 30–180 дней, порог красной зоны настраивается. Публикует «Деньги под риском».',
  category: 'tables',
  icon: CalendarClock,
  defaultSize: { w: 6, h: 7 },
  minSize: { w: 4, h: 4 },
  minContentSize: { w: 280, h: 180 },
  pages: ['warehouse', '*'],
  configSchema: StockExpiryConfigSchema,
  defaultConfig: () => StockExpiryConfigSchema.parse({}),
  SettingsForm,
  Render: RenderStockExpiry,
};
