import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentLayout from "../app/agent/layout";
import AgentPage from "../app/agent/page";
import { getUserGeneration, syncActiveUser } from "../features/agent-chat/sessions/agent-sessions-context";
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

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  server.resetHandlers();
  nav.pathname = "/agent";
  nav.push.mockClear();
  nav.replace.mockClear();
  stream.fn.mockReset();
  cache.data.clear();
  sessionStorage.clear();
  window.history.replaceState(null, "", "/agent");
});
afterAll(() => server.close());

beforeEach(() => {
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => undefined;
  stream.fn.mockResolvedValue(undefined);
});

describe("U1 复审3 对抗 · 回归用例", () => {
  it("严格模式双挂载下 syncActiveUser 对同一用户只递增一次", () => {
    syncActiveUser("__reset_probe_1__");
    const base = getUserGeneration();
    const g1 = syncActiveUser("u-strict");
    const g2 = syncActiveUser("u-strict");
    expect(g1).toBe(base + 1);
    expect(g2).toBe(g1);
  });

  it("离开到工单页后，在途提问完成不会启动 followRunStream", async () => {
    const runDeferred = deferred<Response>();
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [makeSession("s-1", "会话一")] }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-1", () => HttpResponse.json({ data: { session_id: "s-1", runs: [makeRun("r-1", "q1", "a1")] }, meta: {} })),
      http.post("/api/v1/business-query/sessions/s-1/runs", () => runDeferred.promise),
    );

    const view = render(wrapWithLayout(profileA, true));
    await screen.findByText("a1");
    await userEvent.type(screen.getByLabelText("业务问题"), "在途提问{Enter}");

    nav.pathname = "/agent/tickets";
    view.rerender(wrapWithLayout(profileA, false));

    await act(async () => {
      runDeferred.resolve(HttpResponse.json({ data: { run_id: "r-new", state: "planning" }, meta: {} }, { status: 202 }));
    });

    await waitFor(() => expect(stream.fn).not.toHaveBeenCalled());
  });
});
