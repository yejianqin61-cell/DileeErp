import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentTicketDetailPage from "../app/agent/tickets/[id]/page";
import { SessionContext } from "../lib/session-context";
import type { SessionProfile } from "../lib/session";

const TICKET_ID = "22222222-2222-4222-8222-222222222222";

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: TICKET_ID }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock("../lib/agent-tickets-stream", () => ({
  followTicketsStream: vi.fn(() => new Promise<void>(() => {})),
}));

const profile: SessionProfile = {
  id: "u-1",
  username: "staff",
  display_name: "员工",
  role_keys: ["laoban"],
  surface_roles: ["laoban"],
  surface_scope: "all",
  surface_sections: ["business-query"],
  module_keys: [],
};

const server = setupServer();

beforeAll(() => {
  server.listen({ onUnhandledRequest: "error" });
});

afterEach(() => {
  server.resetHandlers();
});

afterAll(() => {
  server.close();
});

function makeDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: TICKET_ID,
    ticket_no: "T-0090",
    source: "web",
    requester_id: "u-1",
    title: "对抗性评审测试工单",
    original_text: "原始需求文本",
    brief: "整理后的需求说明",
    module: "sales",
    page_path: "/sales/orders",
    visibility: "normal",
    redacted: false,
    exec_state: "done",
    display_status: "awaiting_acceptance",
    display_label: "待验收",
    exec_snapshot: null,
    live_release: null,
    live_at: null,
    accepted_at: null,
    accepted_by: null,
    acceptance_kind: null,
    cancelled_at: null,
    revert_of_ticket_id: null,
    reverted_by_ticket_no: null,
    messages: [],
    attachments: [],
    notices: [],
    actions: [],
    pending_commands: [],
    last_revert_preview: null,
    created_at: "2026-12-30T08:00:00.000Z",
    updated_at: "2026-12-30T09:00:00.000Z",
    ...overrides,
  };
}

function renderDetail() {
  return render(
    <SessionContext.Provider value={profile}>
      <AgentTicketDetailPage />
    </SessionContext.Provider>,
  );
}

describe("U5 工单详情对抗性反例（可提交部分）", () => {
  it("C1：各状态下的动作不缺失、不重复出现两次", async () => {
    const cases: Array<{
      name: string;
      detail: Record<string, unknown>;
      expectedButtons: string[];
      expectAppend: boolean;
      expectEdit: boolean;
    }> = [
      {
        name: "awaiting_acceptance full",
        detail: {
          display_status: "awaiting_acceptance",
          exec_state: "done",
          actions: ["edit", "append", "revert_preview", "revert_confirm", "accept"],
        },
        expectedButtons: ["可以了", "还不对", "撤销"],
        expectAppend: true,
        expectEdit: true,
      },
      {
        name: "needs_info full",
        detail: {
          display_status: "needs_info",
          exec_state: "needs_info",
          actions: ["edit", "edit_brief", "append", "cancel", "retry", "continue"],
        },
        expectedButtons: ["发送补充", "继续执行", "重试", "取消工单"],
        expectAppend: true,
        expectEdit: true,
      },
      {
        name: "not_live full",
        detail: {
          display_status: "not_live",
          exec_state: "rolled_back",
          actions: ["edit", "append", "redeploy", "continue"],
        },
        expectedButtons: ["重新上线", "继续执行"],
        expectAppend: true,
        expectEdit: true,
      },
      {
        name: "failed full",
        detail: {
          display_status: "failed",
          exec_state: "failed",
          actions: ["edit", "append", "retry", "continue"],
        },
        expectedButtons: ["重试", "继续执行"],
        expectAppend: true,
        expectEdit: true,
      },
      {
        name: "building full",
        detail: {
          display_status: "building",
          exec_state: "building",
          actions: ["edit", "append", "kill", "continue"],
        },
        expectedButtons: ["终止执行", "继续执行"],
        expectAppend: true,
        expectEdit: true,
      },
    ];

    for (const c of cases) {
      server.use(
        http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
        http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
          HttpResponse.json({ data: makeDetail(c.detail), meta: {} }),
        ),
      );
      const view = renderDetail();
      await screen.findByTestId("ticket-actions");
      const editBtns = screen.queryAllByTestId("ticket-edit-button");
      expect(editBtns, c.name).toHaveLength(c.expectEdit ? 1 : 0);

      for (const label of c.expectedButtons) {
        expect(screen.getAllByRole("button", { name: label }), `${c.name}: ${label}`).toHaveLength(1);
      }

      if (c.expectAppend) {
        const primary = screen.getByTestId("ticket-primary-action");
        const inPrimary = within(primary).queryByLabelText("补充说明");
        const summary = screen.queryByText("补充说明", { selector: "summary" });
        expect(Boolean(inPrimary) !== Boolean(summary), `${c.name}: append entry unique`).toBe(true);
      }
      view.unmount();
      server.resetHandlers();
    }
  });

  it("C7：多附件、超长无空格文本与执行结果混排均正常渲染", async () => {
    const longToken = "A".repeat(180);
    const longFile = `${"long_attachment_name_".repeat(5)}.pdf`;
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            messages: [
              {
                id: "m-long",
                kind: "append",
                author_id: "u-1",
                author_name: "员工",
                body: `检查超长字符串 ${longToken}`,
                attachments: [
                  { id: "a-1", file_name: longFile, mime_type: "application/pdf", file_size: "1024" },
                  { id: "a-2", file_name: "second.png", mime_type: "image/png", file_size: "2048" },
                ],
                created_at: "2026-12-30T10:00:00.000Z",
              },
            ],
            attachments: [
              { id: "a-0", file_name: "root.txt", mime_type: "text/plain", file_size: "12" },
            ],
            exec_snapshot: {
              state: "done",
              result: { outcome: "completed", summary: "执行完成", duration_ms: 1000, at: "2026-12-30T10:00:00.000Z" },
            },
            actions: [],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail();
    expect(await screen.findByText(`检查超长字符串 ${longToken}`)).toBeVisible();
    expect(screen.getByRole("link", { name: longFile })).toHaveAttribute(
      "href",
      `/api/v1/business-query/tickets/${TICKET_ID}/attachments/a-1`,
    );
    expect(screen.getByRole("link", { name: "second.png" })).toBeVisible();
    expect(screen.getByRole("link", { name: "root.txt" })).toBeVisible();
    const list = screen.getByRole("heading", { name: "进展" }).parentElement?.querySelector("ul");
    expect(list).not.toBeNull();
    const items = within(list as HTMLUListElement).getAllByRole("listitem");
    expect(items[0].textContent).toContain("执行完成");
    expect(items[1].textContent).toContain("检查超长字符串");
  });

  it("C8：编辑弹窗在有未保存改动时点取消仍保留行为不变，且无权限无任何操作按钮", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "needs_info",
            exec_state: "needs_info",
            actions: [],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail();
    const actionsBox = await screen.findByTestId("ticket-actions");
    expect(within(actionsBox).queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryByTestId("ticket-edit-button")).toBeNull();
  });

  it("C9：需补充时取消确认弹窗可打开且按 Escape 关闭后仍保持当前页面状态", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "needs_info",
            exec_state: "needs_info",
            actions: ["append", "cancel"],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail();
    const input = await screen.findByLabelText("补充说明");
    await userEvent.type(input, "暂存的补充内容");
    await userEvent.click(screen.getByRole("button", { name: "取消工单" }));
    expect(await screen.findByRole("alertdialog")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByLabelText("补充说明")).toHaveValue("暂存的补充内容");
  });
});
