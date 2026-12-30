import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import AgentTicketDetailPage from "../app/agent/tickets/[id]/page";
import { SessionContext } from "../lib/session-context";
import type { SessionProfile } from "../lib/session";

const TICKET_ID = "11111111-1111-4111-8111-111111111111";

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
});

afterAll(() => {
  server.close();
});

function makeDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: TICKET_ID,
    ticket_no: "T-0070",
    source: "web",
    requester_id: "u-1",
    title: "调整销售单显示",
    original_text: "请把销售单备注列加宽一些",
    brief: null,
    module: "sales",
    page_path: "/sales/orders",
    visibility: "normal",
    redacted: false,
    exec_state: "done",
    display_status: "awaiting_acceptance",
    display_label: "待验收",
    exec_snapshot: {
      state: "done",
      branch: "fix/t-0070",
      base_sha: "abcdef123456",
      result: {
        outcome: "completed",
        summary: "已调整备注列宽度",
        duration_ms: 12000,
        at: "2026-12-30T10:00:00.000Z",
      },
      deploy: {
        ok: true,
        rolled_back: false,
        release: "rel-20261230",
        failure: null,
        warning: null,
        at: "2026-12-30T10:02:00.000Z",
      },
    },
    live_release: "rel-20261230",
    live_at: "2026-12-30T10:02:00.000Z",
    accepted_at: null,
    accepted_by: null,
    acceptance_kind: null,
    cancelled_at: null,
    revert_of_ticket_id: null,
    reverted_by_ticket_no: null,
    messages: [],
    attachments: [],
    notices: [],
    actions: ["append", "revert_preview", "revert_confirm", "accept"],
    pending_commands: [],
    last_revert_preview: null,
    created_at: "2026-12-30T09:00:00.000Z",
    updated_at: "2026-12-30T10:02:00.000Z",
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

describe("工单详情页", () => {
  it("用例 2：actions 为空时不渲染任何操作按钮", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail({ actions: [] }), meta: {} }),
      ),
    );

    renderDetail();

    expect(await screen.findByText("T-0070")).toBeVisible();
    const actionArea = screen.getByTestId("ticket-actions");
    expect(within(actionArea).queryAllByRole("button")).toHaveLength(0);
  });

  it("用例 3：点击「可以了」发送 ok，成功后显示已完成", async () => {
    let accepted = false;
    let bodySent: Record<string, unknown> | null = null;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: accepted
            ? makeDetail({
                display_status: "completed",
                display_label: "已完成",
                accepted_at: "2026-12-30T10:10:00.000Z",
                accepted_by: "u-1",
                acceptance_kind: "user",
                actions: ["revert_preview", "revert_confirm"],
              })
            : makeDetail(),
          meta: {},
        }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_ID}/acceptance`, async ({ request }) => {
        bodySent = (await request.json()) as Record<string, unknown>;
        accepted = true;
        return HttpResponse.json({
          data: {
            ticket_id: TICKET_ID,
            verdict: "ok",
            command_id: null,
            acceptance_kind: "user",
            display_status: "completed",
          },
          meta: {},
        });
      }),
    );

    renderDetail();

    await userEvent.click(await screen.findByRole("button", { name: "可以了" }));
    await waitFor(() => expect(screen.getByTestId("ticket-status-badge")).toHaveTextContent("已完成"));
    expect((bodySent as Record<string, unknown> | null)?.verdict).toBe("ok");
  });

  it("用例 4：点击「还不对」不填说明时不发送并提示填写", async () => {
    let postCount = 0;
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_ID}/acceptance`, () => {
        postCount += 1;
        return HttpResponse.json({ data: {}, meta: {} });
      }),
    );

    renderDetail();

    await userEvent.click(await screen.findByRole("button", { name: "还不对" }));
    expect(await screen.findByTestId("ticket-acceptance-error")).toHaveTextContent("请填写");
    expect(postCount).toBe(0);
  });

  it("用例 5：撤销全程先请求一次预览，确认前没有 revert_confirm 请求", async () => {
    const actionsSent: Array<Record<string, unknown>> = [];
    const previewCommandId = "22222222-2222-4222-8222-222222222222";
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_ID}/actions`, async ({ request }) => {
        const payload = (await request.json()) as Record<string, unknown>;
        actionsSent.push(payload);
        if (payload.action === "revert_preview") {
          return HttpResponse.json({ data: { command_id: previewCommandId }, meta: {} });
        }
        return HttpResponse.json({
          data: { command_id: "33333333-3333-4333-8333-333333333333", ticket_id: "44444444-4444-4444-8444-444444444444" },
          meta: {},
        });
      }),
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
              main_sha: "deadbeef",
              merges: ["abc123"],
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

    renderDetail();

    await userEvent.click(await screen.findByRole("button", { name: "撤销" }));
    const dialog = await screen.findByTestId("ticket-revert-dialog");
    expect(within(dialog).getByText("apps/web/a.tsx")).toBeVisible();
    expect(actionsSent.filter((a) => a.action === "revert_preview")).toHaveLength(1);
    expect(actionsSent.filter((a) => a.action === "revert_confirm")).toHaveLength(0);

    await userEvent.click(within(dialog).getByRole("button", { name: "确认撤销" }));
    await waitFor(() => {
      expect(actionsSent.filter((a) => a.action === "revert_confirm")).toHaveLength(1);
    });
    expect(actionsSent.find((a) => a.action === "revert_confirm")?.preview_command_id).toBe(previewCommandId);
  });

  it("用例 6：提交超时后重试，两次 client_request_id 相同且输入仍在", async () => {
    const requestIds: string[] = [];
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_ID}/messages`, async ({ request }) => {
        const payload = (await request.json()) as { client_request_id: string };
        requestIds.push(payload.client_request_id);
        if (requestIds.length === 1) {
          return HttpResponse.json(
            { error: { code: "REQUEST_TIMEOUT", message: "请求超时，请重试", details: [] } },
            { status: 504 },
          );
        }
        return HttpResponse.json({
          data: { message_id: "m-1", command_id: "c-1" },
          meta: {},
        });
      }),
    );

    renderDetail();

    const textarea = await screen.findByLabelText("补充说明");
    await userEvent.type(textarea, "请顺便把导出按钮也对齐");
    await userEvent.click(screen.getByRole("button", { name: "发送补充" }));

    expect(await screen.findByTestId("ticket-append-error")).toHaveTextContent("请求超时");
    expect(textarea).toHaveValue("请顺便把导出按钮也对齐");

    await userEvent.click(screen.getByRole("button", { name: "发送补充" }));
    await waitFor(() => expect(requestIds).toHaveLength(2));
    expect(requestIds[0]).toBe(requestIds[1]);
  });

  it("用例 7：财务工单受限返回时显示说明且不渲染正文", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            title: "财务工单",
            visibility: "finance",
            redacted: true,
            original_text: undefined,
            brief: undefined,
            page_path: undefined,
            messages: [],
            attachments: [],
            notices: [],
            actions: ["cancel"],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail();

    expect(await screen.findByText("正文仅提单人、老板和财务可见")).toBeVisible();
    expect(screen.queryByText("请把销售单备注列加宽一些")).toBeNull();
  });

  it("用例 9：正文含 img onerror 时按纯文字显示不执行", async () => {
    const xss = '<img src=x onerror="window.__xss_ran=true">';
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            original_text: xss,
            messages: [
              {
                id: "m-1",
                author_id: "u-1",
                kind: "append",
                body: xss,
                attachments: [],
                created_at: "2026-12-30T10:01:00.000Z",
              },
            ],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail();

    expect(await screen.findAllByText(xss)).toHaveLength(2);
    expect(document.querySelector("img")).toBeNull();
  });

  it("pending_commands 显示处理中并禁用同类按钮", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            exec_state: "needs_info",
            display_status: "needs_info",
            display_label: "需要补充",
            actions: ["append", "cancel", "retry"],
            pending_commands: [
              { command_id: "c-1", type: "retry", created_at: "2026-12-30T10:03:00.000Z" },
            ],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail();

    expect(await screen.findByTestId("ticket-pending-commands")).toHaveTextContent("处理中");
    expect(screen.getByRole("button", { name: /重试/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "取消工单" })).toBeEnabled();
  });

  it("409 FEEDBACK_PENDING 显示中文说明", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({ data: makeDetail(), meta: {} }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_ID}/acceptance`, () =>
        HttpResponse.json(
          { error: { code: "FEEDBACK_PENDING", message: "", details: [] } },
          { status: 409 },
        ),
      ),
    );

    renderDetail();

    await userEvent.click(await screen.findByRole("button", { name: "可以了" }));
    expect(await screen.findByTestId("ticket-acceptance-error")).toHaveTextContent("处理中");
  });

  it("超时完成与代验收显示对应中文文案，技术信息默认折叠", async () => {
    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "completed",
            display_label: "已完成",
            accepted_at: "2026-12-30T10:05:00.000Z",
            accepted_by: null,
            acceptance_kind: "timeout",
            actions: [],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail();

    expect(await screen.findByText("7 天未反馈，系统自动完成")).toBeVisible();
    const tech = screen.getByTestId("ticket-tech-info") as HTMLDetailsElement;
    expect(tech.open).toBe(false);
  });

  it("时间线合并 messages 与 notices 按时间升序排列，同时间系统提示在前，缺失时间放最后", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            exec_snapshot: null,
            messages: [
              {
                id: "m-answer",
                kind: "append",
                author_id: "u-1",
                author_name: "员工",
                body: "用户回答：间距改为 12px",
                attachments: [],
                created_at: "2026-12-30T10:02:00.000Z",
              },
              {
                id: "m-same-time",
                kind: "append",
                author_id: "u-1",
                author_name: "员工",
                body: "同时间用户消息",
                attachments: [],
                created_at: "2026-12-30T10:05:00.000Z",
              },
              {
                id: "m-missing-time",
                kind: "append",
                author_id: "u-1",
                author_name: "员工",
                body: "缺失时间用户消息",
                attachments: [],
                created_at: "",
              },
            ],
            notices: [
              {
                seq: 1,
                at: "2026-12-30T10:01:00.000Z",
                data: { text: "系统提问：请补充间距数值" },
              },
              {
                seq: 2,
                at: "2026-12-30T10:05:00.000Z",
                data: { text: "同时间系统提示" },
              },
              {
                seq: 3,
                at: "",
                data: { text: "缺失时间系统提示" },
              },
            ],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail();

    expect(await screen.findByText("系统提问：请补充间距数值")).toBeVisible();
    const list = screen.getByRole("heading", { name: "进展" }).parentElement?.querySelector("ul");
    expect(list).not.toBeNull();
    const items = within(list as HTMLUListElement).getAllByRole("listitem");
    const texts = items.map((item) => item.textContent ?? "");
    expect(texts[0]).toContain("同时间系统提示");
    expect(texts[1]).toContain("同时间用户消息");
    expect(texts[2]).toContain("用户回答：间距改为 12px");
    expect(texts[3]).toContain("系统提问：请补充间距数值");
    expect(texts[4]).toContain("缺失时间系统提示");
    expect(texts[5]).toContain("缺失时间用户消息");
  });

  it("时间线没有时区的时间按 UTC 处理", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            exec_snapshot: null,
            messages: [
              {
                id: "m-no-tz",
                kind: "append",
                author_id: "u-1",
                author_name: "员工",
                body: "无时区用户消息",
                attachments: [],
                created_at: "2026-12-30T10:00:00",
              },
            ],
            notices: [
              {
                seq: 1,
                at: "2026-12-30T09:59:59.000Z",
                data: { text: "更早一秒的系统提示" },
              },
              {
                seq: 2,
                at: "2026-12-30T10:00:00.000Z",
                data: { text: "同一秒的系统提示" },
              },
              {
                seq: 3,
                at: "2026-12-30T10:00:01.000Z",
                data: { text: "更晚一秒的系统提示" },
              },
            ],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail();

    expect(await screen.findByText("无时区用户消息")).toBeVisible();
    const list = screen.getByRole("heading", { name: "进展" }).parentElement?.querySelector("ul");
    expect(list).not.toBeNull();
    const items = within(list as HTMLUListElement).getAllByRole("listitem");
    const texts = items.map((item) => item.textContent ?? "");
    expect(texts[0]).toContain("更晚一秒的系统提示");
    expect(texts[1]).toContain("同一秒的系统提示");
    expect(texts[2]).toContain("无时区用户消息");
    expect(texts[3]).toContain("更早一秒的系统提示");
  });

  it("U5 用例 3：需补充时主要操作是回答，提交后进展出现该条", async () => {
    let replied = false;
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            exec_state: "needs_info",
            display_status: "needs_info",
            display_label: "需要补充",
            actions: ["append", "cancel"],
            messages: replied
              ? [
                  {
                    id: "m-new",
                    kind: "append",
                    author_id: "u-1",
                    author_name: "员工",
                    body: "请改成 12px 间距",
                    attachments: [],
                    created_at: "2026-12-30T10:15:00.000Z",
                  },
                ]
              : [],
            exec_snapshot: null,
          }),
          meta: {},
        }),
      ),
      http.post(`/api/v1/business-query/tickets/${TICKET_ID}/messages`, () => {
        replied = true;
        return HttpResponse.json({ data: { message_id: "m-new", command_id: "c-new" }, meta: {} });
      }),
    );

    renderDetail();

    const primaryBox = await screen.findByTestId("ticket-primary-action");
    const input = within(primaryBox).getByLabelText("补充说明");
    await userEvent.type(input, "请改成 12px 间距");
    await userEvent.click(within(primaryBox).getByRole("button", { name: "发送补充" }));

    const progressHeading = await screen.findByRole("heading", { name: "进展" });
    expect(progressHeading.parentElement).toHaveTextContent("请改成 12px 间距");
  });

  it("U5 用例 5：没有消息、提示和执行结果时不出现「暂无」板块", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "queued",
            display_label: "排队中",
            exec_state: "queued",
            brief: null,
            messages: [],
            notices: [],
            exec_snapshot: null,
            actions: [],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail();

    expect(await screen.findByText("T-0070")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "进展" })).toBeNull();
    expect(screen.queryByText(/暂无/)).toBeNull();
    expect(screen.queryByText("7 天内没有回复，会自动完成。")).toBeNull();
  });

  it("U5：7 天自动完成说明只在待验收状态显示", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "awaiting_acceptance",
            display_label: "待验收",
            actions: ["accept"],
          }),
          meta: {},
        }),
      ),
    );

    const view = renderDetail();
    expect(await screen.findByText("7 天内没有回复，会自动完成。")).toBeVisible();
    view.unmount();

    server.use(
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            display_status: "building",
            display_label: "修改中",
            actions: ["append", "kill"],
          }),
          meta: {},
        }),
      ),
    );

    renderDetail();
    expect(await screen.findByText("T-0070")).toBeVisible();
    expect(screen.queryByText("7 天内没有回复，会自动完成。")).toBeNull();
  });

  it("U5：执行结果无时间时放在进展最上方（最新状态下方）", async () => {
    server.use(
      http.post("/api/v1/notifications/read", () => HttpResponse.json({ data: {}, meta: {} })),
      http.get(`/api/v1/business-query/tickets/${TICKET_ID}`, () =>
        HttpResponse.json({
          data: makeDetail({
            messages: [
              {
                id: "m-1",
                kind: "append",
                author_id: "u-1",
                author_name: "员工",
                body: "较早的消息",
                attachments: [],
                created_at: "2026-12-30T10:00:00.000Z",
              },
            ],
            exec_snapshot: {
              state: "done",
              result: {
                outcome: "completed",
                summary: "无时间戳执行结果摘要",
                duration_ms: 5000,
                at: null,
              },
            },
          }),
          meta: {},
        }),
      ),
    );

    renderDetail();

    expect(await screen.findByText("无时间戳执行结果摘要")).toBeVisible();
    const list = screen.getByRole("heading", { name: "进展" }).parentElement?.querySelector("ul");
    expect(list).not.toBeNull();
    const items = within(list as HTMLUListElement).getAllByRole("listitem");
    expect(items[0].textContent).toContain("无时间戳执行结果摘要");
    expect(items[1].textContent).toContain("较早的消息");
  });
});
