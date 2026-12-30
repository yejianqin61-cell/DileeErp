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
const WORKER_KEY = "review-worker-key-0123456789abcdef-0123456";
process.env.TICKET_WORKER_KEY = WORKER_KEY;

const { AppModule } = require("../../dist/app.module.js");
const { TICKET_CLOCK, TicketCommandsService } = require("../../dist/modules/agent-tickets/ticket-commands.service.js");
const { ResponseEnvelopeInterceptor } = require("../../dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../dist/platform/http/validation-exception.factory.js");

const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });

let app;
let baseUrl;
let commandsService;
let currentNow = new Date("2026-12-30T12:00:00.000Z");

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
      "x-worker-key": WORKER_KEY,
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

before(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(TICKET_CLOCK)
    .useValue(() => new Date(currentNow.getTime()))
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
  app.useGlobalFilters(new ApiExceptionFilter());
  app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;
  commandsService = moduleRef.get(TicketCommandsService);
});

after(async () => {
  await app?.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  currentNow = new Date("2026-12-30T12:00:00.000Z");
  await resetTables();
});

test("审查反例: 归还租约不会误伤过期后被其他 worker 重领的命令", async () => {
  const ticket = await prisma.agentTicket.create({
    data: { source: "web", requesterId: randomUUID(), title: "lease", originalText: "lease" },
  });
  const cmd = await prisma.agentTicketCommand.create({
    data: { ticketId: ticket.id, type: "submit", payload: {}, actorId: randomUUID() },
  });

  const claimA = await commandsService.claim({ worker_id: "worker-a", version: "1.0.0", wait_ms: 0 });
  assert.ok(claimA.command);
  assert.equal(claimA.command.attempt, 1);

  currentNow = new Date(currentNow.getTime() + 61_000);
  const claimB = await commandsService.claim({ worker_id: "worker-b", version: "1.0.0", wait_ms: 0 });
  assert.ok(claimB.command);
  assert.equal(claimB.command.attempt, 2);

  await commandsService.releaseClaim(claimA.command, "worker-a");

  const after = await prisma.agentTicketCommand.findUnique({ where: { id: cmd.id } });
  assert.equal(after.state, "leased");
  assert.equal(after.leasedBy, "worker-b");
  assert.equal(after.attempt, 2);
});

test("审查反例: 并发跨工单批量事件不产生死锁且投影保持最大 seq", async () => {
  for (let i = 0; i < 30; i++) {
    const botA = `bt_rev_a_${i}`;
    const botB = `bt_rev_b_${i}`;
    const noA = `T-RA${String(i).padStart(4, "0")}`;
    const noB = `T-RB${String(i).padStart(4, "0")}`;
    await req("POST", "/internal/ticket-worker/events", {
      events: [
        { bot_ticket_id: botA, web_ticket_id: null, ticket_no: noA, seq: 1, type: "snapshot", at: "2026-12-30T12:00:01.000Z", data: { state: "queued", turns_count: 1, original_text: "a" } },
        { bot_ticket_id: botB, web_ticket_id: null, ticket_no: noB, seq: 1, type: "snapshot", at: "2026-12-30T12:00:01.000Z", data: { state: "queued", turns_count: 1, original_text: "b" } },
      ],
    });
    const [r1, r2] = await Promise.all([
      req("POST", "/internal/ticket-worker/events", {
        events: [
          { bot_ticket_id: botA, web_ticket_id: null, ticket_no: noA, seq: 2, type: "snapshot", at: "2026-12-30T12:00:02.000Z", data: { state: "building", turns_count: 1, original_text: "a" } },
          { bot_ticket_id: botB, web_ticket_id: null, ticket_no: noB, seq: 2, type: "snapshot", at: "2026-12-30T12:00:02.000Z", data: { state: "building", turns_count: 1, original_text: "b" } },
        ],
      }),
      req("POST", "/internal/ticket-worker/events", {
        events: [
          { bot_ticket_id: botB, web_ticket_id: null, ticket_no: noB, seq: 3, type: "snapshot", at: "2026-12-30T12:00:03.000Z", data: { state: "done", turns_count: 1, original_text: "b", deploy: { ok: true } } },
          { bot_ticket_id: botA, web_ticket_id: null, ticket_no: noA, seq: 3, type: "snapshot", at: "2026-12-30T12:00:03.000Z", data: { state: "done", turns_count: 1, original_text: "a", deploy: { ok: true } } },
        ],
      }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const a = await prisma.agentTicket.findUnique({ where: { botTicketId: botA } });
    const b = await prisma.agentTicket.findUnique({ where: { botTicketId: botB } });
    assert.equal(a.lastSeq, 3);
    assert.equal(a.execState, "done");
    assert.equal(b.lastSeq, 3);
    assert.equal(b.execState, "done");
  }
});

test("审查反例: 并发首次到达同一 bot_ticket_id 但不同 ticket_no 时恰好一条 200 一条 409", async () => {
  for (let i = 0; i < 20; i++) {
    const botId = `bt_rev_c_${i}`;
    const [r1, r2] = await Promise.all([
      req("POST", "/internal/ticket-worker/events", {
        events: [{ bot_ticket_id: botId, web_ticket_id: null, ticket_no: `T-RC1${String(i).padStart(3, "0")}`, seq: 1, type: "snapshot", at: "2026-12-30T12:00:01.000Z", data: { state: "queued", turns_count: 1, original_text: "x" } }],
      }),
      req("POST", "/internal/ticket-worker/events", {
        events: [{ bot_ticket_id: botId, web_ticket_id: null, ticket_no: `T-RC2${String(i).padStart(3, "0")}`, seq: 1, type: "snapshot", at: "2026-12-30T12:00:01.000Z", data: { state: "queued", turns_count: 1, original_text: "y" } }],
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const count = await prisma.agentTicket.count({ where: { botTicketId: botId } });
    assert.equal(count, 1);
  }
});

test("审查反例: 断开的长等待在唤醒后等待片刻仍不得领走命令", async () => {
  const parsed = new URL(`${baseUrl}/internal/ticket-worker/claim`);
  const body = JSON.stringify({ worker_id: "ghost-waiter", version: "1.0.0", wait_ms: 5000 });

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
    }, 100);
  });

  await new Promise((resolve) => setTimeout(resolve, 100));

  const ticket = await prisma.agentTicket.create({
    data: { source: "web", requesterId: randomUUID(), title: "after-ghost", originalText: "after-ghost" },
  });
  const cmd = await prisma.agentTicketCommand.create({
    data: { ticketId: ticket.id, type: "submit", payload: {}, actorId: randomUUID() },
  });
  commandsService.notifyCommandAvailable();
  await new Promise((resolve) => setTimeout(resolve, 150));

  const after = await prisma.agentTicketCommand.findUnique({ where: { id: cmd.id } });
  assert.equal(after.state, "pending");
  assert.equal(after.leasedBy, null);
});
