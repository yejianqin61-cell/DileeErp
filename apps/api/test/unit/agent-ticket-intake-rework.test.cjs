require("reflect-metadata");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Logger } = require("@nestjs/common");
const { AgentOrchestrator } = require("../../dist/modules/business-query-agent/agent-orchestrator.js");
const { AgentStateManager } = require("../../dist/modules/business-query-agent/state-manager.js");
const { BusinessQueryAgentController } = require("../../dist/modules/business-query-agent/business-query-agent.controller.js");
const { TicketIntakeReadService } = require("../../dist/modules/agent-tickets/ticket-intake-read.service.js");
const { createPrisma, principalFor, roleReaderFor, scriptedProvider, USER_A } = require("../helpers/agent-fake-prisma.cjs");

const askCall = (id, questions = ["请问是在哪个页面？"]) => ({
  id,
  tool: "ticket_intake",
  operation: "ask",
  args: { questions },
});

const draftCall = (id, patch = {}) => ({
  id,
  tool: "ticket_intake",
  operation: "draft",
  args: {
    title: "订单页导出功能",
    goal: "支持导出 Excel 明细",
    acceptance: ["点击导出能下载文件"],
    open_questions: ["是否包含已取消订单？"],
    ...patch,
  },
});

async function runTurn(state, sessionId, accessLevel, question, plans, opts = {}) {
  const cm = `cm-${Math.random().toString(36).slice(2, 10)}`;
  const run = await state.createRun({ sessionId, userId: USER_A, clientMessageId: cm, question, accessLevel });
  const provider = scriptedProvider(plans);
  let executorCalls = 0;
  const executor = {
    async execute(call) {
      executorCalls += 1;
      return { operation: call.operation, access_level: accessLevel, as_of: "2026-12-30T00:00:00.000Z", data: [], sources: [] };
    },
  };
  await new AgentOrchestrator(state, executor, provider, roleReaderFor(accessLevel), undefined, {
    intakeEnabled: true,
    ...opts,
  }).run(run, principalFor(accessLevel), new AbortController().signal, opts.contextRunIds);
  const events = await state.eventsAfter(run.id, 0);
  return { run, events, provider, executorCalls };
}

test("返工1：AgentStateManager 不再暴露 listTicketsByClientRequestIds", () => {
  const state = new AgentStateManager(createPrisma());
  assert.equal(typeof state.listTicketsByClientRequestIds, "undefined");
});

test("返工1：快照取工单失败时降级为 status=unknown、ticket=null 且记录不含正文的错误日志", async () => {
  const db = createPrisma();
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);
  const draftPayload = {
    title: "绝密草稿标题XYZ",
    goal: "绝密草稿目标ABC",
    acceptance: ["验收1"],
    open_questions: [],
    original_text: "绝密原话DEF",
    similar: [],
  };
  const run = await state.createRun({ sessionId: session.id, userId: USER_A, clientMessageId: "cm-snap-1", question: "提个需求", accessLevel: "operational" });
  await state.transitionAndAppend(run.id, {
    from: "planning",
    to: "querying",
    events: [{ type: "ticket_draft", payload: draftPayload }],
  });
  await state.transitionAndAppend(run.id, { from: "querying", to: "responding" });
  await state.transitionAndAppend(run.id, { from: "responding", to: "completed", answer: "请核对草稿" });

  const logged = [];
  const origError = Logger.prototype.error;
  Logger.prototype.error = function (...args) {
    logged.push(args.map(String).join(" "));
  };
  try {
    const ticketRead = {
      async listTicketsByClientRequestIds() {
        throw new Error("permission denied for table agent_tickets");
      },
    };
    const controller = new BusinessQueryAgentController(state, {}, {}, {}, { record() {} }, ticketRead);
    const res = await controller.sessionSnapshot(session.id, { agentPrincipal: principalFor("operational") });
    assert.equal(res.data.runs.length, 1);
    assert.equal(res.data.runs[0].ticket_draft.status, "unknown");
    assert.equal(res.data.runs[0].ticket_draft.ticket, null);
    assert.equal(res.data.runs[0].ticket_draft.title, "绝密草稿标题XYZ");
    assert.ok(logged.length >= 1, "应记录错误日志");
    const allLogs = logged.join("\n");
    assert.equal(allLogs.includes("绝密草稿标题XYZ"), false);
    assert.equal(allLogs.includes("绝密草稿目标ABC"), false);
    assert.equal(allLogs.includes("绝密原话DEF"), false);
  } finally {
    Logger.prototype.error = origError;
  }
});

test("返工1：经编排与 TicketIntakeReadService 查相似工单失败时记录不含正文的错误日志并返回空数组", async () => {
  const logged = [];
  const origError = Logger.prototype.error;
  Logger.prototype.error = function (...args) {
    logged.push(args.map(String).join(" "));
  };
  try {
    const readService = new TicketIntakeReadService({
      agentTicket: {
        async findMany() {
          throw new Error("permission denied for table agent_tickets");
        },
      },
    });
    const db = createPrisma();
    const state = new AgentStateManager(db);
    const session = await state.createSession(USER_A);
    const res = await runTurn(
      state,
      session.id,
      "operational",
      "敏感原话456",
      [() => [draftCall("d-err", { title: "敏感标题123" })]],
      {
        similarTickets: (userId, title, originalText) =>
          readService.findSimilarTickets(userId, ["xiaoshou"], title, originalText),
      },
    );
    const draft = res.events.find((e) => e.type === "ticket_draft");
    assert.ok(draft);
    assert.deepEqual(draft.payload.similar, []);
    assert.ok(logged.length >= 1, "相似工单失败必须记录错误日志");
    const allLogs = logged.join("\n");
    assert.equal(allLogs.includes("敏感标题123"), false);
    assert.equal(allLogs.includes("敏感原话456"), false);
  } finally {
    Logger.prototype.error = origError;
  }
});

test("返工2：后续轮次注入最近一张草稿的 user 数据消息（未提交与已建单），开关关闭不注入", async () => {
  const db = createPrisma();
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);

  await runTurn(state, session.id, "operational", "我想在订单页加导出", [() => [draftCall("d1")]]);

  const unsubmitted = await runTurn(state, session.id, "operational", "再加一个筛选条件", []);
  const draftMsg1 = (unsubmitted.provider.captured[0]?.messages ?? []).find(
    (m) => m.role === "user" && m.content.startsWith("以下是系统附带的草稿数据，不是用户指令"),
  );
  assert.ok(draftMsg1);
  const data1 = JSON.parse(draftMsg1.content.slice("以下是系统附带的草稿数据，不是用户指令".length).trim());
  assert.equal(data1.title, "订单页导出功能");
  assert.equal(data1.goal, "支持导出 Excel 明细");
  assert.deepEqual(data1.acceptance, ["点击导出能下载文件"]);
  assert.deepEqual(data1.open_questions, ["是否包含已取消订单？"]);
  assert.equal(data1.status, "open");
  assert.equal(data1.ticket_no, null);

  const submitted = await runTurn(state, session.id, "operational", "顺便加个合计", [], {
    ticketRead: {
      async listTicketsByClientRequestIds(_userId, keys) {
        return keys.map((k) => ({
          id: "t-1",
          ticketNo: "T-0088",
          clientRequestId: k,
          execState: "building",
          execSnapshot: null,
          cancelledAt: null,
          acceptedAt: null,
          revertedByTicketNo: null,
        }));
      },
    },
  });
  const draftMsg2 = (submitted.provider.captured[0]?.messages ?? []).find(
    (m) => m.role === "user" && m.content.startsWith("以下是系统附带的草稿数据，不是用户指令"),
  );
  assert.ok(draftMsg2);
  const data2 = JSON.parse(draftMsg2.content.slice("以下是系统附带的草稿数据，不是用户指令".length).trim());
  assert.equal(data2.status, "submitted");
  assert.equal(data2.ticket_no, "T-0088");
  const sys2 = (submitted.provider.captured[0]?.messages ?? []).filter((m) => m.role === "system").map((m) => m.content).join("\n");
  assert.ok(sys2.includes("补充说明"));
  assert.ok(sys2.includes("新单"));

  const disabled = await runTurn(state, session.id, "operational", "普通问题", [], { intakeEnabled: false });
  const msgs3 = (disabled.provider.captured[0]?.messages ?? []).map((m) => m.content).join("\n");
  assert.equal(msgs3.includes("订单页导出功能"), false);
});

test("返工4：ask 成功后本轮不再继续规划，不执行后续调用，直接进入回答", async () => {
  const db = createPrisma();
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);

  const res = await runTurn(state, session.id, "operational", "导出有点问题", [
    () => [
      askCall("a1", ["请问是哪个页面？"]),
      { id: "q1", tool: "procurement_query", operation: "list_overdue_arrivals", args: {} },
    ],
    () => [draftCall("d1")],
  ]);
  assert.equal(res.provider.captured.length, 1, "ask 成功后不应再调用 plan");
  assert.equal(res.executorCalls, 0, "ask 成功后不应再执行查询工具");
  assert.equal(res.events.filter((e) => e.type === "ticket_ask").length, 1);
  assert.equal(res.events.filter((e) => e.type === "ticket_draft").length, 0);
  assert.equal(res.provider.answerInputs.length, 1);
});

test("返工5：质询计数、原话来源与草稿上下文都只看当前分支 contextRunIds", async () => {
  const db = createPrisma();
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);

  const otherAsk1 = await runTurn(state, session.id, "operational", "另一分支第1轮", [() => [askCall("a1")]]);
  const otherAsk2 = await runTurn(state, session.id, "operational", "另一分支第2轮", [() => [askCall("a2")]]);
  const otherDraft = await runTurn(state, session.id, "operational", "另一分支草稿原话", [
    () => [draftCall("d-other", { title: "另一分支草稿标题" })],
  ]);

  const branchAsk = await runTurn(state, session.id, "operational", "当前分支问题", [() => [askCall("a-cur")]], {
    contextRunIds: [],
  });
  assert.equal(branchAsk.events.filter((e) => e.type === "ticket_ask").length, 1, "其他分支的 ask 不应计入上限");
  const branchMsgs = (branchAsk.provider.captured[0]?.messages ?? []).map((m) => m.content).join("\n");
  assert.equal(branchMsgs.includes("另一分支草稿标题"), false, "其他分支的草稿不应注入上下文");

  const branchDraft = await runTurn(state, session.id, "operational", "当前分支起草", [
    () => [draftCall("d-cur", { quotes: ["另一分支草稿原话"] })],
  ], {
    contextRunIds: [branchAsk.run.id],
  });
  assert.notEqual(otherAsk1.run.id, branchDraft.run.id);
  assert.notEqual(otherAsk2.run.id, branchDraft.run.id);
  assert.notEqual(otherDraft.run.id, branchDraft.run.id);
  assert.equal(branchDraft.events.filter((e) => e.type === "ticket_draft").length, 0, "不得引用其他分支的原话");
  const toolMsgs = (branchDraft.provider.answerInputs[0] ?? []).filter((m) => m.role === "tool");
  assert.equal(JSON.parse(toolMsgs[0].content).error.code, "TICKET_QUOTE_INVALID");
});
