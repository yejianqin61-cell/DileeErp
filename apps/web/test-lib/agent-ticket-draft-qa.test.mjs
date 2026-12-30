import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDraftContextRunIds } from "../lib/agent-chat.ts";
import { initialBusinessQueryState, reduce } from "../lib/business-query-state.ts";

const draftPayload = {
  title: "库存导出支持筛选",
  goal: "支持按仓库导出库存",
  acceptance: ["支持选择仓库", "导出结果匹配"],
  module: "warehouse",
  page_path: "/warehouse/raw-material-storage",
  finance_related: false,
  open_questions: [],
  original_text: "库存导出加个仓库筛选",
  similar: [],
};

test("回答中途断线重连后取消仍保留唯一草稿", () => {
  let state = reduce(initialBusinessQueryState, {
    type: "SUBMIT",
    question: "库存导出加个仓库筛选",
    sessionId: "s-1",
  });
  state = reduce(state, { type: "RUN_CREATED", runId: "r-1" });
  state = reduce(state, { type: "CONNECTED" });
  state = reduce(state, {
    type: "EVENT",
    event: { seq: 1, type: "ticket_draft", data: draftPayload },
  });
  state = reduce(state, { type: "DISCONNECTED" });
  state = reduce(state, { type: "CONNECTED" });
  state = reduce(state, {
    type: "EVENT",
    event: { seq: 1, type: "ticket_draft", data: { ...draftPayload, title: "重复序号草稿" } },
  });
  state = reduce(state, {
    type: "EVENT",
    event: { seq: 2, type: "answer_delta", data: { text: "已生成" } },
  });
  state = reduce(state, {
    type: "EVENT",
    event: { seq: 3, type: "cancelled", data: { state: "cancelled" } },
  });

  assert.equal(state.phase, "cancelled");
  assert.equal(state.ticketDraft?.title, "库存导出支持筛选");
  assert.equal(state.answer, "已生成");
});

test("分支切换后 context_run_ids 只含当前可见分支", () => {
  const branchA = ["r-1", "r-2a"];
  const branchB = ["r-1", "r-2b", "r-3b"];
  assert.deepEqual(buildDraftContextRunIds(branchA, "r-1"), ["r-1", "r-2a"]);
  assert.deepEqual(buildDraftContextRunIds(branchB, "r-1"), ["r-1", "r-2b", "r-3b"]);
});

test("分支超过 200 轮时必须保留当前草稿和其后所有带草稿的轮次，其余按最近优先补足", () => {
  const branch = Array.from({ length: 250 }, (_, i) => `r-${i}`);
  const result = buildDraftContextRunIds(branch, "r-10", 200, ["r-10", "r-120", "r-240"]);
  assert.equal(result.length, 200);
  assert.ok(result.includes("r-10"));
  assert.ok(result.includes("r-120"));
  assert.ok(result.includes("r-240"));
  assert.ok(result.includes("r-249"));
  assert.ok(result.includes("r-51"));
  assert.ok(!result.includes("r-50"));
  assert.equal(result[0], "r-10");
  assert.equal(result[result.length - 1], "r-249");
});

test("草稿之后带草稿的轮次超过上限时返回不超过 200 且保留自身与最新草稿轮次", () => {
  const branch = Array.from({ length: 260 }, (_, i) => `r-${i}`);
  const draftRunIds = Array.from({ length: 240 }, (_, i) => `r-${i + 10}`);
  const result = buildDraftContextRunIds(branch, "r-10", 200, draftRunIds);
  assert.equal(result.length, 200);
  assert.ok(result.includes("r-10"));
  assert.ok(result.includes("r-249"));
  assert.ok(result.includes("r-51"));
  assert.ok(!result.includes("r-50"));
  assert.ok(!result.includes("r-250"));
  assert.equal(result[0], "r-10");
  assert.equal(result[result.length - 1], "r-249");
});
