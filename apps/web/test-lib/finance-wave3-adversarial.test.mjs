/**
 * Wave 3 前端财务与薪资纯领域对抗测试套件（`node:test` 原生执行，归属 `apps/web/test-lib/`）。
 *
 * 攻击目标：
 *   1. `lib/finance-payable-view.ts`：
 *      - `draftTotal` / `pendingTotal` 的 IEEE-754 浮点尾差（`0.1 + 0.2`、`1.13 + 2.23 + 0.005`）与脏数据 `NaN` / `Infinity` 污染；
 *      - `selectableIds` / `allSelected` 在跨供应商、跨币种可核销应付并存时的锚点锁一致性（防止「全选」绕过单供应商+单币种约束）；
 *      - 勾选可核销应付后切换 `ledgerFilter` / `filter` / `dateFrom` / `dateTo` / `payment` 导致已选行离开 `ledgerEntries` 时的 `settleAnchor` 保持（防止跨过滤条件偷勾异供应商/异币种应付）。
 *   2. `lib/finance-salary.ts`：
 *      - `formatSalaryDecimal` 对 `DECIMAL(18,4)` 大额高精度十进制字符串（如 `"10000000000000.0001"`、`"99999999999999.9999"`）的无损格式化与异常输入（`"-0"` / `"0.0000"` / `"Infinity"` / `"NaN"`）防御；
 *      - `validateSalaryPayAmount` 的精确十进制比较（拦截 `Number("10000000000000.0002") === Number("10000000000000.0001")` 浮点相等绕过、拦截非法未付余额 `NaN` 绕过、拦截科学计数法 `"1e2"` / `"Infinity"` / `"-0"` / `"0.0000"`）；
 *      - `computeSelectedSalaryTotal` 在行内编辑态输入负数 / 十六进制 / 科学计数法 / 非法字符 / 大额 `DECIMAL(18,4)` 时的 BigInt 精度与非法输入零化；
 *      - `canPaySalaryLedger` 对非十进制金额（`"Infinity"` / `"1e2"` / `"-0"` / `"NaN"`）的严格拦截；
 *      - `defaultMonthEndIso` 与 `buildCreateSalaryLedgerFields` 对异常年份/月份（`"0000-02"`、`"2026-13"`）的边界防御。
 */

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Node 原生载入 Bundler 模式下的无扩展名相对导入（`./foo` -> `./foo.ts`）
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier)
      ) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const {
  SETTLEABLE_STATUSES,
  computePayableWorkspaceView,
  isSettleable,
  settleAnchorOf,
  settleLockReasons,
} = await import("../lib/finance-payable-view.ts");

const {
  SUBJECT_KEEP_SOURCE,
  buildCreateSalaryLedgerFields,
  buildEditSalaryLedgerFields,
  canPaySalaryLedger,
  computeSelectedSalaryTotal,
  defaultMonthEndIso,
  formatSalaryDecimal,
  isSalaryLedgerSelectable,
  postedSalaryAllocations,
  resolvePostedSalaryBank,
  resolveSalaryAllocationBank,
  salaryBankLabel,
  salaryPayableHint,
  salarySubjectValue,
  validateSalaryPayAmount,
} = await import("../lib/finance-salary.ts");

function makeEntry(overrides = {}) {
  return {
    id: "pe-1",
    payableNo: "AP-001",
    orderNo: "SO-1",
    supplierId: "sup-1",
    supplier_name: "泉州五金",
    sourceType: "raw_material_inbound",
    sourceNoSnapshot: "IN-001",
    quantity: "1.0000",
    unitPrice: "100.0000",
    taxRate: null,
    amount: "100.0000",
    outstanding_amount: "100.0000",
    currency: "CNY",
    confirmationDate: "2026-10-10T00:00:00.000Z",
    status: "draft",
    remark: null,
    createdAt: "2026-10-10T00:00:00.000Z",
    reconciliation: null,
    ...overrides,
  };
}

function makeViewInput(overrides = {}) {
  return {
    inboundSources: [],
    outsourceSources: [],
    entries: [],
    reconciliations: [],
    filter: "",
    ledgerFilter: "",
    payment: "unpaid",
    dateFrom: "",
    dateTo: "",
    selected: [],
    ...overrides,
  };
}

// ============================================================================
// 1. Payable View: Derived Totals Precision & NaN Poisoning Defense
// ============================================================================

test("PayableView 派生合计精度：0.1 + 0.2 不得产生浮点尾差，且中点四舍五入（1.13 + 2.23 + 0.005 = 3.365）toFixed(2) 不得跌落为 3.36", () => {
  const viewFloat = computePayableWorkspaceView(
    makeViewInput({
      entries: [
        makeEntry({ id: "d1", amount: "0.1000" }),
        makeEntry({ id: "d2", amount: "0.2000" }),
      ],
    }),
  );
  assert.equal(viewFloat.draftTotal, 0.3, "draftTotal 0.1 + 0.2 不应出现 0.30000000000000004");
  assert.equal(viewFloat.pendingTotal, 0.3, "pendingTotal 0.1 + 0.2 不应出现 0.30000000000000004");

  const viewMidpoint = computePayableWorkspaceView(
    makeViewInput({
      entries: [
        makeEntry({ id: "m1", amount: "1.1300" }),
        makeEntry({ id: "m2", amount: "2.2300" }),
        makeEntry({ id: "m3", amount: "0.0050" }),
      ],
    }),
  );
  // IEEE-754 直接累加 1.13 + 2.23 + 0.005 = 3.3649999999999998，.toFixed(2) 会错算成 "3.36"
  assert.equal(viewMidpoint.draftTotal, 3.365);
  assert.equal(viewMidpoint.pendingTotal, 3.365);
  assert.equal(viewMidpoint.draftTotal.toFixed(2), "3.37");
});

test("PayableView 脏数据隔离：单条草稿 amount 为空/非法字符串/undefined/Infinity 时不得把整批 draftTotal 与 pendingTotal 污染为 NaN 或 Infinity", () => {
  const view = computePayableWorkspaceView(
    makeViewInput({
      entries: [
        makeEntry({ id: "ok-1", amount: "125.5000" }),
        makeEntry({ id: "bad-nan", amount: "invalid-decimal" }),
        makeEntry({ id: "bad-undef", amount: undefined }),
        makeEntry({ id: "bad-inf", amount: "Infinity" }),
        makeEntry({ id: "bad-empty", amount: "   " }),
        makeEntry({ id: "ok-2", amount: "74.5000" }),
      ],
    }),
  );
  assert.equal(Number.isFinite(view.draftTotal), true, "draftTotal 必须是有限数字，不能是 NaN/Infinity");
  assert.equal(Number.isFinite(view.pendingTotal), true, "pendingTotal 必须是有限数字，不能是 NaN/Infinity");
  assert.equal(view.draftTotal, 200);
  assert.equal(view.pendingTotal, 200);
});

// ============================================================================
// 2. Payable View: Selection / Filter / Anchor State Leakage
// ============================================================================

test("PayableView 全选与可勾选集合：跨供应商或跨币种的可核销应付并存时，selectableIds 必须受锚点约束，防止全选勾出跨币种/跨供应商死锁集合", () => {
  const draft1 = makeEntry({ id: "draft-1", status: "draft", supplierId: "sup-9", currency: "EUR" });
  const settleS1CnyA = makeEntry({
    id: "set-s1-cny-a",
    payableNo: "AP-S1-A",
    status: "confirmed",
    supplierId: "sup-1",
    supplier_name: "泉州五金",
    currency: "CNY",
    outstanding_amount: "100.0000",
  });
  const settleS1CnyB = makeEntry({
    id: "set-s1-cny-b",
    payableNo: "AP-S1-B",
    status: "partially_paid",
    supplierId: "sup-1",
    supplier_name: "泉州五金",
    currency: "CNY",
    outstanding_amount: "50.0000",
  });
  const settleS2Usd = makeEntry({
    id: "set-s2-usd",
    payableNo: "AP-S2-USD",
    status: "confirmed",
    supplierId: "sup-2",
    supplier_name: "绍兴纺织",
    currency: "USD",
    outstanding_amount: "200.0000",
  });

  // 场景 A：已勾选 settleS2Usd 时，锚点为 sup-2 / USD；selectableIds 只应包含草稿 + 同供应商同币种的可核销应付
  const anchoredView = computePayableWorkspaceView(
    makeViewInput({
      entries: [draft1, settleS1CnyA, settleS1CnyB, settleS2Usd],
      selected: ["set-s2-usd"],
    }),
  );
  assert.deepEqual(anchoredView.settleAnchor, {
    supplierId: "sup-2",
    supplierName: "绍兴纺织",
    currency: "USD",
  });
  assert.deepEqual(
    anchoredView.selectableIds,
    ["draft-1", "set-s2-usd"],
    "被 settleLock 锁住的异供应商/异币种行不得进入 selectableIds，否则点全选会把已禁用的复选框强行勾上",
  );

  // 当所有合法可勾选行（draft-1 + set-s2-usd）都已勾选时，allSelected 应为 true（再次点击全选应取消勾选，而非强选锁定行）
  const fullLegalView = computePayableWorkspaceView(
    makeViewInput({
      entries: [draft1, settleS1CnyA, settleS1CnyB, settleS2Usd],
      selected: ["draft-1", "set-s2-usd"],
    }),
  );
  assert.equal(fullLegalView.allSelected, true);

  // 场景 B：未勾选任何行时，selectableIds 中的可核销行也不得跨越多个供应商或多个币种（应锚定首条可核销行）
  const unanchoredView = computePayableWorkspaceView(
    makeViewInput({
      entries: [draft1, settleS1CnyA, settleS1CnyB, settleS2Usd],
      selected: [],
    }),
  );
  assert.deepEqual(
    unanchoredView.selectableIds,
    ["draft-1", "set-s1-cny-a", "set-s1-cny-b"],
    "未选状态下点全选只能勾上草稿与首条可核销锚点（sup-1 / CNY）同组的可核销应付，不能混入 sup-2 / USD",
  );
});

test("PayableView 过滤切换锚点保持：已勾选 sup-1/CNY 可核销应付 A 后，输入 ledgerFilter 隐藏 A 时 settleAnchor 仍须保持为 A，不得滑落为 null 放行异供应商/异币种应付 B", () => {
  const entryA = makeEntry({
    id: "entry-a",
    payableNo: "AP-001",
    status: "confirmed",
    supplierId: "sup-1",
    supplier_name: "泉州五金",
    currency: "CNY",
    outstanding_amount: "100.0000",
  });
  const entryB = makeEntry({
    id: "entry-b",
    payableNo: "AP-002",
    status: "confirmed",
    supplierId: "sup-2",
    supplier_name: "绍兴纺织",
    currency: "USD",
    outstanding_amount: "300.0000",
  });

  // 用户先勾上 entry-a，然后在台账搜索框搜「绍兴纺织」（此时 ledgerEntries 里只有 entry-b）
  const filteredView = computePayableWorkspaceView(
    makeViewInput({
      entries: [entryA, entryB],
      ledgerFilter: "绍兴纺织",
      selected: ["entry-a"],
    }),
  );

  assert.equal(filteredView.ledgerEntries.length, 1);
  assert.equal(filteredView.ledgerEntries[0].id, "entry-b");
  assert.deepEqual(
    filteredView.settleAnchor,
    { supplierId: "sup-1", supplierName: "泉州五金", currency: "CNY" },
    "隐藏在当前筛选条件外的已选可核销应付仍处于 selected 中，settleAnchor 绝不能丢失，否则用户勾上 entry-b 再清空搜索就会形成跨币种/跨供应商混选",
  );
  assert.equal(
    settleLockReasons(filteredView.settleAnchor, {
      supplierId: entryB.supplierId,
      currency: entryB.currency,
    }).length,
    2,
  );
});

test("PayableView 混合勾选草稿 + 可核销其他应付：草稿进 selectedDrafts、可核销进 mergeRows、可删/不可删其他应付分流互不串台", () => {
  const draftInbound = makeEntry({ id: "d-in", status: "draft", sourceType: "raw_material_inbound" });
  const draftOtherOk = makeEntry({ id: "d-other-ok", status: "draft", sourceType: "other" });
  const draftOtherRecon = makeEntry({
    id: "d-other-recon",
    status: "draft",
    sourceType: "other",
    reconciliation: {
      id: "r1",
      reconciliation_no: "APREC-1",
      status: "matched",
      period_start: "2026-10-01",
      period_end: "2026-10-31",
    },
  });
  const confirmedOther = makeEntry({
    id: "c-other",
    status: "confirmed",
    sourceType: "other",
    outstanding_amount: "88.5000",
  });
  const partialOther = makeEntry({
    id: "p-other",
    status: "partially_paid",
    sourceType: "other",
    outstanding_amount: "30.0000",
  });

  const view = computePayableWorkspaceView(
    makeViewInput({
      entries: [draftInbound, draftOtherOk, draftOtherRecon, confirmedOther, partialOther],
      selected: ["d-in", "d-other-ok", "d-other-recon", "c-other", "p-other"],
    }),
  );

  assert.deepEqual(
    view.selectedDrafts.map((e) => e.id),
    ["d-in", "d-other-ok", "d-other-recon"],
  );
  assert.deepEqual(
    view.mergeRows.map((e) => e.id),
    ["c-other", "p-other"],
  );
  assert.deepEqual(
    view.deletableOtherEntries.map((e) => e.id),
    ["d-other-ok", "c-other"],
  );
  assert.deepEqual(
    view.blockedOtherEntries.map((e) => e.id),
    ["d-other-recon", "p-other"],
  );
  assert.deepEqual(SETTLEABLE_STATUSES, ["confirmed", "partially_paid"]);
  assert.equal(isSettleable({ status: "confirmed", outstanding_amount: "0.0000" }), false);
  assert.equal(isSettleable({ status: "confirmed", outstanding_amount: "0.0001" }), true);
  assert.equal(settleAnchorOf([]), null);
});

// ============================================================================
// 3. Salary Domain: Decimal Precision, Boundary Validation & Total Traps
// ============================================================================

test("formatSalaryDecimal：支持 DECIMAL(18,4) 全量纲高精度字符串（不因 Number().toFixed(4) 丢尾数或进位越界），并安全归一 -0 / 0.0000 / 非有限值", () => {
  // 基本格式化与去尾零
  assert.equal(formatSalaryDecimal("1234.5678"), "1234.5678");
  assert.equal(formatSalaryDecimal("1234.5000"), "1234.5");
  assert.equal(formatSalaryDecimal("0.0000"), "0");
  assert.equal(formatSalaryDecimal("-0"), "0");
  assert.equal(formatSalaryDecimal("-0.0000"), "0");
  assert.equal(formatSalaryDecimal(" 100.50 "), "100.5");
  assert.equal(formatSalaryDecimal(undefined), "0");
  assert.equal(formatSalaryDecimal(""), "0");
  assert.equal(formatSalaryDecimal("Infinity"), "0");
  assert.equal(formatSalaryDecimal("-Infinity"), "0");
  assert.equal(formatSalaryDecimal("NaN"), "0");
  assert.equal(formatSalaryDecimal("not-a-number"), "0");

  // DECIMAL(18,4) 18 位有效数字：Number("10000000000000.0001").toFixed(4) 会丢掉 .0001 变成 "10000000000000"
  // Number("99999999999999.9999").toFixed(4) 会向上进位成 "100000000000000"（超出未付余额！）
  assert.equal(formatSalaryDecimal("10000000000000.0001"), "10000000000000.0001");
  assert.equal(formatSalaryDecimal("10000000000000.1234"), "10000000000000.1234");
  assert.equal(formatSalaryDecimal("99999999999999.9999"), "99999999999999.9999");
});

test("validateSalaryPayAmount：精确 1e-4 整数单位比对，拦截 DECIMAL(18,4) 浮点相等超付绕过、非法未付余额 NaN 绕过及 1e2 / Infinity / -0 / 0.0000", () => {
  const highPrecisionLedger = { outstandingAmount: "10000000000000.0001" };

  // 恰好等于未付 -> 通过
  assert.deepEqual(validateSalaryPayAmount(highPrecisionLedger, "10000000000000.0001"), {
    ok: true,
    value: "10000000000000.0001",
  });

  // 超付 0.0001：IEEE-754 下 Number("10000000000000.0002") === Number("10000000000000.0001")，浮点比较会漏放！
  const overpaid = validateSalaryPayAmount(highPrecisionLedger, "10000000000000.0002");
  assert.equal(overpaid.ok, false, "超付 0.0001 必须被本地拦截，不能因 IEEE-754 精度坍缩放行");
  if (!overpaid.ok) {
    assert.equal(overpaid.error, "付款金额不能超过未付 10000000000000.0001");
  }

  // 前后空白合法金额应 trim 后通过
  assert.deepEqual(validateSalaryPayAmount({ outstandingAmount: "1234.5678" }, " 100.50 "), {
    ok: true,
    value: "100.50",
  });

  // 各类非法/零/负/科学计数法/超精度输入一律拒绝，且保持与现有契约一致的提示文案
  for (const badRaw of [
    "",
    "   ",
    "0",
    "0.0000",
    "-0",
    "-10",
    "1e2",
    "1E2",
    "Infinity",
    "-Infinity",
    "NaN",
    "0x10",
    "12.34567",
    ".5",
    "100.",
    "1,000",
  ]) {
    const res = validateSalaryPayAmount({ outstandingAmount: "5000.0000" }, badRaw);
    assert.equal(res.ok, false, `非法付款金额 ${JSON.stringify(badRaw)} 必须被拒绝`);
  }

  // 台账自身未付余额异常（NaN / 空 / 0 / 负数）时，绝不能因 `Number(value) > NaN === false` 误判放行
  for (const badOutstanding of ["", "invalid", "NaN", "0.0000", "-100.0000"]) {
    const res = validateSalaryPayAmount({ outstandingAmount: badOutstanding }, "10");
    assert.equal(res.ok, false, `未付余额为 ${JSON.stringify(badOutstanding)} 时不得放行付款`);
  }
});

test("computeSelectedSalaryTotal：编辑态输入负数/科学计数法/十六进制/超4位小数时不得污染合计，且大额 DECIMAL(18,4) 累加不溢出 MAX_SAFE_INTEGER", () => {
  // 常规浮点陷阱：0.1 + 0.2 === 0.3
  assert.equal(computeSelectedSalaryTotal(["0.1", "0.2"]), "0.3");
  assert.equal(computeSelectedSalaryTotal([" 100.50 ", "200.2500"]), "300.75");

  // 用户在某一行输入框临时键入 "-500"、"1e5"、"0x10"、"abc"、"" 时，该行尚未成为合法付款金额，
  // 绝不能从批量合计里倒扣 500 或把 1e5 / 0x10 算进合计！
  assert.equal(
    computeSelectedSalaryTotal(["1000", "-500", "abc", "", "1e5", "0x10"]),
    "1000",
    "非法的行内临时输入必须按 0 忽略，尤其负数不能倒扣其它员工的合计金额",
  );

  // DECIMAL(18,4) 大额累加：Math.round(num * 10000) 在 10^13 以上会突破 Number.MAX_SAFE_INTEGER 失真
  assert.equal(
    computeSelectedSalaryTotal(["10000000000000.0001", "20000000000000.0002"]),
    "30000000000000.0003",
  );
});

test("canPaySalaryLedger & isSalaryLedgerSelectable：只接受正的合法十进制未付金额，拒绝 Infinity / 1e2 / NaN / 0 / 负数", () => {
  assert.equal(canPaySalaryLedger({ status: "confirmed", outstandingAmount: "0.0001" }), true);
  assert.equal(canPaySalaryLedger({ status: "partially_paid", outstandingAmount: "500.0000" }), true);
  assert.equal(canPaySalaryLedger({ status: "draft", outstandingAmount: "500.0000" }), false);
  assert.equal(canPaySalaryLedger({ status: "confirmed", outstandingAmount: "0.0000" }), false);
  assert.equal(canPaySalaryLedger({ status: "confirmed", outstandingAmount: "-10.0000" }), false);
  assert.equal(canPaySalaryLedger({ status: "confirmed", outstandingAmount: "Infinity" }), false);
  assert.equal(canPaySalaryLedger({ status: "confirmed", outstandingAmount: "1e2" }), false);
  assert.equal(canPaySalaryLedger({ status: "confirmed", outstandingAmount: "NaN" }), false);

  assert.equal(isSalaryLedgerSelectable({ status: "confirmed", outstandingAmount: "100" }, 1), true);
  assert.equal(isSalaryLedgerSelectable({ status: "confirmed", outstandingAmount: "100" }, 0), false);
});

test("defaultMonthEndIso & buildCreateSalaryLedgerFields：闰年/平年准确，且拒绝 0000 年（避免 Date.UTC 映射为 1900 年）与非法月份（避免拼出 2026-13-01）", () => {
  assert.equal(defaultMonthEndIso("2024-02"), "2024-02-29");
  assert.equal(defaultMonthEndIso("2026-02"), "2026-02-28");
  assert.equal(defaultMonthEndIso("2026-04"), "2026-04-30");
  assert.equal(defaultMonthEndIso("2026-12"), "2026-12-31");
  assert.equal(defaultMonthEndIso("2026-00"), "");
  assert.equal(defaultMonthEndIso("2026-13"), "");
  assert.equal(defaultMonthEndIso("0000-02"), "", "年份 0000 不得被 Date.UTC(0, ...) 静默映射成 1900-02-28");

  const badMonthFields = buildCreateSalaryLedgerFields([], "2026-13", [], "CNY");
  const startField = badMonthFields.find((f) => f.name === "period_start");
  const endField = badMonthFields.find((f) => f.name === "period_end");
  assert.equal(startField?.defaultValue, "", "非法月份 2026-13 不得拼出无效日期 2026-13-01");
  assert.equal(endField?.defaultValue, "");
});

test("薪资银行解析、科目哨兵与编辑表单契约不变式", () => {
  assert.equal(salarySubjectValue(undefined), undefined);
  assert.equal(salarySubjectValue(""), undefined);
  assert.equal(salarySubjectValue(SUBJECT_KEEP_SOURCE), undefined);
  assert.equal(salarySubjectValue("sub-1"), "sub-1");

  const banks = [
    { id: "b-1", bankCode: "B1", bankName: "农业银行", accountNumber: "5706", currency: "CNY", isActive: true },
  ];
  const ledger = {
    allocations: [
      { id: "a-void", amount: "100", status: "reversed", payment: { paymentNo: "P0", status: "reversed", paymentDate: "2026-03-01", bankId: "b-1" } },
      { id: "a-ok", amount: "500", status: "active", payment: { paymentNo: "P1", status: "posted", paymentDate: "2026-03-05", bankId: "b-1" } },
    ],
  };
  assert.equal(postedSalaryAllocations(ledger).length, 1);
  assert.deepEqual(resolveSalaryAllocationBank(ledger.allocations[1], banks), {
    id: "b-1",
    bankName: "农业银行",
    accountNumber: "5706",
  });
  assert.equal(salaryBankLabel(resolvePostedSalaryBank(ledger, banks)), "农业银行（5706）");
  assert.equal(salaryBankLabel(null), "-");

  // 保持与 salary-page.test.tsx:758 一致的不可付款提示语义
  assert.match(salaryPayableHint({ status: "draft", outstandingAmount: "100.0000" }), /待确认/);
  assert.match(salaryPayableHint({ status: "expired", outstandingAmount: "100.0000" }), /已过期/);
  assert.equal(salaryPayableHint({ status: "paid", outstandingAmount: "0.0000" }), "已付清");

  const confirmedEditFields = buildEditSalaryLedgerFields(
    {
      id: "pl-1",
      ledgerNo: "PAY-1",
      employeeId: "emp-1",
      periodStart: "2026-03-01T00:00:00.000Z",
      periodEnd: "2026-03-31T00:00:00.000Z",
      currency: "RMB_OLD",
      baseSalary: "5000",
      productionSourceAmount: "0",
      overtimeAmount: "0",
      attendanceDeduction: "0",
      lateDeduction: "0",
      absenceDeduction: "0",
      earlyLeaveDeduction: "0",
      performanceAmount: "0",
      allowanceAmount: "0",
      housingAllowance: "0",
      socialInsurance: "0",
      individualTax: "0",
      otherAdjustment: "0",
      basicSalaryAmount: "5000",
      otherAdjustmentAmount: "0",
      payableAmount: "5000",
      paidAmount: "0",
      outstandingAmount: "5000",
      status: "confirmed",
      remark: null,
      employee: { id: "emp-1", employeeNo: "E1", name: "张三", employeeType: "non_workshop" },
    },
    [],
    [],
  );
  assert.equal(confirmedEditFields.some((f) => f.name === "reason" && f.required), true);
  const currencyField = confirmedEditFields.find((f) => f.name === "currency");
  assert.equal(currencyField?.options?.[0]?.value, "RMB_OLD");
});
