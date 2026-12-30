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
const WORKER_KEY = "t15-edit-worker-key-0123456789abcdef-01234";
process.env.TICKET_WORKER_KEY = WORKER_KEY;
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t15-att-"));
process.env.ATTACHMENT_STORAGE_PATH = attachmentDir;

const { AppModule } = require("../../dist/app.module.js");
const { TICKET_CLOCK } = require("../../dist/modules/agent-tickets/ticket-commands.service.js");
const { ResponseEnvelopeInterceptor } = require("../../dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../dist/platform/http/validation-exception.factory.js");
const { installBigIntJson } = require("../../dist/platform/http/bigint-json.js");
installBigIntJson();

const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });

let app;
let baseUrl;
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
      name: `t15_${key}`,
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
  const username = `t15_${label}_${id.slice(0, 8)}`;
  await prisma.user.create({
    data: {
      id,
      username,
      displayName: `Test ${label}`,
      passwordHash: "not-a-real-hash",
      isActive: true,
      createdBy: id,
      updatedBy: id,
    },
  });
  createdUserIds.push(id);
  for (const key of roleKeys) {
    const rid = await ensureRole(key);
    await prisma.userRole.create({
      data: { userId: id, roleId: rid },
    });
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
  return { id, username, cookie: `dilee_session=${token}` };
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
  await prisma.auditEvent.deleteMany({
    where: { entityType: "agent_ticket" },
  });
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
  return { status: res.status, json, headers: res.headers };
}

async function workerClaim(workerId = "worker-t15") {
  return req(
    "POST",
    "/api/v1/internal/ticket-worker/claim",
    { worker_id: workerId, version: "1.0.0", wait_ms: 0 },
    { headers: { "x-worker-key": WORKER_KEY } },
  );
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
      client_request_id: `req_${randomUUID().slice(0, 12)}`,
      text: "原始需求文本内容",
      title: "初始标题",
      module: "sales",
      ...overrides,
    },
    { cookie },
  );
  assert.equal(res.status, 201, `create ticket failed: ${JSON.stringify(res.json)}`);
  return res.json.data;
}

async function getTicketViaApi(cookie, ticketId) {
  const res = await req("GET", `/api/v1/business-query/tickets/${ticketId}`, undefined, { cookie });
  assert.equal(res.status, 200, `get ticket failed: ${JSON.stringify(res.json)}`);
  return res.json.data;
}

before(async () => {
  await resetTicketTables();
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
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
  const addr = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  users.sales1 = await createUserWithRoles("sales1", ["sales"]);
  users.sales2 = await createUserWithRoles("sales2", ["sales"]);
  users.admin = await createUserWithRoles("admin", ["administrator"]);
  users.laoban = await createUserWithRoles("laoban", ["laoban"]);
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
    await prisma.$disconnect();
    rmSync(attachmentDir, { recursive: true, force: true });
  }
});

test("用例1：领取前改整理稿，工单与命令同时更新，机器人领到新内容", async () => {
  const created = await createTicketViaApi(users.sales1.cookie);
  const beforeDetail = await getTicketViaApi(users.sales1.cookie, created.id);
  assert.ok(beforeDetail.actions.includes("edit"));
  assert.ok(beforeDetail.actions.includes("edit_brief"));

  const newBrief = "目标：\n更新后的目标\n\n验收方法：\n- 页面能看到新数字\n\n待确认：\n无";
  const patchRes = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      brief: newBrief,
      expected: { brief: beforeDetail.brief },
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(patchRes.status, 200, JSON.stringify(patchRes.json));
  assert.equal(patchRes.json.data.brief, newBrief);
  assert.equal(patchRes.json.data.original_text, "原始需求文本内容");

  const claimRes = await workerClaim();
  assert.equal(claimRes.status, 200);
  assert.ok(claimRes.json.data.command);
  assert.equal(claimRes.json.data.command.payload.brief, newBrief);
  assert.equal(claimRes.json.data.command.payload.text, "原始需求文本内容");

  const audits = await prisma.auditEvent.findMany({
    where: { entityType: "agent_ticket", entityId: created.id, action: "agent_ticket.edit" },
  });
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0].details.fields, ["brief"]);
  assert.equal(JSON.stringify(audits[0].details).includes(newBrief), false);
});

test("用例2：领取后改整理稿返回 409 TICKET_ALREADY_STARTED 且内容不变", async () => {
  const created = await createTicketViaApi(users.sales1.cookie);
  await prisma.agentTicket.update({
    where: { id: created.id },
    data: { brief: "初始整理稿" },
  });
  await prisma.agentTicketCommand.updateMany({
    where: { ticketId: created.id, type: "submit" },
    data: { payload: { text: "原始需求文本内容", title: "初始标题", brief: "初始整理稿", page_path: null, attachments: [] } },
  });

  const claimRes = await workerClaim();
  assert.equal(claimRes.status, 200);
  assert.ok(claimRes.json.data.command);

  const afterClaimDetail = await getTicketViaApi(users.sales1.cookie, created.id);
  assert.ok(afterClaimDetail.actions.includes("edit"));
  assert.equal(afterClaimDetail.actions.includes("edit_brief"), false);

  const patchRes = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      brief: "企图覆盖的整理稿",
      expected: { brief: afterClaimDetail.brief },
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(patchRes.status, 409);
  assert.equal(patchRes.json.error.code, "TICKET_ALREADY_STARTED");
  assert.ok(patchRes.json.error.message.includes("已开始处理，请用补充说明"));

  const latest = await getTicketViaApi(users.sales1.cookie, created.id);
  assert.equal(latest.brief, "初始整理稿");

  await prisma.agentTicketCommand.updateMany({
    where: { ticketId: created.id, type: "submit" },
    data: { state: "pending", leaseUntil: null, leasedBy: null },
  });
  const releasedDetail = await getTicketViaApi(users.sales1.cookie, created.id);
  assert.equal(releasedDetail.actions.includes("edit_brief"), false);
  const releasedPatch = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      brief: "释放后再次覆盖",
      expected: { brief: releasedDetail.brief },
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(releasedPatch.status, 409);
  assert.equal(releasedPatch.json.error.code, "TICKET_ALREADY_STARTED");
});

test("用例3：改整理稿与领取并发 50 轮，机器人拿到的内容与数据库一致且无死锁", async () => {
  for (let round = 0; round < 50; round += 1) {
    const created = await createTicketViaApi(users.sales1.cookie, {
      title: `并发工单-${round}`,
      text: `并发原文-${round}`,
    });
    const detail = await getTicketViaApi(users.sales1.cookie, created.id);
    const updatedBrief = `目标：\n第${round}轮新整理稿`;

    const [patchRes, claimRes] = await Promise.all([
      req(
        "PATCH",
        `/api/v1/business-query/tickets/${created.id}`,
        {
          brief: updatedBrief,
          expected: { brief: detail.brief },
        },
        { cookie: users.sales1.cookie },
      ),
      workerClaim(`worker-race-${round}`),
    ]);

    assert.equal(claimRes.status, 200, `round ${round} claim failed: ${JSON.stringify(claimRes.json)}`);
    const claimed = claimRes.json.data.command;
    assert.ok(claimed, `round ${round} expected claimed command`);
    assert.equal(claimed.ticket_id, created.id);

    const dbTicket = await prisma.agentTicket.findUnique({ where: { id: created.id } });
    const dbCmd = await prisma.agentTicketCommand.findUnique({ where: { id: claimed.command_id } });

    if (patchRes.status === 200) {
      assert.equal(dbTicket.brief, updatedBrief, `round ${round} db ticket brief mismatch`);
      assert.equal(claimed.payload.brief, updatedBrief, `round ${round} claimed payload mismatch`);
      assert.equal(dbCmd.payload.brief, updatedBrief, `round ${round} db cmd payload mismatch`);
    } else {
      assert.equal(patchRes.status, 409, `round ${round} unexpected status ${patchRes.status}: ${JSON.stringify(patchRes.json)}`);
      assert.equal(patchRes.json.error.code, "TICKET_ALREADY_STARTED");
      assert.equal(dbTicket.brief, null, `round ${round} db ticket brief should remain null`);
      assert.equal(claimed.payload.brief, undefined, `round ${round} claimed payload should not have brief`);
    }

    await prisma.agentTicketCommand.deleteMany({ where: { ticketId: created.id } });
  }
});

test("用例4：其他普通用户修改返回 403", async () => {
  const created = await createTicketViaApi(users.sales1.cookie);
  const detail = await getTicketViaApi(users.sales1.cookie, created.id);

  const patchRes = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      title: "他人越权修改标题",
      expected: { title: detail.title },
    },
    { cookie: users.sales2.cookie },
  );
  assert.equal(patchRes.status, 403);
  assert.equal(patchRes.json.error.code, "FORBIDDEN");
});

test("用例5：管理员改他人财务工单的标题返回 403 且响应无正文，改模块成功且响应无正文；非财务提单人仍可编辑自己的财务工单", async () => {
  const created = await createTicketViaApi(users.sales1.cookie, {
    title: "敏感财务标题",
    text: "敏感财务原文",
    module: "finance",
    finance_related: true,
  });
  const requesterDetail = await getTicketViaApi(users.sales1.cookie, created.id);
  assert.equal(requesterDetail.visibility, "finance");

  const reqEdit = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      title: "提单人自己修改财务标题",
      expected: { title: requesterDetail.title },
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(reqEdit.status, 200);
  assert.equal(reqEdit.json.data.title, "提单人自己修改财务标题");

  const adminDetail = await getTicketViaApi(users.admin.cookie, created.id);
  assert.equal(adminDetail.redacted, true);
  assert.ok(adminDetail.actions.includes("edit"));
  assert.equal(adminDetail.actions.includes("edit_brief"), false);

  const adminEditTitle = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      title: "管理员篡改标题",
      expected: { title: requesterDetail.title },
    },
    { cookie: users.admin.cookie },
  );
  assert.equal(adminEditTitle.status, 403);
  assert.equal(JSON.stringify(adminEditTitle.json).includes("敏感财务原文"), false);
  assert.equal(JSON.stringify(adminEditTitle.json).includes("提单人自己修改财务标题"), false);

  const adminEditModule = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      module: "sales",
      expected: { module: adminDetail.module },
    },
    { cookie: users.admin.cookie },
  );
  assert.equal(adminEditModule.status, 200);
  assert.equal(adminEditModule.json.data.redacted, true);
  assert.equal(adminEditModule.json.data.module, "sales");
  assert.equal(adminEditModule.json.data.visibility, "finance");
  assert.equal(adminEditModule.json.data.original_text, undefined);
  assert.equal(adminEditModule.json.data.brief, undefined);
  assert.equal(adminEditModule.json.data.title, "财务工单");
});

test("用例6：两人先后用旧值改同一字段，后者 409 TICKET_CHANGED", async () => {
  const created = await createTicketViaApi(users.sales1.cookie);
  const detail = await getTicketViaApi(users.sales1.cookie, created.id);
  const staleTitle = detail.title;

  const first = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      title: "第一个人的修改",
      expected: { title: staleTitle },
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(first.status, 200);

  const second = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      title: "第二个人的覆盖",
      expected: { title: staleTitle },
    },
    { cookie: users.laoban.cookie },
  );
  assert.equal(second.status, 409);
  assert.equal(second.json.error.code, "TICKET_CHANGED");
  assert.equal(JSON.stringify(second.json).includes("第一个人的修改"), false);

  const latest = await getTicketViaApi(users.sales1.cookie, created.id);
  assert.equal(latest.title, "第一个人的修改");
});

test("用例7：改标题后机器人上报，标题仍为用户所改；模块改 finance 升可见性，改走不降", async () => {
  const created = await createTicketViaApi(users.sales1.cookie, {
    title: "原始标题",
    module: "sales",
  });
  const detail = await getTicketViaApi(users.sales1.cookie, created.id);

  const editRes = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    {
      title: "用户改过的标题",
      module: "finance",
      expected: { title: detail.title, module: detail.module },
    },
    { cookie: users.sales1.cookie },
  );
  assert.equal(editRes.status, 200);
  assert.equal(editRes.json.data.title, "用户改过的标题");
  assert.equal(editRes.json.data.visibility, "finance");

  const cmdBeforeClaim = await prisma.agentTicketCommand.findFirst({
    where: { ticketId: created.id, type: "submit" },
  });
  assert.equal(cmdBeforeClaim.payload.title, "用户改过的标题");
  assert.equal(Object.hasOwn(cmdBeforeClaim.payload, "module"), false);

  await prisma.agentTicket.update({
    where: { id: created.id },
    data: { originalText: "" },
  });

  const evRes = await workerPostEvents([
    {
      bot_ticket_id: "tk_t15_7",
      web_ticket_id: created.id,
      ticket_no: "T-0157",
      seq: 1,
      type: "snapshot",
      at: "2026-12-30T12:01:00.000Z",
      data: {
        state: "building",
        turns_count: 1,
        original_text: "机器人上报的原始文本，不应该覆盖标题",
        created_at: "2026-12-30T12:00:00.000Z",
        updated_at: "2026-12-30T12:01:00.000Z",
        branch: null,
        base_sha: null,
        revert_of: null,
        reverted_by: null,
        watch: null,
        result: null,
        deploy: null,
      },
    },
  ]);
  assert.equal(evRes.status, 200);

  const afterEvent = await getTicketViaApi(users.sales1.cookie, created.id);
  assert.equal(afterEvent.title, "用户改过的标题");
  assert.equal(afterEvent.visibility, "finance");
});
