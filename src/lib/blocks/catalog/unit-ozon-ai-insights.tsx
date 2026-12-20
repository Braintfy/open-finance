// PURPOSE: Local Ozon observations, an opt-in AI analysis and shop-specific report history.
'use client';

import { selectOzonShop } from '@/lib/marketplaces/ozon/shop-selection';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Sparkles, RefreshCw, ChevronDown, ChevronRight, BarChart3, ListChecks, History } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { PeriodPicker, resolveOzonPeriod, ozonPeriodToSearchParams } from '@/components/blocks/period-picker';
import { useOzonSyncListener } from '@/lib/blocks/use-ozon-sync-listener';
import { usePagePeriod } from '@/lib/blocks/page-period-context';
import { ozonPeriodOverride, ozonPeriodPatch, OZON_MAX_PERIOD_DAYS } from '@/lib/blocks/analytics-period';
import { useReportBlockLoading } from '@/components/blocks/use-block-loading';
import { useMarketplaceAccounts } from '@/lib/marketplaces/use-accounts';
import { OzonAccountSelector } from '@/components/marketplaces/ozon-account-selector';
import { useBlockValuePublisher, formatPeriodKey } from '@/lib/blocks/values';
import { useBlockPeriod } from '@/lib/blocks/use-block-period';
import { InsightCard } from '@/components/unit-economics/ozon-insight-card';
import { renderInlineMd } from '@/components/unit-economics/inline-md';
import { OzonAiInsightsDialog } from '@/components/unit-economics/ozon-ai-insights-dialog';
import {
  OzonAiInsightsBlockConfigSchema,
  parseOzonAiInsightsConfig,
  generateAllInsights,
  computeInsightMetrics,
  buildInsightTabs,
  filterInsightsByTab,
  ozonInsightSnapshot,
  reportPeriodKey,
  reportPeriodLabel,
  reportTimeLabel,
  type AiInsightReport,
  type InsightMetric,
  type MetricTone,
  type OzonAiInsightsBlockConfig,
} from './unit-ozon-ai-insights-types';
import type {
  BlockDef,
  BlockRenderProps,
  BlockSettingsFormProps,
} from '../types';
import type { OzonKpiResponse } from '@/app/api/marketplaces/ozon/kpi/route';
import type { OzonAnalyticsResponse } from '@/app/api/marketplaces/analytics/ozon/route';

const METRIC_TONE_CLS: Record<MetricTone, string> = {
  good: 'text-emerald-700 dark:text-emerald-300',
  warning: 'text-amber-700 dark:text-amber-300',
  danger: 'text-rose-700 dark:text-rose-300',
  neutral: 'text-foreground',
};

/** Раскрываемый модуль внутри блока. */
function Module({
  title,
  icon: Icon,
  count,
  open,
  onToggle,
  children,
}: {
  title: string;
  icon: typeof BarChart3;
  count?: number;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-md border border-border/60">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex w-full items-center gap-1.5 rounded-md px-2.5 py-1.5 text-left hover:bg-accent/40"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        )}
        <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <span className="text-[12px] font-medium">{title}</span>
        {count !== undefined && (
          <span className="ml-auto rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground tabular-nums">
            {count}
          </span>
        )}
      </button>
      {open && <div className="space-y-2 border-t border-border/50 p-2">{children}</div>}
    </div>
  );
}

function MetricTile({ metric }: { metric: InsightMetric }) {
  return (
    <div className="min-w-0 rounded-md border border-border/50 bg-card px-2 py-1.5">
      <div className="text-[11px] text-muted-foreground" title={metric.label}>
        {metric.label}
      </div>
      <div className={'text-[14px] font-semibold tabular-nums ' + METRIC_TONE_CLS[metric.tone ?? 'neutral']}>
        {metric.value}
      </div>
      {metric.hint && (
        <div className="truncate text-[10px] text-muted-foreground/80" title={metric.hint}>
          {metric.hint}
        </div>
      )}
    </div>
  );
}

function RenderOzonAiInsights({ instance, onConfigChange }: BlockRenderProps) {
  const config = useMemo(() => parseOzonAiInsightsConfig(instance.config), [instance.config]);
  const { period, ready, isOverride, setOverride, resetToGlobal } = useBlockPeriod({
    instanceId: instance.id,
    configMode: config.periodMode,
    configOverride: ozonPeriodOverride(config, '30d'),
    onConfigChange: (next) => onConfigChange?.({ ...config, ...ozonPeriodPatch(next) }),
  });
  const range = resolveOzonPeriod(period.preset, period.customFrom, period.customTo);
  const { scope } = usePagePeriod();
  const shops = useMarketplaceAccounts({ marketplace: 'ozon' });
  const accountId = shops.error ? null : selectOzonShop(shops.accounts, config.accountId)?.id;
  const [loaded, setLoaded] = useState(false);
  useReportBlockLoading(shops.loading || (!!accountId && !loaded));
  return (
    <Card className="h-full min-w-0 space-y-2 overflow-y-auto p-3 text-xs [overflow-wrap:anywhere]">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <PeriodPicker
          value={period}
          onChange={(v) => setOverride({
            preset: v.preset, customFrom: v.customFrom ?? null, customTo: v.customTo ?? null,
          })}
          maxDays={OZON_MAX_PERIOD_DAYS}
          compact
          collapsed
        />
        {isOverride && (
          <Button size="sm" variant="outline" onClick={resetToGlobal}>
            Вернуть период страницы
          </Button>
        )}
      </div>
      {!ready || shops.loading ? (
        <p role="status">Загружаем магазин и период…</p>
      ) : shops.error ? (
        <p role="status">Список магазинов недоступен. <button type="button" className="underline" onClick={() => void shops.reload()}>Повторить</button></p>
      ) : !accountId ? (
        <p>Выберите магазин Ozon в настройках блока.</p>
      ) : (
        <InsightsPanel
          key={JSON.stringify([scope, instance.id, accountId, reportPeriodKey(range)])}
          setLoaded={setLoaded}
          blockId={instance.id}
          accountId={accountId}
          range={range}
          periodKey={formatPeriodKey(period)}
          config={config}
          onConfigChange={onConfigChange}
        />
      )}
    </Card>
  );
}

type Data = {
  kpi: OzonKpiResponse;
  analytics: OzonAnalyticsResponse;
  updated: string;
};

function InsightsPanel({
  blockId, accountId, range, periodKey, config, onConfigChange, setLoaded,
}: {
  setLoaded: (value: boolean) => void;
  blockId: string;
  accountId: string;
  range: ReturnType<typeof resolveOzonPeriod>;
  periodKey: string;
  config: OzonAiInsightsBlockConfig;
  onConfigChange: BlockRenderProps['onConfigChange'];
}) {
  const [data, setData] = useState<Data | null>(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [aiOpen, setAiOpen] = useState(false);
  const loading = !data && !failed;
  useEffect(() => { if (!loading) setLoaded(true); }, [loading, setLoaded]);
  const refresh = useCallback(() => {
    setAiOpen(false);
    setData(null);
    setFailed(false);
    setReload((n) => n + 1);
  }, []);
  useOzonSyncListener(refresh);

  const params = ozonPeriodToSearchParams(range, { accountId }).toString();
  const { fromDate, toDateExclusive } = range;
  useEffect(() => {
    const ctrl = new AbortController();
    const timeout = setTimeout(() => {
      ctrl.abort();
      setFailed(true);
    }, 30000);
    const opts = { signal: ctrl.signal, cache: 'no-store' as const };
    async function load() {
      const [k, a] = await Promise.all([
        fetch('/api/marketplaces/ozon/kpi?' + params + '&compareMode=previous', opts),
        fetch('/api/marketplaces/analytics/ozon?' + params, opts),
      ]);
      if (!k.ok || !a.ok) throw new Error();
      const kpi: OzonKpiResponse = await k.json();
      const analytics: OzonAnalyticsResponse = await a.json();
      if (!kpi.ok || !analytics.ok || !kpi.coverage || !kpi.current || !kpi.previousCoverage ||
          !kpi.previous || !kpi.previousRange || !analytics.coverage || !analytics.totals ||
          !Array.isArray(analytics.rows) || [kpi.period, analytics.period].some(
            (p) => p?.fromDate !== fromDate || p.toDateExclusive !== toDateExclusive,
          )) throw new Error();
      if (!ctrl.signal.aborted) setData({ kpi, analytics, updated: new Date().toISOString() });
    }
    load().catch(() => { if (!ctrl.signal.aborted) setFailed(true); }).finally(() => clearTimeout(timeout));
    return () => {
      clearTimeout(timeout);
      ctrl.abort();
    };
  }, [params, fromDate, toDateExclusive, reload]);

  const [historyVersion, setHistoryVersion] = useState(0);
  const [reports, setReports] = useState<AiInsightReport[] | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteFailed, setDeleteFailed] = useState(false);
  const scope = new URLSearchParams({ blockId, accountId }).toString();
  const historyPath = '/api/marketplaces/ozon/ai-insights/reports';

  function refreshHistory() {
    setReports(null);
    setHistoryError(false);
    setConfirmId(null);
    setHistoryVersion((n) => n + 1);
  }

  useEffect(() => {
    const ctrl = new AbortController();
    async function load() {
      const res = await fetch(historyPath + '?' + scope, { signal: ctrl.signal, cache: 'no-store' });
      if (!res.ok) throw new Error();
      const body = await res.json();
      if (!body.ok || !Array.isArray(body.reports)) throw new Error();
      if (!ctrl.signal.aborted) setReports(body.reports);
    }
    load().catch(() => { if (!ctrl.signal.aborted) setHistoryError(true); });
    return () => ctrl.abort();
  }, [scope, historyVersion]);

  async function deleteReport(id: string) {
    if (id !== confirmId || deleting) return;
    setDeleting(true);
    setDeleteFailed(false);
    try {
      const result = await fetch(historyPath + '/' + encodeURIComponent(id) + '?' + scope, {
        method: 'DELETE',
      });
      if (!result.ok) throw new Error();
      refreshHistory();
    } catch {
      setDeleteFailed(true);
    } finally {
      setDeleting(false);
    }
  }

  const { snapshot, insights, metrics } = useMemo(() => data ? {
    snapshot: ozonInsightSnapshot(data.kpi, data.analytics),
    insights: generateAllInsights(data.kpi, data.analytics),
    metrics: computeInsightMetrics(data.kpi, data.analytics),
  } : { snapshot: null, insights: [], metrics: [] }, [data]);
  const tabs = buildInsightTabs(insights);
  const active = tabs.some((t) => t.key === config.insightTab) ? config.insightTab : 'all';
  useBlockValuePublisher(blockId, {
    value: snapshot ? insights.length : null,
    criticalCount: snapshot ? insights.filter((i) => i.type === 'danger').length : null,
    aiReports: reports?.length ?? null,
    __labels: 'value=Выводов,criticalCount=Критических,aiReports=Отчётов ИИ',
    __periodKey: periodKey,
    __aiContext: null,
  });

  function moduleProps(key: string, initial = true) {
    const open = config.expandedModules[key] ?? initial;
    return {
      open,
      onToggle: () => onConfigChange?.({
        ...config, expandedModules: { ...config.expandedModules, [key]: !open },
      }),
    };
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        <div className="mr-auto">
          <div className="font-medium">{reportPeriodLabel(reportPeriodKey(range))}</div>
          <div className="text-[11px] text-muted-foreground">
            {data ? 'Сводка без ИИ · ' + reportTimeLabel(data.updated) : 'Сводка без ИИ'}
          </div>
        </div>
        <Button size="sm" variant="outline" disabled={loading} onClick={refresh}
          title="Обновить сводку" aria-label="Обновить сводку">
          <RefreshCw aria-hidden className={'size-3.5 ' + (loading ? 'animate-spin' : '')} />
        </Button>
        <Button size="sm" disabled={!snapshot} onClick={() => setAiOpen(true)}>
          <Sparkles aria-hidden className="size-3.5" /> Спросить ИИ
        </Button>
      </div>
      {loading && <p role="status">Сверяем оплаты и возвраты с таблицей товаров…</p>}
      {failed && <p role="alert">Не удалось загрузить показатели. Обновите сводку.</p>}
      {data && !snapshot && (
        <div role="status" className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/5 p-2">
          <b>{insights[0]?.title}</b>
          <p>{insights[0]?.description}</p>
          <p>Анализ ИИ будет доступен после сверки.</p>
        </div>
      )}
      {snapshot && (
        <>
          {snapshot.inProgress && (
            <p className="text-muted-foreground">Период ещё не завершён. Данные предварительные.</p>
          )}
          {config.showMetrics && (
            <Module title="Показатели" icon={BarChart3} {...moduleProps('metrics')}>
              <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8rem),1fr))] gap-1.5">
                {metrics.map((m) => <MetricTile key={m.key} metric={m} />)}
              </div>
              {!snapshot.ads && <p className="text-muted-foreground">Расходы на рекламу и ДРР не подтверждены.</p>}
            </Module>
          )}
          <Module title="Выводы по данным магазина" icon={ListChecks} count={insights.length} {...moduleProps('auto')}>
            {tabs.length > 1 && (
              <div className="flex flex-wrap gap-1">
                {tabs.map((tab) => (
                  <button key={tab.key} type="button" aria-pressed={active === tab.key}
                    onClick={() => onConfigChange?.({ ...config, insightTab: tab.key })}
                    className={'min-h-7 rounded-md px-2 text-[11px] ' + (active === tab.key
                      ? 'bg-primary text-primary-foreground' : 'bg-muted hover:bg-accent')}>
                    {tab.label} {tab.count}
                  </button>
                ))}
              </div>
            )}
            {filterInsightsByTab(insights, active).map((fact, i) => (
              <div key={i} className="space-y-0.5 rounded-md bg-muted/40 p-2">
                <div className="font-medium">{fact.title}</div>
                <p className="leading-relaxed text-muted-foreground">{fact.description}</p>
              </div>
            ))}
          </Module>
        </>
      )}
      <Module title="Сохранённые отчёты ИИ" icon={History} count={reports?.length} {...moduleProps('reports', false)}>
        {historyError ? (
          <p role="alert">Не удалось открыть историю. <Button size="sm" variant="outline"
            onClick={refreshHistory}>Повторить</Button></p>
        ) : !reports ? (
          <p role="status">Загружаем историю…</p>
        ) : !reports.length ? (
          <p>У этого магазина пока нет сохранённых отчётов в блоке.</p>
        ) : (
          <>
            <p className="text-muted-foreground">Все периоды этого магазина. Сохранённые выводы ИИ могут устареть.</p>
            {reports.map((report) => (
              <details key={report.id} className="space-y-2 rounded-md border p-2"
                onToggle={(event) => {
                  if (!event.currentTarget.open && confirmId === report.id) setConfirmId(null);
                }}>
                <summary className="cursor-pointer leading-relaxed">
                  <span className="font-medium">{reportPeriodLabel(report.periodKey)}</span>
                  <div className="text-[11px] text-muted-foreground">
                    Сохранено {reportTimeLabel(report.createdAt)}{report.model && ' · ' + report.model}
                  </div>
                </summary>
                {report.summary && <p>{renderInlineMd(report.summary)}</p>}
                {report.insights.map((ins, i) => <InsightCard key={i} insight={ins} />)}
                {confirmId === report.id ? (
                  <div className="space-y-2">
                    <p>Удалить этот отчёт без возможности восстановления?</p>
                    {deleteFailed && <p role="alert">Не удалось удалить отчёт. Повторите попытку.</p>}
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="outline" disabled={deleting} onClick={() => setConfirmId(null)}>
                        Отмена
                      </Button>
                      <Button size="sm" variant="destructive" disabled={deleting} onClick={() => deleteReport(report.id)}>
                        {deleting ? 'Удаляем…' : 'Удалить'}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <Button size="sm" variant="outline" disabled={deleting} onClick={() => {
                    setDeleteFailed(false);
                    setConfirmId(report.id);
                  }}>
                    Удалить отчёт
                  </Button>
                )}
              </details>
            ))}
          </>
        )}
      </Module>
      {aiOpen && snapshot && (
        <OzonAiInsightsDialog open onOpenChange={setAiOpen} blockId={blockId}
          accountId={accountId} snapshot={snapshot} onSaved={refreshHistory} />
      )}
    </>
  );
}

function SettingsForm({ config, onChange }: BlockSettingsFormProps) {
  const parsed = parseOzonAiInsightsConfig(config);
  const page = usePagePeriod();
  const own = ozonPeriodOverride(parsed, '30d');
  return (
    <div className="space-y-4">
      <OzonAccountSelector
        value={parsed.accountId}
        onChange={(id) => onChange({ ...parsed, accountId: id })}
        showPerfStatus
      />
      <div className="space-y-2 text-xs">
        <p>{own ? 'У блока свой период' : 'Используется период страницы'}</p>
        <PeriodPicker
          value={own ?? page.value}
          maxDays={OZON_MAX_PERIOD_DAYS}
          onChange={(v) => onChange({ ...parsed, ...ozonPeriodPatch(v) })}
        />
        {own && (
          <Button size="sm" variant="outline" onClick={() => onChange({ ...parsed, ...ozonPeriodPatch(null) })}>
            Вернуть период страницы
          </Button>
        )}
      </div>
      <label className="flex items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-xs">
        Показывать показатели
        <Switch checked={parsed.showMetrics} onCheckedChange={(on) => onChange({ ...parsed, showMetrics: on })} />
      </label>
    </div>
  );
}

export const UnitOzonAiInsightsBlock: BlockDef = {
  type: 'unit.ozon-ai-insights',
  displayName: 'Ozon · Выводы и отчёты ИИ',
  description:
    'Оплаты, возвраты и реклама по данным магазина. Отчёты ИИ создаются по запросу.',
  category: 'custom',
  icon: Sparkles,
  defaultSize: { w: 6, h: 7 },
  minSize: { w: 4, h: 4 },
  pages: ['marketplaces-ozon-dashboard', '*'],
  configSchema: OzonAiInsightsBlockConfigSchema,
  defaultConfig: () => OzonAiInsightsBlockConfigSchema.parse({}),
  SettingsForm,
  Render: RenderOzonAiInsights,
};
