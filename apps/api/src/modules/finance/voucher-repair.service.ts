import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import { PrismaService } from "../../platform/database/prisma.service";
import { FUND_SUBJECT_BANK, FUND_SUBJECT_CASH, isCashFamilySubject, voucherPeriodFor } from "./voucher.domain";
import { SOURCE_CASH_FLOW, SOURCE_PAYABLE, SOURCE_VOUCHER } from "./voucher-accrual";
import { buildDraftForCashFlowEntry, buildVoucherLineData, ENTRY_INCLUDE, type CashFlowEntryForDraft } from "./voucher-subjects";

type CashTransferRepairTargets = {
  accruals: Array<{ id: string; voucherNo: string; status: string; payableNo: string }>;
  flows: Array<{
    id: string;
    entryNo: string;
    subjectId: string;
    subjectCategory: string;
    subjectLabel: string;
    entry: CashFlowEntryForDraft;
    voucher: { id: string; voucherNo: string; status: string; sourceId: string | null } | null;
    payableNos: string[];
  }>;
  skipped: Array<{ entry_no: string; reason: string }>;
  payableCount: number;
};

function repairSummary(targets: CashTransferRepairTargets) {
  const vouchers = targets.flows.map((flow) => flow.voucher).filter((voucher): voucher is NonNullable<typeof voucher> => Boolean(voucher));
  return {
    payables: targets.payableCount,
    accruals: targets.accruals.length,
    accruals_draft: targets.accruals.filter((accrual) => accrual.status === "draft").length,
    accruals_posted: targets.accruals.filter((accrual) => accrual.status === "posted").length,
    flows: targets.flows.length,
    flows_without_voucher: targets.flows.length - vouchers.length,
    vouchers_draft: vouchers.filter((voucher) => voucher.status === "draft").length,
    vouchers_posted: vouchers.filter((voucher) => voucher.status === "posted").length,
    vouchers_reversed: vouchers.filter((voucher) => voucher.status === "reversed").length,
    skipped: targets.skipped,
  };
}

export type ReverseVoucherFn = (id: string, reason: string, user: CurrentUser) => Promise<unknown>;

/**
 * 凭证历史数据纠正与批量标签刷新执行器（与日常记账生命周期解耦）。
 */
export class VoucherRepairRunner {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly reverseVoucher: ReverseVoucherFn,
  ) {}

  async cashTransferRepairPreview() {
    const targets = await this.buildCashTransferRepair();
    return {
      ...repairSummary(targets),
      targets: targets.flows.map((flow) => ({
        entry_no: flow.entryNo,
        cash_flow_entry_id: flow.id,
        payable_nos: flow.payableNos,
        subject_label: flow.subjectLabel,
        voucher_no: flow.voucher?.voucherNo ?? null,
        voucher_status: flow.voucher?.status ?? null,
      })),
    };
  }

  async repairCashTransferVouchers(user: CurrentUser) {
    const targets = await this.buildCashTransferRepair();
    const before = repairSummary(targets);
    const reason = "资金搬运口径纠正：备用金这类应付的会计科目是资金科目（不挂账），凭证按「借 库存现金（备用金）/贷 银行存款」重记";
    for (const accrual of targets.accruals) {
      if (accrual.status === "draft") {
        await this.prisma.voucher.update({ where: { id: accrual.id }, data: { ...this.audit.softDelete(user) } });
        await this.audit.record("voucher.cash_transfer_repair", "voucher", user.id, accrual.id, {
          action: "delete_draft_accrual",
          voucher_no: accrual.voucherNo,
          payable_no: accrual.payableNo,
          reason,
        });
      } else {
        if (accrual.status === "posted") await this.reverseVoucher(accrual.id, reason, user);
        await this.dropReversalsOf(accrual.id, reason, user);
      }
    }
    let rebuilt = 0;
    let reopened = 0;
    let withoutVoucher = 0;
    for (const flow of targets.flows) {
      await this.prisma.cashFlowEntry.update({ where: { id: flow.id }, data: { subjectId: flow.subjectId, ...this.audit.update(user) } });
      const entry = {
        ...flow.entry,
        subjectId: flow.subjectId,
        subject: { id: flow.subjectId, category: flow.subjectCategory, name: flow.subjectLabel },
      };
      if (!flow.voucher) {
        withoutVoucher += 1;
        continue;
      }
      if (flow.voucher.status === "posted") await this.reverseVoucher(flow.voucher.id, reason, user);
      await this.dropReversalsOf(flow.voucher.id, reason, user);
      const draft = await buildDraftForCashFlowEntry(this.prisma, entry);
      const amount = new Prisma.Decimal(entry.amount);
      const summary = draft.summary;
      const period = voucherPeriodFor(entry.entryDate);
      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM vouchers WHERE id = ${flow.voucher!.id}::uuid FOR UPDATE`;
        await tx.voucherLine.deleteMany({ where: { voucherId: flow.voucher!.id } });
        await tx.voucherLine.createMany({ data: draft.lines.map((line) => buildVoucherLineData(this.audit, flow.voucher!.id, line, flow.id, user)) });
        await tx.voucher.update({
          where: { id: flow.voucher!.id },
          data: {
            status: "draft",
            summary,
            voucherDate: entry.entryDate,
            period,
            currency: entry.currency,
            debitTotal: amount,
            creditTotal: amount,
            ...this.audit.update(user),
          },
        });
      });
      if (flow.voucher.status === "posted") reopened += 1;
      else rebuilt += 1;
      await this.audit.record("voucher.cash_transfer_repair", "voucher", user.id, flow.voucher.id, {
        action: flow.voucher.status === "posted" ? "reverse_and_reopen" : "rebuild_draft",
        voucher_no: flow.voucher.voucherNo,
        entry_no: flow.entryNo,
        payable_nos: flow.payableNos,
        subject: flow.subjectLabel,
        before_status: flow.voucher.status,
        reason,
      });
    }
    await this.audit.record("voucher.repair_cash_transfer", "voucher", user.id, undefined, {
      ...before,
      rebuilt,
      reopened,
      without_voucher: withoutVoucher,
      reason,
    });
    return { ...before, rebuilt, reopened, without_voucher: withoutVoucher };
  }

  async fundLabelRefreshPreview() {
    const targets = await this.buildFundLabelRefresh();
    const changed = targets.filter((target) => target.changed);
    return {
      checked: targets.length,
      changed: changed.length,
      targets: targets.map((target) => ({
        voucher_no: target.voucherNo,
        entry_no: target.entryNo,
        line_no: target.lineNo,
        before: target.before,
        after: target.after,
        changed: target.changed,
      })),
    };
  }

  async refreshDraftFundLabels(user: CurrentUser) {
    const targets = (await this.buildFundLabelRefresh()).filter((target) => target.changed);
    for (const target of targets) {
      await this.prisma.voucherLine.update({
        where: { id: target.lineId },
        data: { subjectKey: target.afterKey, subjectLabel: target.after, ...this.audit.update(user) },
      });
      await this.audit.record("voucher.refresh_fund_label", "voucher", user.id, target.voucherId, {
        voucher_no: target.voucherNo,
        entry_no: target.entryNo,
        line_no: target.lineNo,
        before: target.before,
        after: target.after,
      });
    }
    return { changed: targets.length, vouchers: [...new Set(targets.map((target) => target.voucherNo))] };
  }

  private async buildCashTransferRepair(): Promise<CashTransferRepairTargets> {
    const empty: CashTransferRepairTargets = { accruals: [], flows: [], skipped: [], payableCount: 0 };
    const subjects = await this.prisma.accountingSubject.findMany({
      where: { category: "资产类", deletedAt: null },
      select: { id: true, name: true, category: true },
    });
    const cashSubjects = new Map(subjects.filter((subject) => isCashFamilySubject(subject.name)).map((subject) => [subject.id, subject]));
    if (!cashSubjects.size) return empty;
    const payables = await this.prisma.supplierPayableEntry.findMany({
      where: { deletedAt: null, subjectId: { in: [...cashSubjects.keys()] } },
      select: { id: true, payableNo: true, subjectId: true },
    });
    if (!payables.length) return empty;
    const payableById = new Map(payables.map((payable) => [payable.id, payable]));
    const payableIds = [...payableById.keys()];

    const accruals = await this.prisma.voucher.findMany({
      where: { sourceType: SOURCE_PAYABLE, sourceId: { in: payableIds }, deletedAt: null },
      select: { id: true, voucherNo: true, status: true, sourceId: true },
    });
    const allocations = await this.prisma.supplierPaymentAllocation.findMany({
      where: { payableEntryId: { in: payableIds }, deletedAt: null, status: "active" },
      select: { paymentId: true, payableEntryId: true, amount: true },
    });
    const paymentIds = [...new Set(allocations.map((allocation) => allocation.paymentId))];
    const postedPayments = paymentIds.length
      ? await this.prisma.supplierPayment.findMany({ where: { id: { in: paymentIds }, status: "posted", deletedAt: null }, select: { id: true } })
      : [];
    const postedPaymentIds = postedPayments.map((payment) => payment.id);
    const flows = postedPaymentIds.length
      ? await this.prisma.cashFlowEntry.findMany({
          where: { sourceType: "supplier_payment", sourceId: { in: postedPaymentIds }, status: "posted", deletedAt: null },
          include: ENTRY_INCLUDE,
        })
      : [];
    const flowVouchers = flows.length
      ? await this.prisma.voucher.findMany({
          where: { sourceType: SOURCE_CASH_FLOW, sourceId: { in: flows.map((flow) => flow.id) }, deletedAt: null },
          select: { id: true, voucherNo: true, status: true, sourceId: true },
          orderBy: [{ createdAt: "desc" }],
        })
      : [];
    const voucherByFlow = new Map<string, (typeof flowVouchers)[number]>();
    for (const voucher of flowVouchers) {
      if (!voucher.sourceId) continue;
      const current = voucherByFlow.get(voucher.sourceId);
      if (!current || (current.status === "reversed" && voucher.status !== "reversed")) {
        voucherByFlow.set(voucher.sourceId, voucher);
      }
    }
    const paymentAllocations = postedPaymentIds.length
      ? await this.prisma.supplierPaymentAllocation.findMany({
          where: { paymentId: { in: postedPaymentIds }, deletedAt: null, status: "active" },
          select: { paymentId: true, payableEntryId: true, amount: true },
        })
      : [];

    const targets: CashTransferRepairTargets = { accruals: [], flows: [], skipped: [], payableCount: payables.length };
    for (const accrual of accruals) {
      targets.accruals.push({
        id: accrual.id,
        voucherNo: accrual.voucherNo,
        status: accrual.status,
        payableNo: payableById.get(accrual.sourceId as string)?.payableNo ?? "",
      });
    }
    for (const flow of flows) {
      const rows = paymentAllocations.filter((allocation) => allocation.paymentId === flow.sourceId);
      const outsider = rows.find((row) => !payableById.has(row.payableEntryId));
      if (outsider) {
        targets.skipped.push({ entry_no: flow.entryNo, reason: "这条流水还核销了非资金搬运的应付，主科目拆不开，请人工处理" });
        continue;
      }
      const dominant = [...rows].sort((left, right) => new Prisma.Decimal(right.amount).comparedTo(new Prisma.Decimal(left.amount)))[0];
      const subjectId = payableById.get(dominant.payableEntryId)?.subjectId ?? null;
      if (!subjectId) {
        targets.skipped.push({ entry_no: flow.entryNo, reason: "找不到条目上的会计科目" });
        continue;
      }
      targets.flows.push({
        id: flow.id,
        entryNo: flow.entryNo,
        entry: flow,
        subjectId,
        subjectCategory: cashSubjects.get(subjectId)?.category ?? "资产类",
        subjectLabel: cashSubjects.get(subjectId)?.name ?? "",
        voucher: voucherByFlow.get(flow.id) ?? null,
        payableNos: rows.map((row) => payableById.get(row.payableEntryId)?.payableNo ?? "").filter(Boolean),
      });
    }
    return targets;
  }

  private async dropReversalsOf(voucherId: string, reason: string, user: CurrentUser): Promise<string[]> {
    const reds = await this.prisma.voucher.findMany({
      where: { sourceType: SOURCE_VOUCHER, sourceId: voucherId, deletedAt: null },
      select: { id: true, voucherNo: true },
    });
    for (const red of reds) {
      await this.prisma.voucher.update({ where: { id: red.id }, data: { ...this.audit.softDelete(user) } });
      await this.audit.record("voucher.cash_transfer_repair", "voucher", user.id, red.id, {
        action: "drop_reversal",
        voucher_no: red.voucherNo,
        of_voucher_id: voucherId,
        reason,
      });
    }
    return reds.map((red) => red.voucherNo);
  }

  private async buildFundLabelRefresh() {
    const drafts = await this.prisma.voucher.findMany({
      where: { deletedAt: null, status: "draft", sourceType: SOURCE_CASH_FLOW, sourceId: { not: null } },
      select: {
        id: true,
        voucherNo: true,
        sourceId: true,
        lines: { orderBy: { lineNo: "asc" }, select: { id: true, lineNo: true, subjectKey: true, subjectLabel: true, bankId: true } },
      },
    });
    const sourceIds = [...new Set(drafts.map((draft) => draft.sourceId).filter((id): id is string => Boolean(id)))];
    if (!sourceIds.length) return [];
    const entries = await this.prisma.cashFlowEntry.findMany({ where: { id: { in: sourceIds }, deletedAt: null }, include: ENTRY_INCLUDE });
    const entryById = new Map(entries.map((entry) => [entry.id, entry]));
    const targets: Array<{
      voucherId: string;
      voucherNo: string;
      entryNo: string;
      lineId: string;
      lineNo: number;
      before: string;
      after: string;
      afterKey: string;
      changed: boolean;
    }> = [];
    for (const draft of drafts) {
      const entry = draft.sourceId ? entryById.get(draft.sourceId) : undefined;
      if (!entry) continue;
      const next = (await buildDraftForCashFlowEntry(this.prisma, entry, { resolveIds: false })).lines.find(
        (line) => line.subject_key === FUND_SUBJECT_BANK || line.subject_key === FUND_SUBJECT_CASH,
      );
      if (!next) continue;
      const current = draft.lines.find((line) => line.bankId !== null)
        ?? draft.lines.find((line) => line.subjectLabel.startsWith(FUND_SUBJECT_BANK) || line.subjectLabel.startsWith(FUND_SUBJECT_CASH));
      if (!current) continue;
      targets.push({
        voucherId: draft.id,
        voucherNo: draft.voucherNo,
        entryNo: entry.entryNo,
        lineId: current.id,
        lineNo: current.lineNo,
        before: current.subjectLabel,
        after: next.subject_label,
        afterKey: next.subject_key,
        changed: current.subjectLabel !== next.subject_label || current.subjectKey !== next.subject_key,
      });
    }
    return targets;
  }
}

@Injectable()
export class VoucherRepairService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService) {}

  createRunner(reverseVoucher: ReverseVoucherFn) {
    return new VoucherRepairRunner(this.prisma, this.audit, reverseVoucher);
  }
}
