import type { ActionField } from "../components/ui/action-dialog";
import type { AuditRow } from "../components/data/audit-columns";
import { ApiClientError } from "./api-client";
import { formatSlipAmount, parseSlipAmount } from "./finance-slip";

export const BANK_CLEAR = "__no_bank__";
export const SUBJECT_CLEAR = "__no_subject__";

export const CONFIRM_ACCRUAL_INFO =
  "确认后生成挂账凭证：借 应收账款、贷 收入；钱未到账，收款请用「合并收款」";

export const CUSTOMER_PAYMENTS_PATH = "/finance/customer-payments";
export const SETTLEABLE_STATUSES = ["confirmed", "partially_paid"] as const;

export type Reference = {
  id: string;
  name: string;
  customerCode?: string;
  orderNo?: string;
};

export type CustomerRef = {
  id: string;
  name: string;
  customerCode: string | null;
};

export type BankRef = {
  id: string;
  bankCode: string;
  bankName: string;
  accountName: string;
  accountNumber: string;
  currency: string;
  isActive: boolean;
};

export type BankLink = {
  id: string;
  bankName: string;
  accountNumber: string;
} | null;

export type SubjectLink = {
  id: string;
  category: string;
  name: string;
};

export type SourceAllocation = {
  id: string;
  amount: string;
  status: string;
  payment?: {
    id: string;
    paymentNo: string;
    status: string;
    paymentDate: string;
    amount?: string;
    currency?: string;
  } | null;
};

export type ReconciliationRef = {
  id: string;
  reconciliation_no: string;
  status: string;
  period_start: string;
  period_end: string;
};

export type ReceivableSource = AuditRow & {
  id: string;
  sourceNo: string;
  orderNo: string;
  customerId: string;
  outboundId: string;
  orphaned?: boolean;
  quantity: string;
  unit: string;
  unitPrice: string | null;
  taxRate: string | null;
  amount: string;
  currency: string;
  amountReason: string | null;
  status: string;
  dueDate: string | null;
  invoiceNo: string | null;
  invoiceDate: string | null;
  signedAtSnapshot: string | null;
  remark: string | null;
  createdAt: string;
  customer_name: string | null;
  customer_code: string | null;
  outbound_no: string | null;
  product_name: string | null;
  product_specification: string | null;
  allocated_amount: string;
  outstanding_amount: string;
  accrual_status?: string | null;
  reconciliation?: ReconciliationRef | null;
  customer?: CustomerRef | null;
  outbound?: {
    outboundNo: string;
    status: string;
    productNameSnapshot: string | null;
    productSpecificationSnapshot: string | null;
    signedAt: string | null;
    shipmentDate: string | null;
  } | null;
  allocations?: SourceAllocation[];
};

export type ReconciliationEntry = ReceivableSource;

export type Reconciliation = AuditRow & {
  id: string;
  reconciliationNo: string;
  orderNo: string | null;
  customerId: string;
  periodStart: string;
  periodEnd: string;
  receivableAmountSnapshot: string;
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
  bankId?: string | null;
  bank?: BankLink;
  subjectId?: string | null;
  subject?: SubjectLink | null;
  customer?: CustomerRef | null;
  status_label?: string;
  orphaned?: boolean;
  flow?: {
    entry_count: number;
    draft_count: number;
    draft_amount: string;
    can_confirm_receivables: boolean;
    order_nos: string[];
    product_names: string[];
    product_specifications: string[];
  };
  details?: {
    entries: ReconciliationEntry[];
    draft_entries: ReconciliationEntry[];
    entry_count: number;
    draft_count: number;
    draft_amount: string;
    can_confirm_receivables: boolean;
  };
};

export type ReceivableDialogState = {
  title: string;
  fields: ActionField[];
  submit: (values: Record<string, string>) => void | Promise<void>;
};

export type ConfirmResult = {
  bank_missing?: boolean;
  amount?: string;
  currency?: string;
  count?: number;
  confirmed_amount?: string;
  confirmed_count?: number;
  skipped_count?: number;
  amounts?: Array<{ currency: string; amount: string }>;
};

export type MergeReceivable = {
  id: string;
  sourceNo: string;
  orderNo: string | null;
  customerId: string;
  customerName: string;
  currency: string;
  amount: string;
  outstanding: string;
};

export type ReceiptAnchor = {
  customerId: string;
  customerName: string;
  currency: string;
};

export type ReceivableDetailKind = "source" | "reconciliation";

export const receivableMessageOf = (cause: unknown, fallback: string) =>
  cause instanceof ApiClientError ? cause.message : fallback;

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

export const settleableSource = (
  source: Pick<ReceivableSource, "status" | "outstanding_amount">,
): boolean =>
  (SETTLEABLE_STATUSES as readonly string[]).includes(source.status) &&
  parseSlipAmount(source.outstanding_amount ?? "") !== null;

export const mergeReceivableOf = (source: ReceivableSource): MergeReceivable => ({
  id: source.id,
  sourceNo: source.sourceNo,
  orderNo: source.orderNo,
  customerId: source.customerId,
  customerName: source.customer_name ?? source.customer_code ?? source.customerId,
  currency: source.currency,
  amount: source.amount,
  outstanding: source.outstanding_amount,
});

export const receiptAnchorOf = (rows: readonly MergeReceivable[]): ReceiptAnchor | null =>
  rows[0]
    ? {
        customerId: rows[0].customerId,
        customerName: rows[0].customerName,
        currency: rows[0].currency,
      }
    : null;

export const receiptLockReasons = (
  anchor: ReceiptAnchor,
  row: Pick<MergeReceivable, "customerId" | "currency">,
): string[] => {
  const reasons: string[] = [];
  if (row.currency !== anchor.currency) {
    reasons.push(`不能与已选的 ${anchor.currency} 应收合并在一次收款里（金额不跨币种合计）`);
  }
  if (row.customerId !== anchor.customerId) {
    reasons.push(`不能与「${anchor.customerName}」的应收合并在一次收款里（一张收款单只对一个客户）`);
  }
  return reasons;
};

export const receiptAllocationTotal = (rows: readonly MergeReceivable[]): string => {
  let units = 0n;
  for (const row of rows) units += parseSlipAmount(row.outstanding) ?? 0n;
  return formatSlipAmount(units);
};

export const newReceiptIdempotencyKey = () =>
  `web-customer-payment-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export const RECEIVABLE_COLUMN_WIDTH = {
  sourceNo: "9%",
  orderNo: "9%",
  customer: "10%",
  outbound: "8%",
  product: "11%",
  quantity: "6%",
  amount: "10%",
  outstanding: "8%",
  status: "5%",
  sourceActions: "8%",

  selection: "4%",
  ledgerSourceNo: "10%",
  ledgerOrderNo: "10%",
  ledgerCustomer: "12%",
  ledgerAmount: "13%",
  ledgerDue: "11%",
  ledgerStatus: "8%",
  ledgerActions: "16%",

  reconciliationNo: "6%",
  reconciliationCustomer: "6%",
  reconciliationOrder: "6%",
  reconciliationProduct: "5%",
  reconciliationSpecification: "5%",
  period: "6%",
  entries: "4%",
  receivable: "6%",
  paid: "6%",
  system: "4%",
  external: "5%",
  difference: "5%",
  bank: "6%",
  subject: "5%",
  reconciliationStatus: "4%",
  reconciliationActions: "5%",

  pendingCustomer: "9%",
  pendingSourceNo: "9%",
  pendingMonth: "7%",
  pendingOrderNo: "9%",
  pendingOutbound: "8%",
  pendingProduct: "9%",
  pendingSpecification: "8%",
  pendingAmount: "10%",
  pendingCreated: "7%",
  pendingActions: "8%",
} as const;
