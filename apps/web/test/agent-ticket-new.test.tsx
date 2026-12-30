import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { AgentTicketNewForm } from "../components/agent/agent-ticket-new-form";
import { AgentTicketsList } from "../components/agent/agent-tickets-list";
import { clearPrivateData } from "../features/agent-chat/chat/drafts";
import type { SessionProfile } from "../lib/session";
import { SessionContext } from "../lib/session-context";
import { TestTicketSummaryProvider } from "./helpers/ticket-summary-provider";

const navMock = vi.hoisted(() => ({
  push: vi.fn(),
  searchParams: new URLSearchParams(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: navMock.push }),
  useSearchParams: () => navMock.searchParams,
}));

vi.mock("../lib/agent-tickets-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/agent-tickets-stream")>();
  return {
    ...actual,
    followTicketsStream: () => new Promise<void>(() => {}),
  };
});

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

const profileB: SessionProfile = {
  id: "u-b",
  username: "bob",
  display_name: "乙员工",
  role_keys: ["qita"],
  surface_roles: ["qita"],
  surface_scope: "general",
  surface_sections: ["dashboard", "business-query", "account"],
  module_keys: ["sales"],
};

const server = setupServer();

function summaryResponse(overrides?: { enabled?: boolean; can_create?: boolean; online?: boolean }) {
  return HttpResponse.json({
    data: {
      action_required: 0,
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

function renderNewForm(profile: SessionProfile = profileA) {
  return render(
    <SessionContext.Provider value={profile}>
      <TestTicketSummaryProvider>
        <AgentTicketNewForm />
      </TestTicketSummaryProvider>
    </SessionContext.Provider>,
  );
}

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  navMock.push.mockReset();
  navMock.searchParams = new URLSearchParams();
  sessionStorage.clear();
});
afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
});
afterAll(() => server.close());

describe("T11 提单表单与附件", () => {
  it("用例 1: 填写并提交时请求字段正确并跳转详情页，同时清除草稿", async () => {
    navMock.searchParams = new URLSearchParams("from=/sales/orders");
    let capturedBody: Record<string, unknown> | null = null;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryResponse()),
      http.post("/api/v1/business-query/tickets", async ({ request }) => {
        capturedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ data: { id: "tk-123" }, meta: {} }, { status: 201 });
      }),
    );

    renderNewForm();

    const textInput = await screen.findByLabelText("需求描述");
    const moduleSelect = screen.getByLabelText("模块");
    const pagePathInput = screen.getByLabelText("相关页面") as HTMLInputElement;
    const financeCheckbox = screen.getByLabelText("涉及金额或财务数据");

    expect(pagePathInput.value).toBe("/sales/orders");

    await userEvent.type(textInput, "销售列表增加导出按钮");
    await userEvent.click(moduleSelect);
    await userEvent.click(await screen.findByRole("option", { name: "销售" }));
    await userEvent.click(financeCheckbox);
    await userEvent.click(screen.getByRole("button", { name: "提交需求" }));

    await waitFor(() => expect(navMock.push).toHaveBeenCalledWith("/agent/tickets/tk-123"));
    expect(capturedBody).toMatchObject({
      text: "销售列表增加导出按钮",
      module: "sales",
      page_path: "/sales/orders",
      finance_related: true,
    });
    expect(capturedBody).not.toBeNull();
    expect(typeof (capturedBody as unknown as Record<string, unknown>).client_request_id).toBe("string");
    expect(sessionStorage.getItem("drafts:u-a:ticket-new")).toBeNull();
  });

  it("用例 2: 连点两次提交只发 1 次请求", async () => {
    let calls = 0;
    let resolveSubmit!: (res: Response) => void;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryResponse()),
      http.post("/api/v1/business-query/tickets", () => {
        calls += 1;
        return new Promise<Response>((resolve) => {
          resolveSubmit = resolve;
        });
      }),
    );

    renderNewForm();
    await userEvent.type(await screen.findByLabelText("需求描述"), "避免重复提交");
    const submitBtn = screen.getByRole("button", { name: "提交需求" });
    await userEvent.click(submitBtn);
    await userEvent.click(submitBtn);

    expect(calls).toBe(1);
    resolveSubmit(HttpResponse.json({ data: { id: "tk-1" }, meta: {} }, { status: 201 }));
    await waitFor(() => expect(navMock.push).toHaveBeenCalledWith("/agent/tickets/tk-1"));
  });

  it("用例 3 & 4: 提交失败保留输入并复用 client_request_id，修改正文后换新键", async () => {
    const requestIds: string[] = [];
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryResponse()),
      http.post("/api/v1/business-query/tickets", async ({ request }) => {
        const body = (await request.json()) as { client_request_id: string };
        requestIds.push(body.client_request_id);
        return HttpResponse.json(
          { error: { code: "INTERNAL_ERROR", message: "boom", details: [] } },
          { status: 500 },
        );
      }),
    );

    renderNewForm();
    const textarea = (await screen.findByLabelText("需求描述")) as HTMLTextAreaElement;
    await userEvent.type(textarea, "第一版描述");
    await userEvent.click(screen.getByRole("button", { name: "提交需求" }));

    await screen.findByRole("alert");
    expect(textarea.value).toBe("第一版描述");

    await userEvent.click(screen.getByRole("button", { name: "提交需求" }));
    await waitFor(() => expect(requestIds).toHaveLength(2));
    expect(requestIds[1]).toBe(requestIds[0]);

    await userEvent.type(textarea, "，补充细节");
    await userEvent.click(screen.getByRole("button", { name: "提交需求" }));
    await waitFor(() => expect(requestIds).toHaveLength(3));
    expect(requestIds[2]).not.toBe(requestIds[0]);
  });

  it("提单遇到 IDEMPOTENCY_CONFLICT 时保留输入，提示去我的工单核对，再允许换键重发", async () => {
    const requestIds: string[] = [];
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryResponse()),
      http.post("/api/v1/business-query/tickets", async ({ request }) => {
        const body = (await request.json()) as { client_request_id: string };
        requestIds.push(body.client_request_id);
        if (requestIds.length === 1) {
          return HttpResponse.json(
            { error: { code: "IDEMPOTENCY_CONFLICT", message: "conflict", details: [] } },
            { status: 409 },
          );
        }
        return HttpResponse.json({ data: { id: "tk-new" }, meta: {} }, { status: 201 });
      }),
    );

    renderNewForm();
    const textarea = (await screen.findByLabelText("需求描述")) as HTMLTextAreaElement;
    await userEvent.type(textarea, "冲突重发测试");
    await userEvent.click(screen.getByRole("button", { name: "提交需求" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("我的");
    expect(screen.getByRole("link", { name: "去「我的」工单核对" })).toHaveAttribute(
      "href",
      "/agent/tickets",
    );
    expect(textarea.value).toBe("冲突重发测试");

    await userEvent.click(screen.getByRole("button", { name: "换键重发" }));
    await waitFor(() => expect(navMock.push).toHaveBeenCalledWith("/agent/tickets/tk-new"));
    expect(requestIds).toHaveLength(2);
    expect(requestIds[1]).not.toBe(requestIds[0]);
  });

  it("用例 5: 拒绝 21 MB 文件、.exe 文件与第 6 个文件，不发起上传", async () => {
    const user = userEvent.setup({ applyAccept: false });
    let uploadCalls = 0;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryResponse()),
      http.post("/api/v1/attachments", () => {
        uploadCalls += 1;
        return HttpResponse.json({ data: { id: `att-${uploadCalls}` }, meta: {} }, { status: 201 });
      }),
    );

    renderNewForm();
    expect(await screen.findByText("附件供人查看，请同时用文字说明需求")).toBeVisible();
    const fileInput = screen.getByTestId("ticket-attachment-input");

    const bigFile = new File(["x"], "big.pdf", { type: "application/pdf" });
    Object.defineProperty(bigFile, "size", { value: 21 * 1024 * 1024 });
    await user.upload(fileInput, bigFile);
    expect(await screen.findByText(/big\.pdf.*20\s*MB/)).toBeVisible();

    const exeFile = new File(["x"], "malware.exe", { type: "application/octet-stream" });
    await user.upload(fileInput, exeFile);
    expect(await screen.findByText(/不支持/)).toBeVisible();
    expect(uploadCalls).toBe(0);

    const fiveFiles = [1, 2, 3, 4, 5].map(
      (n) => new File([`content-${n}`], `doc-${n}.pdf`, { type: "application/pdf" }),
    );
    await user.upload(fileInput, fiveFiles);
    await waitFor(() => expect(uploadCalls).toBe(5));

    const sixth = new File(["6"], "doc-6.pdf", { type: "application/pdf" });
    await user.upload(fileInput, sixth);
    expect(await screen.findByText(/最多上传 5 个附件/)).toBeVisible();
    expect(uploadCalls).toBe(5);
  });

  it("用例 6: 3 个附件中 1 个失败，另外 2 个保留且可单独重试", async () => {
    const attempts = new Map<string, number>();
    const originalFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/v1/attachments") && init?.body instanceof FormData) {
        const file = init.body.get("file") as File;
        const count = (attempts.get(file.name) ?? 0) + 1;
        attempts.set(file.name, count);
        if (file.name === "b.png" && count === 1) {
          return HttpResponse.json(
            { error: { code: "BAD_REQUEST", message: "上传失败", details: [] } },
            { status: 500 },
          );
        }
        return HttpResponse.json(
          { data: { id: `att-${file.name}` }, meta: {} },
          { status: 201 },
        );
      }
      return originalFetch(input, init);
    });
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryResponse()),
    );

    renderNewForm();
    const fileInput = await screen.findByTestId("ticket-attachment-input");
    const files = [
      new File(["a"], "a.pdf", { type: "application/pdf" }),
      new File(["b"], "b.png", { type: "image/png" }),
      new File(["c"], "c.jpg", { type: "image/jpeg" }),
    ];
    await userEvent.upload(fileInput, files);

    await waitFor(() => expect(screen.getAllByText("已上传")).toHaveLength(2));
    expect(screen.getByText("a.pdf")).toBeVisible();
    expect(screen.getByText("c.jpg")).toBeVisible();
    expect(screen.getByText("b.png")).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "重试 b.png" }));
    await waitFor(() => expect(screen.getAllByText("已上传")).toHaveLength(3));
    expect(attempts.get("a.pdf")).toBe(1);
    expect(attempts.get("b.png")).toBe(2);
    expect(attempts.get("c.jpg")).toBe(1);
  });

  it("用例 7: 拒绝外部或协议相对 ?from 参数", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryResponse()),
    );

    navMock.searchParams = new URLSearchParams("from=https://evil.example");
    const view = renderNewForm();
    const input1 = (await screen.findByLabelText("相关页面")) as HTMLInputElement;
    expect(input1.value).toBe("");
    view.unmount();

    navMock.searchParams = new URLSearchParams("from=//evil.example");
    renderNewForm();
    const input2 = (await screen.findByLabelText("相关页面")) as HTMLInputElement;
    expect(input2.value).toBe("");
  });

  it("用例 9: 开关关闭时列表页无提单入口且提示未开放，表单页显示未开放", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryResponse({ enabled: false, can_create: false })),
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { items: [], next_cursor: null }, meta: {} }),
      ),
    );

    const listView = render(
      <SessionContext.Provider value={profileA}>
        <TestTicketSummaryProvider>
          <AgentTicketsList />
        </TestTicketSummaryProvider>
      </SessionContext.Provider>,
    );
    expect(await screen.findByText(/提单功能暂未开放/)).toBeVisible();
    expect(screen.queryByRole("link", { name: "提需求" })).toBeNull();
    listView.unmount();

    renderNewForm();
    expect(await screen.findByText("提单功能暂未开放")).toBeVisible();
    expect(screen.queryByRole("button", { name: "提交需求" })).toBeNull();
  });

  it("用例 7 (U4): 手动填写时选附件并提交，请求体包含 attachment_ids 且字段与改版前一致", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryResponse()),
      http.post("/api/v1/attachments", () =>
        HttpResponse.json({ data: { id: "att-u4-1" }, meta: {} }, { status: 201 }),
      ),
      http.post("/api/v1/business-query/tickets", async ({ request }) => {
        capturedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ data: { id: "tk-u4" }, meta: {} }, { status: 201 });
      }),
    );

    renderNewForm();

    const textInput = await screen.findByLabelText("需求描述");
    const fileInput = screen.getByTestId("ticket-attachment-input");
    const file = new File(["hello"], "screenshot.png", { type: "image/png" });
    await userEvent.upload(fileInput, file);
    await screen.findByText("已上传");

    await userEvent.type(textInput, "附件提单回归");
    await userEvent.click(screen.getByLabelText("模块"));
    await userEvent.click(await screen.findByRole("option", { name: "仓库" }));
    await userEvent.type(screen.getByLabelText("相关页面"), "/warehouse/stock");
    await userEvent.click(screen.getByRole("button", { name: "提交需求" }));

    await waitFor(() => expect(navMock.push).toHaveBeenCalledWith("/agent/tickets/tk-u4"));
    expect(capturedBody).toMatchObject({
      text: "附件提单回归",
      module: "warehouse",
      page_path: "/warehouse/stock",
      attachment_ids: ["att-u4-1"],
    });
    expect(typeof (capturedBody as unknown as Record<string, unknown>).client_request_id).toBe("string");
  });

  it("草稿按用户隔离，退出清理后不可见", async () => {
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryResponse()),
    );

    const view = renderNewForm(profileA);
    const inputA = (await screen.findByLabelText("需求描述")) as HTMLTextAreaElement;
    await userEvent.type(inputA, "用户甲的草稿");
    expect(sessionStorage.getItem("drafts:u-a:ticket-new")).toContain("用户甲的草稿");

    view.rerender(
      <SessionContext.Provider value={profileB}>
        <TestTicketSummaryProvider>
          <AgentTicketNewForm />
        </TestTicketSummaryProvider>
      </SessionContext.Provider>,
    );
    await waitFor(() => {
      const inputB = screen.getByLabelText("需求描述") as HTMLTextAreaElement;
      expect(inputB.value).toBe("");
    });

    await clearPrivateData(null, sessionStorage);
    expect(sessionStorage.getItem("drafts:u-a:ticket-new")).toBeNull();
  });
});
