import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentTicketsPage from "../app/agent/tickets/page";
import { SessionContext } from "../lib/session-context";
import { TestTicketSummaryProvider } from "./helpers/ticket-summary-provider";
import type { SessionProfile } from "../lib/session";

const streamMock = vi.hoisted(() => ({
  handlers: null as null | {
    onEvent: (event: { ticket_id: string; ticket_no: string | null; display_status: string; updated_at: string }) => void;
    onOpen?: () => void;
    onRetry?: () => void;
  },
}));

vi.mock("../lib/agent-tickets-stream", () => ({
  followTicketsStream: vi.fn((options) => {
    streamMock.handlers = options;
    options.onOpen?.();
    return new Promise<void>(() => {});
  }),
}));

const profile: SessionProfile = {
  id: "u-1",
  username: "staff",
  display_name: "员工",
  role_keys: ["qita"],
  surface_roles: ["qita"],
  surface_scope: "general",
  surface_sections: ["business-query"],
  module_keys: [],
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

function makeSummary(online = true) {
  return {
    data: {
      action_required: 2,
      worker: {
        online,
        last_seen_at: online ? "2026-12-30T10:00:00.000Z" : "2026-12-30T09:00:00.000Z",
        current_ticket_no: null,
        queue_length: 0,
      },
      enabled: true,
      can_create: true,
    },
    meta: {},
  };
}

function makeItem(overrides: Record<string, unknown> = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    ticket_no: "T-0061",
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

function renderList() {
  return render(
    <SessionContext.Provider value={profile}>
      <TestTicketSummaryProvider>
        <AgentTicketsPage />
      </TestTicketSummaryProvider>
    </SessionContext.Provider>,
  );
}

describe("工单列表页", () => {
  it("用例 1：列表返回三种状态时，编号、标题、中文状态正确", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(true))),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({
          data: {
            items: [
              makeItem({ id: "t-1", ticket_no: null, title: "新建导出按钮", display_status: "queued", display_label: "排队中" }),
              makeItem({ id: "t-2", ticket_no: "T-0062", title: "修复金额汇总", display_status: "needs_info", display_label: "需要补充" }),
              makeItem({ id: "t-3", ticket_no: "T-0063", title: "调整表格筛选", display_status: "awaiting_acceptance", display_label: "待验收" }),
            ],
            next_cursor: null,
          },
          meta: {},
        }),
      ),
    );

    renderList();

    const rows = await screen.findAllByTestId("ticket-row");
    expect(rows).toHaveLength(3);
    expect(within(rows[0]).getByText("等待编号")).toBeVisible();
    expect(within(rows[0]).getByText("新建导出按钮")).toBeVisible();
    expect(within(rows[0]).getByText("排队中")).toBeVisible();

    expect(within(rows[1]).getByText("T-0062")).toBeVisible();
    expect(within(rows[1]).getByText("修复金额汇总")).toBeVisible();
    expect(within(rows[1]).getByText("需要补充")).toBeVisible();

    expect(within(rows[2]).getByText("T-0063")).toBeVisible();
    expect(within(rows[2]).getByText("调整表格筛选")).toBeVisible();
    expect(within(rows[2]).getByText("待验收")).toBeVisible();
  });

  it("用例 8：执行服务离线时显示离线提示", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(false))),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} }),
      ),
    );

    renderList();

    expect(await screen.findByTestId("ticket-worker-offline")).toHaveTextContent(
      "执行服务离线，需求已保存，恢复后会自动开始",
    );
  });

  it("用例 10：收到 SSE 推送后重新读取并更新状态", async () => {
    let callCount = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(true))),
      http.get("/api/v1/business-query/tickets", () => {
        callCount += 1;
        const item = callCount === 1
          ? makeItem({ id: "t-1", ticket_no: "T-0064", title: "优化库存查询", display_status: "building", display_label: "修改中" })
          : makeItem({ id: "t-1", ticket_no: "T-0064", title: "优化库存查询", display_status: "awaiting_acceptance", display_label: "待验收" });
        return HttpResponse.json({ data: { items: [item], next_cursor: null }, meta: {} });
      }),
    );

    renderList();

    const row = await screen.findByTestId("ticket-row");
    expect(within(row).getByText("修改中")).toBeVisible();

    streamMock.handlers?.onEvent({
      ticket_id: "t-1",
      ticket_no: "T-0064",
      display_status: "awaiting_acceptance",
      updated_at: "2026-12-30T10:05:00.000Z",
    });

    await waitFor(() => {
      expect(within(screen.getByTestId("ticket-row")).getByText("待验收")).toBeVisible();
    });
    expect(callCount).toBeGreaterThanOrEqual(2);
  });

  it("默认选中等我处理，切换到我的时会重新请求对应范围", async () => {
    const requestedScopes: string[] = [];
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(true))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const url = new URL(request.url);
        requestedScopes.push(url.searchParams.get("scope") ?? "");
        return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
      }),
    );

    renderList();

    await waitFor(() => expect(requestedScopes).toContain("action_required"));
    await userEvent.click(screen.getByRole("tab", { name: "我的" }));
    await waitFor(() => expect(requestedScopes).toContain("mine"));
  });

  it("SSE 断线重连期间保留旧内容并显示提示", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(true))),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({
          data: {
            items: [makeItem({ id: "t-1", ticket_no: "T-0065", title: "保持可见的工单" })],
            next_cursor: null,
          },
          meta: {},
        }),
      ),
    );

    renderList();

    expect(await screen.findByText("保持可见的工单")).toBeVisible();
    streamMock.handlers?.onRetry?.();
    expect(await screen.findByTestId("ticket-sse-reconnecting")).toBeVisible();
    expect(screen.getByText("保持可见的工单")).toBeVisible();
  });
});
