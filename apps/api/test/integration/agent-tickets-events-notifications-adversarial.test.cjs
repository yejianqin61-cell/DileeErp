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
const WORKER_KEY = "t9-adv-suite-worker-key-0123456789abcdef-012";
process.env.TICKET_WORKER_KEY = WORKER_KEY;
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t9-adv-att-"));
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
      name: `t9s_${key}`,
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
  const username = `t9s_${label}_${id.slice(0, 8)}`;
  await prisma.user.create({
    data: {
      id,
      username,
      displayName: `T9S ${label}`,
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

async function postWorker(path, body) {
  const res = await fetch(`${baseUrl}/api/v1/internal/ticket-worker${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-worker-key": WORKER_KEY,
    },
    body: JSON.stringify(body),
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
  for (const block of raw.split("\n\n")) {
    if (!block.trim() || block.startsWith(":")) continue;
    let id = null;
    const dataLines = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("id:")) id = line.slice(3).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) events.push({ id, data: JSON.parse(dataLines.join("\n")) });
  }
  return events;
}

async function openSse(user, lastEventId) {
  const controller = new AbortController();
  const headers = { cookie: user.cookie };
  if (lastEventId !== undefined) headers["last-event-id"] = lastEventId;
  const res = await fetch(`${baseUrl}/api/v1/business-query/tickets/events`, {
    method: "GET",
    headers,
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let rawAll = "";
  const received = [];
  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        rawAll += text;
        buffer += text;
        const lastSep = buffer.lastIndexOf("\n\n");
        if (lastSep !== -1) {
          received.push(...parseSseChunk(buffer.slice(0, lastSep + 2)));
          buffer = buffer.slice(lastSep + 2);
        }
      }
    } catch {
    }
  })();

  async function waitForCount(count, timeoutMs = 2000) {
    const start = Date.now();
    while (received.length < count && Date.now() - start < timeoutMs) {
      await new Promise((r) => setTimeout(r, 25));
    }
    return received;
  }

  async function close() {
    controller.abort();
    await pump;
  }

  return { res, received, getRaw: () => rawAll, waitForCount, close };
}

function makeSnapshot(state, overrides = {}) {
  return {
    state,
    turns_count: 1,
    original_text: "默认正文",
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
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}`;

  eventsService = app.get(TicketEventsService);
  autoCompleteService = app.get(TicketAutoCompleteService);
  ticketsService = app.get(TicketsService);

  users.sales = await createUserWithRoles("sales", ["sales"]);
  users.sales2 = await createUserWithRoles("sales2", ["sales"]);
  users.admin = await createUserWithRoles("admin", ["administrator"]);
  users.exAdmin = await createUserWithRoles("exadmin", ["administrator"]);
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

test("反例(e): 每用户最多 5 条连接，第 6 条关闭最旧一条且全部断开无泄漏", async () => {
  const handles = [];
  const promises = [];
  for (let i = 0; i < 6; i += 1) {
    const res = new FakeResponse();
    handles.push(res);
    promises.push(eventsService.subscribe(res, users.sales.id, undefined));
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(handles[0].writableEnded, true);
  for (let i = 1; i < 6; i += 1) {
    assert.equal(handles[i].writableEnded, false);
  }
  const midStats = eventsService.getStats();
  assert.equal(midStats.activeConnections, 5);
  assert.equal(midStats.changeListeners, 5);
  assert.equal(midStats.activeTimers, 5);

  for (let i = 1; i < 6; i += 1) {
    handles[i].emit("close");
  }
  await Promise.all(promises);
  const endStats = eventsService.getStats();
  assert.equal(endStats.activeConnections, 0);
  assert.equal(endStats.changeListeners, 0);
  assert.equal(endStats.activeTimers, 0);
});

test("反例(b): 非法 Last-Event-ID 格式不返回 500 且仍能接收后续变化", async () => {
  const badIds = ["abc:def", "-1:x", ":", "NaN:x", "Infinity:x", ""];
  for (let i = 0; i < badIds.length; i += 1) {
    const created = await apiRequest("POST", "/api/v1/business-query/tickets", users.sales, {
      client_request_id: `t9s-bad-id-${i}`,
      text: `ticket ${i}`,
      module: "sales",
    });
    const ticketId = created.json.data.id;
    const stream = await openSse(users.sales, badIds[i]);
    try {
      await postWorker("/events", {
        events: [{
          bot_ticket_id: `tk_bad_${i}`,
          web_ticket_id: ticketId,
          ticket_no: `T-710${i}`,
          seq: 1,
          type: "snapshot",
          at: currentNow.toISOString(),
          data: makeSnapshot("building"),
        }],
      });
      const items = await stream.waitForCount(1, 1500);
      assert.equal(items.some((e) => e.data.ticket_id === ticketId), true);
    } finally {
      await stream.close();
    }
  }
});

test("反例(g1): 批量事件含不存在的 web_ticket_id 回滚时不产生通知", async () => {
  const created = await apiRequest("POST", "/api/v1/business-query/tickets", users.sales, {
    client_request_id: "t9s-rollback-1",
    text: "回滚测试",
    module: "sales",
  });
  const ticketId = created.json.data.id;
  const ev = await postWorker("/events", {
    events: [
      {
        bot_ticket_id: "tk_rb_1",
        web_ticket_id: ticketId,
        ticket_no: "T-7201",
        seq: 1,
        type: "snapshot",
        at: currentNow.toISOString(),
        data: makeSnapshot("needs_info"),
      },
      {
        bot_ticket_id: "tk_rb_missing",
        web_ticket_id: randomUUID(),
        ticket_no: "T-7202",
        seq: 1,
        type: "snapshot",
        at: currentNow.toISOString(),
        data: makeSnapshot("needs_info"),
      },
    ],
  });
  assert.equal(ev.status, 409);
  const count = await prisma.agentNotification.count({ where: { ticketId } });
  assert.equal(count, 0);
});

test("反例(g2): 批量事件跳过中间状态时中间状态通知已标为已读", async () => {
  const created = await apiRequest("POST", "/api/v1/business-query/tickets", users.sales, {
    client_request_id: "t9s-skip-1",
    text: "跳过中间状态",
    module: "sales",
  });
  const ticketId = created.json.data.id;
  const ev = await postWorker("/events", {
    events: [
      {
        bot_ticket_id: "tk_skip_1",
        web_ticket_id: ticketId,
        ticket_no: "T-7203",
        seq: 1,
        type: "snapshot",
        at: currentNow.toISOString(),
        data: makeSnapshot("needs_info"),
      },
      {
        bot_ticket_id: "tk_skip_1",
        web_ticket_id: ticketId,
        ticket_no: "T-7203",
        seq: 2,
        type: "snapshot",
        at: currentNow.toISOString(),
        data: makeSnapshot("building"),
      },
    ],
  });
  assert.equal(ev.status, 200);
  const unread = await apiRequest("GET", "/api/v1/notifications?unread=1&limit=20", users.sales);
  assert.equal(unread.status, 200);
  assert.equal(unread.json.data.items.length, 0);
});

test("反例(g3): 验收、取消、自动完成后对应通知变已读", async () => {
  const c1 = await apiRequest("POST", "/api/v1/business-query/tickets", users.sales, {
    client_request_id: "t9s-read-accept",
    text: "验收已读",
    module: "sales",
  });
  const t1 = c1.json.data.id;
  await postWorker("/events", {
    events: [{
      bot_ticket_id: "tk_r1",
      web_ticket_id: t1,
      ticket_no: "T-7211",
      seq: 1,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: makeSnapshot("done", { deploy: { ok: true, rolled_back: false, release: "r1", failure: null, warning: null, at: currentNow.toISOString() } }),
    }],
  });
  assert.equal(await prisma.agentNotification.count({ where: { ticketId: t1, readAt: null } }), 1);
  const acc = await apiRequest("POST", `/api/v1/business-query/tickets/${t1}/acceptance`, users.sales, {
    client_request_id: "t9s-read-accept-ok",
    verdict: "ok",
  });
  assert.equal(acc.status, 200);
  assert.equal(await prisma.agentNotification.count({ where: { ticketId: t1, readAt: null } }), 0);

  const c2 = await apiRequest("POST", "/api/v1/business-query/tickets", users.sales, {
    client_request_id: "t9s-read-cancel",
    text: "取消已读",
    module: "sales",
  });
  const t2 = c2.json.data.id;
  await postWorker("/events", {
    events: [{
      bot_ticket_id: "tk_r2",
      web_ticket_id: t2,
      ticket_no: "T-7212",
      seq: 1,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: makeSnapshot("needs_info"),
    }],
  });
  assert.equal(await prisma.agentNotification.count({ where: { ticketId: t2, readAt: null } }), 1);
  const cancelRes = await apiRequest("POST", `/api/v1/business-query/tickets/${t2}/actions`, users.sales, {
    client_request_id: "t9s-read-cancel-act",
    action: "cancel",
  });
  assert.equal(cancelRes.status, 200);
  let cancelAcked = false;
  for (let i = 0; i < 6 && !cancelAcked; i += 1) {
    const claimed = await postWorker("/claim", { worker_id: "w1", version: "1", wait_ms: 0 });
    assert.equal(claimed.status, 200);
    const cmd = claimed.json.data.command;
    if (!cmd) break;
    if (cmd.type === "submit") {
      const no = cmd.ticket_id === t1 ? "T-7211" : "T-7212";
      const botId = cmd.ticket_id === t1 ? "tk_r1" : "tk_r2";
      const ackSubmit = await postWorker(`/commands/${cmd.command_id}/ack`, {
        status: "accepted",
        ticket_no: no,
        data: { bot_ticket_id: botId },
      });
      assert.equal(ackSubmit.status, 200);
    } else if (cmd.type === "cancel" && cmd.ticket_id === t2) {
      const ackCancel = await postWorker(`/commands/${cmd.command_id}/ack`, { status: "accepted", data: {} });
      assert.equal(ackCancel.status, 200);
      cancelAcked = true;
    } else {
      await postWorker(`/commands/${cmd.command_id}/ack`, { status: "accepted", data: {} });
    }
  }
  assert.equal(cancelAcked, true);
  assert.equal(await prisma.agentNotification.count({ where: { ticketId: t2, readAt: null } }), 0);

  const t3 = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      title: "超时已读",
      originalText: "超时",
      execState: "done",
      liveAt: new Date(currentNow.getTime() - (7 * 24 * 60 + 2) * 60 * 1000),
      ticketNo: "T-7213",
    },
  });
  await prisma.agentNotification.create({
    data: {
      userId: users.sales.id,
      ticketId: t3.id,
      kind: "awaiting_acceptance",
      dedupeKey: `${t3.id}:awaiting_acceptance:1`,
      createdAt: currentNow,
      updatedAt: currentNow,
    },
  });
  const autoCount = await autoCompleteService.runOnce();
  assert.equal(autoCount, 1);
  assert.equal(await prisma.agentNotification.count({ where: { ticketId: t3.id, readAt: null } }), 0);
});

test("反例(g4): 飞书与导入工单通知规则及降权前管理员财务标题脱敏", async () => {
  await postWorker("/events", {
    events: [
      {
        bot_ticket_id: "tk_feishu_1",
        web_ticket_id: null,
        ticket_no: "T-7221",
        seq: 1,
        type: "snapshot",
        at: currentNow.toISOString(),
        data: makeSnapshot("needs_info"),
      },
      {
        bot_ticket_id: "tk_feishu_2",
        web_ticket_id: null,
        ticket_no: "T-7222",
        seq: 1,
        type: "snapshot",
        at: currentNow.toISOString(),
        data: makeSnapshot("rolled_back"),
      },
    ],
  });
  const feishu1 = await prisma.agentTicket.findUnique({ where: { botTicketId: "tk_feishu_1" } });
  const feishu2 = await prisma.agentTicket.findUnique({ where: { botTicketId: "tk_feishu_2" } });
  assert.equal(await prisma.agentNotification.count({ where: { ticketId: feishu1.id } }), 0);
  assert.ok((await prisma.agentNotification.count({ where: { ticketId: feishu2.id, kind: "not_live" } })) >= 1);

  const imp = await postWorker("/import", {
    tickets: [{
      bot_ticket_id: "tk_imp_1",
      ticket_no: "T-7223",
      last_seq: 1,
      turns: [{ text: "导入内容", at: currentNow.toISOString(), kind: "user" }],
      snapshot: makeSnapshot("rolled_back"),
    }],
  });
  assert.equal(imp.status, 200);
  const impRow = await prisma.agentTicket.findUnique({ where: { botTicketId: "tk_imp_1" } });
  assert.equal(await prisma.agentNotification.count({ where: { ticketId: impRow.id } }), 0);

  const fin = await apiRequest("POST", "/api/v1/business-query/tickets", users.caiwu, {
    client_request_id: "t9s-fin-demote",
    text: "机密财务正文FIN_MARK",
    title: "机密财务标题FIN_TITLE",
    module: "finance",
    finance_related: true,
  });
  await postWorker("/events", {
    events: [{
      bot_ticket_id: "tk_fin_demote",
      web_ticket_id: fin.json.data.id,
      ticket_no: "T-7224",
      seq: 1,
      type: "snapshot",
      at: currentNow.toISOString(),
      data: makeSnapshot("rolled_back"),
    }],
  });

  await prisma.userRole.deleteMany({ where: { userId: users.exAdmin.id } });
  await prisma.userRole.create({ data: { userId: users.exAdmin.id, roleId: roleIds.sales } });
  const exList = await apiRequest("GET", "/api/v1/notifications?unread=1&limit=20", users.exAdmin);
  assert.equal(exList.status, 200);
  const finItem = exList.json.data.items.find((x) => x.ticket_id === fin.json.data.id);
  assert.ok(finItem);
  assert.equal(finItem.redacted, true);
  assert.equal(finItem.title, "财务工单");
  assert.equal(JSON.stringify(exList.json).includes("FIN_TITLE"), false);
  assert.equal(JSON.stringify(exList.json).includes("FIN_MARK"), false);

  await prisma.userRole.deleteMany({ where: { userId: users.exAdmin.id } });
  await prisma.userRole.create({ data: { userId: users.exAdmin.id, roleId: roleIds.administrator } });
});

test("反例(h): SSE 推送与通知内容全文搜索标记字符串均不含正文", async () => {
  const markers = [
    "MK_BODY_991",
    "MK_TITLE_992",
    "MK_ORIG_993",
    "MK_SUMMARY_994",
    "MK_WATCH_995",
    "MK_NOTICE_996",
    "MK_FAIL_997",
    "MK_WARN_998",
  ];
  const created = await apiRequest("POST", "/api/v1/business-query/tickets", users.caiwu, {
    client_request_id: "t9s-marker-fin",
    text: `正文 ${markers[0]}`,
    title: `标题 ${markers[1]}`,
    module: "finance",
    finance_related: true,
  });
  const ticketId = created.json.data.id;

  const adminStream = await openSse(users.admin);
  const ownerStream = await openSse(users.caiwu);
  try {
    await postWorker("/events", {
      events: [
        {
          bot_ticket_id: "tk_mk_1",
          web_ticket_id: ticketId,
          ticket_no: "T-7231",
          seq: 1,
          type: "snapshot",
          at: currentNow.toISOString(),
          data: makeSnapshot("rolled_back", {
            original_text: `原话 ${markers[2]}`,
            result: { outcome: "failed", summary: `摘要 ${markers[3]}`, duration_ms: 10, at: currentNow.toISOString() },
            watch: { asked_at: currentNow.toISOString(), detail: `观察 ${markers[4]}`, decided: null },
            deploy: { ok: false, rolled_back: true, release: "r1", failure: `失败 ${markers[6]}`, warning: `告警 ${markers[7]}`, at: currentNow.toISOString() },
          }),
        },
        {
          bot_ticket_id: "tk_mk_1",
          web_ticket_id: ticketId,
          ticket_no: "T-7231",
          seq: 2,
          type: "notice",
          at: currentNow.toISOString(),
          data: { text: `提示 ${markers[5]}` },
        },
      ],
    });
    await adminStream.waitForCount(1, 1500);
    await ownerStream.waitForCount(1, 1500);

    const adminNotif = await apiRequest("GET", "/api/v1/notifications?unread=1&limit=20", users.admin);
    const ownerNotif = await apiRequest("GET", "/api/v1/notifications?unread=1&limit=20", users.caiwu);
    const salesNotif = await apiRequest("GET", "/api/v1/notifications?unread=1&limit=20", users.sales2);

    const sseCombined = adminStream.getRaw() + ownerStream.getRaw();
    for (const m of markers) {
      assert.equal(sseCombined.includes(m), false, `SSE leaked ${m}`);
      assert.equal(JSON.stringify(adminNotif.json).includes(m), false, `admin notification leaked ${m}`);
      assert.equal(JSON.stringify(salesNotif.json).includes(m), false, `sales notification leaked ${m}`);
    }
    for (const m of [markers[0], markers[2], markers[3], markers[4], markers[5], markers[6], markers[7]]) {
      assert.equal(JSON.stringify(ownerNotif.json).includes(m), false, `owner notification leaked ${m}`);
    }
  } finally {
    await adminStream.close();
    await ownerStream.close();
  }
});

test("反例(i): 并发批量事件(逆序)、自动完成、验收与取消无死锁且无 500", async () => {
  const nowMs = currentNow.getTime();
  const expiredLiveAt = new Date(nowMs - (7 * 24 * 60 + 10) * 60 * 1000);
  const t1 = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      title: "并发1",
      originalText: "c1",
      botTicketId: "tk_lock_1",
      ticketNo: "T-7241",
      execState: "done",
      liveAt: expiredLiveAt,
    },
  });
  const t2 = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      title: "并发2",
      originalText: "c2",
      botTicketId: "tk_lock_2",
      ticketNo: "T-7242",
      execState: "done",
      liveAt: expiredLiveAt,
    },
  });

  const outcomes = await Promise.allSettled([
    postWorker("/events", {
      events: [
        {
          bot_ticket_id: "tk_lock_2",
          web_ticket_id: t2.id,
          ticket_no: "T-7242",
          seq: 1,
          type: "snapshot",
          at: currentNow.toISOString(),
          data: makeSnapshot("done", { deploy: { ok: true, rolled_back: false, release: "r", failure: null, warning: null, at: expiredLiveAt.toISOString() } }),
        },
        {
          bot_ticket_id: "tk_lock_1",
          web_ticket_id: t1.id,
          ticket_no: "T-7241",
          seq: 1,
          type: "snapshot",
          at: currentNow.toISOString(),
          data: makeSnapshot("done", { deploy: { ok: true, rolled_back: false, release: "r", failure: null, warning: null, at: expiredLiveAt.toISOString() } }),
        },
      ],
    }),
    autoCompleteService.runOnce(),
    ticketsService.acceptTicket(
      { id: users.sales.id, username: users.sales.username, displayName: "T9S", roleKeys: ["sales"] },
      t1.id,
      { client_request_id: "t9s-lock-acc-1", verdict: "ok" },
    ),
    ticketsService.acceptTicket(
      { id: users.sales.id, username: users.sales.username, displayName: "T9S", roleKeys: ["sales"] },
      t2.id,
      { client_request_id: "t9s-lock-acc-2", verdict: "ok" },
    ),
  ]);

  const evOutcome = outcomes[0];
  assert.equal(evOutcome.status, "fulfilled");
  assert.ok(evOutcome.value.status < 500, `unexpected HTTP ${evOutcome.value.status}`);
  const autoOutcome = outcomes[1];
  assert.equal(autoOutcome.status, "fulfilled");

  const [saved1, saved2] = await Promise.all([
    prisma.agentTicket.findUnique({ where: { id: t1.id } }),
    prisma.agentTicket.findUnique({ where: { id: t2.id } }),
  ]);
  assert.ok(saved1.acceptedAt !== null);
  assert.ok(saved2.acceptedAt !== null);
});
