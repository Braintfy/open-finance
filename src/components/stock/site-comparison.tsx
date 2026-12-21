// PURPOSE: Explain the provenance of catalog hints separately from physical inventory and binding actions.
'use client';

import Link from 'next/link';
import { ListChecks, LoaderCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { ComparisonSummary, SiteComparison, SiteRow, SiteStatus } from '@/lib/store-inventory/contract';
import { timestamp, useSiteEdit, warningClass } from './site-feed';

const matchText: Record<SiteComparison['match'], string> = {
  same: 'Артикулы витрины и складской группы совпадают.',
  other: 'Артикул витрины ведёт к другой карточке Ozon. Сверьте упаковки по штрихкодам.',
  different: 'Артикул на витрине отличается от артикула группы.',
  missing: 'На витрине не заполнен артикул товара или варианта.',
  unlisted: 'Товара или варианта нет в открытом каталоге. Проверьте, используется ли эта группа.',
  unavailable: 'Витрина ещё не загружена.',
};

export function StorefrontReview({ review, status, onSaved, waiting }: {
  review: ComparisonSummary; status: SiteStatus; onSaved: () => void; waiting: boolean;
}) {
  const { busy, error, submit } = useSiteEdit();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3 text-xs leading-5">
      <div className="min-w-0 flex-1 basis-60">
        <h3 className="text-sm font-medium">Сверка артикулов и комплектов</h3>
        <p className="text-muted-foreground">
          Витрина · {timestamp(review.storefrontAt)} <span className="mx-1">/</span> Версия Ozon · {timestamp(review.versionAt)}
        </p>
        {!review.versionAt && (
          <p>Для сравнения нужен один активный магазин и <Link className="underline" href="/app/marketplaces/transfer/export">импорт карточек Ozon</Link>.</p>
        )}
        <p>Расчёт использует сохранённые карточки. Сверка обновляет только каталог витрины.</p>
        {error && <p role="alert" className="text-destructive">{error}</p>}
      </div>
      <Button type="button" size="sm" variant="outline" disabled={waiting || busy}
        onClick={() => void submit({ action: 'catalog', scope: status.scope, revision: status.revision }, onSaved)}>
        {busy ? <LoaderCircle className="motion-safe:animate-spin" /> : <ListChecks />}
        {busy ? 'Сверяем…' : 'Сверить с витриной'}
      </Button>
    </div>
  );
}

export function ReviewHint({ row: r }: { row: SiteRow }) {
  const info = r.comparison;
  if (!info) return null;
  const text = info.match === 'other' ? 'Другой артикул Ozon на витрине'
    : info.match === 'unlisted' ? 'Нет на витрине'
    : info.bundleHint ? 'Проверьте состав комплекта'
    : info.packMismatch ? 'Различается фасовка'
    : info.exactArticle ? 'Артикул найден в версии Ozon'
    : null;
  if (!text) return null;
  return <p className={'text-xs ' + (info.match === 'other' ? warningClass : 'text-muted-foreground')}>{text}</p>;
}

export function SiteComparisonDetails({ row: r }: { row: SiteRow }) {
  const info = r.comparison;
  if (!info) return null;
  const { card, alternatives, match, listings, recipe } = info;
  const sku = card?.sku || r.linked?.sku || r.suggested?.sku;
  const costs = '/app/warehouse?tab=costs' + (sku ? '&sku=' + encodeURIComponent(sku) : '');
  return (
    <div className="col-span-full grid min-w-0 gap-3 border-t pt-3 sm:grid-cols-2 lg:grid-cols-3">
      <section>
        <h4 className="mb-1 font-medium">Витрина Restoremind</h4>
        <ul className="max-h-48 space-y-2 overflow-y-auto">
          {listings.map((v, i) => (
            <li key={i}>
              {v ? <>
                <p>{v.name}</p>
                <p className="text-muted-foreground">Артикул · {v.sku || '—'}{v.units ? ' · В упаковке ' + v.units : ''}
                  {v.dosage ? ' · Дозировка ' + v.dosage : ''}</p>
              </> : match === 'unavailable' ? 'Нет сведений' : 'Нет на витрине · ' + (r.mappings[i].variantId || r.mappings[i].productId)}
            </li>
          ))}
        </ul>
        {(!r.siteOnly || match !== 'different') && (
          <p className={'mt-2 ' + (match === 'other' ? warningClass : '')}>{matchText[match]}</p>
        )}
      </section>
      <section>
        <h4 className="mb-1 font-medium">Карточка Ozon</h4>
        {card ? <>
          <p>{card.name}{card.archived && ' · Архив'}</p>
          <p className="text-muted-foreground">{card.offer} · SKU {card.sku}</p>
          {!!card.barcodes.length && <p>Штрихкоды · {card.barcodes.join(', ')}</p>}
          {card.pack && <p>В упаковке по характеристикам · {card.pack}</p>}
          {card.bundle && <p>{card.bundle}</p>}
        </> : <p>{r.siteOnly ? 'У группы нет артикула Ozon.' : 'Нет однозначного совпадения артикула и SKU в сохранённой версии.'}</p>}
        {alternatives.map((alternative, index) => <div key={index} className={'mt-2 ' + warningClass}>
          <p>По артикулу витрины · {alternative.name}{alternative.archived && ' · Архив'}</p>
          <p>{alternative.offer} · SKU {alternative.sku}</p>
          {!!alternative.barcodes.length && <p>Штрихкоды · {alternative.barcodes.join(', ')}</p>}
        </div>)}
      </section>
      <section>
        <h4 className="mb-1 font-medium">Что проверить</h4>
        {r.status !== 'ready' && <p className={'mb-1 ' + warningClass}>
          {r.source === 'ozon'
            ? 'Нет свежего остатка FBS. Проверьте, продаётся ли этот артикул с указанного склада, и подтвердите фактическое количество, в том числе ноль.'
            : 'Уточните начальный запас и источник остатков на сайте.'}
        </p>}
        {info.packMismatch && <p className={warningClass}>Сравните фасовку на этикетке с характеристиками карточки и витрины.</p>}
        {recipe ? <p>В составе на складе · {recipe.map(p => p.sku + ' × ' + p.qty).join(', ') || 'состав снят'}</p>
          : <p>Отдельный состав на складе пока не задан.</p>}
        <p>Для набора укажите <Link className="underline" href={costs} prefetch={false}>артикулы компонентов и количество упаковок</Link>. Число капсул не задаёт расход упаковок.</p>
      </section>
    </div>
  );
}
