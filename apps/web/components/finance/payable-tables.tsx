"use client";

import Link from "next/link";
import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "../data/data-table";
import { auditColumns } from "../data/audit-columns";
import { EmptyState } from "../feedback/states";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { financeStatus } from "./finance-status";
import { money } from "./record-detail-dialog";
import {
  day,
  materialText,
  monthOf,
  PAYABLE_COLUMN_WIDTH,
  type OutsourcePayableSource,
  type PayableDetailKind,
  type PayableEntry,
  type PayableSource,
  type SubjectLink,
  type SupplierReconciliation,
} from "../../lib/finance-payable";

export { PayableLedgerPanel } from "./payable-ledger-panel";

export function PayableFlowOverview({
  pendingSourceCount,
  draftCount,
  draftTotal,
  readyToConfirm,
  confirmedCount,
  filter,
  onFilterChange,
}: {
  pendingSourceCount: number;
  draftCount: number;
  draftTotal: number;
  readyToConfirm: number;
  confirmedCount: number;
  filter: string;
  onFilterChange: (value: string) => void;
}) {
  return (
    <>
      <section className="panel panel-body" data-testid="payable-flow">
        <div className="panel-heading">
          <h2>应付流转</h2>
        </div>
        <ol className="flow-steps">
          <li data-testid="payable-flow-receive">
            <strong>① 待接收来源 {pendingSourceCount} 条</strong>
            <Link href="/finance/payable?tab=raw-inbound-entries">去接收 →</Link>
          </li>
          <li
            data-testid="payable-flow-reconcile"
            className={draftCount ? "flow-step-active" : undefined}
          >
            <strong>
              ② 待确认应付草稿 {draftCount} 条（{draftTotal.toFixed(2)}）
            </strong>
            <Link href="/finance/payable?tab=reconciliations">去对账 →</Link>
          </li>
          <li
            data-testid="payable-flow-confirm"
            className={readyToConfirm ? "flow-step-active" : undefined}
          >
            <strong>③ 已对平待确认 {readyToConfirm} 条</strong>
            <Link href="/finance/payable?tab=reconciliations">去确认 →</Link>
          </li>
          <li data-testid="payable-flow-pay">
            <strong>④ 已确认 {confirmedCount} 条</strong>
            <Link href="/finance/payable?tab=reconciliations">去确认 →</Link>
          </li>
        </ol>
      </section>

      <section className="panel panel-body">
        <div className="filter-bar">
          <label>
            搜索
            <Input
              data-testid="payable-search"
              value={filter}
              onChange={(event) => onFilterChange(event.target.value)}
              placeholder="单号 / 订单号 / 采购单号 / 供应商 / 原料"
            />
          </label>
        </div>
      </section>
    </>
  );
}

export function PayableInboundPanel({
  pendingCount,
  receivedCount,
  rows,
  onReceive,
  onInspect,
}: {
  pendingCount: number;
  receivedCount: number;
  rows: PayableSource[];
  onReceive: (source: PayableSource) => void;
  onInspect: (row: PayableSource) => void;
}) {
  const inboundColumns: ColumnDef<PayableSource>[] = [
    {
      id: "source",
      header: "入库单号",
      meta: { width: PAYABLE_COLUMN_WIDTH.inboundNo },
      accessorFn: (row) => row.rawMaterialInbound?.inboundNo ?? row.id.slice(0, 8),
      cell: ({ row }) => row.original.rawMaterialInbound?.inboundNo ?? row.original.id.slice(0, 8),
    },
    { accessorKey: "orderNo", header: "订单号", meta: { width: PAYABLE_COLUMN_WIDTH.inboundOrderNo } },
    {
      id: "purchaseOrder",
      header: "采购单号",
      meta: { width: PAYABLE_COLUMN_WIDTH.inboundPurchaseOrder },
      accessorFn: (row) => row.purchase_order_no ?? row.purchaseOrder?.purchaseOrderNo ?? "-",
      cell: ({ row }) =>
        row.original.purchase_order_no ?? row.original.purchaseOrder?.purchaseOrderNo ?? "-",
    },
    {
      id: "batch",
      header: "批次",
      meta: { width: PAYABLE_COLUMN_WIDTH.inboundBatch },
      accessorFn: (row) => (row.batch_sequence ? `第 ${row.batch_sequence} 批` : "-"),
      cell: ({ row }) =>
        row.original.batch_sequence ? `第 ${row.original.batch_sequence} 批` : "-",
    },
    {
      id: "supplier",
      header: "供应商",
      meta: { width: PAYABLE_COLUMN_WIDTH.inboundSupplier },
      accessorFn: (row) => row.supplier?.name ?? "-",
      cell: ({ row }) => row.original.supplier?.name ?? "-",
    },
    {
      id: "material",
      header: "原料",
      meta: { width: PAYABLE_COLUMN_WIDTH.inboundMaterial },
      accessorFn: (row) => materialText(row),
      cell: ({ row }) => materialText(row.original),
    },
    {
      id: "quantity",
      header: "入库数量",
      meta: { width: PAYABLE_COLUMN_WIDTH.inboundQuantity },
      accessorFn: (row) => `${row.quantity}${row.unit_name ? ` ${row.unit_name}` : ""}`,
      cell: ({ row }) =>
        `${row.original.quantity}${row.original.unit_name ? ` ${row.original.unit_name}` : ""}`,
    },
    {
      id: "unitPrice",
      header: "单价",
      meta: { width: PAYABLE_COLUMN_WIDTH.inboundUnitPrice },
      accessorFn: (row) => row.settlementUnitPrice ?? row.unitPrice,
      cell: ({ row }) => row.original.settlementUnitPrice ?? row.original.unitPrice,
    },
    {
      id: "amount",
      header: "应付金额",
      meta: { width: PAYABLE_COLUMN_WIDTH.inboundAmount },
      accessorFn: (row) => money(row.amount, row.currency),
      cell: ({ row }) => money(row.original.amount, row.original.currency),
    },
    {
      id: "status",
      header: "来源状态",
      meta: { width: PAYABLE_COLUMN_WIDTH.inboundStatus },
      accessorFn: (row) => financeStatus(row.status, "source"),
      cell: ({ row }) => financeStatus(row.original.status, "source"),
    },
    ...auditColumns<PayableSource>(),
    {
      id: "actions",
      header: "操作",
      meta: { width: PAYABLE_COLUMN_WIDTH.inboundActions },
      cell: ({ row }) => (
        <div className="action-row">
          <Button size="sm" variant="secondary" onClick={() => onReceive(row.original)}>
            接收应付
          </Button>
        </div>
      ),
    },
  ];

  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>原料入库条目</h2>
        <span className="panel-note">
          待接收 {pendingCount} 条 · 已接收 {receivedCount} 条
        </span>
      </div>
      <div className="panel-body">
        <DataTable
          columns={inboundColumns}
          data={rows}
          empty={<EmptyState title="暂无待接收的原料入库来源" />}
          onRowDoubleClick={onInspect}
          rowTitle="双击查看详情"
        />
      </div>
    </section>
  );
}

export function PayableOutsourcePanel({
  pendingCount,
  receivedCount,
  rows,
  onReceive,
  onInspect,
}: {
  pendingCount: number;
  receivedCount: number;
  rows: OutsourcePayableSource[];
  onReceive: (source: OutsourcePayableSource) => void;
  onInspect: (row: OutsourcePayableSource) => void;
}) {
  const outsourceColumns: ColumnDef<OutsourcePayableSource>[] = [
    {
      id: "batch",
      header: "外加工批次",
      meta: { width: PAYABLE_COLUMN_WIDTH.outsourceBatch },
      accessorFn: (row) => row.logisticsBatch?.batchNo ?? "-",
      cell: ({ row }) => row.original.logisticsBatch?.batchNo ?? "-",
    },
    {
      id: "receipt",
      header: "签收单",
      meta: { width: PAYABLE_COLUMN_WIDTH.outsourceReceipt },
      accessorFn: (row) => row.outsourceReceipt?.id?.slice(0, 8) ?? "-",
      cell: ({ row }) => row.original.outsourceReceipt?.id?.slice(0, 8) ?? "-",
    },
    { accessorKey: "orderNo", header: "订单号", meta: { width: PAYABLE_COLUMN_WIDTH.outsourceOrderNo } },
    {
      id: "purchaseOrder",
      header: "采购单号",
      meta: { width: PAYABLE_COLUMN_WIDTH.outsourcePurchaseOrder },
      accessorFn: (row) => row.purchaseOrder?.purchaseOrderNo ?? "-",
      cell: ({ row }) => row.original.purchaseOrder?.purchaseOrderNo ?? "-",
    },
    {
      id: "supplier",
      header: "供应商",
      meta: { width: PAYABLE_COLUMN_WIDTH.outsourceSupplier },
      accessorFn: (row) => row.supplier?.name ?? "-",
      cell: ({ row }) => row.original.supplier?.name ?? "-",
    },
    {
      id: "material",
      header: "原料",
      meta: { width: PAYABLE_COLUMN_WIDTH.outsourceMaterial },
      accessorFn: (row) => materialText(row),
      cell: ({ row }) => materialText(row.original),
    },
    {
      id: "quantity",
      header: "签收数量",
      meta: { width: PAYABLE_COLUMN_WIDTH.outsourceQuantity },
      accessorFn: (row) => `${row.quantity}${row.unit_name ? ` ${row.unit_name}` : ""}`,
      cell: ({ row }) =>
        `${row.original.quantity}${row.original.unit_name ? ` ${row.original.unit_name}` : ""}`,
    },
    {
      id: "unitPrice",
      header: "单价",
      meta: { width: PAYABLE_COLUMN_WIDTH.outsourceUnitPrice },
      accessorFn: (row) => row.unitPrice,
      cell: ({ row }) => row.original.unitPrice,
    },
    {
      id: "amount",
      header: "应付金额",
      meta: { width: PAYABLE_COLUMN_WIDTH.outsourceAmount },
      accessorFn: (row) => money(row.amount, row.currency),
      cell: ({ row }) => money(row.original.amount, row.original.currency),
    },
    {
      id: "status",
      header: "来源状态",
      meta: { width: PAYABLE_COLUMN_WIDTH.outsourceStatus },
      accessorFn: (row) => financeStatus(row.status, "source"),
      cell: ({ row }) => financeStatus(row.original.status, "source"),
    },
    ...auditColumns<OutsourcePayableSource>(),
    {
      id: "actions",
      header: "操作",
      meta: { width: PAYABLE_COLUMN_WIDTH.outsourceActions },
      cell: ({ row }) => (
        <div className="action-row">
          <Button size="sm" variant="secondary" onClick={() => onReceive(row.original)}>
            接收应付
          </Button>
        </div>
      ),
    },
  ];

  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>外加工签收</h2>
        <span className="panel-note">
          待接收 {pendingCount} 条 · 已接收 {receivedCount} 条
        </span>
      </div>
      <div className="panel-body">
        <DataTable
          columns={outsourceColumns}
          data={rows}
          empty={<EmptyState title="暂无待接收的外加工签收来源" />}
          onRowDoubleClick={onInspect}
          rowTitle="双击查看详情"
        />
      </div>
    </section>
  );
}

export function PayableReconciliationsPanel({
  filter,
  pendingEntries,
  pendingTotal,
  coveredDrafts,
  reconciliations,
  subjectLabel,
  onCreateReconciliation,
  onDeleteOtherPayable,
  onResolveReconciliation,
  onConfirmReconciliationPayables,
  onDeleteReconciliation,
  onInspectDetail,
}: {
  filter: string;
  pendingEntries: PayableEntry[];
  pendingTotal: number;
  coveredDrafts: PayableEntry[];
  reconciliations: SupplierReconciliation[];
  subjectLabel: (subject: SubjectLink | null | undefined, id?: string | null) => string;
  onCreateReconciliation: (preset: { supplierId: string; month: string }) => void;
  onDeleteOtherPayable: (entry: PayableEntry) => void;
  onResolveReconciliation: (item: SupplierReconciliation) => void;
  onConfirmReconciliationPayables: (item: SupplierReconciliation) => void;
  onDeleteReconciliation: (item: SupplierReconciliation) => void;
  onInspectDetail: (kind: PayableDetailKind, id: string) => void;
}) {
  const pendingEntryColumns: ColumnDef<PayableEntry>[] = [
    {
      id: "supplier",
      header: "供应商",
      meta: { width: PAYABLE_COLUMN_WIDTH.pendingSupplier },
      accessorFn: (row) => row.supplier_name ?? row.supplier?.name ?? row.supplierId,
      cell: ({ row }) =>
        row.original.supplier_name ?? row.original.supplier?.name ?? row.original.supplierId,
    },
    { accessorKey: "payableNo", header: "应付单号", meta: { width: PAYABLE_COLUMN_WIDTH.pendingPayableNo } },
    {
      id: "month",
      header: "待对账月份",
      meta: { width: PAYABLE_COLUMN_WIDTH.pendingMonth },
      accessorFn: (row) => monthOf(row.confirmationDate ?? row.createdAt),
      cell: ({ row }) => monthOf(row.original.confirmationDate ?? row.original.createdAt),
    },
    {
      id: "sourceNo",
      header: "来源批次",
      meta: { width: PAYABLE_COLUMN_WIDTH.pendingSourceNo },
      accessorFn: (row) => row.source_no ?? row.sourceNoSnapshot,
      cell: ({ row }) => row.original.source_no ?? row.original.sourceNoSnapshot,
    },
    {
      id: "orderNo",
      header: "订单号",
      meta: { width: PAYABLE_COLUMN_WIDTH.pendingOrderNo },
      accessorFn: (row) => row.orderNo ?? (row.sourceType === "other" ? "无" : "-"),
      cell: ({ row }) => row.original.orderNo ?? (row.original.sourceType === "other" ? "无" : "-"),
    },
    {
      id: "purchaseOrder",
      header: "采购单号",
      meta: { width: PAYABLE_COLUMN_WIDTH.pendingPurchaseOrder },
      accessorFn: (row) => row.purchase_order_no ?? "-",
      cell: ({ row }) => row.original.purchase_order_no ?? "-",
    },
    {
      id: "material",
      header: "采购物料",
      meta: { width: PAYABLE_COLUMN_WIDTH.pendingMaterial },
      accessorFn: (row) =>
        row.sourceType === "other" ? row.sourceNoSnapshot : (row.material_name ?? row.material_code ?? "-"),
      cell: ({ row }) =>
        row.original.sourceType === "other"
          ? row.original.sourceNoSnapshot
          : (row.original.material_name ?? row.original.material_code ?? "-"),
    },
    {
      id: "specification",
      header: "规格型号",
      meta: { width: PAYABLE_COLUMN_WIDTH.pendingSpecification },
      accessorFn: (row) => row.material_specification || "-",
      cell: ({ row }) => row.original.material_specification || "-",
    },
    {
      id: "amount",
      header: "应付金额",
      meta: { width: PAYABLE_COLUMN_WIDTH.pendingAmount },
      accessorFn: (row) => money(row.amount, row.currency),
      cell: ({ row }) => money(row.original.amount, row.original.currency),
    },
    {
      id: "confirmationDate",
      header: "确认日期",
      meta: { width: PAYABLE_COLUMN_WIDTH.pendingConfirmationDate },
      accessorFn: (row) => day(row.confirmationDate),
      cell: ({ row }) => day(row.original.confirmationDate),
    },
    ...auditColumns<PayableEntry>(),
    {
      id: "actions",
      header: "操作",
      meta: { width: PAYABLE_COLUMN_WIDTH.pendingActions },
      cell: ({ row }) => (
        <div className="action-row">
          <Button
            size="sm"
            variant="secondary"
            title="按这条的供应商 + 月份创建：一张对账单覆盖该供应商该月全部待确认应付"
            onClick={() =>
              onCreateReconciliation({
                supplierId: row.original.supplierId,
                month: monthOf(row.original.confirmationDate ?? row.original.createdAt),
              })
            }
          >
            创建对账
          </Button>
          {row.original.sourceType === "other" && (
            <Button
              size="sm"
              variant="destructive"
              data-testid={`payable-pending-delete-${row.original.id}`}
              onClick={() => onDeleteOtherPayable(row.original)}
            >
              删除
            </Button>
          )}
        </div>
      ),
    },
  ];

  const reconciliationColumns: ColumnDef<SupplierReconciliation>[] = [
    { accessorKey: "reconciliationNo", header: "对账单号", meta: { width: PAYABLE_COLUMN_WIDTH.reconNo } },
    {
      id: "supplier",
      header: "供应商",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconSupplier },
      accessorFn: (row) => row.supplier?.name ?? "-",
      cell: ({ row }) => row.original.supplier?.name ?? "-",
    },
    {
      id: "order",
      header: "订单号",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconOrderNo },
      accessorFn: (row) => row.orderNo ?? (row.flow?.order_nos.length ? row.flow.order_nos.join("、") : "全部订单"),
      cell: ({ row }) =>
        row.original.orderNo ??
        (row.original.flow?.order_nos.length ? row.original.flow.order_nos.join("、") : "全部订单"),
    },
    {
      id: "purchaseOrder",
      header: "采购单号",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconPurchaseOrder },
      accessorFn: (row) => row.flow?.purchase_order_nos.join("、") || row.purchaseOrder?.purchaseOrderNo || "-",
      cell: ({ row }) =>
        row.original.flow?.purchase_order_nos.join("、") ||
        row.original.purchaseOrder?.purchaseOrderNo ||
        "-",
    },
    {
      id: "material",
      header: "采购物料",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconMaterial },
      accessorFn: (row) => row.flow?.material_names.join("、") || "-",
      cell: ({ row }) => row.original.flow?.material_names.join("、") || "-",
    },
    {
      id: "specification",
      header: "规格型号",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconSpecification },
      accessorFn: (row) => row.flow?.material_specifications?.join("、") || "-",
      cell: ({ row }) => row.original.flow?.material_specifications?.join("、") || "-",
    },
    {
      id: "period",
      header: "期间",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconPeriod },
      accessorFn: (row) => `${day(row.periodStart)} 至 ${day(row.periodEnd)}`,
      cell: ({ row }) => `${day(row.original.periodStart)} 至 ${day(row.original.periodEnd)}`,
    },
    {
      id: "entries",
      header: "待确认应付",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconDraftEntries },
      accessorFn: (row) =>
        row.flow && row.flow.draft_count > 0 ? `${row.flow.draft_count} 条 / ${row.flow.draft_amount}` : "-",
      cell: ({ row }) =>
        row.original.flow && row.original.flow.draft_count > 0
          ? `${row.original.flow.draft_count} 条 / ${row.original.flow.draft_amount}`
          : "-",
    },
    {
      id: "payable",
      header: "应付快照",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconPayable },
      accessorFn: (row) => money(row.payableAmountSnapshot, row.currency),
      cell: ({ row }) => money(row.original.payableAmountSnapshot, row.original.currency),
    },
    {
      id: "paid",
      header: "已付快照",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconPaid },
      accessorFn: (row) => money(row.paymentAmountSnapshot, row.currency),
      cell: ({ row }) => money(row.original.paymentAmountSnapshot, row.original.currency),
    },
    {
      id: "system",
      header: "系统余额",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconSystem },
      accessorFn: (row) => money(row.systemBalance, row.currency),
      cell: ({ row }) => money(row.original.systemBalance, row.original.currency),
    },
    {
      id: "external",
      header: "外部余额",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconExternal },
      accessorFn: (row) => money(row.externalBalance, row.currency),
      cell: ({ row }) => money(row.original.externalBalance, row.original.currency),
    },
    {
      id: "difference",
      header: "差异",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconDifference },
      accessorFn: (row) => money(row.difference, row.currency),
      cell: ({ row }) => money(row.original.difference, row.original.currency),
    },
    {
      id: "bank",
      header: "支付银行",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconBank },
      accessorFn: (row) => (row.bank ? `${row.bank.bankName}（${row.bank.accountNumber}）` : "-"),
      cell: ({ row }) =>
        row.original.bank ? `${row.original.bank.bankName}（${row.original.bank.accountNumber}）` : "-",
    },
    {
      id: "subject",
      header: "会计科目",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconSubject },
      accessorFn: (row) => subjectLabel(row.subject, row.subjectId),
      cell: ({ row }) => subjectLabel(row.original.subject, row.original.subjectId),
    },
    {
      id: "status",
      header: "状态",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconStatus },
      accessorFn: (row) => financeStatus(row.status, "reconciliation"),
      cell: ({ row }) => financeStatus(row.original.status, "reconciliation"),
    },
    ...auditColumns<SupplierReconciliation>(),
    {
      id: "actions",
      header: "操作",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconActions },
      cell: ({ row }) => (
        <div className="action-row" data-testid={`reconciliation-actions-${row.original.id}`}>
          {row.original.status === "difference" && (
            <Button size="sm" variant="secondary" onClick={() => onResolveReconciliation(row.original)}>
              处理差异
            </Button>
          )}
          {row.original.flow?.can_confirm_payables ? (
            <Button
              size="sm"
              data-testid={`reconciliation-confirm-${row.original.id}`}
              onClick={() => onConfirmReconciliationPayables(row.original)}
            >
              确认 {row.original.flow.draft_count} 条应付
            </Button>
          ) : null}
          {["matched", "resolved"].includes(row.original.status) &&
          row.original.flow &&
          row.original.flow.draft_count === 0 ? (
            <span className="panel-note">范围内没有待确认应付</span>
          ) : null}
          <Button
            size="sm"
            variant="destructive"
            data-testid={`reconciliation-delete-${row.original.id}`}
            onClick={() => onDeleteReconciliation(row.original)}
          >
            删除
          </Button>
        </div>
      ),
    },
  ];

  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>应付对账</h2>
        <span className="panel-note">
          待创建 {pendingEntries.length} 条 · 对账单 {reconciliations.length} 张
        </span>
      </div>
      <div className="panel-body">
        <div className="subsection-heading">
          <h3>待创建对账</h3>
          <span className="panel-note" data-testid="payable-pending-summary">
            {pendingEntries.length} 条 / 合计 {pendingTotal.toFixed(2)}
          </span>
        </div>
        <div data-testid="payable-pending-entries">
          <DataTable
            columns={pendingEntryColumns}
            data={pendingEntries}
            empty={<EmptyState title="没有待创建对账的条目" />}
            onRowDoubleClick={(row) => onInspectDetail("entry", row.id)}
            rowTitle="双击查看详情"
          />
        </div>
        {coveredDrafts.length ? (
          <p className="panel-note" data-testid="payable-covered-drafts">
            另有 {coveredDrafts.length} 条草稿已纳入对账单、不在此重复对账：
            {coveredDrafts
              .map((entry) => `${entry.payableNo}（${entry.reconciliation?.reconciliation_no}）`)
              .join("、")}
          </p>
        ) : null}
        <h3>已创建对账单</h3>
        <div data-testid="payable-reconciliations">
          <DataTable
            columns={reconciliationColumns}
            data={reconciliations}
            empty={
              <EmptyState
                title={filter.trim() ? "没有符合搜索条件的应付对账单" : "暂无应付对账单"}
              />
            }
            onRowDoubleClick={(row) => onInspectDetail("reconciliation", row.id)}
            rowTitle="双击查看详情"
          />
        </div>
      </div>
    </section>
  );
}
