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
const WORKER_KEY = "t8-adv-worker-key-0123456789abcdef-01234";
process.env.TICKET_WORKER_KEY = WORKER_KEY;
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t8-adv-"));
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
    data: {
      key,
      name: `t8adv_${key}`,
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
  await prisma.user.create({
    data: {
      id,
      username: `t8adv_${label}_${id.slice(0, 8)}`,
      displayName: `Adv ${label}`,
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
  return { id, cookie: `dilee_session=${token}` };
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
  await prisma.auditEvent.deleteMany({ where: { entityType: "agent_ticket" } });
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
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text };
}

async function workerReq(method, path, body) {
  return req(method, path, body, { headers: { "x-worker-key": WORKER_KEY } });
}

async function uploadPng(userCookie, fileName) {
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
    worker_id: "bot-t8adv",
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
      : { ticket_no: expectedTicketNo, data: opts.data ?? { bot_ticket_id: botTicketId } }),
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
    caiwu: await createUserWithRoles("caiwu", ["caiwu"]),
    admin: await createUserWithRoles("admin", ["administrator"]),
    salesA: await createUserWithRoles("salesa", ["sales"]),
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

test("反例: 管理员经全部公开接口与撤销单均无法读取财务工单标记字符串", async () => {
  const marker = "ADV_FIN_SECRET_556677";
  const fileMarker = "ADV_FIN_FILE_889900.png";
  const att = await uploadPng(users.caiwu.cookie, fileMarker);
  const created = await req(
    "POST",
    "/business-query/tickets",
    {
      client_request_id: "t8adv-fin-001",
      text: `财务机密正文 ${marker}`,
      title: `财务机密标题 ${marker}`,
      module: "finance",
      page_path: `/finance/${marker}`,
      attachment_ids: [att.id],
    },
    { cookie: users.caiwu.cookie },
  );
  assert.equal(created.status, 201);
  const ticketId = created.json.data.id;
  const submitCmdId = created.json.data.command_id;

  await botClaimAndAck("T-A001", "bt_a001");
  await botSendSnapshot(ticketId, "bt_a001", "T-A001", 1, {
    state: "done",
    turns_count: 1,
    original_text: `orig ${marker}`,
    branch: `br/${marker}`,
    base_sha: `sha_${marker}`,
    watch: { asked_at: currentNow.toISOString(), detail: `watch ${marker}`, decided: null },
    result: { outcome: "completed", summary: `res ${marker}` },
    deploy: { ok: true, failure: `fail ${marker}`, warning: `warn ${marker}`, release: "rel1" },
  });
  const msg = await req(
    "POST",
    `/business-query/tickets/${ticketId}/messages`,
    { client_request_id: "t8adv-fin-msg", body: `补充 ${marker}` },
    { cookie: users.caiwu.cookie },
  );
  const prev = await req(
    "POST",
    `/business-query/tickets/${ticketId}/actions`,
    { client_request_id: "t8adv-fin-prv", action: "revert_preview" },
    { cookie: users.admin.cookie },
  );
  await botClaimAndAck("T-A001", "bt_a001", { data: {} });
  await botClaimAndAck("T-A001", "bt_a001", {
    data: {
      main_sha: "msha1",
      merges: [marker],
      files: [fileMarker],
      later_overlaps: [fileMarker],
      touches_database: false,
      already_reverted_by: null,
    },
  });
  const rev = await req(
    "POST",
    `/business-query/tickets/${ticketId}/actions`,
    {
      client_request_id: "t8adv-fin-rev",
      action: "revert_confirm",
      preview_command_id: prev.json.data.command_id,
    },
    { cookie: users.admin.cookie },
  );
  assert.equal(rev.status, 200);

  const probes = [
    await req("GET", "/business-query/tickets", undefined, { cookie: users.admin.cookie }),
    await req("GET", `/business-query/tickets?q=${encodeURIComponent(marker)}`, undefined, { cookie: users.admin.cookie }),
    await req("GET", `/business-query/tickets/${ticketId}`, undefined, { cookie: users.admin.cookie }),
    await req("GET", `/business-query/tickets/${ticketId}/commands/${submitCmdId}`, undefined, { cookie: users.admin.cookie }),
    await req("GET", `/business-query/tickets/${ticketId}/commands/${msg.json.data.command_id}`, undefined, { cookie: users.admin.cookie }),
    await req("GET", `/business-query/tickets/${ticketId}/commands/${prev.json.data.command_id}`, undefined, { cookie: users.admin.cookie }),
    await req("GET", `/business-query/tickets/${rev.json.data.ticket_id}`, undefined, { cookie: users.admin.cookie }),
    await req("GET", "/business-query/tickets/summary", undefined, { cookie: users.admin.cookie }),
    await req("GET", `/business-query/tickets/${ticketId}/attachments/${att.id}`, undefined, { cookie: users.admin.cookie }),
    await req(
      "POST",
      `/business-query/tickets/${ticketId}/messages`,
      { client_request_id: "t8adv-fin-adm", body: "x" },
      { cookie: users.admin.cookie },
    ),
  ];

  for (const probe of probes) {
    assert.equal(probe.text.includes(marker), false);
    assert.equal(probe.text.includes(fileMarker), false);
  }
  assert.equal(probes[1].json.data.items.length, 0);
});

test("反例: 10 个不同幂等键并发确认撤销仅创建 1 张撤销单", async () => {
  const created = await req(
    "POST",
    "/business-query/tickets",
    { client_request_id: "t8adv-rc-0001", text: "并发撤销" },
    { cookie: users.salesA.cookie },
  );
  const ticketId = created.json.data.id;
  await botClaimAndAck("T-A002", "bt_a002");
  await botSendSnapshot(ticketId, "bt_a002", "T-A002", 1, {
    state: "done",
    turns_count: 1,
    deploy: { ok: true },
  });
  const prev = await req(
    "POST",
    `/business-query/tickets/${ticketId}/actions`,
    { client_request_id: "t8adv-rc-prev", action: "revert_preview" },
    { cookie: users.salesA.cookie },
  );
  await botClaimAndAck("T-A002", "bt_a002", {
    data: {
      main_sha: "sha1",
      merges: [],
      files: [],
      later_overlaps: [],
      touches_database: false,
      already_reverted_by: null,
    },
  });

  const results = await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      req(
        "POST",
        `/business-query/tickets/${ticketId}/actions`,
        {
          client_request_id: `t8adv-rc-k-${idx}`,
          action: "revert_confirm",
          preview_command_id: prev.json.data.command_id,
        },
        { cookie: users.salesA.cookie },
      ),
    ),
  );

  assert.equal(results.filter((r) => r.status === 200).length, 1);
  assert.equal(results.filter((r) => r.status === 409).length, 9);
  assert.equal(await prisma.agentTicket.count({ where: { revertOfTicketId: ticketId } }), 1);
});

test("反例: 每次请求重新读取角色，撤权后立即返回 403 或 404", async () => {
  const created = await req(
    "POST",
    "/business-query/tickets",
    { client_request_id: "t8adv-role-01", text: "财务工单", module: "finance" },
    { cookie: users.caiwu.cookie },
  );
  const ticketId = created.json.data.id;
  const temp = await createUserWithRoles("tempcaiwu", ["caiwu"]);

  assert.equal((await req("GET", `/business-query/tickets/${ticketId}`, undefined, { cookie: temp.cookie })).status, 200);

  await prisma.userRole.deleteMany({ where: { userId: temp.id } });
  assert.equal((await req("GET", `/business-query/tickets/${ticketId}`, undefined, { cookie: temp.cookie })).status, 403);

  await prisma.userRole.create({ data: { userId: temp.id, roleId: await ensureRole("sales") } });
  assert.equal((await req("GET", `/business-query/tickets/${ticketId}`, undefined, { cookie: temp.cookie })).status, 404);
});

test("反例: 借用其他工单 ID 下载财务附件返回 404", async () => {
  const att = await uploadPng(users.caiwu.cookie, "fin.png");
  const tFin = await req(
    "POST",
    "/business-query/tickets",
    { client_request_id: "t8adv-att-fin", text: "fin", module: "finance", attachment_ids: [att.id] },
    { cookie: users.caiwu.cookie },
  );
  const tNorm = await req(
    "POST",
    "/business-query/tickets",
    { client_request_id: "t8adv-att-nor", text: "norm", module: "sales" },
    { cookie: users.salesA.cookie },
  );

  assert.equal(
    (await req("GET", `/business-query/tickets/${tNorm.json.data.id}/attachments/${att.id}`, undefined, { cookie: users.salesA.cookie })).status,
    404,
  );
  assert.equal(
    (await req("GET", `/business-query/tickets/${tFin.json.data.id}/attachments/${att.id}`, undefined, { cookie: users.salesA.cookie })).status,
    404,
  );
});

test("反例: create、append、not_ok 审计日志均不含正文内容", async () => {
  const s1 = "AUDIT_SECRET_CREATE_111";
  const s2 = "AUDIT_SECRET_APPEND_222";
  const s3 = "AUDIT_SECRET_REJECT_333";
  const created = await req(
    "POST",
    "/business-query/tickets",
    { client_request_id: "t8adv-aud-001", text: s1 },
    { cookie: users.salesA.cookie },
  );
  const ticketId = created.json.data.id;
  await req(
    "POST",
    `/business-query/tickets/${ticketId}/messages`,
    { client_request_id: "t8adv-aud-msg", body: s2 },
    { cookie: users.salesA.cookie },
  );
  await botClaimAndAck("T-A005", "bt_a005");
  await botClaimAndAck("T-A005", "bt_a005", { data: {} });
  await botSendSnapshot(ticketId, "bt_a005", "T-A005", 1, {
    state: "done",
    turns_count: 1,
    deploy: { ok: true },
  });
  await req(
    "POST",
    `/business-query/tickets/${ticketId}/acceptance`,
    { client_request_id: "t8adv-aud-rej", verdict: "not_ok", body: s3 },
    { cookie: users.salesA.cookie },
  );

  const events = await prisma.auditEvent.findMany({ where: { entityType: "agent_ticket", entityId: ticketId } });
  const dump = JSON.stringify(events);
  assert.equal(events.length, 3);
  assert.equal(dump.includes(s1), false);
  assert.equal(dump.includes(s2), false);
  assert.equal(dump.includes(s3), false);
});
