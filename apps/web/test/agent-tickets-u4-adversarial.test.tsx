import { StrictMode } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentTicketsPage from "../app/agent/tickets/page";
import { AgentTicketNewForm } from "../components/agent/agent-ticket-new-form";
import { SessionContext } from "../lib/session-context";
import { TestTicketSummaryProvider } from "./helpers/ticket-summary-provider";
import type { SessionProfile } from "../lib/session";

const navMock = vi.hoisted(() => ({ push: vi.fn() }));
const streamMock = vi.hoisted(() => ({
  handlers: null as null | {
    onEvent: (event: { ticket_id: string; ticket_no: string | null; display_status: string; updated_at: string }) => void;
    onOpen?: () => void;
    onRetry?: () => void;
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: navMock.push }),
  useSearchParams: () => new URLSearchParams(),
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
  navMock.push.mockClear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

function makeSummary(overrides: Record<string, unknown> = {}) {
  return {
    data: {
      action_required: 2,
      unread: 0,
      worker: {
        online: true,
        last_seen_at: "2026-12-30T10:00:00.000Z",
        current_ticket_no: null,
        queue_length: 0,
      },
      enabled: true,
      can_create: true,
      ...overrides,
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
    requester_name: "张三",
    title: "调整销售单列宽",
    module: "sales",
    page_path: "/sales/orders",
    visibility: "normal",
    redacted: false,
    display_status: "building",
    display_label: "修改中",
    reverted_by_ticket_no: null,
    created_at: "2026-12-30T09:00:00.000Z",
    updated_at: "2026-12-30T09:59:00.000Z",
    ...overrides,
  };
}

function renderList(strict = false) {
  const tree = (
    <SessionContext.Provider value={profile}>
      <TestTicketSummaryProvider>
        <AgentTicketsPage />
      </TestTicketSummaryProvider>
    </SessionContext.Provider>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

describe("U4 独立对抗性回归（通过用例）", () => {
  it("CE-A4 汇总为 0 但列表有待办时以列表条数为准；汇总大于 0 但列表为空时待办区隐藏", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ action_required: 0 }))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({
            data: {
              items: [makeItem({ id: "t-1", ticket_no: "T-0001", title: "新到达的待办", display_status: "needs_info" })],
              next_cursor: null,
            },
            meta: {},
          });
        }
        return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
      }),
    );

    const { unmount } = renderList();
    const section = await screen.findByTestId("ticket-action-required-section");
    expect(within(section).getByRole("heading", { name: /等你处理/ })).toHaveTextContent("1");
    unmount();

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ action_required: 3 }))),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} }),
      ),
    );
    renderList();
    await waitFor(() => expect(screen.queryByTestId("ticket-action-required-section")).toBeNull());
  });

  it("CE-A5 翻到第 2 页后待办跨页移动，真正等待 SSE 静默刷新后不缩回第 1 页、不丢行、不重复", async () => {
    const page1Initial = Array.from({ length: 50 }, (_, idx) =>
      makeItem({
        id: `todo-${idx + 1}`,
        ticket_no: `T-${String(idx + 1).padStart(4, "0")}`,
        title: `待办工单 ${idx + 1}`,
        display_status: "awaiting_acceptance",
      }),
    );
    const page2Initial = Array.from({ length: 5 }, (_, idx) =>
      makeItem({
        id: `todo-${51 + idx}`,
        ticket_no: `T-${String(51 + idx).padStart(4, "0")}`,
        title: `待办工单 ${51 + idx}`,
        display_status: "needs_info",
      }),
    );
    const page1Moved = [page2Initial[4], ...page1Initial.slice(0, 49)];
    const page2Moved = [page1Initial[49], ...page2Initial.slice(0, 4)];
    let refreshed = false;
    let todoRequestCount = 0;

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ action_required: 55 }))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const url = new URL(request.url);
        if (url.searchParams.get("scope") === "action_required") {
          todoRequestCount += 1;
          const cursor = url.searchParams.get("cursor");
          if (!cursor) {
            return HttpResponse.json({
              data: { items: refreshed ? page1Moved : page1Initial, next_cursor: "c-50" },
              meta: {},
            });
          }
          return HttpResponse.json({
            data: { items: refreshed ? page2Moved : page2Initial, next_cursor: null },
            meta: {},
          });
        }
        return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
      }),
    );

    renderList();
    const section = await screen.findByTestId("ticket-action-required-section");
    await userEvent.click(within(section).getByRole("button", { name: /查看全部/ }));
    await userEvent.click(await within(section).findByRole("button", { name: "加载更多" }));
    await waitFor(() => expect(within(section).getAllByTestId("ticket-action-required-item")).toHaveLength(55));

    const requestsBefore = todoRequestCount;
    refreshed = true;
    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "todo-55",
        ticket_no: "T-0055",
        display_status: "needs_info",
        updated_at: "2026-12-30T10:10:00.000Z",
      });
      await new Promise((r) => setTimeout(r, 700));
    });

    await waitFor(() => expect(todoRequestCount).toBeGreaterThanOrEqual(requestsBefore + 2));
    const rendered = within(section).getAllByTestId("ticket-action-required-item");
    expect(rendered).toHaveLength(55);
    expect(within(section).getByText("待办工单 50")).toBeVisible();
    expect(within(section).getByText("待办工单 55")).toBeVisible();
  });

  it("CE-A6 反复失败时不得形成请求风暴", async () => {
    vi.useFakeTimers();
    let todoCalls = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () =>
        HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "down" } }, { status: 500 }),
      ),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          todoCalls += 1;
          return HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "down" } }, { status: 500 });
        }
        return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
      }),
    );

    renderList();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(todoCalls).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(todoCalls).toBe(1);
  });

  it("CE-A8 StrictMode 下定时器数量为 1，每分钟更新不触发额外列表请求", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T10:00:00.000Z"));
    let activeTimers = 0;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms === 60_000) activeTimers += 1;
      return origSetInterval(fn, ms, ...args);
    }) as typeof setInterval);
    vi.spyOn(globalThis, "clearInterval").mockImplementation((id: Parameters<typeof clearInterval>[0]) => {
      if (id !== undefined) activeTimers = Math.max(0, activeTimers - 1);
      return origClearInterval(id);
    });

    let listCalls = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ action_required: 0 }))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        listCalls += 1;
        return HttpResponse.json({
          data: {
            items: [makeItem({ id: "t-1", title: "定时器测试", updated_at: "2026-12-30T09:59:00.000Z" })],
            next_cursor: null,
          },
          meta: {},
        });
      }),
    );

    const { unmount } = renderList(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.getByText("1 分钟前")).toBeVisible();
    expect(activeTimers).toBe(1);
    const listCallsAfterMount = listCalls;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.getByText("2 分钟前")).toBeVisible();
    expect(listCalls).toBe(listCallsAfterMount);

    unmount();
    expect(activeTimers).toBe(0);
  });

  it("CE-A9 手动填写页模块 Radix Select 提交失败后值不丢，不指定时请求体精确只有两字段", async () => {
    let calls = 0;
    const bodies: Array<Record<string, unknown>> = [];
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.post("/api/v1/business-query/tickets", async ({ request }) => {
        calls += 1;
        bodies.push((await request.json()) as Record<string, unknown>);
        if (calls === 1) {
          return HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "boom" } }, { status: 500 });
        }
        return HttpResponse.json({ data: { id: "tk-ok" }, meta: {} }, { status: 201 });
      }),
    );

    const { unmount } = render(
      <SessionContext.Provider value={profile}>
        <TestTicketSummaryProvider>
          <AgentTicketNewForm />
        </TestTicketSummaryProvider>
      </SessionContext.Provider>,
    );

    const moduleTrigger = await screen.findByLabelText("模块");
    await userEvent.click(moduleTrigger);
    await userEvent.click(await screen.findByRole("option", { name: "销售" }));
    await userEvent.type(screen.getByLabelText("需求描述"), "提交失败保留模块");
    await userEvent.click(screen.getByRole("button", { name: "提交需求" }));

    await screen.findByRole("alert");
    expect(moduleTrigger).toHaveTextContent("销售");
    unmount();

    sessionStorage.clear();
    render(
      <SessionContext.Provider value={profile}>
        <TestTicketSummaryProvider>
          <AgentTicketNewForm />
        </TestTicketSummaryProvider>
      </SessionContext.Provider>,
    );

    const textInput = await screen.findByLabelText("需求描述");
    await userEvent.type(textInput, "不指定模块");
    await userEvent.click(screen.getByRole("button", { name: "提交需求" }));
    await waitFor(() => expect(navMock.push).toHaveBeenCalledWith("/agent/tickets/tk-ok"));
    expect(Object.keys(bodies[1]).sort()).toEqual(["client_request_id", "text"]);
  });

  it("CE-A1 翻页在途收推送且翻页 500 时，加载更多失败提示不被静默刷新抹掉", async () => {
    const page1 = Array.from({ length: 50 }, (_, idx) =>
      makeItem({
        id: `todo-${idx + 1}`,
        ticket_no: `T-${String(idx + 1).padStart(4, "0")}`,
        title: `待办工单 ${idx + 1}`,
        display_status: "awaiting_acceptance",
      }),
    );
    let rejectPage2: (() => void) | null = null;
    let todoPage1Calls = 0;

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ action_required: 55 }))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const url = new URL(request.url);
        if (url.searchParams.get("scope") === "action_required") {
          const cursor = url.searchParams.get("cursor");
          if (!cursor) {
            todoPage1Calls += 1;
            return HttpResponse.json({ data: { items: page1, next_cursor: "c-50" }, meta: {} });
          }
          return new Promise<Response>((resolve) => {
            rejectPage2 = () =>
              resolve(HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "boom" } }, { status: 500 }));
          });
        }
        return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
      }),
    );

    renderList();
    const section = await screen.findByTestId("ticket-action-required-section");
    await userEvent.click(within(section).getByRole("button", { name: /查看全部/ }));
    await userEvent.click(await within(section).findByRole("button", { name: "加载更多" }));

    await waitFor(() => expect(rejectPage2).not.toBeNull());
    const page1CallsBefore = todoPage1Calls;

    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "todo-1",
        ticket_no: "T-0001",
        display_status: "awaiting_acceptance",
        updated_at: "2026-12-30T10:10:00.000Z",
      });
      await new Promise((r) => setTimeout(r, 600));
    });

    await act(async () => {
      rejectPage2?.();
    });

    await waitFor(() => expect(todoPage1Calls).toBeGreaterThan(page1CallsBefore));
    const loadMoreErr = await within(section).findByTestId("ticket-todo-load-more-error");
    expect(loadMoreErr).toHaveAttribute("role", "alert");
    expect(loadMoreErr).toHaveTextContent("没有加载出来");
    expect(within(loadMoreErr).getByRole("button", { name: "重试" })).toBeVisible();
    expect(within(section).queryByTestId("ticket-action-required-error")).toBeNull();
  });

  it("CE-A2 加载更多失败后点击重试应请求失败的那一页并合并到 55 条", async () => {
    const page1 = Array.from({ length: 50 }, (_, idx) =>
      makeItem({
        id: `todo-${idx + 1}`,
        ticket_no: `T-${String(idx + 1).padStart(4, "0")}`,
        title: `待办工单 ${idx + 1}`,
        display_status: "awaiting_acceptance",
      }),
    );
    const page2 = Array.from({ length: 5 }, (_, idx) =>
      makeItem({
        id: `todo-${51 + idx}`,
        ticket_no: `T-${String(51 + idx).padStart(4, "0")}`,
        title: `待办工单 ${51 + idx}`,
        display_status: "needs_info",
      }),
    );
    let page2Calls = 0;

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ action_required: 55 }))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const url = new URL(request.url);
        if (url.searchParams.get("scope") === "action_required") {
          const cursor = url.searchParams.get("cursor");
          if (!cursor) {
            return HttpResponse.json({ data: { items: page1, next_cursor: "c-50" }, meta: {} });
          }
          page2Calls += 1;
          if (page2Calls === 1) {
            return HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "boom" } }, { status: 500 });
          }
          return HttpResponse.json({ data: { items: page2, next_cursor: null }, meta: {} });
        }
        return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
      }),
    );

    renderList();
    const section = await screen.findByTestId("ticket-action-required-section");
    await userEvent.click(within(section).getByRole("button", { name: /查看全部/ }));
    await userEvent.click(await within(section).findByRole("button", { name: "加载更多" }));

    const loadMoreErr = await within(section).findByTestId("ticket-todo-load-more-error");
    expect(loadMoreErr).toHaveTextContent("没有加载出来");
    await userEvent.click(within(loadMoreErr).getByRole("button", { name: "重试" }));

    await waitFor(() => {
      expect(within(section).getAllByTestId("ticket-action-required-item")).toHaveLength(55);
    });
    expect(page2Calls).toBe(2);
    expect(within(section).queryByTestId("ticket-todo-load-more-error")).toBeNull();
    expect(within(section).getByText("待办工单 55")).toBeVisible();
  });

  it("CE-A3 汇总取不到但已知没有下一页时，标题显示准确条数不加 +", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () =>
        HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "down" } }, { status: 500 }),
      ),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({
            data: {
              items: [
                makeItem({ id: "t-1", ticket_no: "T-0001", title: "待办一", display_status: "needs_info" }),
                makeItem({ id: "t-2", ticket_no: "T-0002", title: "待办二", display_status: "awaiting_acceptance" }),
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
    const heading = within(section).getByRole("heading", { name: /等你处理/ });
    expect(heading).toHaveTextContent("2");
    expect(heading.textContent).not.toContain("+");
  });

  it("CE-A7 双击非链接单元格只触发一次跳转", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ action_required: 0 }))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        return HttpResponse.json({
          data: {
            items: [makeItem({ id: "row-dbl", ticket_no: "T-0307", title: "双击测试工单" })],
            next_cursor: null,
          },
          meta: {},
        });
      }),
    );

    renderList();
    const row = await screen.findByTestId("ticket-row");
    const ticketNoCell = within(row).getByText("T-0307");
    const link = within(row).getByRole("link", { name: "双击测试工单" });
    const linkClickSpy = vi.fn((event: MouseEvent) => event.preventDefault());
    link.addEventListener("click", linkClickSpy);

    fireEvent.click(ticketNoCell, { detail: 1 });
    fireEvent.click(ticketNoCell, { detail: 2 });
    expect(linkClickSpy).toHaveBeenCalledTimes(1);
  });
});
