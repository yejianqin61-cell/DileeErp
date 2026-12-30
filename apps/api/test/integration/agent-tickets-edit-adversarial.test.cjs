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
const WORKER_KEY = "t15-adv-worker-key-0123456789abcdef-01234";
process.env.TICKET_WORKER_KEY = WORKER_KEY;
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t15-adv-att-"));
process.env.ATTACHMENT_STORAGE_PATH = attachmentDir;

const { AppModule } = require("../../dist/app.module.js");
const { TICKET_CLOCK } = require("../../dist/modules/agent-tickets/ticket-commands.service.js");
const { TicketAutoCompleteService } = require("../../dist/modules/agent-tickets/ticket-auto-complete.service.js");
const { TicketIntakeReadService } = require("../../dist/modules/agent-tickets/ticket-intake-read.service.js");
const { ResponseEnvelopeInterceptor } = require("../../dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../dist/platform/http/validation-exception.factory.js");
const { installBigIntJson } = require("../../dist/platform/http/bigint-json.js");
installBigIntJson();

const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });

let app;
let baseUrl;
let autoComplete;
let intakeRead;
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
      name: `t15a_${key}`,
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
      username: `t15a_${label}_${id.slice(0, 8)}`,
      displayName: `Adv ${label}`,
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

async function workerPost(path, body) {
  return req("POST", `/api/v1/internal/ticket-worker/${path}`, body, {
    headers: { "x-worker-key": WORKER_KEY },
  });
}

async function createTicketViaApi(cookie, overrides = {}) {
  const res = await req(
    "POST",
    "/api/v1/business-query/tickets",
    {
      client_request_id: `adv_${randomUUID().slice(0, 12)}`,
      text: "原始销售报表导出需求正文",
      title: "销售报表导出慢",
      module: "sales",
      ...overrides,
    },
    { cookie },
  );
  assert.equal(res.status, 201);
  return res.json.data;
}

async function getTicketViaApi(cookie, id) {
  const res = await req("GET", `/api/v1/business-query/tickets/${id}`, undefined, { cookie });
  assert.equal(res.status, 200);
  return res.json.data;
}

function makeSnap(overrides = {}) {
  return {
    state: "building",
    turns_count: 1,
    original_text: "原始销售报表导出需求正文",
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
  autoComplete = moduleRef.get(TicketAutoCompleteService);
  intakeRead = moduleRef.get(TicketIntakeReadService);
  users.sales1 = await createUserWithRoles("sales1", ["sales"]);
  users.sales2 = await createUserWithRoles("sales2", ["sales"]);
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
    await prisma.$disconnect();
    rmSync(attachmentDir, { recursive: true, force: true });
  }
});

test("反例: 编辑与 cancel / events / auto-complete / append 并发各 50 轮无死锁无 500", async () => {
  for (let i = 0; i < 50; i += 1) {
    const t = await createTicketViaApi(users.sales1.cookie, { title: `c-${i}` });
    const d = await getTicketViaApi(users.sales1.cookie, t.id);
    const [eRes, cRes] = await Promise.all([
      req("PATCH", `/api/v1/business-query/tickets/${t.id}`, { title: `e-${i}`, expected_updated_at: d.updated_at }, { cookie: users.sales1.cookie }),
      req("POST", `/api/v1/business-query/tickets/${t.id}/actions`, { client_request_id: `cancel_req_${i}`, action: "cancel" }, { cookie: users.sales1.cookie }),
    ]);
    assert.ok(eRes.status === 200 || eRes.status === 409);
    assert.equal(cRes.status, 200);
  }

  for (let i = 0; i < 50; i += 1) {
    const t = await createTicketViaApi(users.sales1.cookie, { title: `ev-${i}` });
    const d = await getTicketViaApi(users.sales1.cookie, t.id);
    const [eRes, wRes] = await Promise.all([
      req("PATCH", `/api/v1/business-query/tickets/${t.id}`, { title: `eve-${i}`, expected_updated_at: d.updated_at }, { cookie: users.sales1.cookie }),
      workerPost("events", {
        events: [{
          bot_ticket_id: `tk_bev_${i}`,
          web_ticket_id: t.id,
          ticket_no: `T-7${String(i).padStart(3, "0")}`,
          seq: 1,
          type: "snapshot",
          at: "2026-12-30T12:00:05.000Z",
          data: makeSnap({ state: "queued" }),
        }],
      }),
    ]);
    assert.ok(eRes.status === 200 || eRes.status === 409);
    assert.equal(wRes.status, 200);
  }

  for (let i = 0; i < 50; i += 1) {
    const t = await createTicketViaApi(users.sales1.cookie, { title: `ac-${i}` });
    const oldLiveAt = new Date(currentNow.getTime() - 8 * 24 * 60 * 60 * 1000);
    await prisma.agentTicket.update({
      where: { id: t.id },
      data: {
        execState: "done",
        execSnapshot: makeSnap({
          state: "done",
          deploy: { ok: true, rolled_back: false, release: "abc", failure: null, warning: null, at: oldLiveAt.toISOString() },
        }),
        liveAt: oldLiveAt,
        acceptedAt: null,
      },
    });
    const d = await getTicketViaApi(users.sales1.cookie, t.id);
    const [eRes, acCount] = await Promise.all([
      req("PATCH", `/api/v1/business-query/tickets/${t.id}`, { title: `ace-${i}`, expected_updated_at: d.updated_at }, { cookie: users.sales1.cookie }),
      autoComplete.runOnce(),
    ]);
    assert.ok(eRes.status === 200 || eRes.status === 409);
    assert.ok(acCount === 0 || acCount === 1);
  }

  for (let i = 0; i < 50; i += 1) {
    const t = await createTicketViaApi(users.sales1.cookie, { title: `ap-${i}` });
    const d = await getTicketViaApi(users.sales1.cookie, t.id);
    const [eRes, aRes] = await Promise.all([
      req("PATCH", `/api/v1/business-query/tickets/${t.id}`, { title: `ape-${i}`, expected_updated_at: d.updated_at }, { cookie: users.sales1.cookie }),
      req("POST", `/api/v1/business-query/tickets/${t.id}/messages`, { client_request_id: `msg_req_${i}`, body: `补充-${i}` }, { cookie: users.sales1.cookie }),
    ]);
    assert.ok(eRes.status === 200 || eRes.status === 409);
    assert.equal(aRes.status, 201);
  }
});

test("反例: 403/404 不可区分财务工单与不存在工单，管理员脱敏错误与审计不泄露正文", async () => {
  const secretTitle = "机密工资发放汇总表";
  const secretText = "本月机密工资发放明细总计 888888";
  const fin = await createTicketViaApi(users.sales1.cookie, {
    title: secretTitle,
    text: secretText,
    module: "finance",
    finance_related: true,
  });
  const norm = await createTicketViaApi(users.sales1.cookie, {
    title: "普通工单标题",
    text: "普通工单正文",
    module: "sales",
  });
  const dNorm = await getTicketViaApi(users.sales1.cookie, norm.id);
  const dFinReq = await getTicketViaApi(users.sales1.cookie, fin.id);

  const missingRes = await req("PATCH", `/api/v1/business-query/tickets/${randomUUID()}`, { title: "x", expected_updated_at: dNorm.updated_at }, { cookie: users.sales2.cookie });
  const finRes = await req("PATCH", `/api/v1/business-query/tickets/${fin.id}`, { title: "x", expected_updated_at: dFinReq.updated_at }, { cookie: users.sales2.cookie });
  const normRes = await req("PATCH", `/api/v1/business-query/tickets/${norm.id}`, { title: "x", expected_updated_at: dNorm.updated_at }, { cookie: users.sales2.cookie });
  assert.equal(missingRes.status, 404);
  assert.equal(finRes.status, 404);
  assert.equal(missingRes.json.error.code, finRes.json.error.code);
  assert.equal(missingRes.json.error.message, finRes.json.error.message);
  assert.equal(normRes.status, 403);

  const adminD = await getTicketViaApi(users.admin.cookie, fin.id);
  const rBrief = await req("PATCH", `/api/v1/business-query/tickets/${fin.id}`, { brief: "尝试写整理稿", expected_updated_at: adminD.updated_at }, { cookie: users.admin.cookie });
  assert.equal(rBrief.status, 403);
  assert.equal(JSON.stringify(rBrief.json).includes(secretTitle), false);
  assert.equal(JSON.stringify(rBrief.json).includes(secretText), false);

  const rStale = await req("PATCH", `/api/v1/business-query/tickets/${fin.id}`, { module: "procurement", expected_updated_at: "2026-01-01T00:00:00.000Z" }, { cookie: users.admin.cookie });
  assert.equal(rStale.status, 409);
  assert.equal(JSON.stringify(rStale.json).includes(secretTitle), false);
  assert.equal(JSON.stringify(rStale.json).includes(secretText), false);

  const rMod = await req("PATCH", `/api/v1/business-query/tickets/${fin.id}`, { module: "procurement", expected_updated_at: adminD.updated_at }, { cookie: users.admin.cookie });
  assert.equal(rMod.status, 200);
  assert.equal(JSON.stringify(rMod.json).includes(secretTitle), false);
  assert.equal(JSON.stringify(rMod.json).includes(secretText), false);

  const audits = await prisma.auditEvent.findMany({ where: { entityType: "agent_ticket", entityId: fin.id } });
  for (const a of audits) {
    assert.equal(JSON.stringify(a.details).includes(secretTitle), false);
    assert.equal(JSON.stringify(a.details).includes(secretText), false);
  }
});

test("反例: 改标题后 import 重导与飞书工单首次快照均不覆盖标题", async () => {
  const feishu = await prisma.agentTicket.create({
    data: {
      botTicketId: "tk_feishu_d",
      ticketNo: "T-0991",
      source: "feishu",
      requesterId: users.sales1.id,
      title: "T-0991",
      originalText: "",
      visibility: "normal",
    },
  });
  const fd = await getTicketViaApi(users.sales1.cookie, feishu.id);
  const fEdit = await req("PATCH", `/api/v1/business-query/tickets/${feishu.id}`, { title: "用户手动重命名的飞书单", expected_updated_at: fd.updated_at }, { cookie: users.sales1.cookie });
  assert.equal(fEdit.status, 200);
  await workerPost("events", {
    events: [{
      bot_ticket_id: "tk_feishu_d",
      web_ticket_id: feishu.id,
      ticket_no: "T-0991",
      seq: 1,
      type: "snapshot",
      at: "2026-12-30T12:01:00.000Z",
      data: makeSnap({ original_text: "飞书原文不应覆盖" }),
    }],
  });
  const afterFeishu = await getTicketViaApi(users.sales1.cookie, feishu.id);
  assert.equal(afterFeishu.title, "用户手动重命名的飞书单");

  const imp = await prisma.agentTicket.create({
    data: {
      botTicketId: "tk_imp_d",
      ticketNo: "T-0992",
      source: "import",
      requesterId: users.sales1.id,
      title: "用户改过导入标题",
      originalText: "旧导入原文",
      visibility: "normal",
      lastSeq: 1,
    },
  });
  const reimp = await workerPost("import", {
    tickets: [{
      bot_ticket_id: "tk_imp_d",
      ticket_no: "T-0992",
      last_seq: 5,
      turns: [{ text: "新导入原文", at: "2026-12-30T12:02:00.000Z", kind: "request" }],
      snapshot: makeSnap({ state: "building", original_text: "新导入原文覆盖测试" }),
    }],
  });
  assert.equal(reimp.status, 200);
  const afterImp = await getTicketViaApi(users.sales1.cookie, imp.id);
  assert.equal(afterImp.title, "用户改过导入标题");
});

test("反例: 模块改为 finance 后列表、通知脱敏、相似工单与 SSE 增量推送同步收回可见性", async () => {
  const created = await createTicketViaApi(users.sales1.cookie, {
    title: "库存盘点报表导出",
    text: "库存盘点报表导出异常",
    module: "sales",
  });
  await workerPost("events", {
    events: [{
      bot_ticket_id: "tk_e1",
      web_ticket_id: created.id,
      ticket_no: "T-0995",
      seq: 1,
      type: "snapshot",
      at: "2026-12-30T12:00:05.000Z",
      data: makeSnap({ state: "rolled_back", original_text: "库存盘点报表导出异常" }),
    }],
  });
  const beforeSim = await intakeRead.findSimilarTickets(users.sales2.id, ["sales"], "库存盘点报表导出", "库存盘点报表导出异常");
  assert.equal(beforeSim.some((x) => x.ticket_id === created.id), true);

  const ac = new AbortController();
  const sseChunks = [];
  const ssePromise = fetch(`${baseUrl}/api/v1/business-query/tickets/events`, {
    headers: { cookie: users.sales2.cookie },
    signal: ac.signal,
  }).then(async (res) => {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sseChunks.push(decoder.decode(value, { stream: true }));
    }
  }).catch(() => {});

  await new Promise((r) => setTimeout(r, 80));
  const detail = await getTicketViaApi(users.sales1.cookie, created.id);
  const patchRes = await req(
    "PATCH",
    `/api/v1/business-query/tickets/${created.id}`,
    { module: "finance", expected_updated_at: detail.updated_at },
    { cookie: users.sales1.cookie },
  );
  assert.equal(patchRes.status, 200);
  await new Promise((r) => setTimeout(r, 150));
  ac.abort();
  await ssePromise;

  const listSales2 = await req("GET", "/api/v1/business-query/tickets", undefined, { cookie: users.sales2.cookie });
  assert.equal(listSales2.json.data.items.some((x) => x.id === created.id), false);

  const notifAdmin = await req("GET", "/api/v1/notifications", undefined, { cookie: users.admin.cookie });
  assert.equal(notifAdmin.status, 200);
  const adminItem = notifAdmin.json.data.items.find((x) => x.ticket_id === created.id);
  assert.ok(adminItem);
  assert.equal(adminItem.redacted, true);
  assert.equal(adminItem.title, "财务工单");

  const afterSim = await intakeRead.findSimilarTickets(users.sales2.id, ["sales"], "库存盘点报表导出", "库存盘点报表导出异常");
  assert.equal(afterSim.some((x) => x.ticket_id === created.id), false);

  const sseAll = sseChunks.join("");
  const afterUpdateEvents = sseAll
    .split("\n\n")
    .filter((chunk) => chunk.includes(created.id) && chunk.includes(patchRes.json.data.updated_at));
  assert.equal(afterUpdateEvents.length, 0);
  assert.equal(sseAll.includes("库存盘点报表导出"), false);
});

test("反例: 校验边界与开关关闭、取消和验收态拒绝编辑", async () => {
  const created = await createTicketViaApi(users.sales1.cookie);
  const detail = await getTicketViaApi(users.sales1.cookie, created.id);

  assert.equal((await req("PATCH", `/api/v1/business-query/tickets/${created.id}`, { expected_updated_at: detail.updated_at }, { cookie: users.sales1.cookie })).status, 400);
  assert.equal((await req("PATCH", `/api/v1/business-query/tickets/${created.id}`, { title: "   ", expected_updated_at: detail.updated_at }, { cookie: users.sales1.cookie })).status, 400);
  assert.equal((await req("PATCH", `/api/v1/business-query/tickets/${created.id}`, { brief: "  \n ", expected_updated_at: detail.updated_at }, { cookie: users.sales1.cookie })).status, 400);
  assert.equal((await req("PATCH", `/api/v1/business-query/tickets/${created.id}`, { title: "字".repeat(121), expected_updated_at: detail.updated_at }, { cookie: users.sales1.cookie })).status, 400);

  process.env.AGENT_TICKETS_ENABLED = "false";
  const rOff = await req("PATCH", `/api/v1/business-query/tickets/${created.id}`, { title: "x", expected_updated_at: detail.updated_at }, { cookie: users.sales1.cookie });
  assert.equal(rOff.status, 503);
  assert.equal(rOff.json.error.code, "AGENT_TICKETS_DISABLED");
  process.env.AGENT_TICKETS_ENABLED = "true";

  await prisma.agentTicket.update({ where: { id: created.id }, data: { cancelledAt: currentNow } });
  const rCancel = await req("PATCH", `/api/v1/business-query/tickets/${created.id}`, { title: "x", expected_updated_at: detail.updated_at }, { cookie: users.sales1.cookie });
  assert.equal(rCancel.status, 409);
  assert.equal(rCancel.json.error.code, "INVALID_STATE");

  await prisma.agentTicket.update({ where: { id: created.id }, data: { cancelledAt: null, acceptedAt: currentNow } });
  const dAcc = await getTicketViaApi(users.sales1.cookie, created.id);
  const rAcc = await req("PATCH", `/api/v1/business-query/tickets/${created.id}`, { title: "x", expected_updated_at: dAcc.updated_at }, { cookie: users.sales1.cookie });
  assert.equal(rAcc.status, 409);
  assert.equal(rAcc.json.error.code, "INVALID_STATE");
});
