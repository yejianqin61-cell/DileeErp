/**
 * 财务三大报表的**口径内核**（纯函数，不碰数据库、不碰 Excel）。
 *
 * 子模块职责拆分：
 *   - `finance-three-statements-subjects.helper.ts`：科目归集键、资金科目判定、成本两拨与匹配原语；
 *   - `finance-three-statements-rows.helper.ts`：三张表的标准行定义、初始映射认领与覆盖度守卫；
 *   - 本文件：凭证分录聚合、公式求值、未归位科目收集以及资产负债表 / 利润表 / 现金流量表计算引擎，并统一对外重导出完整口径契约。
 */

import { accountingSubjectKey } from "./accounting-subject-catalog";
import {
  type StatementFlow,
  type StatementRowIndex,
  type StatementScope,
  mappedRowOf,
} from "./finance-statement-rows";
import {
  BALANCE_SHEET_ASSETS,
  BALANCE_SHEET_EQUITIES,
  CASH_FLOW_STATEMENT,
  type CoverageReport,
  INCOME_STATEMENT,
  STATEMENT_ROWS,
  STATEMENT_SCOPE_ROWS,
  type StatementId,
  type StatementRow,
  checkStatementCoverage,
  initialStatementRowClaimsOf,
  statementNotes,
} from "./finance-three-statements-rows.helper";
import {
  FUND_SUBJECT_NAMES,
  INVENTORY_COST_SUBJECT_NAMES,
  PERIOD_COST_SUBJECT_NAMES,
  SUBJECT_ID_KEY_PREFIX,
  type SubjectMatch,
  type SubjectRef,
  type SubjectRefs,
  formatStatementValue,
  isFundSubject,
  isSubjectIdKey,
  normalizeSubjectKey,
  splitSubjectKey,
  subjectIdKeyOf,
  subjectIdOfKey,
  subjectKeyOfLine,
  subjectLabelOfKey,
  subjectRefOfKey,
} from "./finance-three-statements-subjects.helper";
import { toUnits } from "./money";

export {
  BALANCE_SHEET_ASSETS,
  BALANCE_SHEET_EQUITIES,
  CASH_FLOW_STATEMENT,
  FUND_SUBJECT_NAMES,
  INCOME_STATEMENT,
  INVENTORY_COST_SUBJECT_NAMES,
  PERIOD_COST_SUBJECT_NAMES,
  STATEMENT_ROWS,
  STATEMENT_SCOPE_ROWS,
  SUBJECT_ID_KEY_PREFIX,
  checkStatementCoverage,
  formatStatementValue,
  initialStatementRowClaimsOf,
  isFundSubject,
  isSubjectIdKey,
  normalizeSubjectKey,
  splitSubjectKey,
  statementNotes,
  subjectIdKeyOf,
  subjectIdOfKey,
  subjectKeyOfLine,
  subjectLabelOfKey,
  subjectRefOfKey,
  type CoverageReport,
  type StatementId,
  type StatementRow,
  type SubjectMatch,
  type SubjectRef,
  type SubjectRefs,
};

/* --------------------------------------------------------------------------- 取数（聚合） */

/** 凭证分录（只取报表要用的列，避免与 Prisma 类型耦合）。 */
export type StatementVoucherLine = {
  subjectKey: string;
  /** 记账科目 id（有 id 就按 id 归集，为空回退 `subjectKey` 文本匹配）。 */
  subjectId?: string | null;
  direction: "debit" | "credit" | string;
  amount: string;
};

/** 一张凭证：报表按凭证为单位配对资金分录与业务分录。 */
export type StatementVoucher = {
  id: string;
  lines: readonly StatementVoucherLine[];
  /** 来源收支流水的「收支类目」（现金流量表落行优先使用）。 */
  categorySubject?: { subjectId?: string | null; category: string; name: string } | null;
};

export type SummedAmount = { debit: bigint; credit: bigint };

/** 借方余额（资产/成本/费用类看它；备抵科目天然为负）。 */
export function debitBalance(summed: SummedAmount | undefined): bigint {
  return summed ? summed.debit - summed.credit : 0n;
}

/** 贷方余额（负债/权益/收入类看它）。 */
export function creditBalance(summed: SummedAmount | undefined): bigint {
  return summed ? summed.credit - summed.debit : 0n;
}

/** 把凭证分录按科目累计（借贷分开，`subject_id` 优先）。 */
export function sumVoucherLines(lines: readonly StatementVoucherLine[]): Map<string, SummedAmount> {
  const summed = new Map<string, SummedAmount>();
  for (const line of lines) {
    const key = subjectKeyOfLine(line);
    const bucket = summed.get(key) ?? { debit: 0n, credit: 0n };
    const units = toUnits(line.amount);
    if (line.direction === "debit") bucket.debit += units;
    else bucket.credit += units;
    summed.set(key, bucket);
  }
  return summed;
}

/** 一行报表算出来的值（`value: null` = 段落行或需要手填的格子）。 */
export type StatementLineValue = {
  row: number | null;
  label: string;
  value: bigint | null;
  section?: boolean;
  manual?: boolean;
  note?: string;
};

/** 没有归到任何报表行的科目及其余额（上层必须写进表尾，不能静默丢掉）。 */
export type UnmappedSubject = { subjectKey: string; balance: bigint };

function isAssignableStatementRow(row: StatementRow): row is StatementRow & { row: number } {
  return row.row !== null && !row.section && !row.manual && !row.sumOf && !row.minusRows;
}

function directValues(
  rows: readonly StatementRow[],
  balances: ReadonlyMap<string, SummedAmount>,
  defaultSide: "debit" | "credit",
  subjectRefs: SubjectRefs | undefined,
  scope: StatementScope,
  statementRows: StatementRowIndex | undefined,
) {
  const values = new Map<number, bigint>();
  const claimed = new Set<string>();
  for (const row of rows) {
    if (!isAssignableStatementRow(row)) continue;
    const side = row.side ?? defaultSide;
    const flow: StatementFlow = row.flow ?? "";
    let total = 0n;
    for (const [subjectKey, summed] of balances) {
      const ref = subjectRefOfKey(subjectKey, subjectRefs);
      if (!ref) continue;
      const { category, name } = ref;
      const mapped = mappedRowOf(statementRows, scope, flow, subjectIdOfKey(subjectKey));
      const belongs = mapped === null ? Boolean(row.match?.(category, name)) : mapped === row.row;
      if (!belongs) continue;
      if (claimed.has(subjectKey)) {
        throw new Error(`科目 ${subjectLabelOfKey(subjectKey, subjectRefs)} 在 ${scope} 中被多行重复认领`);
      }
      total += side === "credit" ? creditBalance(summed) : debitBalance(summed);
      claimed.add(subjectKey);
    }
    values.set(row.row, total);
  }
  return { values, claimed };
}

/** 公式行（`sumOf` − `minusRows`）。被引用的行必须在数组里排在前面。 */
function evaluateRows(rows: readonly StatementRow[], direct: Map<number, bigint>): Map<number, bigint> {
  const values = new Map<number, bigint>(direct);
  for (const row of rows) {
    if (row.row === null || (!row.sumOf && !row.minusRows)) continue;
    let total = 0n;
    for (const at of row.sumOf ?? []) total += values.get(at) ?? 0n;
    for (const at of row.minusRows ?? []) total -= values.get(at) ?? 0n;
    values.set(row.row, total);
  }
  return values;
}

function toLineValues(rows: readonly StatementRow[], values: ReadonlyMap<number, bigint>): StatementLineValue[] {
  return rows.map((row) => ({
    row: row.row,
    label: row.label,
    value: row.section || row.manual || row.row === null ? null : values.get(row.row) ?? 0n,
    ...(row.section ? { section: true as const } : {}),
    ...(row.manual ? { manual: true as const } : {}),
    ...(row.note ? { note: row.note } : {}),
  }));
}

/** 有净余额但没有任何一行认领的科目（零净余额科目不算缺口，避免红冲抵消后污染表尾）。 */
function unmappedOf(balances: ReadonlyMap<string, SummedAmount>, claimed: ReadonlySet<string>, absorbed: ReadonlySet<string>, subjectRefs?: SubjectRefs): UnmappedSubject[] {
  const unmapped: UnmappedSubject[] = [];
  for (const [subjectKey, summed] of balances) {
    if (claimed.has(subjectKey) || absorbed.has(subjectKey)) continue;
    const balance = debitBalance(summed);
    if (balance === 0n) continue;
    unmapped.push({ subjectKey: subjectLabelOfKey(subjectKey, subjectRefs), balance });
  }
  return unmapped.sort((left, right) => left.subjectKey.localeCompare(right.subjectKey));
}

/* --------------------------------------------------------------------------- 资产负债表 */

export type StatementOpening = { money?: bigint; retained?: bigint };

export type BalanceSheetInput = {
  balances: ReadonlyMap<string, SummedAmount>;
  opening?: StatementOpening;
  subjectRefs?: SubjectRefs;
  statementRows?: StatementRowIndex;
};

export type BalanceSheetResult = {
  assets: StatementLineValue[];
  equities: StatementLineValue[];
  totalAssets: bigint;
  totalEquities: bigint;
  difference: bigint;
  balanced: boolean;
  retainedEarnings: bigint;
  retainedFromProfit: bigint;
  openingDifference: bigint;
  unmapped: UnmappedSubject[];
  notes: string[];
};

const INCOME_ASSIGNABLE_ROWS = new Set<number>(
  INCOME_STATEMENT.filter(isAssignableStatementRow).map((row) => row.row),
);

export function buildBalanceSheet(input: BalanceSheetInput): BalanceSheetResult {
  const opening = input.opening ?? {};
  const assets = directValues(BALANCE_SHEET_ASSETS, input.balances, "debit", input.subjectRefs, "balance-sheet-assets", input.statementRows);
  if (opening.money) assets.values.set(1, (assets.values.get(1) ?? 0n) + opening.money);
  const assetValues = evaluateRows(BALANCE_SHEET_ASSETS, assets.values);

  const equities = directValues(BALANCE_SHEET_EQUITIES, input.balances, "credit", input.subjectRefs, "balance-sheet-equities", input.statementRows);

  const absorbed = new Set<string>([...assets.claimed, ...equities.claimed]);
  let retainedFromProfit = 0n;
  for (const [subjectKey, summed] of input.balances) {
    if (absorbed.has(subjectKey)) continue;
    const ref = subjectRefOfKey(subjectKey, input.subjectRefs);
    if (!ref) continue;
    const { category, name } = ref;
    const incomeMapped = mappedRowOf(input.statementRows, "income-statement", "", subjectIdOfKey(subjectKey));
    const isProfit = incomeMapped !== null
      ? INCOME_ASSIGNABLE_ROWS.has(incomeMapped)
      : (category === "损益类" || (category === "成本类" && PERIOD_COST_SUBJECT_NAMES.includes(name)));
    if (!isProfit) continue;
    absorbed.add(subjectKey);
    retainedFromProfit += creditBalance(summed);
  }
  const retainedEarnings = (equities.values.get(32) ?? 0n) + retainedFromProfit + (opening.retained ?? 0n);
  equities.values.set(32, retainedEarnings);
  const equityValues = evaluateRows(BALANCE_SHEET_EQUITIES, equities.values);

  const totalAssets = assetValues.get(34) ?? 0n;
  const totalEquities = equityValues.get(34) ?? 0n;
  const difference = totalAssets - totalEquities;
  const openingDifference = (opening.money ?? 0n) - (opening.retained ?? 0n);
  const notes = statementNotes(BALANCE_SHEET_ASSETS).concat(statementNotes(BALANCE_SHEET_EQUITIES));
  if (openingDifference !== 0n) {
    notes.push(`期初余额只填了货币资金 ${formatStatementValue(openingDifference)}：系统还没有「科目期初余额表」，`
      + `对应的权益/负债期初无处可填，所以勾稽差额 = ${formatStatementValue(openingDifference)}（不是算错了）`);
  }
  return {
    assets: toLineValues(BALANCE_SHEET_ASSETS, assetValues),
    equities: toLineValues(BALANCE_SHEET_EQUITIES, equityValues),
    totalAssets,
    totalEquities,
    difference,
    balanced: difference === 0n,
    retainedEarnings,
    retainedFromProfit,
    openingDifference,
    unmapped: unmappedOf(input.balances, absorbed, new Set(), input.subjectRefs),
    notes,
  };
}

/* --------------------------------------------------------------------------- 利润表 */

export type IncomeStatementResult = {
  lines: StatementLineValue[];
  operatingProfit: bigint;
  totalProfit: bigint;
  netProfit: bigint;
  unmapped: UnmappedSubject[];
  notes: string[];
};

export function buildIncomeStatement(
  movements: ReadonlyMap<string, SummedAmount>,
  subjectRefs?: SubjectRefs,
  statementRows?: StatementRowIndex,
): IncomeStatementResult {
  const income = directValues(INCOME_STATEMENT, movements, "debit", subjectRefs, "income-statement", statementRows);
  const values = evaluateRows(INCOME_STATEMENT, income.values);
  const fundKeys = new Set([...movements.keys()].filter((key) => isFundSubject(key, subjectRefs)));
  return {
    lines: toLineValues(INCOME_STATEMENT, values),
    operatingProfit: values.get(14) ?? 0n,
    totalProfit: values.get(17) ?? 0n,
    netProfit: values.get(19) ?? 0n,
    unmapped: unmappedOf(movements, income.claimed, fundKeys, subjectRefs),
    notes: statementNotes(INCOME_STATEMENT),
  };
}

/* --------------------------------------------------------------------------- 现金流量表 */

export type CashFlowInput = {
  vouchers: readonly StatementVoucher[];
  cashOpening?: bigint;
  exchangeEffect?: bigint;
  subjectRefs?: SubjectRefs;
  statementRows?: StatementRowIndex;
};

export type CashFlowResult = {
  lines: StatementLineValue[];
  netIncrease: bigint;
  closing: bigint;
  unmapped: Array<{ subjectKey: string; amount: bigint }>;
  nonCashVouchers: number;
  internalTransfers: number;
  notes: string[];
};

/** 将实际资金变动总额按对方业务分录原始金额比例精确分摊（余数落在末行，保证分摊之和严格等于 targetAmount）。 */
function allocateProportionalUnits(rawUnits: readonly bigint[], targetAmount: bigint): bigint[] {
  if (rawUnits.length === 0) return [];
  const rawSum = rawUnits.reduce((sum, item) => sum + item, 0n);
  if (rawSum === targetAmount) return [...rawUnits];
  if (rawSum === 0n || rawUnits.length === 1) {
    return rawUnits.map((_, idx) => (idx === rawUnits.length - 1 ? targetAmount : 0n));
  }
  const allocated: bigint[] = [];
  let distributed = 0n;
  for (let idx = 0; idx < rawUnits.length; idx += 1) {
    if (idx === rawUnits.length - 1) {
      allocated.push(targetAmount - distributed);
    } else {
      const share = (rawUnits[idx] * targetAmount) / rawSum;
      allocated.push(share);
      distributed += share;
    }
  }
  return allocated;
}

export function buildCashFlowStatement(input: CashFlowInput): CashFlowResult {
  const amounts = new Map<number, bigint>();
  const unmapped = new Map<string, bigint>();
  let nonCashVouchers = 0;
  let internalTransfers = 0;

  for (const voucher of input.vouchers) {
    const refs = input.subjectRefs;
    const isFundLine = (line: StatementVoucherLine) => isFundSubject(subjectKeyOfLine(line), refs);
    const fundLines = voucher.lines.filter(isFundLine);
    if (fundLines.length === 0) { nonCashVouchers += 1; continue; }
    if (voucher.lines.every(isFundLine)) { internalTransfers += 1; continue; }
    const businessLines = voucher.lines.filter((line) => !isFundLine(line));

    const rawCategoryName = voucher.categorySubject?.name?.trim();
    const categorySubject = rawCategoryName
      ? {
          category: (voucher.categorySubject!.category ?? "").trim(),
          name: rawCategoryName,
          subjectId: voucher.categorySubject!.subjectId?.trim() || null,
        }
      : null;

    let fundDebit = 0n;
    let fundCredit = 0n;
    let hasDebitFund = false;
    let hasCreditFund = false;
    for (const fund of fundLines) {
      const u = toUnits(fund.amount);
      if (fund.direction === "debit") {
        fundDebit += u;
        hasDebitFund = true;
      } else {
        fundCredit += u;
        hasCreditFund = true;
      }
    }

    let inflow: boolean;
    let targetFundAmount: bigint;
    if (hasDebitFund && !hasCreditFund) {
      inflow = true;
      targetFundAmount = fundDebit;
    } else if (hasCreditFund && !hasDebitFund) {
      inflow = false;
      targetFundAmount = fundCredit;
    } else {
      const netFund = fundDebit - fundCredit;
      if (netFund === 0n) { internalTransfers += 1; continue; }
      inflow = netFund > 0n;
      targetFundAmount = inflow ? netFund : -netFund;
    }

    if (targetFundAmount === 0n) continue;

    const flowKey: "in" | "out" = inflow ? "in" : "out";
    const assignableRows = CASH_FLOW_STATEMENT.filter(
      (candidate): candidate is StatementRow & { row: number } =>
        isAssignableStatementRow(candidate) && candidate.flow === flowKey,
    );
    const assignableRowSet = new Set<number>(assignableRows.map((candidate) => candidate.row));
    const opposite = businessLines.filter((line) => (inflow ? line.direction === "credit" : line.direction === "debit"));

    if (opposite.length === 0) {
      const fallbackKey = categorySubject
        ? accountingSubjectKey(categorySubject.category, categorySubject.name)
        : (businessLines[0] ? subjectLabelOfKey(subjectKeyOfLine(businessLines[0]), refs) : "未归位资金差额");
      unmapped.set(fallbackKey, (unmapped.get(fallbackKey) ?? 0n) + targetFundAmount);
      continue;
    }

    const allocatedUnits = allocateProportionalUnits(
      opposite.map((line) => toUnits(line.amount)),
      targetFundAmount,
    );

    for (let idx = 0; idx < opposite.length; idx += 1) {
      const line = opposite[idx];
      const units = allocatedUnits[idx];
      if (units === 0n) continue;
      const lineKey = subjectKeyOfLine(line);
      const ref = categorySubject ?? subjectRefOfKey(lineKey, refs);
      if (!ref) {
        const orphanKey = subjectLabelOfKey(lineKey, refs);
        unmapped.set(orphanKey, (unmapped.get(orphanKey) ?? 0n) + units);
        continue;
      }
      const subjectKey = categorySubject
        ? accountingSubjectKey(categorySubject.category, categorySubject.name)
        : subjectLabelOfKey(lineKey, refs);
      // categorySubject 存在时以其自身 subjectId 为唯一权威，严禁回落到分录上的应付/应收账款 subjectId。
      const lineSubjectId = categorySubject ? categorySubject.subjectId : subjectIdOfKey(lineKey);
      const mapped = mappedRowOf(input.statementRows, "cash-flow-statement", flowKey, lineSubjectId);
      let row: number | null;
      if (mapped !== null) {
        row = assignableRowSet.has(mapped) ? mapped : null;
      } else {
        row = assignableRows.find((candidate) => candidate.match?.(ref.category, ref.name))?.row ?? null;
      }
      if (row === null) {
        unmapped.set(subjectKey, (unmapped.get(subjectKey) ?? 0n) + units);
        continue;
      }
      amounts.set(row, (amounts.get(row) ?? 0n) + units);
    }
  }

  amounts.set(34, input.cashOpening ?? 0n);
  amounts.set(32, input.exchangeEffect ?? 0n);
  const values = evaluateRows(CASH_FLOW_STATEMENT, amounts);
  return {
    lines: toLineValues(CASH_FLOW_STATEMENT, values),
    netIncrease: values.get(33) ?? 0n,
    closing: values.get(35) ?? 0n,
    unmapped: [...unmapped.entries()]
      .filter(([, amount]) => amount !== 0n)
      .map(([subjectKey, amount]) => ({ subjectKey, amount }))
      .sort((left, right) => left.subjectKey.localeCompare(right.subjectKey)),
    nonCashVouchers,
    internalTransfers,
    notes: statementNotes(CASH_FLOW_STATEMENT),
  };
}
