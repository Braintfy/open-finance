// PURPOSE: Workspace dashboard with quick links to payments, costs and cashflow.
'use client';

import Link from 'next/link';
import { BlockGrid } from '@/components/blocks/block-grid';
import { SectionAiButton } from '@/components/blocks/section-ai-button';
import type { BlockInstance } from '@/lib/blocks/types';

export function DashboardClient({
  tenantId,
  workspaceId,
  greeting,
  hasData,
  initialBlocks,
}: {
  tenantId: string;
  /** Активный кабинет — ключ ремоунта грида (защита от pending-save в чужой кабинет). */
  workspaceId?: string;
  greeting: string;
  hasData: boolean;
  initialBlocks: BlockInstance[];
}) {
  return (
    <div className="mx-auto max-w-[1400px] space-y-4">
      <div className="flex items-center justify-between gap-4 border-b border-border/60 pb-3">
        <div className="min-w-0">
          <h1 className="truncate text-lg font-semibold tracking-tight">
            Привет, {greeting}
          </h1>
          <p className="text-xs text-muted-foreground">
            {hasData
              ? 'В денежном потоке есть операции за этот месяц.'
              : 'В денежном потоке пока нет операций за этот месяц.'}
          </p>
        </div>
        <div className="shrink-0">
          <SectionAiButton pageKey="dashboard" pageLabel="Главная" />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
        <span className="text-muted-foreground">Для расчёта прибыли учитывайте возвраты, себестоимость и расходы.</span>
        <Link href="/app/marketplaces/ozon" className="text-primary hover:underline">Оплаты и возвраты Ozon</Link>
        <Link href="/app/warehouse?tab=costs" className="text-primary hover:underline">Себестоимость</Link>
        <Link href="/app/cashflow" className="text-primary hover:underline">Движение денег</Link>
      </div>

      <BlockGrid
        key={`${workspaceId ?? 'default'}:dashboard`}
        pageKey="dashboard"
        tenantId={tenantId}
        workspaceId={workspaceId}
        initialBlocks={initialBlocks}
      />
    </div>
  );
}
