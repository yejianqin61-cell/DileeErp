"use client";

import type { ReactNode } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "../data/data-table";
import { auditDetailFields } from "../data/audit-columns";
import { Button } from "../ui/button";
import { financeStatus } from "./finance-status";
import { money, type DetailField } from "./record-detail-dialog";
import {
  awaitingReceipt,
  day,
  invoiceTypeLabel,
  materialText,
  PAYABLE_COLUMN_WIDTH,
  SOURCE_TYPE_LABELS,
  taxRateText,
  type OutsourcePayableSource,
  type PayableDetailKind,
  type PayableEntry,
  type PayableSource,
  type SubjectLink,
  type SupplierReconciliation,
} from "../../lib/finance-payable";

function sourceFields(
  item: PayableSource | OutsourcePayableSource,
  kind: "inbound" | "outsource",
): DetailField[] {
  const common: DetailField[] = [
    { label: "来源类型", value: kind === "inbound" ? "原料入库" : "外加工签收" },
    { label: "来源状态", value: financeStatus(item.status, "source") },
    { label: "订单号", value: item.orderNo },
    {
      label: "采购单号",
      value:
        item.purchaseOrder?.purchaseOrderNo ??
        ("purchase_order_no" in item ? item.purchase_order_no : null),
    },
    { label: "供应商", value: item.supplier?.name ?? item.supplier?.supplierCode },
    { label: "原料", value: materialText(item) },
    { label: "数量", value: `${item.quantity}${item.unit_name ? ` ${item.unit_name}` : ""}` },
    {
      label: "单价",
      value: ("settlementUnitPrice" in item ? item.settlementUnitPrice : null) ?? item.unitPrice,
    },
    { label: "税率", value: item.taxRate },
    { label: "应付金额", value: money(item.amount, item.currency) },
    {
      label: "已生成的应付单",
      value: (item as PayableSource).payable_entry
        ? `${(item as PayableSource).payable_entry?.payableNo}（${financeStatus((item as PayableSource).payable_entry?.status, "payable")}）`
        : "尚未接收",
    },
  ];
  if (kind === "inbound") {
    const inbound = item as PayableSource;
    return [
      ...common,
      { label: "入库单号", value: inbound.rawMaterialInbound?.inboundNo },
      { label: "入库单状态", value: financeStatus(inbound.rawMaterialInbound?.status) },
      { label: "采购批次", value: inbound.batch_sequence ? `第 ${inbound.batch_sequence} 批` : "-" },
      { label: "质检结论", value: inbound.qcResult },
      { label: "实际入库数量", value: inbound.actualInboundQuantity },
      { label: "合格数量", value: inbound.acceptedQuantity },
      { label: "让步接收数量", value: inbound.conditionalQuantity },
      { label: "不合格数量", value: inbound.rejectedQuantity },
      { label: "结算单价", value: inbound.settlementUnitPrice },
      { label: "结算总价", value: inbound.settlementTotalAmount },
      { label: "结算金额原因", value: inbound.settlementAmountReason, wide: true },
      ...auditDetailFields(item),
    ];
  }
  const outsource = item as OutsourcePayableSource;
  return [
    ...common,
    { label: "外加工批次", value: outsource.logisticsBatch?.batchNo },
    { label: "签收单号", value: outsource.outsourceReceipt?.id },
    { label: "签收时间", value: day(outsource.outsourceReceipt?.receivedAt) },
    ...auditDetailFields(item),
  ];
}

export function payableDetailTitle(
  kind: PayableDetailKind | undefined,
  detailData: unknown,
): string {
  if (kind === "source") return "应付来源详情";
  if (kind === "entry") {
    return `应付条目 ${(detailData as PayableEntry | null)?.payableNo ?? ""}`;
  }
  return `应付对账 ${(detailData as SupplierReconciliation | null)?.reconciliationNo ?? ""}`;
}

export function buildPayableDetailFields(
  kind: PayableDetailKind | undefined,
  detailData: unknown,
  subjectLabel: (subject: SubjectLink | null | undefined, id?: string | null) => string,
): DetailField[] {
  if (kind === "source" && detailData) {
    return sourceFields(
      detailData as PayableSource | OutsourcePayableSource,
      (detailData as PayableSource).rawMaterialInbound ? "inbound" : "outsource",
    );
  }
  if (kind === "entry" && detailData) {
    const item = detailData as PayableEntry;
    return [
      { label: "应付单号", value: item.payableNo },
      { label: "状态", value: financeStatus(item.status, "payable") },
      { label: "来源类型", value: SOURCE_TYPE_LABELS[item.sourceType] ?? item.sourceType },
      { label: "来源批次", value: item.source_no ?? item.sourceNoSnapshot },
      { label: "订单号", value: item.orderNo },
      { label: "供应商", value: item.supplier?.name ?? item.supplier_name ?? item.supplierId },
      { label: "采购单号", value: item.purchase_order_no },
      { label: "原料", value: materialText(item) },
      { label: "数量", value: `${item.quantity}${item.unit_name ? ` ${item.unit_name}` : ""}` },
      { label: "单价", value: item.unitPrice },
      { label: "发票类型", value: invoiceTypeLabel(item.invoice_type) },
      { label: "税率", value: item.invoice_type === "special" ? taxRateText(item.tax_rate) : "—" },
      { label: "不含税金额", value: item.amount_net ? money(item.amount_net, item.currency) : "—" },
      { label: "税额", value: item.tax_amount ? money(item.tax_amount, item.currency) : "—" },
      { label: "应付金额", value: money(item.amount, item.currency) },
      { label: "已付金额", value: money(item.paid_amount, item.currency) },
      { label: "未付金额", value: money(item.outstanding_amount, item.currency) },
      { label: "确认日期", value: day(item.confirmationDate) },
      { label: "会计科目", value: item.subject_name ?? subjectLabel(item.subject, item.subjectId) },
      { label: "备注", value: item.remark, wide: true },
      ...auditDetailFields(item),
    ];
  }
  if (kind === "reconciliation" && detailData) {
    const item = detailData as SupplierReconciliation;
    return [
      { label: "对账单号", value: item.reconciliationNo },
      { label: "状态", value: financeStatus(item.status, "reconciliation") },
      { label: "供应商", value: item.supplier?.name ?? item.supplierId },
      { label: "订单号", value: item.orderNo ?? "全部订单" },
      {
        label: "采购单号",
        value: item.purchaseOrder?.purchaseOrderNo ?? (item.flow?.purchase_order_nos?.join("、") || null),
      },
      { label: "采购物料", value: item.flow?.material_names?.join("、"), wide: true },
      { label: "规格型号", value: item.flow?.material_specifications?.join("、"), wide: true },
      { label: "期间", value: `${day(item.periodStart)} 至 ${day(item.periodEnd)}` },
      { label: "应付快照", value: money(item.payableAmountSnapshot, item.currency) },
      { label: "已付快照", value: money(item.paymentAmountSnapshot, item.currency) },
      { label: "系统余额", value: money(item.systemBalance, item.currency) },
      { label: "外部余额", value: money(item.externalBalance, item.currency) },
      { label: "差异", value: money(item.difference, item.currency) },
      {
        label: "支付银行",
        value: item.bank ? `${item.bank.bankName} / ${item.bank.accountNumber}（${item.bank.accountName}）` : "-",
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

export function buildPayableDetailSections(
  kind: PayableDetailKind | undefined,
  detailData: unknown,
): Array<{ title: string; content: ReactNode }> {
  if (kind === "entry" && detailData) {
    const item = detailData as PayableEntry;
    const allocations = item.allocations ?? [];
    return [
      {
        title: `付款核销记录（${allocations.length} 条）`,
        content: allocations.length ? (
          <DataTable
            pageSize={10}
            columns={
              [
                {
                  id: "payment",
                  header: "付款单号",
                  meta: { width: PAYABLE_COLUMN_WIDTH.allocationPaymentNo },
                  accessorFn: (row) => row.payment?.paymentNo ?? "-",
                  cell: ({ row }) => row.original.payment?.paymentNo ?? "-",
                },
                {
                  id: "date",
                  header: "付款日期",
                  meta: { width: PAYABLE_COLUMN_WIDTH.allocationDate },
                  accessorFn: (row) => day(row.payment?.paymentDate),
                  cell: ({ row }) => day(row.original.payment?.paymentDate),
                },
                {
                  id: "status",
                  header: "付款状态",
                  meta: { width: PAYABLE_COLUMN_WIDTH.allocationStatus },
                  accessorFn: (row) => financeStatus(row.payment?.status, "payable"),
                  cell: ({ row }) => financeStatus(row.original.payment?.status, "payable"),
                },
                {
                  id: "amount",
                  header: "核销金额",
                  meta: { width: PAYABLE_COLUMN_WIDTH.allocationAmount },
                  accessorFn: (row) => money(row.amount, row.payment?.currency ?? item.currency),
                  cell: ({ row }) =>
                    money(row.original.amount, row.original.payment?.currency ?? item.currency),
                },
              ] as ColumnDef<NonNullable<PayableEntry["allocations"]>[number]>[]
            }
            data={allocations}
          />
        ) : (
          <p className="panel-note">暂无付款核销</p>
        ),
      },
    ];
  }
  if (kind === "reconciliation" && detailData) {
    const item = detailData as SupplierReconciliation;
    const ents = item.details?.payable_entries ?? [];
    const pending = item.details?.pending_sources ?? [];
    return [
      {
        title: `纳入对账的应付条目（${ents.length} 条）`,
        content: ents.length ? (
          <DataTable
            pageSize={10}
            columns={
              [
                {
                  accessorKey: "payableNo",
                  header: "应付单号",
                  meta: { width: PAYABLE_COLUMN_WIDTH.detailPayableNo },
                },
                {
                  id: "material",
                  header: "采购物料",
                  meta: { width: PAYABLE_COLUMN_WIDTH.detailMaterial },
                  accessorFn: (row) => row.material_name ?? "-",
                  cell: ({ row }) => row.original.material_name ?? "-",
                },
                {
                  id: "specification",
                  header: "规格型号",
                  meta: { width: PAYABLE_COLUMN_WIDTH.detailSpecification },
                  accessorFn: (row) => row.material_specification || "-",
                  cell: ({ row }) => row.original.material_specification || "-",
                },
                {
                  id: "purchaseOrder",
                  header: "采购单号",
                  meta: { width: PAYABLE_COLUMN_WIDTH.detailPurchaseOrder },
                  accessorFn: (row) => row.purchase_order_no ?? "-",
                  cell: ({ row }) => row.original.purchase_order_no ?? "-",
                },
                {
                  accessorKey: "sourceNoSnapshot",
                  header: "来源批次",
                  meta: { width: PAYABLE_COLUMN_WIDTH.detailSourceNo },
                },
                {
                  accessorKey: "orderNo",
                  header: "订单号",
                  meta: { width: PAYABLE_COLUMN_WIDTH.detailOrderNo },
                },
                {
                  id: "amount",
                  header: "金额",
                  meta: { width: PAYABLE_COLUMN_WIDTH.detailAmount },
                  accessorFn: (row) => money(row.amount, row.currency),
                  cell: ({ row }) => money(row.original.amount, row.original.currency),
                },
                {
                  id: "status",
                  header: "状态",
                  meta: { width: PAYABLE_COLUMN_WIDTH.detailStatus },
                  accessorFn: (row) => financeStatus(row.status, "payable"),
                  cell: ({ row }) => financeStatus(row.original.status, "payable"),
                },
              ] as ColumnDef<NonNullable<SupplierReconciliation["details"]>["payable_entries"][number]>[]
            }
            data={ents}
          />
        ) : (
          <p className="panel-note">该期间没有纳入对账的应付条目</p>
        ),
      },
      {
        title: `仍待接收的来源（${pending.length} 条）`,
        content: pending.length ? (
          <DataTable
            pageSize={10}
            columns={
              [
                {
                  accessorKey: "source_no",
                  header: "来源批次",
                  meta: { width: PAYABLE_COLUMN_WIDTH.detailPendingSourceNo },
                },
                {
                  accessorKey: "orderNo",
                  header: "订单号",
                  meta: { width: PAYABLE_COLUMN_WIDTH.detailPendingOrderNo },
                },
                {
                  accessorKey: "quantity",
                  header: "数量",
                  meta: { width: PAYABLE_COLUMN_WIDTH.detailPendingQuantity },
                },
                {
                  id: "amount",
                  header: "金额",
                  meta: { width: PAYABLE_COLUMN_WIDTH.detailPendingAmount },
                  accessorFn: (row) => money(row.amount, row.currency),
                  cell: ({ row }) => money(row.original.amount, row.original.currency),
                },
              ] as ColumnDef<NonNullable<SupplierReconciliation["details"]>["pending_sources"][number]>[]
            }
            data={pending}
          />
        ) : (
          <p className="panel-note">该期间没有待接收来源</p>
        ),
      },
    ];
  }
  return [];
}

export function renderPayableDetailActions(
  kind: PayableDetailKind | undefined,
  detailData: unknown,
  handlers: {
    onReceiveSource: (
      sourceKind: "raw_material_inbound" | "outsource_receipt",
      source: { id: string; amount: string; currency: string },
    ) => void;
    onConfirmEntry: (entry: PayableEntry) => void;
    onEditEntry: (entry: PayableEntry) => void;
    onDeleteOtherPayable: (entry: PayableEntry) => void;
    onReopenEntry: (entry: PayableEntry) => void;
    onReverseEntry: (entry: PayableEntry) => void;
    onResolveReconciliation: (item: SupplierReconciliation) => void;
    onConfirmReconciliationPayables: (item: SupplierReconciliation) => void;
    onDeleteReconciliation: (item: SupplierReconciliation) => void;
  },
): ReactNode {
  if (!detailData) return null;
  if (kind === "source") {
    const item = detailData as PayableSource | OutsourcePayableSource;
    if (!awaitingReceipt(item)) return null;
    const sourceKind = (detailData as PayableSource).rawMaterialInbound
      ? "raw_material_inbound"
      : "outsource_receipt";
    return <Button onClick={() => handlers.onReceiveSource(sourceKind, item)}>接收应付</Button>;
  }
  if (kind === "entry") {
    const item = detailData as PayableEntry;
    return (
      <>
        {item.status === "draft" && (
          <>
            <Button onClick={() => handlers.onConfirmEntry(item)}>确认应付</Button>
            <Button variant="secondary" onClick={() => handlers.onEditEntry(item)}>
              编辑草稿
            </Button>
          </>
        )}
        {["draft", "confirmed"].includes(item.status) && item.sourceType === "other" && (
          <Button variant="destructive" onClick={() => handlers.onDeleteOtherPayable(item)}>
            删除（录错了）
          </Button>
        )}
        {item.status === "confirmed" && (
          <Button variant="secondary" onClick={() => handlers.onReopenEntry(item)}>
            回退草稿
          </Button>
        )}
        {["confirmed", "partially_paid", "paid"].includes(item.status) && (
          <Button variant="destructive" onClick={() => handlers.onReverseEntry(item)}>
            冲销应付
          </Button>
        )}
      </>
    );
  }
  if (kind === "reconciliation") {
    const item = detailData as SupplierReconciliation;
    return (
      <>
        {item.status === "difference" && (
          <Button onClick={() => handlers.onResolveReconciliation(item)}>处理差异</Button>
        )}
        {item.details?.can_confirm_payables ? (
          <Button onClick={() => handlers.onConfirmReconciliationPayables(item)}>
            确认应付（{item.details.draft_count} 条）
          </Button>
        ) : null}
        <Button variant="destructive" onClick={() => handlers.onDeleteReconciliation(item)}>
          删除对账单
        </Button>
      </>
    );
  }
  return null;
}
