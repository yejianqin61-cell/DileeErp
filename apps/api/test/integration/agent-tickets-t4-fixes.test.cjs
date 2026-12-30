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
const WORKER_KEY = "t4-fix-worker-key-0123456789abcdef-0123456";
process.env.TICKET_WORKER_KEY = WORKER_KEY;

const { AppModule } = require("../../dist/app.module.js");
const { TICKET_CLOCK } = require("../../dist/modules/agent-tickets/ticket-commands.service.js");
const { ResponseEnvelopeInterceptor } = require("../../dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../dist/platform/http/validation-exception.factory.js");

const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });

let app;
let baseUrl;
let currentNow = new Date("2026-12-30T12:00:00.000Z");

async function resetTables() {
  await prisma.agentNotification.deleteMany();
  await prisma.agentTicketEvent.deleteMany();
  await prisma.agentTicketCommand.deleteMany();
  await prisma.agentTicketMessage.deleteMany();
  await prisma.agentTicket.deleteMany();
  await prisma.agentTicketWorker.deleteMany();
}

async function req(method, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-worker-key": WORKER_KEY,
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
});

after(async () => {
  await resetTables();
  await app?.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  currentNow = new Date("2026-12-30T12:00:00.000Z");
  await resetTables();
});

test("T4 修复(1): 两张不同工单并发确认同一 ticket_no 时返回 409 TICKET_IDENTITY_CONFLICT", async () => {
  for (let i = 0; i < 15; i += 1) {
    const ticketNo = `T-CF${String(i).padStart(4, "0")}`;
    const tA = await prisma.agentTicket.create({
      data: { source: "web", requesterId: randomUUID(), title: "a", originalText: "a" },
    });
    const tB = await prisma.agentTicket.create({
      data: { source: "web", requesterId: randomUUID(), title: "b", originalText: "b" },
    });
    const cmdA = await prisma.agentTicketCommand.create({
      data: { ticketId: tA.id, type: "submit", payload: {}, actorId: randomUUID(), state: "leased", attempt: 1, leaseUntil: new Date(currentNow.getTime() + 60_000), leasedBy: "bot-1" },
    });
    const cmdB = await prisma.agentTicketCommand.create({
      data: { ticketId: tB.id, type: "submit", payload: {}, actorId: randomUUID(), state: "leased", attempt: 1, leaseUntil: new Date(currentNow.getTime() + 60_000), leasedBy: "bot-1" },
    });

    const [rA, rB] = await Promise.all([
      req("POST", `/internal/ticket-worker/commands/${cmdA.id}/ack`, {
        status: "accepted",
        ticket_no: ticketNo,
        data: { bot_ticket_id: `tk_a_${i}` },
      }),
      req("POST", `/internal/ticket-worker/commands/${cmdB.id}/ack`, {
        status: "accepted",
        ticket_no: ticketNo,
        data: { bot_ticket_id: `tk_b_${i}` },
      }),
    ]);

    const sorted = [rA, rB].sort((x, y) => x.status - y.status);
    assert.equal(sorted[0].status, 200);
    assert.equal(sorted[1].status, 409);
    assert.equal(sorted[1].json.error.code, "TICKET_IDENTITY_CONFLICT");
  }
});

test("T4 修复(2): revert_confirm 被机器人拒绝时新撤销单标 failed 并记录拒绝原因", async () => {
  const origin = await prisma.agentTicket.create({
    data: { source: "web", requesterId: randomUUID(), title: "origin", originalText: "origin", ticketNo: "T-0100", execState: "done" },
  });
  const revert = await prisma.agentTicket.create({
    data: { source: "web", requesterId: randomUUID(), title: "revert", originalText: "revert", revertOfTicketId: origin.id },
  });
  const cmd = await prisma.agentTicketCommand.create({
    data: {
      ticketId: revert.id,
      type: "revert_confirm",
      payload: { target_ticket_no: "T-0100", preview_main_sha: "abc123" },
      actorId: randomUUID(),
      state: "leased",
      attempt: 1,
      leaseUntil: new Date(currentNow.getTime() + 60_000),
      leasedBy: "bot-1",
    },
  });

  const ackRes = await req("POST", `/internal/ticket-worker/commands/${cmd.id}/ack`, {
    status: "rejected",
    code: "PREVIEW_STALE",
    message: "主干已前进",
  });
  assert.equal(ackRes.status, 200);

  const updated = await prisma.agentTicket.findUnique({ where: { id: revert.id } });
  assert.equal(updated.execState, "failed");
  assert.equal(updated.execSnapshot.state, "failed");
  assert.equal(updated.execSnapshot.result.outcome, "failed");
  assert.equal(updated.execSnapshot.result.summary, "主干已前进");
});

test("T4 修复(2): revert_confirm 被拒绝且已有执行快照时不覆盖", async () => {
  const existingSnapshot = { state: "building", turns_count: 1, result: { summary: "existing" } };
  const revert = await prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: randomUUID(),
      title: "revert-snap",
      originalText: "revert-snap",
      execState: "building",
      execSnapshot: existingSnapshot,
      lastSeq: 1,
    },
  });
  const cmd = await prisma.agentTicketCommand.create({
    data: {
      ticketId: revert.id,
      type: "revert_confirm",
      payload: { target_ticket_no: "T-0101", preview_main_sha: "def456" },
      actorId: randomUUID(),
      state: "leased",
      attempt: 1,
      leaseUntil: new Date(currentNow.getTime() + 60_000),
      leasedBy: "bot-1",
    },
  });

  const ackRes = await req("POST", `/internal/ticket-worker/commands/${cmd.id}/ack`, {
    status: "rejected",
    code: "REVERT_BLOCKED",
    message: "冲突",
  });
  assert.equal(ackRes.status, 200);

  const updated = await prisma.agentTicket.findUnique({ where: { id: revert.id } });
  assert.equal(updated.execState, "building");
  assert.deepEqual(updated.execSnapshot, existingSnapshot);
});
