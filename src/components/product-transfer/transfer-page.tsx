// PURPOSE: Standalone Ozon to Wildberries transfer workspace inside the authenticated Open Finance shell.
'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  ArrowRight,
  Boxes,
  Check,
  CircleHelp,
  FileArchive,
  FileText,
  History as HistoryIcon,
  Layers3,
  LoaderCircle,
  Warehouse,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { storeLabel } from '@/lib/product-transfer/model';
import type {
  AccountPair,
  JournalRow,
  TransferAccount,
  TransferTemplate,
} from '@/lib/product-transfer/model';
import { batches, errorText, request, useCatalog, useDraft, type Catalog } from './data';
import { Connections } from './connections';
import { DraftConflict } from './draft-conflict';
import { CatalogList } from './catalog';
import { prepareSelection, type ReviewRow } from './review';
import { ConfirmPublish } from './confirm';
import { useHistory } from './history';
import { usePreview } from './preview';
import { Journal } from './journal';
import { TemplateEditor, Templates } from './templates';
import { Modal, Notice } from './ui';
import './transfer.css';

type Stores = { accounts: TransferAccount[]; pair: AccountPair; workspaceId: string };
type Tab = 'products' | 'templates' | 'journal';
type Editor = { template?: TransferTemplate; subject?: number; after?: () => void };

function Guide({ empty = false }: { empty?: boolean }) {
  return (
    <section className="ot-panel">
      <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-6 sm:px-6">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">
            {empty ? 'В магазине пока нет товаров' : 'Начните с каталога Ozon'}
          </h2>
          <p className="ot-text mt-1 max-w-xl text-muted-foreground">
            {empty
              ? 'Проверьте выбранный магазин и обновите выгрузку.'
              : 'Выгрузите товары и запустите предварительную загрузку. У каждой строки появится сопоставление с Wildberries.'}
          </p>
        </div>
        <div className="flex items-center gap-3" aria-hidden>
          <div className="ot-logo ot-logo-ozon">OZON</div>
          <ArrowRight size={22} className="text-muted-foreground" />
          <div className="ot-logo ot-logo-wb">WB</div>
        </div>
      </div>
      <div className="ot-steps">
        {[
          [
            Boxes,
            'Сравните товары',
            'Сверим артикулы и баркоды с WB, включая корзину. Выберите предмет для одной карточки или целой категории.',
          ],
          [
            FileText,
            'Заполните по шаблону',
            'Задайте общие значения, например номер декларации. Недостающие обязательные поля подсветим у каждого товара.',
          ],
          [
            Warehouse,
            'Подтвердите отправку',
            'Проверьте цены и фото. После создания карточек можно передать начальные остатки на склад FBS.',
          ],
        ].map(([Icon, title, note], i) => (
          <div key={i} className="space-y-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-muted">
              <Icon size={17} />
            </div>
            <h3 className="text-sm font-semibold">{String(title)}</h3>
            <p className="ot-text text-muted-foreground">{String(note)}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

function Workspace({
  accounts,
  pair,
  workspaceId,
  catalog,
  connect,
  disconnect,
}: {
  catalog: Catalog;
  disconnect: (account: TransferAccount) => void;
  connect: (p: AccountPair, a?: TransferAccount, readOnly?: boolean) => void;
} & Stores) {
  const { ozonId, wbId } = pair;
  const target = accounts.find((a) => a.id === wbId);
  const store = target ? storeLabel(target, accounts) : 'Wildberries';
  const [tab, setTab] = useState<Tab>('products');
  const [help, setHelp] = useState(false);
  const [editor, setEditor] = useState<Editor>();
  const [confirm, setConfirm] = useState<ReturnType<typeof prepareSelection>>();
  const [stock, setStock] = useState<JournalRow[]>();
  const [photos, setPhotos] = useState<JournalRow>();
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [lastBatch, setLastBatch] = useState<Set<string>>();
  const saving = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const draft = useDraft(ozonId, wbId, workspaceId);
  const comparison = usePreview(wbId);
  const { preview, infos, load } = comparison;
  const history = useHistory(
    ozonId,
    wbId,
    tab === 'journal' && !stock && !photos && !progress && !help,
  );
  const busy = !!(progress || history.busy || comparison.loading || catalog.loading);
  const result = history.rows.filter(({ id }) => lastBatch?.has(id));
  const created = result.filter(({ receipt: r }) => r.status === 'created').length;
  const rejected = result.filter(({ receipt: r }) => r.status === 'rejected').length;
  const unresolved = result.length - created - rejected;
  const onSale = result.filter(({ receipt: r }) => r.stock?.status === 'confirmed').length;
  const connected = !!(ozonId && wbId);
  const canEdit =
    connected && draft.ready && draft.state !== 'saving' && history.ready && !!preview && !busy;
  const tabs = [
    { id: 'products', label: 'Товары', icon: Boxes, count: catalog.items.length },
    { id: 'templates', label: 'Шаблоны', icon: Layers3, count: draft.draft.templates.length },
    { id: 'journal', label: 'Журнал', icon: HistoryIcon, count: history.rows.length },
  ] as const;

  function saveTemplate(value: TransferTemplate) {
    const current = draft.draft;
    const list = current.templates.filter((t) => t.id !== value.id);
    if (!draft.update({ ...current, templates: [value, ...list] })) return;
    setEditor(undefined);
    editor?.after?.();
  }
  function start(rows: ReviewRow[]) {
    setError('');
    setLastBatch(undefined);
    if (!preview || !canEdit || draft.pending || preview.readOnly) return;
    try {
      setConfirm(prepareSelection(rows, preview));
    } catch (e) {
      setError(errorText(e));
    }
  }
  async function publish(codesConfirmed?: true) {
    if (!confirm || !canEdit || saving.current || !preview || preview.readOnly) return;
    saving.current = true;
    setProgress('Подготавливаем…');
    setError('');
    setLastBatch(undefined);
    try {
      const revision = await draft.flush();
      const parts = batches(confirm.rows);
      const submitted = new Set<string>();
      let nextAt = 0;
      for (const [i, rows] of parts.entries()) {
        if (nextAt > Date.now() && alive.current) {
          setProgress('Пауза по лимитам WB · партия ' + (i + 1) + ' из ' + parts.length);
          await new Promise((resolve) => window.setTimeout(resolve, nextAt - Date.now()));
        }
        if (!alive.current) break;
        // Pace long runs of quota checks. No repeat POST after a lost response.
        if (parts.length > 8) nextAt = Date.now() + 7510;
        setProgress('Отправка · ' + (i + 1) + ' из ' + parts.length);
        const updated = await request<JournalRow[]>({
          action: 'publish',
          ...pair,
          workspaceId,
          confirmed: true,
          codesConfirmed,
          revision,
          rows,
        });
        history.merge(updated);
        const accepted = updated.filter(({ receipt: r }) => r.status === 'submitted');
        for (const row of updated) submitted.add(row.id);
        setLastBatch(new Set(submitted));
        history.track(updated, true);
        comparison.reserve(updated.filter(({ receipt: r }) => r.status !== 'rejected').length);
        if (accepted.length !== rows.length)
          throw new Error(
            'WB не подтвердил всю партию. Проверьте журнал. Оставшиеся партии остановлены.',
          );
      }
    } catch (e) {
      setError(errorText(e));
      try {
        await history.refresh();
      } catch {
        setError(errorText(e) + ' Журнал недоступен. Обновите раздел перед повторной отправкой.');
      }
    } finally {
      saving.current = false;
      setConfirm(undefined);
      setProgress('');
      setTab('journal');
    }
  }
  return (
    <div className="ot-page">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">Перенос товаров</h1>
          <p className="ot-text mt-1 text-muted-foreground">
            Ozon → Wildberries · Карточки, фотографии и остатки FBS
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {busy || draft.pending ? (
            <Button disabled variant="outline">
              <FileArchive />
              Выгрузка Ozon для сайта
            </Button>
          ) : (
            <Button asChild variant="outline">
              <Link href="/app/marketplaces/transfer/export">
                <FileArchive />
                Выгрузка Ozon для сайта
              </Link>
            </Button>
          )}
          <Button disabled={busy} variant="ghost" size="sm" onClick={() => setHelp(true)}>
            <CircleHelp />
            Как это работает
          </Button>
        </div>
      </header>
      <Connections
        accounts={accounts}
        pair={pair}
        catalog={catalog}
        preview={preview}
        loading={comparison.loading}
        disabled={
          !!(progress || history.busy) ||
          draft.pending ||
          (connected && !draft.ready && draft.state === 'loading')
        }
        select={(market, id) => connect({ ...pair, [market + 'Id']: id })}
        add={(a, readOnly) => connect({ ...pair, [a.marketplace + 'Id']: a.id }, a, readOnly)}
        disconnect={disconnect}
        read={(resume) => {
          setError('');
          setLastBatch(undefined);
          setTab('products');
          comparison.reset();
          void catalog.load(resume);
        }}
        compare={() => {
          setError('');
          setLastBatch(undefined);
          setTab('products');
          if (!draft.ready) {
            draft.retry();
            return;
          }
          void comparison.compare(catalog.items, draft.draft, history.refresh);
        }}
      />
      {catalog.error && <Notice tone="error">{catalog.error}</Notice>}
      {!!catalog.warnings.length && (
        <Notice>
          <details>
            <summary>Замечания к выгрузке Ozon · {catalog.warnings.length}</summary>
            {catalog.warnings.map((v) => (
              <p key={v}>{v}</p>
            ))}
          </details>
        </Notice>
      )}
      {comparison.error && <Notice tone="error">{comparison.error}</Notice>}
      <DraftConflict draft={draft} />
      {draft.error && (
        <Notice tone="error">
          {draft.error}{' '}
          <button className="underline" onClick={draft.retry}>
            Повторить
          </button>
        </Notice>
      )}
      {history.error && (
        <Notice tone="error" onClose={history.ready ? history.clear : undefined}>
          {history.error}{' '}
          <button
            className="underline"
            disabled={!!history.busy}
            onClick={() => void history.run('Читаем журнал…', () => history.refresh())}
          >
            Обновить журнал
          </button>
        </Notice>
      )}
      {error && (
        <Notice tone="error" onClose={() => setError('')}>
          {error}
        </Notice>
      )}
      {!!result.length && (
        <Notice
          tone={rejected || unresolved ? 'warning' : 'good'}
          onClose={() => setLastBatch(undefined)}
        >
          {unresolved === result.length && !error
            ? 'WB принял запрос на создание карточек · ' +
              result.length +
              '. Дождитесь сверки с каталогом.'
            : 'Последняя отправка · ' +
              result.length +
              '. Создано · ' +
              created +
              '. Отклонено · ' +
              rejected +
              '. Ожидают сверки · ' +
              unresolved +
              '. Остатки подтверждены · ' +
              onSale +
              '.'}
        </Notice>
      )}
      {preview?.readOnly && (
        <Notice>
          У токена WB доступ только на чтение. Можно настроить черновики и шаблоны. Для экспорта
          замените токен.
        </Notice>
      )}
      {!preview?.readOnly &&
        preview?.stockPermissions &&
        (!preview.stockPermissions.marketplace || !preview.stockPermissions.prices) && (
          <Notice>
            Для начальных остатков FBS обновите токен WB. Не хватает прав на{' '}
            {[
              !preview.stockPermissions.marketplace && '«Маркетплейс»',
              !preview.stockPermissions.prices && '«Цены и скидки»',
            ]
              .filter(Boolean)
              .join(' и ')}
            .
          </Notice>
        )}
      {!!history.tracking && tab !== 'journal' && (
        <Notice>
          Автопроверка на паузе.{' '}
          <button className="underline" onClick={() => setTab('journal')}>
            Вернуться в журнал
          </button>
        </Notice>
      )}
      <div className="ot-tabs">
        {tabs.map(({ id, label, icon: Icon, count }) => (
          <button key={id} aria-pressed={tab === id} onClick={() => setTab(id)} disabled={busy}>
            <Icon size={15} />
            {label}
            <span className="ot-count">{count}</span>
          </button>
        ))}
        {connected && draft.ready && (
          <span
            className="ml-auto hidden shrink-0 items-center gap-1 self-center pb-1 text-xs text-muted-foreground md:flex"
            role="status"
          >
            {draft.state === 'saving' ? (
              <>
                <LoaderCircle size={13} className="animate-spin" />
                Сохраняем…
              </>
            ) : draft.pending ? (
              'Есть несохранённые поля'
            ) : (
              <>
                <Check size={14} />
                Черновик сохранён
              </>
            )}
          </span>
        )}
      </div>
      {tab === 'products' && !catalog.items.length && <Guide empty={catalog.complete} />}
      {tab === 'products' &&
        !!catalog.items.length &&
        catalog.complete &&
        !preview &&
        !comparison.loading && (
          <Notice>
            {wbId
              ? 'Нажмите «Предварительная загрузка», чтобы сравнить товары с WB.'
              : 'Подключите или выберите магазин WB для предварительной загрузки.'}
          </Notice>
        )}
      {!!catalog.items.length && (
        <div className={tab === 'products' ? 'contents' : 'hidden'}>
          <CatalogList
            key={preview ? 'wb' : 'ozon'}
            items={catalog.items}
            draft={draft.draft}
            update={draft.update}
            preview={preview}
            infos={infos}
            load={load}
            journal={history.rows}
            disabled={busy || (!!preview && !canEdit)}
            canPublish={!draft.pending && canEdit}
            start={start}
            create={(subject, after) => setEditor({ subject, after })}
          />
        </div>
      )}
      {tab === 'templates' && (
        <Templates
          draft={draft.draft}
          infos={infos}
          subjects={preview?.subjects ?? []}
          edit={(template) => setEditor({ template, subject: template?.subjectId })}
          update={draft.update}
          ready={canEdit}
        />
      )}
      {tab === 'journal' && (
        <Journal
          history={history}
          store={store}
          inventory={stock}
          photos={photos}
          open={(list, media) => (media ? setPhotos(list[0]) : setStock(list))}
          close={() => {
            setStock(undefined);
            setPhotos(undefined);
          }}
        />
      )}
      {editor && preview && (
        <TemplateEditor
          initial={editor.template}
          subjects={preview.subjects}
          today={preview.today}
          load={load}
          defaultInfo={editor.subject ? infos[editor.subject] : undefined}
          close={() => setEditor(undefined)}
          save={saveTemplate}
        />
      )}
      {confirm && (
        <ConfirmPublish
          {...confirm}
          infos={infos}
          store={store}
          busy={progress}
          close={() => setConfirm(undefined)}
          send={publish}
        />
      )}
      {help && (
        <Modal
          title="Как перенести товары"
          description="Создание новых карточек через API. Существующие карточки WB защищены от изменения."
          close={() => setHelp(false)}
        >
          <ol className="ot-text ml-4 list-decimal space-y-3">
            <li>
              Выберите магазины. Выгрузка читает весь каталог Ozon, включая архив. До подтверждения
              экспорта WB используется только для чтения.
            </li>
            <li>
              Выполните предварительную загрузку. Для каждой категории Ozon выберите предмет WB.
              Обязательные поля определяются по справочнику площадки. Проверьте спорные совпадения.
            </li>
            <li>
              Выделите товары и примените шаблон. Ручные значения имеют приоритет. Уникальные коды и
              обязательность маркировки проверяйте отдельно для каждого товара.
            </li>
            <li>
              Откройте строки с замечаниями, проверьте документы, габариты, цены и фото. Каждый
              артикул создаётся отдельно. Отзывы, акции и история заказов не переносятся.
            </li>
            <li>
              Подтвердите экспорт и оставьте журнал открытым для загрузки фотографий. После перерыва
              откройте журнал и обновите статусы. Повторять отправку не нужно.
            </li>
            <li>
              Когда WB подтвердит карточку и фотографии, выберите склад FBS, проверьте цены и
              отдельно подтвердите новое количество. При наличии документов дождитесь их проверки.
            </li>
          </ol>
        </Modal>
      )}
    </div>
  );
}

export function TransferPage({ workspaceId, accounts: initial }: Omit<Stores, 'pair'>) {
  const [accounts, setAccounts] = useState(initial);
  const [connection, setConnection] = useState(0);
  function only(market: TransferAccount['marketplace']) {
    const stores = initial.filter((a) => a.marketplace === market);
    return stores.length === 1 ? stores[0].id : '';
  }
  const [pair, setPair] = useState<AccountPair>(() => ({ ozonId: only('ozon'), wbId: only('wb') }));
  const catalog = useCatalog(pair.ozonId);
  return (
    <Workspace
      key={connection}
      accounts={accounts}
      pair={pair}
      workspaceId={workspaceId}
      catalog={catalog}
      disconnect={(a) => {
        setAccounts((old) => old.filter((s) => s.id !== a.id));
        setPair({ ...pair, wbId: '' });
        setConnection((v) => v + 1);
      }}
      connect={(value, account) => {
        if (account) setAccounts((old) => [account, ...old.filter((a) => a.id !== account.id)]);
        setPair(value);
        setConnection((v) => v + 1);
      }}
    />
  );
}
