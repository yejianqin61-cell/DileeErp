"use client";

import type { ReactNode } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "../data/data-table";
import { auditDetailFields } from "../data/audit-columns";
import { OrderNoWithOrphan } from "../data/orphan-badge";
import { Button } from "../ui/button";
import { financeStatus } from "./finance-status";
import { money, type DetailField } from "./record-detail-dialog";
import {
  day,
  type ReceivableDetailKind,
  type ReceivableSource,
  type Reconciliation,
  type ReconciliationEntry,
  type SourceAllocation,
  type SubjectLink,
} from "../../lib/finance-receivable";

export function receivableDetailTitle(
  kind: ReceivableDetailKind | undefined,
  detailData: unknown,
): string {
  return kind === "source"
    ? `应收来源 ${(detailData as ReceivableSource | null)?.sourceNo ?? ""}`
    : `应收对账 ${(detailData as Reconciliation | null)?.reconciliationNo ?? ""}`;
}

export function buildReceivableDetailFields(
  kind: ReceivableDetailKind | undefined,
  detailData: unknown,
  subjectLabel: (subject: SubjectLink | null | undefined, id?: string | null) => string,
): DetailField[] {
  if (kind === "source" && detailData) {
    const item = detailData as ReceivableSource;
    return [
      { label: "应收来源编号", value: item.sourceNo },
      { label: "状态", value: financeStatus(item.status, "receivable") },
      { label: "订单号", value: item.orderNo },
      { label: "客户", value: item.customer?.name ?? item.customer_name ?? item.customerId },
      { label: "出库单号", value: item.outbound?.outboundNo ?? item.outbound_no },
      { label: "出库状态", value: financeStatus(item.outbound?.status) },
      { label: "产品", value: item.outbound?.productNameSnapshot ?? item.product_name },
      {
        label: "规格",
        value: item.outbound?.productSpecificationSnapshot ?? item.product_specification,
      },
      { label: "数量", value: `${item.quantity}${item.unit ? ` ${item.unit}` : ""}` },
      { label: "单价", value: item.unitPrice },
      { label: "税率", value: item.taxRate },
      { label: "应收金额", value: money(item.amount, item.currency) },
      { label: "已收金额", value: money(item.allocated_amount, item.currency) },
      { label: "未收金额", value: money(item.outstanding_amount, item.currency) },
      { label: "金额原因", value: item.amountReason, wide: true },
      { label: "到期日期", value: day(item.dueDate) },
      { label: "签收时间快照", value: day(item.signedAtSnapshot) },
      { label: "发票号", value: item.invoiceNo },
      { label: "开票日期", value: day(item.invoiceDate) },
      { label: "备注", value: item.remark, wide: true },
      ...auditDetailFields(item),
    ];
  }
  if (kind === "reconciliation" && detailData) {
    const item = detailData as Reconciliation;
    return [
      { label: "对账单号", value: item.reconciliationNo },
      { label: "状态", value: financeStatus(item.status, "reconciliation") },
      { label: "客户", value: item.customer?.name ?? item.customerId },
      {
        label: "订单号",
        value: <OrderNoWithOrphan orderNo={item.orderNo ?? "全部订单"} orphaned={item.orphaned} />,
      },
      ...(item.orphaned
        ? [
            {
              label: "孤立说明",
              value:
                "所属销售单已被删除：对账单原样保留为孤立单据，收款、核销与差异处理都不受影响。",
              wide: true,
            },
          ]
        : []),
      { label: "产品", value: item.flow?.product_names?.join("、"), wide: true },
      { label: "规格型号", value: item.flow?.product_specifications?.join("、"), wide: true },
      { label: "期间", value: `${day(item.periodStart)} 至 ${day(item.periodEnd)}` },
      { label: "应收快照", value: money(item.receivableAmountSnapshot, item.currency) },
      { label: "已收快照", value: money(item.paymentAmountSnapshot, item.currency) },
      { label: "调整净额快照", value: money(item.adjustmentAmountSnapshot, item.currency) },
      { label: "系统余额", value: money(item.systemBalance, item.currency) },
      { label: "外部余额", value: money(item.externalBalance, item.currency) },
      { label: "差异", value: money(item.difference, item.currency) },
      {
        label: "回款银行",
        value: item.bank ? `${item.bank.bankName} / ${item.bank.accountNumber}` : "-",
      },
      { label: "会计科目", value: subjectLabel(item.subject, item.subjectId) },
      {
        label: "纳入条目数",
        value: item.details
          ? `${item.details.entry_count} 条（待确认 ${item.details.draft_count} 条 / ${item.details.draft_amount}）`
          : "-",
      },
      { label: "差异处理说明", value: item.resolutionRemark, wide: true },
      { label: "备注", value: item.remark, wide: true },
      ...auditDetailFields(item),
    ];
  }
  return [];
}

export function buildReceivableDetailSections(
  kind: ReceivableDetailKind | undefined,
  detailData: unknown,
): Array<{ title: string; content: ReactNode }> {
  if (kind === "source" && detailData) {
    const item = detailData as ReceivableSource;
    const allocations = item.allocations ?? [];
    return [
      {
        title: `收款核销记录（${allocations.length} 条）`,
        content: allocations.length ? (
          <DataTable
            pageSize={10}
            columns={
              [
                { accessorKey: "id", header: "核销 ID", meta: { width: "16%" } },
                {
                  id: "payment",
                  header: "收款单号",
                  meta: { width: "22%" },
                  accessorFn: (row) => row.payment?.paymentNo ?? "-",
                  cell: ({ row }) => row.original.payment?.paymentNo ?? "-",
                },
                {
                  id: "date",
                  header: "收款日期",
                  meta: { width: "18%" },
                  accessorFn: (row) => day(row.payment?.paymentDate),
                  cell: ({ row }) => day(row.original.payment?.paymentDate),
                },
                {
                  id: "status",
                  header: "收款状态",
                  meta: { width: "18%" },
                  accessorFn: (row) => row.payment?.status ?? "-",
                  cell: ({ row }) => financeStatus(row.original.payment?.status, "receivable"),
                },
                {
                  id: "amount",
                  header: "核销金额",
                  meta: { width: "26%" },
                  accessorFn: (row) => money(row.amount, row.payment?.currency ?? item.currency),
                  cell: ({ row }) =>
                    money(row.original.amount, row.original.payment?.currency ?? item.currency),
                },
              ] as ColumnDef<SourceAllocation>[]
            }
            data={allocations}
          />
        ) : (
          <p className="panel-note">暂无收款核销</p>
        ),
      },
    ];
  }
  if (kind === "reconciliation" && detailData) {
    const item = detailData as Reconciliation;
    const entries = item.details?.entries ?? [];
    return [
      {
        title: `纳入对账的应收条目（${entries.length} 条）`,
        content: entries.length ? (
          <DataTable
            pageSize={10}
            columns={
              [
                { accessorKey: "sourceNo", header: "应收来源", meta: { width: "15%" } },
                { accessorKey: "orderNo", header: "订单号", meta: { width: "14%" } },
                {
                  id: "customer",
                  header: "客户",
                  meta: { width: "14%" },
                  accessorFn: (row) => row.customer_name ?? "-",
                  cell: ({ row }) => row.original.customer_name ?? "-",
                },
                {
                  id: "product",
                  header: "产品",
                  meta: { width: "15%" },
                  accessorFn: (row) => row.product_name ?? "-",
                  cell: ({ row }) => row.original.product_name ?? "-",
                },
                {
                  id: "specification",
                  header: "规格型号",
                  meta: { width: "14%" },
                  accessorFn: (row) => row.product_specification ?? "-",
                  cell: ({ row }) => row.original.product_specification ?? "-",
                },
                {
                  id: "amount",
                  header: "金额",
                  meta: { width: "10%" },
                  accessorFn: (row) => money(row.amount, row.currency),
                  cell: ({ row }) => money(row.original.amount, row.original.currency),
                },
                {
                  id: "outstanding",
                  header: "未收",
                  meta: { width: "9%" },
                  accessorFn: (row) => money(row.outstanding_amount, row.currency),
                  cell: ({ row }) =>
                    money(row.original.outstanding_amount, row.original.currency),
                },
                {
                  id: "status",
                  header: "状态",
                  meta: { width: "9%" },
                  accessorFn: (row) => row.status,
                  cell: ({ row }) => financeStatus(row.original.status, "receivable"),
                },
              ] as ColumnDef<ReconciliationEntry>[]
            }
            data={entries}
          />
        ) : (
          <p className="panel-note">该期间没有纳入对账的应收条目</p>
        ),
      },
    ];
  }
  return [];
}

export function renderReceivableDetailActions(
  kind: ReceivableDetailKind | undefined,
  detailData: unknown,
  handlers: {
    onConfirmSource: (item: ReceivableSource) => void;
    onEditSource: (item: ReceivableSource) => void;
    onCancelSource: (item: ReceivableSource) => void;
    onReopenSource: (item: ReceivableSource) => void;
    onResolveReconciliation: (item: Reconciliation) => void;
    onConfirmReconciliation: (item: Reconciliation) => void;
  },
): ReactNode {
  if (!detailData) return null;
  if (kind === "source") {
    const item = detailData as ReceivableSource;
    return (
      <>
        {item.status === "draft" && (
          <>
            <Button onClick={() => handlers.onConfirmSource(item)}>确认应收</Button>
            <Button variant="secondary" onClick={() => handlers.onEditSource(item)}>
              编辑草稿
            </Button>
            <Button variant="destructive" onClick={() => handlers.onCancelSource(item)}>
              取消应收
            </Button>
          </>
        )}
        {item.status === "confirmed" && (
          <Button variant="secondary" onClick={() => handlers.onReopenSource(item)}>
            回退草稿
          </Button>
        )}
      </>
    );
  }
  if (kind === "reconciliation") {
    const item = detailData as Reconciliation;
    return (
      <>
        {item.status === "difference" && (
          <Button onClick={() => handlers.onResolveReconciliation(item)}>处理差异</Button>
        )}
        {item.details?.can_confirm_receivables ? (
          <Button onClick={() => handlers.onConfirmReconciliation(item)}>
            一键确认应收（{item.details.draft_count} 条）
          </Button>
        ) : null}
      </>
    );
  }
  return null;
}
