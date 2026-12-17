import { NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import {
  SPEC_DETAIL_LABEL_KEYS,
  SPEC_DETAIL_LABEL_MAX_LENGTH,
  SPEC_DETAIL_LABELS,
  SPEC_MATERIAL_KEYS,
  SPEC_SCALAR_FIELDS,
  type SpecScalarKey,
} from "@dilee/shared";
import type { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import type { PrismaService } from "../../platform/database/prisma.service";
import { normalizeItemNo } from "./item-no";
import { normalizeRowImageIds, SALES_ORDER_IMAGE_SUMMARY } from "./sales-order-images.helper";
import { isMaterialCategoryKey, materialCategoryLabel } from "./sales-material-labels";

export type SpecScalarFields = Partial<Record<SpecScalarKey, string | null>>;

export type SpecDetailInput = {
  group_name: string;
  name: string;
  color?: string;
  barcode?: string;
  quantity?: string;
  unit?: string;
  sort_order?: number;
  image_ids?: string[];
  image_id?: string;
};

export type MaterialRefInput = { spec_key: string; material_id: string };

export const MATERIAL_REF_INCLUDE = {
  where: { deletedAt: null },
  include: {
    material: {
      select: {
        id: true,
        materialCode: true,
        name: true,
        specificationModel: true,
        color: true,
        image: { select: { sha256: true, updatedAt: true } },
      },
    },
  },
} as const;

export const MATERIAL_EXTRA_LIMIT = 20;
export const MATERIAL_EXTRA_LABEL_MAX_LENGTH = 50;
export const MATERIAL_EXTRA_CONTENT_MAX_LENGTH = 1000;

export type MaterialExtraInput = {
  label?: string;
  content?: string | null;
  material_id?: string | null;
  sort_order?: number;
  spec_key?: string | null;
  image_ids?: string[];
  image_id?: string | null;
};

export const MATERIAL_EXTRA_INCLUDE = {
  where: { deletedAt: null },
  orderBy: { sortOrder: "asc" },
  include: {
    material: {
      select: {
        id: true,
        materialCode: true,
        name: true,
        specificationModel: true,
        color: true,
        image: { select: { sha256: true, updatedAt: true } },
      },
    },
    image: { select: SALES_ORDER_IMAGE_SUMMARY },
    image2: { select: SALES_ORDER_IMAGE_SUMMARY },
    image3: { select: SALES_ORDER_IMAGE_SUMMARY },
  },
} as const;

/** 自定义细分明细列名归一与白名单/长度校验（空值丢弃，代表使用默认名）。 */
export function normalizeSpecDetailLabels(input: Record<string, unknown> | null | undefined): Record<string, string> {
  const labels: Record<string, string> = {};
  if (!input) return labels;
  for (const [key, value] of Object.entries(input)) {
    if (!SPEC_DETAIL_LABEL_KEYS.includes(key)) {
      throw new UnprocessableEntityException({
        code: "SPEC_DETAIL_LABEL_KEY_UNSUPPORTED",
        message: `「${key}」不是细分明细的列（可自定义的只有：${SPEC_DETAIL_LABELS.map(([, label]) => label).join("、")}）`,
        details: [{ key }],
      });
    }
    const text = String(value ?? "").trim();
    if (!text) continue;
    if (text.length > SPEC_DETAIL_LABEL_MAX_LENGTH) {
      throw new UnprocessableEntityException({
        code: "SPEC_DETAIL_LABEL_TOO_LONG",
        message: `列名「${text}」超过 ${SPEC_DETAIL_LABEL_MAX_LENGTH} 字（表头要印在一格里）`,
        details: [{ key, max: SPEC_DETAIL_LABEL_MAX_LENGTH }],
      });
    }
    labels[key] = text;
  }
  return labels;
}

/** 默认细分明细列名 + 本单自定义覆盖合并。 */
export function specDetailLabelsWithDefaults(overrides: Record<string, unknown> | null | undefined): Record<string, string> {
  const merged = Object.fromEntries(SPEC_DETAIL_LABELS.map(([key, label]) => [key, label])) as Record<string, string>;
  for (const key of SPEC_DETAIL_LABEL_KEYS) {
    const value = overrides?.[key];
    const text = typeof value === "string" ? value.trim() : "";
    if (text) merged[key] = text;
  }
  return merged;
}

/** 「其它 / 同类目再加一款」行的归一与校验。 */
export function normalizeMaterialExtras(
  input: MaterialExtraInput[] | null | undefined,
): Array<{ label: string; content: string | null; materialId: string | null; specKey: string | null; imageIds?: string[]; sort_order: number }> {
  const rows: Array<{ label: string; content: string | null; materialId: string | null; specKey: string | null; imageIds?: string[]; sort_order: number }> = [];
  for (const [index, row] of (input ?? []).entries()) {
    const specKey = row?.spec_key ? String(row.spec_key).trim() : null;
    const givenLabel = String(row?.label ?? "").trim();
    const content = String(row?.content ?? "").trim();
    const materialId = row?.material_id ? String(row.material_id) : null;
    const imageIds = normalizeRowImageIds(row, "material_extras", specKey ?? givenLabel);
    if (!givenLabel && !content && !materialId && !imageIds.length) continue;
    if (specKey && !isMaterialCategoryKey(specKey)) {
      throw new UnprocessableEntityException({
        code: "MATERIAL_EXTRA_SPEC_KEY_UNSUPPORTED",
        message: `「其它」第 ${index + 1} 行指定的固定类目「${specKey}」不存在：类目只能是材料明细那 18 项之一`,
        details: [{ row: index + 1, spec_key: specKey }],
      });
    }
    const label = specKey ? materialCategoryLabel(specKey) : givenLabel;
    if (!label) {
      throw new UnprocessableEntityException({
        code: "MATERIAL_EXTRA_LABEL_REQUIRED",
        message: `「其它」第 ${index + 1} 行没有类目名：类目印在工艺单的「材料」那一列，不能为空`,
        details: [{ row: index + 1 }],
      });
    }
    if (!specKey && label.length > MATERIAL_EXTRA_LABEL_MAX_LENGTH) {
      throw new UnprocessableEntityException({
        code: "MATERIAL_EXTRA_LABEL_TOO_LONG",
        message: `「其它」第 ${index + 1} 行的类目名「${label}」超过 ${MATERIAL_EXTRA_LABEL_MAX_LENGTH} 字（材料那一列只有一格）`,
        details: [{ row: index + 1, max: MATERIAL_EXTRA_LABEL_MAX_LENGTH }],
      });
    }
    if (content.length > MATERIAL_EXTRA_CONTENT_MAX_LENGTH) {
      throw new UnprocessableEntityException({
        code: "MATERIAL_EXTRA_CONTENT_TOO_LONG",
        message: `「其它」第 ${index + 1} 行的内容超过 ${MATERIAL_EXTRA_CONTENT_MAX_LENGTH} 字`,
        details: [{ row: index + 1, max: MATERIAL_EXTRA_CONTENT_MAX_LENGTH }],
      });
    }
    if (!content && !materialId) {
      throw new UnprocessableEntityException({
        code: "MATERIAL_EXTRA_CONTENT_REQUIRED",
        message: `「其它」第 ${index + 1} 行（${label}）既没有内容也没有引用物料：请至少填一样`,
        details: [{ row: index + 1 }],
      });
    }
    rows.push({ label, content: content || null, materialId, specKey, ...(imageIds.length ? { imageIds } : {}), sort_order: row.sort_order ?? rows.length });
  }
  if (rows.length > MATERIAL_EXTRA_LIMIT) {
    throw new UnprocessableEntityException({
      code: "MATERIAL_EXTRA_LIMIT_EXCEEDED",
      message: `「其它」最多 ${MATERIAL_EXTRA_LIMIT} 行（工艺单是一张 A4 纸，再多就印不下了）`,
      details: [{ max: MATERIAL_EXTRA_LIMIT, count: rows.length }],
    });
  }
  return rows;
}

/** Prisma 行（camelCase 列名）或快照（snake_case 请求键）→ 37 个细化标量的请求键映射。 */
export function specScalarRow(row: Record<string, unknown>): Record<SpecScalarKey, string | null> {
  const values = {} as Record<SpecScalarKey, string | null>;
  for (const [key, column] of SPEC_SCALAR_FIELDS) {
    const fromRequestKey = row[key];
    const raw = fromRequestKey === undefined || fromRequestKey === null ? row[column] : fromRequestKey;
    values[key] = raw === undefined || raw === null ? null : String(raw);
  }
  return values;
}

const PIECE_UNITS = new Set(["pcs", "pc", "piece", "pieces", "支", "只", "个", "把"]);
const DOZEN_UNITS = new Set(["dz", "doz", "dozen", "打"]);

/** 单位同义词归一（不做跨单位换算）。 */
export function normalizeSpecUnit(unit: string | null | undefined): string | null {
  if (!unit) return null;
  const key = unit.trim().toLowerCase().replace(/[.。]$/, "");
  if (!key) return null;
  if (PIECE_UNITS.has(key)) return "piece";
  if (DOZEN_UNITS.has(key)) return "dozen";
  return key;
}

/** 明细数量合计与单头数量的非阻塞一致性核对提示。 */
export function computeSpecQuantityNotice(order: {
  quantity: Prisma.Decimal;
  unit: string;
  specDetails: { quantity: Prisma.Decimal | null; unit: string | null }[];
}): string | null {
  const lines = order.specDetails.filter((line) => line.quantity !== null);
  if (!lines.length) return null;
  const headUnit = normalizeSpecUnit(order.unit);
  const comparable = lines.every((line) => {
    const unit = normalizeSpecUnit(line.unit);
    return unit === null || unit === headUnit;
  });
  if (!comparable) return `明细数量与单头数量无法核对：明细单位与单头单位（${order.unit}）不一致，跨单位不做合计。`;
  const total = lines.reduce((sum, line) => sum.plus(line.quantity ?? 0), new Prisma.Decimal(0));
  if (total.eq(order.quantity)) return null;
  return `明细数量合计 ${total.toString()} 与单头数量 ${order.quantity.toString()} ${order.unit} 不一致，请核对。`;
}

/** 改动后需要重算下游的核心字段集合。 */
export const CORE_LOCK_FIELDS = [
  "product_name",
  "product_spec",
  "quantity",
  "unit",
  "currency",
  "unit_price",
  "total_amount",
  "tax_rate",
  "settlement_unit_price",
  "receivable_amount",
  "local_currency_amount",
] as const;

export type CoreLockField = (typeof CORE_LOCK_FIELDS)[number];

const CORE_FIELD_COLUMN: Record<CoreLockField, string> = {
  product_name: "productName",
  product_spec: "productSpec",
  quantity: "quantity",
  unit: "unit",
  currency: "currency",
  unit_price: "unitPrice",
  total_amount: "totalAmount",
  tax_rate: "taxRate",
  settlement_unit_price: "settlementUnitPrice",
  receivable_amount: "receivableAmount",
  local_currency_amount: "localCurrencyAmount",
};

const CORE_DECIMAL_FIELDS: ReadonlySet<CoreLockField> = new Set([
  "quantity",
  "unit_price",
  "total_amount",
  "tax_rate",
  "settlement_unit_price",
  "receivable_amount",
  "local_currency_amount",
]);

function coreText(value: unknown): string {
  return value === null || value === undefined ? "" : String(value).trim();
}

function coreDecimal(value: unknown): string | null {
  const text = coreText(value);
  if (!text) return null;
  try {
    return new Prisma.Decimal(text).toString();
  } catch {
    return `invalid:${text}`;
  }
}

/** 按实际数值/文本变化判定核心字段是否被修改（忽略整表单原值回传）。 */
export function coreFieldsActuallyChanged(current: Record<string, unknown>, input: Record<string, unknown>): boolean {
  return CORE_LOCK_FIELDS.some((field) => {
    const next = input[field];
    if (next === undefined) return false;
    const previous = current[CORE_FIELD_COLUMN[field]];
    return CORE_DECIMAL_FIELDS.has(field) ? coreDecimal(next) !== coreDecimal(previous) : coreText(next) !== coreText(previous);
  });
}

/** 提取请求中显式传入的 37 个细化标量（空串落 `null` 清空，未传忽略）。 */
export function extractSpecScalars(input: Record<string, unknown>): Record<string, string | null> {
  const data: Record<string, string | null> = {};
  for (const [key, column] of SPEC_SCALAR_FIELDS) {
    const value = input[key];
    if (value === undefined) continue;
    data[column] = value === "" ? null : (value as string | null);
  }
  return data;
}

/** 版本快照用的细化字段合并（当前值打底、请求值覆盖）。 */
export function mergeSpecSnapshotSource(current: Record<string, unknown>, input: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const [key, column] of SPEC_SCALAR_FIELDS) {
    const fromInput = input[key];
    merged[key] = fromInput !== undefined ? fromInput : current[column] ?? null;
  }
  if (input.spec_details !== undefined) merged.spec_details = input.spec_details;
  if (input.material_extras !== undefined) merged.material_extras = input.material_extras;
  const labels = input.spec_detail_labels !== undefined ? input.spec_detail_labels : current.specDetailLabels;
  if (labels !== undefined) merged.spec_detail_labels = labels;
  if (input.material_refs !== undefined) merged.material_refs = input.material_refs;
  if (input.slot_images !== undefined) merged.slot_images = input.slot_images;
  return merged;
}

export function compactJsonObject(value: object): Prisma.JsonObject {
  return JSON.parse(JSON.stringify(value, (_key, item) => (item === undefined ? undefined : item))) as Prisma.JsonObject;
}

/** 生成销售单版本快照 JSON。 */
export function buildSalesOrderSnapshot(input: Record<string, unknown>, customer: object, contact: object | null): Prisma.InputJsonValue {
  const specFields: Record<string, unknown> = {};
  for (const [key] of SPEC_SCALAR_FIELDS) specFields[key] = input[key] ?? null;
  if (input.spec_details !== undefined) specFields.spec_details = input.spec_details;
  if (input.material_extras !== undefined) specFields.material_extras = input.material_extras;
  if (input.material_refs !== undefined) specFields.material_refs = input.material_refs;
  if (input.slot_images !== undefined) specFields.slot_images = input.slot_images;

  return compactJsonObject({
    order_no: input.order_no,
    customer,
    contact,
    customer_po_no: input.customer_po_no,
    external_contract_no: input.external_contract_no,
    order_date: input.order_date,
    product_name: input.product_name,
    product_spec: input.product_spec,
    quantity: input.quantity,
    unit: input.unit,
    delivery_date: input.delivery_date,
    currency: input.currency,
    unit_price: input.unit_price,
    total_amount: input.total_amount,
    tax_rate: input.tax_rate,
    settlement_unit_price: input.settlement_unit_price,
    receivable_amount: input.receivable_amount,
    settlement_method: input.settlement_method,
    local_currency_amount: input.local_currency_amount,
    item_no: normalizeItemNo(input.item_no as string | null | undefined),
    reorder_from_order_no: (input.reorder_from_order_no as string | null | undefined)?.trim() || null,
    extension_data: input.extension_data ?? {},
    ...specFields,
  });
}

/** 批量校验引用的物料全部存在且未软删。 */
export async function assertMaterialsExist(prisma: PrismaService, materialIds: Iterable<string>): Promise<void> {
  const ids = [...new Set(materialIds)];
  if (!ids.length) return;
  const found = await prisma.material.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true } });
  const known = new Set(found.map((row) => row.id));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length) {
    throw new NotFoundException({
      code: "MATERIAL_NOT_FOUND",
      message: `引用的物料不存在或已删除（${missing.length} 个）：请刷新物料清单后重选`,
      details: missing.map((id) => ({ material_id: id })),
    });
  }
}

/** 整块替换销售单细分明细行（软删旧行 + 批量插入新行）。 */
export async function replaceSpecDetails(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  salesOrderId: string,
  details: SpecDetailInput[] | undefined,
  user: CurrentUser,
): Promise<void> {
  if (details === undefined) return;
  const rows = details.map((detail, index) => {
    const imageIds = normalizeRowImageIds(detail, "spec_details", String(detail.name ?? ""));
    return {
      salesOrderId,
      groupName: detail.group_name,
      name: detail.name,
      color: detail.color,
      barcode: detail.barcode,
      quantity: detail.quantity,
      unit: detail.unit,
      imageId: imageIds[0] ?? null,
      imageId2: imageIds[1] ?? null,
      imageId3: imageIds[2] ?? null,
      sortOrder: detail.sort_order ?? index,
      ...audit.create(user),
    };
  });
  await tx.salesOrderSpecDetail.updateMany({
    where: { salesOrderId, deletedAt: null },
    data: { deletedAt: new Date(), deletedBy: user.id, updatedBy: user.id },
  });
  if (!rows.length) return;
  await tx.salesOrderSpecDetail.createMany({ data: rows });
}

/** 逐栏位对齐 18 格物料引用（复活/更新/软删/插入，规避 `(salesOrderId, specKey)` 唯一索引冲突）。 */
export async function replaceMaterialRefs(
  prisma: PrismaService,
  tx: Prisma.TransactionClient,
  audit: AuditService,
  salesOrderId: string,
  refs: MaterialRefInput[] | undefined,
  user: CurrentUser,
): Promise<void> {
  if (refs === undefined) return;
  const wanted = new Map<string, string>();
  for (const ref of refs) wanted.set(ref.spec_key, ref.material_id);
  for (const key of wanted.keys()) {
    if (!(SPEC_MATERIAL_KEYS as readonly string[]).includes(key)) {
      throw new UnprocessableEntityException({
        code: "MATERIAL_REF_KEY_UNSUPPORTED",
        message: `「${key}」不是材料明细的栏位，不能引用物料`,
        details: [{ spec_key: key }],
      });
    }
  }
  await assertMaterialsExist(prisma, wanted.values());

  const existing = await tx.salesOrderMaterialRef.findMany({ where: { salesOrderId } });
  for (const row of existing) {
    const materialId = wanted.get(row.specKey);
    wanted.delete(row.specKey);
    if (!materialId) {
      if (row.deletedAt === null) await tx.salesOrderMaterialRef.update({ where: { id: row.id }, data: audit.softDelete(user) });
      continue;
    }
    if (row.materialId === materialId && row.deletedAt === null) continue;
    await tx.salesOrderMaterialRef.update({ where: { id: row.id }, data: { materialId, deletedAt: null, deletedBy: null, ...audit.update(user) } });
  }
  const fresh = [...wanted.entries()];
  if (fresh.length) {
    await tx.salesOrderMaterialRef.createMany({
      data: fresh.map(([specKey, materialId]) => ({ salesOrderId, specKey, materialId, ...audit.create(user) })),
    });
  }
}

/** 整块替换「其它 / 再加一款」行。 */
export async function replaceMaterialExtras(
  prisma: PrismaService,
  tx: Prisma.TransactionClient,
  audit: AuditService,
  salesOrderId: string,
  extras: MaterialExtraInput[] | undefined,
  user: CurrentUser,
): Promise<void> {
  if (extras === undefined) return;
  const rows = normalizeMaterialExtras(extras);
  await assertMaterialsExist(prisma, rows.map((row) => row.materialId).filter((id): id is string => Boolean(id)));
  await tx.salesOrderMaterialExtra.updateMany({
    where: { salesOrderId, deletedAt: null },
    data: { deletedAt: new Date(), deletedBy: user.id, updatedBy: user.id },
  });
  if (!rows.length) return;
  await tx.salesOrderMaterialExtra.createMany({
    data: rows.map((row) => {
      const imageIds = row.imageIds ?? [];
      return {
        salesOrderId,
        label: row.label,
        content: row.content,
        materialId: row.materialId,
        specKey: row.specKey,
        imageId: imageIds[0] ?? null,
        imageId2: imageIds[1] ?? null,
        imageId3: imageIds[2] ?? null,
        sortOrder: row.sort_order,
        ...audit.create(user),
      };
    }),
  });
}
