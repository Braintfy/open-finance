// PURPOSE: Клиентский UI раздела «Юнит-экономика» с CRUD-вкладками.
// v0.22.0: вкладки динамические (rename / create / clone / delete) через
// /api/unit-economics/tabs. Default-вкладки (Ozon, Ozon мульти, Яндекс,
// Мой магазин) seed'ятся при первом визите. Custom — любой набор блоков.
'use client';

import Link from 'next/link';
import { DropdownSelect } from '@/components/unit-economics/dropdown-select';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Calculator,
  Table as TableIcon,
  Layers,
  Store,
  Warehouse,
  Plus,
  Pencil,
  Copy,
  Trash2,
  X,
  Check,
  MoreHorizontal,
} from 'lucide-react';
import { BlockGrid } from '@/components/blocks/block-grid';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import type { BlockInstance } from '@/lib/blocks/types';
import { cn } from '@/lib/utils';
import { SectionAiButton } from '@/components/blocks/section-ai-button';

export type ClientTab = {
  id: string;
  pageKey: string;
  label: string;
  icon: string | null;
  order: number;
  kind: 'default' | 'custom';
  defaultKey: string | null;
  blocks: BlockInstance[];
  hidden?: boolean;
};

const ICON_MAP: Record<string, React.ComponentType<{ className?: string }>> = {
  Calculator,
  Table: TableIcon,
  Layers,
  Store,
};

function iconFor(name: string | null): React.ComponentType<{ className?: string }> {
  return (name && ICON_MAP[name]) || Store;
}

/**
 * Резолвит `?tab=<slug>` в id вкладки. Slug может быть `defaultKey`
 * (для built-in) или `pageKey` (для custom). Возвращает undefined,
 * если параметр пустой / нет совпадений.
 */
function resolveTab(tabs: ClientTab[], param: string | null): string | undefined {
  if (!param) return undefined;
  return (
    tabs.find((t) => t.defaultKey === param)?.id ??
    tabs.find((t) => t.pageKey === param)?.id
  );
}

function tabParamFor(tab: ClientTab): string {
  return tab.defaultKey ?? tab.pageKey;
}

/**
 * Пишет `?tab=...` в URL через `history.replaceState` (без full navigation).
 * Не использует `useSearchParams`/router.push — иначе нужен Suspense
 * (см. `MEMORY.md` L220). Тот же паттерн в `admin/ai/local-models/page.tsx`.
 */
function syncTabToUrl(tab: ClientTab | undefined) {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (tab) url.searchParams.set('tab', tabParamFor(tab));
  else url.searchParams.delete('tab');
  window.history.replaceState(null, '', url);
}

export function UnitEconomicsClient({
  tenantId,
  workspaceId,
  initialTabs,
  initialTab,
}: {
  tenantId: string;
  /** Активный кабинет — часть ключа ремоунта грида (вкладки per-workspace). */
  workspaceId?: string;
  initialTabs: ClientTab[];
  initialTab?: string;
}) {
  const [allTabs, setTabs] = useState<ClientTab[]>(initialTabs);
  const tabs = useMemo(() => allTabs.filter(t => !t.hidden), [allTabs]);
  const visibleInitial = useMemo(() => initialTabs.filter(t => !t.hidden), [initialTabs]);
  // Honor deep links on the server too, so an unrelated tab cannot auto-import before hydration.
  const [active, setActive] = useState<string>(() =>
    resolveTab(visibleInitial, initialTab ?? null) ??
    visibleInitial.find(t => t.defaultKey === 'ozon-multi')?.id ?? visibleInitial[0]?.id ?? '',
  );

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);
  const mounted = useRef(false);
  const flush = useRef<(() => Promise<BlockInstance[] | null>) | null>(null);
  const onLayoutFlushReady = useCallback((save: typeof flush.current) => { flush.current = save; }, []);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const renameFromMenu = useRef<ClientTab | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingValue, setEditingValue] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [deleteConfirmFor, setDeleteConfirmFor] = useState<ClientTab | null>(null);
  const editInputRef = useRef<HTMLInputElement | null>(null);

  const activeTab = useMemo(() => tabs.find((t) => t.id === active), [tabs, active]);

  async function runAction(action: () => Promise<void>, saveFirst = true) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      if (saveFirst && activeTab) {
        const blocks = await flush.current?.();
        if (!mounted.current) return;
        if (!blocks) {
          setError('Не удалось сохранить последние изменения. Повторите попытку.');
          return;
        }
        setTabs(current => current.map(t => t.id === activeTab.id ? { ...t, blocks } : t));
      }
      await action();
    } catch {
      if (mounted.current) setError('Не удалось изменить вкладку. Проверьте подключение и активный кабинет.');
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  async function request(method: 'POST' | 'PATCH' | 'DELETE', id?: string, body?: object) {
    const base = '/api/unit-economics/tabs' + (id ? '/' + id : '');
    const url = workspaceId ? base + '?workspaceId=' + encodeURIComponent(workspaceId) : base;
    const res = await fetch(url, {
      method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok || !data.ok || !mounted.current) throw new Error('Tab change failed');
    return data;
  }

  function activate(tab?: ClientTab) {
    setActive(tab?.id ?? '');
    syncTabToUrl(tab);
  }

  function renameTab(id: string, label: string) {
    const trimmed = label.trim();
    setEditingId(null);
    if (!trimmed || tabs.find(t => t.id === id)?.label === trimmed) return;
    void runAction(async () => {
      await request('PATCH', id, { label: trimmed });
      setTabs(current => current.map(t => t.id === id ? { ...t, label: trimmed } : t));
    }, false);
  }

  function createTab(label: string, cloneFromPageKey?: string) {
    void runAction(async () => {
      const { tab } = await request('POST', undefined, { label, cloneFromPageKey });
      setTabs(current => [...current, tab].sort((a, b) => a.order - b.order));
      activate(tab);
      setShowCreate(false);
    });
  }

  function restoreTab(tab: ClientTab) {
    void runAction(async () => {
      await request('PATCH', tab.id, { restore: true });
      setTabs(current => current.map(t => t.id === tab.id ? { ...t, hidden: false } : t));
      activate(tab);
      setShowCreate(false);
    });
  }

  function deleteTab(id: string) {
    void runAction(async () => {
      const { kind } = await request('DELETE', id);
      setTabs(current => kind === 'default'
        ? current.map(t => t.id === id ? { ...t, hidden: true } : t)
        : current.filter(t => t.id !== id));
      if (active === id) activate(tabs.find(t => t.id !== id));
      setDeleteConfirmFor(null);
    });
  }

  function startRename(tab: ClientTab) {
    setEditingId(tab.id);
    setEditingValue(tab.label);
    setTimeout(() => {
      editInputRef.current?.focus();
      editInputRef.current?.select();
    }, 0);
  }

  return (
    <div className="mx-auto max-w-[1600px] space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 pb-3">
        <div className="min-w-0">
          <h1 className="truncate text-lg font-semibold tracking-tight">Юнит-экономика</h1>
          <p className="text-xs text-muted-foreground">
            Модели цен, затрат и прибыли. Расчёты зависят от выбранных тарифов и ваших допущений.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button asChild size="sm" variant="outline">
            <Link href="/app/warehouse?tab=costs"><Warehouse /> Себестоимость на складе</Link>
          </Button>
          {activeTab && (
            <SectionAiButton pageKey={activeTab.pageKey} pageLabel="Юнит-экономика" />
          )}
          <Button size="sm" variant="outline" disabled={busy} onClick={() => { setError(''); setShowCreate(true); }}>
            <Plus /> Новая вкладка
          </Button>
        </div>
      </div>

      {error && !showCreate && <p role="alert" className="text-sm text-destructive">{error}</p>}

      <div className="flex flex-wrap items-center gap-1 border-b border-border/40 pb-0">
        {tabs.map((tab) => {
          const Icon = iconFor(tab.icon);
          const isActive = active === tab.id;
          const isEditing = editingId === tab.id;
          return (
            <div
              key={tab.id}
              className={cn(
                'group flex max-w-full items-center gap-1 rounded-t-md border-b-2 px-2 py-1.5 transition-colors',
                isActive
                  ? 'border-primary text-foreground'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {isEditing ? (
                <input
                  ref={editInputRef}
                  value={editingValue}
                  maxLength={80}
                  aria-label="Название вкладки"
                  onChange={e => setEditingValue(e.target.value)}
                  onBlur={() => renameTab(tab.id, editingValue)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') e.currentTarget.blur();
                    if (e.key === 'Escape') setEditingId(null);
                  }}
                  className="h-7 w-32 rounded border border-border/60 bg-background px-1.5 text-sm outline-none focus:ring-1 focus:ring-primary"
                />
              ) : (
                <button
                  type="button" disabled={busy}
                  aria-pressed={isActive}
                  onClick={() => !isActive && void runAction(async () => activate(tab))}
                  onDoubleClick={() => startRename(tab)}
                  className="flex min-w-0 items-center gap-2 text-[13px]"
                  title={tab.label}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span className={cn('truncate', isActive && 'font-semibold')}>{tab.label}</span>
                </button>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    disabled={busy}
                    className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                    aria-label="Меню вкладки"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <MoreHorizontal className="h-3 w-3" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-44" onCloseAutoFocus={(event) => {
                  // Start after Radix restores focus. Otherwise its trigger immediately commits the old label.
                  if (renameFromMenu.current?.id !== tab.id) return;
                  event.preventDefault();
                  renameFromMenu.current = null;
                  startRename(tab);
                }}>
                  <DropdownMenuItem onSelect={() => { renameFromMenu.current = tab; }}>
                    <Pencil className="mr-2 h-3.5 w-3.5" /> Переименовать
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() =>
                      createTab(`${tab.label.slice(0, 72)} (копия)`, tab.pageKey)
                    }
                  >
                    <Copy className="mr-2 h-3.5 w-3.5" /> Дублировать
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() => setDeleteConfirmFor(tab)}
                    className="text-red-600 focus:text-red-700"
                  >
                    <Trash2 className="mr-2 h-3.5 w-3.5" /> {tab.kind === 'default' ? 'Скрыть' : 'Удалить'}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        })}
        {tabs.length === 0 && (
          <p className="px-2 py-3 text-xs text-muted-foreground">
            Нет вкладок. Создайте первую через «Новая вкладка».
          </p>
        )}
      </div>

      {activeTab && (
        <fieldset disabled={busy} aria-busy={busy} className="min-w-0">
          <BlockGrid
            key={`${workspaceId ?? 'default'}:${activeTab.pageKey}`}
            pageKey={activeTab.pageKey}
            tenantId={tenantId}
            workspaceId={workspaceId}
            initialBlocks={activeTab.blocks}
            onLayoutFlushReady={onLayoutFlushReady}
          />
        </fieldset>
      )}

      {showCreate && <CreateTabDialog
        busy={busy}
        error={error}
        hiddenTabs={allTabs.filter(t => t.hidden)}
        onRestore={restoreTab}
        open={showCreate}
        onClose={() => setShowCreate(false)}
        existingTabs={tabs}
        onCreate={createTab}
      />}

      <AlertDialog
        open={deleteConfirmFor !== null}
        onOpenChange={(o) => !o && setDeleteConfirmFor(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deleteConfirmFor?.kind === 'default' ? 'Скрыть' : 'Удалить'} вкладку «{deleteConfirmFor?.label}»?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteConfirmFor?.kind === 'default'
                ? 'Блоки и настройки сохранятся. Вернуть вкладку можно через «Новая вкладка».'
                : 'Вкладка и все её блоки будут удалены безвозвратно.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Отмена</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => deleteConfirmFor && deleteTab(deleteConfirmFor.id)}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleteConfirmFor?.kind === 'default' ? 'Скрыть' : 'Удалить'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function CreateTabDialog({
  busy, error, hiddenTabs, onRestore,
  open,
  onClose,
  existingTabs,
  onCreate,
}: {
  busy: boolean;
  error: string;
  hiddenTabs: ClientTab[];
  onRestore: (tab: ClientTab) => void;
  open: boolean;
  onClose: () => void;
  existingTabs: ClientTab[];
  onCreate: (label: string, cloneFromPageKey?: string) => void;
}) {
  const [label, setLabel] = useState('');
  const [cloneFrom, setCloneFrom] = useState<string>('');

  function reset() {
    setLabel('');
    setCloneFrom('');
  }

  function submit() {
    if (!label.trim()) return;
    onCreate(label.trim(), cloneFrom || undefined);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (!o) {
          reset();
          onClose();
        }
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Новая вкладка</DialogTitle>
          <DialogDescription>
            Создайте пустую вкладку или скопируйте существующую (вместе с блоками).
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="tab-label">Название</Label>
            <Input
              id="tab-label" maxLength={80}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="Например: Wildberries или Мой ассортимент"
              autoFocus
              onKeyDown={(e) => {
                if (e.key === 'Enter' && label.trim()) submit();
              }}
            />
          </div>
          <div className="space-y-1.5">
            <span className="text-sm">Скопировать из</span>
            <DropdownSelect
              value={cloneFrom}
              onChange={setCloneFrom}
              triggerClassName="h-9 w-full max-w-none text-sm"
              options={[{ value: '', label: 'Пустая вкладка' }, ...existingTabs.map(t => ({ value: t.pageKey, label: t.label }))]}
            />
          </div>
          {hiddenTabs.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-sm">Вернуть скрытые вкладки</p>
              <div className="flex flex-wrap gap-1">
                {hiddenTabs.map(t => (
                  <Button key={t.id} variant="outline" size="sm" disabled={busy} onClick={() => onRestore(t)}>
                    <span className="truncate">{t.label}</span>
                  </Button>
                ))}
              </div>
            </div>
          )}
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => { reset(); onClose(); }}>
            <X /> Отмена
          </Button>
          <Button onClick={submit} disabled={busy || !label.trim()}>
            <Check /> Создать
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
