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
const WORKER_KEY = "t15-rw-adv-worker-key-0123456789abcdef-0123";
process.env.TICKET_WORKER_KEY = WORKER_KEY;
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t15-rwadv-att-"));
process.env.ATTACHMENT_STORAGE_PATH = attachmentDir;

const { AppModule } = require("../../dist/app.module.js");
const { TICKET_CLOCK, TicketCommandsService } = require("../../dist/modules/agent-tickets/ticket-commands.service.js");
const { TicketEventsService } = require("../../dist/modules/agent-tickets/ticket-events.service.js");
const { TicketAutoCompleteService } = require("../../dist/modules/agent-tickets/ticket-auto-complete.service.js");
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
let autoComplete;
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
      name: `t15rwa_${key}`,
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
      username: `t15rwa_${label}_${id.slice(0, 8)}`,
      displayName: `RWA ${label}`,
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

async function reqRaw(method, path, rawBody, { cookie, headers = {}, timeoutMs = 15_000 } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: rawBody,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

async function req(method, path, body, opts = {}) {
  return reqRaw(method, path, body !== undefined ? JSON.stringify(body) : undefined, opts);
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
      client_request_id: `rwa_${randomUUID().slice(0, 12)}`,
      text: "原始需求敏感文本_ORIG_9182",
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
    original_text: "原始需求敏感文本_ORIG_9182",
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
  autoComplete = moduleRef.get(TicketAutoCompleteService);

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

test("对抗1：机器人执行期间持续上报时，连续 20 次编辑标题全部成功", async () => {
  const created = await createTicketViaApi(users.sales1.cookie, { title: "t-0", module: "sales" });
  let stopBot = false;
  let seq = 1;
  const botLoop = (async () => {
    while (!stopBot) {
      const s = seq;
      seq += 1;
      const type = s % 3 === 1 ? "snapshot" : s % 3 === 2 ? "progress" : "notice";
      const data =
        type === "snapshot"
          ? makeSnap({
              state: "building",
              turns_count: s,
              updated_at: new Date(currentNow.getTime() + s * 1000).toISOString(),
            })
          : type === "progress"
            ? { phase: `p-${s}`, files_changed: s }
            : { text: `n-${s}` };
      await workerPostEvents([
        {
          bot_ticket_id: "tk_rwa_stream",
          web_ticket_id: created.id,
          ticket_no: "T-9001",
          seq: s,
          type,
          at: new Date(currentNow.getTime() + s * 1000).toISOString(),
          data,
        },
      ]);
      await new Promise((r) => setTimeout(r, 5));
    }
  })();

  try {
    let expectedTitle = "t-0";
    for (let i = 1; i <= 20; i += 1) {
      const nextTitle = `t-${i}`;
      const res = await req(
        "PATCH",
        `/api/v1/business-query/tickets/${created.id}`,
        { title: nextTitle, expected: { title: expectedTitle } },
        { cookie: users.sales1.cookie },
      );
      assert.equal(res.status, 200, `round ${i}: ${JSON.stringify(res.json)}`);
      assert.equal(res.json.data.title, nextTitle);
      expectedTitle = nextTitle;
    }
  } finally {
    stopBot = true;
    await botLoop;
  }
  assert.ok(seq > 3);
});

test("对抗2：脱敏管理员提交 expected.title 或 expected.brief 无法通过 409 与 403 差别猜测正文", async () => {
  const realTitle = "机密财务真实标题_SECRET77";
  const realBrief = "机密财务真实整理稿_BRIEF88";
  const created = await createTicketViaApi(users.sales1.cookie, {
    title: realTitle,
    module: "finance",
    finance_related: true,
  });
  await prisma.agentTicket.update({ where: { id: created.id }, data: { brief: realBrief } });

  const wrongTitleGuess = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { title: "x", expected: { title: "猜错的标题" } },
    { cookie: users.admin.cookie },
  );
  const rightTitleGuess = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { title: "x", expected: { title: realTitle } },
    { cookie: users.admin.cookie },
  );
  assert.equal(wrongTitleGuess.status, 403);
  assert.equal(rightTitleGuess.status, 403);
  assert.equal(wrongTitleGuess.json.error.code, rightTitleGuess.json.error.code);
  assert.equal(wrongTitleGuess.json.error.message, rightTitleGuess.json.error.message);

  const wrongBriefGuess = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { brief: "x", expected: { brief: "猜错的整理稿" } },
    { cookie: users.admin.cookie },
  );
  const rightBriefGuess = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { brief: "x", expected: { brief: realBrief } },
    { cookie: users.admin.cookie },
  );
  assert.equal(wrongBriefGuess.status, 403);
  assert.equal(rightBriefGuess.status, 403);
  assert.equal(wrongBriefGuess.json.error.code, rightBriefGuess.json.error.code);

  const modWithWrongTitle = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { module: "sales", expected: { module: "finance", title: "猜错的标题" } },
    { cookie: users.admin.cookie },
  );
  const modWithRightTitle = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { module: "finance", expected: { module: "sales", title: realTitle } },
    { cookie: users.admin.cookie },
  );
  assert.equal(modWithWrongTitle.status, 200);
  assert.equal(modWithRightTitle.status, 200);
  assert.equal(JSON.stringify(modWithWrongTitle.json).includes(realTitle), false);
  assert.equal(JSON.stringify(modWithRightTitle.json).includes(realTitle), false);
  assert.equal(JSON.stringify(modWithWrongTitle.json).includes(realBrief), false);
  assert.equal(JSON.stringify(modWithRightTitle.json).includes(realBrief), false);

  const mixedTitleAndMod = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { module: "procurement", title: "x", expected: { module: "finance", title: "猜错" } },
    { cookie: users.admin.cookie },
  );
  assert.equal(mixedTitleAndMod.status, 403);
  const latest = await prisma.agentTicket.findUnique({ where: { id: created.id } });
  assert.equal(latest.module, "finance");
});

test("对抗3：校验错误 400、TICKET_CHANGED 与 TICKET_ALREADY_STARTED 均不带正文与新值", async () => {
  const realTitle = "敏感标题_T_5521";
  const realBrief = "敏感整理稿_B_6632";
  const created = await createTicketViaApi(users.sales1.cookie, {
    title: realTitle,
    module: "sales",
  });
  await prisma.agentTicket.update({ where: { id: created.id }, data: { brief: realBrief } });

  const validationCases = [
    { title: "a".repeat(121), expected: { title: "x" } },
    { brief: "b".repeat(8001), expected: { brief: "x" } },
    { title: "   ", expected: { title: realTitle } },
    { brief: "\r\n  \t", expected: { brief: realBrief } },
    { module: "invalid_mod", expected: { module: "sales" } },
    { title: "新", expected: { title: 123 } },
    { module: "sales", expected: { module: "bad_mod" } },
  ];

  for (const payload of validationCases) {
    const res = await req("PATCH", `/api/v1/business-query/tickets/${created.id}`, payload, {
      cookie: users.sales1.cookie,
    });
    assert.equal(res.status, 400, JSON.stringify({ payload, res }));
    const raw = JSON.stringify(res.json);
    assert.equal(raw.includes(realTitle), false);
    assert.equal(raw.includes(realBrief), false);
    assert.equal(raw.includes("ORIG_9182"), false);
  }

  await prisma.agentTicketCommand.updateMany({
    where: { ticketId: created.id, type: "submit" },
    data: { state: "leased", attempt: 1 },
  });
  const startedRes = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { brief: "尝试改写整理稿", expected: { brief: realBrief } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(startedRes.status, 409);
  assert.equal(startedRes.json.error.code, "TICKET_ALREADY_STARTED");
  const startedRaw = JSON.stringify(startedRes.json);
  assert.equal(startedRaw.includes(realTitle), false);
  assert.equal(startedRaw.includes(realBrief), false);
  assert.equal(startedRaw.includes("ORIG_9182"), false);
});

test("对抗4：expected 含未知字段、非对象或篡改原话返回 400，原型键不绕过校验", async () => {
  const created = await createTicketViaApi(users.sales1.cookie, { title: "旧标题", module: "sales" });

  const unknownInExpected = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { title: "新标题", expected: { title: "旧标题", unknown_key: "x" } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(unknownInExpected.status, 400, JSON.stringify(unknownInExpected.json));

  const oldTimestampInExpected = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { title: "新标题", expected: { title: "旧标题", updated_at: "2026-12-30T12:00:00.000Z" } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(oldTimestampInExpected.status, 400, JSON.stringify(oldTimestampInExpected.json));

  const originalTextField = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { title: "新标题", original_text: "篡改", expected: { title: "旧标题" } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(originalTextField.status, 400, JSON.stringify(originalTextField.json));

  for (const badExpected of [null, [], "str", 42]) {
    const res = await req(
      "PATCH",
      `/api/v1/business-query/tickets/${created.id}`,
      { title: "新标题", expected: badExpected },
      { cookie: users.sales1.cookie },
    );
    assert.equal(res.status, 400, JSON.stringify({ badExpected, res }));
  }

  const protoRes = await reqRaw(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    '{"title":"新标题","expected":{"__proto__":{"title":"旧标题"}}}',
    { cookie: users.sales1.cookie },
  );
  assert.equal(protoRes.status, 400, JSON.stringify(protoRes.json));
});

test("对抗5：A->B->A 后旧值 A 允许保存；仅增减标题首尾空白视为无变化；submit 无 title 键时不新增", async () => {
  const created = await createTicketViaApi(users.sales1.cookie, { title: "标题A", module: "sales" });
  const r1 = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { title: "标题B", expected: { title: "标题A" } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(r1.status, 200);
  const r2 = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { title: "标题A", expected: { title: "标题B" } },
    { cookie: users.laoban.cookie },
  );
  assert.equal(r2.status, 200);
  const r3 = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { title: "标题C", expected: { title: "标题A" } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(r3.status, 200);
  assert.equal(r3.json.data.title, "标题C");

  const auditsBefore = await prisma.auditEvent.count({
    where: { entityType: "agent_ticket", entityId: created.id, action: "agent_ticket.edit" },
  });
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
    const wsNoop = await req(
      "PATCH",
      `/api/v1/business-query/tickets/${created.id}`,
      { title: "  标题C  ", expected: { title: "标题C" } },
      { cookie: users.sales1.cookie },
    );
    assert.equal(wsNoop.status, 200);
    assert.equal(notifyCount, 0);
    assert.equal(emitCount, 0);
    const auditsAfterNoop = await prisma.auditEvent.count({
      where: { entityType: "agent_ticket", entityId: created.id, action: "agent_ticket.edit" },
    });
    assert.equal(auditsAfterNoop, auditsBefore);

    await prisma.agentTicketCommand.updateMany({
      where: { ticketId: created.id, type: "submit" },
      data: { payload: { text: "原始需求敏感文本_ORIG_9182", page_path: null, attachments: [] } },
    });
    const editWithoutCmdTitle = await req(
      "PATCH",
      `/api/v1/business-query/tickets/${created.id}`,
      { title: "标题D", expected: { title: "标题C" } },
      { cookie: users.sales1.cookie },
    );
    assert.equal(editWithoutCmdTitle.status, 200);
    assert.equal(notifyCount, 0);
    assert.equal(emitCount, 1);
    const cmd = await prisma.agentTicketCommand.findFirst({ where: { ticketId: created.id, type: "submit" } });
    assert.equal(Object.hasOwn(cmd.payload, "title"), false);
  } finally {
    commandsService.notifyCommandAvailable = origNotify;
    eventsService.emitChanged = origEmit;
  }
});

test("对抗6：等待锁期间用户停用拒绝写入；工单升为财务后管理员改模块仍成功且响应脱敏", async () => {
  const tempAdmin = await createUserWithRoles("dis_admin", ["administrator"]);
  const t1 = await createTicketViaApi(users.sales1.cookie, { title: "普通单1", module: "sales" });

  let p1;
  await lockPrisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "agent_tickets" WHERE "id" = ${t1.id}::uuid FOR UPDATE`;
      p1 = req(
        "PATCH",
        `/api/v1/business-query/tickets/${t1.id}`,
        { title: "停用后写入", expected: { title: "普通单1" } },
        { cookie: tempAdmin.cookie },
      );
      await waitForLockWaiter(5_000);
      await tx.user.update({ where: { id: tempAdmin.id }, data: { isActive: false } });
    },
    { timeout: 10_000, maxWait: 5_000 },
  );
  const res1 = await p1;
  assert.equal(res1.status, 403, JSON.stringify(res1.json));
  assert.equal((await prisma.agentTicket.findUnique({ where: { id: t1.id } })).title, "普通单1");

  const secretTitle = "锁中升级财务标题_XYZ";
  const t2 = await createTicketViaApi(users.sales1.cookie, { title: secretTitle, module: "sales" });
  let p2;
  await lockPrisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "agent_tickets" WHERE "id" = ${t2.id}::uuid FOR UPDATE`;
      p2 = req(
        "PATCH",
        `/api/v1/business-query/tickets/${t2.id}`,
        { module: "procurement", expected: { module: "sales" } },
        { cookie: users.admin.cookie },
      );
      await waitForLockWaiter(5_000);
      await tx.agentTicket.update({ where: { id: t2.id }, data: { visibility: "finance" } });
    },
    { timeout: 10_000, maxWait: 5_000 },
  );
  const res2 = await p2;
  assert.equal(res2.status, 200, JSON.stringify(res2.json));
  assert.equal(res2.json.data.redacted, true);
  assert.equal(res2.json.data.module, "procurement");
  assert.equal(res2.json.data.visibility, "finance");
  assert.equal(JSON.stringify(res2.json).includes(secretTitle), false);
  assert.equal(JSON.stringify(res2.json).includes("ORIG_9182"), false);
});

test("对抗7：默认事务隔离级别为 read committed，加锁后可读到最新已提交 user_roles", async () => {
  const isoRows = await prisma.$transaction(async (tx) => tx.$queryRaw`SHOW transaction_isolation`);
  assert.equal(isoRows[0].transaction_isolation, "read committed");

  const tempAdmin = await createUserWithRoles("iso_admin", ["administrator"]);
  const t = await createTicketViaApi(users.sales1.cookie, { title: "隔离测试单", module: "sales" });
  const salesRoleId = await ensureRole("sales");

  const seenAfterLock = await prisma.$transaction(async (tx) => {
    const beforeRows = await tx.userRole.findMany({
      where: { userId: tempAdmin.id },
      select: { role: { select: { key: true } } },
    });
    assert.deepEqual(beforeRows.map((r) => r.role.key), ["administrator"]);

    await lockPrisma.$transaction(async (tx2) => {
      await tx2.userRole.deleteMany({ where: { userId: tempAdmin.id } });
      await tx2.userRole.create({ data: { userId: tempAdmin.id, roleId: salesRoleId } });
    });

    await tx.$queryRaw`SELECT "id" FROM "agent_tickets" WHERE "id" = ${t.id}::uuid FOR UPDATE`;
    const afterRows = await tx.userRole.findMany({
      where: { userId: tempAdmin.id },
      select: { role: { select: { key: true } } },
    });
    return afterRows.map((r) => r.role.key);
  });
  assert.deepEqual(seenAfterLock, ["sales"]);
});

test("对抗8：10 并发同旧值编辑仅 1 成功且仅 1 条审计；与 autoComplete 并发后审计一致", async () => {
  const t = await createTicketViaApi(users.sales1.cookie, { title: "并发起点", module: "sales" });
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      req(
        "PATCH",
        `/api/v1/business-query/tickets/${t.id}`,
        { title: `并发-${idx}`, expected: { title: "并发起点" } },
        { cookie: users.sales1.cookie },
      ),
    ),
  );
  const okCount = results.filter((r) => r.status === 200).length;
  const conflictCount = results.filter((r) => r.status === 409 && r.json.error.code === "TICKET_CHANGED").length;
  assert.equal(okCount, 1);
  assert.equal(conflictCount, 9);
  const audits = await prisma.auditEvent.count({
    where: { entityType: "agent_ticket", entityId: t.id, action: "agent_ticket.edit" },
  });
  assert.equal(audits, 1);

  const t2 = await createTicketViaApi(users.sales1.cookie, { title: "ac-起点", module: "sales" });
  const oldLiveAt = new Date(currentNow.getTime() - 8 * 24 * 60 * 60 * 1000);
  await prisma.agentTicket.update({
    where: { id: t2.id },
    data: {
      execState: "done",
      execSnapshot: makeSnap({
        state: "done",
        deploy: { ok: true, rolled_back: false, release: "sha1", failure: null, warning: null, at: oldLiveAt.toISOString() },
      }),
      liveAt: oldLiveAt,
      acceptedAt: null,
    },
  });
  const [eRes, acCount] = await Promise.all([
    req("PATCH", `/api/v1/business-query/tickets/${t2.id}`, { title: "ac-修改", expected: { title: "ac-起点" } }, { cookie: users.sales1.cookie }),
    autoComplete.runOnce(),
  ]);
  assert.ok(eRes.status === 200 || (eRes.status === 409 && eRes.json.error.code === "INVALID_STATE"));
  assert.equal(acCount, 1);
  const acAudits = await prisma.auditEvent.count({
    where: { entityType: "agent_ticket", entityId: t2.id, action: "agent_ticket.edit" },
  });
  assert.equal(acAudits, eRes.status === 200 ? 1 : 0);
});

test("对抗9：brief 为 null 首次补写同步命令；命令已开始后同值 brief 返回 200 无审计", async () => {
  const created = await createTicketViaApi(users.sales1.cookie, { title: "手工单", module: "sales" });
  const detail = await getTicketViaApi(users.sales1.cookie, created.id);
  assert.equal(detail.brief, null);

  const first = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { brief: "首次补写整理稿", expected: { brief: null } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(first.status, 200);
  const cmd = await prisma.agentTicketCommand.findFirst({ where: { ticketId: created.id, type: "submit" } });
  assert.equal(cmd.payload.brief, "首次补写整理稿");

  await prisma.agentTicketCommand.update({
    where: { id: cmd.id },
    data: { state: "leased", attempt: 1 },
  });
  const noopAfterStart = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { brief: "首次补写整理稿", expected: { brief: "首次补写整理稿" } },
    { cookie: users.sales1.cookie },
  );
  assert.equal(noopAfterStart.status, 200);
  const audits = await prisma.auditEvent.count({
    where: { entityType: "agent_ticket", entityId: created.id, action: "agent_ticket.edit" },
  });
  assert.equal(audits, 1);
});
