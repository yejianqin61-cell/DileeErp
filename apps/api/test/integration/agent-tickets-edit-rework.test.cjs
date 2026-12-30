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
const WORKER_KEY = "t15-rework-worker-key-0123456789abcdef-0123";
process.env.TICKET_WORKER_KEY = WORKER_KEY;
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t15-rw-att-"));
process.env.ATTACHMENT_STORAGE_PATH = attachmentDir;

const { AppModule } = require("../../dist/app.module.js");
const { TICKET_CLOCK, TicketCommandsService } = require("../../dist/modules/agent-tickets/ticket-commands.service.js");
const { TicketEventsService } = require("../../dist/modules/agent-tickets/ticket-events.service.js");
const { ResponseEnvelopeInterceptor } = require("../../dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../dist/platform/http/validation-exception.factory.js");
const { installBigIntJson } = require("../../dist/platform/http/bigint-json.js");
installBigIntJson();

const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });
const lockPrisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });

let app;
let baseUrl;
let commandsService;
let eventsService;
let currentNow = new Date("2026-12-30T12:00:00.000Z");
let users = {};
let roleIds = {};
const createdUserIds = [];
const createdRoleIds = [];

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

async function ensureRole(key) {
  const existing = await prisma.role.findFirst({ where: { key, deletedAt: null } });
  if (existing) {
    roleIds[key] = existing.id;
    return existing.id;
  }
  const created = await prisma.role.create({
    data: {
      key,
      name: `t15rw_${key}`,
      createdBy: "00000000-0000-0000-0000-000000000000",
      updatedBy: "00000000-0000-0000-0000-000000000000",
    },
  });
  createdRoleIds.push(created.id);
  roleIds[key] = created.id;
  return created.id;
}

async function createUserWithRoles(label, roleKeys) {
  const id = randomUUID();
  await prisma.user.create({
    data: {
      id,
      username: `t15rw_${label}_${id.slice(0, 8)}`,
      displayName: `RW ${label}`,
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
    data: {
      tokenHash: hashToken(token),
      userId: id,
      expiresAt: new Date(Date.now() + 3600_000),
      createdBy: id,
      updatedBy: id,
    },
  });
  return { id, cookie: `dilee_session=${token}` };
}

async function resetTicketTables() {
  await prisma.agentNotification.deleteMany();
  await prisma.agentTicketEvent.deleteMany();
  await prisma.agentTicketCommand.deleteMany();
  await prisma.agentTicketMessage.deleteMany();
  await prisma.agentTicket.deleteMany();
  await prisma.agentTicketWorker.deleteMany();
  await prisma.attachmentLink.deleteMany({
    where: { entityType: { in: ["agent_ticket", "agent_ticket_message"] } },
  });
  await prisma.auditEvent.deleteMany({ where: { entityType: "agent_ticket" } });
}

async function req(method, path, body, { cookie, headers = {}, timeoutMs = 15_000 } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function workerPostEvents(events) {
  return req(
    "POST",
    "/api/v1/internal/ticket-worker/events",
    { events },
    { headers: { "x-worker-key": WORKER_KEY } },
  );
}

async function createTicketViaApi(cookie, overrides = {}) {
  const res = await req(
    "POST",
    "/api/v1/business-query/tickets",
    {
      client_request_id: `rw_${randomUUID().slice(0, 12)}`,
      text: "原始需求文本内容",
      title: "初始标题",
      module: "sales",
      ...overrides,
    },
    { cookie },
  );
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json.data;
}

async function getTicketViaApi(cookie, id) {
  const res = await req("GET", `/api/v1/business-query/tickets/${id}`, undefined, { cookie });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.data;
}

async function waitForLockWaiter(timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await prisma.$queryRaw`
      SELECT COUNT(*)::int AS cnt
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
    `;
    if (rows[0]?.cnt > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out waiting for lock waiter");
}

function makeSnap(overrides = {}) {
  return {
    state: "building",
    turns_count: 1,
    original_text: "原始需求文本内容",
    created_at: "2026-12-30T12:00:00.000Z",
    updated_at: "2026-12-30T12:00:10.000Z",
    branch: null,
    base_sha: null,
    revert_of: null,
    reverted_by: null,
    watch: null,
    result: null,
    deploy: null,
    ...overrides,
  };
}

before(async () => {
  await resetTicketTables();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(TICKET_CLOCK)
    .useValue(() => currentNow)
    .compile();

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
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;
  commandsService = moduleRef.get(TicketCommandsService);
  eventsService = moduleRef.get(TicketEventsService);

  users.sales1 = await createUserWithRoles("sales1", ["sales"]);
  users.laoban = await createUserWithRoles("laoban", ["laoban"]);
  users.admin = await createUserWithRoles("admin", ["administrator"]);
});

beforeEach(async () => {
  process.env.AGENT_TICKETS_ENABLED = "true";
  currentNow = new Date("2026-12-30T12:00:00.000Z");
  await resetTicketTables();
});

after(async () => {
  try {
    await resetTicketTables();
    if (createdUserIds.length > 0) {
      await prisma.session.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.userRole.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    if (createdRoleIds.length > 0) {
      await prisma.role.deleteMany({ where: { id: { in: createdRoleIds } } });
    }
  } finally {
    await app?.close();
    await lockPrisma.$disconnect();
    await prisma.$disconnect();
    rmSync(attachmentDir, { recursive: true, force: true });
  }
});

test("返工1：去掉 expected_updated_at，改为 expected 对象并逐字段校验", async () => {
  const created = await createTicketViaApi(users.sales1.cookie, { module: undefined });
  const detail = await getTicketViaApi(users.sales1.cookie, created.id);
  assert.equal(detail.module, null);
  assert.equal(detail.brief, null);

  const oldFieldRes = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { title: "新标题", expected_updated_at: detail.updated_at },
    { cookie: users.sales1.cookie },
  );
  assert.equal(oldFieldRes.status, 400);

  const missingExpected = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { title: "新标题" },
    { cookie: users.sales1.cookie },
  );
  assert.equal(missingExpected.status, 400);

  const missingTitleOld = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { title: "新标题", expected: {} },
    { cookie: users.sales1.cookie },
  );
  assert.equal(missingTitleOld.status, 400);

  const missingModuleOld = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { module: "sales", expected: { title: detail.title } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(missingModuleOld.status, 400);

  const missingBriefOld = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { brief: "新整理稿", expected: { title: detail.title } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(missingBriefOld.status, 400);

  const nullTitleOld = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { title: "新标题", expected: { title: null } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(nullTitleOld.status, 400);

  const nullModuleAndBrief = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { module: "sales", brief: "初版整理稿", expected: { module: null, brief: null } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(nullModuleAndBrief.status, 200, JSON.stringify(nullModuleAndBrief.json));
  assert.equal(nullModuleAndBrief.json.data.module, "sales");
  assert.equal(nullModuleAndBrief.json.data.brief, "初版整理稿");
});

test("返工1：两人分别改不同字段都成功，未提交字段不比较", async () => {
  const created = await createTicketViaApi(users.sales1.cookie, {
    title: "原始标题",
    module: "sales",
  });
  const openedByBoth = await getTicketViaApi(users.sales1.cookie, created.id);

  const first = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      title: "甲改过的标题",
      expected: { title: openedByBoth.title },
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(first.status, 200, JSON.stringify(first.json));

  const second = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      module: "procurement",
      expected: { module: openedByBoth.module, title: "未提交所以不比较" },
    },
    { cookie: users.laoban.cookie },
  );
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(second.json.data.title, "甲改过的标题");
  assert.equal(second.json.data.module, "procurement");
});

test("返工1：机器人执行期间真实 progress、notice、snapshot 事件不得导致编辑冲突", async () => {
  const created = await createTicketViaApi(users.sales1.cookie, {
    title: "初始标题",
    module: "sales",
  });
  const detail = await getTicketViaApi(users.sales1.cookie, created.id);

  const evRes = await workerPostEvents([
    {
      bot_ticket_id: "tk_rw_stream",
      web_ticket_id: created.id,
      ticket_no: "T-1501",
      seq: 1,
      type: "snapshot",
      at: "2026-12-30T12:00:05.000Z",
      data: makeSnap({ state: "building" }),
    },
    {
      bot_ticket_id: "tk_rw_stream",
      web_ticket_id: created.id,
      ticket_no: "T-1501",
      seq: 2,
      type: "progress",
      at: "2026-12-30T12:00:10.000Z",
      data: { phase: "coding", files_changed: 3 },
    },
    {
      bot_ticket_id: "tk_rw_stream",
      web_ticket_id: created.id,
      ticket_no: "T-1501",
      seq: 3,
      type: "notice",
      at: "2026-12-30T12:00:15.000Z",
      data: { text: "正在修改代码" },
    },
  ]);
  assert.equal(evRes.status, 200, JSON.stringify(evRes.json));

  const patchRes = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      title: "执行期间修改标题",
      expected: { title: detail.title },
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(patchRes.status, 200, JSON.stringify(patchRes.json));
  assert.equal(patchRes.json.data.title, "执行期间修改标题");
});

test("返工2：等待锁期间工单变为财务可见，管理员修改标题返回 403 且无正文", async () => {
  const secretTitle = "机密薪资标题";
  const secretText = "机密薪资原文 999999";
  const created = await createTicketViaApi(users.sales1.cookie, {
    title: secretTitle,
    text: secretText,
    module: "sales",
  });
  const adminBefore = await getTicketViaApi(users.admin.cookie, created.id);
  assert.equal(adminBefore.redacted, false);

  let patchPromise;
  await lockPrisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`
        SELECT "id" FROM "agent_tickets" WHERE "id" = ${created.id}::uuid FOR UPDATE
      `;
      patchPromise = req(
        "PATCH",
        `/api/v1/business-query/tickets/${created.id}`,
        { title: "管理员抢改标题", expected: { title: secretTitle } },
        { cookie: users.admin.cookie },
      );
      await waitForLockWaiter(5_000);
      await tx.agentTicket.update({
        where: { id: created.id },
        data: { visibility: "finance", module: "finance" },
      });
    },
    { timeout: 10_000, maxWait: 5_000 },
  );

  const patchRes = await patchPromise;
  assert.equal(patchRes.status, 403, JSON.stringify(patchRes.json));
  assert.equal(patchRes.json.error.code, "FORBIDDEN");
  assert.equal(JSON.stringify(patchRes.json).includes(secretTitle), false);
  assert.equal(JSON.stringify(patchRes.json).includes(secretText), false);

  const latest = await prisma.agentTicket.findUnique({ where: { id: created.id } });
  assert.equal(latest.title, secretTitle);
  assert.equal(latest.visibility, "finance");
});

test("返工2：等待锁期间角色被降级或收回，写入被拒绝", async () => {
  const tempAdmin = await createUserWithRoles("temp_admin", ["administrator"]);
  const created = await createTicketViaApi(users.sales1.cookie, {
    title: "普通标题",
    module: "sales",
  });
  const salesRoleId = await ensureRole("sales");

  let downgradePatch;
  await lockPrisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`
        SELECT "id" FROM "agent_tickets" WHERE "id" = ${created.id}::uuid FOR UPDATE
      `;
      downgradePatch = req(
        "PATCH",
        `/api/v1/business-query/tickets/${created.id}`,
        { title: "降级后不应成功", expected: { title: "普通标题" } },
        { cookie: tempAdmin.cookie },
      );
      await waitForLockWaiter(5_000);
      await tx.userRole.deleteMany({ where: { userId: tempAdmin.id } });
      await tx.userRole.create({ data: { userId: tempAdmin.id, roleId: salesRoleId } });
    },
    { timeout: 10_000, maxWait: 5_000 },
  );
  const downgradeRes = await downgradePatch;
  assert.equal(downgradeRes.status, 403, JSON.stringify(downgradeRes.json));
  assert.equal(downgradeRes.json.error.code, "FORBIDDEN");

  const tempAdmin2 = await createUserWithRoles("temp_admin2", ["administrator"]);
  let revokePatch;
  await lockPrisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`
        SELECT "id" FROM "agent_tickets" WHERE "id" = ${created.id}::uuid FOR UPDATE
      `;
      revokePatch = req(
        "PATCH",
        `/api/v1/business-query/tickets/${created.id}`,
        { title: "收回全部角色后不应成功", expected: { title: "普通标题" } },
        { cookie: tempAdmin2.cookie },
      );
      await waitForLockWaiter(5_000);
      await tx.userRole.deleteMany({ where: { userId: tempAdmin2.id } });
    },
    { timeout: 10_000, maxWait: 5_000 },
  );
  const revokeRes = await revokePatch;
  assert.equal(revokeRes.status, 403, JSON.stringify(revokeRes.json));

  const latest = await prisma.agentTicket.findUnique({ where: { id: created.id } });
  assert.equal(latest.title, "普通标题");
});

test("返工3：全相同提交返回 200 不写审计不更新时间不唤醒；部分相同仅记真实变化字段", async () => {
  const created = await createTicketViaApi(users.sales1.cookie, {
    title: "稳定标题",
    module: "sales",
  });
  const initBrief = "目标：\n初始整理稿";
  await prisma.agentTicket.update({
    where: { id: created.id },
    data: { brief: initBrief },
  });
  await prisma.agentTicketCommand.updateMany({
    where: { ticketId: created.id, type: "submit" },
    data: {
      payload: {
        text: "原始需求文本内容",
        title: "稳定标题",
        brief: initBrief,
        page_path: null,
        attachments: [],
      },
    },
  });
  const beforeDetail = await getTicketViaApi(users.sales1.cookie, created.id);
  currentNow = new Date("2026-12-30T12:05:00.000Z");

  let notifyCount = 0;
  let emitCount = 0;
  const origNotify = commandsService.notifyCommandAvailable.bind(commandsService);
  const origEmit = eventsService.emitChanged.bind(eventsService);
  commandsService.notifyCommandAvailable = (...args) => {
    notifyCount += 1;
    return origNotify(...args);
  };
  eventsService.emitChanged = (...args) => {
    emitCount += 1;
    return origEmit(...args);
  };

  try {
    const noopRes = await req(
      "PATCH",
      `/api/v1/business-query/tickets/${created.id}`,
      {
        title: "稳定标题",
        module: "sales",
        brief: initBrief,
        expected: { title: "稳定标题", module: "sales", brief: initBrief },
      },
      { cookie: users.sales1.cookie },
    );
    assert.equal(noopRes.status, 200, JSON.stringify(noopRes.json));
    assert.equal(noopRes.json.data.updated_at, beforeDetail.updated_at);
    assert.equal(notifyCount, 0);
    assert.equal(emitCount, 0);

    const noopAudits = await prisma.auditEvent.findMany({
      where: { entityType: "agent_ticket", entityId: created.id, action: "agent_ticket.edit" },
    });
    assert.equal(noopAudits.length, 0);

    const partialRes = await req(
      "PATCH",
      `/api/v1/business-query/tickets/${created.id}`,
      {
        title: "稳定标题",
        module: "procurement",
        brief: initBrief,
        expected: { title: "稳定标题", module: "sales", brief: initBrief },
      },
      { cookie: users.sales1.cookie },
    );
    assert.equal(partialRes.status, 200, JSON.stringify(partialRes.json));
    assert.equal(partialRes.json.data.module, "procurement");
    assert.equal(emitCount, 1);
    assert.equal(notifyCount, 0);

    const partialAudits = await prisma.auditEvent.findMany({
      where: { entityType: "agent_ticket", entityId: created.id, action: "agent_ticket.edit" },
    });
    assert.equal(partialAudits.length, 1);
    assert.deepEqual(partialAudits[0].details.fields, ["module"]);
  } finally {
    commandsService.notifyCommandAvailable = origNotify;
    eventsService.emitChanged = origEmit;
  }
});

test("返工4：409 响应不得带出对方改后的内容", async () => {
  const created = await createTicketViaApi(users.sales1.cookie, {
    title: "旧标题",
    module: "sales",
  });
  const detail = await getTicketViaApi(users.sales1.cookie, created.id);
  const otherTitle = "对方秘密新标题_XZ9";
  const otherBrief = "对方秘密新整理稿_YQ7";

  const first = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      title: otherTitle,
      module: "finance",
      brief: otherBrief,
      expected: { title: detail.title, module: detail.module, brief: detail.brief },
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(first.status, 200, JSON.stringify(first.json));

  const conflict = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      title: "我尝试覆盖的标题",
      module: "procurement",
      brief: "我尝试覆盖的整理稿",
      expected: { title: detail.title, module: detail.module, brief: detail.brief },
    },
    { cookie: users.laoban.cookie },
  );
  assert.equal(conflict.status, 409, JSON.stringify(conflict.json));
  assert.equal(conflict.json.error.code, "TICKET_CHANGED");
  const serialized = JSON.stringify(conflict.json);
  assert.equal(serialized.includes(otherTitle), false);
  assert.equal(serialized.includes(otherBrief), false);
  assert.equal(serialized.includes("finance"), false);
});

test("返工5：PATCH 的 title/brief 传 null 返回 400 VALIDATION_ERROR，module 传 null 表示未指定", async () => {
  const created = await createTicketViaApi(users.sales1.cookie, {
    title: "初始标题",
    module: "sales",
  });
  const detail = await getTicketViaApi(users.sales1.cookie, created.id);

  const nullTitle = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { title: null, expected: { title: detail.title } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(nullTitle.status, 400, JSON.stringify(nullTitle.json));
  assert.equal(nullTitle.json.error.code, "VALIDATION_ERROR");

  const nullBrief = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { brief: null, expected: { brief: detail.brief } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(nullBrief.status, 400, JSON.stringify(nullBrief.json));
  assert.equal(nullBrief.json.error.code, "VALIDATION_ERROR");

  const clearModule = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { module: null, expected: { module: "sales" } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(clearModule.status, 200, JSON.stringify(clearModule.json));
  assert.equal(clearModule.json.data.module, null);

  const noopNullModule = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { module: null, expected: { module: null } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(noopNullModule.status, 200, JSON.stringify(noopNullModule.json));
  assert.equal(noopNullModule.json.data.module, null);
});

test("返工5：其他写接口可选字段传 null 不得返回 500，from-draft 的 finance_related 为 null 保留草稿值", async () => {
  const createRes = await req(
    "POST",
    "/api/v1/business-query/tickets",
    {
      client_request_id: `null_create_${randomUUID().slice(0, 8)}`,
      text: "测试可选字段为 null",
      title: null,
      module: null,
      page_path: null,
      finance_related: null,
      attachment_ids: null,
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(createRes.status, 201, JSON.stringify(createRes.json));
  assert.equal(createRes.json.data.visibility, "normal");
  const ticketId = createRes.json.data.id;

  const msgRes = await req(
    "POST",
    `/api/v1/business-query/tickets/${ticketId}/messages`,
    {
      client_request_id: `null_msg_${randomUUID().slice(0, 8)}`,
      body: "补充说明",
      attachment_ids: null,
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(msgRes.status, 201, JSON.stringify(msgRes.json));

  const actionRes = await req(
    "POST",
    `/api/v1/business-query/tickets/${ticketId}/actions`,
    {
      client_request_id: `null_act_${randomUUID().slice(0, 8)}`,
      action: "cancel",
      preview_command_id: null,
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(actionRes.status, 200, JSON.stringify(actionRes.json));

  const acceptTicket = await createTicketViaApi(users.sales1.cookie, { title: "待验收单" });
  await prisma.agentTicket.update({
    where: { id: acceptTicket.id },
    data: { execState: "done", acceptedAt: null },
  });
  const acceptRes = await req(
    "POST",
    `/api/v1/business-query/tickets/${acceptTicket.id}/acceptance`,
    {
      client_request_id: `null_acc_${randomUUID().slice(0, 8)}`,
      verdict: "ok",
      body: null,
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(acceptRes.status, 200, JSON.stringify(acceptRes.json));

  const session = await prisma.agentSession.create({
    data: {
      userId: users.sales1.id,
      title: "null draft session",
    },
  });
  let run;
  try {
    run = await prisma.agentRun.create({
      data: {
        sessionId: session.id,
        userId: users.sales1.id,
        clientMessageId: `msg_${randomUUID().slice(0, 12)}`,
        question: "财务报表单",
        answer: "请核对草稿并点击确认建单",
        state: "completed",
        accessLevel: "operational",
      },
    });
    await prisma.agentRunEvent.create({
      data: {
        runId: run.id,
        seq: 1,
        type: "ticket_draft",
        payload: {
          original_text: "财务报表导出需求",
          finance_related: true,
        },
      },
    });

    const badCtxRes = await req(
      "POST",
      "/api/v1/business-query/tickets/from-draft",
      {
        run_id: run.id,
        title: "财务报表单",
        goal: "导出月度财务报表",
        acceptance: ["能导出 CSV"],
        context_run_ids: null,
      },
      { cookie: users.sales1.cookie },
    );
    assert.equal(badCtxRes.status, 400, JSON.stringify(badCtxRes.json));

    const fromDraftRes = await req(
      "POST",
      "/api/v1/business-query/tickets/from-draft",
      {
        run_id: run.id,
        title: "财务报表单",
        goal: "导出月度财务报表",
        acceptance: ["能导出 CSV"],
        open_questions: null,
        module: null,
        page_path: null,
        finance_related: null,
        attachment_ids: null,
      },
      { cookie: users.sales1.cookie },
    );
    assert.equal(fromDraftRes.status, 201, JSON.stringify(fromDraftRes.json));
    assert.equal(fromDraftRes.json.data.visibility, "finance");
  } finally {
    if (run) {
      await prisma.agentRunEvent.deleteMany({ where: { runId: run.id } });
    }
    await prisma.agentRun.deleteMany({ where: { sessionId: session.id } });
    await prisma.agentSession.deleteMany({ where: { id: session.id } });
  }
});

test("返工6：brief 比较与写入统一换行符为 LF；title 旧值比较去首尾空白", async () => {
  const created = await createTicketViaApi(users.sales1.cookie, {
    title: "初始标题",
    module: "sales",
  });
  await prisma.agentTicket.update({
    where: { id: created.id },
    data: { title: "  原标题  ", brief: "第一行\n第二行" },
  });
  await prisma.agentTicketCommand.updateMany({
    where: { ticketId: created.id, type: "submit" },
    data: {
      payload: {
        text: "原始需求文本内容",
        title: "  原标题  ",
        brief: "第一行\n第二行",
        page_path: null,
        attachments: [],
      },
    },
  });

  const editRes = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      title: "新标题",
      brief: "新第一行\r\n新第二行",
      expected: {
        title: "原标题",
        brief: "第一行\r\n第二行",
      },
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(editRes.status, 200, JSON.stringify(editRes.json));
  assert.equal(editRes.json.data.title, "新标题");
  assert.equal(editRes.json.data.brief, "新第一行\n新第二行");

  const dbCmd = await prisma.agentTicketCommand.findFirst({
    where: { ticketId: created.id, type: "submit" },
  });
  assert.equal(dbCmd.payload.title, "新标题");
  assert.equal(dbCmd.payload.brief, "新第一行\n新第二行");

  await prisma.agentTicket.update({
    where: { id: created.id },
    data: { brief: "甲\r\n乙" },
  });
  const editFromCrlf = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      title: "新标题2",
      brief: "甲\n乙",
      expected: {
        title: "  新标题  ",
        brief: "甲\n乙",
      },
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(editFromCrlf.status, 200, JSON.stringify(editFromCrlf.json));
  assert.equal(editFromCrlf.json.data.title, "新标题2");
  const auditsAfterCrlf = await prisma.auditEvent.findMany({
    where: { entityType: "agent_ticket", entityId: created.id, action: "agent_ticket.edit" },
    orderBy: { createdAt: "desc" },
    take: 1,
  });
  assert.deepEqual(auditsAfterCrlf[0].details.fields, ["title"]);
});
