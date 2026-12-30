const assert = require("node:assert/strict");
const { test } = require("node:test");
const { AgentOrchestrator } = require("../../dist/modules/business-query-agent/agent-orchestrator.js");
const { AgentStateManager, AGENT_EVENT_TYPES } = require("../../dist/modules/business-query-agent/state-manager.js");
const { StreamTransport } = require("../../dist/modules/business-query-agent/stream-transport.js");
const { createPrisma, principalFor, roleReaderFor, scriptedProvider, USER_A } = require("../helpers/agent-fake-prisma.cjs");

const askCall = (id, questions = ["请问是在哪个页面遇到的？"]) => ({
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
    title: "订单页增加导出",
    goal: "在销售订单列表页支持导出 Excel",
    acceptance: ["点击导出下载 Excel"],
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
  const toolMessages = (provider.answerInputs[0] ?? []).filter((m) => m.role === "tool");
  return { run, events, provider, toolMessages };
}

test("用例1：模型调用 ask，写 1 条内部事件，SSE 收不到，工单数 0", async () => {
  assert.ok(AGENT_EVENT_TYPES.includes("ticket_ask"));
  assert.ok(AGENT_EVENT_TYPES.includes("ticket_draft"));

  const db = createPrisma();
  db.store.tickets = [];
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);

  const res = await runTurn(state, session.id, "operational", "导出不好用", [() => [askCall("a1")]]);
  const asks = res.events.filter((e) => e.type === "ticket_ask");
  assert.equal(asks.length, 1);
  assert.deepEqual(asks[0].payload, { questions: ["请问是在哪个页面遇到的？"] });
  assert.ok(res.toolMessages[0].content.includes("自然语言问用户"));
  assert.equal(db.store.tickets.length, 0);

  const chunks = [];
  const response = {
    status() { return this; },
    setHeader() { return this; },
    flushHeaders() {},
    on() {},
    write(chunk) { chunks.push(chunk); return true; },
    end() { this.writableEnded = true; },
  };
  const transportState = {
    async eventsAfter() {
      return [
        { seq: 1, type: "ticket_ask", payload: { questions: ["请问是在哪个页面？"] }, createdAt: new Date() },
        { seq: 2, type: "completed", payload: {}, createdAt: new Date() },
      ];
    },
  };
  await new StreamTransport(transportState, roleReaderFor("operational")).follow(response, res.run, 0);
  const body = chunks.join("");
  assert.equal(body.includes("ticket_ask"), false);
  assert.equal(body.includes("请问是在哪个页面"), false);
  assert.ok(body.includes('"completed"'));
});

test("用例2：第 3 轮仍 ask 返回 TICKET_ASK_LIMIT，随后可 draft", async () => {
  const db = createPrisma();
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);

  await runTurn(state, session.id, "operational", "想改功能", [() => [askCall("a1", ["哪个页面？"])]]);
  await runTurn(state, session.id, "operational", "订单页", [() => [askCall("a2", ["现在怎样？"])]]);

  const third = await runTurn(state, session.id, "operational", "太慢了", [
    () => [askCall("a3", ["还有呢？"])],
    () => [draftCall("d1", { open_questions: ["具体导出哪些列？"] })],
  ]);
  const errMsg = JSON.parse(third.toolMessages[0].content);
  assert.equal(errMsg.error.code, "TICKET_ASK_LIMIT");
  const drafts = third.events.filter((e) => e.type === "ticket_draft");
  assert.equal(drafts.length, 1);
  assert.deepEqual(drafts[0].payload.open_questions, ["具体导出哪些列？"]);
});

test("用例3：draft 的引文被改了一个字返回 TICKET_QUOTE_INVALID，模型可改正", async () => {
  const db = createPrisma();
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);

  const res = await runTurn(state, session.id, "operational", "订单页没有导出按钮", [
    () => [draftCall("d1", { quotes: ["订单页没有导入按钮"] })],
    () => [draftCall("d2", { quotes: ["订单页没有导出按钮"] })],
  ]);
  assert.equal(JSON.parse(res.toolMessages[0].content).error.code, "TICKET_QUOTE_INVALID");
  const drafts = res.events.filter((e) => e.type === "ticket_draft");
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].payload.original_text, "订单页没有导出按钮");
});

test("用例4：正常 draft，SSE 收到草稿，原话逐字一致，工单数仍为 0", async () => {
  const db = createPrisma();
  db.store.tickets = [];
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);

  const r1 = await runTurn(state, session.id, "operational", "希望销售单支持批量导出", []);
  assert.ok(r1.run.id);
  const r2 = await runTurn(state, session.id, "operational", "要 Excel 格式", [
    () => [draftCall("d1", { quotes: ["希望销售单支持批量导出"] })],
  ]);
  const drafts = r2.events.filter((e) => e.type === "ticket_draft");
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].payload.original_text, "希望销售单支持批量导出\n要 Excel 格式");
  assert.equal(db.store.tickets.length, 0);

  const chunks = [];
  const response = {
    status() { return this; },
    setHeader() { return this; },
    flushHeaders() {},
    on() {},
    write(chunk) { chunks.push(chunk); return true; },
    end() { this.writableEnded = true; },
  };
  const transportState = {
    async eventsAfter() {
      return [
        { seq: 1, type: "ticket_draft", payload: drafts[0].payload, createdAt: new Date() },
        { seq: 2, type: "completed", payload: {}, createdAt: new Date() },
      ];
    },
  };
  await new StreamTransport(transportState, roleReaderFor("operational")).follow(response, r2.run, 0);
  const body = chunks.join("");
  assert.ok(body.includes('"ticket_draft"'));
  assert.ok(body.includes("希望销售单支持批量导出"));
});

test("用例5：原话含「应收金额」时 finance_related=true", async () => {
  const db = createPrisma();
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);

  const res = await runTurn(state, session.id, "operational", "想导出应收金额汇总", [
    () => [draftCall("d1", { finance_related: false })],
  ]);
  const drafts = res.events.filter((e) => e.type === "ticket_draft");
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].payload.finance_related, true);
});

test("用例13：普通查询问题不产生 ticket_* 事件", async () => {
  const db = createPrisma();
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);

  const res = await runTurn(state, session.id, "operational", "哪些采购到货超期", [
    () => [{ id: "q1", tool: "procurement_query", operation: "list_overdue_arrivals", args: {} }],
  ]);
  assert.equal(res.events.some((e) => e.type === "ticket_ask" || e.type === "ticket_draft"), false);
});

test("同一 run 不允许 ask 与 draft 都成功，也不允许 ask 两次", async () => {
  const db = createPrisma();
  const state = new AgentStateManager(db);
  const session = await state.createSession(USER_A);

  const res = await runTurn(state, session.id, "operational", "我要提个需求", [
    () => [askCall("a1")],
    () => [askCall("a2")],
    () => [draftCall("d1")],
  ]);
  assert.equal(res.events.filter((e) => e.type === "ticket_ask").length, 1);
  assert.equal(res.events.filter((e) => e.type === "ticket_draft").length, 0);
  assert.equal(JSON.parse(res.toolMessages[1].content).error.code, "TICKET_ASK_LIMIT");
  assert.equal(JSON.parse(res.toolMessages[2].content).error.code, "TICKET_INTAKE_CONFLICT");
});
