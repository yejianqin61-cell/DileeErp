/**
 * 应付管理工作台 —— 纯派生视图计算、搜索过滤与合并核销选择模型（无 React / DOM 依赖）。
 *
 * 从 `payable-workspace.tsx` 与 `payable-merge-payment-dialog.tsx` 抽出，便于在 Node 环境直接做边界与对抗测试。
 */

import {
  paymentBucket,
  paymentCounts,
  withinDateRange,
  type LedgerPaymentFilter,
} from "./finance-ledger-filter";
import {
  awaitingReceipt,
  deleteLockReason,
  isDraft,
  mergePayableOf,
  type OutsourcePayableSource,
  type PayableEntry,
  type PayableSource,
  type SupplierReconciliation,
} from "./finance-payable";
import { parseSlipAmount } from "./finance-slip";
import { fuzzyMatch } from "./fuzzy-search";

/** 可核销的状态集合：与后端 `supplier-payment.service.ts` 对齐。 */
export const SETTLEABLE_STATUSES = ["confirmed", "partially_paid"] as const;

export type MergePayable = {
  id: string;
  payableNo: string;
  orderNo: string | null;
  supplierId: string;
  supplierName: string;
  currency: string;
  amount: string;
  outstanding: string;
};

/** 一条应付能否进「合并付款」：状态已确认 / 部分付款，且未核销余额 > 0。 */
export function isSettleable(entry: { status: string; outstanding_amount?: string | null }): boolean {
  if (!(SETTLEABLE_STATUSES as readonly string[]).includes(entry.status)) return false;
  return parseSlipAmount(entry.outstanding_amount ?? "") !== null;
}

/** 整批的唯一供应商 + 币种锚点：取本次勾选里的第一条可核销应付。 */
export type SettleAnchor = { supplierId: string; supplierName: string; currency: string };

export function settleAnchorOf(rows: readonly MergePayable[]): SettleAnchor | null {
  const first = rows[0];
  return first ? { supplierId: first.supplierId, supplierName: first.supplierName, currency: first.currency } : null;
}

/** 某条应付不能跟着已选锚点合并付款的原因列表。 */
export function settleLockReasons(anchor: SettleAnchor, row: { supplierId: string; currency: string }): string[] {
  const reasons: string[] = [];
  if (row.currency !== anchor.currency) {
    reasons.push(`不能与已选的 ${anchor.currency} 应付合并在一次付款里（金额不跨币种合计）`);
  }
  if (row.supplierId !== anchor.supplierId) {
    reasons.push(`不能与已选的「${anchor.supplierName}」合并在一次付款里（一张付款单只对一个供应商）`);
  }
  return reasons;
}

const SIGNED_DECIMAL_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;

/** 将金额字符串解析为 1e-4 整数单位（非法/空/Infinity/NaN 安全归零，杜绝浮点尾差与 NaN 污染）。 */
function parsePayableUnits(raw: string | null | undefined): bigint {
  if (typeof raw !== "string") return 0n;
  const trimmed = raw.trim();
  const match = SIGNED_DECIMAL_RE.exec(trimmed);
  if (!match) return 0n;
  const sign = match[1] === "-" ? -1n : 1n;
  const intPart = BigInt(match[2]);
  const fracPadded = (match[3] ?? "").padEnd(5, "0");
  let frac4 = BigInt(fracPadded.slice(0, 4));
  if (fracPadded[4] >= "5") frac4 += 1n;
  return sign * (intPart * 10000n + frac4);
}

function sumPayableEntryAmounts(rows: ReadonlyArray<{ amount?: string | null }>): number {
  let totalUnits = 0n;
  for (const row of rows) {
    totalUnits += parsePayableUnits(row.amount);
  }
  return Number(totalUnits) / 10000;
}

/** 新建供应商的通用弹窗字段定义。 */
export const NEW_SUPPLIER_DIALOG_FIELDS = [
  {
    name: "code_mode",
    label: "编码方式",
    type: "select" as const,
    required: true,
    defaultValue: "auto",
    options: [
      { value: "auto", label: "自动生成" },
      { value: "manual", label: "手动填写" },
    ],
  },
  { name: "supplier_code", label: "供应商编码", placeholder: "自动生成时留空" },
  { name: "name", label: "供应商名称", required: true },
  { name: "contact_name", label: "联系人" },
  { name: "phone", label: "联系电话" },
  { name: "remark", label: "备注", type: "textarea" as const },
];

export type PayableWorkspaceViewInput = {
  inboundSources: readonly PayableSource[];
  outsourceSources: readonly OutsourcePayableSource[];
  entries: readonly PayableEntry[];
  reconciliations: readonly SupplierReconciliation[];
  filter: string;
  ledgerFilter: string;
  payment: LedgerPaymentFilter;
  dateFrom: string;
  dateTo: string;
  selected: readonly string[];
};

export function computePayableWorkspaceView(input: PayableWorkspaceViewInput) {
  const {
    inboundSources,
    outsourceSources,
    entries,
    reconciliations,
    filter,
    ledgerFilter,
    payment,
    dateFrom,
    dateTo,
    selected,
  } = input;

  const hasGlobalFilter = Boolean(filter.trim());
  const match = (values: Array<string | null | undefined>) =>
    !hasGlobalFilter || fuzzyMatch(filter, values);

  const pendingInbound = inboundSources.filter((item) => item.rawMaterialInbound && awaitingReceipt(item));
  const pendingOutsource = outsourceSources.filter(awaitingReceipt);
  const receivedInboundCount = inboundSources.filter((item) => item.rawMaterialInbound && !awaitingReceipt(item)).length;
  const receivedOutsourceCount = outsourceSources.filter((item) => !awaitingReceipt(item)).length;

  const filteredInbound = pendingInbound.filter((item) =>
    match([
      item.rawMaterialInbound?.inboundNo,
      item.orderNo,
      item.purchase_order_no,
      item.supplier?.name,
      item.material_name,
    ]),
  );
  const filteredOutsource = pendingOutsource.filter((item) =>
    match([
      item.logisticsBatch?.batchNo,
      item.orderNo,
      item.supplier?.name,
      item.material_name,
    ]),
  );
  const filteredEntries = entries.filter((item) =>
    match([
      item.payableNo,
      item.orderNo,
      item.supplier_name,
      item.material_name,
      item.purchase_order_no,
      item.source_no,
      item.sourceNoSnapshot,
    ]),
  );
  const filteredReconciliations = reconciliations.filter((item) =>
    match([
      item.reconciliationNo,
      item.supplier?.name,
      item.orderNo,
      item.flow?.order_nos.join("、"),
      item.flow?.purchase_order_nos.join("、"),
      item.purchaseOrder?.purchaseOrderNo,
      item.flow?.material_names.join("、"),
    ]),
  );

  const hasLedgerFilter = Boolean(ledgerFilter.trim());
  const ledgerMatch = (entry: PayableEntry) =>
    !hasLedgerFilter ||
    fuzzyMatch(ledgerFilter, [
      entry.payableNo,
      entry.orderNo,
      entry.purchase_order_no,
      entry.supplier_name,
      entry.material_name,
      entry.sourceNoSnapshot,
      entry.subject_name,
      entry.subject?.name,
    ]);

  const scopedEntries = filteredEntries.filter(
    (item) => withinDateRange(item.confirmationDate, dateFrom, dateTo) && ledgerMatch(item),
  );
  const paymentTally = paymentCounts(scopedEntries);
  const ledgerEntries =
    payment === "all"
      ? scopedEntries
      : scopedEntries.filter((entry) => paymentBucket(entry.status) === payment);

  const pendingSourceCount = pendingInbound.length + pendingOutsource.length;
  const draftEntries = entries.filter(isDraft);
  const draftTotal = sumPayableEntryAmounts(draftEntries);
  const confirmedCount = entries.filter((entry) =>
    ["confirmed", "partially_paid", "paid"].includes(entry.status),
  ).length;
  const readyToConfirm = reconciliations.reduce(
    (sum, item) => sum + (item.flow?.can_confirm_payables ? item.flow.draft_count : 0),
    0,
  );

  const pendingEntries = filteredEntries.filter((entry) => entry.status === "draft" && !entry.reconciliation);
  const coveredDrafts = entries.filter((entry) => entry.status === "draft" && entry.reconciliation);
  const pendingTotal = sumPayableEntryAmounts(pendingEntries);

  // 锚点从全量已选可核销应付提取：即使已选行因搜索/筛选暂时不在当前可见 ledgerEntries 中，单供应商+单币种约束依然生效。
  const allSelectedSettleable = entries.filter((entry) => isSettleable(entry) && selected.includes(entry.id));
  const settleAnchor = settleAnchorOf(allSelectedSettleable.map(mergePayableOf));
  const selectAllAnchor = settleAnchor ?? settleAnchorOf(ledgerEntries.filter(isSettleable).map(mergePayableOf));

  const selectableIds = ledgerEntries
    .filter((entry) => {
      if (isDraft(entry)) return true;
      if (!isSettleable(entry)) return false;
      return (
        !selectAllAnchor ||
        settleLockReasons(selectAllAnchor, {
          supplierId: entry.supplierId,
          currency: entry.currency,
        }).length === 0
      );
    })
    .map((entry) => entry.id);

  const selectedDrafts = ledgerEntries.filter((entry) => isDraft(entry) && selected.includes(entry.id));
  const selectedSettleable = ledgerEntries.filter((entry) => isSettleable(entry) && selected.includes(entry.id));
  const mergeRows = selectedSettleable.map(mergePayableOf);
  const selectedOtherEntries = ledgerEntries.filter(
    (entry) => selected.includes(entry.id) && entry.sourceType === "other",
  );
  const deletableOtherEntries = selectedOtherEntries.filter((entry) => !deleteLockReason(entry));
  const blockedOtherEntries = selectedOtherEntries.filter((entry) => deleteLockReason(entry));
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selected.includes(id));

  return {
    pendingInbound,
    pendingOutsource,
    receivedInboundCount,
    receivedOutsourceCount,
    filteredInbound,
    filteredOutsource,
    filteredReconciliations,
    paymentTally,
    ledgerEntries,
    pendingSourceCount,
    draftEntries,
    draftTotal,
    confirmedCount,
    readyToConfirm,
    pendingEntries,
    coveredDrafts,
    pendingTotal,
    selectableIds,
    selectedDrafts,
    mergeRows,
    deletableOtherEntries,
    blockedOtherEntries,
    settleAnchor,
    allSelected,
  };
}
