// PURPOSE: Refresh WB comparison, then resolve only subjects already used by this workspace's edits and templates.
'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { editFor } from '@/lib/product-transfer/compare';
import type { CatalogItem, Draft, Preview, SubjectInfo } from '@/lib/product-transfer/model';
import { request, errorText } from './data';
import type { Directory } from './editor';

export function usePreview(wbId: string) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [infos, setInfos] = useState<Directory>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const controller = useRef<AbortController>();
  const cache = useRef(new Map<number, Promise<SubjectInfo>>());
  useEffect(() => () => controller.current?.abort(), []);
  function reset() {
    controller.current?.abort();
    cache.current.clear();
    setInfos({});
    setPreview(null);
    setError('');
  }
  const resolve = useCallback(
    async (id: number, target: Preview | null): Promise<SubjectInfo> => {
      const subject = target?.subjects.find((s) => s.id === id);
      if (!subject)
        throw new Error('Предмет № ' + id + ' больше не найден в WB. Выберите другой предмет.');
      const prev = cache.current.get(id);
      if (prev) return prev;
      const signal = controller.current?.signal;
      const task = request<SubjectInfo>({ action: 'subject', wbId, subjectId: id }, signal).then(
        (info) => {
          const entry = { ...info, subject };
          if (!signal?.aborted) setInfos((current) => ({ ...current, [id]: entry }));
          return entry;
        },
      );
      cache.current.set(id, task);
      try {
        return await task;
      } catch (e) {
        if (!signal?.aborted) cache.current.delete(id);
        throw e;
      }
    },
    [wbId],
  );
  async function compare(items: CatalogItem[], draft: Draft, refresh: () => Promise<unknown>) {
    if (loading) return;
    reset();
    setLoading(true);
    controller.current = new AbortController();
    const { signal } = controller.current;
    try {
      await refresh();
      const data = await request<Preview>({ action: 'preview', wbId }, signal);
      if (signal.aborted) return;
      setPreview(data);
      const ids = new Set([
        ...items.map((item) => editFor(item, draft).subjectId),
        ...draft.templates.map((t) => t.subjectId),
      ]);
      let firstError = '';
      for (const id of ids) {
        if (signal.aborted) return;
        if (!id) continue;
        try {
          await resolve(id, data);
        } catch (e) {
          firstError ||= errorText(e);
        }
      }
      if (firstError) setError('Некоторые требования WB не загружены. ' + firstError);
    } catch (e) {
      if (!signal.aborted) setError(errorText(e));
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }
  return {
    preview,
    infos,
    error,
    loading,
    reset,
    load: (id: number) => resolve(id, preview),
    compare,
    reserve: (count: number) =>
      setPreview((data) => (data ? { ...data, quota: Math.max(0, data.quota - count) } : null)),
  };
}
