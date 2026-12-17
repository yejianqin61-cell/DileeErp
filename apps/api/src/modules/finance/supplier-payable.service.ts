import { Injectable, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import { CurrencyService } from "../../platform/currency/currency.service";
import { PrismaService } from "../../platform/database/prisma.service";
import { CashFlowService } from "./cash-flow.service";
import type { LedgerFilter } from "./ledger-filter";
import { otherPayableTemplateWorkbook } from "./other-payable-import";
import {
  batchConfirmSupplierPayables,
  confirmSupplierPayable,
  reaccrueSupplierPayable,
  reopenSupplierPayable,
  reverseSupplierPayable,
  type PayableConfirmOptions,
} from "./supplier-payable-accrual.helper";
import { sourceType } from "./supplier-payable.domain";
import {
  generatePayableNo,
  normalizePayableInvoiceType,
  PAYABLE_INVOICE_TYPES,
  parsePayableConfirmationDate,
  parsePayableTaxRate,
  parsePositivePayableDecimal,
  payableInvalid,
  payableNotFound,
  resolvePayableInvoice,
  type AccrualStatus,
  type PayableInvoiceType,
  type ResolvedPayableInvoice,
} from "./supplier-payable-invoice.helper";
import {
  batchRemoveOtherPayables,
  createOtherPayable,
  importOtherPayables,
  OTHER_PAYABLE_BATCH_DELETE_MAX,
  removeOtherPayable,
  type OtherPayableImportResult,
  type UploadedWorkbook,
} from "./supplier-payable-other.helper";
import {
  computePayableAllocationBalance,
  getSupplierPayableDetail,
  listSupplierPayables,
  refreshPayableAllocationStatus,
  summarizeOrderPayables,
} from "./supplier-payable-projection.helper";
import { VoucherService } from "./voucher.service";

export {
  OTHER_PAYABLE_BATCH_DELETE_MAX,
  PAYABLE_INVOICE_TYPES,
  normalizePayableInvoiceType,
  parsePayableTaxRate,
  resolvePayableInvoice,
};
export type {
  AccrualStatus,
  OtherPayableImportResult,
  PayableConfirmOptions,
  PayableInvoiceType,
  ResolvedPayableInvoice,
};

type SourceType = "raw_material_inbound" | "purchase_receipt" | "outsource_receipt";

export type PayableEntryInput = {
  source_type: SourceType;
  source_id: string;
  amount?: string;
  amount_reason?: string;
  confirmation_date?: string;
  attachment?: unknown[];
  remark?: string;
  invoice_type?: string | null;
};

@Injectable()
export class SupplierPayableService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly cashFlow: CashFlowService,
    @Optional() private readonly currencies?: CurrencyService,
    @Optional() private readonly vouchers?: VoucherService,
  ) {}

  private get accruals(): VoucherService {
    if (!this.vouchers) {
      throw new Error("VoucherService 未注入：确认应付必须能挂账（见 finance.module.ts 的 providers）");
    }
    return this.vouchers;
  }

  private accrualDeps() {
    return {
      prisma: this.prisma,
      audit: this.audit,
      cashFlow: this.cashFlow,
      getAccruals: () => this.accruals,
    };
  }

  async list(orderNo?: string, supplierId?: string, status?: string, filter: LedgerFilter = {}) {
    return listSupplierPayables(this.prisma, orderNo, supplierId, status, filter);
  }

  async get(id: string) {
    return getSupplierPayableDetail(this.prisma, id);
  }

  async createFromSource(input: PayableEntryInput, user: CurrentUser) {
    sourceType(input.source_type);
    if (input.source_type === "purchase_receipt") {
      throw payableInvalid(
        "PURCHASE_RECEIPT_PAYABLE_DISABLED",
        "到货单不是可接收应付来源，请以原料入库过账来源为准",
      );
    }
    const row = await this.prisma.$transaction(async (tx) => {
      if (input.source_type === "outsource_receipt") {
        await tx.$queryRaw`SELECT id FROM outsource_payable_sources WHERE id = ${input.source_id}::uuid FOR UPDATE`;
      } else {
        await tx.$queryRaw`SELECT id FROM payable_sources WHERE id = ${input.source_id}::uuid FOR UPDATE`;
      }
      const refs = await this.loadSource(input.source_type, input.source_id, tx);
      const existing =
        input.source_type === "outsource_receipt"
          ? await tx.supplierPayableEntry.findUnique({
              where: { outsourcePayableSourceId: input.source_id },
            })
          : await tx.supplierPayableEntry.findUnique({
              where: { payableSourceId: input.source_id },
            });
      const entry = existing
        ? existing.deletedAt
          ? await this.restoreEntryFromSource(tx, existing.id, input, refs, user)
          : existing
        : await this.createEntryFromSource(tx, input, refs, user);
      await this.markSourceReceived(tx, input.source_type, input.source_id, user);
      return entry;
    });
    await this.audit.recordWithOrderNo(
      "supplier_payable.create",
      "supplier_payable_entry",
      row.orderNo ?? "",
      user.id,
      row.id,
      {
        payable_no: row.payableNo,
        source_type: row.sourceType,
        source_id: input.source_id,
        amount: row.amount.toString(),
      },
    );
    return row;
  }

  private buildSourceEntryPayload(
    input: PayableEntryInput,
    refs: Awaited<ReturnType<SupplierPayableService["loadSource"]>>,
  ) {
    const refAmount = new Prisma.Decimal(refs.amount);
    const amount = input.amount
      ? parsePositivePayableDecimal(input.amount, "INVALID_PAYABLE_AMOUNT")
      : refAmount;
    if (!amount.eq(refAmount) && !input.amount_reason?.trim()) {
      throw payableInvalid("PAYABLE_AMOUNT_REASON_REQUIRED", "覆盖应付金额必须填写原因");
    }
    return {
      orderNo: refs.orderNo,
      supplierId: refs.supplierId,
      sourceType: input.source_type,
      purchaseOrderId: refs.purchaseOrderId,
      purchaseOrderItemId: refs.purchaseOrderItemId,
      outsourceLogisticsBatchId: refs.outsourceLogisticsBatchId,
      sourceNoSnapshot: refs.sourceNo,
      quantity: refs.quantity,
      unitPrice: refs.unitPrice,
      taxRate: refs.taxRate,
      invoiceType: normalizePayableInvoiceType(input.invoice_type),
      amount,
      currency: refs.currency,
      confirmationDate: input.confirmation_date
        ? parsePayableConfirmationDate(input.confirmation_date)
        : new Date(),
      attachment: (input.attachment ?? []) as Prisma.InputJsonValue,
      remark: input.remark !== undefined ? input.remark.slice(0, 1000) : undefined,
    };
  }

  private createEntryFromSource(
    tx: Prisma.TransactionClient,
    input: PayableEntryInput,
    refs: Awaited<ReturnType<SupplierPayableService["loadSource"]>>,
    user: CurrentUser,
  ) {
    const payload = this.buildSourceEntryPayload(input, refs);
    return tx.supplierPayableEntry.create({
      data: {
        payableNo: generatePayableNo("AP"),
        ...payload,
        payableSourceId: ["raw_material_inbound", "purchase_receipt"].includes(input.source_type)
          ? input.source_id
          : undefined,
        outsourcePayableSourceId:
          input.source_type === "outsource_receipt" ? input.source_id : undefined,
        ...this.audit.create(user),
      },
    });
  }

  private restoreEntryFromSource(
    tx: Prisma.TransactionClient,
    existingId: string,
    input: PayableEntryInput,
    refs: Awaited<ReturnType<SupplierPayableService["loadSource"]>>,
    user: CurrentUser,
  ) {
    const payload = this.buildSourceEntryPayload(input, refs);
    return tx.supplierPayableEntry.update({
      where: { id: existingId },
      data: {
        ...payload,
        status: "draft",
        remark: input.remark !== undefined ? input.remark.slice(0, 1000) : null,
        deletedAt: null,
        deletedBy: null,
        ...this.audit.update(user),
      },
    });
  }

  private async markSourceReceived(
    tx: Prisma.TransactionClient,
    type: SourceType,
    sourceId: string,
    user: CurrentUser,
  ) {
    const data = { status: "received", ...this.audit.update(user) };
    if (type === "outsource_receipt") {
      await tx.outsourcePayableSource.updateMany({
        where: { id: sourceId, status: { not: "voided" } },
        data,
      });
    } else {
      await tx.payableSource.updateMany({
        where: { id: sourceId, status: { not: "voided" } },
        data,
      });
    }
  }

  async confirm(id: string, user: CurrentUser, options: PayableConfirmOptions = {}) {
    return confirmSupplierPayable(this.accrualDeps(), id, user, options);
  }

  async batchConfirm(ids: string[], user: CurrentUser, options: PayableConfirmOptions = {}) {
    return batchConfirmSupplierPayables(this.accrualDeps(), ids, user, options);
  }

  async updateDraft(
    id: string,
    input: {
      amount?: string;
      confirmation_date?: string;
      currency?: string;
      remark?: string;
      invoice_type?: string | null;
      tax_rate?: string | null;
    },
    user: CurrentUser,
  ) {
    if (input.currency !== undefined) {
      await this.currencies?.assertSupported(input.currency, "应付币种");
    }
    let invoiceAudit: {
      invoice_type: string | null;
      tax_rate: string | null;
      tax_rate_raw: string | null;
      ignored_tax_rate: string | null;
    } | null = null;
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM supplier_payable_entries WHERE id = ${id}::uuid FOR UPDATE`;
      const current = await tx.supplierPayableEntry.findFirst({ where: { id, deletedAt: null } });
      if (!current) throw payableNotFound("SUPPLIER_PAYABLE_NOT_FOUND", "应付确认不存在");
      const touchingInvoice = input.invoice_type !== undefined || input.tax_rate !== undefined;
      if (touchingInvoice && current.status !== "draft") {
        throw payableInvalid(
          "INVOICE_TYPE_LOCKED",
          "发票类型/税率只能在草稿上改；已确认的应付请先红冲挂账凭证，再回退草稿",
        );
      }
      if (current.status !== "draft") {
        throw payableInvalid("SUPPLIER_PAYABLE_NOT_EDITABLE", "只有草稿应付可以编辑");
      }
      const amount =
        input.amount === undefined
          ? current.amount
          : parsePositivePayableDecimal(input.amount, "INVALID_PAYABLE_AMOUNT");
      const data: Prisma.SupplierPayableEntryUpdateInput = {
        amount,
        confirmationDate: input.confirmation_date
          ? parsePayableConfirmationDate(input.confirmation_date)
          : current.confirmationDate,
        currency: input.currency ?? current.currency,
        remark: input.remark ?? current.remark,
        ...this.audit.update(user),
      };
      if (touchingInvoice) {
        const nextType =
          input.invoice_type === undefined
            ? normalizePayableInvoiceType(current.invoiceType)
            : normalizePayableInvoiceType(input.invoice_type);
        let nextTaxRate: Prisma.Decimal | null = current.taxRate ?? null;
        let taxRateRaw: string | null = null;
        let ignoredTaxRate: string | null = null;
        if (nextType === "special") {
          const parsed = parsePayableTaxRate(
            input.tax_rate !== undefined ? input.tax_rate : current.taxRate,
          );
          if (parsed.invalid || !parsed.value) {
            throw payableInvalid(
              "INVALID_TAX_RATE",
              "专票税率必须是 0~1 的小数（或 >1 的百分数，如 13），不能为空",
              [
                {
                  tax_rate_raw: parsed.raw,
                  tax_rate_normalized: parsed.value?.toString() ?? null,
                },
              ],
            );
          }
          nextTaxRate = parsed.value;
          taxRateRaw = parsed.raw;
        } else if (input.tax_rate !== undefined) {
          ignoredTaxRate = parsePayableTaxRate(input.tax_rate).raw;
        }
        data.invoiceType = nextType;
        data.taxRate = nextType === "special" ? nextTaxRate : new Prisma.Decimal(0);
        invoiceAudit = {
          invoice_type: nextType,
          tax_rate: nextType === "special" ? (nextTaxRate?.toFixed(4) ?? null) : null,
          tax_rate_raw: taxRateRaw,
          ignored_tax_rate: ignoredTaxRate,
        };
      }
      return tx.supplierPayableEntry.update({ where: { id }, data });
    });
    await this.audit.recordWithOrderNo(
      "supplier_payable.update",
      "supplier_payable_entry",
      row.orderNo ?? "",
      user.id,
      id,
      { amount: row.amount.toString(), ...(invoiceAudit ?? {}) },
    );
    return row;
  }

  async reopen(id: string, reason: string, user: CurrentUser) {
    return reopenSupplierPayable(this.accrualDeps(), id, reason, user);
  }

  async reverse(id: string, reason: string, user: CurrentUser) {
    return reverseSupplierPayable(this.accrualDeps(), id, reason, user);
  }

  async reaccrue(id: string, user: CurrentUser, reason?: string) {
    return reaccrueSupplierPayable(this.accrualDeps(), id, user, reason);
  }

  async removeOther(id: string, reason: string, user: CurrentUser) {
    return removeOtherPayable(this.accrualDeps(), id, reason, user);
  }

  async batchRemoveOther(ids: readonly string[], reason: string, user: CurrentUser) {
    return batchRemoveOtherPayables(
      this.prisma,
      (id) => this.removeOther(id, reason, user),
      ids,
      reason,
    );
  }

  async allocationBalance(
    id: string,
    client: PrismaService | Prisma.TransactionClient = this.prisma,
  ) {
    return computePayableAllocationBalance(client, id);
  }

  async refreshStatus(client: Prisma.TransactionClient, id: string, user: CurrentUser) {
    return refreshPayableAllocationStatus(client, this.audit, id, user);
  }

  async orderSummary(orderNo: string) {
    return summarizeOrderPayables(this.prisma, orderNo);
  }

  async createOther(
    input: {
      supplier_id: string;
      amount: string;
      currency: string;
      description: string;
      confirmation_date?: string;
      subject_id?: string;
      invoice_type?: string | null;
      tax_rate?: string | null;
      attachment?: unknown[];
      remark?: string;
    },
    user: CurrentUser,
  ) {
    return createOtherPayable(
      {
        prisma: this.prisma,
        audit: this.audit,
        cashFlow: this.cashFlow,
        currencies: this.currencies,
      },
      input,
      user,
    );
  }

  otherImportTemplate() {
    return otherPayableTemplateWorkbook();
  }

  async importOther(
    file: UploadedWorkbook | undefined,
    user: CurrentUser,
  ): Promise<OtherPayableImportResult> {
    return importOtherPayables(this.prisma, this.audit, file, user);
  }

  private async loadSource(
    type: SourceType,
    id: string,
    client: PrismaService | Prisma.TransactionClient = this.prisma,
  ) {
    if (type === "raw_material_inbound" || type === "purchase_receipt") {
      const row = await client.payableSource.findFirst({
        where: {
          id,
          status: { not: "voided" },
          ...(type === "raw_material_inbound"
            ? { rawMaterialInbound: { deletedAt: null } }
            : { purchaseReceipt: { deletedAt: null } }),
        },
        include: { rawMaterialInbound: true, purchaseReceipt: true },
      });
      const sourceDocDeleted =
        type === "raw_material_inbound"
          ? !row?.rawMaterialInbound || Boolean(row.rawMaterialInbound.deletedAt)
          : !row?.purchaseReceipt || Boolean(row.purchaseReceipt.deletedAt);
      if (!row || sourceDocDeleted) {
        throw payableNotFound("PAYABLE_SOURCE_NOT_FOUND", "原料入库应付来源不存在或已作废");
      }
      const extensionData = (row.purchaseReceipt?.extensionData ?? {}) as {
        batch_sequence?: number;
      };
      return {
        orderNo: row.orderNo,
        supplierId: row.supplierId,
        sourceNo: row.rawMaterialInbound?.inboundNo ?? row.purchaseReceipt?.receiptNo ?? row.id,
        batchSequence: extensionData.batch_sequence ?? null,
        quantity: row.quantity,
        unitPrice: row.unitPrice,
        taxRate: row.taxRate,
        amount: row.amount,
        currency: row.currency,
        purchaseOrderId: row.purchaseOrderId,
        purchaseOrderItemId: row.purchaseOrderItemId,
        outsourceLogisticsBatchId: null,
      };
    }
    const row = await client.outsourcePayableSource.findFirst({
      where: {
        id,
        deletedAt: null,
        status: { not: "voided" },
        outsourceReceipt: { deletedAt: null },
      },
      include: { logisticsBatch: true, outsourceReceipt: true },
    });
    if (
      !row ||
      Boolean((row as { deletedAt?: Date | null }).deletedAt) ||
      Boolean((row.outsourceReceipt as { deletedAt?: Date | null } | null)?.deletedAt) ||
      (row.outsourceReceipt as { status?: string } | null)?.status === "reversed" ||
      Boolean((row.logisticsBatch as { deletedAt?: Date | null } | null)?.deletedAt)
    ) {
      throw payableNotFound("PAYABLE_SOURCE_NOT_FOUND", "外加工应付来源不存在或已作废");
    }
    return {
      orderNo: row.orderNo,
      supplierId: row.supplierId,
      sourceNo: `${row.logisticsBatch.batchNo}/${row.outsourceReceipt.id.slice(0, 8)}`,
      quantity: row.quantity,
      unitPrice: row.unitPrice,
      taxRate: row.taxRate,
      amount: row.amount,
      currency: row.currency,
      purchaseOrderId: row.purchaseOrderId,
      purchaseOrderItemId: row.purchaseOrderItemId,
      outsourceLogisticsBatchId: row.logisticsBatchId,
    };
  }
}
