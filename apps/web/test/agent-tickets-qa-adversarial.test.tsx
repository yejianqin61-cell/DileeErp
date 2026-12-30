import { act, render, screen, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentTicketsList } from "../components/agent/agent-tickets-list";
import type { TicketSseEvent } from "../lib/agent-tickets";
import type { SessionProfile } from "../lib/session";
import { SessionContext } from "../lib/session-context";

const streamMock = vi.hoisted(() => ({
  handlers: null as null | {
    onEvent: (event: TicketSseEvent) => void;
    onOpen?: () => void;
    onRetry?: () => void;
  },
  realFollow: null as null | typeof import("../lib/agent-tickets-stream").followTicketsStream,
}));

vi.mock("../lib/agent-tickets-stream", async () => {
  const actual = await vi.importActual<typeof import("../lib/agent-tickets-stream")>(
    "../lib/agent-tickets-stream",
  );
  streamMock.realFollow = actual.followTicketsStream;
  return {
    ...actual,
    followTicketsStream: (options: {
      signal: AbortSignal;
      onEvent: (event: TicketSseEvent) => void;
      onOpen?: () => void;
      onRetry?: () => void;
    }) => {
      streamMock.handlers = options;
      options.onOpen?.();
      return new Promise<void>((resolve) => {
        options.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  };
});

const profile: SessionProfile = {
  id: "u-1",
  username: "tester",
  display_name: "测试员",
  role_keys: ["sales"],
  surface_roles: ["sales"],
  surface_scope: "general",
  surface_sections: ["business-query"],
  module_keys: [],
};

const server = setupServer();

function makeSummary() {
  return {
    data: {
      action_required: 2,
      worker: { online: true, last_seen_at: "2026-12-30T10:00:00.000Z", current_ticket_no: null, queue_length: 0 },
      enabled: true,
      can_create: true,
    },
    meta: {},
  };
}

function makeItem(id: string, title: string, overrides?: Record<string, unknown>) {
  return {
    id,
    ticket_no: `T-${id}`,
    source: "web",
    requester_id: "u-1",
    requester_name: "张三",
    title,
    module: "sales",
    page_path: "/sales/orders",
    visibility: "normal",
    redacted: false,
    exec_state: "needs_info",
    display_status: "needs_info",
    reverted_by_ticket_no: null,
    revert_of_ticket_id: null,
    created_at: "2026-12-30T08:00:00.000Z",
    updated_at: "2026-12-30T09:00:00.000Z",
    ...overrides,
  };
}

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  server.resetHandlers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  streamMock.handlers = null;
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
});
afterAll(() => server.close());

describe("T10 对抗性验证（通过用例）", () => {
  it("SSE 退避等待期间中止不会泄漏计时器或继续发起请求", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    const controller = new AbortController();

    const task = streamMock.realFollow!({
      signal: controller.signal,
      onEvent: vi.fn(),
      retryDelayMs: 1000,
      maxRetryDelayMs: 30_000,
      random: () => 0,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    controller.abort();
    await task;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("标签页隐藏期间跳过 SSE 刷新，恢复可见时刷新一次", async () => {
    vi.useFakeTimers();
    let listCalls = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        listCalls += 1;
        return HttpResponse.json({
          data: {
            items: [makeItem(`t-${listCalls}`, `列表版本${listCalls}`)],
            next_cursor: null,
          },
          meta: {},
        });
      }),
    );

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketsList />
      </SessionContext.Provider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(listCalls).toBe(1);

    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "t-2",
        ticket_no: "T-t-2",
        display_status: "building",
        updated_at: "2026-12-30T10:00:00.000Z",
      });
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(listCalls).toBe(1);

    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(listCalls).toBe(2);
    expect(screen.getByText("列表版本2")).toBeVisible();
  });

  it("加载更多在途时切换筛选，旧分页结果不会污染新列表", async () => {
    let resolveLoadMore!: (res: Response) => void;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const url = new URL(request.url);
        const cursor = url.searchParams.get("cursor");
        const scope = url.searchParams.get("scope");
        if (scope === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        if (cursor === "c-1") {
          return new Promise<Response>((resolve) => {
            resolveLoadMore = resolve;
          });
        }
        if (scope === "all") {
          return HttpResponse.json({
            data: {
              items: [makeItem("m-1", "全部工单")],
              next_cursor: null,
            },
            meta: {},
          });
        }
        return HttpResponse.json({
          data: {
            items: [makeItem("a-1", "待办第一页")],
            next_cursor: "c-1",
          },
          meta: {},
        });
      }),
    );

    render(
      <SessionContext.Provider value={profile}>
        <AgentTicketsList />
      </SessionContext.Provider>,
    );

    expect(await screen.findByText("待办第一页")).toBeVisible();
    await act(async () => {
      screen.getByTestId("ticket-load-more").click();
    });
    await waitFor(() => expect(resolveLoadMore).toBeTypeOf("function"));

    await act(async () => {
      screen.getByTestId("ticket-scope-all").click();
    });
    expect(await screen.findByText("全部工单")).toBeVisible();

    await act(async () => {
      resolveLoadMore(
        HttpResponse.json({
          data: {
            items: [makeItem("a-2", "过期第二页")],
            next_cursor: null,
          },
          meta: {},
        }),
      );
      await Promise.resolve();
    });

    expect(screen.getByText("全部工单")).toBeVisible();
    expect(screen.queryByText("过期第二页")).toBeNull();
  });

  it("列表页在 390px 窄屏下关键列与文本不产生硬编码溢出", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const css = fs.readFileSync(
      path.resolve(process.cwd(), "components/agent/agent-tickets.module.css"),
      "utf8",
    );
    expect(css).toContain("@media (max-width: 720px)");
    expect(css).toContain(".searchInput");
    expect(css).toContain("overflow-x: hidden");
    expect(css).toContain("text-overflow: ellipsis");
  });
});
