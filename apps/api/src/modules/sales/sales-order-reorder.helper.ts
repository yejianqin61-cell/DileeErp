import { NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { SPEC_SCALAR_FIELDS } from "@dilee/shared";
import type { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import type { PrismaService } from "../../platform/database/prisma.service";
import { bomBlockedReason, isEmptyShellBom, salesOrderBomFacts, type BomFacts } from "./bom-facts";
import {
  imageCopyFields,
  rowImageIds,
  rowImageIdsPayload,
  rowImageSummaries,
  SALES_ORDER_IMAGE_SUMMARY,
  slotImageGroups,
  type SlotImageInput,
} from "./sales-order-images.helper";
import {
  MATERIAL_EXTRA_INCLUDE,
  specScalarRow,
  type MaterialExtraInput,
  type MaterialRefInput,
  type SpecDetailInput,
  type SpecScalarFields,
} from "./sales-order-spec.domain";

export type SalesOrderBaseInput = {
  order_no: string;
  customer_id: string;
  contact_id?: string;
  customer_po_no?: string;
  external_contract_no?: string;
  order_date: string;
  product_name: string;
  product_spec?: string;
  quantity: string;
  unit: string;
  delivery_date?: string;
  currency: string;
  unit_price?: string;
  total_amount?: string;
  tax_rate?: string;
  settlement_unit_price?: string;
  receivable_amount?: string;
  settlement_method?: string;
  local_currency_amount?: string;
  extension_data?: Record<string, unknown>;
  item_no?: string | null;
  reorder_from_order_no?: string | null;
};

export type SalesOrderCreatePayload = SalesOrderBaseInput &
  SpecScalarFields & {
    spec_details?: SpecDetailInput[];
    material_refs?: MaterialRefInput[];
    material_extras?: MaterialExtraInput[];
    slot_images?: SlotImageInput[];
    spec_detail_labels?: Record<string, string>;
  };

const SOURCE_ORDER_INCLUDE = {
  specDetails: {
    where: { deletedAt: null },
    orderBy: { sortOrder: "asc" },
    include: {
      image: { select: SALES_ORDER_IMAGE_SUMMARY },
      image2: { select: SALES_ORDER_IMAGE_SUMMARY },
      image3: { select: SALES_ORDER_IMAGE_SUMMARY },
    },
  },
  materialRefs: {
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
  },
  materialExtras: MATERIAL_EXTRA_INCLUDE,
  slotImages: {
    where: { deletedAt: null },
    orderBy: [{ specKey: "asc" }, { slotIndex: "asc" }],
    include: { image: { select: SALES_ORDER_IMAGE_SUMMARY } },
  },
} satisfies Prisma.SalesOrderInclude;

/** 解析返单来源单并执行存在性、已确认/已关闭状态、货号非空三道业务守卫。 */
export async function resolveReorderSourceOrder(prisma: PrismaService, orderNo: string) {
  const source = await prisma.salesOrder.findFirst({
    where: { orderNo, deletedAt: null },
    include: SOURCE_ORDER_INCLUDE,
  });
  if (!source) {
    throw new NotFoundException({
      code: "REORDER_SOURCE_NOT_FOUND",
      message: `返单来源销售单不存在：${orderNo}`,
      details: [{ order_no: orderNo }],
    });
  }
  if (!["confirmed", "closed"].includes(source.status)) {
    throw new UnprocessableEntityException({
      code: "REORDER_SOURCE_NOT_CONFIRMED",
      message: `只有已确认或已关闭的销售单可以返单：${orderNo} 当前是「${source.status}」`,
      details: [{ order_no: orderNo, status: source.status }],
    });
  }
  if (!source.itemNo) {
    throw new UnprocessableEntityException({
      code: "REORDER_SOURCE_ITEM_NO_MISSING",
      message: `来源单 ${orderNo} 没有货号：请先给它补货号，再返单`,
      details: [{ order_no: orderNo }],
    });
  }
  return source;
}

export type ReorderSourceOrder = Awaited<ReturnType<typeof resolveReorderSourceOrder>>;

/** 过滤 18 格物料引用中已被删除的物料，并返回被剔除的栏位键列表。 */
export async function filterUsableMaterialRefs(
  prisma: PrismaService,
  refs: MaterialRefInput[],
): Promise<{ refs: MaterialRefInput[]; dropped: string[] }> {
  if (!refs.length) return { refs, dropped: [] };
  const ids = [...new Set(refs.map((ref) => ref.material_id))];
  const found = await prisma.material.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true } });
  const known = new Set(found.map((row) => row.id));
  return {
    refs: refs.filter((ref) => known.has(ref.material_id)),
    dropped: refs.filter((ref) => !known.has(ref.material_id)).map((ref) => ref.spec_key),
  };
}

/** 过滤「其它」行中已被删除的物料引用（保留该行文本与图片，仅清空失效 `material_id`）。 */
export async function filterUsableMaterialExtras(
  prisma: PrismaService,
  extras: MaterialExtraInput[],
): Promise<{ extras: MaterialExtraInput[]; dropped: string[] }> {
  const ids = [...new Set(extras.map((row) => row.material_id).filter((id): id is string => Boolean(id)))];
  if (!ids.length) return { extras, dropped: [] };
  const found = await prisma.material.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true } });
  const known = new Set(found.map((row) => row.id));
  const dropped: string[] = [];
  const kept = extras.map((row) => {
    if (!row.material_id || known.has(row.material_id)) return row;
    dropped.push(row.label ?? row.spec_key ?? "");
    return { ...row, material_id: null };
  });
  return { extras: kept, dropped };
}

/** 生成返单预览载荷（不建单）。 */
export function formatReorderPreview(source: ReorderSourceOrder) {
  const spec = specScalarRow(source as unknown as Record<string, unknown>);
  const warnings: string[] = [];
  if (source.unitPrice) warnings.push(`单价沿用上次（${source.unitPrice.toString()} ${source.currency}），请复核`);
  warnings.push("应收金额 / 本币金额不沿用（它们与数量绑定），保存后按新的数量重新计算");
  return {
    source_order_no: source.orderNo,
    source_order_id: source.id,
    item_no: source.itemNo,
    customer: source.customerSnapshot,
    customer_id: source.customerId,
    contact_id: source.contactId,
    copy: {
      product_name: source.productName,
      product_spec: source.productSpec,
      unit: source.unit,
      currency: source.currency,
      customer_po_no: source.customerPoNo,
      external_contract_no: source.externalContractNo,
      unit_price: source.unitPrice?.toString() ?? null,
      settlement_unit_price: source.settlementUnitPrice?.toString() ?? null,
      tax_rate: source.taxRate?.toString() ?? null,
      settlement_method: source.settlementMethod,
      ...spec,
      spec_details: source.specDetails.map((row) => ({
        group_name: row.groupName,
        name: row.name,
        color: row.color,
        barcode: row.barcode,
        quantity: row.quantity?.toString() ?? null,
        unit: row.unit,
        sort_order: row.sortOrder,
        ...imageCopyFields(rowImageIds(row), rowImageSummaries(row)),
      })),
      material_refs: source.materialRefs.map((row) => ({ spec_key: row.specKey, material_id: row.materialId, material: row.material })),
      material_extras: source.materialExtras.map((row) => ({
        label: row.label,
        content: row.content,
        material_id: row.materialId,
        ...(row.specKey ? { spec_key: row.specKey } : {}),
        sort_order: row.sortOrder,
        material: row.material,
        ...imageCopyFields(rowImageIds(row), rowImageSummaries(row)),
      })),
      slot_images: slotImageGroups(source.slotImages ?? []).map((group) => ({
        spec_key: group.spec_key,
        ...imageCopyFields(group.image_ids, group.images),
      })),
    },
    must_fill: ["order_no", "order_date", "quantity", "delivery_date"],
    warnings,
  };
}

/** 生成普通复制快照（不限状态、不要求货号、不写入返单来源链，自动剥离已删除的物料引用）。 */
export async function buildCopySnapshot(prisma: PrismaService, id: string) {
  const source = await prisma.salesOrder.findFirst({
    where: { id, deletedAt: null },
    include: SOURCE_ORDER_INCLUDE,
  });
  if (!source) {
    throw new NotFoundException({ code: "COPY_SOURCE_NOT_FOUND", message: "复制来源销售单不存在（可能已被删除）", details: [{ id }] });
  }
  const spec = specScalarRow(source as unknown as Record<string, unknown>);
  const refs = await filterUsableMaterialRefs(prisma, source.materialRefs.map((row) => ({ spec_key: row.specKey, material_id: row.materialId })));
  const refMaterials = new Map(source.materialRefs.map((row) => [row.materialId, row.material]));
  const extras = await filterUsableMaterialExtras(
    prisma,
    source.materialExtras.map((row) => ({
      label: row.label,
      content: row.content,
      material_id: row.materialId,
      ...(row.specKey ? { spec_key: row.specKey } : {}),
      sort_order: row.sortOrder,
      ...imageCopyFields(rowImageIds(row), rowImageSummaries(row)),
    })),
  );
  const extraMaterials = new Map(source.materialExtras.filter((row) => row.materialId).map((row) => [row.materialId as string, row.material]));
  const warnings: string[] = [];
  if (source.unitPrice) warnings.push(`单价沿用上次（${source.unitPrice.toString()} ${source.currency}），请复核`);
  warnings.push("应收金额 / 本币金额不沿用（它们与数量绑定），保存后按新的数量重新计算");
  if (refs.dropped.length) warnings.push(`来源单引用的物料已不存在，复制时已跳过：${refs.dropped.join("、")}`);
  if (extras.dropped.length) warnings.push(`「其它」行引用的物料已不存在，复制时只保留了文字：${extras.dropped.join("、")}`);
  return {
    source_order_no: source.orderNo,
    source_order_id: source.id,
    source_status: source.status,
    customer: source.customerSnapshot,
    customer_id: source.customerId,
    contact_id: source.contactId,
    copy: {
      item_no: source.itemNo,
      product_name: source.productName,
      product_spec: source.productSpec,
      unit: source.unit,
      currency: source.currency,
      customer_po_no: source.customerPoNo,
      external_contract_no: source.externalContractNo,
      unit_price: source.unitPrice?.toString() ?? null,
      settlement_unit_price: source.settlementUnitPrice?.toString() ?? null,
      tax_rate: source.taxRate?.toString() ?? null,
      settlement_method: source.settlementMethod,
      extension_data: source.extensionData,
      ...spec,
      spec_details: source.specDetails.map((row) => ({
        group_name: row.groupName,
        name: row.name,
        color: row.color,
        barcode: row.barcode,
        quantity: row.quantity?.toString() ?? null,
        unit: row.unit,
        sort_order: row.sortOrder,
        ...imageCopyFields(rowImageIds(row), rowImageSummaries(row)),
      })),
      material_refs: refs.refs.map((row) => ({ ...row, material: refMaterials.get(row.material_id) ?? null })),
      material_extras: extras.extras.map((row) => ({ ...row, material: row.material_id ? extraMaterials.get(row.material_id) ?? null : null })),
      slot_images: slotImageGroups(source.slotImages ?? []).map((group) => ({
        spec_key: group.spec_key,
        ...imageCopyFields(group.image_ids, group.images),
      })),
      spec_detail_labels: source.specDetailLabels ?? {},
    },
    must_fill: ["order_no", "order_date", "quantity", "delivery_date"],
    dropped: { material_refs: refs.dropped, material_extras: extras.dropped },
    warnings,
  };
}

/** 返单建单合并：请求已给的字段优先，未给的字段沿用来源单（不沿用数量、日期与金额）。 */
export function mergeReorderInput(source: ReorderSourceOrder, input: SalesOrderCreatePayload): SalesOrderCreatePayload {
  const requested = input as unknown as Record<string, unknown>;
  const copied: Record<string, unknown> = {};
  for (const [key, column] of SPEC_SCALAR_FIELDS) {
    copied[key] = requested[key] !== undefined ? requested[key] : (source as unknown as Record<string, unknown>)[column] ?? null;
  }
  return {
    ...input,
    customer_id: input.customer_id ?? source.customerId,
    contact_id: input.contact_id ?? source.contactId ?? undefined,
    product_name: input.product_name ?? source.productName,
    product_spec: input.product_spec ?? source.productSpec ?? undefined,
    unit: input.unit ?? source.unit,
    currency: input.currency ?? source.currency,
    customer_po_no: input.customer_po_no ?? source.customerPoNo ?? undefined,
    external_contract_no: input.external_contract_no ?? source.externalContractNo ?? undefined,
    settlement_method: input.settlement_method ?? source.settlementMethod ?? undefined,
    unit_price: input.unit_price ?? source.unitPrice?.toString(),
    settlement_unit_price: input.settlement_unit_price ?? source.settlementUnitPrice?.toString(),
    tax_rate: input.tax_rate ?? source.taxRate?.toString(),
    extension_data: input.extension_data ?? (source.extensionData as Record<string, unknown>),
    item_no: input.item_no ?? source.itemNo,
    reorder_from_order_no: source.orderNo,
    spec_details:
      input.spec_details ??
      source.specDetails.map((row) => ({
        group_name: row.groupName,
        name: row.name,
        color: row.color ?? undefined,
        barcode: row.barcode ?? undefined,
        quantity: row.quantity?.toString(),
        unit: row.unit ?? undefined,
        sort_order: row.sortOrder,
        ...rowImageIdsPayload(rowImageIds(row)),
      })),
    material_refs: input.material_refs ?? source.materialRefs.map((row) => ({ spec_key: row.specKey, material_id: row.materialId })),
    material_extras:
      input.material_extras ??
      source.materialExtras.map((row) => ({
        label: row.label,
        content: row.content,
        material_id: row.materialId,
        ...(row.specKey ? { spec_key: row.specKey } : {}),
        sort_order: row.sortOrder,
        ...rowImageIdsPayload(rowImageIds(row)),
      })),
    slot_images:
      input.slot_images ??
      (source.slotImages ? slotImageGroups(source.slotImages).map((group) => ({ spec_key: group.spec_key, image_ids: group.image_ids })) : undefined),
    spec_detail_labels: input.spec_detail_labels ?? (source.specDetailLabels as Record<string, string> | undefined),
    ...(copied as Record<string, never>),
  };
}

/**
 * 已确认单修改核心字段或回退草稿前的下游事实守卫：
 * - 若有采购单/生产单或非空 BOM，按 `mode` 抛出带逐张原因的 422；
 * - 若名下仅存空壳 BOM（0 明细且无任何下游关联），在事务内自动软删放行并返回清理清单供写审计。
 */
export async function releaseEmptyShellBoms(
  tx: Prisma.TransactionClient,
  audit: AuditService,
  salesOrderId: string,
  knownBomCount: number,
  user: CurrentUser,
  mode: "update" | "revert",
): Promise<Array<{ bom_id: string; version: number }>> {
  const [purchaseCount, productionCount] = await Promise.all([
    tx.purchaseOrder.count({ where: { salesOrderId, deletedAt: null } }),
    tx.productionOrder.count({ where: { salesOrderId, deletedAt: null } }),
  ]);
  if (purchaseCount || productionCount) {
    const summary = [purchaseCount ? `${purchaseCount} 张采购单` : "", productionCount ? `${productionCount} 张生产单` : ""].filter(Boolean).join("、");
    const details = [{ bom_count: knownBomCount, purchase_order_count: purchaseCount, production_order_count: productionCount }];
    if (mode === "update") {
      throw new UnprocessableEntityException({
        code: "SALES_ORDER_CORE_FIELDS_LOCKED",
        message: `销售单已有 ${summary}（下游事实），核心字段需先回退下游后才能改：采购单可「退回采购计划」或取消，草稿生产单可直接删除`,
        details,
      });
    }
    throw new UnprocessableEntityException({
      code: "SALES_ORDER_DOWNSTREAM_EXISTS",
      message: `销售单已有 ${summary}（下游事实），不能直接回退草稿：请先处理这些下游单据`,
      details,
    });
  }
  if (!knownBomCount) return [];
  const facts = await salesOrderBomFacts(tx, salesOrderId);
  const blocked = facts.filter((fact) => !isEmptyShellBom(fact));
  if (blocked.length) {
    const details = facts.map((fact) => ({
      bom_id: fact.id,
      version: fact.version,
      item_count: fact.item_count,
      has_purchase_plan: fact.purchase_plan !== null,
      purchase_plan_no: fact.purchase_plan?.plan_no ?? null,
      purchase_order_count: fact.purchase_order_count,
      production_order_count: fact.production_order_count,
      blocked_reason: bomBlockedReason(fact),
    }));
    const describe = (fact: BomFacts): string => {
      const parts: string[] = [];
      if (fact.item_count > 0) parts.push(`有 ${fact.item_count} 项明细`);
      if (fact.purchase_plan) parts.push(`已有采购计划 ${fact.purchase_plan.plan_no}`);
      if (fact.purchase_order_count) parts.push(`已被 ${fact.purchase_order_count} 张采购单引用`);
      if (fact.production_order_count) parts.push(`已被 ${fact.production_order_count} 张生产单引用`);
      return `v${fact.version} ${parts.join("、")}`;
    };
    const head = blocked.length === 1 ? `这张 BOM（${describe(blocked[0])}）` : `销售单名下这 ${blocked.length} 张 BOM 还有内容：${blocked.map(describe).join("；")}`;
    const message =
      mode === "update"
        ? `${head}，核心字段不能直接修改：请先到【采购 → BOM表】删除${blocked.length === 1 ? "这张 BOM" : "这些 BOM"}（已下单/投产的需先回退下游）`
        : `销售单已有 BOM、采购或生产下游事实，不能直接回退：${head}。请先到【采购 → BOM表】删除${blocked.length === 1 ? "这张 BOM" : "这些 BOM"}后再回退`;
    if (mode === "update") throw new UnprocessableEntityException({ code: "SALES_ORDER_CORE_FIELDS_LOCKED", message, details });
    throw new UnprocessableEntityException({ code: "SALES_ORDER_DOWNSTREAM_EXISTS", message, details });
  }
  const released: Array<{ bom_id: string; version: number }> = [];
  for (const fact of facts) {
    await tx.bomItem.updateMany({ where: { bomId: fact.id, deletedAt: null }, data: audit.softDelete(user) });
    await tx.bom.update({ where: { id: fact.id }, data: audit.softDelete(user) });
    released.push({ bom_id: fact.id, version: fact.version });
  }
  return released;
}
