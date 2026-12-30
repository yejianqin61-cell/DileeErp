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
const RESTRICTED_ROLE = `dilee_state_ro_${randomBytes(4).toString("hex")}`;
const RESTRICTED_PASS = randomBytes(12).toString("hex");
const restrictedUrlObj = new URL(TEST_DATABASE_URL);
restrictedUrlObj.username = RESTRICTED_ROLE;
restrictedUrlObj.password = RESTRICTED_PASS;
const RESTRICTED_STATE_URL = restrictedUrlObj.toString();

process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.AGENT_STATE_DATABASE_URL = RESTRICTED_STATE_URL;
process.env.AGENT_READ_DATABASE_URL = TEST_DATABASE_URL;
process.env.AGENT_TICKETS_ENABLED = "true";
process.env.AGENT_LLM_PROVIDER = "fake";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t13-rw-"));
process.env.ATTACHMENT_STORAGE_PATH = attachmentDir;

const { AppModule } = require("../../dist/app.module.js");
const { TicketIntakeReadService } = require("../../dist/modules/agent-tickets/ticket-intake-read.service.js");
const { ResponseEnvelopeInterceptor } = require("../../dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../dist/platform/http/validation-exception.factory.js");
const { installBigIntJson } = require("../../dist/platform/http/bigint-json.js");
installBigIntJson();

const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });

let app;
let baseUrl;
let user;
const createdUserIds = [];
const createdRoleIds = [];

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

async function ensureRole(key) {
  const existing = await prisma.role.findFirst({ where: { key, deletedAt: null } });
  if (existing) return existing.id;
  const created = await prisma.role.create({
    data: { key, name: `t13rw_${key}`, createdBy: "00000000-0000-0000-0000-000000000000", updatedBy: "00000000-0000-0000-0000-000000000000" },
  });
  createdRoleIds.push(created.id);
  return created.id;
}

async function createUserWithRoles(label, roleKeys) {
  const id = randomUUID();
  await prisma.user.create({
    data: {
      id,
      username: `t13rw_${label}_${id.slice(0, 8)}`,
      displayName: `T13RW ${label}`,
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
      accessLevel: "full",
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
  await prisma.$executeRawUnsafe(`CREATE ROLE "${RESTRICTED_ROLE}" LOGIN PASSWORD '${RESTRICTED_PASS}'`);
  await prisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO "${RESTRICTED_ROLE}"`);
  await prisma.$executeRawUnsafe(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.agent_sessions, public.agent_runs, public.agent_run_events, public.agent_gap_candidates, public.agent_gap_reports TO "${RESTRICTED_ROLE}"`,
  );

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
  user = await createUserWithRoles("boss", ["laoban"]);
});

beforeEach(async () => {
  await resetTables();
});

after(async () => {
  try {
    if (app) await app.close();
  } finally {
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
      await prisma.$executeRawUnsafe(`DROP OWNED BY "${RESTRICTED_ROLE}"`).catch(() => {});
      await prisma.$executeRawUnsafe(`DROP ROLE IF EXISTS "${RESTRICTED_ROLE}"`).catch(() => {});
      await prisma.$disconnect();
      rmSync(attachmentDir, { recursive: true, force: true });
    }
  }
});

test("返工1：AGENT_STATE_DATABASE_URL 仅授 5 张 agent_* 表权限时，起草、提交、快照、相似工单全通", async () => {
  await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: user.id,
      ticketNo: "T-0091",
      title: "销售订单增加批量导出",
      originalText: "希望销售订单支持批量导出 Excel 文件",
      visibility: "normal",
      execState: "building",
      clientRequestId: `seed-${randomUUID().slice(0, 8)}`,
    },
  });

  const ticketRead = app.get(TicketIntakeReadService);
  const similar = await ticketRead.findSimilarTickets(user.id, user.roleKeys, "销售订单导出 Excel", "希望销售订单支持批量导出");
  assert.ok(similar.some((item) => item.ticket_no === "T-0091"));

  const createdSession = await req("POST", "/business-query/sessions", {}, { cookie: user.cookie });
  assert.equal(createdSession.status, 201);
  const sessionId = createdSession.json.data.session_id;

  const runId = await seedDraftRun(user.id, sessionId, {
    question: "希望销售订单支持批量导出",
    draftPayload: {
      title: "销售订单导出 Excel",
      goal: "支持导出",
      acceptance: ["点击导出下载 Excel"],
      module: "sales",
      page_path: "/sales/orders",
      finance_related: false,
      open_questions: [],
      original_text: "希望销售订单支持批量导出",
      similar,
    },
  });

  const submitRes = await req(
    "POST",
    "/business-query/tickets/from-draft",
    {
      run_id: runId,
      title: "销售订单导出 Excel",
      goal: "支持导出",
      acceptance: ["点击导出下载 Excel"],
      module: "sales",
    },
    { cookie: user.cookie },
  );
  assert.equal(submitRes.status, 201);
  const ticketId = submitRes.json.data.id;

  const snap = await req("GET", `/business-query/sessions/${sessionId}`, undefined, { cookie: user.cookie });
  assert.equal(snap.status, 200);
  const runItem = snap.json.data.runs.find((r) => r.run_id === runId);
  assert.ok(runItem?.ticket_draft);
  assert.equal(runItem.ticket_draft.status, "submitted");
  assert.equal(runItem.ticket_draft.ticket.id, ticketId);
});

test("返工3：草稿 finance_related=true 且提交不传该字段时，工单为财务可见", async () => {
  const createdSession = await req("POST", "/business-query/sessions", {}, { cookie: user.cookie });
  const sessionId = createdSession.json.data.session_id;
  const runId = await seedDraftRun(user.id, sessionId, {
    question: "应收汇总需要导出",
    draftPayload: {
      title: "应收汇总导出",
      goal: "导出客户应收汇总表",
      acceptance: ["能下载 Excel"],
      module: "sales",
      page_path: "/sales/orders",
      finance_related: true,
      open_questions: [],
      original_text: "应收汇总需要导出",
      similar: [],
    },
  });

  const submitRes = await req(
    "POST",
    "/business-query/tickets/from-draft",
    {
      run_id: runId,
      title: "应收汇总导出",
      goal: "导出客户应收汇总表",
      acceptance: ["能下载 Excel"],
      module: "sales",
    },
    { cookie: user.cookie },
  );
  assert.equal(submitRes.status, 201);
  const ticket = await prisma.agentTicket.findUnique({ where: { id: submitRes.json.data.id } });
  assert.equal(ticket.visibility, "finance");
});

test("返工5：提交草稿时提供 context_run_ids 仅按当前分支判断是否被替代", async () => {
  const createdSession = await req("POST", "/business-query/sessions", {}, { cookie: user.cookie });
  const sessionId = createdSession.json.data.session_id;
  const t1 = new Date("2026-12-30T10:00:00.000Z");
  const t2 = new Date("2026-12-30T10:05:00.000Z");

  const runA = await seedDraftRun(user.id, sessionId, {
    question: "分支 A 的需求",
    createdAt: t1,
    draftPayload: {
      title: "分支 A 草稿",
      goal: "目标 A",
      acceptance: ["验收 A"],
      module: "sales",
      page_path: null,
      finance_related: false,
      open_questions: [],
      original_text: "分支 A 的需求",
      similar: [],
    },
  });
  const runB = await seedDraftRun(user.id, sessionId, {
    question: "分支 B 的需求",
    createdAt: t2,
    draftPayload: {
      title: "分支 B 草稿",
      goal: "目标 B",
      acceptance: ["验收 B"],
      module: "sales",
      page_path: null,
      finance_related: false,
      open_questions: [],
      original_text: "分支 B 的需求",
      similar: [],
    },
  });
  assert.ok(runB);

  const withoutBranch = await req(
    "POST",
    "/business-query/tickets/from-draft",
    { run_id: runA, title: "分支 A 草稿", goal: "目标 A", acceptance: ["验收 A"] },
    { cookie: user.cookie },
  );
  assert.equal(withoutBranch.status, 409);
  assert.equal(withoutBranch.json.error.code, "DRAFT_SUPERSEDED");

  const withBranch = await req(
    "POST",
    "/business-query/tickets/from-draft",
    { run_id: runA, title: "分支 A 草稿", goal: "目标 A", acceptance: ["验收 A"], context_run_ids: [runA] },
    { cookie: user.cookie },
  );
  assert.equal(withBranch.status, 201);
});
