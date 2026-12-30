import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentTicketNewForm } from "../components/agent/agent-ticket-new-form";
import { AgentTicketsList } from "../components/agent/agent-tickets-list";
import { AgentToolbar } from "../components/agent/agent-toolbar";
import { TicketAttachmentsUploader, type TicketUploadItem } from "../components/agent/ticket-attachments-uploader";
import { AppShell } from "../components/layout/app-shell";
import {
  sanitizeFromPath,
  validateTicketAttachmentFile,
} from "../lib/agent-tickets";
import type { SessionProfile } from "../lib/session";
import { SessionContext } from "../lib/session-context";
import { useState } from "react";
import { apiOk, callsTo, stubApi } from "./helpers/api-stub";
import { TestTicketSummaryProvider } from "./helpers/ticket-summary-provider";

const navMock = vi.hoisted(() => ({
  push: vi.fn(),
  pathname: "/",
  searchParams: new URLSearchParams(),
}));

const streamMock = vi.hoisted(() => ({
  handlers: null as null | { onEvent: (event: unknown) => void },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: navMock.push }),
  useSearchParams: () => navMock.searchParams,
  usePathname: () => navMock.pathname,
}));

vi.mock("../lib/agent-tickets-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/agent-tickets-stream")>();
  return {
    ...actual,
    followTicketsStream: (options: { onEvent: (event: unknown) => void }) => {
      streamMock.handlers = options;
      return new Promise<void>(() => {});
    },
  };
});

vi.mock("../lib/agent-cache-idb", () => ({
  openAgentCacheStore: () => ({
    get: vi.fn(),
    set: vi.fn(),
    delete: vi.fn(),
    clear: vi.fn(),
    keys: vi.fn().mockResolvedValue([]),
  }),
}));

const profileA: SessionProfile = {
  id: "u-a",
  username: "alice",
  display_name: "甲员工",
  role_keys: ["qita"],
  surface_roles: ["qita"],
  surface_scope: "general",
  surface_sections: ["dashboard", "business-query", "account"],
  module_keys: ["sales"],
};

const server = setupServer();

function summaryJson(overrides?: { enabled?: boolean; can_create?: boolean; online?: boolean; action_required?: number }) {
  return HttpResponse.json({
    data: {
      action_required: overrides?.action_required ?? 2,
      worker: {
        online: overrides?.online ?? true,
        last_seen_at: "2026-12-30T10:00:00.000Z",
        current_ticket_no: null,
        queue_length: 0,
      },
      enabled: overrides?.enabled ?? true,
      can_create: overrides?.can_create ?? true,
    },
    meta: {},
  });
}

function renderNewForm() {
  return render(
    <SessionContext.Provider value={profileA}>
      <TestTicketSummaryProvider>
        <AgentTicketNewForm />
      </TestTicketSummaryProvider>
    </SessionContext.Provider>,
  );
}

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  navMock.push.mockReset();
  navMock.pathname = "/agent/tickets";
  navMock.searchParams = new URLSearchParams();
  streamMock.handlers = null;
  sessionStorage.clear();
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
});
afterEach(() => {
  server.resetHandlers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => server.close());

describe("T11 返工 1: summary context 唯一读取", () => {
  it("无 context 时 AgentToolbar 不发 summary 请求且不显示提需求入口", async () => {
    let summaryCalls = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => {
        summaryCalls += 1;
        return summaryJson({ enabled: true, can_create: true });
      }),
    );

    render(<AgentToolbar busy={false} onNewConversation={() => {}} onOpenHistory={() => {}} />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(summaryCalls).toBe(0);
    expect(screen.queryByTestId("agent-tickets-new-link")).toBeNull();
  });

  it("AppShell 只请求一次 summary，同时供给角标、工具栏与工单中心，SSE 触发即时刷新", async () => {
    let summaryCount = 0;
    const calls = stubApi((url) => {
      if (url.endsWith("/auth/me")) {
        return apiOk(profileA);
      }
      if (url.includes("/business-query/tickets/summary")) {
        summaryCount += 1;
        return apiOk({
          action_required: summaryCount === 1 ? 3 : 8,
          worker: { online: true, last_seen_at: null, current_ticket_no: null, queue_length: 0 },
          enabled: true,
          can_create: true,
        });
      }
      if (url.includes("/business-query/tickets?")) {
        return apiOk({ items: [], next_cursor: null });
      }
      return apiOk({});
    });

    render(
      <AppShell>
        <AgentToolbar busy={false} onNewConversation={() => {}} onOpenHistory={() => {}} />
        <AgentTicketsList />
      </AppShell>,
    );

    await screen.findByTestId("agent-tickets-badge");
    await screen.findByTestId("agent-tickets-new-link");
    await screen.findByTestId("ticket-create-link");
    expect(callsTo(calls, "/business-query/tickets/summary")).toHaveLength(1);
    expect(screen.getByTestId("agent-tickets-badge").textContent).toBe("3");

    await act(async () => {
      streamMock.handlers?.onEvent({
        ticket_id: "t-1",
        ticket_no: "T-0001",
        display_status: "awaiting_acceptance",
        updated_at: "2026-12-30T10:05:00.000Z",
      });
      await new Promise((r) => setTimeout(r, 600));
    });

    await waitFor(() => expect(screen.getByTestId("agent-tickets-badge").textContent).toBe("8"));
    expect(callsTo(calls, "/business-query/tickets/summary")).toHaveLength(2);
  });
});

describe("T11 返工 2 & 3: 附件大小边界与扩展名/MIME 一致性", () => {
  it("恰好 20 MB 的文件允许上传，超过 20 MB 拒绝", () => {
    const exact = new File(["x"], "exact.pdf", { type: "application/pdf" });
    Object.defineProperty(exact, "size", { value: 20 * 1024 * 1024 });
    expect(validateTicketAttachmentFile(exact)).toBeNull();

    const over = new File(["x"], "over.pdf", { type: "application/pdf" });
    Object.defineProperty(over, "size", { value: 20 * 1024 * 1024 + 1 });
    expect(validateTicketAttachmentFile(over)).toMatch(/20\s*MB/);
  });

  it("扩展名与 MIME 都已知且矛盾时拒绝；空 MIME 或 application/octet-stream 按扩展名判断", () => {
    const mismatch = new File(["x"], "report.pdf", { type: "image/png" });
    expect(validateTicketAttachmentFile(mismatch)).toMatch(/不支持/);

    const emptyMime = new File(["x"], "report.pdf", { type: "" });
    expect(validateTicketAttachmentFile(emptyMime)).toBeNull();

    const octetMime = new File(["x"], "sheet.xlsx", { type: "application/octet-stream" });
    expect(validateTicketAttachmentFile(octetMime)).toBeNull();

    const badExtWithOctet = new File(["x"], "run.exe", { type: "application/octet-stream" });
    expect(validateTicketAttachmentFile(badExtWithOctet)).toMatch(/不支持/);
  });
});

describe("T11 返工 4: 财务工单可见范围提示", () => {
  it("相关页面以 /finance 开头、模块选财务或勾选涉及金额时显示提示", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryJson()),
    );

    const hint = "将按财务工单处理，正文只有你、老板和财务能看到";
    renderNewForm();

    const pageInput = await screen.findByLabelText("相关页面");
    const moduleSelect = screen.getByLabelText("模块");
    const checkbox = screen.getByLabelText("涉及金额或财务数据");

    expect(screen.queryByText(hint)).toBeNull();

    await userEvent.type(pageInput, "/finance/ledgers");
    expect(screen.getByText(hint)).toBeVisible();
    await userEvent.clear(pageInput);
    expect(screen.queryByText(hint)).toBeNull();

    await userEvent.click(moduleSelect);
    await userEvent.click(await screen.findByRole("option", { name: "财务" }));
    expect(screen.getByText(hint)).toBeVisible();
    await userEvent.click(moduleSelect);
    await userEvent.click(await screen.findByRole("option", { name: "不指定" }));
    expect(screen.queryByText(hint)).toBeNull();

    await userEvent.click(checkbox);
    expect(screen.getByText(hint)).toBeVisible();
  });
});

describe("T11 返工 5 & 6: ?from 校验、300 字符上限与输入法组词", () => {
  it("?from 先解码再校验：解码失败、反斜杠、控制字符、连续斜杠、协议、超过 300 字符均拒绝", () => {
    expect(sanitizeFromPath("%E0%A4%A")).toBe("");
    expect(sanitizeFromPath("%2F%2Fevil.example")).toBe("");
    expect(sanitizeFromPath("/a%5Cb")).toBe("");
    expect(sanitizeFromPath("/a%0Ab")).toBe("");
    expect(sanitizeFromPath("/a//b")).toBe("");
    expect(sanitizeFromPath("/javascript:alert(1)")).toBe("");
    expect(sanitizeFromPath(`/${"a".repeat(300)}`)).toBe("");
    expect(sanitizeFromPath(`/${"a".repeat(299)}`)).toBe(`/${"a".repeat(299)}`);
    expect(sanitizeFromPath("%2Fsales%2Forders")).toBe("/sales/orders");
  });

  it("相关页面输入框限制 300 字符，中文输入法组词时按回车不提交", async () => {
    let submitCalls = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryJson()),
      http.post("/api/v1/business-query/tickets", () => {
        submitCalls += 1;
        return HttpResponse.json({ data: { id: "tk-1" }, meta: {} }, { status: 201 });
      }),
    );

    renderNewForm();
    const pageInput = (await screen.findByLabelText("相关页面")) as HTMLInputElement;
    expect(pageInput.maxLength).toBe(300);

    await userEvent.type(screen.getByLabelText("需求描述"), "中文输入测试");
    fireEvent.keyDown(pageInput, { key: "Enter", isComposing: true });
    expect(submitCalls).toBe(0);
  });
});

describe("T11 返工 7: 上传失败无英文提示、移除与卸载中止请求", () => {
  it("上传失败无 error.message 时提示不含英文", async () => {
    server.use(
      http.post("/api/v1/attachments", () => new HttpResponse("bad gateway", { status: 502 })),
    );

    function Harness() {
      const [items, setItems] = useState<TicketUploadItem[]>([]);
      return <TicketAttachmentsUploader items={items} onChange={setItems} />;
    }

    render(<Harness />);
    const input = screen.getByTestId("ticket-attachment-input");
    await userEvent.upload(input, new File(["a"], "a.pdf", { type: "application/pdf" }));

    await waitFor(() => expect(screen.getByText(/附件上传失败/)).toBeVisible());
    const text = screen.getByText(/附件上传失败/).textContent ?? "";
    expect(text).not.toMatch(/[A-Za-z]/);
  });

  it("移除上传中附件和卸载组件时都会中止 fetch 请求", async () => {
    const signals: AbortSignal[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise<Response>(() => {});
    });

    function Harness() {
      const [items, setItems] = useState<TicketUploadItem[]>([]);
      return <TicketAttachmentsUploader items={items} onChange={setItems} />;
    }

    const view = render(<Harness />);
    const input = screen.getByTestId("ticket-attachment-input");
    await userEvent.upload(input, [
      new File(["1"], "one.pdf", { type: "application/pdf" }),
      new File(["2"], "two.pdf", { type: "application/pdf" }),
    ]);
    await waitFor(() => expect(signals).toHaveLength(2));
    expect(signals[0].aborted).toBe(false);
    expect(signals[1].aborted).toBe(false);

    await userEvent.click(screen.getByRole("button", { name: "移除 one.pdf" }));
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);

    view.unmount();
    expect(signals[1].aborted).toBe(true);
  });
});

describe("T11 返工 8: 手机端标签与搜索按钮触控高度", () => {
  it("移动端 media query 中 .tab 与 .searchForm button 的 min-height 不小于 44px", () => {
    const css = readFileSync(
      resolve(__dirname, "../components/agent/agent-tickets.module.css"),
      "utf8",
    );
    const mobileIdx = css.indexOf("@media (max-width: 720px)");
    expect(mobileIdx).toBeGreaterThanOrEqual(0);
    const mobileCss = css.slice(mobileIdx);
    expect(mobileCss).toMatch(/\.tab\s*\{[^}]*min-height:\s*(4[4-9]|[5-9]\d|\d{3,})px/);
    expect(mobileCss).toMatch(/\.searchForm\s+button\s*\{[^}]*min-height:\s*(4[4-9]|[5-9]\d|\d{3,})px/);
  });
});

describe("T11 返工 9: 同一帧内连点两次提交", () => {
  it("同一帧内同步触发两次点击提交只发 1 次请求", async () => {
    let calls = 0;
    let resolveSubmit!: (res: Response) => void;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryJson()),
      http.post("/api/v1/business-query/tickets", () => {
        calls += 1;
        return new Promise<Response>((resolve) => {
          resolveSubmit = resolve;
        });
      }),
    );

    renderNewForm();
    await userEvent.type(await screen.findByLabelText("需求描述"), "同帧连点");
    const submitBtn = screen.getByRole("button", { name: "提交需求" });

    act(() => {
      fireEvent.click(submitBtn);
      fireEvent.click(submitBtn);
    });

    await waitFor(() => expect(calls).toBe(1));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(calls).toBe(1);
    resolveSubmit(HttpResponse.json({ data: { id: "tk-sync" }, meta: {} }, { status: 201 }));
    await waitFor(() => expect(navMock.push).toHaveBeenCalledWith("/agent/tickets/tk-sync"));
  });
});
