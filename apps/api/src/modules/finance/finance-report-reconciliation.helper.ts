import { UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { PrismaService } from "../../platform/database/prisma.service";
import { accountingSubjectLabel } from "./accounting-subject-catalog";
import { receivableOutstanding } from "./finance-report.domain";
import { financeDayRange } from "./finance-period";
import { adjustmentNet } from "./receivable-adjustment.domain";
import type { FinanceReportFilter } from "./finance-report.types";
import type {
  PurchaseReconciliationDetailSource,
  SalesReconciliationDetailSource,
  SalesReconciliationSummarySource,
} from "./finance-report.tables";

/** 默认纳入报表的应收状态（不含 draft / cancelled）。 */
export const SALES_REPORT_STATUSES = ["confirmed", "partially_paid", "paid"] as const;
/** 默认纳入报表的应付状态（不含 draft / 已冲销）。 */
export const PAYABLE_REPORT_STATUSES = ["confirmed", "partially_paid", "paid"] as const;

export function reportStatuses(allowed: ReadonlyArray<string>, includeDraft?: boolean): string[] {
  return includeDraft ? ["draft", ...allowed] : [...allowed];
}

export function assertWithinReportLimit(count: number, maxRows: number): void {
  if (count > maxRows) {
    throw new UnprocessableEntityException({
      code: "REPORT_TOO_LARGE",
      message: `导出范围过大（${count} 行，上限 ${maxRows} 行），请缩小期间或增加筛选条件`,
      details: [{ row_count: count, max_rows: maxRows }],
    });
  }
}

/**
 * 其他应付那一行的「费用说明」。
 *
 * 取值优先级：
 *   1. 来源快照 `其他应付-<说明>` 去掉前缀；
 *   2. 回落到用户填写的备注；
 *   3. 都没有返回 null（导出为空单元格）。
 */
export function otherPayableDescription(
  sourceType: string,
  sourceNoSnapshot: string | null | undefined,
  remark: string | null | undefined,
): string | null {
  if (sourceType !== "other") return null;
  const withoutPrefix = (sourceNoSnapshot ?? "").replace(/^其他应付[-—]/, "").trim();
  return withoutPrefix || remark?.trim() || null;
}

/** 按订单号取已过账的应收调整（草稿未生效、冲销后的不算）。 */
export async function queryPostedAdjustments(
  prisma: PrismaService,
  orderNos: string[],
): Promise<Map<string, Array<{ effect: string; amount: Prisma.Decimal }>>> {
  const grouped = new Map<string, Array<{ effect: string; amount: Prisma.Decimal }>>();
  if (!orderNos.length) return grouped;
  const rows = await prisma.receivableAdjustment.findMany({
    where: { orderNo: { in: orderNos }, deletedAt: null, status: "posted" },
    select: { orderNo: true, effect: true, amount: true },
  });
  for (const row of rows) {
    const list = grouped.get(row.orderNo) ?? [];
    list.push({ effect: row.effect, amount: row.amount });
    grouped.set(row.orderNo, list);
  }
  return grouped;
}

/** 销售对账明细表取数（主表 = 应收来源，一条 = 一次成品出库过账）。 */
export async function querySalesReconciliationDetail(
  prisma: PrismaService,
  filter: FinanceReportFilter,
  maxRows: number,
): Promise<SalesReconciliationDetailSource[]> {
  const period = financeDayRange(filter.from, filter.to);
  const rows = await prisma.receivableSource.findMany({
    where: {
      deletedAt: null,
      status: { in: reportStatuses(SALES_REPORT_STATUSES, filter.includeDraft) },
      ...(filter.customerId ? { customerId: filter.customerId } : {}),
      ...(filter.orderNo ? { orderNo: filter.orderNo } : {}),
      ...(filter.currency ? { currency: filter.currency } : {}),
      ...(period ? { salesOrder: { orderDate: period } } : {}),
    },
    include: {
      customer: { select: { name: true } },
      outbound: { select: { productNameSnapshot: true, productSpecificationSnapshot: true } },
      salesOrder: {
        select: {
          orderDate: true,
          currency: true,
          totalAmount: true,
          receivableAmount: true,
          localCurrencyAmount: true,
        },
      },
    },
    orderBy: [{ orderNo: "asc" }, { sourceNo: "asc" }],
  });
  assertWithinReportLimit(rows.length, maxRows);
  return rows.map((row) => ({
    date: row.salesOrder?.orderDate ?? null,
    orderNo: row.orderNo,
    customerName: row.customer?.name ?? null,
    productName: row.outbound?.productNameSnapshot ?? null,
    productSpecification: row.outbound?.productSpecificationSnapshot ?? null,
    unit: row.unit,
    currency: row.currency,
    unitPrice: row.unitPrice,
    quantity: row.quantity,
    amount: row.amount,
    order: row.salesOrder
      ? {
          currency: row.salesOrder.currency,
          totalAmount: row.salesOrder.totalAmount,
          receivableAmount: row.salesOrder.receivableAmount,
          localCurrencyAmount: row.salesOrder.localCurrencyAmount,
        }
      : null,
  }));
}

/** 采购对账明细表取数（主表 = 应付条目，含采购应付、外加工应付与其他应付）。 */
export async function queryPurchaseReconciliationDetail(
  prisma: PrismaService,
  filter: FinanceReportFilter,
  maxRows: number,
): Promise<{ rows: PurchaseReconciliationDetailSource[]; purchaseRowCount: number; otherRowCount: number }> {
  const period = financeDayRange(filter.from, filter.to);
  const scope = {
    deletedAt: null,
    status: { in: reportStatuses(PAYABLE_REPORT_STATUSES, filter.includeDraft) },
    ...(filter.supplierId ? { supplierId: filter.supplierId } : {}),
    ...(filter.orderNo ? { orderNo: filter.orderNo } : {}),
    ...(filter.currency ? { currency: filter.currency } : {}),
    ...(period
      ? {
          OR: [
            { purchaseOrder: { purchaseDate: period } },
            { purchaseOrder: { purchaseDate: null }, createdAt: period },
            { purchaseOrderId: null, createdAt: period },
          ],
        }
      : {}),
  };
  const rows = await prisma.supplierPayableEntry.findMany({
    where: scope,
    include: {
      supplier: { select: { name: true } },
      subject: { select: { category: true, name: true } },
      purchaseOrder: { select: { purchaseOrderNo: true, purchaseDate: true } },
      payableSource: {
        select: {
          purchaseOrder: { select: { purchaseOrderNo: true, purchaseDate: true } },
          purchaseOrderItem: {
            select: {
              materialSnapshot: true,
              material: { select: { materialCode: true, name: true, specificationModel: true } },
              unit: { select: { name: true } },
            },
          },
        },
      },
      outsourcePayableSource: {
        select: {
          purchaseOrder: { select: { purchaseOrderNo: true, purchaseDate: true } },
          logisticsBatch: {
            select: {
              material: { select: { materialCode: true, name: true, specificationModel: true } },
              unit: { select: { name: true } },
            },
          },
        },
      },
    },
    orderBy: [{ createdAt: "asc" }],
  });
  assertWithinReportLimit(rows.length, maxRows);
  const mapped = rows.map((row) => {
    const item = row.payableSource?.purchaseOrderItem ?? null;
    const material = item?.material ?? row.outsourcePayableSource?.logisticsBatch?.material ?? null;
    const order =
      row.purchaseOrder ?? row.payableSource?.purchaseOrder ?? row.outsourcePayableSource?.purchaseOrder ?? null;
    const snapshot = (item?.materialSnapshot ?? null) as { name?: string; specificationModel?: string | null } | null;
    return {
      date: order?.purchaseDate ?? row.createdAt,
      orderNo: row.orderNo,
      purchaseOrderNo: order?.purchaseOrderNo ?? null,
      supplierName: row.supplier?.name ?? null,
      otherDescription: otherPayableDescription(row.sourceType, row.sourceNoSnapshot, row.remark),
      subjectName: row.subject ? accountingSubjectLabel(row.subject.category, row.subject.name) : null,
      productName: material?.name ?? snapshot?.name ?? null,
      materialCode: material?.materialCode ?? null,
      specification: material?.specificationModel ?? snapshot?.specificationModel ?? null,
      unit: item?.unit?.name ?? row.outsourcePayableSource?.logisticsBatch?.unit?.name ?? null,
      currency: row.currency,
      unitPrice: row.unitPrice,
      quantity: row.quantity,
      amount: row.amount,
      sourceType: row.sourceType,
    };
  });
  const otherRowCount = mapped.filter((row) => row.sourceType === "other").length;
  return {
    rows: mapped.map(({ sourceType: _sourceType, ...rest }) => rest),
    purchaseRowCount: mapped.length - otherRowCount,
    otherRowCount,
  };
}

/** 销售对账汇总表取数：以应收来源为基准按销售单汇总。 */
export async function querySalesReconciliationSummary(
  prisma: PrismaService,
  filter: FinanceReportFilter,
  maxRows: number,
): Promise<SalesReconciliationSummarySource[]> {
  const period = financeDayRange(filter.from, filter.to);
  const sources = await prisma.receivableSource.findMany({
    where: {
      deletedAt: null,
      status: { in: reportStatuses(SALES_REPORT_STATUSES, filter.includeDraft) },
      ...(filter.customerId ? { customerId: filter.customerId } : {}),
      ...(filter.orderNo ? { orderNo: filter.orderNo } : {}),
      ...(filter.currency ? { currency: filter.currency } : {}),
      ...(period ? { salesOrder: { orderDate: period } } : {}),
    },
    select: {
      orderNo: true,
      amount: true,
      currency: true,
      customer: { select: { name: true } },
      salesOrder: { select: { orderDate: true } },
      allocations: {
        where: { deletedAt: null },
        select: { amount: true, status: true, payment: { select: { status: true } } },
      },
    },
    orderBy: [{ orderNo: "asc" }, { sourceNo: "asc" }],
  });

  const grouped = new Map<
    string,
    {
      orderNo: string;
      date: Date | null;
      customerName: string | null;
      currency: string | null;
      salesAmount: Prisma.Decimal;
      paidAmount: Prisma.Decimal;
    }
  >();
  for (const row of sources) {
    const current = grouped.get(row.orderNo) ?? {
      orderNo: row.orderNo,
      date: row.salesOrder?.orderDate ?? null,
      customerName: row.customer?.name ?? null,
      currency: row.currency,
      salesAmount: new Prisma.Decimal(0),
      paidAmount: new Prisma.Decimal(0),
    };
    current.salesAmount = current.salesAmount.plus(row.amount);
    const paid = row.allocations
      .filter((item) => item.status === "active" && item.payment?.status === "posted")
      .reduce((sum, item) => sum.plus(item.amount), new Prisma.Decimal(0));
    current.paidAmount = current.paidAmount.plus(paid);
    grouped.set(row.orderNo, current);
  }
  assertWithinReportLimit(grouped.size, maxRows);

  const adjustments = await queryPostedAdjustments(prisma, [...grouped.keys()]);
  return [...grouped.values()].map((row) => {
    const rows = adjustments.get(row.orderNo) ?? [];
    return {
      date: row.date,
      orderNo: row.orderNo,
      customerName: row.customerName,
      currency: row.currency,
      salesAmount: row.salesAmount,
      adjustmentNet: adjustmentNet(rows),
      paidAmount: row.paidAmount,
      outstandingAmount: receivableOutstanding(row.salesAmount, row.paidAmount, rows),
    };
  });
}
