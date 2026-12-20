// PURPOSE: Consent, local preview, cancelable AI generation and explicit report persistence for Ozon.
'use client';

import { useEffect, useRef, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { readOzonEvents } from '@/lib/marketplaces/ozon/ai-insights-stream';
import { Button } from '@/components/ui/button';
import { InsightCard } from '@/components/unit-economics/ozon-insight-card';
import { renderInlineMd } from '@/components/unit-economics/inline-md';
import {
  buildInsightContext,
  parseAiInsightsReport,
  reportPeriodKey,
  reportPeriodLabel,
  reportTimeLabel,
  type OzonInsightSnapshot,
  type ParsedAiReport,
} from '@/lib/blocks/catalog/unit-ozon-ai-insights-types';

type Props = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  blockId: string;
  accountId: string;
  snapshot: OzonInsightSnapshot;
  onSaved: () => void;
};

type Generated = ParsedAiReport & { model: string | null; generatedAt: string };
type Oldest = { id: string; createdAt: string; periodKey: string | null };
const path = '/api/marketplaces/ozon/ai-insights';

export function OzonAiInsightsDialog({
  open, onOpenChange, blockId, accountId, snapshot, onSaved,
}: Props) {
  const periodKey = reportPeriodKey(snapshot.current);
  const [query, setQuery] = useState('');
  const [report, setReport] = useState<Generated | null>(null);
  const [busy, setBusy] = useState<'generating' | 'saving' | null>(null);
  const [oldest, setOldest] = useState<Oldest | null>(null);
  const [notice, setNotice] = useState('');
  const request = useRef<AbortController | null>(null);

  useEffect(() => () => request.current?.abort(), []);

  function stop() {
    request.current?.abort();
    request.current = null;
    setBusy(null);
    setNotice('Запрос остановлен. Отчёт не сохранён.');
  }

  async function generate() {
    if (request.current) return;
    const ctrl = new AbortController();
    request.current = ctrl;
    setNotice('');
    setReport(null);
    setOldest(null);
    setBusy('generating');
    try {
      const res = await fetch(path, {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ consent: true, snapshot, userQuery: query.trim() || undefined }),
      });
      if (ctrl.signal.aborted) return;
      if (!res.ok || !res.body) {
        setNotice(res.status === 429 ? 'Слишком много запросов. Повторите через минуту.'
          : 'Не удалось запустить анализ. Проверьте настройки ИИ и повторите попытку.');
        return;
      }
      for await (const event of readOzonEvents(res.body)) {
        if (ctrl.signal.aborted) return;
        if (event.type === 'start' || event.type === 'token') continue;
        if (event.type !== 'done' || typeof event.content !== 'string') throw new Error();
        const parsed = parseAiInsightsReport(event.content);
        if (!parsed) {
          setNotice('Не удалось разобрать ответ ИИ. Сформируйте отчёт ещё раз.');
          return;
        }
        setReport({
          ...parsed,
          model: typeof event.model === 'string' ? event.model.slice(0, 120) : null,
          generatedAt: new Date().toISOString(),
        });
        return;
      }
      throw new Error();
    } catch {
      if (!ctrl.signal.aborted) setNotice('Ответ ИИ прервался. Повторите запрос.');
    } finally {
      if (request.current === ctrl) {
        request.current = null;
        setBusy(null);
      }
    }
  }

  async function save(overwriteId?: string) {
    if (!report || request.current) return;
    const ctrl = new AbortController();
    request.current = ctrl;
    setNotice('');
    setBusy('saving');
    try {
      const res = await fetch(path + '/reports', {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountId, blockId, periodKey, model: report.model,
          summary: report.summary, insights: report.insights, overwriteId,
        }),
      });
      const result = await res.json();
      if (ctrl.signal.aborted) return;
      if (res.status === 409) {
        if (result.needsOverwrite && result.oldest?.id) {
          setOldest(result.oldest);
        } else {
          setOldest(null);
          setNotice('История блока заполнена. Освободите место в истории того магазина, где сохранены отчёты.');
        }
        return;
      }
      if (!res.ok || !result.ok) throw new Error();
      onSaved();
      onOpenChange(false);
    } catch {
      if (!ctrl.signal.aborted) setNotice('Не удалось подтвердить сохранение. Проверьте историю отчётов.');
    } finally {
      if (request.current === ctrl) {
        request.current = null;
        setBusy(null);
      }
    }
  }

  return (
    <Dialog open={open} onOpenChange={(value) => {
      if (busy === 'saving') return;
      if (!value) request.current?.abort();
      onOpenChange(value);
    }}>
      <DialogContent className="max-h-[90dvh] w-[calc(100%-1rem)] max-w-2xl overflow-y-auto rounded-lg p-4 text-sm [overflow-wrap:anywhere]">
        <DialogHeader className="pr-6 text-left">
          <DialogTitle>Анализ Ozon с помощью ИИ</DialogTitle>
          <DialogDescription>{reportPeriodLabel(periodKey)}</DialogDescription>
        </DialogHeader>
        {!report ? (
          <>
            <div className="space-y-2">
              <p className="font-medium">Что получит модель</p>
              <p className="whitespace-pre-line rounded-md bg-muted/60 p-3 text-xs leading-relaxed">
                {buildInsightContext(snapshot)}
              </p>
            </div>
            <label className="grid min-w-0 gap-1 text-xs">
              Вопрос к сводке, по желанию
              <textarea className="min-h-16 w-full min-w-0 rounded-md border bg-background p-2 text-sm"
                maxLength={1000} value={query} disabled={!!busy} onChange={(event) => setQuery(event.target.value)}
                placeholder="Что стоит проверить по возвратам?" />
            </label>
            <p className="text-xs text-muted-foreground">
              Сводку и вопрос получит настроенная модель. Если выбран внешний сервис, данные уйдут ему.
              Не указывайте ключи, пароли и персональные данные.
            </p>
            {busy === 'generating' ? (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p role="status">ИИ готовит отчёт…</p>
                <Button size="sm" variant="outline" onClick={stop}>Остановить</Button>
              </div>
            ) : (
              <div className="flex flex-wrap justify-end gap-2">
                <Button variant="outline" onClick={() => onOpenChange(false)}>Закрыть</Button>
                <Button onClick={generate}>Отправить в ИИ</Button>
              </div>
            )}
          </>
        ) : (
          <>
            <div className="space-y-1 text-xs text-muted-foreground">
              <p>Создано {reportTimeLabel(report.generatedAt)}{report.model && ' · ' + report.model}</p>
              <p>Отчёт пока не сохранён. Проверьте выводы ИИ по исходным данным.</p>
            </div>
            {report.summary && <p className="rounded-md bg-muted/60 p-3">{renderInlineMd(report.summary)}</p>}
            {report.insights.map((insight, i) => <InsightCard key={i} insight={insight} />)}
            {oldest ? (
              <div className="space-y-2 rounded-md border p-3">
                <p>Лимит блока исчерпан. Заменить самый ранний отчёт этого магазина?</p>
                <p className="text-xs">{reportPeriodLabel(oldest.periodKey)} · Сохранено {reportTimeLabel(oldest.createdAt)}</p>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button disabled={!!busy} variant="outline" onClick={() => setOldest(null)}>Отмена</Button>
                  <Button disabled={!!busy} variant="destructive" onClick={() => save(oldest.id)}>
                    {busy ? 'Сохраняем…' : 'Заменить отчёт'}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap justify-end gap-2">
                <Button disabled={!!busy} variant="outline" onClick={() => {
                  setReport(null);
                  setNotice('');
                }}>К сводке</Button>
                <Button disabled={!!busy} onClick={() => save()}>{busy ? 'Сохраняем…' : 'Сохранить отчёт'}</Button>
              </div>
            )}
          </>
        )}
        {notice && <p role="status" className="text-xs">{notice}</p>}
      </DialogContent>
    </Dialog>
  );
}
