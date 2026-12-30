import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentTicketsPage from "../app/agent/tickets/page";
import { AgentTicketNewForm } from "../components/agent/agent-ticket-new-form";
import { TicketAttachmentsUploader, type TicketUploadItem } from "../components/agent/ticket-attachments-uploader";
import { TicketNotificationsPanel } from "../components/agent/ticket-notifications-panel";
import { SessionContext } from "../lib/session-context";
import { TestTicketSummaryProvider } from "./helpers/ticket-summary-provider";
import type { SessionProfile } from "../lib/session";

const navMock = vi.hoisted(() => ({ push: vi.fn() }));
const streamMock = vi.hoisted(() => ({
  handlers: null as null | {
    onEvent: (event: { ticket_id: string; ticket_no: string | null; display_status: string; updated_at: string }) => void;
    onOpen?: () => void;
    onRetry?: () => void;
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: navMock.push }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("../lib/agent-tickets-stream", () => ({
  followTicketsStream: vi.fn((options) => {
    streamMock.handlers = options;
    options.onOpen?.();
    return new Promise<void>(() => {});
  }),
}));

const profile: SessionProfile = {
  id: "u-1",
  username: "staff",
  display_name: "员工",
  role_keys: ["qita"],
  surface_roles: ["qita"],
  surface_scope: "general",
  surface_sections: ["business-query"],
  module_keys: [],
};

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});

afterEach(() => {
  server.resetHandlers();
  streamMock.handlers = null;
  navMock.push.mockClear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(() => {
  server.close();
});

function makeSummary(overrides: Record<string, unknown> = {}) {
  return {
    data: {
      action_required: 2,
      unread: 3,
      worker: {
        online: true,
        last_seen_at: "2026-12-30T10:00:00.000Z",
        current_ticket_no: null,
        queue_length: 0,
      },
      enabled: true,
      can_create: true,
      ...overrides,
    },
    meta: {},
  };
}

function makeItem(overrides: Record<string, unknown> = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    ticket_no: "T-0061",
    source: "web",
    requester_id: "u-1",
    requester_name: "张三",
    title: "调整销售单列宽",
    module: "sales",
    page_path: "/sales/orders",
    visibility: "normal",
    redacted: false,
    display_status: "building",
    display_label: "修改中",
    reverted_by_ticket_no: null,
    created_at: "2026-12-30T09:00:00.000Z",
    updated_at: "2026-12-30T09:59:00.000Z",
    ...overrides,
  };
}

function renderList() {
  return render(
    <SessionContext.Provider value={profile}>
      <TestTicketSummaryProvider>
        <AgentTicketsPage />
      </TestTicketSummaryProvider>
    </SessionContext.Provider>,
  );
}

function parseHexToRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function parseCssVars(block: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    vars[match[1]] = match[2].trim();
  }
  return vars;
}

describe("U4 返工项回归", () => {
  it("1. 待办首次加载失败显示 alert 与重试，不影响下方列表；重试恢复后消失", async () => {
    let todoCalls = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ action_required: 1 }))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          todoCalls += 1;
          if (todoCalls === 1) {
            return HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "boom" } }, { status: 500 });
          }
          return HttpResponse.json({
            data: {
              items: [makeItem({ id: "todo-1", ticket_no: "T-0101", title: "恢复后的待办", display_status: "awaiting_acceptance" })],
              next_cursor: null,
            },
            meta: {},
          });
        }
        return HttpResponse.json({
          data: { items: [makeItem({ id: "m-1", title: "下方正常工单" })], next_cursor: null },
          meta: {},
        });
      }),
    );

    renderList();
    expect(await screen.findByText("下方正常工单")).toBeVisible();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("待处理的工单没有加载出来");

    await userEvent.click(within(alert).getByRole("button", { name: "重试" }));
    expect(await screen.findByText("恢复后的待办")).toBeVisible();
    expect(screen.queryByText("待处理的工单没有加载出来")).toBeNull();
  });

  it("1. 已有待办时静默刷新失败保留旧内容并显示 alert，恢复后消失", async () => {
    let todoCalls = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ action_required: 1 }))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          todoCalls += 1;
          if (todoCalls === 2) {
            return HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "boom" } }, { status: 500 });
          }
          return HttpResponse.json({
            data: {
              items: [makeItem({ id: "todo-keep", ticket_no: "T-0102", title: "保留的旧待办", display_status: "needs_info" })],
              next_cursor: null,
            },
            meta: {},
          });
        }
        return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
      }),
    );

    renderList();
    expect(await screen.findByText("保留的旧待办")).toBeVisible();

    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "todo-keep",
        ticket_no: "T-0102",
        display_status: "needs_info",
        updated_at: "2026-12-30T10:05:00.000Z",
      });
    });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("待处理的工单没有加载出来");
    expect(screen.getByText("保留的旧待办")).toBeVisible();

    await userEvent.click(within(alert).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByText("待处理的工单没有加载出来")).toBeNull());
    expect(screen.getByText("保留的旧待办")).toBeVisible();
  });

  it("2. 待办超过 50 条时标题显示汇总真实总数，展开后支持加载更多并去重且静默刷新不丢行", async () => {
    const page1 = Array.from({ length: 50 }, (_, idx) =>
      makeItem({
        id: `todo-${idx + 1}`,
        ticket_no: `T-${String(idx + 1).padStart(4, "0")}`,
        title: `待办工单 ${idx + 1}`,
        display_status: "awaiting_acceptance",
      }),
    );
    const page2 = [
      page1[49],
      ...Array.from({ length: 5 }, (_, idx) =>
        makeItem({
          id: `todo-${51 + idx}`,
          ticket_no: `T-${String(51 + idx).padStart(4, "0")}`,
          title: `待办工单 ${51 + idx}`,
          display_status: "needs_info",
        }),
      ),
    ];

    let todoRequestCount = 0;

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ action_required: 55 }))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        const url = new URL(request.url);
        if (url.searchParams.get("scope") === "action_required") {
          todoRequestCount += 1;
          const cursor = url.searchParams.get("cursor");
          if (!cursor) {
            return HttpResponse.json({ data: { items: page1, next_cursor: "cursor-50" }, meta: {} });
          }
          return HttpResponse.json({ data: { items: page2, next_cursor: null }, meta: {} });
        }
        return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
      }),
    );

    renderList();
    const section = await screen.findByTestId("ticket-action-required-section");
    expect(within(section).getByRole("heading", { name: /等你处理/ })).toHaveTextContent("55");
    expect(within(section).queryByRole("button", { name: "查看全部 50 条" })).toBeNull();

    await userEvent.click(within(section).getByRole("button", { name: /查看全部/ }));
    const loadMoreBtn = await within(section).findByRole("button", { name: "加载更多" });
    await userEvent.click(loadMoreBtn);

    await waitFor(() => {
      expect(within(section).getAllByTestId("ticket-action-required-item")).toHaveLength(55);
    });
    expect(within(section).getByText("待办工单 55")).toBeVisible();

    const requestsBefore = todoRequestCount;
    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "todo-55",
        ticket_no: "T-0055",
        display_status: "needs_info",
        updated_at: "2026-12-30T10:10:00.000Z",
      });
      await new Promise((r) => setTimeout(r, 700));
    });

    await waitFor(() => expect(todoRequestCount).toBeGreaterThanOrEqual(requestsBefore + 2));
    await waitFor(() => {
      expect(within(section).getAllByTestId("ticket-action-required-item")).toHaveLength(55);
    });
    expect(within(section).getByText("待办工单 55")).toBeVisible();
  });

  it("2. 汇总暂时取不到时标题显示已取条数加 +", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () =>
        HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "down" } }, { status: 500 }),
      ),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({
            data: {
              items: [
                makeItem({ id: "t-1", ticket_no: "T-0001", title: "待办一", display_status: "needs_info" }),
                makeItem({ id: "t-2", ticket_no: "T-0002", title: "待办二", display_status: "awaiting_acceptance" }),
              ],
              next_cursor: "cursor-2",
            },
            meta: {},
          });
        }
        return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
      }),
    );

    renderList();
    const section = await screen.findByTestId("ticket-action-required-section");
    expect(within(section).getByRole("heading", { name: /等你处理/ })).toHaveTextContent("2+");
  });

  it("3. 整行点击：有文字选区不跳转，Ctrl/Meta/Shift/中键在新标签打开且不劫持当前页", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ action_required: 0 }))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        return HttpResponse.json({
          data: {
            items: [makeItem({ id: "row-1", ticket_no: "T-0301", title: "可点击整行工单" })],
            next_cursor: null,
          },
          meta: {},
        });
      }),
    );

    renderList();
    const row = await screen.findByTestId("ticket-row");
    const ticketNoCell = within(row).getByText("T-0301");
    const link = within(row).getByRole("link", { name: "可点击整行工单" });
    const linkClickSpy = vi.fn((event: MouseEvent) => event.preventDefault());
    link.addEventListener("click", linkClickSpy);

    const getSelectionSpy = vi.spyOn(window, "getSelection").mockReturnValue({
      toString: () => "已选中文字",
    } as Selection);
    fireEvent.click(ticketNoCell);
    expect(linkClickSpy).toHaveBeenCalledTimes(0);
    getSelectionSpy.mockReturnValue({ toString: () => "" } as Selection);

    fireEvent.click(ticketNoCell, { ctrlKey: true });
    fireEvent.click(ticketNoCell, { metaKey: true });
    fireEvent.click(ticketNoCell, { shiftKey: true });
    fireEvent(ticketNoCell, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    expect(linkClickSpy).toHaveBeenCalledTimes(0);
    expect(openSpy).toHaveBeenCalledTimes(4);
    expect(openSpy).toHaveBeenCalledWith(link.getAttribute("href"), "_blank", "noopener,noreferrer");

    fireEvent.click(ticketNoCell);
    expect(linkClickSpy).toHaveBeenCalledTimes(1);
  });

  it("4. 浅色与深色模式下提示条及新增文字变量对比度不低于 4.5:1，且不改动 --agent-pending", () => {
    const themeCss = readFileSync(
      resolve(__dirname, "../features/agent-chat/settings/theme.module.css"),
      "utf8",
    );
    const listCss = readFileSync(
      resolve(__dirname, "../components/agent/agent-tickets-list.module.css"),
      "utf8",
    );

    const lightMatch = themeCss.match(/\.root\s*\{([^}]*)\}/);
    const darkMatch = themeCss.match(/\.root\[data-agent-theme="dark"\]\s*\{([^}]*)\}/);
    expect(lightMatch).toBeTruthy();
    expect(darkMatch).toBeTruthy();

    const lightVars = parseCssVars(lightMatch![1]);
    const darkVars = parseCssVars(darkMatch![1]);

    expect(contrastRatio(lightVars["--agent-pending"], lightVars["--agent-bg"])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(lightVars["--agent-pending"], lightVars["--agent-sidebar-bg"])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(lightVars["--agent-pending"], lightVars["--agent-hover-bg"])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(lightVars["--agent-pending"], lightVars["--agent-active-bg"])).toBeGreaterThanOrEqual(4.5);
    expect(darkVars["--agent-pending"]).toBe("#f0b35c");

    const warningBannerMatch = listCss.match(/\.bannerWarning\s*\{([^}]*)\}/);
    expect(warningBannerMatch).toBeTruthy();
    expect(warningBannerMatch![1]).not.toContain("--agent-pending");

    const warningFgMatch = warningBannerMatch![1].match(/(?:^|[\s;])color:\s*var\((--[a-z0-9-]+)/i);
    expect(warningFgMatch).toBeTruthy();
    const warningFgVar = warningFgMatch![1];

    expect(contrastRatio(lightVars[warningFgVar], lightVars["--agent-warning-bg"])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkVars[warningFgVar], darkVars["--agent-warning-bg"])).toBeGreaterThanOrEqual(4.5);

    const pairs: Array<[string, string]> = [
      ["--agent-text", "--agent-bg"],
      ["--agent-text-secondary", "--agent-bg"],
      ["--agent-text-muted", "--agent-bg"],
      ["--agent-accent", "--agent-bg"],
      ["--agent-danger", "--agent-bg"],
      ["--agent-accent", "--agent-info-bg"],
      ["--agent-danger", "--agent-danger-bg"],
      ["--agent-text-secondary", "--agent-sidebar-bg"],
      ["--agent-text-muted", "--agent-sidebar-bg"],
    ];
    for (const [fg, bg] of pairs) {
      expect(contrastRatio(lightVars[fg], lightVars[bg]), `light ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(darkVars[fg], darkVars[bg]), `dark ${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("5. 相对时间每分钟只用一个定时器更新，隐藏时停止，恢复可见立即更新，卸载时清除", async () => {
    vi.useFakeTimers();
    const start = new Date("2026-12-30T10:00:00.000Z");
    vi.setSystemTime(start);

    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ action_required: 0 }))),
      http.get("/api/v1/business-query/tickets", ({ request }) => {
        if (new URL(request.url).searchParams.get("scope") === "action_required") {
          return HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} });
        }
        return HttpResponse.json({
          data: {
            items: [makeItem({ id: "time-1", title: "时间测试工单", updated_at: "2026-12-30T09:59:00.000Z" })],
            next_cursor: null,
          },
          meta: {},
        });
      }),
    );

    const hiddenSpy = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const { unmount } = renderList();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(screen.getByText("1 分钟前")).toBeVisible();
    const intervalCallsBefore = setIntervalSpy.mock.calls.filter(([, ms]) => ms === 60_000).length;
    expect(intervalCallsBefore).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(screen.getByText("3 分钟前")).toBeVisible();

    hiddenSpy.mockReturnValue(true);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(clearIntervalSpy).toHaveBeenCalled();

    const clearsBeforeResume = clearIntervalSpy.mock.calls.length;
    vi.setSystemTime(new Date("2026-12-30T10:15:00.000Z"));
    hiddenSpy.mockReturnValue(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(screen.getByText("16 分钟前")).toBeVisible();

    unmount();
    expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(clearsBeforeResume);
  });

  it("6. 附件上传中与已上传使用 role=status，失败使用 role=alert", () => {
    const dummyFile = new File(["abc"], "a.png", { type: "image/png" });
    const items: TicketUploadItem[] = [
      { localId: "1", file: dummyFile, name: "uploading.png", size: 3, status: "uploading" },
      { localId: "2", file: dummyFile, name: "ok.png", size: 3, status: "uploaded", attachmentId: "att-1" },
      { localId: "3", file: dummyFile, name: "fail.png", size: 3, status: "failed", error: "网络错误" },
    ];

    render(<TicketAttachmentsUploader items={items} onChange={() => {}} />);

    const uploadingText = screen.getByText(/上传中/);
    expect(uploadingText.closest("[role='status']")).not.toBeNull();
    expect(screen.getByText("已上传").closest("[role='status']")).not.toBeNull();
    expect(screen.getByText("网络错误").closest("[role='alert']")).not.toBeNull();
  });

  it("7. 通知按钮为轻量文字按钮且保留未读数；手动填写页模块使用 Radix Select 且提交结构不变", async () => {
    let submittedBody: Record<string, unknown> | null = null;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => HttpResponse.json(makeSummary({ unread: 5 }))),
      http.post("/api/v1/business-query/tickets", async ({ request }) => {
        submittedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ data: { id: "tk-new" }, meta: {} }, { status: 201 });
      }),
    );

    const { unmount } = render(<TicketNotificationsPanel unreadCount={5} canLoad={false} />);
    const notifBtn = screen.getByTestId("ticket-notifications-button");
    expect(notifBtn).toHaveClass("ui-button-ghost");
    expect(notifBtn).not.toHaveClass("ui-button-secondary");
    expect(screen.getByTestId("ticket-notifications-badge")).toHaveTextContent("5");
    unmount();

    render(
      <SessionContext.Provider value={profile}>
        <TestTicketSummaryProvider>
          <AgentTicketNewForm />
        </TestTicketSummaryProvider>
      </SessionContext.Provider>,
    );

    const moduleTrigger = await screen.findByLabelText("模块");
    expect(moduleTrigger.tagName.toLowerCase()).toBe("button");
    expect(moduleTrigger.getAttribute("role")).toBe("combobox");

    await userEvent.type(screen.getByLabelText("需求描述"), "测试不指定模块");
    await userEvent.click(screen.getByRole("button", { name: "提交需求" }));

    await waitFor(() => expect(navMock.push).toHaveBeenCalledWith("/agent/tickets/tk-new"));
    expect(submittedBody).not.toHaveProperty("module");
  });
});
