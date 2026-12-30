const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { ValidationPipe } = require("@nestjs/common");
const { BusinessQueryAgentController } = require("../../dist/modules/business-query-agent/business-query-agent.controller.js");
const { UpdateSessionDto } = require("../../dist/modules/business-query-agent/business-query-agent.dto.js");
const { AgentStateManager } = require("../../dist/modules/business-query-agent/state-manager.js");
const { createPrisma, principalFor, USER_A } = require("../helpers/agent-fake-prisma.cjs");

const prismaRoot = join(__dirname, "..", "..", "prisma");
const OTHER = "22222222-2222-4222-8222-222222222222";

function harness() {
  const db = createPrisma();
  const state = new AgentStateManager(db);
  const controller = new BusinessQueryAgentController(state, {}, {}, { tryAcquire: () => ({ release() {} }) }, { record() {} });
  const as = (accessLevel = "operational", id = USER_A) => ({ agentPrincipal: { ...principalFor(accessLevel), user: { ...principalFor(accessLevel).user, id } } });
  const addRun = (sessionId, patch = {}) => db.agentRun.create({ data: { sessionId, userId: USER_A, clientMessageId: `cm-${db.store.runs.length}`, question: "问题", accessLevel: "operational", state: "completed", ...patch } });
  return { db, state, controller, as, addRun };
}

const status = (code, errorCode) => (error) => error.getStatus() === code && error.getResponse().code === errorCode;
const validate = (body) => new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }).transform(body, { type: "body", metatype: UpdateSessionDto });

test("迁移给会话表加两个可空列，不建表不建外键", () => {
  const sql = readFileSync(join(prismaRoot, "migrations", "20261126090000_agent_session_title", "migration.sql"), "utf8");
  assert.match(sql, /ALTER TABLE "agent_sessions"/);
  assert.match(sql, /ADD COLUMN\s+"title" VARCHAR\(100\)(,|;)/);
  assert.match(sql, /ADD COLUMN\s+"deleted_at" TIMESTAMP\(3\)(,|;)/);
  assert.doesNotMatch(sql, /NOT NULL|CREATE TABLE|FOREIGN KEY/);
});

test("本人改名：去首尾空白，不改更新时间", async () => {
  const { db, state, controller, as } = harness();
  const session = await state.createSession(USER_A);
  const before = db.store.sessions[0].updatedAt;
  const result = await controller.renameSession(session.id, await validate({ title: "  十月订单  " }), as());
  assert.deepEqual(result.data, { session_id: session.id, title: "十月订单" });
  assert.equal(db.store.sessions[0].title, "十月订单");
  assert.equal(db.store.sessions[0].updatedAt, before);
});

test("空白标题与超过 100 字被校验拒绝", async () => {
  await assert.rejects(validate({ title: "   " }));
  await assert.rejects(validate({ title: "长".repeat(101) }));
  await assert.rejects(validate({}));
  assert.equal((await validate({ title: "长".repeat(100) })).title.length, 100);
});

test("他人改名与删除都是 404，库里不变", async () => {
  const { db, state, controller, as } = harness();
  const session = await state.createSession(USER_A);
  await assert.rejects(controller.renameSession(session.id, { title: "抢改" }, as("full", OTHER)), status(404, "AGENT_SESSION_NOT_FOUND"));
  await assert.rejects(controller.deleteSession(session.id, as("full", OTHER)), status(404, "AGENT_SESSION_NOT_FOUND"));
  assert.equal(db.store.sessions[0].title, null);
  assert.equal(db.store.sessions[0].deletedAt, null);
});

test("删除后列表没有它，快照、提问、再删都是 404", async () => {
  const { db, state, controller, as } = harness();
  const session = await state.createSession(USER_A);
  const result = await controller.deleteSession(session.id, as());
  assert.deepEqual(result.data, { session_id: session.id });
  assert.ok(db.store.sessions[0].deletedAt instanceof Date);
  assert.deepEqual((await controller.listSessions(as())).data.sessions, []);
  const gone = status(404, "AGENT_SESSION_NOT_FOUND");
  await assert.rejects(controller.sessionSnapshot(session.id, as()), gone);
  await assert.rejects(controller.createRun(session.id, { question: "还在吗", client_message_id: OTHER }, as(), { setHeader() {} }), gone);
  await assert.rejects(controller.deleteSession(session.id, as()), gone);
});

test("有活动轮次时删除返回 409", async () => {
  const { db, state, controller, as, addRun } = harness();
  const session = await state.createSession(USER_A);
  await addRun(session.id, { state: "responding" });
  await assert.rejects(controller.deleteSession(session.id, as()), status(409, "RUN_IN_PROGRESS"));
  assert.equal(db.store.sessions[0].deletedAt, null);
});

test("普通档位看不到含财务轮次会话的自定义标题", async () => {
  const { state, controller, as, addRun } = harness();
  const finance = await state.createSession(USER_A);
  const plain = await state.createSession(USER_A);
  await addRun(finance.id, { accessLevel: "full" });
  await addRun(plain.id);
  await controller.renameSession(finance.id, { title: "应付款" }, as("full"));
  await controller.renameSession(plain.id, { title: "订单" }, as("full"));
  const titles = async (level) => Object.fromEntries((await controller.listSessions(as(level))).data.sessions.map((item) => [item.session_id, item.title]));
  assert.deepEqual(await titles("full"), { [finance.id]: "应付款", [plain.id]: "订单" });
  assert.deepEqual(await titles("operational"), { [finance.id]: null, [plain.id]: "订单" });
});

test("display_title：未命名会话取首条非空问题并折叠空白，最多 40 字", async () => {
  const { state, controller, as, addRun } = harness();
  const unnamed = await state.createSession(USER_A);
  const blankFirst = await state.createSession(USER_A);
  const longSession = await state.createSession(USER_A);
  const named = await state.createSession(USER_A);
  const empty = await state.createSession(USER_A);

  await addRun(unnamed.id, { question: " 这周  有哪些订单 ", createdAt: new Date("2026-12-30T01:00:00.000Z") });
  await addRun(unnamed.id, { question: "第二个问题", createdAt: new Date("2026-12-30T02:00:00.000Z") });
  await addRun(blankFirst.id, { question: "   \n\t ", createdAt: new Date("2026-12-30T01:00:00.000Z") });
  await addRun(blankFirst.id, { question: "  真正的  首问\n内容 ", createdAt: new Date("2026-12-30T02:00:00.000Z") });
  await addRun(longSession.id, { question: "字".repeat(45), createdAt: new Date("2026-12-30T01:00:00.000Z") });
  await addRun(named.id, { question: "原始首问", createdAt: new Date("2026-12-30T01:00:00.000Z") });
  await controller.renameSession(named.id, { title: "自定义名称" }, as());

  const byId = Object.fromEntries((await controller.listSessions(as())).data.sessions.map((item) => [item.session_id, item]));
  assert.equal(byId[unnamed.id].display_title, "这周 有哪些订单");
  assert.equal(byId[unnamed.id].title, null);
  assert.equal(byId[blankFirst.id].display_title, "真正的 首问 内容");
  assert.equal(byId[longSession.id].display_title, "字".repeat(40));
  assert.equal(byId[named.id].display_title, "自定义名称");
  assert.equal(byId[named.id].title, "自定义名称");
  assert.equal(byId[empty.id].display_title, null);
});

test("display_title：按字符截断 40 个，不把表情等代理对切成半个", async () => {
  const { state, controller, as, addRun } = harness();
  const emojiAtBoundary = await state.createSession(USER_A);
  const emojiHeavy = await state.createSession(USER_A);
  await addRun(emojiAtBoundary.id, { question: `${"甲".repeat(39)}😀多余`, createdAt: new Date("2026-12-30T01:00:00.000Z") });
  await addRun(emojiHeavy.id, { question: "🚀".repeat(45), createdAt: new Date("2026-12-30T01:00:00.000Z") });

  const byId = Object.fromEntries((await controller.listSessions(as())).data.sessions.map((item) => [item.session_id, item]));
  assert.equal(byId[emojiAtBoundary.id].display_title, `${"甲".repeat(39)}😀`);
  assert.equal(Array.from(byId[emojiAtBoundary.id].display_title).length, 40);
  assert.equal(byId[emojiAtBoundary.id].display_title.isWellFormed(), true);
  assert.equal(byId[emojiHeavy.id].display_title, "🚀".repeat(40));
  assert.equal(Array.from(byId[emojiHeavy.id].display_title).length, 40);
  assert.equal(byId[emojiHeavy.id].display_title.isWellFormed(), true);
});

test("display_title：需隐藏的会话返回 null 且响应不含首问", async () => {
  const { db, state, controller, as, addRun } = harness();
  const finance = await state.createSession(USER_A);
  const plain = await state.createSession(USER_A);
  await addRun(finance.id, { accessLevel: "full", question: "机密财务毛利报表" });
  await addRun(plain.id, { accessLevel: "operational", question: "本周发货列表" });

  const originalFindMany = db.agentRun.findMany;
  const originalQueryRaw = db.$queryRaw;
  let findManyQueries = 0;
  let queryRawQueries = 0;
  db.agentRun.findMany = async (...args) => {
    findManyQueries += 1;
    return originalFindMany(...args);
  };
  db.$queryRaw = async (...args) => {
    queryRawQueries += 1;
    return originalQueryRaw(...args);
  };

  const response = await controller.listSessions(as("operational"));
  const serialized = JSON.stringify(response);
  assert.equal(serialized.includes("机密财务毛利报表"), false);
  const byId = Object.fromEntries(response.data.sessions.map((item) => [item.session_id, item]));
  assert.equal(byId[finance.id].display_title, null);
  assert.equal(byId[finance.id].title, null);
  assert.equal(byId[plain.id].display_title, "本周发货列表");
  assert.equal(findManyQueries, 1, "一次查 hidden");
  assert.equal(queryRawQueries, 1, "一次批量参数化查询首问，不逐个会话查询");
});

test("GET sessions 只对最近 20 个未命名会话查询首问", async () => {
  const { db, state, controller, as, addRun } = harness();
  const baseTime = Date.parse("2026-12-30T10:00:00.000Z");
  const created = [];
  for (let i = 0; i < 25; i += 1) {
    const s = await state.createSession(USER_A);
    s.updatedAt = new Date(baseTime - i * 60_000);
    await addRun(s.id, { question: `问题-${i}` });
    created.push(s);
  }
  const origListSessions = state.listSessions.bind(state);
  state.listSessions = async (userId) => (await origListSessions(userId)).sort((a, b) => b.updatedAt - a.updatedAt);

  let capturedIds = null;
  const origFirst = state.firstQuestionsBySession.bind(state);
  state.firstQuestionsBySession = async (userId, ids) => {
    capturedIds = [...ids];
    return origFirst(userId, ids);
  };

  await controller.listSessions(as());
  assert.equal(capturedIds.length, 20);
  assert.ok(capturedIds.includes(created[0].id));
  assert.ok(capturedIds.includes(created[19].id));
  assert.ok(!capturedIds.includes(created[20].id));
});

test("firstQuestionsBySession 使用参数化 $queryRaw，不调用 $queryRawUnsafe 或 findMany", async () => {
  const { db, state } = harness();
  const s1 = await state.createSession(USER_A);
  let queryRawCalls = 0;
  let queryRawUnsafeCalls = 0;
  let findManyCalls = 0;
  db.$queryRaw = async (sql) => {
    queryRawCalls += 1;
    assert.ok(sql && typeof sql === "object" && Array.isArray(sql.values), "必须使用 Prisma.sql 参数化查询");
    assert.ok(sql.strings.join("?").toUpperCase().includes("DISTINCT ON"), "必须使用 DISTINCT ON");
    return [{ session_id: s1.id, question: " 来自  数据库 " }];
  };
  db.$queryRawUnsafe = async () => {
    queryRawUnsafeCalls += 1;
    return [];
  };
  db.agentRun.findMany = async () => {
    findManyCalls += 1;
    return [];
  };
  const map = await state.firstQuestionsBySession(USER_A, [s1.id]);
  assert.equal(queryRawCalls, 1);
  assert.equal(queryRawUnsafeCalls, 0);
  assert.equal(findManyCalls, 0);
  assert.equal(map.get(s1.id), "来自 数据库");
});
