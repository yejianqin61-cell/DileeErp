import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import AgentPage from "../app/agent/page";
import { AgentSessionsProvider, useAgentSessions } from "../features/agent-chat/sessions/agent-sessions-context";
import { SessionContext } from "../lib/session-context";
import type { SessionProfile } from "../lib/session";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }));
const stream = vi.hoisted(() => vi.fn());
const errors = vi.hoisted(() => ({
  ApiClientError: class ApiClientError extends Error {
    readonly code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
}));
const cache = vi.hoisted(() => {
  const data = new Map<string, unknown>();
  const store = {
    get: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
    clear: vi.fn(),
  };
  return { data, store, enabled: true };
});

vi.mock("../lib/api-client", () => ({
  ApiClientError: errors.ApiClientError,
  apiGet: api.get,
  apiPost: api.post,
  apiPatch: api.patch,
  apiDelete: api.delete,
}));
vi.mock("../lib/business-query-stream", () => ({ followRunStream: stream }));
vi.mock("../lib/agent-cache-idb", () => ({
  openAgentCacheStore: () => (cache.enabled ? cache.store : null),
}));

const never = () => new Promise<never>(() => undefined);

const profileFor = (id: string, roleKeys: string[] = ["qita"]): SessionProfile => ({
  id,
  username: `user-${id}`,
  display_name: `用户 ${id}`,
  role_keys: roleKeys,
  surface_roles: roleKeys,
  surface_scope: "general",
  surface_sections: ["business-query"],
  module_keys: [],
});

const run = (patch: Record<string, unknown> = {}) => ({
  run_id: "r-1",
  state: "completed",
  question: "最近有哪些销售订单？",
  answer: "缓存答案",
  sources: [],
  latest_seq: 5,
  error_code: null,
  access_level: "operational",
  created_at: "2026-11-26T01:00:00.000Z",
  ...patch,
});

const sessionsResponse = (ids: string[] = ["s-1"]) => ({
  data: {
    sessions: ids.map((id) => ({
      session_id: id,
      created_at: "2026-11-26T00:00:00.000Z",
      updated_at: "2026-11-26T00:00:00.000Z",
    })),
  },
});

const snapshotResponse = (sessionId: string, runs: unknown[]) => ({
  data: { session_id: sessionId, runs },
});

const seed = (userId: string, sessionId = "s-1", runs: unknown[] = [run()]) => {
  cache.data.set(`session:${userId}`, { v: 1, session_id: sessionId, runs });
};

function SidebarProbe() {
  const ctx = useAgentSessions();
  if (!ctx) return null;
  return (
    <div data-testid="sidebar-probe" data-current={ctx.currentSessionId ?? ""}>
      <button
        data-testid="sidebar-new"
        onClick={() => ctx.getHandlers()?.onNewConversation?.()}
      >
        new
      </button>
      {ctx.sessions.map((s) => (
        <button
          key={s.session_id}
          data-testid={`sidebar-pick-${s.session_id}`}
          onClick={() => ctx.getHandlers()?.onSelectSession?.(s.session_id)}
        >
          {s.session_id}
        </button>
      ))}
    </div>
  );
}

function renderWithProbe(profile: SessionProfile) {
  return render(
    <SessionContext.Provider value={profile}>
      <AgentSessionsProvider>
        <SidebarProbe />
        <AgentPage />
      </AgentSessionsProvider>
    </SessionContext.Provider>,
  );
}

beforeEach(() => {
  window.history.replaceState(null, "", "/agent");
  window.sessionStorage.clear();
  cache.enabled = true;
  cache.data.clear();
  cache.store.get.mockImplementation(async (key: string) => cache.data.get(key));
  cache.store.set.mockImplementation(async (key: string, value: unknown) => { cache.data.set(key, value); });
  cache.store.delete.mockImplementation(async (key: string) => { cache.data.delete(key); });
  cache.store.clear.mockImplementation(async () => { cache.data.clear(); });
  api.get.mockReset();
  api.post.mockReset();
  api.patch.mockReset();
  api.delete.mockReset();
  stream.mockReset();
  stream.mockResolvedValue(undefined);
});

describe("顾问页 · 四轮对抗评审反例", () => {
  it("openAgentCacheStore 返回 null 时，详情返回前保持加载态且无法误建新会话", async () => {
    cache.enabled = false;
    let resolveSessions!: (v: unknown) => void;
    let resolveS2!: (v: unknown) => void;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return new Promise((r) => { resolveSessions = r; });
      if (u === "/business-query/sessions/s-2") return new Promise((r) => { resolveS2 = r; });
      return never();
    });

    renderWithProbe(profileFor("u-1"));

    expect(screen.queryByLabelText("业务问题")).toBeNull();
    expect(screen.queryByTestId("business-query-submit")).toBeNull();

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2"]));
    });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-2"));
    expect(screen.queryByLabelText("业务问题")).toBeNull();
    expect(screen.queryByTestId("business-query-submit")).toBeNull();

    await act(async () => {
      resolveS2(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 服务端" })]));
    });
    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 服务端"));
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-2");
    expect(api.post).not.toHaveBeenCalled();
  });

  it("有缓存库但无缓存内容时，详情返回前保持加载态且无法误建新会话", async () => {
    let resolveSessions!: (v: unknown) => void;
    let resolveS2!: (v: unknown) => void;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return new Promise((r) => { resolveSessions = r; });
      if (u === "/business-query/sessions/s-2") return new Promise((r) => { resolveS2 = r; });
      return never();
    });

    renderWithProbe(profileFor("u-1"));

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2"]));
    });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-2"));
    expect(screen.queryByLabelText("业务问题")).toBeNull();
    expect(screen.queryByTestId("business-query-submit")).toBeNull();

    await act(async () => {
      resolveS2(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 服务端" })]));
    });
    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 服务端"));
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-2");
    expect(api.post).not.toHaveBeenCalled();
  });

  it("缓存显示 s-1 且加载 s-2 期间点击新建会话，s-2 迟到不得覆盖且提交应新建会话", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    let resolveSessions!: (v: unknown) => void;
    let resolveS2!: (v: unknown) => void;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return new Promise((r) => { resolveSessions = r; });
      if (u === "/business-query/sessions/s-2") return new Promise((r) => { resolveS2 = r; });
      return never();
    });
    api.post.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve({ data: { session_id: "s-new" } });
      if (u === "/business-query/sessions/s-new/runs") return Promise.resolve({ data: { run_id: "r-new", state: "queued" } });
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2", "s-1"]));
    });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-2"));

    await userEvent.click(screen.getByTestId("sidebar-new"));
    expect(await screen.findByTestId("agent-welcome")).toBeVisible();
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "");

    await act(async () => {
      resolveS2(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 迟到" })]));
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.getByTestId("agent-welcome")).toBeVisible();
    expect(screen.queryByText("s-2 迟到")).toBeNull();
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "");

    await userEvent.type(screen.getByLabelText("业务问题"), "新会话问题");
    await userEvent.click(screen.getByTestId("business-query-submit"));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/business-query/sessions"));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/business-query/sessions/s-new/runs", expect.any(Object)));
  });

  it("缓存显示 s-1 且 s-2 详情断网后，点击侧栏 s-1 可恢复并提交到 s-1", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    cache.data.set("drafts:u-1:s-1", "s-1 草稿");
    cache.data.set("drafts:u-1:s-2", "s-2 草稿");
    let resolveSessions!: (v: unknown) => void;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return new Promise((r) => { resolveSessions = r; });
      if (u === "/business-query/sessions/s-2") return Promise.reject(new errors.ApiClientError("REQUEST_ERROR", "网络异常"));
      if (u === "/business-query/sessions/s-1") return Promise.resolve(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "s-1 恢复" })]));
      return never();
    });
    api.post.mockResolvedValue({ data: { run_id: "r-next", state: "queued" } });

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2", "s-1"]));
    });
    await waitFor(() => expect(screen.getByTestId("agent-notice")).toBeVisible());
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-1");
    expect(screen.getByTestId("business-query-submit")).toBeDisabled();
    expect(cache.data.get("drafts:u-1:s-2")).toBe("s-2 草稿");

    await userEvent.click(screen.getByTestId("sidebar-pick-s-1"));
    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-1 恢复"));
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-1");
    await waitFor(() => expect(screen.getByLabelText("业务问题")).toHaveValue("s-1 草稿"));
    await userEvent.click(screen.getByTestId("business-query-submit"));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/business-query/sessions/s-1/runs", expect.any(Object)));
  });

  it("冷启动全过程列表和详情接口各只请求一次", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-2", "s-1"]));
      if (u === "/business-query/sessions/s-2") return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 服务端" })]));
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 服务端"));
    await new Promise((r) => setTimeout(r, 30));

    expect(api.get.mock.calls.filter(([u]) => u === "/business-query/sessions")).toHaveLength(1);
    expect(api.get.mock.calls.filter(([u]) => u === "/business-query/sessions/s-2")).toHaveLength(1);
    expect(api.get.mock.calls.filter(([u]) => u === "/business-query/sessions/s-1")).toHaveLength(0);
  });

  it("列表未完成时卸载再进入仍能正常完成加载", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    let resolveSessions!: (v: unknown) => void;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return new Promise((r) => { resolveSessions = r; });
      if (u === "/business-query/sessions/s-2") return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 服务端" })]));
      return never();
    });

    const first = renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    first.unmount();

    renderWithProbe(profileFor("u-1"));
    await act(async () => {
      resolveSessions(sessionsResponse(["s-2", "s-1"]));
    });
    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 服务端"));
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-2");
  });

  it("?session=s-2 有进行中的 run 时忽略缓存并续接事件流", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    window.history.replaceState(null, "", "/agent?session=s-2");
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions/s-2") {
        return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-live-2", state: "streaming", answer: "运行中回答", latest_seq: 7 })]));
      }
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-1", "s-2"]));
      return never();
    });

    renderWithProbe(profileFor("u-1"));

    await waitFor(() => expect(stream).toHaveBeenCalledWith(expect.objectContaining({ runId: "r-live-2", lastSeq: 7 })));
    expect(screen.queryByText("s-1 缓存")).toBeNull();
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-2");
    expect(screen.getByTestId("business-query-answer")).toHaveTextContent("运行中回答");
  });

  it("无缓存且详情加载中点击新建对话，立即显示欢迎页且详情迟到不覆盖，提交走新建会话", async () => {
    let resolveSessions!: (v: unknown) => void;
    let resolveS2!: (v: unknown) => void;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return new Promise((r) => { resolveSessions = r; });
      if (u === "/business-query/sessions/s-2") return new Promise((r) => { resolveS2 = r; });
      return never();
    });
    api.post.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve({ data: { session_id: "s-new" } });
      if (u === "/business-query/sessions/s-new/runs") return Promise.resolve({ data: { run_id: "r-new", state: "queued" } });
      return never();
    });

    renderWithProbe(profileFor("u-1"));

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2"]));
    });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-2"));
    expect(screen.getByTestId("loading-state")).toBeVisible();

    await userEvent.click(screen.getByTestId("sidebar-new"));
    expect(await screen.findByTestId("agent-welcome")).toBeVisible();
    expect(screen.queryByTestId("loading-state")).toBeNull();
    expect(screen.getByLabelText("业务问题")).toBeEnabled();
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "");

    await act(async () => {
      resolveS2(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 迟到" })]));
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.getByTestId("agent-welcome")).toBeVisible();
    expect(screen.queryByText("s-2 迟到")).toBeNull();
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "");

    await userEvent.type(screen.getByLabelText("业务问题"), "新建问题");
    await userEvent.click(screen.getByTestId("business-query-submit"));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/business-query/sessions"));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/business-query/sessions/s-new/runs", expect.any(Object)));
  });

  it("详情 500 停在错误页时点击新建对话，进入欢迎页且错误消失，提交走新建会话", async () => {
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-2"]));
      if (u === "/business-query/sessions/s-2") return Promise.reject(new errors.ApiClientError("INTERNAL_ERROR", "服务异常"));
      return never();
    });
    api.post.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve({ data: { session_id: "s-new" } });
      if (u === "/business-query/sessions/s-new/runs") return Promise.resolve({ data: { run_id: "r-new", state: "queued" } });
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("error-state")).toHaveTextContent("服务异常");

    await userEvent.click(screen.getByTestId("sidebar-new"));
    expect(await screen.findByTestId("agent-welcome")).toBeVisible();
    expect(screen.queryByTestId("error-state")).toBeNull();
    expect(screen.getByLabelText("业务问题")).toBeEnabled();
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "");

    await userEvent.type(screen.getByLabelText("业务问题"), "错误后新建问题");
    await userEvent.click(screen.getByTestId("business-query-submit"));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/business-query/sessions"));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/business-query/sessions/s-new/runs", expect.any(Object)));
  });
});
