import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentTicketsPage from "../app/agent/tickets/page";
import AgentTicketDetailPage from "../app/agent/tickets/[id]/page";
import { SessionContext } from "../lib/session-context";
import type { SessionProfile } from "../lib/session";
import { TestTicketSummaryProvider } from "./helpers/ticket-summary-provider";

const TICKET_ID = "11111111-1111-4111-8111-111111111111";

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
  useParams: () => ({ id: TICKET_ID }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("../lib/agent-tickets-stream", () => ({
  followTicketsStream: vi.fn((options) => {
    streamMock.handlers = options;
    options.onOpen?.();
    return new Promise<void>(() => {});
  }),
}));

const staffProfile: SessionProfile = {
  id: "u-1",
  username: "staff",
  display_name: "员工",
  role_keys: ["qita"],
  surface_roles: ["qita"],
  surface_scope: "general",
  surface_sections: ["business-query"],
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

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});

afterEach(() => {
  server.resetHandlers();
  streamMock.handlers = null;
});

afterAll(() => {
  server.close();
});

function makeSummary(unread = 0) {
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

function makeTicketListItem(overrides: Record<string, unknown> = {}) {
  return {
    id: TICKET_ID,
    ticket_no: "T-0070",
    source: "web",
    requester_id: "u-1",
    title: "调整销售单列宽",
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
    ...overrides,
  };
}

function makeDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: TICKET_ID,
    ticket_no: "T-0070",
    source: "web",
    requester_id: "u-1",
    title: "调整销售单显示",
    original_text: "请把销售单备注列加宽一些",
    brief: null,
    module: "sales",
    page_path: "/sales/orders",
    visibility: "normal",
    redacted: false,
    exec_state: "done",
    display_status: "awaiting_acceptance",
    display_label: "待验收",
    exec_snapshot: null,
    live_release: null,
    live_at: null,
    accepted_at: null,
    accepted_by: null,
    acceptance_kind: null,
    cancelled_at: null,
    revert_of_ticket_id: null,
    reverted_by_ticket_no: null,
    messages: [],
    attachments: [],
    notices: [],
    actions: [],
    pending_commands: [],
    last_revert_preview: null,
    created_at: "2026-12-30T09:00:00.000Z",
    updated_at: "2026-12-30T10:02:00.000Z",
    ...overrides,
  };
}

function makeNotification(overrides: Record<string, unknown> = {}) {
  return {
    id: "n-1",
    ticket_id: "t-1",
    ticket_no: "T-0001",
    title: "测试工单",
    redacted: false,
    kind: "needs_info",
    display_status: "needs_info",
    read_at: null,
    created_at: "2026-12-30T10:00:00.000Z",
    ...overrides,
  };
}

function renderList(profile: SessionProfile = staffProfile) {
  return render(
    <SessionContext.Provider value={profile}>
      <TestTicketSummaryProvider>
        <AgentTicketsPage />
      </TestTicketSummaryProvider>
    </SessionContext.Provider>,
  );
}

function renderDetail(profile: SessionProfile = staffProfile) {
  return render(
    <SessionContext.Provider value={profile}>
      <TestTicketSummaryProvider>
        <AgentTicketDetailPage />
      </TestTicketSummaryProvider>
    </SessionContext.Provider>,
  );
}

describe("站内通知入口", () => {
  it("用例 1：五种类型与未知类型文案正确，未读有文字标识，点击进入对应工单", async () => {
    const user = userEvent.setup();
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(5))),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { items: [makeTicketListItem()], next_cursor: null }, meta: {} }),
      ),
      http.get("/api/v1/notifications", () =>
        HttpResponse.json({
          data: {
            items: [
              makeNotification({ id: "n-1", ticket_id: "t-1", ticket_no: "T-0001", title: "单据一", kind: "needs_info", read_at: null }),
              makeNotification({ id: "n-2", ticket_id: "t-2", ticket_no: "T-0002", title: "单据二", kind: "stalled", read_at: null }),
              makeNotification({ id: "n-3", ticket_id: "t-3", ticket_no: "T-0003", title: "单据三", kind: "awaiting_acceptance", read_at: "2026-12-30T10:05:00.000Z" }),
              makeNotification({ id: "n-4", ticket_id: "t-4", ticket_no: "T-0004", title: "单据四", kind: "failed", read_at: null }),
              makeNotification({ id: "n-5", ticket_id: "t-5", ticket_no: "T-0005", title: "单据五", kind: "not_live", read_at: null }),
              makeNotification({ id: "n-6", ticket_id: "t-6", ticket_no: "T-0006", title: "单据六", kind: "other_event", read_at: null }),
            ],
          },
          meta: {},
        }),
      ),
    );

    renderList();

    const trigger = await screen.findByTestId("ticket-notifications-button");
    await user.click(trigger);

    const panel = await screen.findByTestId("ticket-notifications-panel");
    expect(within(panel).getByText("需要你补充")).toBeVisible();
    expect(within(panel).getByText("处理时间较长，请决定继续或终止")).toBeVisible();
    expect(within(panel).getByText("已上线，请验收")).toBeVisible();
    expect(within(panel).getByText("未成功")).toBeVisible();
    expect(within(panel).getByText("未上线")).toBeVisible();
    expect(within(panel).getByText("有新动态")).toBeVisible();

    expect(within(panel).getByText("T-0001")).toBeVisible();
    expect(within(panel).getByText("单据一")).toBeVisible();
    expect(within(panel).getAllByText("未读")).toHaveLength(5);

    const links = within(panel).getAllByRole("link");
    expect(links[0]).toHaveAttribute("href", "/agent/tickets/t-1");
    expect(links[1]).toHaveAttribute("href", "/agent/tickets/t-2");
    expect(links[4]).toHaveAttribute("href", "/agent/tickets/t-5");
  });

  it("用例 2：未读 0 不显示角标，3 显示 3，120 显示 99+", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(0))),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} }),
      ),
    );

    const first = renderList();
    await screen.findByTestId("ticket-notifications-button");
    await waitFor(() => {
      expect(screen.queryByTestId("ticket-notifications-badge")).not.toBeInTheDocument();
    });
    first.unmount();

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(3))),
    );
    const second = renderList();
    expect(await screen.findByTestId("ticket-notifications-badge")).toHaveTextContent("3");
    second.unmount();

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(120))),
    );
    renderList();
    expect(await screen.findByTestId("ticket-notifications-badge")).toHaveTextContent("99+");
  });

  it("用例 3：打开详情成功后发送一次 {ticket_id} 并刷新未读数", async () => {
    const readBodies: Array<Record<string, unknown>> = [];
    let summaryCalls = 0;

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => {
        summaryCalls += 1;
        return HttpResponse.json(makeSummary(summaryCalls === 1 ? 2 : 0));
      }),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
      http.post("/api/v1/notifications/read", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        readBodies.push(body);
        return HttpResponse.json({ data: { updated: 1 }, meta: {} });
      }),
    );

    renderDetail();

    expect(await screen.findByText("T-0070")).toBeVisible();
    await waitFor(() => {
      expect(readBodies).toEqual([{ ticket_id: TICKET_ID }]);
    });
    await waitFor(() => {
      expect(summaryCalls).toBeGreaterThanOrEqual(2);
    });
  });

  it("用例 4：全部标为已读只传未读 id", async () => {
    const user = userEvent.setup();
    const readBodies: Array<Record<string, unknown>> = [];
    let unreadCount = 2;

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(unreadCount))),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} }),
      ),
      http.get("/api/v1/notifications", () =>
        HttpResponse.json({
          data: {
            items: [
              makeNotification({ id: "u-1", read_at: null }),
              makeNotification({ id: "r-1", read_at: "2026-12-30T10:05:00.000Z" }),
              makeNotification({ id: "u-2", read_at: null }),
            ],
          },
          meta: {},
        }),
      ),
      http.post("/api/v1/notifications/read", async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        readBodies.push(body);
        unreadCount = 0;
        return HttpResponse.json({ data: { updated: 2 }, meta: {} });
      }),
    );

    renderList();

    await user.click(await screen.findByTestId("ticket-notifications-button"));
    const panel = await screen.findByTestId("ticket-notifications-panel");
    const markAll = within(panel).getByRole("button", { name: "全部标为已读" });
    await user.click(markAll);

    await waitFor(() => {
      expect(readBodies).toEqual([{ ids: ["u-1", "u-2"] }]);
    });
    await waitFor(() => {
      expect(screen.queryByTestId("ticket-notifications-badge")).not.toBeInTheDocument();
    });
  });

  it("用例 5：读取通知失败显示中文提示，可重试，不影响工单列表", async () => {
    const user = userEvent.setup();
    let attempts = 0;

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(1))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        return HttpResponse.json({ data: { items: [makeTicketListItem({ title: "正常工单" })], next_cursor: null }, meta: {} });
      }),
      http.get("/api/v1/notifications", () => {
        attempts += 1;
        if (attempts === 1) {
          return HttpResponse.json(
            { error: { code: "INTERNAL_ERROR", message: "服务错误", details: [] } },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          data: { items: [makeNotification({ id: "n-ok", title: "重试后的通知" })] },
          meta: {},
        });
      }),
    );

    renderList();

    expect(await screen.findByText("正常工单")).toBeVisible();
    await user.click(screen.getByTestId("ticket-notifications-button"));

    const panel = await screen.findByTestId("ticket-notifications-panel");
    expect(await within(panel).findByText("通知加载失败，请重试")).toBeVisible();
    await user.click(within(panel).getByRole("button", { name: "重新加载" }));
    expect(await within(panel).findByText("重试后的通知")).toBeVisible();
    expect(screen.getByText("正常工单")).toBeVisible();
  });

  it("用例 6：受限财务工单标题显示服务端返回的「财务工单」", async () => {
    const user = userEvent.setup();
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(1))),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} }),
      ),
      http.get("/api/v1/notifications", () =>
        HttpResponse.json({
          data: {
            items: [
              makeNotification({
                id: "n-fin",
                ticket_id: "t-fin",
                ticket_no: "T-0099",
                title: "财务工单",
                redacted: true,
              }),
            ],
          },
          meta: {},
        }),
      ),
    );

    renderList();
    await user.click(await screen.findByTestId("ticket-notifications-button"));
    const panel = await screen.findByTestId("ticket-notifications-panel");
    expect(await within(panel).findByText("财务工单")).toBeVisible();
  });

  it("用例 7：无通知显示「暂无通知」", async () => {
    const user = userEvent.setup();
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(0))),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} }),
      ),
      http.get("/api/v1/notifications", () =>
        HttpResponse.json({ data: { items: [] }, meta: {} }),
      ),
    );

    renderList();
    await user.click(await screen.findByTestId("ticket-notifications-button"));
    const panel = await screen.findByTestId("ticket-notifications-panel");
    expect(await within(panel).findByText("暂无通知")).toBeVisible();
  });

  it("用例 8：Esc 关闭通知面板，焦点回到通知按钮", async () => {
    const user = userEvent.setup();
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(0))),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} }),
      ),
      http.get("/api/v1/notifications", () =>
        HttpResponse.json({ data: { items: [] }, meta: {} }),
      ),
    );

    renderList();
    const trigger = await screen.findByTestId("ticket-notifications-button");
    await user.click(trigger);
    await screen.findByTestId("ticket-notifications-panel");

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByTestId("ticket-notifications-panel")).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();
  });

  it("边界：无 /agent 权限时不请求通知接口", async () => {
    const user = userEvent.setup();
    let notifCalls = 0;

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(1))),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} }),
      ),
      http.get("/api/v1/notifications", () => {
        notifCalls += 1;
        return HttpResponse.json({ data: { items: [] }, meta: {} });
      }),
    );

    renderList(noAgentProfile);
    const trigger = await screen.findByTestId("ticket-notifications-button");
    await user.click(trigger);
    expect(notifCalls).toBe(0);
  });

  it("实时推送：面板打开时收到 SSE 刷新未读数与列表", async () => {
    const user = userEvent.setup();
    let notifCalls = 0;
    let summaryCalls = 0;

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => {
        summaryCalls += 1;
        return HttpResponse.json(makeSummary(notifCalls >= 2 ? 2 : 1));
      }),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { items: [makeTicketListItem()], next_cursor: null }, meta: {} }),
      ),
      http.get("/api/v1/notifications", () => {
        notifCalls += 1;
        return HttpResponse.json({
          data: {
            items: [
              makeNotification({
                id: `n-${notifCalls}`,
                title: notifCalls >= 2 ? "推送后的新通知" : "初始通知",
              }),
            ],
          },
          meta: {},
        });
      }),
    );

    renderList();
    await user.click(await screen.findByTestId("ticket-notifications-button"));
    const panel = await screen.findByTestId("ticket-notifications-panel");
    expect(await within(panel).findByText("初始通知")).toBeVisible();

    const prevSummaryCalls = summaryCalls;
    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: TICKET_ID,
        ticket_no: "T-0070",
        display_status: "needs_info",
        updated_at: "2026-12-30T10:10:00.000Z",
      });
      await new Promise((resolve) => setTimeout(resolve, 600));
    });

    await waitFor(() => {
      expect(summaryCalls).toBeGreaterThan(prevSummaryCalls);
    });
    expect(await within(panel).findByText("推送后的新通知")).toBeVisible();
  });
});
