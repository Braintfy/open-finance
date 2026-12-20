// PURPOSE: Generate Ozon reports only after explicit consent to send a validated aggregate snapshot.
import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { requireTenantRoute } from '@/lib/auth/guards';
import { rateLimit, rateLimitResponse } from '@/lib/rate-limit';
import { db } from '@/lib/db/client';
import { tenants } from '@/lib/db/schema/tenants';
import { resolvePromptStack } from '@/lib/ai/prompt-resolver';
import { getActiveCredentials } from '@/lib/ai/user-keys';
import { streamOpenAICompat, type ChatMessage } from '@/lib/ai/providers/openai-compat';
import { isChatCapableModel, type OllamaModel } from '@/lib/ai/providers/ollama';
import { reportStream, readOzonEvents } from '@/lib/marketplaces/ozon/ai-insights-stream';
import { env } from '@/lib/env';
import {
  buildInsightContext,
  OzonInsightRequestSchema,
} from '@/lib/blocks/catalog/unit-ozon-ai-insights-types';

export const runtime = 'nodejs';
export const maxDuration = 120;

const instructions = `Ответь кратко по-русски. Используй только цифры и периоды из сводки Ozon.
Не выводи прибыль, маржу или убытки. Не приписывай продажи рекламе. Не оценивай отдельные товары, стоимость заказов и склад.
Отмена доставки уже учтена в оплатах, возвраты после продажи учтены отдельно. Не вычитай их повторно.
Сравнивай оплаты только при наличии завершённого предыдущего периода. Данные по текущему дню предварительные.
Не давай рекомендаций без численного основания. При нехватке данных укажи, что нужно проверить.
Верни один JSON-объект без markdown, до пяти наблюдений. Поля category и type выбирай из перечисленных значений.
{"summary":"Краткий вывод","insights":[{"category":"revenue|ads|returns|general","type":"info|warning|positive","title":"Короткий заголовок","description":"Основание по данным"}]}`;

async function* streamOllama(model: string, messages: ChatMessage[], signal: AbortSignal) {
  const response = await fetch(env.OLLAMA_BASE_URL + '/api/chat', {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, stream: true }),
  });
  if (!response.ok || !response.body) throw new Error();
  for await (const event of readOzonEvents(response.body)) {
    if (event.error) throw new Error();
    const content = (event.message as { content?: unknown } | undefined)?.content;
    yield { delta: typeof content === 'string' ? content : '', done: event.done === true };
    if (event.done === true) return;
  }
}

function streamResponse(...args: Parameters<typeof reportStream>) {
  return new Response(reportStream(...args), {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'private, no-store, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}

export async function POST(req: NextRequest) {
  const auth = await requireTenantRoute();
  if (!auth.ok) return auth.response;
  const { tenantId, userId } = auth.ctx;
  try {
    const limit = await rateLimit({ key: 'ai:ozon-insights:' + tenantId + ':' + userId, limit: 20, windowSec: 60 });
    if (!limit.ok) return rateLimitResponse(limit);
    const body = OzonInsightRequestSchema.safeParse(await req.json().catch(() => null));
    if (!body.success) return NextResponse.json({ ok: false }, { status: 400 });

    const [tenant] = await db.select({ settings: tenants.settings }).from(tenants)
      .where(eq(tenants.id, tenantId)).limit(1);
    if (!tenant) return NextResponse.json({ ok: false }, { status: 403 });
    const tenantSettings = tenant.settings;
    const { systemPrompt } = resolvePromptStack({
      scope: 'section', pageKey: 'marketplaces-ozon-dashboard', tenantSettings,
    });
    const { snapshot, userQuery } = body.data;
    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt + '\n\n' + instructions },
      { role: 'user', content: buildInsightContext(snapshot) + (userQuery ? '\n\n' + userQuery : '') },
    ];
    const credentials = await getActiveCredentials(userId, tenantId, tenantSettings);
    const upstream = new AbortController();
    if (req.signal.aborted) return new Response(null, { status: 499 });
    req.signal.addEventListener('abort', () => upstream.abort(), { once: true });
    if (tenantSettings?.aiProvider !== 'ollama' && credentials.enabled &&
        credentials.apiKey && credentials.baseUrl) {
      const model = credentials.defaultModel || 'gpt-4o-mini';
      if (!isChatCapableModel({ name: model })) throw new Error();
      return streamResponse(model, upstream, streamOpenAICompat({
        config: {
          provider: credentials.provider as 'openai',
          enabled: true,
          apiKey: credentials.apiKey,
          baseUrl: credentials.baseUrl,
          defaultModel: model,
          useProxy: credentials.useProxy,
        },
        proxy: tenantSettings?.aiProxy,
        messages, model, signal: upstream.signal,
      }));
    }

    // Use the same Ollama model list as the provider with abort support for this request.
    const res = await fetch(env.OLLAMA_BASE_URL + '/api/tags', { signal: upstream.signal, cache: 'no-store' });
    if (!res.ok) throw new Error();
    const tags: { models?: OllamaModel[] } = await res.json();
    const models = tags.models?.filter(isChatCapableModel) ?? [];
    const model = models.find((m) => m.name === tenantSettings?.aiModel)?.name ?? models[0]?.name;
    if (!model) throw new Error();
    return streamResponse(model, upstream, streamOllama(model, messages, upstream.signal));
  } catch {
    return NextResponse.json({ ok: false }, { status: 502 });
  }
}
