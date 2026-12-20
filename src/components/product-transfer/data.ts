// PURPOSE: Client requests, complete Ozon pagination, optimistic draft saving and resumable WB history.
'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  emptyDraft,
  MAX_BATCH,
  MAX_TRANSFER_BYTES,
  type AccountPair,
  type CatalogItem,
  type Draft,
  type DraftRecord,
  type JournalRow,
  type TransferSelection,
} from '@/lib/product-transfer/model';
import {
  draftLimitError,
  reconcileDraft,
  type DraftConflictInfo,
} from '@/lib/product-transfer/draft';
import type { TransferRequest } from '@/lib/product-transfer/validation';

export const errorText = (e: unknown) =>
  e instanceof Error ? e.message : 'Не удалось выполнить действие.';
export const refOf = ({ id, revision }: JournalRow) => ({ id, revision });
function pauseRead(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    function cancel() {
      clearTimeout(timer);
      reject(new Error('Загрузка приостановлена.'));
    }
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
  });
}
export async function request<T>(
  body: TransferRequest,
  signal?: AbortSignal,
  allowWait = true,
): Promise<T> {
  const response = await fetch('/api/product-transfer', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Product-Transfer': '1' },
    body: JSON.stringify(body),
    signal,
    cache: 'no-store',
  }).catch((e: unknown) => {
    if (signal?.aborted) throw e;
    const write = ['publish', 'media', 'stock'].includes(body.action);
    throw new Error(
      write
        ? 'Связь с сервером прервалась. Запрос мог дойти до WB. Сначала проверьте журнал переноса.'
        : 'Нет связи с сервером. Проверьте подключение и повторите попытку.',
    );
  });
  const json = await response.json().catch(() => null);
  // Large, paged reads may span more than one local rate-limit window. Only
  // retry the current read once, and only on the hub's explicit Retry-After.
  if (
    response.status === 429 &&
    allowWait &&
    ['catalog', 'journal', 'subject'].includes(body.action)
  ) {
    const seconds = Number(response.headers.get('Retry-After'));
    if (Number.isInteger(seconds) && seconds > 0 && seconds <= 60) {
      await pauseRead(seconds * 1000, signal);
      return request<T>(body, signal, false);
    }
  }
  if (!response.ok || !json?.ok)
    throw new Error(
      json?.error ??
        (response.status === 401
          ? 'Войдите в Open Finance заново.'
          : body.action === 'draft' || body.action === 'save'
            ? 'Ответ сервера не получен. Повторите попытку.'
            : 'Ответ сервера не получен. Сначала сверьте журнал переноса.'),
    );
  return json.data as T;
}

type SourcePage = {
  items: CatalogItem[];
  nextCursor: string | null;
  total: number | null;
  warnings: string[];
};
export function useCatalog(ozonId: string) {
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [complete, setComplete] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const stop = useRef<AbortController>();
  const cursor = useRef<string>();
  const catalog = useRef(new Map<string, CatalogItem>());
  const visited = useRef(new Set<string>());
  const reset = useCallback(() => {
    stop.current?.abort();
    cursor.current = undefined;
    catalog.current.clear();
    visited.current.clear();
    setItems([]);
    setWarnings([]);
    setComplete(false);
    setError('');
    setLoading(false);
  }, []);
  useEffect(() => {
    reset();
    return () => stop.current?.abort();
  }, [ozonId, reset]);

  async function load(resume = false) {
    if (!ozonId || loading) return;
    if (!resume) reset();
    const controller = new AbortController();
    stop.current = controller;
    setLoading(true);
    setError('');
    try {
      for (;;) {
        const page = await request<SourcePage>(
          { action: 'catalog', ozonId, cursor: cursor.current },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (
          page.nextCursor &&
          (visited.current.has(page.nextCursor) || visited.current.size >= 2000)
        )
          throw new Error(
            'Каталог не завершён. Ozon повторил страницу или превышен предел выгрузки. Обновите каталог.',
          );
        if (page.nextCursor) visited.current.add(page.nextCursor);
        for (const item of page.items) {
          const prev = catalog.current.get(item.product.id);
          if (prev && prev.product.archived !== item.product.archived)
            throw new Error('За время выгрузки изменился состав архива. Загрузите товары заново.');
          catalog.current.set(item.product.id, item);
        }
        setItems([...catalog.current.values()]);
        setWarnings((old) => [...new Set([...old, ...page.warnings])]);
        cursor.current = page.nextCursor ?? undefined;
        if (!page.nextCursor) {
          if (page.total !== null && page.total !== catalog.current.size)
            throw new Error(
              'Число уникальных товаров не совпало с ответом Ozon. Загрузите товары заново.',
            );
          setComplete(true);
          break;
        }
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(errorText(e));
    } finally {
      if (stop.current === controller) setLoading(false);
    }
  }
  return {
    items,
    warnings,
    complete,
    loading,
    error,
    resumable: !!cursor.current,
    load,
    pause: () => {
      stop.current?.abort();
      setLoading(false);
      setError('Загрузка приостановлена.');
    },
  };
}
export type Catalog = ReturnType<typeof useCatalog>;

function draftError(error: unknown) {
  const text = errorText(error);
  return /[а-яё]/i.test(text) ? text : 'Проверьте соединение и повторите попытку.';
}

export function useDraft(ozonId: string, wbId: string, workspaceId: string) {
  const [draft, setDraft] = useState(emptyDraft);
  const [state, setState] = useState<'loading' | 'ready' | 'saving' | 'failed'>('loading');
  const [error, setError] = useState('');
  const [limitError, setLimitError] = useState('');
  const [merged, setMerged] = useState(false);
  const [conflict, setConflict] = useState<DraftConflictInfo>();
  const [resolutionError, setResolutionError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const saved = useRef<DraftRecord>();
  const dirty = useRef<Draft | null>(null);
  const saving = useRef<Promise<number> | null>(null);
  const unanswered = useRef<Draft>();
  const paused = useRef(false);
  const signal = useRef<AbortSignal>();
  const read = useCallback(
    (abort?: AbortSignal) =>
      request<DraftRecord>({ action: 'draft', ozonId, wbId, workspaceId }, abort),
    [ozonId, wbId, workspaceId],
  );

  useEffect(() => {
    if (!ozonId || !wbId) return;
    const controller = new AbortController();
    signal.current = controller.signal;
    setState('loading');
    setError('');
    read(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        saved.current = data;
        setDraft(data.draft);
        setState('ready');
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setError('Не удалось загрузить черновик. ' + draftError(e));
          setState('failed');
        }
      });
    return () => controller.abort();
  }, [ozonId, wbId, read, attempt]);

  const flush = useCallback(async (): Promise<number> => {
    if (paused.current) throw new Error('Сначала выберите версию черновика.');
    if (!saved.current) throw new Error('Дождитесь загрузки черновика.');
    if (saving.current) return saving.current;
    if (!dirty.current) return saved.current.revision;
    const abort = signal.current;
    setState('saving');
    setError('');

    const save = async () => {
      let recoveries = 0;
      while (dirty.current && saved.current && !abort?.aborted) {
        const base = saved.current;
        const value = dirty.current;
        let failure: unknown;
        // An earlier write might have succeeded even if both its response
        // and the subsequent read were lost. Check that version before retrying.
        if (!unanswered.current) {
          try {
            const result = await request<{ revision: number }>({
              action: 'save',
              ozonId,
              wbId,
              workspaceId,
              revision: base.revision,
              draft: value,
            });
            saved.current = { revision: result.revision, draft: value };
            if (dirty.current === value) dirty.current = null;
            continue;
          } catch (e) {
            unanswered.current = value;
            failure = e;
          }
        }
        // Covers revision conflicts and transport errors. Always reread before
        // deciding whether it is safe to write, including edits queued meanwhile.
        const server = await read(abort);
        if (abort?.aborted || !dirty.current) break;
        const result = reconcileDraft(base, unanswered.current, dirty.current, server);
        unanswered.current = undefined;
        if (result.kind === 'unchanged') {
          if (failure) throw failure;
          continue;
        }
        if (result.kind === 'conflict') {
          paused.current = true;
          setConflict(result.conflict);
          throw new Error('Выберите версию черновика.');
        }
        saved.current = server;
        if (result.kind === 'saved') {
          dirty.current = null;
          setDraft(server.draft);
          break;
        }
        dirty.current = result.draft;
        setDraft(result.draft);
        if (result.merged) setMerged(true);
        if (++recoveries >= 3)
          throw new Error(
            'Черновик продолжают менять в другой вкладке. Повторите сохранение позже.',
          );
      }
      if (abort?.aborted || !saved.current) throw new Error('Раздел закрыт.');
      setState('ready');
      return saved.current.revision;
    };
    saving.current = save();
    try {
      return await saving.current;
    } catch (e) {
      if (!abort?.aborted) {
        setState('failed');
        if (!paused.current)
          setError('Черновик не сохранён. Правки остались в этой вкладке. ' + draftError(e));
      }
      throw e;
    } finally {
      saving.current = null;
    }
  }, [ozonId, wbId, workspaceId, read]);

  function update(value: Draft): boolean {
    if (!saved.current || paused.current) return false;
    const problem = draftLimitError(value);
    setLimitError(problem);
    if (problem) return false;
    setDraft(value);
    dirty.current = value;
    void flush().catch(() => {});
    return true;
  }

  async function resolve(choice: 'local' | 'server') {
    if (!conflict || !paused.current || state === 'saving') return;
    setResolutionError('');
    if (choice === 'server') {
      setState('saving');
      try {
        // The other tab may have saved again while the dialog was open.
        const current = await read(signal.current);
        if (signal.current?.aborted) return;
        saved.current = current;
        dirty.current = null;
        setDraft(current.draft);
        setState('ready');
        setMerged(false);
      } catch (e) {
        setState('failed');
        setResolutionError(
          'Загрузка не удалась. Ваши правки сохранены в этой вкладке. ' + draftError(e),
        );
        return;
      }
    } else {
      // Use exactly the revision the user reviewed. Another concurrent update
      // still goes through the same compare-and-swap protection.
      saved.current = conflict.server;
    }
    paused.current = false;
    setConflict(undefined);
    if (choice === 'local') update(conflict.local);
  }

  useEffect(() => {
    function unsaved(e: BeforeUnloadEvent) {
      if (dirty.current) {
        e.preventDefault();
        e.returnValue = '';
      }
    }
    window.addEventListener('beforeunload', unsaved);
    return () => window.removeEventListener('beforeunload', unsaved);
  }, []);
  return {
    draft,
    update,
    flush,
    state,
    error,
    ready: !!saved.current && !conflict,
    pending: !!dirty.current,
    retry: () => {
      if (paused.current) return;
      if (saved.current) void flush().catch(() => {});
      else setAttempt((n) => n + 1);
    },
    conflict,
    resolve,
    resolutionError,
    merged,
    dismissMerge: () => setMerged(false),
    limitError,
    dismissLimit: () => setLimitError(''),
  };
}

export async function loadJournal(pair: AccountPair, signal?: AbortSignal) {
  let after: string | undefined;
  const result: JournalRow[] = [];
  do {
    const page: { rows: JournalRow[]; next: string | null } = await request(
      { action: 'journal', ...pair, after },
      signal,
    );
    result.push(...page.rows);
    if (page.next && (page.next === after || result.length > 50000))
      throw new Error('Журнал слишком большой. Нужна архивация.');
    after = page.next ?? undefined;
  } while (after);
  return result;
}
export function mergeJournal(current: JournalRow[], rows: JournalRow[]) {
  const index = new Map(current.map((row) => [row.id, row]));
  for (const row of rows)
    if ((index.get(row.id)?.revision ?? 0) < row.revision) index.set(row.id, row);
  return [...index.values()].sort((a, b) =>
    b.receipt.submittedAt.localeCompare(a.receipt.submittedAt),
  );
}
export function batches(rows: TransferSelection[]) {
  const encoder = new TextEncoder();
  const result: TransferSelection[][] = [];
  let size = 0;
  const limit = MAX_TRANSFER_BYTES - 2048;
  for (const row of rows) {
    const bytes = encoder.encode(JSON.stringify(row)).length + 1;
    if (bytes > limit)
      throw new Error('Слишком большой объём данных по артикулу «' + row.product.offerId + '».');
    if (!result.length || result[result.length - 1].length >= MAX_BATCH || size + bytes > limit) {
      result.push([]);
      size = 0;
    }
    result[result.length - 1].push(row);
    size += bytes;
  }
  return result;
}
