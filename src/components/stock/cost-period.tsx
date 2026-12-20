// PURPOSE: Distinguish missing prices from stock, coverage and tax issues for the selected Ozon period.
'use client';

import Link from 'next/link';
import { CalendarDays } from 'lucide-react';
import { OzonSettlementDialog } from '@/components/marketplaces/ozon-settlement-dialog';
import { costMonths, warehouseOzonHref } from '@/lib/stock/cost-window';
import type { CostView } from '@/lib/stock/cost-editor';
import { dayText, fieldClass, priceText } from './warehouse-ui';

const monthName = new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const caution = 'text-amber-800 dark:text-amber-300';

export function CostPeriod({ data, sales, priced, select }: {
  data: CostView; sales: number; priced: number; select: (month: string) => void;
}) {
  const { summary, fromDate, through, month, today, historical } = data;
  const total = summary?.products ?? sales;
  const complete = summary ? total - summary.missing : priced;
  const custom = historical && !month;
  const interval = dayText(fromDate) + ' — ' + dayText(through);
  return <div className="min-w-0 space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <label htmlFor="warehouse-period" className="flex items-center gap-2 text-sm font-medium">
        <CalendarDays className="size-4 text-muted-foreground" />
        Период Ozon
      </label>
      <select id="warehouse-period" aria-label="Период Ozon" className={fieldClass + ' max-w-full capitalize'} value={month ?? (custom ? 'range' : '')}
        onChange={(e) => select(e.target.value)}>
        <option value="">30 полных дней</option>
        {custom && <option value="range">{interval}</option>}
        {costMonths(today).map((m) => <option key={m} value={m}>
          {monthName.format(new Date(m + '-01T00:00:00Z'))}
        </option>)}
      </select>
      {month && (data.accountId || data.shops.length === 1) && (
        <OzonSettlementDialog accountId={data.accountId ?? data.shops[0].id} month={month} />
      )}
    </div>
    <h2 className="text-base font-semibold">{historical
      ? total ? <>{data.salesComplete ? 'Себестоимость рассчитана для' : 'По загруженным данным рассчитано'} {complete} из {total} SKU</>
        : data.salesComplete ? 'За период нет продаж и возвратов' : 'Недостаточно начислений за период'
      : sales ? <>Цена задана для {priced} из {sales} SKU с продажами</> : 'Себестоимость складских товаров'}</h2>
    {!!total && <div className="h-1.5 max-w-sm overflow-hidden rounded-full bg-muted" role="progressbar"
      aria-label={historical ? 'Себестоимость за период' : 'Текущая себестоимость у проданных SKU'}
      aria-valuemin={0} aria-valuenow={complete} aria-valuemax={total}>
      <div className="h-full rounded-full bg-emerald-600" style={{ width: complete * 100 / total + '%' }} />
    </div>}
    <div className="space-y-1 text-xs leading-5 text-muted-foreground">
      {summary?.netKopecks != null && total > 0 && <p className="text-sm font-medium text-foreground">
        После возвратов · {priceText(summary.netKopecks)}{summary.basis === 'net' ? ' без НДС' : summary.basis === 'gross' ? ' с НДС' : ''}
        {!!summary.estimated && ' · оценка'}
      </p>}
      <p>{interval} МСК · начисления {data.salesDays}/{data.requested} дн.
        {through === today && ' Сегодня данные ещё обновляются.'}
        {historical ? ' Для возвратов берём цену и состав на дату исходной продажи.' : ' Цены и состав показаны на сегодня.'}
      </p>
      {!data.salesComplete && <p className={caution}>Данные неполные. Проверьте загрузку начислений.
        {!!data.rejected && <> Исключено позиций · {data.rejected}.</>}</p>}
      {!!data.unlinked && <p className={caution}>Нужна привязка к складу · {data.unlinked} SKU.
        {!!data.unmapped.length && <> Откройте «Сопоставление» или загрузите товары из Ozon.</>}</p>}
      {!!data.unmapped.length && <details><summary className="cursor-pointer font-medium">SKU без карточки склада</summary>
        <p className="max-h-24 overflow-auto break-words">{data.unmapped.join(', ')}</p></details>}
      {(summary?.mixed || summary?.basis === 'net') && <p className={caution}>Для сравнения с оплатами проверьте базу НДС.</p>}
      {!!summary?.estimated && <p>Оценка по поступлениям · {summary.estimated} SKU.</p>}
      {!!summary?.unresolvedReturns && <Link className={caution + ' underline'} href={warehouseOzonHref(data.accountId)}>
        Проверить возвраты FBS без подтверждённого прихода · {summary.unresolvedReturns} шт.
      </Link>}
    </div>
  </div>;
}

export function PeriodCost({ link: l }: { link: CostView['links'][number] }) {
  const c = l.cost;
  if (!c) return <>—</>;
  if (c.net == null) return <span className={caution + ' text-xs'}>
    {l.ambiguous ? 'Проверить SKU' : c.mixed ? 'Проверить НДС' :
      c.gaps.length ? 'Нет цены на ' + dayText(c.gaps[0]) : 'Проверить операцию'}
  </span>;
  return <>{priceText(c.net)}
    <div className="text-xs font-normal text-muted-foreground">
      {c.estimated ? 'Оценка' : c.basis === 'net' ? 'Без НДС' : 'После возвратов'}
      {!!c.unresolved && <div className={caution}>Проверить возврат</div>}
    </div>
  </>;
}
