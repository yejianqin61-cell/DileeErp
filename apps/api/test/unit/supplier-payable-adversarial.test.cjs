"use strict";

/**
 * 后端财务应付核心模块重构（e0ee2a86 -> e2b87702）独立对抗性边界测试套件
 *
 * 运行方式（零工作区依赖符号链接污染）：
 *   node --test /home/yejianqin/.gemini/antigravity/brain/cd0a1808-8683-4529-ab3c-9862d6fedb15/scratch/supplier-payable-adversarial.test.cjs
 */

const path = require("node:path");

require("reflect-metadata");
const assert = require("node:assert/strict");
const test = require("node:test");
const XLSX = require("xlsx");
const { Prisma } = require("@prisma/client");
const { UnprocessableEntityException } = require("@nestjs/common");
const { OPTIONAL_DEPS_METADATA } = require("@nestjs/common/constants");

const WORKTREE_API_DIST = path.resolve(__dirname, "../../dist");

const payableModule = require(path.join(WORKTREE_API_DIST, "modules/finance/supplier-payable.service.js"));
const {
  SupplierPayableService,
  OTHER_PAYABLE_BATCH_DELETE_MAX,
  PAYABLE_INVOICE_TYPES,
  normalizePayableInvoiceType,
  parsePayableTaxRate,
  resolvePayableInvoice,
} = payableModule;

const { PrismaService } = require(path.join(WORKTREE_API_DIST, "platform/database/prisma.service.js"));
const { AuditService } = require(path.join(WORKTREE_API_DIST, "platform/audit/audit.service.js"));
const { CashFlowService } = require(path.join(WORKTREE_API_DIST, "modules/finance/cash-flow.service.js"));
const { CurrencyService } = require(path.join(WORKTREE_API_DIST, "platform/currency/currency.service.js"));
const { VoucherService } = require(path.join(WORKTREE_API_DIST, "modules/finance/voucher.service.js"));

const USER = { id: "00000000-0000-4000-8000-000000000001" };

function cashFlowStub(extra = {}) {
  return {
    requireSubject: async () => null,
    recordConfirmation: async () => null,
    reverseSourceFlowInTransaction: async () => [],
    ...extra,
  };
}

function vouchersStub(extra = {}) {
  return {
    createAccrual: async () => ({
      id: "voucher-1",
      voucherNo: "记-2026-12-0001",
      status: "posted",
      replayed: false,
    }),
    accruedSourceIds: async () => new Set(),
    postedAccrualOf: async () => null,
    discardDraftAccrual: async () => null,
    ...extra,
  };
}

function auditStub(extra = {}) {
  const events = [];
  return {
    events,
    create: (u) => ({ createdBy: u.id, updatedBy: u.id }),
    update: (u) => ({ updatedBy: u.id }),
    softDelete: (u) => ({ deletedAt: new Date("2026-12-13T00:00:00.000Z"), deletedBy: u.id, updatedBy: u.id }),
    record: async (action, entityType, actorId, entityId, details) => {
      events.push({ kind: "record", action, entityType, actorId, entityId, details });
    },
    recordWithOrderNo: async (action, entityType, orderNo, actorId, entityId, details) => {
      events.push({ kind: "recordWithOrderNo", action, entityType, orderNo, actorId, entityId, details });
    },
    ...extra,
  };
}

function workbookBuffer(rows, sheetName = "其他应付导入") {
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, sheetName);
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" });
}

const IMPORT_HEADER = ["供应商编码", "供应商名称", "应付金额", "币种", "费用说明", "会计科目", "确认日期", "备注"];

/* ============================================================================
 * 1. 公开导出契约与 NestJS DI 元数据零漂移核验
 * ========================================================================== */

test("[Contract & DI] 公开值导出与 NestJS design:paramtypes / @Optional() 元数据完整无擦除", () => {
  assert.equal(typeof SupplierPayableService, "function");
  assert.equal(OTHER_PAYABLE_BATCH_DELETE_MAX, 200);
  assert.deepEqual(PAYABLE_INVOICE_TYPES, ["special", "general", "none"]);
  assert.equal(typeof normalizePayableInvoiceType, "function");
  assert.equal(typeof parsePayableTaxRate, "function");
  assert.equal(typeof resolvePayableInvoice, "function");

  const paramTypes = Reflect.getMetadata("design:paramtypes", SupplierPayableService);
  assert.deepEqual(
    paramTypes,
    [PrismaService, AuditService, CashFlowService, CurrencyService, VoucherService],
    "所有注入 token 必须是真实类引用，不得因 import type 退化为 Object",
  );

  const optionalIndices = Reflect.getMetadata(OPTIONAL_DEPS_METADATA, SupplierPayableService);
  assert.deepEqual(
    [...(optionalIndices ?? [])].sort(),
    [3, 4],
    "currencies(3) 与 vouchers(4) 必须保留 @Optional() 装饰器元数据",
  );
});

test("[Contract & DI] new SupplierPayableService(prisma, audit, cashFlow) 三参直调时：未注入 VoucherService 在确认事务内抛错回滚，草稿删除不依赖 VoucherService", async () => {
  let persistedStatus = "draft";
  const audit = auditStub();
  const tx = {
    $queryRaw: async () => [],
    supplierPayableEntry: {
      findFirst: async () => ({
        id: "p-1",
        payableNo: "APO-1",
        status: persistedStatus,
        sourceType: "other",
        supplierId: "sup-1",
        currency: "CNY",
        orderNo: null,
        purchaseOrderId: null,
        confirmationDate: new Date("2026-12-01T00:00:00.000Z"),
        amount: new Prisma.Decimal("100"),
        allocations: [],
        payableSource: null,
        outsourcePayableSource: null,
      }),
      update: async ({ data }) => {
        if (data.status) persistedStatus = data.status;
        return { id: "p-1", payableNo: "APO-1", status: persistedStatus, currency: "CNY", amount: new Prisma.Decimal("100"), ...data };
      },
    },
    supplierPayableReconciliation: { findMany: async () => [] },
  };
  const prisma = {
    $transaction: async (fn) => {
      const snapshot = persistedStatus;
      try {
        return await fn(tx);
      } catch (err) {
        persistedStatus = snapshot;
        throw err;
      }
    },
  };
  const service = new SupplierPayableService(prisma, audit, cashFlowStub());

  // 1) confirm 未注入 VoucherService 时必须在事务内抛错并回滚状态
  await assert.rejects(() => service.confirm("p-1", USER), /VoucherService 未注入/);
  assert.equal(persistedStatus, "draft", "挂账服务缺失抛错时确认状态必须随事务回滚");
  assert.equal(audit.events.length, 0);

  // 2) removeOther 删除草稿不触发 getAccruals()，在未注入 VoucherService 时仍正常成功
  const removed = await service.removeOther("p-1", "误录草稿删除", USER);
  assert.ok(removed.deletedAt instanceof Date);
  assert.equal(audit.events.at(-1).action, "supplier_payable.delete_other");
});

/* ============================================================================
 * 2. createFromSource：并发重放、作废来源拦截、底层入库/外加工软删拦截、软删应付恢复
 * ========================================================================== */

test("[createFromSource] 禁用 purchase_receipt、拦截已作废来源、拦截无原因覆盖金额及并发锁内幂等重放", async () => {
  const audit = auditStub();
  let lockCalls = 0;
  let createdEntry = null;
  let sourceStatus = "pending_finance";

  // 并发串行锁模拟
  let lockChain = Promise.resolve();
  const sourceRow = {
    id: "src-1",
    status: sourceStatus,
    orderNo: "SO-100",
    supplierId: "sup-1",
    quantity: new Prisma.Decimal("10"),
    unitPrice: new Prisma.Decimal("12.5"),
    taxRate: new Prisma.Decimal("0.13"),
    amount: new Prisma.Decimal("125"),
    currency: "CNY",
    purchaseOrderId: "po-1",
    purchaseOrderItemId: "poi-1",
    rawMaterialInbound: { inboundNo: "IN-100", deletedAt: null },
    purchaseReceipt: null,
  };

  const prisma = {
    $transaction: (fn) => {
      const next = lockChain.then(() =>
        fn({
          $queryRaw: async () => {
            lockCalls += 1;
            return [];
          },
          payableSource: {
            findFirst: async ({ where }) => {
              if (where.id !== "src-1" || sourceStatus === "voided") return null;
              return { ...sourceRow, status: sourceStatus };
            },
            updateMany: async ({ data }) => {
              if (sourceStatus !== "voided") sourceStatus = data.status;
              return { count: 1 };
            },
          },
          supplierPayableEntry: {
            findUnique: async () => createdEntry,
            create: async ({ data }) => {
              if (createdEntry) throw Object.assign(new Error("P2002"), { code: "P2002" });
              createdEntry = { id: "entry-1", deletedAt: null, ...data };
              return createdEntry;
            },
          },
        }),
      );
      lockChain = next.catch(() => {});
      return next;
    },
  };

  const service = new SupplierPayableService(prisma, audit, cashFlowStub());

  // 1) purchase_receipt 被前置拦截，不进事务
  await assert.rejects(
    () => service.createFromSource({ source_type: "purchase_receipt", source_id: "src-1" }, USER),
    (err) => err.getResponse().code === "PURCHASE_RECEIPT_PAYABLE_DISABLED",
  );
  assert.equal(lockCalls, 0);

  // 2) 覆盖金额但未填原因 -> PAYABLE_AMOUNT_REASON_REQUIRED
  await assert.rejects(
    () =>
      service.createFromSource(
        { source_type: "raw_material_inbound", source_id: "src-1", amount: "130", amount_reason: "   " },
        USER,
      ),
    (err) => err.getResponse().code === "PAYABLE_AMOUNT_REASON_REQUIRED",
  );
  assert.equal(createdEntry, null);

  // 3) 并发双请求同时到达：FOR UPDATE 串行化后只建 1 张应付单，两请求返回同一张单，来源状态推进为 received
  const [r1, r2] = await Promise.all([
    service.createFromSource({ source_type: "raw_material_inbound", source_id: "src-1", invoice_type: "general" }, USER),
    service.createFromSource({ source_type: "raw_material_inbound", source_id: "src-1", invoice_type: "general" }, USER),
  ]);
  assert.equal(r1.id, "entry-1");
  assert.equal(r2.id, "entry-1");
  assert.equal(r1.payableNo, r2.payableNo);
  assert.equal(sourceStatus, "received");

  // 4) 来源已作废 -> 404 PAYABLE_SOURCE_NOT_FOUND
  sourceStatus = "voided";
  await assert.rejects(
    () => service.createFromSource({ source_type: "raw_material_inbound", source_id: "src-1" }, USER),
    (err) => err.getResponse().code === "PAYABLE_SOURCE_NOT_FOUND",
  );
});

test("[ADVERSARIAL DEFECT PROBE - createFromSource] 底层入库单或外加工签收已软删除时，不得通过 OR 分支或漏检 deletedAt 放行生成应付", async () => {
  const audit = auditStub();

  // 模拟真实 Prisma where 过滤语义：
  // PayableSource 同时挂着已软删的 rawMaterialInbound (deletedAt != null) 与未删的 purchaseReceipt (deletedAt == null)
  const inboundDeletedSource = {
    id: "src-del-inbound",
    status: "pending_finance",
    orderNo: "SO-1",
    supplierId: "sup-1",
    quantity: new Prisma.Decimal("5"),
    unitPrice: new Prisma.Decimal("10"),
    taxRate: new Prisma.Decimal("0"),
    amount: new Prisma.Decimal("50"),
    currency: "CNY",
    purchaseOrderId: "po-1",
    purchaseOrderItemId: "poi-1",
    rawMaterialInbound: { id: "inb-1", inboundNo: "IN-DEL", deletedAt: new Date("2026-12-10T00:00:00.000Z") },
    purchaseReceipt: { id: "rcpt-1", receiptNo: "GR-1", deletedAt: null },
  };

  // OutsourcePayableSource 自身或其 outsourceReceipt 已软删除
  const outsourceDeletedSource = {
    id: "osrc-del",
    status: "pending_finance",
    deletedAt: new Date("2026-12-10T00:00:00.000Z"),
    orderNo: "SO-2",
    supplierId: "sup-1",
    quantity: new Prisma.Decimal("5"),
    unitPrice: new Prisma.Decimal("10"),
    taxRate: null,
    amount: new Prisma.Decimal("50"),
    currency: "CNY",
    purchaseOrderId: "po-1",
    purchaseOrderItemId: "poi-1",
    logisticsBatchId: "batch-1",
    logisticsBatch: { id: "batch-1", batchNo: "B-1", deletedAt: null },
    outsourceReceipt: { id: "or-12345678", deletedAt: new Date("2026-12-10T00:00:00.000Z"), status: "reversed" },
  };

  const evalPayableSourceWhere = (row, where) => {
    if (where.id && row.id !== where.id) return false;
    if (where.status?.not && row.status === where.status.not) return false;
    if (where.rawMaterialInbound && "deletedAt" in where.rawMaterialInbound) {
      if (!row.rawMaterialInbound || row.rawMaterialInbound.deletedAt !== where.rawMaterialInbound.deletedAt) return false;
    }
    if (Array.isArray(where.OR)) {
      const matched = where.OR.some((clause) => {
        if (clause.rawMaterialInbound && "deletedAt" in clause.rawMaterialInbound) {
          return Boolean(row.rawMaterialInbound) && row.rawMaterialInbound.deletedAt === clause.rawMaterialInbound.deletedAt;
        }
        if (clause.purchaseReceipt && "deletedAt" in clause.purchaseReceipt) {
          return Boolean(row.purchaseReceipt) && row.purchaseReceipt.deletedAt === clause.purchaseReceipt.deletedAt;
        }
        return false;
      });
      if (!matched) return false;
    }
    return true;
  };

  const evalOutsourceWhere = (row, where) => {
    if (where.id && row.id !== where.id) return false;
    if (where.status?.not && row.status === where.status.not) return false;
    if ("deletedAt" in where && row.deletedAt !== where.deletedAt) return false;
    if (where.outsourceReceipt && "deletedAt" in where.outsourceReceipt) {
      if (!row.outsourceReceipt || row.outsourceReceipt.deletedAt !== where.outsourceReceipt.deletedAt) return false;
    }
    return true;
  };

  const prisma = {
    $transaction: async (fn) =>
      fn({
        $queryRaw: async () => [],
        payableSource: {
          findFirst: async ({ where }) => (evalPayableSourceWhere(inboundDeletedSource, where) ? inboundDeletedSource : null),
          updateMany: async () => ({ count: 1 }),
        },
        outsourcePayableSource: {
          findFirst: async ({ where }) => (evalOutsourceWhere(outsourceDeletedSource, where) ? outsourceDeletedSource : null),
          updateMany: async () => ({ count: 1 }),
        },
        supplierPayableEntry: {
          findUnique: async () => null,
          create: async ({ data }) => ({ id: "unexpected-entry", ...data }),
        },
      }),
  };

  const service = new SupplierPayableService(prisma, audit, cashFlowStub());

  await assert.rejects(
    () => service.createFromSource({ source_type: "raw_material_inbound", source_id: "src-del-inbound" }, USER),
    (err) => err.getResponse?.().code === "PAYABLE_SOURCE_NOT_FOUND",
    "底层原料入库单已软删除时，绝不能借 purchaseReceipt.deletedAt === null 绕过校验生成应付",
  );
});

test("[ADVERSARIAL DEFECT PROBE - createFromSource (outsource)] 外加工应付来源或签收单已软删除/已冲销时不得生成应付", async () => {
  const audit = auditStub();
  const outsourceDeletedSource = {
    id: "osrc-del",
    status: "pending_finance",
    deletedAt: new Date("2026-12-10T00:00:00.000Z"),
    orderNo: "SO-2",
    supplierId: "sup-1",
    quantity: new Prisma.Decimal("5"),
    unitPrice: new Prisma.Decimal("10"),
    taxRate: null,
    amount: new Prisma.Decimal("50"),
    currency: "CNY",
    purchaseOrderId: "po-1",
    purchaseOrderItemId: "poi-1",
    logisticsBatchId: "batch-1",
    logisticsBatch: { id: "batch-1", batchNo: "B-1", deletedAt: null },
    outsourceReceipt: { id: "or-12345678", deletedAt: new Date("2026-12-10T00:00:00.000Z"), status: "reversed" },
  };
  const evalOutsourceWhere = (row, where) => {
    if (where.id && row.id !== where.id) return false;
    if (where.status?.not && row.status === where.status.not) return false;
    if ("deletedAt" in where && row.deletedAt !== where.deletedAt) return false;
    if (where.outsourceReceipt && "deletedAt" in where.outsourceReceipt) {
      if (!row.outsourceReceipt || row.outsourceReceipt.deletedAt !== where.outsourceReceipt.deletedAt) return false;
    }
    return true;
  };
  const prisma = {
    $transaction: async (fn) =>
      fn({
        $queryRaw: async () => [],
        outsourcePayableSource: {
          findFirst: async ({ where }) => (evalOutsourceWhere(outsourceDeletedSource, where) ? outsourceDeletedSource : null),
          updateMany: async () => ({ count: 1 }),
        },
        supplierPayableEntry: {
          findUnique: async () => null,
          create: async ({ data }) => ({ id: "unexpected-entry", ...data }),
        },
      }),
  };
  const service = new SupplierPayableService(prisma, audit, cashFlowStub());
  await assert.rejects(
    () => service.createFromSource({ source_type: "outsource_receipt", source_id: "osrc-del" }, USER),
    (err) => err.getResponse?.().code === "PAYABLE_SOURCE_NOT_FOUND",
    "外加工应付来源或签收单已软删除时，绝不能生成应付",
  );
});

test("[ADVERSARIAL DEFECT PROBE - createFromSource] 软删应付条目恢复时不得残留 voided/reversed 终态、旧覆盖金额、旧专票类型或旧删除备注", async () => {
  const audit = auditStub();
  const source = {
    id: "src-restore",
    status: "pending_finance",
    orderNo: "SO-200",
    supplierId: "sup-1",
    quantity: new Prisma.Decimal("10"),
    unitPrice: new Prisma.Decimal("50"),
    taxRate: new Prisma.Decimal("0"),
    amount: new Prisma.Decimal("500"),
    currency: "CNY",
    purchaseOrderId: "po-1",
    purchaseOrderItemId: "poi-1",
    rawMaterialInbound: { inboundNo: "IN-200", deletedAt: null },
    purchaseReceipt: null,
  };
  let stored = {
    id: "entry-corpse",
    payableNo: "AP-20261201-CORPSE01",
    orderNo: "SO-OLD",
    supplierId: "sup-1",
    sourceType: "raw_material_inbound",
    payableSourceId: "src-restore",
    status: "voided",
    amount: new Prisma.Decimal("9999"),
    invoiceType: "special",
    taxRate: new Prisma.Decimal("0.13"),
    remark: "旧备注\n删除原因：之前录错了",
    deletedAt: new Date("2026-12-02T00:00:00.000Z"),
    deletedBy: "user-old",
  };

  const prisma = {
    $transaction: async (fn) =>
      fn({
        $queryRaw: async () => [],
        payableSource: {
          findFirst: async () => source,
          updateMany: async () => ({ count: 1 }),
        },
        supplierPayableEntry: {
          findUnique: async () => stored,
          update: async ({ data }) => {
            stored = { ...stored, ...data };
            return stored;
          },
        },
      }),
  };

  const service = new SupplierPayableService(prisma, audit, cashFlowStub());
  const restored = await service.createFromSource(
    {
      source_type: "raw_material_inbound",
      source_id: "src-restore",
      invoice_type: "general",
      remark: "按新入库单重新接收",
    },
    USER,
  );

  assert.equal(restored.deletedAt, null);
  assert.equal(restored.status, "draft", "恢复后的应付条目必须回到草稿态，不能残留 voided/reversed");
  assert.equal(restored.amount.toString(), "500", "恢复时必须同步最新来源/入参金额，不能残留旧错误覆盖金额 9999");
  assert.equal(restored.invoiceType, "general", "恢复时必须采纳本次传入的 invoice_type，不能残留旧 special");
  assert.equal(restored.remark, "按新入库单重新接收", "恢复时不能把『删除原因：...』脏备注原封不动带回台账");
});

/* ============================================================================
 * 3. confirm / batchConfirm / reaccrue：税率边界、锁顺序、部分跳过、科目优先级、资金搬运
 * ========================================================================== */

test("[confirm / parsePayableTaxRate] 专票税率边界矩阵：0 / 负数 / 1 / 100 / 13 / 0.13 / NaN / -Infinity / 历史脏税率", () => {
  // 空 / 0 / 负数 -> 未录 (value=null, invalid=false)，在专票分支由调用方拒为 INVALID_TAX_RATE
  for (const emptyOrNonPositive of [null, undefined, "", "   ", 0, "0", "0.0000", -1, "-0.13", "-13"]) {
    const res = parsePayableTaxRate(emptyOrNonPositive);
    assert.equal(res.value, null, `raw=${emptyOrNonPositive}`);
    assert.equal(res.invalid, false, `raw=${emptyOrNonPositive}`);
  }

  // 非有限 / 非数字 / >=1 归一后越界 -> invalid=true
  for (const bad of ["NaN", "-Infinity", "Infinity", "abc", "1", 1, "100", 100, "100.01", "130"]) {
    const res = parsePayableTaxRate(bad);
    assert.equal(res.value, null, `bad=${bad}`);
    assert.equal(res.invalid, true, `bad=${bad} 必须标记 invalid=true`);
  }

  // 合法小数与百分数归一
  assert.equal(parsePayableTaxRate("13").value.toString(), "0.13");
  assert.equal(parsePayableTaxRate("0.13").value.toString(), "0.13");
  assert.equal(parsePayableTaxRate("9").value.toString(), "0.09");
  assert.equal(parsePayableTaxRate(new Prisma.Decimal("6")).value.toString(), "0.06");

  // 历史脏税率（如 130）在专票确认时直接抛 422 INVALID_TAX_RATE
  assert.throws(
    () => resolvePayableInvoice({ entryInvoiceType: "special", entryTaxRate: "130" }),
    (err) => err.getResponse().code === "INVALID_TAX_RATE",
  );

  // 历史百分数税率（如 13）在专票确认时归一为 0.13 并产出 persist.taxRate 回写
  const resolved = resolvePayableInvoice({ entryInvoiceType: "special", entryTaxRate: new Prisma.Decimal("13") });
  assert.equal(resolved.taxRate.toString(), "0.13");
  assert.equal(resolved.persist?.taxRate?.toString(), "0.13");
});

test("[ADVERSARIAL DEFECT PROBE - parsePayableTaxRate] 超出 Decimal(8,4) 精度、四舍五入后退化为 0.0000 或 1.0000 的畸形税率必须拒绝", () => {
  // 库列 supplier_payable_entries.tax_rate 为 Decimal(8,4)，审计与投影均按 toFixed(4) 输出：
  // "0.00004" 落库后变 0.0000（重算时变缺税率 422），"99.999" 归一 0.99999 落库后变 1.0000（重算时变非法税率 422）
  for (const subPrecisionBad of ["0.00004", "0.99999", "99.999"]) {
    const parsed = parsePayableTaxRate(subPrecisionBad);
    assert.equal(
      parsed.invalid || !parsed.value,
      true,
      `税率 ${subPrecisionBad} 按 4 位小数落库后会退化为 0.0000 或 1.0000，边界归一必须拦截`,
    );
  }
});

test("[batchConfirm] 重复 ID 与乱序 ID 按字典序升序加 FOR UPDATE 行锁，部分作废跳过 vs 全部不可确认 NO_DRAFT_PAYABLES", async () => {
  const lockedIds = [];
  const rows = [
    {
      id: "00000000-0000-4000-8000-000000000003",
      payableNo: "AP-3",
      orderNo: "SO-1",
      amount: new Prisma.Decimal("100"),
      currency: "CNY",
      sourceType: "raw_material_inbound",
      subjectId: null,
      invoiceType: "none",
      taxRate: new Prisma.Decimal("0"),
      supplierId: "sup-1",
      supplier: { name: "供应商A" },
      status: "draft",
      payableSource: { status: "received" },
      outsourcePayableSource: null,
    },
    {
      id: "00000000-0000-4000-8000-000000000001",
      payableNo: "AP-1",
      orderNo: "SO-1",
      amount: new Prisma.Decimal("200"),
      currency: "CNY",
      sourceType: "raw_material_inbound",
      subjectId: null,
      invoiceType: "none",
      taxRate: new Prisma.Decimal("0"),
      supplierId: "sup-1",
      supplier: { name: "供应商A" },
      status: "draft",
      payableSource: { status: "voided" }, // 来源已作废 -> 跳过
      outsourcePayableSource: null,
    },
    {
      id: "00000000-0000-4000-8000-000000000002",
      payableNo: "AP-2",
      orderNo: "SO-1",
      amount: new Prisma.Decimal("300"),
      currency: "USD",
      sourceType: "outsource_receipt",
      subjectId: null,
      invoiceType: "general",
      taxRate: new Prisma.Decimal("0"),
      supplierId: "sup-1",
      supplier: { name: "供应商A" },
      status: "confirmed", // 已确认 -> 跳过
      payableSource: null,
      outsourcePayableSource: { status: "received" },
    },
  ];

  const tx = {
    $queryRaw: async (_strings, id) => {
      lockedIds.push(id);
      return [];
    },
    supplierPayableEntry: {
      findMany: async ({ where }) => rows.filter((r) => where.id.in.includes(r.id) && r.status === "draft"),
      update: async ({ where, data }) => ({ ...rows.find((r) => r.id === where.id), ...data }),
      updateMany: async ({ where }) => {
        const targets = rows.filter((r) => where.id.in.includes(r.id) && r.status === "draft");
        for (const t of targets) t.status = "confirmed";
        return { count: targets.length };
      },
    },
  };
  const prisma = { $transaction: async (fn) => fn(tx) };
  const service = new SupplierPayableService(prisma, auditStub(), cashFlowStub(), undefined, vouchersStub());

  // 传入乱序 + 重复 + 空串 ID
  const res = await service.batchConfirm(
    [
      "00000000-0000-4000-8000-000000000003",
      "",
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000003",
      "00000000-0000-4000-8000-000000000002",
    ],
    USER,
  );

  assert.deepEqual(
    lockedIds,
    [
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
      "00000000-0000-4000-8000-000000000003",
    ],
    "FOR UPDATE 必须先去重再按升序加锁，防止并发死锁与重复计数",
  );
  assert.equal(res.confirmed_count, 1);
  assert.equal(res.skipped_count, 2, "去重后 3 条里 1 条确认、2 条跳过");

  // 再次对这 3 条批量确认：全部已不可确认 -> 422 NO_DRAFT_PAYABLES
  await assert.rejects(
    () =>
      service.batchConfirm(
        [
          "00000000-0000-4000-8000-000000000001",
          "00000000-0000-4000-8000-000000000002",
          "00000000-0000-4000-8000-000000000003",
        ],
        USER,
      ),
    (err) => err.getResponse().code === "NO_DRAFT_PAYABLES",
  );

  // 全空 ID -> 422 PAYABLE_IDS_REQUIRED
  await assert.rejects(
    () => service.batchConfirm(["", ""], USER),
    (err) => err.getResponse().code === "PAYABLE_IDS_REQUIRED",
  );
});

test("[confirm vs reaccrue] 资金搬运 0 凭证（createAccrual 返回 null）：confirm/batchConfirm 正常确认且不挂账，reaccrue 拒绝并回滚", async () => {
  const audit = auditStub();
  let status = "draft";
  const entry = {
    id: "p-cash",
    payableNo: "APO-CASH-1",
    orderNo: null,
    supplierId: "sup-1",
    supplier: { name: "员工备用金" },
    sourceType: "other",
    subjectId: "subj-petty-cash",
    invoiceType: "none",
    taxRate: new Prisma.Decimal("0"),
    amount: new Prisma.Decimal("1000"),
    currency: "CNY",
    confirmationDate: new Date("2026-12-10T00:00:00.000Z"),
    purchaseOrderId: null,
    deletedAt: null,
    payableSource: null,
    outsourcePayableSource: null,
  };

  const tx = {
    $queryRaw: async () => [],
    supplierPayableEntry: {
      findFirst: async () => ({ ...entry, status }),
      update: async ({ data }) => {
        status = data.status ?? status;
        return { ...entry, status, ...data };
      },
    },
    supplierPayableReconciliation: { findMany: async () => [] },
  };
  const prisma = { $transaction: async (fn) => fn(tx) };
  const cashTransferVouchers = vouchersStub({ createAccrual: async () => null });
  const service = new SupplierPayableService(prisma, audit, cashFlowStub(), undefined, cashTransferVouchers);

  const confirmed = await service.confirm("p-cash", USER);
  assert.equal(confirmed.status, "confirmed");
  assert.equal(confirmed.accrual_voucher_id, null);
  assert.equal(confirmed.accrual_replayed, false);
  assert.equal(audit.events[0].details.auto_posted, false);

  await assert.rejects(
    () => service.reaccrue("p-cash", USER, "尝试重算资金搬运"),
    (err) => err.getResponse().code === "PAYABLE_NOT_RECALCULABLE",
  );
  assert.equal(audit.events.some((e) => e.action === "supplier_payable.reaccrue"), false);
});

test("[ADVERSARIAL DEFECT PROBE - confirm/batchConfirm 科目优先级] 条目手选 > 弹窗科目 > 对账单覆盖科目，且弹窗/对账单科目必须同步写入 business_subject_id", async () => {
  const accrualCalls = [];
  const coverage = {
    id: "recon-1",
    reconciliationNo: "APREC-1",
    status: "matched",
    supplierId: "sup-1",
    currency: "CNY",
    orderNo: null,
    purchaseOrderId: null,
    periodStart: new Date("2026-12-01T00:00:00.000Z"),
    periodEnd: new Date("2026-12-31T00:00:00.000Z"),
    subjectId: "subj-from-reconciliation",
  };
  const makeEntry = () => ({
    id: "p-covered",
    payableNo: "APO-COV-1",
    orderNo: null,
    supplierId: "sup-1",
    supplier: { id: "sup-1", name: "园区物业", supplierCode: "S01" },
    sourceType: "other",
    sourceNoSnapshot: "其他应付-物业费",
    subjectId: null,
    subject: null,
    invoiceType: "none",
    taxRate: new Prisma.Decimal("0"),
    amount: new Prisma.Decimal("600"),
    currency: "CNY",
    status: "draft",
    confirmationDate: new Date("2026-12-10T00:00:00.000Z"),
    purchaseOrderId: null,
    allocations: [],
    payableSource: null,
    outsourcePayableSource: null,
  });

  const tx = {
    $queryRaw: async () => [],
    supplierPayableEntry: {
      findMany: async () => [makeEntry()],
      findFirst: async () => makeEntry(),
      update: async ({ data }) => ({ ...makeEntry(), ...data }),
    },
    supplierPayableReconciliation: { findMany: async () => [coverage] },
    accountingSubject: {
      findMany: async () => [{ id: "subj-from-reconciliation", category: "成本类", name: "房租费" }],
    },
    voucher: { findMany: async () => [] },
  };
  const prisma = { ...tx, $transaction: async (fn) => fn(tx) };
  const vouchers = vouchersStub({
    createAccrual: async (input) => {
      accrualCalls.push(input);
      return { id: "v-1", voucherNo: "记-1", status: "posted", replayed: false };
    },
  });
  const service = new SupplierPayableService(prisma, auditStub(), cashFlowStub(), undefined, vouchers);

  // 台账列表已经把这张条目显示为对账单上的「成本类 / 房租费」
  const [listed] = await service.list();
  assert.equal(listed.subject_name, "成本类 / 房租费");

  // 1) 在「确认应付」页直接点确认（不填弹窗科目）：凭证必须落到台账展示的对账单覆盖科目，且带 business_subject_id
  await service.confirm("p-covered", USER, {});
  assert.equal(
    accrualCalls[0].contra_subject_id,
    "subj-from-reconciliation",
    "台账显示为对账单科目时，直接确认必须按同一科目入账，不能偷换成管理费用",
  );
  assert.equal(accrualCalls[0].business_subject_id, "subj-from-reconciliation");
});

test("[ADVERSARIAL DEFECT PROBE - confirm/batchConfirm 弹窗科目辅助维度] 确认弹窗选定的 subject_id 必须同步写入 R3-1 辅助维度 business_subject_id", async () => {
  const accrualCalls = [];
  const makeEntry = () => ({
    id: "p-dlg",
    payableNo: "APO-DLG-1",
    orderNo: null,
    supplierId: "sup-1",
    supplier: { id: "sup-1", name: "园区物业", supplierCode: "S01" },
    sourceType: "other",
    subjectId: null,
    invoiceType: "none",
    taxRate: new Prisma.Decimal("0"),
    amount: new Prisma.Decimal("600"),
    currency: "CNY",
    status: "draft",
    confirmationDate: new Date("2026-12-10T00:00:00.000Z"),
    purchaseOrderId: null,
    payableSource: null,
    outsourcePayableSource: null,
  });
  const tx = {
    $queryRaw: async () => [],
    supplierPayableEntry: {
      findFirst: async () => makeEntry(),
      update: async ({ data }) => ({ ...makeEntry(), ...data }),
    },
    supplierPayableReconciliation: { findMany: async () => [] },
  };
  const vouchers = vouchersStub({
    createAccrual: async (input) => {
      accrualCalls.push(input);
      return { id: "v-1", voucherNo: "记-1", status: "posted", replayed: false };
    },
  });
  const service = new SupplierPayableService(
    { $transaction: async (fn) => fn(tx) },
    auditStub(),
    cashFlowStub(),
    undefined,
    vouchers,
  );
  await service.confirm("p-dlg", USER, { subject_id: "subj-from-dialog" });
  assert.equal(accrualCalls[0].contra_subject_id, "subj-from-dialog");
  assert.equal(
    accrualCalls[0].business_subject_id,
    "subj-from-dialog",
    "确认弹窗选定的科目必须同步写入 R3-1 辅助维度 business_subject_id",
  );
});

/* ============================================================================
 * 4. updateDraft：币种校验、翻滚日期、非有限金额、以及专票切普票/未录的残留税率攻击
 * ========================================================================== */

test("[updateDraft] 拦截不支持的币种、日历翻滚日期（2026-02-31 / 平年 02-29）与非有限金额（NaN / Infinity / <=0）", async () => {
  const draft = {
    id: "p-draft",
    status: "draft",
    orderNo: "SO-1",
    amount: new Prisma.Decimal("100"),
    currency: "CNY",
    confirmationDate: new Date("2026-12-01T00:00:00.000Z"),
    remark: null,
    invoiceType: null,
    taxRate: new Prisma.Decimal("0"),
  };
  const prisma = {
    $transaction: async (fn) =>
      fn({
        $queryRaw: async () => [],
        supplierPayableEntry: {
          findFirst: async () => draft,
          update: async ({ data }) => ({ ...draft, ...data }),
        },
      }),
  };
  const currencies = {
    assertSupported: async (code) => {
      if (code !== "CNY" && code !== "USD") {
        throw new UnprocessableEntityException({ code: "UNSUPPORTED_CURRENCY", message: "不支持的币种" });
      }
    },
  };
  const service = new SupplierPayableService(prisma, auditStub(), cashFlowStub(), currencies);

  // 1) 非法币种在进事务前被 CurrencyService 拒绝
  await assert.rejects(
    () => service.updateDraft("p-draft", { currency: "FAKE" }, USER),
    (err) => err.getResponse().code === "UNSUPPORTED_CURRENCY",
  );

  // 2) 翻滚日期 2026-02-31、2025-02-29 拒绝；闰年 2024-02-29 放行
  for (const badDate of ["2026-02-31", "2025-02-29", "2026-13-01", "2026/12/01"]) {
    await assert.rejects(
      () => service.updateDraft("p-draft", { confirmation_date: badDate }, USER),
      (err) => err.getResponse().code === "INVALID_CONFIRMATION_DATE",
      `非法日期 ${badDate} 必须被拦截`,
    );
  }
  const leapOk = await service.updateDraft("p-draft", { confirmation_date: "2024-02-29" }, USER);
  assert.equal(leapOk.confirmationDate.toISOString().slice(0, 10), "2024-02-29");

  // 3) 非有限或非正数金额拒绝
  for (const badAmount of ["0", "-0.01", "NaN", "Infinity", "-Infinity", "abc", ""]) {
    await assert.rejects(
      () => service.updateDraft("p-draft", { amount: badAmount }, USER),
      (err) => err.getResponse().code === "INVALID_PAYABLE_AMOUNT",
      `非法金额 ${badAmount} 必须被拦截`,
    );
  }
});

test("[ADVERSARIAL DEFECT PROBE - updateDraft -> list/confirm] 专票(13%)切回未录或普票时不得残留历史专票税率污染台账或吞掉后续新专票税率(9%)", async () => {
  let row = {
    id: "p-switch",
    payableNo: "APO-SW-1",
    orderNo: null,
    supplierId: "sup-1",
    supplier: { id: "sup-1", name: "房东", supplierCode: "S1" },
    sourceType: "other",
    sourceNoSnapshot: "其他应付-租金",
    subjectId: null,
    subject: null,
    status: "draft",
    amount: new Prisma.Decimal("10900"),
    currency: "CNY",
    confirmationDate: new Date("2026-12-01T00:00:00.000Z"),
    purchaseOrderId: null,
    remark: null,
    invoiceType: "special",
    taxRate: new Prisma.Decimal("0.13"),
    allocations: [],
    payableSource: null,
    outsourcePayableSource: null,
  };
  const accrualCalls = [];
  const tx = {
    $queryRaw: async () => [],
    supplierPayableEntry: {
      findMany: async () => [row],
      findFirst: async () => row,
      update: async ({ data }) => {
        row = { ...row, ...data };
        return row;
      },
    },
    supplierPayableReconciliation: { findMany: async () => [] },
    voucher: { findMany: async () => [] },
  };
  const prisma = { ...tx, $transaction: async (fn) => fn(tx) };
  const vouchers = vouchersStub({
    createAccrual: async (input) => {
      accrualCalls.push(input);
      return { id: "v-1", voucherNo: "记-1", status: "posted", replayed: false };
    },
  });
  const service = new SupplierPayableService(prisma, auditStub(), cashFlowStub(), undefined, vouchers);

  // Step 1: 先把草稿清空成「未录」(null)，随后确认应付时填入新拿到的 9% 专票
  await service.updateDraft("p-switch", { invoice_type: null }, USER);
  await service.confirm("p-switch", USER, { invoice_type: "special", tax_rate: "9" });

  assert.equal(
    accrualCalls[0].tax_rate?.toString(),
    "0.09",
    "切回未录后重新按 9% 专票确认，必须按新填的 0.09 挂进项税，绝不能被旧残留 0.13 静默覆盖",
  );
});

test("[ADVERSARIAL DEFECT PROBE - updateDraft -> get/list] 专票(13%)改成普票/无票后，台账与详情不得继续泄漏旧专票税率 0.1300", async () => {
  let row = {
    id: "p-gen",
    payableNo: "APO-GEN-1",
    orderNo: null,
    supplierId: "sup-1",
    supplier: { id: "sup-1", name: "房东", supplierCode: "S1" },
    sourceType: "other",
    sourceNoSnapshot: "其他应付-租金",
    subjectId: null,
    subject: null,
    status: "draft",
    amount: new Prisma.Decimal("10900"),
    currency: "CNY",
    confirmationDate: new Date("2026-12-01T00:00:00.000Z"),
    purchaseOrderId: null,
    remark: null,
    invoiceType: "special",
    taxRate: new Prisma.Decimal("0.13"),
    allocations: [],
    payableSource: null,
    outsourcePayableSource: null,
  };
  const tx = {
    $queryRaw: async () => [],
    supplierPayableEntry: {
      findMany: async () => [row],
      findFirst: async () => row,
      update: async ({ data }) => {
        row = { ...row, ...data };
        return row;
      },
    },
    supplierPayableReconciliation: { findMany: async () => [] },
    voucher: { findMany: async () => [] },
  };
  const service = new SupplierPayableService({ ...tx, $transaction: async (fn) => fn(tx) }, auditStub(), cashFlowStub());
  await service.updateDraft("p-gen", { invoice_type: "general" }, USER);
  const detail = await service.get("p-gen");
  assert.equal(detail.invoice_type, "general");
  assert.equal(detail.tax_rate, null, "普票条目在详情/台账中不得残留旧专票税率 0.1300");
});

/* ============================================================================
 * 5. reopen / reverse / removeOther / batchRemoveOther：护栏、核销状态、超长备注截断、异常透传
 * ========================================================================== */

test("[reopen / reverse / removeOther / batchRemoveOther] 已冲销/草稿付款不误拦，非业务异常在 batchRemoveOther 原样外抛", async () => {
  const makeEntry = (id, extra = {}) => ({
    id,
    payableNo: `APO-${id}`,
    orderNo: "SO-1",
    supplierId: "sup-1",
    sourceType: "other",
    status: "confirmed",
    currency: "CNY",
    purchaseOrderId: null,
    confirmationDate: new Date("2026-12-01T00:00:00.000Z"),
    amount: new Prisma.Decimal("100"),
    remark: "原备注",
    // 含已冲销付款与草稿付款的核销：都不属于已过账有效核销，绝不误拦！
    allocations: [
      { status: "active", amount: new Prisma.Decimal("50"), payment: { status: "reversed" } },
      { status: "active", amount: new Prisma.Decimal("50"), payment: { status: "draft" } },
    ],
    ...extra,
  });

  const entries = new Map([
    ["ok-1", makeEntry("ok-1")],
    ["boom-db", makeEntry("boom-db")],
  ]);

  const tx = {
    $queryRaw: async () => [],
    supplierPayableEntry: {
      findFirst: async ({ where }) => entries.get(where.id) ?? null,
      update: async ({ where, data }) => {
        if (where.id === "boom-db") throw new Error("connection-terminated-unexpectedly");
        const next = { ...entries.get(where.id), ...data };
        entries.set(where.id, next);
        return next;
      },
    },
    supplierPayableReconciliation: { findMany: async () => [] },
  };
  const prisma = {
    supplierPayableEntry: {
      findMany: async ({ where }) =>
        where.id.in.filter((id) => entries.has(id)).map((id) => ({ id, payableNo: entries.get(id).payableNo })),
    },
    $transaction: async (fn) => fn(tx),
  };

  const service = new SupplierPayableService(prisma, auditStub(), cashFlowStub(), undefined, vouchersStub());

  // 1) 已冲销/草稿付款不误拦 reopen
  const reopened = await service.reopen("ok-1", "核销已冲销可回退", USER);
  assert.equal(reopened.status, "draft");

  // 2) batchRemoveOther 遇到底层数据库异常（非 HttpException）必须原样外抛，不能伪装成业务拒绝
  await assert.rejects(
    () => service.batchRemoveOther(["ok-1", "boom-db"], "清理误录", USER),
    /connection-terminated-unexpectedly/,
  );
});

test("[ADVERSARIAL DEFECT PROBE - reopen / reverse 备注超 1000 字截断] remark 列为 VARCHAR(1000)，reopen/reverse 追加原因后不得超过 1000 字", async () => {
  const longRemark = "原".repeat(920);
  const longReason = "因".repeat(200);
  let capturedReopenRemark = null;
  let capturedReverseRemark = null;

  const makeService = (onUpdate) => {
    const row = {
      id: "p-long",
      payableNo: "APO-LONG",
      orderNo: "SO-1",
      supplierId: "sup-1",
      sourceType: "other",
      status: "confirmed",
      currency: "CNY",
      purchaseOrderId: null,
      confirmationDate: new Date("2026-12-01T00:00:00.000Z"),
      amount: new Prisma.Decimal("100"),
      remark: longRemark,
      allocations: [],
    };
    const tx = {
      $queryRaw: async () => [],
      supplierPayableEntry: {
        findFirst: async () => row,
        update: async ({ data }) => {
          onUpdate(data.remark);
          return { ...row, ...data };
        },
      },
      supplierPayableReconciliation: { findMany: async () => [] },
    };
    return new SupplierPayableService(
      { $transaction: async (fn) => fn(tx) },
      auditStub(),
      cashFlowStub(),
      undefined,
      vouchersStub(),
    );
  };

  // 对照：removeOther 已经截断到 <= 1000
  let capturedRemoveRemark = null;
  await makeService((r) => {
    capturedRemoveRemark = r;
  }).removeOther("p-long", longReason, USER);
  assert.ok(capturedRemoveRemark.length <= 1000, "removeOther 已截断到 1000 字以内");

  // 攻击：reopen 与 reverse 写同一列 supplier_payable_entries.remark VARCHAR(1000)
  await makeService((r) => {
    capturedReopenRemark = r;
  }).reopen("p-long", longReason, USER);
  assert.ok(
    capturedReopenRemark.length <= 1000,
    `reopen 写入 remark 长度为 ${capturedReopenRemark.length}，超过 VARCHAR(1000) 会在 PostgreSQL 触发 P2000 500 错误`,
  );

  await makeService((r) => {
    capturedReverseRemark = r;
  }).reverse("p-long", longReason, USER);
  assert.ok(
    capturedReverseRemark.length <= 1000,
    `reverse 写入 remark 长度为 ${capturedReverseRemark.length}，超过 VARCHAR(1000) 会在 PostgreSQL 触发 P2000 500 错误`,
  );
});

/* ============================================================================
 * 6. createOther / importOther / orderSummary：自动建档去重、科目隔离、回滚零脏审计、币种与作废汇总
 * ========================================================================== */

test("[importOther] 供应商名称大小写/空白变体去重计数、同名停用/重名科目行级隔离、写库失败整批回滚且零供应商建档脏审计", async () => {
  const today = new Date().toISOString().slice(0, 10).replaceAll("-", "");

  // Part A: 写库在第 2 条应付抛错 -> 事务回滚，且绝不能发出 supplier.create_from_payable_import 审计！
  {
    const audit = auditStub();
    let entryCount = 0;
    const supplierTable = {
      findMany: async (args) => (args?.where?.supplierCode?.startsWith ? [] : []),
      create: async ({ data }) => ({ id: "sup-new-1", supplierCode: data.supplierCode, name: data.name }),
    };
    const entryTable = {
      create: async ({ data }) => {
        entryCount += 1;
        if (entryCount === 2) throw new Error("disk-full-on-second-row");
        return { id: `e-${entryCount}`, payableNo: data.payableNo, amount: data.amount };
      },
    };
    const prisma = {
      supplier: supplierTable,
      supplierPayableEntry: entryTable,
      accountingSubject: { findMany: async () => [] },
      $transaction: async (fn) => fn({ supplier: supplierTable, supplierPayableEntry: entryTable }),
    };
    const service = new SupplierPayableService(prisma, audit, cashFlowStub());
    const file = {
      buffer: workbookBuffer([
        IMPORT_HEADER,
        ["", "新供应商甲", "100", "CNY", "运费1", "", "2026-12-01", ""],
        ["", "新供应商乙", "200", "CNY", "运费2", "", "2026-12-01", ""],
      ]),
    };

    await assert.rejects(() => service.importOther(file, USER), /disk-full-on-second-row/);
    assert.deepEqual(
      audit.events,
      [],
      "写库异常回滚时不得误发任何 supplier.create_from_payable_import 或 import_other 审计",
    );
  }

  // Part B: 同文件多行大小写/空白名称变体去重 + 编码递增 + 停用/重名科目行级隔离
  {
    const audit = auditStub();
    const createdSuppliers = [];
    const createdEntries = [];
    const activeSubjects = [
      { id: "subj-amb-1", name: "同名的其他" },
      { id: "subj-amb-2", name: "同名的其他" },
      { id: "subj-ok", name: "水电费" },
    ];
    const supplierTable = {
      findMany: async (args) =>
        args?.where?.supplierCode?.startsWith ? [{ supplierCode: `SUP-${today}-0009` }] : [],
      create: async ({ data }) => {
        createdSuppliers.push(data);
        return { id: `sup-${createdSuppliers.length}`, supplierCode: data.supplierCode, name: data.name };
      },
    };
    const entryTable = {
      create: async ({ data }) => {
        createdEntries.push(data);
        return { id: `e-${createdEntries.length}`, payableNo: data.payableNo, amount: data.amount };
      },
    };
    const prisma = {
      supplier: supplierTable,
      supplierPayableEntry: entryTable,
      accountingSubject: {
        findMany: async ({ where }) => activeSubjects.filter((s) => s.name === where.name),
      },
      $transaction: async (fn) => fn({ supplier: supplierTable, supplierPayableEntry: entryTable }),
    };
    const service = new SupplierPayableService(prisma, audit, cashFlowStub());
    const file = {
      buffer: workbookBuffer([
        IMPORT_HEADER,
        ["", "Acme Logistics", "100", "CNY", "首笔运费", "水电费", "2026-12-01", ""],
        ["", " acme   logistics ", "200", "CNY", "次笔运费", "", "2026-12-01", ""],
        ["", "Second Vendor", "300", "CNY", "杂费", "", "2026-12-01", ""],
        ["", "Bad Subject Vendor", "400", "CNY", "停用科目行", "已停用科目", "2026-12-01", ""],
        ["", "Amb Subject Vendor", "500", "CNY", "重名科目行", "同名的其他", "2026-12-01", ""],
      ]),
    };

    const res = await service.importOther(file, USER);
    assert.equal(res.status, "partial");
    assert.equal(res.imported, 3);
    assert.equal(res.errorCount, 2);
    assert.equal(createdSuppliers.length, 2, "大小写/空白变体同名供应商只建档 1 次，坏科目行不触发建档");
    assert.deepEqual(
      createdSuppliers.map((s) => s.supplierCode),
      [`SUP-${today}-0010`, `SUP-${today}-0011`],
      "跨 9->10 进位递增正确",
    );
    assert.deepEqual(res.createdSuppliers, [
      { name: "Acme Logistics", supplierCode: `SUP-${today}-0010`, rows: 2 },
      { name: "Second Vendor", supplierCode: `SUP-${today}-0011`, rows: 1 },
    ]);
  }
});

test("[ADVERSARIAL DEFECT PROBE - importOther 仅填未知供应商编码的多行去重] 同文件多行填相同未知外部供应商编码且未填名称时不得重复建档或撞 P2002", async () => {
  const audit = auditStub();
  const createdSuppliers = [];
  const uniqueNames = new Set();
  const supplierTable = {
    findMany: async () => [],
    create: async ({ data }) => {
      // 模拟 PostgreSQL suppliers_name_key UNIQUE INDEX ("name")
      if (uniqueNames.has(data.name)) {
        throw Object.assign(new Error(`Unique constraint failed on the fields: (\`name\`)`), { code: "P2002" });
      }
      uniqueNames.add(data.name);
      createdSuppliers.push(data);
      return { id: `sup-${createdSuppliers.length}`, supplierCode: data.supplierCode, name: data.name };
    },
  };
  const entryTable = {
    create: async ({ data }) => ({ id: "e-1", payableNo: data.payableNo, amount: data.amount }),
  };
  const prisma = {
    supplier: supplierTable,
    supplierPayableEntry: entryTable,
    accountingSubject: { findMany: async () => [] },
    $transaction: async (fn) => fn({ supplier: supplierTable, supplierPayableEntry: entryTable }),
  };
  const service = new SupplierPayableService(prisma, audit, cashFlowStub());

  // 模板明确支持「只填供应商编码、不填供应商名称」；同文件两行均填未知编码 EXT-88（含大小写/空白变体）
  const file = {
    buffer: workbookBuffer([
      IMPORT_HEADER,
      ["EXT-88", "", "100", "CNY", "第 1 笔快递费", "", "2026-12-01", ""],
      [" ext-88 ", "", "200", "CNY", "第 2 笔快递费", "", "2026-12-02", ""],
    ]),
  };

  const res = await service.importOther(file, USER);
  assert.equal(res.imported, 2);
  assert.equal(
    createdSuppliers.length,
    1,
    "同一未知供应商编码（忽略大小写与空白）在同批次内只能建档 1 次，不能重复建档或覆盖计数",
  );
  assert.equal(res.createdSuppliers.length, 1);
  assert.equal(res.createdSuppliers[0].rows, 2);
});

test("[ADVERSARIAL DEFECT PROBE - createOther] 注入了 CurrencyService 时，非法币种必须在建草稿时当场 422 拦截", async () => {
  const currencies = {
    assertSupported: async (code) => {
      if (code !== "CNY") {
        throw new UnprocessableEntityException({ code: "UNSUPPORTED_CURRENCY", message: "不支持的币种" });
      }
    },
  };
  const createPrisma = {
    supplier: { findFirst: async () => ({ id: "sup-1", name: "房东" }) },
    supplierPayableEntry: { create: async ({ data }) => ({ id: "ap-1", ...data }) },
  };
  const createService = new SupplierPayableService(createPrisma, auditStub(), cashFlowStub(), currencies);
  await assert.rejects(
    () =>
      createService.createOther(
        { supplier_id: "sup-1", amount: "100", currency: "FAKE_CCY", description: "测试非法币种" },
        USER,
      ),
    (err) => err.getResponse?.().code === "UNSUPPORTED_CURRENCY",
    "createOther 未调用 currencies.assertSupported，导致非法币种落库成无法确认的坏草稿",
  );
});

test("[ADVERSARIAL DEFECT PROBE - orderSummary] 入库冲销连带作废的 status='voided' 应付条目必须从订单应付总额中排除", async () => {
  const summaryPrisma = {
    supplierPayableEntry: {
      findMany: async () => [
        { status: "confirmed", amount: new Prisma.Decimal("100"), allocations: [] },
        { status: "reversed", amount: new Prisma.Decimal("200"), allocations: [] },
        { status: "voided", amount: new Prisma.Decimal("300"), allocations: [] },
      ],
    },
  };
  const summaryService = new SupplierPayableService(summaryPrisma, auditStub(), cashFlowStub());
  const summary = await summaryService.orderSummary("SO-999");
  assert.equal(
    summary.payable_amount,
    "100",
    "status='voided'（原料入库冲销连带作废）的应付条目必须与 reversed 一样从 payable_amount 中剔除",
  );
});
