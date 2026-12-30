import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentLayout from "../app/agent/layout";
import AgentPage from "../app/agent/page";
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

function renderApp(profile: SessionProfile) {
  return render(
    <SessionContext.Provider value={profile}>
      <TicketSummaryContext.Provider value={ticketSummaryValue}>
        <AgentLayout><AgentPage /></AgentLayout>
      </TicketSummaryContext.Provider>
    </SessionContext.Provider>,
  );
}

function wrapApp(profile: SessionProfile) {
  return (
    <SessionContext.Provider value={profile}>
      <TicketSummaryContext.Provider value={ticketSummaryValue}>
        <AgentLayout><AgentPage /></AgentLayout>
      </TicketSummaryContext.Provider>
    </SessionContext.Provider>
  );
}

function parseCssVars(css: string, selector: string): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) return {};
  const vars: Record<string, string> = {};
  for (const line of match[1].split(";")) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (key.startsWith("--")) vars[key] = value;
  }
  return vars;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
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

describe("U1 返工 · 1. 切换用户 A→B→A 彻底清空并丢弃在途响应", () => {
  it("从 A 切到 B 再切回 A 时，同帧不残留旧用户内容，迟到响应被丢弃", async () => {
    const lateASnapshot = deferred<Response>();
    let currentUser = "u-a";
    let listCallCount = 0;

    server.use(
      http.get("/api/v1/business-query/sessions", () => {
        listCallCount += 1;
        if (currentUser === "u-a") {
          return HttpResponse.json({ data: { sessions: [makeSession("sa-1", "A的秘密对话")] }, meta: {} });
        }
        return HttpResponse.json({ data: { sessions: [makeSession("sb-1", "B的新对话")] }, meta: {} });
      }),
      http.get("/api/v1/business-query/sessions/sa-1", () => {
        if (listCallCount === 1) return HttpResponse.json({ data: { session_id: "sa-1", runs: [makeRun("ra-1", "A的问题", "A的回答内容")] }, meta: {} });
        return HttpResponse.json({ data: { session_id: "sa-1", runs: [makeRun("ra-2", "A重新加载", "A第二次回答")] }, meta: {} });
      }),
      http.get("/api/v1/business-query/sessions/sb-1", () => (
        HttpResponse.json({ data: { session_id: "sb-1", runs: [makeRun("rb-1", "B的问题", "B的回答内容")] }, meta: {} })
      )),
      http.get("/api/v1/business-query/sessions/sa-late", () => lateASnapshot.promise),
    );

    const view = renderApp(profileA);
    expect(await screen.findByText("A的回答内容")).toBeVisible();
    expect(screen.getByTestId("agent-sidebar-item")).toHaveTextContent("A的秘密对话");

    currentUser = "u-b";
    view.rerender(wrapApp(profileB));

    expect(screen.queryByText("A的秘密对话")).toBeNull();
    expect(screen.queryByText("A的回答内容")).toBeNull();

    expect(await screen.findByText("B的回答内容")).toBeVisible();
    expect(screen.getByTestId("agent-sidebar-item")).toHaveTextContent("B的新对话");

    await act(async () => {
      lateASnapshot.resolve(HttpResponse.json({ data: { session_id: "sa-late", runs: [makeRun("ra-late", "迟到", "迟到的A回答")] }, meta: {} }));
    });
    expect(screen.queryByText("迟到的A回答")).toBeNull();

    currentUser = "u-a";
    view.rerender(wrapApp(profileA));
    expect(screen.queryByText("B的新对话")).toBeNull();
    expect(screen.queryByText("B的回答内容")).toBeNull();
    expect(await screen.findByText("A第二次回答")).toBeVisible();
  });
});

describe("U1 返工 · 2. 列表接口错误表格驱动测试", () => {
  const cases: Array<{
    name: string;
    hasCache: boolean;
    handler: () => Response;
    expectCacheCleared: boolean;
    expectStaleAnswer: boolean;
    expectErrorText: string | RegExp;
  }> = [
    {
      name: "500 + 有缓存：清缓存并报错",
      hasCache: true,
      handler: () => HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "服务内部错误", details: [] } }, { status: 500 }),
      expectCacheCleared: true,
      expectStaleAnswer: false,
      expectErrorText: "服务内部错误",
    },
    {
      name: "500 + 无缓存：报错",
      hasCache: false,
      handler: () => HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "服务内部错误", details: [] } }, { status: 500 }),
      expectCacheCleared: true,
      expectStaleAnswer: false,
      expectErrorText: "服务内部错误",
    },
    {
      name: "403 + 有缓存：清缓存并报错",
      hasCache: true,
      handler: () => HttpResponse.json({ error: { code: "FORBIDDEN", message: "无权限访问", details: [] } }, { status: 403 }),
      expectCacheCleared: true,
      expectStaleAnswer: false,
      expectErrorText: "无权限访问",
    },
    {
      name: "403 + 无缓存：报错",
      hasCache: false,
      handler: () => HttpResponse.json({ error: { code: "FORBIDDEN", message: "无权限访问", details: [] } }, { status: 403 }),
      expectCacheCleared: true,
      expectStaleAnswer: false,
      expectErrorText: "无权限访问",
    },
    {
      name: "401 + 有缓存：清缓存并报错",
      hasCache: true,
      handler: () => HttpResponse.json({ error: { code: "UNAUTHENTICATED", message: "请先登录", details: [] } }, { status: 401 }),
      expectCacheCleared: true,
      expectStaleAnswer: false,
      expectErrorText: "请先登录",
    },
    {
      name: "401 + 无缓存：报错",
      hasCache: false,
      handler: () => HttpResponse.json({ error: { code: "UNAUTHENTICATED", message: "请先登录", details: [] } }, { status: 401 }),
      expectCacheCleared: true,
      expectStaleAnswer: false,
      expectErrorText: "请先登录",
    },
    {
      name: "网络失败 + 有缓存：保留缓存并显示离线提示",
      hasCache: true,
      handler: () => HttpResponse.error(),
      expectCacheCleared: false,
      expectStaleAnswer: true,
      expectErrorText: /本地缓存|无法读取历史会话/,
    },
    {
      name: "网络失败 + 无缓存：显示错误",
      hasCache: false,
      handler: () => HttpResponse.error(),
      expectCacheCleared: false,
      expectStaleAnswer: false,
      expectErrorText: /无法读取历史会话|无法连接/,
    },
  ];

  for (const tc of cases) {
    it(tc.name, async () => {
      if (tc.hasCache) {
        cache.data.set("session:u-a", {
          v: 1,
          user_id: "u-a",
          access_level: "operational",
          session_id: "s-cached",
          saved_at: new Date().toISOString(),
          runs: [makeRun("r-cached", "缓存问题", "旧的缓存回答")],
        });
      }
      server.use(
        http.get("/api/v1/business-query/sessions", () => tc.handler()),
      );

      renderApp(profileA);

      if (tc.expectStaleAnswer) {
        expect(await screen.findByText("旧的缓存回答")).toBeVisible();
        await waitFor(() => expect(screen.getByText(/无法连接业务查询服务，当前显示本地缓存/)).toBeVisible());
        expect(cache.data.has("session:u-a")).toBe(true);
      } else {
        await waitFor(() => expect(screen.getByTestId("error-state")).toBeVisible());
        expect(screen.getByTestId("error-state")).toHaveTextContent(tc.expectErrorText);
        expect(screen.queryByText("旧的缓存回答")).toBeNull();
        if (tc.expectCacheCleared) {
          await waitFor(() => expect(cache.data.has("session:u-a")).toBe(false));
        }
      }
    });
  }
});

describe("U1 返工 · 3. 前端首问截断按码点 40 字", () => {
  it("39 个 ASCII + 表情符号不被截断为孤立代理项", async () => {
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions: [] }, meta: {} })),
      http.post("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { session_id: "s-emoji" }, meta: {} }, { status: 201 })),
      http.post("/api/v1/business-query/sessions/s-emoji/runs", () => HttpResponse.json({ data: { run_id: "r-emoji", state: "planning" }, meta: {} }, { status: 202 })),
    );

    renderApp(profileA);
    await screen.findByTestId("agent-welcome");
    const question = `${"a".repeat(39)}😀多余内容`;
    await userEvent.type(screen.getByLabelText("业务问题"), `${question}{Enter}`);

    const item = await screen.findByTestId("agent-sidebar-item");
    const text = item.textContent ?? "";
    expect(text).toBe(`${"a".repeat(39)}😀`);
    expect(text.isWellFormed()).toBe(true);
    expect(Array.from(text)).toHaveLength(40);
  });
});

describe("U1 返工 · 4. 改名不改时间、顺序与分组，不插入不存在的会话", () => {
  it("历史弹窗中改名 3 天前的旧会话后，顺序和时间分组不变", async () => {
    const today = new Date().toISOString();
    const threeDaysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const sessions = [
      makeSession("s-1", "今天的对话", today),
      makeSession("s-2", "三天前的对话", threeDaysAgo),
    ];

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-1", () => HttpResponse.json({ data: { session_id: "s-1", runs: [makeRun("r-1", "今天问题", "今天回答")] }, meta: {} })),
      http.patch("/api/v1/business-query/sessions/s-2", async ({ request }) => {
        const body = await request.json() as { title: string };
        return HttpResponse.json({ data: { session_id: "s-2", title: body.title }, meta: {} });
      }),
    );

    renderApp(profileA);
    await screen.findByText("今天回答");

    await userEvent.click(screen.getByTestId("agent-history-open"));
    const rows = await screen.findAllByTestId("agent-history-row");
    await userEvent.click(within(rows[1]).getByRole("button", { name: "改名" }));
    const input = screen.getByLabelText("会话名称");
    await userEvent.clear(input);
    await userEvent.type(input, "改名后的旧对话{Enter}");

    await waitFor(() => {
      const items = screen.getAllByTestId("agent-sidebar-item");
      expect(items[0]).toHaveTextContent("今天的对话");
      expect(items[1]).toHaveTextContent("改名后的旧对话");
    });
    expect(screen.getByTestId("agent-sidebar-group-today")).toHaveTextContent("今天的对话");
    expect(screen.getByTestId("agent-sidebar-group-today")).not.toHaveTextContent("改名后的旧对话");
    expect(screen.getByTestId("agent-sidebar-group-earlier")).toHaveTextContent("改名后的旧对话");
  });
});

describe("U1 返工 · 5. theme.module.css 所有 --agent-* 对比度 ≥ 4.5:1", () => {
  it("浅色与深色主题的文字和角标对比度均不低于 4.5:1", () => {
    const cssPath = resolve(__dirname, "../features/agent-chat/settings/theme.module.css");
    const globalsPath = resolve(__dirname, "../app/globals.css");
    const css = readFileSync(cssPath, "utf8");
    const globalsVars = parseCssVars(readFileSync(globalsPath, "utf8"), ":root");
    const light: Record<string, string> = { "--surface": globalsVars["--surface"], ...parseCssVars(css, ".root") };
    const dark = parseCssVars(css, '.root[data-agent-theme="dark"]');

    const pairs: Array<[string, string, string]> = [
      ["正文", "--agent-text", "--agent-bg"],
      ["正文(表面)", "--agent-text", "--surface"],
      ["正文(侧栏)", "--agent-text", "--agent-sidebar-bg"],
      ["正文(悬停)", "--agent-text", "--agent-hover-bg"],
      ["正文(选中)", "--agent-text", "--agent-active-bg"],
      ["次要文字", "--agent-text-secondary", "--agent-bg"],
      ["次要文字(表面)", "--agent-text-secondary", "--surface"],
      ["次要文字(侧栏)", "--agent-text-secondary", "--agent-sidebar-bg"],
      ["次要文字(悬停)", "--agent-text-secondary", "--agent-hover-bg"],
      ["次要文字(选中)", "--agent-text-secondary", "--agent-active-bg"],
      ["弱化文字", "--agent-text-muted", "--agent-bg"],
      ["弱化文字(表面)", "--agent-text-muted", "--surface"],
      ["弱化文字(侧栏)", "--agent-text-muted", "--agent-sidebar-bg"],
      ["弱化文字(悬停)", "--agent-text-muted", "--agent-hover-bg"],
      ["弱化文字(选中)", "--agent-text-muted", "--agent-active-bg"],
      ["待处理文字(表面)", "--agent-pending", "--surface"],
      ["待处理文字(侧栏)", "--agent-pending", "--agent-sidebar-bg"],
      ["待处理文字(悬停)", "--agent-pending", "--agent-hover-bg"],
      ["待处理文字(选中)", "--agent-pending", "--agent-active-bg"],
      ["待处理角标", "--agent-pending-fg", "--agent-pending"],
      ["提示气泡", "--agent-tooltip-fg", "--agent-tooltip-bg"],
      ["危险文字", "--agent-danger", "--agent-danger-bg"],
      ["危险文字(表面)", "--agent-danger", "--surface"],
      ["危险文字(侧栏)", "--agent-danger", "--agent-sidebar-bg"],
      ["危险文字(白底)", "--agent-danger", "--agent-bg"],
      ["危险文字(悬停)", "--agent-danger", "--agent-hover-bg"],
      ["危险文字(选中)", "--agent-danger", "--agent-active-bg"],
      ["头像文字", "--agent-accent", "--agent-avatar-bg"],
    ];

    for (const [themeName, vars] of [["light", light], ["dark", dark]] as const) {
      for (const [label, fgKey, bgKey] of pairs) {
        const fg = vars[fgKey];
        const bg = vars[bgKey];
        expect(fg, `${themeName} 缺少 ${fgKey}`).toBeDefined();
        expect(bg, `${themeName} 缺少 ${bgKey}`).toBeDefined();
        const ratio = contrastRatio(fg, bg);
        expect(ratio, `${themeName} ${label} (${fgKey}:${fg} on ${bgKey}:${bg}) 对比度仅 ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

describe("U1 返工 · 6. 行菜单键盘焦点与回答进行中规则", () => {
  it("回车打开菜单后焦点进入菜单，方向键移动，Esc 关闭并归还焦点", async () => {
    const sessions = [makeSession("s-1", "当前对话"), makeSession("s-2", "另一个对话")];
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-1", () => HttpResponse.json({ data: { session_id: "s-1", runs: [makeRun("r-1", "问题", "回答")] }, meta: {} })),
    );

    renderApp(profileA);
    await screen.findByText("回答");

    const moreButtons = screen.getAllByTestId("agent-sidebar-more");
    moreButtons[0].focus();
    await userEvent.keyboard("{Enter}");

    const menu = await screen.findByTestId("agent-sidebar-menu");
    const items = within(menu).getAllByRole("menuitem");
    await waitFor(() => expect(document.activeElement).toBe(items[0]));

    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(items[1]);

    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(items[0]);

    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("agent-sidebar-menu")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(moreButtons[0]));
  });

  it("回答进行中：当前对话允许改名、禁用删除并有说明；其他对话允许改名和删除", async () => {
    const sessions = [makeSession("s-1", "当前对话"), makeSession("s-2", "另一个对话")];
    let emitStream: ((event: { seq: number; type: string; data: Record<string, unknown> }) => void) | null = null;
    stream.fn.mockImplementation(async (options: { onEvent: typeof emitStream }) => {
      emitStream = options.onEvent;
    });

    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-1", () => HttpResponse.json({ data: { session_id: "s-1", runs: [makeRun("r-1", "旧问题", "旧回答")] }, meta: {} })),
      http.post("/api/v1/business-query/sessions/s-1/runs", () => HttpResponse.json({ data: { run_id: "r-live", state: "planning" }, meta: {} }, { status: 202 })),
    );

    renderApp(profileA);
    await screen.findByTestId("page-agent");
    await userEvent.type(screen.getByLabelText("业务问题"), "正在进行的问题{Enter}");
    await waitFor(() => expect(emitStream).not.toBeNull());

    const moreButtons = screen.getAllByTestId("agent-sidebar-more");
    await userEvent.click(moreButtons[0]);
    const currentMenu = await screen.findByTestId("agent-sidebar-menu");
    const currentItems = within(currentMenu).getAllByRole("menuitem");
    expect(currentItems[0]).toBeEnabled();
    expect(currentItems[1]).toBeDisabled();
    expect(screen.getByTestId("agent-sidebar-menu-busy-hint")).toHaveTextContent(/进行中/);
    await userEvent.keyboard("{Escape}");

    await userEvent.click(moreButtons[1]);
    const otherMenu = await screen.findByTestId("agent-sidebar-menu");
    const otherItems = within(otherMenu).getAllByRole("menuitem");
    expect(otherItems[0]).toBeEnabled();
    expect(otherItems[1]).toBeEnabled();

    act(() => {
      emitStream?.({ seq: 2, type: "completed", data: { state: "completed" } });
    });
  });
});

describe("U1 返工 · 8. session 与 intent=ticket 共存及历史弹窗轮数", () => {
  it("地址同时有 session 和 intent=ticket 时以 session 为准", async () => {
    const sessions = [makeSession("s-1", "默认对话"), makeSession("s-2", "目标对话")];
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-2", () => HttpResponse.json({ data: { session_id: "s-2", runs: [makeRun("r-2", "目标问题", "目标回答内容")] }, meta: {} })),
    );

    window.history.replaceState({}, "", "/agent?session=s-2&intent=ticket");
    renderApp(profileA);

    expect(await screen.findByText("目标回答内容")).toBeVisible();
    expect(window.location.search).toBe("");
  });

  it("历史弹窗在不知道轮数时不显示 0 轮", async () => {
    const sessions = [makeSession("s-1", "已知标题对话")];
    server.use(
      http.get("/api/v1/business-query/sessions", () => HttpResponse.json({ data: { sessions }, meta: {} })),
      http.get("/api/v1/business-query/sessions/s-1", () => HttpResponse.json({ data: { session_id: "s-1", runs: [makeRun("r-1", "问题", "回答")] }, meta: {} })),
    );

    renderApp(profileA);
    await screen.findByText("回答");

    await userEvent.click(screen.getByTestId("agent-history-open"));
    const item = await screen.findByTestId("agent-history-item");
    expect(item).not.toHaveTextContent("0 轮");
  });
});
