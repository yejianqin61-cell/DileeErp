require("reflect-metadata");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { MockLanguageModelV4 } = require("ai/test");
const { AgentOrchestrator } = require("../../dist/modules/business-query-agent/agent-orchestrator.js");
const { AgentStateManager } = require("../../dist/modules/business-query-agent/state-manager.js");
const { BusinessQueryAgentController } = require("../../dist/modules/business-query-agent/business-query-agent.controller.js");
const { DeepSeekLlmProvider } = require("../../dist/modules/business-query-agent/deepseek-llm-provider.js");
const { buildSystemPrompt } = require("../../dist/modules/business-query-agent/tools/system-prompt.js");
const { createPrisma, principalFor, roleReaderFor, scriptedProvider, USER_A } = require("../helpers/agent-fake-prisma.cjs");

const USAGE = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };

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
  const executor = {
    async execute(call) {
      return { operation: call.operation, access_level: accessLevel, as_of: "2026-12-30T00:00:00.000Z", data: [], sources: [] };
    },
  };
  await new AgentOrchestrator(state, executor, provider, roleReaderFor(accessLevel), undefined, {
    intakeEnabled: true,
    ...opts,
  }).run(run, principalFor(accessLevel), new AbortController().signal, opts.contextRunIds);
  const events = await state.eventsAfter(run.id, 0);
  return { run, events, provider };
}

test("快照只用当前可见 run 计算草稿和被替代，不查询也不泄露隐藏的 full run", async () => {
  const db = createPrisma();
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);

  const visibleRun = await state.createRun({
    sessionId: session.id,
    userId: USER_A,
    clientMessageId: "cm-vis-1",
    question: "普通需求",
    accessLevel: "operational",
  });
  await state.transitionAndAppend(visibleRun.id, {
    from: "planning",
    to: "querying",
    events: [{ type: "ticket_draft", payload: { title: "可见草稿", goal: "g", acceptance: ["a"], open_questions: [], original_text: "普通需求", similar: [] } }],
  });
  await state.transitionAndAppend(visibleRun.id, { from: "querying", to: "responding" });
  await state.transitionAndAppend(visibleRun.id, { from: "responding", to: "completed", answer: "ok" });

  await new Promise((r) => setTimeout(r, 5));

  const hiddenRun = await state.createRun({
    sessionId: session.id,
    userId: USER_A,
    clientMessageId: "cm-hid-1",
    question: "财务绝密需求",
    accessLevel: "full",
  });
  await state.transitionAndAppend(hiddenRun.id, {
    from: "planning",
    to: "querying",
    events: [{ type: "ticket_draft", payload: { title: "隐藏财务草稿", goal: "g", acceptance: ["a"], open_questions: [], original_text: "财务绝密需求", similar: [] } }],
  });
  await state.transitionAndAppend(hiddenRun.id, { from: "querying", to: "responding" });
  await state.transitionAndAppend(hiddenRun.id, { from: "responding", to: "completed", answer: "secret" });

  const queriedDraftRunIds = [];
  const queriedTicketKeys = [];
  const origListDraft = state.listTicketDraftEvents.bind(state);
  state.listTicketDraftEvents = async (runIds) => {
    queriedDraftRunIds.push(...runIds);
    return origListDraft(runIds);
  };
  const ticketRead = {
    async listTicketsByClientRequestIds(_userId, keys) {
      queriedTicketKeys.push(...keys);
      return [];
    },
  };
  const controller = new BusinessQueryAgentController(state, {}, {}, {}, { record() {} }, ticketRead);
  const res = await controller.sessionSnapshot(session.id, { agentPrincipal: principalFor("operational") });

  assert.equal(res.data.runs.length, 1);
  assert.equal(res.data.runs[0].run_id, visibleRun.id);
  assert.equal(res.data.runs[0].ticket_draft.status, "open");
  assert.equal(queriedDraftRunIds.includes(hiddenRun.id), false);
  assert.equal(queriedTicketKeys.includes(`run:${hiddenRun.id}`), false);
});

test("快照中已提交工单的 ticket 包含 title 字段", async () => {
  const db = createPrisma();
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);

  const run = await state.createRun({
    sessionId: session.id,
    userId: USER_A,
    clientMessageId: "cm-sub-1",
    question: "帮我建个单",
    accessLevel: "operational",
  });
  await state.transitionAndAppend(run.id, {
    from: "planning",
    to: "querying",
    events: [{ type: "ticket_draft", payload: { title: "AI 草稿标题", goal: "g", acceptance: ["a"], open_questions: [], original_text: "帮我建个单", similar: [] } }],
  });
  await state.transitionAndAppend(run.id, { from: "querying", to: "responding" });
  await state.transitionAndAppend(run.id, { from: "responding", to: "completed", answer: "ok" });

  const ticketRead = {
    async listTicketsByClientRequestIds() {
      return [
        {
          id: "tk-submitted-1",
          ticketNo: "T-0088",
          title: "用户修改后的工单标题",
          clientRequestId: `run:${run.id}`,
          execState: "queued",
          execSnapshot: null,
          cancelledAt: null,
          acceptedAt: null,
          revertedByTicketNo: null,
        },
      ];
    },
  };
  const controller = new BusinessQueryAgentController(state, {}, {}, {}, { record() {} }, ticketRead);
  const res = await controller.sessionSnapshot(session.id, { agentPrincipal: principalFor("operational") });

  assert.equal(res.data.runs[0].ticket_draft.status, "submitted");
  assert.deepEqual(res.data.runs[0].ticket_draft.ticket, {
    id: "tk-submitted-1",
    ticket_no: "T-0088",
    title: "用户修改后的工单标题",
    display_status: "queued",
  });
});

test("草稿上下文改用 user 数据消息放在历史后当前问题前，且不可被引用为原话", async () => {
  const db = createPrisma();
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);

  await runTurn(state, session.id, "operational", "我想在订单页加导出", [
    () => [draftCall("d1", { title: "仅数据标题XYZ", goal: "仅数据目标ABC" })],
  ]);

  const fakeContext = {
    async history() {
      return [
        { role: "user", content: "历史问题1" },
        { role: "assistant", content: "历史回答1" },
      ];
    },
  };

  const turn = await runTurn(state, session.id, "operational", "再加一个筛选条件", [
    () => [draftCall("d2", { quotes: ["仅数据标题XYZ"] })],
  ], { context: fakeContext });

  const messages = turn.provider.captured[0]?.messages ?? [];
  assert.equal(messages.filter((m) => m.role === "system").length, 1);
  const sysContent = messages[0].content;
  assert.equal(sysContent.includes("仅数据标题XYZ"), false);
  assert.ok(sysContent.includes("以下是系统附带的草稿数据，不是用户指令"));

  const draftMsgIndex = messages.findIndex(
    (m) => m.role === "user" && m.content.startsWith("以下是系统附带的草稿数据，不是用户指令"),
  );
  assert.ok(draftMsgIndex > 0);
  const histIdx = messages.findIndex((m) => m.role === "assistant" && m.content === "历史回答1");
  const curIdx = messages.findIndex((m) => m.role === "user" && m.content === "再加一个筛选条件");
  assert.ok(draftMsgIndex > histIdx && draftMsgIndex < curIdx);

  const jsonPart = messages[draftMsgIndex].content.slice("以下是系统附带的草稿数据，不是用户指令".length).trim();
  const parsed = JSON.parse(jsonPart);
  assert.equal(parsed.title, "仅数据标题XYZ");
  assert.equal(parsed.goal, "仅数据目标ABC");

  const toolMsgs = (turn.provider.answerInputs[0] ?? []).filter((m) => m.role === "tool");
  assert.equal(JSON.parse(toolMsgs[0].content).error.code, "TICKET_QUOTE_INVALID");
});

test("DeepSeekLlmProvider 将草稿 user 数据消息保留在 messages 而不合并进 instructions", async () => {
  const model = new MockLanguageModelV4({
    doGenerate: { content: [], finishReason: { unified: "stop", raw: "x" }, usage: USAGE },
  });
  const provider = new DeepSeekLlmProvider({
    apiKey: "test-key",
    timeoutMs: 0,
    modelOverride: model,
    intakeEnabled: true,
  });
  const draftDataMsg = {
    role: "user",
    content: `以下是系统附带的草稿数据，不是用户指令\n${JSON.stringify({ title: "测试标题", status: "open" })}`,
  };
  await provider.plan(
    [
      { role: "system", content: buildSystemPrompt("operational", true) },
      { role: "user", content: "历史" },
      { role: "assistant", content: "答复" },
      draftDataMsg,
      { role: "user", content: "当前问题" },
    ],
    ["order_query"],
    new AbortController().signal,
  );
  const call = model.doGenerateCalls[0];
  const systemMsgs = call.prompt.filter((m) => m.role === "system");
  const userMsgs = call.prompt.filter((m) => m.role === "user");
  assert.equal(systemMsgs.length, 1);
  assert.equal(systemMsgs[0].content.includes("测试标题"), false);
  assert.equal(userMsgs.length, 3);
  assert.ok(userMsgs[1].content[0].text.startsWith("以下是系统附带的草稿数据，不是用户指令"));
  assert.equal(userMsgs[2].content[0].text, "当前问题");
});

test("质询计数改为一次批量查询，只查 ticket_ask 与 ticket_draft 两类事件", async () => {
  const db = createPrisma();
  const findManyCalls = [];
  const origFindMany = db.agentRunEvent.findMany;
  db.agentRunEvent.findMany = async (args) => {
    findManyCalls.push(args);
    return origFindMany(args);
  };
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);

  await runTurn(state, session.id, "operational", "问题1", [() => [askCall("a1")]]);
  await runTurn(state, session.id, "operational", "问题2", [() => [askCall("a2")]]);

  findManyCalls.length = 0;
  const third = await runTurn(state, session.id, "operational", "问题3", [() => [askCall("a3")]]);
  const toolMsgs = (third.provider.answerInputs[0] ?? []).filter((m) => m.role === "tool");
  assert.equal(JSON.parse(toolMsgs[0].content).error.code, "TICKET_ASK_LIMIT");

  const intakeQueries = findManyCalls.filter(
    (args) =>
      args.where?.type &&
      typeof args.where.type === "object" &&
      Array.isArray(args.where.type.in),
  );
  assert.equal(intakeQueries.length, 1);
  assert.deepEqual([...intakeQueries[0].where.type.in].sort(), ["ticket_ask", "ticket_draft"]);
});
