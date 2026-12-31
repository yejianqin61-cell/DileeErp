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
const attachmentDir = mkdtempSync(join(tmpdir(), "dilee-t17-rev-"));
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
let prodRoleId;
const createdUserIds = [];
const createdRoleIds = [];
const createdRoleKeys = [];
const createdAttachmentIds = [];
const createdTicketIds = [];
const createdMovementFixtures = [];

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

async function createRole(key, moduleKeys = [], { deletedAt = null, useExactKey = false } = {}) {
  const roleKey = useExactKey ? key : `t17rev_${key}_${RUN_TAG}`;
  const created = await prisma.role.create({
    data: {
      key: roleKey,
      name: `t17rev_${key}`,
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
  const username = `t17rev_${label}_${id.slice(0, 8)}`;
  await prisma.user.create({
    data: {
      id,
      username,
      displayName: `T17REV ${label}`,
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

async function uploadAttachment(cookie, fileName = "rev-test.png") {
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
  const unit = await prisma.unit.create({ data: { name: `urev-${tag}`, ...auditData } });
  const customer = await prisma.customer.create({ data: { customerCode: `CR-${tag}`, name: `custrev-${tag}`, ...auditData } });
  const orderNo = `SO-T17R-${tag}`;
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
    data: { name: `locrev-${tag}`, locationType: "workshop", ...auditData },
  });
  const productionOrder = await prisma.productionOrder.create({
    data: {
      productionOrderNo: `MO-T17R-${tag}`,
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
      movementNo: `MV-T17R-${tag}`,
      documentType: "issue",
      status: "draft",
      productionOrderId: productionOrder.id,
      orderNo,
      salesOrderId: salesOrder.id,
      businessDate: new Date(),
      idempotencyKey: `t17r-mv-${tag}`,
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

  prodRoleId = await createRole("prod", ["production"]);
  const salesRoleId = await createRole("sales", ["sales"]);
  const deletedProdRoleId = await createRole("delprod", ["production"], { deletedAt: new Date() });
  const deletedAllModsRoleId = await createRole("delallmods", ["sales", "procurement", "production", "warehouse", "finance", "hr"], { deletedAt: new Date() });
  const adminRoleId = await findOrCreateAdminRole();

  users = {
    a: await createUser("a", [prodRoleId]),
    b: await createUser("b", [prodRoleId]),
    sales: await createUser("sales", [salesRoleId]),
    mixed: await createUser("mixed", [deletedProdRoleId, salesRoleId]),
    deletedAdmin: await createUser("deladmin", [deletedAllModsRoleId]),
    noModule: await createUser("nomod", []),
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

test("评审反例1: 混杂遗留关联与已删/未删流转单及工单消息关联", async () => {
  const deletedMv = await createMovementFixture(users.a.id);
  const activeMv = await createMovementFixture(users.a.id);

  const attA = await uploadAttachment(users.a.cookie, "mixed-legacy.png");
  assert.equal((await apiReq("POST", `/attachments/${attA.id}/links`, { entity_type: "raw_material_movement", entity_id: deletedMv.id, remark: "原料流转附件" }, { cookie: users.a.cookie })).status, 201);
  await prisma.rawMaterialMovement.update({ where: { id: deletedMv.id }, data: { deletedAt: new Date(), deletedBy: users.a.id } });
  await prisma.attachmentLink.create({
    data: { attachmentId: attA.id, entityType: "raw_material_movement", entityId: activeMv.id, remark: "legacy-b", createdBy: users.b.id, updatedBy: users.b.id },
  });
  await prisma.attachmentLink.create({
    data: { attachmentId: attA.id, entityType: "raw_material_movement", entityId: activeMv.id, remark: "legacy-admin", createdBy: users.admin.id, updatedBy: users.admin.id },
  });
  const dlByB = await apiReq("GET", `/attachments/${attA.id}/download`, undefined, { cookie: users.b.cookie });
  const dlByAdmin = await apiReq("GET", `/attachments/${attA.id}/download`, undefined, { cookie: users.admin.cookie });
  assert.equal(dlByB.status, 404);
  assert.equal(dlByB.json?.error?.code, "NOT_FOUND");
  assert.equal(dlByAdmin.status, 404);
  assert.equal(dlByAdmin.json?.error?.code, "NOT_FOUND");

  const attB = await uploadAttachment(users.a.cookie, "owner-dual.png");
  await prisma.attachmentLink.create({
    data: { attachmentId: attB.id, entityType: "raw_material_movement", entityId: deletedMv.id, remark: "owner-del", createdBy: users.a.id, updatedBy: users.a.id },
  });
  assert.equal((await apiReq("POST", `/attachments/${attB.id}/links`, { entity_type: "raw_material_movement", entity_id: activeMv.id, remark: "原料流转附件" }, { cookie: users.a.cookie })).status, 201);
  const dlDual = await apiReq("GET", `/attachments/${attB.id}/download`, undefined, { cookie: users.b.cookie });
  assert.equal(dlDual.status, 200);
  assert.deepEqual(dlDual.buffer, PNG_BYTES);

  const attC = await uploadAttachment(users.a.cookie, "msg-only.png");
  await prisma.attachmentLink.create({
    data: { attachmentId: attC.id, entityType: "agent_ticket_message", entityId: randomUUID(), remark: "ticket-msg", createdBy: users.a.id, updatedBy: users.a.id },
  });
  assert.equal((await apiReq("GET", `/attachments/${attC.id}/download`, undefined, { cookie: users.b.cookie })).status, 404);
  assert.equal((await apiReq("GET", `/attachments/${attC.id}/download`, undefined, { cookie: users.admin.cookie })).status, 404);
});

test("评审反例2: 活跃管理员与已软删管理员在流转单附件下载和关联上的边界", async () => {
  const movement = await createMovementFixture(users.a.id);
  const linkedAtt = await uploadAttachment(users.a.cookie, "admin-mv.png");
  assert.equal((await apiReq("POST", `/attachments/${linkedAtt.id}/links`, { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" }, { cookie: users.a.cookie })).status, 201);
  const unlinkedAtt = await uploadAttachment(users.a.cookie, "admin-unlinked.png");

  const adminDlLinked = await apiReq("GET", `/attachments/${linkedAtt.id}/download`, undefined, { cookie: users.admin.cookie });
  assert.equal(adminDlLinked.status, 200);
  assert.deepEqual(adminDlLinked.buffer, PNG_BYTES);

  const adminDlUnlinked = await apiReq("GET", `/attachments/${unlinkedAtt.id}/download`, undefined, { cookie: users.admin.cookie });
  assert.equal(adminDlUnlinked.status, 404);
  assert.equal(adminDlUnlinked.json?.error?.code, "NOT_FOUND");

  const adminLinkOther = await apiReq("POST", `/attachments/${unlinkedAtt.id}/links`, { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" }, { cookie: users.admin.cookie });
  assert.equal(adminLinkOther.status, 404);
  assert.equal(adminLinkOther.json?.error?.code, "NOT_FOUND");

  const adminOwnAtt = await uploadAttachment(users.admin.cookie, "admin-own.png");
  const adminLinkOwn = await apiReq("POST", `/attachments/${adminOwnAtt.id}/links`, { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" }, { cookie: users.admin.cookie });
  assert.equal(adminLinkOwn.status, 201);

  const delAdminDl = await apiReq("GET", `/attachments/${linkedAtt.id}/download`, undefined, { cookie: users.deletedAdmin.cookie });
  assert.equal(delAdminDl.status, 404);
  assert.equal(delAdminDl.json?.error?.code, "NOT_FOUND");

  const delAdminOwnAtt = await uploadAttachment(users.deletedAdmin.cookie, "deladmin-own.png");
  const delAdminLink = await apiReq("POST", `/attachments/${delAdminOwnAtt.id}/links`, { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" }, { cookie: users.deletedAdmin.cookie });
  assert.equal(delAdminLink.status, 403);
});

test("评审反例3: entity_type 大小写/空白/工单消息变体与非法 entity_id", async () => {
  const att = await uploadAttachment(users.a.cookie, "bad-target.png");
  const validId = randomUUID();
  for (const entityType of ["RAW_MATERIAL_MOVEMENT", "raw_material_movement ", " raw_material_movement", "agent_ticket_message"]) {
    const res = await apiReq("POST", `/attachments/${att.id}/links`, { entity_type: entityType, entity_id: validId, remark: "原料流转附件" }, { cookie: users.a.cookie });
    assert.equal(res.status, 400);
    assert.equal(res.json?.error?.code, "INVALID_ATTACHMENT_TARGET");
  }
  const badEntityId = await apiReq("POST", `/attachments/${att.id}/links`, { entity_type: "raw_material_movement", entity_id: "abc", remark: "原料流转附件" }, { cookie: users.a.cookie });
  assert.equal(badEntityId.status, 400);
  assert.equal(await prisma.attachmentLink.count({ where: { attachmentId: att.id } }), 0);
});

test("评审反例4: 磁盘文件缺失时未授权下载仍返回 404 且与随机 UUID 一致", async () => {
  const att = await uploadAttachment(users.a.cookie, "missing-blob.png");
  rmSync(join(attachmentDir, att.storageKey), { force: true });
  const randomId = randomUUID();

  const missingRes = await apiReq("GET", `/attachments/${randomId}/download`, undefined, { cookie: users.b.cookie });
  const deniedRes = await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.b.cookie });
  assert.equal(deniedRes.status, 404);
  assert.equal(deniedRes.json?.error?.code, "NOT_FOUND");
  assert.deepEqual(normalizeErrorBody(deniedRes.json, att.id), normalizeErrorBody(missingRes.json, randomId));
});

test("评审反例5: 已关联流转单或工单的附件被软删后下载与再关联均返回 404", async () => {
  const movement = await createMovementFixture(users.a.id);
  const mvAtt = await uploadAttachment(users.a.cookie, "softdel-mv.png");
  assert.equal((await apiReq("POST", `/attachments/${mvAtt.id}/links`, { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" }, { cookie: users.a.cookie })).status, 201);
  assert.equal((await apiReq("GET", `/attachments/${mvAtt.id}/download`, undefined, { cookie: users.b.cookie })).status, 200);
  assert.equal((await apiReq("DELETE", `/attachments/${mvAtt.id}`, undefined, { cookie: users.a.cookie })).status, 200);

  const randomId = randomUUID();
  const missingRes = await apiReq("GET", `/attachments/${randomId}/download`, undefined, { cookie: users.b.cookie });
  const afterDel = await apiReq("GET", `/attachments/${mvAtt.id}/download`, undefined, { cookie: users.b.cookie });
  assert.equal(afterDel.status, 404);
  assert.deepEqual(normalizeErrorBody(afterDel.json, mvAtt.id), normalizeErrorBody(missingRes.json, randomId));
  assert.equal((await apiReq("POST", `/attachments/${mvAtt.id}/links`, { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" }, { cookie: users.a.cookie })).status, 404);

  const ticketAtt = await uploadAttachment(users.a.cookie, "softdel-ticket.png");
  const ticketRes = await apiReq(
    "POST",
    "/business-query/tickets",
    { client_request_id: `t17r-${randomUUID().slice(0, 8)}`, text: "ticket softdel", module: "sales", attachment_ids: [ticketAtt.id] },
    { cookie: users.a.cookie },
  );
  assert.equal(ticketRes.status, 201);
  createdTicketIds.push(ticketRes.json.data.id);
  assert.equal((await apiReq("DELETE", `/attachments/${ticketAtt.id}`, undefined, { cookie: users.a.cookie })).status, 200);
  assert.equal((await apiReq("GET", `/business-query/tickets/${ticketRes.json.data.id}/attachments/${ticketAtt.id}`, undefined, { cookie: users.a.cookie })).status, 404);
});

test("评审反例6: 大写 UUID、中文文件名响应头隔离与重复关联", async () => {
  const fileName = "机密报表-评审.png";
  const att = await uploadAttachment(users.a.cookie, fileName);
  const upperId = att.id.toUpperCase();

  const denied = await apiReq("GET", `/attachments/${upperId}/download`, undefined, { cookie: users.b.cookie });
  assert.equal(denied.status, 404);
  assert.equal(denied.json?.error?.code, "NOT_FOUND");
  assert.equal(denied.headers.get("content-disposition"), null);
  assert.equal(JSON.stringify(denied.json).includes(fileName), false);

  const allowed = await apiReq("GET", `/attachments/${upperId}/download`, undefined, { cookie: users.a.cookie });
  assert.equal(allowed.status, 200);
  assert.deepEqual(allowed.buffer, PNG_BYTES);

  const movement = await createMovementFixture(users.a.id);
  const lk1 = await apiReq("POST", `/attachments/${upperId}/links`, { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" }, { cookie: users.a.cookie });
  const lk2 = await apiReq("POST", `/attachments/${att.id}/links`, { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" }, { cookie: users.a.cookie });
  assert.equal(lk1.status, 201);
  assert.equal(lk2.status, 201);
  assert.equal((await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.b.cookie })).status, 200);
});

test("评审反例7: 已删 production 与活跃 sales 叠加不放行，动态赋权/撤权同会话即时生效", async () => {
  const movement = await createMovementFixture(users.a.id);
  const att = await uploadAttachment(users.a.cookie, "live-role.png");
  assert.equal((await apiReq("POST", `/attachments/${att.id}/links`, { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" }, { cookie: users.a.cookie })).status, 201);

  assert.equal((await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.mixed.cookie })).status, 404);
  const mixedOwn = await uploadAttachment(users.mixed.cookie, "mixed-own.png");
  assert.equal((await apiReq("POST", `/attachments/${mixedOwn.id}/links`, { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" }, { cookie: users.mixed.cookie })).status, 403);

  const tempProdRoleId = await createRole("dynprod", ["production"]);
  await prisma.userRole.create({ data: { userId: users.mixed.id, roleId: tempProdRoleId } });
  assert.equal((await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.mixed.cookie })).status, 200);

  await prisma.role.update({ where: { id: tempProdRoleId }, data: { deletedAt: new Date(), deletedBy: SYSTEM_USER_ID } });
  assert.equal((await apiReq("GET", `/attachments/${att.id}/download`, undefined, { cookie: users.mixed.cookie })).status, 404);
});

test("评审反例8: 无模块权限用户完整边界（自有可传可下可删、关联拒绝、他人 404）", async () => {
  const movement = await createMovementFixture(users.a.id);
  const otherAtt = await uploadAttachment(users.a.cookie, "other-for-nomod.png");
  assert.equal((await apiReq("POST", `/attachments/${otherAtt.id}/links`, { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" }, { cookie: users.a.cookie })).status, 201);

  assert.equal((await apiReq("GET", `/attachments/${otherAtt.id}/download`, undefined, { cookie: users.noModule.cookie })).status, 404);

  const ownAtt = await uploadAttachment(users.noModule.cookie, "nomod-own.png");
  const ownDl = await apiReq("GET", `/attachments/${ownAtt.id}/download`, undefined, { cookie: users.noModule.cookie });
  assert.equal(ownDl.status, 200);
  assert.deepEqual(ownDl.buffer, PNG_BYTES);

  assert.equal((await apiReq("POST", `/attachments/${ownAtt.id}/links`, { entity_type: "agent_ticket", entity_id: movement.id, remark: "原料流转附件" }, { cookie: users.noModule.cookie })).status, 400);
  assert.equal((await apiReq("POST", `/attachments/${ownAtt.id}/links`, { entity_type: "raw_material_movement", entity_id: movement.id, remark: "原料流转附件" }, { cookie: users.noModule.cookie })).status, 403);
  assert.equal(await prisma.attachmentLink.count({ where: { attachmentId: ownAtt.id } }), 0);

  assert.equal((await apiReq("DELETE", `/attachments/${ownAtt.id}`, undefined, { cookie: users.noModule.cookie })).status, 200);
  assert.equal((await apiReq("GET", `/attachments/${ownAtt.id}/download`, undefined, { cookie: users.noModule.cookie })).status, 404);
});
