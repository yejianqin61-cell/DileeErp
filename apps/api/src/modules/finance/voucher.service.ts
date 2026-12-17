import { Injectable, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import { CurrencyService } from "../../platform/currency/currency.service";
import { nextSequenceCode } from "../../platform/database/daily-sequence-code";
import { PrismaService } from "../../platform/database/prisma.service";
import { accountingSubjectKey, PAYABLE_CONFIRM_SUBJECT_NAMES, paymentSubjectNames } from "./accounting-subject-catalog";
import { isCashFamilySubject, reverseLines, voucherBalance, voucherPeriodFor } from "./voucher.domain";
import { resolveVoucherTemplate, VOUCHER_TEMPLATES, type ResolvedTemplateLine } from "./voucher-template";
import {
  ACCRUAL_SUBJECT_NAMES,
  buildAccrualDraft,
  resolveAccrualTaxSplit,
  SOURCE_CASH_FLOW,
  SOURCE_MANUAL,
  SOURCE_PAYABLE,
  SOURCE_RECEIVABLE,
  SOURCE_VOUCHER,
  type AccrualResult,
  type CreateAccrualInput,
} from "./voucher-accrual";
import { VoucherRepairRunner, VoucherRepairService } from "./voucher-repair.service";
import {
  assertBanksExist,
  bankAccountLabel,
  buildDraftForCashFlowEntry,
  buildVoucherLineData,
  ENTRY_INCLUDE,
  findSubjectById,
  findSubjectByName,
  normalizeVoucherLines,
  parseVoucherDate,
  resolveBusinessSubject,
  sumLinesByDirection,
  voucherInvalid,
  voucherNotFound,
  withLineSubjects,
  type DbClient,
  type LineWithSubjectRefs,
  type VoucherLineInput,
} from "./voucher-subjects";

export {
  ACCRUAL_SUBJECT_NAMES,
  bankAccountLabel,
  SOURCE_CASH_FLOW,
  SOURCE_MANUAL,
  SOURCE_PAYABLE,
  SOURCE_RECEIVABLE,
  SOURCE_VOUCHER,
  type AccrualResult,
  type VoucherLineInput,
};

const STATUS_LABELS: Record<string, string> = { draft: "草稿", posted: "已过账", reversed: "已红冲" };

export type VoucherTemplateLineResponse = ResolvedTemplateLine & { bank_id: string | null; bank_label: string | null };

@Injectable()
export class VoucherService {
  private readonly repairRunner: VoucherRepairRunner;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly currencies?: CurrencyService,
    @Optional() repairService?: VoucherRepairService,
  ) {
    const reverseFn = (id: string, reason: string, user: CurrentUser) => this.reverse(id, reason, user);
    this.repairRunner = repairService
      ? repairService.createRunner(reverseFn)
      : new VoucherRepairRunner(this.prisma, this.audit, reverseFn);
  }

  /** 凭证列表（支持按期间/状态筛选），附带资金行关联银行账户与来源流水摘要。 */
  async list(filter: { period?: string; status?: string } = {}) {
    const rows = await this.prisma.voucher.findMany({
      where: { deletedAt: null, ...(filter.period ? { period: filter.period } : {}), ...(filter.status ? { status: filter.status } : {}) },
      include: { lines: { orderBy: { lineNo: "asc" }, include: { bank: { select: { id: true, bankName: true, accountNumber: true } } } } },
      orderBy: [{ voucherDate: "desc" }, { voucherNo: "desc" }],
    });
    const entryIds = rows
      .filter((row) => row.sourceType === SOURCE_CASH_FLOW)
      .map((row) => row.sourceId)
      .filter((id): id is string => Boolean(id));
    const entries = entryIds.length
      ? await this.prisma.cashFlowEntry.findMany({
          where: { id: { in: [...new Set(entryIds)] } },
          select: { id: true, entryNo: true, status: true, direction: true, entryDate: true },
        })
      : [];
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    return rows.map((row) => ({
      ...row,
      status_label: STATUS_LABELS[row.status] ?? row.status,
      line_count: row.lines.length,
      source_entry: row.sourceType === SOURCE_CASH_FLOW && row.sourceId ? byId.get(row.sourceId) ?? null : null,
    }));
  }

  /** 凭证详情：含分录、来源流水、以及红冲双向关联凭证。 */
  async get(id: string) {
    const row = await this.prisma.voucher.findFirst({
      where: { id, deletedAt: null },
      include: { lines: { orderBy: { lineNo: "asc" }, include: { bank: { select: { id: true, bankName: true, accountNumber: true, accountName: true } } } } },
    });
    if (!row) throw voucherNotFound("VOUCHER_NOT_FOUND", "凭证不存在");
    const sourceEntry = row.sourceType === SOURCE_CASH_FLOW && row.sourceId
      ? await this.prisma.cashFlowEntry.findFirst({ where: { id: row.sourceId }, include: ENTRY_INCLUDE })
      : null;
    const counterpart = row.sourceType === SOURCE_VOUCHER && row.sourceId
      ? await this.prisma.voucher.findFirst({ where: { id: row.sourceId, deletedAt: null }, select: { id: true, voucherNo: true, status: true, summary: true } })
      : null;
    const reversalOf = row.status === "reversed"
      ? await this.prisma.voucher.findFirst({ where: { sourceType: SOURCE_VOUCHER, sourceId: row.id, deletedAt: null }, select: { id: true, voucherNo: true, status: true } })
      : null;
    return {
      ...row,
      status_label: STATUS_LABELS[row.status] ?? row.status,
      source_entry: sourceEntry,
      counterpart_voucher: counterpart,
      reversal_voucher: reversalOf,
    };
  }

  /** 由一条已过账收支流水幂等生成记账凭证（新生成直接置为 `posted`，已有有效凭证则原样返回）。 */
  async createFromCashFlowEntry(entryId: string, user: CurrentUser) {
    const entry = await this.prisma.cashFlowEntry.findFirst({ where: { id: entryId, deletedAt: null }, include: ENTRY_INCLUDE });
    if (!entry) throw voucherNotFound("CASH_FLOW_ENTRY_NOT_FOUND", "收支流水不存在");
    if (entry.status !== "posted") throw voucherInvalid("CASH_FLOW_ENTRY_NOT_VOUCHERABLE", "已冲销的收支流水不能生成凭证");
    const existing = await this.activeVoucherOf(SOURCE_CASH_FLOW, entry.id);
    if (existing) return { ...(await this.get(existing.id)), replayed: true };

    const draft = await buildDraftForCashFlowEntry(this.prisma, entry);
    const amount = new Prisma.Decimal(entry.amount);
    const period = voucherPeriodFor(entry.entryDate);
    const row = await this.prisma.$transaction(async (tx) => {
      const siblings = await tx.voucher.findMany({ where: { voucherNo: { startsWith: `记-${period}-` } }, select: { voucherNo: true } });
      const voucherNo = nextSequenceCode(`记-${period}-`, siblings.map((item) => item.voucherNo));
      return this.createOrReviveVoucher(
        tx,
        { sourceType: SOURCE_CASH_FLOW, sourceId: entry.id },
        {
          voucherNo,
          voucherDate: entry.entryDate,
          period,
          status: "posted",
          summary: draft.summary,
          currency: entry.currency,
          debitTotal: amount,
          creditTotal: amount,
        },
        draft.lines,
        entry.id,
        user,
      );
    });
    await this.audit.record("voucher.create", "voucher", user.id, row.id, {
      voucher_no: row.voucherNo,
      source_type: SOURCE_CASH_FLOW,
      source_id: entry.id,
      amount: amount.toString(),
      bank_id: draft.bankId,
      revived: row.revived,
      status: "posted",
    });
    await this.audit.record("voucher.post", "voucher", user.id, row.id, {
      voucher_no: row.voucherNo,
      auto: true,
      reason: "cash_flow_auto_post",
    });
    return this.get(row.id);
  }

  /** 手工新增草稿凭证（用于折旧、摊销、工资计提等无现金流水的分录）。 */
  async createManual(
    input: { voucher_date: string; currency?: string; summary?: string; remark?: string; lines: VoucherLineInput[] },
    user: CurrentUser,
  ) {
    const voucherDate = parseVoucherDate(input.voucher_date);
    const currency = (input.currency ?? "CNY").trim().toUpperCase() || "CNY";
    await this.currencies?.assertSupported(currency, "凭证币种");
    const period = voucherPeriodFor(voucherDate);
    const created = await this.createVoucher(
      {
        voucherDate,
        currency,
        summary: (input.summary ?? "").trim().slice(0, 500) || `手工凭证 ${period}`,
        remark: input.remark ?? null,
        lines: input.lines ?? [],
      },
      { sourceType: SOURCE_MANUAL, sourceId: null },
      user,
    );
    return this.get(created.id);
  }

  /** 确认应收/应付时创建或幂等复用挂账凭证（支持专票进项税拆分与外层事务透传）。 */
  async createAccrual(
    input: CreateAccrualInput,
    user: CurrentUser,
    options: { client?: Prisma.TransactionClient; post?: boolean } = {},
  ): Promise<AccrualResult | null> {
    const db = options.client ?? this.prisma;
    const wantPosted = Boolean(options.post);
    const accrualSubjectName = ACCRUAL_SUBJECT_NAMES[input.source_type];
    if (!accrualSubjectName) throw voucherInvalid("ACCRUAL_SOURCE_UNSUPPORTED", `不支持挂账的来源类型：${input.source_type}`);
    const amount = new Prisma.Decimal(input.amount ?? 0);
    if (amount.lte(0)) return null;

    const existing = await this.activeVoucherOf(input.source_type, input.source_id, db);
    if (existing) {
      if (!wantPosted) return { id: existing.id, voucherNo: existing.voucherNo, status: existing.status, replayed: true };
      if (existing.status === "posted") {
        if (!new Prisma.Decimal(existing.debitTotal).eq(amount) || existing.currency !== (input.currency ?? "CNY").trim().toUpperCase()) {
          throw voucherInvalid(
            "VOUCHER_ACCRUAL_AMOUNT_MISMATCH",
            `挂账凭证 ${existing.voucherNo} 已过账，但与本次确认的金额/币种不一致：请先在凭证页红冲该凭证，再重新确认`,
          );
        }
        return { id: existing.id, voucherNo: existing.voucherNo, status: "posted", replayed: true };
      }
    }

    const voucherDate = input.voucher_date instanceof Date ? input.voucher_date : parseVoucherDate(input.voucher_date);
    const currency = (input.currency ?? "CNY").trim().toUpperCase() || "CNY";
    await this.currencies?.assertSupported(currency, "凭证币种");
    const accrual = await findSubjectByName(db, [accrualSubjectName], `挂账需要会计科目「${accrualSubjectName}」，请在「收支管理 → 会计科目」里补上`);
    const contra = input.contra_subject_id
      ? await findSubjectById(db, input.contra_subject_id, "挂账指定的对方科目不存在或已停用，请在「收支管理 → 会计科目」里确认")
      : await findSubjectByName(db, input.contra_subject_names, `挂账需要会计科目「${input.contra_subject_names.join("」或「")}」，请在「收支管理 → 会计科目」里补上`);
    const text = amount.toFixed(4);
    const isReceivable = input.source_type === SOURCE_RECEIVABLE;

    // 资金搬运（如备用金提现）不挂应付账款，待实际付款流水一次记账
    if (!isReceivable && isCashFamilySubject(contra.label)) {
      await this.audit.record(
        "voucher.accrual_skipped",
        "voucher",
        user.id,
        input.source_id,
        { reason: "cash_transfer", source_type: input.source_type, document_no: input.document_no, subject: contra.label },
        options.client,
      );
      return null;
    }

    const counterparty = (input.counterparty_name ?? "").trim();
    const taxSplit = isReceivable
      ? null
      : await resolveAccrualTaxSplit({ amount, invoiceType: input.invoice_type, taxRate: input.tax_rate, documentNo: input.document_no, db });
    const businessSubject = isReceivable ? null : await resolveBusinessSubject(db, input.business_subject_id);
    const draft = buildAccrualDraft({
      sourceType: input.source_type,
      documentNo: input.document_no,
      counterparty,
      amountText: text,
      accrual,
      contra,
      taxSplit,
      businessSubject,
    });

    if (existing) {
      const rebuiltLines = await withLineSubjects(db, normalizeVoucherLines(draft.lines, currency));
      const rebuild = async (client: DbClient) => {
        await client.voucherLine.deleteMany({ where: { voucherId: existing.id } });
        await client.voucherLine.createMany({ data: rebuiltLines.map((line) => buildVoucherLineData(this.audit, existing.id, line, null, user)) });
        return client.voucher.update({
          where: { id: existing.id },
          data: { summary: draft.summary, currency, debitTotal: amount, creditTotal: amount, status: "posted", ...this.audit.update(user) },
        });
      };
      const row = options.client ? await rebuild(options.client) : await this.prisma.$transaction((tx) => rebuild(tx));
      await this.audit.record(
        "voucher.regenerate",
        "voucher",
        user.id,
        existing.id,
        {
          voucher_no: row.voucherNo,
          source_type: input.source_type,
          source_id: input.source_id,
          before: { subjects: existing.lines.map((line) => line.subjectLabel), debit_total: existing.debitTotal.toString() },
          after: { subjects: rebuiltLines.map((line) => line.subject_label), debit_total: amount.toString() },
        },
        options.client,
      );
      await this.audit.record("voucher.post", "voucher", user.id, existing.id, { voucher_no: row.voucherNo, auto: true, reason: "confirm_post" }, options.client);
      return { id: row.id, voucherNo: row.voucherNo, status: "posted", replayed: true };
    }

    const created = await this.createVoucher(
      {
        voucherDate,
        currency,
        summary: draft.summary,
        remark: input.remark ?? `挂账凭证：${input.document_no}（钱未动；收到/付出时在收付款登记里记现金）`,
        lines: draft.lines,
      },
      { sourceType: input.source_type, sourceId: input.source_id },
      user,
      { client: options.client, status: wantPosted ? "posted" : "draft" },
    );
    return { ...created, replayed: false };
  }

  /** 返回给定来源集合中存在已过账（`posted`）凭证的来源 id 集合。 */
  async accruedSourceIds(sourceType: string, sourceIds: readonly string[]): Promise<Set<string>> {
    const ids = [...new Set(sourceIds.filter(Boolean))];
    if (!ids.length) return new Set();
    const rows = await this.prisma.voucher.findMany({
      where: { sourceType, sourceId: { in: ids }, deletedAt: null, status: "posted" },
      select: { sourceId: true },
    });
    return new Set(rows.map((row) => row.sourceId).filter((id): id is string => Boolean(id)));
  }

  /** 查询指定来源当前有效的已过账挂账凭证。 */
  async postedAccrualOf(sourceType: string, sourceId: string, client?: Prisma.TransactionClient): Promise<{ id: string; voucherNo: string } | null> {
    const db = client ?? this.prisma;
    return db.voucher.findFirst({ where: { sourceType, sourceId, deletedAt: null, status: "posted" }, select: { id: true, voucherNo: true } });
  }

  /** 软删作废指定来源的草稿挂账凭证并记录审计。 */
  async discardDraftAccrual(sourceType: string, sourceId: string, reason: string, user: CurrentUser, client?: Prisma.TransactionClient): Promise<string | null> {
    const db = client ?? this.prisma;
    const draft = await db.voucher.findFirst({ where: { sourceType, sourceId, deletedAt: null, status: "draft" }, select: { id: true, voucherNo: true } });
    if (!draft) return null;
    await db.voucher.update({ where: { id: draft.id }, data: { ...this.audit.softDelete(user) } });
    await this.audit.record("voucher.delete", "voucher", user.id, draft.id, { voucher_no: draft.voucherNo, reason, auto: true }, client);
    return draft.voucherNo;
  }

  /** 查询指定来源当前已过账的凭证（用于修改来源单据/流水前的护栏）。 */
  async postedVoucherOf(sourceType: string, sourceId: string, client?: Prisma.TransactionClient): Promise<{ id: string; voucherNo: string } | null> {
    const db = client ?? this.prisma;
    return db.voucher.findFirst({ where: { sourceType, sourceId, deletedAt: null, status: "posted" }, select: { id: true, voucherNo: true } });
  }

  /** 作废指定来源当前有效的草稿凭证（来源流水更正后防孤儿草稿）。 */
  async discardDraftVoucherOfSource(sourceType: string, sourceId: string, reason: string, user: CurrentUser, client?: Prisma.TransactionClient): Promise<string | null> {
    const db = client ?? this.prisma;
    const current = await this.activeVoucherOf(sourceType, sourceId, db);
    if (!current || current.status !== "draft") return null;
    await this.softDeleteVoucher(current, reason, { because: "source_updated", source_type: sourceType, source_id: sourceId }, user, client);
    return current.voucherNo;
  }

  /** 按来源单据/流水当前内容重新生成草稿凭证。 */
  async regenerate(id: string, user: CurrentUser) {
    const current = await this.prisma.voucher.findFirst({ where: { id, deletedAt: null }, include: { lines: { orderBy: { lineNo: "asc" } } } });
    if (!current) throw voucherNotFound("VOUCHER_NOT_FOUND", "凭证不存在");
    if (current.status !== "draft") throw voucherInvalid("VOUCHER_NOT_REGENERABLE", "只有草稿凭证可以重新生成；已过账的凭证请先红冲");
    if (current.sourceType === SOURCE_PAYABLE) return this.regenerateAccrual(current, user);
    if (current.sourceType !== SOURCE_CASH_FLOW) throw voucherInvalid("VOUCHER_NOT_REGENERABLE", "红冲凭证不能重新生成（它的内容由被红冲的凭证决定）");
    if (!current.sourceId) throw voucherInvalid("VOUCHER_NOT_REGENERABLE", "手工凭证没有来源流水，不能重新生成（直接编辑分录即可）");

    const entry = await this.prisma.cashFlowEntry.findFirst({ where: { id: current.sourceId, deletedAt: null }, include: ENTRY_INCLUDE });
    if (!entry) throw voucherInvalid("VOUCHER_SOURCE_MISSING", "来源收支流水已不存在，无法重新生成");
    if (entry.status !== "posted") throw voucherInvalid("CASH_FLOW_ENTRY_NOT_VOUCHERABLE", "来源收支流水已冲销，不能重新生成凭证");

    const draft = await buildDraftForCashFlowEntry(this.prisma, entry);
    const amount = new Prisma.Decimal(entry.amount);
    const period = voucherPeriodFor(entry.entryDate);
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM vouchers WHERE id = ${id}::uuid FOR UPDATE`;
      const locked = await tx.voucher.findFirst({ where: { id, deletedAt: null } });
      if (!locked || locked.status !== "draft") throw voucherInvalid("VOUCHER_NOT_REGENERABLE", "凭证已被其他操作处理");
      await tx.voucherLine.deleteMany({ where: { voucherId: id } });
      await tx.voucherLine.createMany({ data: draft.lines.map((line) => buildVoucherLineData(this.audit, id, line, entry.id, user)) });
      return tx.voucher.update({
        where: { id },
        data: { voucherDate: entry.entryDate, period, summary: draft.summary, currency: entry.currency, debitTotal: amount, creditTotal: amount, ...this.audit.update(user) },
      });
    });
    await this.audit.record("voucher.regenerate", "voucher", user.id, id, {
      voucher_no: row.voucherNo,
      source_id: entry.id,
      before: { summary: current.summary, debit_total: current.debitTotal.toString(), subjects: current.lines.map((line) => line.subjectLabel) },
      after: { summary: row.summary, debit_total: row.debitTotal.toString(), subjects: draft.lines.map((line) => line.subject_label) },
    });
    return { ...(await this.get(id)), regenerated: true };
  }

  /** 获取绑定本凭证资金账户快照的记账凭证模板。 */
  async templates(id: string): Promise<Array<{ key: string; name: string; description: string; lines: VoucherTemplateLineResponse[] }>> {
    const current = await this.prisma.voucher.findFirst({
      where: { id, deletedAt: null },
      include: { lines: { orderBy: { lineNo: "asc" }, include: { bank: { select: { id: true, bankName: true, accountNumber: true } } } } },
    });
    if (!current) throw voucherNotFound("VOUCHER_NOT_FOUND", "凭证不存在");
    const subjects = await this.prisma.accountingSubject.findMany({ where: { deletedAt: null }, select: { id: true, category: true, name: true, isActive: true } });
    const fund = current.lines.find((line) => line.bankId !== null)
      ?? current.lines.find((line) => line.subjectLabel.startsWith("银行存款") || line.subjectLabel.startsWith("库存现金"))
      ?? null;
    const fundSubject = fund ? subjects.find((subject) => accountingSubjectKey(subject.category, subject.name) === fund.subjectKey) ?? null : null;
    return VOUCHER_TEMPLATES.map((template) => ({
      key: template.key,
      name: template.name,
      description: template.description,
      lines: resolveVoucherTemplate(template, subjects).map((line) =>
        line.role === "fund" && fund
          ? {
              ...line,
              subject_id: fundSubject?.id ?? null,
              subject_key: fund.subjectKey,
              subject_label: fund.subjectLabel,
              bank_id: fund.bankId,
              bank_label: bankAccountLabel(fund.bank),
            }
          : { ...line, bank_id: null, bank_label: null },
      ),
    }));
  }

  /** 编辑草稿凭证（摘要、备注或整组分录），严格校验借贷平衡并记录改前/改后分录审计。 */
  async update(id: string, input: { summary?: string; remark?: string; lines?: VoucherLineInput[] }, user: CurrentUser) {
    const current = await this.prisma.voucher.findFirst({ where: { id, deletedAt: null }, include: { lines: { orderBy: { lineNo: "asc" } } } });
    if (!current) throw voucherNotFound("VOUCHER_NOT_FOUND", "凭证不存在");
    if (current.status !== "draft") throw voucherInvalid("VOUCHER_NOT_EDITABLE", "只有草稿凭证可以编辑；已过账的凭证请用红冲");
    const lines = input.lines ? await withLineSubjects(this.prisma, normalizeVoucherLines(input.lines, current.currency)) : null;
    if (lines) await assertBanksExist(this.prisma, lines.map((line) => line.bank_id));
    const totals = lines
      ? { debit: sumLinesByDirection(lines, "debit"), credit: sumLinesByDirection(lines, "credit") }
      : { debit: new Prisma.Decimal(current.debitTotal), credit: new Prisma.Decimal(current.creditTotal) };
    if (totals.debit.lte(0)) throw voucherInvalid("VOUCHER_AMOUNT_REQUIRED", "凭证金额必须大于零");
    if (!totals.debit.eq(totals.credit)) throw voucherInvalid("VOUCHER_NOT_BALANCED", `借贷不平衡：借方 ${totals.debit.toString()} / 贷方 ${totals.credit.toString()}`);

    const row = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM vouchers WHERE id = ${id}::uuid FOR UPDATE`;
      const locked = await tx.voucher.findFirst({ where: { id, deletedAt: null } });
      if (!locked || locked.status !== "draft") throw voucherInvalid("VOUCHER_NOT_EDITABLE", "凭证已被其他操作处理");
      if (lines) {
        const bankByLineNo = new Map(current.lines.map((line) => [line.lineNo, line.bankId]));
        await tx.voucherLine.deleteMany({ where: { voucherId: id } });
        await tx.voucherLine.createMany({
          data: lines.map((line) =>
            buildVoucherLineData(
              this.audit,
              id,
              { ...line, bank_id: line.bank_id !== undefined ? line.bank_id : bankByLineNo.get(line.line_no) ?? null },
              line.cash_flow_entry_id ?? null,
              user,
            ),
          ),
        });
      }
      return tx.voucher.update({
        where: { id },
        data: { summary: input.summary?.trim() || locked.summary, remark: input.remark ?? locked.remark, debitTotal: totals.debit, creditTotal: totals.credit, ...this.audit.update(user) },
      });
    });

    const beforeLines = current.lines.map((line) => ({ direction: line.direction, subject: line.subjectLabel, amount: line.amount.toString() }));
    const afterLines = lines ? lines.map((line) => ({ direction: line.direction, subject: line.subject_label, amount: line.amount })) : beforeLines;
    await this.audit.record("voucher.update", "voucher", user.id, id, {
      voucher_no: row.voucherNo,
      line_edited: Boolean(lines),
      before: { summary: current.summary, lines: beforeLines },
      after: { summary: row.summary, lines: afterLines },
    });
    return this.get(id);
  }

  /** 过账草稿凭证。 */
  async post(id: string, user: CurrentUser) {
    const row = await this.get(id);
    if (row.status !== "draft") throw voucherInvalid("VOUCHER_NOT_POSTABLE", "只有草稿凭证可以过账");
    const balance = voucherBalance(row.lines.map((line) => ({ direction: line.direction, amount: line.amount })));
    if (!balance.balanced) throw voucherInvalid("VOUCHER_NOT_BALANCED", "借贷不平衡，不能过账");
    const posted = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM vouchers WHERE id = ${id}::uuid FOR UPDATE`;
      const locked = await tx.voucher.findFirst({ where: { id, deletedAt: null } });
      if (!locked || locked.status !== "draft") throw voucherInvalid("VOUCHER_NOT_POSTABLE", "凭证已被其他操作处理");
      return tx.voucher.update({ where: { id }, data: { status: "posted", ...this.audit.update(user) } });
    });
    await this.audit.record("voucher.post", "voucher", user.id, id, { voucher_no: posted.voucherNo });
    return posted;
  }

  /** 软删除草稿凭证。 */
  async remove(id: string, user: CurrentUser) {
    const current = await this.prisma.voucher.findFirst({ where: { id, deletedAt: null } });
    if (!current) throw voucherNotFound("VOUCHER_NOT_FOUND", "凭证不存在");
    if (current.status !== "draft") throw voucherInvalid("VOUCHER_NOT_DELETABLE", "只有草稿凭证可以删除；已过账的凭证请用红冲");
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM vouchers WHERE id = ${id}::uuid FOR UPDATE`;
      const locked = await tx.voucher.findFirst({ where: { id, deletedAt: null } });
      if (!locked || locked.status !== "draft") throw voucherInvalid("VOUCHER_NOT_DELETABLE", "凭证已被其他操作处理");
      return tx.voucher.update({ where: { id }, data: { ...this.audit.softDelete(user) } });
    });
    await this.audit.record("voucher.delete", "voucher", user.id, id, { voucher_no: row.voucherNo });
    return row;
  }

  /** 红冲已过账凭证（禁止对红字凭证二次红冲），同事务生成并过账红字凭证。 */
  async reverse(id: string, reason: string, user: CurrentUser) {
    if (!reason?.trim()) throw voucherInvalid("REVERSAL_REASON_REQUIRED", "红冲必须填写原因");
    const current = await this.get(id);
    if (current.status !== "posted") throw voucherInvalid("VOUCHER_NOT_REVERSIBLE", "只有已过账的凭证可以红冲");
    if (current.sourceType === SOURCE_VOUCHER) throw voucherInvalid("VOUCHER_RED_NOT_REVERSIBLE", "红字凭证不能再次红冲：如需更正，请调整业务单据后重新生成凭证");

    const red = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM vouchers WHERE id = ${id}::uuid FOR UPDATE`;
      const locked = await tx.voucher.findFirst({ where: { id, deletedAt: null }, include: { lines: { orderBy: { lineNo: "asc" } } } });
      if (!locked || locked.status !== "posted") throw voucherInvalid("VOUCHER_NOT_REVERSIBLE", "凭证已被其他操作处理");
      const period = locked.period;
      const siblings = await tx.voucher.findMany({ where: { voucherNo: { startsWith: `记-${period}-` } }, select: { voucherNo: true } });
      const lines = reverseLines(
        locked.lines.map((line) => ({
          direction: line.direction,
          subject_key: line.subjectKey,
          subject_label: line.subjectLabel,
          summary: line.summary,
          amount: line.amount,
          currency: line.currency,
          bank_id: line.bankId,
        })),
      ).map((line, index) => ({
        ...line,
        subject_id: locked.lines[index]?.subjectId ?? null,
        business_subject_id: locked.lines[index]?.businessSubjectId ?? null,
        business_subject_label: locked.lines[index]?.businessSubjectLabel ?? null,
      }));
      const createdRed = await this.createOrReviveVoucher(
        tx,
        { sourceType: SOURCE_VOUCHER, sourceId: locked.id },
        {
          voucherNo: nextSequenceCode(`记-${period}-`, siblings.map((item) => item.voucherNo)),
          voucherDate: new Date(),
          period,
          status: "posted",
          summary: `红冲 ${locked.voucherNo}：${reason.trim()}`.slice(0, 500),
          currency: locked.currency,
          debitTotal: locked.creditTotal,
          creditTotal: locked.debitTotal,
          remark: reason.trim(),
        },
        lines,
        null,
        user,
      );
      await tx.voucher.update({ where: { id }, data: { status: "reversed", ...this.audit.update(user) } });
      return createdRed;
    });
    await this.audit.record("voucher.reverse", "voucher", user.id, id, {
      voucher_no: current.voucherNo,
      red_voucher_no: red.voucherNo,
      reason: reason.trim(),
    });
    return this.get(red.id);
  }

  /** 按来源红冲已过账有效凭证或软删作废草稿凭证。 */
  async reverseBySource(
    sourceType: string,
    sourceId: string | null,
    reason: string,
    user: CurrentUser,
    client?: Prisma.TransactionClient,
  ): Promise<{ id: string; voucherNo: string; redVoucherNo: string | null; action: "reversed" | "draft_discarded" } | null> {
    if (!reason?.trim()) throw voucherInvalid("REVERSAL_REASON_REQUIRED", "红冲必须填写原因");
    if (!sourceId) return null;
    const db = client ?? this.prisma;
    const current = await this.activeVoucherOf(sourceType, sourceId, db);
    if (!current) return null;
    if (current.status === "posted") {
      const red = await this.reverse(current.id, reason.trim(), user);
      return { id: current.id, voucherNo: current.voucherNo, redVoucherNo: red.voucherNo, action: "reversed" };
    }
    await this.softDeleteVoucher(current, reason.trim(), { because: "source_reversed", source_type: sourceType, source_id: sourceId }, user, client);
    return { id: current.id, voucherNo: current.voucherNo, redVoucherNo: null, action: "draft_discarded" };
  }

  /* ── 历史维护操作委派（实现已解耦至 voucher-repair.service.ts） ── */

  cashTransferRepairPreview() {
    return this.repairRunner.cashTransferRepairPreview();
  }

  repairCashTransferVouchers(user: CurrentUser) {
    return this.repairRunner.repairCashTransferVouchers(user);
  }

  fundLabelRefreshPreview() {
    return this.repairRunner.fundLabelRefreshPreview();
  }

  refreshDraftFundLabels(user: CurrentUser) {
    return this.repairRunner.refreshDraftFundLabels(user);
  }

  /* ── 内部持久化与挂账重算 ── */

  private async activeVoucherOf(sourceType: string, sourceId: string | null, db: DbClient = this.prisma) {
    if (!sourceId) return null;
    return db.voucher.findFirst({
      where: { sourceType, sourceId, deletedAt: null, status: { not: "reversed" } },
      include: { lines: { orderBy: { lineNo: "asc" } } },
      orderBy: [{ createdAt: "desc" }],
    });
  }

  private async softDeleteVoucher(
    voucher: { id: string; voucherNo: string },
    reason: string,
    details: Record<string, unknown>,
    user: CurrentUser,
    client?: Prisma.TransactionClient,
  ) {
    const db = client ?? this.prisma;
    await db.voucher.update({ where: { id: voucher.id }, data: { ...this.audit.softDelete(user) } });
    await this.audit.record("voucher.delete", "voucher", user.id, voucher.id, { voucher_no: voucher.voucherNo, reason, auto: true, ...details }, client);
  }

  private async createVoucher(
    input: { voucherDate: Date; currency: string; summary: string; remark?: string | null; lines: VoucherLineInput[] },
    source: { sourceType: string; sourceId: string | null },
    user: CurrentUser,
    options: { client?: Prisma.TransactionClient; status?: "draft" | "posted" } = {},
  ): Promise<{ id: string; voucherNo: string; status: string; revived: boolean }> {
    if (!input.lines?.length) throw voucherInvalid("VOUCHER_LINE_REQUIRED", "凭证至少需要一条分录");
    const db = options.client ?? this.prisma;
    const lines = await withLineSubjects(db, normalizeVoucherLines(input.lines, input.currency));
    if (lines.length < 2) throw voucherInvalid("VOUCHER_LINE_REQUIRED", "凭证至少需要一条借方与一条贷方分录");
    await assertBanksExist(db, lines.map((line) => line.bank_id));
    const totals = { debit: sumLinesByDirection(lines, "debit"), credit: sumLinesByDirection(lines, "credit") };
    if (totals.debit.lte(0)) throw voucherInvalid("VOUCHER_AMOUNT_REQUIRED", "凭证金额必须大于零");
    if (!totals.debit.eq(totals.credit)) {
      throw voucherInvalid("VOUCHER_NOT_BALANCED", `借贷不平衡：借方 ${totals.debit.toString()} / 贷方 ${totals.credit.toString()}`);
    }
    const status = options.status ?? "draft";
    const period = voucherPeriodFor(input.voucherDate);
    const run = async (tx: Prisma.TransactionClient) => {
      const siblings = await tx.voucher.findMany({ where: { voucherNo: { startsWith: `记-${period}-` } }, select: { voucherNo: true } });
      const voucherNo = nextSequenceCode(`记-${period}-`, siblings.map((item) => item.voucherNo));
      return this.createOrReviveVoucher(
        tx,
        source,
        {
          voucherNo,
          voucherDate: input.voucherDate,
          period,
          summary: input.summary,
          status,
          currency: input.currency,
          debitTotal: totals.debit,
          creditTotal: totals.credit,
          remark: input.remark ?? null,
        },
        lines,
        null,
        user,
      );
    };
    const row = options.client ? await run(options.client) : await this.prisma.$transaction((tx) => run(tx));
    await this.audit.record(
      "voucher.create",
      "voucher",
      user.id,
      row.id,
      {
        voucher_no: row.voucherNo,
        source_type: source.sourceType,
        source_id: source.sourceId,
        amount: totals.debit.toString(),
        line_count: lines.length,
        revived: row.revived,
        status,
      },
      options.client,
    );
    if (status === "posted") {
      await this.audit.record("voucher.post", "voucher", user.id, row.id, { voucher_no: row.voucherNo, auto: true, reason: "confirm_post" }, options.client);
    }
    return { id: row.id, voucherNo: row.voucherNo, status, revived: row.revived };
  }

  private async regenerateAccrual(
    current: { id: string; voucherNo: string; summary: string; currency: string; sourceType: string; sourceId: string | null; lines: Array<{ subjectLabel: string }> },
    user: CurrentUser,
  ) {
    if (!current.sourceId) throw voucherInvalid("VOUCHER_NOT_REGENERABLE", "挂账凭证没有来源单据，不能重新生成");
    const entry = await this.prisma.supplierPayableEntry.findFirst({
      where: { id: current.sourceId, deletedAt: null },
      include: { subject: { select: { category: true, name: true } }, supplier: { select: { name: true } } },
    });
    if (!entry) throw voucherInvalid("VOUCHER_SOURCE_MISSING", "来源应付单已不存在，无法重新生成挂账凭证");
    const amount = new Prisma.Decimal(entry.amount);
    const currency = entry.currency;
    const documentNo = entry.payableNo;
    const counterparty = entry.supplier?.name ?? entry.supplierId;
    const contra = entry.subject
      ? { key: accountingSubjectKey(entry.subject.category, entry.subject.name), label: entry.subject.name }
      : await findSubjectByName(
          this.prisma,
          entry.sourceType ? paymentSubjectNames(entry.sourceType) : PAYABLE_CONFIRM_SUBJECT_NAMES,
          "挂账需要会计科目，请在「收支管理 → 会计科目」里补上",
        );
    if (isCashFamilySubject(contra.label)) {
      throw voucherInvalid("VOUCHER_ACCRUAL_NOT_REGENERABLE", "该应付的会计科目是资金科目（资金搬运），本来就不挂账：请删除这张草稿，钱在付款流水里记");
    }
    const accrual = await findSubjectByName(this.prisma, [ACCRUAL_SUBJECT_NAMES[SOURCE_PAYABLE]], "挂账需要会计科目「应付账款」");
    const taxSplit = await resolveAccrualTaxSplit({
      amount,
      invoiceType: entry.invoiceType,
      taxRate: entry.taxRate,
      documentNo,
      db: this.prisma,
    });
    const businessSubject = await resolveBusinessSubject(this.prisma, entry.subjectId);
    const draft = buildAccrualDraft({
      sourceType: current.sourceType,
      documentNo,
      counterparty,
      amountText: amount.toFixed(4),
      accrual,
      contra,
      taxSplit,
      businessSubject,
    });
    const resolvedLines = await withLineSubjects(this.prisma, normalizeVoucherLines(draft.lines, currency));
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM vouchers WHERE id = ${current.id}::uuid FOR UPDATE`;
      const locked = await tx.voucher.findFirst({ where: { id: current.id, deletedAt: null } });
      if (!locked || locked.status !== "draft") throw voucherInvalid("VOUCHER_NOT_REGENERABLE", "凭证已被其他操作处理");
      await tx.voucherLine.deleteMany({ where: { voucherId: current.id } });
      await tx.voucherLine.createMany({ data: resolvedLines.map((line) => buildVoucherLineData(this.audit, current.id, line, null, user)) });
      return tx.voucher.update({
        where: { id: current.id },
        data: { summary: draft.summary, currency, debitTotal: amount, creditTotal: amount, ...this.audit.update(user) },
      });
    });
    await this.audit.record("voucher.regenerate", "voucher", user.id, current.id, {
      voucher_no: current.voucherNo,
      source_type: current.sourceType,
      source_id: current.sourceId,
      before: { summary: current.summary, subjects: current.lines.map((line) => line.subjectLabel) },
      after: { summary: row.summary, subjects: draft.lines.map((line) => line.subject_label) },
    });
    return { ...(await this.get(current.id)), regenerated: true };
  }

  private async createOrReviveVoucher(
    tx: Prisma.TransactionClient,
    source: { sourceType: string; sourceId: string | null },
    header: {
      voucherNo: string;
      voucherDate: Date;
      period: string;
      summary: string;
      currency: string;
      debitTotal: Prisma.Decimal;
      creditTotal: Prisma.Decimal;
      status: string;
      remark?: string | null;
    },
    lines: LineWithSubjectRefs[],
    entryId: string | null,
    user: CurrentUser,
  ) {
    const occupied = source.sourceId
      ? await tx.voucher.findFirst({
          where: { sourceType: source.sourceType, sourceId: source.sourceId, status: { not: "reversed" } },
          select: { id: true, voucherNo: true },
          orderBy: [{ createdAt: "desc" }],
        })
      : null;
    if (occupied) {
      await tx.voucherLine.deleteMany({ where: { voucherId: occupied.id } });
      await tx.voucherLine.createMany({ data: lines.map((line) => buildVoucherLineData(this.audit, occupied.id, line, entryId, user)) });
      await tx.voucher.update({
        where: { id: occupied.id },
        data: { ...header, voucherNo: occupied.voucherNo, remark: header.remark ?? null, deletedAt: null, deletedBy: null, ...this.audit.update(user) },
      });
      return { id: occupied.id, voucherNo: occupied.voucherNo, revived: true };
    }
    const created = await tx.voucher.create({
      data: { ...header, sourceType: source.sourceType, sourceId: source.sourceId, remark: header.remark ?? null, ...this.audit.create(user) },
    });
    await tx.voucherLine.createMany({ data: lines.map((line) => buildVoucherLineData(this.audit, created.id, line, entryId, user)) });
    return { id: created.id, voucherNo: created.voucherNo, revived: false };
  }
}
