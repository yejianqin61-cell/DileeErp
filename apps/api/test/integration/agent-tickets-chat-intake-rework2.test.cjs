require("reflect-metadata");
const assert = require("node:assert/strict");
const { test, before, after, beforeEach } = require("node:test");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const cookieParser = require("cookie-parser");
const { Test } = require("@nestjs/testing");
const { ValidationPipe } = require("@nestjs/common");
const { PrismaClient } = require("@prisma/client");
const { requireTestDatabaseUrl } = require("../../../../tests/helpers/test-context.cjs");

const TEST_DATABASE_URL = requireTestDatabaseUrl();
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.AGENT_STATE_DATABASE_URL = TEST_DATABASE_URL;
process.env.AGENT_READ_DATABASE_URL = TEST_DATABASE_URL;
process.env.AGENT_TICKETS_ENABLED = "true";
process.env.AGENT_LLM_PROVIDER = "fake";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t13-rw2-"));
process.env.ATTACHMENT_STORAGE_PATH = attachmentDir;

const { AppModule } = require("../../dist/app.module.js");
const { AgentOrchestrator } = require("../../dist/modules/business-query-agent/agent-orchestrator.js");
const { AgentStateManager } = require("../../dist/modules/business-query-agent/state-manager.js");
const { TicketIntakeReadService } = require("../../dist/modules/agent-tickets/ticket-intake-read.service.js");
const { ResponseEnvelopeInterceptor } = require("../../dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../dist/platform/http/validation-exception.factory.js");
const { installBigIntJson } = require("../../dist/platform/http/bigint-json.js");
installBigIntJson();

const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });

let app;
let baseUrl;
const createdUserIds = [];
const createdRoleIds = [];

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

async function ensureRole(key) {
  const existing = await prisma.role.findFirst({ where: { key, deletedAt: null } });
  if (existing) return existing.id;
  const created = await prisma.role.create({
    data: { key, name: `t13rw2_${key}`, createdBy: "00000000-0000-0000-0000-000000000000", updatedBy: "00000000-0000-0000-0000-000000000000" },
  });
  createdRoleIds.push(created.id);
  return created.id;
}

async function createUserWithRoles(label, roleKeys) {
  const id = randomUUID();
  await prisma.user.create({
    data: {
      id,
      username: `t13rw2_${label}_${id.slice(0, 8)}`,
      displayName: `T13RW2 ${label}`,
      passwordHash: "not-a-real-hash",
      isActive: true,
      createdBy: id,
      updatedBy: id,
    },
  });
  createdUserIds.push(id);
  for (const key of roleKeys) {
    const rid = await ensureRole(key);
    await prisma.userRole.create({ data: { userId: id, roleId: rid } });
  }
  const token = randomBytes(24).toString("base64url");
  await prisma.session.create({
    data: { tokenHash: hashToken(token), userId: id, expiresAt: new Date(Date.now() + 3600_000), createdBy: id, updatedBy: id },
  });
  return { id, cookie: `dilee_session=${token}`, roleKeys };
}

async function resetTables() {
  await prisma.agentNotification.deleteMany();
  await prisma.agentTicketEvent.deleteMany();
  await prisma.agentTicketCommand.deleteMany();
  await prisma.agentTicketMessage.deleteMany();
  await prisma.agentTicket.deleteMany();
  await prisma.agentRunEvent.deleteMany();
  await prisma.agentRun.deleteMany();
  await prisma.agentSession.deleteMany();
  await prisma.auditEvent.deleteMany({ where: { entityType: "agent_ticket" } });
}

async function req(method, path, body, { cookie } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function seedDraftRun(userId, sessionId, { question, draftPayload, accessLevel = "operational", createdAt }) {
  const runId = randomUUID();
  await prisma.agentRun.create({
    data: {
      id: runId,
      sessionId,
      userId,
      clientMessageId: `cm-${runId.slice(0, 12)}`,
      question,
      answer: "请核对草稿并点击确认建单",
      state: "completed",
      accessLevel,
      ...(createdAt ? { createdAt } : {}),
    },
  });
  await prisma.agentRunEvent.createMany({
    data: [
      { runId, seq: 1, type: "state", payload: { state: "planning" } },
      { runId, seq: 2, type: "ticket_draft", payload: draftPayload, ...(createdAt ? { createdAt } : {}) },
      { runId, seq: 3, type: "completed", payload: { answer: "请核对草稿并点击确认建单" } },
    ],
  });
  return runId;
}

before(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = moduleRef.createNestApplication();
  app.setGlobalPrefix("api/v1");
  app.use(cookieParser());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      exceptionFactory: validationExceptionFactory,
    }),
  );
  app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
});

beforeEach(async () => {
  await resetTables();
});

after(async () => {
  try {
    await resetTables();
    if (createdUserIds.length > 0) {
      await prisma.session.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.userRole.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    if (createdRoleIds.length > 0) {
      await prisma.role.deleteMany({ where: { id: { in: createdRoleIds } } });
    }
  } finally {
    if (app) await app.close();
    await prisma.$disconnect();
    rmSync(attachmentDir, { recursive: true, force: true });
  }
});

test("事项1：full 草稿在用户降权为 operational 后提交（含已建单后重复提交）返回 404", async () => {
  const user = await createUserWithRoles("downgrade", ["caiwu"]);
  const session = await prisma.agentSession.create({ data: { id: randomUUID(), userId: user.id } });
  const runId = await seedDraftRun(user.id, session.id, {
    question: "财务报表导出",
    accessLevel: "full",
    draftPayload: {
      title: "财务报表导出",
      goal: "导出财务报表",
      acceptance: ["能下载 Excel"],
      module: "finance",
      page_path: "/finance/reports",
      finance_related: true,
      open_questions: [],
      original_text: "财务报表导出",
      similar: [],
    },
  });

  const firstSubmit = await req(
    "POST",
    "/business-query/tickets/from-draft",
    { run_id: runId, title: "财务报表导出", goal: "导出财务报表", acceptance: ["能下载 Excel"], module: "finance" },
    { cookie: user.cookie },
  );
  assert.equal(firstSubmit.status, 201);

  await prisma.userRole.deleteMany({ where: { userId: user.id } });
  const opRoleId = await ensureRole("qita");
  await prisma.userRole.create({ data: { userId: user.id, roleId: opRoleId } });

  const repeatAfterDowngrade = await req(
    "POST",
    "/business-query/tickets/from-draft",
    { run_id: runId, title: "财务报表导出", goal: "导出财务报表", acceptance: ["能下载 Excel"], module: "finance" },
    { cookie: user.cookie },
  );
  assert.equal(repeatAfterDowngrade.status, 404);
  assert.equal(repeatAfterDowngrade.json.error.code, "DRAFT_NOT_FOUND");
});

test("事项2：降权为 operational 后提交普通草稿时，被替代判断忽略更新的 full 草稿", async () => {
  const user = await createUserWithRoles("op_superseded", ["qita"]);
  const session = await prisma.agentSession.create({ data: { id: randomUUID(), userId: user.id } });
  const opRunId = await seedDraftRun(user.id, session.id, {
    question: "普通需求",
    accessLevel: "operational",
    createdAt: new Date("2026-12-30T10:00:00.000Z"),
    draftPayload: {
      title: "普通草稿",
      goal: "普通目标",
      acceptance: ["验收"],
      module: "sales",
      page_path: null,
      finance_related: false,
      open_questions: [],
      original_text: "普通需求",
      similar: [],
    },
  });
  await seedDraftRun(user.id, session.id, {
    question: "财务需求",
    accessLevel: "full",
    createdAt: new Date("2026-12-30T10:05:00.000Z"),
    draftPayload: {
      title: "财务草稿",
      goal: "财务目标",
      acceptance: ["验收"],
      module: "finance",
      page_path: null,
      finance_related: true,
      open_questions: [],
      original_text: "财务需求",
      similar: [],
    },
  });

  const res = await req(
    "POST",
    "/business-query/tickets/from-draft",
    { run_id: opRunId, title: "普通草稿", goal: "普通目标", acceptance: ["验收"] },
    { cookie: user.cookie },
  );
  assert.equal(res.status, 201);
});

test("事项3：context_run_ids 为空、不含自身、含他人或其他会话 runId 时返回 400 CONTEXT_INVALID", async () => {
  const alice = await createUserWithRoles("ctx_a", ["qita"]);
  const bob = await createUserWithRoles("ctx_b", ["qita"]);
  const session1 = await prisma.agentSession.create({ data: { id: randomUUID(), userId: alice.id } });
  const session2 = await prisma.agentSession.create({ data: { id: randomUUID(), userId: alice.id } });
  const bobSession = await prisma.agentSession.create({ data: { id: randomUUID(), userId: bob.id } });

  const run1 = await seedDraftRun(alice.id, session1.id, {
    question: "草稿1",
    draftPayload: { title: "t1", goal: "g1", acceptance: ["a1"], open_questions: [], original_text: "草稿1", similar: [] },
  });
  const otherSessionRun = await seedDraftRun(alice.id, session2.id, {
    question: "其他会话",
    draftPayload: { title: "t2", goal: "g2", acceptance: ["a2"], open_questions: [], original_text: "其他会话", similar: [] },
  });
  const bobRun = await seedDraftRun(bob.id, bobSession.id, {
    question: "他人的",
    draftPayload: { title: "t3", goal: "g3", acceptance: ["a3"], open_questions: [], original_text: "他人的", similar: [] },
  });

  const base = { run_id: run1, title: "t1", goal: "g1", acceptance: ["a1"] };

  const emptyRes = await req("POST", "/business-query/tickets/from-draft", { ...base, context_run_ids: [] }, { cookie: alice.cookie });
  assert.equal(emptyRes.status, 400);
  assert.equal(emptyRes.json.error.code, "CONTEXT_INVALID");

  const missingSelf = await req("POST", "/business-query/tickets/from-draft", { ...base, context_run_ids: [randomUUID()] }, { cookie: alice.cookie });
  assert.equal(missingSelf.status, 400);
  assert.equal(missingSelf.json.error.code, "CONTEXT_INVALID");

  const otherSessionRes = await req("POST", "/business-query/tickets/from-draft", { ...base, context_run_ids: [run1, otherSessionRun] }, { cookie: alice.cookie });
  assert.equal(otherSessionRes.status, 400);
  assert.equal(otherSessionRes.json.error.code, "CONTEXT_INVALID");

  const otherUserRes = await req("POST", "/business-query/tickets/from-draft", { ...base, context_run_ids: [run1, bobRun] }, { cookie: alice.cookie });
  assert.equal(otherUserRes.status, 400);
  assert.equal(otherUserRes.json.error.code, "CONTEXT_INVALID");
});

test("事项6：经真实 AgentOrchestrator 与 TicketIntakeReadService 过滤他人财务工单", async () => {
  const alice = await createUserWithRoles("orch_a", ["qita"]);
  const financeUser = await createUserWithRoles("orch_fin", ["caiwu"]);

  await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: financeUser.id,
      ticketNo: "T-FIN-99",
      title: "应收金额导出 Excel",
      originalText: "希望应收金额列表页导出 Excel",
      visibility: "finance",
    },
  });
  await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: financeUser.id,
      ticketNo: "T-PUB-99",
      title: "销售订单导出 Excel",
      originalText: "希望销售订单列表页导出 Excel",
      visibility: "normal",
    },
  });

  const ticketRead = app.get(TicketIntakeReadService);
  const state = new AgentStateManager(prisma);
  const roleReader = {
    async readActiveRoleKeys(userId) {
      return userId === financeUser.id ? ["caiwu"] : ["qita"];
    },
  };
  const session = await state.createSession(alice.id);
  const run = await state.createRun({
    sessionId: session.id,
    userId: alice.id,
    clientMessageId: `cm-${randomUUID().slice(0, 12)}`,
    question: "希望应收金额列表页导出 Excel",
    accessLevel: "operational",
  });
  let step = 0;
  const provider = {
    name: "fake-orch",
    async plan() {
      step += 1;
      if (step === 1) {
        return {
          toolCalls: [{
            id: "d1",
            tool: "ticket_intake",
            operation: "draft",
            args: {
              title: "应收金额导出 Excel",
              goal: "导出应收金额 Excel",
              acceptance: ["能下载 Excel"],
              module: "sales",
            },
          }],
        };
      }
      return { toolCalls: [] };
    },
    async *streamAnswer() {
      yield { type: "text", text: "请核对草稿" };
    },
  };
  const orchestrator = new AgentOrchestrator(state, { async execute() { throw new Error("unused"); } }, provider, roleReader, undefined, {
    intakeEnabled: true,
    ticketRead,
    similarTickets: async (userId, title, originalText) => {
      const roleKeys = await roleReader.readActiveRoleKeys(userId);
      return ticketRead.findSimilarTickets(userId, roleKeys, title, originalText);
    },
  });
  await orchestrator.run(run, { user: { id: alice.id, username: "a", display_name: "A" }, accessLevel: "operational" }, new AbortController().signal);
  const events = await state.eventsAfter(run.id, 0);
  const draft = events.find((e) => e.type === "ticket_draft");
  assert.ok(draft);
  assert.equal(draft.payload.similar.some((item) => item.ticket_no === "T-FIN-99"), false);
  assert.equal(draft.payload.similar.some((item) => item.ticket_no === "T-PUB-99"), true);
});

test("事项7：title/goal/acceptance/open_questions 纯空白返回 400；finance_related 从 true 改 false 记审计 finance_downgraded", async () => {
  const user = await createUserWithRoles("trim_audit", ["laoban"]);
  const session = await prisma.agentSession.create({ data: { id: randomUUID(), userId: user.id } });
  const runId = await seedDraftRun(user.id, session.id, {
    question: "应收汇总导出",
    accessLevel: "full",
    draftPayload: {
      title: "应收汇总导出",
      goal: "导出汇总",
      acceptance: ["能下载"],
      module: "sales",
      page_path: "/sales/orders",
      finance_related: true,
      open_questions: [],
      original_text: "应收汇总导出",
      similar: [],
    },
  });

  const base = { run_id: runId, title: "有效标题", goal: "有效目标", acceptance: ["有效验收"] };
  assert.equal((await req("POST", "/business-query/tickets/from-draft", { ...base, title: "   " }, { cookie: user.cookie })).status, 400);
  assert.equal((await req("POST", "/business-query/tickets/from-draft", { ...base, goal: " \t\n " }, { cookie: user.cookie })).status, 400);
  assert.equal((await req("POST", "/business-query/tickets/from-draft", { ...base, acceptance: ["  "] }, { cookie: user.cookie })).status, 400);
  assert.equal((await req("POST", "/business-query/tickets/from-draft", { ...base, open_questions: ["   "] }, { cookie: user.cookie })).status, 400);

  const downgraded = await req(
    "POST",
    "/business-query/tickets/from-draft",
    { ...base, finance_related: false, module: "sales", page_path: "/sales/orders" },
    { cookie: user.cookie },
  );
  assert.equal(downgraded.status, 201);
  assert.equal(downgraded.json.data.visibility, "normal");

  const audit = await prisma.auditEvent.findFirst({ where: { entityType: "agent_ticket", entityId: downgraded.json.data.id } });
  assert.equal(audit.details.finance_downgraded, true);
});
