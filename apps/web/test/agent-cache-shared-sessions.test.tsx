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

const profileFor = (id: string): SessionProfile => ({
  id,
  username: `user-${id}`,
  display_name: `用户 ${id}`,
  role_keys: ["qita"],
  surface_roles: ["qita"],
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

describe("顾问页 · 共享会话列表下的冷启动缓存", () => {
  it("共享会话列表一直不返回时先显示缓存回答且发送按钮不可用", async () => {
    seed("u-1");
    api.get.mockImplementation(never);

    renderWithSharedSessions(profileFor("u-1"));

    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("缓存答案");
    const input = screen.getByLabelText("业务问题");
    await userEvent.type(input, "新问题");
    expect(screen.getByTestId("business-query-submit")).toBeDisabled();
    await userEvent.keyboard("{Enter}");
    expect(api.post).not.toHaveBeenCalled();
  });

  it("共享会话列表随后返回时切换为服务端内容且列表接口只请求一次", async () => {
    seed("u-1", "s-1", [run({ answer: "缓存答案" })]);
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-1") {
        return Promise.resolve(snapshotResponse("s-1", [run({ answer: "服务端答案" })]));
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));

    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("缓存答案");
    expect(screen.getByTestId("business-query-submit")).toBeDisabled();

    await act(async () => {
      resolveSessions(sessionsResponse(["s-1"]));
    });

    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("服务端答案"));
    expect(screen.queryByText("缓存答案")).toBeNull();
    const input = screen.getByLabelText("业务问题");
    await userEvent.type(input, "可发送");
    expect(screen.getByTestId("business-query-submit")).not.toBeDisabled();

    const listCalls = api.get.mock.calls.filter(([url]) => url === "/business-query/sessions");
    expect(listCalls).toHaveLength(1);
  });

  it("共享会话列表失败且有缓存时显示离线提示并保留缓存", async () => {
    seed("u-1");
    api.get.mockImplementation(async (url: string) => {
      if (url === "/business-query/sessions") {
        throw new TypeError("fetch failed");
      }
      return never();
    });

    renderWithSharedSessions(profileFor("u-1"));

    expect(await screen.findByTestId("agent-notice")).toHaveTextContent(OFFLINE);
    expect(screen.getByTestId("business-query-answer")).toHaveTextContent("缓存答案");
    const input = screen.getByLabelText("业务问题");
    await userEvent.type(input, "离线提问");
    expect(screen.getByTestId("business-query-submit")).toBeDisabled();
  });

  it("切换用户后不显示上一个用户的缓存", async () => {
    seed("u-1", "s-1", [run({ answer: "用户一缓存" })]);
    api.get.mockImplementation(never);

    const { rerender } = renderWithSharedSessions(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("用户一缓存");

    rerender(
      <SessionContext.Provider value={profileFor("u-2")}>
        <AgentSessionsProvider>
          <AgentPage />
        </AgentSessionsProvider>
      </SessionContext.Provider>,
    );

    await waitFor(() => expect(screen.queryByText("用户一缓存")).toBeNull());
  });
});
