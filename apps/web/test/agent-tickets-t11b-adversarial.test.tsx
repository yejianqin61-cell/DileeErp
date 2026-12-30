import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentTicketDetail } from "../components/agent/agent-ticket-detail";
import { AgentToolbar } from "../components/agent/agent-toolbar";
import { TicketNotificationsPanel } from "../components/agent/ticket-notifications-panel";
import { AppShell } from "../components/layout/app-shell";
import type { SessionProfile } from "../lib/session";
import { SessionContext } from "../lib/session-context";
import { apiOk, callsTo, stubApi } from "./helpers/api-stub";
import { TestTicketSummaryProvider } from "./helpers/ticket-summary-provider";

const TICKET_ID = "11111111-1111-4111-8111-111111111111";

const navMock = vi.hoisted(() => ({
  pathname: "/agent/tickets",
  push: vi.fn(),
  replace: vi.fn(),
}));

const streamMock = vi.hoisted(() => ({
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

vi.mock("../lib/agent-tickets-stream", () => ({
  followTicketsStream: vi.fn((options) => {
    streamMock.handlers = options;
    options.onOpen?.();
    return new Promise<void>(() => {});
  }),
}));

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

const noAgentProfile: SessionProfile = {
  id: "u-2",
  username: "hr",
  display_name: "人事",
  role_keys: ["renshi"],
  surface_roles: ["renshi"],
  surface_scope: "hr",
  surface_sections: ["hr"],
  module_keys: ["hr"],
};

const server = setupServer();

function makeDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: TICKET_ID,
    ticket_no: "T-0070",
    source: "web",
    requester_id: "u-1",
    requester_name: "员工",
    title: "测试工单标题",
    text: "测试工单内容",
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
    cancelled_at: null,
    accepted_at: null,
    acceptance_kind: null,
    messages: [],
    attachments: [],
    pending_commands: [],
    allowed_actions: [],
    exec_snapshot: null,
    progress: null,
    notices: [],
    ...overrides,
  };
}

function makeSummary(unread = 0, actionRequired = 1) {
  return {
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
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

describe("T11 返工与 T11b 对抗性回归", () => {
  it("无 /agent 权限的用户在 AppShell 中不请求 summary", async () => {
    const calls = stubApi((url) => {
      if (url.endsWith("/auth/me")) return apiOk(noAgentProfile);
      return apiOk({});
    });

    render(
      <AppShell>
        <div>hr-page</div>
      </AppShell>,
    );

    await screen.findByTestId("app-nav");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(callsTo(calls, "/business-query/tickets/summary")).toHaveLength(0);
    expect(screen.queryByTestId("agent-tickets-badge")).toBeNull();
  });

  it("summary 返回 404 时 AppShell 隐藏角标且工具栏隐藏提需求入口", async () => {
    server.use(
      http.get("/api/v1/auth/me", () => HttpResponse.json({ data: staffProfile, meta: {} })),
      http.get("/api/v1/business-query/tickets/summary", () =>
        HttpResponse.json({ error: { code: "NOT_FOUND", message: "not found" } }, { status: 404 }),
      ),
    );

    render(
      <AppShell>
        <AgentToolbar busy={false} onNewConversation={() => {}} onOpenHistory={() => {}} />
      </AppShell>,
    );

    await screen.findByTestId("agent-tickets-link");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(screen.queryByTestId("agent-tickets-badge")).toBeNull();
    expect(screen.queryByTestId("agent-tickets-new-link")).toBeNull();
  });

  it("打开详情后收到 SSE 触发静默刷新，不重复发送 POST /notifications/read", async () => {
    let readCalls = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () =>
        HttpResponse.json({ data: makeSummary(2), meta: {} }),
      ),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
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

    await screen.findByText("测试工单标题");
    await waitFor(() => expect(readCalls).toBe(1));

    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: TICKET_ID,
        ticket_no: "T-0070",
        display_status: "awaiting_acceptance",
        updated_at: "2026-12-30T10:05:00.000Z",
      });
      await new Promise((r) => setTimeout(r, 600));
    });

    expect(readCalls).toBe(1);
  });

  it("通知面板迟到响应不覆盖新列表，且未知类型与空编号有中文兜底", async () => {
    let listSeq = 0;
    let resolveFirst!: (res: Response) => void;

    server.use(
      http.get("/api/v1/notifications", () => {
        listSeq += 1;
        if (listSeq === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return HttpResponse.json({
          data: {
            items: [
              {
                id: "n-new",
                ticket_id: TICKET_ID,
                ticket_no: null,
                title: "最新通知",
                redacted: false,
                kind: "unknown_future_kind",
                display_status: "building",
                read_at: null,
                created_at: "2026-12-30T10:05:00.000Z",
              },
            ],
          },
          meta: {},
        });
      }),
    );

    const { rerender } = render(
      <TicketNotificationsPanel unreadCount={1} canLoad refreshSignal={0} />,
    );

    await userEvent.click(screen.getByTestId("ticket-notifications-button"));
    await waitFor(() => expect(listSeq).toBe(1));

    rerender(
      <TicketNotificationsPanel unreadCount={1} canLoad refreshSignal={1} />,
    );

    const panel = await screen.findByTestId("ticket-notifications-panel");
    await within(panel).findByText("最新通知");
    expect(within(panel).getByText("有新动态")).toBeVisible();
    expect(within(panel).getByText("等待编号")).toBeVisible();

    await act(async () => {
      resolveFirst(
        HttpResponse.json({
          data: {
            items: [
              {
                id: "n-old",
                ticket_id: TICKET_ID,
                ticket_no: "T-0001",
                title: "陈旧通知",
                redacted: false,
                kind: "failed",
                display_status: "failed",
                read_at: null,
                created_at: "2026-12-30T09:00:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(within(panel).getByText("最新通知")).toBeVisible();
    expect(within(panel).queryByText("陈旧通知")).toBeNull();
  });

  it("通知面板卸载后全部标为已读返回不触发 onAfterRead", async () => {
    let resolveRead!: (res: Response) => void;
    const onAfterRead = vi.fn();

    server.use(
      http.get("/api/v1/notifications", () =>
        HttpResponse.json({
          data: {
            items: [
              {
                id: "n-1",
                ticket_id: TICKET_ID,
                ticket_no: "T-0070",
                title: "待读通知",
                redacted: false,
                kind: "needs_info",
                display_status: "needs_info",
                read_at: null,
                created_at: "2026-12-30T10:00:00.000Z",
              },
            ],
          },
          meta: {},
        }),
      ),
      http.post("/api/v1/notifications/read", () => {
        return new Promise<Response>((resolve) => {
          resolveRead = resolve;
        });
      }),
    );

    const view = render(
      <TicketNotificationsPanel unreadCount={1} canLoad onAfterRead={onAfterRead} />,
    );

    await userEvent.click(screen.getByTestId("ticket-notifications-button"));
    const panel = await screen.findByTestId("ticket-notifications-panel");
    await within(panel).findByText("待读通知");
    await userEvent.click(within(panel).getByRole("button", { name: "全部标为已读" }));

    view.unmount();
    await act(async () => {
      resolveRead(HttpResponse.json({ data: { updated: 1 }, meta: {} }));
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(onAfterRead).not.toHaveBeenCalled();
  });
});
