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
      {ctx.sessions.map((s) => (
        <button key={s.session_id} data-testid={`sidebar-pick-${s.session_id}`} onClick={() => ctx.getHandlers()?.onSelectSession?.(s.session_id)}>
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

describe("顾问页 · 三轮对抗评审新反例", () => {
  it("缓存显示 s-1 且加载 s-2 期间，用户主动点击侧栏 s-3 后 s-2 迟到不得覆盖 s-3", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    cache.data.set("drafts:u-1:s-2", "s-2 原草稿");
    cache.data.set("drafts:u-1:s-3", "s-3 原草稿");
    let resolveSessions!: (value: unknown) => void;
    let resolveS2!: (value: unknown) => void;
    let resolveS3!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-2") {
        return new Promise((resolve) => { resolveS2 = resolve; });
      }
      if (url === "/business-query/sessions/s-3") {
        return new Promise((resolve) => { resolveS3 = resolve; });
      }
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2", "s-3", "s-1"]));
    });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-2"));

    await userEvent.click(screen.getByTestId("sidebar-pick-s-3"));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-3"));

    await act(async () => {
      resolveS3(snapshotResponse("s-3", [run({ run_id: "r-3", answer: "s-3 服务端" })]));
    });
    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-3 服务端"));

    await act(async () => {
      resolveS2(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 迟到服务端" })]));
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-3 服务端");
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-3");
    expect(screen.getByLabelText("业务问题")).toHaveValue("s-3 原草稿");
    expect(cache.data.get("drafts:u-1:s-2")).toBe("s-2 原草稿");
  });

  it("延迟切换 s-2 期间侧栏高亮留在 s-1 且发送按钮禁用，完成后同时切换高亮与启用发送", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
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

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-1");
    expect(screen.getByTestId("business-query-submit")).toBeDisabled();

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2", "s-1"]));
    });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-2"));

    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-1");
    expect(screen.getByTestId("business-query-submit")).toBeDisabled();

    await act(async () => {
      resolveS2(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 服务端" })]));
    });
    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 服务端"));
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-2");
    await userEvent.type(screen.getByLabelText("业务问题"), "就绪");
    expect(screen.getByTestId("business-query-submit")).toBeEnabled();
  });

  it("延迟切换 s-2 期间用户先输入再清空，s-2 完成后按无输入加载 s-2 草稿", async () => {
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

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2"]));
    });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-2"));

    const input = screen.getByLabelText("业务问题");
    await userEvent.type(input, "临时");
    await userEvent.clear(input);

    await act(async () => {
      resolveS2(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 服务端" })]));
    });

    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 服务端"));
    await waitFor(() => expect(input).toHaveValue("s-2 原草稿"));
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-2");
  });

  it("延迟切换 s-2 完成后若 s-2 有进行中的 run，应续接事件流并切到 s-2", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    let resolveSessions!: (value: unknown) => void;
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions") {
        return new Promise((resolve) => { resolveSessions = resolve; });
      }
      if (url === "/business-query/sessions/s-2") {
        return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-live", state: "streaming", answer: "进行中", latest_seq: 3 })]));
      }
      return never();
    });

    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");

    await act(async () => {
      resolveSessions(sessionsResponse(["s-2"]));
    });

    await waitFor(() => expect(stream).toHaveBeenCalledWith(expect.objectContaining({ runId: "r-live", lastSeq: 3 })));
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-2");
    expect(screen.getByTestId("business-query-answer")).toHaveTextContent("进行中");
  });

  it("?session=s-2 指定会话入口忽略本地缓存且不请求共享列表", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 不应显示" })]);
    cache.data.set("drafts:u-1:s-2", "s-2 草稿");
    window.history.replaceState(null, "", "/agent?session=s-2");
    api.get.mockImplementation((url: string) => {
      if (url === "/business-query/sessions/s-2") {
        return Promise.resolve(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 指定会话" })]));
      }
      return never();
    });

    renderWithProbe(profileFor("u-1"));

    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 指定会话"));
    expect(screen.queryByText("s-1 不应显示")).toBeNull();
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-2");
    await waitFor(() => expect(screen.getByLabelText("业务问题")).toHaveValue("s-2 草稿"));
  });

  it("?intent=ticket 提需求入口忽略本地缓存并保持可输入", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 不应显示" })]);
    window.history.replaceState(null, "", "/agent?intent=ticket");
    api.get.mockImplementation(never);

    renderWithProbe(profileFor("u-1"));

    expect(await screen.findByTestId("agent-welcome")).toBeVisible();
    expect(screen.queryByText("s-1 不应显示")).toBeNull();
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "");
    await userEvent.type(screen.getByLabelText("业务问题"), "我要提需求");
    expect(screen.getByTestId("business-query-submit")).toBeEnabled();
    await waitFor(() => expect(cache.data.get("drafts:u-1:new")).toBe("我要提需求"));
  });

  it("慢缓存读取在 s-2 加载期间才返回时，s-2 完成后 sessionId 与提交目标不得错位到 s-1", async () => {
    let resolveCache!: (v: unknown) => void;
    let resolveSessions!: (v: unknown) => void;
    let resolveS2!: (v: unknown) => void;
    cache.data.set("drafts:u-1:s-1", "s-1 旧草稿");
    cache.data.set("drafts:u-1:s-2", "s-2 原草稿");
    cache.store.get.mockImplementation((k: string) => (k === "session:u-1" ? new Promise((r) => { resolveCache = r; }) : Promise.resolve(cache.data.get(k))));
    api.get.mockImplementation((u: string) => (u === "/business-query/sessions" ? new Promise((r) => { resolveSessions = r; }) : u === "/business-query/sessions/s-2" ? new Promise((r) => { resolveS2 = r; }) : never()));
    api.post.mockResolvedValue({ data: { run_id: "r-new", state: "queued" } });
    renderWithProbe(profileFor("u-1"));
    await act(async () => { resolveSessions(sessionsResponse(["s-2"])); });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-2"));
    await act(async () => { resolveCache({ v: 1, session_id: "s-1", runs: [run({ run_id: "r-1", answer: "s-1 迟到缓存" })] }); });
    expect(screen.queryByText("s-1 迟到缓存")).toBeNull();
    await act(async () => { resolveS2(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 服务端" })])); });
    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 服务端"));
    const dataCurrentAfterS2 = screen.getByTestId("sidebar-probe").getAttribute("data-current");
    const input = screen.getByLabelText("业务问题");
    await waitFor(() => expect(input).toHaveValue("s-2 原草稿"));
    await userEvent.clear(input);
    await userEvent.type(input, "发给谁");
    await userEvent.click(screen.getByTestId("business-query-submit"));
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    expect({ dataCurrentAfterS2, postedUrl: api.post.mock.calls[0]?.[0] }).toEqual({ dataCurrentAfterS2: "s-2", postedUrl: "/business-query/sessions/s-2/runs" });
  });

  it("缓存显示 s-1 且加载 s-2 期间，用户主动点击侧栏 s-1 应取消 s-2 切换并加载 s-1 服务端内容且发送可用", async () => {
    seed("u-1", "s-1", [run({ run_id: "r-1", answer: "s-1 缓存" })]);
    let resolveSessions!: (v: unknown) => void;
    let resolveS2!: (v: unknown) => void;
    let resolveS1!: (v: unknown) => void;
    api.get.mockImplementation((u: string) => {
      if (u === "/business-query/sessions") return new Promise((r) => { resolveSessions = r; });
      if (u === "/business-query/sessions/s-2") return new Promise((r) => { resolveS2 = r; });
      if (u === "/business-query/sessions/s-1") return new Promise((r) => { resolveS1 = r; });
      return never();
    });
    renderWithProbe(profileFor("u-1"));
    expect(await screen.findByTestId("business-query-answer")).toHaveTextContent("s-1 缓存");
    await act(async () => { resolveSessions(sessionsResponse(["s-2", "s-1"])); });
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-2"));
    await userEvent.click(screen.getByTestId("sidebar-pick-s-1"));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-1"));
    await act(async () => { resolveS2(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 迟到服务端" })])); });
    await act(async () => { resolveS1(snapshotResponse("s-1", [run({ run_id: "r-1", answer: "s-1 服务端" })])); });
    await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-1 服务端"));
    expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-1");
    expect(screen.queryByText("s-2 迟到服务端")).toBeNull();
    await userEvent.type(screen.getByLabelText("业务问题"), "继续聊");
    expect(screen.getByTestId("business-query-submit")).toBeEnabled();

    const s1GetsBefore = api.get.mock.calls.filter(([u]) => u === "/business-query/sessions/s-1").length;
    await userEvent.click(screen.getByTestId("sidebar-pick-s-1"));
    await new Promise((r) => setTimeout(r, 30));
    expect(api.get.mock.calls.filter(([u]) => u === "/business-query/sessions/s-1").length).toBe(s1GetsBefore);
  });

  describe.each([
    { cachedSession: "s-1", order: ["cache", "list", "detail"] as const },
    { cachedSession: "s-1", order: ["list", "cache", "detail"] as const },
    { cachedSession: "s-1", order: ["list", "detail", "cache"] as const },
    { cachedSession: "s-2", order: ["cache", "list", "detail"] as const },
    { cachedSession: "s-2", order: ["list", "cache", "detail"] as const },
    { cachedSession: "s-2", order: ["list", "detail", "cache"] as const },
  ])("冷启动乱序：$cachedSession 缓存，$order", ({ cachedSession, order }) => {
    it("侧栏当前会话、显示内容、草稿归属与提交地址一致", async () => {
      let resolveCache!: (v: unknown) => void;
      let resolveList!: (v: unknown) => void;
      let resolveDetail!: (v: unknown) => void;
      cache.data.set("drafts:u-1:s-1", "s-1 草稿");
      cache.data.set("drafts:u-1:s-2", "s-2 草稿");
      cache.store.get.mockImplementation((k: string) => (k === "session:u-1" ? new Promise((r) => { resolveCache = r; }) : Promise.resolve(cache.data.get(k))));
      api.get.mockImplementation((u: string) => {
        if (u === "/business-query/sessions") return new Promise((r) => { resolveList = r; });
        if (u === "/business-query/sessions/s-2") return new Promise((r) => { resolveDetail = r; });
        return never();
      });
      api.post.mockResolvedValue({ data: { run_id: "r-new", state: "queued" } });

      renderWithProbe(profileFor("u-1"));

      for (const step of order) {
        if (step === "cache") {
          await act(async () => {
            resolveCache({ v: 1, session_id: cachedSession, runs: [run({ run_id: "r-cache", answer: `${cachedSession} 缓存` })] });
          });
        } else if (step === "list") {
          await act(async () => {
            resolveList(sessionsResponse(["s-2", "s-1"]));
          });
          await waitFor(() => expect(api.get).toHaveBeenCalledWith("/business-query/sessions/s-2"));
        } else {
          await act(async () => {
            resolveDetail(snapshotResponse("s-2", [run({ run_id: "r-2", answer: "s-2 服务端" })]));
          });
        }
      }

      await waitFor(() => expect(screen.getByTestId("business-query-answer")).toHaveTextContent("s-2 服务端"));
      expect(screen.getByTestId("sidebar-probe")).toHaveAttribute("data-current", "s-2");
      const input = screen.getByLabelText("业务问题");
      await waitFor(() => expect(input).toHaveValue("s-2 草稿"));
      expect(cache.data.get("drafts:u-1:s-1")).toBe("s-1 草稿");

      await userEvent.clear(input);
      await userEvent.type(input, "新消息");
      await waitFor(() => expect(cache.data.get("drafts:u-1:s-2")).toBe("新消息"));
      expect(cache.data.get("drafts:u-1:s-1")).toBe("s-1 草稿");

      await userEvent.click(screen.getByTestId("business-query-submit"));
      await waitFor(() => expect(api.post).toHaveBeenCalled());
      expect(api.post.mock.calls[0]?.[0]).toBe("/business-query/sessions/s-2/runs");
    });
  });
});
