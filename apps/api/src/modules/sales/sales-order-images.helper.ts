import { NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { SPEC_MATERIAL_KEYS } from "@dilee/shared";
import type { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import type { PrismaService } from "../../platform/database/prisma.service";
import { validateMaterialImage } from "../procurement/material-image";

/** 销售单行图片的公开摘要字段（不含字节 `data`，避免详情接口膨胀）。 */
export const SALES_ORDER_IMAGE_SUMMARY = { id: true, width: true, height: true, byteSize: true, sha256: true } as const;

export type SalesOrderImageSummary = { id: string; width: number; height: number; byteSize: number; sha256: string };

/** 一行/一格最多允许挂载的图片数。 */
export const MAX_ROW_IMAGES = 3;

export type SlotImageInput = {
  spec_key: string;
  image_ids?: string[];
  image_id?: string;
};

export type ImageBearingRow = {
  image_ids?: readonly string[] | null;
  image_id?: string | null;
  imageId?: string | null;
  imageId2?: string | null;
  imageId3?: string | null;
};

export type SalesOrderImagePayload<
  TDetail extends { name?: string; image_id?: string | null; image_ids?: string[] | null } = { name?: string; image_id?: string | null; image_ids?: string[] | null },
  TExtra extends { label?: string; spec_key?: string | null; image_id?: string | null; image_ids?: string[] | null } = { label?: string; spec_key?: string | null; image_id?: string | null; image_ids?: string[] | null },
> = {
  slot_images?: SlotImageInput[];
  spec_details?: TDetail[];
  material_extras?: TExtra[];
};

/** 只读提取一行/一格上的图片 id（兼容请求键 `image_ids`/`image_id` 与 Prisma 列 `imageId*`，去空保序，不校验上限）。 */
export function rowImageIds(row: ImageBearingRow | null | undefined): string[] {
  const given = row?.image_ids;
  const raw: readonly unknown[] = Array.isArray(given) ? given : [row?.image_id, row?.imageId, row?.imageId2, row?.imageId3];
  return raw.map((value) => String(value ?? "").trim()).filter(Boolean);
}

/** 归一并校验单行/单格图片 id：去空、去重、保序，超过 `MAX_ROW_IMAGES` 抛 422 `SALES_ORDER_IMAGE_LIMIT`。 */
export function normalizeRowImageIds(
  row: { image_ids?: readonly string[] | null; image_id?: string | null } | null | undefined,
  scope: "spec_details" | "material_extras" | "slot_images",
  key: string,
): string[] {
  const ids: string[] = [];
  for (const id of rowImageIds(row)) {
    if (ids.includes(id)) continue;
    ids.push(id);
  }
  if (ids.length > MAX_ROW_IMAGES) {
    throw new UnprocessableEntityException({
      code: "SALES_ORDER_IMAGE_LIMIT",
      message: `一行/一格最多 ${MAX_ROW_IMAGES} 张图片`,
      details: [{ scope, key, count: ids.length }],
    });
  }
  return ids;
}

/** 返单预览/复制快照中的行图字段（无图时返回空对象；首张同步镜像到旧单值键 `image_id`/`image`）。 */
export function imageCopyFields(
  imageIds: readonly string[] | null | undefined,
  images: ReadonlyArray<SalesOrderImageSummary | null | undefined> | null | undefined,
): { image_ids?: string[]; images?: SalesOrderImageSummary[]; image_id?: string; image?: SalesOrderImageSummary } {
  const ids = [...(imageIds ?? [])].filter(Boolean);
  if (!ids.length) return {};
  const summaries = (images ?? []).filter((image): image is SalesOrderImageSummary => Boolean(image));
  return {
    image_ids: ids,
    ...(summaries.length ? { images: summaries } : {}),
    image_id: ids[0],
    ...(summaries[0] ? { image: summaries[0] } : {}),
  };
}

/** 提取 Prisma 行上最多 3 张图片的摘要数组。 */
export function rowImageSummaries(
  row: { image?: SalesOrderImageSummary | null; image2?: SalesOrderImageSummary | null; image3?: SalesOrderImageSummary | null } | null | undefined,
): SalesOrderImageSummary[] {
  return [row?.image, row?.image2, row?.image3].filter((image): image is SalesOrderImageSummary => Boolean(image));
}

/** 建单保存载荷中的图片指针字段（无图不带键）。 */
export function rowImageIdsPayload(ids: readonly string[]): { image_ids?: string[] } {
  return ids.length ? { image_ids: [...ids] } : {};
}

/** `slot_images` 归一与校验：只允许 18 个材料栏位，同栏位后写覆盖先写，格内最多 3 张。 */
export function normalizeSlotImages(input: SlotImageInput[] | null | undefined): SlotImageInput[] {
  const wanted = new Map<string, string[]>();
  for (const row of input ?? []) {
    const specKey = String(row?.spec_key ?? "").trim();
    if (!specKey) {
      throw new UnprocessableEntityException({
        code: "SLOT_IMAGE_KEY_UNSUPPORTED",
        message: "材料格图片缺少 spec_key：图片要挂在材料明细的那一格上",
        details: [{ spec_key: specKey }],
      });
    }
    if (!(SPEC_MATERIAL_KEYS as readonly string[]).includes(specKey)) {
      throw new UnprocessableEntityException({
        code: "SLOT_IMAGE_KEY_UNSUPPORTED",
        message: `「${specKey}」不是材料明细的栏位，不能挂图片`,
        details: [{ spec_key: specKey }],
      });
    }
    wanted.set(specKey, normalizeRowImageIds(row, "slot_images", specKey));
  }
  return [...wanted.entries()].map(([spec_key, image_ids]) => ({ spec_key, image_ids }));
}

/** 将 `sales_order_slot_images` 表行按 `specKey` 聚合、格内按 `slotIndex` 升序排列。 */
export function slotImageGroups(
  rows: ReadonlyArray<{ specKey: string; slotIndex?: number; imageId: string; image?: SalesOrderImageSummary | null }>,
): Array<{ spec_key: string; image_ids: string[]; images: SalesOrderImageSummary[] }> {
  const grouped = new Map<string, Array<{ slotIndex: number; imageId: string; image: SalesOrderImageSummary | null }>>();
  for (const row of rows) {
    const item = { slotIndex: row.slotIndex ?? 0, imageId: row.imageId, image: row.image ?? null };
    const items = grouped.get(row.specKey);
    if (items) items.push(item);
    else grouped.set(row.specKey, [item]);
  }
  return [...grouped.entries()].map(([spec_key, items]) => {
    const sorted = [...items].sort((left, right) => left.slotIndex - right.slotIndex);
    return {
      spec_key,
      image_ids: sorted.map((item) => item.imageId),
      images: sorted.map((item) => item.image).filter((image): image is SalesOrderImageSummary => Boolean(image)),
    };
  });
}

/** 提取保存载荷中三处出现的所有图片 id。 */
export function imageIdsOf(input: SalesOrderImagePayload): string[] {
  const ids = new Set<string>();
  for (const row of input.slot_images ?? []) for (const id of rowImageIds(row)) ids.add(id);
  for (const row of input.spec_details ?? []) for (const id of rowImageIds(row)) ids.add(id);
  for (const row of input.material_extras ?? []) for (const id of rowImageIds(row)) ids.add(id);
  return [...ids];
}

/** 事务外预检三处行/格的图片数量上限。 */
export function assertRowImageLimits(input: SalesOrderImagePayload): void {
  for (const row of input.spec_details ?? []) normalizeRowImageIds(row, "spec_details", String(row?.name ?? ""));
  for (const row of input.material_extras ?? []) normalizeRowImageIds(row, "material_extras", String(row?.label ?? row?.spec_key ?? ""));
  for (const row of input.slot_images ?? []) normalizeRowImageIds(row, "slot_images", String(row?.spec_key ?? ""));
}

/** 判断本次保存是否触及图片（决定是否触发归属校验与孤儿清理）。 */
export function touchesImages(input: SalesOrderImagePayload): boolean {
  return input.slot_images !== undefined || imageIdsOf(input).length > 0;
}

/** 上传销售单图片并记录元数据审计。 */
export async function uploadSalesOrderImage(
  prisma: PrismaService,
  audit: AuditService,
  id: string,
  file: { buffer?: Buffer; originalname?: string; mimetype?: string } | undefined,
  user: CurrentUser,
) {
  const order = await prisma.salesOrder.findFirst({ where: { id, deletedAt: null }, select: { id: true, orderNo: true } });
  if (!order) throw new NotFoundException({ code: "SALES_ORDER_NOT_FOUND", message: "销售单不存在", details: [] });
  const checked = validateMaterialImage(file?.buffer);
  if (!checked.ok) throw new UnprocessableEntityException({ code: checked.code, message: checked.message, details: [] });
  const source = file!.buffer!;
  const data = new Uint8Array(source.byteLength);
  data.set(source);
  const sha256 = createHash("sha256").update(data).digest("hex");
  const saved = await prisma.salesOrderImage.create({
    data: { salesOrderId: id, data, mimeType: "image/webp", width: checked.width, height: checked.height, byteSize: data.length, sha256, ...audit.create(user) },
    select: { ...SALES_ORDER_IMAGE_SUMMARY, updatedAt: true },
  });
  await audit.record("sales_order.image_uploaded", "sales_order", user.id, id, {
    order_no: order.orderNo,
    image_id: saved.id,
    width: checked.width,
    height: checked.height,
    byte_size: data.length,
    sha256: saved.sha256,
  });
  return { id: saved.id, width: saved.width, height: saved.height, byte_size: saved.byteSize, sha256: saved.sha256, updated_at: saved.updatedAt };
}

/** 读取归属于指定销售单的图片二进制内容。 */
export async function readSalesOrderImage(prisma: PrismaService, id: string, imageId: string) {
  const row = await prisma.salesOrderImage.findFirst({
    where: { id: imageId, salesOrderId: id, deletedAt: null },
    select: { data: true, sha256: true, mimeType: true },
  });
  if (!row) {
    throw new NotFoundException({
      code: "SALES_ORDER_IMAGE_NOT_FOUND",
      message: "图片不存在或不属于这张销售单",
      details: [{ sales_order_id: id, image_id: imageId }],
    });
  }
  return { data: Buffer.from(row.data), sha256: row.sha256, mimeType: row.mimeType };
}

/** 更新时校验所有图片必须存在、未删除且归属于本销售单。 */
export async function assertOrderImages(tx: Prisma.TransactionClient, salesOrderId: string, input: SalesOrderImagePayload): Promise<void> {
  const ids = imageIdsOf(input);
  if (!ids.length) return;
  const found = await tx.salesOrderImage.findMany({ where: { id: { in: ids }, salesOrderId, deletedAt: null }, select: { id: true } });
  const known = new Set(found.map((row) => row.id));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length) {
    throw new UnprocessableEntityException({
      code: "SALES_ORDER_IMAGE_NOT_FOUND",
      message: `引用的图片不存在、已删除或不属于这张销售单（${missing.length} 张）：请重新上传后再保存`,
      details: missing.map((id) => ({ image_id: id, sales_order_id: salesOrderId })),
    });
  }
}

/** 建单时绑定图片：本单图片直接复用，跨单图片（返单/复制来源）按字节克隆为新单自有图片并重映射 id。 */
export async function bindOrderImages<
  TDetail extends { name?: string; image_id?: string; image_ids?: string[] },
  TExtra extends { label?: string; spec_key?: string | null; image_id?: string | null; image_ids?: string[] },
>(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  salesOrderId: string,
  input: SalesOrderImagePayload<TDetail, TExtra>,
  user: CurrentUser,
): Promise<SalesOrderImagePayload<TDetail, TExtra>> {
  const ids = imageIdsOf(input);
  if (!ids.length) return input;
  const rows = await tx.salesOrderImage.findMany({
    where: { id: { in: ids }, deletedAt: null },
    select: { id: true, salesOrderId: true, data: true, mimeType: true, width: true, height: true, byteSize: true, sha256: true },
  });
  const found = new Map(rows.map((row) => [row.id, row]));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) {
    throw new UnprocessableEntityException({
      code: "SALES_ORDER_IMAGE_NOT_FOUND",
      message: `引用的图片不存在或已删除（${missing.length} 张）：请重新上传后再保存`,
      details: missing.map((id) => ({ image_id: id })),
    });
  }
  const remapped = new Map<string, string>();
  for (const row of rows) {
    if (row.salesOrderId === salesOrderId) {
      remapped.set(row.id, row.id);
      continue;
    }
    const source = row.data;
    const data = new Uint8Array(source.byteLength);
    data.set(source);
    const cloned = await tx.salesOrderImage.create({
      data: { salesOrderId, data, mimeType: row.mimeType, width: row.width, height: row.height, byteSize: row.byteSize, sha256: row.sha256, ...audit.create(user) },
      select: { id: true },
    });
    remapped.set(row.id, cloned.id);
  }
  const mapId = (imageId: string): string => remapped.get(imageId) ?? imageId;
  const remapRow = <T extends { image_id?: string | null; image_ids?: string[] | null }>(row: T): T => {
    const rowIds = rowImageIds(row);
    if (!rowIds.length) return row;
    return { ...row, image_ids: rowIds.map(mapId), image_id: undefined };
  };
  return {
    slot_images: input.slot_images?.map((row) => remapRow(row) as SlotImageInput),
    spec_details: input.spec_details?.map((row) => remapRow(row)),
    material_extras: input.material_extras?.map((row) => remapRow(row)),
  };
}

/** 按 `(specKey, slotIndex)` 逐格逐张对齐 18 格图片（软删多余槽位、复活既有槽位、插入新增槽位，规避唯一索引冲突）。 */
export async function replaceSlotImages(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  salesOrderId: string,
  slotImages: SlotImageInput[] | undefined,
  user: CurrentUser,
): Promise<void> {
  if (slotImages === undefined) return;
  const wanted = new Map<string, string[]>();
  for (const row of slotImages) wanted.set(row.spec_key, rowImageIds(row));
  const existing = await tx.salesOrderSlotImage.findMany({ where: { salesOrderId } });
  const covered = new Set(existing.map((row) => `${row.specKey}\u0000${row.slotIndex}`));
  for (const row of existing) {
    const imageId = wanted.get(row.specKey)?.[row.slotIndex];
    if (!imageId) {
      if (row.deletedAt === null) await tx.salesOrderSlotImage.update({ where: { id: row.id }, data: audit.softDelete(user) });
      continue;
    }
    if (row.imageId === imageId && row.deletedAt === null) continue;
    await tx.salesOrderSlotImage.update({ where: { id: row.id }, data: { imageId, deletedAt: null, deletedBy: null, ...audit.update(user) } });
  }
  const fresh: Array<{ salesOrderId: string; specKey: string; slotIndex: number; imageId: string; createdBy: string; updatedBy: string }> = [];
  for (const [specKey, imageIds] of wanted) {
    imageIds.forEach((imageId, slotIndex) => {
      if (covered.has(`${specKey}\u0000${slotIndex}`)) return;
      fresh.push({ salesOrderId, specKey, slotIndex, imageId, ...audit.create(user) });
    });
  }
  if (fresh.length) await tx.salesOrderSlotImage.createMany({ data: fresh });
}

/** 软删本销售单下未被任何活行（18 格槽位、细分明细 3 列、「其它」行 3 列）引用的孤儿图片。 */
export async function cleanupOrphanImages(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  salesOrderId: string,
  user: CurrentUser,
): Promise<void> {
  const images = await tx.salesOrderImage.findMany({ where: { salesOrderId, deletedAt: null }, select: { id: true } });
  if (!images.length) return;
  const ids = images.map((row) => row.id);
  const rowImageRefWhere = (salesOrderId_: string) => ({
    salesOrderId: salesOrderId_,
    deletedAt: null,
    OR: [{ imageId: { in: ids } }, { imageId2: { in: ids } }, { imageId3: { in: ids } }],
  });
  const slots = await tx.salesOrderSlotImage.findMany({ where: { salesOrderId, deletedAt: null, imageId: { in: ids } }, select: { imageId: true } });
  const details = await tx.salesOrderSpecDetail.findMany({ where: rowImageRefWhere(salesOrderId), select: { imageId: true, imageId2: true, imageId3: true } });
  const extras = await tx.salesOrderMaterialExtra.findMany({ where: rowImageRefWhere(salesOrderId), select: { imageId: true, imageId2: true, imageId3: true } });
  const referenced = new Set<string>();
  for (const row of [...slots, ...details, ...extras]) {
    for (const imageId of [row.imageId, (row as { imageId2?: string | null }).imageId2, (row as { imageId3?: string | null }).imageId3]) {
      if (imageId) referenced.add(imageId);
    }
  }
  const orphans = ids.filter((id) => !referenced.has(id));
  if (orphans.length) await tx.salesOrderImage.updateMany({ where: { id: { in: orphans } }, data: audit.softDelete(user) });
}
