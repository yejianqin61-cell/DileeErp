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
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t13-att-"));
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
let users = {};
const createdUserIds = [];
const createdRoleIds = [];

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

async function ensureRole(key) {
  const existing = await prisma.role.findFirst({ where: { key, deletedAt: null } });
  if (existing) return existing.id;
  const created = await prisma.role.create({
    data: { key, name: `t13_${key}`, createdBy: "00000000-0000-0000-0000-000000000000", updatedBy: "00000000-0000-0000-0000-000000000000" },
  });
  createdRoleIds.push(created.id);
  return created.id;
}

async function createUserWithRoles(label, roleKeys) {
  const id = randomUUID();
  await prisma.user.create({
    data: {
      id,
      username: `t13_${label}_${id.slice(0, 8)}`,
      displayName: `T13 ${label}`,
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

async function seedDraftRun(userId, sessionId, { question, draftPayload, createdAt }) {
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
      accessLevel: "operational",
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
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, exceptionFactory: validationExceptionFactory }));
  app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

  users.a = await createUserWithRoles("alice", ["qita"]);
  users.b = await createUserWithRoles("bob", ["qita"]);
  users.finance = await createUserWithRoles("caiwu", ["caiwu"]);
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

beforeEach(async () => {
  process.env.AGENT_TICKETS_ENABLED = "true";
  await resetTables();
});

test("用例6：改标题和目标后提交，工单 1 张，brief 为改后内容，原话未变，命令带 brief", async () => {
  const session = await prisma.agentSession.create({ data: { id: randomUUID(), userId: users.a.id } });
  const runId = await seedDraftRun(users.a.id, session.id, {
    question: "销售单页面想加导出",
    draftPayload: {
      title: "旧标题",
      goal: "旧目标",
      acceptance: ["旧验收"],
      module: "sales",
      page_path: "/sales/orders",
      finance_related: false,
      open_questions: ["旧待确认"],
      original_text: "原始需求原话",
      similar: [],
    },
  });

  const res = await req(
    "POST",
    "/business-query/tickets/from-draft",
    {
      run_id: runId,
      title: "改后标题",
      goal: "改后目标说明",
      acceptance: ["点击导出下载 Excel"],
      open_questions: ["是否包含作废单？"],
      module: "sales",
      page_path: "/sales/orders",
    },
    { cookie: users.a.cookie },
  );
  assert.equal(res.status, 201);
  assert.equal(res.json.data.already_submitted, false);

  const tickets = await prisma.agentTicket.findMany();
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].title, "改后标题");
  assert.equal(tickets[0].originalText, "原始需求原话");
  assert.equal(tickets[0].clientRequestId, `run:${runId}`);
  assert.ok(tickets[0].brief.includes("改后目标说明"));
  assert.ok(tickets[0].brief.includes("点击导出下载 Excel"));
  assert.ok(tickets[0].brief.includes("是否包含作废单？"));

  const cmd = await prisma.agentTicketCommand.findFirst({ where: { ticketId: tickets[0].id, type: "submit" } });
  assert.equal(cmd.payload.text, "原始需求原话");
  assert.equal(cmd.payload.brief, tickets[0].brief);

  const audit = await prisma.auditEvent.findFirst({ where: { entityType: "agent_ticket", entityId: tickets[0].id } });
  assert.equal(audit.details.source, "chat");
  assert.equal(audit.details.session_id, session.id);
  assert.equal(audit.details.run_id, runId);
  assert.equal(JSON.stringify(audit.details).includes("原始需求原话"), false);
});

test("用例7：同一草稿并发提交 5 次内容各不同，工单 1 张，其余返回同一张", async () => {
  const session = await prisma.agentSession.create({ data: { id: randomUUID(), userId: users.a.id } });
  const runId = await seedDraftRun(users.a.id, session.id, {
    question: "并发提交测试",
    draftPayload: {
      title: "草稿标题",
      goal: "草稿目标",
      acceptance: ["完成"],
      module: "sales",
      page_path: "/sales/orders",
      finance_related: false,
      open_questions: [],
      original_text: "并发原话",
      similar: [],
    },
  });

  const results = await Promise.all(
    [1, 2, 3, 4, 5].map((n) =>
      req(
        "POST",
        "/business-query/tickets/from-draft",
        {
          run_id: runId,
          title: `标题版本 ${n}`,
          goal: `目标版本 ${n}`,
          acceptance: [`验收 ${n}`],
        },
        { cookie: users.a.cookie },
      ),
    ),
  );

  for (const r of results) {
    assert.ok(r.status === 200 || r.status === 201, `unexpected status ${r.status}`);
  }
  const ids = new Set(results.map((r) => r.json.data.id));
  assert.equal(ids.size, 1);
  assert.equal(results.filter((r) => r.json.data.already_submitted === true).length, 4);
  assert.equal(await prisma.agentTicket.count(), 1);
});

test("用例8：提交他人的草稿返回 404", async () => {
  const session = await prisma.agentSession.create({ data: { id: randomUUID(), userId: users.a.id } });
  const runId = await seedDraftRun(users.a.id, session.id, {
    question: "A 的需求",
    draftPayload: {
      title: "A 的草稿",
      goal: "目标",
      acceptance: ["验收"],
      module: "other",
      page_path: null,
      finance_related: false,
      open_questions: [],
      original_text: "A 的原话",
      similar: [],
    },
  });

  const res = await req(
    "POST",
    "/business-query/tickets/from-draft",
    { run_id: runId, title: "偷提", goal: "目标", acceptance: ["验收"] },
    { cookie: users.b.cookie },
  );
  assert.equal(res.status, 404);
  assert.equal(await prisma.agentTicket.count(), 0);
});

test("用例9：有新草稿后提交旧草稿返回 409 DRAFT_SUPERSEDED", async () => {
  const session = await prisma.agentSession.create({ data: { id: randomUUID(), userId: users.a.id } });
  const oldRunId = await seedDraftRun(users.a.id, session.id, {
    question: "旧需求",
    createdAt: new Date("2026-12-30T10:00:00.000Z"),
    draftPayload: {
      title: "旧草稿",
      goal: "旧目标",
      acceptance: ["验收"],
      module: "sales",
      page_path: null,
      finance_related: false,
      open_questions: [],
      original_text: "旧原话",
      similar: [],
    },
  });
  await seedDraftRun(users.a.id, session.id, {
    question: "新需求",
    createdAt: new Date("2026-12-30T10:05:00.000Z"),
    draftPayload: {
      title: "新草稿",
      goal: "新目标",
      acceptance: ["验收"],
      module: "sales",
      page_path: null,
      finance_related: false,
      open_questions: [],
      original_text: "新原话",
      similar: [],
    },
  });

  const res = await req(
    "POST",
    "/business-query/tickets/from-draft",
    { run_id: oldRunId, title: "提交旧草稿", goal: "目标", acceptance: ["验收"] },
    { cookie: users.a.cookie },
  );
  assert.equal(res.status, 409);
  assert.equal(res.json.error.code, "DRAFT_SUPERSEDED");
});

test("用例10：相似工单中有他人的财务工单时，经真实编排与 TicketIntakeReadService 不出现在 similar", async () => {
  await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.finance.id,
      ticketNo: "T-FIN-01",
      title: "应收金额导出 Excel",
      originalText: "希望应收金额列表页导出 Excel",
      visibility: "finance",
    },
  });
  await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.b.id,
      ticketNo: "T-PUB-01",
      title: "销售订单导出 Excel",
      originalText: "希望销售订单列表页导出 Excel",
      visibility: "normal",
    },
  });

  const ticketRead = app.get(TicketIntakeReadService);
  const state = new AgentStateManager(prisma);
  const roleReader = {
    async readActiveRoleKeys(userId) {
      return userId === users.finance.id ? ["caiwu"] : ["qita"];
    },
  };
  const draftViaOrchestrator = async (question, title) => {
    const session = await state.createSession(users.a.id);
    const run = await state.createRun({
      sessionId: session.id,
      userId: users.a.id,
      clientMessageId: `cm-${randomUUID().slice(0, 12)}`,
      question,
      accessLevel: "operational",
    });
    let step = 0;
    const provider = {
      name: "fake-case10",
      async plan() {
        step += 1;
        if (step === 1) {
          return {
            toolCalls: [{
              id: "d1",
              tool: "ticket_intake",
              operation: "draft",
              args: { title, goal: question, acceptance: ["能下载 Excel"], module: "sales" },
            }],
          };
        }
        return { toolCalls: [] };
      },
      async *streamAnswer() {
        yield { type: "text", text: "请核对草稿" };
      },
    };
    await new AgentOrchestrator(state, { async execute() { throw new Error("unused"); } }, provider, roleReader, undefined, {
      intakeEnabled: true,
      ticketRead,
      similarTickets: async (userId, draftTitle, originalText) => {
        const roleKeys = await roleReader.readActiveRoleKeys(userId);
        return ticketRead.findSimilarTickets(userId, roleKeys, draftTitle, originalText);
      },
    }).run(run, { user: { id: users.a.id, username: "a", display_name: "A" }, accessLevel: "operational" }, new AbortController().signal);
    const events = await state.eventsAfter(run.id, 0);
    return events.find((e) => e.type === "ticket_draft").payload.similar;
  };

  const similarForA = await draftViaOrchestrator("希望应收金额列表页导出 Excel", "应收金额导出 Excel");
  assert.equal(similarForA.some((item) => item.ticket_no === "T-FIN-01"), false);

  const similarForOrder = await draftViaOrchestrator("希望销售订单列表页导出 Excel", "销售订单导出 Excel");
  assert.equal(similarForOrder.some((item) => item.ticket_no === "T-PUB-01"), true);
});

test("用例11：建单后取会话快照，status=submitted 且带编号与状态", async () => {
  const session = await prisma.agentSession.create({ data: { id: randomUUID(), userId: users.a.id } });
  const oldRunId = await seedDraftRun(users.a.id, session.id, {
    question: "旧需求",
    createdAt: new Date("2026-12-30T10:00:00.000Z"),
    draftPayload: {
      title: "旧草稿",
      goal: "旧目标",
      acceptance: ["验收"],
      module: "sales",
      page_path: null,
      finance_related: false,
      open_questions: [],
      original_text: "旧原话",
      similar: [],
    },
  });
  const newRunId = await seedDraftRun(users.a.id, session.id, {
    question: "新需求",
    createdAt: new Date("2026-12-30T10:05:00.000Z"),
    draftPayload: {
      title: "新草稿",
      goal: "新目标",
      acceptance: ["验收"],
      module: "sales",
      page_path: null,
      finance_related: false,
      open_questions: [],
      original_text: "新原话",
      similar: [],
    },
  });

  const submitRes = await req(
    "POST",
    "/business-query/tickets/from-draft",
    { run_id: newRunId, title: "新草稿", goal: "新目标", acceptance: ["验收"] },
    { cookie: users.a.cookie },
  );
  assert.equal(submitRes.status, 201);
  const ticketId = submitRes.json.data.id;
  await prisma.agentTicket.update({ where: { id: ticketId }, data: { ticketNo: "T-0123" } });

  const snap = await req("GET", `/business-query/sessions/${session.id}`, undefined, { cookie: users.a.cookie });
  assert.equal(snap.status, 200);
  const byRun = new Map(snap.json.data.runs.map((r) => [r.run_id, r]));
  assert.equal(byRun.get(oldRunId).ticket_draft.status, "superseded");
  assert.equal(byRun.get(oldRunId).ticket_draft.ticket, null);
  assert.equal(byRun.get(newRunId).ticket_draft.status, "submitted");
  assert.deepEqual(byRun.get(newRunId).ticket_draft.ticket, {
    id: ticketId,
    ticket_no: "T-0123",
    title: "新草稿",
    display_status: "queued",
  });
});
