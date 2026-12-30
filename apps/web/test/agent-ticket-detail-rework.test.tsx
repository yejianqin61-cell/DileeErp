import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentTicketDetailPage from "../app/agent/tickets/[id]/page";
import { AgentSettingsContext, DEFAULT_SETTINGS } from "../features/agent-chat/settings/settings";
import { SessionContext } from "../lib/session-context";
import type { SessionProfile } from "../lib/session";

const TICKET_ID = "55555555-5555-4555-8555-555555555555";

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
    ticket_no: "T-0095",
    source: "web",
    requester_id: "u-1",
    requester_name: "林示例",
    title: "详情返工测试工单",
    original_text: "原始需求文本",
    brief: "整理后的需求说明",
    module: "warehouse",
    page_path: "/warehouse/stock",
    visibility: "normal",
    redacted: false,
    exec_state: "done",
    display_status: "awaiting_acceptance",
    display_label: "待验收",
    exec_snapshot: null,
    live_release: null,
    live_at: "2026-12-30T10:00:00.000Z",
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

function renderDetail(theme: "light" | "dark" = "light") {
  return render(
    <AgentSettingsContext.Provider
      value={{ settings: DEFAULT_SETTINGS, theme, update: () => {} }}
    >
      <SessionContext.Provider value={profile}>
        <AgentTicketDetailPage />
      </SessionContext.Provider>
    </AgentSettingsContext.Provider>,
  );
}

describe("U5 返工验证", () => {
  it("C5：深色模式下编辑、确认、撤销三个弹窗均处于 dark 主题容器内", async () => {
    const previewCommandId = "66666666-6666-4666-8666-666666666666";
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "needs_info",
            exec_state: "needs_info",
            actions: ["edit", "edit_brief", "append", "cancel", "revert_preview", "revert_confirm"],
          }),
          meta: {},
        }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_ID}/actions`, () =>
        HttpResponse.json({ data: { command_id: previewCommandId }, meta: {} }),
      ),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}/commands/${previewCommandId}`, () =>
        HttpResponse.json({
          data: {
            command_id: previewCommandId,
            ticket_id: TICKET_ID,
            type: "revert_preview",
            status: "accepted",
            ticket_no: null,
            code: null,
            message: null,
            created_at: new Date().toISOString(),
            settled_at: new Date().toISOString(),
            data: {
              main_sha: "abc123",
              merges: ["m1"],
              files: ["apps/web/a.tsx"],
              later_overlaps: [],
              touches_database: false,
              already_reverted_by: null,
            },
          },
          meta: {},
        }),
      ),
    );

    renderDetail("dark");

    await userEvent.click(await screen.findByTestId("ticket-edit-button"));
    const editDialog = await screen.findByTestId("ticket-edit-dialog");
    expect(editDialog.closest('[data-agent-theme="dark"]')).not.toBeNull();
    await userEvent.keyboard("{Escape}");

    await userEvent.click(screen.getByRole("button", { name: "取消工单" }));
    const confirmDialog = await screen.findByRole("alertdialog");
    expect(confirmDialog.closest('[data-agent-theme="dark"]')).not.toBeNull();
    await userEvent.keyboard("{Escape}");

    await userEvent.click(screen.getByRole("button", { name: "撤销" }));
    const revertDialog = await screen.findByTestId("ticket-revert-dialog");
    expect(revertDialog.closest('[data-agent-theme="dark"]')).not.toBeNull();
  });

  it("C6：二次确认弹窗与撤销弹窗的危险按钮不使用 ui-button-danger 红底类", async () => {
    const previewCommandId = "77777777-7777-4777-8777-777777777777";
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "building",
            exec_state: "building",
            actions: ["append", "kill", "revert_preview", "revert_confirm"],
          }),
          meta: {},
        }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_ID}/actions`, () =>
        HttpResponse.json({ data: { command_id: previewCommandId }, meta: {} }),
      ),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}/commands/${previewCommandId}`, () =>
        HttpResponse.json({
          data: {
            command_id: previewCommandId,
            ticket_id: TICKET_ID,
            type: "revert_preview",
            status: "accepted",
            ticket_no: null,
            code: null,
            message: null,
            created_at: new Date().toISOString(),
            settled_at: new Date().toISOString(),
            data: {
              main_sha: "abc123",
              merges: ["m1"],
              files: ["apps/web/a.tsx"],
              later_overlaps: [],
              touches_database: false,
              already_reverted_by: null,
            },
          },
          meta: {},
        }),
      ),
    );

    renderDetail("light");

    await userEvent.click(await screen.findByRole("button", { name: "终止执行" }));
    const confirmDialog = await screen.findByRole("alertdialog");
    const killBtn = within(confirmDialog).getByRole("button", { name: "确认终止" });
    expect(killBtn.className).not.toContain("ui-button-danger");
    await userEvent.keyboard("{Escape}");

    await userEvent.click(screen.getByRole("button", { name: "撤销" }));
    const revertDialog = await screen.findByTestId("ticket-revert-dialog");
    const revertBtn = within(revertDialog).getByRole("button", { name: "确认撤销" });
    expect(revertBtn.className).not.toContain("ui-button-danger");
  });

  it("C4：需补充时主操作卡片显示最后一个尚未回答的问题全文并保留换行", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "needs_info",
            exec_state: "needs_info",
            actions: ["append"],
            messages: [
              {
                id: "q-1",
                kind: "question",
                author_id: null,
                body: "旧问题：请问需要改哪一页？",
                attachments: [],
                created_at: "2026-12-30T08:10:00.000Z",
              },
              {
                id: "a-1",
                kind: "append",
                author_id: "u-1",
                author_name: "员工",
                body: "销售订单列表页",
                attachments: [],
                created_at: "2026-12-30T08:20:00.000Z",
              },
              {
                id: "q-2",
                kind: "question",
                author_id: null,
                body: "请确认以下两点：\n1. 筛选栏间距用 12px 吗？\n2. 移动端需要同步调整吗？",
                attachments: [],
                created_at: "2026-12-30T08:30:00.000Z",
              },
            ],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail("light");

    const primary = await screen.findByTestId("ticket-primary-action");
    const questionEl = within(primary).getByTestId("ticket-primary-question");
    expect(questionEl.textContent).toBe(
      "请确认以下两点：\n1. 筛选栏间距用 12px 吗？\n2. 移动端需要同步调整吗？",
    );
    expect(within(primary).queryByText("旧问题：请问需要改哪一页？")).toBeNull();
    expect(within(primary).queryByText("需要补充说明，请在下方填写后提交。")).toBeNull();
  });

  it("C4b：需补充时没有未回答问题则显示通用说明", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "needs_info",
            exec_state: "needs_info",
            actions: ["append"],
            messages: [
              {
                id: "q-1",
                kind: "question",
                author_id: null,
                body: "已回答的问题",
                attachments: [],
                created_at: "2026-12-30T08:10:00.000Z",
              },
              {
                id: "a-1",
                kind: "append",
                author_id: "u-1",
                author_name: "员工",
                body: "已经回答了",
                attachments: [],
                created_at: "2026-12-30T08:20:00.000Z",
              },
            ],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail("light");

    const primary = await screen.findByTestId("ticket-primary-action");
    expect(within(primary).queryByTestId("ticket-primary-question")).toBeNull();
    expect(within(primary).getByText("需要补充说明，请在下方填写后提交。")).toBeVisible();
  });

  it("C2：无操作权限时不出现引导点击或填写文案，也不出现 7 天说明", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "awaiting_acceptance",
            exec_state: "done",
            actions: [],
          }),
          meta: {},
        }),
      ),
    );

    const view = renderDetail("light");
    const primary = await screen.findByTestId("ticket-primary-action");
    expect(within(primary).queryByText(/可以了/)).toBeNull();
    expect(within(primary).queryByText(/还不对/)).toBeNull();
    expect(within(primary).queryByText("7 天内没有回复，会自动完成。")).toBeNull();
    expect(within(primary).getByText("改动已上线，等待提单人验收。")).toBeVisible();
    view.unmount();

    server.use(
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

    renderDetail("light");
    const primary2 = await screen.findByTestId("ticket-primary-action");
    expect(within(primary2).queryByText(/下方填写/)).toBeNull();
    expect(within(primary2).getByText("等待提单人补充说明。")).toBeVisible();
  });

  it("C3：已撤销或有未处理补充/重试命令时，不显示 7 天自动完成说明", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "awaiting_acceptance",
            exec_state: "done",
            reverted_by_ticket_no: "T-0100",
            actions: ["accept"],
          }),
          meta: {},
        }),
      ),
    );

    const view = renderDetail("light");
    await screen.findByTestId("ticket-primary-action");
    expect(screen.queryByText("7 天内没有回复，会自动完成。")).toBeNull();
    view.unmount();

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "awaiting_acceptance",
            exec_state: "done",
            reverted_by_ticket_no: null,
            actions: ["accept"],
            pending_commands: [
              { command_id: "cmd-1", type: "append", created_at: "2026-12-30T10:10:00.000Z" },
            ],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail("light");
    await screen.findByTestId("ticket-primary-action");
    expect(screen.queryByText("7 天内没有回复，会自动完成。")).toBeNull();
  });

  it("进展：系统提示与执行结果首行作标题、读屏保留来源、底部显示提交起点、悬停完整时间", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            requester_id: "u-1",
            messages: [
              {
                id: "m-1",
                kind: "append",
                author_id: "u-1",
                author_name: "林示例",
                body: "补充一条说明",
                attachments: [],
                created_at: "2026-12-30T09:30:00.000Z",
              },
            ],
            notices: [
              {
                seq: 1,
                at: "2026-12-30T09:00:00.000Z",
                data: { text: "开始处理\n已创建分支" },
              },
            ],
            exec_snapshot: {
              state: "done",
              result: {
                outcome: "completed",
                summary: "改动已上线，等你验收\n筛选栏间距已统一为 12px。",
                duration_ms: 1000,
                at: "2026-12-30T10:00:00.000Z",
              },
            },
          }),
          meta: {},
        }),
      ),
    );

    const view = renderDetail("light");
    const list = (await screen.findByRole("heading", { name: "进展" })).parentElement?.querySelector("ul");
    expect(list).not.toBeNull();
    const items = within(list as HTMLUListElement).getAllByRole("listitem");
    expect(items).toHaveLength(4);
    expect(items[0].textContent).toContain("执行结果：改动已上线，等你验收");
    expect(items[0].textContent).toContain("筛选栏间距已统一为 12px。");
    expect(items[1].textContent).toContain("补充说明");
    expect(items[1].textContent).toContain("林示例");
    expect(items[2].textContent).toContain("系统提示：开始处理");
    expect(items[2].textContent).toContain("已创建分支");
    expect(items[3].textContent).toContain("你提交了需求");

    const times = items.map((item) => item.querySelector("time"));
    expect(times[0]?.getAttribute("title")).toBeTruthy();
    expect(times[3]?.getAttribute("title")).toBeTruthy();
    view.unmount();

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            requester_id: "u-2",
            requester_name: "王同事",
            messages: [
              {
                id: "m-2",
                kind: "append",
                author_id: "u-2",
                author_name: "王同事",
                body: "非本人提单",
                attachments: [],
                created_at: "2026-12-30T09:30:00.000Z",
              },
            ],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail("light");
    expect(await screen.findByText("王同事提交了需求")).toBeVisible();
  });

  it("失败同时出现重试与重新上线时显示区分说明且保留原按钮名", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "failed",
            exec_state: "failed",
            actions: ["append", "retry", "redeploy"],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail("light");
    expect(await screen.findByRole("button", { name: "重新上线" })).toBeVisible();
    expect(screen.getByRole("button", { name: "重试" })).toBeVisible();
    expect(screen.getByText(/仅重新部署/)).toBeVisible();
    expect(screen.getByText(/重新执行/)).toBeVisible();
  });

  it("属性区模块行保留「模块：仓库」读屏文本并左右两端对齐渲染", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({ module: "warehouse" }),
          meta: {},
        }),
      ),
    );

    renderDetail("light");
    const sr = await screen.findByText("模块：仓库");
    expect(sr).toBeVisible();
    const row = sr.parentElement as HTMLElement;
    expect(row.querySelector('dt[aria-hidden="true"]')?.textContent).toBe("模块");
    expect(row.querySelector('dd[aria-hidden="true"]')?.textContent).toBe("仓库");
  });
});
