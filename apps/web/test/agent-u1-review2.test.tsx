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

const profileA: SessionProfile = {
  id: "u-a",
  username: "usera",
  display_name: "用户A",
  role_keys: ["qita"],
  surface_roles: ["qita"],
  surface_scope: "general",
  surface_sections: ["dashboard", "business-query", "account"],
  module_keys: [],
};

const profileB: SessionProfile = {
  id: "u-b",
  username: "userb",
  display_name: "用户B",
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

function makeSession(id: string, displayTitle: string | null, updatedAt = new Date().toISOString()) {
  return {
    session_id: id,
    title: null,
    display_title: displayTitle,
    created_at: updatedAt,
    updated_at: updatedAt,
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function wrapWithLayout(profile: SessionProfile, showAgent: boolean) {
  return (
    <SessionContext.Provider value={profile}>
      <TicketSummaryContext.Provider value={ticketSummaryValue}>
        <AgentLayout>{showAgent ? <AgentPage /> : <div data-testid="tickets-stub">工单页</div>}</AgentLayout>
      </TicketSummaryContext.Provider>
    </SessionContext.Provider>
  );
}

function wrapSales(profile: SessionProfile) {
  return (
    <SessionContext.Provider value={profile}>
      <TicketSummaryContext.Provider value={ticketSummaryValue}>
        <div data-testid="sales-stub">销售页</div>
      </TicketSummaryContext.Provider>
    </SessionContext.Provider>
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
  window.sessionStorage.clear();
  window.history.replaceState({}, "", "/agent");
});

afterEach(() => {
  server.resetHandlers();
});

describe("U1 复审2 · 1. 新会话建会话在途离开页面", () => {
  it("去工单页时仍继续发出首问且只发 1 次", async () => {
    const createDeferred = deferred<Response>();
    let runPostCount = 0;

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => createDeferred.promise),
      http.post("/api/v1/business-query/sessions/s-new-1/runs", () => {
        runPostCount += 1;
        return HttpResponse.json({ data: { run_id: "r-1", state: "planning" }, meta: {} }, { status: 202 });
      }),
    );

    const view = render(wrapWithLayout(profileA, true));
    await screen.findByTestId("agent-welcome");
    await userEvent.type(screen.getByLabelText("业务问题"), "新会话首问{Enter}");

    nav.pathname = "/agent/tickets";
    view.rerender(wrapWithLayout(profileA, false));
    expect(screen.getByTestId("tickets-stub")).toBeVisible();

    await act(async () => {
      createDeferred.resolve(HttpResponse.json({ data: { session_id: "s-new-1" }, meta: {} }, { status: 201 }));
    });

    await waitFor(() => expect(runPostCount).toBe(1));
  });

  it("去 /sales 其他页面时仍继续发出首问且只发 1 次", async () => {
    const createDeferred = deferred<Response>();
    let runPostCount = 0;

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => createDeferred.promise),
      http.post("/api/v1/business-query/sessions/s-sales/runs", () => {
        runPostCount += 1;
        return HttpResponse.json({ data: { run_id: "r-sales", state: "planning" }, meta: {} }, { status: 202 });
      }),
    );

    const view = render(wrapWithLayout(profileA, true));
    await screen.findByTestId("agent-welcome");
    await userEvent.type(screen.getByLabelText("业务问题"), "去销售页前首问{Enter}");

    nav.pathname = "/sales";
    view.rerender(wrapSales(profileA));
    expect(screen.getByTestId("sales-stub")).toBeVisible();

    await act(async () => {
      createDeferred.resolve(HttpResponse.json({ data: { session_id: "s-sales" }, meta: {} }, { status: 201 }));
    });

    await waitFor(() => expect(runPostCount).toBe(1));
  });

  it("建会话在途时换了用户则不再发出首问", async () => {
    const createDeferred = deferred<Response>();
    let runPostCount = 0;

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => createDeferred.promise),
      http.post("/api/v1/business-query/sessions/s-switch/runs", () => {
        runPostCount += 1;
        return HttpResponse.json({ data: { run_id: "r-switch", state: "planning" }, meta: {} }, { status: 202 });
      }),
    );

    const view = render(wrapWithLayout(profileA, true));
    await screen.findByTestId("agent-welcome");
    await userEvent.type(screen.getByLabelText("业务问题"), "切用户前首问{Enter}");

    view.rerender(wrapWithLayout(profileB, true));
    await screen.findByTestId("agent-welcome");

    await act(async () => {
      createDeferred.resolve(HttpResponse.json({ data: { session_id: "s-switch" }, meta: {} }, { status: 201 }));
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(runPostCount).toBe(0);
  });
});

describe("U1 复审2 · 2. 提问在途去工单页与返回", () => {
  it("新会话提问成功：侧栏立即可见，返回 /agent 打开该会话并显示回答", async () => {
    const runDeferred = deferred<Response>();

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { session_id: "s-in-flight" }, meta: {} }, { status: 201 })),
      http.post("/api/v1/business-query/sessions/s-in-flight/runs", () => runDeferred.promise),
      http.get("/api/v1/business-query/sessions/s-in-flight", () => HttpResponse.json({
        data: { session_id: "s-in-flight", runs: [makeRun("r-in-flight", "在途新问题", "在途回答内容")] },
        meta: {},
      })),
    );

    const view = render(wrapWithLayout(profileA, true));
    await screen.findByTestId("agent-welcome");
    await userEvent.type(screen.getByLabelText("业务问题"), "在途新问题{Enter}");

    nav.pathname = "/agent/tickets";
    view.rerender(wrapWithLayout(profileA, false));

    await act(async () => {
      runDeferred.resolve(HttpResponse.json({ data: { run_id: "r-in-flight", state: "planning" }, meta: {} }, { status: 202 }));
    });

    const item = await screen.findByTestId("agent-sidebar-item");
    expect(item).toHaveTextContent("在途新问题");

    nav.pathname = "/agent";
    view.rerender(wrapWithLayout(profileA, true));
    expect(await screen.findByText("在途回答内容")).toBeVisible();
    expect(screen.queryByTestId("agent-welcome")).toBeNull();
  });

  it("新会话提问离开期间失败：文字作为草稿保留，返回后在输入框且不自动重发", async () => {
    const runDeferred = deferred<Response>();
    let runPostCount = 0;

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { session_id: "s-fail-new" }, meta: {} }, { status: 201 })),
      http.get("/api/v1/business-query/sessions/s-fail-new", () => HttpResponse.json({ data: { session_id: "s-fail-new", runs: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions/s-fail-new/runs", () => {
        runPostCount += 1;
        return runDeferred.promise;
      }),
    );

    const view = render(wrapWithLayout(profileA, true));
    await screen.findByTestId("agent-welcome");
    await userEvent.type(screen.getByLabelText("业务问题"), "失败的草稿问题{Enter}");
    expect(runPostCount).toBe(1);

    nav.pathname = "/agent/tickets";
    view.rerender(wrapWithLayout(profileA, false));

    await act(async () => {
      runDeferred.resolve(HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "发送失败", details: [] } }, { status: 500 }));
    });

    nav.pathname = "/agent";
    view.rerender(wrapWithLayout(profileA, true));
    await waitFor(() => expect(screen.getByLabelText("业务问题")).toHaveValue("失败的草稿问题"));
    expect(runPostCount).toBe(1);
  });

  it("已有会话继续提问成功：返回 /agent 打开该会话并显示回答", async () => {
    const runDeferred = deferred<Response>();
    const earlier = new Date(Date.now() - 86_400_000 * 2).toISOString();
    const today = new Date().toISOString();

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({
        data: { sessions: [makeSession("s-top", "顶部对话", today), makeSession("s-2", "旧对话", earlier)] },
        meta: {},
      })),
      http.get("/api/v1/business-query/sessions/s-top", () => HttpResponse.json({
        data: { session_id: "s-top", runs: [makeRun("r-top", "顶部问题", "顶部回答")] },
        meta: {},
      })),
      http.get("/api/v1/business-query/sessions/s-2", () => HttpResponse.json({
        data: { session_id: "s-2", runs: [makeRun("r-2a", "旧问题", "旧会话续问回答")] },
        meta: {},
      })),
      http.post("/api/v1/business-query/sessions/s-2/runs", () => runDeferred.promise),
    );

    const view = render(wrapWithLayout(profileA, true));
    await screen.findByText("顶部回答");
    await userEvent.click(screen.getAllByTestId("agent-sidebar-item")[1]);
    await screen.findByText("旧会话续问回答");
    await userEvent.type(screen.getByLabelText("业务问题"), "继续提问{Enter}");

    nav.pathname = "/agent/tickets";
    view.rerender(wrapWithLayout(profileA, false));

    await act(async () => {
      runDeferred.resolve(HttpResponse.json({ data: { run_id: "r-2b", state: "planning" }, meta: {} }, { status: 202 }));
    });

    nav.pathname = "/agent";
    view.rerender(wrapWithLayout(profileA, true));
    expect(await screen.findByText("旧会话续问回答")).toBeVisible();
  });

  it("已有会话继续提问离开期间失败：文字作为草稿保留且不自动重发", async () => {
    const runDeferred = deferred<Response>();
    let runPostCount = 0;

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [makeSession("s-exist", "已有对话")] }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-exist", () => HttpResponse.json({
        data: { session_id: "s-exist", runs: [makeRun("r-exist", "首问", "首答")] },
        meta: {},
      })),
      http.post("/api/v1/business-query/sessions/s-exist/runs", () => {
        runPostCount += 1;
        return runDeferred.promise;
      }),
    );

    const view = render(wrapWithLayout(profileA, true));
    await screen.findByText("首答");
    await userEvent.type(screen.getByLabelText("业务问题"), "续问失败草稿{Enter}");
    expect(runPostCount).toBe(1);

    nav.pathname = "/agent/tickets";
    view.rerender(wrapWithLayout(profileA, false));

    await act(async () => {
      runDeferred.resolve(HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "失败", details: [] } }, { status: 500 }));
    });

    nav.pathname = "/agent";
    view.rerender(wrapWithLayout(profileA, true));
    await waitFor(() => expect(screen.getByLabelText("业务问题")).toHaveValue("续问失败草稿"));
    expect(runPostCount).toBe(1);
  });
});

describe("U1 复审2 · 5. role=menu 直接子元素合规", () => {
  it("正常态与忙时态 role=menu 直接子元素仅限 menuitem/group/separator，标题与说明通过 aria 关联", async () => {
    let emitStream: ((event: { seq: number; type: string; data: Record<string, unknown> }) => void) | null = null;
    stream.fn.mockImplementation(async (options: { onEvent: typeof emitStream }) => {
      emitStream = options.onEvent;
    });

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [makeSession("s-1", "对话一")] }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-1", () => HttpResponse.json({ data: { session_id: "s-1", runs: [makeRun("r-1", "q", "a")] }, meta: {} })),
      http.post("/api/v1/business-query/sessions/s-1/runs", () => HttpResponse.json({ data: { run_id: "r-live", state: "planning" }, meta: {} }, { status: 202 })),
    );

    render(wrapWithLayout(profileA, true));
    await screen.findByText("a");

    await userEvent.click(screen.getByTestId("agent-sidebar-more"));
    const menu = await screen.findByRole("menu");
    const nonMenuChildren = Array.from(menu.children)
      .filter((el) => !["menuitem", "group", "separator"].includes(el.getAttribute("role") ?? ""))
      .map((el) => el.tagName);
    expect(nonMenuChildren).toEqual([]);
    const labelledBy = menu.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)).toBeTruthy();
    expect(menu.contains(document.getElementById(labelledBy!))).toBe(false);
    await userEvent.keyboard("{Escape}");

    await userEvent.type(screen.getByLabelText("业务问题"), "忙时检查{Enter}");
    await waitFor(() => expect(emitStream).not.toBeNull());

    await userEvent.click(screen.getByTestId("agent-sidebar-more"));
    const busyMenu = await screen.findByRole("menu");
    const busyNonMenuChildren = Array.from(busyMenu.children)
      .filter((el) => !["menuitem", "group", "separator"].includes(el.getAttribute("role") ?? ""))
      .map((el) => el.tagName);
    expect(busyNonMenuChildren).toEqual([]);
    const describedBy = busyMenu.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const descEl = document.getElementById(describedBy!);
    expect(descEl).toBeTruthy();
    expect(busyMenu.contains(descEl)).toBe(false);

    act(() => emitStream?.({ seq: 2, type: "completed", data: { state: "completed" } }));
  });
});
