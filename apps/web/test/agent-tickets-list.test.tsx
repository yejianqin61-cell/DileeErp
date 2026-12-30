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
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const scope = new URL(request.url).searchParams.get("scope");
        if (scope === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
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

  it("默认选中我的，切换到全部时会重新请求对应范围且无等我处理标签", async () => {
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

    await waitFor(() => expect(requestedScopes).toContain("mine"));
    expect(screen.queryByRole("tab", { name: "等我处理" })).toBeNull();
    expect(screen.getByRole("tab", { name: "我的" })).toHaveAttribute("aria-selected", "true");
    await userEvent.click(screen.getByRole("tab", { name: "全部" }));
    await waitFor(() => expect(requestedScopes).toContain("all"));
  });

  it("用例 3：待验收与需补充各一张时，等你处理区显示对应说明与按钮", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(true))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const scope = new URL(request.url).searchParams.get("scope");
        if (scope === "action_required") {
          return HttpResponse.json({
            data: {
              items: [
                makeItem({
                  id: "todo-1",
                  ticket_no: "T-0101",
                  title: "调宽销售订单列表筛选栏间距",
                  display_status: "awaiting_acceptance",
                }),
                makeItem({
                  id: "todo-2",
                  ticket_no: "T-0102",
                  title: "采购单打印显示供应商电话",
                  display_status: "needs_info",
                }),
              ],
              next_cursor: null,
            },
            meta: {},
          });
        }
        return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
      }),
    );

    renderList();

    const section = await screen.findByTestId("ticket-action-required-section");
    expect(within(section).getByText("等你处理")).toBeVisible();
    expect(within(section).getByText("改动已上线，请你看看对不对")).toBeVisible();
    expect(within(section).getByRole("link", { name: "去验收" })).toHaveAttribute("href", "/agent/tickets/todo-1");
    expect(within(section).getByText("需要你补充说明")).toBeVisible();
    expect(within(section).getByRole("link", { name: "去回答" })).toHaveAttribute("href", "/agent/tickets/todo-2");
  });

  it("用例 3 扩展：待办超过 5 条时默认展示 5 条，点查看全部展开", async () => {
    const todoItems = Array.from({ length: 7 }, (_, i) =>
      makeItem({
        id: `todo-${i + 1}`,
        ticket_no: `T-020${i + 1}`,
        title: `待办工单 ${i + 1}`,
        display_status: "needs_info",
      }),
    );
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(true))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const scope = new URL(request.url).searchParams.get("scope");
        if (scope === "action_required") {
          return HttpResponse.json({ data: { items: todoItems, next_cursor: null }, meta: {} });
        }
        return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
      }),
    );

    renderList();

    const section = await screen.findByTestId("ticket-action-required-section");
    expect(within(section).getAllByTestId("ticket-action-required-item")).toHaveLength(5);
    await userEvent.click(within(section).getByRole("button", { name: /查看全部/ }));
    expect(within(section).getAllByTestId("ticket-action-required-item")).toHaveLength(7);
  });

  it("用例 4：没有待办时等你处理区不出现", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(true))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const scope = new URL(request.url).searchParams.get("scope");
        if (scope === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        return HttpResponse.json({
          data: {
            items: [makeItem({ id: "m-1", ticket_no: "T-0080", title: "进行中的工单", display_status: "building" })],
            next_cursor: null,
          },
          meta: {},
        });
      }),
    );

    renderList();

    await screen.findByText("进行中的工单");
    expect(screen.queryByTestId("ticket-action-required-section")).toBeNull();
    expect(screen.queryByText("等你处理")).toBeNull();
  });

  it("用例 5：待办工单在别处完成，推送到达后待办区移除且列表状态更新", async () => {
    let completed = false;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(true))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const scope = new URL(request.url).searchParams.get("scope");
        const item = makeItem({
          id: "t-done",
          ticket_no: "T-0301",
          title: "验收同步工单",
          display_status: completed ? "completed" : "awaiting_acceptance",
        });
        if (scope === "action_required") {
          return HttpResponse.json({
            data: { items: completed ? [] : [item], next_cursor: null },
            meta: {},
          });
        }
        return HttpResponse.json({ data: { items: [item], next_cursor: null }, meta: {} });
      }),
    );

    renderList();

    expect(await screen.findByTestId("ticket-action-required-section")).toBeVisible();
    expect(within(screen.getByTestId("ticket-row")).getByText("待验收")).toBeVisible();

    completed = true;
    streamMock.handlers?.onEvent({
      ticket_id: "t-done",
      ticket_no: "T-0301",
      display_status: "completed",
      updated_at: "2026-12-30T10:10:00.000Z",
    });

    await waitFor(() => {
      expect(screen.queryByTestId("ticket-action-required-section")).toBeNull();
      expect(within(screen.getByTestId("ticket-row")).getByText("已完成")).toBeVisible();
    });
  });

  it("用例 6：切换全部并搜索时待办区不变，下方按条件显示", async () => {
    const mineQueries: string[] = [];
    let todoCalls = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(true))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const url = new URL(request.url);
        const scope = url.searchParams.get("scope");
        const q = url.searchParams.get("q") ?? "";
        if (scope === "action_required") {
          todoCalls += 1;
          return HttpResponse.json({
            data: {
              items: [makeItem({ id: "todo-fixed", ticket_no: "T-0401", title: "固定待办工单", display_status: "needs_info" })],
              next_cursor: null,
            },
            meta: {},
          });
        }
        mineQueries.push(`${scope}:${q}`);
        if (scope === "all" && q === "供应商") {
          return HttpResponse.json({
            data: {
              items: [makeItem({ id: "all-1", ticket_no: "T-0402", title: "供应商筛选优化", display_status: "building" })],
              next_cursor: null,
            },
            meta: {},
          });
        }
        return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
      }),
    );

    renderList();

    const section = await screen.findByTestId("ticket-action-required-section");
    expect(within(section).getByText("固定待办工单")).toBeVisible();
    const initialTodoCalls = todoCalls;

    await userEvent.click(screen.getByRole("tab", { name: "全部" }));
    await userEvent.type(screen.getByTestId("ticket-search-input"), "供应商");
    await userEvent.click(screen.getByRole("button", { name: "搜索" }));

    await waitFor(() => {
      expect(within(screen.getByTestId("ticket-row")).getByText("供应商筛选优化")).toBeVisible();
    });
    expect(within(screen.getByTestId("ticket-action-required-section")).getByText("固定待办工单")).toBeVisible();
    expect(todoCalls).toBe(initialTodoCalls);
    expect(mineQueries).toContain("all:供应商");
  });

  it("执行服务在线时不显示状态文字，主按钮文案为提需求", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(true))),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} }),
      ),
    );

    renderList();

    const createLink = await screen.findByTestId("ticket-create-link");
    expect(createLink).toHaveTextContent("提需求");
    expect(createLink).toHaveAttribute("href", "/agent?intent=ticket");
    expect(screen.queryByText("执行服务在线")).toBeNull();
    expect(screen.queryByTestId("ticket-worker-offline")).toBeNull();
  });

  it("SSE 断线重连期间保留旧内容并显示提示", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary(true))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const scope = new URL(request.url).searchParams.get("scope");
        if (scope === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        return HttpResponse.json({
          data: {
            items: [makeItem({ id: "t-1", ticket_no: "T-0065", title: "保持可见的工单" })],
            next_cursor: null,
          },
          meta: {},
        });
      }),
    );

    renderList();

    expect(await screen.findByText("保持可见的工单")).toBeVisible();
    streamMock.handlers?.onRetry?.();
    expect(await screen.findByTestId("ticket-sse-reconnecting")).toBeVisible();
    expect(screen.getByText("保持可见的工单")).toBeVisible();
  });
});
