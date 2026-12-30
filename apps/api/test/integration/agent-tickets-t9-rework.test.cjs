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
const WORKER_KEY = "t9-rework-worker-key-0123456789abcdef-012345";
process.env.TICKET_WORKER_KEY = WORKER_KEY;
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t9-rework-att-"));
process.env.ATTACHMENT_STORAGE_PATH = attachmentDir;

const { AppModule } = require("../../dist/app.module.js");
const { TICKET_CLOCK } = require("../../dist/modules/agent-tickets/ticket-projection.service.js");
const { TicketEventsService } = require("../../dist/modules/agent-tickets/ticket-events.service.js");
const { TicketAutoCompleteService } = require("../../dist/modules/agent-tickets/ticket-auto-complete.service.js");
const { TicketsService } = require("../../dist/modules/agent-tickets/tickets.service.js");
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
let ticketsService;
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
      name: `t9rw_${key}`,
      createdBy: "00000000-0000-0000-0000-000000000000",
      updatedBy: "00000000-0000-0000-0000-000000000000",
    },
  });
  createdRoleIds.push(created.id);
  roleIds[key] = created.id;
  return created.id;
}

async function createUserWithRoles(label, displayName, roleKeys) {
  const id = randomUUID();
  const username = `t9rw_${label}_${id.slice(0, 8)}`;
  await prisma.user.create({
    data: {
      id,
      username,
      displayName,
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
        fileName: `file_${i}.txt`,
        storageKey: `t9rw/${id}.txt`,
        mimeType: "text/plain",
        fileSize: BigInt(10 + i),
        sha256: createHash("sha256").update(`data-${i}-${id}`).digest("hex"),
        createdBy: userId,
        updatedBy: userId,
      },
    });
    createdAttachmentIds.push(att.id);
    items.push(att);
  }
  return items;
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
    if (dataLines.length > 0) {
      events.push({ id, data: JSON.parse(dataLines.join("\n")) });
    }
  }
  return events;
}

class FakeResponse extends EventEmitter {
  constructor() {
    super();
    this.writableEnded = false;
    this.writableLength = 0;
    this.headersSent = false;
    this.chunks = [];
  }
  status() { return this; }
  setHeader() {}
  flushHeaders() { this.headersSent = true; }
  write(chunk) {
    this.chunks.push(chunk);
    return true;
  }
  end() {
    if (!this.writableEnded) {
      this.writableEnded = true;
      this.emit("close");
    }
  }
  getEvents() {
    return parseSseChunk(this.chunks.join(""));
  }
}

async function waitFor(pred, timeoutMs = 2000) {
  const start = Date.now();
  while (!pred() && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 20));
  }
  return pred();
}

function makeSnapshot(state, overrides = {}) {
  return {
    state,
    turns_count: 1,
    original_text: "默认敏感正文SECRET_PAYLOAD",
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
  prismaService = app.get(PrismaService);

  users.sales = await createUserWithRoles("sales", "张三", ["sales"]);
  users.sales2 = await createUserWithRoles("sales2", "李四", ["sales"]);
  users.admin = await createUserWithRoles("admin", "王五管理员", ["administrator"]);
  users.caiwu = await createUserWithRoles("caiwu", "赵六财务", ["caiwu"]);
});

beforeEach(async () => {
  currentNow = new Date("2026-12-30T12:00:00.000Z");
  eventsService.invalidateRoleCache();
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

test("项1: 自动完成跳过有未结束反馈命令及已被撤销的工单", async () => {
  const eightDaysAgo = new Date(currentNow.getTime() - 8 * 24 * 60 * 60 * 1000);

  const tAppendPending = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      ticketNo: "T-RW-101",
      title: "有pending补充",
      originalText: "body",
      execState: "done",
      execSnapshot: makeSnapshot("done"),
      liveAt: eightDaysAgo,
      createdAt: eightDaysAgo,
      updatedAt: eightDaysAgo,
    },
  });
  await prisma.agentTicketCommand.create({
    data: {
      ticketId: tAppendPending.id,
      type: "append",
      state: "pending",
      actorId: users.sales.id,
      clientRequestId: "rw1-cmd-append",
      payload: { text: "补充" },
      createdAt: eightDaysAgo,
      updatedAt: eightDaysAgo,
    },
  });

  const tRetryLeased = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      ticketNo: "T-RW-102",
      title: "有leased重试",
      originalText: "body",
      execState: "done",
      execSnapshot: makeSnapshot("done"),
      liveAt: eightDaysAgo,
      createdAt: eightDaysAgo,
      updatedAt: eightDaysAgo,
    },
  });
  await prisma.agentTicketCommand.create({
    data: {
      ticketId: tRetryLeased.id,
      type: "retry",
      state: "leased",
      actorId: users.sales.id,
      clientRequestId: "rw1-cmd-retry",
      payload: {},
      createdAt: eightDaysAgo,
      updatedAt: eightDaysAgo,
    },
  });

  const tReverted = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      ticketNo: "T-RW-103",
      title: "已被撤销",
      originalText: "body",
      execState: "done",
      execSnapshot: makeSnapshot("done"),
      revertedByTicketNo: "T-RW-199",
      liveAt: eightDaysAgo,
      createdAt: eightDaysAgo,
      updatedAt: eightDaysAgo,
    },
  });

  const tEligible = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      ticketNo: "T-RW-104",
      title: "应自动完成",
      originalText: "body",
      execState: "done",
      execSnapshot: makeSnapshot("done"),
      liveAt: eightDaysAgo,
      createdAt: eightDaysAgo,
      updatedAt: eightDaysAgo,
    },
  });

  const count = await autoCompleteService.runOnce();
  assert.equal(count, 1);

  const [r1, r2, r3, r4] = await Promise.all([
    prisma.agentTicket.findUnique({ where: { id: tAppendPending.id } }),
    prisma.agentTicket.findUnique({ where: { id: tRetryLeased.id } }),
    prisma.agentTicket.findUnique({ where: { id: tReverted.id } }),
    prisma.agentTicket.findUnique({ where: { id: tEligible.id } }),
  ]);
  assert.equal(r1.acceptedAt, null);
  assert.equal(r2.acceptedAt, null);
  assert.equal(r3.acceptedAt, null);
  assert.equal(r4.acceptanceKind, "timeout");
  assert.equal(r4.acceptedBy, null);
});

test("项2: 首次订阅也回看 10 秒", async () => {
  const fiveSecAgo = new Date(currentNow.getTime() - 5_000);
  const fifteenSecAgo = new Date(currentNow.getTime() - 15_000);

  const recent = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      ticketNo: "T-RW-201",
      title: "5秒前",
      originalText: "body",
      execState: "building",
      execSnapshot: makeSnapshot("building"),
      createdAt: fiveSecAgo,
      updatedAt: fiveSecAgo,
    },
  });
  await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      ticketNo: "T-RW-202",
      title: "15秒前",
      originalText: "body",
      execState: "building",
      execSnapshot: makeSnapshot("building"),
      createdAt: fifteenSecAgo,
      updatedAt: fifteenSecAgo,
    },
  });

  const res = new FakeResponse();
  const subPromise = eventsService.subscribe(res, users.sales.id, undefined);
  try {
    const ok = await waitFor(() => res.getEvents().some((e) => e.data.ticket_id === recent.id), 1500);
    assert.equal(ok, true, "首次订阅应收到 5 秒前的变化");
    const ids = res.getEvents().map((e) => e.data.ticket_id);
    assert.deepEqual(ids, [recent.id]);
  } finally {
    res.end();
    await subPromise;
  }
});

test("项3: 同一毫秒内 display_status 或 last_seq 变化必须推送", async () => {
  const t = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      ticketNo: "T-RW-301",
      title: "同毫秒变化",
      originalText: "body",
      execState: "queued",
      execSnapshot: makeSnapshot("queued"),
      lastSeq: 1,
      createdAt: currentNow,
      updatedAt: currentNow,
    },
  });

  const res = new FakeResponse();
  const subPromise = eventsService.subscribe(res, users.sales.id, undefined);
  try {
    await waitFor(() => res.getEvents().length >= 1, 1500);
    assert.equal(res.getEvents()[0].data.display_status, "queued");

    await prisma.agentTicket.update({
      where: { id: t.id },
      data: {
        execState: "building",
        execSnapshot: makeSnapshot("building"),
        lastSeq: 2,
        updatedAt: currentNow,
      },
    });
    eventsService.emitChanged();
    const gotSecond = await waitFor(() => res.getEvents().length >= 2, 1500);
    assert.equal(gotSecond, true, "同一毫秒第二次变化必须推送");
    assert.equal(res.getEvents()[1].data.display_status, "building");
  } finally {
    res.end();
    await subPromise;
  }
});

test("项4a: Last-Event-ID 非法、越界、超未来 1 分钟或早于 24 小时按无编号处理", async () => {
  const fiveSecAgo = new Date(currentNow.getTime() - 5_000);
  const recent = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      ticketNo: "T-RW-401",
      title: "近期工单",
      originalText: "body",
      execState: "building",
      execSnapshot: makeSnapshot("building"),
      createdAt: fiveSecAgo,
      updatedAt: fiveSecAgo,
    },
  });

  const badIds = [
    `${currentNow.getTime() + 61_000}:${recent.id}`,
    `${currentNow.getTime() - 25 * 60 * 60 * 1000}:${recent.id}`,
    `9007199254740993:${recent.id}`,
    `${fiveSecAgo.getTime()}.5:${recent.id}`,
    `-100:${recent.id}`,
    `abc:${recent.id}`,
    `99999999999999999999999:${recent.id}`,
  ];

  for (const badId of badIds) {
    const res = new FakeResponse();
    const subPromise = eventsService.subscribe(res, users.sales.id, badId);
    try {
      const ok = await waitFor(() => res.getEvents().some((e) => e.data.ticket_id === recent.id), 1500);
      assert.equal(ok, true, `badId=${badId} 应按无编号回看 10 秒`);
    } finally {
      res.end();
      await subPromise;
    }
  }
});

test("项4b: 查询按每页 200 条稳定分页读完 450 条不遗漏", async () => {
  const data = [];
  for (let i = 0; i < 450; i += 1) {
    data.push({
      id: randomUUID(),
      source: "web",
      requesterId: users.sales.id,
      ticketNo: `T-PG-${String(i).padStart(4, "0")}`,
      title: `分页工单${i}`,
      originalText: "body",
      execState: "queued",
      execSnapshot: makeSnapshot("queued"),
      createdAt: currentNow,
      updatedAt: currentNow,
    });
  }
  await prisma.agentTicket.createMany({ data });

  const takeSizes = [];
  const origFindMany = prismaService.agentTicket.findMany.bind(prismaService.agentTicket);
  prismaService.agentTicket.findMany = async (args) => {
    takeSizes.push(args?.take);
    return origFindMany(args);
  };

  const res = new FakeResponse();
  let subPromise;
  try {
    subPromise = eventsService.subscribe(res, users.sales.id, undefined);
    const ok = await waitFor(() => res.getEvents().length >= 450, 3000);
    assert.equal(ok, true, `期望 450 条，实际收到 ${res.getEvents().length}`);
    assert.equal(new Set(res.getEvents().map((e) => e.data.ticket_id)).size, 450);
    assert.equal(takeSizes.length >= 3, true);
    assert.equal(takeSizes.every((t) => t === 200), true);
  } finally {
    prismaService.agentTicket.findMany = origFindMany;
    res.end();
    if (subPromise) await subPromise;
  }
});

test("项4c: 读取失败记一条不含正文的错误日志并重试，连续失败 5 次关闭连接", async () => {
  const errorLogs = [];
  const origError = Logger.prototype.error;
  Logger.prototype.error = function (msg) {
    errorLogs.push(String(msg));
  };

  const origFindMany = prismaService.agentTicket.findMany.bind(prismaService.agentTicket);
  let failCount = 0;
  prismaService.agentTicket.findMany = async () => {
    failCount += 1;
    throw new Error("DB_ERROR_WITH_SECRET_PAYLOAD");
  };

  const res = new FakeResponse();
  let subPromise;
  try {
    subPromise = eventsService.subscribe(res, users.sales.id, undefined);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(res.writableEnded, false, "第 1 次失败不应关闭连接");
    assert.equal(errorLogs.length >= 1, true);
    assert.equal(errorLogs.some((l) => l.includes("SECRET_PAYLOAD")), false);

    for (let i = 0; i < 4; i += 1) {
      eventsService.emitChanged();
      await new Promise((r) => setTimeout(r, 60));
    }

    const closed = await waitFor(() => res.writableEnded, 1500);
    assert.equal(closed, true, "连续失败 5 次必须关闭连接");
    assert.equal(failCount, 5);
  } finally {
    prismaService.agentTicket.findMany = origFindMany;
    Logger.prototype.error = origError;
    res.end();
    if (subPromise) await subPromise;
  }
});

test("项5: 角色缓存为 20 秒（可注入时间），撤权后到期停止推送", async () => {
  const revocable = await createUserWithRoles("revoc", "撤权测试", ["sales"]);
  const res = new FakeResponse();
  const subPromise = eventsService.subscribe(res, revocable.id, undefined);
  try {
    await new Promise((r) => setTimeout(r, 80));
    await prisma.userRole.deleteMany({ where: { userId: revocable.id } });

    currentNow = new Date(currentNow.getTime() + 19_000);
    eventsService.emitChanged();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(res.writableEnded, false, "19 秒内角色缓存未过期");

    currentNow = new Date(currentNow.getTime() + 1_500);
    eventsService.emitChanged();
    const closed = await waitFor(() => res.writableEnded, 1500);
    assert.equal(closed, true, "超过 20 秒撤权生效应停止推送并关闭连接");
  } finally {
    res.end();
    await subPromise;
  }
});

test("项6: 慢客户端 writableLength 超过 256 KB 时关闭连接并清理", async () => {
  const t = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      ticketNo: "T-RW-601",
      title: "慢客户端",
      originalText: "body",
      execState: "building",
      execSnapshot: makeSnapshot("building"),
      createdAt: currentNow,
      updatedAt: currentNow,
    },
  });
  assert.ok(t.id);

  const res = new FakeResponse();
  res.writableLength = 256 * 1024 + 1;
  const subPromise = eventsService.subscribe(res, users.sales.id, undefined);
  const closed = await waitFor(() => res.writableEnded, 1500);
  await subPromise;
  assert.equal(closed, true, "writableLength > 256KB 应关闭连接");
  assert.equal(eventsService.getStats().activeConnections, 0);
  assert.equal(eventsService.getStats().activeTimers, 0);
  assert.equal(eventsService.getStats().changeListeners, 0);
});

test("项7: 自动完成启动后 1 分钟首次执行，之后每小时一次，关闭清除两个定时器", async () => {
  const origSetTimeout = global.setTimeout;
  const origSetInterval = global.setInterval;
  const origClearTimeout = global.clearTimeout;
  const origClearInterval = global.clearInterval;

  const timeouts = [];
  const intervals = [];
  const clearedTimeouts = [];
  const clearedIntervals = [];

  global.setTimeout = (fn, ms, ...args) => {
    const h = origSetTimeout(fn, 999999999, ...args);
    h.unref?.();
    timeouts.push({ h, ms });
    return h;
  };
  global.setInterval = (fn, ms, ...args) => {
    const h = origSetInterval(fn, 999999999, ...args);
    h.unref?.();
    intervals.push({ h, ms });
    return h;
  };
  global.clearTimeout = (h) => {
    clearedTimeouts.push(h);
    return origClearTimeout(h);
  };
  global.clearInterval = (h) => {
    clearedIntervals.push(h);
    return origClearInterval(h);
  };

  try {
    const svc = new TicketAutoCompleteService(prismaService, app.get(TicketAutoCompleteService).projection, eventsService, () => currentNow);
    svc.onModuleInit();
    assert.equal(timeouts.length, 1);
    assert.equal(timeouts[0].ms, 60 * 1000);
    assert.equal(intervals.length, 1);
    assert.equal(intervals[0].ms, 60 * 60 * 1000);

    svc.onModuleDestroy();
    assert.equal(clearedTimeouts.includes(timeouts[0].h), true);
    assert.equal(clearedIntervals.includes(intervals[0].h), true);
  } finally {
    global.setTimeout = origSetTimeout;
    global.setInterval = origSetInterval;
    global.clearTimeout = origClearTimeout;
    global.clearInterval = origClearInterval;
  }
});

test("项8: 列表与详情返回姓名且批量查询，受限财务工单保留提单人姓名", async () => {
  const normal = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales.id,
      ticketNo: "T-RW-801",
      title: "普通工单",
      originalText: "body",
      execState: "done",
      execSnapshot: makeSnapshot("done"),
      acceptedAt: currentNow,
      acceptedBy: users.admin.id,
      acceptanceKind: "delegate",
      createdAt: currentNow,
      updatedAt: currentNow,
    },
  });
  await prisma.agentTicketMessage.create({
    data: {
      ticketId: normal.id,
      authorId: users.sales2.id,
      kind: "append",
      body: "补充消息",
      clientRequestId: "rw8-msg-1",
      createdAt: currentNow,
    },
  });
  const autoCompleted = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.sales2.id,
      ticketNo: "T-RW-802",
      title: "自动完成工单",
      originalText: "body",
      execState: "done",
      execSnapshot: makeSnapshot("done"),
      acceptedAt: currentNow,
      acceptedBy: null,
      acceptanceKind: "timeout",
      createdAt: currentNow,
      updatedAt: currentNow,
    },
  });
  const fin = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: users.caiwu.id,
      ticketNo: "T-RW-803",
      title: "财务机密标题",
      originalText: "财务机密正文",
      visibility: "finance",
      execState: "building",
      execSnapshot: makeSnapshot("building"),
      createdAt: currentNow,
      updatedAt: currentNow,
    },
  });

  let userFindManyCalls = 0;
  const origUserFindMany = prismaService.user.findMany.bind(prismaService.user);
  prismaService.user.findMany = async (args) => {
    userFindManyCalls += 1;
    return origUserFindMany(args);
  };

  try {
    const listRes = await apiRequest("GET", "/api/v1/business-query/tickets?limit=20", users.admin);
    assert.equal(listRes.status, 200);
    assert.equal(userFindManyCalls, 1, "列表应只批量查询一次用户姓名");
    const byId = new Map(listRes.json.data.items.map((item) => [item.id, item]));
    assert.equal(byId.get(normal.id).requester_name, "张三");
    assert.equal(byId.get(normal.id).accepted_by_name, "王五管理员");
    assert.equal(byId.get(autoCompleted.id).requester_name, "李四");
    assert.equal(byId.get(autoCompleted.id).accepted_by_name, null);
    assert.equal(byId.get(fin.id).requester_name, "赵六财务");
    assert.equal(byId.get(fin.id).redacted, true);

    userFindManyCalls = 0;
    const detailRes = await apiRequest("GET", `/api/v1/business-query/tickets/${normal.id}`, users.admin);
    assert.equal(detailRes.status, 200);
    assert.equal(userFindManyCalls, 1, "详情应只批量查询一次用户姓名");
    assert.equal(detailRes.json.data.requester_name, "张三");
    assert.equal(detailRes.json.data.accepted_by_name, "王五管理员");
    assert.equal(detailRes.json.data.messages[0].author_name, "李四");

    const finDetail = await apiRequest("GET", `/api/v1/business-query/tickets/${fin.id}`, users.admin);
    assert.equal(finDetail.status, 200);
    assert.equal(finDetail.json.data.redacted, true);
    assert.equal(finDetail.json.data.requester_name, "赵六财务");
    assert.deepEqual(finDetail.json.data.messages, []);
  } finally {
    prismaService.user.findMany = origUserFindMany;
  }
});

test("项9: 创建工单与补充说明的 3 个附件按提交顺序返回且幂等按集合比较", async () => {
  const createAtts = await createAttachments(users.sales.id, 3);
  const createReverseIds = createAtts.map((a) => a.id).sort().reverse();

  const createRes = await apiRequest("POST", "/api/v1/business-query/tickets", users.sales, {
    client_request_id: "rw9-create-order",
    text: "附件顺序测试",
    module: "sales",
    attachment_ids: createReverseIds,
  });
  assert.equal(createRes.status, 201);
  const ticketId = createRes.json.data.id;

  const replayCreate = await apiRequest("POST", "/api/v1/business-query/tickets", users.sales, {
    client_request_id: "rw9-create-order",
    text: "附件顺序测试",
    module: "sales",
    attachment_ids: [...createReverseIds].reverse(),
  });
  assert.equal(replayCreate.status, 201);
  assert.equal(replayCreate.json.data.id, ticketId);

  const msgAtts = await createAttachments(users.sales.id, 3);
  const msgReverseIds = msgAtts.map((a) => a.id).sort().reverse();
  const msgRes = await apiRequest("POST", `/api/v1/business-query/tickets/${ticketId}/messages`, users.sales, {
    client_request_id: "rw9-msg-order",
    body: "补充附件顺序",
    attachment_ids: msgReverseIds,
  });
  assert.equal(msgRes.status, 201);

  const replayMsg = await apiRequest("POST", `/api/v1/business-query/tickets/${ticketId}/messages`, users.sales, {
    client_request_id: "rw9-msg-order",
    body: "补充附件顺序",
    attachment_ids: [...msgReverseIds].reverse(),
  });
  assert.equal(replayMsg.status, 201);
  assert.equal(replayMsg.json.data.message_id, msgRes.json.data.message_id);

  const detail = await apiRequest("GET", `/api/v1/business-query/tickets/${ticketId}`, users.sales);
  assert.equal(detail.status, 200);
  assert.deepEqual(
    detail.json.data.attachments.map((a) => a.id),
    createReverseIds,
  );
  assert.deepEqual(
    detail.json.data.messages[0].attachments.map((a) => a.id),
    msgReverseIds,
  );

  const links = await prisma.attachmentLink.findMany({
    where: { entityType: "agent_ticket", entityId: ticketId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  assert.equal(links.length, 3);
  assert.equal(links[1].createdAt.getTime() - links[0].createdAt.getTime(), 1);
  assert.equal(links[2].createdAt.getTime() - links[1].createdAt.getTime(), 1);
});
