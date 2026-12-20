// PURPOSE: Last sync status and real per-store Ozon report coverage. No raw API errors.

'use client';

import { useMemo } from 'react';
import Link from 'next/link';
import { Activity, AlertTriangle, CheckCircle2, ChevronDown } from 'lucide-react';
import { z } from 'zod';
import { Card } from '@/components/ui/card';
import { useBlockValuePublisher } from '@/lib/blocks/values';
import { sellerState, perfState, healthComplete, healthLabels, healthValues } from '@/lib/marketplaces/ozon/health-values';
import { isStale, moscowTime, periodLabel } from '@/lib/marketplaces/ozon/stock-analytics';
import type { OzonDataHealthResponse } from '@/app/api/marketplaces/ozon/data-health/route';
import { StockAccountSetting, StockNotice, StockReload, useStockData } from './unit-ozon-stock-clusters';
import type { BlockDef, BlockRenderProps, BlockSettingsFormProps } from '../types';

export const OzonDataHealthBlockConfigSchema = z.object({
  accountId: z.string().nullable().default(null),
});

type Account = OzonDataHealthResponse['accounts'][number];

const warning = 'text-amber-700 dark:text-amber-300';
const ok = 'text-emerald-700 dark:text-emerald-300';
const shortDate = (s: string) => s.slice(5).split('-').reverse().join('.');

function Coverage({ label, report }: { label: string; report: Account['accruals'] }) {
  const summary = (
    <>
      <span className="min-w-0">{label}</span>
      <span className="ml-auto whitespace-nowrap font-medium tabular-nums">{report.days} из {report.expected}</span>
    </>
  );
  if (!report.gaps.length) {
    return <div className="flex items-center gap-1 py-1 pr-4">{summary}</div>;
  }
  return (
    <details className={`group ${warning}`}>
      <summary className="flex cursor-pointer items-center gap-1 rounded py-1 hover:underline">
        {summary}<ChevronDown size={12} aria-hidden className="shrink-0 group-open:rotate-180" />
      </summary>
      <p className="pb-1 text-[11px] text-muted-foreground">
        Нет данных за {report.gaps.map(({ from, to }) =>
          from === to ? shortDate(from) : `${shortDate(from)}–${shortDate(to)}`).join(', ')}
      </p>
    </details>
  );
}

function MonthReports({ month }: { month: Account['realization'] }) {
  if (!month) return <p className={warning}>Нет сведений о документах за прошлый месяц.</p>;
  const label = new Date(month.period.fromDate + 'T00:00:00Z').toLocaleDateString('ru-RU', {
    month: 'long', year: 'numeric', timeZone: month.period.timezone,
  });
  const issue = month.invalid ? 'Не удалось подтвердить состав отчётов' :
    month.refreshFailed ? 'Не удалось обновить документы' :
    month.stale ? 'Пора обновить документы' : null;
  return (
    <div className="min-w-0 rounded-md bg-muted/40 px-2 py-1.5">
      <h4 className="font-medium">Документы · {label}</h4>
      <Coverage label="Реализация, оба отчёта" report={month.paired} />
      <Coverage label="Баланс Ozon" report={month.balance} />
      {issue && <p className={warning}>{issue}</p>}
      {month.checkedAt && (
        <p className="text-[11px] text-muted-foreground">Данные от {moscowTime(month.checkedAt)}</p>
      )}
    </div>
  );
}

function SyncDetails({ account: a, checkedAt }: { account: Account; checkedAt: string }) {
  const scope = a.runScope === 'full' ? 'Все включённые этапы' :
    a.runScope === 'single' ? 'Один этап' : a.runScope === 'selection' ? 'Выборочные этапы' :
      a.runScope === 'none' ? 'Нет завершённых этапов' : 'Синхронизация';
  const problem = a.lastSyncStatus === 'partial' ? 'Частичная загрузка' :
    a.lastSyncStatus === 'error' ? 'Ошибка загрузки' : !a.sellerOk || !a.perfOk ? 'Проверить API' :
      a.stockStale ? 'Проверить остатки' : null;
  const api = [
    { name: 'Seller', ok: a.sellerOk, label: sellerState(a), when: a.hasSellerStage && a.lastSyncStatus !== 'error' ? a.lastSyncAt : null },
    { name: 'Performance', ok: a.perfOk, label: perfState(a), when: a.perfLastSyncAt },
  ];
  return (
    <details className="group text-[11px]">
      <summary className="flex cursor-pointer items-center gap-2 rounded py-1 hover:underline">
        <span className="min-w-0">
          {scope}{problem && <span className={warning}> · {problem}</span>} · API и остатки
        </span>
        <ChevronDown size={14} aria-hidden className="ml-auto shrink-0 group-open:rotate-180" />
      </summary>
      {a.latestJobAt && <p className="text-muted-foreground">Последний запуск завершён {moscowTime(a.latestJobAt)}</p>}
      {api.map((item) => (
        <div key={item.name} className="flex flex-wrap items-center gap-x-1 py-0.5">
          <strong className="font-medium">{item.name}</strong>
          <span className={item.ok ? ok : warning}>{item.label}</span>
          {item.when && <span className="text-muted-foreground">· {moscowTime(item.when)}</span>}
        </div>
      ))}
      {a.warnings.length > 0 && <p className={warning}>Этапов с замечаниями · {a.warnings.length}</p>}
      <div className="flex flex-wrap gap-x-3 text-muted-foreground">
        {(['fbo', 'fbs'] as const).map((key) => {
          const when = a[key];
          const old = when && isStale(when, new Date(checkedAt));
          return (
            <span key={key} className={old || (!when && a.stockStale) ? warning : ''}>
              Остатки {key.toUpperCase()} · {when ? moscowTime(when) : 'нет строк'}{old && ' · старше суток'}
            </span>
          );
        })}
      </div>
    </details>
  );
}

function AccountHealth({ account: a, data }: { account: Account; data: OzonDataHealthResponse }) {
  const complete = healthComplete(a);
  return (
    <section className="space-y-1 px-2.5 py-1.5">
      <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <h3 className="min-w-0 font-semibold">{a.name}</h3>
        <span className={`inline-flex items-center gap-1 text-[11px] ${complete ? ok : warning}`}>
          {complete ? <CheckCircle2 size={13} aria-hidden /> : <AlertTriangle size={13} aria-hidden />}
          {complete ? 'Без пропусков' : 'Стоит проверить'}
        </span>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-1.5">
        <MonthReports month={a.realization} />
        <div className="min-w-0 rounded-md bg-muted/40 px-2 py-1.5">
          <h4 className="font-medium tabular-nums">Последние {a.accruals.expected} дн. · {periodLabel(data.period)}</h4>
          <Coverage label="Начисления в рублях" report={a.accruals} />
          <Coverage label="Расходы Performance" report={a.expense} />
          {!!a.invalidCurrency?.length && (
            <p className={`text-[11px] ${warning}`}>Другая валюта или без валюты · {a.invalidCurrency.map(shortDate).join(', ')}</p>
          )}
          {a.ads.days > a.expense.days && (
            <p className="text-[11px] text-muted-foreground">
              Ещё {a.ads.days - a.expense.days} дн. только с данными CPC или CPO.
            </p>
          )}
        </div>
      </div>
      <SyncDetails account={a} checkedAt={data.checkedAt} />
    </section>
  );
}

function RenderOzonDataHealth({ instance }: BlockRenderProps) {
  const config = useMemo(() => OzonDataHealthBlockConfigSchema.parse(instance.config ?? {}), [instance.config]);
  const params = new URLSearchParams();
  if (config.accountId !== null) params.set('accountId', config.accountId);
  const request = useStockData<OzonDataHealthResponse>(`/api/marketplaces/ozon/data-health?${params}`);
  const data = request.loading ? undefined : request.data;
  const accounts = data?.accounts ?? [];
  useBlockValuePublisher(instance.id, { ...healthValues(accounts), __labels: healthLabels });
  return (
    <Card className="h-full min-w-0 overflow-auto text-xs [overflow-wrap:anywhere]">
      <div className="flex items-center justify-between gap-1 border-b border-border/60 px-2.5 py-1">
        <h3 className="font-medium">Дней с данными · МСК</h3>
        <StockReload {...request} />
      </div>
      {!data || !accounts.length ? <StockNotice {...request} /> : (
        <>
          <div className="divide-y divide-border/60">
            {accounts.map((account) => <AccountHealth key={account.id} account={account} data={data} />)}
          </div>
          <div className="space-y-1 border-t border-border/60 px-3 py-2 text-[11px] text-muted-foreground">
            <p>Суммы проверяются в сверке с Ozon. В день без данных могло не быть операций или загрузки.</p>
            <div className="flex flex-wrap justify-between gap-2">
              <span>Запрос к базе · {moscowTime(data.checkedAt)} МСК</span>
              <Link href="/app/settings/integrations" className="font-medium text-blue-700 hover:underline dark:text-blue-300">
                Интеграции
              </Link>
            </div>
          </div>
        </>
      )}
    </Card>
  );
}

function SettingsForm({ config, onChange }: BlockSettingsFormProps) {
  const parsed = OzonDataHealthBlockConfigSchema.parse(config ?? {});
  return <StockAccountSetting value={parsed.accountId} onChange={(accountId) => onChange({ ...parsed, accountId })} />;
}

export const UnitOzonDataHealthBlock: BlockDef = {
  type: 'unit.ozon-data-health',
  displayName: 'Ozon · Состояние данных',
  description: 'Документы прошлого месяца, начисления и расходы за 30 полных дней, синхронизация и остатки по магазинам.',
  category: 'stats',
  icon: Activity,
  defaultSize: { w: 6, h: 4 },
  minSize: { w: 4, h: 3 },
  pages: ['marketplaces-ozon-dashboard', '*'],
  configSchema: OzonDataHealthBlockConfigSchema,
  defaultConfig: () => OzonDataHealthBlockConfigSchema.parse({}),
  SettingsForm,
  Render: RenderOzonDataHealth,
};
