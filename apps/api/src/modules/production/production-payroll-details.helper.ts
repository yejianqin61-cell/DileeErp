import { UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { withActorNames, type AuditActorNames, type AuditActorService } from "../../platform/audit/audit-actor.service";
import type { PrismaService } from "../../platform/database/prisma.service";
import { beijingDateTime } from "../../platform/time/beijing-time";
import { orderProgressColumns } from "./production-progress-columns.domain";
import {
  byCodeUnit,
  EXPORT_ROW_LIMIT,
  hours,
  invalidExportFilter,
  num,
  STANDALONE_MEASUREMENT_KIND,
  UNLINKED_MEASUREMENT_LABEL,
  type MeasurementSnapshot,
  type PayrollExportFilters,
  type ReportRow,
  type StandaloneMeasurementRow,
} from "./production-payroll-format.helper";

/** 统一取员工日报并一次性解析创建人/修改人姓名，套用 10000 行上限护栏。 */
export async function fetchEmployeeReportRows(
  prisma: PrismaService,
  actors: AuditActorService,
  filters: PayrollExportFilters & { from?: Date; to?: Date },
): Promise<Array<ReportRow & AuditActorNames>> {
  const rows = await prisma.employeeDailyReport.findMany({
    where: {
      deletedAt: null,
      ...(filters.order_no ? { orderNo: filters.order_no } : {}),
      ...(filters.from || filters.to ? { reportDate: { gte: filters.from, lt: filters.to } } : {}),
      ...(filters.operation_id
        ? {
            productionOrderOperation: {
              OR: [{ id: filters.operation_id }, { operationCatalogId: filters.operation_id }],
            },
          }
        : {}),
    },
    include: { employee: { include: { department: true } }, productionOrderOperation: true },
    orderBy: [
      { reportDate: "asc" },
      { orderNo: "asc" },
      { operationNameSnapshot: "asc" },
      { employeeNameSnapshot: "asc" },
    ],
    take: EXPORT_ROW_LIMIT + 1,
  });
  if (rows.length > EXPORT_ROW_LIMIT) {
    throw new UnprocessableEntityException({
      code: "EXPORT_LIMIT_EXCEEDED",
      message: "导出结果过多，请缩小筛选范围",
      details: [{ limit: EXPORT_ROW_LIMIT }],
    });
  }
  const names = await actors.namesOf(rows.flatMap((row) => [row.createdBy, row.updatedBy]));
  return rows.map((row) => withActorNames(row, names));
}

/** 员工日报明细行（含末尾审计四列）。 */
export function buildEmployeeDetailRow(row: ReportRow & Partial<AuditActorNames>): Array<string | number | null> {
  const duration = row.wageMode === "time_rate" ? hours(row.durationMinutes) : null;
  return [
    row.orderNo,
    row.productionOrderNoSnapshot,
    row.operationNameSnapshot,
    row.reportDate.toISOString().slice(0, 10),
    row.employee.employeeNo,
    row.employeeNameSnapshot,
    row.employee.department.name,
    row.employee.employeeType === "workshop" ? "车间" : "非车间",
    row.wageMode === "piece_rate" ? "计件" : "计时",
    num(row.quantity),
    duration,
    num(row.unitPrice),
    row.color ?? "",
    num(row.calculatedAmount),
    row.remark ?? "",
    row.created_by_name ?? "",
    beijingDateTime(row.createdAt),
    row.updated_by_name ?? "",
    beijingDateTime(row.updatedAt),
  ];
}

/** 订单号盘点表表头：每道工序的生产日期数组、计划数量、汇总数量。 */
export function buildOperationHeaderRows(rows: ReportRow[]): Array<Array<string | number | null>> {
  const byOperation = new Map<
    string,
    { name: string; target: Prisma.Decimal | null; dates: Set<string>; quantity: Prisma.Decimal }
  >();
  for (const row of rows) {
    const group = byOperation.get(row.productionOrderOperationId) ?? {
      name: row.operationNameSnapshot,
      target: row.productionOrderOperation?.targetQuantity ?? null,
      dates: new Set<string>(),
      quantity: new Prisma.Decimal(0),
    };
    group.dates.add(row.reportDate.toISOString().slice(0, 10));
    group.quantity = group.quantity.plus(row.quantity);
    byOperation.set(row.productionOrderOperationId, group);
  }
  const header: Array<Array<string | number | null>> = [["各工序生产概况"]];
  for (const group of byOperation.values()) {
    header.push([
      "工序",
      group.name,
      "生产日期",
      [...group.dates].sort().join("、"),
      "计划数量",
      num(group.target),
      "汇总数量",
      num(group.quantity),
    ]);
  }
  return header;
}

export function summarizeReportsByOrder(rows: ReportRow[]) {
  const groups = new Map<
    string,
    {
      orderNo: string;
      productionOrderNo: string;
      quantity: Prisma.Decimal;
      pieceQuantity: Prisma.Decimal;
      timeQuantity: Prisma.Decimal;
      duration: Prisma.Decimal;
      amount: Prisma.Decimal;
    }
  >();
  for (const row of rows) {
    const group = groups.get(row.productionOrderNoSnapshot) ?? {
      orderNo: row.orderNo,
      productionOrderNo: row.productionOrderNoSnapshot,
      quantity: new Prisma.Decimal(0),
      pieceQuantity: new Prisma.Decimal(0),
      timeQuantity: new Prisma.Decimal(0),
      duration: new Prisma.Decimal(0),
      amount: new Prisma.Decimal(0),
    };
    group.quantity = group.quantity.plus(row.quantity);
    if (row.wageMode === "piece_rate") group.pieceQuantity = group.pieceQuantity.plus(row.quantity);
    if (row.wageMode === "time_rate") {
      group.timeQuantity = group.timeQuantity.plus(row.quantity);
      group.duration = group.duration.plus(row.durationMinutes ?? 0);
    }
    group.amount = group.amount.plus(row.calculatedAmount);
    groups.set(row.productionOrderNoSnapshot, group);
  }
  return [...groups.values()];
}

export function summarizeReportsByOperation(rows: ReportRow[]) {
  const groups = new Map<
    string,
    {
      operationName: string;
      quantity: Prisma.Decimal;
      pieceQuantity: Prisma.Decimal;
      timeQuantity: Prisma.Decimal;
      duration: Prisma.Decimal;
      amount: Prisma.Decimal;
    }
  >();
  for (const row of rows) {
    const group = groups.get(row.operationNameSnapshot) ?? {
      operationName: row.operationNameSnapshot,
      quantity: new Prisma.Decimal(0),
      pieceQuantity: new Prisma.Decimal(0),
      timeQuantity: new Prisma.Decimal(0),
      duration: new Prisma.Decimal(0),
      amount: new Prisma.Decimal(0),
    };
    group.quantity = group.quantity.plus(row.quantity);
    if (row.wageMode === "piece_rate") group.pieceQuantity = group.pieceQuantity.plus(row.quantity);
    if (row.wageMode === "time_rate") {
      group.timeQuantity = group.timeQuantity.plus(row.quantity);
      group.duration = group.duration.plus(row.durationMinutes ?? 0);
    }
    group.amount = group.amount.plus(row.calculatedAmount);
    groups.set(row.operationNameSnapshot, group);
  }
  return [...groups.values()];
}

export function measurementSnapshot(row: { sourceSnapshot: Prisma.JsonValue }): MeasurementSnapshot {
  const value = row.sourceSnapshot;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as MeasurementSnapshot;
}

/** 计量日期：优先读快照里的 `measurement_date`（并校核真实日历日），缺失/损坏/越界时回落 `period_start`。 */
export function measurementDateOf(row: { periodStart: Date; sourceSnapshot: Prisma.JsonValue }): Date {
  const raw = measurementSnapshot(row).measurement_date;
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return row.periodStart;
  const date = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== raw) return row.periodStart;
  return date;
}

function measurementTypeOf(row: StandaloneMeasurementRow): "piece_rate" | "time_rate" {
  const snapshotType = measurementSnapshot(row).measurement_type;
  return snapshotType === "time_rate" || (!snapshotType && row.wageMode === "time_rate")
    ? "time_rate"
    : "piece_rate";
}

function measurementUnitPrice(row: StandaloneMeasurementRow, type: "piece_rate" | "time_rate") {
  const raw = measurementSnapshot(row).unit_price;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  const quantity = new Prisma.Decimal(row.quantity);
  const durationHours = new Prisma.Decimal(row.durationMinutes).div(60);
  if (type === "piece_rate" && quantity.gt(0)) return row.amount.div(quantity);
  if (type === "time_rate" && durationHours.gt(0)) return row.amount.div(durationHours);
  return "";
}

function measurementRemark(row: StandaloneMeasurementRow): string {
  const rawSpec = measurementSnapshot(row).specification_model;
  const specification = typeof rawSpec === "string" ? rawSpec.trim() : "";
  const remark = row.remark?.trim() ?? "";
  return [specification ? `规格型号：${specification}` : "", remark].filter(Boolean).join("；");
}

export async function fetchStandaloneMeasurements(
  prisma: PrismaService,
  actors: AuditActorService,
  { from, to }: { from: Date; to: Date },
): Promise<StandaloneMeasurementRow[]> {
  const sources = await prisma.productionPayrollSource.findMany({
    where: { deletedAt: null, productionOrderId: null, orderNo: null, periodStart: { gte: from, lt: to } },
    include: { employee: { include: { department: true } } },
    orderBy: [{ periodStart: "asc" }, { createdAt: "asc" }],
    take: EXPORT_ROW_LIMIT + 1,
  });
  if (sources.length > EXPORT_ROW_LIMIT) {
    throw new UnprocessableEntityException({
      code: "EXPORT_LIMIT_EXCEEDED",
      message: "导出结果过多，请缩小筛选范围",
      details: [{ limit: EXPORT_ROW_LIMIT }],
    });
  }
  const standalone = sources.filter((row) => {
    if (row.productionOrderId !== null || row.orderNo !== null) return false;
    if (measurementSnapshot(row).kind !== STANDALONE_MEASUREMENT_KIND) return false;
    const date = measurementDateOf(row);
    return date.valueOf() >= from.valueOf() && date.valueOf() < to.valueOf();
  });
  if (!standalone.length) return [];
  const names = await actors.namesOf(standalone.flatMap((row) => [row.createdBy, row.updatedBy]));
  return standalone.map((row) => withActorNames(row, names));
}

export function buildMeasurementDetailRow(row: StandaloneMeasurementRow): Array<string | number | null> {
  const snapshot = measurementSnapshot(row);
  const type = measurementTypeOf(row);
  const snapshotEmployeeName = typeof snapshot.employee_name === "string" ? snapshot.employee_name : "";
  return [
    "（未关联订单）",
    "（无生产单）",
    UNLINKED_MEASUREMENT_LABEL,
    measurementDateOf(row).toISOString().slice(0, 10),
    row.employee?.employeeNo ?? "",
    snapshotEmployeeName || row.employee?.name || "",
    row.employee?.department?.name ?? "",
    row.employee?.employeeType === "workshop" ? "车间" : "非车间",
    type === "time_rate" ? "计时" : "计件",
    num(row.quantity),
    type === "time_rate" ? hours(row.durationMinutes) : null,
    num(measurementUnitPrice(row, type)),
    "",
    num(row.amount),
    measurementRemark(row),
    row.created_by_name ?? "",
    beijingDateTime(row.createdAt),
    row.updated_by_name ?? "",
    beijingDateTime(row.updatedAt),
  ];
}

export function buildMeasurementSummaryRow(rows: StandaloneMeasurementRow[]): Array<string | number | null> {
  let quantity = new Prisma.Decimal(0);
  let pieceQuantity = new Prisma.Decimal(0);
  let timeQuantity = new Prisma.Decimal(0);
  let duration = new Prisma.Decimal(0);
  let amount = new Prisma.Decimal(0);
  for (const row of rows) {
    const type = measurementTypeOf(row);
    quantity = quantity.plus(row.quantity);
    amount = amount.plus(row.amount);
    if (type === "piece_rate") {
      pieceQuantity = pieceQuantity.plus(row.quantity);
    } else {
      timeQuantity = timeQuantity.plus(row.quantity);
      duration = duration.plus(row.durationMinutes ?? 0);
    }
  }
  return [
    null,
    UNLINKED_MEASUREMENT_LABEL,
    num(quantity),
    num(pieceQuantity),
    num(timeQuantity),
    hours(duration),
    num(amount),
  ];
}

/**
 * 订单生产工序进度统计表数据行聚合：
 * 一行 = 一张生产单的一道有效工序在一个报工月份内的进度；跨月报工按月份拆行，不合并。
 * 未开工工序在“指定单个订单”视图中保留一行（工序月份留空、工序产量为 0）。
 */
export async function queryOrderOperationProgressRows(prisma: PrismaService, orderNo: string | null) {
  const orders = await prisma.productionOrder.findMany({
    where: { deletedAt: null, NOT: { status: "cancelled" }, ...(orderNo ? { orderNo } : {}) },
    select: {
      id: true,
      orderNo: true,
      productionOrderNo: true,
      operations: {
        where: { deletedAt: null, NOT: { status: "cancelled" } },
        orderBy: { sequenceNo: "asc" },
        select: { id: true, operationNameSnapshot: true, sequenceNo: true, targetQuantity: true },
      },
    },
    orderBy: [{ orderNo: "asc" }, { productionOrderNo: "asc" }],
  });
  const operationIds = orders.flatMap((order) => order.operations.map((operation) => operation.id));
  const [operationReports, employeeReports] = operationIds.length
    ? await Promise.all([
        prisma.operationDailyReport.groupBy({
          by: ["productionOrderOperationId", "reportDate"],
          where: { productionOrderOperationId: { in: operationIds }, deletedAt: null },
          _sum: { completedQuantity: true },
        }),
        prisma.employeeDailyReport.groupBy({
          by: ["productionOrderOperationId", "reportDate"],
          where: { productionOrderOperationId: { in: operationIds }, deletedAt: null },
          _sum: { quantity: true, calculatedAmount: true },
        }),
      ])
    : [[], []];
  type MonthTotals = { operation: Prisma.Decimal; employee: Prisma.Decimal };
  type OperationTotals = {
    operationQuantity: Prisma.Decimal;
    employeeQuantity: Prisma.Decimal;
    amount: Prisma.Decimal;
    start: Date | null;
    months: Map<string, MonthTotals>;
  };
  const totalsByOperation = new Map<string, OperationTotals>();
  const totalsOf = (operationId: string): OperationTotals => {
    const existing = totalsByOperation.get(operationId);
    if (existing) return existing;
    const created: OperationTotals = {
      operationQuantity: new Prisma.Decimal(0),
      employeeQuantity: new Prisma.Decimal(0),
      amount: new Prisma.Decimal(0),
      start: null,
      months: new Map<string, MonthTotals>(),
    };
    totalsByOperation.set(operationId, created);
    return created;
  };
  const monthTotalsOf = (totals: OperationTotals, date: Date): MonthTotals => {
    const key = date.toISOString().slice(0, 7);
    const existing = totals.months.get(key);
    if (existing) return existing;
    const created: MonthTotals = { operation: new Prisma.Decimal(0), employee: new Prisma.Decimal(0) };
    totals.months.set(key, created);
    return created;
  };
  for (const row of operationReports) {
    const totals = totalsOf(row.productionOrderOperationId);
    const quantity = row._sum.completedQuantity ?? 0;
    totals.operationQuantity = totals.operationQuantity.plus(quantity);
    const month = monthTotalsOf(totals, row.reportDate);
    month.operation = month.operation.plus(quantity);
    if (!totals.start || row.reportDate < totals.start) totals.start = row.reportDate;
  }
  for (const row of employeeReports) {
    const totals = totalsOf(row.productionOrderOperationId);
    const quantity = row._sum.quantity ?? 0;
    totals.employeeQuantity = totals.employeeQuantity.plus(quantity);
    totals.amount = totals.amount.plus(row._sum.calculatedAmount ?? 0);
    const month = monthTotalsOf(totals, row.reportDate);
    month.employee = month.employee.plus(quantity);
    if (!totals.start || row.reportDate < totals.start) totals.start = row.reportDate;
  }
  const payrollKeyOf = (orderNo: string, operationName: string) => JSON.stringify([orderNo, operationName]);
  const payrollTotals = new Map<string, Prisma.Decimal>();
  for (const order of orders) {
    for (const operation of order.operations) {
      const key = payrollKeyOf(order.orderNo, operation.operationNameSnapshot);
      const amount = totalsByOperation.get(operation.id)?.amount ?? new Prisma.Decimal(0);
      payrollTotals.set(key, (payrollTotals.get(key) ?? new Prisma.Decimal(0)).plus(amount));
    }
  }
  type ProgressRow = {
    orderNo: string;
    productionOrderNo: string;
    operationName: string;
    sequenceNo: number;
    status: "未开工" | "进行中" | "已完工";
    startDate: string | null;
    plannedQuantity: Prisma.Decimal;
    completedQuantity: Prisma.Decimal;
    completionRate: string;
    payrollTotal: Prisma.Decimal;
    operationMonth: string | null;
    operationQuantity: Prisma.Decimal;
  };
  const rows: ProgressRow[] = [];
  const zero = new Prisma.Decimal(0);
  for (const order of orders) {
    for (const operation of order.operations) {
      const totals = totalsByOperation.get(operation.id);
      const completedQuantity = Prisma.Decimal.max(
        totals?.operationQuantity ?? zero,
        totals?.employeeQuantity ?? zero,
      );
      const start = totals?.start ?? null;
      const started = start !== null;
      if (!orderNo && !started) continue;
      const status =
        completedQuantity.gt(0) && (operation.targetQuantity.eq(0) || completedQuantity.gte(operation.targetQuantity))
          ? "已完工"
          : started
            ? "进行中"
            : "未开工";
      const completionRate = operation.targetQuantity.eq(0)
        ? "—"
        : `${completedQuantity.div(operation.targetQuantity).times(100).toFixed(2)}%`;
      const base: Omit<ProgressRow, "operationMonth" | "operationQuantity"> = {
        orderNo: order.orderNo,
        productionOrderNo: order.productionOrderNo,
        operationName: operation.operationNameSnapshot,
        sequenceNo: operation.sequenceNo,
        status,
        startDate: start ? start.toISOString().slice(0, 10) : null,
        plannedQuantity: operation.targetQuantity,
        completedQuantity,
        completionRate,
        payrollTotal: payrollTotals.get(payrollKeyOf(order.orderNo, operation.operationNameSnapshot)) ?? zero,
      };
      const months = totals ? [...totals.months.entries()].sort(([left], [right]) => byCodeUnit(left, right)) : [];
      if (!months.length) {
        rows.push({ ...base, operationMonth: null, operationQuantity: zero });
        continue;
      }
      for (const [month, monthTotals] of months) {
        rows.push({
          ...base,
          operationMonth: month,
          operationQuantity: Prisma.Decimal.max(monthTotals.operation, monthTotals.employee),
        });
      }
    }
  }
  rows.sort(
    (left, right) =>
      byCodeUnit(left.orderNo, right.orderNo) ||
      left.sequenceNo - right.sequenceNo ||
      byCodeUnit(left.operationMonth ?? "", right.operationMonth ?? "") ||
      byCodeUnit(left.productionOrderNo, right.productionOrderNo) ||
      byCodeUnit(left.operationName, right.operationName),
  );
  return rows;
}

/** 原料对应表 / 生产进度表 / 材料与车间生产对应表 共用取数上下文。 */
export async function fetchMaterialProductionContext(prisma: PrismaService, filters: { order_no: string }) {
  if (!filters.order_no?.trim()) throw invalidExportFilter("订单号不能为空");
  const orderNo = filters.order_no.trim();
  const [sales, purchaseOrders, productionOrders] = await Promise.all([
    prisma.salesOrder.findFirst({ where: { orderNo, deletedAt: null }, select: { quantity: true, productName: true } }),
    prisma.purchaseOrder.findMany({
      where: { orderNo, deletedAt: null },
      orderBy: { purchaseDate: "asc" },
      include: {
        items: {
          where: { deletedAt: null },
          include: {
            material: true,
            receipts: { where: { deletedAt: null }, orderBy: { receivedDate: "asc" } },
          },
        },
        supplier: true,
      },
    }),
    prisma.productionOrder.findMany({
      where: { orderNo, deletedAt: null, NOT: { status: "cancelled" } },
      include: {
        executionLocation: true,
        operations: {
          where: { deletedAt: null, NOT: { status: "cancelled" } },
          orderBy: { sequenceNo: "asc" },
        },
      },
    }),
  ]);
  return { orderNo, sales, purchaseOrders, productionOrders };
}

export type MaterialPurchaseOrderRow = Awaited<
  ReturnType<typeof fetchMaterialProductionContext>
>["purchaseOrders"][number];
export type MaterialProductionOrderRow = Awaited<
  ReturnType<typeof fetchMaterialProductionContext>
>["productionOrders"][number];

export function buildMaterialRowsOf(
  po: MaterialPurchaseOrderRow,
  orderNo: string,
  orderQuantity: string,
): Array<Array<string | number | null>> {
  return po.items.map((item) => {
    const arrival = (item.receipts ?? [])
      .map((receipt) => receipt.receivedDate.toISOString().slice(0, 10))
      .join("、");
    const supply = item.expectedDate
      ? item.expectedDate.toISOString().slice(0, 10)
      : po.expectedDate
        ? po.expectedDate.toISOString().slice(0, 10)
        : "";
    const supplierName = (item.supplierSnapshot as { name?: string } | null)?.name ?? po.supplier?.name ?? "";
    return [
      orderNo,
      num(orderQuantity),
      item.material?.name ?? "",
      num(item.unitPrice),
      num(item.quantity),
      po.purchaseDate ? po.purchaseDate.toISOString().slice(0, 10) : "",
      arrival,
      supply,
      supplierName,
      po.remark ?? "",
    ];
  });
}

/** 生产进度表：列 = 工序，行 = 日期。 */
export async function buildProgressSheet(
  prisma: PrismaService,
  orderNo: string,
  productionOrders: MaterialProductionOrderRow[],
  operationOrder: string[] = [],
) {
  const productionIds = productionOrders.map((po) => po.id);
  const daily = productionIds.length
    ? await prisma.employeeDailyReport.groupBy({
        by: ["productionOrderOperationId", "reportDate"],
        where: { productionOrderId: { in: productionIds }, deletedAt: null },
        _sum: { quantity: true },
      })
    : [];
  const dates = [...new Set(daily.map((row) => row.reportDate.toISOString().slice(0, 10)))].sort();
  const quantityByOperationDate = new Map<string, Prisma.Decimal>();
  for (const row of daily) {
    const key = `${row.productionOrderOperationId}|${row.reportDate.toISOString().slice(0, 10)}`;
    quantityByOperationDate.set(
      key,
      (quantityByOperationDate.get(key) ?? new Prisma.Decimal(0)).plus(row._sum.quantity ?? 0),
    );
  }
  const shipped = await prisma.finishedGoodsOutbound.aggregate({
    where: { orderNo, deletedAt: null, status: { in: ["posted", "shipped", "signed"] } },
    _sum: { quantity: true },
  });
  const shippedQuantity = num(shipped._sum.quantity);

  const columns = orderProgressColumns(
    productionOrders.flatMap((po) =>
      po.operations.map((operation) => ({
        id: operation.id,
        name: operation.operationNameSnapshot,
        target: num(operation.targetQuantity),
        location: po.executionLocation?.name ?? "",
      })),
    ),
    operationOrder,
  );
  // 使用 Map 计数并归一空名，防止用户可编辑工序名命中 Object.prototype 属性或出现空白/同生产单同名碰撞。
  const normalizedNames = columns.map((column) => column.name.trim() || "未命名");
  const nameCounts = new Map<string, number>();
  for (const baseName of normalizedNames) {
    nameCounts.set(baseName, (nameCounts.get(baseName) ?? 0) + 1);
  }
  const seenLabels = new Set<string>();
  const columnLabels = columns.map((column, idx) => {
    const baseName = normalizedNames[idx];
    const poNo =
      productionOrders.find((po) => po.operations.some((operation) => operation.id === column.id))
        ?.productionOrderNo ?? "";
    const initial =
      (nameCounts.get(baseName) ?? 0) > 1 && poNo ? `${baseName}（${poNo}）` : baseName;
    let candidate = initial;
    for (let dup = 2; seenLabels.has(candidate); dup += 1) {
      candidate = `${initial}#${dup}`;
    }
    seenLabels.add(candidate);
    return candidate;
  });

  const progressHeader: Array<string | number | null> = ["日期", ...columnLabels];
  const targetRow: Array<string | number | null> = ["目标数量", ...columns.map((column) => column.target)];
  const locationRow: Array<string | number | null> = ["加工地点", ...columns.map((column) => column.location)];
  const progressRows: Array<Array<string | number | null>> = [targetRow, locationRow];
  const columnTotals = columns.map(() => new Prisma.Decimal(0));
  for (const date of dates) {
    const cells = columns.map((column, index) => {
      const quantity = quantityByOperationDate.get(`${column.id}|${date}`);
      if (!quantity) return null;
      columnTotals[index] = columnTotals[index].plus(quantity);
      return num(quantity);
    });
    progressRows.push([date, ...cells]);
  }
  progressRows.push(["合计", ...columnTotals.map((total) => num(total))]);
  return { progressHeader, progressRows, shippedQuantity };
}
