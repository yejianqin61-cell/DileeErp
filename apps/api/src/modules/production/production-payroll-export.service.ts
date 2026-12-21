import { Injectable } from "@nestjs/common";
import { AuditService } from "../../platform/audit/audit.service";
import { AuditActorService } from "../../platform/audit/audit-actor.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import { PrismaService } from "../../platform/database/prisma.service";
import { beijingDateTime } from "../../platform/time/beijing-time";
import { parseOperationOrder } from "./production-progress-columns.domain";
import {
  buildPayrollWorkbook,
  byCodeUnit,
  DETAIL_AUDIT_HEADER,
  hours,
  invalidExportFilter,
  isValidYearMonth,
  MONTHLY_OPERATION_SUMMARY_SHEET,
  MONTHLY_REPORT_SHEET,
  monthRange,
  num,
  ROW_TOTAL_LABEL,
} from "./production-payroll-format.helper";
import { buildMonthlyProductionSheets } from "./production-payroll-monthly.helper";
import {
  buildEmployeeDetailRow,
  buildMaterialRowsOf,
  buildMeasurementDetailRow,
  buildMeasurementSummaryRow,
  buildOperationHeaderRows,
  buildProgressSheet,
  fetchEmployeeReportRows,
  fetchMaterialProductionContext,
  fetchStandaloneMeasurements,
  measurementDateOf,
  queryOrderOperationProgressRows,
  summarizeReportsByOperation,
  summarizeReportsByOrder,
} from "./production-payroll-details.helper";

export { MONTHLY_OPERATION_SUMMARY_SHEET, ROW_TOTAL_LABEL };

@Injectable()
export class ProductionPayrollExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly actors: AuditActorService,
  ) {}

  /** 工序盘点表：按月份（生产日期）统计该工序在当月所有订单下的明细，并附各订单汇总。 */
  async exportOperation(filters: { operation_id: string; month: string }, user: CurrentUser) {
    const operationId = filters.operation_id?.trim() ?? "";
    if (!operationId || !isValidYearMonth(filters.month)) {
      throw invalidExportFilter("工序和月份不能为空，月份格式为YYYY-MM");
    }
    const { from, to } = monthRange(filters.month);
    const rows = await fetchEmployeeReportRows(this.prisma, this.actors, {
      operation_id: operationId,
      from,
      to,
    });
    const operation = await this.prisma.operationCatalog.findFirst({
      where: { id: operationId },
      select: { operationName: true },
    });
    const detailHeader = [
      "订单号",
      "生产单号",
      "工序",
      "工序日期",
      "工号",
      "员工姓名",
      "部门",
      "员工类型",
      "计薪方式",
      "计件数量",
      "时长（小时）",
      "单价",
      "颜色",
      "合计",
      "备注",
      ...DETAIL_AUDIT_HEADER,
    ];
    const summaryHeader = [
      "当月各订单该工序汇总（按生产日期划分）",
      "订单号",
      "生产单号",
      "件数合计",
      "其中计件",
      "其中计时",
      "时长（小时）合计",
      "合计",
    ];
    const summary = summarizeReportsByOrder(rows);
    const summaryRows = summary.map((row) => [
      null,
      row.orderNo,
      row.productionOrderNo,
      num(row.quantity),
      num(row.pieceQuantity),
      num(row.timeQuantity),
      hours(row.duration),
      num(row.amount),
    ]);
    const sheetRows: Array<Array<string | number | null>> = [
      ["工序盘点表"],
      ["统计月份", filters.month],
      ["工序", operation?.operationName ?? operationId],
      [
        "数据范围",
        "当月（按工序生产日期划分）所有订单的该工序有效员工日报明细；件数合计包含计时工人的计件数量，另给计件/计时拆分与时长（小时）；合计为日报保存时的金额快照（新单按 时长（小时）× 单价 计算）",
      ],
      ["生成时间", beijingDateTime(new Date(), { seconds: true })],
      ["导出人", user.username],
      [],
      detailHeader,
      ...rows.map((row) => buildEmployeeDetailRow(row)),
      [],
      summaryHeader,
      ...summaryRows,
    ];
    return this.buildSheet(
      sheetRows,
      "工序盘点表",
      { report_type: "工序盘点表", filters, row_count: rows.length },
      user,
    );
  }

  /** 当月工序明细总表：当月所有订单、所有工序的员工日报明细 + 未关联订单生产计量，附各工序汇总。 */
  async exportMonthlyOperations(filters: { month: string }, user: CurrentUser) {
    if (!isValidYearMonth(filters.month)) throw invalidExportFilter("月份格式为YYYY-MM");
    const { from, to } = monthRange(filters.month);
    const [rows, measurements] = await Promise.all([
      fetchEmployeeReportRows(this.prisma, this.actors, { from, to }),
      fetchStandaloneMeasurements(this.prisma, this.actors, { from, to }),
    ]);
    const detailHeader = [
      "订单号",
      "生产单号",
      "工序",
      "工序日期",
      "工号",
      "员工姓名",
      "部门",
      "员工类型",
      "计薪方式",
      "计件数量",
      "时长（小时）",
      "单价",
      "颜色",
      "合计",
      "备注",
      ...DETAIL_AUDIT_HEADER,
    ];
    const summaryHeader = [
      "当月各工序汇总（按生产日期划分）",
      "工序",
      "件数合计",
      "其中计件",
      "其中计时",
      "时长（小时）合计",
      "合计",
    ];
    const summaryRows = summarizeReportsByOperation(rows).map(
      (row) =>
        [
          null,
          row.operationName,
          num(row.quantity),
          num(row.pieceQuantity),
          num(row.timeQuantity),
          hours(row.duration),
          num(row.amount),
        ] as Array<string | number | null>,
    );
    if (measurements.length) summaryRows.push(buildMeasurementSummaryRow(measurements));
    const detailRows = [
      ...rows.map((row) => ({ date: row.reportDate, cells: buildEmployeeDetailRow(row) })),
      ...measurements.map((row) => ({ date: measurementDateOf(row), cells: buildMeasurementDetailRow(row) })),
    ]
      .sort((left, right) => left.date.valueOf() - right.date.valueOf())
      .map((entry) => entry.cells);
    const sheetRows: Array<Array<string | number | null>> = [
      ["当月工序明细总表"],
      ["统计月份", filters.month],
      [
        "数据范围",
        "当月（按工序生产日期划分）所有订单、所有工序的有效员工日报明细；未关联订单的生产计量按计量日期归入当月，单独标记为「未关联订单计量」，不归属任何订单或工序。件数合计包含计时工人的计件数量，另给计件/计时拆分与时长（小时）",
      ],
      ["生成时间", beijingDateTime(new Date(), { seconds: true })],
      ["导出人", user.username],
      [],
      detailHeader,
      ...detailRows,
      [],
      summaryHeader,
      ...summaryRows,
      ...(measurements.length
        ? [
            [
              "说明",
              "「未关联订单计量」按计量日期归入当月，不归属任何订单或工序；其金额只随表展示，不参与工资结算（计薪规则尚未确认）。",
            ] as Array<string | number | null>,
          ]
        : []),
    ];
    return this.buildSheet(
      sheetRows,
      "当月工序明细总表",
      {
        report_type: "当月工序明细总表",
        filters,
        row_count: rows.length + measurements.length,
        measurement_row_count: measurements.length,
      },
      user,
    );
  }

  /** 订单生产工序进度统计表：一行 = 一个订单下的一道有效工序；跨月报工的工序产量按报工月份拆成多列。 */
  async exportOrderOperationProgress(filters: { order_no?: string }, user: CurrentUser) {
    const orderNo = filters.order_no?.trim() || null;
    const rows = await queryOrderOperationProgressRows(this.prisma, orderNo);
    const months = [...new Set(rows.flatMap((row) => [...row.operationQuantities.keys()]))].sort(byCodeUnit);
    const header = [
      "订单号",
      "工序名称",
      "生产状态",
      "开工日期",
      "计划数量",
      "完工数量",
      "完成率",
      "计薪合计数",
      ...months.map((month) => `工序产量（${month}）`),
    ];
    const sheetRows: Array<Array<string | number | null>> = [
      ["订单生产工序进度统计表"],
      ["订单范围", orderNo ?? "全部订单"],
      [
        "数据范围",
        `${orderNo
          ? "该订单的全部有效工序；未开工的工序也列出，开工日期留空，各月工序产量均为 0。"
          : "全部订单下已开工的工序记录。"}同一订单同一工序跨月报工时按报工月份拆分为多列、不合并；工序产量列取全部工序实际报工日期所在年月（yyyy-MM）并升序排列，列名「工序产量（yyyy-MM）」；每月产量按订单 + 工序 + 月份汇总当月工序日报与员工日报的较大者，当月无报工为 0；完工数量取该工序工序日报与员工日报累计的较大者；计薪合计数按订单号 + 工序名称汇总该订单该工序所有员工的计件与计时薪资（计件 = 数量 × 单价，计时 = 时长 × 单价），无记录为 0。`,
      ],
      ["生成时间", beijingDateTime(new Date(), { seconds: true })],
      ["导出人", user.username],
      [],
      header,
      ...rows.map(
        (row) =>
          [
            row.orderNo,
            row.operationName,
            row.status,
            row.startDate ?? "",
            num(row.plannedQuantity),
            num(row.completedQuantity),
            row.completionRate,
            num(row.payrollTotal),
            ...months.map((month) => num(row.operationQuantities.get(month) ?? 0)),
          ] as Array<string | number | null>,
      ),
    ];
    return this.buildSheet(
      sheetRows,
      "订单生产工序进度统计表",
      { report_type: "订单生产工序进度统计表", filters, row_count: rows.length },
      user,
    );
  }

  /** 生产月报表：总表 + 工序月度汇总 + 每道工序一张明细 sheet。 */
  async exportMonthlyProduction(filters: { month: string }, user: CurrentUser) {
    if (!isValidYearMonth(filters.month)) throw invalidExportFilter("月份格式为YYYY-MM");
    const { from, to } = monthRange(filters.month);
    const employeeRows = await fetchEmployeeReportRows(this.prisma, this.actors, { from, to });
    const { sheets, rowCount, operationCount } = await buildMonthlyProductionSheets({
      prisma: this.prisma,
      employeeRows,
      from,
      to,
      month: filters.month,
      user,
    });
    return buildPayrollWorkbook(
      this.audit,
      sheets,
      {
        report_type: MONTHLY_REPORT_SHEET,
        filters,
        row_count: rowCount,
        operation_count: operationCount,
        sheet_count: sheets.length,
      },
      user,
    );
  }

  /** 订单号盘点表：单订单明细，表头附每道工序概况；可选按生产日期月份过滤。 */
  async exportOrder(filters: { order_no: string; operation_id?: string; month?: string }, user: CurrentUser) {
    const orderNo = filters.order_no?.trim() ?? "";
    if (!orderNo) throw invalidExportFilter("订单号不能为空");
    const operationId = filters.operation_id?.trim() || undefined;
    const trimmedMonth = filters.month?.trim() ?? "";
    if (trimmedMonth && !isValidYearMonth(trimmedMonth)) {
      throw invalidExportFilter("月份格式为YYYY-MM");
    }
    const monthValid = Boolean(trimmedMonth);
    const range = monthValid ? monthRange(trimmedMonth) : undefined;
    const rows = await fetchEmployeeReportRows(this.prisma, this.actors, {
      order_no: orderNo,
      operation_id: operationId,
      ...(range ?? {}),
    });
    const operation = operationId
      ? await this.prisma.operationCatalog.findFirst({
          where: { id: operationId },
          select: { operationName: true },
        })
      : null;
    const detailHeader = [
      "订单号",
      "生产单号",
      "工序",
      "工序日期",
      "工号",
      "员工姓名",
      "部门",
      "员工类型",
      "计薪方式",
      "计件数量",
      "时长（小时）",
      "单价",
      "颜色",
      "合计",
      "备注",
      ...DETAIL_AUDIT_HEADER,
    ];
    const operationHeader = rows.length ? buildOperationHeaderRows(rows) : [];
    const sheetRows: Array<Array<string | number | null>> = [
      ["订单号盘点表"],
      ["订单号", orderNo],
      ...(monthValid ? [["统计月份（按生产日期过滤）", trimmedMonth]] : []),
      ["工序", operation?.operationName ?? "全部工序"],
      [
        "数据范围",
        "该订单号下全部有效工序员工日报；计件数量对计时/计件工人都展示（计时工人同样填报完成件数），计时另给时长（小时）",
      ],
      ["生成时间", beijingDateTime(new Date(), { seconds: true })],
      ["导出人", user.username],
      [],
      ...operationHeader,
      [],
      detailHeader,
      ...rows.map((row) => buildEmployeeDetailRow(row)),
    ];
    return this.buildSheet(
      sheetRows,
      "订单号盘点表",
      { report_type: "订单号盘点表", filters, row_count: rows.length },
      user,
    );
  }

  /** 原料对应表：该订单号的采购明细。 */
  async exportMaterialReference(filters: { order_no: string }, user: CurrentUser) {
    const { orderNo, sales, purchaseOrders } = await fetchMaterialProductionContext(this.prisma, filters);
    const orderQuantity = sales?.quantity?.toString() ?? "";
    const materialRows: Array<Array<string | number | null>> = purchaseOrders.flatMap((po) =>
      buildMaterialRowsOf(po, orderNo, orderQuantity),
    );
    if (!materialRows.length) {
      materialRows.push([orderNo, num(orderQuantity), "（无采购记录）", null, null, "", "", "", "", ""]);
    }
    const sheetRows: Array<Array<string | number | null>> = [
      ["原料对应表"],
      ["订单号", orderNo],
      ["产品", sales?.productName ?? ""],
      ["生成时间", beijingDateTime(new Date(), { seconds: true })],
      ["导出人", user.username],
      [],
      ["订单号", "订单数量", "规格", "单价", "数量", "采购日期", "到货日期", "供货日期", "供应商", "备注"],
      ...materialRows,
    ];
    return this.buildSheet(
      sheetRows,
      "原料对应表",
      { report_type: "原料对应表", filters, material_rows: materialRows.length },
      user,
    );
  }

  /** 生产进度表：工序 × 生产日期的二维矩阵。 */
  async exportProductionProgress(filters: { order_no: string; operation_order?: string }, user: CurrentUser) {
    const { orderNo, sales, productionOrders } = await fetchMaterialProductionContext(this.prisma, filters);
    const operationOrder = parseOperationOrder(filters.operation_order);
    const { progressHeader, progressRows, shippedQuantity } = await buildProgressSheet(
      this.prisma,
      orderNo,
      productionOrders,
      operationOrder,
    );
    const sheetRows: Array<Array<string | number | null>> = [
      ["生产进度表"],
      ["订单号", orderNo],
      ["产品", sales?.productName ?? ""],
      ["生成时间", beijingDateTime(new Date(), { seconds: true })],
      ["导出人", user.username],
      ["出货数量", shippedQuantity],
      [],
      ["每列为一个工序，行为生产日期，单元格为当日该工序的完成数量"],
      progressHeader,
      ...progressRows,
    ];
    return this.buildSheet(
      sheetRows,
      "生产进度表",
      {
        report_type: "生产进度表",
        filters,
        progress_rows: progressRows.length,
        ...(operationOrder.length ? { operation_order: operationOrder } : {}),
      },
      user,
    );
  }

  /** 兼容旧入口：上表（原料对应表）与下表（生产进度表）合并在同一工作簿中。 */
  async exportMaterialProduction(filters: { order_no: string }, user: CurrentUser) {
    const { orderNo, sales, purchaseOrders, productionOrders } = await fetchMaterialProductionContext(
      this.prisma,
      filters,
    );
    const orderQuantity = sales?.quantity?.toString() ?? "";
    const materialRows: Array<Array<string | number | null>> = purchaseOrders.flatMap((po) =>
      buildMaterialRowsOf(po, orderNo, orderQuantity),
    );
    if (!materialRows.length) {
      materialRows.push([orderNo, num(orderQuantity), "（无采购记录）", null, null, "", "", "", "", ""]);
    }
    const { progressHeader, progressRows, shippedQuantity } = await buildProgressSheet(
      this.prisma,
      orderNo,
      productionOrders,
    );
    const sheetRows: Array<Array<string | number | null>> = [
      ["材料与车间生产对应表"],
      ["订单号", orderNo],
      ["产品", sales?.productName ?? ""],
      ["生成时间", beijingDateTime(new Date(), { seconds: true })],
      ["导出人", user.username],
      [],
      ["上表：原料对应表"],
      ["订单号", "订单数量", "规格", "单价", "数量", "采购日期", "到货日期", "供货日期", "供应商", "备注"],
      ...materialRows,
      [],
      ["下表：生产进度表（每列为一个工序，行为生产日期，单元格为当日该工序的完成数量）"],
      ["出货数量", shippedQuantity],
      progressHeader,
      ...progressRows,
    ];
    return this.buildSheet(
      sheetRows,
      "材料与车间生产对应表",
      {
        report_type: "材料与车间生产对应表",
        filters,
        material_rows: materialRows.length,
        progress_rows: progressRows.length,
      },
      user,
    );
  }

  private async buildSheet(
    sheetRows: Array<Array<string | number | null>>,
    title: string,
    auditDetails: Record<string, unknown>,
    user: CurrentUser,
  ) {
    return buildPayrollWorkbook(this.audit, [{ name: title, rows: sheetRows }], auditDetails, user);
  }
}
