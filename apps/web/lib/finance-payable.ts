import type { ActionField } from "../components/ui/action-dialog";
import type { AuditRow } from "../components/data/audit-columns";
import type { MergePayable } from "../components/finance/payable-merge-payment-dialog";
import { ApiClientError } from "./api-client";

export const SUBJECT_CLEAR = "__no_subject__";

export type Reference = {
  id: string;
  name: string;
  supplierCode?: string;
  orderNo?: string;
};

export type SupplierRef = {
  id: string;
  name: string;
  supplierCode: string | null;
};

export type BankRef = {
  id: string;
  bankCode: string;
  bankName: string;
  accountName: string;
  accountNumber: string;
  currency: string;
  isActive: boolean;
  swiftCode: string | null;
  remark: string | null;
};

export type SourcePayableLink = {
  id: string;
  payableNo: string;
  status: string;
};

export type PayableSource = AuditRow & {
  id: string;
  orderNo: string;
  quantity: string;
  unitPrice: string;
  taxRate: string | null;
  amount: string;
  currency: string;
  status: string;
  qcResult: string | null;
  actualInboundQuantity: string | null;
  acceptedQuantity: string | null;
  conditionalQuantity: string | null;
  rejectedQuantity: string | null;
  settlementUnitPrice: string | null;
  settlementTotalAmount: string | null;
  settlementAmountReason: string | null;
  createdAt: string;
  purchase_order_no?: string | null;
  batch_sequence?: number | null;
  material_name?: string | null;
  material_code?: string | null;
  material_specification?: string | null;
  material_color?: string | null;
  unit_name?: string | null;
  payable_entry?: SourcePayableLink | null;
  rawMaterialInbound?: { inboundNo: string; status?: string } | null;
  purchaseReceipt?: { receiptNo: string } | null;
  purchaseOrder?: { purchaseOrderNo: string } | null;
  supplier?: SupplierRef | null;
};

export type OutsourcePayableSource = AuditRow & {
  id: string;
  orderNo: string;
  quantity: string;
  unitPrice: string;
  taxRate: string | null;
  amount: string;
  currency: string;
  status: string;
  createdAt: string;
  material_name?: string | null;
  material_code?: string | null;
  material_specification?: string | null;
  material_color?: string | null;
  unit_name?: string | null;
  payable_entry?: SourcePayableLink | null;
  purchaseOrder?: { purchaseOrderNo: string } | null;
  logisticsBatch?: { batchNo: string } | null;
  outsourceReceipt?: { id: string; quantity?: string; receivedAt?: string } | null;
  supplier?: SupplierRef | null;
};

export type ReconciliationRef = {
  id: string;
  reconciliation_no: string;
  status: string;
  period_start: string;
  period_end: string;
};

export type SubjectLink = {
  id: string;
  category: string;
  name: string;
};

export type PayableEntry = AuditRow & {
  id: string;
  payableNo: string;
  orderNo: string | null;
  supplierId: string;
  sourceType: string;
  sourceNoSnapshot: string;
  quantity: string;
  unitPrice: string;
  taxRate: string | null;
  amount: string;
  currency: string;
  confirmationDate: string;
  status: string;
  remark: string | null;
  createdAt: string;
  source_no?: string | null;
  purchase_order_no?: string | null;
  batch_sequence?: number | null;
  material_name?: string | null;
  material_code?: string | null;
  material_specification?: string | null;
  material_color?: string | null;
  unit_name?: string | null;
  supplier_name?: string | null;
  supplier_code?: string | null;
  subjectId?: string | null;
  subject?: SubjectLink | null;
  subject_name?: string | null;
  invoice_type?: string | null;
  tax_rate?: string | null;
  amount_net?: string | null;
  tax_amount?: string | null;
  accrual_status?: string | null;
  paid_amount?: string;
  outstanding_amount?: string;
  reconciliation?: ReconciliationRef | null;
  supplier?: SupplierRef | null;
  allocations?: Array<{
    id: string;
    amount: string;
    status: string;
    payment?: {
      id: string;
      paymentNo: string;
      status: string;
      paymentDate: string;
      currency?: string;
    } | null;
  }>;
};

export type SupplierReconciliation = AuditRow & {
  id: string;
  reconciliationNo: string;
  orderNo: string | null;
  supplierId: string;
  periodStart: string;
  periodEnd: string;
  payableAmountSnapshot: string;
  paymentAmountSnapshot: string;
  adjustmentAmountSnapshot: string;
  systemBalance: string;
  externalBalance: string;
  difference: string;
  currency: string;
  status: string;
  resolutionRemark: string | null;
  remark: string | null;
  createdAt: string;
  supplier?: SupplierRef | null;
  purchaseOrder?: { purchaseOrderNo: string } | null;
  bank?: BankRef | null;
  subjectId?: string | null;
  subject?: SubjectLink | null;
  flow?: {
    entry_count: number;
    draft_count: number;
    draft_amount: string;
    can_confirm_payables: boolean;
    order_nos: string[];
    purchase_order_nos: string[];
    material_names: string[];
    material_specifications: string[];
  };
  details?: {
    payable_entries: Array<{
      id: string;
      payableNo: string;
      sourceType: string;
      sourceNoSnapshot: string;
      orderNo: string;
      quantity: string;
      amount: string;
      currency: string;
      status: string;
      confirmationDate: string;
      material_name?: string | null;
      material_specification?: string | null;
      unit_name?: string | null;
      purchase_order_no?: string | null;
    }>;
    draft_entries: Array<{
      id: string;
      payableNo: string;
      amount: string;
      currency: string;
      status: string;
    }>;
    entry_count: number;
    draft_count: number;
    draft_amount: string;
    can_confirm_payables: boolean;
    pending_sources: Array<{
      id: string;
      orderNo: string;
      quantity: string;
      amount: string;
      currency: string;
      source_type: string;
      source_no: string;
    }>;
  };
};

export type PayableDialogState = {
  title: string;
  fields: ActionField[];
  submit: (values: Record<string, string>) => void | Promise<void>;
};

export type ConfirmResult = {
  bank_missing?: boolean;
  amount?: string;
  currency?: string;
  confirmed_amount?: string;
  confirmed_count?: number;
  skipped_count?: number;
  amounts?: Array<{ currency: string; amount: string }>;
  accrual_voucher_id?: string | null;
  accrual_voucher_ids?: string[];
};

export type PayableDetailKind = "source" | "entry" | "reconciliation";

export type BatchDeleteResult = {
  deleted: Array<{
    id: string;
    payable_no: string;
    amount: string;
    currency: string;
    was_confirmed: boolean;
  }>;
  failed: Array<{
    id: string;
    payable_no: string | null;
    code: string;
    message: string;
  }>;
  deleted_count: number;
  failed_count: number;
};

export type OtherPayableImportResult = {
  status: "ok" | "partial" | "failed";
  total: number;
  imported: number;
  successCount: number;
  errorCount: number;
  headerRow: number;
  errors: Array<{ row: number; field?: string; reason: string }>;
  missingColumns: string[];
  ignoredColumns: string[];
  ignoredTrailingRows: number;
  createdSuppliers: Array<{ name: string; supplierCode: string; rows: number }>;
  hints: string[];
};

export const payableMessageOf = (cause: unknown, fallback: string) =>
  cause instanceof ApiClientError ? cause.message : fallback;

export const isCashTransfer = (data: ConfirmResult) => !data.accrual_voucher_id;
export const day = (value: string | null | undefined) => (value ? value.slice(0, 10) : "-");
export const monthOf = (value: string | null | undefined) => (value ? value.slice(0, 7) : "-");
export const monthRange = (month: string): { start: string; end: string } | undefined => {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return undefined;
  return {
    start: `${month}-01`,
    end: new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0))
      .toISOString()
      .slice(0, 10),
  };
};

export const materialText = (item: {
  material_name?: string | null;
  material_code?: string | null;
  material_specification?: string | null;
  material_color?: string | null;
}) => {
  const name = item.material_name ?? item.material_code;
  if (!name) return "-";
  const spec = [item.material_specification, item.material_color].filter(Boolean).join(" / ");
  return spec ? `${name}（${spec}）` : name;
};

export const SOURCE_TYPE_LABELS: Record<string, string> = {
  raw_material_inbound: "原料入库",
  purchase_receipt: "采购到货",
  outsource_receipt: "外加工签收",
  other: "其他应付",
};

export const CONFIRM_ACCRUAL_INFO =
  "确认后生成挂账凭证：借 成本/费用科目、贷 应付账款；钱未支付，付款请用「合并付款」";

export const INVOICE_TYPE_LABELS: Record<string, string> = {
  special: "专票",
  general: "普票",
  none: "无票",
};

export const INVOICE_TYPE_UNSET = "__invoice_unset__";
export const INVOICE_TYPE_OPTIONS = [
  { value: INVOICE_TYPE_UNSET, label: "（未录）" },
  { value: "special", label: "专票" },
  { value: "general", label: "普票" },
  { value: "none", label: "无票" },
];

export const invoiceTypeLabel = (value?: string | null) =>
  value ? (INVOICE_TYPE_LABELS[value] ?? value) : "—";

export const taxRatePercent = (rate?: string | null): string => {
  if (!rate) return "";
  const decimal = Number(rate);
  if (!Number.isFinite(decimal) || decimal <= 0) return "";
  return String(Number((decimal * 100).toFixed(4)));
};

export const taxRateText = (rate?: string | null) => {
  const percent = taxRatePercent(rate);
  return percent ? `${percent}%` : "—";
};

export const commonInvoiceType = (drafts: readonly PayableEntry[]): string | null => {
  const types = [...new Set(drafts.map((draft) => draft.invoice_type ?? null))];
  return types.length === 1 ? types[0] : null;
};

export const commonInvoiceTaxRate = (drafts: readonly PayableEntry[]): string | null => {
  const rates = [...new Set(drafts.map((draft) => draft.tax_rate ?? null))];
  return rates.length === 1 ? rates[0] : null;
};

export const commonDraftSubjectId = (drafts: readonly PayableEntry[]): string | undefined => {
  const ids = [...new Set(drafts.map((draft) => draft.subjectId ?? null))];
  return ids.length === 1 && ids[0] ? ids[0] : undefined;
};

export const INVALID_TAX_RATE_HINT =
  "专票必须填写有效税率（0~1 的小数，或 >1 的百分数，如 13）——INVALID_TAX_RATE";

export function invoicePayloadOf(
  values: Record<string, string>,
): { error: string } | { invoice_type?: string; tax_rate?: string } {
  const raw = (values.invoice_type ?? "").trim();
  const invoiceType = raw === INVOICE_TYPE_UNSET || raw === "" ? null : raw;
  const rate = (values.tax_rate ?? "").trim();
  if (invoiceType === "special") {
    if (!rate || !/^\d+(?:\.\d+)?$/.test(rate) || Number(rate) <= 0) {
      return { error: INVALID_TAX_RATE_HINT };
    }
    return { invoice_type: invoiceType, tax_rate: rate };
  }
  return invoiceType ? { invoice_type: invoiceType } : {};
}

export function invoiceEditPayloadOf(
  values: Record<string, string>,
): { error: string } | { invoice_type: string | null; tax_rate?: string } {
  const raw = (values.invoice_type ?? "").trim();
  const invoiceType = raw === INVOICE_TYPE_UNSET || raw === "" ? null : raw;
  const rate = (values.tax_rate ?? "").trim();
  if (invoiceType === "special") {
    if (!rate || !/^\d+(?:\.\d+)?$/.test(rate) || Number(rate) <= 0) {
      return { error: INVALID_TAX_RATE_HINT };
    }
    return { invoice_type: invoiceType, tax_rate: rate };
  }
  return { invoice_type: invoiceType };
}

export function invoiceFields({
  type,
  rate,
  note,
}: {
  type?: string | null;
  rate?: string | null;
  note?: string;
}): ActionField[] {
  const fields: ActionField[] = [
    {
      name: "invoice_type",
      label: "发票类型（未录 = 不拆进项税）",
      type: "select",
      options: INVOICE_TYPE_OPTIONS,
      defaultValue: type ?? INVOICE_TYPE_UNSET,
    },
    {
      name: "tax_rate",
      label: "税率（%，专票必填）",
      type: "text",
      defaultValue: taxRatePercent(rate),
      placeholder: "如 13；普票 / 无票可留空",
    },
  ];
  if (note) fields.push({ name: "invoice_note", label: note, type: "info" });
  return fields;
}

export function deleteLockReason(entry: PayableEntry): string {
  if (entry.sourceType !== "other") {
    return "不是「其他应付」（原料入库 / 外加工签收形成的应付要冲销）";
  }
  if (entry.reconciliation) {
    return `已纳入对账单 ${entry.reconciliation.reconciliation_no}（要先删那张对账单）`;
  }
  if (!["draft", "confirmed"].includes(entry.status)) {
    return "已付款核销（要先冲销那些付款）";
  }
  return "";
}

export const awaitingReceipt = (item: {
  payable_entry?: SourcePayableLink | null;
  status: string;
}) => !item.payable_entry && item.status === "pending_finance";

export const isDraft = (entry: PayableEntry) => entry.status === "draft";

export const mergePayableOf = (entry: PayableEntry): MergePayable => ({
  id: entry.id,
  payableNo: entry.payableNo,
  orderNo: entry.orderNo,
  supplierId: entry.supplierId,
  supplierName: entry.supplier_name ?? entry.supplier?.name ?? entry.supplierId,
  currency: entry.currency,
  amount: entry.amount,
  outstanding: entry.outstanding_amount ?? entry.amount,
});

export const PAYABLE_COLUMN_WIDTH = {
  inboundNo: "8%",
  inboundOrderNo: "8%",
  inboundPurchaseOrder: "8%",
  inboundBatch: "7%",
  inboundSupplier: "8%",
  inboundMaterial: "8%",
  inboundQuantity: "7%",
  inboundUnitPrice: "7%",
  inboundAmount: "8%",
  inboundStatus: "7%",
  inboundActions: "8%",

  outsourceBatch: "7%",
  outsourceReceipt: "7%",
  outsourceOrderNo: "8%",
  outsourcePurchaseOrder: "8%",
  outsourceSupplier: "8%",
  outsourceMaterial: "8%",
  outsourceQuantity: "7%",
  outsourceUnitPrice: "7%",
  outsourceAmount: "8%",
  outsourceStatus: "8%",
  outsourceActions: "8%",

  pendingSupplier: "8%",
  pendingPayableNo: "8%",
  pendingMonth: "6%",
  pendingSourceNo: "8%",
  pendingOrderNo: "8%",
  pendingPurchaseOrder: "8%",
  pendingMaterial: "8%",
  pendingSpecification: "7%",
  pendingAmount: "8%",
  pendingConfirmationDate: "6%",
  pendingActions: "9%",

  reconNo: "8%",
  reconSupplier: "8%",
  reconOrderNo: "7%",
  reconPurchaseOrder: "7%",
  reconMaterial: "7%",
  reconSpecification: "6%",
  reconPeriod: "7%",
  reconDraftEntries: "7%",
  reconPayable: "8%",
  reconPaid: "8%",
  reconSystem: "6%",
  reconExternal: "6%",
  reconDifference: "6%",
  reconBank: "7%",
  reconSubject: "6%",
  reconStatus: "7%",
  reconActions: "8%",

  ledgerSelect: "3%",
  ledgerPayableNo: "8%",
  ledgerSourceNo: "5%",
  ledgerSourceType: "6%",
  ledgerOrderNo: "6%",
  ledgerSupplier: "7%",
  ledgerMaterial: "7%",
  ledgerAmount: "8%",
  ledgerOutstanding: "8%",
  ledgerConfirmationDate: "6%",
  ledgerStatus: "6%",
  ledgerInvoiceType: "6%",
  ledgerActions: "8%",

  allocationPaymentNo: "25%",
  allocationDate: "25%",
  allocationStatus: "25%",
  allocationAmount: "25%",

  detailPayableNo: "14%",
  detailMaterial: "14%",
  detailSpecification: "11%",
  detailPurchaseOrder: "12%",
  detailSourceNo: "12%",
  detailOrderNo: "12%",
  detailAmount: "14%",
  detailStatus: "11%",

  detailPendingSourceNo: "25%",
  detailPendingOrderNo: "25%",
  detailPendingQuantity: "25%",
  detailPendingAmount: "25%",

  importErrorRow: "12%",
  importErrorField: "18%",
  importErrorReason: "70%",
} as const;
