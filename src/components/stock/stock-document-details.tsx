// PURPOSE: Show original document lines, including a physical count that did not create a movement.
'use client';

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import type { getStockDoc } from '@/lib/stock/queries';
import { priceText, Reading, useWarehouseData } from './warehouse-ui';

type Document = NonNullable<Awaited<ReturnType<typeof getStockDoc>>>;
const number = new Intl.NumberFormat('ru-RU');
const signed = new Intl.NumberFormat('ru-RU', { signDisplay: 'exceptZero' });
const statuses = { draft: 'Черновик', posted: 'Проведён', void: 'Сторнирован' };

export function StockDocumentDetails({ docId, title, description, close }: {
  docId: string; title: string; description: string; close: () => void;
}) {
  const { data, error, refresh } = useWarehouseData<Document>('/api/stock/docs?id=' + encodeURIComponent(docId));
  const doc = data?.doc;
  const costed = doc && (doc.source === 'ozon-auto' || ['opening', 'purchase', 'return_in'].includes(doc.kind));
  return <Dialog open onOpenChange={(v) => { if (!v) close(); }}>
    <DialogContent className="max-h-[90dvh] w-[calc(100%-1rem)] overflow-y-auto rounded-xl">
      <DialogHeader className="min-w-0 pr-7 text-left">
        <DialogTitle className="break-words">{title}</DialogTitle>
        <DialogDescription className="break-all">{description}</DialogDescription>
      </DialogHeader>
      {!data || !doc ? <Reading refresh={refresh} error={error} /> : <>
        <div className="min-w-0 divide-y rounded-lg border">
          {data.lines.map((line) => {
            const delta = line.direction === 'out' ? -line.qty : line.qty;
            return <div key={line.id} className="space-y-1.5 p-3 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="break-words font-medium">{line.itemName || line.itemSku}</div>
                  <p className="break-all text-xs text-muted-foreground">{line.itemSku}
                    {doc.kind !== 'adjust' && ' × ' + number.format(line.qty)}
                    {doc.kind === 'regrade' && (line.direction === 'in' ? ' · приход' : ' · расход')}
                    {doc.kind === 'accept' && line.countedQty != null && ' · принято ' + number.format(line.countedQty)}
                  </p>
                </div>
                {costed && <span className="tabular-nums">{priceText(line.valueKopecks)}</span>}
              </div>
              {doc.kind === 'adjust' && line.countedQty != null && <dl className="grid grid-cols-3 gap-1 rounded-md bg-muted/60 p-2 text-xs">
                <div><dt>По журналу</dt><dd className="break-all text-sm font-medium tabular-nums">{number.format(line.countedQty - delta)}</dd></div>
                <div><dt>Факт</dt><dd className="break-all text-sm font-medium tabular-nums">{number.format(line.countedQty)}</dd></div>
                <div><dt>Разница</dt><dd className="break-all text-sm font-medium tabular-nums">{signed.format(delta)}</dd></div>
              </dl>}
              {line.comment && <p className="break-words text-xs text-muted-foreground">{line.comment}</p>}
            </div>;
          })}
        </div>
        {costed && <div className="flex flex-wrap justify-between gap-2 text-sm font-medium">
          <span>Стоимость по журналу</span><span>{priceText(doc.totalKopecks)}</span>
        </div>}
        {doc.comment && <p className="break-words text-sm">{doc.comment}</p>}
        <p className="break-words text-xs text-muted-foreground">{statuses[doc.status]}
          {doc.source === 'ozon-auto' && <> · документ {doc.number} · создан автоматически</>}
        </p>
      </>}
    </DialogContent>
  </Dialog>;
}
