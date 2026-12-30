import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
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

function wrapWithLayout(profile: SessionProfile, showAgent: boolean) {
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
});

afterEach(() => {
  server.resetHandlers();
});

describe("U1 复审3 反例 C1–C5", () => {
  it("C1: 新会话建成但提问失败时，草稿写在新会话名下并清空空会话草稿，刷新后可见", async () => {
    let sessions: ReturnType<typeof makeSession>[] = [];

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => {
        sessions = [makeSession("s-new", null)];
        return HttpResponse.json({ data: { session_id: "s-new" }, meta: {} }, { status: 201 });
      }),
      http.get("/api/v1/business-query/sessions/s-new", () => HttpResponse.json({ data: { session_id: "s-new", runs: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions/s-new/runs", () =>
        HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "发送失败", details: [] } }, { status: 500 }),
      ),
    );

    const view = render(wrapWithLayout(profileA, true));
    await screen.findByTestId("agent-welcome");
    await userEvent.type(screen.getByLabelText("业务问题"), "首问失败草稿{Enter}");
    await screen.findByTestId("agent-notice");

    expect(cache.data.get("drafts:u-a:new")).toBeUndefined();
    expect(cache.data.get("drafts:u-a:s-new")).toBe("首问失败草稿");

    view.unmount();
    render(wrapWithLayout(profileA, true));
    await waitFor(() => expect(screen.getByLabelText("业务问题")).toHaveValue("首问失败草稿"));
  });

  it("C2: 建会话在途去 /sales 后切换用户 A→B，旧用户在途建会话返回后不再发出提问", async () => {
    const createDeferred = deferred<Response>();
    let currentProfile = profileA;
    let runPostCount = 0;

    server.use(
      http.get("/api/v1/auth/me", () => HttpResponse.json({ data: currentProfile, meta: {} })),
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json({ data: ticketSummaryValue.summary, meta: {} })),
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => createDeferred.promise),
      http.post("/api/v1/business-query/sessions/s-a/runs", () => {
        runPostCount += 1;
        return HttpResponse.json({ data: { run_id: "r-a", state: "planning" }, meta: {} }, { status: 202 });
      }),
    );

    const view = render(renderWithAppShell("agent"));
    await screen.findByTestId("agent-welcome");
    await userEvent.type(screen.getByLabelText("业务问题"), "离页换用户A到B{Enter}");

    currentProfile = profileB;
    nav.pathname = "/sales";
    view.rerender(renderWithAppShell("sales"));
    await screen.findByTestId("sales-stub");

    await act(async () => {
      cache.data.clear();
      createDeferred.resolve(HttpResponse.json({ data: { session_id: "s-a" }, meta: {} }, { status: 201 }));
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(runPostCount).toBe(0);
    expect(cache.data.size).toBe(0);
  });

  it("C3: 建会话在途去 /sales 后切换用户 A→B→A 返回 /agent，旧用户在途建会话返回后不再发出提问", async () => {
    const createDeferred = deferred<Response>();
    let currentProfile = profileA;
    let runPostCount = 0;

    server.use(
      http.get("/api/v1/auth/me", () => HttpResponse.json({ data: currentProfile, meta: {} })),
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json({ data: ticketSummaryValue.summary, meta: {} })),
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => createDeferred.promise),
      http.post("/api/v1/business-query/sessions/s-a/runs", () => {
        runPostCount += 1;
        return HttpResponse.json({ data: { run_id: "r-a", state: "planning" }, meta: {} }, { status: 202 });
      }),
    );

    const view = render(renderWithAppShell("agent"));
    await screen.findByTestId("agent-welcome");
    await userEvent.type(screen.getByLabelText("业务问题"), "离页换走又换回{Enter}");

    currentProfile = profileB;
    nav.pathname = "/sales";
    view.rerender(renderWithAppShell("sales"));
    await screen.findByTestId("sales-stub");

    currentProfile = profileA;
    nav.pathname = "/agent";
    view.rerender(renderWithAppShell("agent"));
    await screen.findByTestId("agent-welcome");

    await act(async () => {
      cache.data.clear();
      createDeferred.resolve(HttpResponse.json({ data: { session_id: "s-a" }, meta: {} }, { status: 201 }));
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(runPostCount).toBe(0);
    expect(cache.data.size).toBe(0);
  });

  it("C4: 发送途中用户输入新字，提问成功后不得清空新字草稿", async () => {
    const runDeferred = deferred<Response>();

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [makeSession("s-1", "会话一")] }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-1", () => HttpResponse.json({ data: { session_id: "s-1", runs: [makeRun("r-1", "历史问题", "历史回答")] }, meta: {} })),
      http.post("/api/v1/business-query/sessions/s-1/runs", () => runDeferred.promise),
    );

    const view = render(wrapWithLayout(profileA, true));
    await screen.findByText("历史回答");
    const box = screen.getByLabelText("业务问题");
    await userEvent.type(box, "旧问题{Enter}");
    await userEvent.type(box, "新打的字");

    await act(async () => {
      runDeferred.resolve(HttpResponse.json({ data: { run_id: "r-2", state: "planning" }, meta: {} }, { status: 202 }));
    });

    await waitFor(() => expect(cache.data.get("drafts:u-a:s-1")).toBe("新打的字"));
    expect(box).toHaveValue("新打的字");

    view.unmount();
    render(wrapWithLayout(profileA, true));
    await waitFor(() => expect(screen.getByLabelText("业务问题")).toHaveValue("新打的字"));
  });

  it("C5: 发送途中用户输入新字，提问失败后不得覆盖新字，且错误提示条重试保留原问题", async () => {
    const runDeferred = deferred<Response>();
    const postedQuestions: string[] = [];

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [makeSession("s-1", "会话一")] }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-1", () => HttpResponse.json({ data: { session_id: "s-1", runs: [makeRun("r-1", "历史问题", "历史回答")] }, meta: {} })),
      http.post("/api/v1/business-query/sessions/s-1/runs", async ({ request }) => {
        const body = (await request.json()) as { question: string };
        postedQuestions.push(body.question);
        if (postedQuestions.length === 1) return runDeferred.promise;
        return HttpResponse.json({ data: { run_id: "r-retry", state: "planning" }, meta: {} }, { status: 202 });
      }),
    );

    render(wrapWithLayout(profileA, true));
    await screen.findByText("历史回答");
    const box = screen.getByLabelText("业务问题");
    await userEvent.type(box, "旧问题{Enter}");
    await userEvent.type(box, "新打的字");

    await act(async () => {
      runDeferred.resolve(HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "发送失败", details: [] } }, { status: 500 }));
    });

    await screen.findByTestId("agent-notice");
    expect(box).toHaveValue("新打的字");
    expect(cache.data.get("drafts:u-a:s-1")).toBe("新打的字");

    await userEvent.click(screen.getByTestId("agent-notice-retry"));
    await waitFor(() => expect(postedQuestions).toEqual(["旧问题", "旧问题"]));
    expect(box).toHaveValue("新打的字");
  });

  it("建会话本身失败时，草稿仍保留在空会话名下", async () => {
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () =>
        HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "建会话失败", details: [] } }, { status: 500 }),
      ),
    );

    render(wrapWithLayout(profileA, true));
    await screen.findByTestId("agent-welcome");
    const box = screen.getByLabelText("业务问题");
    await userEvent.type(box, "建会话失败草稿{Enter}");
    await screen.findByTestId("agent-notice");

    expect(box).toHaveValue("建会话失败草稿");
    expect(cache.data.get("drafts:u-a:new")).toBe("建会话失败草稿");
  });
});

type MatrixRow = {
  sessionKind: "new" | "existing";
  leaveStage: "creating" | "asking";
  dest: "tickets" | "sales";
  outcome: "success" | "fail";
  userChange: "same" | "A->B" | "A->B->A";
};

const MATRIX_ROWS: MatrixRow[] = [];
for (const sessionKind of ["new", "existing"] as const) {
  const stages = sessionKind === "new" ? (["creating", "asking"] as const) : (["asking"] as const);
  for (const leaveStage of stages) {
    for (const dest of ["tickets", "sales"] as const) {
      for (const outcome of ["success", "fail"] as const) {
        for (const userChange of ["same", "A->B", "A->B->A"] as const) {
          MATRIX_ROWS.push({ sessionKind, leaveStage, dest, outcome, userChange });
        }
      }
    }
  }
}

type MatrixExpectation = {
  runPostCount: number;
  destSidebarTitles?: string[];
  sidebarTitles: string[];
  activeSessionId: string | null;
  opened: "welcome" | "旧答" | "新答" | "empty-session";
  input: string;
};

const MATRIX_QUESTION = "矩阵测试问题";

const MATRIX_EXPECTATIONS: Record<string, MatrixExpectation> = {
  "new|creating|tickets|success|same": { runPostCount: 1, destSidebarTitles: [MATRIX_QUESTION], sidebarTitles: [MATRIX_QUESTION], activeSessionId: "s-mat-new", opened: "empty-session", input: "" },
  "new|creating|tickets|fail|same": { runPostCount: 1, destSidebarTitles: ["空会话"], sidebarTitles: ["空会话"], activeSessionId: "s-mat-new", opened: "empty-session", input: MATRIX_QUESTION },
  "new|creating|sales|success|same": { runPostCount: 1, sidebarTitles: [MATRIX_QUESTION], activeSessionId: "s-mat-new", opened: "empty-session", input: "" },
  "new|creating|sales|fail|same": { runPostCount: 1, sidebarTitles: ["空会话"], activeSessionId: "s-mat-new", opened: "empty-session", input: MATRIX_QUESTION },
  "new|asking|tickets|success|same": { runPostCount: 1, destSidebarTitles: [MATRIX_QUESTION], sidebarTitles: [MATRIX_QUESTION], activeSessionId: "s-mat-new", opened: "新答", input: "" },
  "new|asking|tickets|fail|same": { runPostCount: 1, destSidebarTitles: ["空会话"], sidebarTitles: ["空会话"], activeSessionId: "s-mat-new", opened: "empty-session", input: MATRIX_QUESTION },
  "new|asking|sales|success|same": { runPostCount: 1, sidebarTitles: [MATRIX_QUESTION], activeSessionId: "s-mat-new", opened: "新答", input: "" },
  "new|asking|sales|fail|same": { runPostCount: 1, sidebarTitles: ["空会话"], activeSessionId: "s-mat-new", opened: "empty-session", input: MATRIX_QUESTION },
  "existing|asking|tickets|success|same": { runPostCount: 1, destSidebarTitles: ["已有对话"], sidebarTitles: ["已有对话"], activeSessionId: "s-mat-old", opened: "旧答", input: "" },
  "existing|asking|tickets|fail|same": { runPostCount: 1, destSidebarTitles: ["已有对话"], sidebarTitles: ["已有对话"], activeSessionId: "s-mat-old", opened: "旧答", input: MATRIX_QUESTION },
  "existing|asking|sales|success|same": { runPostCount: 1, sidebarTitles: ["已有对话"], activeSessionId: "s-mat-old", opened: "旧答", input: "" },
  "existing|asking|sales|fail|same": { runPostCount: 1, sidebarTitles: ["已有对话"], activeSessionId: "s-mat-old", opened: "旧答", input: MATRIX_QUESTION },

  "new|creating|tickets|success|A->B": { runPostCount: 0, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: "" },
  "new|creating|tickets|fail|A->B": { runPostCount: 0, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: "" },
  "new|creating|sales|success|A->B": { runPostCount: 0, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: "" },
  "new|creating|sales|fail|A->B": { runPostCount: 0, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: "" },
  "new|asking|tickets|success|A->B": { runPostCount: 1, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: "" },
  "new|asking|tickets|fail|A->B": { runPostCount: 1, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: "" },
  "new|asking|sales|success|A->B": { runPostCount: 1, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: "" },
  "new|asking|sales|fail|A->B": { runPostCount: 1, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: "" },
  "existing|asking|tickets|success|A->B": { runPostCount: 1, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: "" },
  "existing|asking|tickets|fail|A->B": { runPostCount: 1, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: "" },
  "existing|asking|sales|success|A->B": { runPostCount: 1, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: "" },
  "existing|asking|sales|fail|A->B": { runPostCount: 1, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: "" },

  "new|creating|tickets|success|A->B->A": { runPostCount: 0, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: MATRIX_QUESTION },
  "new|creating|tickets|fail|A->B->A": { runPostCount: 0, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: MATRIX_QUESTION },
  "new|creating|sales|success|A->B->A": { runPostCount: 0, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: MATRIX_QUESTION },
  "new|creating|sales|fail|A->B->A": { runPostCount: 0, sidebarTitles: [], activeSessionId: null, opened: "welcome", input: MATRIX_QUESTION },
  "new|asking|tickets|success|A->B->A": { runPostCount: 1, sidebarTitles: ["空会话"], activeSessionId: "s-mat-new", opened: "新答", input: "" },
  "new|asking|tickets|fail|A->B->A": { runPostCount: 1, sidebarTitles: ["空会话"], activeSessionId: "s-mat-new", opened: "empty-session", input: "" },
  "new|asking|sales|success|A->B->A": { runPostCount: 1, sidebarTitles: ["空会话"], activeSessionId: "s-mat-new", opened: "新答", input: "" },
  "new|asking|sales|fail|A->B->A": { runPostCount: 1, sidebarTitles: ["空会话"], activeSessionId: "s-mat-new", opened: "empty-session", input: "" },
  "existing|asking|tickets|success|A->B->A": { runPostCount: 1, sidebarTitles: ["已有对话"], activeSessionId: "s-mat-old", opened: "旧答", input: MATRIX_QUESTION },
  "existing|asking|tickets|fail|A->B->A": { runPostCount: 1, sidebarTitles: ["已有对话"], activeSessionId: "s-mat-old", opened: "旧答", input: MATRIX_QUESTION },
  "existing|asking|sales|success|A->B->A": { runPostCount: 1, sidebarTitles: ["已有对话"], activeSessionId: "s-mat-old", opened: "旧答", input: MATRIX_QUESTION },
  "existing|asking|sales|fail|A->B->A": { runPostCount: 1, sidebarTitles: ["已有对话"], activeSessionId: "s-mat-old", opened: "旧答", input: MATRIX_QUESTION },
};

describe("U1 离页 × 阶段 × 目标页 × 结果 × 换用户 矩阵（36 格）", () => {
  it.each(MATRIX_ROWS)(
    "$sessionKind / $leaveStage / 去 $dest / $outcome / 用户 $userChange",
    async ({ sessionKind, leaveStage, dest, outcome, userChange }) => {
      const createDeferred = deferred<Response>();
      const runDeferred = deferred<Response>();
      const question = MATRIX_QUESTION;
      const expected = MATRIX_EXPECTATIONS[`${sessionKind}|${leaveStage}|${dest}|${outcome}|${userChange}`];
      const targetSessionId = sessionKind === "new" ? "s-mat-new" : "s-mat-old";
      let currentProfile = profileA;
      let runPostCount = 0;
      let sessionsA: ReturnType<typeof makeSession>[] = sessionKind === "existing" ? [makeSession("s-mat-old", "已有对话")] : [];

      server.use(
        http.get("/api/v1/auth/me", () => HttpResponse.json({ data: currentProfile, meta: {} })),
        http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json({ data: ticketSummaryValue.summary, meta: {} })),
        http.get("/api/v1/business-query/sessions", () =>
          HttpResponse.json({ data: { sessions: currentProfile.id === "u-a" ? sessionsA : [] }, meta: {} }),
        ),
        http.post("/api/v1/business-query/sessions", () => {
          if (leaveStage === "creating") return createDeferred.promise;
          sessionsA = [makeSession(targetSessionId, null)];
          return HttpResponse.json({ data: { session_id: targetSessionId }, meta: {} }, { status: 201 });
        }),
        http.post(`/api/v1/business-query/sessions/${targetSessionId}/runs`, () => {
          runPostCount += 1;
          if (leaveStage === "asking") return runDeferred.promise;
          if (outcome === "success") {
            if (sessionKind === "new") sessionsA = [makeSession(targetSessionId, question)];
            return HttpResponse.json({ data: { run_id: "r-mat", state: "planning" }, meta: {} }, { status: 202 });
          }
          return HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "失败", details: [] } }, { status: 500 });
        }),
        http.get(`/api/v1/business-query/sessions/${targetSessionId}`, () =>
          HttpResponse.json({
            data: {
              session_id: targetSessionId,
              runs:
                sessionKind === "existing"
                  ? [makeRun("r-old", "旧问", "旧答")]
                  : outcome === "success" && leaveStage === "asking"
                    ? [makeRun("r-mat", question, "新答")]
                    : [],
            },
            meta: {},
          }),
        ),
      );

      const view = render(renderWithAppShell("agent"));
      if (sessionKind === "new") await screen.findByTestId("agent-welcome");
      else await screen.findByText("旧答");

      await userEvent.type(screen.getByLabelText("业务问题"), `${question}{Enter}`);

      if (leaveStage === "asking") {
        await waitFor(() => expect(runPostCount).toBe(1));
      }

      if (userChange !== "same") currentProfile = profileB;
      nav.pathname = dest === "tickets" ? "/agent/tickets" : "/sales";
      view.rerender(renderWithAppShell(dest));
      if (dest === "tickets") await screen.findByTestId("tickets-stub");
      else await screen.findByTestId("sales-stub");

      if (userChange === "A->B->A") {
        currentProfile = profileA;
        nav.pathname = "/agent";
        view.rerender(renderWithAppShell("agent"));
        await screen.findByLabelText("业务问题");
      }

      if (leaveStage === "creating") {
        await act(async () => {
          sessionsA = [makeSession(targetSessionId, null)];
          createDeferred.resolve(HttpResponse.json({ data: { session_id: targetSessionId }, meta: {} }, { status: 201 }));
          await new Promise((r) => setTimeout(r, 25));
        });
      } else {
        await act(async () => {
          if (outcome === "success") {
            if (sessionKind === "new") sessionsA = [makeSession(targetSessionId, question)];
            runDeferred.resolve(HttpResponse.json({ data: { run_id: "r-mat", state: "planning" }, meta: {} }, { status: 202 }));
          } else {
            runDeferred.resolve(HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "失败", details: [] } }, { status: 500 }));
          }
          await new Promise((r) => setTimeout(r, 25));
        });
      }

      expect(runPostCount).toBe(expected.runPostCount);

      if (expected.destSidebarTitles) {
        await waitFor(() => {
          expect(screen.queryAllByTestId("agent-sidebar-item").map((el) => el.textContent)).toEqual(expected.destSidebarTitles);
        });
      }

      if (userChange !== "A->B->A") {
        nav.pathname = "/agent";
        view.rerender(renderWithAppShell("agent"));
        await screen.findByLabelText("业务问题");
      }

      await waitFor(() => {
        expect(screen.queryAllByTestId("agent-sidebar-item").map((el) => el.textContent)).toEqual(expected.sidebarTitles);
      });

      if (expected.activeSessionId) {
        await waitFor(() => {
          const active = screen.getAllByTestId("agent-sidebar-item").find((el) => el.getAttribute("aria-current") === "true");
          expect(active?.getAttribute("data-session-id")).toBe(expected.activeSessionId);
        });
      } else {
        expect(screen.queryAllByTestId("agent-sidebar-item").find((el) => el.getAttribute("aria-current") === "true")).toBeUndefined();
      }

      if (expected.opened === "welcome" || expected.opened === "empty-session") {
        await screen.findByTestId("agent-welcome");
      } else {
        expect(await screen.findByText(expected.opened)).toBeVisible();
      }

      await waitFor(() => expect(screen.getByLabelText("业务问题")).toHaveValue(expected.input));
    },
  );
});
