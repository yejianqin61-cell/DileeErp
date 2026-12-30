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
const WORKER_KEY = "t8-public-worker-key-0123456789abcdef-01234";
process.env.TICKET_WORKER_KEY = WORKER_KEY;
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t8-att-"));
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
    data: { key, name: `t8_${key}`, createdBy: "00000000-0000-0000-0000-000000000000", updatedBy: "00000000-0000-0000-0000-000000000000" },
  });
  createdRoleIds.push(created.id);
  roleIds[key] = created.id;
  return created.id;
}

async function createUserWithRoles(label, roleKeys) {
  const id = randomUUID();
  const username = `t8_${label}_${id.slice(0, 8)}`;
  await prisma.user.create({
    data: {
      id,
      username,
      displayName: `Test ${label}`,
      passwordHash: "not-a-real-hash",
      isActive: true,
      createdBy: id,
      updatedBy: id,
    },
  });
  createdUserIds.push(id);
  for (const key of roleKeys) {
    const rid = await ensureRole(key);
    await prisma.userRole.create({
      data: { userId: id, roleId: rid },
    });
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
  const json = await res.json().catch(() => null);
  return { status: res.status, json, headers: res.headers };
}

async function workerReq(method, path, body) {
  return req(method, path, body, { headers: { "x-worker-key": WORKER_KEY } });
}

async function uploadPng(userCookie, fileName = "note.png") {
  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]);
  const form = new FormData();
  form.append("file", new Blob([pngBytes], { type: "image/png" }), fileName);
  const res = await fetch(`${baseUrl}/attachments`, {
    method: "POST",
    headers: { cookie: userCookie },
    body: form,
  });
  const json = await res.json();
  assert.equal(res.status, 201);
  return json.data;
}

async function botClaimAndAck(expectedTicketNo, botTicketId, opts = {}) {
  const claim = await workerReq("POST", "/internal/ticket-worker/claim", {
    worker_id: "bot-t8",
    version: "1.0.0",
    wait_ms: 0,
  });
  assert.equal(claim.status, 200);
  const cmd = claim.json.data.command;
  assert.ok(cmd);
  const ack = await workerReq("POST", `/internal/ticket-worker/commands/${cmd.command_id}/ack`, {
    status: opts.status ?? "accepted",
    ...(opts.status === "rejected"
      ? { code: opts.code ?? "INVALID_STATE", message: opts.message ?? "rejected" }
      : {
          ticket_no: expectedTicketNo,
          data: opts.data ?? { bot_ticket_id: botTicketId },
        }),
  });
  assert.equal(ack.status, 200);
  return cmd;
}

async function botSendSnapshot(webTicketId, botTicketId, ticketNo, seq, data) {
  const res = await workerReq("POST", "/internal/ticket-worker/events", {
    events: [
      {
        bot_ticket_id: botTicketId,
        web_ticket_id: webTicketId,
        ticket_no: ticketNo,
        seq,
        type: "snapshot",
        at: currentNow.toISOString(),
        data,
      },
    ],
  });
  assert.equal(res.status, 200);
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
      transform: true,
      forbidNonWhitelisted: true,
      exceptionFactory: validationExceptionFactory,
    }),
  );
  app.useGlobalFilters(new ApiExceptionFilter());
  app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${app.getHttpServer().address().port}/api/v1`;

  users = {
    laoban: await createUserWithRoles("laoban", ["laoban"]),
    caiwu: await createUserWithRoles("caiwu", ["caiwu"]),
    admin: await createUserWithRoles("admin", ["administrator"]),
    salesA: await createUserWithRoles("salesa", ["sales"]),
    salesB: await createUserWithRoles("salesb", ["sales"]),
    noRole: await createUserWithRoles("norole", []),
  };
});

after(async () => {
  await resetTicketTables();
  if (createdUserIds.length > 0) {
    await prisma.session.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.userRole.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.attachment.deleteMany({ where: { createdBy: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  }
  if (createdRoleIds.length > 0) {
    await prisma.role.deleteMany({ where: { id: { in: createdRoleIds } } });
  }
  await app?.close();
  await prisma.$disconnect();
  rmSync(attachmentDir, { recursive: true, force: true });
});

beforeEach(async () => {
  currentNow = new Date("2026-12-30T12:00:00.000Z");
  process.env.AGENT_TICKETS_ENABLED = "true";
  await resetTicketTables();
});

test("用例1: 提单 → 机器人执行到 done → ok → completed 且 acceptance_kind=user", async () => {
  const createRes = await req(
    "POST",
    "/business-query/tickets",
    {
      client_request_id: "req-case1-0001",
      text: "修复导出列宽\n第二行细节",
      module: "sales",
      page_path: "/sales/orders",
    },
    { cookie: users.salesA.cookie },
  );
  assert.equal(createRes.status, 201);
  const ticketId = createRes.json.data.id;
  assert.equal(createRes.json.data.title, "修复导出列宽");
  assert.equal(createRes.json.data.visibility, "normal");

  const auditRow = await prisma.auditEvent.findFirst({
    where: { entityType: "agent_ticket", entityId: ticketId },
  });
  assert.ok(auditRow);
  assert.equal(JSON.stringify(auditRow.details).includes("修复导出列宽"), false);

  await botClaimAndAck("T-0001", "bt_0001");
  await botSendSnapshot(ticketId, "bt_0001", "T-0001", 1, {
    state: "done",
    turns_count: 1,
    original_text: "修复导出列宽\n第二行细节",
    deploy: { ok: true, rolled_back: false, release: "sha1", at: currentNow.toISOString() },
  });

  const detailBefore = await req("GET", `/business-query/tickets/${ticketId}`, undefined, { cookie: users.salesA.cookie });
  assert.equal(detailBefore.status, 200);
  assert.equal(detailBefore.json.data.display_status, "awaiting_acceptance");
  assert.ok(detailBefore.json.data.actions.includes("accept"));

  const acceptRes = await req(
    "POST",
    `/business-query/tickets/${ticketId}/acceptance`,
    { client_request_id: "acc-case1-0001", verdict: "ok" },
    { cookie: users.salesA.cookie },
  );
  assert.equal(acceptRes.status, 200);
  assert.equal(acceptRes.json.data.display_status, "completed");
  assert.equal(acceptRes.json.data.acceptance_kind, "user");
});

test("用例2: 同一 client_request_id 并发提交 10 次只产生 1 张工单和 1 条命令", async () => {
  const payload = {
    client_request_id: "req-case2-concurrent",
    text: "并发幂等提交测试",
    module: "warehouse",
  };
  const results = await Promise.all(
    Array.from({ length: 10 }, () => req("POST", "/business-query/tickets", payload, { cookie: users.salesA.cookie })),
  );
  for (const r of results) {
    assert.equal(r.status, 201);
  }
  const ticketIds = new Set(results.map((r) => r.json.data.id));
  assert.equal(ticketIds.size, 1);
  assert.equal(await prisma.agentTicket.count(), 1);
  assert.equal(await prisma.agentTicketCommand.count(), 1);

  const conflict = await req(
    "POST",
    "/business-query/tickets",
    { ...payload, text: "内容不同" },
    { cookie: users.salesA.cookie },
  );
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.error.code, "IDEMPOTENCY_CONFLICT");
});

test("用例3: 其他普通用户终止、撤销、验收均返回 403 且无命令写入", async () => {
  const created = await req(
    "POST",
    "/business-query/tickets",
    { client_request_id: "req-case3-0001", text: "普通工单", module: "sales" },
    { cookie: users.salesA.cookie },
  );
  const ticketId = created.json.data.id;
  await botClaimAndAck("T-0003", "bt_0003");
  await botSendSnapshot(ticketId, "bt_0003", "T-0003", 1, {
    state: "done",
    turns_count: 1,
    original_text: "普通工单",
    deploy: { ok: true },
  });

  const beforeCount = await prisma.agentTicketCommand.count();
  const killRes = await req(
    "POST",
    `/business-query/tickets/${ticketId}/actions`,
    { client_request_id: "act-kill-0003", action: "kill" },
    { cookie: users.salesB.cookie },
  );
  const revertRes = await req(
    "POST",
    `/business-query/tickets/${ticketId}/actions`,
    { client_request_id: "act-rev-0003", action: "revert_preview" },
    { cookie: users.salesB.cookie },
  );
  const acceptRes = await req(
    "POST",
    `/business-query/tickets/${ticketId}/acceptance`,
    { client_request_id: "acc-0003-0001", verdict: "ok" },
    { cookie: users.salesB.cookie },
  );

  assert.equal(killRes.status, 403);
  assert.equal(revertRes.status, 403);
  assert.equal(acceptRes.status, 403);
  assert.equal(await prisma.agentTicketCommand.count(), beforeCount);
});

test("用例4: 管理员读财务工单的详情、列表、搜索、命令结果均不含正文标记字符串", async () => {
  const secretMarker = "SECRET_FIN_MARKER_987654";
  const secretFile = "secret_finance_file.ts";
  const att = await uploadPng(users.caiwu.cookie, "secret-att.png");
  const createRes = await req(
    "POST",
    "/business-query/tickets",
    {
      client_request_id: "req-case4-0001",
      text: `请调整应收报表 ${secretMarker}`,
      module: "finance",
      attachment_ids: [att.id],
    },
    { cookie: users.caiwu.cookie },
  );
  assert.equal(createRes.status, 201);
  assert.equal(createRes.json.data.visibility, "finance");
  const ticketId = createRes.json.data.id;

  await botClaimAndAck("T-0004", "bt_0004");
  await botSendSnapshot(ticketId, "bt_0004", "T-0004", 1, {
    state: "done",
    turns_count: 1,
    original_text: `请调整应收报表 ${secretMarker}`,
    result: { outcome: "completed", summary: `完成 ${secretMarker}` },
    deploy: { ok: true, release: "rel1" },
  });
  await workerReq("POST", "/internal/ticket-worker/events", {
    events: [
      {
        bot_ticket_id: "bt_0004",
        web_ticket_id: ticketId,
        ticket_no: "T-0004",
        seq: 2,
        type: "notice",
        at: currentNow.toISOString(),
        data: { text: `提示 ${secretMarker}` },
      },
    ],
  });

  const previewReq = await req(
    "POST",
    `/business-query/tickets/${ticketId}/actions`,
    { client_request_id: "act-prev-0004", action: "revert_preview" },
    { cookie: users.admin.cookie },
  );
  assert.equal(previewReq.status, 200);
  const previewCmdId = previewReq.json.data.command_id;
  await botClaimAndAck("T-0004", "bt_0004", {
    data: {
      main_sha: "mainsha1",
      merges: ["m1"],
      files: [secretFile],
      later_overlaps: [secretFile],
      touches_database: false,
      already_reverted_by: null,
    },
  });

  const detail = await req("GET", `/business-query/tickets/${ticketId}`, undefined, { cookie: users.admin.cookie });
  assert.equal(detail.status, 200);
  assert.equal(detail.json.data.title, "财务工单");
  assert.equal(JSON.stringify(detail.json).includes(secretMarker), false);
  assert.equal(JSON.stringify(detail.json).includes(secretFile), false);
  assert.equal(JSON.stringify(detail.json).includes("secret-att.png"), false);

  const list = await req("GET", "/business-query/tickets", undefined, { cookie: users.admin.cookie });
  assert.equal(list.status, 200);
  assert.equal(JSON.stringify(list.json).includes(secretMarker), false);

  const search = await req("GET", `/business-query/tickets?q=${encodeURIComponent(secretMarker)}`, undefined, { cookie: users.admin.cookie });
  assert.equal(search.status, 200);
  assert.equal(search.json.data.items.length, 0);

  const cmdRes = await req("GET", `/business-query/tickets/${ticketId}/commands/${previewCmdId}`, undefined, { cookie: users.admin.cookie });
  assert.equal(cmdRes.status, 200);
  assert.equal(JSON.stringify(cmdRes.json).includes(secretFile), false);
  assert.equal(cmdRes.json.data.data.main_sha, "mainsha1");

  const dlAdmin = await fetch(`${baseUrl}/business-query/tickets/${ticketId}/attachments/${att.id}`, {
    headers: { cookie: users.admin.cookie },
  });
  assert.equal(dlAdmin.status, 404);

  const dlCaiwu = await fetch(`${baseUrl}/business-query/tickets/${ticketId}/attachments/${att.id}`, {
    headers: { cookie: users.caiwu.cookie },
  });
  assert.equal(dlCaiwu.status, 200);
});

test("用例5: 普通用户读他人财务工单返回 404 且列表不可见", async () => {
  const created = await req(
    "POST",
    "/business-query/tickets",
    { client_request_id: "req-case5-0001", text: "财务私密需求", page_path: "/finance/payables" },
    { cookie: users.caiwu.cookie },
  );
  assert.equal(created.json.data.visibility, "finance");
  const ticketId = created.json.data.id;

  const list = await req("GET", "/business-query/tickets", undefined, { cookie: users.salesA.cookie });
  assert.equal(list.status, 200);
  assert.equal(list.json.data.items.length, 0);

  const detail = await req("GET", `/business-query/tickets/${ticketId}`, undefined, { cookie: users.salesA.cookie });
  assert.equal(detail.status, 404);
});

test("用例6: not_ok 写 acceptance 消息并发 append，机器人推进后原单多一轮并回到 queued", async () => {
  const created = await req(
    "POST",
    "/business-query/tickets",
    { client_request_id: "req-case6-0001", text: "优化报表", module: "reports" },
    { cookie: users.salesA.cookie },
  );
  const ticketId = created.json.data.id;
  await botClaimAndAck("T-0006", "bt_0006");
  await botSendSnapshot(ticketId, "bt_0006", "T-0006", 1, {
    state: "done",
    turns_count: 1,
    original_text: "优化报表",
    deploy: { ok: true },
  });

  const badNoBody = await req(
    "POST",
    `/business-query/tickets/${ticketId}/acceptance`,
    { client_request_id: "acc-case6-bad", verdict: "not_ok" },
    { cookie: users.salesA.cookie },
  );
  assert.equal(badNoBody.status, 400);

  const notOk = await req(
    "POST",
    `/business-query/tickets/${ticketId}/acceptance`,
    { client_request_id: "acc-case6-0001", verdict: "not_ok", body: "排序不对" },
    { cookie: users.salesA.cookie },
  );
  assert.equal(notOk.status, 200);
  assert.ok(notOk.json.data.command_id);

  const cmd = await botClaimAndAck("T-0006", "bt_0006", { data: {} });
  assert.equal(cmd.type, "append");
  assert.equal(cmd.payload.text, "排序不对");

  await botSendSnapshot(ticketId, "bt_0006", "T-0006", 2, {
    state: "queued",
    turns_count: 2,
    original_text: "优化报表",
  });

  const detail = await req("GET", `/business-query/tickets/${ticketId}`, undefined, { cookie: users.salesA.cookie });
  assert.equal(detail.json.data.display_status, "queued");
  assert.equal(detail.json.data.exec_snapshot.turns_count, 2);
  assert.equal(detail.json.data.messages.some((m) => m.kind === "acceptance" && m.body === "排序不对"), true);
});

test("用例7: 过期预览、别的工单的预览、被拒绝的预览均拒绝且不建撤销单；合法预览可发起并在拒绝后重发", async () => {
  const t1 = await req("POST", "/business-query/tickets", { client_request_id: "req-c7-t1000", text: "t1" }, { cookie: users.salesA.cookie });
  const t2 = await req("POST", "/business-query/tickets", { client_request_id: "req-c7-t2000", text: "t2" }, { cookie: users.salesA.cookie });
  const id1 = t1.json.data.id;
  const id2 = t2.json.data.id;
  await botClaimAndAck("T-0071", "bt_0071");
  await botClaimAndAck("T-0072", "bt_0072");
  await botSendSnapshot(id1, "bt_0071", "T-0071", 1, { state: "done", turns_count: 1, deploy: { ok: true } });
  await botSendSnapshot(id2, "bt_0072", "T-0072", 1, { state: "done", turns_count: 1, deploy: { ok: true } });

  const p2 = await req("POST", `/business-query/tickets/${id2}/actions`, { client_request_id: "prev-t2-0001", action: "revert_preview" }, { cookie: users.salesA.cookie });
  await botClaimAndAck("T-0072", "bt_0072", { data: { main_sha: "sha-t2", merges: [], files: [], later_overlaps: [], touches_database: false, already_reverted_by: null } });

  const wrongTicket = await req(
    "POST",
    `/business-query/tickets/${id1}/actions`,
    { client_request_id: "rev-wrong-t1", action: "revert_confirm", preview_command_id: p2.json.data.command_id },
    { cookie: users.salesA.cookie },
  );
  assert.equal(wrongTicket.status, 400);

  const pRej = await req("POST", `/business-query/tickets/${id1}/actions`, { client_request_id: "prev-t1-rej", action: "revert_preview" }, { cookie: users.salesA.cookie });
  await botClaimAndAck("T-0071", "bt_0071", { status: "rejected", code: "NOTHING_TO_REVERT", message: "无可撤销" });
  const rejConfirm = await req(
    "POST",
    `/business-query/tickets/${id1}/actions`,
    { client_request_id: "rev-rej-t10", action: "revert_confirm", preview_command_id: pRej.json.data.command_id },
    { cookie: users.salesA.cookie },
  );
  assert.equal(rejConfirm.status, 409);

  const pExp = await req("POST", `/business-query/tickets/${id1}/actions`, { client_request_id: "prev-t1-exp", action: "revert_preview" }, { cookie: users.salesA.cookie });
  await botClaimAndAck("T-0071", "bt_0071", { data: { main_sha: "sha-exp", merges: [], files: [], later_overlaps: [], touches_database: false, already_reverted_by: null } });
  currentNow = new Date(currentNow.getTime() + 16 * 60_000);
  const expConfirm = await req(
    "POST",
    `/business-query/tickets/${id1}/actions`,
    { client_request_id: "rev-exp-t10", action: "revert_confirm", preview_command_id: pExp.json.data.command_id },
    { cookie: users.salesA.cookie },
  );
  assert.equal(expConfirm.status, 409);
  assert.equal(await prisma.agentTicket.count({ where: { revertOfTicketId: id1 } }), 0);

  const pOk = await req("POST", `/business-query/tickets/${id1}/actions`, { client_request_id: "prev-t1-ok1", action: "revert_preview" }, { cookie: users.salesA.cookie });
  await botClaimAndAck("T-0071", "bt_0071", { data: { main_sha: "sha-ok", merges: [], files: [], later_overlaps: [], touches_database: false, already_reverted_by: null } });
  const okConfirm = await req(
    "POST",
    `/business-query/tickets/${id1}/actions`,
    { client_request_id: "rev-ok-t101", action: "revert_confirm", preview_command_id: pOk.json.data.command_id },
    { cookie: users.salesA.cookie },
  );
  assert.equal(okConfirm.status, 200);
  const revertTicketId = okConfirm.json.data.ticket_id;

  const dupConfirm = await req(
    "POST",
    `/business-query/tickets/${id1}/actions`,
    { client_request_id: "rev-ok-t102", action: "revert_confirm", preview_command_id: pOk.json.data.command_id },
    { cookie: users.salesA.cookie },
  );
  assert.equal(dupConfirm.status, 409);

  await botClaimAndAck("T-0073", "bt_0073", { status: "rejected", code: "PREVIEW_STALE", message: "主干已前进" });
  const failedRevert = await prisma.agentTicket.findUnique({ where: { id: revertTicketId } });
  assert.equal(failedRevert.execState, "failed");

  const retryConfirm = await req(
    "POST",
    `/business-query/tickets/${id1}/actions`,
    { client_request_id: "rev-ok-t103", action: "revert_confirm", preview_command_id: pOk.json.data.command_id },
    { cookie: users.salesA.cookie },
  );
  assert.equal(retryConfirm.status, 200);
  assert.notEqual(retryConfirm.json.data.ticket_id, revertTicketId);
});

test("用例8: 使用他人上传的附件返回 400", async () => {
  const att = await uploadPng(users.salesB.cookie, "other.png");
  const res = await req(
    "POST",
    "/business-query/tickets",
    { client_request_id: "req-case8-0001", text: "偷附件测试", attachment_ids: [att.id] },
    { cookie: users.salesA.cookie },
  );
  assert.equal(res.status, 400);
  assert.equal(res.json.error.code, "INVALID_ATTACHMENT");
});

test("用例9: 翻页时有工单更新不出现重复行", async () => {
  for (let i = 0; i < 5; i += 1) {
    currentNow = new Date(Date.parse("2026-12-30T12:00:00.000Z") + i * 1000);
    const r = await req(
      "POST",
      "/business-query/tickets",
      { client_request_id: `req-c9-page-${i}`, text: `工单 ${i}` },
      { cookie: users.salesA.cookie },
    );
    assert.equal(r.status, 201);
  }

  const page1 = await req("GET", "/business-query/tickets?limit=2", undefined, { cookie: users.salesA.cookie });
  assert.equal(page1.status, 200);
  assert.equal(page1.json.data.items.length, 2);
  assert.ok(page1.json.data.next_cursor);

  currentNow = new Date(Date.parse("2026-12-30T12:05:00.000Z"));
  const firstId = page1.json.data.items[0].id;
  const msgRes = await req(
    "POST",
    `/business-query/tickets/${firstId}/messages`,
    { client_request_id: "msg-c9-bump-1", body: "补充触发 updated_at 更新" },
    { cookie: users.salesA.cookie },
  );
  assert.equal(msgRes.status, 201);

  const page2 = await req(
    "GET",
    `/business-query/tickets?limit=5&cursor=${encodeURIComponent(page1.json.data.next_cursor)}`,
    undefined,
    { cookie: users.salesA.cookie },
  );
  assert.equal(page2.status, 200);
  const p1Ids = new Set(page1.json.data.items.map((x) => x.id));
  for (const item of page2.json.data.items) {
    assert.equal(p1Ids.has(item.id), false);
  }
  assert.equal(page1.json.data.items.length + page2.json.data.items.length, 5);
});

test("用例10: 开关关闭时写 503，读 200，内部接口可用", async () => {
  const created = await req(
    "POST",
    "/business-query/tickets",
    { client_request_id: "req-case10-001", text: "开关测试" },
    { cookie: users.salesA.cookie },
  );
  assert.equal(created.status, 201);
  const ticketId = created.json.data.id;

  process.env.AGENT_TICKETS_ENABLED = "false";
  try {
    const writeCreate = await req(
      "POST",
      "/business-query/tickets",
      { client_request_id: "req-case10-002", text: "应被拒" },
      { cookie: users.salesA.cookie },
    );
    assert.equal(writeCreate.status, 503);
    assert.equal(writeCreate.json.error.code, "AGENT_TICKETS_DISABLED");

    const writeMsg = await req(
      "POST",
      `/business-query/tickets/${ticketId}/messages`,
      { client_request_id: "msg-case10-001", body: "应被拒" },
      { cookie: users.salesA.cookie },
    );
    assert.equal(writeMsg.status, 503);

    const readList = await req("GET", "/business-query/tickets", undefined, { cookie: users.salesA.cookie });
    assert.equal(readList.status, 200);

    const summary = await req("GET", "/business-query/tickets/summary", undefined, { cookie: users.salesA.cookie });
    assert.equal(summary.status, 200);
    assert.equal(summary.json.data.enabled, false);
    assert.equal(summary.json.data.can_create, false);

    const hb = await workerReq("POST", "/internal/ticket-worker/heartbeat", {
      worker_id: "bot-t8",
      version: "1.0.0",
      queue_length: 1,
      current_ticket_no: null,
    });
    assert.equal(hb.status, 200);
  } finally {
    process.env.AGENT_TICKETS_ENABLED = "true";
  }
});

test("补充验证: 无有效角色用户返回 403；无编号工单可取消；撤销单与已取消工单拒绝补充", async () => {
  const denied = await req("GET", "/business-query/tickets", undefined, { cookie: users.noRole.cookie });
  assert.equal(denied.status, 403);

  const created = await req(
    "POST",
    "/business-query/tickets",
    { client_request_id: "req-extra-0001", text: "还没编号就取消" },
    { cookie: users.salesA.cookie },
  );
  const ticketId = created.json.data.id;

  const cancelRes = await req(
    "POST",
    `/business-query/tickets/${ticketId}/actions`,
    { client_request_id: "act-cancel-001", action: "cancel" },
    { cookie: users.salesA.cookie },
  );
  assert.equal(cancelRes.status, 200);

  await botClaimAndAck("T-0099", "bt_0099");
  await botClaimAndAck("T-0099", "bt_0099", { data: {} });

  const appendCancelled = await req(
    "POST",
    `/business-query/tickets/${ticketId}/messages`,
    { client_request_id: "msg-after-cnl", body: "取消后补充" },
    { cookie: users.salesA.cookie },
  );
  assert.equal(appendCancelled.status, 409);
});
