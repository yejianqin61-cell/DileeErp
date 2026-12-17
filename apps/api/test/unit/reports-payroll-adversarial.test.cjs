// 财务报表查询服务 & 生产工资/月报导出服务 独立对抗性审计测试套件
// 可直接合入 `apps/api/test/unit/reports-payroll-adversarial.test.cjs`（相对 `../../dist/`），
// 也可在独立目录通过仓库根目录 `node --test <path>` 直接执行。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const path = require("node:path");
const { test } = require("node:test");

const LOCAL_API_ROOT = path.join(__dirname, "..", "..");
const API_ROOT = fs.existsSync(path.join(LOCAL_API_ROOT, "dist"))
  ? LOCAL_API_ROOT
  : path.resolve(process.cwd(), "apps", "api");
const REPO_NODE_MODULES = path.resolve(API_ROOT, "..", "..", "node_modules");
if (fs.existsSync(REPO_NODE_MODULES) && !module.paths.includes(REPO_NODE_MODULES)) {
  module.paths.unshift(REPO_NODE_MODULES);
  process.env.NODE_PATH = process.env.NODE_PATH
    ? `${REPO_NODE_MODULES}${path.delimiter}${process.env.NODE_PATH}`
    : REPO_NODE_MODULES;
  Module._initPaths();
}

const { Prisma } = require("@prisma/client");
const XLSX = require("xlsx");

const requireDist = (relPath) => require(path.join(API_ROOT, "dist", relPath));

const financeServiceModule = requireDist("modules/finance/finance-report-query.service.js");
const {
  FinanceReportQueryService,
  MAX_REPORT_ROWS,
  SHIPPED_OUTBOUND_STATUSES,
  DISPATCHED_DIRECT_SHIPMENT_STATUSES,
} = financeServiceModule;
const { otherPayableDescription } = requireDist("modules/finance/finance-report-reconciliation.helper.js");
const { LOCAL_CURRENCY } = requireDist("modules/finance/finance-report.domain.js");

const payrollServiceModule = requireDist("modules/production/production-payroll-export.service.js");
const {
  ProductionPayrollExportService,
  ROW_TOTAL_LABEL,
  MONTHLY_OPERATION_SUMMARY_SHEET,
} = payrollServiceModule;
const {
  isValidYearMonth,
  monthRange,
  uniqueSheetName,
} = requireDist("modules/production/production-payroll-format.helper.js");
const {
  buildMonthlyOperationSummaryRows,
} = requireDist("modules/production/production-payroll-monthly.helper.js");
const {
  buildProgressSheet,
  measurementDateOf,
} = requireDist("modules/production/production-payroll-details.helper.js");

const dec = (value) => new Prisma.Decimal(value);
const USER = { id: "00000000-0000-0000-0000-000000000001", username: "qa-auditor" };

function hasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function readSheetRows(buffer, sheetName) {
  const book = XLSX.read(buffer, { type: "buffer" });
  const target = sheetName ?? book.SheetNames[0];
  return {
    book,
    rows: XLSX.utils.sheet_to_json(book.Sheets[target], { header: 1, raw: true, defval: null }),
  };
}

/* ============================================================================
 * 1. 重构等价性与公开符号导出契约
 * ========================================================================== */

test("契约守卫：FinanceReportQueryService 与 ProductionPayrollExportService 公开常量、方法签名及源码正则守卫 100% 兼容", () => {
  assert.equal(MAX_REPORT_ROWS, 20000);
  assert.deepEqual(SHIPPED_OUTBOUND_STATUSES, ["posted", "shipped", "signed"]);
  assert.deepEqual(DISPATCHED_DIRECT_SHIPMENT_STATUSES, ["dispatched"]);
  assert.equal(ROW_TOTAL_LABEL, "各工序合计（非完工量）");
  assert.equal(MONTHLY_OPERATION_SUMMARY_SHEET, "工序月度汇总");

  assert.equal(FinanceReportQueryService.length, 3, "DI 构造器必须保持 (prisma, cost, overhead) 3 参数");
  for (const method of [
    "currencyLabels",
    "salesReconciliationDetail",
    "purchaseReconciliationDetail",
    "salesReconciliationSummary",
    "salesGrossProfit",
    "costAccounting",
    "forexReceipts",
    "cashFlowDetail",
    "cashFlowSummary",
  ]) {
    assert.equal(typeof FinanceReportQueryService.prototype[method], "function", `缺少公开方法 ${method}`);
  }

  assert.equal(ProductionPayrollExportService.length, 3, "DI 构造器必须保持 (prisma, audit, actors) 3 参数");
  for (const method of [
    "exportOperation",
    "exportMonthlyOperations",
    "exportOrderOperationProgress",
    "exportMonthlyProduction",
    "exportOrder",
    "exportMaterialReference",
    "exportProductionProgress",
    "exportMaterialProduction",
  ]) {
    assert.equal(typeof ProductionPayrollExportService.prototype[method], "function", `缺少公开方法 ${method}`);
  }

  const financeSrc = fs.readFileSync(
    path.join(API_ROOT, "src", "modules", "finance", "finance-report-query.service.ts"),
    "utf8",
  );
  const reorderSrc = fs.readFileSync(
    path.join(API_ROOT, "src", "modules", "reorder", "reorder.domain.ts"),
    "utf8",
  );
  const extractStatuses = (src) =>
    JSON.parse((/SHIPPED_OUTBOUND_STATUSES\s*=\s*(\[[^\]]*\])/.exec(src)?.[1] ?? "[]").replace(/'/g, '"'));
  assert.deepEqual(extractStatuses(financeSrc), ["posted", "shipped", "signed"]);
  assert.deepEqual(extractStatuses(financeSrc), extractStatuses(reorderSrc));
});

/* ============================================================================
 * 2. 财务报表查询口径与边界对抗
 * ========================================================================== */

test("财务边界：otherPayableDescription 前缀剥离（连字符/破折号）、空白回退备注、非 other 类型强隔离", () => {
  assert.equal(otherPayableDescription("other", "其他应付-厂房水电费", "银行转账"), "厂房水电费");
  assert.equal(otherPayableDescription("other", "其他应付—备用金报销", "现金"), "备用金报销");
  assert.equal(otherPayableDescription("other", "其他应付-   ", "  手工备注说明  "), "手工备注说明");
  assert.equal(otherPayableDescription("other", "其他应付—", "   "), null);
  assert.equal(otherPayableDescription("other", null, null), null);
  assert.equal(otherPayableDescription("raw_material_inbound", "其他应付-伪装前缀", "采购备注"), null);
});

test("财务边界：salesReconciliationSummary 仅计入 active+posted 核销与 posted 应收调整", async () => {
  const prisma = {
    receivableSource: {
      findMany: async () => [
        {
          orderNo: "SO-ADV-1",
          amount: dec("1000.50"),
          currency: "USD",
          customer: { name: "客户A" },
          salesOrder: { orderDate: new Date("2026-09-10T00:00:00.000Z") },
          allocations: [
            { amount: dec("200.25"), status: "active", payment: { status: "posted" } },
            { amount: dec("999"), status: "active", payment: { status: "reversed" } },
            { amount: dec("888"), status: "active", payment: null },
            { amount: dec("777"), status: "cancelled", payment: { status: "posted" } },
          ],
        },
        {
          orderNo: "SO-ADV-1",
          amount: dec("499.50"),
          currency: "USD",
          customer: { name: "客户A" },
          salesOrder: { orderDate: new Date("2026-09-10T00:00:00.000Z") },
          allocations: [{ amount: dec("100.25"), status: "active", payment: { status: "posted" } }],
        },
      ],
    },
    receivableAdjustment: {
      findMany: async (args) => {
        assert.equal(args.where.status, "posted");
        assert.equal(args.where.deletedAt, null);
        return [
          { orderNo: "SO-ADV-1", effect: "increase", amount: dec("50") },
          { orderNo: "SO-ADV-1", effect: "decrease", amount: dec("150") },
        ];
      },
    },
  };
  const service = new FinanceReportQueryService(prisma, null, null);
  const rows = await service.salesReconciliationSummary({});
  assert.equal(rows.length, 1);
  assert.equal(rows[0].salesAmount.toString(), "1500");
  assert.equal(rows[0].paidAmount.toString(), "300.5");
  assert.equal(rows[0].adjustmentNet.toString(), "-100");
  assert.equal(rows[0].outstandingAmount.toString(), "1099.5");
});

test("财务边界：salesGrossProfit 与 costAccounting 已出货行集对齐，且订单数量为 0 时绝不误标为部分出货", async () => {
  const orders = [
    {
      id: "so-zero",
      orderNo: "SO-ZERO",
      orderDate: new Date("2026-09-02T00:00:00.000Z"),
      currency: "CNY",
      quantity: dec("0"),
      unit: "打",
      productSpec: "样品单",
      totalAmount: dec("0"),
      receivableAmount: null,
      localCurrencyAmount: dec("0"),
      customer: { name: "客户Z" },
    },
    {
      id: "so-direct",
      orderNo: "SO-DIRECT",
      orderDate: new Date("2026-09-03T00:00:00.000Z"),
      currency: "USD",
      quantity: dec("100"),
      unit: "支",
      productSpec: "直发单",
      totalAmount: dec("5000"),
      receivableAmount: null,
      localCurrencyAmount: null,
      customer: { name: "客户D" },
    },
    {
      id: "so-unshipped",
      orderNo: "SO-UNSHIPPED",
      orderDate: new Date("2026-09-04T00:00:00.000Z"),
      currency: "CNY",
      quantity: dec("50"),
      unit: "打",
      productSpec: "未发单",
      totalAmount: dec("1000"),
      receivableAmount: null,
      localCurrencyAmount: dec("1000"),
      customer: { name: "客户U" },
    },
  ];
  const prisma = {
    salesOrder: { findMany: async () => orders },
    finishedGoodsOutbound: { findMany: async () => [{ salesOrderId: "so-zero", quantity: dec("0") }] },
    outsourceDirectShipment: { findMany: async () => [{ orderNo: "SO-DIRECT", quantity: dec("40") }] },
    employeeDailyReport: { groupBy: async () => [] },
  };
  const cost = { materialCosts: async () => new Map() };
  const overhead = {
    resolved: async (period) => ({
      period,
      record: { id: "oa-1" },
      unit: "打",
      auto_quantity: "100",
      quantity: "100",
      rate: "12.5",
    }),
  };
  const service = new FinanceReportQueryService(prisma, cost, overhead);
  const gross = await service.salesGrossProfit({ from: "2026-09-01", to: "2026-10-15" });
  const accounting = await service.costAccounting({ from: "2026-09-01", to: "2026-10-15" });

  assert.deepEqual(
    gross.rows.map((r) => r.orderNo),
    ["SO-ZERO", "SO-DIRECT"],
  );
  assert.deepEqual(
    accounting.rows.map((r) => r.orderNo),
    ["SO-ZERO", "SO-DIRECT"],
  );
  const partialNote = accounting.footnotes.find((line) => line.startsWith("部分出货的销售单"));
  assert.ok(partialNote, "SO-DIRECT 只出了 40/100 必须点名部分出货");
  assert.equal(partialNote.includes("SO-ZERO"), false, "订单数量为 0 时绝不能误标为部分出货");
  assert.ok(partialNote.includes("SO-DIRECT（已出 40 / 订单 100 支）"));
  assert.ok(accounting.footnotes.some((line) => line.includes("本币收入缺失") && line.includes("SO-DIRECT")));
  assert.ok(accounting.footnotes.some((line) => line.includes("跨月") && line.includes("2026-09")));
  assert.ok(
    accounting.footnotes.some((line) => line.includes("订单单位与分摊单位不一致") && line.includes("SO-DIRECT")),
  );
});

test("财务边界：cashFlowSummary 优先按 categorySubject 聚合、同名同分类停用科目排在启用后并标注（已停用）、空流水回退本位币", async () => {
  const mkPrisma = (entries) => ({
    cashFlowEntry: { findMany: async () => entries },
    accountingSubject: {
      findMany: async (args) =>
        args?.where?.isActive
          ? [{ id: "sub-active", category: "损益类", name: "管理费用", sortOrder: 10 }]
          : [{ id: "sub-retired", category: "损益类", name: "管理费用", sortOrder: 10 }],
    },
  });
  const emptyService = new FinanceReportQueryService(mkPrisma([]), null, null);
  const emptyRes = await emptyService.cashFlowSummary({});
  assert.deepEqual(emptyRes.currencies, [LOCAL_CURRENCY]);

  const activeAndRetired = new FinanceReportQueryService(
    mkPrisma([
      {
        entryDate: new Date("2026-09-10T00:00:00.000Z"),
        counterpartyName: "供应商甲",
        currency: "CNY",
        direction: "expense",
        amount: dec("300"),
        subjectId: "sub-ap",
        subject: { id: "sub-ap", category: "负债类", name: "应付账款" },
        categorySubjectId: "sub-retired",
        categorySubject: { id: "sub-retired", category: "损益类", name: "管理费用" },
        bank: null,
        settlementMethod: "转账",
        settlementAccount: null,
      },
    ]),
    null,
    null,
  );
  const summary = await activeAndRetired.cashFlowSummary({});
  assert.deepEqual(
    summary.items.map((item) => [item.id, item.name]),
    [
      ["sub-active", "管理费用"],
      ["sub-retired", "管理费用（已停用）"],
    ],
  );
  assert.equal(summary.amounts.length, 1);
  assert.equal(summary.amounts[0].subjectId, "sub-retired");
  assert.equal(summary.amounts[0].expense.toString(), "300");
});

test("对抗攻击 [Defect #1A - 外汇归属串单]：同订单多次出库时，期前第二次出库(OUT-2)的确认应收款不得因当期仅 OUT-1 到账而误挂到 OUT-1", async () => {
  const out1 = {
    id: "src-1",
    outboundId: "out-1",
    orderNo: "DL260002",
    currency: "USD",
    amount: dec("3100"),
    unitPrice: dec("31"),
    unit: "打",
    remark: null,
    customer: { id: "c-1", name: "中谷" },
    outbound: { outboundNo: "OUT-1", shipmentDate: new Date("2026-04-10T00:00:00.000Z"), quantity: dec("100") },
    salesOrder: { quantity: dec("200"), customerId: "c-1" },
  };
  const out2 = {
    ...out1,
    id: "src-2",
    outboundId: "out-2",
    outbound: { outboundNo: "OUT-2", shipmentDate: new Date("2026-04-20T00:00:00.000Z"), quantity: dec("100") },
  };
  const entries = [
    {
      id: "cf-apr-out2",
      entryNo: "CF-APR-OUT2",
      entryDate: new Date("2026-04-25T00:00:00.000Z"),
      amount: dec("1000"),
      currency: "USD",
      paymentNature: "balance",
      orderNo: "DL260002",
      sourceType: "receivable_source",
      sourceId: "src-2",
    },
    {
      id: "cf-may-out1",
      entryNo: "CF-MAY-OUT1",
      entryDate: new Date("2026-05-15T00:00:00.000Z"),
      amount: dec("500"),
      currency: "USD",
      paymentNature: "balance",
      orderNo: "DL260002",
      sourceType: "receivable_source",
      sourceId: "src-1",
    },
  ];
  const sources = [out1, out2];
  const prisma = {
    cashFlowEntry: {
      findMany: async ({ where }) => {
        const orderNos = where.OR?.find((c) => c.orderNo)?.orderNo?.in;
        const sourceIds = where.OR?.find((c) => c.sourceId)?.sourceId?.in;
        return entries.filter((e) => {
          if (where.entryDate?.gte && e.entryDate < where.entryDate.gte) return false;
          if (where.entryDate?.lte && e.entryDate > where.entryDate.lte) return false;
          if (!orderNos && !sourceIds) return true;
          return Boolean(orderNos?.includes(e.orderNo) || sourceIds?.includes(e.sourceId));
        });
      },
    },
    receivableSource: {
      findMany: async ({ where }) =>
        where.id ? sources.filter((s) => where.id.in.includes(s.id)) : sources.filter((s) => where.orderNo.in.includes(s.orderNo)),
    },
    receivableReconciliation: { findMany: async () => [] },
    salesOrder: { findMany: async () => [{ orderNo: "DL260002", customerId: "c-1" }] },
  };

  const service = new FinanceReportQueryService(prisma, null, null);
  const { rows } = await service.forexReceipts({ from: "2026-05-01", to: "2026-05-31" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outboundNo, "OUT-1");
  assert.equal(rows[0].receivedAmount.toFixed(2), "500.00");
  assert.equal(
    rows[0].receivedToDate.toFixed(2),
    "500.00",
    "OUT-2 在 4 月收到的 1000 USD 确认应收款绝不能串入 OUT-1 的累计已收",
  );
  assert.equal(rows[0].outstanding.toFixed(2), "2600.00", "OUT-1 欠尾款应为 3100 - 500 = 2600");
});

test("对抗攻击 [Defect #1B - 外汇历史收款漏计]：期前历史无 orderNo 的确认应收流水在当期仅收到订单级款项时，仍须计入对应出库的累计已收", async () => {
  const out1 = {
    id: "src-1",
    outboundId: "out-1",
    orderNo: "DL260009",
    currency: "USD",
    amount: dec("3000"),
    unitPrice: dec("30"),
    unit: "打",
    remark: null,
    customer: { id: "c-1", name: "中谷" },
    outbound: { outboundNo: "OUT-1", shipmentDate: new Date("2026-04-10T00:00:00.000Z"), quantity: dec("100") },
    salesOrder: { quantity: dec("100"), customerId: "c-1" },
  };
  const entries = [
    {
      id: "cf-apr-legacy",
      entryNo: "CF-APR-LEGACY",
      entryDate: new Date("2026-04-18T00:00:00.000Z"),
      amount: dec("1200"),
      currency: "USD",
      paymentNature: "balance",
      orderNo: null,
      sourceType: "receivable_source",
      sourceId: "src-1",
    },
    {
      id: "cf-may-order",
      entryNo: "CF-MAY-ORDER",
      entryDate: new Date("2026-05-12T00:00:00.000Z"),
      amount: dec("800"),
      currency: "USD",
      paymentNature: "balance",
      orderNo: "DL260009",
      sourceType: null,
      sourceId: null,
    },
  ];
  const prisma = {
    cashFlowEntry: {
      findMany: async ({ where }) => {
        const orderNos = where.OR?.find((c) => c.orderNo)?.orderNo?.in;
        const sourceIds = where.OR?.find((c) => c.sourceId)?.sourceId?.in;
        return entries.filter((e) => {
          if (where.entryDate?.gte && e.entryDate < where.entryDate.gte) return false;
          if (where.entryDate?.lte && e.entryDate > where.entryDate.lte) return false;
          if (!orderNos && !sourceIds) return true;
          return Boolean(orderNos?.includes(e.orderNo) || sourceIds?.includes(e.sourceId));
        });
      },
    },
    receivableSource: {
      findMany: async ({ where }) => (where.id ? [out1].filter((s) => where.id.in.includes(s.id)) : [out1]),
    },
    receivableReconciliation: { findMany: async () => [] },
    salesOrder: { findMany: async () => [{ orderNo: "DL260009", customerId: "c-1" }] },
  };

  const service = new FinanceReportQueryService(prisma, null, null);
  const { rows } = await service.forexReceipts({ from: "2026-05-01", to: "2026-05-31" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].receivedAmount.toFixed(2), "800.00");
  assert.equal(
    rows[0].receivedToDate.toFixed(2),
    "2000.00",
    "期前通过 sourceId 捞回的历史确认应收流水(1200)必须计入累计已收(1200+800=2000)",
  );
  assert.equal(rows[0].outstanding.toFixed(2), "1000.00");
});

test("对抗攻击 [Defect #2 - 外汇全表扫描]：当期仅有无单号手工收入流水时，scoped 查询不得丢弃空 scope 退化为全库历史扫描", async () => {
  const historical = Array.from({ length: MAX_REPORT_ROWS + 5 }, (_, i) => ({
    id: `hist-${i}`,
    entryNo: `CF-HIST-${i}`,
    entryDate: new Date("2025-01-10T00:00:00.000Z"),
    amount: dec("10"),
    currency: "CNY",
    paymentNature: "balance",
    orderNo: `SO-HIST-${i}`,
    sourceType: null,
    sourceId: null,
  }));
  const manualInPeriod = {
    id: "manual-rent-1",
    entryNo: "CF-RENT-202609",
    entryDate: new Date("2026-09-15T00:00:00.000Z"),
    amount: dec("5000"),
    currency: "CNY",
    paymentNature: null,
    orderNo: null,
    sourceType: null,
    sourceId: null,
  };
  const allEntries = [...historical, manualInPeriod];
  const prisma = {
    cashFlowEntry: {
      findMany: async ({ where }) =>
        allEntries.filter((e) => {
          if (where.entryDate?.gte && e.entryDate < where.entryDate.gte) return false;
          if (where.entryDate?.lte && e.entryDate > where.entryDate.lte) return false;
          if (where.OR) {
            const orderNos = where.OR.find((c) => c.orderNo)?.orderNo?.in ?? [];
            const sourceIds = where.OR.find((c) => c.sourceId)?.sourceId?.in ?? [];
            return orderNos.includes(e.orderNo) || sourceIds.includes(e.sourceId);
          }
          return true;
        }),
    },
    receivableSource: { findMany: async () => [] },
    receivableReconciliation: { findMany: async () => [] },
    salesOrder: { findMany: async () => [] },
  };

  const service = new FinanceReportQueryService(prisma, null, null);
  const { rows, footnotes } = await service.forexReceipts({ from: "2026-09-01", to: "2026-09-30" });
  assert.deepEqual(rows, []);
  assert.match(footnotes.join("\n"), /CF-RENT-202609/);
});

/* ============================================================================
 * 3. 生产工资与月报导出边界对抗
 * ========================================================================== */

test("生产边界：isValidYearMonth 严苛月份校验与 measurementDateOf 越界日历日（2026-02-31 等）回落", () => {
  for (const invalid of ["2026-00", "2026-13", "2026-1", "26-06", "", "   ", " 2026-06 ", "2026/06", null, undefined]) {
    assert.equal(isValidYearMonth(invalid), false, `非法月份 ${JSON.stringify(invalid)} 必须拒绝`);
  }
  assert.equal(isValidYearMonth("2026-01"), true);
  assert.equal(isValidYearMonth("2026-12"), true);

  const fallback = new Date("2026-02-01T00:00:00.000Z");
  for (const badDate of ["2026-02-31", "2026-02-29", "2026-04-31", "2026-00-10", "2026-13-01", "not-a-date", 12345, null]) {
    const resolved = measurementDateOf({
      periodStart: fallback,
      sourceSnapshot: { kind: "standalone_measurement", measurement_date: badDate },
    });
    assert.equal(resolved.toISOString(), fallback.toISOString(), `越界/损坏日期 ${JSON.stringify(badDate)} 必须回落 periodStart`);
  }
  const leapDay = measurementDateOf({
    periodStart: fallback,
    sourceSnapshot: { kind: "standalone_measurement", measurement_date: "2024-02-29" },
  });
  assert.equal(leapDay.toISOString(), "2024-02-29T00:00:00.000Z");
});

test("生产边界：exportOrder 可选月份支持空串/空白不过滤，非空非法月份抛 422", async () => {
  const calls = [];
  const prisma = {
    employeeDailyReport: {
      findMany: async (args) => {
        calls.push(args);
        return [];
      },
    },
    operationCatalog: { findFirst: async () => null },
  };
  const service = new ProductionPayrollExportService(prisma, { record: async () => undefined }, { namesOf: async () => new Map() });

  await service.exportOrder({ order_no: "SO-1", month: "   " }, USER);
  assert.equal(calls[0].where.reportDate, undefined, "空白可选月份等价于不按月份过滤");

  await assert.rejects(
    () => service.exportOrder({ order_no: "SO-1", month: "2026-13" }, USER),
    (err) => err?.getStatus?.() === 422 && err?.getResponse?.()?.code === "INVALID_EXPORT_FILTER",
  );
});

test("生产边界：uniqueSheetName 非法字符清洗、emoji/UTF-16 代理对零半截断、>12 重名分表 ≤31 码元且大小写不敏感去重", () => {
  const used = new Set();
  const emojiName = "🧵".repeat(18);
  const first = uniqueSheetName(`[工序]:*?/\${emojiName}`, used);
  assert.ok(first.length <= 31, `长度 ${first.length} 超过 31`);
  assert.equal(hasLoneSurrogate(first), false, "不得把 UTF-16 代理对截成半个孤立代理项");
  assert.equal(/[[\]:*?/\\]/.test(first), false, "不得残留 Excel 禁用字符");

  const book = XLSX.utils.book_new();
  const baseMixedCase = "AbCdEfGhIjKlMnOpQrStUvWxYz123🧵";
  const generated = [];
  for (let i = 0; i < 15; i += 1) {
    const input = i % 2 === 0 ? baseMixedCase : baseMixedCase.toLowerCase();
    const sheetName = uniqueSheetName(input, used);
    assert.ok(sheetName.length <= 31, `第 ${i + 1} 个分表名 "${sheetName}" UTF-16 长度 ${sheetName.length} > 31`);
    assert.equal(hasLoneSurrogate(sheetName), false, `第 ${i + 1} 个分表名出现半个代理对`);
    generated.push(sheetName);
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([[i]]), sheetName);
  }
  assert.equal(new Set(generated.map((n) => n.toLowerCase())).size, 15, "大小写不敏感下不得重名");
  const buffer = XLSX.write(book, { type: "buffer", bookType: "xlsx" });
  assert.equal(XLSX.read(buffer, { type: "buffer" }).SheetNames.length, 15);
});

test("生产边界：buildProgressSheet 面对跨生产单的 toString / constructor / __proto__ 工序名不发生原型污染", async () => {
  const prisma = {
    employeeDailyReport: { groupBy: async () => [] },
    finishedGoodsOutbound: { aggregate: async () => ({ _sum: { quantity: dec("0") } }) },
  };
  const productionOrders = [
    {
      id: "po-1",
      productionOrderNo: "MO-1",
      executionLocation: { name: "一车间" },
      operations: [
        { id: "op-1", operationNameSnapshot: "toString", targetQuantity: dec("10") },
        { id: "op-2", operationNameSnapshot: "constructor", targetQuantity: dec("20") },
        { id: "op-3", operationNameSnapshot: "__proto__", targetQuantity: dec("30") },
      ],
    },
    {
      id: "po-2",
      productionOrderNo: "MO-2",
      executionLocation: { name: "二车间" },
      operations: [{ id: "op-4", operationNameSnapshot: "toString", targetQuantity: dec("40") }],
    },
  ];
  const { progressHeader } = await buildProgressSheet(prisma, "SO-PROTO", productionOrders);
  assert.deepEqual(progressHeader, ["日期", "toString（MO-1）", "constructor", "__proto__", "toString（MO-2）"]);
});

test("生产边界：生产月报客户别名（验伞面→验片、品验→品检）在总表与工序月度汇总加总严格对齐", async () => {
  const day = (text) => new Date(`${text}T00:00:00.000Z`);
  const prisma = {
    employeeDailyReport: {
      findMany: async () => [
        {
          id: "er-1",
          orderNo: "SO-ALIAS-1",
          operationNameSnapshot: "验片",
          productionOrderOperationId: "opr-verify",
          employeeNameSnapshot: "甲",
          reportDate: day("2026-06-03"),
          wageMode: "piece_rate",
          quantity: dec("100"),
          unitPrice: dec("0.1"),
          calculatedAmount: dec("10"),
          deletedAt: null,
          createdBy: "u1",
          updatedBy: "u1",
        },
        {
          id: "er-2",
          orderNo: "SO-ALIAS-1",
          operationNameSnapshot: "验伞面",
          productionOrderOperationId: "opr-verify",
          employeeNameSnapshot: "乙",
          reportDate: day("2026-06-04"),
          wageMode: "piece_rate",
          quantity: dec("80"),
          unitPrice: dec("0.1"),
          calculatedAmount: dec("8"),
          deletedAt: null,
          createdBy: "u1",
          updatedBy: "u1",
        },
        {
          id: "er-3",
          orderNo: "SO-ALIAS-1",
          operationNameSnapshot: "品验",
          productionOrderOperationId: "opr-qc",
          employeeNameSnapshot: "丙",
          reportDate: day("2026-06-05"),
          wageMode: "piece_rate",
          quantity: dec("75"),
          unitPrice: dec("0.2"),
          calculatedAmount: dec("15"),
          deletedAt: null,
          createdBy: "u1",
          updatedBy: "u1",
        },
      ],
    },
    operationDailyReport: { groupBy: async () => [] },
    operationCatalog: {
      findMany: async () => [
        { operationName: "验片", deletedAt: null },
        { operationName: "品检", deletedAt: null },
      ],
    },
    salesOrder: { findMany: async () => [{ orderNo: "SO-ALIAS-1", quantity: dec("200"), productSpec: "测试", deletedAt: null }] },
    productionOrderOperation: {
      findMany: async () => [
        { id: "opr-verify", unit: { name: "支" }, productionOrder: { executionMode: "in_house" } },
        { id: "opr-qc", unit: { name: "支" }, productionOrder: { executionMode: "in_house" } },
      ],
    },
  };
  const service = new ProductionPayrollExportService(prisma, { record: async () => undefined }, { namesOf: async () => new Map() });
  const buffer = await service.exportMonthlyProduction({ month: "2026-06" }, USER);
  const { rows: mainRows } = readSheetRows(buffer, "生产月报表");
  const { rows: opRows } = readSheetRows(buffer, MONTHLY_OPERATION_SUMMARY_SHEET);

  const mainHeader = mainRows.find((r) => Array.isArray(r) && r[0] === "月份");
  const orderRow = mainRows.find((r) => Array.isArray(r) && r[1] === "SO-ALIAS-1");
  assert.equal(orderRow[mainHeader.indexOf("验片")], 180);
  assert.equal(orderRow[mainHeader.indexOf("品检")], 75);

  const opHeader = opRows.find((r) => Array.isArray(r) && r[0] === "工序");
  const verifyRow = opRows.find((r) => Array.isArray(r) && r[0] === "验片");
  const qcRow = opRows.find((r) => Array.isArray(r) && r[0] === "品检");
  assert.equal(verifyRow[opHeader.indexOf("数量")], 180);
  assert.equal(qcRow[opHeader.indexOf("数量")], 75);
  assert.equal(opRows.some((r) => Array.isArray(r) && (r[0] === "验伞面" || r[0] === "品验")), false);
});

test("对抗攻击 [Defect #3 - 生产月报 \\u0000 分隔符注入与撞桶]：单列含 \\u0000 时不得发生字段右移错位、伪造分表或跨单位撞桶", async () => {
  const day = (text) => new Date(`${text}T00:00:00.000Z`);
  const prisma = {
    employeeDailyReport: {
      findMany: async () => [
        {
          id: "er-nul-1",
          orderNo: "SO-1\u0000toString",
          operationNameSnapshot: "缝伞",
          productionOrderOperationId: "opr-sew",
          employeeNameSnapshot: "甲",
          reportDate: day("2026-06-03"),
          wageMode: "piece_rate",
          quantity: dec("100"),
          unitPrice: dec("0.3"),
          calculatedAmount: dec("30"),
          deletedAt: null,
          createdBy: "u1",
          updatedBy: "u1",
        },
        // 跨桶碰撞探测：("特工序\u0000支", "打") vs ("特工序", "支\u0000打") 单位不同，绝不能撞进同一个桶相加
        {
          id: "er-nul-2",
          orderNo: "SO-2",
          operationNameSnapshot: "特工序\u0000支",
          productionOrderOperationId: "opr-u-dz",
          employeeNameSnapshot: "乙",
          reportDate: day("2026-06-04"),
          wageMode: "piece_rate",
          quantity: dec("10"),
          unitPrice: dec("1"),
          calculatedAmount: dec("10"),
          deletedAt: null,
          createdBy: "u1",
          updatedBy: "u1",
        },
        {
          id: "er-nul-3",
          orderNo: "SO-2",
          operationNameSnapshot: "特工序",
          productionOrderOperationId: "opr-u-weird",
          employeeNameSnapshot: "乙",
          reportDate: day("2026-06-04"),
          wageMode: "piece_rate",
          quantity: dec("20"),
          unitPrice: dec("1"),
          calculatedAmount: dec("20"),
          deletedAt: null,
          createdBy: "u1",
          updatedBy: "u1",
        },
      ],
    },
    operationDailyReport: { groupBy: async () => [] },
    operationCatalog: { findMany: async () => [{ operationName: "缝伞", deletedAt: null }] },
    salesOrder: { findMany: async () => [] },
    productionOrderOperation: {
      findMany: async () => [
        { id: "opr-sew", unit: { name: "支" }, productionOrder: { executionMode: "in_house" } },
        { id: "opr-u-dz", unit: { name: "打" }, productionOrder: { executionMode: "in_house" } },
        { id: "opr-u-weird", unit: { name: "支\u0000打" }, productionOrder: { executionMode: "in_house" } },
      ],
    },
  };
  const service = new ProductionPayrollExportService(prisma, { record: async () => undefined }, { namesOf: async () => new Map() });
  const buffer = await service.exportMonthlyProduction({ month: "2026-06" }, USER);
  const { book, rows: mainRows } = readSheetRows(buffer, "生产月报表");

  assert.equal(
    book.SheetNames.includes("toString"),
    false,
    "订单号含 \\u0000 时 dayKey.split('\\u0000') 发生了字段右移错位，凭空造出了伪工序 sheet 'toString'",
  );
  const mainHeader = mainRows.find((r) => Array.isArray(r) && r[0] === "月份");
  assert.equal(mainHeader.includes("toString"), false, "总表不得出现因分隔符错位产生的伪工序列");
  assert.ok(mainRows.some((r) => Array.isArray(r) && r[1] === "SO-1\u0000toString"), "原始订单号不得被截断篡改");

  // 跨单位碰撞校验：("特工序\u0000支", "打") 与 ("特工序", "支\u0000打") 必须保持两个独立桶（10 与 20），绝不能合并成 30
  const so2Row = mainRows.find((r) => Array.isArray(r) && r[1] === "SO-2");
  assert.ok(so2Row, "SO-2 必须出现在总表");
  assert.equal(so2Row[mainHeader.indexOf("特工序\u0000支")], 10, "不同工序/单位不得因 \\u0000 分隔符撞进同一桶");
  assert.equal(so2Row[mainHeader.indexOf("特工序")], 20);
  assert.equal(so2Row[mainHeader.indexOf(ROW_TOTAL_LABEL)], "单位不一致，不合计");

  // EXECUTION_MODE_LABELS 原型链防护：executionMode 为 "toString" 时不得泄漏 Function 对象
  const protoSummaryRows = buildMonthlyOperationSummaryRows({
    cells: [{ orderNo: "SO-P", operationName: "缝伞", unit: "支", executionMode: "toString", quantity: dec("5") }],
    columns: [{ label: "缝伞", names: ["缝伞"] }],
    employeeRows: [],
    metaOf: () => ({ unit: "支", executionMode: "in_house" }),
    month: "2026-06",
    user: USER,
  });
  const protoDataRow = protoSummaryRows.find((r) => Array.isArray(r) && r[0] === "缝伞");
  assert.equal(typeof protoDataRow[1], "string", "EXECUTION_MODE_LABELS 不得命中 Object.prototype.toString 返回函数");
  assert.equal(protoDataRow[1], "toString");
});

test("对抗攻击 [Defect #4A - 工序月度汇总行序漂移]：按执行方式拆分的模板工序（拉边）必须跟随总表模板列序而非掉到队尾", async () => {
  const day = (text) => new Date(`${text}T00:00:00.000Z`);
  const prisma = {
    employeeDailyReport: {
      findMany: async () => [
        {
          id: "er-1",
          orderNo: "SO-1",
          operationNameSnapshot: "大裁",
          productionOrderOperationId: "opr-cut",
          employeeNameSnapshot: "甲",
          reportDate: day("2026-06-02"),
          wageMode: "piece_rate",
          quantity: dec("100"),
          unitPrice: dec("0.1"),
          calculatedAmount: dec("10"),
          deletedAt: null,
          createdBy: "u1",
          updatedBy: "u1",
        },
        {
          id: "er-2",
          orderNo: "SO-1",
          operationNameSnapshot: "拉边",
          productionOrderOperationId: "opr-edge",
          employeeNameSnapshot: "乙",
          reportDate: day("2026-06-03"),
          wageMode: "piece_rate",
          quantity: dec("60"),
          unitPrice: dec("0.1"),
          calculatedAmount: dec("6"),
          deletedAt: null,
          createdBy: "u1",
          updatedBy: "u1",
        },
        {
          id: "er-3",
          orderNo: "SO-1",
          operationNameSnapshot: "包装",
          productionOrderOperationId: "opr-pack",
          employeeNameSnapshot: "丙",
          reportDate: day("2026-06-04"),
          wageMode: "piece_rate",
          quantity: dec("80"),
          unitPrice: dec("0.1"),
          calculatedAmount: dec("8"),
          deletedAt: null,
          createdBy: "u1",
          updatedBy: "u1",
        },
      ],
    },
    operationDailyReport: { groupBy: async () => [] },
    operationCatalog: {
      findMany: async () => [
        { operationName: "大裁", deletedAt: null },
        { operationName: "拉边", deletedAt: null },
        { operationName: "包装", deletedAt: null },
      ],
    },
    salesOrder: { findMany: async () => [{ orderNo: "SO-1", quantity: dec("100"), productSpec: "测试", deletedAt: null }] },
    productionOrderOperation: {
      findMany: async () => [
        { id: "opr-cut", unit: { name: "支" }, productionOrder: { executionMode: "in_house" } },
        { id: "opr-edge", unit: { name: "支" }, productionOrder: { executionMode: "in_house" } },
        { id: "opr-pack", unit: { name: "支" }, productionOrder: { executionMode: "in_house" } },
      ],
    },
  };
  const service = new ProductionPayrollExportService(prisma, { record: async () => undefined }, { namesOf: async () => new Map() });
  const buffer = await service.exportMonthlyProduction({ month: "2026-06" }, USER);
  const { rows: opRows } = readSheetRows(buffer, MONTHLY_OPERATION_SUMMARY_SHEET);
  const opHeaderIdx = opRows.findIndex((r) => Array.isArray(r) && r[0] === "工序");
  const opLabels = opRows
    .slice(opHeaderIdx + 1)
    .filter((r) => Array.isArray(r) && r[0] && r[0] !== "合计")
    .map((r) => r[0]);

  const cutIdx = opLabels.indexOf("大裁");
  const edgeIdx = opLabels.findIndex((label) => String(label).startsWith("拉边"));
  const packIdx = opLabels.indexOf("包装");
  assert.ok(
    cutIdx < edgeIdx && edgeIdx < packIdx,
    `工序月度汇总行序未跟随总表模板列序（拉边因 orderOf 未索引 column.label 掉到了包装之后）: ${JSON.stringify(opLabels)}`,
  );
});

test("对抗攻击 [Defect #4B - 进度表同生产单重名工序与空工序名碰撞]：同一生产单内同名工序或空串工序名不得产出重复/空列名", async () => {
  const prisma = {
    employeeDailyReport: { groupBy: async () => [] },
    finishedGoodsOutbound: { aggregate: async () => ({ _sum: { quantity: dec("0") } }) },
  };
  const productionOrders = [
    {
      id: "po-1",
      productionOrderNo: "MO-1",
      executionLocation: { name: "一车间" },
      operations: [
        { id: "op-1", operationNameSnapshot: "品检", targetQuantity: dec("40") },
        { id: "op-2", operationNameSnapshot: "品检", targetQuantity: dec("50") },
        { id: "op-3", operationNameSnapshot: "", targetQuantity: dec("60") },
      ],
    },
  ];
  const { progressHeader } = await buildProgressSheet(prisma, "SO-DUP", productionOrders);
  const opHeaders = progressHeader.slice(1);
  assert.ok(opHeaders.every((h) => typeof h === "string" && h.trim().length > 0), `存在空列名: ${JSON.stringify(opHeaders)}`);
  assert.equal(
    new Set(opHeaders).size,
    opHeaders.length,
    `同一生产单内同名工序列名发生重复碰撞: ${JSON.stringify(opHeaders)}`,
  );
});

test("对抗攻击 [Defect #4C - 月份 Date.UTC 双位年膨胀]：00xx 年份不得因 Date.UTC 0..99 映射膨胀为 1900 年跨度", () => {
  if (isValidYearMonth("0026-06")) {
    const { from, to } = monthRange("0026-06");
    const diffDays = (to.valueOf() - from.valueOf()) / 86_400_000;
    assert.ok(diffDays >= 28 && diffDays <= 31, `monthRange("0026-06") 跨度异常膨胀为 ${diffDays} 天`);
  }
});

test("对抗攻击 [Defect #4D - exportOperation 空白工序 ID 穿透]：传入纯空白 operation_id 必须抛 422 INVALID_EXPORT_FILTER", async () => {
  let dbQueried = false;
  const prisma = {
    employeeDailyReport: {
      findMany: async () => {
        dbQueried = true;
        return [];
      },
    },
    operationCatalog: { findFirst: async () => null },
  };
  const service = new ProductionPayrollExportService(prisma, { record: async () => undefined }, { namesOf: async () => new Map() });
  await assert.rejects(
    () => service.exportOperation({ operation_id: "   ", month: "2026-06" }, USER),
    (err) => err?.getStatus?.() === 422 && err?.getResponse?.()?.code === "INVALID_EXPORT_FILTER",
    "纯空白 operation_id 必须被 422 INVALID_EXPORT_FILTER 拦截",
  );
  assert.equal(dbQueried, false);
});
