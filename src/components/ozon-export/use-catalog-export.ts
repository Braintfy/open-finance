// PURPOSE: Keep explicit card choices across search pages and download a server-built file for one version.
import { useEffect, useRef, useState } from 'react';
import type { VersionRow } from '@/lib/ozon-export/history-types';

export type CatalogFormat = 'wb' | 'yandex' | 'xlsx';
export type Selection = 'active' | 'all' | 'selected';
export const maxCards = 2000;
const unavailable = 'Не удалось скачать файл. Проверьте соединение и попробуйте ещё раз.';

function saveFile(blob: Blob, filename: string) {
  const link = document.createElement('a');
  link.download = filename;
  link.href = URL.createObjectURL(blob);
  link.hidden = true;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    // The browser may only start reading the object URL after this click handler returns.
    setTimeout(() => URL.revokeObjectURL(link.href), 15000);
  }
}

export function useCatalogExport(ozonId: string, id: string, pin: () => void) {
  const [format, setFormat] = useState<CatalogFormat>('wb');
  const [selection, setSelection] = useState<Selection>('active');
  // Only the card's Ozon product ID and archive flag are needed to track the selection.
  const [marked, setMarked] = useState(() => new Map<string, boolean>());
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error?: boolean; text: string }>();
  const active = useRef<AbortController>();

  // The parent is keyed by store and version. Never save a late reply after either changes.
  useEffect(
    () => () => {
      active.current?.abort();
      active.current = undefined;
    },
    [],
  );

  function mark(rows: VersionRow[], checked: boolean) {
    if (active.current) return;
    const next = new Map(marked);
    for (const row of rows) {
      if (row.change === 'removed') continue;
      if (checked) next.set(row.productId, row.archived);
      else next.delete(row.productId);
    }
    if (next.size > maxCards) {
      setNotice({
        error: true,
        text: 'За один раз можно отметить до 2 000 карточек. Снимите часть отметок.',
      });
      return;
    }
    setNotice(undefined);
    pin();
    setSelection('selected');
    setMarked(next);
  }

  async function download() {
    if (active.current || (selection === 'selected' && !marked.size)) return;
    pin();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 90000);
    active.current = controller;
    setBusy(true);
    setNotice(undefined);
    try {
      const response = await fetch('/api/ozon-export/catalog', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Ozon-Export': '1' },
        mode: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        signal: controller.signal,
        body: JSON.stringify({
          ozonId,
          id,
          format,
          selection,
          productIds: selection === 'selected' ? [...marked.keys()] : undefined,
        }),
      });
      if (!response.ok) {
        const reply = await response.json().catch(() => null);
        if (active.current === controller)
          setNotice({
            error: true,
            text: (typeof reply?.error === 'string' && reply.error) || unavailable,
          });
        return;
      }
      const header = response.headers.get('content-disposition') ?? '';
      const file = /^attachment;\s*filename="([a-z0-9_-]{1,128}\.(xml|yml|xlsx))"$/i.exec(header);
      if (response.status !== 200 || !file) throw new Error();
      const extension = file[2].toLowerCase();
      if (format === 'yandex' ? extension === 'xlsx' : extension !== 'xlsx') throw new Error();
      const blob = await response.blob();
      if (!blob.size || controller.signal.aborted) throw new Error();
      if (active.current !== controller) return;
      saveFile(blob, file[1]);
      setNotice({ text: 'Файл передан браузеру · ' + file[1] });
    } catch {
      if (active.current === controller) setNotice({ error: true, text: unavailable });
    } finally {
      clearTimeout(timeout);
      if (active.current === controller) {
        active.current = undefined;
        setBusy(false);
      }
    }
  }

  return {
    busy,
    notice,
    format,
    selection,
    marked,
    mark,
    download,
    changeFormat(value: CatalogFormat) {
      setNotice(undefined);
      pin();
      setFormat(value);
    },
    choose(value: Selection) {
      setNotice(undefined);
      pin();
      setSelection(value);
    },
    clear() {
      setNotice(undefined);
      setMarked(new Map());
    },
  };
}
