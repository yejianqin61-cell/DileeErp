import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildTicketsListQuery,
  formatAcceptanceText,
  formatDisplayStatus,
  formatMessageAuthor,
  formatRequester,
  formatTicketNo,
  formatTicketRelativeTime,
  getActionRequiredMeta,
  getNextStepText,
  getRejectMessage,
  getTicketErrorMessage,
  isCommandTypePending,
  isIdempotencyConflict,
  isPreviewExpired,
  normalizeTicketDetail,
  normalizeTicketListResponse,
  normalizeTicketSummary,
  RequestIdTracker,
} from "../lib/agent-tickets.ts";

describe("agent-tickets 纯函数", () => {
  it("映射所有已知状态，未知状态返回状态未知", () => {
    assert.equal(formatDisplayStatus("queued"), "排队中");
    assert.equal(formatDisplayStatus("needs_info"), "需要补充");
    assert.equal(formatDisplayStatus("building"), "修改中");
    assert.equal(formatDisplayStatus("deploying"), "上线中");
    assert.equal(formatDisplayStatus("not_live"), "未上线");
    assert.equal(formatDisplayStatus("awaiting_acceptance"), "待验收");
    assert.equal(formatDisplayStatus("completed"), "已完成");
    assert.equal(formatDisplayStatus("failed"), "未成功");
    assert.equal(formatDisplayStatus("cancelled"), "已取消");
    assert.equal(formatDisplayStatus("something_new"), "状态未知");
    assert.equal(formatDisplayStatus(null), "状态未知");
  });

  it("工单编号为空时显示等待编号", () => {
    assert.equal(formatTicketNo(null), "等待编号");
    assert.equal(formatTicketNo(""), "等待编号");
    assert.equal(formatTicketNo("T-0065"), "T-0065");
  });

  it("提单人展示区分飞书、导入、姓名、本人与其他", () => {
    assert.equal(formatRequester("feishu", null, "u-1"), "飞书导入");
    assert.equal(formatRequester("import", null, "u-1"), "历史导入");
    assert.equal(formatRequester("web", "u-1", "u-1"), "我");
    assert.equal(formatRequester("web", "u-2", "u-1", "张三"), "张三");
    assert.equal(formatRequester("web", "12345678-1234-1234-1234-1234567890ab", "u-1"), "其他同事");
    assert.equal(formatRequester("web", null, "u-1"), "其他同事");
    assert.equal(formatMessageAuthor("web", "u-2", "李四", "u-1"), "李四");
    assert.equal(formatMessageAuthor("web", "u-1", null, "u-1"), "我");
    assert.equal(formatMessageAuthor("web", "u-2", null, "u-1"), "其他同事");
    assert.equal(formatMessageAuthor("web", null, null, "u-1"), "系统");
  });

  it("下一步说明与撤销提示文案正确", () => {
    assert.match(getNextStepText("needs_info", null), /补充/);
    assert.match(getNextStepText("awaiting_acceptance", null), /验收/);
    assert.match(getNextStepText("completed", "T-0099"), /T-0099/);
  });

  it("验收说明区分超时与代验收且不暴露 ID", () => {
    assert.equal(
      formatAcceptanceText({ acceptance_kind: "timeout", accepted_by: null }),
      "7 天未反馈，系统自动完成",
    );
    assert.equal(
      formatAcceptanceText({ acceptance_kind: "delegate", accepted_by: "u-admin-1234", accepted_by_name: "王总" }),
      "由 王总 代为验收",
    );
    assert.equal(
      formatAcceptanceText({ acceptance_kind: "delegate", accepted_by: "u-admin-1234" }),
      "由 其他同事 代为验收",
    );
    assert.equal(
      formatAcceptanceText({ acceptance_kind: "delegate", accepted_by: "u-1", current_user_id: "u-1" }),
      "由 我 代为验收",
    );
    assert.equal(
      formatAcceptanceText({ acceptance_kind: "user", accepted_by: "u-1" }),
      "提单人已验收",
    );
    assert.equal(
      formatAcceptanceText({ acceptance_kind: null, accepted_by: null }),
      null,
    );
  });

  it("未知错误返回通用中文，不泄漏英文原文或错误码", () => {
    assert.equal(
      getTicketErrorMessage({ code: "INTERNAL_BOOM", message: "raw sql error" }, "操作失败，请重试"),
      "操作失败，请重试",
    );
    assert.equal(
      getTicketErrorMessage(new Error("fetch failed"), "加载失败"),
      "加载失败",
    );
    assert.equal(
      getRejectMessage("UNKNOWN_CODE", "raw worker error"),
      "执行服务拒绝了本次操作",
    );
    assert.equal(isIdempotencyConflict({ code: "IDEMPOTENCY_CONFLICT" }), true);
    assert.equal(isIdempotencyConflict({ code: "OTHER" }), false);
    assert.match(
      getTicketErrorMessage({ code: "IDEMPOTENCY_CONFLICT" }),
      /上一次提交可能已经生效，请核对下方记录后再决定是否重发/,
    );
  });

  it("RequestIdTracker 按操作类型与全部提交内容绑定幂等键", () => {
    const tracker = new RequestIdTracker();
    const id1 = tracker.get("append", { body: "abc" });
    const id2 = tracker.get("append", { body: "abc" });
    assert.equal(id1, id2);

    const id3 = tracker.get("append", { body: "abcd" });
    assert.notEqual(id3, id1);

    const id4 = tracker.get("accept", { body: "abcd", verdict: "not_ok" });
    assert.notEqual(id4, id3);

    const id5 = tracker.get("accept", { verdict: "not_ok", body: "abcd" });
    assert.equal(id5, id4);

    const rotated = tracker.rotate("accept", { verdict: "not_ok", body: "abcd" });
    assert.notEqual(rotated, id4);

    tracker.clear("accept");
    const afterClear = tracker.get("accept", { verdict: "not_ok", body: "abcd" });
    assert.notEqual(afterClear, rotated);
  });

  it("归一化函数安全补齐可选字段", () => {
    const summary = normalizeTicketSummary({});
    assert.equal(summary.worker.online, false);
    assert.equal(summary.enabled, false);
    assert.equal(summary.action_required, 0);

    const list = normalizeTicketListResponse({ items: [{ id: "t-1" }] });
    assert.equal(list.items.length, 1);
    assert.equal(list.items[0].display_status, "unknown");
    assert.equal(list.items[0].requester_name, null);
    assert.equal(list.next_cursor, null);

    const detail = normalizeTicketDetail({
      id: "t-1",
      messages: [{ id: "m-1" }],
      last_revert_preview: { command_id: "c-1", data: {} },
    });
    assert.equal(detail.original_text, "");
    assert.deepEqual(detail.actions, []);
    assert.deepEqual(detail.attachments, []);
    assert.deepEqual(detail.notices, []);
    assert.deepEqual(detail.pending_commands, []);
    assert.deepEqual(detail.messages[0].attachments, []);
    assert.equal(detail.messages[0].author_name, null);
    assert.deepEqual(detail.last_revert_preview?.data?.files, []);
  });

  it("409 冲突码返回明确中文说明", () => {
    assert.match(getTicketErrorMessage({ code: "FEEDBACK_PENDING", message: "" }), /处理中/);
    assert.match(getTicketErrorMessage({ code: "ACTION_PENDING", message: "" }), /处理中/);
    assert.match(getTicketErrorMessage({ code: "PREVIEW_EXPIRED", message: "" }), /重新预览/);
    assert.match(getTicketErrorMessage({ code: "REVERT_ALREADY_IN_PROGRESS", message: "" }), /撤销单/);
  });

  it("判定未结算命令与预览过期", () => {
    const pending = [{ command_id: "c-1", type: "retry", created_at: "2026-12-30T10:00:00.000Z" }];
    assert.equal(isCommandTypePending(pending, "retry"), true);
    assert.equal(isCommandTypePending(pending, "cancel"), false);

    const now = Date.parse("2026-12-30T10:20:00.000Z");
    assert.equal(isPreviewExpired("2026-12-30T10:04:00.000Z", now), true);
    assert.equal(isPreviewExpired("2026-12-30T10:10:00.000Z", now), false);
  });

  it("列表查询参数拼装", () => {
    const qs = buildTicketsListQuery({
      scope: "action_required",
      status: "needs_info",
      module: "sales",
      q: " 客户 ",
      cursor: "abc",
      limit: 20,
    });
    assert.equal(qs, "scope=action_required&status=needs_info&module=sales&q=%E5%AE%A2%E6%88%B7&cursor=abc&limit=20");
  });

  it("相对时间：北京时间 00:10 看前一天 23:50 返回 20 分钟前", () => {
    const original = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      assert.equal(
        formatTicketRelativeTime("2026-12-30T15:50:00.000Z", { now: "2026-12-30T16:10:00.000Z" }),
        "20 分钟前",
      );
      assert.equal(
        formatTicketRelativeTime("2026-12-30T16:09:40.000Z", { now: "2026-12-30T16:10:00.000Z" }),
        "1 分钟前",
      );
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it("相对时间：北京时间 09:00 看前一天 08:00 返回昨天，当天超 1 小时返回今天 HH:mm，更早返回日期", () => {
    const original = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      assert.equal(
        formatTicketRelativeTime("2026-12-30T00:00:00.000Z", { now: "2026-12-31T01:00:00.000Z" }),
        "昨天",
      );
      assert.equal(
        formatTicketRelativeTime("2026-12-30T23:20:00.000Z", { now: "2026-12-31T01:00:00.000Z" }),
        "今天 07:20",
      );
      assert.equal(
        formatTicketRelativeTime("2026-12-28T02:00:00.000Z", { now: "2026-12-31T01:00:00.000Z" }),
        "12月28日",
      );
      assert.equal(
        formatTicketRelativeTime("2025-12-28T02:00:00.000Z", { now: "2026-12-31T01:00:00.000Z" }),
        "2025-12-28",
      );
      assert.equal(formatTicketRelativeTime(null), "");
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it("待办说明与按钮文案按 display_status 映射", () => {
    assert.deepEqual(getActionRequiredMeta("awaiting_acceptance"), {
      hint: "改动已上线，请你看看对不对",
      actionLabel: "去验收",
      primary: true,
    });
    assert.deepEqual(getActionRequiredMeta("needs_info"), {
      hint: "需要你补充说明",
      actionLabel: "去回答",
      primary: false,
    });
    assert.deepEqual(getActionRequiredMeta("failed"), {
      hint: "需要你处理",
      actionLabel: "查看",
      primary: false,
    });
  });
});
