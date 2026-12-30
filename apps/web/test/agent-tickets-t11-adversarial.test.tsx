import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentTicketNewForm } from "../components/agent/agent-ticket-new-form";
import { AppShell } from "../components/layout/app-shell";
import type { SessionProfile } from "../lib/session";
import { SessionContext } from "../lib/session-context";
import { apiErr, apiOk, callsTo, stubApi } from "./helpers/api-stub";
import { TestTicketSummaryProvider } from "./helpers/ticket-summary-provider";

const navMock = vi.hoisted(() => ({
  push: vi.fn(),
  pathname: "/",
  searchParams: new URLSearchParams(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: navMock.push }),
  useSearchParams: () => navMock.searchParams,
  usePathname: () => navMock.pathname,
}));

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

function summaryOk(actionRequired = 0) {
  return HttpResponse.json({
    data: {
      action_required: actionRequired,
      worker: {
        online: true,
        last_seen_at: "2026-12-30T10:00:00.000Z",
        current_ticket_no: null,
        queue_length: 0,
      },
      enabled: true,
      can_create: true,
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
  navMock.pathname = "/";
  navMock.searchParams = new URLSearchParams();
  sessionStorage.clear();
  Object.defineProperty(document, "hidden", { value: false, configurable: true });
});
afterEach(() => {
  server.resetHandlers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => server.close());

describe("T11 对抗性回归测试", () => {
  it("上传中移除附件后，迟到响应不会将其加入提交列表", async () => {
    let resolveUpload!: (res: Response) => void;
    let submittedBody: Record<string, unknown> | null = null;
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryOk()),
      http.post("/api/v1/attachments", () => new Promise<Response>((resolve) => {
        resolveUpload = resolve;
      })),
      http.post("/api/v1/business-query/tickets", async ({ request }) => {
        submittedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ data: { id: "tk-99" }, meta: {} }, { status: 201 });
      }),
    );

    renderNewForm();
    const fileInput = await screen.findByTestId("ticket-attachment-input");
    const file = new File(["hello"], "slow.pdf", { type: "application/pdf" });
    await userEvent.upload(fileInput, file);

    expect(await screen.findByText("slow.pdf")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "移除 slow.pdf" }));
    expect(screen.queryByText("slow.pdf")).toBeNull();

    await act(async () => {
      resolveUpload(HttpResponse.json({ data: { id: "att-slow" }, meta: {} }, { status: 201 }));
      await Promise.resolve();
    });

    await userEvent.type(screen.getByLabelText("需求描述"), "移除后提单");
    await userEvent.click(screen.getByRole("button", { name: "提交需求" }));
    await waitFor(() => expect(navMock.push).toHaveBeenCalledWith("/agent/tickets/tk-99"));
    expect(submittedBody).not.toHaveProperty("attachment_ids");
  });

  it("附件重试成功后保持原顺序，提单失败重试不重复上传附件", async () => {
    const attempts = new Map<string, number>();
    let submitCalls = 0;
    let lastSubmitted: Record<string, unknown> | null = null;
    const originalFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/v1/attachments") && init?.body instanceof FormData) {
        const file = init.body.get("file") as File;
        const count = (attempts.get(file.name) ?? 0) + 1;
        attempts.set(file.name, count);
        if (file.name === "b.png" && count === 1) {
          return HttpResponse.json({ error: { code: "BAD_REQUEST", message: "上传失败" } }, { status: 500 });
        }
        return HttpResponse.json({ data: { id: `att-${file.name}` }, meta: {} }, { status: 201 });
      }
      return originalFetch(input, init);
    });
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryOk()),
      http.post("/api/v1/business-query/tickets", async ({ request }) => {
        submitCalls += 1;
        lastSubmitted = (await request.json()) as Record<string, unknown>;
        if (submitCalls === 1) {
          return HttpResponse.json({ error: { code: "INTERNAL_ERROR", message: "boom" } }, { status: 500 });
        }
        return HttpResponse.json({ data: { id: "tk-order" }, meta: {} }, { status: 201 });
      }),
    );

    renderNewForm();
    const fileInput = await screen.findByTestId("ticket-attachment-input");
    await userEvent.upload(fileInput, [
      new File(["1"], "a.pdf", { type: "application/pdf" }),
      new File(["2"], "b.png", { type: "image/png" }),
      new File(["3"], "c.jpg", { type: "image/jpeg" }),
    ]);

    await waitFor(() => expect(screen.getAllByText("已上传")).toHaveLength(2));
    await userEvent.click(screen.getByRole("button", { name: "重试 b.png" }));
    await waitFor(() => expect(screen.getAllByText("已上传")).toHaveLength(3));

    await userEvent.type(screen.getByLabelText("需求描述"), "顺序测试");
    await userEvent.click(screen.getByRole("button", { name: "提交需求" }));
    await screen.findByRole("alert");
    await userEvent.click(screen.getByRole("button", { name: "提交需求" }));
    await waitFor(() => expect(navMock.push).toHaveBeenCalledWith("/agent/tickets/tk-order"));

    expect((lastSubmitted as Record<string, unknown> | null)?.attachment_ids).toEqual(["att-a.pdf", "att-b.png", "att-c.jpg"]);
    expect(attempts.get("a.pdf")).toBe(1);
    expect(attempts.get("b.png")).toBe(2);
    expect(attempts.get("c.jpg")).toBe(1);
  });

  it("sessionStorage 抛错时表单仍可正常填写和提交", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    server.use(
      http.get("/api/v1/business-query/tickets/summary", () => summaryOk()),
      http.post("/api/v1/business-query/tickets", () =>
        HttpResponse.json({ data: { id: "tk-storage" }, meta: {} }, { status: 201 }),
      ),
    );

    renderNewForm();
    await userEvent.type(await screen.findByLabelText("需求描述"), "无存储提单");
    await userEvent.click(screen.getByRole("button", { name: "提交需求" }));
    await waitFor(() => expect(navMock.push).toHaveBeenCalledWith("/agent/tickets/tk-storage"));
  });

  it("标签页隐藏时不请求 summary，403 和 503 时静默保留旧值", async () => {
    vi.useFakeTimers();
    let mode: "ok" | "403" | "503" = "ok";
    const calls = stubApi((url) => {
      if (url.endsWith("/auth/me")) {
        return apiOk({
          id: "u-1",
          display_name: "甲",
          username: "u-1",
          role_keys: ["laoban"],
          surface_roles: ["laoban"],
          surface_scope: "full",
          surface_sections: ["dashboard", "business-query", "account"],
          module_keys: ["sales"],
        });
      }
      if (url.includes("/business-query/tickets/summary")) {
        if (mode === "403") return apiErr(403, "FORBIDDEN", "no");
        if (mode === "503") return apiErr(503, "AGENT_TICKETS_DISABLED", "off");
        return apiOk({
          action_required: 7,
          worker: { online: true, last_seen_at: null, current_ticket_no: null, queue_length: 0 },
          enabled: true,
          can_create: true,
        });
      }
      return apiOk({});
    });

    render(<AppShell><div>内容</div></AppShell>);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.getByTestId("agent-tickets-badge").textContent).toBe("7");
    expect(callsTo(calls, "/business-query/tickets/summary")).toHaveLength(1);

    Object.defineProperty(document, "hidden", { value: true, configurable: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(callsTo(calls, "/business-query/tickets/summary")).toHaveLength(1);

    Object.defineProperty(document, "hidden", { value: false, configurable: true });
    mode = "403";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(callsTo(calls, "/business-query/tickets/summary")).toHaveLength(2);
    expect(screen.getByTestId("agent-tickets-badge").textContent).toBe("7");

    mode = "503";
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(screen.getByTestId("agent-tickets-badge").textContent).toBe("7");
  });
});
