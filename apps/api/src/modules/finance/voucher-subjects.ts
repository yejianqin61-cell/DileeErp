import { NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import type { PrismaService } from "../../platform/database/prisma.service";
import { accountingSubjectKey, INPUT_TAX_SUBJECT_NAMES } from "./accounting-subject-catalog";
import { voucherLinesFor, voucherSummaryForEntry, type VoucherLineDraft } from "./voucher.domain";

export type DbClient = PrismaService | Prisma.TransactionClient;

export const ENTRY_INCLUDE = {
  subject: { select: { id: true, category: true, name: true } },
  categorySubject: { select: { id: true, category: true, name: true } },
  settlementAccount: { select: { id: true, key: true, label: true } },
  bank: { select: { id: true, bankCode: true, bankName: true, accountNumber: true, accountName: true } },
} as const;

export type CashFlowEntryForDraft = {
  entryNo: string;
  entryDate: Date;
  counterpartyName: string;
  direction: string;
  amount: Prisma.Decimal;
  currency: string;
  settlementMethod: string | null;
  remark: string | null;
  subject: { id: string; category: string; name: string } | null;
  categorySubject?: { id: string; category: string; name: string } | null;
  settlementAccount: { label: string } | null;
  bank: { id: string; bankCode: string; bankName: string; accountNumber: string; accountName: string } | null;
};

export type VoucherLineInput = {
  direction: string;
  subject_key?: string;
  subject_label?: string;
  summary?: string;
  amount: string;
  bank_id?: string | null;
  subject_id?: string | null;
  business_subject_id?: string | null;
};

export type LineWithSubjectRefs = VoucherLineDraft & {
  cash_flow_entry_id?: string | null;
  subject_id?: string | null;
  business_subject_id?: string | null;
  business_subject_label?: string | null;
};

/** 银行账户显示名（银行名 + 账号），与全站及凭证纸一致。 */
export function bankAccountLabel(bank: { bankName: string; accountNumber: string } | null | undefined): string | null {
  if (!bank) return null;
  return `${bank.bankName}${bank.accountNumber}`;
}

export function voucherInvalid(code: string, message: string, details: Array<Record<string, unknown>> = []) {
  return new UnprocessableEntityException({ code, message, details });
}

export function voucherNotFound(code: string, message: string) {
  return new NotFoundException({ code, message, details: [] });
}

/** `YYYY-MM-DD` → UTC 零点；非法格式直接 422。 */
export function parseVoucherDate(value: string): Date {
  const text = (value ?? "").slice(0, 10);
  const date = new Date(`${text}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(date.valueOf())) {
    throw voucherInvalid("INVALID_VOUCHER_DATE", "凭证日期无效（应为 YYYY-MM-DD）");
  }
  return date;
}

export function sumLinesByDirection(lines: Array<{ direction: string; amount: string }>, direction: string): Prisma.Decimal {
  return lines
    .filter((line) => line.direction === direction)
    .reduce((sum, line) => sum.plus(new Prisma.Decimal(line.amount)), new Prisma.Decimal(0));
}

/** 校验分录方向/金额/科目并重排 line_no；保留 `bank_id: undefined` 以区分「未传（沿用）」与「显式清空（null）」。 */
export function normalizeVoucherLines(input: VoucherLineInput[], currency: string): Array<VoucherLineDraft & { cash_flow_entry_id: null }> {
  if (!input.length) throw voucherInvalid("VOUCHER_LINE_REQUIRED", "凭证至少需要一条分录");
  return input.map((line, index) => {
    if (!["debit", "credit"].includes(line.direction)) throw voucherInvalid("INVALID_VOUCHER_DIRECTION", "分录方向只能是借或贷");
    const label = (line.subject_label ?? line.subject_key ?? "").trim();
    if (!label) throw voucherInvalid("VOUCHER_SUBJECT_REQUIRED", "每条分录都必须填科目");
    let amount: Prisma.Decimal;
    try {
      amount = new Prisma.Decimal(line.amount);
      if (amount.lte(0)) throw new Error();
    } catch {
      throw voucherInvalid("INVALID_VOUCHER_AMOUNT", "分录金额必须是大于零的十进制数");
    }
    return {
      line_no: index + 1,
      direction: line.direction as "debit" | "credit",
      subject_key: (line.subject_key ?? label).trim(),
      subject_label: label,
      summary: (line.summary ?? "").slice(0, 500),
      amount: amount.toFixed(4),
      currency,
      bank_id: line.bank_id,
      subject_id: line.subject_id,
      business_subject_id: line.business_subject_id,
      cash_flow_entry_id: null,
    };
  });
}

/** 分录落库统一形状。 */
export function buildVoucherLineData(
  audit: AuditService,
  voucherId: string,
  line: LineWithSubjectRefs,
  entryId: string | null,
  user: CurrentUser,
) {
  return {
    voucherId,
    lineNo: line.line_no,
    direction: line.direction,
    subjectKey: line.subject_key,
    subjectLabel: line.subject_label,
    summary: line.summary,
    amount: new Prisma.Decimal(line.amount),
    currency: line.currency,
    cashFlowEntryId: line.cash_flow_entry_id ?? entryId,
    bankId: line.bank_id ?? null,
    subjectId: line.subject_id ?? null,
    businessSubjectId: line.business_subject_id ?? null,
    businessSubjectLabel: line.business_subject_label ?? null,
    ...audit.create(user),
  };
}

/** 按名称候选链取第一个存在且启用的会计科目。 */
export async function findSubjectByName(db: DbClient, names: readonly string[], message: string) {
  if (!names.length) throw voucherInvalid("VOUCHER_SUBJECT_REQUIRED", "挂账需要指定对方科目");
  const candidates = await db.accountingSubject.findMany({
    where: { name: { in: [...names] }, deletedAt: null, isActive: true },
    select: { category: true, name: true },
  });
  const found = names
    .map((name) => candidates.find((candidate) => candidate.name === name))
    .find((row): row is { category: string; name: string } => Boolean(row));
  if (!found) throw voucherInvalid("ACCOUNTING_SUBJECT_NOT_FOUND", message);
  return { key: accountingSubjectKey(found.category, found.name), label: found.name };
}

/** 按 id 取存在且启用的会计科目，缺失显式 422。 */
export async function findSubjectById(db: DbClient, id: string, message: string) {
  const found = await db.accountingSubject.findFirst({
    where: { id, deletedAt: null, isActive: true },
    select: { category: true, name: true },
  });
  if (!found) throw voucherInvalid("ACCOUNTING_SUBJECT_NOT_FOUND", message);
  return { key: accountingSubjectKey(found.category, found.name), label: found.name };
}

/** 按 `INPUT_TAX_SUBJECT_NAMES` 优先级与 `sortOrder` 解析进项税科目；未命中返回 `null`。 */
export async function resolveInputTaxSubject(db: DbClient) {
  const candidates = await db.accountingSubject.findMany({
    where: { name: { in: [...INPUT_TAX_SUBJECT_NAMES] }, deletedAt: null, isActive: true },
    select: { category: true, name: true },
    orderBy: [{ sortOrder: "asc" }],
  });
  const found = INPUT_TAX_SUBJECT_NAMES
    .map((name) => candidates.find((candidate) => candidate.name === name))
    .find((row): row is { category: string; name: string } => Boolean(row));
  return found ? { key: accountingSubjectKey(found.category, found.name), label: found.name } : null;
}

/** 解析业务辅助核算科目（不存在或已停用时返回 `null`，不阻塞记账）。 */
export async function resolveBusinessSubject(db: DbClient, id: string | null | undefined) {
  const key = (id ?? "").trim();
  if (!key) return null;
  const found = await db.accountingSubject.findFirst({
    where: { id: key, deletedAt: null, isActive: true },
    select: { id: true, name: true },
  });
  return found ? { id: found.id, label: found.name } : null;
}

/** 提取分录行的记账科目名：优先取 `subject_key` 的 `分类/名称` 后半段，回退 `subject_label`。 */
export function subjectNameOfLine(line: { subject_key?: string | null; subject_label?: string | null }): string {
  const key = (line.subject_key ?? "").trim();
  const label = (line.subject_label ?? "").trim();
  const slash = key.indexOf("/");
  const fromKey = slash >= 0 ? key.slice(slash + 1).trim() : key;
  return fromKey || label;
}

async function resolveSubjectIdsByName(
  db: DbClient,
  lines: ReadonlyArray<{ subject_key?: string | null; subject_label?: string | null }>,
): Promise<Map<string, string>> {
  const names = [...new Set(lines.map((line) => subjectNameOfLine(line)).filter(Boolean))];
  if (!names.length) return new Map();
  const rows = await db.accountingSubject.findMany({
    where: { name: { in: names }, deletedAt: null, isActive: true },
    select: { id: true, name: true },
  });
  const byName = new Map<string, string[]>();
  for (const row of rows) byName.set(row.name, [...(byName.get(row.name) ?? []), row.id]);
  const resolved = new Map<string, string>();
  for (const [name, ids] of byName) if (ids.length === 1) resolved.set(name, ids[0]);
  return resolved;
}

/** 批量补齐分录的 `subject_id` 与业务科目辅助核算快照（唯一同名命中才绑定，歧义留空）。 */
export async function withLineSubjects<
  T extends { subject_key?: string | null; subject_label?: string | null; subject_id?: string | null; business_subject_id?: string | null },
>(
  db: DbClient,
  lines: T[],
): Promise<Array<T & { subject_id: string | null; business_subject_id: string | null; business_subject_label: string | null }>> {
  if (!lines.length) return [];
  const nameToId = await resolveSubjectIdsByName(db, lines);
  const businessIds = [...new Set(lines.map((line) => line.business_subject_id).filter((id): id is string => Boolean(id)))];
  const businessRows = businessIds.length
    ? await db.accountingSubject.findMany({ where: { id: { in: businessIds }, deletedAt: null, isActive: true }, select: { id: true, name: true } })
    : [];
  const businessLabelById = new Map(businessRows.map((row) => [row.id, row.name]));
  return lines.map((line) => {
    const subjectId = line.subject_id === undefined ? nameToId.get(subjectNameOfLine(line)) ?? null : line.subject_id ?? null;
    const businessId = line.business_subject_id ?? null;
    const businessLabel = businessId ? businessLabelById.get(businessId) ?? null : null;
    return {
      ...line,
      subject_id: subjectId,
      business_subject_id: businessId && businessLabel ? businessId : null,
      business_subject_label: businessLabel,
    };
  });
}

/** 校验分录引用的全部银行账户存在且未软删。 */
export async function assertBanksExist(db: DbClient, bankIds: Array<string | null | undefined>): Promise<void> {
  const ids = [...new Set(bankIds.filter((id): id is string => Boolean(id)))];
  if (!ids.length) return;
  const found = await db.bank.findMany({ where: { id: { in: ids }, deletedAt: null }, select: { id: true } });
  const known = new Set(found.map((row) => row.id));
  const missing = ids.filter((id) => !known.has(id));
  if (missing.length) throw voucherInvalid("VOUCHER_BANK_NOT_FOUND", `分录引用的银行账户不存在或已删除：${missing.join("、")}`);
}

/** 由一条收支流水生成凭证分录与摘要（新建、重新生成、历史纠正共用）。 */
export async function buildDraftForCashFlowEntry(
  db: DbClient,
  entry: CashFlowEntryForDraft,
  options: { resolveIds?: boolean } = {},
) {
  const resolveIds = options.resolveIds ?? true;
  const bankLabel = bankAccountLabel(entry.bank);
  const voucherEntry = {
    entryNo: entry.entryNo,
    entryDate: entry.entryDate,
    counterpartyName: entry.counterpartyName,
    direction: entry.direction,
    amount: entry.amount,
    currency: entry.currency,
    subjectKey: entry.subject ? accountingSubjectKey(entry.subject.category, entry.subject.name) : "未分类",
    subjectLabel: entry.subject?.name ?? "未分类",
    categorySubjectLabel: entry.categorySubject?.name ?? null,
    settlementMethod: entry.settlementMethod,
    settlementAccountLabel: entry.settlementAccount?.label ?? null,
    remark: entry.remark,
    bankId: entry.bank?.id ?? null,
    bankLabel,
    bankCode: entry.bank?.bankCode ?? null,
    bankName: entry.bank?.bankName ?? null,
    accountName: entry.bank?.accountName ?? null,
  };
  const lines = voucherLinesFor(voucherEntry);
  const businessLineIndex = entry.direction === "income" ? 1 : 0;
  const withBusiness = entry.categorySubject
    ? lines.map((line, index) => (index === businessLineIndex ? { ...line, business_subject_id: entry.categorySubject!.id } : line))
    : lines;
  return {
    lines: resolveIds ? await withLineSubjects(db, withBusiness) : withBusiness,
    bankId: lines.find((line) => line.bank_id)?.bank_id ?? null,
    summary: voucherSummaryForEntry(voucherEntry),
  };
}
