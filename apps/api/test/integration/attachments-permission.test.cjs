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
process.env.AGENT_TICKETS_ENABLED = "true";
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t17-att-"));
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
const createdMovementFixtures = [];

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

async function createRole(key, moduleKeys = []) {
  const existing = await prisma.role.findFirst({ where: { key, deletedAt: null }, include: { permissions: true } });
  if (existing && moduleKeys.length === 0 && existing.permissions.length === 0) {
    return existing.id;
  }
  if (existing && key === "administrator") {
    return existing.id;
  }
  const roleKey = `t17_${key}_${RUN_TAG}`;
  const created = await prisma.role.create({
    data: {
      key: roleKey,
      name: `t17_${key}`,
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

async function createUser(label, roleIds) {
  const id = randomUUID();
  const username = `t17_${label}_${id.slice(0, 8)}`;
  await prisma.user.create({
    data: {
      id,
      username,
      displayName: `T17 ${label}`,
      passwordHash: "not-a-real-hash",
      isActive: true,
      createdBy: id,
      updatedBy: id,
    },
  });
  createdUserIds.push(id);
  for (const roleId of roleIds) {
    await prisma.userRole.create({
      data: { userId: id, roleId },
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

async function uploadAttachment(cookie, fileName = "secret-voucher.png") {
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
  const unit = await prisma.unit.create({ data: { name: `u-${tag}`, ...auditData } });
  const customer = await prisma.customer.create({ data: { customerCode: `C-${tag}`, name: `cust-${tag}`, ...auditData } });
  const orderNo = `SO-T17-${tag}`;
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
    data: { name: `loc-${tag}`, locationType: "workshop", ...auditData },
  });
  const productionOrder = await prisma.productionOrder.create({
    data: {
      productionOrderNo: `MO-T17-${tag}`,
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
      movementNo: `MV-T17-${tag}`,
      documentType: "issue",
      status: "draft",
      productionOrderId: productionOrder.id,
      orderNo,
      salesOrderId: salesOrder.id,
      businessDate: new Date(),
      idempotencyKey: `t17-mv-${tag}`,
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

async function createTicketWithAttachment(owner, attachmentId, { visibility = "finance" } = {}) {
  const res = await apiReq(
    "POST",
    "/business-query/tickets",
    {
      client_request_id: `t17-${randomUUID().slice(0, 8)}`,
      text: "t17 ticket text",
      module: visibility === "finance" ? "finance" : "sales",
      attachment_ids: [attachmentId],
    },
    { cookie: owner.cookie },
  );
  assert.equal(res.status, 201);
  createdTicketIds.push(res.json.data.id);
  return res.json.data;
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

  const productionRoleId = await createRole("prod", ["production"]);
  const salesRoleId = await createRole("sales", ["sales"]);
  const adminRoleId = await createRole("administrator", []);
  const noModuleRoleId = await createRole("nomodule", []);

  users = {
    userA: await createUser("a", [productionRoleId]),
    userB: await createUser("b", [productionRoleId]),
    userC: await createUser("c", [salesRoleId]),
    admin: await createUser("admin", [adminRoleId]),
    noModule: await createUser("nomod", [noModuleRoleId]),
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

beforeEach(() => {
  process.env.AGENT_TICKETS_ENABLED = "true";
});

test("用例1: 乙下载甲上传、未关联的附件 → 404，响应体与随机 UUID 一致，不含文件名", async () => {
  const fileName = "private-report-case1.png";
  const att = await uploadAttachment(users.userA.cookie, fileName);
  const randomId = randomUUID();

  const missingRes = await apiReq("GET", `/attachments/${randomId}/download`, undefined, { cookie: users.userB.cookie });
  const deniedRes = await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.userB.cookie });

  assert.equal(missingRes.status, 404);
  assert.equal(deniedRes.status, 404);
  assert.equal(deniedRes.json?.error?.code, "NOT_FOUND");
  assert.equal(deniedRes.json?.error?.message, "附件不存在");
  assert.deepEqual(normalizeErrorBody(deniedRes.json, att.id), normalizeErrorBody(missingRes.json, randomId));
  assert.equal(JSON.stringify(deniedRes.json).includes(fileName), false);
});

test("用例2: 甲下载自己的附件 → 200，内容一致", async () => {
  const att = await uploadAttachment(users.userA.cookie, "own-file.png");
  const res = await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.userA.cookie });
  assert.equal(res.status, 200);
  assert.deepEqual(res.buffer, PNG_BYTES);
});

test("用例3: 财务可见工单的附件：无权查看的乙走通用接口 404；工单提出人走工单接口 200", async () => {
  const att = await uploadAttachment(users.userA.cookie, "finance-ticket.png");
  const ticket = await createTicketWithAttachment(users.userA, att.id, { visibility: "finance" });

  const viaGeneric = await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.userB.cookie });
  assert.equal(viaGeneric.status, 404);
  assert.equal(viaGeneric.json?.error?.code, "NOT_FOUND");

  const viaTicket = await apiReq("GET", `/business-query/tickets/${ticket.id}/attachments/${att.id}`, undefined, { cookie: users.userA.cookie });
  assert.equal(viaTicket.status, 200);
  assert.deepEqual(viaTicket.buffer, PNG_BYTES);
});

test("用例4: 流转单凭证：有生产权限的乙 200；只有销售权限的丙 404；流转单删除后的乙 404", async () => {
  const att = await uploadAttachment(users.userA.cookie, "voucher.png");
  const movement = await createMovementFixture(users.userA.id);
  const linkRes = await apiReq(
    "POST",
    `/attachments/${att.id}/links`,
    { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" },
    { cookie: users.userA.cookie },
  );
  assert.equal(linkRes.status, 201);

  const byProd = await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.userB.cookie });
  assert.equal(byProd.status, 200);
  assert.deepEqual(byProd.buffer, PNG_BYTES);

  const bySales = await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.userC.cookie });
  assert.equal(bySales.status, 404);
  assert.equal(bySales.json?.error?.code, "NOT_FOUND");

  await prisma.rawMaterialMovement.update({
    where: { id: movement.id },
    data: { deletedAt: new Date(), deletedBy: users.userA.id },
  });

  const afterDelete = await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.userB.cookie });
  assert.equal(afterDelete.status, 404);
  assert.equal(afterDelete.json?.error?.code, "NOT_FOUND");
});

test("用例5: 管理员通过通用接口下载他人的工单附件 → 404", async () => {
  const att = await uploadAttachment(users.userA.cookie, "admin-cannot-dl-ticket.png");
  await createTicketWithAttachment(users.userA, att.id, { visibility: "normal" });

  const res = await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.admin.cookie });
  assert.equal(res.status, 404);
  assert.equal(res.json?.error?.code, "NOT_FOUND");
});

test("用例6: 乙把甲的附件关联到流转单或乙自己的工单 → 都是 404，不产生关联行", async () => {
  const att = await uploadAttachment(users.userA.cookie, "case6.png");
  const movement = await createMovementFixture(users.userA.id);
  const ticketRes = await apiReq(
    "POST",
    "/business-query/tickets",
    { client_request_id: `t17-c6-${randomUUID().slice(0, 8)}`, text: "case6 ticket", module: "sales" },
    { cookie: users.userB.cookie },
  );
  assert.equal(ticketRes.status, 201);
  createdTicketIds.push(ticketRes.json.data.id);

  const linkMovement = await apiReq(
    "POST",
    `/attachments/${att.id}/links`,
    { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" },
    { cookie: users.userB.cookie },
  );
  assert.equal(linkMovement.status, 404);
  assert.equal(linkMovement.json?.error?.code, "NOT_FOUND");

  const linkTicket = await apiReq(
    "POST",
    `/attachments/${att.id}/links`,
    { entity_type: "agent_ticket", entity_id: ticketRes.json.data.id, remark: "工单附件" },
    { cookie: users.userB.cookie },
  );
  assert.equal(linkTicket.status, 404);
  assert.equal(linkTicket.json?.error?.code, "NOT_FOUND");

  const count = await prisma.attachmentLink.count({ where: { attachmentId: att.id } });
  assert.equal(count, 0);
});

test("用例7: 甲把自己的附件用通用接口关联到 agent_ticket → 400，不产生关联行", async () => {
  const att = await uploadAttachment(users.userA.cookie, "case7.png");
  const res = await apiReq(
    "POST",
    `/attachments/${att.id}/links`,
    { entity_type: "agent_ticket", entity_id: randomUUID(), remark: "工单附件" },
    { cookie: users.userA.cookie },
  );
  assert.equal(res.status, 400);
  assert.equal(res.json?.error?.code, "INVALID_ATTACHMENT_TARGET");
  assert.equal(await prisma.attachmentLink.count({ where: { attachmentId: att.id } }), 0);
});

test("用例8: 甲有生产权限，关联到存在的流转单成功；关联到不存在的流转单 404", async () => {
  const att = await uploadAttachment(users.userA.cookie, "case8.png");
  const movement = await createMovementFixture(users.userA.id);

  const okRes = await apiReq(
    "POST",
    `/attachments/${att.id}/links`,
    { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" },
    { cookie: users.userA.cookie },
  );
  assert.equal(okRes.status, 201);

  const missingRes = await apiReq(
    "POST",
    `/attachments/${att.id}/links`,
    { entity_type: "raw_material_movement", entity_id: randomUUID(), remark: "原料流转附件" },
    { cookie: users.userA.cookie },
  );
  assert.equal(missingRes.status, 404);
  assert.equal(missingRes.json?.error?.code, "ATTACHMENT_TARGET_NOT_FOUND");
});

test("用例9: 只有销售权限的丙把自己的附件关联到流转单 → 403，不产生关联行", async () => {
  const att = await uploadAttachment(users.userC.cookie, "case9.png");
  const movement = await createMovementFixture(users.userA.id);

  const res = await apiReq(
    "POST",
    `/attachments/${att.id}/links`,
    { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" },
    { cookie: users.userC.cookie },
  );
  assert.equal(res.status, 403);
  assert.equal(await prisma.attachmentLink.count({ where: { attachmentId: att.id } }), 0);
});

test("用例10: 乙删除甲的附件 404；管理员删除甲的附件 404；甲删除自己的成功且之后下载 404", async () => {
  const att = await uploadAttachment(users.userA.cookie, "case10.png");

  const byOther = await apiReq("DELETE", `/attachments/${att.id}`, undefined, { cookie: users.userB.cookie });
  assert.equal(byOther.status, 404);
  assert.equal(byOther.json?.error?.code, "NOT_FOUND");

  const byAdmin = await apiReq("DELETE", `/attachments/${att.id}`, undefined, { cookie: users.admin.cookie });
  assert.equal(byAdmin.status, 404);
  assert.equal(byAdmin.json?.error?.code, "NOT_FOUND");

  const byOwner = await apiReq("DELETE", `/attachments/${att.id}`, undefined, { cookie: users.userA.cookie });
  assert.equal(byOwner.status, 200);

  const dlAfter = await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.userA.cookie });
  assert.equal(dlAfter.status, 404);
  assert.equal(dlAfter.json?.error?.code, "NOT_FOUND");
});

test("用例11: :id 为 abc 的下载、关联、删除 → 都是 400", async () => {
  const dl = await apiReq("GET", "/attachments/abc/download", undefined, { cookie: users.userA.cookie });
  assert.equal(dl.status, 400);

  const link = await apiReq(
    "POST",
    "/attachments/abc/links",
    { entity_type: "raw_material_movement", entity_id: randomUUID(), remark: "原料流转附件" },
    { cookie: users.userA.cookie },
  );
  assert.equal(link.status, 400);

  const del = await apiReq("DELETE", "/attachments/abc", undefined, { cookie: users.userA.cookie });
  assert.equal(del.status, 400);
});

test("用例12: 乙建立的遗留关联把甲的附件挂到流转单，有生产权限的乙下载 → 404", async () => {
  const att = await uploadAttachment(users.userA.cookie, "legacy-link.png");
  const movement = await createMovementFixture(users.userA.id);
  await prisma.attachmentLink.create({
    data: {
      attachmentId: att.id,
      entityType: "raw_material_movement",
      entityId: movement.id,
      remark: "legacy link by B",
      createdBy: users.userB.id,
      updatedBy: users.userB.id,
    },
  });

  const res = await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.userB.cookie });
  assert.equal(res.status, 404);
  assert.equal(res.json?.error?.code, "NOT_FOUND");
  assert.equal(res.json?.error?.message, "附件不存在");
});
