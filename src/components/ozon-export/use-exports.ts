// PURPOSE: Poll one selected store while a job runs. Never retry a state-changing command automatically.
import { useCallback, useEffect, useRef, useState } from 'react';
import { isCapture } from './use-card-history';
import type { ExportOptions, ExportResponse, ReviewProbe } from '@/lib/ozon-export/types';

type Action =
  | { action: 'list' | 'probe' }
  | { action: 'start'; options: ExportOptions }
  | { action: 'cancel'; id: string };
const issue = 'Не удалось получить ответ. Обновите список перед повторной сборкой.';
export function useExports(ozonId: string) {
  const [jobs, setJobs] = useState<ExportResponse['jobs']>();
  const [probe, setProbe] = useState<ReviewProbe>();
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const active = useRef<{ controller: AbortController; action: string }>();
  const execute = useCallback(
    async (command: Action, files: File[] = [], background = false) => {
      if (active.current && (active.current.action !== 'list' || background)) return;
      active.current?.controller.abort();
      const controller = new AbortController();
      active.current = { controller, action: command.action };
      if (!background) {
        setPending(command.action === 'start' && isCapture(command) ? 'capture' : command.action);
        setError('');
      }
      const timeout = setTimeout(
        () => controller.abort(),
        command.action === 'start' ? 120000 : 60000,
      );
      try {
        const data = JSON.stringify({ ozonId, ...command });
        const headers: Record<string, string> = { 'X-Ozon-Export': '1' };
        let body: BodyInit = data;
        if (files.length) {
          const form = new FormData();
          form.set('command', data);
          for (const file of files) form.append('file', file);
          body = form;
        } else headers['Content-Type'] = 'application/json';
        const response = await fetch('/api/ozon-export', {
          method: 'POST',
          headers,
          body,
          cache: 'no-store',
          mode: 'same-origin',
          redirect: 'error',
          signal: controller.signal,
        });
        const reply = (await response.json().catch(() => null)) as {
          ok: boolean;
          error?: string;
          data?: ExportResponse;
        } | null;
        if (active.current?.controller !== controller) return;
        if (!response.ok || !reply?.ok || !reply.data) {
          setError(
            reply?.error ?? (response.status === 413 ? 'Уменьшите размер выбранных CSV.' : issue),
          );
          return;
        }
        setError('');
        setJobs(reply.data.jobs);
        if (reply.data.probe) setProbe(reply.data.probe);
      } catch {
        if (active.current?.controller === controller) setError(issue);
      } finally {
        clearTimeout(timeout);
        if (active.current?.controller === controller) {
          active.current = undefined;
          setPending('');
        }
      }
    },
    [ozonId],
  );

  useEffect(() => {
    void execute({ action: 'list' });
    const focus = () => {
      if (!document.hidden) void execute({ action: 'list' }, [], true);
    };
    document.addEventListener('visibilitychange', focus);
    return () => {
      document.removeEventListener('visibilitychange', focus);
      active.current?.controller.abort();
      active.current = undefined;
    };
  }, [execute]);

  const running = jobs?.find((job) => job.status === 'running');
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(
      () => {
        if (!document.hidden) void execute({ action: 'list' }, [], true);
      },
      error ? 15000 : 2500,
    );
    return () => clearInterval(timer);
  }, [running, execute, error]);
  return { jobs, probe, running, pending, error, execute };
}
