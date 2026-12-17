/**
 * Wave 3 Step 2 Backend Adversarial QA Test Suite (Commit 9d50de83 vs ddb64bf1)
 *
 * Targets:
 *   1. finance-three-statements.ts + finance-three-statements-subjects.helper.ts + finance-three-statements-rows.helper.ts
 *   2. employee-roster.ts + employee-roster-schema.helper.ts + employee-roster-fields.helper.ts
 *   3. raw-material-movements.service.ts + raw-material-cross-order.helper.ts + raw-material-derived.helper.ts
 *      + raw-material-preview.helper.ts + platform/database/pg-locks.ts
 *
 * Run:
 *   node --test /home/yejianqin/.gemini/antigravity/brain/49bc6109-1c22-403e-8e66-7c4446d89ba1/scratch/wave3-backend-adversarial.test.cjs
 */

const assert = require("node:assert/strict");
const path = require("node:path");
const util = require("node:util");
const { test, describe } = require("node:test");

const REPO_ROOT = process.env.DILEE_REPO_ROOT || path.resolve(__dirname, "..", "..", "..", "..");
module.paths.unshift(path.join(REPO_ROOT, "node_modules"));

const { Prisma } = require("@prisma/client");
const statements = require(path.join(REPO_ROOT, "apps/api/dist/modules/finance/finance-three-statements.js"));
const statementRowsMod = require(path.join(REPO_ROOT, "apps/api/dist/modules/finance/finance-statement-rows.js"));
const moneyMod = require(path.join(REPO_ROOT, "apps/api/dist/modules/finance/money.js"));
const catalogMod = require(path.join(REPO_ROOT, "apps/api/dist/modules/finance/accounting-subject-catalog.js"));

const roster = require(path.join(REPO_ROOT, "apps/api/dist/modules/production/employee-roster.js"));

const { RawMaterialMovementsService } = require(path.join(REPO_ROOT, "apps/api/dist/modules/production/raw-material-movements.service.js"));
const crossOrderHelper = require(path.join(REPO_ROOT, "apps/api/dist/modules/production/raw-material-cross-order.helper.js"));
const derivedHelper = require(path.join(REPO_ROOT, "apps/api/dist/modules/production/raw-material-derived.helper.js"));
const pgLocks = require(path.join(REPO_ROOT, "apps/api/dist/platform/database/pg-locks.js"));

const debit = (subjectKey, amount, subjectId = null) => ({ subjectKey, subjectId, direction: "debit", amount });
const credit = (subjectKey, amount, subjectId = null) => ({ subjectKey, subjectId, direction: "credit", amount });

/* ============================================================================
 * MODULE 1: FINANCE THREE STATEMENTS
 * ========================================================================== */

describe("Module 1: finance-three-statements adversarial probes", () => {
  test("1.0 [Guard] Public runtime export parity with pre-refactor contract & mapping script", () => {
    const expectedExports = [
      "BALANCE_SHEET_ASSETS",
      "BALANCE_SHEET_EQUITIES",
      "CASH_FLOW_STATEMENT",
      "FUND_SUBJECT_NAMES",
      "INCOME_STATEMENT",
      "INVENTORY_COST_SUBJECT_NAMES",
      "PERIOD_COST_SUBJECT_NAMES",
      "STATEMENT_ROWS",
      "STATEMENT_SCOPE_ROWS",
      "SUBJECT_ID_KEY_PREFIX",
      "buildBalanceSheet",
      "buildCashFlowStatement",
      "buildIncomeStatement",
      "checkStatementCoverage",
      "creditBalance",
      "debitBalance",
      "formatStatementValue",
      "initialStatementRowClaimsOf",
      "isFundSubject",
      "isSubjectIdKey",
      "normalizeSubjectKey",
      "splitSubjectKey",
      "statementNotes",
      "subjectIdKeyOf",
      "subjectIdOfKey",
      "subjectKeyOfLine",
      "subjectLabelOfKey",
      "subjectRefOfKey",
      "sumVoucherLines",
    ];
    for (const sym of expectedExports) {
      assert.ok(sym in statements, `Missing public export ${sym} on finance-three-statements`);
    }
    const report = statements.initialStatementRowClaimsOf(catalogMod.ACCOUNTING_SUBJECT_SEEDS);
    assert.deepEqual(report.doubles, []);
    assert.deepEqual(report.uncovered, []);
  });

  test("1.1 [CRITICAL F1-A] buildCashFlowStatement: compound voucher with 2 fund lines + 2 expense lines MUST NOT double-count (100 Bank + 50 Cash paying 80 Rent + 70 Utilities = 150, not 300)", () => {
    const vouchers = [
      {
        id: "v-compound-2x2",
        lines: [
          debit("成本类/房租费", "80.00"),
          debit("成本类/水电费", "70.00"),
          credit("资产类/银行存款", "100.00"),
          credit("资产类/库存现金", "50.00"),
        ],
      },
    ];
    const cf = statements.buildCashFlowStatement({ vouchers, cashOpening: 0n });
    const row8 = cf.lines.find((l) => l.row === 8);
    assert.equal(
      row8.value,
      moneyMod.toUnits("150.00"),
      `Expected operating cash outflow 150.00 (1500000n), got ${statements.formatStatementValue(row8.value)} (${row8.value})`,
    );
    assert.equal(cf.netIncrease, moneyMod.toUnits("-150.00"));
    assert.equal(cf.closing, moneyMod.toUnits("-150.00"));
  });

  test("1.2 [CRITICAL F1-B] buildCashFlowStatement: mixed cash + accrual voucher (100 Expense = 30 Bank + 70 AP) MUST only count actual 30 cash outflow, reconciling with Balance Sheet money", () => {
    const lines = [
      debit("损益类/管理费用", "100.00"),
      credit("资产类/银行存款", "30.00"),
      credit("负债类/应付账款", "70.00"),
    ];
    const bs = statements.buildBalanceSheet({ balances: statements.sumVoucherLines(lines) });
    const cf = statements.buildCashFlowStatement({ vouchers: [{ id: "v-partial-cash", lines }], cashOpening: 0n });
    const bsMoney = bs.assets.find((l) => l.row === 1).value;
    assert.equal(bsMoney, moneyMod.toUnits("-30.00"));
    assert.equal(
      cf.closing,
      bsMoney,
      `Cash Flow closing (${statements.formatStatementValue(cf.closing)}) diverged from Balance Sheet 货币资金 (${statements.formatStatementValue(bsMoney)})`,
    );
  });

  test("1.3 [CRITICAL F1-C] buildCashFlowStatement: collection with bank fee deducted on same voucher (98 Bank + 2 Fee = 100 AR) MUST yield net cash increase 98, not 100", () => {
    const lines = [
      debit("资产类/银行存款", "98.00"),
      debit("损益类/银行手续费", "2.00"),
      credit("资产类/应收账款", "100.00"),
    ];
    const bs = statements.buildBalanceSheet({ balances: statements.sumVoucherLines(lines) });
    const cf = statements.buildCashFlowStatement({ vouchers: [{ id: "v-fee-netting", lines }], cashOpening: 0n });
    const bsMoney = bs.assets.find((l) => l.row === 1).value;
    assert.equal(bsMoney, moneyMod.toUnits("98.00"));
    assert.equal(
      cf.netIncrease,
      moneyMod.toUnits("98.00"),
      `Expected net cash increase 98.00, got ${statements.formatStatementValue(cf.netIncrease)}`,
    );
  });

  test("1.4a [MAJOR F2-A] buildCashFlowStatement: categorySubject without subjectId MUST NOT fall back to voucher line's 应付账款 subjectId in statementRows", () => {
    const apId = "11111111-1111-4111-8111-111111111111";
    const subjectRefs = new Map([[statements.subjectIdKeyOf(apId), { category: "负债类", name: "应付账款" }]]);
    const statementRows = statementRowsMod.buildStatementRowIndex([
      { subjectId: apId, scope: "cash-flow-statement", flow: "out", row: 5 },
    ]);

    const cfLegacyCategory = statements.buildCashFlowStatement({
      vouchers: [
        {
          id: "v-ap-settled",
          lines: [debit("负债类/应付账款", "2700.00", apId), credit("资产类/银行存款", "2700.00")],
          categorySubject: { subjectId: null, category: "损益类", name: "销售费 推广费" },
        },
      ],
      subjectRefs,
      statementRows,
    });
    assert.equal(
      cfLegacyCategory.lines.find((l) => l.row === 8).value,
      moneyMod.toUnits("2700.00"),
      "categorySubject without subjectId was hijacked by voucher line's 应付账款 subjectId into Row 5!",
    );
    assert.equal(cfLegacyCategory.lines.find((l) => l.row === 5).value, 0n);
  });

  test("1.4b [MINOR F2-B] buildCashFlowStatement: categorySubject with whitespace-only name MUST fall back to voucher line instead of creating bogus '/   ' unmapped key", () => {
    const apId = "11111111-1111-4111-8111-111111111111";
    const subjectRefs = new Map([[statements.subjectIdKeyOf(apId), { category: "负债类", name: "应付账款" }]]);
    const statementRows = statementRowsMod.buildStatementRowIndex([
      { subjectId: apId, scope: "cash-flow-statement", flow: "out", row: 5 },
    ]);
    const cfWhitespaceCategory = statements.buildCashFlowStatement({
      vouchers: [
        {
          id: "v-blank-cat",
          lines: [debit("负债类/应付账款", "100.00", apId), credit("资产类/银行存款", "100.00")],
          categorySubject: { subjectId: "   ", category: "损益类", name: "   " },
        },
      ],
      subjectRefs,
      statementRows,
    });
    assert.equal(cfWhitespaceCategory.lines.find((l) => l.row === 5).value, moneyMod.toUnits("100.00"));
    assert.deepEqual(cfWhitespaceCategory.unmapped, []);
  });

  test("1.5a [MAJOR F3-A] buildBalanceSheet: renamed PERIOD_COST_SUBJECT_NAMES subject mapped via statementRows MUST remain in retainedFromProfit so Balance Sheet stays balanced", () => {
    const rentId = "22222222-2222-4222-8222-222222222222";
    const subjectRefs = new Map([[statements.subjectIdKeyOf(rentId), { category: "成本类", name: "厂房租金" }]]);
    const statementRows = statementRowsMod.buildStatementRowIndex([
      { subjectId: rentId, scope: "income-statement", flow: "", row: 2 },
    ]);
    const balances = statements.sumVoucherLines([
      debit("成本类/厂房租金", "200.00", rentId),
      credit("资产类/银行存款", "200.00"),
    ]);
    const isRes = statements.buildIncomeStatement(balances, subjectRefs, statementRows);
    const bsRes = statements.buildBalanceSheet({ balances, subjectRefs, statementRows });
    assert.equal(isRes.netProfit, moneyMod.toUnits("-200.00"));
    assert.equal(
      bsRes.retainedFromProfit,
      isRes.netProfit,
      `Balance Sheet retainedFromProfit (${bsRes.retainedFromProfit}) diverged from Income Statement netProfit (${isRes.netProfit}) after renaming 成本类 subject`,
    );
    assert.equal(bsRes.balanced, true);
    assert.deepEqual(bsRes.unmapped, []);
  });

  test("1.5b [MAJOR F3-B] buildBalanceSheet: subject explicitly mapped onto a Balance Sheet row via statementRows MUST NOT also double-count into retainedFromProfit", () => {
    const rdId = "33333333-3333-4333-8333-333333333333";
    const subjectRefs = new Map([[statements.subjectIdKeyOf(rdId), { category: "成本类", name: "研发支出" }]]);
    const statementRows = statementRowsMod.buildStatementRowIndex([
      { subjectId: rdId, scope: "balance-sheet-assets", flow: "", row: 28 },
    ]);
    const balances = statements.sumVoucherLines([
      debit("成本类/研发支出", "500.00", rdId),
      credit("资产类/银行存款", "500.00"),
    ]);
    const bsRes = statements.buildBalanceSheet({ balances, subjectRefs, statementRows });
    assert.equal(bsRes.assets.find((l) => l.row === 28).value, moneyMod.toUnits("500.00"));
    assert.equal(bsRes.balanced, true, `Expected balanced sheet (difference=0), got difference=${bsRes.difference}`);
  });

  test("1.6a [MAJOR F4-A] buildIncomeStatement: statementRows mapping to manual row 22 MUST NOT silently swallow balance", () => {
    const revId = "44444444-4444-4444-8444-444444444444";
    const subjectRefs = new Map([[statements.subjectIdKeyOf(revId), { category: "损益类", name: "自定义收入" }]]);
    const badIncomeMap = statementRowsMod.buildStatementRowIndex([
      { subjectId: revId, scope: "income-statement", flow: "", row: 22 },
    ]);
    const movements = statements.sumVoucherLines([
      debit("资产类/银行存款", "100.00"),
      credit("损益类/自定义收入", "100.00", revId),
    ]);
    let incomeSwallowed = false;
    try {
      const isRes = statements.buildIncomeStatement(movements, subjectRefs, badIncomeMap);
      incomeSwallowed = isRes.netProfit !== moneyMod.toUnits("100.00") && isRes.unmapped.length === 0;
    } catch {
      incomeSwallowed = false;
    }
    assert.equal(incomeSwallowed, false, "Income Statement silently swallowed balance mapped to manual row 22 (neither in netProfit nor in unmapped)!");
  });

  test("1.6b [MAJOR F4-B] buildCashFlowStatement: statementRows mapping to formula/non-existent row MUST NOT silently swallow cash", () => {
    const revId = "44444444-4444-4444-8444-444444444444";
    const subjectRefs = new Map([[statements.subjectIdKeyOf(revId), { category: "损益类", name: "自定义收入" }]]);
    const badCashMap = statementRowsMod.buildStatementRowIndex([
      { subjectId: revId, scope: "cash-flow-statement", flow: "in", row: 4 },
    ]);
    let cashSwallowed = false;
    try {
      const cfRes = statements.buildCashFlowStatement({
        vouchers: [{ id: "v1", lines: [debit("资产类/银行存款", "100.00"), credit("损益类/自定义收入", "100.00", revId)] }],
        subjectRefs,
        statementRows: badCashMap,
      });
      cashSwallowed = cfRes.netIncrease === 0n && cfRes.unmapped.length === 0;
    } catch {
      cashSwallowed = false;
    }
    assert.equal(cashSwallowed, false, "Cash Flow Statement silently swallowed cash mapped to formula row 4 (netIncrease=0 and unmapped=[])!");
  });

  test("1.7 [MINOR F5] Red-ink negative vouchers & orphan @id:<uuid> zero-net-balance unmapped consistency", () => {
    const orphanId = "99999999-9999-4999-8999-999999999999";
    const nonZeroOrphan = statements.sumVoucherLines([
      debit("资产类/银行存款", "50.00"),
      credit("未知/孤儿", "50.00", orphanId),
    ]);
    const bsOrphan = statements.buildBalanceSheet({ balances: nonZeroOrphan });
    assert.equal(bsOrphan.unmapped.length, 1);
    assert.equal(bsOrphan.unmapped[0].subjectKey, `@id:${orphanId}`);

    const zeroBalanceOrphan = statements.sumVoucherLines([
      debit("未知/孤儿", "100.00", orphanId),
      credit("未知/孤儿", "100.00", orphanId),
    ]);
    const bsZero = statements.buildBalanceSheet({ balances: zeroBalanceOrphan });
    assert.deepEqual(
      bsZero.unmapped,
      [],
      `Zero-balance subject should not pollute Balance Sheet unmapped: ${util.inspect(bsZero.unmapped)}`,
    );

    const cfZero = statements.buildCashFlowStatement({
      vouchers: [
        { id: "v1", lines: [debit("资产类/银行存款", "80.00"), credit("损益类/未归位科目", "80.00")] },
        { id: "v2", lines: [debit("资产类/银行存款", "-80.00"), credit("损益类/未归位科目", "-80.00")] },
      ],
    });
    assert.equal(cfZero.netIncrease, 0n);
    assert.deepEqual(
      cfZero.unmapped,
      [],
      `Canceled red-ink unmapped cash flow should not leave 0n entry: ${util.inspect(cfZero.unmapped)}`,
    );
  });
});

/* ============================================================================
 * MODULE 2: EMPLOYEE ROSTER
 * ========================================================================== */

describe("Module 2: employee-roster adversarial probes", () => {
  test("2.0 [Guard] parseRosterDate leap-year, Excel serial boundaries & parseIdCard / deriveContractStatus boundaries", () => {
    assert.equal(roster.parseRosterDate("2026-02-29"), null);
    assert.equal(roster.parseRosterDate("1900-02-29"), null);
    assert.equal(roster.parseRosterDate("2024-02-29")?.toISOString().slice(0, 10), "2024-02-29");
    assert.equal(roster.parseRosterDate(9999), null);
    assert.equal(roster.parseRosterDate(10000)?.toISOString().slice(0, 10), "1927-05-18");
    assert.equal(roster.parseRosterDate(45000.99)?.toISOString().slice(0, 10), "2023-03-15");
    assert.equal(roster.parseRosterDate(60000)?.toISOString().slice(0, 10), "2064-04-08");
    assert.equal(roster.parseIdCard("350212990229001").ok, false);
    const lowerX = roster.parseIdCard("11010519491231002x");
    assert.equal(lowerX.ok, true);
    const baseToday = new Date(Date.UTC(2026, 4, 1));
    assert.equal(roster.deriveContractStatus(new Date(Date.UTC(2026, 3, 30)), baseToday), "已过期");
    assert.equal(roster.deriveContractStatus(new Date(Date.UTC(2026, 4, 1)), baseToday), "即将过期");
    assert.equal(roster.deriveContractStatus(new Date(Date.UTC(2026, 5, 1)), baseToday), "即将过期");
    assert.equal(roster.deriveContractStatus(new Date(Date.UTC(2026, 5, 2)), baseToday), "正常");
    assert.equal(roster.fullYearsBetween(new Date(Date.UTC(2027, 0, 1)), baseToday), 0);
  });

  test("2.1a [MAJOR R1-A] flattenHeaderRow: trailing standalone child column after merged parent MUST NOT inherit lastParent", () => {
    const flattened = roster.flattenHeaderRow(
      ["姓名", "部门", "职务", "合同起止时间", "", ""],
      ["", "", "", "开始时间", "结束时间", "备注"],
    );
    assert.equal(flattened[3], "合同起止时间-开始时间");
    assert.equal(flattened[4], "合同起止时间-结束时间");
    assert.equal(flattened[5], "备注", `Trailing standalone child column "备注" was corrupted by lastParent bleed into "${flattened[5]}"`);
  });

  test("2.1b [MAJOR R1-B] flattenHeaderRow: leading blank parent cell MUST NOT prepend '-' to child cell", () => {
    const flattened = roster.flattenHeaderRow(
      ["", "姓名", "部门", "职务", "合同起止时间", ""],
      ["序号", "", "", "", "开始时间", "结束时间"],
    );
    assert.equal(flattened[0], "序号", `Leading blank parent corrupted child into "${flattened[0]}"`);
  });

  test("2.2 [MAJOR R2] locateHeaderRow: 2-level header with official 9–10 char column names in child row MUST still recognize sub-header", () => {
    const rows = [
      ["厦门迪礼花名册"],
      ["姓名", "部门", "职务", "合同起止时间", "", ""],
      ["", "", "", "开始时间", "结束时间", "紧急联络人联系电话"],
      ["张三", "生产部", "合片工", "2026-01-01", "2027-01-01", "13900001111"],
    ];
    const parsed = roster.parseEmployeeRosterRows(rows);
    assert.equal(parsed.errors.length, 0, `Sub-header row was misparsed as data row: ${JSON.stringify(parsed.errors)}`);
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0].contractStart?.toISOString().slice(0, 10), "2026-01-01");
    assert.equal(parsed.rows[0].contractEnd?.toISOString().slice(0, 10), "2027-01-01");
    assert.equal(parsed.rows[0].emergencyPhone, "13900001111");
  });

  test("2.3a [MAJOR R3-A] parseEmployeeRosterRows: documentLayout MUST NOT discard all data when a blank row immediately follows the header", () => {
    const leadingBlankRows = [
      ["在职员工花名册"],
      ["姓名", "部门", "职务", "员工类型"],
      ["", "", "", ""],
      ["张三", "生产部", "合片工", "车间"],
    ];
    const resLeading = roster.parseEmployeeRosterRows(leadingBlankRows);
    assert.equal(resLeading.blocked, false, `Leading blank row after header blocked entire import: ${JSON.stringify(resLeading.errors)}`);
    assert.equal(resLeading.rows.length, 1);
  });

  test("2.3b [MAJOR R3-B] parseEmployeeRosterRows: documentLayout MUST NOT silently drop valid employee rows after a mid-table blank separator row", () => {
    const midBlankRows = [
      ["在职员工花名册"],
      ["姓名", "部门", "职务", "员工类型"],
      ["张三", "生产部", "合片工", "车间"],
      [],
      ["李四", "办公室", "文员", "非车间"],
    ];
    const resMid = roster.parseEmployeeRosterRows(midBlankRows);
    assert.equal(resMid.rows.length, 2, `Mid-sheet blank row silently truncated valid employee row 李四 (imported=${resMid.rows.length})`);
  });

  test("2.4a [MAJOR R4-A] parseRosterDate: Date object vs ISO string for the same UTC instant MUST normalize to the same calendar day", () => {
    const instant = "2026-05-01T16:00:00.000Z";
    const fromDateObj = roster.parseRosterDate(new Date(instant));
    const fromIsoStr = roster.parseRosterDate(instant);
    assert.equal(
      fromDateObj?.toISOString(),
      fromIsoStr?.toISOString(),
      `parseRosterDate(new Date("${instant}")) => ${fromDateObj?.toISOString()} diverged from parseRosterDate("${instant}") => ${fromIsoStr?.toISOString()}`,
    );
  });

  test("2.4b [MAJOR R4-B] rosterDerived: Beijing calendar day boundary (00:00–07:59 CST) MUST evaluate birthdayThisMonth & contractStatus against Beijing date, not lagged UTC date", () => {
    const beijingMay1EarlyMorning = new Date("2026-04-30T17:00:00.000Z"); // 2026-05-01 01:00:00 +08:00
    const derived = roster.rosterDerived(
      {
        birthDate: new Date(Date.UTC(1992, 4, 20)), // May 20
        contractEnd: new Date(Date.UTC(2026, 3, 30)), // April 30
      },
      beijingMay1EarlyMorning,
    );
    assert.equal(derived.birthdayThisMonth, true, "At 01:00 Beijing time on May 1, May birthday reported false due to UTC month lag");
    assert.equal(derived.contractStatus, "已过期", "At 01:00 Beijing time on May 1, April 30 contract reported as not expired due to UTC date lag");
  });

  test("2.5 [MINOR R5] parseRosterDate: long-term contract Excel serial dates > 60000 (e.g. 2099-12-31 = serial 73050) MUST match string '2099-12-31'", () => {
    assert.equal(roster.parseRosterDate("2099-12-31")?.toISOString().slice(0, 10), "2099-12-31");
    assert.equal(
      roster.parseRosterDate(73050)?.toISOString().slice(0, 10),
      "2099-12-31",
      "Excel date serial 73050 (2099-12-31) was rejected while string '2099-12-31' was accepted",
    );
  });

  test("2.6 [MINOR R6] parseEmployeeRosterRows: idCardNo internal whitespace normalization & in-file duplicate id_card_no rejection", () => {
    const rows = [
      ["姓名", "部门", "职务", "员工类型", "身份证号码"],
      ["张三", "生产部", "合片工", "车间", "350212 19900520 0456"],
      ["李四", "生产部", "合片工", "车间", "350212199005200456"],
    ];
    const parsed = roster.parseEmployeeRosterRows(rows);
    assert.equal(parsed.rows[0]?.idCardNo, "350212199005200456", `Internal spaces remained in parsed idCardNo: "${parsed.rows[0]?.idCardNo}"`);
    assert.equal(parsed.rows.length, 1, "Duplicate id_card_no in the same import file was not rejected");
    assert.ok(parsed.errors.some((e) => e.row === 3), "Expected duplicate id_card_no error on row 3");
  });
});

/* ============================================================================
 * MODULE 3: RAW MATERIAL MOVEMENTS & PG-LOCKS
 * ========================================================================== */

describe("Module 3: raw-material-movements & pg-locks adversarial probes", () => {
  const user = { id: "1f7d261d-0089-4d32-9aa1-19942c41cb1d", username: "operator", display_name: "操作员" };
  const audit = {
    create: () => ({ createdBy: user.id, updatedBy: user.id }),
    update: () => ({ updatedBy: user.id }),
    softDelete: () => ({ deletedAt: new Date(), deletedBy: user.id }),
    record: async () => {},
  };

  test("3.0 [Guard] parseMovementQuantity & pg-locks table whitelist / $executeRaw void safety", async () => {
    for (const bad of ["", "0", "0.0000", "-1", "+1", "1e2", "1.12345", "100000000000000", " 1 ", "0x10", null, undefined, NaN, 10]) {
      assert.equal(crossOrderHelper.parseMovementQuantity(bad), null, `Expected null for ${String(bad)}`);
    }
    assert.equal(crossOrderHelper.parseMovementQuantity("99999999999999.9999")?.toString(), "99999999999999.9999");

    for (const badTable of ["users; DROP TABLE users;--", "__proto__", "constructor", "toString", "", null, undefined]) {
      await assert.rejects(
        () => pgLocks.lockRowForUpdate({ $queryRawUnsafe: async () => [] }, badTable, "00000000-0000-0000-0000-000000000000"),
        /Disallowed table/,
      );
    }

    let executeCalled = false;
    await pgLocks.advisoryXactLock(
      {
        $queryRawUnsafe: async () => { throw new Error("MUST NOT call $queryRawUnsafe for void pg_advisory_xact_lock"); },
        $queryRaw: async () => { throw new Error("MUST NOT call $queryRaw for void pg_advisory_xact_lock"); },
        $executeRaw: async () => { executeCalled = true; return 1; },
      },
      "mat-1|unit-1|__none__",
    );
    assert.equal(executeCalled, true);
    await assert.rejects(() => pgLocks.lockRowForUpdate({}, "materials", "00000000-0000-0000-0000-000000000000"), TypeError);
    await assert.rejects(() => pgLocks.advisoryXactLock({}, "k"), TypeError);
  });

  test("3.1 [CRITICAL M1] hydrateLinesWithCrossOrderSource: movement with 2 cross-order lines for SAME (material, unit, supplier) from DIFFERENT source orders MUST preserve each line's distinct source_production_order_id", () => {
    const movement = {
      lines: [
        { materialId: "mat-1", unitId: "unit-1", supplierId: "sup-1", quantity: new Prisma.Decimal("6"), remark: "借A单" },
        { materialId: "mat-1", unitId: "unit-1", supplierId: "sup-1", quantity: new Prisma.Decimal("4"), remark: "借B单" },
      ],
      risks: [
        {
          riskType: "CROSS_ORDER_SOURCE",
          context: {
            material_id: "mat-1",
            unit_id: "unit-1",
            supplier_id: "sup-1",
            source_production_order_id: "order-source-A",
            quantity: "6",
          },
        },
        {
          riskType: "CROSS_ORDER_SOURCE",
          context: {
            material_id: "mat-1",
            unit_id: "unit-1",
            supplier_id: "sup-1",
            source_production_order_id: "order-source-B",
            quantity: "4",
          },
        },
      ],
    };
    const hydrated = crossOrderHelper.hydrateLinesWithCrossOrderSource(movement);
    assert.equal(hydrated.length, 2);
    assert.notEqual(
      hydrated[0].source_production_order_id,
      hydrated[1].source_production_order_id,
      `hydrateLinesWithCrossOrderSource collapsed both lines onto "${hydrated[0].source_production_order_id}", breaking submitOutbound/postIssue!`,
    );
    assert.deepEqual(
      hydrated.map((l) => l.source_production_order_id),
      ["order-source-A", "order-source-B"],
    );
  });

  test("3.2a [CRITICAL M2-A] reopen(): MUST acquire FOR UPDATE lock on raw_material_movements in both pending_outbound and posted branches", async () => {
    const lockedTables = [];
    const movement = {
      id: "00000000-0000-4000-8000-000000000001",
      movementNo: "MI-1",
      documentType: "issue",
      status: "posted",
      productionOrderId: "order-1",
      orderNo: "DL260001",
      remark: null,
      lines: [{ id: "line-1", materialId: "mat-1", unitId: "unit-1", quantity: new Prisma.Decimal("5"), bomReferenceQuantity: null }],
    };
    const tx = {
      $queryRawUnsafe: async (sql) => { lockedTables.push(sql); return []; },
      $executeRawUnsafe: async () => 1,
      rawMaterialMovement: {
        findFirst: async () => movement,
        update: async ({ data }) => ({ ...movement, ...data }),
      },
      rawMaterialMovementLine: { count: async () => 0 },
      rawMaterialMovementRisk: { updateMany: async () => ({ count: 0 }) },
      inventoryFact: {
        findMany: async () => [{ materialId: "mat-1", unitId: "unit-1", inventoryCategory: "raw_material", quantityDelta: new Prisma.Decimal("-5") }],
        create: async ({ data }) => data,
      },
    };
    const prisma = {
      $transaction: async (fn) => fn(tx),
      rawMaterialMovement: { findFirst: async () => movement },
      rawMaterialMovementLine: { count: async () => 0 },
      inventoryFact: { findMany: async () => [] },
    };
    const service = new RawMaterialMovementsService(prisma, audit, {});
    await service.reopen(movement.id, "数量填错", user);
    assert.ok(
      lockedTables.some((sql) => sql.includes("FROM raw_material_movements") && sql.includes("FOR UPDATE")),
      `reopen() never locked raw_material_movements FOR UPDATE (locks=${JSON.stringify(lockedTables)})`,
    );
  });

  test("3.2b [CRITICAL M2-B] reopen(): MUST map Prisma P2034 serialization conflict to 409 VERSION_CONFLICT (not unhandled 500)", async () => {
    const movement = {
      id: "00000000-0000-4000-8000-000000000001",
      movementNo: "MI-1",
      documentType: "issue",
      status: "posted",
      productionOrderId: "order-1",
      orderNo: "DL260001",
      remark: null,
      lines: [{ id: "line-1", materialId: "mat-1", unitId: "unit-1", quantity: new Prisma.Decimal("5"), bomReferenceQuantity: null }],
    };
    const conflictPrisma = {
      $transaction: async () => {
        const err = new Error("Transaction failed due to a write conflict or a deadlock");
        err.code = "P2034";
        throw err;
      },
      rawMaterialMovement: { findFirst: async () => movement },
      rawMaterialMovementLine: { count: async () => 0 },
      inventoryFact: { findMany: async () => [] },
    };
    const conflictService = new RawMaterialMovementsService(conflictPrisma, audit, {});
    await assert.rejects(
      () => conflictService.reopen(movement.id, "并发回退", user),
      (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.code === "VERSION_CONFLICT",
      "reopen() leaked raw P2034 as unhandled 500 instead of 409 VERSION_CONFLICT",
    );
  });

  test("3.3 [CRITICAL M3] executeReopenPostedMovement: reopening a posted movement MUST soft-delete posting warning risks (OVER_ISSUE_WARNING / MATERIAL_NOT_IN_BOM_WARNING) so editing/re-posting does not leave stale or duplicate risks", async () => {
    const activeRisks = [
      { id: "risk-cross", movementId: "m-1", riskType: "CROSS_ORDER_SOURCE", deletedAt: null },
      { id: "risk-over", movementId: "m-1", riskType: "OVER_ISSUE_WARNING", deletedAt: null },
      { id: "risk-nonbom", movementId: "m-1", riskType: "MATERIAL_NOT_IN_BOM_WARNING", deletedAt: null },
    ];
    const movement = {
      id: "00000000-0000-4000-8000-000000000002",
      movementNo: "MI-2",
      documentType: "issue",
      status: "posted",
      productionOrderId: "order-1",
      orderNo: "DL260001",
      remark: null,
      lines: [{ id: "line-1", materialId: "mat-1", unitId: "unit-1", quantity: new Prisma.Decimal("5"), bomReferenceQuantity: null }],
    };
    const tx = {
      $queryRawUnsafe: async () => [],
      $executeRawUnsafe: async () => 1,
      rawMaterialMovement: {
        findFirst: async () => movement,
        update: async ({ data }) => ({ ...movement, ...data }),
      },
      rawMaterialMovementLine: { count: async () => 0 },
      rawMaterialMovementRisk: {
        updateMany: async ({ where, data }) => {
          for (const r of activeRisks) {
            const typeMatches = !where.riskType
              || (typeof where.riskType === "string" && r.riskType === where.riskType)
              || (where.riskType.not && r.riskType !== where.riskType.not)
              || (where.riskType.in && where.riskType.in.includes(r.riskType));
            if (r.deletedAt === null && typeMatches) Object.assign(r, data);
          }
          return { count: 2 };
        },
      },
      inventoryFact: {
        findMany: async () => [{ materialId: "mat-1", unitId: "unit-1", inventoryCategory: "raw_material", quantityDelta: new Prisma.Decimal("-5") }],
        create: async ({ data }) => data,
      },
    };
    await derivedHelper.executeReopenPostedMovement(tx, audit, movement.id, "修改明细", user);
    const remainingPostingWarnings = activeRisks.filter((r) => r.deletedAt === null && r.riskType !== "CROSS_ORDER_SOURCE");
    assert.equal(
      remainingPostingWarnings.length,
      0,
      `Reopen left stale posting risks undeleted: ${JSON.stringify(remainingPostingWarnings.map((r) => r.riskType))}`,
    );
    assert.equal(activeRisks.find((r) => r.id === "risk-cross").deletedAt, null);
  });

  test("3.4 [MAJOR M4] createReturn & postReturn: MUST preserve source issue line's supplierId on both RawMaterialMovementLine and InventoryFact", async () => {
    let createdMovementData = null;
    const createdFacts = [];
    const draftReturn = {
      id: "00000000-0000-4000-8000-000000000003",
      movementNo: "MR-1",
      documentType: "return",
      status: "draft",
      productionOrderId: "order-1",
      orderNo: "DL260001",
      lines: [],
      risks: [],
    };
    const sourceIssueLine = {
      id: "issue-line-1",
      materialId: "mat-1",
      unitId: "unit-1",
      supplierId: "sup-A",
      quantity: new Prisma.Decimal("10"),
      bomReferenceQuantity: new Prisma.Decimal("10"),
    };
    const tx = {
      $queryRawUnsafe: async () => [],
      $executeRawUnsafe: async () => 1,
      productionOrder: { findFirst: async () => ({ id: "order-1", orderNo: "DL260001", executionMode: "in_house", status: "in_progress" }) },
      rawMaterialMovement: {
        findFirst: async () => draftReturn,
        update: async ({ data }) => ({ ...draftReturn, ...data }),
      },
      rawMaterialMovementLine: {
        findFirst: async () => sourceIssueLine,
        findMany: async () => [],
      },
      inventoryFact: {
        create: async ({ data }) => { createdFacts.push(data); return data; },
      },
    };
    const prisma = {
      $transaction: async (fn) => fn(tx),
      productionOrder: tx.productionOrder,
      rawMaterialMovementLine: tx.rawMaterialMovementLine,
      rawMaterialMovement: {
        findFirst: async () => draftReturn,
        create: async ({ data }) => {
          createdMovementData = data;
          draftReturn.lines = data.lines.create.map((l, idx) => ({ id: `ret-line-${idx}`, supplierId: "sup-A", ...l, quantity: new Prisma.Decimal(l.quantity) }));
          return { ...draftReturn, ...data, lines: draftReturn.lines };
        },
      },
    };
    const service = new RawMaterialMovementsService(prisma, audit, {});
    await service.createReturn({ production_order_id: "order-1", lines: [{ source_issue_line_id: "issue-line-1", quantity: "4" }] }, user);
    await service.postReturn(draftReturn.id, "ret-idem-1", user);
    assert.equal(
      createdMovementData.lines.create[0].supplierId,
      "sup-A",
      `createReturn dropped supplierId (got ${createdMovementData.lines.create[0].supplierId})`,
    );
    assert.equal(
      createdFacts[0]?.supplierId,
      "sup-A",
      `postReturn dropped supplierId on InventoryFact (got ${createdFacts[0]?.supplierId}), corrupting supplier-level raw material stock!`,
    );
  });

  test("3.5a [MAJOR M5-A] reverse(): MUST be idempotent when retried with the same idempotencyKey", async () => {
    let storedMovementStatus = "posted";
    let createdReversal = null;
    const movement = {
      id: "00000000-0000-4000-8000-000000000004",
      movementNo: "MI-4",
      documentType: "issue",
      get status() { return storedMovementStatus; },
      productionOrderId: "order-1",
      orderNo: "DL260001",
      lines: [{ id: "line-1", materialId: "mat-1", unitId: "unit-1", supplierId: "sup-1", quantity: new Prisma.Decimal("5"), bomReferenceQuantity: null }],
    };
    const facts = [{ materialId: "mat-1", unitId: "unit-1", supplierId: "sup-1", inventoryCategory: "raw_material", quantityDelta: new Prisma.Decimal("-5") }];
    const tx = {
      $queryRawUnsafe: async () => [],
      $executeRawUnsafe: async () => 1,
      rawMaterialMovement: {
        findFirst: async ({ where }) => {
          if (where?.idempotencyKey && createdReversal?.idempotencyKey === where.idempotencyKey) return createdReversal;
          if (where?.id === movement.id && (!where.status || where.status === storedMovementStatus)) return movement;
          return null;
        },
        create: async ({ data }) => {
          createdReversal = {
            id: "00000000-0000-4000-8000-000000000099",
            ...data,
            lines: data.lines.create.map((l, i) => ({ id: `rv-line-${i}`, ...l })),
          };
          return createdReversal;
        },
        update: async ({ data }) => {
          if (data.status) storedMovementStatus = data.status;
          return { ...movement, ...data };
        },
      },
      rawMaterialMovementLine: { count: async () => 0 },
      inventoryFact: { findMany: async () => facts, create: async ({ data }) => data },
    };
    const prisma = {
      $transaction: async (fn) => fn(tx),
      rawMaterialMovement: {
        findFirst: async ({ where }) => {
          if (where?.idempotencyKey && createdReversal?.idempotencyKey === where.idempotencyKey) return createdReversal;
          if (where?.id === movement.id) return { ...movement, status: storedMovementStatus, productionOrder: { productionOrderNo: "MO-1" } };
          return null;
        },
      },
      rawMaterialMovementLine: { count: async () => 0 },
      inventoryFact: { findMany: async () => facts },
    };
    const service = new RawMaterialMovementsService(prisma, audit, { rawMaterialBalanceBySupplier: async () => new Prisma.Decimal("100") });

    const first = await service.reverse(movement.id, "整单作废", "rev-idem-key-1", user);
    const replay = await service.reverse(movement.id, "整单作废", "rev-idem-key-1", user);
    assert.equal(replay.id, first.id, "Idempotent retry of reverse() must return the existing reversal record");
  });

  test("3.5b [MAJOR M5-B] reverse() & reversalPreview(): MUST reject reversing a reversal document (documentType === 'reversal')", async () => {
    const reversalDoc = {
      id: "00000000-0000-4000-8000-000000000099",
      movementNo: "RV-1",
      documentType: "reversal",
      status: "posted",
      productionOrderId: "order-1",
      orderNo: "DL260001",
      lines: [{ id: "rv-line-1", materialId: "mat-1", unitId: "unit-1", supplierId: "sup-1", quantity: new Prisma.Decimal("5"), bomReferenceQuantity: null }],
    };
    const prisma = {
      $transaction: async () => { throw new Error("Should reject documentType=reversal before opening reversal transaction"); },
      rawMaterialMovement: { findFirst: async () => reversalDoc },
      rawMaterialMovementLine: { count: async () => 0 },
      inventoryFact: { findMany: async () => [] },
    };
    const service = new RawMaterialMovementsService(prisma, audit, {});
    await assert.rejects(
      () => service.reverse(reversalDoc.id, "冲销冲销单", "rev-of-rev-key", user),
      (err) => err?.getStatus?.() === 422,
      "reverse() allowed reversing a reversal document (`documentType === 'reversal'`)!",
    );
  });

  test("3.6 [MAJOR M5-C] executeReversePostedMovement: multi-unit lines with same (materialId, supplierId) MUST link each reversal InventoryFact to the matching unitId reversal line", async () => {
    const createdFacts = [];
    const movement = {
      id: "00000000-0000-4000-8000-000000000005",
      movementNo: "MI-5",
      documentType: "issue",
      status: "posted",
      productionOrderId: "order-1",
      orderNo: "DL260001",
      lines: [
        { id: "l-roll", materialId: "mat-1", unitId: "unit-roll", supplierId: "sup-1", quantity: new Prisma.Decimal("2"), bomReferenceQuantity: null },
        { id: "l-meter", materialId: "mat-1", unitId: "unit-meter", supplierId: "sup-1", quantity: new Prisma.Decimal("15"), bomReferenceQuantity: null },
      ],
    };
    const facts = [
      { materialId: "mat-1", unitId: "unit-roll", supplierId: "sup-1", inventoryCategory: "raw_material", quantityDelta: new Prisma.Decimal("-2") },
      { materialId: "mat-1", unitId: "unit-meter", supplierId: "sup-1", inventoryCategory: "raw_material", quantityDelta: new Prisma.Decimal("-15") },
    ];
    const tx = {
      $queryRawUnsafe: async () => [],
      $executeRawUnsafe: async () => 1,
      rawMaterialMovement: {
        findFirst: async () => movement,
        create: async ({ data }) => ({
          id: "rv-5",
          ...data,
          lines: data.lines.create.map((l, idx) => ({ id: idx === 0 ? "rv-line-roll" : "rv-line-meter", ...l })),
        }),
        update: async () => movement,
      },
      rawMaterialMovementLine: { count: async () => 0 },
      inventoryFact: {
        findMany: async () => facts,
        create: async ({ data }) => { createdFacts.push(data); return data; },
      },
    };
    await derivedHelper.executeReversePostedMovement(tx, { rawMaterialBalanceBySupplier: async () => new Prisma.Decimal("100") }, audit, movement.id, "冲销双单位单", "idem-5", user);
    assert.equal(createdFacts.length, 2);
    const rollFact = createdFacts.find((f) => f.unitId === "unit-roll");
    const meterFact = createdFacts.find((f) => f.unitId === "unit-meter");
    assert.equal(rollFact.rawMaterialMovementLineId, "rv-line-roll", `unit-roll fact was mislinked to ${rollFact.rawMaterialMovementLineId}`);
    assert.equal(meterFact.rawMaterialMovementLineId, "rv-line-meter");
  });

  test("3.7 [MINOR M6] Quantity string with leading zeros ('0000000000000001.5000') MUST be normalized to canonical decimal text", async () => {
    const resolved = await derivedHelper.resolveDerivedMovementLines(
      {
        rawMaterialMovementLine: {
          findFirst: async () => ({
            id: "src-1",
            materialId: "mat-1",
            unitId: "unit-1",
            supplierId: null,
            quantity: new Prisma.Decimal("10"),
            bomReferenceQuantity: null,
          }),
          findMany: async () => [],
        },
      },
      "order-1",
      [{ source_issue_line_id: "src-1", quantity: "0000000000000001.5000" }],
    );
    assert.doesNotMatch(
      resolved[0].quantity,
      /^0{2,}/,
      `resolveDerivedMovementLines kept unnormalized leading zeros "${resolved[0].quantity}"`,
    );
  });
});
