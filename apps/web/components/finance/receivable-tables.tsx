"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "../data/data-table";
import { auditColumns } from "../data/audit-columns";
import { OrderNoWithOrphan } from "../data/orphan-badge";
import { EmptyState } from "../feedback/states";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { accrualStatusLabel, isAccrualReversed } from "../../lib/accrual-status";
import type { LedgerPaymentFilter } from "../../lib/finance-ledger-filter";
import { financeStatus } from "./finance-status";
import { money } from "./record-detail-dialog";
import {
  day,
  monthOf,
  receiptAllocationTotal,
  RECEIVABLE_COLUMN_WIDTH,
  settleableSource,
  type MergeReceivable,
  type ReceivableDetailKind,
  type ReceivableSource,
  type Reconciliation,
  type SubjectLink,
} from "../../lib/finance-receivable";

function renderReceivableSourceActions(
  item: ReceivableSource,
  options: {
    withSlip?: boolean;
    withReaccrue?: boolean;
    reaccruing: string;
    onReaccrue: (source: ReceivableSource) => void;
    onConfirm: (source: ReceivableSource) => void;
    onEdit: (source: ReceivableSource) => void;
    onCancel: (source: ReceivableSource) => void;
    onReopen: (source: ReceivableSource) => void;
    onOpenReceiptSlip: (ids: string[]) => void;
  },
) {
  return (
    <div className="action-row">
      {options.withReaccrue && isAccrualReversed(item.accrual_status) && (
        <Button
          size="sm"
          variant="secondary"
          data-testid={`receivable-reaccrue-${item.id}`}
          disabled={options.reaccruing === item.id}
          onClick={() => options.onReaccrue(item)}
        >
          {options.reaccruing === item.id ? "重算中…" : "按来源重算"}
        </Button>
      )}
      {item.status === "draft" && (
        <>
          <Button size="sm" variant="secondary" onClick={() => options.onConfirm(item)}>
            确认应收
          </Button>
          <Button size="sm" variant="ghost" onClick={() => options.onEdit(item)}>
            编辑
          </Button>
          <Button size="sm" variant="ghost" onClick={() => options.onCancel(item)}>
            取消
          </Button>
        </>
      )}
      {item.status === "confirmed" && (
        <Button size="sm" variant="ghost" onClick={() => options.onReopen(item)}>
          回退草稿
        </Button>
      )}
      {options.withSlip && (
        <Button
          size="sm"
          variant="ghost"
          data-testid={`receivable-slip-${item.id}`}
          onClick={() => options.onOpenReceiptSlip([item.id])}
        >
          收款单
        </Button>
      )}
    </div>
  );
}

export function ReceivableOutboundSourcesTable({
  rows,
  reaccruing,
  onReaccrue,
  onConfirm,
  onEdit,
  onCancel,
  onReopen,
  onOpenReceiptSlip,
  onInspectSource,
}: {
  rows: ReceivableSource[];
  reaccruing: string;
  onReaccrue: (source: ReceivableSource) => void;
  onConfirm: (source: ReceivableSource) => void;
  onEdit: (source: ReceivableSource) => void;
  onCancel: (source: ReceivableSource) => void;
  onReopen: (source: ReceivableSource) => void;
  onOpenReceiptSlip: (ids: string[]) => void;
  onInspectSource: (id: string) => void;
}) {
  const sourceColumns: ColumnDef<ReceivableSource>[] = [
    { accessorKey: "sourceNo", header: "应收来源", meta: { width: RECEIVABLE_COLUMN_WIDTH.sourceNo } },
    {
      id: "orderNo",
      header: "订单号",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.orderNo },
      cell: ({ row }) => (
        <OrderNoWithOrphan orderNo={row.original.orderNo} orphaned={row.original.orphaned} />
      ),
    },
    {
      id: "customer",
      header: "客户",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.customer },
      cell: ({ row }) => row.original.customer_name ?? row.original.customer_code ?? "-",
    },
    {
      id: "outbound",
      header: "出库单",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.outbound },
      cell: ({ row }) => row.original.outbound_no ?? "-",
    },
    {
      id: "product",
      header: "产品",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.product },
      cell: ({ row }) => {
        const item = row.original;
        const spec = item.product_specification ? `（${item.product_specification}）` : "";
        return item.product_name ? `${item.product_name}${spec}` : "-";
      },
    },
    {
      id: "quantity",
      header: "数量",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.quantity },
      cell: ({ row }) => `${row.original.quantity}${row.original.unit ? ` ${row.original.unit}` : ""}`,
    },
    {
      id: "amount",
      header: "应收金额",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.amount },
      cell: ({ row }) => money(row.original.amount, row.original.currency),
    },
    {
      id: "outstanding",
      header: "未收",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.outstanding },
      cell: ({ row }) => money(row.original.outstanding_amount, row.original.currency),
    },
    {
      id: "status",
      header: "状态",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.status },
      cell: ({ row }) => financeStatus(row.original.status, "receivable"),
    },
    ...auditColumns<ReceivableSource>(),
    {
      id: "actions",
      header: "操作",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.sourceActions },
      cell: ({ row }) =>
        renderReceivableSourceActions(row.original, {
          reaccruing,
          onReaccrue,
          onConfirm,
          onEdit,
          onCancel,
          onReopen,
          onOpenReceiptSlip,
        }),
    },
  ];

  return (
    <DataTable
      columns={sourceColumns}
      data={rows}
      empty={<EmptyState title="暂无成品出库形成的应收来源" />}
      onRowDoubleClick={(row) => onInspectSource(row.id)}
      rowTitle="双击查看详情"
    />
  );
}

export function ReceivableReconciliationsPanel({
  sourceFilter,
  pendingReconcile,
  pendingReconcileTotal,
  coveredDrafts,
  reconciliations,
  subjectLabel,
  onCreateReconciliation,
  onResolveReconciliation,
  onConfirmReconciliation,
  onInspectDetail,
}: {
  sourceFilter: string;
  pendingReconcile: ReceivableSource[];
  pendingReconcileTotal: number;
  coveredDrafts: ReceivableSource[];
  reconciliations: Reconciliation[];
  subjectLabel: (subject: SubjectLink | null | undefined, id?: string | null) => string;
  onCreateReconciliation: (preset: { customerId: string; month: string }) => void;
  onResolveReconciliation: (item: Reconciliation) => void;
  onConfirmReconciliation: (item: Reconciliation) => void;
  onInspectDetail: (kind: ReceivableDetailKind, id: string) => void;
}) {
  const pendingSourceColumns: ColumnDef<ReceivableSource>[] = [
    {
      id: "customer",
      header: "客户",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.pendingCustomer },
      cell: ({ row }) =>
        row.original.customer_name ?? row.original.customer_code ?? row.original.customerId,
    },
    { accessorKey: "sourceNo", header: "应收来源", meta: { width: RECEIVABLE_COLUMN_WIDTH.pendingSourceNo } },
    {
      id: "month",
      header: "待对账月份",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.pendingMonth },
      cell: ({ row }) => monthOf(row.original.createdAt),
    },
    {
      id: "orderNo",
      header: "订单号",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.pendingOrderNo },
      cell: ({ row }) => (
        <OrderNoWithOrphan orderNo={row.original.orderNo} orphaned={row.original.orphaned} />
      ),
    },
    {
      id: "outbound",
      header: "出库单",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.pendingOutbound },
      cell: ({ row }) => row.original.outbound_no ?? "-",
    },
    {
      id: "product",
      header: "产品",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.pendingProduct },
      cell: ({ row }) => row.original.product_name ?? "-",
    },
    {
      id: "specification",
      header: "规格型号",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.pendingSpecification },
      cell: ({ row }) => row.original.product_specification ?? "-",
    },
    {
      id: "amount",
      header: "应收金额",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.pendingAmount },
      cell: ({ row }) => money(row.original.amount, row.original.currency),
    },
    {
      id: "created",
      header: "出库日期",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.pendingCreated },
      cell: ({ row }) => day(row.original.createdAt),
    },
    ...auditColumns<ReceivableSource>(),
    {
      id: "actions",
      header: "操作",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.pendingActions },
      cell: ({ row }) => (
        <Button
          size="sm"
          variant="secondary"
          title="按这条的客户 + 月份创建：一张对账单覆盖该客户该月全部待确认应收"
          onClick={() =>
            onCreateReconciliation({
              customerId: row.original.customerId,
              month: monthOf(row.original.createdAt),
            })
          }
        >
          创建对账
        </Button>
      ),
    },
  ];

  const reconciliationColumns: ColumnDef<Reconciliation>[] = [
    {
      accessorKey: "reconciliationNo",
      header: "对账单号",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.reconciliationNo },
    },
    {
      id: "customer",
      header: "客户",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.reconciliationCustomer },
      cell: ({ row }) => row.original.customer?.name ?? "-",
    },
    {
      id: "order",
      header: "订单号",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.reconciliationOrder },
      cell: ({ row }) => (
        <OrderNoWithOrphan
          orderNo={
            row.original.orderNo ??
            (row.original.flow?.order_nos.length ? row.original.flow.order_nos.join("、") : "全部订单")
          }
          orphaned={row.original.orphaned}
        />
      ),
    },
    {
      id: "product",
      header: "产品",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.reconciliationProduct },
      cell: ({ row }) => row.original.flow?.product_names?.join("、") || "-",
    },
    {
      id: "specification",
      header: "规格型号",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.reconciliationSpecification },
      cell: ({ row }) => row.original.flow?.product_specifications?.join("、") || "-",
    },
    {
      id: "period",
      header: "期间",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.period },
      cell: ({ row }) => `${day(row.original.periodStart)} 至 ${day(row.original.periodEnd)}`,
    },
    {
      id: "entries",
      header: "待确认应收",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.entries },
      cell: ({ row }) =>
        row.original.flow && row.original.flow.draft_count > 0
          ? `${row.original.flow.draft_count} 条 / ${row.original.flow.draft_amount}`
          : "-",
    },
    {
      id: "receivable",
      header: "应收快照",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.receivable },
      cell: ({ row }) => money(row.original.receivableAmountSnapshot, row.original.currency),
    },
    {
      id: "paid",
      header: "已收快照",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.paid },
      cell: ({ row }) => money(row.original.paymentAmountSnapshot, row.original.currency),
    },
    {
      id: "system",
      header: "系统余额",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.system },
      cell: ({ row }) => money(row.original.systemBalance, row.original.currency),
    },
    {
      id: "external",
      header: "外部余额",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.external },
      cell: ({ row }) => money(row.original.externalBalance, row.original.currency),
    },
    {
      id: "difference",
      header: "差异",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.difference },
      cell: ({ row }) => money(row.original.difference, row.original.currency),
    },
    {
      id: "bank",
      header: "回款银行",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.bank },
      cell: ({ row }) =>
        row.original.bank ? `${row.original.bank.bankName}（${row.original.bank.accountNumber}）` : "-",
    },
    {
      id: "subject",
      header: "会计科目",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.subject },
      cell: ({ row }) => subjectLabel(row.original.subject, row.original.subjectId),
    },
    {
      id: "status",
      header: "状态",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.reconciliationStatus },
      cell: ({ row }) => financeStatus(row.original.status, "reconciliation"),
    },
    ...auditColumns<Reconciliation>(),
    {
      id: "actions",
      header: "操作",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.reconciliationActions },
      cell: ({ row }) => (
        <div className="action-row" data-testid={`reconciliation-actions-${row.original.id}`}>
          {row.original.status === "difference" && (
            <Button size="sm" variant="secondary" onClick={() => onResolveReconciliation(row.original)}>
              处理差异
            </Button>
          )}
          {row.original.flow?.can_confirm_receivables ? (
            <Button
              size="sm"
              data-testid={`reconciliation-confirm-${row.original.id}`}
              onClick={() => onConfirmReconciliation(row.original)}
            >
              一键确认应收（{row.original.flow.draft_count} 条）
            </Button>
          ) : null}
          {["matched", "resolved"].includes(row.original.status) &&
          row.original.flow &&
          row.original.flow.draft_count === 0 ? (
            <span className="panel-note">范围内没有待确认应收</span>
          ) : null}
        </div>
      ),
    },
  ];

  return (
    <>
      <section className="panel">
        <div className="panel-heading">
          <h2>待创建对账的条目</h2>
          <span className="panel-note" data-testid="receivable-pending-summary">
            {pendingReconcile.length} 条 / 合计 {pendingReconcileTotal.toFixed(2)}
          </span>
        </div>
        <div className="panel-body">
          <div data-testid="receivable-pending-entries">
            <DataTable
              columns={pendingSourceColumns}
              data={pendingReconcile}
              empty={<EmptyState title="没有待创建对账的条目" />}
              onRowDoubleClick={(row) => onInspectDetail("source", row.id)}
              rowTitle="双击查看详情"
            />
          </div>
          {coveredDrafts.length ? (
            <p className="panel-note" data-testid="receivable-covered-drafts">
              另有 {coveredDrafts.length} 条出库条目已纳入对账单、不在此重复对账：
              {coveredDrafts
                .map((source) => `${source.sourceNo}（${source.reconciliation?.reconciliation_no}）`)
                .join("、")}
            </p>
          ) : null}
        </div>
      </section>
      <section className="panel">
        <div className="panel-heading">
          <h2>应收对账单</h2>
          <span className="panel-note">共 {reconciliations.length} 张</span>
        </div>
        <div className="panel-body">
          <div data-testid="receivable-reconciliations">
            <DataTable
              columns={reconciliationColumns}
              data={reconciliations}
              empty={
                <EmptyState
                  title={
                    sourceFilter.trim() ? "没有符合搜索条件的应收对账单" : "暂无应收对账单"
                  }
                />
              }
              onRowDoubleClick={(row) => onInspectDetail("reconciliation", row.id)}
              rowTitle="双击查看详情"
            />
          </div>
        </div>
      </section>
    </>
  );
}

export function ReceivableLedgerPanel({
  ledgerSources,
  paymentTally,
  payment,
  onPaymentChange,
  dateFrom,
  onDateFromChange,
  dateTo,
  onDateToChange,
  exporting,
  onExport,
  selected,
  selectableIds,
  allSelected,
  onToggleOne,
  onToggleAll,
  receiptLock,
  selectedDrafts,
  mergeRows,
  reaccruing,
  onOpenReceiptSlip,
  onBatchConfirm,
  onOpenMergeReceipt,
  onReaccrue,
  onConfirm,
  onEdit,
  onCancel,
  onReopen,
  onInspectSource,
}: {
  ledgerSources: ReceivableSource[];
  paymentTally: { unpaid: number; paid: number; void: number; all: number };
  payment: LedgerPaymentFilter;
  onPaymentChange: (value: LedgerPaymentFilter) => void;
  dateFrom: string;
  onDateFromChange: (value: string) => void;
  dateTo: string;
  onDateToChange: (value: string) => void;
  exporting: boolean;
  onExport: () => void;
  selected: string[];
  selectableIds: string[];
  allSelected: boolean;
  onToggleOne: (id: string) => void;
  onToggleAll: () => void;
  receiptLock: (source: ReceivableSource) => string[];
  selectedDrafts: ReceivableSource[];
  mergeRows: MergeReceivable[];
  reaccruing: string;
  onOpenReceiptSlip: (ids: string[]) => void;
  onBatchConfirm: () => void;
  onOpenMergeReceipt: () => void;
  onReaccrue: (source: ReceivableSource) => void;
  onConfirm: (source: ReceivableSource) => void;
  onEdit: (source: ReceivableSource) => void;
  onCancel: (source: ReceivableSource) => void;
  onReopen: (source: ReceivableSource) => void;
  onInspectSource: (id: string) => void;
}) {
  const selectionColumn: ColumnDef<ReceivableSource> = {
    id: "select",
    meta: { width: RECEIVABLE_COLUMN_WIDTH.selection },
    header: () => (
      <input
        type="checkbox"
        aria-label="全选可确认/可收款应收"
        data-testid="receivable-select-all"
        checked={allSelected}
        disabled={!selectableIds.length}
        onChange={onToggleAll}
      />
    ),
    cell: ({ row }) => {
      const settleable = settleableSource(row.original);
      if (row.original.status !== "draft" && !settleable) return null;
      const locks = settleable ? receiptLock(row.original) : [];
      return (
        <>
          <input
            type="checkbox"
            aria-label={`选择 ${row.original.sourceNo}`}
            data-testid={`receivable-select-${row.original.id}`}
            title={locks.join("；") || undefined}
            disabled={locks.length > 0}
            checked={selected.includes(row.original.id)}
            onChange={() => onToggleOne(row.original.id)}
          />
          {locks.length ? (
            <span
              className="panel-note status-error"
              data-testid={`receivable-select-lock-${row.original.id}`}
            >
              {locks.join("；")}
            </span>
          ) : null}
        </>
      );
    },
  };

  const ledgerColumns: ColumnDef<ReceivableSource>[] = [
    selectionColumn,
    { accessorKey: "sourceNo", header: "应收来源", meta: { width: RECEIVABLE_COLUMN_WIDTH.ledgerSourceNo } },
    {
      id: "orderNo",
      header: "订单号",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.ledgerOrderNo },
      cell: ({ row }) => (
        <OrderNoWithOrphan orderNo={row.original.orderNo} orphaned={row.original.orphaned} />
      ),
    },
    {
      id: "customer",
      header: "客户",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.ledgerCustomer },
      cell: ({ row }) => row.original.customer_name ?? row.original.customer_code ?? "-",
    },
    {
      id: "amount",
      header: "应收金额",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.ledgerAmount },
      cell: ({ row }) => money(row.original.amount, row.original.currency),
    },
    {
      id: "due",
      header: "到期日",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.ledgerDue },
      cell: ({ row }) => day(row.original.dueDate),
    },
    {
      id: "status",
      header: "状态",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.ledgerStatus },
      cell: ({ row }) => (
        <span>
          {financeStatus(row.original.status, "receivable")}
          <span
            className={isAccrualReversed(row.original.accrual_status) ? "status-error" : "panel-note"}
            style={{ display: "block" }}
            data-testid={`receivable-accrual-${row.original.id}`}
          >
            {accrualStatusLabel(row.original.accrual_status)}
          </span>
        </span>
      ),
    },
    ...auditColumns<ReceivableSource>(),
    {
      id: "actions",
      header: "操作",
      meta: { width: RECEIVABLE_COLUMN_WIDTH.ledgerActions },
      cell: ({ row }) =>
        renderReceivableSourceActions(row.original, {
          withSlip: true,
          withReaccrue: true,
          reaccruing,
          onReaccrue,
          onConfirm,
          onEdit,
          onCancel,
          onReopen,
          onOpenReceiptSlip,
        }),
    },
  ];

  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>确认应收</h2>
        <span className="panel-note">
          共 {ledgerSources.length} 条（未收 {paymentTally.unpaid} / 已收 {paymentTally.paid}）
        </span>
      </div>
      <div className="panel-body">
        <div className="filter-bar">
          <label>
            收款情况
            <Select
              value={payment}
              onValueChange={(value) => onPaymentChange(value as LedgerPaymentFilter)}
            >
              <SelectTrigger data-testid="receivable-payment-filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="unpaid">未收（{paymentTally.unpaid}）</SelectItem>
                <SelectItem value="paid">已收（{paymentTally.paid}）</SelectItem>
                <SelectItem value="all">全部（{paymentTally.all}）</SelectItem>
              </SelectContent>
            </Select>
          </label>
          <label>
            出库日期从
            <Input
              type="date"
              data-testid="receivable-date-from"
              value={dateFrom}
              onChange={(event) => onDateFromChange(event.target.value)}
            />
          </label>
          <label>
            到
            <Input
              type="date"
              data-testid="receivable-date-to"
              value={dateTo}
              onChange={(event) => onDateToChange(event.target.value)}
            />
          </label>
          <Button
            variant="secondary"
            data-testid="receivable-export"
            disabled={exporting}
            onClick={onExport}
          >
            {exporting ? "导出中…" : "导出 Excel"}
          </Button>
        </div>
        <div
          style={{ marginBottom: "0.5rem", display: "flex", alignItems: "center", gap: "0.5rem" }}
          data-testid="receivable-batch-bar"
        >
          <span className="panel-note" data-testid="receivable-selected-count">
            已选 {selected.length} 条（可确认 {selectedDrafts.length} / 可收款 {mergeRows.length}）
          </span>
          <Button
            size="sm"
            variant="secondary"
            data-testid="receivable-slip-batch"
            disabled={!selectedDrafts.length}
            onClick={() => onOpenReceiptSlip(selectedDrafts.map((draft) => draft.id))}
          >
            集中收款单（{selectedDrafts.length} 条）
          </Button>
          <Button
            size="sm"
            data-testid="receivable-batch-confirm"
            disabled={!selectedDrafts.length}
            onClick={onBatchConfirm}
          >
            批量确认（{selectedDrafts.length} 条）
          </Button>
          <Button
            size="sm"
            data-testid="receivable-merge-receipt"
            disabled={!mergeRows.length}
            onClick={onOpenMergeReceipt}
          >
            合并收款（{mergeRows.length} 条）
          </Button>
          {mergeRows.length ? (
            <span className="panel-note" data-testid="receivable-merge-hint">
              合并收款：{mergeRows[0].customerName} / {mergeRows[0].currency}，未收余额合计{" "}
              {receiptAllocationTotal(mergeRows)}（同一客户 + 同一币种才能合并；核销金额=各条未收余额）
            </span>
          ) : null}
        </div>
        <DataTable
          columns={ledgerColumns}
          data={ledgerSources}
          empty={<EmptyState title="没有符合条件的应收条目" />}
          onRowDoubleClick={(row) => onInspectSource(row.id)}
          rowTitle="双击查看详情"
        />
      </div>
    </section>
  );
}
