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

const TEST_DATABASE_URL = requireTestDatabaseUrl();
process.env.DATABASE_URL = TEST_DATABASE_URL;
const WORKER_KEY = "t8-rework-adv-worker-key-0123456789abcdef";
process.env.TICKET_WORKER_KEY = WORKER_KEY;
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t8-rework-adv-att-"));
process.env.ATTACHMENT_STORAGE_PATH = attachmentDir;

const { AppModule } = require("../../dist/app.module.js");
const { TICKET_CLOCK } = require("../../dist/modules/agent-tickets/ticket-commands.service.js");
const { ResponseEnvelopeInterceptor } = require("../../dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../dist/platform/http/validation-exception.factory.js");
const { installBigIntJson } = require("../../dist/platform/http/bigint-json.js");
installBigIntJson();

const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });

let app;
let baseUrl;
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
      name: `t8ra_${key}`,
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
  const username = `t8ra_${label}_${id.slice(0, 8)}`;
  await prisma.user.create({
    data: {
      id,
      username,
      displayName: `ReworkAdv ${label}`,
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
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}

async function workerReq(method, path, body) {
  return req(method, path, body, { headers: { "x-worker-key": WORKER_KEY } });
}

async function createAndAcceptTicket(cookie, ticketNo, botTicketId, overrides = {}) {
  const createKey = overrides.client_request_id ?? `req-${randomUUID().slice(0, 12)}`;
  const created = await req("POST", "/business-query/tickets", {
    client_request_id: createKey,
    text: overrides.text ?? `工单 ${ticketNo}`,
    title: overrides.title,
    module: overrides.module ?? "sales",
    page_path: overrides.page_path,
    finance_related: overrides.finance_related,
    attachment_ids: overrides.attachment_ids,
  }, { cookie });
  assert.equal(created.status, 201);
  const ticketId = created.json.data.id;

  const claim = await workerReq("POST", "/internal/ticket-worker/claim", {
    worker_id: "bot-adv",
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

  users.laoban = await createUserWithRoles("laoban", ["laoban"]);
  users.caiwu = await createUserWithRoles("caiwu", ["caiwu"]);
  users.admin = await createUserWithRoles("admin", ["administrator"]);
  users.sales = await createUserWithRoles("sales", ["sales"]);
  users.otherSales = await createUserWithRoles("other_sales", ["sales"]);
});

beforeEach(async () => {
  currentNow = new Date("2026-12-30T12:00:00.000Z");
  await resetTicketTables();
});

after(async () => {
  await resetTicketTables();
  if (createdAttachmentIds.length > 0) {
    await prisma.attachment.deleteMany({ where: { id: { in: createdAttachmentIds } } });
  }
  if (createdUserIds.length > 0) {
    await prisma.session.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.userRole.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  if (createdRoleIds.length > 0) {
    await prisma.role.deleteMany({ where: { id: { in: createdRoleIds } } });
  }
  if (app) await app.close();
  await prisma.$disconnect();
  rmSync(attachmentDir, { recursive: true, force: true });
});

test("反例1: 同一工单并发执行公开写入、内部事件(含 revert_of)与 ack 不发生死锁或 500", async () => {
  const target = await createAndAcceptTicket(users.sales.cookie, "T-5001", "tk_5001", {
    snapshot: { state: "done", turns_count: 1, original_text: "目标工单", deploy: { ok: true, rolled_back: false, release: "sha1", failure: null, warning: null, at: currentNow.toISOString() } },
  });
  const revert = await createAndAcceptTicket(users.sales.cookie, "T-5002", "tk_5002", {
    snapshot: { state: "building", turns_count: 1, original_text: "撤销工单", revert_of: "T-5001" },
  });

  const actionRes = await req("POST", `/business-query/tickets/${target.ticketId}/actions`, {
    client_request_id: "adv-act-cancel-1",
    action: "revert_preview",
  }, { cookie: users.sales.cookie });
  assert.equal(actionRes.status, 200);

  const claim = await workerReq("POST", "/internal/ticket-worker/claim", {
    worker_id: "bot-adv",
    version: "1.0.0",
    wait_ms: 0,
  });
  const leasedCmdId = claim.json.data.command.command_id;

  const results = await Promise.all([
    req("POST", `/business-query/tickets/${target.ticketId}/messages`, {
      client_request_id: "adv-msg-race-1",
      body: "并发补充 1",
    }, { cookie: users.sales.cookie }),
    req("POST", `/business-query/tickets/${target.ticketId}/acceptance`, {
      client_request_id: "adv-acc-race-1",
      verdict: "ok",
    }, { cookie: users.sales.cookie }),
    workerReq("POST", `/internal/ticket-worker/commands/${leasedCmdId}/ack`, {
      status: "accepted",
      data: { main_sha: "abc123", merges: [], files: [], later_overlaps: [], touches_database: false, already_reverted_by: null },
    }),
    workerReq("POST", "/internal/ticket-worker/events", {
      events: [{
        bot_ticket_id: revert.botTicketId,
        web_ticket_id: revert.ticketId,
        ticket_no: revert.ticketNo,
        seq: 2,
        type: "snapshot",
        at: new Date(currentNow.getTime() + 1000).toISOString(),
        data: { state: "done", turns_count: 1, original_text: "撤销工单", revert_of: "T-5001" },
      }],
    }),
  ]);

  for (const r of results) {
    assert.ok([200, 201, 409].includes(r.status), `unexpected status ${r.status}: ${r.text}`);
  }
  const updatedTarget = await prisma.agentTicket.findUnique({ where: { id: target.ticketId } });
  assert.equal(updatedTarget.revertedByTicketNo, "T-5002");
});

test("反例2: 命令被 rejected 后 ACTION_PENDING 与 FEEDBACK_PENDING 均立即解除", async () => {
  const doneTicket = await createAndAcceptTicket(users.sales.cookie, "T-5011", "tk_5011", {
    snapshot: { state: "done", turns_count: 1, original_text: "待验收工单" },
  });

  const appendRes = await req("POST", `/business-query/tickets/${doneTicket.ticketId}/messages`, {
    client_request_id: "adv-fb-reject-1",
    body: "临时补充",
  }, { cookie: users.sales.cookie });
  assert.equal(appendRes.status, 201);

  const blocked = await req("POST", `/business-query/tickets/${doneTicket.ticketId}/acceptance`, {
    client_request_id: "adv-acc-blocked-1",
    verdict: "ok",
  }, { cookie: users.sales.cookie });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.error.code, "FEEDBACK_PENDING");

  const detailBefore = await req("GET", `/business-query/tickets/${doneTicket.ticketId}`, undefined, { cookie: users.sales.cookie });
  assert.equal(detailBefore.json.data.pending_commands.length, 1);
  assert.equal(detailBefore.json.data.actions.includes("accept"), false);

  const claim1 = await workerReq("POST", "/internal/ticket-worker/claim", {
    worker_id: "bot-adv",
    version: "1.0.0",
    wait_ms: 0,
  });
  const ack1 = await workerReq("POST", `/internal/ticket-worker/commands/${claim1.json.data.command.command_id}/ack`, {
    status: "rejected",
    code: "INVALID_STATE",
    message: "机器人拒绝补充",
  });
  assert.equal(ack1.status, 200);

  const detailAfter = await req("GET", `/business-query/tickets/${doneTicket.ticketId}`, undefined, { cookie: users.sales.cookie });
  assert.deepEqual(detailAfter.json.data.pending_commands, []);
  assert.equal(detailAfter.json.data.actions.includes("accept"), true);

  const accepted = await req("POST", `/business-query/tickets/${doneTicket.ticketId}/acceptance`, {
    client_request_id: "adv-acc-after-reject-1",
    verdict: "ok",
  }, { cookie: users.sales.cookie });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.json.data.display_status, "completed");

  const buildingTicket = await createAndAcceptTicket(users.sales.cookie, "T-5012", "tk_5012", {
    snapshot: { state: "building", turns_count: 1, original_text: "执行中工单" },
  });
  const kill1 = await req("POST", `/business-query/tickets/${buildingTicket.ticketId}/actions`, {
    client_request_id: "adv-kill-1",
    action: "kill",
  }, { cookie: users.sales.cookie });
  assert.equal(kill1.status, 200);

  const kill2 = await req("POST", `/business-query/tickets/${buildingTicket.ticketId}/actions`, {
    client_request_id: "adv-kill-2",
    action: "kill",
  }, { cookie: users.sales.cookie });
  assert.equal(kill2.status, 409);
  assert.equal(kill2.json.error.code, "ACTION_PENDING");

  const claim2 = await workerReq("POST", "/internal/ticket-worker/claim", {
    worker_id: "bot-adv",
    version: "1.0.0",
    wait_ms: 0,
  });
  const ack2 = await workerReq("POST", `/internal/ticket-worker/commands/${claim2.json.data.command.command_id}/ack`, {
    status: "rejected",
    code: "NOT_ACTIVE",
    message: "未在运行",
  });
  assert.equal(ack2.status, 200);

  const kill3 = await req("POST", `/business-query/tickets/${buildingTicket.ticketId}/actions`, {
    client_request_id: "adv-kill-3",
    action: "kill",
  }, { cookie: users.sales.cookie });
  assert.equal(kill3.status, 200);
});

test("反例3: sameContent 快照判断不误吞 watch 或 result 的真实变化", async () => {
  const t1 = new Date("2026-12-30T12:00:00.000Z");
  const t2 = new Date("2026-12-30T12:01:00.000Z");
  const t3 = new Date("2026-12-30T12:02:00.000Z");
  const t4 = new Date("2026-12-30T12:03:00.000Z");
  const t5 = new Date("2026-12-30T12:04:00.000Z");

  currentNow = t1;
  const ticket = await createAndAcceptTicket(users.sales.cookie, "T-5021", "tk_5021", {
    snapshot: { state: "building", turns_count: 1, original_text: "测试", updated_at: t1.toISOString(), watch: null, result: null },
  });
  const row1 = await prisma.agentTicket.findUnique({ where: { id: ticket.ticketId } });

  currentNow = t2;
  await workerReq("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: ticket.botTicketId,
      web_ticket_id: ticket.ticketId,
      ticket_no: ticket.ticketNo,
      seq: 2,
      type: "snapshot",
      at: t2.toISOString(),
      data: { state: "building", turns_count: 1, original_text: "测试", updated_at: t2.toISOString(), watch: null, result: null },
    }],
  });
  const row2 = await prisma.agentTicket.findUnique({ where: { id: ticket.ticketId } });
  assert.equal(row2.lastSeq, 2);
  assert.equal(row2.updatedAt.getTime(), row1.updatedAt.getTime());

  currentNow = t3;
  await workerReq("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: ticket.botTicketId,
      web_ticket_id: ticket.ticketId,
      ticket_no: ticket.ticketNo,
      seq: 3,
      type: "snapshot",
      at: t3.toISOString(),
      data: { state: "building", turns_count: 1, original_text: "测试", updated_at: t3.toISOString(), watch: { asked_at: t3.toISOString(), detail: "疑似卡住", decided: null }, result: null },
    }],
  });
  const row3 = await prisma.agentTicket.findUnique({ where: { id: ticket.ticketId } });
  assert.equal(row3.lastSeq, 3);
  assert.ok(row3.updatedAt.getTime() > row2.updatedAt.getTime());
  assert.equal(row3.execSnapshot.watch.detail, "疑似卡住");

  currentNow = t4;
  await workerReq("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: ticket.botTicketId,
      web_ticket_id: ticket.ticketId,
      ticket_no: ticket.ticketNo,
      seq: 4,
      type: "snapshot",
      at: t4.toISOString(),
      data: { state: "building", turns_count: 1, original_text: "测试", updated_at: t4.toISOString(), watch: { asked_at: t3.toISOString(), detail: "疑似卡住", decided: "continue" }, result: null },
    }],
  });
  const row4 = await prisma.agentTicket.findUnique({ where: { id: ticket.ticketId } });
  assert.equal(row4.lastSeq, 4);
  assert.ok(row4.updatedAt.getTime() > row3.updatedAt.getTime());

  currentNow = t5;
  await workerReq("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: ticket.botTicketId,
      web_ticket_id: ticket.ticketId,
      ticket_no: ticket.ticketNo,
      seq: 5,
      type: "snapshot",
      at: t5.toISOString(),
      data: { state: "building", turns_count: 1, original_text: "测试", updated_at: t4.toISOString(), watch: { asked_at: t3.toISOString(), detail: "疑似卡住", decided: "continue" }, result: { summary: "更新说明" } },
    }],
  });
  const row5 = await prisma.agentTicket.findUnique({ where: { id: ticket.ticketId } });
  assert.equal(row5.lastSeq, 5);
  assert.ok(row5.updatedAt.getTime() > row4.updatedAt.getTime());
});

test("反例4: summary.action_required 预筛选与 scope=action_required 列表在全部角色下数量一致", async () => {
  await createAndAcceptTicket(users.sales.cookie, "T-5031", "tk_5031", {
    snapshot: { state: "building", turns_count: 1, watch: { asked_at: currentNow.toISOString(), detail: "卡住", decided: null } },
  });
  await createAndAcceptTicket(users.sales.cookie, "T-5032", "tk_5032", {
    snapshot: { state: "building", turns_count: 1, watch: { asked_at: currentNow.toISOString(), detail: "已处理", decided: "continue" } },
  });
  await createAndAcceptTicket(users.sales.cookie, "T-5033", "tk_5033", {
    snapshot: { state: "gated", turns_count: 1, deploy: { ok: false, rolled_back: false, release: "s1", failure: "boom", warning: null, at: currentNow.toISOString() } },
  });
  await createAndAcceptTicket(users.sales.cookie, "T-5034", "tk_5034", {
    snapshot: { state: "gated", turns_count: 1, deploy: { ok: true, rolled_back: false, release: "s2", failure: null, warning: null, at: currentNow.toISOString() } },
  });
  await createAndAcceptTicket(users.caiwu.cookie, "T-5035", "tk_5035", {
    finance_related: true,
    snapshot: { state: "needs_info", turns_count: 1 },
  });
  await createAndAcceptTicket(users.caiwu.cookie, "T-5036", "tk_5036", {
    finance_related: true,
    snapshot: { state: "building", turns_count: 1, watch: { asked_at: currentNow.toISOString(), detail: "财务卡住", decided: null } },
  });

  for (const [name, u] of Object.entries(users)) {
    const summary = await req("GET", "/business-query/tickets/summary", undefined, { cookie: u.cookie });
    const list = await req("GET", "/business-query/tickets?scope=action_required&limit=50", undefined, { cookie: u.cookie });
    assert.equal(summary.status, 200);
    assert.equal(list.status, 200);
    assert.equal(
      summary.json.data.action_required,
      list.json.data.items.length,
      `role ${name}: summary=${summary.json.data.action_required} list=${list.json.data.items.length}`,
    );
  }

  const salesSummary = await req("GET", "/business-query/tickets/summary", undefined, { cookie: users.sales.cookie });
  assert.equal(salesSummary.json.data.action_required, 2);
  const adminSummary = await req("GET", "/business-query/tickets/summary", undefined, { cookie: users.admin.cookie });
  assert.equal(adminSummary.json.data.action_required, 3);
  const otherSummary = await req("GET", "/business-query/tickets/summary", undefined, { cookie: users.otherSales.cookie });
  assert.equal(otherSummary.json.data.action_required, 0);
});

test("反例5: 管理员读财务工单的 pending_commands、命令结果与预览均不泄露正文标记", async () => {
  const marker = "FIN_SECRET_987654_DO_NOT_LEAK";
  const attId = randomUUID();
  await prisma.attachment.create({
    data: {
      id: attId,
      fileName: `${marker}.pdf`,
      mimeType: "application/pdf",
      fileSize: BigInt(12),
      storageKey: `${attId}.pdf`,
      sha256: createHash("sha256").update("fake").digest("hex"),
      createdBy: users.caiwu.id,
      updatedBy: users.caiwu.id,
    },
  });
  createdAttachmentIds.push(attId);

  const fin = await createAndAcceptTicket(users.caiwu.cookie, "T-5041", "tk_5041", {
    finance_related: true,
    text: `正文含 ${marker}`,
    title: `标题含 ${marker}`,
    page_path: `/finance/${marker}`,
    attachment_ids: [attId],
    snapshot: {
      state: "done",
      turns_count: 1,
      original_text: `快照含 ${marker}`,
      watch: { asked_at: currentNow.toISOString(), detail: `watch含 ${marker}`, decided: null },
      result: { outcome: "completed", summary: `结果含 ${marker}`, duration_ms: 10, at: currentNow.toISOString() },
      deploy: { ok: true, rolled_back: false, release: "sha9", failure: `失败含 ${marker}`, warning: `警告含 ${marker}`, at: currentNow.toISOString() },
    },
  });

  await workerReq("POST", "/internal/ticket-worker/events", {
    events: [{
      bot_ticket_id: fin.botTicketId,
      web_ticket_id: fin.ticketId,
      ticket_no: fin.ticketNo,
      seq: 2,
      type: "notice",
      at: currentNow.toISOString(),
      data: { text: `通知含 ${marker}` },
    }],
  });

  const appendRes = await req("POST", `/business-query/tickets/${fin.ticketId}/messages`, {
    client_request_id: "adv-fin-msg-1",
    body: `补充含 ${marker}`,
  }, { cookie: users.caiwu.cookie });
  assert.equal(appendRes.status, 201);
  const appendCmdId = appendRes.json.data.command_id;

  const previewRes = await req("POST", `/business-query/tickets/${fin.ticketId}/actions`, {
    client_request_id: "adv-fin-prev-1",
    action: "revert_preview",
  }, { cookie: users.caiwu.cookie });
  assert.equal(previewRes.status, 200);
  const previewCmdId = previewRes.json.data.command_id;

  const detail = await req("GET", `/business-query/tickets/${fin.ticketId}`, undefined, { cookie: users.admin.cookie });
  assert.equal(detail.status, 200);
  assert.equal(detail.text.includes(marker), false);
  assert.equal(detail.json.data.pending_commands.length, 2);
  for (const item of detail.json.data.pending_commands) {
    assert.deepEqual(Object.keys(item).sort(), ["command_id", "created_at", "type"]);
  }

  const list = await req("GET", "/business-query/tickets?limit=50", undefined, { cookie: users.admin.cookie });
  assert.equal(list.text.includes(marker), false);

  const search = await req("GET", `/business-query/tickets?q=${encodeURIComponent(marker)}`, undefined, { cookie: users.admin.cookie });
  assert.equal(search.status, 200);
  assert.equal(search.json.data.items.length, 0);

  const cmdAppend = await req("GET", `/business-query/tickets/${fin.ticketId}/commands/${appendCmdId}`, undefined, { cookie: users.admin.cookie });
  assert.equal(cmdAppend.status, 200);
  assert.equal(cmdAppend.text.includes(marker), false);

  const claim1 = await workerReq("POST", "/internal/ticket-worker/claim", { worker_id: "bot-adv", version: "1.0.0", wait_ms: 0 });
  await workerReq("POST", `/internal/ticket-worker/commands/${claim1.json.data.command.command_id}/ack`, {
    status: "accepted",
    data: {},
  });
  const claim2 = await workerReq("POST", "/internal/ticket-worker/claim", { worker_id: "bot-adv", version: "1.0.0", wait_ms: 0 });
  await workerReq("POST", `/internal/ticket-worker/commands/${claim2.json.data.command.command_id}/ack`, {
    status: "accepted",
    message: `预览消息含 ${marker}`,
    data: { main_sha: "abc999", merges: [], files: [`src/${marker}.ts`], later_overlaps: [], touches_database: false, already_reverted_by: null },
  });

  const cmdPreview = await req("GET", `/business-query/tickets/${fin.ticketId}/commands/${previewCmdId}`, undefined, { cookie: users.admin.cookie });
  assert.equal(cmdPreview.status, 200);
  assert.equal(cmdPreview.text.includes(marker), false);

  const detailAfter = await req("GET", `/business-query/tickets/${fin.ticketId}`, undefined, { cookie: users.admin.cookie });
  assert.equal(detailAfter.status, 200);
  assert.equal(detailAfter.text.includes(marker), false);

  const dl = await req("GET", `/business-query/tickets/${fin.ticketId}/attachments/${attId}`, undefined, { cookie: users.admin.cookie });
  assert.equal(dl.status, 404);
});

test("反例6: 5 个并发不同键 revert_confirm 仅建 1 张撤销单；events 批内重复不同内容返回去重 behind", async () => {
  const target = await createAndAcceptTicket(users.sales.cookie, "T-5051", "tk_5051", {
    snapshot: { state: "done", turns_count: 1, original_text: "可撤销工单" },
  });

  const prev = await req("POST", `/business-query/tickets/${target.ticketId}/actions`, {
    client_request_id: "adv-rev-prev-1",
    action: "revert_preview",
  }, { cookie: users.sales.cookie });
  assert.equal(prev.status, 200);
  const claim = await workerReq("POST", "/internal/ticket-worker/claim", { worker_id: "bot-adv", version: "1.0.0", wait_ms: 0 });
  await workerReq("POST", `/internal/ticket-worker/commands/${claim.json.data.command.command_id}/ack`, {
    status: "accepted",
    data: { main_sha: "sha-rev-1", merges: [], files: ["a.ts"], later_overlaps: [], touches_database: false, already_reverted_by: null },
  });

  const race = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      req("POST", `/business-query/tickets/${target.ticketId}/actions`, {
        client_request_id: `adv-rev-confirm-${i}`,
        action: "revert_confirm",
        preview_command_id: prev.json.data.command_id,
      }, { cookie: users.sales.cookie }),
    ),
  );
  const okCount = race.filter((r) => r.status === 200).length;
  const conflictCount = race.filter((r) => r.status === 409 && r.json.error.code === "REVERT_ALREADY_IN_PROGRESS").length;
  assert.equal(okCount, 1);
  assert.equal(conflictCount, 4);

  const ev1 = await workerReq("POST", "/internal/ticket-worker/events", {
    events: [
      {
        bot_ticket_id: target.botTicketId,
        web_ticket_id: target.ticketId,
        ticket_no: target.ticketNo,
        seq: 2,
        type: "progress",
        at: currentNow.toISOString(),
        data: { phase: "p1", files_changed: 1 },
      },
      {
        bot_ticket_id: target.botTicketId,
        web_ticket_id: target.ticketId,
        ticket_no: target.ticketNo,
        seq: 1,
        type: "snapshot",
        at: currentNow.toISOString(),
        data: { state: "done", turns_count: 1, original_text: "被篡改" },
      },
      {
        bot_ticket_id: target.botTicketId,
        web_ticket_id: target.ticketId,
        ticket_no: target.ticketNo,
        seq: 3,
        type: "progress",
        at: currentNow.toISOString(),
        data: { phase: "p2", files_changed: 2 },
      },
    ],
  });
  assert.equal(ev1.status, 200);
  assert.deepEqual(ev1.json.data.behind, [{ bot_ticket_id: target.botTicketId, last_seq: 3 }]);
});
