// PURPOSE: Bounded NDJSON transport shared by the Ozon report endpoint, preview and offline tests.

export function reportStream(
  model: string,
  upstream: AbortController,
  source: AsyncIterable<{ delta: string; done: boolean }>,
) {
  const encoder = new TextEncoder();
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
      upstream.abort();
    },
    async start(controller) {
      function emit(event: Record<string, unknown>) {
        if (!cancelled) controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
      }
      let terminal = false;
      try {
        let content = '';
        if (upstream.signal.aborted) throw new Error();
        emit({ type: 'start', model });
        for await (const chunk of source) {
          if (upstream.signal.aborted) break;
          if (chunk.delta) {
            content += chunk.delta;
            if (content.length > 32000) throw new Error();
            emit({ type: 'token', delta: chunk.delta });
          }
          if (chunk.done) {
            emit({ type: 'done', content, model });
            terminal = true;
            return;
          }
        }
        throw new Error();
      } catch {
        if (!terminal) emit({ type: upstream.signal.aborted ? 'aborted' : 'error' });
      } finally {
        upstream.abort();
        if (!cancelled) controller.close();
      }
    },
  });
}

/** Split NDJSON safely across UTF-8 byte boundaries. Missing terminal events are rejected by callers. */
export async function* readOzonEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      bytes += value?.byteLength ?? 0;
      if (bytes > 4 * 1024 * 1024) throw new Error('Слишком большой ответ');
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split('\n');
      buffer = done ? '' : (lines.pop() ?? '');
      if (buffer.length > 256000) throw new Error('Слишком длинное событие');
      for (const line of lines) {
        if (!line.trim()) continue;
        if (line.length > 256000) throw new Error('Слишком длинное событие');
        yield JSON.parse(line) as Record<string, unknown>;
      }
      if (done) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
