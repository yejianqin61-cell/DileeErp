require("reflect-metadata");
const assert = require("node:assert/strict");
const { test, before, after } = require("node:test");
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
const WORKER_KEY = "qm-worker-key-0123456789abcdef-0123456789";
process.env.TICKET_WORKER_KEY = WORKER_KEY;
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-qm-att-"));
process.env.ATTACHMENT_STORAGE_PATH = attachmentDir;

const { AppModule } = require("../../dist/app.module.js");
const { ResponseEnvelopeInterceptor } = require("../../dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../dist/platform/http/validation-exception.factory.js");
const { installBigIntJson } = require("../../dist/platform/http/bigint-json.js");
installBigIntJson();

const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });

let app;
let baseUrl;
let financeUser;
let normalUser;
const createdUserIds = [];
const createdRoleIds = [];
const createdTicketIds = [];

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

async function ensureRole(key) {
  const existing = await prisma.role.findFirst({ where: { key, deletedAt: null } });
  if (existing) return existing.id;
  const created = await prisma.role.create({
    data: {
      key,
      name: `qm_${key}`,
      createdBy: "00000000-0000-0000-0000-000000000000",
      updatedBy: "00000000-0000-0000-0000-000000000000",
    },
  });
  createdRoleIds.push(created.id);
  return created.id;
}

async function createUser(label, roleKeys) {
  const id = randomUUID();
  const username = `qm_${label}_${id.slice(0, 8)}`;
  await prisma.user.create({
    data: {
      id,
      username,
      displayName: `QM ${label}`,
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
  return { id, username, cookie: `dilee_session=${token}` };
}

async function apiJson(path, options = {}) {
  const res = await fetch(`${baseUrl}${path}`, options);
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

before(async () => {
  const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
  app = mod.createNestApplication();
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
  const addr = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

  financeUser = await createUser("finance", ["laoban"]);
  normalUser = await createUser("normal", ["administrator"]);
});

after(async () => {
  try {
    if (createdTicketIds.length > 0) {
      await prisma.agentNotification.deleteMany({ where: { ticketId: { in: createdTicketIds } } });
      await prisma.agentTicketEvent.deleteMany({ where: { ticketId: { in: createdTicketIds } } });
      await prisma.agentTicketCommand.deleteMany({ where: { ticketId: { in: createdTicketIds } } });
      await prisma.agentTicketMessage.deleteMany({ where: { ticketId: { in: createdTicketIds } } });
      await prisma.agentTicket.deleteMany({ where: { id: { in: createdTicketIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.session.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.userRole.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    if (createdRoleIds.length > 0) {
      await prisma.role.deleteMany({ where: { id: { in: createdRoleIds } } });
    }
  } finally {
    try {
      if (app) await app.close();
    } finally {
      await prisma.$disconnect();
      rmSync(attachmentDir, { recursive: true, force: true });
    }
  }
});

test("worker notice preserves kind=question in detail API and stays hidden from redacted users", async () => {
  const createRes = await apiJson("/business-query/tickets", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: financeUser.cookie },
    body: JSON.stringify({
      title: "提问标记测试工单",
      text: "财务报表有金额问题",
      finance_related: true,
      client_request_id: randomUUID(),
    }),
  });
  assert.equal(createRes.status, 201, JSON.stringify(createRes.body));
  const ticketId = createRes.body.data.id;
  const ticketNo = createRes.body.data.ticket_no || `T-Q${randomBytes(3).toString("hex")}`;
  createdTicketIds.push(ticketId);

  const botTicketId = `bot-${randomUUID()}`;
  const eventsRes = await apiJson("/internal/ticket-worker/events", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Worker-Key": WORKER_KEY,
    },
    body: JSON.stringify({
      events: [
        {
          bot_ticket_id: botTicketId,
          web_ticket_id: ticketId,
          ticket_no: ticketNo,
          seq: 1,
          type: "snapshot",
          at: "2026-12-30T10:00:00.000Z",
          data: {
            state: "needs_info",
            turns_count: 1,
            original_text: "财务报表有金额问题",
            created_at: "2026-12-30T10:00:00.000Z",
            updated_at: "2026-12-30T10:00:00.000Z",
            branch: null,
            base_sha: null,
            revert_of: null,
            reverted_by: null,
            watch: null,
            result: null,
            deploy: null,
          },
        },
        {
          bot_ticket_id: botTicketId,
          web_ticket_id: ticketId,
          ticket_no: ticketNo,
          seq: 2,
          type: "notice",
          at: "2026-12-30T10:00:01.000Z",
          data: { text: "请问具体是哪一列金额不对？", kind: "question" },
        },
        {
          bot_ticket_id: botTicketId,
          web_ticket_id: ticketId,
          ticket_no: ticketNo,
          seq: 3,
          type: "notice",
          at: "2026-12-30T10:00:02.000Z",
          data: { text: "快到绝对上限了" },
        },
      ],
    }),
  });
  assert.equal(eventsRes.status, 200, JSON.stringify(eventsRes.body));

  const detailRes = await apiJson(`/business-query/tickets/${ticketId}`, {
    headers: { Cookie: financeUser.cookie },
  });
  assert.equal(detailRes.status, 200, JSON.stringify(detailRes.body));
  assert.equal(detailRes.body.data.redacted, false);
  assert.deepEqual(
    detailRes.body.data.notices.map((n) => n.data),
    [
      { text: "请问具体是哪一列金额不对？", kind: "question" },
      { text: "快到绝对上限了" },
    ],
  );

  const redactedRes = await apiJson(`/business-query/tickets/${ticketId}`, {
    headers: { Cookie: normalUser.cookie },
  });
  assert.equal(redactedRes.status, 200, JSON.stringify(redactedRes.body));
  assert.equal(redactedRes.body.data.redacted, true);
  assert.deepEqual(redactedRes.body.data.notices, []);
});

test("worker notice drops invalid kind values while keeping question and text intact", async () => {
  const createRes = await apiJson("/business-query/tickets", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: financeUser.cookie },
    body: JSON.stringify({
      title: "notice.kind 过滤测试工单",
      text: "财务报表导出格式确认",
      finance_related: true,
      client_request_id: randomUUID(),
    }),
  });
  assert.equal(createRes.status, 201, JSON.stringify(createRes.body));
  const ticketId = createRes.body.data.id;
  const ticketNo = createRes.body.data.ticket_no || `T-K${randomBytes(3).toString("hex")}`;
  createdTicketIds.push(ticketId);

  const botTicketId = `bot-${randomUUID()}`;
  const eventsRes = await apiJson("/internal/ticket-worker/events", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Worker-Key": WORKER_KEY,
    },
    body: JSON.stringify({
      events: [
        {
          bot_ticket_id: botTicketId,
          web_ticket_id: ticketId,
          ticket_no: ticketNo,
          seq: 1,
          type: "snapshot",
          at: "2026-12-30T11:00:00.000Z",
          data: {
            state: "needs_info",
            turns_count: 1,
            original_text: "财务报表导出格式确认",
            created_at: "2026-12-30T11:00:00.000Z",
            updated_at: "2026-12-30T11:00:00.000Z",
            branch: null,
            base_sha: null,
            revert_of: null,
            reverted_by: null,
            watch: null,
            result: null,
            deploy: null,
          },
        },
        {
          bot_ticket_id: botTicketId,
          web_ticket_id: ticketId,
          ticket_no: ticketNo,
          seq: 2,
          type: "notice",
          at: "2026-12-30T11:00:01.000Z",
          data: { text: "需要保留提问标记", kind: "question" },
        },
        {
          bot_ticket_id: botTicketId,
          web_ticket_id: ticketId,
          ticket_no: ticketNo,
          seq: 3,
          type: "notice",
          at: "2026-12-30T11:00:02.000Z",
          data: { text: "对象 kind 应丢弃", kind: { nested: "question" } },
        },
        {
          bot_ticket_id: botTicketId,
          web_ticket_id: ticketId,
          ticket_no: ticketNo,
          seq: 4,
          type: "notice",
          at: "2026-12-30T11:00:03.000Z",
          data: { text: "数字 kind 应丢弃", kind: 12345 },
        },
        {
          bot_ticket_id: botTicketId,
          web_ticket_id: ticketId,
          ticket_no: ticketNo,
          seq: 5,
          type: "notice",
          at: "2026-12-30T11:00:04.000Z",
          data: { text: "超长字符串 kind 应丢弃", kind: "q".repeat(1000) },
        },
        {
          bot_ticket_id: botTicketId,
          web_ticket_id: ticketId,
          ticket_no: ticketNo,
          seq: 6,
          type: "notice",
          at: "2026-12-30T11:00:05.000Z",
          data: { text: "其他文字 kind 应丢弃", kind: "warning" },
        },
      ],
    }),
  });
  assert.equal(eventsRes.status, 200, JSON.stringify(eventsRes.body));
  assert.equal(eventsRes.body.data.accepted, 6);

  const detailRes = await apiJson(`/business-query/tickets/${ticketId}`, {
    headers: { Cookie: financeUser.cookie },
  });
  assert.equal(detailRes.status, 200, JSON.stringify(detailRes.body));
  assert.deepEqual(
    detailRes.body.data.notices.map((n) => n.data),
    [
      { text: "需要保留提问标记", kind: "question" },
      { text: "对象 kind 应丢弃" },
      { text: "数字 kind 应丢弃" },
      { text: "超长字符串 kind 应丢弃" },
      { text: "其他文字 kind 应丢弃" },
    ],
  );
});
