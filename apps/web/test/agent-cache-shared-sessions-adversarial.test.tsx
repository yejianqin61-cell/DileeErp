import { StrictMode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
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
  let openStore: () => typeof store | null = () => store;
  return { data, store, getOpenStore: () => openStore(), setOpenStore: (fn: () => typeof store | null) => { openStore = fn; } };
});

vi.mock("../lib/api-client", () => ({
  ApiClientError: errors.ApiClientError,
  apiGet: api.get,
  apiPost: api.post,
  apiPatch: api.patch,
  apiDelete: api.delete,
}));
vi.mock("../lib/business-query-stream", () => ({ followRunStream: stream }));
vi.mock("../lib/agent-cache-idb", () => ({ openAgentCacheStore: () => cache.getOpenStore() }));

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

function renderWithSharedSessions(profile: SessionProfile, strict = false) {
  const tree = (
    <SessionContext.Provider value={profile}>
      <AgentSessionsProvider>
        <AgentPage />
      </AgentSessionsProvider>
    </SessionContext.Provider>
  );
  return render(strict ? <StrictMode>{tree}</StrictMode> : tree);
}

beforeEach(() => {
  window.history.replaceState(null, "", "/agent");
  window.sessionStorage.clear();
  cache.setOpenStore(() => cache.store);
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

describe("顾问页 · 共享会话列表下的冷启动缓存边界", () => {
  it("缓存显示 s-1 且列表返回 s-2 更新时切换到 s-2 并保留各自草稿", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    cache.data.set("drafts:u-1:s-1", "s-1 草稿");
    cache.data.set("drafts:u-1:s-2", "s-2 草稿");
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-2") {
        return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 服务端" })]));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    await waitFor(() => expect(screen.getByLabelText("业务问题")).toHaveValue("s-1 草稿"));

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2", "s-1"]));
    });

    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 服务端"));
    await waitFor(() => expect(screen.getByLabelText("业务问题")).toHaveValue("s-2 草稿"));
    expect(cache.data.get("drafts:u-1:s-1")).toBe("s-1 草稿");
  });

  it("切换用户后上一个用户迟到的缓存读取不会泄露给新用户", async () => {
    let resolveOldRead!: (value: unknown) => void;
    cache.store.get.mockImplementation((key: string) => {
      if (key === "session:u-1") {
        return new Promise((resolve) => { resolveOldRead = resolve; });
      }
      return Promise.resolve(cache.data.get(key));
    });
    api.get.mockImplementation(never);

    const { rerender } = renderWithSharedSessions(profileFor("u-1"));
    rerender(
      <SessionContext.Provider value={profileFor("u-2")}>
        <AgentSessionsProvider>
          <AgentPage />
        </AgentSessionsProvider>
      </SessionContext.Provider>,
    );

    await act(async () => {
      resolveOldRead({ v: 1, session_id: "s-1", runs: [run({ answer: "u-1 迟到缓存" })] });
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.queryByText("u-1 迟到缓存")).toBeNull();
  });

  it("StrictMode 重复挂载下仍先显示缓存并在列表返回后切换服务端内容", async () => {
    seed("u-1", "s-1", [run({ answer: "严格模式缓存" })]);
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-1") {
        return Promise.resolve(snapshotResponse("s-1", [run({ answer: "严格模式服务端" })]));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"), true);

    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("严格模式缓存");
    expect(screen.getByTestId("business-query-submit")).toBeDisabled();

    await act(async () => {
      resolveSessions(sessionsResponse(["s-1"]));
    });

    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("严格模式服务端"));
  });

  it("共享列表返回 401/403 时清除本地缓存", async () => {
    seed("u-1", "s-1", [run({ answer: "待清除缓存" })]);
    api.get.mockImplementation(async (url: string) => {
      if (url === "/business-query/sessions") {
        throw new errors.ApiClientError("FORBIDDEN", "无权限访问");
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));

    await waitFor(() => expect(cache.store.delete).toHaveBeenCalledWith("session:u-1"));
    expect(screen.queryByText("待清除缓存")).toBeNull();
    expect(screen.getByText("无权限访问")).toBeVisible();
  });

  it("列表离线失败先于缓存读取返回时，缓存就绪后仍显示离线提示与缓存", async () => {
    let resolveRead!: (value: unknown) => void;
    let rejectSessions!: (err: unknown) => void;
    cache.store.get.mockImplementation((key: string) => {
      if (key === "session:u-1") {
        return new Promise((resolve) => { resolveRead = resolve; });
      }
      return Promise.resolve(cache.data.get(key));
    });
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((_, reject) => { rejectSessions = reject; });
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));

    await act(async () => {
      rejectSessions(new TypeError("fetch failed"));
    });
    await act(async () => {
      resolveRead({ v: 1, session_id: "s-1", runs: [run({ answer: "晚到离线缓存" })] });
    });

    expect(await screen.findByTestId("agent-notice")).toHaveTextContent(OFFLINE);
    expect(screen.getByTestId("business-query-answer")).toHaveTextContent("晚到离线缓存");
  });

  it("?new=1 入口不显示本地缓存", async () => {
    seed("u-1", "s-1", [run({ answer: "不应显示的缓存" })]);
    window.history.replaceState(null, "", "/agent?new=1");
    api.get.mockImplementation(never);

    renderWithSharedSessions(profileFor("u-1"));

    expect(await screen.findByTestId("agent-welcome")).toBeVisible();
    expect(screen.queryByText("不应显示的缓存")).toBeNull();
    await userEvent.type(screen.getByLabelText("业务问题"), "新问题");
    expect(screen.getByTestId("business-query-submit")).not.toBeDisabled();
  });

  it("用户在缓存会话 s-1 输入后，列表返回 [s-2, s-1] 时留在 s-1 并加载 s-1 服务端内容且不改写 s-2 草稿", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    cache.data.set("drafts:u-1:s-2", "s-2 原草稿");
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
    await userEvent.type(input, "s-1 新输入");

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2", "s-1"]));
    });

    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-1 服务端"));
    expect(screen.queryByText("s-2 服务端")).toBeNull();
    expect(input).toHaveValue("s-1 新输入");
    await waitFor(() => expect(cache.data.get("drafts:u-1:s-1")).toBe("s-1 新输入"));
    expect(cache.data.get("drafts:u-1:s-2")).toBe("s-2 原草稿");
    expect(api.get.mock.calls.filter(([url]) => url === "/business-query/sessions/s-2")).toHaveLength(0);
  });

  it("用户在缓存会话 s-1 输入后，s-1 已不在列表时切到 s-2 且保留输入文字", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    cache.data.set("drafts:u-1:s-2", "s-2 原草稿");
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-2") {
        return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 服务端" })]));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    const input = screen.getByLabelText("业务问题");
    await userEvent.type(input, "待保留文字");

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2"]));
    });

    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 服务端"));
    expect(input).toHaveValue("待保留文字");
    expect(cache.data.get("drafts:u-1:s-2")).toBe("s-2 原草稿");
  });

  it("用户在缓存会话 s-1 输入后又清空按未输入处理并切换到 s-2", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    cache.data.set("drafts:u-1:s-2", "s-2 草稿");
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-2") {
        return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 服务端" })]));
      }
      if (url === "/business-query/sessions/s-1") {
        return Promise.resolve(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "s-1 服务端" })]));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    const input = screen.getByLabelText("业务问题");
    await userEvent.type(input, "临时输入");
    await userEvent.clear(input);

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2", "s-1"]));
    });

    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 服务端"));
    await waitFor(() => expect(input).toHaveValue("s-2 草稿"));
  });

  it("同一用户下 cache 首次为 null 随后就绪而列表未返回时补读缓存，断网失败后显示离线提示并只读一次缓存", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "延迟就绪缓存" })]);
    let storeReady = false;
    cache.setOpenStore(() => (storeReady ? cache.store : null));
    let rejectSessions!: (err: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((_, reject) => { rejectSessions = reject; });
      }
      return never();
    });

    const { rerender } = renderWithSharedSessions(profileFor("u-1", ["qita"]));
    expect(cache.store.get.mock.calls.filter(([key]) => key === "session:u-1")).toHaveLength(0);

    storeReady = true;
    rerender(
      <SessionContext.Provider value={profileFor("u-1", ["caiwu"])}>
        <AgentSessionsProvider>
          <AgentPage />
        </AgentSessionsProvider>
      </SessionContext.Provider>,
    );

    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("延迟就绪缓存");
    expect(cache.store.get.mock.calls.filter(([key]) => key === "session:u-1")).toHaveLength(1);

    await act(async () => {
      rejectSessions(new TypeError("fetch failed"));
    });

    expect(await screen.findByTestId("agent-notice")).toHaveTextContent(OFFLINE);
    expect(screen.getByTestId("business-query-answer")).toHaveTextContent("延迟就绪缓存");
    expect(cache.store.get.mock.calls.filter(([key]) => key === "session:u-1")).toHaveLength(1);
    expect(api.get.mock.calls.filter(([url]) => url === "/business-query/sessions")).toHaveLength(1);
  });
});
