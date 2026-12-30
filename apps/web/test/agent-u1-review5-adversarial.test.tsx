import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentLayout from "../app/agent/layout";
import AgentPage from "../app/agent/page";
import { AppShell } from "../components/layout/app-shell";
import { getUserGeneration, SessionContext, syncActiveUser } from "../lib/session-context";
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
  surface_sections: ["dashboard", "business-query", "sales", "account"],
  module_keys: [],
};

const profileB: SessionProfile = {
  id: "u-b",
  username: "userb",
  display_name: "用户B",
  role_keys: ["qita"],
  surface_roles: ["qita"],
  surface_scope: "general",
  surface_sections: ["dashboard", "business-query", "sales", "account"],
  module_keys: [],
};

const ticketSummaryValue = {
  summary: {
    action_required: 0,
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

function wrapWithLayout(profile: SessionProfile, showAgent = true) {
  return (
    <SessionContext.Provider value={profile}>
      <TicketSummaryContext.Provider value={ticketSummaryValue}>
        <AgentLayout>{showAgent ? <AgentPage /> : <div data-testid="tickets-stub">工单页</div>}</AgentLayout>
      </TicketSummaryContext.Provider>
    </SessionContext.Provider>
  );
}

function renderWithAppShell(route: "agent" | "tickets" | "sales") {
  const child =
    route === "agent"
      ? <AgentLayout><AgentPage /></AgentLayout>
      : route === "tickets"
        ? <AgentLayout><div data-testid="tickets-stub">工单页</div></AgentLayout>
        : <div data-testid="sales-stub">销售页</div>;
  return <AppShell>{child}</AppShell>;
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
  syncActiveUser("u-a");
});

afterEach(() => {
  server.resetHandlers();
});

describe("U1 复审5 · 发送失败+新字：重试再失败/成功、关闭、新会话重试", () => {
  it("重试再失败后仍保留新字与旧问题，第三次重试成功", async () => {
    const runDeferred = deferred<Response>();
    const posted: string[] = [];
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [makeSession("s-1", "会话一")] }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-1", () => HttpResponse.json({ data: { session_id: "s-1", runs: [makeRun("r-1", "历史问", "历史答")] }, meta: {} })),
      http.post("/api/v1/business-query/sessions/s-1/runs", async ({ request }) => {
        const body = (await request.json()) as { question: string };
        posted.push(body.question);
        if (posted.length === 1) return runDeferred.promise;
        if (posted.length === 2) {
          return HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "第二次失败", details: [] } }, { status: 500 });
        }
        return HttpResponse.json({ data: { run_id: "r-ok", state: "planning" }, meta: {} }, { status: 202 });
      }),
    );

    render(wrapWithLayout(profileA));
    await screen.findByText("历史答");
    const box = screen.getByLabelText("业务问题");
    await userEvent.type(box, "旧问题{Enter}");
    await userEvent.type(box, "新打的字");

    await act(async () => {
      runDeferred.resolve(HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "第一次失败", details: [] } }, { status: 500 }));
    });
    await screen.findByText("第一次失败");
    expect(box).toHaveValue("新打的字");

    await userEvent.click(screen.getByTestId("agent-notice-retry"));
    await screen.findByText("第二次失败");
    expect(box).toHaveValue("新打的字");

    await userEvent.click(screen.getByTestId("agent-notice-retry"));
    await waitFor(() => expect(posted).toEqual(["旧问题", "旧问题", "旧问题"]));
    expect(box).toHaveValue("新打的字");
    expect(cache.data.get("drafts:u-a:s-1")).toBe("新打的字");
  });

  it("点关闭提示条后新字仍在，输入框与草稿都不丢失", async () => {
    const runDeferred = deferred<Response>();
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [makeSession("s-1", "会话一")] }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-1", () => HttpResponse.json({ data: { session_id: "s-1", runs: [makeRun("r-1", "历史问", "历史答")] }, meta: {} })),
      http.post("/api/v1/business-query/sessions/s-1/runs", () => runDeferred.promise),
    );

    render(wrapWithLayout(profileA));
    await screen.findByText("历史答");
    const box = screen.getByLabelText("业务问题");
    await userEvent.type(box, "旧问题{Enter}");
    await userEvent.type(box, "新打的字");

    await act(async () => {
      runDeferred.resolve(HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "发送失败", details: [] } }, { status: 500 }));
    });
    await screen.findByTestId("agent-notice");
    await userEvent.click(screen.getByTestId("agent-notice-dismiss"));
    expect(screen.queryByTestId("agent-notice")).not.toBeInTheDocument();
    expect(box).toHaveValue("新打的字");
    expect(cache.data.get("drafts:u-a:s-1")).toBe("新打的字");
  });

  it("新会话建好后提问途中打新字并失败，点重试发到同一会话且不建第二个会话", async () => {
    const runDeferred = deferred<Response>();
    let sessionCreateCount = 0;
    const runUrls: string[] = [];
    const posted: string[] = [];
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => {
        sessionCreateCount += 1;
        return HttpResponse.json({ data: { session_id: `s-new-${sessionCreateCount}` }, meta: {} }, { status: 201 });
      }),
      http.get("/api/v1/business-query/sessions/s-new-1", () => HttpResponse.json({ data: { session_id: "s-new-1", runs: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions/:sid/runs", async ({ params, request }) => {
        const body = (await request.json()) as { question: string };
        runUrls.push(String(params.sid));
        posted.push(body.question);
        if (posted.length === 1) return runDeferred.promise;
        return HttpResponse.json({ data: { run_id: "r-new-retry", state: "planning" }, meta: {} }, { status: 202 });
      }),
    );

    render(wrapWithLayout(profileA));
    await screen.findByTestId("agent-welcome");
    const box = screen.getByLabelText("业务问题");
    await userEvent.type(box, "首问旧问题{Enter}");
    await waitFor(() => expect(sessionCreateCount).toBe(1));
    await userEvent.type(box, "首问新字");

    await act(async () => {
      runDeferred.resolve(HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "首问失败", details: [] } }, { status: 500 }));
    });
    await screen.findByText("首问失败");
    expect(box).toHaveValue("首问新字");
    expect(cache.data.get("drafts:u-a:new")).toBeUndefined();
    expect(cache.data.get("drafts:u-a:s-new-1")).toBe("首问新字");

    await userEvent.click(screen.getByTestId("agent-notice-retry"));
    await waitFor(() => expect(posted).toEqual(["首问旧问题", "首问旧问题"]));
    expect(sessionCreateCount).toBe(1);
    expect(runUrls).toEqual(["s-new-1", "s-new-1"]);
    expect(box).toHaveValue("首问新字");
  });
});

describe("U1 复审5 · 新会话建好失败后的左侧列表与切会话草稿", () => {
  it("新会话建好提问失败后左侧显示空会话，切去其他会话再切回草稿仍在", async () => {
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [makeSession("s-other", "其他会话")] }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-other", () => HttpResponse.json({ data: { session_id: "s-other", runs: [makeRun("r-other", "他问", "他答")] }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-new-fail", () => HttpResponse.json({ data: { session_id: "s-new-fail", runs: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { session_id: "s-new-fail" }, meta: {} }, { status: 201 })),
      http.post("/api/v1/business-query/sessions/s-new-fail/runs", () =>
        HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "失败", details: [] } }, { status: 500 }),
      ),
    );

    render(wrapWithLayout(profileA));
    await screen.findByText("他答");
    await userEvent.click(screen.getByTestId("agent-sidebar-new"));
    await screen.findByTestId("agent-welcome");
    await userEvent.type(screen.getByLabelText("业务问题"), "失败后保留的草稿{Enter}");
    await screen.findByTestId("agent-notice");

    const items = screen.getAllByTestId("agent-sidebar-item");
    expect(items[0]).toHaveTextContent("空会话");

    await userEvent.click(items[1]);
    await screen.findByText("他答");

    await userEvent.click(screen.getAllByTestId("agent-sidebar-item")[0]);
    await waitFor(() => expect(screen.getByLabelText("业务问题")).toHaveValue("失败后保留的草稿"));
  });
});

describe("U1 复审5 · 退出登录失败不误重置用户代际", () => {
  it("退出登录返回 500 留在页面时不误调用 syncActiveUser(null)", async () => {
    server.use(
      http.get("/api/v1/auth/me", () => HttpResponse.json({ data: profileA, meta: {} })),
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json({ data: ticketSummaryValue.summary, meta: {} })),
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/auth/logout", () =>
        HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "退出异常", details: [] } }, { status: 500 }),
      ),
    );

    const genBefore = getUserGeneration();
    render(renderWithAppShell("agent"));
    await screen.findByTestId("agent-welcome");
    await userEvent.click(screen.getByRole("button", { name: /退出登录/ }));
    await screen.findByText("退出失败，请重试");
    expect(getUserGeneration()).toBe(genBefore);
  });

  it("AppShell 路由切换时晚到的旧 /auth/me 响应被丢弃", async () => {
    const authA = deferred<Response>();
    const authB = deferred<Response>();
    let callCount = 0;

    server.use(
      http.get("/api/v1/auth/me", () => {
        callCount += 1;
        return callCount === 1 ? authA.promise : authB.promise;
      }),
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json({ data: ticketSummaryValue.summary, meta: {} })),
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
    );

    const genBefore = getUserGeneration();
    nav.pathname = "/sales";
    const view = render(renderWithAppShell("sales"));

    nav.pathname = "/agent";
    view.rerender(renderWithAppShell("agent"));

    await act(async () => {
      authB.resolve(HttpResponse.json({ data: profileB, meta: {} }));
    });
    await screen.findByTestId("agent-welcome");
    const genAfterB = getUserGeneration();
    expect(genAfterB).toBe(genBefore + 1);

    await act(async () => {
      authA.resolve(HttpResponse.json({ data: profileA, meta: {} }));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(getUserGeneration()).toBe(genAfterB);
  });

  it("AppShell /auth/me 返回 401 时把当前用户置空", async () => {
    server.use(
      http.get("/api/v1/auth/me", () =>
        HttpResponse.json({ error: { code: "UNAUTHORIZED", message: "未登录", details: [] } }, { status: 401 }),
      ),
    );

    const genBefore = getUserGeneration();
    render(renderWithAppShell("agent"));
    await waitFor(() => expect(getUserGeneration()).toBe(genBefore + 1));
  });
});

describe("U1 复审5 · 离开 /agent 到工单页后首问成功刷新左侧标题", () => {
  it("首问在途切到 /agent/tickets 后成功返回，左侧显示提问标题", async () => {
    const runDeferred = deferred<Response>();
    let sessions: ReturnType<typeof makeSession>[] = [];

    server.use(
      http.get("/api/v1/auth/me", () => HttpResponse.json({ data: profileA, meta: {} })),
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json({ data: ticketSummaryValue.summary, meta: {} })),
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => {
        sessions = [makeSession("s-ticket-new", null)];
        return HttpResponse.json({ data: { session_id: "s-ticket-new" }, meta: {} }, { status: 201 });
      }),
      http.post("/api/v1/business-query/sessions/s-ticket-new/runs", () => runDeferred.promise),
    );

    const view = render(renderWithAppShell("agent"));
    await screen.findByTestId("agent-welcome");
    await userEvent.type(screen.getByLabelText("业务问题"), "工单页标题测试{Enter}");

    await waitFor(() => expect(sessions).toHaveLength(1));
    nav.pathname = "/agent/tickets";
    view.rerender(renderWithAppShell("tickets"));
    await screen.findByTestId("tickets-stub");
    expect((await screen.findAllByTestId("agent-sidebar-item"))[0]).toHaveTextContent("空会话");

    await act(async () => {
      sessions = [makeSession("s-ticket-new", "工单页标题测试")];
      runDeferred.resolve(HttpResponse.json({ data: { run_id: "r-ticket", state: "planning" }, meta: {} }, { status: 202 }));
    });

    await waitFor(() => {
      expect(screen.getAllByTestId("agent-sidebar-item")[0]).toHaveTextContent("工单页标题测试");
    });
  });

  it("在途 reload 晚于更新到达时，不得用旧标题覆盖新标题", async () => {
    const runDeferred = deferred<Response>();
    const staleListDeferred = deferred<Response>();
    let sessions: ReturnType<typeof makeSession>[] = [];
    let listCalls = 0;

    server.use(
      http.get("/api/v1/auth/me", () => HttpResponse.json({ data: profileA, meta: {} })),
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json({ data: ticketSummaryValue.summary, meta: {} })),
      http.get("/api/v1/business-query/sessions", () => {
        listCalls += 1;
        if (listCalls === 2) return staleListDeferred.promise;
        return HttpResponse.json({ data: { sessions }, meta: {} });
      }),
      http.post("/api/v1/business-query/sessions", () => {
        sessions = [makeSession("s-stale-list", null)];
        return HttpResponse.json({ data: { session_id: "s-stale-list" }, meta: {} }, { status: 201 });
      }),
      http.post("/api/v1/business-query/sessions/s-stale-list/runs", () => runDeferred.promise),
    );

    const view = render(renderWithAppShell("agent"));
    await screen.findByTestId("agent-welcome");
    await userEvent.type(screen.getByLabelText("业务问题"), "最新标题{Enter}");
    await waitFor(() => expect(sessions).toHaveLength(1));

    nav.pathname = "/agent/tickets";
    view.rerender(renderWithAppShell("tickets"));
    await screen.findByTestId("tickets-stub");
    await waitFor(() => expect(listCalls).toBe(2));

    await act(async () => {
      runDeferred.resolve(HttpResponse.json({ data: { run_id: "r-stale", state: "planning" }, meta: {} }, { status: 202 }));
    });
    await act(async () => {
      staleListDeferred.resolve(HttpResponse.json({ data: { sessions: [makeSession("s-stale-list", null)] }, meta: {} }));
    });
    await waitFor(() => {
      expect(screen.getAllByTestId("agent-sidebar-item")[0]).toHaveTextContent("最新标题");
    });
  });
});
