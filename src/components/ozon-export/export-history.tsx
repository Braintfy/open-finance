// PURPOSE: Explain coverage, missing media and expiration before downloading an archive.
import {
  AlertTriangle,
  Check,
  Download,
  FileArchive,
  LoaderCircle,
  RefreshCw,
  Square,
  XCircle,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import type { ExportJob } from '@/lib/ozon-export/types';
import type { CardVersion } from '@/lib/ozon-export/history-types';
import { jobTime, scopeLabel, sizeLabel } from './format';
import type { useExports } from './use-exports';
import { downloadUrl } from './use-card-history';

const stageLabel: Record<ExportJob['stage'], string> = {
  checking: 'Проверяем данные',
  products: 'Собираем карточки',
  documents: 'Сверяем документы и SKU',
  matching: 'Сверяем SKU с каталогом',
  reviews: 'Собираем отзывы',
  packing: 'Упаковываем файлы',
  complete: 'Завершаем',
};
const statuses = {
  ready: ['Готово', Check, 'ok'],
  partial: ['С замечаниями', AlertTriangle, 'warn'],
  running: ['В работе', LoaderCircle, 'active'],
  cancelled: ['Остановлено', Square, 'muted'],
  failed: ['Ошибка', XCircle, 'error'],
} as const;

function Stop({ cancel, disabled }: { cancel: () => void; disabled: boolean }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="outline" disabled={disabled}>
          <Square />
          Остановить
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Остановить сборку ZIP?</AlertDialogTitle>
          <AlertDialogDescription>
            Незавершённый файл будет удалён. Ранее сохранённые версии карточек останутся в истории.
            Срок хранения временных ZIP не изменится.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Продолжить сборку</AlertDialogCancel>
          <AlertDialogAction onClick={cancel}>Остановить сборку</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function JobCard({
  job,
  permanent,
  cancel,
  disabled,
}: {
  job: ExportJob;
  permanent?: string;
  cancel: () => void;
  disabled: boolean;
}) {
  const c = job.counts;
  const ready = job.status === 'ready' || job.status === 'partial';
  const running = job.status === 'running';
  const [status, Icon, tone] = statuses[job.status];
  const opts = job.options;
  const details = [
    opts.scope !== 'products' && (opts.source === 'csv' ? 'Отзывы из CSV' : 'Отзывы по API'),
    opts.photos && 'Фото',
    opts.videos && 'Видео',
    opts.raw && 'Исходные данные',
  ].filter(Boolean);
  return (
    <article className="oe-job">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{scopeLabel[opts.scope]}</h3>
        <span data-tone={tone} className="oe-tag">
          <Icon size={14} className={running ? 'animate-spin motion-reduce:animate-none' : ''} />
          {status}
        </span>
      </div>
      <p className="oe-small">
        {jobTime(job.startedAt)} мск{details.length > 0 && ' · ' + details.join(' · ')}
      </p>
      {(running || ready) && (
        <dl className="oe-summary">
          {opts.scope !== 'reviews' && (
            <div>
              <dt>Карточки</dt>
              <dd>{c.products}</dd>
            </div>
          )}
          {opts.scope !== 'products' && (
            <div>
              <dt>Отзывы</dt>
              <dd>
                {c.reviews}
                {c.expectedReviews !== null &&
                  c.expectedReviews !== c.reviews &&
                  ' / ' + c.expectedReviews}
              </dd>
            </div>
          )}
          {opts.photos && (
            <div>
              <dt>Файлы фото</dt>
              <dd>{c.photos}</dd>
            </div>
          )}
          {opts.videos && (
            <div>
              <dt>Видео</dt>
              <dd>{c.videos}</dd>
            </div>
          )}
        </dl>
      )}
      {running && (
        <p role="status" className="ot-text">
          {stageLabel[job.stage]} · {sizeLabel(job.bytes)}. Можно закрыть вкладку и вернуться позже.
        </p>
      )}
      {job.notes.length > 0 && (
        <div data-tone={tone} className="oe-notes">
          {job.notes.map((note, i) => (
            <p key={i}>{note}</p>
          ))}
        </div>
      )}
      {ready && (
        <>
          <details>
            <summary className="cursor-pointer text-xs font-medium">Состав и пропуски</summary>
            <dl className="oe-detail">
              {opts.scope !== 'reviews' && (
                <>
                  <dt>Карточки в архиве Ozon</dt>
                  <dd>{c.archived}</dd>
                  <dt>Карточки с замечаниями</dt>
                  <dd>{c.productWarnings}</dd>
                  {opts.raw && (
                    <>
                      <dt>Документы о соответствии</dt>
                      <dd>{c.certificates}</dd>
                      <dt>Связи документов с товарами</dt>
                      <dd>{c.certificateLinks}</dd>
                      <dt>Связи без точного совпадения</dt>
                      <dd>{c.unmatchedCertificateLinks}</dd>
                    </>
                  )}
                </>
              )}
              {opts.scope !== 'products' && (
                <>
                  <dt>В черновиках сайта</dt>
                  <dd>{c.reviews - (c.withheldReviews ?? 0)}</dd>
                  <dt>Исключены из черновиков</dt>
                  <dd>{c.withheldReviews ?? 0}</dd>
                  <dt>Отзывы без привязки</dt>
                  <dd>{c.unlinked}</dd>
                  <dt>Отзывы с замечаниями</dt>
                  <dd>{c.reviewWarnings}</dd>
                  <dt>Публичные ответы</dt>
                  <dd>{c.replies}</dd>
                  {opts.source === 'csv' && (
                    <>
                      <dt>Повторы по ID</dt>
                      <dd>{c.duplicates}</dd>
                    </>
                  )}
                </>
              )}
              {c.duplicateMedia > 0 && (
                <>
                  <dt>Повторы файлов</dt>
                  <dd>{c.duplicateMedia}</dd>
                  <dt>Сэкономлено в ZIP</dt>
                  <dd>{sizeLabel(c.savedBytes)}</dd>
                </>
              )}
              <dt>Недоступные медиафайлы</dt>
              <dd>{c.failedMedia}</dd>
            </dl>
            <p className="oe-small">
              Фото и видео считаются по уникальным сохранённым файлам. Подробности — в manifest.json
              и таблицах CSV.
            </p>
          </details>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button asChild className="ot-primary">
              <a href={permanent ?? '/api/ozon-export?id=' + job.id} download>
                <Download />
                Скачать ZIP · {sizeLabel(job.bytes)}
              </a>
            </Button>
            <small className="oe-small">
              {permanent ? 'Сохранено в истории карточек' : 'До ' + jobTime(job.expiresAt) + ' мск'}
            </small>
          </div>
        </>
      )}
      {running && (
        <div>
          <Stop disabled={disabled} cancel={cancel} />
        </div>
      )}
    </article>
  );
}

export function ExportHistory({
  ozonId,
  jobs,
  pending,
  execute,
  versions,
}: ReturnType<typeof useExports> & {
  ozonId: string;
  versions?: CardVersion[];
}) {
  return (
    <section id="archives" className="ot-panel oe-history" aria-label="Мои архивы">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h2>Мои архивы</h2>
        <Button
          variant="ghost"
          size="sm"
          disabled={!!pending}
          onClick={() => void execute({ action: 'list' })}
        >
          <RefreshCw className={pending === 'list' ? 'animate-spin' : ''} />
          Обновить
        </Button>
      </header>
      {!jobs ? (
        <p className="oe-small">{pending ? 'Загружаем список…' : 'Обновите список архивов.'}</p>
      ) : !jobs.length ? (
        <div className="oe-empty">
          <FileArchive size={34} strokeWidth={1.5} />
          <h3 className="font-medium">Здесь появится ваш ZIP</h3>
          <p className="oe-small">
            Список показывает последние 24 часа. Старые версии товаров доступны в истории карточек.
          </p>
        </div>
      ) : (
        jobs.map((job) => (
          <JobCard
            key={job.id}
            job={job}
            permanent={
              versions?.some((v) => v.id === job.id) ? downloadUrl(ozonId, job.id) : undefined
            }
            disabled={!!pending}
            cancel={() => void execute({ action: 'cancel', id: job.id })}
          />
        ))
      )}
    </section>
  );
}
