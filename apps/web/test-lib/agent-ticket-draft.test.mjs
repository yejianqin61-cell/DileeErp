import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildDraftContextRunIds,
  turnFromActiveState,
  turnFromSnapshotRun,
} from "../lib/agent-chat.ts";
import {
  initialBusinessQueryState,
  normalizeTicketDraft,
  reduce,
} from "../lib/business-query-state.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "../../..");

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
      ticket_id: "t-sim-1",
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
  assert.equal(state.ticketDraft?.similar[0]?.ticket_id, "t-sim-1");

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
      ticket: { id: "tk-9", ticket_no: "T-0099", title: "用户提交标题", display_status: "building" },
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
    title: "用户提交标题",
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

test("normalizeTicketDraft 仅接受服务端字段 ticket_id（忽略旧字段 id）", () => {
  const normalized = normalizeTicketDraft({
    ...sampleDraftPayload,
    similar: [
      { id: "legacy-id", ticket_no: "T-0001", title: "旧结构", display_status: "queued" },
      { ticket_id: "real-id", ticket_no: "T-0002", title: "新结构", display_status: "building" },
    ],
  });
  assert.deepEqual(normalized?.similar, [
    { ticket_id: "real-id", ticket_no: "T-0002", title: "新结构", display_status: "building" },
  ]);
});

test("字段名与服务端源码一致", () => {
  const readService = readFileSync(
    resolve(repoRoot, "apps/api/src/modules/agent-tickets/ticket-intake-read.service.ts"),
    "utf8",
  );
  const orchestrator = readFileSync(
    resolve(repoRoot, "apps/api/src/modules/business-query-agent/agent-orchestrator.ts"),
    "utf8",
  );
  const controller = readFileSync(
    resolve(repoRoot, "apps/api/src/modules/business-query-agent/business-query-agent.controller.ts"),
    "utf8",
  );

  for (const field of ["ticket_id:", "ticket_no:", "title:", "display_status:"]) {
    assert.match(readService, new RegExp(field));
  }
  for (const field of [
    "title:",
    "goal:",
    "acceptance:",
    "module:",
    "page_path:",
    "finance_related:",
    "open_questions:",
    "original_text:",
    "similar",
  ]) {
    assert.match(orchestrator, new RegExp(field));
  }
  for (const field of ["status", "ticket:", "id:", "ticket_no:", "title:", "display_status:"]) {
    assert.match(controller, new RegExp(field));
  }

  const normalized = normalizeTicketDraft({
    ...sampleDraftPayload,
    status: "submitted",
    ticket: { id: "tk-1", ticket_no: "T-1", title: "标题", display_status: "queued" },
  });
  assert.deepEqual(Object.keys(normalized ?? {}).sort(), [
    "acceptance",
    "finance_related",
    "goal",
    "module",
    "open_questions",
    "original_text",
    "page_path",
    "similar",
    "status",
    "ticket",
    "title",
  ]);
  assert.deepEqual(Object.keys(normalized?.similar[0] ?? {}).sort(), [
    "display_status",
    "ticket_id",
    "ticket_no",
    "title",
  ]);
  assert.deepEqual(Object.keys(normalized?.ticket ?? {}).sort(), [
    "display_status",
    "id",
    "ticket_no",
    "title",
  ]);
});

test("buildDraftContextRunIds 包含草稿自身及后续轮次，排除 pending，超过 200 时保留包含草稿的最近部分", () => {
  const short = buildDraftContextRunIds(["r-1", "r-2", "r-3", "pending"], "r-2");
  assert.deepEqual(short, ["r-1", "r-2", "r-3"]);

  const long = Array.from({ length: 250 }, (_, i) => `r-${i}`);
  const recentDraft = buildDraftContextRunIds(long, "r-240");
  assert.equal(recentDraft.length, 200);
  assert.equal(recentDraft[0], "r-50");
  assert.equal(recentDraft[199], "r-249");
  assert.ok(recentDraft.includes("r-240"));

  const oldDraft = buildDraftContextRunIds(long, "r-10");
  assert.equal(oldDraft.length, 200);
  assert.equal(oldDraft[0], "r-10");
  assert.equal(oldDraft[199], "r-209");
  assert.ok(oldDraft.includes("r-10"));
});

test("agent-chat 复用 normalizeTicketDraft，不保留重复实现", () => {
  const agentChatSource = readFileSync(resolve(__dirname, "../lib/agent-chat.ts"), "utf8");
  assert.doesNotMatch(agentChatSource, /function normalizeDraft\b/);
  assert.match(agentChatSource, /normalizeTicketDraft/);
});
