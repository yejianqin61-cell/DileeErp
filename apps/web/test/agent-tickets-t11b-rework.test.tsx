import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentTicketDetail } from "../components/agent/agent-ticket-detail";
import { AgentTicketsList } from "../components/agent/agent-tickets-list";
import { TicketNotificationsPanel } from "../components/agent/ticket-notifications-panel";
import { AppShell } from "../components/layout/app-shell";
import { sanitizeFromPath } from "../lib/agent-tickets";
import type { SessionProfile } from "../lib/session";
import { SessionContext } from "../lib/session-context";
import { TestTicketSummaryProvider } from "./helpers/ticket-summary-provider";

const TICKET_ID = "11111111-1111-4111-8111-111111111111";

const navMock = vi.hoisted(() => ({
  pathname: "/agent/tickets",
  push: vi.fn(),
  replace: vi.fn(),
}));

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
  usePathname: () => navMock.pathname,
  useRouter: () => ({ push: navMock.push, replace: navMock.replace }),
  useParams: () => ({ id: TICKET_ID }),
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

vi.mock("../lib/agent-cache-idb", () => ({
  openAgentCacheStore: () => ({
    get: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
    clear: vi.fn(),
    keys: vi.fn().mockResolvedValue([]),
  }),
}));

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

function makeSummary(unread = 1, actionRequired = 1) {
  return {
    data: {
      action_required: actionRequired,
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

function makeNotification(id: string, readAt: string | null = null) {
  return {
    id,
    ticket_id: TICKET_ID,
    ticket_no: "T-0070",
    title: "测试通知",
    redacted: false,
    kind: "needs_info",
    display_status: "needs_info",
    read_at: readAt,
    created_at: "2026-12-30T10:00:00.000Z",
  };
}

function makeListItem(id = TICKET_ID, title = "测试工单") {
  return {
    id,
    ticket_no: "T-0070",
    source: "web",
    requester_id: "u-1",
    requester_name: "员工",
    title,
    module: "sales",
    page_path: "/sales/orders",
    visibility: "normal",
    redacted: false,
    exec_state: "building",
    display_status: "building",
    display_label: "修改中",
    reverted_by_ticket_no: null,
    revert_of_ticket_id: null,
    created_at: "2026-12-30T09:00:00.000Z",
    updated_at: "2026-12-30T10:00:00.000Z",
  };
}

function makeDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: TICKET_ID,
    ticket_no: "T-0070",
    source: "web",
    requester_id: "u-1",
    requester_name: "员工",
    title: "测试工单",
    original_text: "原始需求",
    module: "sales",
    page_path: "/sales/orders",
    visibility: "normal",
    redacted: false,
    exec_state: "building",
    display_status: "building",
    display_label: "修改中",
    reverted_by_ticket_no: null,
    revert_of_ticket_id: null,
    created_at: "2026-12-30T09:00:00.000Z",
    updated_at: "2026-12-30T10:00:00.000Z",
    messages: [],
    attachments: [],
    notices: [],
    actions: [],
    pending_commands: [],
    last_revert_preview: null,
    ...overrides,
  };
}

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});

beforeEach(() => {
  navMock.pathname = "/agent/tickets";
  navMock.push.mockReset();
  navMock.replace.mockReset();
  streamMock.handlers = null;
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
});

afterEach(() => {
  server.resetHandlers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

describe("T11b 返工 1: 手机宽度下通知入口与面板按钮触控热区 >= 44px", () => {
  it("移动端 media query 中通知按钮、面板工具栏按钮和通知面板关闭按钮的 min-height/min-width >= 44px，且不改全站 Sheet 关闭按钮", () => {
    const moduleCss = readFileSync(
      resolve(__dirname, "../components/agent/agent-tickets.module.css"),
      "utf8",
    );
    const mobileIdx = moduleCss.indexOf("@media (max-width: 720px)");
    expect(mobileIdx).toBeGreaterThanOrEqual(0);
    const mobileCss = moduleCss.slice(mobileIdx);

    const blocks = [...mobileCss.matchAll(/([^{}]+)\{([^}]*)\}/g)];
    const has44px = (selectorPart: string) =>
      blocks.some(([, selectors, body]) => {
        const matches = selectors.split(",").map((s) => s.trim()).includes(selectorPart);
        if (!matches) return false;
        return (
          /min-height:\s*(4[4-9]|[5-9]\d|\d{3,})px/.test(body) &&
          /min-width:\s*(4[4-9]|[5-9]\d|\d{3,})px/.test(body)
        );
      });

    expect(has44px(".notifButton")).toBe(true);
    expect(has44px(".notifToolbar button")).toBe(true);
    expect(has44px(".notifSheet :global(.ui-dialog-close)")).toBe(true);

    const globalsCss = readFileSync(resolve(__dirname, "../app/globals.css"), "utf8");
    const globalCloseLine = globalsCss
      .split("\n")
      .find((line) => line.startsWith(".ui-dialog-close {"));
    expect(globalCloseLine).toBeDefined();
    expect(globalCloseLine).not.toContain("44px");
  });
});

describe("T11b 返工 2: 全部标为已读 ref 锁防同帧连点，失败后可重试", () => {
  it("同一帧内同步触发两次点击只发一次请求，失败后可再次点击成功", async () => {
    let readCalls = 0;
    let rejectFirst!: () => void;
    server.use(
      http.get("/api/v1/notifications", () =>
        HttpResponse.json({
          data: { items: [makeNotification("n-1", null)] },
          meta: {},
        }),
      ),
      http.post("/api/v1/notifications/read", () => {
        readCalls += 1;
        if (readCalls === 1) {
          return new Promise<Response>((resolve) => {
            rejectFirst = () =>
              resolve(
                HttpResponse.json(
                  { error: { code: "INTERNAL_ERROR", message: "boom", details: [] } },
                  { status: 500 },
                ),
              );
          });
        }
        return HttpResponse.json({ data: { updated: 1 }, meta: {} });
      }),
    );

    const onAfterRead = vi.fn();
    render(
      <TicketNotificationsPanel unreadCount={1} canLoad onAfterRead={onAfterRead} />,
    );

    await userEvent.click(screen.getByTestId("ticket-notifications-button"));
    const panel = await screen.findByTestId("ticket-notifications-panel");
    const markAllBtn = await within(panel).findByRole("button", { name: "全部标为已读" });

    act(() => {
      fireEvent.click(markAllBtn);
      fireEvent.click(markAllBtn);
    });

    await waitFor(() => expect(readCalls).toBe(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(readCalls).toBe(1);

    await act(async () => {
      rejectFirst();
    });
    expect(await within(panel).findByRole("alert")).toHaveTextContent("标记已读失败，请重试");

    await userEvent.click(within(panel).getByRole("button", { name: "全部标为已读" }));
    await waitFor(() => expect(readCalls).toBe(2));
    await waitFor(() => expect(onAfterRead).toHaveBeenCalledTimes(1));
  });
});

describe("T11b 返工 3: sanitizeFromPath 合法 % 与双重编码处理", () => {
  it("合法 % 原文安全时接受；拒绝 /%2f%2fevil.example、/%5cevil、控制字符；保留双重编码为普通字符串", () => {
    expect(sanitizeFromPath("/sales/100%")).toBe("/sales/100%");
    expect(sanitizeFromPath("/sales/orders?q=50%off")).toBe("/sales/orders?q=50%off");
    expect(sanitizeFromPath("/%2f%2fevil.example")).toBe("");
    expect(sanitizeFromPath("/%5cevil")).toBe("");
    expect(sanitizeFromPath("/a%0Ab")).toBe("");
    expect(sanitizeFromPath("/a\nb")).toBe("");
    expect(sanitizeFromPath("/a\u0000b")).toBe("");
    expect(sanitizeFromPath("/%252f%252fevil.example")).toBe("/%2f%2fevil.example");
    expect(sanitizeFromPath("/sales?q=100%&next=%2f%2fevil")).toBe("");
    expect(sanitizeFromPath("/%2f%2fevil%")).toBe("");
    expect(sanitizeFromPath("/%5cevil%")).toBe("");
    expect(sanitizeFromPath("/a%0Ab%")).toBe("");
    expect(sanitizeFromPath("/search?q=100%")).toBe("/search?q=100%");
    expect(sanitizeFromPath("/orders?note=50%")).toBe("/orders?note=50%");
  });

  it("双重编码路径在工单详情中仅作为普通文本展示，不会被当作跳转地址", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({ page_path: "/%252f%252fevil.example" }),
          meta: {},
        }),
      ),
      http.post("/api/v1/notifications/read", () =>
        HttpResponse.json({ data: { updated: 0 }, meta: {} }),
      ),
    );

    const { container } = render(
      <SessionContext.Provider value={staffProfile}>
        <TestTicketSummaryProvider>
          <AgentTicketDetail ticketId={TICKET_ID} />
        </TestTicketSummaryProvider>
      </SessionContext.Provider>,
    );

    const pathText = await screen.findByText("/%252f%252fevil.example");
    expect(pathText.tagName).toBe("P");
    const links = Array.from(container.querySelectorAll("a"));
    expect(links.some((a) => (a.getAttribute("href") ?? "").includes("evil.example"))).toBe(false);
  });
});

describe("T11b 返工 4: 切回前台时概况只请求一次", () => {
  it("AppShell 包裹列表页时，切回前台只向 /business-query/tickets/summary 发 1 次请求", async () => {
    let summaryCalls = 0;
    server.use(
      http.get("/api/v1/auth/me", () =>
        HttpResponse.json({ data: staffProfile, meta: {} }),
      ),
      http.get("/api/v1/business-query/tickets/summary", () => {
        summaryCalls += 1;
        return HttpResponse.json(makeSummary(2, 1));
      }),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        return HttpResponse.json({ data: { items: [makeListItem()], next_cursor: null }, meta: {} });
      }),
    );

    render(
      <AppShell>
        <AgentTicketsList />
      </AppShell>,
    );

    await waitFor(() => expect(screen.getByText("测试工单")).toBeVisible());
    await waitFor(() => expect(summaryCalls).toBe(1));

    const beforeVisibility = summaryCalls;
    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(summaryCalls - beforeVisibility).toBe(1);
  });
});

describe("T11b 返工 5: SSE 断线重连成功刷新与重试计数重置策略", () => {
  it("列表页：首次 onOpen 不额外刷新；断线重连后静默刷新列表与工单概况，面板打开时也刷新通知", async () => {
    let listCalls = 0;
    let notifCalls = 0;
    let summaryCalls = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => {
        summaryCalls += 1;
        return HttpResponse.json(makeSummary(1, 1));
      }),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        listCalls += 1;
        return HttpResponse.json({
          data: { items: [makeListItem(TICKET_ID, `工单-${listCalls}`)], next_cursor: null },
          meta: {},
        });
      }),
      http.get("/api/v1/notifications", () => {
        notifCalls += 1;
        return HttpResponse.json({
          data: { items: [makeNotification(`n-${notifCalls}`)] },
          meta: {},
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

    await screen.findByText("工单-1");
    await waitFor(() => expect(summaryCalls).toBe(1));
    expect(listCalls).toBe(1);
    expect(notifCalls).toBe(0);

    await userEvent.click(screen.getByTestId("ticket-notifications-button"));
    await screen.findByTestId("ticket-notifications-panel");
    await waitFor(() => expect(notifCalls).toBe(1));

    act(() => {
      streamMock.handlers?.onRetry?.();
    });
    act(() => {
      streamMock.handlers?.onOpen?.();
    });

    await waitFor(() => expect(listCalls).toBe(2));
    await waitFor(() => expect(notifCalls).toBe(2));
    await waitFor(() => expect(summaryCalls).toBe(2));
    expect(screen.getByText("工单-2")).toBeVisible();
  });

  it("详情页：首次 onOpen 不额外刷新；断线重连后静默刷新详情与工单概况且不重复标已读", async () => {
    let detailCalls = 0;
    let readCalls = 0;
    let summaryCalls = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => {
        summaryCalls += 1;
        return HttpResponse.json(makeSummary(1, 1));
      }),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () => {
        detailCalls += 1;
        return HttpResponse.json({
          data: makeDetail({ title: `详情-${detailCalls}` }),
          meta: {},
        });
      }),
      http.post("/api/v1/notifications/read", () => {
        readCalls += 1;
        return HttpResponse.json({ data: { updated: 1 }, meta: {} });
      }),
    );

    render(
      <SessionContext.Provider value={staffProfile}>
        <TestTicketSummaryProvider>
          <AgentTicketDetail ticketId={TICKET_ID} />
        </TestTicketSummaryProvider>
      </SessionContext.Provider>,
    );

    await screen.findByText("详情-1");
    await waitFor(() => expect(readCalls).toBe(1));
    await waitFor(() => expect(summaryCalls).toBe(2));
    expect(detailCalls).toBe(1);

    act(() => {
      streamMock.handlers?.onRetry?.();
    });
    act(() => {
      streamMock.handlers?.onOpen?.();
    });

    await waitFor(() => expect(detailCalls).toBe(2));
    await waitFor(() => expect(summaryCalls).toBe(3));
    expect(screen.getByText("详情-2")).toBeVisible();
    expect(readCalls).toBe(1);
  });

  it("followTicketsStream：连接稳定满 5 秒后断开从 1 秒开始重试；5 秒内断开（即使收到事件）不重置重试次数", async () => {
    vi.useFakeTimers();
    const realFollow = streamMock.realFollow!;
    const encoder = new TextEncoder();

    const unstableDelays: number[] = [];
    const unstableController = new AbortController();
    let unstableAttempt = 0;
    const unstableTimes: number[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      unstableTimes.push(Date.now());
      unstableAttempt += 1;
      if (unstableAttempt <= 3) {
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(
              encoder.encode(
                'id: 1:t-1\ndata: {"ticket_id":"t-1","ticket_no":"T-1","display_status":"building","updated_at":"2026-12-30T10:00:00.000Z"}\n\n',
              ),
            );
            setTimeout(() => c.close(), 100);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      unstableController.abort();
      throw new DOMException("aborted", "AbortError");
    });

    const unstablePromise = realFollow({
      signal: unstableController.signal,
      onEvent: () => {},
      retryDelayMs: 1000,
      maxRetryDelayMs: 30_000,
      random: () => 0,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(4000);
    });
    await unstablePromise;
    for (let i = 1; i < unstableTimes.length; i += 1) {
      unstableDelays.push(unstableTimes[i] - unstableTimes[i - 1]);
    }
    expect(unstableDelays).toEqual([1100, 2100, 4100]);

    vi.restoreAllMocks();
    const stableController = new AbortController();
    let stableAttempt = 0;
    const stableTimes: number[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      stableTimes.push(Date.now());
      stableAttempt += 1;
      if (stableAttempt === 1) {
        const stream = new ReadableStream({
          start(c) {
            setTimeout(() => c.close(), 5000);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (stableAttempt === 2) {
        return new Response(null, { status: 500 });
      }
      if (stableAttempt === 3) {
        const stream = new ReadableStream({
          start(c) {
            setTimeout(() => c.close(), 5000);
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      stableController.abort();
      throw new DOMException("aborted", "AbortError");
    });

    const stablePromise = realFollow({
      signal: stableController.signal,
      onEvent: () => {},
      retryDelayMs: 1000,
      maxRetryDelayMs: 30_000,
      random: () => 0,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(5000);
      await vi.advanceTimersByTimeAsync(1000);
    });
    await stablePromise;

    expect(stableTimes[1] - stableTimes[0]).toBe(6000);
    expect(stableTimes[2] - stableTimes[1]).toBe(2000);
    expect(stableTimes[3] - stableTimes[2]).toBe(6000);
  });
});
