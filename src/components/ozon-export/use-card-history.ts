// PURPOSE: Scope version reads to a shop and discard superseded replies, including older search results.
import { useEffect, useState } from 'react';
import type {
  HistoryList,
  VersionDetail,
  VersionPage,
  VersionRequest,
} from '@/lib/ozon-export/history-types';
import type { ExportJob, ExportOptions } from '@/lib/ozon-export/types';

const path = '/api/ozon-export/history';
export const cardOptions: ExportOptions = {
  scope: 'products',
  source: 'api',
  raw: true,
  photos: true,
  videos: true,
};

export function isCapture({ options }: Pick<ExportJob, 'options'>) {
  return (
    options.source === 'api' &&
    options.scope === 'products' &&
    options.photos &&
    options.videos &&
    options.raw
  );
}

export function downloadUrl(ozonId: string, id: string) {
  return path + '?' + new URLSearchParams({ ozonId, id });
}

// Never use a source URL or an unrestricted file path from a card.
export function localMedia(value: string) {
  return value.startsWith(path + '?') && !/[\r\n\\#]/.test(value);
}

type Results = { versions: HistoryList; cards: VersionPage; card: VersionDetail };
const failure = 'Не удалось открыть историю. Проверьте соединение и повторите запрос.';

export function useCardHistory<R extends VersionRequest>(request: R, revision = '') {
  type Data = Results[R['action']];
  const [attempt, setAttempt] = useState(0);
  const [reply, setReply] = useState<{ body: string; key: string; error?: string; data?: Data; status?: number }>();
  const body = JSON.stringify(request);
  const key = JSON.stringify([body, revision, attempt]);
  useEffect(() => {
    let mounted = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45000);
    async function read() {
      try {
        const response = await fetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Ozon-Export': '1' },
          cache: 'no-store',
          redirect: 'error',
          mode: 'same-origin',
          signal: controller.signal,
          body,
        });
        const result = (await response.json()) as { ok: boolean; error?: string; data?: Data };
        if (!mounted) return;
        setReply(
          response.ok && result.ok && result.data
            ? { body, key, data: result.data }
            : { body, key, error: result.error || failure, status: response.status },
        );
      } catch {
        if (mounted) setReply({ body, key, error: failure });
      } finally {
        clearTimeout(timeout);
      }
    }
    void read();
    return () => {
      mounted = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [key, body]);
  const loading = reply?.key !== key;
  return {
    loading,
    // Keep this shop's version selector mounted during background refresh only.
    data: !loading || (request.action === 'versions' && reply?.body === body) ? reply?.data : undefined,
    zipOnly: !loading && reply?.status === 413,
    error: loading ? undefined : reply?.error,
    retry: () => setAttempt((n) => n + 1),
  };
}

export function useVersions(ozonId: string, jobs?: ExportJob[]) {
  // The jobs API polls while running. Re-read the list just when a capture finishes.
  const newest = jobs?.find(
    (j) => isCapture(j) && (j.status === 'ready' || j.status === 'partial'),
  );
  return useCardHistory({ action: 'versions', ozonId }, newest?.id);
}
