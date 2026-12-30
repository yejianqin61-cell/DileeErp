import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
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
    updated_at: "2026-12-30T09:50:00.000Z",
    ...overrides,
  };
}

function renderList(customProfile: SessionProfile = profile) {
  return render(
    <SessionContext.Provider value={customProfile}>
      <TestTicketSummaryProvider>
        <AgentTicketsPage />
      </TestTicketSummaryProvider>
    </SessionContext.Provider>,
  );
}

describe("U4 工单列表独立回归", () => {
  it("迟到的旧待办响应不会覆盖更新的待办结果", async () => {
    let call = 0;
    let resolveOld!: (res: Response) => void;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ action_required: 0 }))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          call += 1;
          if (call === 1) {
            return new Promise<Response>((resolve) => {
              resolveOld = resolve;
            });
          }
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        return HttpResponse.json({ data: { items: [makeItem({ id: "m-1", title: "正常工单" })], next_cursor: null }, meta: {} });
      }),
    );

    renderList();
    await screen.findByText("正常工单");
    await waitFor(() => expect(resolveOld).toBeTypeOf("function"));

    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "todo-old",
        ticket_no: "T-0500",
        display_status: "completed",
        updated_at: "2026-12-30T10:05:00.000Z",
      });
    });
    await waitFor(() => expect(call).toBe(2));

    await act(async () => {
      resolveOld(
        HttpResponse.json({
          data: {
            items: [makeItem({ id: "todo-old", ticket_no: "T-0500", title: "过期旧待办", display_status: "needs_info" })],
            next_cursor: null,
          },
          meta: {},
        }),
      );
      await Promise.resolve();
    });

    expect(screen.queryByText("过期旧待办")).toBeNull();
    expect(screen.queryByTestId("ticket-action-required-section")).toBeNull();
  });

  it("功能关闭、无建单权限与执行服务离线时入口与财务脱敏展示正确", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () =>
        HttpResponse.json(
          makeSummary({
            enabled: false,
            can_create: false,
            worker: { online: false, last_seen_at: null, current_ticket_no: null, queue_length: 0 },
          }),
        ),
      ),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        return HttpResponse.json({
          data: {
            items: [
              makeItem({
                id: "fin-1",
                ticket_no: "T-0601",
                title: "财务工单（无权查看）",
                module: "finance",
                visibility: "finance",
                redacted: true,
              }),
            ],
            next_cursor: null,
          },
          meta: {},
        });
      }),
    );

    renderList();
    expect(await screen.findByText("财务工单（无权查看）")).toBeVisible();
    expect(screen.getByTestId("ticket-disabled-banner")).toBeVisible();
    expect(screen.getByTestId("ticket-worker-offline")).toBeVisible();
    expect(screen.queryByTestId("ticket-create-link")).toBeNull();
    expect(screen.queryByTestId("ticket-manual-link")).toBeNull();
  });

  it("搜索后触发推送刷新时待办请求不携带搜索或筛选参数", async () => {
    const todoUrls: string[] = [];
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ action_required: 1 }))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const url = new URL(request.url);
        if (url.searchParams.get("scope") === "action_required") {
          todoUrls.push(url.search);
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
      }),
    );

    renderList();
    await waitFor(() => expect(todoUrls.length).toBe(1));
    await userEvent.type(screen.getByTestId("ticket-search-input"), "关键词");
    await userEvent.click(screen.getByRole("button", { name: "搜索" }));

    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "x",
        ticket_no: "T-0999",
        display_status: "building",
        updated_at: "2026-12-30T10:10:00.000Z",
      });
    });
    await waitFor(() => expect(todoUrls.length).toBe(2));
    expect(todoUrls[1]).not.toContain("q=");
    expect(todoUrls[1]).not.toContain("status=");
    expect(todoUrls[1]).not.toContain("module=");
  });

  it("手动填写提交请求体键名与契约一致且无多余字段", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary())),
      http.post("/api/v1/attachments", () => HttpResponse.json({ data: { id: "att-1" }, meta: {} }, { status: 201 })),
      http.post("/api/v1/business-query/tickets", async ({ request }) => {
        capturedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ data: { id: "tk-1" }, meta: {} }, { status: 201 });
      }),
    );

    render(
      <SessionContext.Provider value={profile}>
        <TestTicketSummaryProvider>
          <AgentTicketNewForm />
        </TestTicketSummaryProvider>
      </SessionContext.Provider>,
    );
    const textInput = await screen.findByLabelText("需求描述");
    await userEvent.upload(screen.getByTestId("ticket-attachment-input"), new File(["x"], "a.png", { type: "image/png" }));
    await screen.findByText("已上传");
    await userEvent.type(textInput, "精确字段核对");
    await userEvent.click(screen.getByLabelText("模块"));
    await userEvent.click(await screen.findByRole("option", { name: "财务" }));
    await userEvent.type(screen.getByLabelText("相关页面"), "/finance/payable");
    await userEvent.click(screen.getByLabelText("涉及金额或财务数据"));
    await userEvent.click(screen.getByRole("button", { name: "提交需求" }));

    await waitFor(() => expect(navMock.push).toHaveBeenCalledWith("/agent/tickets/tk-1"));
    expect(Object.keys(capturedBody!).sort()).toEqual([
      "attachment_ids",
      "client_request_id",
      "finance_related",
      "module",
      "page_path",
      "text",
    ]);
  });
});
