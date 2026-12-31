import { StrictMode } from "react";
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
      <button data-testid="sidebar-new" onClick={() => ctx.getHandlers()?.onNewConversation?.()}>
        new
      </button>
      {ctx.sessions.map((s) => (
        <div key={s.session_id}>
          <button data-testid={`sidebar-pick-${s.session_id}`} onClick={() => ctx.getHandlers()?.onSelectSession?.(s.session_id)}>
            {s.session_id}
          </button>
          <button data-testid={`sidebar-delete-${s.session_id}`} onClick={() => { void ctx.deleteSession(s.session_id); }}>
            del-{s.session_id}
          </button>
        </div>
      ))}
    </div>
  );
}

function renderWithProbe(profile: SessionProfile, strict = false) {
  const tree = (
    <SessionContext.Provider value={profile}>
      <AgentSessionsProvider>
        <SidebarProbe />
        <AgentPage />
      </AgentSessionsProvider>
    </SessionContext.Provider>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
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

describe("顾问页 · 六轮对抗评审反例", () => {
  it("严格模式重复挂载下冷启动仍应恢复缓存会话草稿", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    cache.data.set("drafts:u-1:s-1", "s-1 草稿");
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return never();
      return never();
    });

    renderWithProbe(profileFor("u-1"), true);
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    await waitFor(() => {
      expect(screen.getByLabelText("业务问题")).toHaveValue("s-1 草稿");
    });
  });

  it("切换 s-2 时 s-1 迟到的草稿读取不得覆盖 s-2 草稿", async () => {
    cache.data.set("drafts:u-1:s-1", "s-1 迟到草稿");
    cache.data.set("drafts:u-1:s-2", "s-2 当前草稿");
    let resolveS1Draft!: (v: unknown) => void;
    let firstS1 = true;
    cache.store.get.mockImplementation(async (key: string) => {
      if (key === "drafts:u-1:s-1" && firstS1) {
        firstS1 = false;
        return new Promise((r) => { resolveS1Draft = r; });
      }
      return cache.data.get(key);
    });
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-1", "s-2"]));
      if (u === "/business-query/sessions/s-1") return Promise.resolve(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "s-1 答案" })]));
      if (u === "/business-query/sessions/s-2") return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 答案" })]));
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 答案");

    await userEvent.click(screen.getByTestId("sidebar-pick-s-2"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-2 答案");
    await waitFor(() => expect(screen.getByLabelText("业务问题")).toHaveValue("s-2 当前草稿"));

    await act(async () => {
      resolveS1Draft("s-1 迟到草稿");
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.getByLabelText("业务问题")).toHaveValue("s-2 当前草稿");
  });

  it("草稿读取在途时用户输入新内容，迟到草稿不得覆盖用户输入", async () => {
    cache.data.set("drafts:u-1:s-2", "旧草稿");
    let resolveS2Draft!: (v: unknown) => void;
    cache.store.get.mockImplementation(async (key: string) => {
      if (key === "drafts:u-1:s-2") return new Promise((r) => { resolveS2Draft = r; });
      return cache.data.get(key);
    });
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-1", "s-2"]));
      if (u === "/business-query/sessions/s-1") return Promise.resolve(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "s-1 答案" })]));
      if (u === "/business-query/sessions/s-2") return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 答案" })]));
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 答案");

    await userEvent.click(screen.getByTestId("sidebar-pick-s-2"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-2 答案");

    await userEvent.type(screen.getByLabelText("业务问题"), "刚输入的问题");
    await act(async () => {
      resolveS2Draft("旧草稿");
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.getByLabelText("业务问题")).toHaveValue("刚输入的问题");
  });

  it("提交失败后恢复输入框文字且保留草稿与重试提示", async () => {
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-1"]));
      if (u === "/business-query/sessions/s-1") return Promise.resolve(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "s-1 答案" })]));
      return never();
    });
    api.post.mockRejectedValue(new errors.ApiClientError("INTERNAL_ERROR", "提交失败"));

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 答案");

    await userEvent.type(screen.getByLabelText("业务问题"), "需要恢复的问题");
    await userEvent.click(screen.getByTestId("business-query-submit"));

    expect(await screen.findByTestId("agent-notice")).toHaveTextContent("提交失败");
    expect(screen.getByLabelText("业务问题")).toHaveValue("需要恢复的问题");
    await waitFor(() => expect(cache.data.get("drafts:u-1:s-1")).toBe("需要恢复的问题"));
  });

  it("错误页点击侧栏同一会话可连续反复重试直至成功", async () => {
    let s2Calls = 0;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-1", "s-2"]));
      if (u === "/business-query/sessions/s-1") return Promise.resolve(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "s-1 答案" })]));
      if (u === "/business-query/sessions/s-2") {
        s2Calls += 1;
        if (s2Calls < 3) return Promise.reject(new errors.ApiClientError("INTERNAL_ERROR", `服务异常-${s2Calls}`));
        return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 第三次成功" })]));
      }
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 答案");

    await userEvent.click(screen.getByTestId("sidebar-pick-s-2"));
    expect(await screen.findByTestId("error-state")).toHaveTextContent("服务异常-1");

    await userEvent.click(screen.getByTestId("sidebar-pick-s-2"));
    expect(await screen.findByTestId("error-state")).toHaveTextContent("服务异常-2");

    await userEvent.click(screen.getByTestId("sidebar-pick-s-2"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-2 第三次成功");
    expect(s2Calls).toBe(3);
  });

  it("顶栏删除失败时不清理当前会话与缓存", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 答案" })]);
    cache.data.set("drafts:u-1:s-1", "s-1 草稿");
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return Promise.resolve(sessionsResponse(["s-1"]));
      if (u === "/business-query/sessions/s-1") return Promise.resolve(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "s-1 答案" })]));
      return never();
    });
    api.delete.mockRejectedValue(new errors.ApiClientError("INTERNAL_ERROR", "删除失败原因"));

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 答案");

    await userEvent.click(screen.getByTestId("agent-topbar-more"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
    await userEvent.click(await screen.findByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith("/business-query/sessions/s-1"));
    await new Promise((r) => setTimeout(r, 30));

    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-1");
    expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-1 答案");
    expect(cache.data.has("session:u-1")).toBe(true);
    expect(cache.data.get("drafts:u-1:s-1")).toBe("s-1 草稿");
  });

  it("顶栏删除当前会话成功后清理会话缓存与草稿", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 答案" })]);
    cache.data.set("drafts:u-1:s-1", "s-1 草稿");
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
    await waitFor(() => expect(cache.data.has("session:u-1")).toBe(false));
    await waitFor(() => expect(cache.data.get("drafts:u-1:s-1") ?? "").toBe(""));
  });
});
