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
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t13-adv-"));
process.env.ATTACHMENT_STORAGE_PATH = attachmentDir;

const { AppModule } = require("../../dist/app.module.js");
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
    data: { key, name: `t13adv_${key}`, createdBy: "00000000-0000-0000-0000-000000000000", updatedBy: "00000000-0000-0000-0000-000000000000" },
  });
  createdRoleIds.push(created.id);
  return created.id;
}

async function createUserWithRoles(label, roleKeys) {
  const id = randomUUID();
  await prisma.user.create({
    data: {
      id,
      username: `t13adv_${label}_${id.slice(0, 8)}`,
      displayName: `T13ADV ${label}`,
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
      answer: "请核对草稿",
      state: "completed",
      accessLevel,
      ...(createdAt ? { createdAt } : {}),
    },
  });
  await prisma.agentRunEvent.createMany({
    data: [
      { runId, seq: 1, type: "state", payload: { state: "planning" } },
      { runId, seq: 2, type: "ticket_draft", payload: draftPayload, ...(createdAt ? { createdAt } : {}) },
      { runId, seq: 3, type: "completed", payload: { answer: "请核对草稿" } },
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
  process.env.AGENT_TICKETS_ENABLED = "true";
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

test("context_run_ids 支持重复 id 去重、合法旧分支允许提交、同分支含新草稿仍 409、超 200 返回 400", async () => {
  const user = await createUserWithRoles("dup_branch", ["qita"]);
  const session = await prisma.agentSession.create({ data: { id: randomUUID(), userId: user.id } });
  const run1 = await seedDraftRun(user.id, session.id, {
    question: "需求1",
    createdAt: new Date("2026-12-30T09:00:00.000Z"),
    draftPayload: { title: "t1", goal: "g1", acceptance: ["a1"], open_questions: [], original_text: "需求1", similar: [] },
  });
  const run2 = await seedDraftRun(user.id, session.id, {
    question: "需求2",
    createdAt: new Date("2026-12-30T09:05:00.000Z"),
    draftPayload: { title: "t2", goal: "g2", acceptance: ["a2"], open_questions: [], original_text: "需求2", similar: [] },
  });

  const base = { run_id: run1, title: "t1", goal: "g1", acceptance: ["a1"] };

  const tooMany = await req("POST", "/business-query/tickets/from-draft", {
    ...base,
    context_run_ids: Array.from({ length: 201 }, () => run1),
  }, { cookie: user.cookie });
  assert.equal(tooMany.status, 400);

  const dupWithNewer = await req("POST", "/business-query/tickets/from-draft", {
    ...base,
    context_run_ids: [run1, run1, run2],
  }, { cookie: user.cookie });
  assert.equal(dupWithNewer.status, 409);
  assert.equal(dupWithNewer.json.error.code, "DRAFT_SUPERSEDED");

  const dupOldBranch = await req("POST", "/business-query/tickets/from-draft", {
    ...base,
    context_run_ids: [run1, run1],
  }, { cookie: user.cookie });
  assert.equal(dupOldBranch.status, 201);
  assert.equal(dupOldBranch.json.data.already_submitted, false);
});

test("full 草稿降权后快照不可见且提交返回 404", async () => {
  const user = await createUserWithRoles("snap_dg", ["caiwu"]);
  const session = await prisma.agentSession.create({ data: { id: randomUUID(), userId: user.id } });
  const opRun = await seedDraftRun(user.id, session.id, {
    question: "普通需求",
    accessLevel: "operational",
    createdAt: new Date("2026-12-30T09:00:00.000Z"),
    draftPayload: { title: "普通标题", goal: "g", acceptance: ["a"], open_questions: [], original_text: "普通需求", similar: [] },
  });
  const fullRun = await seedDraftRun(user.id, session.id, {
    question: "财务需求",
    accessLevel: "full",
    createdAt: new Date("2026-12-30T09:10:00.000Z"),
    draftPayload: { title: "财务标题", goal: "g", acceptance: ["a"], open_questions: [], original_text: "财务需求", similar: [], finance_related: true },
  });

  await prisma.userRole.deleteMany({ where: { userId: user.id } });
  const opRoleId = await ensureRole("qita");
  await prisma.userRole.create({ data: { userId: user.id, roleId: opRoleId } });

  const snap = await req("GET", `/business-query/sessions/${session.id}`, undefined, { cookie: user.cookie });
  assert.equal(snap.status, 200);
  assert.equal(snap.json.data.runs.length, 1);
  assert.equal(snap.json.data.runs[0].run_id, opRun);
  assert.equal(snap.json.data.runs[0].ticket_draft.status, "open");

  const submitFull = await req("POST", "/business-query/tickets/from-draft", {
    run_id: fullRun,
    title: "财务标题",
    goal: "g",
    acceptance: ["a"],
  }, { cookie: user.cookie });
  assert.equal(submitFull.status, 404);
});

test("Unicode 全角空白与 CRLF 空白字段拒绝，/finance 路径强制财务可见且非法路径置空", async () => {
  const user = await createUserWithRoles("ws_path", ["laoban"]);
  const session = await prisma.agentSession.create({ data: { id: randomUUID(), userId: user.id } });
  const runId = await seedDraftRun(user.id, session.id, {
    question: "应收导出",
    accessLevel: "full",
    draftPayload: { title: "应收导出", goal: "g", acceptance: ["a"], open_questions: [], original_text: "应收导出", similar: [], finance_related: true },
  });
  const base = { run_id: runId, title: "有效标题", goal: "有效目标", acceptance: ["有效验收"] };
  assert.equal((await req("POST", "/business-query/tickets/from-draft", { ...base, title: "\u3000\u3000" }, { cookie: user.cookie })).status, 400);
  assert.equal((await req("POST", "/business-query/tickets/from-draft", { ...base, goal: "\r\n\t" }, { cookie: user.cookie })).status, 400);
  assert.equal((await req("POST", "/business-query/tickets/from-draft", { ...base, acceptance: ["\u3000"] }, { cookie: user.cookie })).status, 400);
  assert.equal((await req("POST", "/business-query/tickets/from-draft", { ...base, open_questions: ["\r\n"] }, { cookie: user.cookie })).status, 400);

  const forced = await req("POST", "/business-query/tickets/from-draft", {
    ...base,
    finance_related: false,
    page_path: "/finance/reports",
  }, { cookie: user.cookie });
  assert.equal(forced.status, 201);
  assert.equal(forced.json.data.visibility, "finance");

  const runId2 = await seedDraftRun(user.id, session.id, {
    question: "普通页面路径清洗",
    accessLevel: "full",
    createdAt: new Date(Date.now() + 1000),
    draftPayload: { title: "路径清洗", goal: "g", acceptance: ["a"], open_questions: [], original_text: "普通页面路径清洗", similar: [], finance_related: false },
  });
  const evilPath = await req("POST", "/business-query/tickets/from-draft", {
    run_id: runId2,
    title: "路径清洗",
    goal: "g",
    acceptance: ["a"],
    page_path: "//evil.com/phish",
  }, { cookie: user.cookie });
  assert.equal(evilPath.status, 201);
  const ticket = await prisma.agentTicket.findUnique({ where: { id: evilPath.json.data.id } });
  assert.equal(ticket.pagePath, null);
});

test("开关关闭时 from-draft 返回 503 AGENT_TICKETS_DISABLED", async () => {
  const user = await createUserWithRoles("switch_off", ["qita"]);
  const session = await prisma.agentSession.create({ data: { id: randomUUID(), userId: user.id } });
  const runId = await seedDraftRun(user.id, session.id, {
    question: "测试",
    draftPayload: { title: "t", goal: "g", acceptance: ["a"], open_questions: [], original_text: "测试", similar: [] },
  });
  process.env.AGENT_TICKETS_ENABLED = "false";
  const res = await req("POST", "/business-query/tickets/from-draft", {
    run_id: runId,
    title: "t",
    goal: "g",
    acceptance: ["a"],
  }, { cookie: user.cookie });
  assert.equal(res.status, 503);
  assert.equal(res.json.error.code, "AGENT_TICKETS_DISABLED");
});
