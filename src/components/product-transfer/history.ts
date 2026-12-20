// PURPOSE: Resume from the server ledger. Only newly confirmed publications in this tab authorize automatic photo submission.
'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MAX_BATCH, type JournalRow } from '@/lib/product-transfer/model';
import { errorText, loadJournal, mergeJournal, refOf, request } from './data';

type Track = { deadline: number; automaticPhotos: boolean };
export function useHistory(ozonId: string, wbId: string, watch: boolean) {
  const pair = useMemo(() => ({ ozonId, wbId }), [ozonId, wbId]);
  const [rows, setRows] = useState<JournalRow[]>([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [tracking, setTracking] = useState<Map<string, Track>>(new Map());
  const working = useRef(false);
  const alive = useRef(false);
  const interval = useRef(2200);
  const merge = useCallback((updated: JournalRow[]) => {
    setRows((current) => mergeJournal(current, updated));
  }, []);
  const refresh = useCallback(
    async (signal?: AbortSignal): Promise<JournalRow[]> => {
      if (!ozonId || !wbId) return [];
      const entries = await loadJournal(pair, signal);
      if (!signal?.aborted) {
        merge(entries);
        setReady(true);
        setError('');
      }
      return entries;
    },
    [ozonId, wbId, pair, merge],
  );
  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    refresh(controller.signal).catch((e) => {
      if (!controller.signal.aborted) setError(errorText(e));
    });
    return () => {
      controller.abort();
      alive.current = false;
    };
  }, [refresh]);

  function track(list: JournalRow[], automaticPhotos = false) {
    setTracking((prev) => {
      const next = new Map(prev);
      for (const { id, receipt } of list) {
        if (receipt.status !== 'rejected')
          next.set(id, { deadline: Date.now() + 30 * 60 * 1000, automaticPhotos });
      }
      return next;
    });
    interval.current = 2200;
  }
  // A lock prevents a status click racing another request while React is rendering the result.
  const run = useCallback(
    async (message: string, action: () => Promise<unknown>) => {
      if (working.current || !alive.current) return;
      working.current = true;
      setBusy(message);
      setError('');
      try {
        await action();
      } catch (e) {
        setTracking(new Map());
        try {
          await refresh();
        } catch {
          setReady(false);
        }
        setError(errorText(e));
      } finally {
        working.current = false;
        setBusy('');
      }
    },
    [refresh],
  );

  const checkRows = useCallback(
    async (list: JournalRow[]) => {
      const result: JournalRow[] = [];
      for (let i = 0; i < list.length && alive.current; i += MAX_BATCH) {
        const checked = await request<JournalRow[]>({
          action: 'check',
          ...pair,
          rows: list.slice(i, i + MAX_BATCH).map(refOf),
        });
        merge(checked);
        result.push(...checked);
      }
      return result;
    },
    [pair, merge],
  );
  const sendPhotos = useCallback(
    async (row: JournalRow) => {
      const data = await request<JournalRow[]>({
        action: 'media',
        ...pair,
        ...refOf(row),
        confirmed: true,
      });
      merge(data);
      return data;
    },
    [pair, merge],
  );

  useEffect(() => {
    if (!watch || busy || !tracking.size || !ready) return;
    const timer = window.setTimeout(() => {
      void run('Сверяем с WB…', async () => {
        const next = new Map(tracking);
        for (const [id, job] of next) if (job.deadline < Date.now()) next.delete(id);
        if (document.visibilityState === 'visible' && next.size) {
          const pending = rows.filter((row) => next.has(row.id));
          const result = await checkRows(pending);
          for (const entry of result) {
            if (!alive.current || document.visibilityState !== 'visible') break;
            let r = entry.receipt;
            if (
              r.status === 'created' &&
              r.media === 'pending' &&
              next.get(entry.id)?.automaticPhotos
            ) {
              setBusy('Передаём фото · ' + r.vendorCode);
              const [sent] = await sendPhotos(entry);
              r = sent.receipt;
            }
            if (
              r.status === 'rejected' ||
              (r.status === 'created' && !['sending', 'accepted'].includes(r.media))
            )
              next.delete(entry.id);
          }
        }
        interval.current = Math.min(30000, Math.max(8000, interval.current * 2));
        setTracking(next);
      });
    }, interval.current);
    return () => window.clearTimeout(timer);
  }, [rows, tracking, busy, watch, ready, run, checkRows, sendPhotos]);

  return {
    pair,
    rows,
    ready,
    busy,
    error,
    refresh,
    merge,
    track,
    tracking: tracking.size,
    stop: () => setTracking(new Map()),
    run,
    clear: () => setError(''),
    check: (list: JournalRow[]) =>
      run('Сверяем с WB…', async () => {
        const latest = await refresh();
        const visible = new Set(list.map((row) => row.id));
        await checkRows(
          latest.filter((row) => visible.has(row.id) && row.receipt.status !== 'rejected'),
        );
      }),
    photos: (row: JournalRow) =>
      run('Передаём фото…', async () => {
        const sent = await sendPhotos(row);
        track(sent);
      }),
    gallery: (row: JournalRow) =>
      run('Сверяем галерею…', async () =>
        merge(
          await request({
            action: 'confirmGallery',
            ...pair,
            ...refOf(row),
            nmId: row.receipt.nmId!,
            photoCount: row.receipt.photoCount,
            confirmed: true,
          }),
        ),
      ),
    verify: (row: JournalRow) =>
      run('Сверяем остаток…', async () =>
        merge(await request({ action: 'verifyStock', ...pair, ...refOf(row) })),
      ),
  };
}
export type History = ReturnType<typeof useHistory>;
