import type { TicketSseEvent } from "./agent-tickets";

export type FollowTicketsStreamOptions = {
  signal: AbortSignal;
  onEvent: (event: TicketSseEvent) => void;
  onOpen?: () => void;
  onRetry?: () => void;
  retryDelayMs?: number;
};

export async function followTicketsStream(options: FollowTicketsStreamOptions): Promise<void> {
  const retryDelayMs = options.retryDelayMs ?? 2000;
  let lastEventId = "";

  while (!options.signal.aborted) {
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
      if (!response.ok || !response.body) {
        throw new Error(`SSE_HTTP_${response.status}`);
      }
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
    }

    options.onRetry?.();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, retryDelayMs);
      options.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        resolve(undefined);
      }, { once: true });
    });
  }
}
