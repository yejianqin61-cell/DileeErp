"use client";

import type { ColumnDef } from "@tanstack/react-table";
import { DataTable } from "../data/data-table";
import { auditColumns } from "../data/audit-columns";
import { EmptyState } from "../feedback/states";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { accrualStatusLabel, isAccrualReversed } from "../../lib/accrual-status";
import type { LedgerPaymentFilter } from "../../lib/finance-ledger-filter";
import {
  day,
  invoiceTypeLabel,
  isDraft,
  materialText,
  PAYABLE_COLUMN_WIDTH,
  SOURCE_TYPE_LABELS,
  type PayableEntry,
  type SubjectLink,
} from "../../lib/finance-payable";
import { financeStatus } from "./finance-status";
import {
  isSettleable,
  settleOutstandingTotal,
  type MergePayable,
} from "./payable-merge-payment-dialog";
import { money } from "./record-detail-dialog";

export function PayableLedgerPanel({
  ledgerEntries,
  paymentTally,
  ledgerFilter,
  onLedgerFilterChange,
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
  settleLock,
  selectedDrafts,
  mergeRows,
  deletableOtherEntries,
  blockedOtherEntries,
  reaccruing,
  subjectLabel,
  onCreateOtherPayable,
  onOpenImport,
  onOpenPaymentSlip,
  onBatchConfirm,
  onBatchDeleteOtherPayables,
  onOpenMergePay,
  onReaccruePayable,
  onConfirmEntry,
  onEditEntry,
  onReopenEntry,
  onDeleteOtherPayable,
  onInspectEntry,
}: {
  ledgerEntries: PayableEntry[];
  paymentTally: { unpaid: number; paid: number; void: number; all: number };
  ledgerFilter: string;
  onLedgerFilterChange: (value: string) => void;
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
  settleLock: (entry: PayableEntry) => string[];
  selectedDrafts: PayableEntry[];
  mergeRows: MergePayable[];
  deletableOtherEntries: PayableEntry[];
  blockedOtherEntries: PayableEntry[];
  reaccruing: string;
  subjectLabel: (subject: SubjectLink | null | undefined, id?: string | null) => string;
  onCreateOtherPayable: () => void;
  onOpenImport: () => void;
  onOpenPaymentSlip: (ids: string[]) => void;
  onBatchConfirm: () => void;
  onBatchDeleteOtherPayables: () => void;
  onOpenMergePay: () => void;
  onReaccruePayable: (entry: PayableEntry) => void;
  onConfirmEntry: (entry: PayableEntry) => void;
  onEditEntry: (entry: PayableEntry) => void;
  onReopenEntry: (entry: PayableEntry) => void;
  onDeleteOtherPayable: (entry: PayableEntry) => void;
  onInspectEntry: (id: string) => void;
}) {
  const selectionColumn: ColumnDef<PayableEntry> = {
    id: "select",
    meta: { width: PAYABLE_COLUMN_WIDTH.ledgerSelect },
    header: () => (
      <input
        type="checkbox"
        aria-label="全选可确认/可核销应付"
        data-testid="payable-select-all"
        checked={allSelected}
        disabled={!selectableIds.length}
        onChange={onToggleAll}
      />
    ),
    cell: ({ row }) => {
      const settleable = isSettleable(row.original);
      if (!isDraft(row.original) && !settleable) return null;
      const locks = settleable ? settleLock(row.original) : [];
      return (
        <>
          <input
            type="checkbox"
            aria-label={`选择 ${row.original.payableNo}`}
            data-testid={`payable-select-${row.original.id}`}
            title={locks.join("；") || undefined}
            disabled={locks.length > 0 && !selected.includes(row.original.id)}
            checked={selected.includes(row.original.id)}
            onChange={() => onToggleOne(row.original.id)}
          />
          {locks.length ? (
            <span
              className="panel-note status-error"
              data-testid={`payable-select-lock-${row.original.id}`}
            >
              {locks.join("；")}
            </span>
          ) : null}
        </>
      );
    },
  };

  const entryColumns: ColumnDef<PayableEntry>[] = [
    selectionColumn,
    { accessorKey: "payableNo", header: "应付单号", meta: { width: PAYABLE_COLUMN_WIDTH.ledgerPayableNo } },
    {
      id: "sourceNo",
      header: "来源批次",
      meta: { width: PAYABLE_COLUMN_WIDTH.ledgerSourceNo },
      accessorFn: (row) => row.source_no ?? row.sourceNoSnapshot,
      cell: ({ row }) => row.original.source_no ?? row.original.sourceNoSnapshot,
    },
    {
      id: "sourceType",
      header: "来源",
      meta: { width: PAYABLE_COLUMN_WIDTH.ledgerSourceType },
      accessorFn: (row) => SOURCE_TYPE_LABELS[row.sourceType] ?? row.sourceType,
      cell: ({ row }) => SOURCE_TYPE_LABELS[row.original.sourceType] ?? row.original.sourceType,
    },
    {
      id: "orderNo",
      header: "订单号",
      meta: { width: PAYABLE_COLUMN_WIDTH.ledgerOrderNo },
      accessorFn: (row) => row.orderNo ?? (row.sourceType === "other" ? "无" : "-"),
      cell: ({ row }) => row.original.orderNo ?? (row.original.sourceType === "other" ? "无" : "-"),
    },
    {
      id: "supplier",
      header: "供应商",
      meta: { width: PAYABLE_COLUMN_WIDTH.ledgerSupplier },
      accessorFn: (row) => row.supplier_name ?? row.supplier?.name ?? "-",
      cell: ({ row }) => row.original.supplier_name ?? row.original.supplier?.name ?? "-",
    },
    {
      id: "material",
      header: "原料 / 说明",
      meta: { width: PAYABLE_COLUMN_WIDTH.ledgerMaterial },
      accessorFn: (row) => (row.sourceType === "other" ? row.sourceNoSnapshot : materialText(row)),
      cell: ({ row }) =>
        row.original.sourceType === "other" ? row.original.sourceNoSnapshot : materialText(row.original),
    },
    {
      id: "amount",
      header: "应付金额",
      meta: { width: PAYABLE_COLUMN_WIDTH.ledgerAmount },
      accessorFn: (row) => money(row.amount, row.currency),
      cell: ({ row }) => money(row.original.amount, row.original.currency),
    },
    {
      id: "outstanding",
      header: "未核销余额",
      meta: { width: PAYABLE_COLUMN_WIDTH.ledgerOutstanding },
      accessorFn: (row) => money(row.outstanding_amount, row.currency),
      cell: ({ row }) => money(row.original.outstanding_amount, row.original.currency),
    },
    {
      id: "invoiceType",
      header: "发票类型",
      meta: { width: PAYABLE_COLUMN_WIDTH.ledgerInvoiceType },
      accessorFn: (row) => invoiceTypeLabel(row.invoice_type),
      cell: ({ row }) => invoiceTypeLabel(row.original.invoice_type),
    },
    {
      id: "confirmationDate",
      header: "确认日期",
      meta: { width: PAYABLE_COLUMN_WIDTH.ledgerConfirmationDate },
      accessorFn: (row) => day(row.confirmationDate),
      cell: ({ row }) => day(row.original.confirmationDate),
    },
    {
      id: "status",
      header: "状态",
      meta: { width: PAYABLE_COLUMN_WIDTH.ledgerStatus },
      accessorFn: (row) => financeStatus(row.status, "payable"),
      cell: ({ row }) => (
        <span>
          {financeStatus(row.original.status, "payable")}
          <span
            className={isAccrualReversed(row.original.accrual_status) ? "status-error" : "panel-note"}
            style={{ display: "block" }}
            data-testid={`payable-accrual-${row.original.id}`}
          >
            {accrualStatusLabel(row.original.accrual_status)}
          </span>
        </span>
      ),
    },
    {
      id: "subject",
      header: "会计科目",
      meta: { width: PAYABLE_COLUMN_WIDTH.reconSubject },
      accessorFn: (row) => row.subject_name ?? subjectLabel(row.subject, row.subjectId),
      cell: ({ row }) =>
        row.original.subject_name ?? subjectLabel(row.original.subject, row.original.subjectId),
    },
    ...auditColumns<PayableEntry>(),
    {
      id: "actions",
      header: "操作",
      meta: { width: PAYABLE_COLUMN_WIDTH.ledgerActions },
      cell: ({ row }) => (
        <div className="action-row">
          {isAccrualReversed(row.original.accrual_status) && (
            <Button
              size="sm"
              variant="secondary"
              data-testid={`payable-reaccrue-${row.original.id}`}
              disabled={reaccruing === row.original.id}
              onClick={() => onReaccruePayable(row.original)}
            >
              {reaccruing === row.original.id ? "重算中…" : "按来源重算"}
            </Button>
          )}
          {row.original.status === "draft" && (
            <>
              <Button size="sm" variant="secondary" onClick={() => onConfirmEntry(row.original)}>
                确认应付
              </Button>
              <Button size="sm" variant="ghost" onClick={() => onEditEntry(row.original)}>
                编辑
              </Button>
            </>
          )}
          {row.original.status === "confirmed" && (
            <Button size="sm" variant="ghost" onClick={() => onReopenEntry(row.original)}>
              回退
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            data-testid={`payable-slip-${row.original.id}`}
            onClick={() => onOpenPaymentSlip([row.original.id])}
          >
            付款单
          </Button>
          {(row.original.status === "draft" || row.original.status === "confirmed") &&
            row.original.sourceType === "other" && (
              <Button
                size="sm"
                variant="destructive"
                data-testid={`payable-delete-${row.original.id}`}
                onClick={() => onDeleteOtherPayable(row.original)}
              >
                删除
              </Button>
            )}
        </div>
      ),
    },
  ];

  return (
    <section className="panel">
      <div className="panel-heading">
        <h2>确认应付</h2>
        <span className="panel-note">
          共 {ledgerEntries.length} 条（未付 {paymentTally.unpaid} / 已付 {paymentTally.paid}）
        </span>
      </div>
      <div className="panel-body">
        <div className="filter-bar">
          <label>
            搜索
            <Input
              data-testid="payable-ledger-search"
              value={ledgerFilter}
              onChange={(event) => onLedgerFilterChange(event.target.value)}
              placeholder="应付单号 / 订单号 / 供应商 / 物料 / 费用说明 / 会计科目"
            />
          </label>
          <label>
            付款情况
            <Select
              value={payment}
              onValueChange={(value) => onPaymentChange(value as LedgerPaymentFilter)}
            >
              <SelectTrigger data-testid="payable-payment-filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="unpaid">未付（{paymentTally.unpaid}）</SelectItem>
                <SelectItem value="paid">已付（{paymentTally.paid}）</SelectItem>
                <SelectItem value="all">全部（{paymentTally.all}）</SelectItem>
              </SelectContent>
            </Select>
          </label>
          <label>
            确认日期从
            <Input
              type="date"
              data-testid="payable-date-from"
              value={dateFrom}
              onChange={(event) => onDateFromChange(event.target.value)}
            />
          </label>
          <label>
            到
            <Input
              type="date"
              data-testid="payable-date-to"
              value={dateTo}
              onChange={(event) => onDateToChange(event.target.value)}
            />
          </label>
          <Button
            variant="secondary"
            data-testid="payable-export"
            disabled={exporting}
            onClick={onExport}
          >
            {exporting ? "导出中…" : "导出 Excel"}
          </Button>
        </div>
        <div
          style={{ marginBottom: "0.5rem", display: "flex", alignItems: "center", gap: "0.5rem" }}
          data-testid="payable-batch-bar"
        >
          <Button size="sm" variant="secondary" onClick={onCreateOtherPayable}>
            新建其他应付
          </Button>
          <Button
            size="sm"
            variant="secondary"
            data-testid="payable-other-import"
            onClick={onOpenImport}
          >
            批量导入其他应付
          </Button>
          <span className="panel-note" data-testid="payable-selected-count">
            已选 {selected.length} 条（可确认 {selectedDrafts.length} / 可核销 {mergeRows.length}）
          </span>
          <Button
            size="sm"
            variant="secondary"
            data-testid="payable-slip-batch"
            disabled={!selectedDrafts.length}
            onClick={() => onOpenPaymentSlip(selectedDrafts.map((draft) => draft.id))}
          >
            集中付款单（{selectedDrafts.length} 条）
          </Button>
          <Button
            size="sm"
            data-testid="payable-batch-confirm"
            disabled={!selectedDrafts.length}
            onClick={onBatchConfirm}
          >
            批量确认（{selectedDrafts.length} 条）
          </Button>
          <Button
            size="sm"
            variant="secondary"
            data-testid="payable-batch-delete"
            disabled={!deletableOtherEntries.length}
            onClick={onBatchDeleteOtherPayables}
          >
            批量删除其他应付（{deletableOtherEntries.length} 条）
          </Button>
          {blockedOtherEntries.length ? (
            <span className="panel-note" data-testid="payable-batch-delete-blocked">
              另有 {blockedOtherEntries.length} 条其他应付本次不能删（已对账 / 已付款核销），弹窗里会逐条说明
            </span>
          ) : null}
          <Button
            size="sm"
            data-testid="payable-merge-pay"
            disabled={!mergeRows.length}
            onClick={onOpenMergePay}
          >
            合并付款（{mergeRows.length} 条）
          </Button>
          {mergeRows.length ? (
            <span className="panel-note" data-testid="payable-merge-hint">
              合并付款：{mergeRows[0].supplierName} / {mergeRows[0].currency}，未核销余额合计{" "}
              {settleOutstandingTotal(mergeRows)}（同一供应商 + 同一币种才能合并；整单结清：每条按未核销余额整笔核销，不可部分付款）
            </span>
          ) : null}
        </div>
        <div data-testid="payable-entries">
          <DataTable
            columns={entryColumns}
            data={ledgerEntries}
            empty={<EmptyState title="没有符合条件的应付条目" />}
            onRowDoubleClick={(row) => onInspectEntry(row.id)}
            rowTitle="双击查看详情"
          />
        </div>
      </div>
    </section>
  );
}
