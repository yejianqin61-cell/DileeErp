import assert from "node:assert/strict";
import { test } from "node:test";
import {
  turnFromActiveState,
  turnFromSnapshotRun,
} from "../lib/agent-chat.ts";
import {
  initialBusinessQueryState,
  normalizeTicketDraft,
  reduce,
} from "../lib/business-query-state.ts";

const sampleDraftPayload = {
  title: "导出报表增加日期筛选",
  goal: "在销售报表导出前可以按起止日期过滤。",
  acceptance: ["支持选择起止日期", "导出结果只包含范围内记录"],
  module: "sales",
  page_path: "/sales/reports",
  finance_related: false,
  open_questions: ["默认是否带出本月？"],
  original_text: "导出报表能不能加个日期筛选",
  similar: [
    {
      id: "t-sim-1",
      ticket_no: "T-0012",
      title: "采购报表日期筛选",
      display_status: "completed",
    },
  ],
};

test("ticket_draft 事件折叠到 reducer state 与 AgentTurn.ticketDraft", () => {
  let state = reduce(initialBusinessQueryState, {
    type: "SUBMIT",
    question: "导出报表能不能加个日期筛选",
    sessionId: "s-1",
  });
  state = reduce(state, { type: "RUN_CREATED", runId: "r-1" });
  state = reduce(state, {
    type: "EVENT",
    event: { seq: 2, type: "ticket_draft", data: sampleDraftPayload },
  });

  assert.equal(state.ticketDraft?.title, "导出报表增加日期筛选");
  assert.equal(state.ticketDraft?.status, "open");
  assert.equal(state.ticketDraft?.ticket, null);
  assert.deepEqual(state.ticketDraft?.acceptance, ["支持选择起止日期", "导出结果只包含范围内记录"]);
  assert.equal(state.ticketDraft?.original_text, "导出报表能不能加个日期筛选");
  assert.equal(state.ticketDraft?.similar.length, 1);

  const turn = turnFromActiveState(state);
  assert.equal(turn?.ticketDraft?.title, "导出报表增加日期筛选");
});

test("历史快照 ticket_draft 与实时事件折叠成同一结构", () => {
  const turn = turnFromSnapshotRun({
    run_id: "r-2",
    state: "completed",
    question: "需要改报表",
    answer: "我已整理好草稿。",
    sources: [],
    ticket_draft: {
      ...sampleDraftPayload,
      status: "submitted",
      ticket: { id: "tk-9", ticket_no: "T-0099", display_status: "building" },
    },
    latest_seq: 6,
    error_code: null,
    access_level: "operational",
    created_at: "2026-12-30T10:00:00.000Z",
  });

  assert.equal(turn.ticketDraft?.status, "submitted");
  assert.deepEqual(turn.ticketDraft?.ticket, {
    id: "tk-9",
    ticket_no: "T-0099",
    display_status: "building",
  });
});

test("SNAPSHOT_RESTORED 保留 ticketDraft", () => {
  const normalized = normalizeTicketDraft({
    ...sampleDraftPayload,
    status: "unknown",
    ticket: null,
  });
  const state = reduce(initialBusinessQueryState, {
    type: "SNAPSHOT_RESTORED",
    snapshot: {
      runId: "r-3",
      state: "completed",
      question: "q",
      answer: "a",
      sources: [],
      ticketDraft: normalized,
      latestSeq: 4,
    },
  });

  assert.equal(state.ticketDraft?.status, "unknown");
  assert.equal(state.ticketDraft?.title, "导出报表增加日期筛选");
});

test("normalizeTicketDraft 遇到非法数据返回 null", () => {
  assert.equal(normalizeTicketDraft(null), null);
  assert.equal(normalizeTicketDraft({}), null);
  assert.equal(normalizeTicketDraft({ title: "", goal: "g", acceptance: ["a"] }), null);
  assert.equal(normalizeTicketDraft({ title: "t", goal: "g", acceptance: [] }), null);
});
