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
