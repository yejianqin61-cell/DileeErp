require("reflect-metadata");
const assert = require("node:assert/strict");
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
