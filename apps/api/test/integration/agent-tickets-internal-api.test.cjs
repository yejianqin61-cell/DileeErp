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
const { TICKET_CLOCK } = require("../../dist/modules/agent-tickets/ticket-commands.service.js");
const { ResponseEnvelopeInterceptor } = require("../../dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../dist/platform/http/validation-exception.factory.js");

const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });

let app;
let baseUrl;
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

async function seedTicket(overrides = {}) {
  return prisma.agentTicket.create({
    data: {
      source: "web",
      requesterId: randomUUID(),
      title: "测试工单",
      originalText: "请修复列表排序问题",
      ...overrides,
    },
  });
}

async function seedCommand(ticketId, overrides = {}) {
  return prisma.agentTicketCommand.create({
    data: {
      ticketId,
      type: "submit",
      payload: { text: "请修复列表排序问题", attachments: [] },
      actorId: randomUUID(),
      ...overrides,
    },
  });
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

test("用例1: 插入 submit，领取后确认 T-0065，工单得到编号且命令为 accepted", async () => {
  const ticket = await seedTicket();
  const cmd = await seedCommand(ticket.id);

  const claimRes = await req(
    "POST",
    "/internal/ticket-worker/claim",
    { worker_id: "bot-1", version: "1.0.0", wait_ms: 0 },
    workerHeaders(),
  );
  assert.equal(claimRes.status, 200);
  const claimed = claimRes.json.data.command;
  assert.equal(claimed.command_id, cmd.id);
  assert.equal(claimed.ticket_id, ticket.id);
  assert.equal(claimed.type, "submit");
  assert.equal(claimed.attempt, 1);

  const ackRes = await req(
    "POST",
    `/internal/ticket-worker/commands/${cmd.id}/ack`,
    { status: "accepted", ticket_no: "T-0065", data: { bot_ticket_id: "tk_0065" } },
    workerHeaders(),
  );
  assert.equal(ackRes.status, 200);

  const updatedTicket = await prisma.agentTicket.findUnique({ where: { id: ticket.id } });
  const updatedCmd = await prisma.agentTicketCommand.findUnique({ where: { id: cmd.id } });
  assert.equal(updatedTicket.ticketNo, "T-0065");
  assert.equal(updatedTicket.botTicketId, "tk_0065");
  assert.equal(updatedCmd.state, "accepted");
});

test("用例2: 缺密钥、错密钥、带 x-forwarded-for、服务端未配密钥都返回相同 404", async () => {
  const payload = { worker_id: "bot-1", version: "1.0.0", wait_ms: 0 };

  const missing = await req("POST", "/internal/ticket-worker/claim", payload);
  const wrong = await req("POST", "/internal/ticket-worker/claim", payload, { "x-worker-key": "wrong-key-0123456789abcdef0123456789" });
  const forwarded = await req("POST", "/internal/ticket-worker/claim", payload, workerHeaders({ "x-forwarded-for": "1.2.3.4" }));

  process.env.TICKET_WORKER_KEY = "";
  const unconfigured = await req("POST", "/internal/ticket-worker/claim", payload, workerHeaders());
  process.env.TICKET_WORKER_KEY = "too-short";
  const tooShort = await req("POST", "/internal/ticket-worker/claim", payload, workerHeaders());

  for (const res of [missing, wrong, forwarded, unconfigured, tooShort]) {
    assert.equal(res.status, 404);
    assert.deepEqual(res.json.error, missing.json.error);
  }
});

test("用例3: 20 个并发领取 1 条命令，恰好 1 个得到命令", async () => {
  const ticket = await seedTicket();
  await seedCommand(ticket.id);

  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      req(
        "POST",
        "/internal/ticket-worker/claim",
        { worker_id: `bot-${i}`, version: "1.0.0", wait_ms: 0 },
        workerHeaders(),
      ),
    ),
  );

  assert.ok(results.every((r) => r.status === 200));
  const winners = results.filter((r) => r.json.data.command !== null);
  assert.equal(winners.length, 1);
  assert.equal(winners[0].json.data.command.attempt, 1);
});

test("用例4: 领取后租约过期再领取，得到同一命令且 attempt=2", async () => {
  const ticket = await seedTicket();
  const cmd = await seedCommand(ticket.id);

  const first = await req(
    "POST",
    "/internal/ticket-worker/claim",
    { worker_id: "bot-1", version: "1.0.0", wait_ms: 0 },
    workerHeaders(),
  );
  assert.equal(first.json.data.command.command_id, cmd.id);
  assert.equal(first.json.data.command.attempt, 1);

  currentNow = new Date(currentNow.getTime() + 61_000);
  const second = await req(
    "POST",
    "/internal/ticket-worker/claim",
    { worker_id: "bot-2", version: "1.0.0", wait_ms: 0 },
    workerHeaders(),
  );
  assert.equal(second.json.data.command.command_id, cmd.id);
  assert.equal(second.json.data.command.attempt, 2);
});

test("用例5: 同工单两条命令按顺序阻塞；另一工单的命令可领取", async () => {
  const t1 = await seedTicket({ title: "工单1" });
  const t2 = await seedTicket({ title: "工单2" });
  const c1 = await seedCommand(t1.id, { type: "submit" });
  const c2 = await seedCommand(t1.id, { type: "append", payload: { text: "补充", message_id: randomUUID(), attachments: [] } });
  const c3 = await seedCommand(t2.id, { type: "submit" });

  const r1 = await req("POST", "/internal/ticket-worker/claim", { worker_id: "bot-1", version: "1.0.0", wait_ms: 0 }, workerHeaders());
  assert.equal(r1.json.data.command.command_id, c1.id);

  const r2 = await req("POST", "/internal/ticket-worker/claim", { worker_id: "bot-1", version: "1.0.0", wait_ms: 0 }, workerHeaders());
  assert.equal(r2.json.data.command.command_id, c3.id);

  const r3 = await req("POST", "/internal/ticket-worker/claim", { worker_id: "bot-1", version: "1.0.0", wait_ms: 0 }, workerHeaders());
  assert.equal(r3.json.data.command, null);

  await req(
    "POST",
    `/internal/ticket-worker/commands/${c1.id}/ack`,
    { status: "accepted", ticket_no: "T-0101", data: { bot_ticket_id: "tk_0101" } },
    workerHeaders(),
  );

  const r4 = await req("POST", "/internal/ticket-worker/claim", { worker_id: "bot-1", version: "1.0.0", wait_ms: 0 }, workerHeaders());
  assert.equal(r4.json.data.command.command_id, c2.id);
});

test("用例6: 相同确认两次返回 200；不同确认返回 409", async () => {
  const ticket = await seedTicket();
  const cmd = await seedCommand(ticket.id);
  await req("POST", "/internal/ticket-worker/claim", { worker_id: "bot-1", version: "1.0.0", wait_ms: 0 }, workerHeaders());

  const body = { status: "accepted", ticket_no: "T-0066", data: { bot_ticket_id: "tk_0066" } };
  const ack1 = await req("POST", `/internal/ticket-worker/commands/${cmd.id}/ack`, body, workerHeaders());
  const ack2 = await req("POST", `/internal/ticket-worker/commands/${cmd.id}/ack`, body, workerHeaders());
  const ack3 = await req(
    "POST",
    `/internal/ticket-worker/commands/${cmd.id}/ack`,
    { status: "accepted", ticket_no: "T-0067", data: { bot_ticket_id: "tk_0067" } },
    workerHeaders(),
  );

  assert.equal(ack1.status, 200);
  assert.equal(ack2.status, 200);
  assert.equal(ack3.status, 409);
  assert.equal(ack3.json.error.code, "COMMAND_ALREADY_SETTLED");
});

test("用例7: 事件 1、2 重发，再发 3，事件表 3 行，last_seq=3，duplicates 正确", async () => {
  const ticket = await seedTicket();
  const baseEvent = (seq, state) => ({
    bot_ticket_id: "tk_0070",
    web_ticket_id: ticket.id,
    ticket_no: "T-0070",
    seq,
    type: "snapshot",
    at: "2026-12-30T10:00:00.000Z",
    data: { state, turns_count: 1, original_text: "测试", created_at: "2026-12-30T10:00:00.000Z", updated_at: "2026-12-30T10:00:00.000Z" },
  });

  const res1 = await req("POST", "/internal/ticket-worker/events", { events: [baseEvent(1, "received"), baseEvent(2, "queued")] }, workerHeaders());
  assert.equal(res1.status, 200);
  assert.deepEqual(res1.json.data, { accepted: 2, duplicates: 0, behind: [] });

  const res2 = await req("POST", "/internal/ticket-worker/events", { events: [baseEvent(1, "received"), baseEvent(2, "queued"), baseEvent(3, "building")] }, workerHeaders());
  assert.equal(res2.status, 200);
  assert.deepEqual(res2.json.data, { accepted: 1, duplicates: 2, behind: [] });

  const count = await prisma.agentTicketEvent.count({ where: { ticketId: ticket.id } });
  const updated = await prisma.agentTicket.findUnique({ where: { id: ticket.id } });
  assert.equal(count, 3);
  assert.equal(updated.lastSeq, 3);
  assert.equal(updated.execState, "building");
});

test("用例8: 先收 seq 3 再收 seq 2，投影保持 3 的内容且两行都保存", async () => {
  const ticket = await seedTicket();
  const ev3 = {
    bot_ticket_id: "tk_0080",
    web_ticket_id: ticket.id,
    ticket_no: "T-0080",
    seq: 3,
    type: "snapshot",
    at: "2026-12-30T10:03:00.000Z",
    data: { state: "done", turns_count: 1, deploy: { ok: true, release: "sha3", at: "2026-12-30T10:03:00.000Z" } },
  };
  const ev2 = {
    bot_ticket_id: "tk_0080",
    web_ticket_id: ticket.id,
    ticket_no: "T-0080",
    seq: 2,
    type: "snapshot",
    at: "2026-12-30T10:02:00.000Z",
    data: { state: "building", turns_count: 1 },
  };

  await req("POST", "/internal/ticket-worker/events", { events: [ev3] }, workerHeaders());
  await req("POST", "/internal/ticket-worker/events", { events: [ev2] }, workerHeaders());

  const count = await prisma.agentTicketEvent.count({ where: { ticketId: ticket.id } });
  const updated = await prisma.agentTicket.findUnique({ where: { id: ticket.id } });
  assert.equal(count, 2);
  assert.equal(updated.lastSeq, 3);
  assert.equal(updated.execState, "done");
  assert.equal(updated.liveRelease, "sha3");
});

test("用例9: 导入 3 张两次，第二次 created=0，行数不变", async () => {
  const payload = {
    tickets: [1, 2, 3].map((i) => ({
      bot_ticket_id: `tk_imp_${i}`,
      ticket_no: `T-900${i}`,
      last_seq: 1,
      turns: [{ text: `需求 ${i}`, at: "2026-12-30T09:00:00.000Z", kind: "request" }],
      snapshot: {
        state: i === 1 ? "done" : "building",
        turns_count: 1,
        original_text: `需求 ${i}`,
        created_at: "2026-12-30T09:00:00.000Z",
        updated_at: "2026-12-30T09:30:00.000Z",
        deploy: i === 1 ? { ok: true, release: "rel-1", at: "2026-12-30T09:30:00.000Z" } : null,
      },
    })),
  };

  const first = await req("POST", "/internal/ticket-worker/import", payload, workerHeaders());
  assert.equal(first.status, 200);
  assert.equal(first.json.data.created, 3);

  const countAfterFirst = await prisma.agentTicket.count();
  const second = await req("POST", "/internal/ticket-worker/import", payload, workerHeaders());
  assert.equal(second.status, 200);
  assert.equal(second.json.data.created, 0);

  const countAfterSecond = await prisma.agentTicket.count();
  assert.equal(countAfterSecond, countAfterFirst);
});

test("附加: 心跳、事件先到编号冲突、submit 拒绝、cancel 接受、turns 增加清空验收、revert_of 回写", async () => {
  const hb = await req(
    "POST",
    "/internal/ticket-worker/heartbeat",
    { worker_id: "bot-1", version: "1.0.0", queue_length: 2, current_ticket_no: "T-0001" },
    workerHeaders(),
  );
  assert.equal(hb.status, 200);
  const workerRow = await prisma.agentTicketWorker.findUnique({ where: { workerId: "bot-1" } });
  assert.equal(workerRow.queueLength, 2);
  assert.equal(workerRow.currentTicketNo, "T-0001");

  const tCancel = await seedTicket();
  const cCancel = await seedCommand(tCancel.id, { type: "cancel", payload: {} });
  await req("POST", "/internal/ticket-worker/claim", { worker_id: "bot-1", version: "1.0.0", wait_ms: 0 }, workerHeaders());
  await req("POST", `/internal/ticket-worker/commands/${cCancel.id}/ack`, { status: "accepted" }, workerHeaders());
  const cancelled = await prisma.agentTicket.findUnique({ where: { id: tCancel.id } });
  assert.ok(cancelled.cancelledAt);

  const tReject = await seedTicket();
  const cReject = await seedCommand(tReject.id, { type: "submit", payload: { text: "bad", attachments: [] } });
  await req("POST", "/internal/ticket-worker/claim", { worker_id: "bot-1", version: "1.0.0", wait_ms: 0 }, workerHeaders());
  await req("POST", `/internal/ticket-worker/commands/${cReject.id}/ack`, { status: "rejected", code: "INVALID_PAYLOAD", message: "缺少必要字段" }, workerHeaders());
  const rejected = await prisma.agentTicket.findUnique({ where: { id: tReject.id } });
  assert.equal(rejected.execState, "failed");
  assert.equal(rejected.execSnapshot.result.summary, "缺少必要字段");

  const tConflict = await seedTicket();
  const cConflict = await seedCommand(tConflict.id);
  await req("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: "tk_ev_first",
      web_ticket_id: tConflict.id,
      ticket_no: "T-0200",
      seq: 1,
      type: "snapshot",
      at: "2026-12-30T10:00:00.000Z",
      data: { state: "received", turns_count: 1 },
    }],
  }, workerHeaders());
  await req("POST", "/internal/ticket-worker/claim", { worker_id: "bot-1", version: "1.0.0", wait_ms: 0 }, workerHeaders());
  const conflictAck = await req(
    "POST",
    `/internal/ticket-worker/commands/${cConflict.id}/ack`,
    { status: "accepted", ticket_no: "T-0201", data: { bot_ticket_id: "tk_ev_first" } },
    workerHeaders(),
  );
  assert.equal(conflictAck.status, 409);
  assert.equal(conflictAck.json.error.code, "TICKET_IDENTITY_CONFLICT");

  const tTarget = await seedTicket({ botTicketId: "tk_target", ticketNo: "T-0300", execState: "done", liveAt: new Date("2026-12-30T09:00:00.000Z"), liveRelease: "sha-old", acceptedAt: new Date("2026-12-30T09:30:00.000Z"), acceptedBy: randomUUID(), acceptanceKind: "user", lastSeq: 1 });
  await req("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: "tk_target",
      web_ticket_id: tTarget.id,
      ticket_no: "T-0300",
      seq: 2,
      type: "snapshot",
      at: "2026-12-30T10:00:00.000Z",
      data: { state: "queued", turns_count: 2 },
    }],
  }, workerHeaders());
  const reopened = await prisma.agentTicket.findUnique({ where: { id: tTarget.id } });
  assert.equal(reopened.acceptedAt, null);
  assert.equal(reopened.acceptedBy, null);
  assert.equal(reopened.acceptanceKind, null);
  assert.equal(reopened.liveAt, null);
  assert.equal(reopened.liveRelease, null);

  await req("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: "tk_rev",
      web_ticket_id: null,
      ticket_no: "T-0301",
      seq: 1,
      type: "snapshot",
      at: "2026-12-30T10:00:00.000Z",
      data: { state: "gated", turns_count: 1, revert_of: "T-0300", original_text: "撤销 T-0300" },
    }],
  }, workerHeaders());
  const targetAfterRevert = await prisma.agentTicket.findUnique({ where: { id: tTarget.id } });
  assert.equal(targetAfterRevert.revertedByTicketNo, "T-0301");
});
