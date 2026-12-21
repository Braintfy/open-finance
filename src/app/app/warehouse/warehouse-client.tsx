// PURPOSE: Warehouse workspace with a configurable overview, a dated price book and FBS reconciliation.
'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { Boxes, ClipboardCheck, Layers3, PackageOpen, PackagePlus, Store } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { BlockGrid } from '@/components/blocks/block-grid';
import { SectionAiButton } from '@/components/blocks/section-ai-button';
import { savedNotice, type StockSaved } from '@/components/stock/stock-api';
import { StockDocDialog } from '@/components/stock/stock-doc-dialog';
import { OpeningDialog } from '@/components/stock/opening-dialog';
import { costSearch, type CostQuery } from '@/lib/stock/cost-window';
import { CostsPanel } from '@/components/stock/costs-panel';
import { StockOzonPanel } from '@/components/stock/ozon-panel';
import { SitePanel } from '@/components/stock/site-panel';
import { emitStockChanged } from '@/lib/blocks/use-stock-changed';
import type { BlockInstance } from '@/lib/blocks/types';

const pages = [
  { tab: '', label: 'Обзор', icon: Boxes },
  { tab: 'costs', label: 'Себестоимость и комплекты', icon: Layers3 },
  { tab: 'ozon', label: 'Списания Ozon', icon: ClipboardCheck },
  { tab: 'sites', label: 'Остатки сайтов', icon: Store },
];

export function WarehouseClient({ tenantId, workspaceId, initialBlocks, canEdit }: {
  tenantId: string; workspaceId?: string; initialBlocks: BlockInstance[]; canEdit: boolean;
}) {
  const search = useSearchParams();
  const tab = pages.find((p) => p.tab === search.get('tab'))?.tab ?? '';
  const costQuery: CostQuery = {
    month: search.get('month') ?? undefined, accountId: search.get('accountId') ?? undefined,
    from: search.get('from') ?? undefined, through: search.get('through') ?? undefined,
  };
  const focus = search.get('focus') === 'missing';
  const cases = search.get('focus') === 'cases';
  const sku = (search.get('sku') ?? '').slice(0, 200);
  const [supply, setSupply] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const saved = (doc?: StockSaved) => {
    setNotice(savedNotice(doc));
    setSupply(false);
    setOpening(null);
    emitStockChanged();
  };
  const href = (key: string) => {
    const params = new URLSearchParams(search.toString());
    for (const name of ['sku', 'focus', 'month', 'accountId', 'from', 'through']) params.delete(name);
    if (key) params.set('tab', key);
    else params.delete('tab');
    return '/app/warehouse' + (params.size ? '?' + params.toString() : '');
  };
  return (
    <div className="mx-auto min-w-0 max-w-[1440px] space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight">Склад</h1>
          <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
            {canEdit ? 'Свой склад и FBO входят в общий запас. Остатки FBS показаны для сверки.' : 'Режим просмотра. Изменения доступны владельцу и администратору.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!tab && <SectionAiButton pageKey="warehouse" pageLabel="Склад" />}
          {canEdit && <>
            <Button size="sm" variant="outline" onClick={() => setOpening('')}><PackageOpen />Начальные остатки</Button>
            <Button size="sm" onClick={() => setSupply(true)}><PackagePlus />Новая поставка</Button>
          </>}
        </div>
      </header>
      <nav aria-label="Разделы склада" className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b text-sm">
        {pages.map(({ tab: key, label, icon: Icon }) => (
          <Link key={key} href={href(key)} scroll={false} aria-current={tab === key ? 'page' : undefined}
            className={'flex items-center gap-1.5 border-b-2 py-2 font-medium transition-colors ' + (tab === key
              ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground')}>
            <Icon aria-hidden className="size-4" />{label}
          </Link>
        ))}
      </nav>
      {notice && <div className="flex items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-sm" role="status">
        <span>{notice}</span><Button size="sm" variant="ghost" onClick={() => setNotice('')}>Скрыть</Button>
      </div>}
      {tab === 'costs' ? <CostsPanel key={JSON.stringify([costSearch(costQuery).toString(), focus, sku])}
        query={sku} scope={costQuery} focus={focus} openStock={setOpening} /> :
        tab === 'ozon' ? <StockOzonPanel key={JSON.stringify([costQuery.accountId, cases])} cases={cases} shop={costQuery.accountId ?? ''} openStock={() => setOpening('')} /> :
        tab === 'sites' ? <SitePanel key={tenantId + ':' + search.get('focus')} focus={search.get('focus')} canEdit={canEdit} openStock={setOpening} /> :
        <BlockGrid key={`${workspaceId ?? 'default'}:warehouse`} pageKey="warehouse" tenantId={tenantId}
          workspaceId={workspaceId} initialBlocks={initialBlocks} periodPanel="auto"
          periodPanelDescription="Период относится к журналу и пробелам в данных. Остатки показаны на текущий момент." />}
      {canEdit && <>
        <StockDocDialog open={supply} kind="purchase" onClose={() => setSupply(false)} onSaved={saved} />
        {opening !== null && <OpeningDialog open preselectItemId={opening || undefined} onClose={() => setOpening(null)} onSaved={saved} />}
      </>}
    </div>
  );
}
