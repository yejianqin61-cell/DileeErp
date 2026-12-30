require("reflect-metadata");
const assert = require("node:assert/strict");
const http = require("node:http");
const { test, before, after, beforeEach } = require("node:test");
const { randomUUID } = require("node:crypto");
const { Test } = require("@nestjs/testing");
const { ValidationPipe } = require("@nestjs/common");
const { PrismaClient } = require("@prisma/client");
const { requireTestDatabaseUrl } = require("../../../../tests/helpers/test-context.cjs");

const TEST_DATABASE_URL = requireTestDatabaseUrl();
process.env.DATABASE_URL = TEST_DATABASE_URL;
const WORKER_KEY = "test-worker-key-0123456789abcdef-0123456789";
process.env.TICKET_WORKER_KEY = WORKER_KEY;

const { AppModule } = require("../../dist/app.module.js");
const { TICKET_CLOCK, TicketCommandsService } = require("../../dist/modules/agent-tickets/ticket-commands.service.js");
const { resolveDisplayStatus } = require("../../dist/modules/agent-tickets/display-status.js");
const { ResponseEnvelopeInterceptor } = require("../../dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../dist/platform/http/validation-exception.factory.js");

const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });

let app;
let baseUrl;
let commandsService;
let currentNow = new Date("2026-12-30T10:00:00.000Z");

async function resetTables() {
  await prisma.agentNotification.deleteMany();
  await prisma.agentTicketEvent.deleteMany();
  await prisma.agentTicketCommand.deleteMany();
  await prisma.agentTicketMessage.deleteMany();
  await prisma.agentTicket.deleteMany();
  await prisma.agentTicketWorker.deleteMany();
}

async function req(method, path, body, headers = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

function workerHeaders(extra = {}) {
  return { "x-worker-key": WORKER_KEY, ...extra };
}

before(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(TICKET_CLOCK)
    .useValue(() => currentNow)
    .compile();

  app = moduleRef.createNestApplication();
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
  commandsService = moduleRef.get(TicketCommandsService);
});

beforeEach(async () => {
  currentNow = new Date("2026-12-30T10:00:00.000Z");
  process.env.TICKET_WORKER_KEY = WORKER_KEY;
  await resetTables();
});

after(async () => {
  await resetTables();
  await app?.close();
  await prisma.$disconnect();
});

test("反例: 鉴权拒绝空 x-forwarded-for 且要求密钥至少 32 字符", async () => {
  const payload = { worker_id: "bot-1", version: "1.0.0", wait_ms: 0 };
  const emptyXff = await req("POST", "/internal/ticket-worker/claim", payload, workerHeaders({ "x-forwarded-for": "" }));
  assert.equal(emptyXff.status, 404);

  process.env.TICKET_WORKER_KEY = "a".repeat(31);
  const len31 = await req("POST", "/internal/ticket-worker/claim", payload, { "x-worker-key": "a".repeat(31) });
  assert.equal(len31.status, 404);

  process.env.TICKET_WORKER_KEY = "a".repeat(32);
  const len32 = await req("POST", "/internal/ticket-worker/claim", payload, { "x-worker-key": "a".repeat(32) });
  assert.equal(len32.status, 200);
});

test("反例: events 批量含不存在的 web_ticket_id 时整批回滚", async () => {
  const ticket = await prisma.agentTicket.create({
    data: { source: "web", requesterId: randomUUID(), title: "atomic", originalText: "atomic" },
  });

  const res = await req("POST", "/internal/ticket-worker/events", {
    events: [
      {
        bot_ticket_id: "tk_atomic",
        web_ticket_id: ticket.id,
        ticket_no: "T-9101",
        seq: 1,
        type: "snapshot",
        at: "2026-12-30T10:00:00.000Z",
        data: { state: "building", turns_count: 1 },
      },
      {
        bot_ticket_id: "tk_missing",
        web_ticket_id: randomUUID(),
        ticket_no: "T-9102",
        seq: 1,
        type: "snapshot",
        at: "2026-12-30T10:00:00.000Z",
        data: { state: "building", turns_count: 1 },
      },
    ],
  }, workerHeaders());

  assert.equal(res.status, 409);
  assert.equal(res.json.error.code, "TICKET_UNKNOWN");
  assert.equal(await prisma.agentTicketEvent.count(), 0);
  const after = await prisma.agentTicket.findUnique({ where: { id: ticket.id } });
  assert.equal(after.lastSeq, 0);
});

test("反例: 请求参数边界值与非法 ack 载荷返回 400", async () => {
  const ticket = await prisma.agentTicket.create({
    data: { source: "web", requesterId: randomUUID(), title: "dto", originalText: "dto" },
  });
  const cmd = await prisma.agentTicketCommand.create({
    data: {
      ticketId: ticket.id,
      type: "submit",
      payload: { text: "x", attachments: [] },
      actorId: randomUUID(),
      state: "leased",
      attempt: 1,
      leaseUntil: new Date("2026-12-30T10:05:00.000Z"),
    },
  });

  const waitTooBig = await req("POST", "/internal/ticket-worker/claim", { worker_id: "b", version: "1", wait_ms: 20001 }, workerHeaders());
  const waitNeg = await req("POST", "/internal/ticket-worker/claim", { worker_id: "b", version: "1", wait_ms: -1 }, workerHeaders());
  const evEmpty = await req("POST", "/internal/ticket-worker/events", { events: [] }, workerHeaders());
  const ev101 = await req("POST", "/internal/ticket-worker/events", {
    events: Array.from({ length: 101 }, (_, i) => ({
      bot_ticket_id: "tk", web_ticket_id: null, ticket_no: "T-1", seq: i + 1, type: "notice", at: "2026-12-30T10:00:00.000Z", data: { text: "x" },
    })),
  }, workerHeaders());
  const imp51 = await req("POST", "/internal/ticket-worker/import", {
    tickets: Array.from({ length: 51 }, (_, i) => ({
      bot_ticket_id: `tk_${i}`, ticket_no: `T-${i}`, last_seq: 0, turns: [], snapshot: {},
    })),
  }, workerHeaders());
  const ackMissingNo = await req("POST", `/internal/ticket-worker/commands/${cmd.id}/ack`, { status: "accepted", data: { bot_ticket_id: "tk_x" } }, workerHeaders());
  const ackMissingBotId = await req("POST", `/internal/ticket-worker/commands/${cmd.id}/ack`, { status: "accepted", ticket_no: "T-1", data: {} }, workerHeaders());
  const ackBadCode = await req("POST", `/internal/ticket-worker/commands/${cmd.id}/ack`, { status: "rejected", code: "MADE_UP_CODE" }, workerHeaders());

  assert.equal(waitTooBig.status, 400);
  assert.equal(waitNeg.status, 400);
  assert.equal(evEmpty.status, 400);
  assert.equal(ev101.status, 400);
  assert.equal(imp51.status, 400);
  assert.equal(ackMissingNo.status, 400);
  assert.equal(ackMissingNo.json.error.code, "INVALID_PAYLOAD");
  assert.equal(ackMissingBotId.status, 400);
  assert.equal(ackMissingBotId.json.error.code, "INVALID_PAYLOAD");
  assert.equal(ackBadCode.status, 400);
});

test("反例: claim 无断开长等待可被新命令唤醒", async () => {
  const claimPromise = req("POST", "/internal/ticket-worker/claim", {
    worker_id: "bot-wake",
    version: "1.0.0",
    wait_ms: 3000,
  }, workerHeaders());

  const timer = setTimeout(async () => {
    const ticket = await prisma.agentTicket.create({
      data: { source: "web", requesterId: randomUUID(), title: "wake", originalText: "wake" },
    });
    await prisma.agentTicketCommand.create({
      data: { ticketId: ticket.id, type: "submit", payload: { text: "wake", attachments: [] }, actorId: randomUUID() },
    });
    commandsService.notifyCommandAvailable();
  }, 150);

  const res = await claimPromise;
  clearTimeout(timer);
  assert.equal(res.status, 200);
  assert.ok(res.json.data.command);
  assert.equal(res.json.data.command.attempt, 1);
});

test("反例: display-status 边界输入", () => {
  assert.deepEqual(resolveDisplayStatus({ execState: "gated", execSnapshot: null }), { display_status: "deploying", label: "上线中" });
  assert.deepEqual(resolveDisplayStatus({ execState: "gated", execSnapshot: { deploy: { ok: "false" } } }), { display_status: "deploying", label: "上线中" });
  assert.deepEqual(resolveDisplayStatus({ execState: "" }), { display_status: "queued", label: "排队中" });
  assert.deepEqual(resolveDisplayStatus({ execState: "GATED" }), { display_status: "unknown", label: "状态未知" });
  assert.deepEqual(resolveDisplayStatus({ execState: "done", acceptedAt: new Date(0) }), { display_status: "completed", label: "已完成" });
});

test("返工1: 原始 HTTP 客户端长等待中途断开后，新命令仍可被其他客户端立即领取", async () => {
  const parsed = new URL(`${baseUrl}/internal/ticket-worker/claim`);
  const body = JSON.stringify({ worker_id: "bot-drop", version: "1.0.0", wait_ms: 5000 });

  await new Promise((resolve) => {
    const clientReq = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname,
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
        "x-worker-key": WORKER_KEY,
      },
    });
    clientReq.on("error", () => {});
    clientReq.write(body);
    clientReq.end();
    setTimeout(() => {
      clientReq.destroy();
      resolve();
    }, 150);
  });

  await new Promise((resolve) => setTimeout(resolve, 100));

  const ticket = await prisma.agentTicket.create({
    data: { source: "web", requesterId: randomUUID(), title: "after-drop", originalText: "after-drop" },
  });
  const cmd = await prisma.agentTicketCommand.create({
    data: { ticketId: ticket.id, type: "submit", payload: { text: "after-drop", attachments: [] }, actorId: randomUUID() },
  });
  commandsService.notifyCommandAvailable();

  const claimRes = await req("POST", "/internal/ticket-worker/claim", {
    worker_id: "bot-next",
    version: "1.0.0",
    wait_ms: 0,
  }, workerHeaders());

  assert.equal(claimRes.status, 200);
  assert.ok(claimRes.json.data.command, "断开后的客户端不应领走新命令");
  assert.equal(claimRes.json.data.command.command_id, cmd.id);
  assert.equal(claimRes.json.data.command.attempt, 1);
});

test("返工2: 并发 seq=2 与 seq=3 重复 50 轮始终保持 seq=3 且重复事件不刷新 updated_at", async () => {
  for (let round = 0; round < 50; round++) {
    const ticket = await prisma.agentTicket.create({
      data: {
        source: "web",
        requesterId: randomUUID(),
        title: `mono-${round}`,
        originalText: `mono-${round}`,
      },
    });
    const botId = `tk_mono_${round}`;
    const ticketNo = `T-${String(4000 + round).padStart(4, "0")}`;

    const ev2 = {
      bot_ticket_id: botId,
      web_ticket_id: ticket.id,
      ticket_no: ticketNo,
      seq: 2,
      type: "snapshot",
      at: "2026-12-30T10:02:00.000Z",
      data: { state: "building", turns_count: 1 },
    };
    const ev3 = {
      bot_ticket_id: botId,
      web_ticket_id: ticket.id,
      ticket_no: ticketNo,
      seq: 3,
      type: "snapshot",
      at: "2026-12-30T10:03:00.000Z",
      data: { state: "done", turns_count: 1, deploy: { ok: true, release: `sha-${round}`, at: "2026-12-30T10:03:00.000Z" } },
    };

    const [r2, r3] = await Promise.all([
      req("POST", "/internal/ticket-worker/events", { events: [ev2] }, workerHeaders()),
      req("POST", "/internal/ticket-worker/events", { events: [ev3] }, workerHeaders()),
    ]);

    assert.equal(r2.status, 200, `round ${round} seq=2 failed: ${JSON.stringify(r2.json)}`);
    assert.equal(r3.status, 200, `round ${round} seq=3 failed: ${JSON.stringify(r3.json)}`);

    const row = await prisma.agentTicket.findUnique({ where: { id: ticket.id } });
    const eventCount = await prisma.agentTicketEvent.count({ where: { ticketId: ticket.id } });
    assert.equal(eventCount, 2, `round ${round} eventCount`);
    assert.equal(row.lastSeq, 3, `round ${round} lastSeq`);
    assert.equal(row.execState, "done", `round ${round} execState`);
    assert.equal(row.liveRelease, `sha-${round}`, `round ${round} liveRelease`);

    if (round === 0) {
      const beforeDup = row.updatedAt.getTime();
      await new Promise((resolve) => setTimeout(resolve, 25));
      const dupRes = await req("POST", "/internal/ticket-worker/events", { events: [ev3] }, workerHeaders());
      assert.equal(dupRes.status, 200);
      assert.deepEqual(dupRes.json.data, { accepted: 0, duplicates: 1, behind: [] });
      const afterDup = await prisma.agentTicket.findUnique({ where: { id: ticket.id } });
      assert.equal(afterDup.updatedAt.getTime(), beforeDup, "重复事件不得刷新 updated_at");
    }
  }
});

test("返工3: 同一飞书工单与同一导入工单首次并发到达幂等返回 200，真冲突返回 409", async () => {
  const feishu1 = {
    bot_ticket_id: "tk_feishu_race",
    web_ticket_id: null,
    ticket_no: "T-5001",
    seq: 1,
    type: "snapshot",
    at: "2026-12-30T10:00:00.000Z",
    data: { state: "received", turns_count: 1, original_text: "飞书并发测试" },
  };
  const feishu2 = {
    bot_ticket_id: "tk_feishu_race",
    web_ticket_id: null,
    ticket_no: "T-5001",
    seq: 2,
    type: "snapshot",
    at: "2026-12-30T10:01:00.000Z",
    data: { state: "building", turns_count: 1, original_text: "飞书并发测试" },
  };

  const [fr1, fr2] = await Promise.all([
    req("POST", "/internal/ticket-worker/events", { events: [feishu1] }, workerHeaders()),
    req("POST", "/internal/ticket-worker/events", { events: [feishu2] }, workerHeaders()),
  ]);
  assert.equal(fr1.status, 200, `feishu1 failed: ${JSON.stringify(fr1.json)}`);
  assert.equal(fr2.status, 200, `feishu2 failed: ${JSON.stringify(fr2.json)}`);
  assert.equal(await prisma.agentTicket.count({ where: { botTicketId: "tk_feishu_race" } }), 1);
  const feishuTicket = await prisma.agentTicket.findUnique({ where: { botTicketId: "tk_feishu_race" } });
  assert.equal(feishuTicket.lastSeq, 2);
  assert.equal(feishuTicket.execState, "building");
  assert.equal(await prisma.agentTicketEvent.count({ where: { ticketId: feishuTicket.id } }), 2);

  const importPayload = {
    tickets: [{
      bot_ticket_id: "tk_imp_race",
      ticket_no: "T-5002",
      last_seq: 1,
      turns: [{ text: "导入并发", at: "2026-12-30T09:00:00.000Z", kind: "request" }],
      snapshot: { state: "done", turns_count: 1, original_text: "导入并发" },
    }],
  };
  const [ir1, ir2] = await Promise.all([
    req("POST", "/internal/ticket-worker/import", importPayload, workerHeaders()),
    req("POST", "/internal/ticket-worker/import", importPayload, workerHeaders()),
  ]);
  assert.equal(ir1.status, 200, `import1 failed: ${JSON.stringify(ir1.json)}`);
  assert.equal(ir2.status, 200, `import2 failed: ${JSON.stringify(ir2.json)}`);
  assert.equal(ir1.json.data.created + ir2.json.data.created, 1);
  assert.equal(await prisma.agentTicket.count({ where: { botTicketId: "tk_imp_race" } }), 1);

  const conflictFeishu = await req("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: "tk_feishu_conflict",
      web_ticket_id: null,
      ticket_no: "T-5001",
      seq: 1,
      type: "snapshot",
      at: "2026-12-30T10:02:00.000Z",
      data: { state: "received", turns_count: 1 },
    }],
  }, workerHeaders());
  assert.equal(conflictFeishu.status, 409);
  assert.equal(conflictFeishu.json.error.code, "TICKET_IDENTITY_CONFLICT");

  const conflictImport = await req("POST", "/internal/ticket-worker/import", {
    tickets: [{
      bot_ticket_id: "tk_imp_conflict",
      ticket_no: "T-5002",
      last_seq: 1,
      turns: [],
      snapshot: { state: "done", turns_count: 1 },
    }],
  }, workerHeaders());
  assert.equal(conflictImport.status, 409);
  assert.equal(conflictImport.json.error.code, "TICKET_IDENTITY_CONFLICT");
});

test("返工4: submit 被拒绝时若已有执行快照(last_seq>0)不得覆盖 exec_state，并发重复 50 轮", async () => {
  for (let round = 0; round < 50; round++) {
    const ticket = await prisma.agentTicket.create({
      data: {
        source: "web",
        requesterId: randomUUID(),
        title: `rej-${round}`,
        originalText: `rej-${round}`,
      },
    });
    const cmd = await prisma.agentTicketCommand.create({
      data: {
        ticketId: ticket.id,
        type: "submit",
        payload: { text: `rej-${round}`, attachments: [] },
        actorId: randomUUID(),
        state: "leased",
        attempt: 1,
        leaseUntil: new Date("2026-12-30T10:05:00.000Z"),
        leasedBy: "bot-1",
      },
    });

    const [evRes, ackRes] = await Promise.all([
      req("POST", "/internal/ticket-worker/events", {
        events: [{
          bot_ticket_id: `tk_rej_${round}`,
          web_ticket_id: ticket.id,
          ticket_no: `T-${String(6000 + round).padStart(4, "0")}`,
          seq: 1,
          type: "snapshot",
          at: "2026-12-30T10:00:00.000Z",
          data: { state: "building", turns_count: 1 },
        }],
      }, workerHeaders()),
      req("POST", `/internal/ticket-worker/commands/${cmd.id}/ack`, {
        status: "rejected",
        code: "INVALID_PAYLOAD",
        message: "拒绝说明",
      }, workerHeaders()),
    ]);

    assert.equal(evRes.status, 200, `round ${round} ev failed`);
    assert.equal(ackRes.status, 200, `round ${round} ack failed`);

    const row = await prisma.agentTicket.findUnique({ where: { id: ticket.id } });
    assert.equal(row.lastSeq, 1, `round ${round} lastSeq`);
    assert.equal(row.execState, "building", `round ${round} execState must stay building`);
  }
});

test("返工5: 飞书工单先收 progress 后收 snapshot 时回填标题与原话，已有非空原话时不改", async () => {
  await req("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: "tk_prog_first",
      web_ticket_id: null,
      ticket_no: "T-7001",
      seq: 1,
      type: "progress",
      at: "2026-12-30T10:00:00.000Z",
      data: { phase: "planning", files_changed: 0 },
    }],
  }, workerHeaders());

  const afterProgress = await prisma.agentTicket.findUnique({ where: { botTicketId: "tk_prog_first" } });
  assert.equal(afterProgress.originalText, "");
  assert.equal(afterProgress.title, "T-7001");

  await req("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: "tk_prog_first",
      web_ticket_id: null,
      ticket_no: "T-7001",
      seq: 2,
      type: "snapshot",
      at: "2026-12-30T10:01:00.000Z",
      data: { state: "building", turns_count: 1, original_text: "请修复导出表格乱码\n补充说明" },
    }],
  }, workerHeaders());

  const afterSnap = await prisma.agentTicket.findUnique({ where: { botTicketId: "tk_prog_first" } });
  assert.equal(afterSnap.originalText, "请修复导出表格乱码\n补充说明");
  assert.equal(afterSnap.title, "请修复导出表格乱码");

  await req("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: "tk_prog_first",
      web_ticket_id: null,
      ticket_no: "T-7001",
      seq: 3,
      type: "snapshot",
      at: "2026-12-30T10:02:00.000Z",
      data: { state: "done", turns_count: 1, original_text: "不应覆盖的新原话" },
    }],
  }, workerHeaders());

  const afterSecondSnap = await prisma.agentTicket.findUnique({ where: { botTicketId: "tk_prog_first" } });
  assert.equal(afterSecondSnap.originalText, "请修复导出表格乱码\n补充说明");
  assert.equal(afterSecondSnap.title, "请修复导出表格乱码");
});
