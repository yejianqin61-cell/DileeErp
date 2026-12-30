require("reflect-metadata");
const assert = require("node:assert/strict");
const { test, before, after, beforeEach } = require("node:test");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { EventEmitter } = require("node:events");
const cookieParser = require("cookie-parser");
const { Test } = require("@nestjs/testing");
const { Logger, ValidationPipe } = require("@nestjs/common");
const { PrismaClient } = require("@prisma/client");
const { requireTestDatabaseUrl } = require("../../../../tests/helpers/test-context.cjs");

const TEST_DATABASE_URL = requireTestDatabaseUrl();
process.env.DATABASE_URL = TEST_DATABASE_URL;
const WORKER_KEY = "t9-rework-adv-worker-key-0123456789abcdef";
process.env.TICKET_WORKER_KEY = WORKER_KEY;
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t9-adv-att-"));
process.env.ATTACHMENT_STORAGE_PATH = attachmentDir;

const { AppModule } = require("../../dist/app.module.js");
const { TICKET_CLOCK } = require("../../dist/modules/agent-tickets/ticket-projection.service.js");
const { TicketEventsService } = require("../../dist/modules/agent-tickets/ticket-events.service.js");
const { TicketAutoCompleteService } = require("../../dist/modules/agent-tickets/ticket-auto-complete.service.js");
const { PrismaService } = require("../../dist/platform/database/prisma.service.js");
const { ResponseEnvelopeInterceptor } = require("../../dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../dist/platform/http/validation-exception.factory.js");
const { installBigIntJson } = require("../../dist/platform/http/bigint-json.js");
installBigIntJson();

const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });

let app;
let baseUrl;
let eventsService;
let autoCompleteService;
let prismaService;
let currentNow = new Date("2026-12-30T12:00:00.000Z");
let users = {};
let roleIds = {};
const createdUserIds = [];
const createdRoleIds = [];
const createdAttachmentIds = [];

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
      name: `t9adv_${key}`,
      createdBy: "00000000-0000-0000-0000-000000000000",
      updatedBy: "00000000-0000-0000-0000-000000000000",
    },
  });
  createdRoleIds.push(created.id);
  roleIds[key] = created.id;
  return created.id;
}

async function createUserWithRoles(label, displayName, roleKeys, extra = {}) {
  const id = randomUUID();
  const username = `t9adv_${label}_${id.slice(0, 8)}`;
  await prisma.user.create({
    data: {
      id,
      username,
      displayName,
      passwordHash: "not-a-real-hash",
      isActive: extra.isActive ?? true,
      deletedAt: extra.deletedAt ?? null,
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
      userId: id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      createdBy: id,
      updatedBy: id,
    },
  });
  return { id, username, displayName, roleKeys, token, cookie: `dilee_session=${token}` };
}

async function cleanTicketTables() {
  await prisma.attachmentLink.deleteMany({
    where: { entityType: { in: ["agent_ticket", "agent_ticket_message"] } },
  });
  await prisma.agentNotification.deleteMany({});
  await prisma.agentTicketEvent.deleteMany({});
  await prisma.agentTicketCommand.deleteMany({});
  await prisma.agentTicketMessage.deleteMany({});
  await prisma.agentTicket.deleteMany({});
  await prisma.agentTicketWorker.deleteMany({});
  if (createdAttachmentIds.length > 0) {
    await prisma.attachment.deleteMany({ where: { id: { in: createdAttachmentIds } } });
    createdAttachmentIds.length = 0;
  }
}

async function createAttachments(userId, count) {
  const items = [];
  for (let i = 0; i < count; i += 1) {
    const id = randomUUID();
    const att = await prisma.attachment.create({
      data: {
        id,
        fileName: `adv_${i}.txt`,
        storageKey: `t9adv/${id}.txt`,
        mimeType: "text/plain",
        fileSize: BigInt(10 + i),
        sha256: createHash("sha256").update(id).digest("hex"),
        createdBy: userId,
        updatedBy: userId,
      },
    });
    createdAttachmentIds.push(id);
    items.push(att);
  }
  return items;
}

async function httpJson(path, { method = "GET", cookie, body, headers = {} } = {}) {
  const reqHeaders = { ...headers };
  if (cookie) reqHeaders.cookie = cookie;
  if (body !== undefined) reqHeaders["content-type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, text, json };
}

function createFakeSseResponse(opts = {}) {
  const ee = new EventEmitter();
  const chunks = [];
  const res = Object.assign(ee, {
    statusCode: 0,
    headers: {},
    writableEnded: false,
    writableLength: opts.writableLength ?? 0,
    status(code) {
      this.statusCode = code;
      return this;
    },
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    flushHeaders() {},
    write(chunk) {
      chunks.push(String(chunk));
      if (opts.onWrite) opts.onWrite(this, chunk, chunks.length);
      return true;
    },
    end() {
      this.writableEnded = true;
      ee.emit("close");
    },
    chunks,
  });
  return res;
}

function parseSseData(chunks) {
  const events = [];
  const joined = chunks.join("");
  for (const block of joined.split("\n\n")) {
    const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
    if (dataLine) {
      events.push(JSON.parse(dataLine.slice(6)));
    }
  }
  return events;
}

before(async () => {
  await cleanTicketTables();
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
  const addr = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;
  eventsService = moduleRef.get(TicketEventsService);
  autoCompleteService = moduleRef.get(TicketAutoCompleteService);
  prismaService = moduleRef.get(PrismaService);

  users.admin = await createUserWithRoles("admin", "管理员甲", ["administrator"]);
  users.sales = await createUserWithRoles("sales", "销售乙", ["sales"]);
  users.boss = await createUserWithRoles("boss", "老板丙", ["laoban"]);
  users.disabled = await createUserWithRoles("disabled", "已停用丁", ["sales"], { isActive: false });
  users.deleted = await createUserWithRoles("deleted", "已删除戊", ["sales"], { deletedAt: new Date("2026-12-01T00:00:00.000Z") });
});

beforeEach(async () => {
  currentNow = new Date("2026-12-30T12:00:00.000Z");
  await cleanTicketTables();
  eventsService.invalidateRoleCache();
});

after(async () => {
  try {
    await cleanTicketTables();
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

test("对抗(a): 自动完成与用户点不通过真正并发交错 50 轮，且命令以 failed/expired/rejected 结束后可继续自动完成", async () => {
  const liveAt = new Date(currentNow.getTime() - 8 * 24 * 60 * 60 * 1000);
  let autoWon = 0;
  let userWon = 0;

  for (let i = 0; i < 50; i += 1) {
    const ticket = await prisma.agentTicket.create({
      data: {
        source: "web",
        requesterId: users.sales.id,
        ticketNo: `T-RACE-${String(i).padStart(4, "0")}`,
        title: `并发竞态_${i}`,
        originalText: "测试并发",
        visibility: "normal",
        execState: "done",
        execSnapshot: { state: "done", deploy: { ok: true } },
        liveAt,
        createdAt: liveAt,
        updatedAt: currentNow,
      },
    });

    const [autoRes, notOkRes] = await Promise.all([
      autoCompleteService.runOnce(),
      httpJson(`/business-query/tickets/${ticket.id}/acceptance`, {
        method: "POST",
        cookie: users.sales.cookie,
        body: {
          client_request_id: `race-not-ok-${i}-${randomUUID().slice(0, 8)}`,
          verdict: "not_ok",
          body: `不通过理由_${i}`,
        },
      }),
    ]);

    const after = await prisma.agentTicket.findUnique({ where: { id: ticket.id } });
    const msgs = await prisma.agentTicketMessage.findMany({ where: { ticketId: ticket.id, kind: "acceptance" } });
    const cmds = await prisma.agentTicketCommand.findMany({ where: { ticketId: ticket.id, type: "append" } });

    if (after.acceptedAt !== null) {
      assert.equal(after.acceptanceKind, "timeout");
      assert.equal(msgs.length, 0, `round ${i}: both timeout and acceptance message`);
      assert.equal(cmds.length, 0, `round ${i}: both timeout and append command`);
      assert.equal(notOkRes.status, 409, `round ${i}: expected 409 when timeout won`);
      assert.equal(autoRes >= 1, true);
      autoWon += 1;
    } else {
      assert.equal(after.acceptanceKind, null);
      assert.equal(msgs.length, 1, `round ${i}: expected 1 acceptance message`);
      assert.equal(cmds.length, 1, `round ${i}: expected 1 append command`);
      assert.equal(notOkRes.status, 200, `round ${i}: expected 200 when user won`);
      userWon += 1;
    }
  }
  assert.equal(autoWon + userWon, 50);

  for (const terminalState of ["failed", "expired", "rejected"]) {
    const t = await prisma.agentTicket.create({
      data: {
        source: "web",
        requesterId: users.sales.id,
        ticketNo: `T-TERM-${terminalState}`,
        title: `终态_${terminalState}`,
        originalText: "终态命令后可自动完成",
        visibility: "normal",
        execState: "done",
        execSnapshot: { state: "done", deploy: { ok: true } },
        liveAt,
        createdAt: liveAt,
        updatedAt: currentNow,
      },
    });
    await prisma.agentTicketCommand.create({
      data: {
        ticketId: t.id,
        type: terminalState === "expired" ? "retry" : "append",
        state: terminalState,
        actorId: users.sales.id,
        clientRequestId: `cmd-${terminalState}-${randomUUID().slice(0, 8)}`,
        payload: {},
        createdAt: liveAt,
        updatedAt: liveAt,
      },
    });
    await autoCompleteService.runOnce();
    const after = await prisma.agentTicket.findUnique({ where: { id: t.id } });
    assert.equal(after.acceptanceKind, "timeout", `terminal state ${terminalState} should allow auto-complete`);
  }
});

test("对抗(b): 250 张 updated_at 完全相同的工单分页不漏推不死循环，分页中途变化可在下次 flush 补推", async () => {
  const sameTime = new Date(currentNow.getTime() - 2000);
  const createdIds = [];
  await prisma.agentTicket.createMany({
    data: Array.from({ length: 250 }, (_, i) => {
      const id = randomUUID();
      createdIds.push(id);
      return {
        id,
        source: "web",
        requesterId: users.sales.id,
        ticketNo: `T-SAME-${String(i).padStart(4, "0")}`,
        title: `同时间_${i}`,
        originalText: "同时间戳分页测试",
        visibility: "normal",
        execState: "queued",
        createdAt: sameTime,
        updatedAt: sameTime,
      };
    }),
  });
  createdIds.sort();

  const origFindMany = prismaService.agentTicket.findMany.bind(prismaService.agentTicket);
  let callCount = 0;
  let mutatedId = null;
  prismaService.agentTicket.findMany = async (args) => {
    callCount += 1;
    const rows = await origFindMany(args);
    if (callCount === 1 && rows.length === 200) {
      mutatedId = rows[0].id;
      await prisma.agentTicket.update({
        where: { id: mutatedId },
        data: { execState: "building", updatedAt: new Date(sameTime.getTime() + 1000) },
      });
    }
    return rows;
  };

  const res = createFakeSseResponse();
  let subPromise;
  try {
    subPromise = eventsService.subscribe(res, users.sales.id);
    await new Promise((r) => setTimeout(r, 400));
    eventsService.emitChanged();
    await new Promise((r) => setTimeout(r, 300));
  } finally {
    prismaService.agentTicket.findMany = origFindMany;
    res.end();
    if (subPromise) await subPromise;
  }

  const received = parseSseData(res.chunks);
  const receivedIds = new Set(received.map((e) => e.ticket_id));
  assert.equal(receivedIds.size, 250, `expected 250 unique tickets, got ${receivedIds.size}`);
  assert.ok(mutatedId, "mid-page mutation should have run");
  const mutatedEvents = received.filter((e) => e.ticket_id === mutatedId);
  assert.equal(
    mutatedEvents.some((e) => e.display_status === "building"),
    true,
    "ticket updated mid-page must be pushed with latest status",
  );
  const stats = eventsService.getStats();
  assert.equal(stats.activeConnections, 0);
  assert.equal(stats.changeListeners, 0);
  assert.equal(stats.activeTimers, 0);
});

test("对抗(c): 数据库短暂失败后恢复补齐、连续失败 5 次关闭清零，错误日志不含正文或连接串", async () => {
  const secretBody = "TOP_SECRET_TICKET_BODY_9999";
  const secretUrl = "postgresql://secret_user:secret_pass@db.internal:5432/prod";
  const logged = [];
  const origError = Logger.prototype.error;
  Logger.prototype.error = function (msg, ...rest) {
    logged.push(String(msg));
    return origError.call(this, msg, ...rest);
  };

  const origFindMany = prismaService.agentTicket.findMany.bind(prismaService.agentTicket);
  let failRemaining = 2;
  let totalCalls = 0;
  let failForever = false;
  prismaService.agentTicket.findMany = async (args) => {
    totalCalls += 1;
    if (failForever || failRemaining > 0) {
      if (failRemaining > 0) failRemaining -= 1;
      throw new Error(`db failed ${secretUrl} ${secretBody}`);
    }
    return origFindMany(args);
  };

  const t = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      ticketNo: "T-RECOVER-1",
      title: "恢复测试",
      originalText: secretBody,
      visibility: "normal",
      execState: "queued",
      createdAt: currentNow,
      updatedAt: currentNow,
    },
  });

  const res = createFakeSseResponse();
  let subPromise;
  try {
    subPromise = eventsService.subscribe(res, users.sales.id);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(res.writableEnded, false);
    eventsService.emitChanged();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(res.writableEnded, false);

    eventsService.emitChanged();
    await new Promise((r) => setTimeout(r, 120));
    const received = parseSseData(res.chunks);
    assert.equal(received.some((e) => e.ticket_id === t.id), true, "missed event must be caught up after transient failure");

    failForever = true;
    for (let i = 0; i < 4; i += 1) {
      eventsService.emitChanged();
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(res.writableEnded, false, "counter must reset after recovery so 4 failures do not close");

    eventsService.emitChanged();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(res.writableEnded, true, "5th consecutive failure must close connection");
  } finally {
    prismaService.agentTicket.findMany = origFindMany;
    Logger.prototype.error = origError;
    res.end();
    if (subPromise) await subPromise;
  }

  assert.ok(totalCalls >= 8);
  assert.ok(logged.length >= 7);
  for (const line of logged) {
    assert.equal(line.includes(secretBody), false, "error log leaked ticket body");
    assert.equal(line.includes("secret_pass"), false, "error log leaked connection string password");
    assert.equal(line.includes("postgresql://"), false, "error log leaked connection string");
  }
  const stats = eventsService.getStats();
  assert.equal(stats.activeConnections, 0);
  assert.equal(stats.changeListeners, 0);
  assert.equal(stats.activeTimers, 0);
  assert.equal(res.listenerCount("close"), 0);
});

test("对抗(d): 慢客户端被关闭后释放监听、定时器与连接引用", async () => {
  await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      ticketNo: "T-SLOW-1",
      title: "慢客户端",
      originalText: "慢客户端内存清理",
      visibility: "normal",
      execState: "building",
      createdAt: currentNow,
      updatedAt: currentNow,
    },
  });

  const res = createFakeSseResponse({
    writableLength: 0,
    onWrite(target) {
      target.writableLength = 300 * 1024;
    },
  });
  await eventsService.subscribe(res, users.sales.id);
  assert.equal(res.writableEnded, true);
  assert.equal(res.listenerCount("close"), 0);
  const stats = eventsService.getStats();
  assert.equal(stats.activeConnections, 0);
  assert.equal(stats.changeListeners, 0);
  assert.equal(stats.activeTimers, 0);
});

test("对抗(e): 姓名覆盖停用/软删用户、提单人为空、受限财务工单，且列表批量查询不随条数增长", async () => {
  await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.disabled.id,
      acceptedBy: users.deleted.id,
      ticketNo: "T-NAME-1",
      title: "停用与软删姓名",
      originalText: "测试",
      visibility: "normal",
      execState: "done",
      acceptedAt: currentNow,
      acceptanceKind: "user",
      createdAt: currentNow,
      updatedAt: new Date(currentNow.getTime() - 100),
    },
  });
  await prisma.agentTicket.create({
    data: {
      source: "feishu",
      requesterId: null,
      ticketNo: "T-NAME-2",
      title: "飞书无提单人",
      originalText: "测试",
      visibility: "normal",
      execState: "queued",
      createdAt: currentNow,
      updatedAt: new Date(currentNow.getTime() - 200),
    },
  });
  await prisma.agentTicket.create({
    data: {
      source: "import",
      requesterId: null,
      ticketNo: "T-NAME-3",
      title: "导入无提单人",
      originalText: "测试",
      visibility: "normal",
      execState: "done",
      acceptedAt: currentNow,
      acceptanceKind: "import",
      createdAt: currentNow,
      updatedAt: new Date(currentNow.getTime() - 300),
    },
  });
  const finTicket = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      acceptedBy: users.boss.id,
      ticketNo: "T-NAME-4",
      title: "财务机密标题",
      originalText: "FIN_SECRET_MARKER_888",
      visibility: "finance",
      execState: "done",
      acceptedAt: currentNow,
      acceptanceKind: "delegate",
      createdAt: currentNow,
      updatedAt: new Date(currentNow.getTime() - 400),
    },
  });

  const origUserFindMany = prismaService.user.findMany.bind(prismaService.user);
  let userQueryCount = 0;
  prismaService.user.findMany = async (args) => {
    userQueryCount += 1;
    return origUserFindMany(args);
  };

  let listRes;
  try {
    listRes = await httpJson("/business-query/tickets?scope=all&limit=20", {
      cookie: users.admin.cookie,
    });
  } finally {
    prismaService.user.findMany = origUserFindMany;
  }

  assert.equal(listRes.status, 200);
  assert.equal(userQueryCount, 1, `expected 1 batched user query, got ${userQueryCount}`);
  const items = listRes.json.data.items;
  const byNo = new Map(items.map((item) => [item.ticket_no, item]));

  assert.equal(byNo.get("T-NAME-1").requester_name, "已停用丁");
  assert.equal(byNo.get("T-NAME-1").accepted_by_name, "已删除戊");
  assert.equal(byNo.get("T-NAME-2").requester_name, null);
  assert.equal(byNo.get("T-NAME-2").accepted_by_name, null);
  assert.equal(byNo.get("T-NAME-3").requester_name, null);

  const finItem = byNo.get("T-NAME-4");
  assert.equal(finItem.redacted, true);
  assert.equal(finItem.title, "财务工单");
  assert.equal(finItem.requester_name, "销售乙");
  assert.equal(finItem.accepted_by_name, "老板丙");
  assert.equal(listRes.text.includes("FIN_SECRET_MARKER_888"), false);

  const finDetail = await httpJson(`/business-query/tickets/${finTicket.id}`, {
    cookie: users.admin.cookie,
  });
  assert.equal(finDetail.status, 200);
  assert.equal(finDetail.json.data.redacted, true);
  assert.equal(finDetail.json.data.requester_name, "销售乙");
  assert.equal(finDetail.json.data.accepted_by_name, "老板丙");
  assert.equal(finDetail.text.includes("FIN_SECRET_MARKER_888"), false);
});

test("对抗(f): 附件重复 id 允许并保留首次顺序，幂等重试换顺序或带重复 id 仍算同一请求", async () => {
  const [attA, attB] = await createAttachments(users.sales.id, 2);

  const createKey = `dup-order-create-${randomUUID().slice(0, 8)}`;
  const create1 = await httpJson("/business-query/tickets", {
    method: "POST",
    cookie: users.sales.cookie,
    body: {
      client_request_id: createKey,
      text: "附件重复与顺序测试",
      attachment_ids: [attB.id, attA.id, attB.id],
    },
  });
  assert.equal(create1.status, 201);
  const ticketId = create1.json.data.id;

  const create2 = await httpJson("/business-query/tickets", {
    method: "POST",
    cookie: users.sales.cookie,
    body: {
      client_request_id: createKey,
      text: "附件重复与顺序测试",
      attachment_ids: [attA.id, attB.id, attA.id],
    },
  });
  assert.equal(create2.status, 201);
  assert.equal(create2.json.data.id, ticketId);

  const detail1 = await httpJson(`/business-query/tickets/${ticketId}`, {
    cookie: users.sales.cookie,
  });
  assert.deepEqual(
    detail1.json.data.attachments.map((a) => a.id),
    [attB.id, attA.id],
  );

  const msgKey = `dup-order-msg-${randomUUID().slice(0, 8)}`;
  const msg1 = await httpJson(`/business-query/tickets/${ticketId}/messages`, {
    method: "POST",
    cookie: users.sales.cookie,
    body: {
      client_request_id: msgKey,
      body: "补充说明附件顺序",
      attachment_ids: [attB.id, attA.id, attB.id],
    },
  });
  assert.equal(msg1.status, 201);

  const msg2 = await httpJson(`/business-query/tickets/${ticketId}/messages`, {
    method: "POST",
    cookie: users.sales.cookie,
    body: {
      client_request_id: msgKey,
      body: "补充说明附件顺序",
      attachment_ids: [attA.id, attB.id],
    },
  });
  assert.equal(msg2.status, 201);
  assert.equal(msg2.json.data.message_id, msg1.json.data.message_id);

  const detail2 = await httpJson(`/business-query/tickets/${ticketId}`, {
    cookie: users.sales.cookie,
  });
  assert.equal(detail2.json.data.messages.length, 1);
  assert.deepEqual(
    detail2.json.data.messages[0].attachments.map((a) => a.id),
    [attB.id, attA.id],
  );
});
