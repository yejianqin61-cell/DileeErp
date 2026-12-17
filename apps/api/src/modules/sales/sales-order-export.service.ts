import { Injectable, NotFoundException } from "@nestjs/common";
import { AuditActorService } from "../../platform/audit/audit-actor.service";
import { PrismaService } from "../../platform/database/prisma.service";
import { beijingDateTime, beijingStamp } from "../../platform/time/beijing-time";
import { isMaterialCategoryKey, MATERIAL_CATEGORY_LABELS } from "./sales-material-labels";
import {
  buildExportImageRows,
  detailImageBoxFor,
  detailImageRefKey,
  detailImageStackHeight,
  detailImageStackOffset,
  detailImageStackRowHeight,
  dotDate,
  groupDetails,
  imageBoxFor,
  imageRefKey,
  materialExtraRefKey,
  materialRefText,
  parseImageRefKey,
  quantityNotice,
  resolveSelectedExportImages,
  specDetailLabelsOf,
  toExportImageCandidate,
  trimDecimal,
} from "./sales-order-export-images.helper";
import { renderProductionSheetWorkbook } from "./sales-order-export-sheet.helper";
import { renderSalesOrderListWorkbook, type SalesOrderListExportRow } from "./sales-order-list-export.helper";
import {
  DETAIL_IMAGE_BOX,
  DETAIL_IMAGE_ROW_HEIGHT,
  DETAIL_IMAGE_STACK_GAP,
  EXPORT_MATERIAL_SELECT,
  EXPORT_ROW_IMAGE_SELECT,
  IMAGE_SLOT_LIMIT,
  type ExportImageCandidate,
  type ExportImageKind,
  type ExportImageSource,
  type ExportOrder,
  type ExportOrderImageSummary,
  type ExportSpecKey,
  type ProductionSheetDetailImage,
  type ProductionSheetDocument,
  type ProductionSheetImage,
  type SelectedImageInput,
} from "./sales-order-export.types";
import { specDetailLabelsWithDefaults, specScalarRow } from "./sales-orders.service";
import { salesOrderListDirection, salesOrderListOrderBy, salesOrderListSortKey, sortSalesOrderRowsByOrderNo } from "./sales-order-list-sort";

export {
  DETAIL_IMAGE_BOX,
  DETAIL_IMAGE_ROW_HEIGHT,
  DETAIL_IMAGE_STACK_GAP,
  IMAGE_SLOT_LIMIT,
  detailImageBoxFor,
  detailImageRefKey,
  detailImageStackHeight,
  detailImageStackOffset,
  detailImageStackRowHeight,
  dotDate,
  imageBoxFor,
  imageRefKey,
  materialExtraRefKey,
  materialRefText,
  parseImageRefKey,
  specDetailLabelsOf,
  trimDecimal,
};
export type {
  ExportImageCandidate,
  ExportImageKind,
  ExportImageSource,
  ExportOrder,
  ExportOrderImageSummary,
  ProductionSheetDetailImage,
  ProductionSheetDocument,
  ProductionSheetImage,
  SelectedImageInput,
};


/** 销售单列表导出：不传 ids = 全部未删除销售单；传 ids = 仅导出这些单据。 */
export type SalesOrderListExportFilter = {
  ids?: readonly string[];
  sort?: string | null;
  direction?: string | null;
};

export type SalesOrderListExportResult = {
  buffer: Buffer;
  count: number;
  fileName: string;
};

@Injectable()
export class SalesOrderExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly actors: AuditActorService,
  ) {}

  static readonly MATERIAL_LABELS: ReadonlyArray<readonly [ExportSpecKey, string]> =
    MATERIAL_CATEGORY_LABELS as unknown as ReadonlyArray<readonly [ExportSpecKey, string]>;

  static readonly PROCESS_LABELS: ReadonlyArray<readonly [ExportSpecKey, string]> = [
    ["sample_requirement", "样品要求"],
    ["cutting_requirement", "裁布要求"],
    ["edge_requirement", "拉边要求"],
    ["joining_requirement", "合片要求"],
    ["top_stitch_requirement", "打顶要求"],
    ["sewing_requirement", "缝伞要求"],
    ["strap_requirement", "伞带要求"],
    ["hang_tag_note", "吊牌位置"],
    ["qc_requirement", "质检报告"],
  ];

  static readonly FABRIC_LABELS: ReadonlyArray<readonly [ExportSpecKey, string]> = [
    ["fabric_usage_canopy", "伞面"],
    ["fabric_usage_strap", "伞带"],
    ["fabric_usage_wood_ear", "木耳"],
    ["fabric_usage_top", "天布"],
    ["fabric_usage_bag", "布套"],
  ];

  document(order: ExportOrder, makerName: string, now: Date = new Date()): ProductionSheetDocument {
    const spec = specScalarRow(order as unknown as Record<string, unknown>);
    const text = (key: ExportSpecKey): string => (spec[key] ?? "").trim();
    const refText = new Map(
      (order.materialRefs ?? []).map((ref) => [ref.specKey, materialRefText(ref.material)]),
    );
    const categoryExtras = new Map<string, string[]>();
    const freeExtraLines: Array<{ label: string; value: string }> = [];
    for (const row of order.materialExtras ?? []) {
      const value = (row.content ?? "").trim() || materialRefText(row.material ?? {});
      if (!value) continue;
      const specKey = (row.specKey ?? "").trim();
      if (specKey && isMaterialCategoryKey(specKey)) {
        categoryExtras.set(specKey, [...(categoryExtras.get(specKey) ?? []), value]);
        continue;
      }
      const label = (row.label ?? "").trim();
      if (label) freeExtraLines.push({ label, value });
    }
    return {
      company: "厦 门 迪 礼 伞 业 有 限 公 司",
      factory: text("factory"),
      orderNo: order.orderNo,
      itemNo: (order.itemNo ?? "").trim(),
      customerName: order.customer?.name ?? "",
      orderDate: dotDate(order.orderDate),
      quantityText: `${trimDecimal(order.quantity.toString())}${order.unit}`,
      productSpecText: [order.productName, order.productSpec ?? ""]
        .map((part) => part.trim())
        .filter(Boolean)
        .join(" "),
      region: order.customer?.countryRegion ?? "",
      completionText: `${dotDate(order.deliveryDate)}${text("completion_remark")}`,
      attentionNote: text("attention_note"),
      materialLines: [
        ...SalesOrderExportService.MATERIAL_LABELS.flatMap(([key, label]) => {
          const own = (text(key) || (refText.get(key) ?? "")).trim();
          return [
            ...(own ? [{ label, value: own }] : []),
            ...(categoryExtras.get(key) ?? []).map((value) => ({ label, value })),
          ];
        }),
        ...freeExtraLines,
      ],
      processLines: SalesOrderExportService.PROCESS_LABELS.map(([key, label]) => ({
        label,
        value: text(key),
      })).filter((line) => line.value),
      detailGroups: groupDetails(order.specDetails),
      detailLabels: specDetailLabelsWithDefaults(
        specDetailLabelsOf(order as unknown as Record<string, unknown>),
      ),
      fabricUsage: SalesOrderExportService.FABRIC_LABELS.map(([key, label]) => ({
        label,
        value: text(key),
      })).filter((line) => line.value),
      shippingMarkFront: text("shipping_mark_front"),
      shippingMarkSide: text("shipping_mark_side"),
      makerName,
      madeAt: beijingDateTime(now, { seconds: true }),
      quantityNotice: quantityNotice(order),
    };
  }

  async exportOrder(id: string): Promise<{ buffer: Buffer; orderNo: string }> {
    return this.render(await this.loadOrder(id), []);
  }

  async exportOrderWithImages(
    id: string,
    selected: ReadonlyArray<SelectedImageInput>,
  ): Promise<{ buffer: Buffer; orderNo: string }> {
    const order = await this.loadOrder(id);
    const resolved = resolveSelectedExportImages(order, selected);
    return this.render(order, resolved.sheetImages, resolved.detailImages);
  }

  async exportImageCandidates(id: string): Promise<ExportImageCandidate[]> {
    const order = await this.loadOrder(id);
    return buildExportImageRows(order).map((row) => toExportImageCandidate(row, id));
  }

  /**
   * 列表导出：导出销售单基本信息（单头字段），默认全部未删除单，也可只导出勾选的 id。
   * 排序沿用列表口径，保证导出顺序与屏幕顺序一致。
   */
  async exportOrders(filter: SalesOrderListExportFilter = {}): Promise<SalesOrderListExportResult> {
    const ids = filter.ids?.length ? [...new Set(filter.ids)] : undefined;
    const sortKey = salesOrderListSortKey(filter.sort);
    const sortDirection = salesOrderListDirection(filter.direction);
    const rows = await this.prisma.salesOrder.findMany({
      where: { deletedAt: null, ...(ids ? { id: { in: ids } } : {}) },
      include: { customer: { select: { name: true } } },
      ...(sortKey === "order_no" ? {} : { orderBy: salesOrderListOrderBy(sortKey, sortDirection) }),
    });
    const ordered = sortKey === "order_no" ? sortSalesOrderRowsByOrderNo(rows, sortDirection) : rows;
    const names = await this.actors.namesOf(ordered.flatMap((row) => [row.createdBy, row.updatedBy]));
    const exportRows: SalesOrderListExportRow[] = ordered.map((row) => ({
      orderNo: row.orderNo,
      itemNo: row.itemNo,
      customerName: row.customer?.name ?? "",
      customerPoNo: row.customerPoNo,
      externalContractNo: row.externalContractNo,
      orderDate: row.orderDate,
      productName: row.productName,
      productSpec: row.productSpec,
      quantity: row.quantity,
      unit: row.unit,
      deliveryDate: row.deliveryDate,
      currency: row.currency,
      unitPrice: row.unitPrice,
      totalAmount: row.totalAmount,
      taxRate: row.taxRate,
      settlementMethod: row.settlementMethod,
      settlementUnitPrice: row.settlementUnitPrice,
      receivableAmount: row.receivableAmount,
      localCurrencyAmount: row.localCurrencyAmount,
      status: row.status,
      createdByName: row.createdBy ? names.get(row.createdBy) ?? null : null,
      createdAt: row.createdAt,
      updatedByName: row.updatedBy ? names.get(row.updatedBy) ?? null : null,
      updatedAt: row.updatedAt,
    }));
    const buffer = await renderSalesOrderListWorkbook(exportRows);
    return {
      buffer,
      count: exportRows.length,
      fileName: `迪礼ERP-销售单-${beijingStamp()}-${exportRows.length}张.xlsx`,
    };
  }

  private async render(
    order: ExportOrder,
    images: readonly ProductionSheetImage[],
    detailImages: readonly ProductionSheetDetailImage[] = [],
  ): Promise<{ buffer: Buffer; orderNo: string }> {
    const names = await this.actors.namesOf([order.createdBy]);
    const doc = this.document(order, names.get(order.createdBy) ?? "");
    const buffer = await renderProductionSheetWorkbook(doc, images, detailImages);
    return { buffer, orderNo: order.orderNo };
  }

  private async loadOrder(id: string): Promise<ExportOrder> {
    const order = await this.prisma.salesOrder.findFirst({
      where: { id, deletedAt: null },
      include: {
        customer: true,
        specDetails: {
          where: { deletedAt: null },
          orderBy: { sortOrder: "asc" },
          include: {
            image: { select: EXPORT_ROW_IMAGE_SELECT },
            image2: { select: EXPORT_ROW_IMAGE_SELECT },
            image3: { select: EXPORT_ROW_IMAGE_SELECT },
          },
        },
        materialRefs: {
          where: { deletedAt: null },
          include: { material: { select: EXPORT_MATERIAL_SELECT } },
        },
        materialExtras: {
          where: { deletedAt: null },
          orderBy: { sortOrder: "asc" },
          include: {
            material: { select: EXPORT_MATERIAL_SELECT },
            image: { select: EXPORT_ROW_IMAGE_SELECT },
            image2: { select: EXPORT_ROW_IMAGE_SELECT },
            image3: { select: EXPORT_ROW_IMAGE_SELECT },
          },
        },
        slotImages: {
          where: { deletedAt: null },
          orderBy: [{ specKey: "asc" }, { slotIndex: "asc" }],
          include: { image: { select: EXPORT_ROW_IMAGE_SELECT } },
        },
      },
    });
    if (!order) {
      throw new NotFoundException({
        code: "SALES_ORDER_NOT_FOUND",
        message: "销售单不存在",
        details: [],
      });
    }
    return order as unknown as ExportOrder;
  }
}
