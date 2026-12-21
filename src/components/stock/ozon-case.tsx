// PURPOSE: Explain the evidence per shipment and SKU, separately from the quantity of this return.
import type { OzonCaseReason } from '@/lib/stock/ozon-case-plan';
import type { CaseView } from '@/lib/stock/ozon-cases';
import { dayText } from './warehouse-ui';

const labels: Record<OzonCaseReason, string> = {
  'non-buyout': 'Частичный невыкуп',
  utilized: 'Утилизация после отмены',
  lost: 'Возможна утеря после отмены',
  waiting: 'Ожидает отправки продавцу',
  loss: 'Утилизация после начала учёта',
  incomplete: 'Недостаточно подтверждений',
  check: 'Требуется проверка',
  closed: 'Статус изменился, приход не требуется',
  posted: 'Возврат проведён',
  pending: 'Можно провести при сверке',
};

function explanation({ latest: s }: CaseView) {
  switch (s.reason) {
    case 'non-buyout':
      return 'Продавец получил все невыкупленные единицы. Их не списывали при продаже, повторный приход не нужен.';
    case 'utilized':
      return 'Продажа не подтверждена. Приход не нужен. Удержания за утилизацию сверяются отдельно.';
    case 'loss':
      return 'Проверьте акт утилизации и фактический остаток. Может понадобиться отдельное списание потери.';
    case 'lost':
      return 'Проверьте розыск в Ozon. Если товар не нашли, нужны номер обращения и ответ о компенсации.';
    case 'waiting':
      return 'Проверьте фактическое получение оставшегося товара. Нужны дата, количество и номер акта приёма. Если не получили, запросите статус у Ozon.';
    case 'incomplete':
      return 'Обновите заказы, начисления и статусы возвратов Ozon. Без полной сверки приход не выполняется.';
    case 'check':
      if (s.ordered != null && s.sold != null && s.sold > 0 && s.ordered > s.sold) {
        return 'Выкуплена часть заказа. Нужен акт с количеством и датой возврата именно выкупленного товара.';
      }
      return s.wasNonBuyout ? 'Ранее подтверждали невыкуп. Сверьте новые начисления и акт приёма до изменения остатков.' : null;
    default: return null;
  }
}

export function OzonCaseDetails({ assessment, fallback }: { assessment: CaseView; fallback: string }) {
  const { initial, latest: s } = assessment;
  const note = explanation(assessment);
  const changed = initial.reason !== s.reason || initial.status !== s.status;
  return <div className="min-w-0 space-y-1 break-words">
    <p className="font-medium">{s.reason === 'check' ? fallback : labels[s.reason]}</p>
    <p className="text-xs leading-5 text-muted-foreground tabular-nums">
      {s.ordered != null && <>Заказано {s.ordered} · </>}Продано {s.sold ?? '—'} · Получено {s.received ?? '—'} шт.
      {s.reason === 'waiting' && s.firstReceivedDay && <span className="block">Первое получение {dayText(s.firstReceivedDay)}</span>}
    </p>
    {note && <p className="text-xs leading-5">{note}</p>}
    {changed && <p className="text-xs text-muted-foreground">Первая проверка · {labels[initial.reason].toLowerCase()}</p>}
  </div>;
}
