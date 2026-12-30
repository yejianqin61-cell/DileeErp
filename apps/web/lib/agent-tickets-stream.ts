import type { TicketSseEvent } from "./agent-tickets";

export type FollowTicketsStreamOptions = {
  signal: AbortSignal;
  onEvent: (event: TicketSseEvent) => void;
  onOpen?: () => void;
  onRetry?: () => void;
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  random?: () => number;
};

const DEFAULT_BASE_RETRY_DELAY_MS = 1000;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
const STABLE_CONNECTION_MS = 5_000;

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function computeRetryDelay(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number,
): number {
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
  const jitter = Math.floor(random() * Math.min(1000, exp * 0.25));
  return Math.min(maxDelayMs, exp + jitter);
}

export async function followTicketsStream(options: FollowTicketsStreamOptions): Promise<void> {
  const baseDelayMs = options.retryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS;
  const maxDelayMs = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  const random = options.random ?? Math.random;
  let lastEventId = "";
  let attempt = 0;

  while (!options.signal.aborted) {
    let nextDelayOverride: number | null = null;
    let openedAt: number | null = null;
    let resetTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      const response = await fetch("/api/v1/business-query/tickets/events", {
        credentials: "include",
        cache: "no-store",
        headers: {
          accept: "text/event-stream",
          ...(lastEventId ? { "last-event-id": lastEventId } : {}),
        },
        signal: options.signal,
      });
      if (response.status === 401 || response.status === 403) {
        return;
      }
      if (response.status === 404) {
        nextDelayOverride = maxDelayMs + Math.floor(random() * Math.min(1000, maxDelayMs * 0.1));
        throw new Error("SSE_HTTP_404");
      }
      if (!response.ok || !response.body) {
        throw new Error(`SSE_HTTP_${response.status}`);
      }
      openedAt = Date.now();
      resetTimer = setTimeout(() => {
        attempt = 0;
        resetTimer = null;
      }, STABLE_CONNECTION_MS);
      options.onOpen?.();

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf("\n\n");
          let frameId = "";
          for (const line of frame.split("\n")) {
            if (line.startsWith(":")) continue;
            if (line.startsWith("id:")) {
              frameId = line.slice(3).trim();
              continue;
            }
            if (!line.startsWith("data:")) continue;
            try {
              const payload = JSON.parse(line.slice(5).trim()) as Partial<TicketSseEvent>;
              if (frameId) lastEventId = frameId;
              if (typeof payload.ticket_id === "string" && typeof payload.display_status === "string") {
                options.onEvent({
                  ticket_id: payload.ticket_id,
                  ticket_no: typeof payload.ticket_no === "string" ? payload.ticket_no : null,
                  display_status: payload.display_status,
                  updated_at: typeof payload.updated_at === "string" ? payload.updated_at : "",
                });
              }
            } catch {
              continue;
            }
          }
        }
      }
      if (options.signal.aborted) return;
    } catch {
      if (options.signal.aborted) return;
    } finally {
      if (resetTimer !== null) {
        clearTimeout(resetTimer);
        resetTimer = null;
      }
      if (openedAt !== null && Date.now() - openedAt >= STABLE_CONNECTION_MS) {
        attempt = 0;
      }
    }

    const delayMs = nextDelayOverride ?? computeRetryDelay(attempt, baseDelayMs, maxDelayMs, random);
    attempt += 1;
    options.onRetry?.();
    await sleepWithAbort(delayMs, options.signal);
  }
}
