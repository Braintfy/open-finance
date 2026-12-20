// PURPOSE: Keep a long WB catalog scan alive through the Mac reverse proxy without buffering seller data on disk.
export type TransferReply =
  | { ok: true; data: unknown }
  | { ok: false; status: number; error: string };

const headers = {
  'Cache-Control': 'private, no-store, no-transform',
  'Content-Type': 'application/json; charset=utf-8',
};

export async function transferResponse(result: Promise<TransferReply>, intervalMs = 20_000) {
  // Most operations preserve their normal HTTP status. For a slow operation,
  // Caddy's read_timeout applies between reads. Leading JSON whitespace flushes
  // headers without committing any business data. The client always checks ok.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const early = await Promise.race([
    result,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), intervalMs);
    }),
  ]).finally(() => clearTimeout(timer));
  if (early) return Response.json(early, { status: early.ok ? 200 : early.status, headers });

  let cancelled = false;
  let tick: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      const pulse = () => {
        if (!cancelled) controller.enqueue(encoder.encode('\n'));
      };
      pulse();
      tick = setInterval(pulse, intervalMs);
      void result
        .then((reply) => {
          if (cancelled) return;
          controller.enqueue(encoder.encode(JSON.stringify(reply)));
          controller.close();
        })
        .catch(() => {
          if (!cancelled) controller.error(new Error('Не удалось получить ответ сервера.'));
        })
        .finally(() => clearInterval(tick));
    },
    cancel() {
      cancelled = true;
      clearInterval(tick);
      // A confirmed write must still finish recording its outcome.
    },
  });
  return new Response(stream, { headers });
}
