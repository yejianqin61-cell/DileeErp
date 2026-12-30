import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentTicketsList } from "../components/agent/agent-tickets-list";
import { TicketNotificationsPanel } from "../components/agent/ticket-notifications-panel";
import type { SessionProfile } from "../lib/session";
import { SessionContext } from "../lib/session-context";
import { TestTicketSummaryProvider } from "./helpers/ticket-summary-provider";

const streamMock = vi.hoisted(() => ({
  realFollow: null as null | typeof import("../lib/agent-tickets-stream").followTicketsStream,
  handlers: null as null | {
    onEvent: (event: {
      ticket_id: string;
      ticket_no: string | null;
      display_status: string;
      updated_at: string;
    }) => void;
    onOpen?: () => void;
    onRetry?: () => void;
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/agent/tickets",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("../lib/agent-tickets-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/agent-tickets-stream")>();
  streamMock.realFollow = actual.followTicketsStream;
  return {
    ...actual,
    followTicketsStream: vi.fn((options) => {
      streamMock.handlers = options;
      options.onOpen?.();
      return new Promise<void>(() => {});
    }),
  };
});

const staffProfile: SessionProfile = {
  id: "u-1",
  username: "staff",
  display_name: "员工",
  role_keys: ["qita"],
  surface_roles: ["qita"],
  surface_scope: "general",
  surface_sections: ["dashboard", "business-query", "account"],
  module_keys: [],
};

const server = setupServer();

function makeSummary(unread = 1) {
  return {
    data: {
      action_required: 1,
      unread,
      worker: {
        online: true,
        last_seen_at: "2026-12-30T10:00:00.000Z",
        current_ticket_no: null,
        queue_length: 0,
      },
      enabled: true,
      can_create: true,
    },
    meta: {},
  };
}

function makeListItem(id: string, title: string) {
  return {
    id,
    ticket_no: `T-${id}`,
    source: "web",
    requester_id: "u-1",
    requester_name: "员工",
    title,
    display_status: "queued",
    module: "sales",
    redacted: false,
    updated_at: "2026-12-30T10:00:00.000Z",
    created_at: "2026-12-30T10:00:00.000Z",
  };
}

function makeNotification(id: string, readAt: string | null = null) {
  return {
    id,
    ticket_id: "11111111-1111-4111-8111-111111111111",
    ticket_no: "T-0070",
    title: "测试通知",
    redacted: false,
    kind: "needs_info",
    display_status: "needs_info",
    read_at: readAt,
    created_at: "2026-12-30T10:00:00.000Z",
  };
}

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});

beforeEach(() => {
  streamMock.handlers = null;
});

afterEach(() => {
  server.resetHandlers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

describe("T11b 返工对抗反例", () => {
  it("反例 1: 404 后接 500 不重置重试次数，5 秒计时器在 abort 后清理", async () => {
    vi.useFakeTimers();
    const realFollow = streamMock.realFollow!;
    const controller = new AbortController();
    const times: number[] = [];
    let attempt = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      times.push(Date.now());
      attempt += 1;
      if (attempt === 1) {
        return new Response(null, { status: 404 });
      }
      if (attempt === 2) {
        return new Response(null, { status: 500 });
      }
      const stream = new ReadableStream({
        start(c) {
          init?.signal?.addEventListener("abort", () => {
            try {
              c.error(new DOMException("aborted", "AbortError"));
            } catch {
              return;
            }
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const promise = realFollow({
      signal: controller.signal,
      onEvent: () => {},
      retryDelayMs: 1000,
      maxRetryDelayMs: 30_000,
      random: () => 0,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(times.length).toBe(3);
    expect(times[1] - times[0]).toBe(30_000);
    expect(times[2] - times[1]).toBe(2_000);

    controller.abort();
    await promise;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("反例 2: 服务端 200 立即断开时退避指数增长，不发生重连风暴", async () => {
    vi.useFakeTimers();
    const realFollow = streamMock.realFollow!;
    const controller = new AbortController();
    const times: number[] = [];
    let count = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      times.push(Date.now());
      count += 1;
      if (count <= 4) {
        const stream = new ReadableStream({
          start(c) {
            c.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    });

    const promise = realFollow({
      signal: controller.signal,
      onEvent: () => {},
      retryDelayMs: 1000,
      maxRetryDelayMs: 30_000,
      random: () => 0,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(4000);
      await vi.advanceTimersByTimeAsync(8000);
    });
    await promise;

    const deltas = times.slice(1).map((t, i) => t - times[i]);
    expect(deltas).toEqual([1000, 2000, 4000, 8000]);
  });

  it("反例 3: 列表已加载多页时断线重连刷新保留页数且切换筛选不串台", async () => {
    const requestedLimits: Array<{ scope: string | null; limit: string | null }> = [];
    let resolveStaleRefresh: (() => void) | null = null;
    let actionRequiredCalls = 0;

    const page1 = Array.from({ length: 20 }, (_, i) => makeListItem(`a-${i + 1}`, `工单A-${i + 1}`));
    const page2 = Array.from({ length: 5 }, (_, i) => makeListItem(`a-${i + 21}`, `工单A-${i + 21}`));
    const minePage = [makeListItem("m-1", "我的工单-1")];

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(1))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const url = new URL(request.url);
        const scope = url.searchParams.get("scope");
        const cursor = url.searchParams.get("cursor");
        const limit = url.searchParams.get("limit");
        requestedLimits.push({ scope, limit });

        if (scope === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        if (scope === "all") {
          return HttpResponse.json({
            data: { items: minePage, next_cursor: null },
            meta: {},
          });
        }

        actionRequiredCalls += 1;
        if (actionRequiredCalls === 1) {
          return HttpResponse.json({
            data: { items: page1, next_cursor: "p2" },
            meta: {},
          });
        }
        if (cursor === "p2") {
          return HttpResponse.json({
            data: { items: page2, next_cursor: null },
            meta: {},
          });
        }
        if (actionRequiredCalls === 3) {
          return HttpResponse.json({
            data: { items: [...page1, ...page2], next_cursor: null },
            meta: {},
          });
        }
        return new Promise<Response>((resolve) => {
          resolveStaleRefresh = () =>
            resolve(
              HttpResponse.json({
                data: { items: [makeListItem("stale", "过期工单")], next_cursor: null },
                meta: {},
              }),
            );
        });
      }),
    );

    render(
      <SessionContext.Provider value={staffProfile}>
        <TestTicketSummaryProvider>
          <AgentTicketsList />
        </TestTicketSummaryProvider>
      </SessionContext.Provider>,
    );

    await screen.findByText("工单A-1");
    await userEvent.click(screen.getByRole("button", { name: "加载更多" }));
    await screen.findByText("工单A-25");

    act(() => {
      streamMock.handlers?.onRetry?.();
    });
    act(() => {
      streamMock.handlers?.onOpen?.();
    });

    await waitFor(() =>
      expect(requestedLimits.some((r) => r.scope === "mine" && r.limit === "25")).toBe(true),
    );
    expect(screen.getByText("工单A-25")).toBeVisible();

    act(() => {
      streamMock.handlers?.onRetry?.();
    });
    act(() => {
      streamMock.handlers?.onOpen?.();
    });
    await waitFor(() => expect(resolveStaleRefresh).not.toBeNull());

    await userEvent.click(screen.getByRole("tab", { name: "全部" }));
    await screen.findByText("我的工单-1");

    await act(async () => {
      resolveStaleRefresh?.();
    });
    expect(screen.getByText("我的工单-1")).toBeVisible();
    expect(screen.queryByText("过期工单")).toBeNull();
  });

  it("反例 4: 全部标为已读失败后可重试并传回原未读 id", async () => {
    const sentBodies: Array<unknown> = [];
    server.use(
      http.get("/api/v1/notifications", () =>
        HttpResponse.json({
          data: { items: [makeNotification("n-1"), makeNotification("n-2", "2026-12-30T10:01:00.000Z")] },
          meta: {},
        }),
      ),
      http.post("/api/v1/notifications/read", async ({ request }) => {
        sentBodies.push(await request.json());
        if (sentBodies.length === 1) {
          return HttpResponse.json({ error: { code: "E", message: "fail", details: [] } }, { status: 500 });
        }
        return HttpResponse.json({ data: { updated: 1 }, meta: {} });
      }),
    );

    const onAfterRead = vi.fn();
    render(<TicketNotificationsPanel unreadCount={1} canLoad onAfterRead={onAfterRead} />);

    await userEvent.click(screen.getByTestId("ticket-notifications-button"));
    const panel = await screen.findByTestId("ticket-notifications-panel");

    await userEvent.click(await within(panel).findByRole("button", { name: "全部标为已读" }));
    expect(await within(panel).findByRole("alert")).toHaveTextContent("标记已读失败，请重试");

    await userEvent.click(within(panel).getByRole("button", { name: "全部标为已读" }));
    await waitFor(() => expect(onAfterRead).toHaveBeenCalledTimes(1));
    expect(sentBodies).toEqual([{ ids: ["n-1"] }, { ids: ["n-1"] }]);
  });
});
