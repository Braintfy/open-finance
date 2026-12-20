// PURPOSE: Mini-pin для cross-page связей блока.
// Когда блок зависит от блока на ДРУГОЙ странице — рядом с ним рендерится
// маленькая иконка-нить. По нажатию — ссылки на страницы источников.
'use client';

import { ExternalLink, Link2 } from 'lucide-react';
import Link from 'next/link';
import { useMemo } from 'react';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { pageHref, pageLabel } from '@/lib/blocks/page-links';
import { blockOutgoingRefs } from '@/lib/blocks/relations';
import type { BlockInstance } from '@/lib/blocks/types';

type Props = {
  block: BlockInstance;
  /** pageKey текущей страницы — все ссылки с другим pageKey считаются cross-page */
  currentPageKey: string;
  /** Опциональный map: pageKey+blockId → label для отображения в popover'е */
  remoteLabels?: Record<string, string>;
};

export function CrossPagePin({ block, currentPageKey, remoteLabels }: Props) {
  const crossLinks = useMemo(() => {
    const seen = new Set<string>();
    return blockOutgoingRefs(block, currentPageKey).filter(({ pageKey, blockId }) => {
      const id = `${pageKey}:${blockId}`;
      if (pageKey === currentPageKey || seen.has(id) || pageHref(pageKey) === '#') return false;
      seen.add(id);
      return true;
    });
  }, [block, currentPageKey]);
  if (!crossLinks.length) return null;

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" aria-label="Источники на других страницах"
          className="absolute -right-1 -top-1 z-20 flex h-6 min-w-6 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-bold text-primary-foreground shadow-sm ring-2 ring-background">
          <Link2 className="h-3 w-3" />
          {crossLinks.length > 1 && <span className="ml-0.5">{crossLinks.length}</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="max-h-64 w-64 overflow-auto p-2 text-xs">
        <div className="mb-1.5 font-medium text-muted-foreground">Источники на других страницах</div>
        {crossLinks.map((src) => {
          const key = `${src.pageKey}:${src.blockId}`;
          return (
            <Link key={key} href={pageHref(src.pageKey)}
              className="flex items-center justify-between gap-2 rounded-md p-2 hover:bg-accent">
              <div className="min-w-0">
                <div className="truncate font-medium">{src.label ?? remoteLabels?.[key] ?? src.blockId}</div>
                <div className="truncate text-muted-foreground">{pageLabel(src.pageKey)}</div>
              </div>
              <ExternalLink className="h-3 w-3 shrink-0 text-muted-foreground" />
            </Link>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}
