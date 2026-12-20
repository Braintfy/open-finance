// PURPOSE: Блок «Ozon · ABC-анализ» — распределение оплат по группам A/B/C.

'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { Lock, PieChart } from 'lucide-react';
import { Card } from '@/components/ui/card';
import {
  PeriodPicker,
  resolveOzonPeriod,
  ozonPeriodToSearchParams,
  type PeriodPreset,
  type PeriodValue,
} from '@/components/blocks/period-picker';
import { useReportBlockLoading } from '@/components/blocks/use-block-loading';
import { OzonAccountSelector } from '@/components/marketplaces/ozon-account-selector';
import { formatPeriodKey, useBlockValuePublisher } from '@/lib/blocks/values';
import { useBlockPeriod } from '@/lib/blocks/use-block-period';
import { useOzonSyncListener } from '@/lib/blocks/use-ozon-sync-listener';
import type {
  BlockDef,
  BlockRenderProps,
  BlockSettingsFormProps,
} from '../types';
import type { OzonAbcResponse } from '@/app/api/marketplaces/ozon/abc/route';

export const OzonAbcBlockConfigSchema = z.object({
  accountId: z.string().nullable().default(null),
  periodPreset: z
    .enum(['today', 'yesterday', '7d', '14d', '30d', 'mtd', 'custom'])
    .default('30d'),
  customFrom: z.string().nullable().default(null),
  customTo: z.string().nullable().default(null),
});

function parseConfig(raw: unknown) {
  return OzonAbcBlockConfigSchema.parse(raw ?? {});
}

const GROUP_COLORS = {
  A: { bg: 'bg-emerald-100 dark:bg-emerald-950', text: 'text-emerald-700 dark:text-emerald-300', stripe: '#10b981' },
  B: { bg: 'bg-amber-100 dark:bg-amber-950', text: 'text-amber-700 dark:text-amber-300', stripe: '#f59e0b' },
  C: { bg: 'bg-rose-100 dark:bg-rose-950', text: 'text-rose-700 dark:text-rose-300', stripe: '#f43f5e' },
};

function RenderOzonAbc({ instance }: BlockRenderProps) {
  const config = useMemo(() => parseConfig(instance.config), [instance.config]);
  const {
    period,
    setOverride: setPeriodOverride,
    resetToGlobal: resetPeriodToGlobal,
    isOverride: isPeriodOverride,
    ready: periodReady,
  } = useBlockPeriod({
    instanceId: instance.id,
    configOverride: {
      preset: config.periodPreset,
      customFrom: config.customFrom ?? null,
      customTo: config.customTo ?? null,
    },
    defaultMode: 'global',
  });
  const setPeriod = useCallback(
    (next: PeriodValue) =>
      setPeriodOverride({
        preset: next.preset,
        customFrom: next.customFrom ?? null,
        customTo: next.customTo ?? null,
      }),
    [setPeriodOverride],
  );
  const [data, setData] = useState<OzonAbcResponse | null>(null);
  const [loading, setLoading] = useState(false);
  useReportBlockLoading(loading);
  const [error, setError] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchData = useCallback(async () => {
    if (!config.accountId) {
      setError('Подключите Ozon-магазин в настройках блока.');
      setData(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const range = resolveOzonPeriod(period.preset, period.customFrom, period.customTo);
      const params = ozonPeriodToSearchParams(range, { accountId: config.accountId });
      const res = await fetch(`/api/marketplaces/ozon/abc?${params}`);
      const json = await res.json();
      if (!mountedRef.current) return;
      if (res.ok && json.ok) setData(json as OzonAbcResponse);
      else {
        setError(json.error ?? `HTTP ${res.status}`);
        setData(null);
      }
    } catch (e) {
      if (!mountedRef.current) return;
      setData(null);
      setError(e instanceof Error ? e.message : 'Failed');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [config.accountId, period.preset, period.customFrom, period.customTo]);

  useEffect(() => {
    if (!periodReady) return;
    fetchData();
  }, [fetchData, periodReady]);

  useOzonSyncListener(fetchData);

  // Cell-binding source: A/B/C groups как primitives для биндинга в Excel-блоки.
  const aGroup = data?.groups.find((g) => g.label === 'A');
  const bGroup = data?.groups.find((g) => g.label === 'B');
  const cGroup = data?.groups.find((g) => g.label === 'C');
  const hasData = Boolean(data?.coverage.days);
  useBlockValuePublisher(instance.id, {
    value: hasData ? aGroup?.productCount ?? 0 : null,
    aRevenue: hasData ? Math.round((aGroup?.revenueRub ?? 0) * 100) : null,
    bRevenue: hasData ? Math.round((bGroup?.revenueRub ?? 0) * 100) : null,
    cRevenue: hasData ? Math.round((cGroup?.revenueRub ?? 0) * 100) : null,
    __labels:
      'value=Группа A (позиций),aRevenue=Оплаты группы A,' +
      'bRevenue=Оплаты группы B,cRevenue=Оплаты группы C',
    __money: 'aRevenue,bRevenue,cRevenue',
    __periodKey: formatPeriodKey(period),
  });

  return (
    <Card className="flex h-full flex-col overflow-auto p-3">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <PeriodPicker
          value={{ preset: period.preset as PeriodPreset, customFrom: period.customFrom, customTo: period.customTo }}
          onChange={setPeriod}
          compact
          collapsed
        />
        {isPeriodOverride && (
          <button
            type="button"
            onClick={resetPeriodToGlobal}
            className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded bg-amber-50 px-1.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200 transition hover:bg-amber-100 dark:bg-amber-950 dark:text-amber-300 dark:ring-amber-900"
            title="Локальный период этого блока. Клик — вернуться к периоду страницы."
          >
            <Lock className="h-2.5 w-2.5" />
            свой
          </button>
        )}
        {data && (data.coverage.days < data.coverage.requested || data.coverage.rejected > 0) && (
          <span className="text-[10px] text-amber-700 dark:text-amber-300">
            Дней с начислениями {data.coverage.days}/{data.coverage.requested}
            {data.coverage.rejected > 0 && ` · пропущено строк ${data.coverage.rejected}`}
          </span>
        )}
      </div>
      {error ? (
        <div className="flex flex-1 items-center justify-center text-center text-[12px] text-muted-foreground">
          {error}
        </div>
      ) : !data || data.totalRevenueRub === 0 ? (
        <div className="flex flex-1 items-center justify-center text-center text-[12px] text-muted-foreground">
          {loading ? 'Загрузка…' : hasData ? 'В загруженные дни оплат не было.' : 'Нет начислений за период. Запустите синхронизацию.'}
        </div>
      ) : (
        <div className="flex flex-1 flex-col gap-3 overflow-hidden">
          <div className="grid grid-cols-3 gap-2">
            {data.groups.map((g) => {
              const c = GROUP_COLORS[g.label];
              return (
                <div
                  key={g.label}
                  className={'min-w-0 rounded-lg p-2 [overflow-wrap:anywhere] ' + c.bg}
                >
                  <div className={'text-[10px] uppercase tracking-wider ' + c.text}>
                    Группа {g.label}
                  </div>
                  <div className={'text-lg font-semibold tabular-nums ' + c.text}>
                    {g.sharePct.toFixed(1)}%
                  </div>
                  <div className="text-[10px] text-muted-foreground">
                    Позиций {g.productCount} ·{' '}
                    {Math.round(g.revenueRub).toLocaleString('ru-RU')} ₽
                  </div>
                </div>
              );
            })}
          </div>
          <div className="min-h-0 flex-1 overflow-auto rounded-md border border-border/40">
            <table className="w-full text-[11px]">
              <thead className="sticky top-0 bg-card">
                <tr className="text-left text-muted-foreground">
                  <th className="px-2 py-1.5 font-medium">Артикул / Товар</th>
                  <th className="px-2 py-1.5 text-right font-medium" title="Оплаты покупателей по дате начисления до вычета возвратов">Оплаты</th>
                  <th className="px-2 py-1.5 text-right font-medium">% накоп.</th>
                  <th className="px-2 py-1.5 text-center font-medium">Группа</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/40">
                {data.rows.slice(0, 100).map((r) => {
                  const c = GROUP_COLORS[r.group];
                  return (
                    <tr key={r.offerId} className="hover:bg-accent/20">
                      <td className="px-2 py-1.5">
                        <div className="font-medium">{r.name ?? r.offerId}</div>
                        <div className="font-mono text-[10px] text-muted-foreground">
                          {r.offerId}
                        </div>
                      </td>
                      <td className="px-2 py-1.5 text-right tabular-nums">
                        {Math.round(r.revenueRub).toLocaleString('ru-RU')} ₽
                      </td>
                      <td className="px-2 py-1.5 text-right tabular-nums text-muted-foreground">
                        {r.cumulativeSharePct.toFixed(1)}%
                      </td>
                      <td className="px-2 py-1.5 text-center">
                        <span
                          className={
                            'rounded-full px-2 py-0.5 text-[10px] font-semibold ' +
                            c.bg +
                            ' ' +
                            c.text
                          }
                        >
                          {r.group}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Card>
  );
}

function SettingsForm({ config, onChange }: BlockSettingsFormProps) {
  const parsed = parseConfig(config);
  return (
    <div className="space-y-4">
      <OzonAccountSelector
        value={parsed.accountId}
        onChange={(id) =>
          onChange({ ...parsed, accountId: id } as unknown as Record<string, unknown>)
        }
      />
      <PeriodPicker
        value={{
          preset: parsed.periodPreset as PeriodPreset,
          customFrom: parsed.customFrom,
          customTo: parsed.customTo,
        }}
        onChange={(v) =>
          onChange({
            ...parsed,
            periodPreset: v.preset,
            customFrom: v.customFrom ?? null,
            customTo: v.customTo ?? null,
          } as unknown as Record<string, unknown>)
        }
      />
    </div>
  );
}

export const UnitOzonAbcBlock: BlockDef = {
  type: 'unit.ozon-abc',
  displayName: 'Ozon · ABC-анализ',
  description: 'Группы артикулов по сумме оплат покупателей до вычета возвратов.',
  category: 'tables',
  icon: PieChart,
  defaultSize: { w: 8, h: 7 },
  minSize: { w: 4, h: 5 },
  pages: ['marketplaces-ozon-dashboard', '*'],
  configSchema: OzonAbcBlockConfigSchema,
  defaultConfig: () => OzonAbcBlockConfigSchema.parse({}),
  SettingsForm,
  Render: RenderOzonAbc,
};
