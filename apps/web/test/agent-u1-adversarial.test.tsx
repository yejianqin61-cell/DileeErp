import { StrictMode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentLayout from "../app/agent/layout";
import AgentPage from "../app/agent/page";
import { AppShell } from "../components/layout/app-shell";
import { SessionContext } from "../lib/session-context";
import { TicketSummaryContext } from "../lib/ticket-summary-context";
import type { SessionProfile } from "../lib/session";

const nav = vi.hoisted(() => ({
  pathname: "/agent",
  push: vi.fn(),
  replace: vi.fn(),
}));
const stream = vi.hoisted(() => ({ fn: vi.fn() }));
const cache = vi.hoisted(() => ({ data: new Map<string, unknown>(), readDelay: 0 }));

vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: nav.push, replace: nav.replace, back: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("../lib/business-query-stream", () => ({ followRunStream: stream.fn }));
vi.mock("../lib/agent-cache-idb", () => ({
  openAgentCacheStore: () => ({
    get: async (key: string) => {
      if (cache.readDelay > 0) await new Promise((r) => setTimeout(r, cache.readDelay));
      return cache.data.get(key);
    },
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

function wrapApp(profile: SessionProfile, showAgent = true) {
  return (
    <SessionContext.Provider value={profile}>
      <TicketSummaryContext.Provider value={ticketSummaryValue}>
        <AgentLayout>{showAgent ? <AgentPage /> : <div data-testid="tickets-stub">工单页</div>}</AgentLayout>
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
  cache.readDelay = 0;
  window.sessionStorage.clear();
  window.history.replaceState({}, "", "/agent");
});

afterEach(() => {
  server.resetHandlers();
});

describe("adversarial U1 probes", () => {
  it("P1: A->B->A with late rename/delete/list/stream from first A does not leak", async () => {
    const lateAList = deferred<Response>();
    const lateAPatch = deferred<Response>();
    let stage: "a1" | "b" | "a2" = "a1";
    let aListCalls = 0;
    let aStreamEmit: ((e: { seq: number; type: string; data: Record<string, unknown> }) => void) | null = null;
    stream.fn.mockImplementation(async (opts: { onEvent: typeof aStreamEmit; signal: AbortSignal }) => {
      if (stage === "a1") aStreamEmit = opts.onEvent;
    });

    server.use(
      http.get("/api/v1/business-query/sessions", () => {
        if (stage === "a1") {
          aListCalls += 1;
          if (aListCalls === 1) return HttpResponse.json({ data: { sessions: [makeSession("sa-1", "A对话")] }, meta: {} });
          return lateAList.promise;
        }
        if (stage === "b") return HttpResponse.json({ data: { sessions: [makeSession("sb-1", "B对话")] }, meta: {} });
        return HttpResponse.json({ data: { sessions: [makeSession("sa-2", "A二次对话")] }, meta: {} });
      }),
      http.get("/api/v1/business-query/sessions/sa-1", () => HttpResponse.json({
        data: { session_id: "sa-1", runs: [{ ...makeRun("ra-1", "A问题", "A旧回答"), state: "responding" }] },
        meta: {},
      })),
      http.get("/api/v1/business-query/sessions/sb-1", () => HttpResponse.json({
        data: { session_id: "sb-1", runs: [makeRun("rb-1", "B问题", "B回答")] },
        meta: {},
      })),
      http.get("/api/v1/business-query/sessions/sa-2", () => HttpResponse.json({
        data: { session_id: "sa-2", runs: [makeRun("ra-2", "A2问题", "A2回答")] },
        meta: {},
      })),
      http.patch("/api/v1/business-query/sessions/sa-1", () => lateAPatch.promise),
    );

    const view = render(wrapApp(profileA));
    expect(await screen.findByText("A旧回答")).toBeVisible();
    await waitFor(() => expect(aStreamEmit).not.toBeNull());

    await userEvent.click(screen.getByTestId("agent-sidebar-more"));
    const menu = await screen.findByTestId("agent-sidebar-menu");
    await userEvent.click(within(menu).getByRole("menuitem", { name: "改名" }));
    const renameInput = screen.getByLabelText("会话名称");
    await userEvent.clear(renameInput);
    await userEvent.type(renameInput, "A迟到改名{Enter}");

    stage = "b";
    view.rerender(wrapApp(profileB));
    expect(await screen.findByText("B回答")).toBeVisible();

    await act(async () => {
      lateAPatch.resolve(HttpResponse.json({ data: { session_id: "sa-1", title: "A迟到改名" }, meta: {} }));
      lateAList.resolve(HttpResponse.json({ data: { sessions: [makeSession("sa-ghost", "A鬼影")] }, meta: {} }));
      aStreamEmit?.({ seq: 99, type: "answer_delta", data: { delta: "A泄露流" } });
    });

    expect(screen.queryByText("A鬼影")).toBeNull();
    expect(screen.queryByText("A迟到改名")).toBeNull();
    expect(screen.queryByText(/A泄露流/)).toBeNull();

    stage = "a2";
    view.rerender(wrapApp(profileA));
    expect(await screen.findByText("A2回答")).toBeVisible();
    expect(screen.queryByText("B对话")).toBeNull();
    expect(screen.queryByText("A鬼影")).toBeNull();
  });

  it("P2: AppShell ticket badge ignores late summary from first A after A->B->A", async () => {
    const lateASummary = deferred<Response>();
    let current = "u-a";
    let summaryCall = 0;

    server.use(
      http.get("/api/v1/auth/me", () => {
        const p = current === "u-a" ? profileA : profileB;
        return HttpResponse.json({ data: { id: p.id, username: p.username, display_name: p.display_name, role_keys: p.role_keys, surface_roles: p.surface_roles, surface_scope: p.surface_scope, surface_sections: p.surface_sections, module_keys: p.module_keys }, meta: {} });
      }),
      http.get("/api/v1/business-query/tickets/summary", () => {
        summaryCall += 1;
        if (summaryCall === 1) return lateASummary.promise;
        if (summaryCall === 2) return HttpResponse.json({ data: { action_required: 3, enabled: true, can_create: true, worker: { online: true, last_seen_at: null, current_ticket_no: null, queue_length: 0 } }, meta: {} });
        return HttpResponse.json({ data: { action_required: 1, enabled: true, can_create: true, worker: { online: true, last_seen_at: null, current_ticket_no: null, queue_length: 0 } }, meta: {} });
      }),
    );

    nav.pathname = "/agent";
    const view = render(<AppShell><div>page</div></AppShell>);
    expect(await screen.findByTestId("app-icon-rail")).toBeVisible();

    current = "u-b";
    nav.pathname = "/agent/tickets";
    view.rerender(<AppShell><div>tickets</div></AppShell>);
    await waitFor(() => expect(screen.getByTestId("agent-tickets-badge")).toHaveTextContent("3"));

    current = "u-a";
    nav.pathname = "/agent";
    view.rerender(<AppShell><div>page2</div></AppShell>);
    await waitFor(() => expect(screen.getByTestId("agent-tickets-badge")).toHaveTextContent("1"));

    await act(async () => {
      lateASummary.resolve(HttpResponse.json({ data: { action_required: 9, enabled: true, can_create: true, worker: { online: true, last_seen_at: null, current_ticket_no: null, queue_length: 0 } }, meta: {} }));
    });
    expect(screen.getByTestId("agent-tickets-badge")).toHaveTextContent("1");
  });

  it("P5: network error + slow cache read still shows cached answer and offline notice", async () => {
    cache.readDelay = 40;
    cache.data.set("session:u-a", {
      v: 1,
      user_id: "u-a",
      access_level: "operational",
      session_id: "s-cached",
      saved_at: new Date().toISOString(),
      runs: [makeRun("r-cached", "缓存问题", "慢缓存回答")],
    });
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.error()),
    );

    render(wrapApp(profileA));
    expect(await screen.findByText("慢缓存回答")).toBeVisible();
    await waitFor(() => expect(screen.getByText(/无法连接业务查询服务，当前显示本地缓存/)).toBeVisible());
    expect(cache.data.has("session:u-a")).toBe(true);
  });

  it("P7: bottom-of-screen row menu anchor clamps cleanly even when busy hint is shown", async () => {
    const origHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.getAttribute("data-testid") === "agent-sidebar-more") {
        return { top: 560, bottom: 588, left: 200, right: 228, width: 28, height: 28, x: 200, y: 560, toJSON: () => ({}) } as DOMRect;
      }
      return origGetRect.call(this);
    };

    try {
      let emitStream: ((event: { seq: number; type: string; data: Record<string, unknown> }) => void) | null = null;
      stream.fn.mockImplementation(async (opts: { onEvent: typeof emitStream }) => { emitStream = opts.onEvent; });
      server.use(
        http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [makeSession("s-1", "底部对话")] }, meta: {} })),
        http.get("/api/v1/business-query/sessions/s-1", () => HttpResponse.json({ data: { session_id: "s-1", runs: [makeRun("r-1", "q", "a")] }, meta: {} })),
        http.post("/api/v1/business-query/sessions/s-1/runs", () => HttpResponse.json({ data: { run_id: "r-live", state: "planning" }, meta: {} }, { status: 202 })),
      );
      render(wrapApp(profileA));
      await screen.findByText("a");
      await userEvent.type(screen.getByLabelText("业务问题"), "忙时菜单{Enter}");
      await waitFor(() => expect(emitStream).not.toBeNull());

      await userEvent.click(screen.getByTestId("agent-sidebar-more"));
      const menu = await screen.findByTestId("agent-sidebar-menu");
      const top = parseFloat(menu.style.top);
      expect(top).toBeLessThanOrEqual(window.innerHeight - 120);
      expect(top).toBeGreaterThanOrEqual(8);

      act(() => emitStream?.({ seq: 2, type: "completed", data: { state: "completed" } }));
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origGetRect;
      Object.defineProperty(window, "innerHeight", { configurable: true, value: origHeight });
    }
  });

  it("P8: StrictMode double-mount preserves session param open and single submit", async () => {
    let runPosts = 0;
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [makeSession("s-1", "对话一")] }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-1", () => HttpResponse.json({ data: { session_id: "s-1", runs: [makeRun("r-1", "q1", "a1")] }, meta: {} })),
      http.post("/api/v1/business-query/sessions/s-1/runs", () => {
        runPosts += 1;
        return HttpResponse.json({ data: { run_id: "r-2", state: "planning" }, meta: {} }, { status: 202 });
      }),
    );

    window.history.replaceState({}, "", "/agent?session=s-1");
    render(<StrictMode>{wrapApp(profileA)}</StrictMode>);
    expect(await screen.findByText("a1")).toBeVisible();
    await userEvent.type(screen.getByLabelText("业务问题"), "严格模式提问{Enter}");
    await waitFor(() => expect(runPosts).toBe(1));
  });
});
