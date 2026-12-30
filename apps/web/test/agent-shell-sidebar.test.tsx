import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentLayout from "../app/agent/layout";
import AgentPage from "../app/agent/page";
import { SessionContext } from "../lib/session-context";
import { TicketSummaryContext } from "../lib/ticket-summary-context";
import type { SessionProfile } from "../lib/session";

const nav = vi.hoisted(() => ({
  pathname: "/agent",
  push: vi.fn(),
  replace: vi.fn(),
}));
const stream = vi.hoisted(() => ({ fn: vi.fn() }));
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
  id: "u-1",
  username: "tester",
  display_name: "测试员",
  role_keys: ["qita"],
  surface_roles: ["qita"],
  surface_scope: "general",
  surface_sections: ["dashboard", "business-query", "account"],
  module_keys: [],
};

const ticketSummaryValue = {
  summary: {
    action_required: 2,
    worker: { online: true, last_seen_at: null, current_ticket_no: null, queue_length: 0 },
    enabled: true,
    can_create: true,
  },
  loaded: true,
  error: "",
  refresh: async () => undefined,
};

function makeSession(index: number, overrides: Record<string, unknown> = {}) {
  const id = `s-${index}`;
  const now = new Date().toISOString();
  return {
    session_id: id,
    title: null,
    display_title: `对话标题 ${index}`,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function makeRun(runId: string, question: string, answer = "这是回答。") {
  return {
    run_id: runId,
    state: "completed",
    question,
    answer,
    sources: [],
    latest_seq: 3,
    error_code: null,
    access_level: "operational",
    created_at: new Date().toISOString(),
  };
}

function renderWithLayout(children: React.ReactNode = <AgentPage />) {
  return render(
    <SessionContext.Provider value={profile}>
      <TicketSummaryContext.Provider value={ticketSummaryValue}>
        <AgentLayout>{children}</AgentLayout>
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
  stream.fn.mockReset().mockResolvedValue(undefined);
  cache.data.clear();
  window.history.replaceState({}, "", "/agent");
});

afterEach(() => {
  server.resetHandlers();
});

describe("U1 · 左侧对话列与会话参数", () => {
  it("用例 5：20 个会话时只有 1 次列表请求，快照请求只针对当前会话", async () => {
    const sessions = Array.from({ length: 20 }, (_, i) => makeSession(i + 1));
    let listCalls = 0;
    const snapshotCalls: string[] = [];

    server.use(
      http.get("/api/v1/business-query/sessions", () => {
        listCalls += 1;
        return HttpResponse.json({ data: { sessions }, meta: {} });
      }),
      http.get("/api/v1/business-query/sessions/:id", ({ params }) => {
        const id = String(params.id);
        snapshotCalls.push(id);
        return HttpResponse.json({ data: { session_id: id, runs: [makeRun("r-1", `问题 ${id}`)] }, meta: {} });
      }),
    );

    renderWithLayout();

    await screen.findByTestId("page-agent");
    expect(await screen.findAllByTestId("agent-sidebar-row")).toHaveLength(20);
    expect(listCalls).toBe(1);
    expect(snapshotCalls).toEqual(["s-1"]);
    expect(screen.getByTestId("agent-sidebar-tickets-pending")).toHaveTextContent("2 待处理");
    expect(screen.queryByTestId("agent-sidebar-truncated")).toBeNull();
  });

  it("超过 20 个会话时只显示 20 条并在底部显示截断提示；空标题显示占位文字；搜索只前端筛选", async () => {
    const today = new Date().toISOString();
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    const earlier = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const sessions = [
      makeSession(1, { display_title: "销售订单排期", updated_at: today }),
      makeSession(2, { display_title: null, updated_at: yesterday }),
      ...Array.from({ length: 19 }, (_, i) => makeSession(i + 3, { display_title: `旧记录 ${i + 3}`, updated_at: earlier })),
    ];
    let listCalls = 0;

    server.use(
      http.get("/api/v1/business-query/sessions", () => {
        listCalls += 1;
        return HttpResponse.json({ data: { sessions }, meta: {} });
      }),
      http.get("/api/v1/business-query/sessions/:id", ({ params }) => (
        HttpResponse.json({ data: { session_id: String(params.id), runs: [makeRun("r-1", "首问")] }, meta: {} })
      )),
    );

    renderWithLayout();

    await screen.findByTestId("agent-sidebar-truncated");
    expect(screen.getAllByTestId("agent-sidebar-row")).toHaveLength(20);
    expect(screen.getByTestId("agent-sidebar-group-today")).toHaveTextContent("今天");
    expect(screen.getByTestId("agent-sidebar-group-yesterday")).toHaveTextContent("昨天");
    expect(screen.getByTestId("agent-sidebar-group-yesterday")).toHaveTextContent("空会话");
    expect(screen.getByTestId("agent-sidebar-group-earlier")).toHaveTextContent("更早");

    await userEvent.type(screen.getByTestId("agent-sidebar-search"), "销售订单");
    expect(screen.getAllByTestId("agent-sidebar-row")).toHaveLength(1);
    expect(screen.getByTestId("agent-sidebar-item")).toHaveTextContent("销售订单排期");
    expect(listCalls).toBe(1);
  });

  it("用例 6：在工单页点一个对话跳到 /agent?session=<id>；进入 /agent 打开该会话并清掉地址参数", async () => {
    const sessions = [makeSession(1, { display_title: "最近对话" }), makeSession(2, { display_title: "目标对话" })];
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-2", () => (
        HttpResponse.json({ data: { session_id: "s-2", runs: [makeRun("r-2", "目标问题", "目标回答内容")] }, meta: {} })
      )),
    );

    nav.pathname = "/agent/tickets";
    const view = renderWithLayout(<div data-testid="tickets-stub">工单页</div>);

    const items = await screen.findAllByTestId("agent-sidebar-item");
    await userEvent.click(items[1]);
    expect(nav.push).toHaveBeenCalledWith("/agent?session=s-2");

    view.unmount();
    nav.pathname = "/agent";
    window.history.replaceState({}, "", "/agent?session=s-2");
    renderWithLayout(<AgentPage />);

    expect(await screen.findByText("目标回答内容")).toBeVisible();
    expect(window.location.search).toBe("");
  });

  it("用例 7：会话参数不属于本人时显示中文错误且不显示任何内容", async () => {
    const sessions = [makeSession(1, { display_title: "自己的对话" })];
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions }, meta: {} })),
      http.get("/api/v1/business-query/sessions/foreign-id", () => (
        HttpResponse.json({ error: { code: "AGENT_SESSION_NOT_FOUND", message: "会话不存在", details: [] } }, { status: 404 })
      )),
    );

    window.history.replaceState({}, "", "/agent?session=foreign-id");
    renderWithLayout();

    expect(await screen.findByText("会话不存在")).toBeVisible();
    expect(screen.queryByTestId("page-agent")).toBeNull();
    expect(screen.queryByTestId("business-query-answer")).toBeNull();
    expect(window.location.search).toBe("");
  });

  it("用例 8：回答进行中点其他对话不切换，并显示说明", async () => {
    const sessions = [makeSession(1, { display_title: "当前对话" }), makeSession(2, { display_title: "另一个对话" })];
    const snapshotCalls: string[] = [];
    let emitStream: ((event: { seq: number; type: string; data: Record<string, unknown> }) => void) | null = null;
    stream.fn.mockImplementation(async (options: { onEvent: typeof emitStream }) => {
      emitStream = options.onEvent;
    });

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions }, meta: {} })),
      http.get("/api/v1/business-query/sessions/:id", ({ params }) => {
        const id = String(params.id);
        snapshotCalls.push(id);
        return HttpResponse.json({ data: { session_id: id, runs: [makeRun("r-1", "旧问题", "旧回答")] }, meta: {} });
      }),
      http.post("/api/v1/business-query/sessions/s-1/runs", () => (
        HttpResponse.json({ data: { run_id: "r-live", state: "planning" }, meta: {} }, { status: 202 })
      )),
    );

    renderWithLayout();
    await screen.findByTestId("page-agent");
    await userEvent.type(screen.getByLabelText("业务问题"), "正在进行的问题{Enter}");
    await waitFor(() => expect(emitStream).not.toBeNull());

    await userEvent.click(screen.getAllByTestId("agent-sidebar-item")[1]);
    expect(await screen.findByTestId("agent-sidebar-busy-hint")).toHaveTextContent("当前查询进行中");
    expect(snapshotCalls).toEqual(["s-1"]);
    expect(screen.getByTestId("agent-sidebar-new")).toBeDisabled();

    act(() => {
      emitStream?.({ seq: 2, type: "completed", data: { state: "completed" } });
    });
  });

  it("用例 9：删除当前会话确认后移除并进入新对话", async () => {
    const sessions = [makeSession(1, { display_title: "要删的对话" }), makeSession(2, { display_title: "保留的对话" })];
    let deleteCalled = false;

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-1", () => (
        HttpResponse.json({ data: { session_id: "s-1", runs: [makeRun("r-1", "旧问题", "旧回答")] }, meta: {} })
      )),
      http.delete("/api/v1/business-query/sessions/s-1", () => {
        deleteCalled = true;
        return HttpResponse.json({ data: { session_id: "s-1" }, meta: {} });
      }),
    );

    renderWithLayout();
    await screen.findByTestId("business-query-answer");

    const rows = await screen.findAllByTestId("agent-sidebar-row");
    await userEvent.click(within(rows[0]).getByTestId("agent-sidebar-more"));
    await userEvent.click(within(screen.getByTestId("agent-sidebar-menu")).getByRole("menuitem", { name: "删除" }));
    const dialog = screen.getByRole("alertdialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "确认删除" }));

    await waitFor(() => expect(deleteCalled).toBe(true));
    await waitFor(() => expect(screen.getAllByTestId("agent-sidebar-row")).toHaveLength(1));
    expect(screen.getByTestId("agent-sidebar-item")).toHaveTextContent("保留的对话");
    expect(await screen.findByTestId("agent-welcome")).toBeVisible();
  });

  it("新会话发出首条问题后立即出现在对话列；行菜单改名立即反映", async () => {
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { session_id: "s-new" }, meta: {} }, { status: 201 })),
      http.post("/api/v1/business-query/sessions/s-new/runs", () => HttpResponse.json({ data: { run_id: "r-new", state: "planning" }, meta: {} }, { status: 202 })),
      http.patch("/api/v1/business-query/sessions/s-new", async ({ request }) => {
        const body = await request.json() as { title: string };
        return HttpResponse.json({ data: { session_id: "s-new", title: body.title }, meta: {} });
      }),
    );

    renderWithLayout();
    await screen.findByTestId("agent-welcome");
    await userEvent.type(screen.getByLabelText("业务问题"), "本周交货订单{Enter}");

    expect(await screen.findByTestId("agent-sidebar-item")).toHaveTextContent("本周交货订单");

    await userEvent.click(screen.getByTestId("agent-sidebar-more"));
    await userEvent.click(within(screen.getByTestId("agent-sidebar-menu")).getByRole("menuitem", { name: "改名" }));
    const renameInput = screen.getByLabelText("会话名称");
    await userEvent.clear(renameInput);
    await userEvent.type(renameInput, "交货跟进{Enter}");

    await waitFor(() => expect(screen.getByTestId("agent-sidebar-item")).toHaveTextContent("交货跟进"));
  });
});
