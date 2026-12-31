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
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t17-adv-"));
process.env.ATTACHMENT_STORAGE_PATH = attachmentDir;

const { AppModule } = require("../../dist/app.module.js");
const { ResponseEnvelopeInterceptor } = require("../../dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../dist/platform/http/validation-exception.factory.js");
const { installBigIntJson } = require("../../dist/platform/http/bigint-json.js");
installBigIntJson();

const prisma = new PrismaClient({ datasources: { db: { url: TEST_DATABASE_URL } } });

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

const ALL_MODULES = ["sales", "procurement", "production", "warehouse", "finance", "hr"];
const RUN_TAG = randomUUID().slice(0, 8);
const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000000";

let app;
let baseUrl;
let users = {};
const createdUserIds = [];
const createdRoleIds = [];
const createdRoleKeys = [];
const createdAttachmentIds = [];
const createdTicketIds = [];
const createdSessionIds = [];
const createdRunIds = [];
const createdMovementFixtures = [];

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

async function createRole(key, moduleKeys = [], { deletedAt = null, useExactKey = false } = {}) {
  const roleKey = useExactKey ? key : `t17adv_${key}_${RUN_TAG}`;
  const created = await prisma.role.create({
    data: {
      key: roleKey,
      name: `t17adv_${key}`,
      deletedAt,
      deletedBy: deletedAt ? SYSTEM_USER_ID : null,
      createdBy: SYSTEM_USER_ID,
      updatedBy: SYSTEM_USER_ID,
    },
  });
  createdRoleIds.push(created.id);
  createdRoleKeys.push(roleKey);
  for (const moduleKey of moduleKeys) {
    await prisma.rolePermission.create({
      data: { roleKey, moduleKey, createdBy: SYSTEM_USER_ID, updatedBy: SYSTEM_USER_ID },
    });
  }
  return created.id;
}

async function findOrCreateAdminRole() {
  const existing = await prisma.role.findFirst({ where: { key: "administrator", deletedAt: null } });
  if (existing) return existing.id;
  return createRole("administrator", [], { useExactKey: true });
}

async function createUser(label, roleIds) {
  const id = randomUUID();
  const username = `t17adv_${label}_${id.slice(0, 8)}`;
  await prisma.user.create({
    data: {
      id,
      username,
      displayName: `T17ADV ${label}`,
      passwordHash: "not-a-real-hash",
      isActive: true,
      createdBy: id,
      updatedBy: id,
    },
  });
  createdUserIds.push(id);
  for (const roleId of roleIds) {
    await prisma.userRole.create({ data: { userId: id, roleId } });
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

async function uploadAttachment(cookie, fileName = "secret-adv.png") {
  const form = new FormData();
  form.append("file", new Blob([PNG_BYTES], { type: "image/png" }), fileName);
  const res = await fetch(`${baseUrl}/attachments`, {
    method: "POST",
    headers: { cookie },
    body: form,
    signal: AbortSignal.timeout(15000),
  });
  const json = await res.json();
  assert.equal(res.status, 201);
  createdAttachmentIds.push(json.data.id);
  return json.data;
}

async function apiReq(method, path, body, { cookie } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const json = await res.json();
    return { status: res.status, json, buffer: null, headers: res.headers };
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  return { status: res.status, json: null, buffer, headers: res.headers };
}

function normalizeErrorBody(json, id) {
  const cloned = structuredClone(json);
  if (cloned?.meta?.path && typeof cloned.meta.path === "string") {
    cloned.meta.path = cloned.meta.path.replace(id, ":id");
  }
  return cloned;
}

async function createMovementFixture(ownerId) {
  const tag = randomUUID().slice(0, 8);
  const auditData = { createdBy: ownerId, updatedBy: ownerId };
  const unit = await prisma.unit.create({ data: { name: `uadv-${tag}`, ...auditData } });
  const customer = await prisma.customer.create({ data: { customerCode: `CA-${tag}`, name: `custadv-${tag}`, ...auditData } });
  const orderNo = `SO-T17A-${tag}`;
  const salesOrder = await prisma.salesOrder.create({
    data: {
      orderNo,
      customerId: customer.id,
      customerSnapshot: {},
      orderDate: new Date(),
      productName: "test-item",
      quantity: "1",
      unit: unit.name,
      currency: "USD",
      status: "confirmed",
      ...auditData,
    },
  });
  const version = await prisma.salesOrderVersion.create({
    data: { salesOrderId: salesOrder.id, version: 1, snapshot: {}, ...auditData },
  });
  const bom = await prisma.bom.create({
    data: { orderNo, salesOrderId: salesOrder.id, salesOrderVersionId: version.id, status: "published", ...auditData },
  });
  const location = await prisma.productionLocation.create({
    data: { name: `locadv-${tag}`, locationType: "workshop", ...auditData },
  });
  const productionOrder = await prisma.productionOrder.create({
    data: {
      productionOrderNo: `MO-T17A-${tag}`,
      orderNo,
      salesOrderId: salesOrder.id,
      bomId: bom.id,
      bomVersion: 1,
      bomSnapshot: {},
      executionMode: "in_house",
      executionLocationId: location.id,
      plannedQuantity: "1",
      unitId: unit.id,
      status: "in_progress",
      ...auditData,
    },
  });
  const movement = await prisma.rawMaterialMovement.create({
    data: {
      movementNo: `MV-T17A-${tag}`,
      documentType: "issue",
      status: "draft",
      productionOrderId: productionOrder.id,
      orderNo,
      salesOrderId: salesOrder.id,
      businessDate: new Date(),
      idempotencyKey: `t17a-mv-${tag}`,
      ...auditData,
    },
  });
  createdMovementFixtures.push({
    movementId: movement.id,
    productionOrderId: productionOrder.id,
    locationId: location.id,
    bomId: bom.id,
    versionId: version.id,
    salesOrderId: salesOrder.id,
    customerId: customer.id,
    unitId: unit.id,
  });
  return movement;
}

async function createDraftRunFixture(userId) {
  const session = await prisma.agentSession.create({
    data: { userId, title: `t17adv-${RUN_TAG}` },
  });
  createdSessionIds.push(session.id);
  const run = await prisma.agentRun.create({
    data: {
      sessionId: session.id,
      userId,
      question: "draft question",
      clientMessageId: randomUUID(),
      state: "completed",
      accessLevel: "operational",
    },
  });
  createdRunIds.push(run.id);
  await prisma.agentRunEvent.create({
    data: {
      runId: run.id,
      seq: 1,
      type: "ticket_draft",
      payload: { original_text: "draft original text", finance_related: false },
    },
  });
  return run;
}

before(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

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

  const prodRoleId = await createRole("prod", ["production"]);
  const salesRoleId = await createRole("sales", ["sales"]);
  const deletedProdRoleId = await createRole("delprod", ["production"], { deletedAt: new Date() });
  const allModulesRoleId = await createRole("allmods", ALL_MODULES);
  const adminRoleId = await findOrCreateAdminRole();

  users = {
    a: await createUser("a", [prodRoleId]),
    b: await createUser("b", [prodRoleId]),
    sales: await createUser("sales", [salesRoleId]),
    deletedProd: await createUser("delprod", [deletedProdRoleId]),
    allMods: await createUser("allmods", [allModulesRoleId]),
    admin: await createUser("admin", [adminRoleId]),
  };
});

after(async () => {
  try {
    if (createdAttachmentIds.length > 0) {
      await prisma.attachmentLink.deleteMany({ where: { attachmentId: { in: createdAttachmentIds } } });
    }
    if (createdTicketIds.length > 0) {
      await prisma.agentTicketEvent.deleteMany({ where: { ticketId: { in: createdTicketIds } } });
      await prisma.agentTicketCommand.deleteMany({ where: { ticketId: { in: createdTicketIds } } });
      await prisma.agentTicketMessage.deleteMany({ where: { ticketId: { in: createdTicketIds } } });
      await prisma.agentTicket.deleteMany({ where: { id: { in: createdTicketIds } } });
      await prisma.auditEvent.deleteMany({ where: { entityType: "agent_ticket", entityId: { in: createdTicketIds } } });
    }
    if (createdRunIds.length > 0) {
      await prisma.agentRunEvent.deleteMany({ where: { runId: { in: createdRunIds } } });
      await prisma.agentRun.deleteMany({ where: { id: { in: createdRunIds } } });
    }
    if (createdSessionIds.length > 0) {
      await prisma.agentSession.deleteMany({ where: { id: { in: createdSessionIds } } });
    }
    for (const f of createdMovementFixtures.reverse()) {
      await prisma.rawMaterialMovement.deleteMany({ where: { id: f.movementId } });
      await prisma.productionOrder.deleteMany({ where: { id: f.productionOrderId } });
      await prisma.productionLocation.deleteMany({ where: { id: f.locationId } });
      await prisma.bom.deleteMany({ where: { id: f.bomId } });
      await prisma.salesOrderVersion.deleteMany({ where: { id: f.versionId } });
      await prisma.salesOrder.deleteMany({ where: { id: f.salesOrderId } });
      await prisma.customer.deleteMany({ where: { id: f.customerId } });
      await prisma.unit.deleteMany({ where: { id: f.unitId } });
    }
    if (createdAttachmentIds.length > 0) {
      await prisma.attachment.deleteMany({ where: { id: { in: createdAttachmentIds } } });
    }
    if (createdUserIds.length > 0) {
      await prisma.session.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.userRole.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    if (createdRoleKeys.length > 0) {
      await prisma.rolePermission.deleteMany({ where: { roleKey: { in: createdRoleKeys } } });
    }
    if (createdRoleIds.length > 0) {
      await prisma.role.deleteMany({ where: { id: { in: createdRoleIds } } });
    }
  } finally {
    await app?.close();
    await prisma.$disconnect();
    rmSync(attachmentDir, { recursive: true, force: true });
  }
});

test("反例1: 工单创建、对话建单、补充说明引用他人附件及已软删附件均被拒绝", async () => {
  const otherAtt = await uploadAttachment(users.a.cookie, "owner-a.png");
  const deletedAtt = await uploadAttachment(users.b.cookie, "deleted-b.png");
  const delRes = await apiReq("DELETE", `/attachments/${deletedAtt.id}`, undefined, { cookie: users.b.cookie });
  assert.equal(delRes.status, 200);

  const createOther = await apiReq(
    "POST",
    "/business-query/tickets",
    {
      client_request_id: `t17a-c1-${randomUUID().slice(0, 8)}`,
      text: "steal attachment",
      module: "sales",
      attachment_ids: [otherAtt.id],
    },
    { cookie: users.b.cookie },
  );
  assert.equal(createOther.status, 400);
  assert.equal(createOther.json?.error?.code, "INVALID_ATTACHMENT");

  const run = await createDraftRunFixture(users.b.id);
  const fromDraftOther = await apiReq(
    "POST",
    "/business-query/tickets/from-draft",
    {
      run_id: run.id,
      title: "draft steal",
      goal: "test",
      acceptance: ["check"],
      attachment_ids: [otherAtt.id],
    },
    { cookie: users.b.cookie },
  );
  assert.equal(fromDraftOther.status, 400);
  assert.equal(fromDraftOther.json?.error?.code, "INVALID_ATTACHMENT");

  const ownTicket = await apiReq(
    "POST",
    "/business-query/tickets",
    {
      client_request_id: `t17a-c1-own-${randomUUID().slice(0, 8)}`,
      text: "own ticket",
      module: "sales",
    },
    { cookie: users.b.cookie },
  );
  assert.equal(ownTicket.status, 201);
  createdTicketIds.push(ownTicket.json.data.id);

  const appendOther = await apiReq(
    "POST",
    `/business-query/tickets/${ownTicket.json.data.id}/messages`,
    {
      client_request_id: `t17a-app-${randomUUID().slice(0, 8)}`,
      body: "append steal",
      attachment_ids: [otherAtt.id],
    },
    { cookie: users.b.cookie },
  );
  assert.equal(appendOther.status, 400);
  assert.equal(appendOther.json?.error?.code, "INVALID_ATTACHMENT");

  const createDeleted = await apiReq(
    "POST",
    "/business-query/tickets",
    {
      client_request_id: `t17a-del-${randomUUID().slice(0, 8)}`,
      text: "use deleted",
      module: "sales",
      attachment_ids: [deletedAtt.id],
    },
    { cookie: users.b.cookie },
  );
  assert.equal(createDeleted.status, 400);
  assert.equal(createDeleted.json?.error?.code, "INVALID_ATTACHMENT");

  assert.equal(await prisma.attachmentLink.count({ where: { attachmentId: otherAtt.id } }), 0);
});

test("反例2: 关联接口校验顺序与已删除流转单拒绝", async () => {
  const attA = await uploadAttachment(users.a.cookie, "order-a.png");
  const attSales = await uploadAttachment(users.sales.cookie, "order-sales.png");
  const movement = await createMovementFixture(users.a.id);

  const nonOwnerBadType = await apiReq(
    "POST",
    `/attachments/${attA.id}/links`,
    { entity_type: "agent_ticket", entity_id: randomUUID(), remark: "原料流转附件" },
    { cookie: users.sales.cookie },
  );
  assert.equal(nonOwnerBadType.status, 404);
  assert.equal(nonOwnerBadType.json?.error?.code, "ATTACHMENT_NOT_FOUND");

  const salesBadType = await apiReq(
    "POST",
    `/attachments/${attSales.id}/links`,
    { entity_type: "agent_ticket", entity_id: randomUUID(), remark: "原料流转附件" },
    { cookie: users.sales.cookie },
  );
  assert.equal(salesBadType.status, 400);
  assert.equal(salesBadType.json?.error?.code, "INVALID_ATTACHMENT_TARGET");

  const salesMissingMovement = await apiReq(
    "POST",
    `/attachments/${attSales.id}/links`,
    { entity_type: "raw_material_movement", entity_id: randomUUID(), remark: "原料流转附件" },
    { cookie: users.sales.cookie },
  );
  assert.equal(salesMissingMovement.status, 403);

  await prisma.rawMaterialMovement.update({
    where: { id: movement.id },
    data: { deletedAt: new Date(), deletedBy: users.a.id },
  });
  const deletedMovementLink = await apiReq(
    "POST",
    `/attachments/${attA.id}/links`,
    { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" },
    { cookie: users.a.cookie },
  );
  assert.equal(deletedMovementLink.status, 404);
  assert.equal(deletedMovementLink.json?.error?.code, "ATTACHMENT_TARGET_NOT_FOUND");
});

test("反例3: 全部 404 场景在下载、关联、删除上的响应体一致", async () => {
  const randomId = randomUUID();
  const unlinked = await uploadAttachment(users.a.cookie, "unlinked-secret.png");
  const deleted = await uploadAttachment(users.a.cookie, "deleted-secret.png");
  await apiReq("DELETE", `/attachments/${deleted.id}`, undefined, { cookie: users.a.cookie });
  const movement = await createMovementFixture(users.a.id);
  const linked = await uploadAttachment(users.a.cookie, "linked-secret.png");
  await apiReq(
    "POST",
    `/attachments/${linked.id}/links`,
    { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" },
    { cookie: users.a.cookie },
  );

  const missingDl = await apiReq("GET", `/attachments/${randomId}/download`, undefined, { cookie: users.sales.cookie });
  const unlinkedDl = await apiReq("GET", `/attachments/${unlinked.id}/download`, undefined, { cookie: users.sales.cookie });
  const deletedDl = await apiReq("GET", `/attachments/${deleted.id}/download`, undefined, { cookie: users.sales.cookie });
  const linkedDl = await apiReq("GET", `/attachments/${linked.id}/download`, undefined, { cookie: users.sales.cookie });

  for (const [res, id] of [[unlinkedDl, unlinked.id], [deletedDl, deleted.id], [linkedDl, linked.id]]) {
    assert.equal(res.status, 404);
    assert.deepEqual(normalizeErrorBody(res.json, id), normalizeErrorBody(missingDl.json, randomId));
  }

  const missingDel = await apiReq("DELETE", `/attachments/${randomId}`, undefined, { cookie: users.b.cookie });
  const otherDel = await apiReq("DELETE", `/attachments/${unlinked.id}`, undefined, { cookie: users.b.cookie });
  const deletedDel = await apiReq("DELETE", `/attachments/${deleted.id}`, undefined, { cookie: users.a.cookie });
  assert.equal(missingDel.status, 404);
  assert.deepEqual(normalizeErrorBody(otherDel.json, unlinked.id), normalizeErrorBody(missingDel.json, randomId));
  assert.deepEqual(normalizeErrorBody(deletedDel.json, deleted.id), normalizeErrorBody(missingDel.json, randomId));
});

test("反例4: 全模块角色等价管理员级；已软删 production 角色不放行", async () => {
  const att = await uploadAttachment(users.a.cookie, "eq-admin.png");
  const movement = await createMovementFixture(users.a.id);
  const linkRes = await apiReq(
    "POST",
    `/attachments/${att.id}/links`,
    { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" },
    { cookie: users.a.cookie },
  );
  assert.equal(linkRes.status, 201);

  const byAllMods = await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.allMods.cookie });
  assert.equal(byAllMods.status, 200);
  assert.deepEqual(byAllMods.buffer, PNG_BYTES);

  const delByAllMods = await apiReq("DELETE", `/attachments/${att.id}`, undefined, { cookie: users.allMods.cookie });
  assert.equal(delByAllMods.status, 404);

  const byDeletedProd = await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.deletedProd.cookie });
  assert.equal(byDeletedProd.status, 404);

  const attDelProd = await uploadAttachment(users.deletedProd.cookie, "delprod-own.png");
  const linkByDeletedProd = await apiReq(
    "POST",
    `/attachments/${attDelProd.id}/links`,
    { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" },
    { cookie: users.deletedProd.cookie },
  );
  assert.equal(linkByDeletedProd.status, 403);
});

test("反例5: 并发删除与下载/关联无 500，且流转单失败清理流程可用", async () => {
  const att = await uploadAttachment(users.a.cookie, "race.png");
  const movement = await createMovementFixture(users.a.id);
  await apiReq(
    "POST",
    `/attachments/${att.id}/links`,
    { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" },
    { cookie: users.a.cookie },
  );
  const results = await Promise.all([
    apiReq("DELETE", `/attachments/${att.id}`, undefined, { cookie: users.a.cookie }),
    apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.b.cookie }),
    apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.b.cookie }),
    apiReq("POST", `/attachments/${att.id}/links`, { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" }, { cookie: users.a.cookie }),
  ]);
  for (const res of results) {
    assert.ok([200, 201, 404].includes(res.status), `unexpected status ${res.status}`);
  }

  const failedAtt = await uploadAttachment(users.sales.cookie, "cleanup.png");
  const failedLink = await apiReq(
    "POST",
    `/attachments/${failedAtt.id}/links`,
    { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" },
    { cookie: users.sales.cookie },
  );
  assert.equal(failedLink.status, 403);
  const cleanupDel = await apiReq("DELETE", `/attachments/${failedAtt.id}`, undefined, { cookie: users.sales.cookie });
  assert.equal(cleanupDel.status, 200);
  const afterCleanup = await apiReq("GET", `/attachments/${failedAtt.id}/download`, undefined, { cookie: users.sales.cookie });
  assert.equal(afterCleanup.status, 404);
});

test("反例6: 畸形 UUID 返回 400 且未登录一律 401", async () => {
  for (const badId of ["not-a-uuid", "00000000-0000-0000-0000-00000000000g", "..%2Fetc%2Fpasswd"]) {
    const dl = await apiReq("GET", `/attachments/${badId}/download`, undefined, { cookie: users.a.cookie });
    const lk = await apiReq("POST", `/attachments/${badId}/links`, { entity_type: "raw_material_movement", entity_id: randomUUID(), remark: "原料流转附件" }, { cookie: users.a.cookie });
    const rm = await apiReq("DELETE", `/attachments/${badId}`, undefined, { cookie: users.a.cookie });
    assert.equal(dl.status, 400);
    assert.equal(lk.status, 400);
    assert.equal(rm.status, 400);
  }
  const id = randomUUID();
  assert.equal((await apiReq("GET", `/attachments/${id}/download`)).status, 401);
  assert.equal((await apiReq("POST", `/attachments/${id}/links`, { entity_type: "raw_material_movement", entity_id: id, remark: "原料流转附件" })).status, 401);
  assert.equal((await apiReq("DELETE", `/attachments/${id}`)).status, 401);
});
