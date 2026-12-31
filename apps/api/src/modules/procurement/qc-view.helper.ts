import type { PrismaService } from "../../platform/database/prisma.service";

const LISTED_PURCHASE_STATUSES = ["ordered", "partially_arrived", "arrived_complete"];

function readBatchSequence(extensionData: unknown, fallback: number): number {
  if (extensionData && typeof extensionData === "object") {
    const value = Number((extensionData as { batch_sequence?: unknown }).batch_sequence);
    if (Number.isInteger(value) && value > 0) return value;
  }
  return fallback;
}

function isArrivalClosed(extensionData: unknown): boolean {
  return Boolean(
    extensionData &&
      typeof extensionData === "object" &&
      (extensionData as { arrival_closed?: unknown }).arrival_closed === true
  );
}

/**
 * 来料质检面板专用的采购到货候选瘦身查询（`GET /purchase-orders?view=qc`）。
 *
 * 仅查询至少含有一条未软删到货记录的采购单与明细行，剔除 `extensionData` 里的供应商/物料完整冻结快照，
 * 将单次响应从 ~3.08MB 压缩至 ~35KB，同时完整保留深链（含 `status = cancelled` 批次提示）与批次序号语义。
 */
export async function listPurchaseOrdersForQc(prisma: PrismaService, orderNo?: string) {
  const rows = await prisma.purchaseOrder.findMany({
    where: {
      deletedAt: null,
      status: { in: LISTED_PURCHASE_STATUSES },
      ...(orderNo ? { orderNo } : {}),
      items: { some: { deletedAt: null, receipts: { some: { deletedAt: null } } } },
    },
    select: {
      id: true,
      purchaseOrderNo: true,
      orderNo: true,
      status: true,
      extensionData: true,
      items: {
        where: { deletedAt: null, receipts: { some: { deletedAt: null } } },
        select: {
          id: true,
          quantity: true,
          material: { select: { materialCode: true, name: true } },
          unit: { select: { name: true } },
          receipts: {
            where: { deletedAt: null },
            orderBy: [{ receivedDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
            select: {
              id: true,
              receiptNo: true,
              quantity: true,
              status: true,
              extensionData: true,
            },
          },
        },
      },
    },
    orderBy: { updatedAt: "desc" },
  });

  return rows.map(({ extensionData, items, ...order }) => ({
    ...order,
    status:
      order.status === "arrived_complete" && !isArrivalClosed(extensionData)
        ? "partially_arrived"
        : order.status,
    items: items.map((item) => ({
      id: item.id,
      quantity: item.quantity,
      material: item.material,
      unit: item.unit,
      receipts: item.receipts.map(({ extensionData: receiptExt, ...receipt }, index) => ({
        ...receipt,
        batchSequence: readBatchSequence(receiptExt, index + 1),
      })),
    })),
  }));
}

/**
 * 来料质检列表瘦身查询（`GET /incoming-inspections?view=qc`）。
 *
 * 保留 `createdBy` / `updatedBy` 供全局 `AuditActorInterceptor` 解析操作人姓名，
 * 避免无 `select` 拉取 `purchaseOrderItem` 整行快照导致 299 条记录膨胀至 1.2MB。
 */
export async function listIncomingInspectionsForQc(prisma: PrismaService, orderNo?: string) {
  const rows = await prisma.incomingInspection.findMany({
    where: { deletedAt: null, ...(orderNo ? { orderNo } : {}) },
    select: {
      id: true,
      orderNo: true,
      status: true,
      qcResult: true,
      inspectedQuantity: true,
      acceptedQuantity: true,
      conditionalQuantity: true,
      rejectedQuantity: true,
      remark: true,
      extensionData: true,
      createdAt: true,
      updatedAt: true,
      createdBy: true,
      updatedBy: true,
      rawMaterialInbounds: { where: { deletedAt: null }, select: { id: true, status: true } },
      purchaseReceipt: {
        select: {
          id: true,
          receiptNo: true,
          quantity: true,
          status: true,
          extensionData: true,
          purchaseOrder: { select: { purchaseOrderNo: true } },
          purchaseOrderItem: { select: { material: { select: { name: true } } } },
          rawMaterialInbounds: { where: { deletedAt: null }, select: { id: true, status: true } },
        },
      },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  return rows
    .map(({ extensionData, rawMaterialInbounds, purchaseReceipt, ...row }) => {
      const batchSequence = readBatchSequence(
        purchaseReceipt?.extensionData,
        readBatchSequence(extensionData, 1)
      );
      return {
        ...row,
        material_name: purchaseReceipt?.purchaseOrderItem?.material?.name ?? null,
        purchase_order_no: purchaseReceipt?.purchaseOrder?.purchaseOrderNo ?? null,
        downstream_exists: Boolean(
          rawMaterialInbounds?.length || purchaseReceipt?.rawMaterialInbounds?.length
        ),
        return_blocked: [...(rawMaterialInbounds ?? []), ...(purchaseReceipt?.rawMaterialInbounds ?? [])].some(
          (inbound) => inbound.status !== "reversed"
        ),
        batchSequence,
        purchaseReceipt: purchaseReceipt
          ? {
              id: purchaseReceipt.id,
              receiptNo: purchaseReceipt.receiptNo,
              quantity: purchaseReceipt.quantity,
              status: purchaseReceipt.status,
              returned_quantity:
                (purchaseReceipt.extensionData as { returned_quantity?: string } | null)?.returned_quantity ?? null,
              batchSequence,
            }
          : null,
      };
    })
    .reverse();
}

/** 来料质检面板入库用量瘦身查询（`GET /raw-material-inbounds?view=qc`，零联表）。 */
export async function listRawMaterialInboundsForQc(prisma: PrismaService, orderNo?: string) {
  return prisma.rawMaterialInbound.findMany({
    where: { deletedAt: null, ...(orderNo ? { orderNo } : {}) },
    select: {
      id: true,
      inboundNo: true,
      quantity: true,
      status: true,
      incomingInspectionId: true,
    },
    orderBy: { createdAt: "desc" },
  });
}

/** 来料质检面板入库通知状态瘦身查询（`GET /raw-material-inbound-notices?view=qc`，零联表）。 */
export async function listRawMaterialInboundNoticesForQc(
  prisma: PrismaService,
  status?: string,
  orderNo?: string
) {
  return prisma.rawMaterialInboundNotice.findMany({
    where: {
      deletedAt: null,
      ...(status ? { status } : {}),
      ...(orderNo ? { orderNo } : {}),
    },
    select: {
      id: true,
      noticeNo: true,
      incomingInspectionId: true,
      status: true,
      notifiedQuantity: true,
    },
    orderBy: [{ status: "asc" }, { notifiedAt: "desc" }],
  });
}
