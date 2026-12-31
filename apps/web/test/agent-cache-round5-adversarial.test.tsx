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
        <div key={s.session_id}>
          <button
            data-testid={`sidebar-pick-${s.session_id}`}
            onClick={() => ctx.getHandlers()?.onSelectSession?.(s.session_id)}
          >
            {s.session_id}
          </button>
          <button
            data-testid={`sidebar-delete-${s.session_id}`}
            onClick={() => { void ctx.deleteSession(s.session_id); }}
          >
            del-{s.session_id}
          </button>
        </div>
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

describe("顾问页 · 五轮对抗评审反例", () => {
  it("无缓存且列表未返回时点击新建对话，列表随后返回不会拉取 s-2 且提交走新建会话", async () => {
    let resolveSessions!: (v: unknown) => void;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return new Promise((r) => { resolveSessions = r; });
      return never();
    });
    api.post.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve({ data: { session_id: "s-new" } });
      if (u === "/business-query/sessions/s-new/runs") return Promise.resolve({ data: { run_id: "r-new", state: "queued" } });
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    expect(screen.getByTestId("loading-state")).toBeVisible();

    await userEvent.click(screen.getByTestId("sidebar-new"));
    expect(await screen.findByTestId("agent-welcome")).toBeVisible();
    expect(screen.queryByTestId("loading-state")).toBeNull();

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2"]));
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(api.get).not.toHaveBeenCalledWith("/business-query/sessions/s-2");
    expect(screen.getByTestId("agent-welcome")).toBeVisible();
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "");

    await userEvent.type(screen.getByLabelText("业务问题"), "列表前新建问题");
    await userEvent.click(screen.getByTestId("business-query-submit"));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/business-query/sessions"));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/business-query/sessions/s-new/runs", expect.any(Object)));
  });

  it("缓存读取未完成时点新建对话，缓存迟到返回不得覆盖欢迎页", async () => {
    seed("u-1", "s-1", [run({ answer: "s-1 迟到缓存" })]);
    let resolveCache!: (v: unknown) => void;
    let resolveSessions!: (v: unknown) => void;
    cache.store.get.mockImplementation(async (key: string) => {
      if (key === "session:u-1") return new Promise((r) => { resolveCache = r; });
      return cache.data.get(key);
    });
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return new Promise((r) => { resolveSessions = r; });
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    expect(screen.getByTestId("loading-state")).toBeVisible();

    await userEvent.click(screen.getByTestId("sidebar-new"));
    expect(await screen.findByTestId("agent-welcome")).toBeVisible();

    await act(async () => {
      resolveCache({ v: 1, session_id: "s-1", runs: [run({ answer: "s-1 迟到缓存" })] });
      resolveSessions(sessionsResponse(["s-2"]));
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.getByTestId("agent-welcome")).toBeVisible();
    expect(screen.queryByText("s-1 迟到缓存")).toBeNull();
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "");
    expect(api.get).not.toHaveBeenCalledWith("/business-query/sessions/s-2");
  });

  it("详情 500 错误页点新建对话后再点回 s-2 可重新加载成功", async () => {
    let failS2 = true;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-2"]));
      if (u === "/business-query/sessions/s-2") {
        if (failS2) return Promise.reject(new errors.ApiClientError("INTERNAL_ERROR", "服务异常"));
        return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 已恢复" })]));
      }
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("error-state")).toHaveTextContent("服务异常");

    await userEvent.click(screen.getByTestId("sidebar-new"));
    expect(await screen.findByTestId("agent-welcome")).toBeVisible();
    expect(screen.queryByTestId("error-state")).toBeNull();

    failS2 = false;
    await userEvent.click(screen.getByTestId("sidebar-pick-s-2"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-2 已恢复");
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-2");
  });

  it("快速连点切换 s-2、新建、切换 s-3、新建，旧详情迟到不覆盖且提交走新建会话", async () => {
    let resolveS2!: (v: unknown) => void;
    let resolveS3!: (v: unknown) => void;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-2", "s-3"]));
      if (u === "/business-query/sessions/s-2") return new Promise((r) => { resolveS2 = r; });
      if (u === "/business-query/sessions/s-3") return new Promise((r) => { resolveS3 = r; });
      return never();
    });
    api.post.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve({ data: { session_id: "s-new" } });
      if (u === "/business-query/sessions/s-new/runs") return Promise.resolve({ data: { run_id: "r-new", state: "queued" } });
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-2"));

    await userEvent.click(screen.getByTestId("sidebar-new"));
    await userEvent.click(screen.getByTestId("sidebar-pick-s-3"));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-3"));
    await userEvent.click(screen.getByTestId("sidebar-new"));

    expect(await screen.findByTestId("agent-welcome")).toBeVisible();
    await act(async () => {
      resolveS2(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 迟到" })]));
      resolveS3(snapshotResponse("s-3", [run({ run_id: "r-3", answer: "s-3 迟到" })]));
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.getByTestId("agent-welcome")).toBeVisible();
    expect(screen.queryByText("s-2 迟到")).toBeNull();
    expect(screen.queryByText("s-3 迟到")).toBeNull();
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "");

    await userEvent.type(screen.getByLabelText("业务问题"), "连点后新建");
    await userEvent.click(screen.getByTestId("business-query-submit"));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/business-query/sessions"));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/business-query/sessions/s-new/runs", expect.any(Object)));
  });

  it("详情加载中删除当前会话 s-2，立即清除加载态回到欢迎页", async () => {
    let resolveS2!: (v: unknown) => void;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-2"]));
      if (u === "/business-query/sessions/s-2") return new Promise((r) => { resolveS2 = r; });
      return never();
    });
    api.delete.mockResolvedValue({ data: { deleted: true } });
    window.history.replaceState(null, "", "/agent?session=s-2");

    renderWithProbe(profileFor("u-1"));
    await waitFor(() => expect(screen.getByTestId("sidebar-delete-s-2")).toBeVisible());
    expect(screen.getByTestId("loading-state")).toBeVisible();

    await userEvent.click(screen.getByTestId("sidebar-delete-s-2"));
    expect(await screen.findByTestId("agent-welcome")).toBeVisible();
    expect(screen.queryByTestId("loading-state")).toBeNull();

    await act(async () => {
      resolveS2(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "已删会话迟到" })]));
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.getByTestId("agent-welcome")).toBeVisible();
    expect(screen.queryByText("已删会话迟到")).toBeNull();
  });

  it("新建后草稿只归属 null 且不污染原有 s-1/s-2 草稿", async () => {
    cache.data.set("drafts:u-1:s-1", "s-1 原草稿");
    cache.data.set("drafts:u-1:s-2", "s-2 原草稿");
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-1", "s-2"]));
      if (u === "/business-query/sessions/s-1") return never();
      return never();
    });
    api.post.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve({ data: { session_id: "s-new" } });
      if (u === "/business-query/sessions/s-new/runs") return Promise.resolve({ data: { run_id: "r-new", state: "queued" } });
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-1"));
    await userEvent.click(screen.getByTestId("sidebar-new"));
    expect(await screen.findByTestId("agent-welcome")).toBeVisible();

    await userEvent.type(screen.getByLabelText("业务问题"), "新建草稿内容");
    expect(cache.data.get("drafts:u-1:s-1")).toBe("s-1 原草稿");
    expect(cache.data.get("drafts:u-1:s-2")).toBe("s-2 原草稿");
    await waitFor(() => expect(cache.data.get("drafts:u-1:new")).toBe("新建草稿内容"));

    await userEvent.click(screen.getByTestId("business-query-submit"));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith("/business-query/sessions/s-new/runs", expect.objectContaining({ question: "新建草稿内容" })));
  });

  it("删除 s-1 请求在途期间切到 s-2，删除完成后不得踢出 s-2", async () => {
    let resolveDelete!: (v: unknown) => void;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-1", "s-2"]));
      if (u === "/business-query/sessions/s-1") return Promise.resolve(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "s-1 答案" })]));
      if (u === "/business-query/sessions/s-2") return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 答案" })]));
      return never();
    });
    api.delete.mockImplementation(() => new Promise((r) => { resolveDelete = r; }));

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 答案");

    await userEvent.click(screen.getByTestId("sidebar-delete-s-1"));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/business-query/sessions/s-1"));

    await userEvent.click(screen.getByTestId("sidebar-pick-s-2"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-2 答案");

    await act(async () => {
      resolveDelete({ data: { deleted: true } });
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-2");
    expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 答案");
  });

  it("快速切换时新建草稿迟到返回不得覆盖 s-2 输入框", async () => {
    cache.data.set("drafts:u-1:new", "新建旧草稿");
    cache.data.set("drafts:u-1:s-2", "s-2 草稿");
    let resolveNewDraft!: (v: unknown) => void;
    let firstNewDraft = true;
    cache.store.get.mockImplementation(async (key: string) => {
      if (key === "drafts:u-1:new" && firstNewDraft) {
        firstNewDraft = false;
        return new Promise((r) => { resolveNewDraft = r; });
      }
      return cache.data.get(key);
    });
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-2"]));
      if (u === "/business-query/sessions/s-2") return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 答案" })]));
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-2 答案");

    await userEvent.click(screen.getByTestId("sidebar-new"));
    expect(await screen.findByTestId("agent-welcome")).toBeVisible();

    await userEvent.click(screen.getByTestId("sidebar-pick-s-2"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-2 答案");

    await act(async () => {
      resolveNewDraft("新建旧草稿");
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.getByLabelText("业务问题")).toHaveValue("s-2 草稿");
  });

  it("错误页点击侧栏同一会话会重新加载，正常显示时点击当前会话不重复请求", async () => {
    let failS2 = true;
    let s2Calls = 0;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-1", "s-2"]));
      if (u === "/business-query/sessions/s-1") return Promise.resolve(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "s-1 答案" })]));
      if (u === "/business-query/sessions/s-2") {
        s2Calls += 1;
        if (failS2) return Promise.reject(new errors.ApiClientError("INTERNAL_ERROR", "服务异常"));
        return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 重试成功" })]));
      }
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 答案");

    await userEvent.click(screen.getByTestId("sidebar-pick-s-2"));
    expect(await screen.findByTestId("error-state")).toHaveTextContent("服务异常");
    expect(s2Calls).toBe(1);

    failS2 = false;
    await userEvent.click(screen.getByTestId("sidebar-pick-s-2"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-2 重试成功");
    expect(s2Calls).toBe(2);

    await userEvent.click(screen.getByTestId("sidebar-pick-s-2"));
    await new Promise((r) => setTimeout(r, 30));
    expect(s2Calls).toBe(2);
    expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 重试成功");
  });

  it("顶栏删除 s-1 在途期间切到 s-2，删除完成后不得踢出 s-2", async () => {
    let resolveDelete!: (v: unknown) => void;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-1", "s-2"]));
      if (u === "/business-query/sessions/s-1") return Promise.resolve(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "s-1 答案" })]));
      if (u === "/business-query/sessions/s-2") return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 答案" })]));
      return never();
    });
    api.delete.mockImplementation(() => new Promise((r) => { resolveDelete = r; }));

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 答案");

    await userEvent.click(screen.getByTestId("agent-topbar-more"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    await userEvent.click(await screen.findByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/business-query/sessions/s-1"));

    await userEvent.click(screen.getByTestId("sidebar-pick-s-2"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-2 答案");

    await act(async () => {
      resolveDelete({ data: { deleted: true } });
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-2");
    expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 答案");
  });

  it("顶栏删除当前会话 s-1 完成后仍回到欢迎页", async () => {
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-1"]));
      if (u === "/business-query/sessions/s-1") return Promise.resolve(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "s-1 答案" })]));
      return never();
    });
    api.delete.mockResolvedValue({ data: { deleted: true } });

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 答案");

    await userEvent.click(screen.getByTestId("agent-topbar-more"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    await userEvent.click(await screen.findByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/business-query/sessions/s-1"));

    expect(await screen.findByTestId("agent-welcome")).toBeVisible();
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "");
  });
});
