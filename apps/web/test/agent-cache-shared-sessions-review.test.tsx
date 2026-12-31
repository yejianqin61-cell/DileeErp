import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import AgentPage from "../app/agent/page";
import { AgentSessionsProvider } from "../features/agent-chat/sessions/agent-sessions-context";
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
  return { data, store };
});

vi.mock("../lib/api-client", () => ({
  ApiClientError: errors.ApiClientError,
  apiGet: api.get,
  apiPost: api.post,
  apiPatch: api.patch,
  apiDelete: api.delete,
}));
vi.mock("../lib/business-query-stream", () => ({ followRunStream: stream }));
vi.mock("../lib/agent-cache-idb", () => ({ openAgentCacheStore: () => cache.store }));

const OFFLINE = "无法连接业务查询服务，当前显示本地缓存";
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

function renderWithSharedSessions(profile: SessionProfile) {
  return render(
    <SessionContext.Provider value={profile}>
      <AgentSessionsProvider>
        <AgentPage />
      </AgentSessionsProvider>
    </SessionContext.Provider>,
  );
}

beforeEach(() => {
  window.history.replaceState(null, "", "/agent");
  window.sessionStorage.clear();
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

describe("顾问页 · 返工对抗评审反例", () => {
  it("中文输入法组合输入中途列表返回时留在缓存会话并保留最终文字", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    cache.data.set("drafts:u-1:s-2", "s-2 草稿");
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-1") {
        return Promise.resolve(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "s-1 服务端" })]));
      }
      if (url === "/business-query/sessions/s-2") {
        return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 服务端" })]));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    const input = screen.getByLabelText("业务问题");

    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "ceshi" } });

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2", "s-1"]));
    });

    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-1 服务端"));
    expect(input).toHaveValue("ceshi");

    fireEvent.change(input, { target: { value: "测试" } });
    fireEvent.compositionEnd(input, { data: "测试" });

    expect(input).toHaveValue("测试");
    await waitFor(() => expect(cache.data.get("drafts:u-1:s-1")).toBe("测试"));
    expect(cache.data.get("drafts:u-1:s-2")).toBe("s-2 草稿");
    expect(api.get.mock.calls.filter(([url]) => url === "/business-query/sessions/s-2")).toHaveLength(0);
  });

  it("缓存会话仍在列表但加载服务端内容断网失败时保留输入与缓存并提示离线", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-1") {
        return Promise.reject(new TypeError("fetch failed"));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    const input = screen.getByLabelText("业务问题");
    await userEvent.type(input, "断网期间输入");

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2", "s-1"]));
    });

    expect(await screen.findByTestId("agent-notice")).toHaveTextContent(OFFLINE);
    expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    expect(input).toHaveValue("断网期间输入");
    expect(screen.getByTestId("business-query-submit")).toBeDisabled();
    expect(api.get.mock.calls.filter(([url]) => url === "/business-query/sessions/s-2")).toHaveLength(0);
  });

  it("用户在缓存会话输入后服务端返回空列表时清缓存但保留输入文字", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    const input = screen.getByLabelText("业务问题");
    await userEvent.type(input, "空列表保留文字");

    await act(async () => {
      resolveSessions(sessionsResponse([]));
    });

    await waitFor(() => expect(screen.getByTestId("agent-welcome")).toBeVisible());
    expect(cache.store.delete).toHaveBeenCalledWith("session:u-1");
    expect(input).toHaveValue("空列表保留文字");
    expect(screen.getByTestId("business-query-submit")).not.toBeDisabled();
  });

  it("缓存会话仍在列表但加载服务端返回 500 时草稿仍保存在该会话", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-1") {
        return Promise.reject(new errors.ApiClientError("INTERNAL_ERROR", "服务异常"));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    await userEvent.type(screen.getByLabelText("业务问题"), "重要输入");

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2", "s-1"]));
    });

    await waitFor(() => expect(screen.getByText("服务异常")).toBeVisible());
    expect(cache.data.get("drafts:u-1:s-1")).toBe("重要输入");
    expect(cache.store.delete).toHaveBeenCalledWith("session:u-1");
  });

  it("切换用户后上一个用户已开始的会话详情迟到返回不会泄露给新用户", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "u-1 缓存" })]);
    let resolveOldSnapshot!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return Promise.resolve(sessionsResponse(["s-1"]));
      }
      if (url === "/business-query/sessions/s-1") {
        return new Promise((resolve) => { resolveOldSnapshot = resolve; });
      }
      return never();
    });

    const { rerender } = renderWithSharedSessions(profileFor("u-1"));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-1"));

    rerender(
      <SessionContext.Provider value={profileFor("u-2")}>
        <AgentSessionsProvider>
          <AgentPage />
        </AgentSessionsProvider>
      </SessionContext.Provider>,
    );

    await act(async () => {
      resolveOldSnapshot(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "u-1 迟到服务端" })]));
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("u-1 迟到服务端")).toBeNull();
    expect(cache.data.get("session:u-2")).toBeUndefined();
  });

  it("本地缓存数据损坏时被清除且列表返回后正常显示服务端内容", async () => {
    cache.data.set("session:u-1", { v: 1, session_id: "s-1", runs: [{ bad: true }] });
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-1") {
        return Promise.resolve(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "正常服务端" })]));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));
    await waitFor(() => expect(cache.store.delete).toHaveBeenCalledWith("session:u-1"));

    await act(async () => {
      resolveSessions(sessionsResponse(["s-1"]));
    });

    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("正常服务端"));
  });

  it("列表中缓存会话存在且有未清草稿但用户只输入空格时保留在原会话", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-1") {
        return Promise.resolve(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "s-1 服务端" })]));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    const input = screen.getByLabelText("业务问题");
    await userEvent.type(input, "   ");

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2", "s-1"]));
    });

    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-1 服务端"));
    expect(input).toHaveValue("   ");
  });

  it("缓存显示 s-1 且用户输入后列表不含 s-1，加载 s-2 断网失败时不改写 s-2 草稿并归入 s-1", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    cache.data.set("drafts:u-1:s-2", "s-2 原草稿");
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-2") {
        return Promise.reject(new TypeError("fetch failed"));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    const input = screen.getByLabelText("业务问题");
    await userEvent.type(input, "先写");

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2"]));
    });

    expect(await screen.findByTestId("agent-notice")).toHaveTextContent(OFFLINE);
    expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    await userEvent.type(input, "再写");

    expect(input).toHaveValue("先写再写");
    await waitFor(() => expect(cache.data.get("drafts:u-1:s-1")).toBe("先写再写"));
    expect(cache.data.get("drafts:u-1:s-2")).toBe("s-2 原草稿");
  });

  it("缓存显示 s-1 且用户未输入，列表最新为 s-2，加载 s-2 断网失败时留在 s-1 且不串草稿", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    cache.data.set("drafts:u-1:s-1", "s-1 原草稿");
    cache.data.set("drafts:u-1:s-2", "s-2 原草稿");
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-2") {
        return Promise.reject(new TypeError("fetch failed"));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    const input = screen.getByLabelText("业务问题");
    await waitFor(() => expect(input).toHaveValue("s-1 原草稿"));

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2", "s-1"]));
    });

    expect(await screen.findByTestId("agent-notice")).toHaveTextContent(OFFLINE);
    expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    expect(input).toHaveValue("s-1 原草稿");
    await userEvent.type(input, "离线续写");

    await waitFor(() => expect(cache.data.get("drafts:u-1:s-1")).toBe("s-1 原草稿离线续写"));
    expect(cache.data.get("drafts:u-1:s-2")).toBe("s-2 原草稿");
  });

  it("缓存显示 s-1 且加载 s-2 期间用户继续输入，加载成功后内容切到 s-2 且文字保留", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    cache.data.set("drafts:u-1:s-2", "s-2 原草稿");
    let resolveSessions!: (value: unknown) => void;
    let resolveS2!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-2") {
        return new Promise((resolve) => { resolveS2 = resolve; });
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    const input = screen.getByLabelText("业务问题");

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2"]));
    });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-2"));

    await userEvent.type(input, "加载期间输入");
    await waitFor(() => expect(cache.data.get("drafts:u-1:s-1")).toBe("加载期间输入"));
    expect(cache.data.get("drafts:u-1:s-2")).toBe("s-2 原草稿");

    await act(async () => {
      resolveS2(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 服务端" })]));
    });

    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 服务端"));
    expect(input).toHaveValue("加载期间输入");
    expect(cache.data.get("drafts:u-1:s-2")).toBe("s-2 原草稿");
  });

  it("缓存显示 s-1 且无输入，列表不含 s-1，加载 s-2 返回 500 时沿用错误处理且不改写 s-2 草稿", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    cache.data.set("drafts:u-1:s-2", "s-2 原草稿");
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-2") {
        return Promise.reject(new errors.ApiClientError("INTERNAL_ERROR", "服务异常"));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2"]));
    });

    await waitFor(() => expect(screen.getByText("服务异常")).toBeVisible());
    expect(cache.data.get("drafts:u-1:s-2")).toBe("s-2 原草稿");
    expect(cache.store.delete).toHaveBeenCalledWith("session:u-1");
  });

  it("缓存显示 s-1 且无输入，列表不含 s-1，加载 s-2 返回 404 时沿用错误处理且不改写 s-2 草稿", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    cache.data.set("drafts:u-1:s-2", "s-2 原草稿");
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-2") {
        return Promise.reject(new errors.ApiClientError("NOT_FOUND", "会话不存在"));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2"]));
    });

    await waitFor(() => expect(screen.getByText("会话不存在")).toBeVisible());
    expect(cache.data.get("drafts:u-1:s-2")).toBe("s-2 原草稿");
    expect(cache.store.delete).toHaveBeenCalledWith("session:u-1");
  });

  it("无缓存首次加载 s-2 时直接显示服务端内容和 s-2 草稿", async () => {
    cache.data.set("drafts:u-1:s-2", "s-2 原草稿");
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return Promise.resolve(sessionsResponse(["s-2"]));
      }
      if (url === "/business-query/sessions/s-2") {
        return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 服务端" })]));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));

    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 服务端"));
    await waitFor(() => expect(screen.getByLabelText("业务问题")).toHaveValue("s-2 原草稿"));
  });
});
