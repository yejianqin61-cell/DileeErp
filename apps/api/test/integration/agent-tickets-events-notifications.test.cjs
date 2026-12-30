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
const { ValidationPipe } = require("@nestjs/common");
const { PrismaClient } = require("@prisma/client");
const { requireTestDatabaseUrl } = require("../../../../tests/helpers/test-context.cjs");

const TEST_DATABASE_URL = requireTestDatabaseUrl();
process.env.DATABASE_URL = TEST_DATABASE_URL;
const WORKER_KEY = "t9-events-worker-key-0123456789abcdef-012345";
process.env.TICKET_WORKER_KEY = WORKER_KEY;
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t9-att-"));
process.env.ATTACHMENT_STORAGE_PATH = attachmentDir;

const { AppModule } = require("../../dist/app.module.js");
const { TICKET_CLOCK } = require("../../dist/modules/agent-tickets/ticket-projection.service.js");
const { TicketEventsService } = require("../../dist/modules/agent-tickets/ticket-events.service.js");
const { TicketAutoCompleteService } = require("../../dist/modules/agent-tickets/ticket-auto-complete.service.js");
const { TicketsService } = require("../../dist/modules/agent-tickets/tickets.service.js");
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
let ticketsService;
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
      name: `t9_${key}`,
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
  const username = `t9_${label}_${id.slice(0, 8)}`;
  await prisma.user.create({
    data: {
      id,
      username,
      displayName: `T9 ${label}`,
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
      userId: id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      createdBy: id,
      updatedBy: id,
    },
  });
  return { id, username, roleKeys, token, cookie: `dilee_session=${token}` };
}

async function cleanTicketTables() {
  await prisma.agentNotification.deleteMany({});
  await prisma.agentTicketEvent.deleteMany({});
  await prisma.agentTicketCommand.deleteMany({});
  await prisma.agentTicketMessage.deleteMany({});
  await prisma.agentTicket.deleteMany({});
  await prisma.agentTicketWorker.deleteMany({});
}

async function postWorkerEvents(events) {
  const res = await fetch(`${baseUrl}/api/v1/internal/ticket-worker/events`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-worker-key": WORKER_KEY,
    },
    body: JSON.stringify({ events }),
  });
  const json = await res.json();
  return { status: res.status, json };
}

async function apiRequest(method, path, user, body) {
  const headers = { cookie: user.cookie };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  return { status: res.status, json };
}

function parseSseChunk(raw) {
  const events = [];
  const blocks = raw.split("\n\n");
  for (const block of blocks) {
    if (!block.trim() || block.startsWith(":")) continue;
    let id = null;
    const dataLines = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("id:")) id = line.slice(3).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      events.push({ id, data: JSON.parse(dataLines.join("\n")) });
    }
  }
  return events;
}

async function openSse(user, lastEventId) {
  const controller = new AbortController();
  const headers = { cookie: user.cookie };
  if (lastEventId) headers["last-event-id"] = lastEventId;
  const res = await fetch(`${baseUrl}/api/v1/business-query/tickets/events`, {
    method: "GET",
    headers,
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const received = [];

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lastSep = buffer.lastIndexOf("\n\n");
        if (lastSep !== -1) {
          const complete = buffer.slice(0, lastSep + 2);
          buffer = buffer.slice(lastSep + 2);
          received.push(...parseSseChunk(complete));
        }
      }
    } catch {
    }
  })();

  async function waitForCount(count, timeoutMs = 2500) {
    const start = Date.now();
    while (received.length < count && Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, 25));
    }
    return received;
  }

  async function waitForPredicate(pred, timeoutMs = 2500) {
    const start = Date.now();
    while (!pred(received) && Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, 25));
    }
    return received;
  }

  async function close() {
    controller.abort();
    await pump;
  }

  return { res, received, waitForCount, waitForPredicate, close };
}

function makeSnapshot(state, overrides = {}) {
  return {
    state,
    turns_count: 1,
    original_text: "敏感正文SECRET_TEXT",
    created_at: currentNow.toISOString(),
    updated_at: currentNow.toISOString(),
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

function ticketNo(n) {
  return `T-${String(n).padStart(4, "0")}`;
}

before(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(TICKET_CLOCK)
    .useValue(() => new Date(currentNow.getTime()))
    .compile();

  app = moduleRef.createNestApplication();
  app.use(cookieParser());
  app.setGlobalPrefix("api/v1");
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
  await app.init();
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  eventsService = app.get(TicketEventsService);
  autoCompleteService = app.get(TicketAutoCompleteService);
  ticketsService = app.get(TicketsService);

  users.sales = await createUserWithRoles("sales", ["sales"]);
  users.sales2 = await createUserWithRoles("sales2", ["sales"]);
  users.admin = await createUserWithRoles("admin", ["administrator"]);
  users.caiwu = await createUserWithRoles("caiwu", ["caiwu"]);
});

beforeEach(async () => {
  currentNow = new Date("2026-12-30T12:00:00.000Z");
  await cleanTicketTables();
});

after(async () => {
  await cleanTicketTables();
  if (app) await app.close();
  if (createdUserIds.length > 0) {
    await prisma.session.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.userRole.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  if (createdRoleIds.length > 0) {
    await prisma.role.deleteMany({ where: { id: { in: createdRoleIds } } });
  }
  await prisma.$disconnect();
  rmSync(attachmentDir, { recursive: true, force: true });
});

test("用例1: 订阅后机器人上报状态，2 秒内收到一条，不含正文", async () => {
  const created = await apiRequest("POST", "/api/v1/business-query/tickets", users.sales, {
    client_request_id: "t9-case1-create-01",
    text: "需要修改订单页面SECRET_BODY",
    title: "订单页面标题SECRET_TITLE",
    module: "sales",
  });
  assert.equal(created.status, 201);
  const ticketId = created.json.data.id;

  const stream = await openSse(users.sales);
  try {
    const start = Date.now();
    const ev = await postWorkerEvents([
      {
        bot_ticket_id: "tk_t9_1",
        web_ticket_id: ticketId,
        ticket_no: ticketNo(1),
        seq: 1,
        type: "snapshot",
        at: currentNow.toISOString(),
        data: makeSnapshot("building"),
      },
    ]);
    assert.equal(ev.status, 200);

    const items = await stream.waitForPredicate(
      (list) => list.some((e) => e.data.ticket_id === ticketId && e.data.display_status === "building"),
      2000,
    );
    assert.ok(Date.now() - start < 2000, "应在 2 秒内收到事件");
    const target = items.find((e) => e.data.ticket_id === ticketId && e.data.display_status === "building");
    assert.ok(target, "应收到 building 状态事件");
    const payload = target.data;
    assert.equal(payload.ticket_id, ticketId);
    assert.equal(payload.ticket_no, ticketNo(1));
    assert.equal(payload.display_status, "building");
    assert.ok(typeof payload.updated_at === "string");
    assert.deepEqual(
      Object.keys(payload).sort(),
      ["display_status", "ticket_id", "ticket_no", "updated_at"],
    );
    const serialized = JSON.stringify(items);
    assert.equal(serialized.includes("SECRET_BODY"), false);
    assert.equal(serialized.includes("SECRET_TITLE"), false);
    assert.equal(serialized.includes("SECRET_TEXT"), false);
  } finally {
    await stream.close();
  }
});

test("用例2: 断开期间 3 张工单变化（其中一张由网页补充引起），带编号重连无遗漏", async () => {
  const c1 = await apiRequest("POST", "/api/v1/business-query/tickets", users.sales, {
    client_request_id: "t9-case2-c1",
    text: "工单1",
    module: "sales",
  });
  const c2 = await apiRequest("POST", "/api/v1/business-query/tickets", users.sales, {
    client_request_id: "t9-case2-c2",
    text: "工单2",
    module: "sales",
  });
  const c3 = await apiRequest("POST", "/api/v1/business-query/tickets", users.sales, {
    client_request_id: "t9-case2-c3",
    text: "工单3",
    module: "sales",
  });
  const [id1, id2, id3] = [c1.json.data.id, c2.json.data.id, c3.json.data.id];

  const stream1 = await openSse(users.sales);
  let lastId;
  try {
    await postWorkerEvents([
      {
        bot_ticket_id: "tk_t9_2_1",
        web_ticket_id: id1,
        ticket_no: ticketNo(21),
        seq: 1,
        type: "snapshot",
        at: currentNow.toISOString(),
        data: makeSnapshot("queued"),
      },
    ]);
    await stream1.waitForCount(1, 2000);
    lastId = stream1.received[stream1.received.length - 1].id;
    assert.ok(lastId && lastId.includes(":"));
  } finally {
    await stream1.close();
  }

  currentNow = new Date(currentNow.getTime() + 1000);
  const msgRes = await apiRequest("POST", `/api/v1/business-query/tickets/${id1}/messages`, users.sales, {
    client_request_id: "t9-case2-msg-1",
    body: "补充一下细节",
  });
  assert.equal(msgRes.status, 201);

  await postWorkerEvents([
    {
      bot_ticket_id: "tk_t9_2_2",
      web_ticket_id: id2,
      ticket_no: ticketNo(22),
      seq: 1,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: makeSnapshot("building"),
    },
    {
      bot_ticket_id: "tk_t9_2_3",
      web_ticket_id: id3,
      ticket_no: ticketNo(23),
      seq: 1,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: makeSnapshot("needs_info"),
    },
  ]);

  const stream2 = await openSse(users.sales, lastId);
  try {
    await stream2.waitForPredicate((items) => {
      const ids = new Set(items.map((item) => item.data.ticket_id));
      return ids.has(id1) && ids.has(id2) && ids.has(id3);
    }, 2500);
    const byId = new Map();
    for (const item of stream2.received) {
      byId.set(item.data.ticket_id, item.data);
    }
    assert.equal(byId.has(id1), true);
    assert.equal(byId.get(id2).display_status, "building");
    assert.equal(byId.get(id3).display_status, "needs_info");
  } finally {
    await stream2.close();
  }
});

test("用例3: 普通用户订阅，他人的财务工单变化收不到", async () => {
  const fin = await apiRequest("POST", "/api/v1/business-query/tickets", users.caiwu, {
    client_request_id: "t9-case3-fin",
    text: "财务机密",
    module: "finance",
    finance_related: true,
  });
  assert.equal(fin.status, 201);
  const finId = fin.json.data.id;

  const normalStream = await openSse(users.sales);
  const adminStream = await openSse(users.admin);
  try {
    await postWorkerEvents([
      {
        bot_ticket_id: "tk_t9_3",
        web_ticket_id: finId,
        ticket_no: ticketNo(3),
        seq: 1,
        type: "snapshot",
        at: currentNow.toISOString(),
        data: makeSnapshot("building"),
      },
    ]);
    const adminItems = await adminStream.waitForCount(1, 2000);
    assert.equal(adminItems.some((e) => e.data.ticket_id === finId), true);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(normalStream.received.some((e) => e.data.ticket_id === finId), false);
  } finally {
    await normalStream.close();
    await adminStream.close();
  }
});

test("用例4: 同一事件上报两次，通知只产生 1 条", async () => {
  const created = await apiRequest("POST", "/api/v1/business-query/tickets", users.sales, {
    client_request_id: "t9-case4-c",
    text: "测试通知去重",
    module: "sales",
  });
  const ticketId = created.json.data.id;
  const event = {
    bot_ticket_id: "tk_t9_4",
    web_ticket_id: ticketId,
    ticket_no: ticketNo(4),
    seq: 1,
    type: "snapshot",
    at: currentNow.toISOString(),
    data: makeSnapshot("needs_info"),
  };
  await postWorkerEvents([event]);
  await postWorkerEvents([event]);

  const list = await apiRequest("GET", "/api/v1/notifications?unread=1&limit=20", users.sales);
  assert.equal(list.status, 200);
  assert.equal(list.json.data.items.length, 1);
  assert.equal(list.json.data.items[0].kind, "needs_info");
  assert.equal(list.json.data.items[0].ticket_id, ticketId);

  const summary = await apiRequest("GET", "/api/v1/business-query/tickets/summary", users.sales);
  assert.equal(summary.status, 200);
  assert.equal(summary.json.data.unread, 1);
});

test("用例5: 疑似卡住 -> 继续，通知产生随后变已读", async () => {
  const created = await apiRequest("POST", "/api/v1/business-query/tickets", users.sales, {
    client_request_id: "t9-case5-c",
    text: "测试卡住通知",
    module: "sales",
  });
  const ticketId = created.json.data.id;

  await postWorkerEvents([
    {
      bot_ticket_id: "tk_t9_5",
      web_ticket_id: ticketId,
      ticket_no: ticketNo(5),
      seq: 1,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: makeSnapshot("building", {
        watch: { asked_at: currentNow.toISOString(), detail: "长时间无输出", decided: null },
      }),
    },
  ]);

  const unread1 = await apiRequest("GET", "/api/v1/notifications?unread=1&limit=20", users.sales);
  assert.equal(unread1.status, 200);
  assert.equal(unread1.json.data.items.length, 1);
  assert.equal(unread1.json.data.items[0].kind, "stalled");

  await postWorkerEvents([
    {
      bot_ticket_id: "tk_t9_5",
      web_ticket_id: ticketId,
      ticket_no: ticketNo(5),
      seq: 2,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: makeSnapshot("building", {
        watch: { asked_at: currentNow.toISOString(), detail: "长时间无输出", decided: "continue" },
      }),
    },
  ]);

  const unread2 = await apiRequest("GET", "/api/v1/notifications?unread=1&limit=20", users.sales);
  assert.equal(unread2.status, 200);
  assert.equal(unread2.json.data.items.length, 0);

  const all = await apiRequest("GET", "/api/v1/notifications?limit=20", users.sales);
  assert.equal(all.status, 200);
  assert.equal(all.json.data.items.length, 1);
  assert.ok(all.json.data.items[0].read_at !== null);
});

test("用例6: live_at 为 6 天 23 小时不变，7 天 1 分钟前自动完成为 timeout", async () => {
  const nowMs = currentNow.getTime();
  const recentTicket = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      title: "未超时工单",
      originalText: "未超时",
      execState: "done",
      liveAt: new Date(nowMs - (6 * 24 + 23) * 60 * 60 * 1000),
      ticketNo: ticketNo(61),
    },
  });
  const expiredTicket = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      title: "已超时工单",
      originalText: "已超时",
      execState: "done",
      liveAt: new Date(nowMs - (7 * 24 * 60 + 1) * 60 * 1000),
      ticketNo: ticketNo(62),
    },
  });

  const count = await autoCompleteService.runOnce();
  assert.equal(count, 1);

  const [r1, r2] = await Promise.all([
    prisma.agentTicket.findUnique({ where: { id: recentTicket.id } }),
    prisma.agentTicket.findUnique({ where: { id: expiredTicket.id } }),
  ]);
  assert.equal(r1.acceptedAt, null);
  assert.equal(r1.acceptanceKind, null);
  assert.ok(r2.acceptedAt !== null);
  assert.equal(r2.acceptedBy, null);
  assert.equal(r2.acceptanceKind, "timeout");
  assert.equal(r2.updatedAt.getTime(), nowMs);

  const countAgain = await autoCompleteService.runOnce();
  assert.equal(countAgain, 0);
});

test("用例7: 用户验收与自动完成同时发生，只有一个生效且 kind 与生效者一致", async () => {
  const nowMs = currentNow.getTime();
  const ticket = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      title: "并发验收工单",
      originalText: "并发",
      execState: "done",
      liveAt: new Date(nowMs - (7 * 24 * 60 + 5) * 60 * 1000),
      ticketNo: ticketNo(71),
    },
  });

  const [acceptOutcome, autoOutcome] = await Promise.allSettled([
    ticketsService.acceptTicket(
      { id: users.sales.id, username: users.sales.username, displayName: "T9", roleKeys: ["sales"] },
      ticket.id,
      { client_request_id: "t9-case7-accept", verdict: "ok" },
    ),
    autoCompleteService.runOnce(),
  ]);

  const saved = await prisma.agentTicket.findUnique({ where: { id: ticket.id } });
  assert.ok(saved.acceptedAt !== null);

  if (acceptOutcome.status === "fulfilled") {
    assert.equal(autoOutcome.status, "fulfilled");
    assert.equal(autoOutcome.value, 0);
    assert.equal(saved.acceptanceKind, "user");
    assert.equal(saved.acceptedBy, users.sales.id);
  } else {
    assert.equal(autoOutcome.status, "fulfilled");
    assert.equal(autoOutcome.value, 1);
    assert.equal(saved.acceptanceKind, "timeout");
    assert.equal(saved.acceptedBy, null);
  }
});

test("用例8: 标记他人的通知不生效", async () => {
  const created = await apiRequest("POST", "/api/v1/business-query/tickets", users.sales, {
    client_request_id: "t9-case8-c",
    text: "测试他人已读",
    module: "sales",
  });
  const ticketId = created.json.data.id;
  await postWorkerEvents([
    {
      bot_ticket_id: "tk_t9_8",
      web_ticket_id: ticketId,
      ticket_no: ticketNo(8),
      seq: 1,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: makeSnapshot("needs_info"),
    },
  ]);

  const ownerList = await apiRequest("GET", "/api/v1/notifications?unread=1&limit=20", users.sales);
  assert.equal(ownerList.json.data.items.length, 1);
  const notifId = ownerList.json.data.items[0].id;

  const resById = await apiRequest("POST", "/api/v1/notifications/read", users.sales2, {
    ids: [notifId],
  });
  assert.equal(resById.status, 200);
  assert.equal(resById.json.data.updated, 0);

  const resByTicket = await apiRequest("POST", "/api/v1/notifications/read", users.sales2, {
    ticket_id: ticketId,
  });
  assert.equal(resByTicket.status, 200);
  assert.equal(resByTicket.json.data.updated, 0);

  const stillUnread = await apiRequest("GET", "/api/v1/notifications?unread=1&limit=20", users.sales);
  assert.equal(stillUnread.json.data.items.length, 1);
  assert.equal(stillUnread.json.data.items[0].read_at, null);
});

test("用例9: 客户端断开后，定时器与监听器被清除", async () => {
  class FakeResponse extends EventEmitter {
    constructor() {
      super();
      this.writableEnded = false;
      this.headersSent = false;
      this.chunks = [];
    }
    status() { return this; }
    setHeader() {}
    flushHeaders() { this.headersSent = true; }
    write(chunk) { this.chunks.push(chunk); return true; }
    end() {
      if (!this.writableEnded) {
        this.writableEnded = true;
        this.emit("close");
      }
    }
  }

  const fakeRes = new FakeResponse();
  const followPromise = eventsService.subscribe(fakeRes, users.sales.id, undefined);
  await new Promise((r) => setTimeout(r, 40));

  const beforeStats = eventsService.getStats();
  assert.ok(beforeStats.activeConnections >= 1);
  assert.ok(beforeStats.changeListeners >= 1);
  assert.ok(beforeStats.activeTimers >= 1);

  fakeRes.emit("close");
  await followPromise;

  const afterStats = eventsService.getStats();
  assert.equal(afterStats.activeConnections, 0);
  assert.equal(afterStats.changeListeners, 0);
  assert.equal(afterStats.activeTimers, 0);
});

test("附加: not_live 通知提单人和管理员，且管理员看不到财务标题", async () => {
  const fin = await apiRequest("POST", "/api/v1/business-query/tickets", users.caiwu, {
    client_request_id: "t9-extra-fin",
    text: "财务金额9999",
    title: "机密财务标题9999",
    module: "finance",
    finance_related: true,
  });
  const finId = fin.json.data.id;

  await postWorkerEvents([
    {
      bot_ticket_id: "tk_t9_fin_not_live",
      web_ticket_id: finId,
      ticket_no: ticketNo(91),
      seq: 1,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: makeSnapshot("rolled_back"),
    },
  ]);

  const ownerList = await apiRequest("GET", "/api/v1/notifications?unread=1&limit=20", users.caiwu);
  assert.equal(ownerList.json.data.items.length, 1);
  assert.equal(ownerList.json.data.items[0].kind, "not_live");
  assert.equal(ownerList.json.data.items[0].title, "机密财务标题9999");

  const adminList = await apiRequest("GET", "/api/v1/notifications?unread=1&limit=20", users.admin);
  assert.equal(adminList.json.data.items.length, 1);
  assert.equal(adminList.json.data.items[0].kind, "not_live");
  assert.equal(adminList.json.data.items[0].title, "财务工单");
  assert.equal(adminList.json.data.items[0].redacted, true);
});
