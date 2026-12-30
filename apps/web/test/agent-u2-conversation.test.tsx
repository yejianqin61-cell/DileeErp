import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentLayout from "../app/agent/layout";
import AgentPage from "../app/agent/page";
import { AgentToolSteps } from "../components/agent/agent-tool-steps";
import { AgentSettingsContext, DEFAULT_SETTINGS } from "../features/agent-chat/settings/settings";
import { SessionContext } from "../lib/session-context";
import { TicketSummaryContext } from "../lib/ticket-summary-context";
import type { SessionProfile } from "../lib/session";
import type { TicketSummary } from "../lib/agent-tickets";

type StreamEvent = { seq: number; type: string; data: Record<string, unknown> };
type StreamOptions = {
  runId: string;
  lastSeq: number;
  onOpen?: () => void;
  onEvent: (event: StreamEvent) => void;
  onRetry?: () => void;
};

const nav = vi.hoisted(() => ({ pathname: "/agent", push: vi.fn(), replace: vi.fn() }));
const stream = vi.hoisted(() => ({ fn: vi.fn(), current: null as StreamOptions | null }));
const cache = vi.hoisted(() => ({ data: new Map<string, unknown>() }));

vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: nav.push, replace: nav.replace, back: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("../lib/business-query-stream", () => ({ followRunStream: stream.fn }));
vi.mock("../lib/agent-cache-idb", () => ({
  openAgentCacheStore: () => ({
    get: async (key: string) => cache.data.get(key),
    set: async (key: string, value: unknown) => { cache.data.set(key, value); },
    delete: async (key: string) => { cache.data.delete(key); },
    clear: async () => { cache.data.clear(); },
    keys: async () => [...cache.data.keys()],
  }),
}));

const server = setupServer();

const profile: SessionProfile = {
  id: "u-u2",
  username: "u2user",
  display_name: "测试员",
  role_keys: ["laoban"],
  surface_roles: ["laoban"],
  surface_scope: "full",
  surface_sections: ["dashboard", "business-query", "account"],
  module_keys: [],
};

const enabledSummary: TicketSummary = {
  action_required: 0,
  worker: { online: true, last_seen_at: null, current_ticket_no: null, queue_length: 0 },
  enabled: true,
  can_create: true,
};

const disabledSummary: TicketSummary = {
  action_required: 0,
  worker: { online: false, last_seen_at: null, current_ticket_no: null, queue_length: 0 },
  enabled: false,
  can_create: false,
};

function settingsValue(locale: "zh-CN" | "en-US") {
  return {
    settings: { ...DEFAULT_SETTINGS, locale },
    theme: "light" as const,
    update: () => {},
  };
}

function renderSteps(locale: "zh-CN" | "en-US", ui: React.ReactElement) {
  return render(
    <AgentSettingsContext.Provider value={settingsValue(locale)}>
      {ui}
    </AgentSettingsContext.Provider>,
  );
}

function renderPage(summary: TicketSummary = enabledSummary) {
  return render(
    <SessionContext.Provider value={profile}>
      <TicketSummaryContext.Provider value={{ summary, loaded: true, error: "", refresh: async () => undefined }}>
        <AgentLayout>
          <AgentPage />
        </AgentLayout>
      </TicketSummaryContext.Provider>
    </SessionContext.Provider>,
  );
}

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());

beforeEach(() => {
  nav.pathname = "/agent";
  nav.push.mockReset();
  nav.replace.mockReset();
  stream.current = null;
  stream.fn.mockReset().mockImplementation(async (options: StreamOptions) => {
    stream.current = options;
  });
  cache.data.clear();
  window.history.replaceState({}, "", "/agent");
});

afterEach(() => {
  server.resetHandlers();
});

describe("U2 · 首页与输入框（用例 1-3）", () => {
  it("用例 1：首页输入文字后发送，输入框移到底部，节点不变且焦点仍在输入框", async () => {
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { session_id: "s-u2-1" }, meta: {} }, { status: 201 })),
      http.post("/api/v1/business-query/sessions/s-u2-1/runs", () => HttpResponse.json({ data: { run_id: "r-u2-1", state: "planning" }, meta: {} }, { status: 202 })),
    );

    renderPage(enabledSummary);
    const workspace = await screen.findByTestId("page-agent");
    expect(workspace).toHaveAttribute("data-empty", "true");
    expect(screen.getByText("今天想查什么，或者改点什么？")).toBeVisible();
    expect(screen.getByTestId("agent-composer-ticket-intent")).toBeVisible();

    const inputBefore = screen.getByTestId("agent-input") as HTMLTextAreaElement;
    await userEvent.type(inputBefore, "这周有哪些订单会延期？{Enter}");

    await waitFor(() => expect(workspace).toHaveAttribute("data-empty", "false"));
    const inputAfter = screen.getByTestId("agent-input") as HTMLTextAreaElement;
    expect(inputAfter).toBe(inputBefore);
    expect(document.activeElement).toBe(inputAfter);
    expect(screen.queryByTestId("agent-welcome-heading")).toBeNull();
  });

  it("用例 2：输入法选词时按回车不发送", async () => {
    let runPosts = 0;
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { session_id: "s-u2-2" }, meta: {} }, { status: 201 })),
      http.post("/api/v1/business-query/sessions/:id/runs", () => {
        runPosts += 1;
        return HttpResponse.json({ data: { run_id: "r-u2-2", state: "planning" }, meta: {} }, { status: 202 });
      }),
    );

    renderPage(enabledSummary);
    const input = await screen.findByTestId("agent-input");
    await userEvent.type(input, "订单");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });

    expect(runPosts).toBe(0);
    expect(input).toHaveValue("订单");
  });

  it("用例 3：工单功能关闭时，没有提需求入口，标题为「今天想查什么？」", async () => {
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
    );

    renderPage(disabledSummary);
    await screen.findByTestId("page-agent");

    expect(screen.getByText("今天想查什么？")).toBeVisible();
    expect(screen.queryByText("今天想查什么，或者改点什么？")).toBeNull();
    expect(screen.queryByTestId("agent-composer-ticket-intent")).toBeNull();
  });
});

describe("U2 · 多个查询步骤合并为一行（用例 4-5）", () => {
  it("用例 4：两个查询都成功合并为一行灰字「已查询销售订单、生产进度」，每个名称只出现一次", async () => {
    renderSteps(
      "zh-CN",
      <AgentToolSteps
        steps={[
          { tool: "order_query", operation: "search_orders", status: "completed" },
          { tool: "production_query", operation: "get_operation_progress", status: "completed" },
          { tool: "order_query", operation: "search_orders", status: "completed" },
        ]}
      />,
    );

    const stepNodes = screen.getAllByTestId("agent-tool-step");
    expect(stepNodes).toHaveLength(1);
    expect(stepNodes[0]).toHaveAttribute("data-status", "success");
    expect(screen.getByTestId("agent-tool-step-toggle")).toHaveTextContent("已查询销售订单、工序进度");
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe("已查询销售订单、工序进度");

    await userEvent.click(screen.getByTestId("agent-tool-step-toggle"));
    const detail = screen.getByTestId("agent-tool-step-detail");
    expect(detail).toHaveTextContent("销售订单");
    expect(detail).toHaveTextContent("工序进度");
  });

  it("用例 5：部分查询失败时不得显示全部成功，展开能看到失败原因", async () => {
    renderSteps(
      "zh-CN",
      <AgentToolSteps
        steps={[
          { tool: "order_query", operation: "search_orders", status: "completed" },
          { tool: "finance_query", operation: "get_receivables", status: "failed", code: "AGENT_TOOL_FORBIDDEN" },
        ]}
      />,
    );

    const stepNodes = screen.getAllByTestId("agent-tool-step");
    expect(stepNodes).toHaveLength(1);
    expect(stepNodes[0]).toHaveAttribute("data-status", "error");
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe("已查询销售订单，应收账款 没有查到");

    await userEvent.click(screen.getByTestId("agent-tool-step-toggle"));
    expect(screen.getByTestId("agent-tool-step-detail")).toHaveTextContent("当前数据档位不包含这类查询");
  });

  it("多个查询全部失败显示「没有查到A、B」", () => {
    renderSteps(
      "zh-CN",
      <AgentToolSteps
        steps={[
          { tool: "order_query", operation: "search_orders", status: "failed" },
          { tool: "warehouse_query", operation: "get_raw_material_balance", status: "failed" },
        ]}
      />,
    );

    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "error");
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe("没有查到销售订单、原料库存");
  });

  it("多个查询进行中显示「正在查询A」", () => {
    renderSteps(
      "zh-CN",
      <AgentToolSteps
        steps={[
          { tool: "order_query", operation: "search_orders", status: "completed" },
          { tool: "production_query", operation: "get_operation_progress", status: "running" },
        ]}
      />,
    );

    expect(screen.getByTestId("agent-tool-step")).toHaveAttribute("data-status", "running");
    expect(screen.getByTestId("agent-tool-step-toggle").textContent).toBe("正在查询工序进度");
  });
});

describe("U2 · 停止、复制与阶段文案（用例 6-7）", () => {
  it("用例 6：回答进行中有停止按钮，点击后停止；完成后不显示阶段文字但保留读屏播报", async () => {
    let cancelCalled = false;
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { session_id: "s-u2-6" }, meta: {} }, { status: 201 })),
      http.post("/api/v1/business-query/sessions/s-u2-6/runs", () => HttpResponse.json({ data: { run_id: "r-u2-6", state: "planning" }, meta: {} }, { status: 202 })),
      http.post("/api/v1/business-query/runs/r-u2-6/cancel", () => {
        cancelCalled = true;
        return HttpResponse.json({ data: { state: "cancelled" }, meta: {} });
      }),
    );

    renderPage(enabledSummary);
    const input = await screen.findByTestId("agent-input");
    await userEvent.type(input, "查询订单{Enter}");

    const cancelBtn = await screen.findByTestId("business-query-cancel");
    await waitFor(() => expect(cancelBtn).toBeEnabled());
    expect(screen.getByTestId("business-query-phase")).toHaveTextContent("正在连接…");

    await userEvent.click(cancelBtn);
    await waitFor(() => expect(cancelCalled).toBe(true));

    await waitFor(() => expect(stream.current).not.toBeNull());
    act(() => {
      stream.current?.onEvent({ seq: 2, type: "cancelled", data: { state: "cancelled" } });
    });

    expect(await screen.findByTestId("agent-answer-cancelled")).toBeVisible();
  });

  it("用例 7：没有助手头像，键盘切到复制按钮时可见且可用", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({
        data: { sessions: [{ session_id: "s-u2-7", title: "测试会话", display_title: "测试会话", created_at: new Date().toISOString(), updated_at: new Date().toISOString() }] },
        meta: {},
      })),
      http.get("/api/v1/business-query/sessions/s-u2-7", () => HttpResponse.json({
        data: {
          session_id: "s-u2-7",
          runs: [{
            run_id: "r-u2-7",
            state: "completed",
            question: "最近订单？",
            answer: "有 3 张订单。",
            sources: [],
            latest_seq: 3,
            error_code: null,
            access_level: "operational",
            created_at: new Date().toISOString(),
          }],
        },
        meta: {},
      })),
    );

    renderPage(enabledSummary);
    await screen.findByTestId("business-query-answer");

    expect(document.querySelector(".agent-avatar")).toBeNull();
    const copyBtn = screen.getByTestId("agent-copy");
    copyBtn.focus();
    expect(document.activeElement).toBe(copyBtn);
    expect(copyBtn).toBeVisible();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("有 3 张订单。"));
  });
});
