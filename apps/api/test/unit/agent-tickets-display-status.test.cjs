const assert = require("node:assert/strict");
const { test } = require("node:test");
const { resolveDisplayStatus } = require("../../dist/modules/agent-tickets/display-status.js");

const cases = [
  {
    name: "已取消优先于其他状态",
    input: { cancelledAt: "2026-12-30T01:00:00.000Z", execState: "done", acceptedAt: "2026-12-30T02:00:00.000Z" },
    expected: { display_status: "cancelled", label: "已取消" },
  },
  {
    name: "没有 exec_state 为 queued",
    input: { execState: null },
    expected: { display_status: "queued", label: "排队中" },
  },
  {
    name: "exec_state=received 为 queued",
    input: { execState: "received" },
    expected: { display_status: "queued", label: "排队中" },
  },
  {
    name: "exec_state=queued 为 queued",
    input: { execState: "queued" },
    expected: { display_status: "queued", label: "排队中" },
  },
  {
    name: "exec_state=needs_info 为 needs_info",
    input: { execState: "needs_info" },
    expected: { display_status: "needs_info", label: "需要补充" },
  },
  {
    name: "exec_state=building 为 building",
    input: { execState: "building" },
    expected: { display_status: "building", label: "修改中" },
  },
  {
    name: "exec_state=deploying 为 deploying",
    input: { execState: "deploying" },
    expected: { display_status: "deploying", label: "上线中" },
  },
  {
    name: "exec_state=gated 且无 deploy 为 deploying",
    input: { execState: "gated", execSnapshot: { state: "gated", deploy: null } },
    expected: { display_status: "deploying", label: "上线中" },
  },
  {
    name: "exec_state=gated 且 deploy.ok=true 为 deploying",
    input: { execState: "gated", execSnapshot: { state: "gated", deploy: { ok: true } } },
    expected: { display_status: "deploying", label: "上线中" },
  },
  {
    name: "exec_state=gated 且 deploy.ok=false 为 not_live",
    input: { execState: "gated", execSnapshot: { state: "gated", deploy: { ok: false } } },
    expected: { display_status: "not_live", label: "未上线" },
  },
  {
    name: "exec_state=rolled_back 为 not_live",
    input: { execState: "rolled_back" },
    expected: { display_status: "not_live", label: "未上线" },
  },
  {
    name: "exec_state=done 且 accepted_at 为空 为 awaiting_acceptance",
    input: { execState: "done", acceptedAt: null },
    expected: { display_status: "awaiting_acceptance", label: "待验收" },
  },
  {
    name: "exec_state=done 且 accepted_at 非空 为 completed",
    input: { execState: "done", acceptedAt: new Date("2026-12-30T03:00:00.000Z") },
    expected: { display_status: "completed", label: "已完成" },
  },
  {
    name: "exec_state=failed 为 failed",
    input: { execState: "failed" },
    expected: { display_status: "failed", label: "未成功" },
  },
  {
    name: "未知 exec_state 为 unknown",
    input: { execState: "mystery_state" },
    expected: { display_status: "unknown", label: "状态未知" },
  },
];

for (const item of cases) {
  test(`display-status: ${item.name}`, () => {
    assert.deepEqual(resolveDisplayStatus(item.input), item.expected);
  });
}

test("display-status: reverted_by_ticket_no 不改变状态", () => {
  assert.deepEqual(
    resolveDisplayStatus({
      execState: "done",
      acceptedAt: "2026-12-30T03:00:00.000Z",
      revertedByTicketNo: "T-0099",
    }),
    { display_status: "completed", label: "已完成" },
  );
});
