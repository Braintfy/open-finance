// PURPOSE: Read-only, month-scoped cross-check of Ozon seller accruals, reports and balance.
'use client';

import { useEffect, useRef, useState } from 'react';
import { CircleAlert, CircleCheck, RefreshCw, Scale } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger,
} from '@/components/ui/dialog';
import Link from 'next/link';
import { useStockChangedListener } from '@/lib/blocks/use-stock-changed';
import { warehouseCostsHref, warehouseOzonHref } from '@/lib/stock/cost-window';
import type { OzonSettlement } from '@/lib/marketplaces/ozon/settlement-query';
import { addMonths, isIsoDate, lastDayOfMonth, monthOf, mskDayOf } from '@/lib/metrics/period';

type Props = { accountId: string | null; month: string };
type State = { loading: true } | { loading: false; error: string } | { loading: false; data: OzonSettlement };
type Amount = number | null;
const warning = 'text-amber-800 dark:text-amber-300';
const integer = new Intl.NumberFormat('ru-RU');
const monthName = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' });

function date(iso: string) {
  return iso.split('-').reverse().join('.');
}

// Reconciliation always shows exact kopecks. Rounding can hide a failed control.
function money(value: Amount) {
  if (value === null || !Number.isSafeInteger(value)) return '—';
  const rubles = integer.format(Math.trunc(Math.abs(value) / 100));
  const kopecks = String(Math.abs(value) % 100).padStart(2, '0');
  return (value < 0 ? '−' : value > 0 ? '+' : '') + rubles + ',' + kopecks + ' ₽';
}

function difference(value: Amount, expected: Amount) {
  return value == null || expected == null ? null : value - expected;
}

function count(value: number, expected: number | null) {
  return integer.format(value) + (expected === null ? '' : ' из ' + integer.format(expected));
}

function sumAmounts(values: number[]) {
  return values.reduce((total, amount) => total + amount, 0);
}

type Line = {
  label: string;
  hint?: string;
  left: Amount;
  right: Amount;
  sum: Amount;
  control: Amount;
  gap: Amount;
  issue?: boolean;
  total?: boolean;
};

/** A single accessible table, with a compact two-column layout for narrow screens. */
function Ledger({ caption, headings, lines }: {
  caption: string;
  headings: [string, string];
  lines: Line[];
}) {
  const columns = [...headings, 'Итог', 'Баланс Ozon', 'Разница'];
  return (
    <table className="block w-full table-fixed rounded-lg border text-xs md:table">
      <caption className="sr-only">{caption}</caption>
      <thead className="sr-only md:not-sr-only md:table-header-group">
        <tr className="border-b bg-muted/50 text-muted-foreground">
          <th scope="col" className="w-[24%] p-2 text-left font-medium">Статья</th>
          {columns.map((column) => (
            <th key={column} scope="col" className="px-1.5 py-2 text-right font-medium">{column}</th>
          ))}
        </tr>
      </thead>
      <tbody className="block divide-y md:table-row-group">
        {lines.map((line, i) => (
          <tr key={i} className={'grid min-w-0 grid-cols-2 items-center gap-x-2 gap-y-1.5 p-2.5 md:table-row ' +
            (line.total ? 'bg-muted/60 font-semibold' : line.issue ? 'bg-amber-500/5' : '')}>
            <th scope="row" className="min-w-0 text-left font-medium md:p-2">
              {line.label}
              {line.hint && (
                <span className={'mt-0.5 block text-[11px] font-normal ' + (line.issue ? warning : 'text-muted-foreground')}>
                  {line.hint}
                </span>
              )}
            </th>
            {[line.left, line.right, line.sum, line.control, line.gap].map((amount, j) => (
              <td key={columns[j]} className={
                'min-w-0 tabular-nums md:px-1.5 md:py-2 md:text-right ' +
                (j === 2 ? 'col-start-2 row-start-1 text-right font-semibold ' : j === 1 || j === 4 ? 'text-right ' : '') +
                (j === 4 && amount ? warning + ' font-semibold' : '')
              }>
                <span aria-hidden className="block text-[11px] font-normal text-muted-foreground md:hidden">
                  {columns[j]}
                </span>
                {money(amount)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Amounts({ items }: { items: [string, Amount, boolean?][] }) {
  return (
    <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-2">
      {items.map(([label, amount, highlight]) => (
        <div key={label} className="min-w-0 rounded-lg bg-muted/50 px-3 py-2">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className={'mt-0.5 font-semibold tabular-nums ' + (highlight && amount ? warning : '')}>
            {money(amount)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Goods({ data }: { data: OzonSettlement }) {
  const { balance, check } = data;
  const { sales, returns } = check;
  const fields = [
    ['paid', 'Оплаты покупателей'],
    ['bonus', 'Баллы за скидки'],
    ['partners', 'Партнёрские компенсации'],
    ['fee', 'Комиссия за продажу'],
    ['net', 'За товары с учётом комиссии'],
  ] as const;
  const lines = fields.map(([key, label]): Line => {
    const sum = sales[key] + returns[key];
    const control = balance ? balance.sales[key] + balance.returns[key] : null;
    const mismatch = balance && (balance.sales[key] !== sales[key] || balance.returns[key] !== returns[key]);
    return {
      label, left: sales[key], right: returns[key], sum, control, gap: difference(sum, control),
      total: key === 'net',
      issue: !!mismatch,
      hint: mismatch ? 'В балансе по продажам ' + money(balance.sales[key]) +
        ', по возвратам ' + money(balance.returns[key]) : undefined,
    };
  });
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="font-semibold">Продажи и возвраты</h3>
      <p className="text-xs text-muted-foreground">
        Продажи {integer.format(sales.units)} шт. · Возвраты {integer.format(Math.abs(returns.units))} шт.
        {!!(check.reversedUnits || check.reversed) && (
          <> · В продажах уже учтены отмены доставки {integer.format(check.reversedUnits)} шт. на {money(-check.reversed)}.</>
        )}
      </p>
      <Ledger caption="Начисления за товары и контроль по балансу" headings={['Продажи', 'Возвраты']} lines={lines} />
      {check.discount.count > 0 && (
        <p className="text-xs text-muted-foreground">
          Скидка Ozon на услуги {money(check.discount.debit + check.discount.credit)} учтена ниже в услугах.
        </p>
      )}
    </section>
  );
}

function Services({ data }: { data: OzonSettlement }) {
  const { balance, detail, serviceNet, days } = data;
  const expected = balance ? sumAmounts(balance.services.map((s) => s.amount)) : null;
  const lines = detail.map((entry): Line => {
    const issue = !entry.known || (!!balance && !entry.checked);
    const hint = !entry.known ? 'Категория не распознана'
      : !days ? 'Нет начислений'
      : !balance ? 'Без контроля по балансу'
      : !entry.components.length ? 'Нет строки в балансе'
      : entry.gap ? 'Есть расхождение'
      : !entry.checked ? 'Нет соответствия'
      : undefined;
    return {
      label: entry.label, hint, issue,
      left: days ? entry.debit : null, right: days ? entry.credit : null,
      sum: days ? entry.net : null, control: entry.expected, gap: days ? entry.gap : null,
    };
  });
  if (lines.length) {
    lines.push({
      label: 'Всего по услугам', total: true,
      left: days ? data.deducted : null, right: days ? data.credited : null,
      sum: days ? serviceNet : null, control: expected, gap: days ? difference(serviceNet, expected) : null,
    });
  }
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="font-semibold">Услуги, удержания и компенсации</h3>
      {lines.length ? (
        <>
          <p className="text-xs text-muted-foreground">
            Здесь учтены расходы на рекламу и скидки на услуги. Комиссия за продажу указана выше.
          </p>
          <Ledger caption="Начисленные услуги по категориям" headings={['Списания', 'Зачисления']} lines={lines} />
        </>
      ) : <p className="text-xs text-muted-foreground">В загруженных данных нет строк по услугам.</p>}
    </section>
  );
}

function Balance({ data }: { data: OzonSettlement }) {
  const { balance } = data;
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="font-semibold">Движение по балансу Ozon</h3>
      {balance ? (
        <>
          <Amounts items={[
            ['На начало месяца', balance.opening], ['Начислено', balance.accrued],
            ['Выплаты', sumAmounts(balance.payments)], ['На конец месяца', balance.closing],
          ]} />
          {balance.payments.length > 1 && (
            <details className="text-xs">
              <summary className="cursor-pointer py-1 font-medium">
                Отдельные выплаты · {integer.format(balance.payments.length)}
              </summary>
              <ol className="grid list-inside list-decimal grid-cols-1 gap-1 pt-1 tabular-nums marker:text-muted-foreground sm:grid-cols-3">
                {balance.payments.map((amount, i) => <li key={i}>{money(amount)}</li>)}
              </ol>
            </details>
          )}
          <p className="text-xs text-muted-foreground">
            Выплата продавцу уменьшает остаток на балансе Ozon. Знаки сохранены по отчёту.
          </p>
        </>
      ) : <p className="text-xs text-muted-foreground">Баланс за полный месяц пока недоступен.</p>}
    </section>
  );
}

function Advertising({ data }: { data: OzonSettlement }) {
  const perf = data.performance;
  return (
    <section className="min-w-0 space-y-2">
      <h3 className="font-semibold">Реклама</h3>
      <p className="text-xs leading-relaxed text-muted-foreground">
        {data.days > 0 && (
          <>Влияние рекламы на начисления <strong className="tabular-nums text-foreground">{money(-data.chargedAds)}</strong>. </>
        )}
        Расходы Ozon Performance показаны для сравнения. Повторно из начислений их не вычитаем.
      </p>
      {perf ? (
        <>
          <p className={'text-xs ' + (perf.days !== data.requested ? warning : 'text-muted-foreground')}>
            Дней с отчётом Performance {count(perf.days, data.requested)}.
            {perf.days !== data.requested && ' Показаны только дни с отчётом.'}
          </p>
          <Amounts items={[
            ['Расход Performance', perf.total], ['Деньгами', perf.money], ['Бонусами', perf.bonus],
          ]} />
          <Amounts items={[
            ['По SKU до корректировок', perf.cpc], ['За заказы (CPO)', perf.cpo], ['Разница с отчётом', perf.splitGap, true],
          ]} />
          <p className="text-xs text-muted-foreground">
            Сумма по SKU и CPO за вычетом расхода Performance. Дней с разницей · {perf.splitGapDays}.
          </p>
          {perf.missingCpcDays > 0 && <p className={'text-xs ' + warning}>
            Нет детализации по платным кампаниям за {perf.missingCpcDays} дн.
          </p>}
          {!!perf.adjustments.length && <div className="space-y-2">
            <Amounts items={[
              ['Корректировки без SKU', perf.adjustment],
              ['После корректировок по SKU и CPO', perf.cpc + perf.cpo + perf.adjustment],
              ['Остаток разницы', perf.residual, true],
            ]} />
            <div className="text-xs text-muted-foreground">
              {perf.adjustments.map((a) => date(a.date) + ' · ' + money(a.kopecks)).join('  /  ')}.
              Корректировки подтверждены дневными отчётами. В расходе магазина они уже учтены.
            </div>
          </div>}
          <p className="text-xs text-muted-foreground">
            {perf.days === data.requested && data.days === data.requested &&
              <>Денежный расход Performance минус удержания за рекламу · {money(perf.money - data.chargedAds)}.</>}
          </p>
        </>
      ) : <p className="text-xs text-muted-foreground">Отчёт о расходах Performance не загружен.</p>}
    </section>
  );
}

function Checks({ data }: { data: OzonSettlement }) {
  const { check, days, balance, reportThrough } = data;
  const full = reportThrough === data.to;
  const status = (ok: boolean) => ok ? 'Совпадает' : 'Есть расхождения';
  const list: [string, string, boolean?][] = [
    ['Документов реализации', integer.format(data.documents)],
    ['Строк в сводном отчёте', count(data.rows, data.expectedRows), data.expectedRows !== data.rows],
    ['Строк по отправлениям', count(data.postings, data.expectedPostings), data.expectedPostings !== data.postings],
    ['Начислений', integer.format(data.events)],
    ['Уникальных номеров начислений', count(data.uniqueIds, data.events), data.uniqueIds !== data.events],
    ['Не сходится состав начислений', integer.format(data.failed), !!data.failed],
    ['Расхождений в детализации доставки', integer.format(data.deliveryGaps), !!data.deliveryGaps],
    ['Пропущено некорректных строк', integer.format(check.invalid), !!check.invalid],
    ['Расхождений по товару и отправлению',
      check.mismatches === null ? 'Нет полного отчёта' : count(check.mismatches, check.keys), !!check.mismatches],
    ['Сверка товаров с отчётом реализации', full && days ? status(check.printOk) : 'Нет данных', !check.printOk],
    ['Сверка товаров с балансом', balance && days ? status(check.balanceOk) : 'Нет данных', !check.balanceOk],
    ['Категорий услуг без подтверждения', count(data.detail.filter((s) => !s.checked).length, data.detail.length),
      data.detail.some((s) => !s.checked)],
    ['Товары и услуги минус итог начислений', money(days ? data.delta : null), !!data.delta],
  ];
  return (
    <details className="min-w-0 rounded-lg border px-3 text-xs">
      <summary className="cursor-pointer py-2.5 font-medium">Как прошла проверка отчётов</summary>
      <dl className="divide-y border-t">
        {list.map(([label, value, issue]) => (
          <div key={label} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-1.5">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className={'font-medium tabular-nums ' + (issue ? warning : '')}>{value}</dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function Summary({ data, current, navigate }: { data: OzonSettlement; current: boolean; navigate: () => void }) {
  const { balance, days, requested, reportThrough } = data;
  const incomplete = days !== requested || current || !balance || reportThrough !== data.to || data.stale || data.refreshFailed;
  const verified = data.verified === true && !incomplete;
  const Icon = verified ? CircleCheck : CircleAlert;
  const title = verified ? 'Начисления подтверждены'
    : !days ? 'Нет начислений за месяц'
    : incomplete ? 'Сверка не завершена' : 'Есть расхождения';
  const description = verified ? 'Отчёты реализации, начисления и баланс Ozon совпали.'
    : current ? 'Месяц ещё идёт. Итоги предварительные.'
    : data.refreshFailed ? 'Последнее обновление не удалось. Показаны сохранённые данные. Повторите синхронизацию реализации.'
    : data.stale && data.checkedAt ? 'Срок повторной проверки истёк. Запустите синхронизацию реализации.'
    : days !== requested ? 'Проверьте загрузку начислений. Суммы относятся только к загруженным дням.'
    : !balance || reportThrough !== data.to ? 'Для сверки нужны полный отчёт реализации и баланс Ozon за этот месяц.'
    : 'Откройте подробности проверки. Даже при совпадении итогов отдельные статьи могут различаться.';
  return (
    <section className="min-w-0 space-y-3">
      <div role="status" className={'flex min-w-0 gap-2 rounded-lg border p-3 ' +
        (verified ? 'border-emerald-600/30 bg-emerald-500/5' : 'border-amber-600/30 bg-amber-500/5')}>
        <Icon aria-hidden className={'mt-0.5 size-4 shrink-0 ' +
          (verified ? 'text-emerald-700 dark:text-emerald-300' : warning)} />
        <div className="min-w-0 space-y-1">
          <h3 className="font-semibold">{title}</h3>
          <p className="text-xs leading-relaxed">{description}</p>
          <p className="text-xs text-muted-foreground">
            Дней с начислениями {count(days, requested)} · {reportThrough
              ? 'Отчёт реализации по ' + date(reportThrough)
              : 'Отчёт реализации не загружен'}
            {data.checkedAt && <> · Отчёты проверены {new Date(data.checkedAt).toLocaleString('ru-RU', {
              timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
            })} МСК</>}
          </p>
        </div>
      </div>
      <Amounts items={[
        ['Начислено продавцу', days ? data.net : null], ['По балансу Ozon', balance?.accrued ?? null],
        ['Разница', days ? data.balanceGap : null, true],
      ]} />
      <p className="text-xs leading-relaxed text-muted-foreground">
        К сумме за товары после комиссии прибавлены все услуги с учётом знака.
        Разница — это начисления минус сумма по балансу. Суммы показаны до копейки.
      </p>
      <section className="space-y-2 rounded-lg border bg-muted/15 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-medium">После себестоимости</h4>
          <Link onNavigate={navigate} href={warehouseCostsHref({ month: data.from.slice(0, 7), accountId: data.accountId },
            data.costs.missing ? 'missing' : undefined)} className="text-xs font-medium text-blue-700 hover:underline dark:text-blue-300">
            {data.costs.missing ? 'Заполнить цены · ' + integer.format(data.costs.missing) + ' SKU' : 'Себестоимость и комплекты'}
          </Link>
        </div>
        <Amounts items={[
          ['Начислено с учётом услуг', days ? data.net : null],
          ['Вычет себестоимости с учётом возвратов', data.costs.netKopecks == null ? null : -data.costs.netKopecks],
          ['До налогов и внешних расходов', verified ? data.resultAfterGoods : null],
        ]} />
        <p className="text-xs leading-relaxed text-muted-foreground">
          Из начислений продавцу вычитаем стоимость товаров по исходным продажам. Реклама уже учтена в услугах Ozon.
          {' '}Физическое поступление возвратов показано отдельно на складе.
        </p>
        {(!verified || data.resultAfterGoods == null) && (
          <div className="space-y-1 text-xs leading-relaxed text-amber-800 dark:text-amber-300">
            {!verified && <p>Для расчёта нужен полный подтверждённый месяц.</p>}
            {!!data.costs.missing && <p>Проверьте цены, состав и операции на дату продажи · {integer.format(data.costs.missing)} SKU.</p>}
            {(data.costs.mixed || data.costs.basis === 'net') && <p>Для сравнения с начислениями приведите себестоимость к единой сумме с НДС.</p>}
            {!!data.costs.estimated && <p>Есть оценочные данные склада · {integer.format(data.costs.estimated)} SKU.</p>}
            {!!data.costs.unresolvedReturns && <Link onNavigate={navigate} href={warehouseOzonHref(data.accountId)} className="underline">
              Возвраты FBS без подтверждённого прихода · {integer.format(data.costs.unresolvedReturns)} шт.
            </Link>}
          </div>
        )}
      </section>
      <Checks data={data} />
    </section>
  );
}

function Report({ data, current, navigate }: { data: OzonSettlement; current: boolean; navigate: () => void }) {
  return (
    <div className="min-w-0 space-y-5">
      <Summary data={data} current={current} navigate={navigate} />
      {data.days > 0 && <Goods data={data} />}
      <Balance data={data} />
      <Advertising data={data} />
      <Services data={data} />
    </div>
  );
}

function SettlementPanel({ accountId, month, navigate }: Props & { navigate: () => void }) {
  const first = monthOf(mskDayOf(new Date()));
  const previous = addMonths(first, -1).slice(0, 7);
  const months = Array.from({ length: 49 }, (_, i) => addMonths(first, -i).slice(0, 7));
  const [selected, setSelected] = useState(months.includes(month) ? month : previous);
  const [version, setVersion] = useState(0);
  const [state, setState] = useState<State>({ loading: true });
  const request = useRef<AbortController | null>(null);
  const current = selected === months[0];

  function choose(value: string) {
    if (value === selected || !months.includes(value)) return;
    request.current?.abort();
    setState({ loading: true });
    setSelected(value);
  }

  useStockChangedListener(refresh);
  function refresh() {
    request.current?.abort();
    setState({ loading: true });
    setVersion((n) => n + 1);
  }

  useEffect(() => {
    const ctrl = new AbortController();
    request.current = ctrl;
    const timeout = setTimeout(() => {
      if (ctrl.signal.aborted) return;
      ctrl.abort();
      setState({ loading: false, error: 'Сервер не ответил вовремя. Повторите загрузку.' });
    }, 30000);
    const fail = (error: string) => {
      if (!ctrl.signal.aborted) setState({ loading: false, error });
    };
    async function load() {
      const params = new URLSearchParams({ month: selected });
      if (accountId) params.set('accountId', accountId);
      const res = await fetch('/api/marketplaces/ozon/settlement?' + params, {
        signal: ctrl.signal, cache: 'no-store',
      });
      if (res.status === 404) return fail('Выберите один активный магазин Ozon в настройках блока.');
      if (res.status === 400) return fail('Проверьте выбранный месяц и магазин Ozon.');
      if (res.status === 401) return fail('Сессия завершена. Войдите в приложение заново.');
      if (!res.ok) throw new Error();
      const data: OzonSettlement = await res.json();
      if (!data.accountId || (accountId && data.accountId !== accountId.toLowerCase()) ||
          data.from !== selected + '-01' || data.to !== lastDayOfMonth(data.from) ||
          (data.reportThrough !== null && !isIsoDate(data.reportThrough)) ||
          typeof data.verified !== 'boolean' || !Number.isSafeInteger(data.net) ||
          !Number.isInteger(data.days) || !Number.isInteger(data.requested) ||
          !data.check?.sales || !data.check.returns || !data.check.discount || !Array.isArray(data.detail) ||
          data.detail.some((s) => typeof s.label !== 'string' || !Array.isArray(s.components)) ||
          (data.balance && (!data.balance.sales || !data.balance.returns ||
            !Array.isArray(data.balance.payments) || !Array.isArray(data.balance.services)))) {
        throw new Error();
      }
      if (!ctrl.signal.aborted) setState({ loading: false, data });
    }
    load().catch(() => fail('Не удалось загрузить сверку за выбранный месяц. Повторите загрузку.'))
      .finally(() => clearTimeout(timeout));
    return () => {
      clearTimeout(timeout);
      ctrl.abort();
    };
  }, [accountId, selected, version]);

  return (
    <>
      <DialogHeader className="min-w-0 shrink-0 border-b px-4 py-3 pr-10 text-left sm:pl-6 sm:py-4">
        <DialogTitle>Сверка Ozon</DialogTitle>
        <DialogDescription>
          {date(selected + '-01')} – {date(lastDayOfMonth(selected + '-01'))} · МСК
        </DialogDescription>
      </DialogHeader>
      <div className="min-h-0 min-w-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-4 py-3 sm:px-6 sm:py-4"
        role="region" aria-label="Сверка начислений за месяц" tabIndex={0}>
        <div className="min-w-0 space-y-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <label className="min-w-0 basis-full sm:max-w-[15rem] sm:flex-auto">
              <span className="sr-only">Месяц сверки</span>
              <select value={selected} onChange={(e) => choose(e.target.value)}
                className="h-9 w-full min-w-0 rounded-md border border-input bg-background px-2 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                {months.map((value) => (
                  <option key={value} value={value}>
                    {monthName.format(new Date(value + '-01T00:00:00Z'))}
                  </option>
                ))}
              </select>
            </label>
            <Button type="button" size="sm" variant="outline" className="h-9 grow sm:grow-0"
              disabled={selected === previous} onClick={() => choose(previous)}>
              Прошлый месяц
            </Button>
            <Button type="button" size="sm" variant="outline" className="h-9 grow sm:ml-auto sm:grow-0"
              disabled={state.loading} onClick={refresh}>
              <RefreshCw aria-hidden className={state.loading ? 'motion-safe:animate-spin' : ''} />
              {'error' in state ? 'Повторить' : 'Обновить'}
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            «Обновить» заново сверяет данные на сервере без запроса к Ozon.
          </p>
        </div>
        {state.loading ? (
          <p role="status" className="py-10 text-center text-muted-foreground">Сверяем начисления и отчёты…</p>
        ) : 'error' in state ? (
          <p role="alert" className="rounded-lg border border-amber-600/30 bg-amber-500/5 p-3">{state.error}</p>
        ) : (
          <Report data={state.data} current={current} navigate={navigate} />
        )}
      </div>
    </>
  );
}

export function OzonSettlementDialog({ accountId, month }: Props) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          <Scale aria-hidden /> Сверка Ozon
        </Button>
      </DialogTrigger>
      <DialogContent className="flex h-[min(54rem,92dvh)] w-[calc(100%-1rem)] max-w-5xl flex-col gap-0 overflow-hidden rounded-xl p-0 text-sm [overflow-wrap:anywhere] sm:w-[calc(100%-2rem)] sm:rounded-xl">
        {open && <SettlementPanel key={JSON.stringify([accountId, month])} accountId={accountId} month={month} navigate={() => setOpen(false)} />}
      </DialogContent>
    </Dialog>
  );
}
