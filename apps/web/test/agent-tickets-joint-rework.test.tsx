import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentTicketDetailPage from "../app/agent/tickets/[id]/page";
import { AgentTicketNewForm } from "../components/agent/agent-ticket-new-form";
import { AgentTicketsList } from "../components/agent/agent-tickets-list";
import { TicketAttachmentsUploader } from "../components/agent/ticket-attachments-uploader";
import { AgentSettingsContext, DEFAULT_SETTINGS } from "../features/agent-chat/settings/settings";
import { getNextStepText, TICKET_ATTACHMENT_HINT } from "../lib/agent-tickets";
import type { SessionProfile } from "../lib/session";
import { SessionContext } from "../lib/session-context";
import { TestTicketSummaryProvider } from "./helpers/ticket-summary-provider";

const TICKET_ID = "66666666-6666-4666-8666-666666666666";

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: TICKET_ID }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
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

beforeEach(() => {
  server.use(
    http.get("/api/v1/business-query/tickets/summary", () =>
      HttpResponse.json({
        data: {
          action_required: 0,
          worker: { online: true, last_heartbeat_at: "2026-12-30T08:00:00.000Z" },
          enabled: true,
          can_create: true,
          unread_notifications: 0,
        },
        meta: {},
      }),
    ),
  );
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
    ticket_no: "T-0101",
    source: "web",
    requester_id: "u-1",
    requester_name: "林示例",
    title: "联合复审返工工单",
    original_text: "原始需求文本",
    brief: "整理后的需求说明",
    module: "warehouse",
    page_path: "/warehouse/stock",
    visibility: "normal",
    redacted: false,
    exec_state: "needs_info",
    display_status: "needs_info",
    display_label: "需要补充",
    exec_snapshot: {
      state: "needs_info",
      turns_count: 1,
      original_text: "原始需求文本",
      created_at: "2026-12-30T08:00:00.000Z",
      updated_at: "2026-12-30T08:30:00.000Z",
      branch: null,
      base_sha: null,
      revert_of: null,
      reverted_by: null,
      watch: null,
      result: null,
      deploy: null,
    },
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
    actions: ["append", "retry", "cancel"],
    pending_commands: [],
    last_revert_preview: null,
    created_at: "2026-12-30T08:00:00.000Z",
    updated_at: "2026-12-30T08:30:00.000Z",
    ...overrides,
  };
}

function renderWithDark(ui: React.ReactElement) {
  return render(
    <AgentSettingsContext.Provider
      value={{ settings: DEFAULT_SETTINGS, theme: "dark", update: () => {} }}
    >
      <SessionContext.Provider value={profile}>
        <TestTicketSummaryProvider>{ui}</TestTicketSummaryProvider>
      </SessionContext.Provider>
    </AgentSettingsContext.Provider>,
  );
}

describe("联合复审返工验证", () => {
  it("深色主题：手动填写页模块下拉浮层传 data-agent-theme=dark", async () => {
    const user = userEvent.setup();
    renderWithDark(<AgentTicketNewForm />);
    const trigger = await screen.findByRole("combobox", { name: "模块" });
    await user.click(trigger);
    const listbox = await screen.findByRole("listbox");
    expect(listbox.getAttribute("data-agent-theme")).toBe("dark");
  });

  it("深色主题：列表页状态下拉、模块下拉与通知抽屉浮层传 data-agent-theme=dark", async () => {
    const user = userEvent.setup();
    server.use(
      http.get("/api/v1/business-query/tickets", () =>
        HttpResponse.json({
          data: { items: [], next_cursor: null },
          meta: {},
        }),
      ),
      http.get("/api/v1/notifications", () =>
        HttpResponse.json({
          data: { items: [] },
          meta: {},
        }),
      ),
    );
    renderWithDark(<AgentTicketsList />);
    await screen.findByTestId("ticket-filter-status");

    await user.click(screen.getByTestId("ticket-filter-status"));
    const statusList = await screen.findByRole("listbox");
    expect(statusList.getAttribute("data-agent-theme")).toBe("dark");
    await user.keyboard("{Escape}");

    await user.click(screen.getByTestId("ticket-filter-module"));
    const moduleList = await screen.findByRole("listbox");
    expect(moduleList.getAttribute("data-agent-theme")).toBe("dark");
    await user.keyboard("{Escape}");

    await user.click(screen.getByTestId("ticket-notifications-button"));
    const panel = await screen.findByTestId("ticket-notifications-panel");
    expect(panel.getAttribute("data-agent-theme")).toBe("dark");
  });

  it("JR1：时间线中 kind=question 条目标题用内容第一行且读屏前缀系统提问，不出现消息 · 系统", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            messages: [
              {
                id: "q-1",
                kind: "question",
                author_id: null,
                body: "请确认筛选栏范围\n1. 是否包含已取消订单？",
                attachments: [],
                created_at: "2026-12-30T08:10:00.000Z",
              },
              {
                id: "u-unknown",
                kind: "weird_kind",
                author_id: null,
                body: "未知类型系统内容",
                attachments: [],
                created_at: "2026-12-30T08:05:00.000Z",
              },
            ],
          }),
          meta: {},
        }),
      ),
    );
    renderWithDark(<AgentTicketDetailPage />);
    await screen.findByTestId("ticket-primary-action");
    expect(screen.queryByText(/消息 · 系统/)).toBeNull();
    const listItems = screen.getAllByRole("listitem");
    const qItem = listItems.find((el) => el.textContent?.includes("请确认筛选栏范围"));
    expect(qItem).toBeDefined();
    expect(qItem?.textContent).toContain("系统提问：");
    expect(qItem?.textContent).toContain("请确认筛选栏范围");
  });

  it("JR2：用户补充后有普通通知『已收到你的补充，正在排队』不得当作提问", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            messages: [
              {
                id: "a-1",
                kind: "append",
                author_id: "u-1",
                author_name: "员工",
                body: "已补充订单号",
                attachments: [],
                created_at: "2026-12-30T08:20:00.000Z",
              },
            ],
            notices: [
              {
                seq: 2,
                at: "2026-12-30T08:21:00.000Z",
                data: { text: "已收到你的补充，正在排队" },
              },
            ],
          }),
          meta: {},
        }),
      ),
    );
    renderWithDark(<AgentTicketDetailPage />);
    const primary = await screen.findByTestId("ticket-primary-action");
    expect(within(primary).queryByTestId("ticket-primary-question")).toBeNull();
    expect(within(primary).getByText("需要补充说明，请在下方填写后提交。")).toBeVisible();
  });

  it("JR3：仅有普通通知『执行服务已重连』不得当作提问", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            messages: [],
            notices: [
              {
                seq: 1,
                at: "2026-12-30T08:30:00.000Z",
                data: { text: "执行服务已重连" },
              },
            ],
          }),
          meta: {},
        }),
      ),
    );
    renderWithDark(<AgentTicketDetailPage />);
    const primary = await screen.findByTestId("ticket-primary-action");
    expect(within(primary).queryByTestId("ticket-primary-question")).toBeNull();
    expect(within(primary).getByText("需要补充说明，请在下方填写后提交。")).toBeVisible();
  });

  it("真实结构：needs_info 时 notices 中带 kind=question 且晚于最后一次补充的提问应显示", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            exec_snapshot: {
              state: "needs_info",
              turns_count: 1,
              original_text: "原始需求文本",
              created_at: "2026-12-30T08:00:00.000Z",
              updated_at: "2026-12-30T08:30:00.000Z",
              branch: null,
              base_sha: null,
              revert_of: null,
              reverted_by: null,
              watch: null,
              result: null,
              deploy: null,
            },
            messages: [
              {
                id: "a-1",
                kind: "append",
                author_id: "u-1",
                author_name: "员工",
                body: "我补了一下",
                attachments: [],
                created_at: "2026-12-30T08:20:00.000Z",
              },
            ],
            notices: [
              {
                seq: 1,
                at: "2026-12-30T08:10:00.000Z",
                data: { text: "旧问题：要改哪一页？", kind: "question" },
              },
              {
                seq: 2,
                at: "2026-12-30T08:30:00.000Z",
                data: { text: "请确认是要改销售订单列表还是详情页？", kind: "question" },
              },
            ],
          }),
          meta: {},
        }),
      ),
    );
    renderWithDark(<AgentTicketDetailPage />);
    const primary = await screen.findByTestId("ticket-primary-action");
    expect(within(primary).getByTestId("ticket-primary-question").textContent).toBe(
      "请确认是要改销售订单列表还是详情页？",
    );
  });

  it("CE2：带 kind=question 的提问即使包含「已上线」仍应显示", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            messages: [],
            notices: [
              {
                seq: 1,
                at: "2026-12-30T08:30:00.000Z",
                data: { text: "请问你说的是已上线的那个销售页面吗？", kind: "question" },
              },
            ],
          }),
          meta: {},
        }),
      ),
    );
    renderWithDark(<AgentTicketDetailPage />);
    const primary = await screen.findByTestId("ticket-primary-action");
    expect(within(primary).getByTestId("ticket-primary-question").textContent).toBe(
      "请问你说的是已上线的那个销售页面吗？",
    );
  });

  it("CE3：提问后又出现未带标记的看门狗提醒时，仍显示真实提问", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            exec_snapshot: {
              state: "needs_info",
              turns_count: 1,
              original_text: "原始需求文本",
              created_at: "2026-12-30T08:00:00.000Z",
              updated_at: "2026-12-30T08:34:00.000Z",
              branch: null,
              base_sha: null,
              revert_of: null,
              reverted_by: null,
              watch: null,
              result: null,
              deploy: null,
            },
            messages: [],
            notices: [
              {
                seq: 1,
                at: "2026-12-30T08:30:00.000Z",
                data: { text: "请问要改哪一个字段？", kind: "question" },
              },
              {
                seq: 2,
                at: "2026-12-30T08:33:55.000Z",
                data: { text: "快到绝对上限了，请注意收敛" },
              },
            ],
          }),
          meta: {},
        }),
      ),
    );
    renderWithDark(<AgentTicketDetailPage />);
    const primary = await screen.findByTestId("ticket-primary-action");
    expect(within(primary).getByTestId("ticket-primary-question").textContent).toBe(
      "请问要改哪一个字段？",
    );
  });

  it("提问时间与 updated_at 相差超过 5 分钟仍应显示", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            exec_snapshot: {
              state: "needs_info",
              turns_count: 1,
              original_text: "原始需求文本",
              created_at: "2026-12-30T08:00:00.000Z",
              updated_at: "2026-12-30T10:30:00.000Z",
              branch: null,
              base_sha: null,
              revert_of: null,
              reverted_by: null,
              watch: null,
              result: null,
              deploy: null,
            },
            messages: [],
            notices: [
              {
                seq: 1,
                at: "2026-12-30T08:05:00.000Z",
                data: { text: "两小时前的提问仍然有效", kind: "question" },
              },
            ],
          }),
          meta: {},
        }),
      ),
    );
    renderWithDark(<AgentTicketDetailPage />);
    const primary = await screen.findByTestId("ticket-primary-action");
    expect(within(primary).getByTestId("ticket-primary-question").textContent).toBe(
      "两小时前的提问仍然有效",
    );
  });

  it("用户补充后不再显示旧的 kind=question 通知", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            messages: [
              {
                id: "a-1",
                kind: "append",
                author_id: "u-1",
                author_name: "员工",
                body: "我补充了",
                attachments: [],
                created_at: "2026-12-30T08:20:00.000Z",
              },
            ],
            notices: [
              {
                seq: 1,
                at: "2026-12-30T08:10:00.000Z",
                data: { text: "旧问题：要改哪一页？", kind: "question" },
              },
            ],
          }),
          meta: {},
        }),
      ),
    );
    renderWithDark(<AgentTicketDetailPage />);
    const primary = await screen.findByTestId("ticket-primary-action");
    expect(within(primary).queryByTestId("ticket-primary-question")).toBeNull();
    expect(within(primary).getByText("需要补充说明，请在下方填写后提交。")).toBeVisible();
  });

  it("无标记的旧通知数据在 needs_info 时显示通用说明", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            messages: [],
            notices: [
              {
                seq: 1,
                at: "2026-12-30T08:30:00.000Z",
                data: { text: "请问具体是哪个字段不对？" },
              },
            ],
          }),
          meta: {},
        }),
      ),
    );
    renderWithDark(<AgentTicketDetailPage />);
    const primary = await screen.findByTestId("ticket-primary-action");
    expect(within(primary).queryByTestId("ticket-primary-question")).toBeNull();
    expect(within(primary).getByText("需要补充说明，请在下方填写后提交。")).toBeVisible();
  });

  it("时间线对带 kind=question 的通知读屏前缀使用系统提问：", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            messages: [],
            notices: [
              {
                seq: 1,
                at: "2026-12-30T08:10:00.000Z",
                data: { text: "这是标记过的提问", kind: "question" },
              },
              {
                seq: 2,
                at: "2026-12-30T08:11:00.000Z",
                data: { text: "这是普通系统通知" },
              },
            ],
          }),
          meta: {},
        }),
      ),
    );
    renderWithDark(<AgentTicketDetailPage />);
    await screen.findByTestId("ticket-primary-action");
    const items = screen.getAllByRole("listitem");
    const qItem = items.find((el) => el.textContent?.includes("这是标记过的提问"));
    const nItem = items.find((el) => el.textContent?.includes("这是普通系统通知"));
    expect(qItem?.textContent).toContain("系统提问：");
    expect(nItem?.textContent).toContain("系统提示：");
  });

  it("JR5 与固定期望表：getNextStepText 提到什么动作就必须有对应权限按钮", () => {
    const cases: Array<{
      status: string;
      perms: {
        canAccept?: boolean;
        canAppend?: boolean;
        canRedeploy?: boolean;
        canRetry?: boolean;
        canRevert?: boolean;
      };
      expected: string;
    }> = [
      { status: "queued", perms: {}, expected: "已收到需求，正在排队等待执行。" },
      { status: "needs_info", perms: { canAppend: true }, expected: "需要补充说明，请在下方填写后提交。" },
      { status: "needs_info", perms: { canAppend: false }, expected: "等待提单人补充说明。" },
      { status: "building", perms: {}, expected: "正在处理修改，有进展会自动更新。" },
      { status: "deploying", perms: {}, expected: "修改已完成，正在上线中。" },
      { status: "not_live", perms: { canRedeploy: true }, expected: "改动尚未上线，可尝试重新上线或联系管理员查看。" },
      { status: "not_live", perms: { canRedeploy: false }, expected: "改动尚未上线，等待重新上线或管理员处理。" },
      { status: "awaiting_acceptance", perms: { canAccept: true }, expected: "改动已上线，请核对后选择「可以了」或「还不对」完成验收。" },
      { status: "awaiting_acceptance", perms: { canAccept: false }, expected: "改动已上线，等待提单人验收。" },
      { status: "completed", perms: { canRevert: true }, expected: "工单已完成。如发现问题，可查看是否支持撤销。" },
      { status: "completed", perms: { canRevert: false }, expected: "工单已完成。" },
      { status: "failed", perms: { canRetry: true, canAppend: true, canRedeploy: true }, expected: "本次执行未成功，可查看说明后选择重试或补充说明。" },
      { status: "failed", perms: { canRetry: true, canAppend: true, canRedeploy: false }, expected: "本次执行未成功，可查看说明后选择重试或补充说明。" },
      { status: "failed", perms: { canRetry: true, canAppend: false, canRedeploy: false }, expected: "本次执行未成功，可查看说明后选择重试。" },
      { status: "failed", perms: { canRetry: false, canAppend: true, canRedeploy: false }, expected: "本次执行未成功，可查看说明后补充说明。" },
      { status: "failed", perms: { canRetry: false, canAppend: false, canRedeploy: true }, expected: "本次执行未成功，可查看说明后选择重新上线。" },
      { status: "failed", perms: { canRetry: false, canAppend: false, canRedeploy: false }, expected: "本次执行未成功，等待后续处理。" },
      { status: "cancelled", perms: {}, expected: "工单已取消，不再继续处理。" },
      { status: "unknown", perms: {}, expected: "当前状态暂无法识别。" },
    ];

    for (const c of cases) {
      expect(getNextStepText(c.status, null, c.perms)).toBe(c.expected);
    }
  });

  it("JR4：awaiting_acceptance 且 live_at 为空不显示 7 天说明", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "awaiting_acceptance",
            exec_state: "done",
            actions: ["accept"],
            live_at: null,
          }),
          meta: {},
        }),
      ),
    );
    renderWithDark(<AgentTicketDetailPage />);
    await screen.findByTestId("ticket-primary-action");
    expect(screen.queryByText("7 天内没有回复，会自动完成。")).toBeNull();
    expect(screen.queryByText("超过 7 天没有回复，即将自动完成。")).toBeNull();
  });

  it("awaiting_acceptance 且 live_at 超过 7 天显示『超过 7 天没有回复，即将自动完成。』", async () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "awaiting_acceptance",
            exec_state: "done",
            actions: ["accept"],
            live_at: eightDaysAgo,
          }),
          meta: {},
        }),
      ),
    );
    renderWithDark(<AgentTicketDetailPage />);
    expect(await screen.findByText("超过 7 天没有回复，即将自动完成。")).toBeVisible();
  });

  it("紧凑模式附件组件：说明收进悬停提示与读屏描述，出错照常显示", async () => {
    const user = userEvent.setup({ applyAccept: false });
    render(
      <TicketAttachmentsUploader
        items={[]}
        onChange={vi.fn()}
        compact
      />,
    );
    const input = screen.getByTestId("ticket-attachment-input");
    const describedBy = input.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    const descEl = document.getElementById(describedBy!);
    expect(descEl?.textContent).toContain("PDF");
    expect(descEl?.textContent).toContain(TICKET_ATTACHMENT_HINT);
    expect(descEl?.tagName).toBe("SPAN");
    expect(document.querySelector("p")?.textContent ?? "").not.toContain(TICKET_ATTACHMENT_HINT);
    const label = input.closest("label");
    expect(label?.getAttribute("title")).toContain("PDF");

    const badFile = new File(["x"], "bad.exe", { type: "application/x-msdownload" });
    await user.upload(input, badFile);
    expect(await screen.findByRole("alert")).toBeVisible();
  });

  it("编辑冲突：冲突说明与重新获取显示在弹窗内容顶部并可被读屏播报", async () => {
    const user = userEvent.setup();
    let getCount = 0;
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () => {
        getCount += 1;
        if (getCount > 1) {
          return HttpResponse.json(
            { error: { code: "INTERNAL_ERROR", message: "拉取失败" } },
            { status: 500 },
          );
        }
        return HttpResponse.json({
          data: makeDetail({
            display_status: "queued",
            exec_state: "queued",
            actions: ["edit"],
          }),
          meta: {},
        });
      }),
      http.patch(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json(
          { error: { code: "TICKET_CHANGED", message: "工单内容已被别人修改，请核对后再保存" } },
          { status: 409 },
        ),
      ),
    );
    renderWithDark(<AgentTicketDetailPage />);
    await user.click(await screen.findByRole("button", { name: "编辑" }));
    const dialog = await screen.findByTestId("ticket-edit-dialog");
    const titleInput = within(dialog).getByTestId("ticket-edit-title");
    await user.clear(titleInput);
    await user.type(titleInput, "我的新标题");
    await user.click(within(dialog).getByTestId("ticket-edit-save"));

    const errorAlert = await within(dialog).findByTestId("ticket-edit-error");
    expect(errorAlert).toHaveAttribute("role", "alert");
    const reloadBtn = within(dialog).getByTestId("ticket-edit-reload");
    expect(reloadBtn).toBeVisible();
    const pos = errorAlert.compareDocumentPosition(titleInput);
    expect(Boolean(pos & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });

  it("查看他人工单时原话标题为『需求原话』", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            requester_id: "u-other",
            requester_name: "李同事",
            actions: [],
          }),
          meta: {},
        }),
      ),
    );
    renderWithDark(<AgentTicketDetailPage />);
    expect(await screen.findByRole("heading", { name: "需求原话" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "你的原话" })).toBeNull();
  });
});
