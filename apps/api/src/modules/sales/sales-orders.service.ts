import { ConflictException, Injectable, NotFoundException, Optional, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import {
  SPEC_DETAIL_LABEL_KEYS,
  SPEC_DETAIL_LABEL_MAX_LENGTH,
  SPEC_DETAIL_LABELS,
  SPEC_MATERIAL_KEYS,
  SPEC_SCALAR_FIELDS,
  type SpecDetailLabelKey,
  type SpecScalarKey,
} from "@dilee/shared";
import { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import { CurrencyService } from "../../platform/currency/currency.service";
import { PrismaService } from "../../platform/database/prisma.service";
import { AUTO_RELEASE_EMPTY_BOM_REASON } from "./bom-facts";
import { itemNoKey, normalizeItemNo } from "./item-no";
import { countOrphanDocuments, summarizeOrphanDocuments } from "./orphan-documents";
import {
  assertOrderImages,
  assertRowImageLimits,
  bindOrderImages,
  cleanupOrphanImages,
  imageCopyFields,
  MAX_ROW_IMAGES,
  normalizeRowImageIds,
  normalizeSlotImages,
  readSalesOrderImage,
  replaceSlotImages,
  rowImageIds,
  rowImageSummaries,
  SALES_ORDER_IMAGE_SUMMARY,
  touchesImages,
  uploadSalesOrderImage,
  type SalesOrderImageSummary,
  type SlotImageInput,
} from "./sales-order-images.helper";
import { salesOrderListDirection, salesOrderListOrderBy, salesOrderListSortKey, sortSalesOrderRowsByOrderNo } from "./sales-order-list-sort";
import { countVersionSnapshotsWithOrderNo, normalizeOrderNo, orderNoRenameImpact, renameSalesOrderNo, type OrderNoRenameReport } from "./sales-order-order-no";
import {
  buildCopySnapshot,
  filterUsableMaterialExtras,
  filterUsableMaterialRefs,
  formatReorderPreview,
  mergeReorderInput,
  releaseEmptyShellBoms,
  resolveReorderSourceOrder,
  type SalesOrderBaseInput,
  type SalesOrderCreatePayload,
} from "./sales-order-reorder.helper";
import {
  buildSalesOrderSnapshot,
  compactJsonObject,
  computeSpecQuantityNotice,
  CORE_LOCK_FIELDS,
  coreFieldsActuallyChanged,
  extractSpecScalars,
  MATERIAL_EXTRA_CONTENT_MAX_LENGTH,
  MATERIAL_EXTRA_INCLUDE,
  MATERIAL_EXTRA_LABEL_MAX_LENGTH,
  MATERIAL_EXTRA_LIMIT,
  MATERIAL_REF_INCLUDE,
  mergeSpecSnapshotSource,
  normalizeMaterialExtras,
  normalizeSpecDetailLabels,
  normalizeSpecUnit,
  replaceMaterialExtras,
  replaceMaterialRefs,
  replaceSpecDetails,
  specDetailLabelsWithDefaults,
  specScalarRow,
  type CoreLockField,
  type MaterialExtraInput,
  type MaterialRefInput,
  type SpecDetailInput,
  type SpecScalarFields,
} from "./sales-order-spec.domain";

export {
  CORE_LOCK_FIELDS,
  coreFieldsActuallyChanged,
  imageCopyFields,
  MATERIAL_EXTRA_CONTENT_MAX_LENGTH,
  MATERIAL_EXTRA_INCLUDE,
  MATERIAL_EXTRA_LABEL_MAX_LENGTH,
  MATERIAL_EXTRA_LIMIT,
  MATERIAL_REF_INCLUDE,
  MAX_ROW_IMAGES,
  normalizeMaterialExtras,
  normalizeRowImageIds,
  normalizeSlotImages,
  normalizeSpecDetailLabels,
  normalizeSpecUnit,
  rowImageIds,
  rowImageSummaries,
  SALES_ORDER_IMAGE_SUMMARY,
  SPEC_DETAIL_LABEL_KEYS,
  SPEC_DETAIL_LABEL_MAX_LENGTH,
  SPEC_DETAIL_LABELS,
  SPEC_MATERIAL_KEYS,
  SPEC_SCALAR_FIELDS,
  specDetailLabelsWithDefaults,
  specScalarRow,
  type CoreLockField,
  type MaterialExtraInput,
  type MaterialRefInput,
  type SalesOrderBaseInput,
  type SalesOrderImageSummary,
  type SlotImageInput,
  type SpecDetailInput,
  type SpecDetailLabelKey,
  type SpecScalarFields,
  type SpecScalarKey,
};

type SalesOrderInput = SalesOrderCreatePayload;
type SalesOrderUpdate = Partial<Omit<SalesOrderInput, "customer_id" | "reorder_from_order_no">> & { reason?: string };

@Injectable()
export class SalesOrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly currencies?: CurrencyService,
  ) {}

  async list(page = 1, pageSize = 20, search?: string, status?: string, sort?: string, direction?: string) {
    const where: Prisma.SalesOrderWhereInput = {
      deletedAt: null,
      ...(status ? { status } : {}),
      ...(search
        ? {
            OR: [
              { orderNo: { contains: search, mode: "insensitive" as const } },
              { productName: { contains: search, mode: "insensitive" as const } },
              { itemNo: { contains: search, mode: "insensitive" as const } },
            ],
          }
        : {}),
    };
    const sortKey = salesOrderListSortKey(sort);
    const sortDirection = salesOrderListDirection(direction);

    if (sortKey === "order_no") {
      const keys = await this.prisma.salesOrder.findMany({ where, select: { id: true, orderNo: true } });
      const orderedIds = sortSalesOrderRowsByOrderNo(keys, sortDirection).map((row) => row.id);
      const total = orderedIds.length;
      const pageIds = orderedIds.slice((page - 1) * pageSize, page * pageSize);
      if (pageIds.length === 0) return { data: [], total };
      const rows = await this.prisma.salesOrder.findMany({
        where: { id: { in: pageIds } },
        include: { customer: true, contact: true, boms: { where: { deletedAt: null }, select: { id: true, version: true, status: true } } },
      });
      const byId = new Map(rows.map((row) => [row.id, row] as const));
      return {
        data: pageIds.flatMap((id) => {
          const row = byId.get(id);
          return row ? [row] : [];
        }),
        total,
      };
    }

    const [data, total] = await this.prisma.$transaction([
      this.prisma.salesOrder.findMany({
        where,
        orderBy: salesOrderListOrderBy(sortKey, sortDirection),
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: { customer: true, contact: true, boms: { where: { deletedAt: null }, select: { id: true, version: true, status: true } } },
      }),
      this.prisma.salesOrder.count({ where }),
    ]);
    return { data, total };
  }

  async itemNoOptions(q?: string, limit = 50) {
    const take = Math.min(Math.max(limit || 50, 1), 200);
    const search = (q ?? "").trim();
    const rows = await this.prisma.salesOrder.groupBy({
      by: ["itemNo"],
      where: { deletedAt: null, itemNo: { not: null, ...(search ? { contains: search, mode: "insensitive" as const } : {}) } },
      _count: { _all: true },
    });
    return rows
      .filter((row): row is typeof row & { itemNo: string } => row.itemNo !== null)
      .map((row) => ({ item_no: row.itemNo, item_no_key: itemNoKey(row.itemNo), order_count: row._count._all }))
      .sort((left, right) => right.order_count - left.order_count || left.item_no.localeCompare(right.item_no))
      .slice(0, take);
  }

  async get(id: string) {
    const order = await this.prisma.salesOrder.findFirst({
      where: { id, deletedAt: null },
      include: {
        customer: true,
        contact: true,
        versions: { orderBy: { version: "desc" } },
        boms: { where: { deletedAt: null }, orderBy: { version: "desc" } },
        specDetails: {
          where: { deletedAt: null },
          orderBy: { sortOrder: "asc" },
          include: {
            image: { select: SALES_ORDER_IMAGE_SUMMARY },
            image2: { select: SALES_ORDER_IMAGE_SUMMARY },
            image3: { select: SALES_ORDER_IMAGE_SUMMARY },
          },
        },
        materialRefs: MATERIAL_REF_INCLUDE,
        materialExtras: MATERIAL_EXTRA_INCLUDE,
        slotImages: {
          where: { deletedAt: null },
          orderBy: [{ specKey: "asc" }, { slotIndex: "asc" }],
          include: { image: { select: SALES_ORDER_IMAGE_SUMMARY } },
        },
      },
    });
    if (!order) throw new NotFoundException({ code: "SALES_ORDER_NOT_FOUND", message: "销售单不存在", details: [] });
    return { ...order, spec_quantity_notice: computeSpecQuantityNotice(order) };
  }

  setImage(id: string, file: { buffer?: Buffer; originalname?: string; mimetype?: string } | undefined, user: CurrentUser) {
    return uploadSalesOrderImage(this.prisma, this.audit, id, file, user);
  }

  image(id: string, imageId: string) {
    return readSalesOrderImage(this.prisma, id, imageId);
  }

  resolveReorderSource(orderNo: string) {
    return resolveReorderSourceOrder(this.prisma, orderNo);
  }

  async reorderPreview(orderNo: string) {
    const source = await this.resolveReorderSource(orderNo);
    return formatReorderPreview(source);
  }

  copySnapshot(id: string) {
    return buildCopySnapshot(this.prisma, id);
  }

  async create(input: SalesOrderInput, user: CurrentUser) {
    const source = input.reorder_from_order_no ? await this.resolveReorderSource(input.reorder_from_order_no) : null;
    let effective = input;
    let droppedRefKeys: string[] = [];
    let droppedExtraLabels: string[] = [];
    if (source) {
      effective = mergeReorderInput(source, input);
      if (input.material_refs === undefined) {
        const usable = await filterUsableMaterialRefs(this.prisma, effective.material_refs ?? []);
        effective = { ...effective, material_refs: usable.refs };
        droppedRefKeys = usable.dropped;
      }
      if (input.material_extras === undefined) {
        const usable = await filterUsableMaterialExtras(this.prisma, effective.material_extras ?? []);
        effective = { ...effective, material_extras: usable.extras };
        droppedExtraLabels = usable.dropped;
      }
    }
    await this.currencies?.assertSupported(effective.currency, "销售单币种");
    const refs = await this.resolveReferences(effective);
    const slotImages = effective.slot_images === undefined ? undefined : normalizeSlotImages(effective.slot_images);
    const imagePayload = { slot_images: slotImages, spec_details: effective.spec_details, material_extras: effective.material_extras };
    assertRowImageLimits(imagePayload);
    const snapshot = buildSalesOrderSnapshot({ ...effective, ...mergeSpecSnapshotSource({}, effective) }, refs.customer, refs.contact);

    try {
      const order = await this.prisma.$transaction(async (tx) => {
        const created = await tx.salesOrder.create({
          data: {
            orderNo: effective.order_no,
            customerId: effective.customer_id,
            contactId: effective.contact_id,
            customerSnapshot: refs.customer as Prisma.InputJsonValue,
            contactSnapshot: refs.contact as Prisma.InputJsonValue,
            customerPoNo: effective.customer_po_no,
            externalContractNo: effective.external_contract_no,
            orderDate: new Date(effective.order_date),
            productName: effective.product_name,
            productSpec: effective.product_spec,
            quantity: effective.quantity,
            unit: effective.unit,
            deliveryDate: effective.delivery_date ? new Date(effective.delivery_date) : undefined,
            currency: effective.currency,
            unitPrice: effective.unit_price,
            totalAmount: effective.total_amount,
            taxRate: effective.tax_rate,
            settlementUnitPrice: effective.settlement_unit_price,
            receivableAmount: effective.receivable_amount,
            settlementMethod: effective.settlement_method,
            localCurrencyAmount: effective.local_currency_amount,
            extensionData: (effective.extension_data ?? {}) as Prisma.InputJsonValue,
            itemNo: normalizeItemNo(effective.item_no),
            reorderFromOrderNo: effective.reorder_from_order_no?.trim() || null,
            specDetailLabels: normalizeSpecDetailLabels(effective.spec_detail_labels) as Prisma.InputJsonValue,
            ...extractSpecScalars(effective),
            ...this.audit.create(user),
          },
        });
        await tx.salesOrderVersion.create({ data: { salesOrderId: created.id, version: 1, snapshot, ...this.audit.create(user) } });
        const bound = await bindOrderImages(tx, this.audit, created.id, imagePayload, user);
        await replaceSpecDetails(tx, this.audit, created.id, bound.spec_details, user);
        await replaceMaterialRefs(this.prisma, tx, this.audit, created.id, effective.material_refs, user);
        await replaceMaterialExtras(this.prisma, tx, this.audit, created.id, bound.material_extras, user);
        await replaceSlotImages(tx, this.audit, created.id, bound.slot_images, user);
        return created;
      });

      await this.audit.record("sales_order.create", "sales_order", user.id, order.id, {
        order_no: order.orderNo,
        ...(effective.reorder_from_order_no ? { reorder_from_order_no: effective.reorder_from_order_no } : {}),
      });
      const created = await this.get(order.id);
      const reorderWarnings = [
        ...(droppedRefKeys.length ? [`来源单引用的物料已不存在，返单时已跳过：${droppedRefKeys.join("、")}`] : []),
        ...(droppedExtraLabels.length ? [`「其它」行引用的物料已不存在，返单时只保留了文字：${droppedExtraLabels.join("、")}`] : []),
      ];
      return reorderWarnings.length ? { ...created, reorder_warnings: reorderWarnings } : created;
    } catch (error) {
      await this.throwOrderNoConflict(error, effective.order_no);
      throw error;
    }
  }

  async update(id: string, input: SalesOrderUpdate, user: CurrentUser) {
    await this.currencies?.assertSupported(input.currency, "销售单币种");
    const current = await this.get(id);
    const nextOrderNo = input.order_no === undefined ? undefined : normalizeOrderNo(input.order_no);
    if (nextOrderNo !== undefined && !nextOrderNo) {
      throw new UnprocessableEntityException({ code: "ORDER_NO_REQUIRED", message: "订单号不能为空", details: [] });
    }
    const renaming = nextOrderNo !== undefined && nextOrderNo !== current.orderNo;
    if (renaming && !input.reason?.trim()) {
      throw new UnprocessableEntityException({
        code: "CORRECTION_REASON_REQUIRED",
        message: `改订单号必须填写原因（${current.orderNo} → ${nextOrderNo}）`,
        details: [{ from: current.orderNo, to: nextOrderNo }],
      });
    }

    const onlyTagFields =
      (input.item_no !== undefined || nextOrderNo !== undefined) &&
      Object.keys(input).every((key) => key === "item_no" || key === "order_no" || key === "reason");
    if (current.status === "closed" && !onlyTagFields) {
      throw new UnprocessableEntityException({ code: "SALES_ORDER_CLOSED", message: "已关闭销售单不可编辑", details: [] });
    }
    if (current.status === "confirmed" && !input.reason?.trim()) {
      throw new UnprocessableEntityException({ code: "CORRECTION_REASON_REQUIRED", message: "已确认销售单修改必须填写原因", details: [] });
    }
    if (current.status === "closed" && onlyTagFields && !input.reason?.trim()) {
      throw new UnprocessableEntityException({ code: "CORRECTION_REASON_REQUIRED", message: "已关闭销售单补货号必须填写原因", details: [] });
    }

    const coreFieldsChanged =
      current.status === "confirmed" && coreFieldsActuallyChanged(current as unknown as Record<string, unknown>, input as unknown as Record<string, unknown>);
    if (renaming) {
      const taken = await this.prisma.salesOrder.findFirst({ where: { orderNo: nextOrderNo, deletedAt: null }, select: { id: true, status: true } });
      if (taken) {
        throw new ConflictException({
          code: "ORDER_NO_CONFLICT",
          message: `订单号 ${nextOrderNo} 已被另一张销售单占用`,
          details: [{ order_id: taken.id, status: taken.status, deleted: false }],
        });
      }
    }

    const refs = await this.resolveReferences({ customer_id: current.customerId, contact_id: input.contact_id ?? current.contactId ?? undefined });
    const slotImages = input.slot_images === undefined ? undefined : normalizeSlotImages(input.slot_images);
    const imagePayload = { slot_images: slotImages, spec_details: input.spec_details, material_extras: input.material_extras };
    assertRowImageLimits(imagePayload);

    const nextInput = {
      ...input,
      customer_id: current.customerId,
      contact_id: input.contact_id ?? current.contactId ?? undefined,
      order_no: renaming ? (nextOrderNo as string) : current.orderNo,
      order_date: input.order_date ?? current.orderDate.toISOString(),
      product_name: input.product_name ?? current.productName,
      quantity: input.quantity ?? current.quantity.toString(),
      unit: input.unit ?? current.unit,
      currency: input.currency ?? current.currency,
      extension_data: input.extension_data ?? (current.extensionData as Record<string, unknown>),
      item_no: input.item_no === undefined ? current.itemNo : input.item_no,
      reorder_from_order_no: current.reorderFromOrderNo,
      ...mergeSpecSnapshotSource(current as unknown as Record<string, unknown>, input),
    };
    const nextVersion = current.currentVersion + 1;
    const snapshot = buildSalesOrderSnapshot(nextInput, refs.customer, refs.contact);

    const { updated, renameReport, releasedBoms } = await this.prisma
      .$transaction(async (tx) => {
        await assertOrderImages(tx, id, imagePayload);
        let releasedBoms: Array<{ bom_id: string; version: number }> = [];
        if (coreFieldsChanged) releasedBoms = await releaseEmptyShellBoms(tx, this.audit, id, current.boms.length, user, "update");

        let report: OrderNoRenameReport | null = null;
        if (renaming) {
          await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${id}::uuid FOR UPDATE`;
          report = await renameSalesOrderNo(tx, { salesOrderId: id, from: current.orderNo, to: nextOrderNo as string });
        }

        const data: Prisma.SalesOrderUncheckedUpdateInput = {
          ...(input.contact_id === undefined ? {} : { contactId: input.contact_id }),
          ...(input.customer_po_no === undefined ? {} : { customerPoNo: input.customer_po_no }),
          ...(input.external_contract_no === undefined ? {} : { externalContractNo: input.external_contract_no }),
          ...(input.order_date === undefined ? {} : { orderDate: new Date(input.order_date) }),
          ...(input.product_name === undefined ? {} : { productName: input.product_name }),
          ...(input.product_spec === undefined ? {} : { productSpec: input.product_spec }),
          ...(input.quantity === undefined ? {} : { quantity: input.quantity }),
          ...(input.unit === undefined ? {} : { unit: input.unit }),
          ...(input.delivery_date === undefined ? {} : { deliveryDate: input.delivery_date ? new Date(input.delivery_date) : null }),
          ...(input.currency === undefined ? {} : { currency: input.currency }),
          ...(input.unit_price === undefined ? {} : { unitPrice: input.unit_price }),
          ...(input.total_amount === undefined ? {} : { totalAmount: input.total_amount }),
          ...(input.tax_rate === undefined ? {} : { taxRate: input.tax_rate }),
          ...(input.settlement_unit_price === undefined ? {} : { settlementUnitPrice: input.settlement_unit_price }),
          ...(input.receivable_amount === undefined ? {} : { receivableAmount: input.receivable_amount }),
          ...(input.settlement_method === undefined ? {} : { settlementMethod: input.settlement_method }),
          ...(input.local_currency_amount === undefined ? {} : { localCurrencyAmount: input.local_currency_amount }),
          ...(input.extension_data === undefined ? {} : { extensionData: input.extension_data as Prisma.InputJsonValue }),
          ...extractSpecScalars(input),
          ...(input.item_no === undefined ? {} : { itemNo: normalizeItemNo(input.item_no) }),
          ...(input.spec_detail_labels === undefined ? {} : { specDetailLabels: normalizeSpecDetailLabels(input.spec_detail_labels) as Prisma.InputJsonValue }),
          ...(renaming ? { orderNo: nextOrderNo as string } : {}),
          customerSnapshot: refs.customer as Prisma.InputJsonValue,
          contactSnapshot: refs.contact as Prisma.InputJsonValue,
          currentVersion: nextVersion,
          ...this.audit.update(user),
        };
        const result = await tx.salesOrder.update({ where: { id }, data });
        await tx.salesOrderVersion.create({ data: { salesOrderId: id, version: nextVersion, snapshot, ...this.audit.create(user) } });
        await replaceSpecDetails(tx, this.audit, id, input.spec_details, user);
        await replaceMaterialRefs(this.prisma, tx, this.audit, id, input.material_refs, user);
        await replaceMaterialExtras(this.prisma, tx, this.audit, id, input.material_extras, user);
        await replaceSlotImages(tx, this.audit, id, slotImages, user);
        if (touchesImages(imagePayload)) await cleanupOrphanImages(tx, this.audit, id, user);
        return { updated: result, renameReport: report, releasedBoms };
      })
      .catch((error: unknown) => {
        if (renaming) this.handleUnique(error);
        throw error;
      });

    await this.audit.record("sales_order.update", "sales_order", user.id, id, {
      order_no: renaming ? (nextOrderNo as string) : current.orderNo,
      ...(renaming ? { previous_order_no: current.orderNo } : {}),
      version: nextVersion,
      reason: input.reason,
      fields: Object.keys(input).filter((field) => field !== "reason"),
    });
    if (renameReport) {
      await this.audit.record("sales_order.rename_order_no", "sales_order", user.id, id, {
        from: renameReport.from,
        to: renameReport.to,
        reason: input.reason,
        targets: renameReport.targets,
        total: renameReport.total,
        version_snapshots: renameReport.version_snapshots,
        reorder_references: renameReport.reorder_references,
      });
    }
    const finalOrderNo = renaming ? (nextOrderNo as string) : current.orderNo;
    for (const bom of releasedBoms) {
      await this.audit.record("bom.delete", "bom", user.id, bom.bom_id, {
        order_no: finalOrderNo,
        version: bom.version,
        reason: AUTO_RELEASE_EMPTY_BOM_REASON,
        auto: true,
      });
    }

    const saved = await this.get(updated.id);
    return {
      ...saved,
      order_no_changed: renaming,
      previous_order_no: renaming ? current.orderNo : null,
      rename_report: renameReport,
      released_empty_boms: releasedBoms,
      impact_warning: current.status === "confirmed" && saved.boms.length > 0 ? "销售单已有关联 BOM，请物控复核来源版本" : null,
    };
  }

  async orderNoImpact(id: string, nextOrderNoInput: string) {
    const nextOrderNo = normalizeOrderNo(nextOrderNoInput);
    if (!nextOrderNo) throw new UnprocessableEntityException({ code: "ORDER_NO_REQUIRED", message: "新订单号不能为空", details: [] });
    const order = await this.prisma.salesOrder.findFirst({ where: { id, deletedAt: null }, select: { id: true, orderNo: true, status: true } });
    if (!order) throw new NotFoundException({ code: "SALES_ORDER_NOT_FOUND", message: "销售单不存在", details: [] });
    const changed = nextOrderNo !== order.orderNo;
    const taken = changed ? await this.prisma.salesOrder.findFirst({ where: { orderNo: nextOrderNo, deletedAt: null }, select: { id: true, orderNo: true, status: true } }) : null;
    const impact = changed ? await orderNoRenameImpact(this.prisma, order.orderNo) : { targets: [] as Array<{ key: string; label: string; count: number }>, total: 0 };
    const [versionSnapshots, reorderReferences] = changed
      ? await Promise.all([countVersionSnapshotsWithOrderNo(this.prisma, id, order.orderNo), this.prisma.salesOrder.count({ where: { reorderFromOrderNo: order.orderNo } })])
      : [0, 0];
    return {
      sales_order_id: id,
      current_order_no: order.orderNo,
      next_order_no: nextOrderNo,
      changed,
      conflict: taken
        ? { order_no: taken.orderNo, order_id: taken.id, status: taken.status, deleted: false, message: `订单号 ${nextOrderNo} 已被另一张销售单占用（${taken.status}）` }
        : null,
      reason_required: true,
      targets: impact.targets,
      total: impact.total,
      version_snapshots: versionSnapshots,
      reorder_references: reorderReferences,
    };
  }

  async impactPreview(id: string) {
    const order = await this.get(id);
    return {
      sales_order_id: order.id,
      order_no: order.orderNo,
      current_version: order.currentVersion,
      status: order.status,
      bom_count: order.boms.length,
      warning: order.boms.length > 0 ? "已存在 BOM，销售单变更不会自动改写下游事实" : null,
    };
  }

  async confirm(id: string, user: CurrentUser) {
    const order = await this.get(id);
    if (order.status !== "draft") {
      throw new UnprocessableEntityException({ code: "INVALID_STATE_TRANSITION", message: "只有草稿销售单可以确认", details: [{ from: order.status, to: "confirmed" }] });
    }
    const updated = await this.prisma.salesOrder.update({ where: { id }, data: { status: "confirmed", ...this.audit.update(user) } });
    await this.audit.record("sales_order.confirm", "sales_order", user.id, id, { order_no: order.orderNo, from: "draft", to: "confirmed" });
    return updated;
  }

  async revertToDraft(id: string, reason: string, user: CurrentUser) {
    if (!reason?.trim()) throw new UnprocessableEntityException({ code: "CORRECTION_REASON_REQUIRED", message: "销售单回退草稿必须填写原因", details: [] });
    const current = await this.get(id);
    if (current.status !== "confirmed") throw new UnprocessableEntityException({ code: "SALES_ORDER_NOT_REVERTIBLE", message: "仅已确认销售单可以回退草稿", details: [] });

    const { updated, releasedBoms } = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${id}::uuid FOR UPDATE`;
      const locked = await tx.salesOrder.findFirst({ where: { id, deletedAt: null }, select: { status: true } });
      if (!locked || locked.status !== "confirmed") {
        throw new UnprocessableEntityException({ code: "SALES_ORDER_NOT_REVERTIBLE", message: "销售单状态已变化，请刷新后重试", details: [] });
      }
      const released = await releaseEmptyShellBoms(tx, this.audit, id, current.boms.length, user, "revert");
      const [bomCount, purchaseCount, productionCount] = await Promise.all([
        tx.bom.count({ where: { salesOrderId: id, deletedAt: null } }),
        tx.purchaseOrder.count({ where: { salesOrderId: id, deletedAt: null } }),
        tx.productionOrder.count({ where: { salesOrderId: id, deletedAt: null } }),
      ]);
      if (bomCount || purchaseCount || productionCount) {
        throw new UnprocessableEntityException({
          code: "SALES_ORDER_DOWNSTREAM_EXISTS",
          message: `销售单仍有 BOM ${bomCount} 张、采购单 ${purchaseCount} 张、生产单 ${productionCount} 张的下游事实，不能直接回退`,
          details: [{ bom_count: bomCount, purchase_order_count: purchaseCount, production_order_count: productionCount }],
        });
      }
      const row = await tx.salesOrder.update({ where: { id }, data: { status: "draft", ...this.audit.update(user) } });
      return { updated: row, releasedBoms: released };
    });

    for (const bom of releasedBoms) {
      await this.audit.record("bom.delete", "bom", user.id, bom.bom_id, {
        order_no: current.orderNo,
        version: bom.version,
        reason: AUTO_RELEASE_EMPTY_BOM_REASON,
        auto: true,
      });
    }
    await this.audit.record("sales_order.revert_to_draft", "sales_order", user.id, id, {
      order_no: current.orderNo,
      reason: reason.trim(),
      from: "confirmed",
      to: "draft",
    });
    return { ...updated, released_empty_boms: releasedBoms };
  }

  async close(id: string, user: CurrentUser) {
    const order = await this.get(id);
    if (order.status !== "confirmed") {
      throw new UnprocessableEntityException({ code: "INVALID_STATE_TRANSITION", message: "只有已确认销售单可以关闭", details: [{ from: order.status, to: "closed" }] });
    }
    const updated = await this.prisma.salesOrder.update({ where: { id }, data: { status: "closed", ...this.audit.update(user) } });
    await this.audit.record("sales_order.close", "sales_order", user.id, id, { order_no: order.orderNo, from: "confirmed", to: "closed" });
    return updated;
  }

  async deletePreview(id: string) {
    const order = await this.get(id);
    const { items, total } = await countOrphanDocuments(this.prisma, id);
    return {
      sales_order_id: order.id,
      order_no: order.orderNo,
      status: order.status,
      reason_required: order.status !== "draft",
      downstream: items,
      downstream_total: total,
    };
  }

  async delete(id: string, user: CurrentUser, reason?: string) {
    const order = await this.get(id);
    const trimmed = (reason ?? "").trim();
    this.assertDeleteReason(order.status, trimmed);
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${id}::uuid FOR UPDATE`;
      const locked = await tx.salesOrder.findFirst({ where: { id, deletedAt: null }, select: { status: true } });
      if (!locked) {
        throw new UnprocessableEntityException({ code: "SALES_ORDER_NOT_DELETABLE", message: "销售单已删除或不存在，请刷新后重试", details: [] });
      }
      this.assertDeleteReason(locked.status, trimmed);
      const orphans = await countOrphanDocuments(tx, id);
      const row = await tx.salesOrder.update({ where: { id }, data: this.audit.softDelete(user) });
      return { row, status: locked.status, orphans };
    });
    await this.audit.record("sales_order.delete", "sales_order", user.id, id, {
      order_no: order.orderNo,
      status: result.status,
      ...(trimmed ? { reason: trimmed } : {}),
      orphan_documents: Object.fromEntries(result.orphans.items.map((item) => [item.key, item.count])),
      orphan_total: result.orphans.total,
    });
    return result.row;
  }

  orphans() {
    return summarizeOrphanDocuments(this.prisma);
  }

  private assertDeleteReason(status: string, reason: string) {
    if (status !== "draft" && !reason) {
      throw new UnprocessableEntityException({
        code: "SALES_ORDER_DELETE_REASON_REQUIRED",
        message: "删除已确认/已关闭的销售单必须填写原因",
        details: [{ status }],
      });
    }
  }

  private async resolveReferences(input: { customer_id: string; contact_id?: string }) {
    const customer = await this.prisma.customer.findFirst({ where: { id: input.customer_id, deletedAt: null, isActive: true } });
    if (!customer) throw new NotFoundException({ code: "CUSTOMER_NOT_FOUND", message: "客户不存在或已停用", details: [] });
    let contact: object | null = null;
    if (input.contact_id) {
      contact = await this.prisma.customerContact.findFirst({
        where: { id: input.contact_id, customerId: input.customer_id, deletedAt: null, isActive: true },
      });
      if (!contact) throw new NotFoundException({ code: "CUSTOMER_CONTACT_NOT_FOUND", message: "客户联系人不存在或不属于该客户", details: [] });
    }
    return { customer: compactJsonObject(customer), contact: contact ? compactJsonObject(contact) : null };
  }

  private handleUnique(error: unknown) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
      throw new ConflictException({ code: "ORDER_NO_CONFLICT", message: "订单号已存在", details: [] });
    }
  }

  private async throwOrderNoConflict(error: unknown, orderNo: string): Promise<void> {
    if (!(error && typeof error === "object" && "code" in error && error.code === "P2002")) return;
    const taken = await this.prisma.salesOrder.findFirst({ where: { orderNo, deletedAt: null }, select: { id: true, status: true } });
    if (!taken) throw new ConflictException({ code: "ORDER_NO_CONFLICT", message: "订单号已存在", details: [] });
    throw new ConflictException({
      code: "ORDER_NO_CONFLICT",
      message: `订单号 ${orderNo} 已被另一张销售单占用`,
      details: [{ order_id: taken.id, status: taken.status, deleted: false }],
    });
  }
}
