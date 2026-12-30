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

const RAW_TEST_DATABASE_URL = requireTestDatabaseUrl();
const SHANGHAI_TEST_DATABASE_URL = RAW_TEST_DATABASE_URL.includes("?")
  ? `${RAW_TEST_DATABASE_URL}&options=-c%20TimeZone%3DAsia%2FShanghai`
  : `${RAW_TEST_DATABASE_URL}?options=-c%20TimeZone%3DAsia%2FShanghai`;

process.env.DATABASE_URL = SHANGHAI_TEST_DATABASE_URL;
const WORKER_KEY = "t8-rework-worker-key-0123456789abcdef-0123";
process.env.TICKET_WORKER_KEY = WORKER_KEY;
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t8-rework-att-"));
process.env.ATTACHMENT_STORAGE_PATH = attachmentDir;

const { AppModule } = require("../../dist/app.module.js");
const { TICKET_CLOCK } = require("../../dist/modules/agent-tickets/ticket-commands.service.js");
const { ResponseEnvelopeInterceptor } = require("../../dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../dist/platform/http/validation-exception.factory.js");
const { installBigIntJson } = require("../../dist/platform/http/bigint-json.js");
installBigIntJson();

const prisma = new PrismaClient({ datasources: { db: { url: RAW_TEST_DATABASE_URL } } });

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
      name: `t8r_${key}`,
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
  const username = `t8r_${label}_${id.slice(0, 8)}`;
  await prisma.user.create({
    data: {
      id,
      username,
      displayName: `Rework ${label}`,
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

async function req(method, path, body, { cookie, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json, headers: res.headers };
}

async function workerReq(method, path, body) {
  return req(method, path, body, { headers: { "x-worker-key": WORKER_KEY } });
}

async function createAndAcceptTicket(cookie, ticketNo, botTicketId, overrides = {}) {
  const createKey = overrides.client_request_id ?? `req-${randomUUID().slice(0, 12)}`;
  const created = await req("POST", "/business-query/tickets", {
    client_request_id: createKey,
    text: overrides.text ?? `测试工单 ${ticketNo}`,
    title: overrides.title,
    module: overrides.module ?? "sales",
    page_path: overrides.page_path,
    finance_related: overrides.finance_related,
  }, { cookie });
  assert.equal(created.status, 201);
  const ticketId = created.json.data.id;

  const claim = await workerReq("POST", "/internal/ticket-worker/claim", {
    worker_id: "bot-rework",
    version: "1.0.0",
    wait_ms: 0,
  });
  assert.equal(claim.status, 200);
  const cmd = claim.json.data.command;
  assert.ok(cmd);
  const ack = await workerReq("POST", `/internal/ticket-worker/commands/${cmd.command_id}/ack`, {
    status: "accepted",
    ticket_no: ticketNo,
    data: { bot_ticket_id: botTicketId },
  });
  assert.equal(ack.status, 200);

  if (overrides.snapshot) {
    const ev = await workerReq("POST", "/internal/ticket-worker/events", {
      events: [{
        bot_ticket_id: botTicketId,
        web_ticket_id: ticketId,
        ticket_no: ticketNo,
        seq: overrides.seq ?? 1,
        type: "snapshot",
        at: (overrides.at ?? currentNow).toISOString(),
        data: overrides.snapshot,
      }],
    });
    assert.equal(ev.status, 200);
  }

  return { ticketId, ticketNo, botTicketId, createKey };
}

before(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(TICKET_CLOCK)
    .useValue(() => currentNow)
    .compile();

  app = moduleRef.createNestApplication();
  app.use(cookieParser());
  app.setGlobalPrefix("api/v1");
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      exceptionFactory: validationExceptionFactory,
    }),
  );
  app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

  users.laoban = await createUserWithRoles("laoban", ["laoban"]);
  users.admin = await createUserWithRoles("admin", ["administrator"]);
  users.caiwu = await createUserWithRoles("caiwu", ["caiwu"]);
  users.sales = await createUserWithRoles("sales", ["sales"]);
  users.sales2 = await createUserWithRoles("sales2", ["sales"]);
});

beforeEach(async () => {
  currentNow = new Date("2026-12-30T12:00:00.000Z");
  process.env.AGENT_TICKETS_ENABLED = "true";
  await resetTicketTables();
});

after(async () => {
  await resetTicketTables();
  if (createdUserIds.length > 0) {
    await prisma.session.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.userRole.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  if (createdRoleIds.length > 0) {
    await prisma.role.deleteMany({ where: { id: { in: createdRoleIds } } });
  }
  await app?.close();
  await prisma.$disconnect();
  rmSync(attachmentDir, { recursive: true, force: true });
});

test("项2: 数据库会话时区为 Asia/Shanghai 时，touchAndLockTicket 写入的 updated_at 仍为准确 UTC", async () => {
  const { ticketId } = await createAndAcceptTicket(users.sales.cookie, "T-1001", "tk_1001", {
    snapshot: { state: "building", turns_count: 1, updated_at: currentNow.toISOString() },
  });

  currentNow = new Date("2026-12-30T15:30:45.123Z");
  const msgRes = await req("POST", `/business-query/tickets/${ticketId}/messages`, {
    client_request_id: `tz-msg-${randomUUID().slice(0, 8)}`,
    body: "补充说明",
  }, { cookie: users.sales.cookie });
  assert.equal(msgRes.status, 201);

  const afterMsg = await prisma.agentTicket.findUnique({ where: { id: ticketId }, select: { updatedAt: true } });
  assert.equal(afterMsg.updatedAt.toISOString(), "2026-12-30T15:30:45.123Z");

  currentNow = new Date("2026-12-30T16:00:00.000Z");
  const actRes = await req("POST", `/business-query/tickets/${ticketId}/actions`, {
    client_request_id: `tz-act-${randomUUID().slice(0, 8)}`,
    action: "kill",
  }, { cookie: users.sales.cookie });
  assert.equal(actRes.status, 200);

  const afterAct = await prisma.agentTicket.findUnique({ where: { id: ticketId }, select: { updatedAt: true } });
  assert.equal(afterAct.updatedAt.toISOString(), "2026-12-30T16:00:00.000Z");
});

test("项3: action_required 列表与 summary 规则一致，过滤已取消、已撤销、import", async () => {
  const tNeeds = await createAndAcceptTicket(users.sales.cookie, "T-2001", "tk_2001", {
    snapshot: { state: "needs_info", turns_count: 1 },
  });
  const tAwait = await createAndAcceptTicket(users.sales.cookie, "T-2002", "tk_2002", {
    snapshot: { state: "done", turns_count: 1, deploy: { ok: true } },
  });
  const tNotLive = await createAndAcceptTicket(users.sales.cookie, "T-2003", "tk_2003", {
    snapshot: { state: "rolled_back", turns_count: 1, deploy: { ok: false, rolled_back: true } },
  });
  const tFailed = await createAndAcceptTicket(users.sales.cookie, "T-2004", "tk_2004", {
    snapshot: { state: "failed", turns_count: 1 },
  });
  const tWatch = await createAndAcceptTicket(users.sales.cookie, "T-2005", "tk_2005", {
    snapshot: { state: "building", turns_count: 1, watch: { asked_at: currentNow.toISOString(), decided: null } },
  });
  const tCancelled = await createAndAcceptTicket(users.sales.cookie, "T-2006", "tk_2006", {
    snapshot: { state: "needs_info", turns_count: 1 },
  });
  await prisma.agentTicket.update({ where: { id: tCancelled.ticketId }, data: { cancelledAt: currentNow } });

  const tReverted = await createAndAcceptTicket(users.sales.cookie, "T-2007", "tk_2007", {
    snapshot: { state: "done", turns_count: 1 },
  });
  await prisma.agentTicket.update({ where: { id: tReverted.ticketId }, data: { revertedByTicketNo: "T-2099" } });

  const importRes = await workerReq("POST", "/internal/ticket-worker/import", {
    tickets: [{
      bot_ticket_id: "tk_imp_1",
      ticket_no: "T-2008",
      last_seq: 1,
      turns: [{ text: "历史失败单", at: currentNow.toISOString(), kind: "user" }],
      snapshot: { state: "rolled_back", turns_count: 1, deploy: { ok: false } },
    }],
  });
  assert.equal(importRes.status, 200);

  const salesSummary = await req("GET", "/business-query/tickets/summary", undefined, { cookie: users.sales.cookie });
  const salesList = await req("GET", "/business-query/tickets?scope=action_required", undefined, { cookie: users.sales.cookie });
  assert.equal(salesSummary.json.data.action_required, 5);
  assert.deepEqual(
    salesList.json.data.items.map((x) => x.ticket_no).sort(),
    [tNeeds.ticketNo, tAwait.ticketNo, tNotLive.ticketNo, tFailed.ticketNo, tWatch.ticketNo].sort(),
  );

  const laobanSummary = await req("GET", "/business-query/tickets/summary", undefined, { cookie: users.laoban.cookie });
  const laobanList = await req("GET", "/business-query/tickets?scope=action_required", undefined, { cookie: users.laoban.cookie });
  assert.equal(laobanSummary.json.data.action_required, 2);
  assert.deepEqual(
    laobanList.json.data.items.map((x) => x.ticket_no).sort(),
    [tNotLive.ticketNo, tWatch.ticketNo].sort(),
  );

  const adminSummary = await req("GET", "/business-query/tickets/summary", undefined, { cookie: users.admin.cookie });
  const adminList = await req("GET", "/business-query/tickets?scope=action_required", undefined, { cookie: users.admin.cookie });
  assert.equal(adminSummary.json.data.action_required, 2);
  assert.deepEqual(
    adminList.json.data.items.map((x) => x.ticket_no).sort(),
    [tNotLive.ticketNo, tWatch.ticketNo].sort(),
  );

  const otherSummary = await req("GET", "/business-query/tickets/summary", undefined, { cookie: users.sales2.cookie });
  const otherList = await req("GET", "/business-query/tickets?scope=action_required", undefined, { cookie: users.sales2.cookie });
  assert.equal(otherSummary.json.data.action_required, 0);
  assert.equal(otherList.json.data.items.length, 0);
});

test("项4: kill 只在 building 可用，deploying 返回 409 INVALID_STATE", async () => {
  const { ticketId } = await createAndAcceptTicket(users.sales.cookie, "T-3001", "tk_3001", {
    snapshot: { state: "deploying", turns_count: 1 },
  });
  const detail = await req("GET", `/business-query/tickets/${ticketId}`, undefined, { cookie: users.sales.cookie });
  assert.equal(detail.json.data.actions.includes("kill"), false);

  const killDeploying = await req("POST", `/business-query/tickets/${ticketId}/actions`, {
    client_request_id: `kill-dep-${randomUUID().slice(0, 8)}`,
    action: "kill",
  }, { cookie: users.sales.cookie });
  assert.equal(killDeploying.status, 409);
  assert.equal(killDeploying.json.error.code, "INVALID_STATE");

  await workerReq("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: "tk_3001",
      web_ticket_id: ticketId,
      ticket_no: "T-3001",
      seq: 2,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: { state: "building", turns_count: 1 },
    }],
  });
  const killBuilding = await req("POST", `/business-query/tickets/${ticketId}/actions`, {
    client_request_id: `kill-bld-${randomUUID().slice(0, 8)}`,
    action: "kill",
  }, { cookie: users.sales.cookie });
  assert.equal(killBuilding.status, 200);
});

test("项5: pending append/retry 阻止验收(FEEDBACK_PENDING)，详情返回 pending_commands，同类操作返回 ACTION_PENDING", async () => {
  const { ticketId } = await createAndAcceptTicket(users.sales.cookie, "T-4001", "tk_4001", {
    snapshot: { state: "done", turns_count: 1, deploy: { ok: true } },
  });

  const appendRes = await req("POST", `/business-query/tickets/${ticketId}/messages`, {
    client_request_id: `pend-app-${randomUUID().slice(0, 8)}`,
    body: "追加需求",
  }, { cookie: users.sales.cookie });
  assert.equal(appendRes.status, 201);

  const detail = await req("GET", `/business-query/tickets/${ticketId}`, undefined, { cookie: users.sales.cookie });
  assert.equal(detail.json.data.actions.includes("accept"), false);
  assert.ok(Array.isArray(detail.json.data.pending_commands));
  assert.equal(detail.json.data.pending_commands.length, 1);
  assert.equal(detail.json.data.pending_commands[0].command_id, appendRes.json.data.command_id);
  assert.equal(detail.json.data.pending_commands[0].type, "append");
  assert.ok(detail.json.data.pending_commands[0].created_at);

  const acceptOk = await req("POST", `/business-query/tickets/${ticketId}/acceptance`, {
    client_request_id: `acc-ok-${randomUUID().slice(0, 8)}`,
    verdict: "ok",
  }, { cookie: users.sales.cookie });
  assert.equal(acceptOk.status, 409);
  assert.equal(acceptOk.json.error.code, "FEEDBACK_PENDING");

  const acceptNotOk = await req("POST", `/business-query/tickets/${ticketId}/acceptance`, {
    client_request_id: `acc-no-${randomUUID().slice(0, 8)}`,
    verdict: "not_ok",
    body: "还是有问题",
  }, { cookie: users.sales.cookie });
  assert.equal(acceptNotOk.status, 409);
  assert.equal(acceptNotOk.json.error.code, "FEEDBACK_PENDING");

  const p1 = await req("POST", `/business-query/tickets/${ticketId}/actions`, {
    client_request_id: `prv-1-${randomUUID().slice(0, 8)}`,
    action: "revert_preview",
  }, { cookie: users.sales.cookie });
  assert.equal(p1.status, 200);

  const p2 = await req("POST", `/business-query/tickets/${ticketId}/actions`, {
    client_request_id: `prv-2-${randomUUID().slice(0, 8)}`,
    action: "revert_preview",
  }, { cookie: users.sales.cookie });
  assert.equal(p2.status, 409);
  assert.equal(p2.json.error.code, "ACTION_PENDING");

  const { ticketId: failedId } = await createAndAcceptTicket(users.sales.cookie, "T-4002", "tk_4002", {
    snapshot: { state: "failed", turns_count: 1 },
  });
  const r1 = await req("POST", `/business-query/tickets/${failedId}/actions`, {
    client_request_id: `rty-1-${randomUUID().slice(0, 8)}`,
    action: "retry",
  }, { cookie: users.sales.cookie });
  assert.equal(r1.status, 200);

  const r2 = await req("POST", `/business-query/tickets/${failedId}/actions`, {
    client_request_id: `rty-2-${randomUUID().slice(0, 8)}`,
    action: "retry",
  }, { cookie: users.sales.cookie });
  assert.equal(r2.status, 409);
  assert.equal(r2.json.error.code, "ACTION_PENDING");

  await workerReq("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: "tk_4002",
      web_ticket_id: failedId,
      ticket_no: "T-4002",
      seq: 2,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: { state: "done", turns_count: 1, deploy: { ok: true } },
    }],
  });
  const detailFailed = await req("GET", `/business-query/tickets/${failedId}`, undefined, { cookie: users.sales.cookie });
  assert.equal(detailFailed.json.data.actions.includes("accept"), false);
  const accRetryPending = await req("POST", `/business-query/tickets/${failedId}/acceptance`, {
    client_request_id: `acc-rty-${randomUUID().slice(0, 8)}`,
    verdict: "ok",
  }, { cookie: users.sales.cookie });
  assert.equal(accRetryPending.status, 409);
  assert.equal(accRetryPending.json.error.code, "FEEDBACK_PENDING");
});

test("项6: 同键并发 10 次返回相同结果；同工单内幂等键跨接口复用一律 409 IDEMPOTENCY_CONFLICT", async () => {
  const createKey = `idem-create-${randomUUID().slice(0, 8)}`;
  const { ticketId } = await createAndAcceptTicket(users.sales.cookie, "T-5001", "tk_5001", {
    client_request_id: createKey,
    snapshot: { state: "done", turns_count: 1, deploy: { ok: true } },
  });

  const reuseCreateInMsg = await req("POST", `/business-query/tickets/${ticketId}/messages`, {
    client_request_id: createKey,
    body: "复用创建键发消息",
  }, { cookie: users.sales.cookie });
  assert.equal(reuseCreateInMsg.status, 409);
  assert.equal(reuseCreateInMsg.json.error.code, "IDEMPOTENCY_CONFLICT");

  const reuseCreateInAct = await req("POST", `/business-query/tickets/${ticketId}/actions`, {
    client_request_id: createKey,
    action: "revert_preview",
  }, { cookie: users.sales.cookie });
  assert.equal(reuseCreateInAct.status, 409);
  assert.equal(reuseCreateInAct.json.error.code, "IDEMPOTENCY_CONFLICT");

  const reuseCreateInAcc = await req("POST", `/business-query/tickets/${ticketId}/acceptance`, {
    client_request_id: createKey,
    verdict: "ok",
  }, { cookie: users.sales.cookie });
  assert.equal(reuseCreateInAcc.status, 409);
  assert.equal(reuseCreateInAcc.json.error.code, "IDEMPOTENCY_CONFLICT");

  const msgKey = `idem-msg-${randomUUID().slice(0, 8)}`;
  const msgBatch = await Promise.all(
    Array.from({ length: 10 }, () =>
      req("POST", `/business-query/tickets/${ticketId}/messages`, {
        client_request_id: msgKey,
        body: "并发补充说明",
      }, { cookie: users.sales.cookie }),
    ),
  );
  for (const r of msgBatch) assert.equal(r.status, 201);
  assert.equal(new Set(msgBatch.map((r) => r.json.data.command_id)).size, 1);

  const reuseMsgInAct = await req("POST", `/business-query/tickets/${ticketId}/actions`, {
    client_request_id: msgKey,
    action: "revert_preview",
  }, { cookie: users.sales.cookie });
  assert.equal(reuseMsgInAct.status, 409);
  assert.equal(reuseMsgInAct.json.error.code, "IDEMPOTENCY_CONFLICT");

  const reuseMsgInAcc = await req("POST", `/business-query/tickets/${ticketId}/acceptance`, {
    client_request_id: msgKey,
    verdict: "ok",
  }, { cookie: users.sales.cookie });
  assert.equal(reuseMsgInAcc.status, 409);
  assert.equal(reuseMsgInAcc.json.error.code, "IDEMPOTENCY_CONFLICT");

  const actKey = `idem-act-${randomUUID().slice(0, 8)}`;
  const actBatch = await Promise.all(
    Array.from({ length: 10 }, () =>
      req("POST", `/business-query/tickets/${ticketId}/actions`, {
        client_request_id: actKey,
        action: "revert_preview",
      }, { cookie: users.sales.cookie }),
    ),
  );
  for (const r of actBatch) assert.equal(r.status, 200);
  assert.equal(new Set(actBatch.map((r) => r.json.data.command_id)).size, 1);

  const reuseActInMsg = await req("POST", `/business-query/tickets/${ticketId}/messages`, {
    client_request_id: actKey,
    body: "复用操作键发消息",
  }, { cookie: users.sales.cookie });
  assert.equal(reuseActInMsg.status, 409);
  assert.equal(reuseActInMsg.json.error.code, "IDEMPOTENCY_CONFLICT");

  const reuseActInAcc = await req("POST", `/business-query/tickets/${ticketId}/acceptance`, {
    client_request_id: actKey,
    verdict: "not_ok",
    body: "复用操作键验收",
  }, { cookie: users.sales.cookie });
  assert.equal(reuseActInAcc.status, 409);
  assert.equal(reuseActInAcc.json.error.code, "IDEMPOTENCY_CONFLICT");

  const { ticketId: accTicketId } = await createAndAcceptTicket(users.sales.cookie, "T-5002", "tk_5002", {
    snapshot: { state: "done", turns_count: 1, deploy: { ok: true } },
  });
  const accKey = `idem-acc-${randomUUID().slice(0, 8)}`;
  const accBatch = await Promise.all(
    Array.from({ length: 10 }, () =>
      req("POST", `/business-query/tickets/${accTicketId}/acceptance`, {
        client_request_id: accKey,
        verdict: "ok",
      }, { cookie: users.sales.cookie }),
    ),
  );
  for (const r of accBatch) assert.equal(r.status, 200);
  assert.equal(new Set(accBatch.map((r) => r.json.data.display_status)).size, 1);

  const reuseAccInMsg = await req("POST", `/business-query/tickets/${accTicketId}/messages`, {
    client_request_id: accKey,
    body: "复用验收键发消息",
  }, { cookie: users.sales.cookie });
  assert.equal(reuseAccInMsg.status, 409);
  assert.equal(reuseAccInMsg.json.error.code, "IDEMPOTENCY_CONFLICT");

  const reuseAccInAct = await req("POST", `/business-query/tickets/${accTicketId}/actions`, {
    client_request_id: accKey,
    action: "revert_preview",
  }, { cookie: users.sales.cookie });
  assert.equal(reuseAccInAct.status, 409);
  assert.equal(reuseAccInAct.json.error.code, "IDEMPOTENCY_CONFLICT");

  const { ticketId: accNotOkId } = await createAndAcceptTicket(users.sales.cookie, "T-5003", "tk_5003", {
    snapshot: { state: "done", turns_count: 1, deploy: { ok: true } },
  });
  const notOkKey = `idem-no-${randomUUID().slice(0, 8)}`;
  const notOkBatch = await Promise.all(
    Array.from({ length: 10 }, () =>
      req("POST", `/business-query/tickets/${accNotOkId}/acceptance`, {
        client_request_id: notOkKey,
        verdict: "not_ok",
        body: "没修好",
      }, { cookie: users.sales.cookie }),
    ),
  );
  for (const r of notOkBatch) assert.equal(r.status, 200);
  assert.equal(new Set(notOkBatch.map((r) => r.json.data.command_id)).size, 1);

  const reuseNotOkInMsg = await req("POST", `/business-query/tickets/${accNotOkId}/messages`, {
    client_request_id: notOkKey,
    body: "没修好",
  }, { cookie: users.sales.cookie });
  assert.equal(reuseNotOkInMsg.status, 409);
  assert.equal(reuseNotOkInMsg.json.error.code, "IDEMPOTENCY_CONFLICT");
});

test("项7: 非法游标和含空字符的 q 返回 400；q 中 %、_、\\ 按字面匹配", async () => {
  const badCursors = [
    "not-valid-base64!!!",
    Buffer.from(JSON.stringify({ updated_at: "2026-12-30T12:00:00.000Z", id: "not-a-uuid" })).toString("base64url"),
    Buffer.from(JSON.stringify({ updated_at: "not-a-date", id: randomUUID() })).toString("base64url"),
  ];
  for (const cursor of badCursors) {
    const res = await req("GET", `/business-query/tickets?cursor=${encodeURIComponent(cursor)}`, undefined, { cookie: users.sales.cookie });
    assert.equal(res.status, 400);
  }

  const nulQ = await req("GET", `/business-query/tickets?q=${encodeURIComponent("abc\0def")}`, undefined, { cookie: users.sales.cookie });
  assert.equal(nulQ.status, 400);

  await createAndAcceptTicket(users.sales.cookie, "T-6001", "tk_6001", { title: "完成率 100% 报表" });
  await createAndAcceptTicket(users.sales.cookie, "T-6002", "tk_6002", { title: "字段 foo_bar 修复" });
  await createAndAcceptTicket(users.sales.cookie, "T-6003", "tk_6003", { title: "路径 C:\\data 错误" });
  await createAndAcceptTicket(users.sales.cookie, "T-6004", "tk_6004", { title: "普通工单 fooXbar" });

  const pct = await req("GET", `/business-query/tickets?q=${encodeURIComponent("100%")}`, undefined, { cookie: users.sales.cookie });
  assert.deepEqual(pct.json.data.items.map((x) => x.ticket_no), ["T-6001"]);

  const underscore = await req("GET", `/business-query/tickets?q=${encodeURIComponent("foo_bar")}`, undefined, { cookie: users.sales.cookie });
  assert.deepEqual(underscore.json.data.items.map((x) => x.ticket_no), ["T-6002"]);

  const slash = await req("GET", `/business-query/tickets?q=${encodeURIComponent("C:\\data")}`, undefined, { cookie: users.sales.cookie });
  assert.deepEqual(slash.json.data.items.map((x) => x.ticket_no), ["T-6003"]);
});

test("项8: events 返回 behind，覆盖正常重发、seq 小于 last_seq、同 seq 内容不同、同工单只列一次", async () => {
  const { ticketId } = await createAndAcceptTicket(users.sales.cookie, "T-7001", "tk_7001", {
    seq: 5,
    snapshot: { state: "building", turns_count: 1 },
  });

  const resend = await workerReq("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: "tk_7001",
      web_ticket_id: ticketId,
      ticket_no: "T-7001",
      seq: 5,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: { state: "building", turns_count: 1 },
    }],
  });
  assert.equal(resend.status, 200);
  assert.equal(resend.json.data.duplicates, 1);
  assert.deepEqual(resend.json.data.behind, []);

  const behindRes = await workerReq("POST", "/internal/ticket-worker/events", {
    events: [
      {
        bot_ticket_id: "tk_7001",
        web_ticket_id: ticketId,
        ticket_no: "T-7001",
        seq: 3,
        type: "progress",
        at: currentNow.toISOString(),
        data: { phase: "plan", files_changed: 0 },
      },
      {
        bot_ticket_id: "tk_7001",
        web_ticket_id: ticketId,
        ticket_no: "T-7001",
        seq: 4,
        type: "progress",
        at: currentNow.toISOString(),
        data: { phase: "edit", files_changed: 1 },
      },
    ],
  });
  assert.equal(behindRes.status, 200);
  assert.deepEqual(behindRes.json.data.behind, [{ bot_ticket_id: "tk_7001", last_seq: 5 }]);

  const conflictRes = await workerReq("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: "tk_7001",
      web_ticket_id: ticketId,
      ticket_no: "T-7001",
      seq: 5,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: { state: "done", turns_count: 1 },
    }],
  });
  assert.equal(conflictRes.status, 200);
  assert.equal(conflictRes.json.data.duplicates, 1);
  assert.deepEqual(conflictRes.json.data.behind, [{ bot_ticket_id: "tk_7001", last_seq: 5 }]);
});

test("项9: 内容完全相同的快照（忽略 updated_at）以更大 seq 到达时，只推进 last_seq 不刷新 agent_tickets.updated_at", async () => {
  const t1 = new Date("2026-12-30T10:00:00.000Z");
  const { ticketId } = await createAndAcceptTicket(users.sales.cookie, "T-8001", "tk_8001", {
    seq: 1,
    at: t1,
    snapshot: { state: "building", turns_count: 1, updated_at: "2026-12-30T10:00:00.000Z" },
  });
  await prisma.agentTicket.update({ where: { id: ticketId }, data: { updatedAt: t1 } });

  currentNow = new Date("2026-12-30T14:00:00.000Z");
  const sameSnap = await workerReq("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: "tk_8001",
      web_ticket_id: ticketId,
      ticket_no: "T-8001",
      seq: 2,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: { state: "building", turns_count: 1, updated_at: "2026-12-30T14:00:00.000Z" },
    }],
  });
  assert.equal(sameSnap.status, 200);

  const afterSame = await prisma.agentTicket.findUnique({ where: { id: ticketId }, select: { lastSeq: true, updatedAt: true } });
  assert.equal(afterSame.lastSeq, 2);
  assert.equal(afterSame.updatedAt.toISOString(), t1.toISOString());

  const diffSnap = await workerReq("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: "tk_8001",
      web_ticket_id: ticketId,
      ticket_no: "T-8001",
      seq: 3,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: { state: "done", turns_count: 1, updated_at: "2026-12-30T14:00:00.000Z" },
    }],
  });
  assert.equal(diffSnap.status, 200);

  const afterDiff = await prisma.agentTicket.findUnique({ where: { id: ticketId }, select: { lastSeq: true, updatedAt: true } });
  assert.equal(afterDiff.lastSeq, 3);
  assert.ok(afterDiff.updatedAt.getTime() > t1.getTime());
});
