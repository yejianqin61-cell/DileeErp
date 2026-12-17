"use client";

import type { ReactNode } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "../data/data-table";
import { auditDetailFields } from "../data/audit-columns";
import {
  SALARY_STATUS_LABELS,
  formatSalaryDecimal,
  resolvePostedSalaryBank,
  resolveSalaryAllocationBank,
  salaryBankLabel,
  salaryDay,
  type SalaryAdjustmentRow,
  type SalaryAllocationRow,
  type SalaryBankRef,
  type SalaryLedger,
  type SalarySnapshotLine,
} from "../../lib/finance-salary";
import { RecordDetailDialog, money, type DetailField } from "./record-detail-dialog";

export function SalaryDetailDialog({
  detail,
  banks,
  onClose,
  renderActions,
}: {
  detail: SalaryLedger | null;
  banks: readonly SalaryBankRef[];
  onClose: () => void;
  renderActions: (ledger: SalaryLedger) => ReactNode;
}) {
  const detailFields: DetailField[] = detail
    ? [
        { label: "台账编号", value: detail.ledgerNo },
        { label: "状态", value: SALARY_STATUS_LABELS[detail.status] ?? detail.status },
        { label: "员工", value: `${detail.employee.employeeNo} / ${detail.employee.name}` },
        { label: "部门", value: detail.employee.department?.name },
        { label: "岗位", value: detail.employee.position?.name },
        { label: "员工类型", value: detail.employee.employeeType === "workshop" ? "车间" : "非车间" },
        { label: "周期", value: `${salaryDay(detail.periodStart)} 至 ${salaryDay(detail.periodEnd)}` },
        { label: "币种", value: detail.currency },
        { label: "基本工资", value: formatSalaryDecimal(detail.basicSalaryAmount) },
        { label: "其中生产工资（自动）", value: formatSalaryDecimal(detail.productionSourceAmount) },
        { label: "绩效", value: formatSalaryDecimal(detail.performanceAmount) },
        { label: "房补", value: formatSalaryDecimal(detail.housingAllowance) },
        { label: "迟到扣款", value: formatSalaryDecimal(detail.lateDeduction) },
        { label: "旷工扣款", value: formatSalaryDecimal(detail.absenceDeduction) },
        { label: "早退扣款", value: formatSalaryDecimal(detail.earlyLeaveDeduction) },
        { label: "其他增减", value: formatSalaryDecimal(detail.otherAdjustmentAmount) },
        { label: "加班工资（历史）", value: formatSalaryDecimal(detail.overtimeAmount) },
        { label: "考勤扣款（历史）", value: formatSalaryDecimal(detail.attendanceDeduction) },
        { label: "补贴金额（历史）", value: formatSalaryDecimal(detail.allowanceAmount) },
        { label: "社保", value: formatSalaryDecimal(detail.socialInsurance) },
        { label: "个税", value: formatSalaryDecimal(detail.individualTax) },
        { label: "其他调整", value: formatSalaryDecimal(detail.otherAdjustment) },
        { label: "应发", value: money(detail.payableAmount, detail.currency) },
        { label: "已付", value: money(detail.paidAmount, detail.currency) },
        { label: "未付", value: money(detail.outstandingAmount, detail.currency) },
        { label: "发放银行", value: salaryBankLabel(resolvePostedSalaryBank(detail, banks)) },
        { label: "备注", value: detail.remark, wide: true },
        ...auditDetailFields(detail),
      ]
    : [];

  const snapshot = detail?.sourceSnapshot ?? [];
  const snapshotReports = snapshot.reduce((sum, line) => sum + (line.report_count ?? 1), 0);

  return (
    <RecordDetailDialog
      open={Boolean(detail)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`工资台账 ${detail?.ledgerNo ?? ""}`}
      fields={detailFields}
      sections={
        detail
          ? [
              {
                title: `生产日报来源（${snapshot.length} 行 / ${snapshotReports} 条日报）`,
                content: snapshot.length ? (
                  <DataTable
                    pageSize={10}
                    columns={
                      [
                        { accessorKey: "report_date", header: "日期" },
                        { accessorKey: "order_no", header: "订单号" },
                        { accessorKey: "operation_name", header: "工序" },
                        { accessorKey: "wage_mode", header: "计薪方式" },
                        {
                          id: "report_count",
                          header: "日报条数",
                          accessorFn: (row) => String(row.report_count ?? 1),
                          cell: ({ row }) => String(row.original.report_count ?? 1),
                        },
                        { accessorKey: "quantity", header: "件数" },
                        { accessorKey: "duration_hours", header: "时长（小时）" },
                        { accessorKey: "amount", header: "金额" },
                      ] as ColumnDef<SalarySnapshotLine>[]
                    }
                    data={snapshot}
                  />
                ) : (
                  <p className="panel-note">没有自动生产来源</p>
                ),
              },
              {
                title: `工资调整（${detail.adjustments?.length ?? 0} 条）`,
                content: detail.adjustments?.length ? (
                  <DataTable
                    pageSize={10}
                    columns={
                      [
                        { accessorKey: "adjustmentNo", header: "调整单号" },
                        { accessorKey: "adjustmentType", header: "类型" },
                        {
                          id: "effect",
                          header: "方向",
                          accessorFn: (row) => (row.effect === "increase" ? "增加" : "减少"),
                          cell: ({ row }) => (row.original.effect === "increase" ? "增加" : "减少"),
                        },
                        { accessorKey: "amount", header: "金额" },
                        { accessorKey: "reason", header: "原因" },
                        { accessorKey: "status", header: "状态" },
                      ] as ColumnDef<SalaryAdjustmentRow>[]
                    }
                    data={detail.adjustments}
                  />
                ) : (
                  <p className="panel-note">暂无调整记录</p>
                ),
              },
              {
                title: `工资付款核销（${detail.allocations?.length ?? 0} 条）`,
                content: detail.allocations?.length ? (
                  <DataTable
                    pageSize={10}
                    columns={
                      [
                        {
                          id: "payment",
                          header: "付款单号",
                          accessorFn: (row) => row.payment?.paymentNo ?? "-",
                          cell: ({ row }) => row.original.payment?.paymentNo ?? "-",
                        },
                        {
                          id: "date",
                          header: "付款日期",
                          accessorFn: (row) => salaryDay(row.payment?.paymentDate),
                          cell: ({ row }) => salaryDay(row.original.payment?.paymentDate),
                        },
                        {
                          id: "status",
                          header: "状态",
                          accessorFn: (row) => row.payment?.status ?? "-",
                          cell: ({ row }) => row.original.payment?.status ?? "-",
                        },
                        {
                          id: "bank",
                          header: "发放银行",
                          accessorFn: (row) => salaryBankLabel(resolveSalaryAllocationBank(row, banks)),
                          cell: ({ row }) => salaryBankLabel(resolveSalaryAllocationBank(row.original, banks)),
                        },
                        { accessorKey: "amount", header: "核销金额" },
                      ] as ColumnDef<SalaryAllocationRow>[]
                    }
                    data={detail.allocations}
                  />
                ) : (
                  <p className="panel-note">暂无工资付款核销</p>
                ),
              },
            ]
          : []
      }
      actions={detail ? renderActions(detail) : null}
    />
  );
}
