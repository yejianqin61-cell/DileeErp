import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildTicketsListQuery,
  formatAcceptanceText,
  formatDisplayStatus,
  formatRequester,
  formatTicketNo,
  getNextStepText,
  getTicketErrorMessage,
  isCommandTypePending,
  isPreviewExpired,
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

  it("提单人展示区分飞书、导入、本人与其他", () => {
    assert.equal(formatRequester("feishu", null, "u-1"), "飞书导入");
    assert.equal(formatRequester("import", null, "u-1"), "历史导入");
    assert.equal(formatRequester("web", "u-1", "u-1"), "我");
    assert.equal(formatRequester("web", "12345678-1234-1234-1234-1234567890ab", "u-1"), "12345678");
    assert.equal(formatRequester("web", null, "u-1"), "未知");
  });

  it("下一步说明与撤销提示文案正确", () => {
    assert.match(getNextStepText("needs_info", null), /补充/);
    assert.match(getNextStepText("awaiting_acceptance", null), /验收/);
    assert.match(getNextStepText("completed", "T-0099"), /T-0099/);
  });

  it("验收说明区分超时与代验收", () => {
    assert.equal(
      formatAcceptanceText({ acceptance_kind: "timeout", accepted_by: null }),
      "7 天未反馈，系统自动完成",
    );
    assert.equal(
      formatAcceptanceText({ acceptance_kind: "delegate", accepted_by: "u-admin-1234" }),
      "由 u-admin-1234 代为验收",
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
});
