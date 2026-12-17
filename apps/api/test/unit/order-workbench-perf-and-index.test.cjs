// 订单工作台性能治理与 AuditEvent(order_no, created_at) 索引迁移回归测试（2026-12-15）。
//
// 锁死四条线上慢查询根治防线：
//   1. AuditEvent 具备 (order_no, created_at) 复合索引迁移与 schema 声明，消除 timeline 全表扫描；
//   2. OrderWorkbenchService 根查询 salesOrder 显式 select 精简列，queryBundle 剔除未使用的
//      purchaseReceipt.extensionData 与 bomItem.unit 冗余 JOIN；
//   3. 高基数纯汇总表（operationDailyReport / inventoryFact / supplierPaymentAllocation）在真实
//      PrismaClient（提供 groupBy）下走 SQL GROUP BY + SUM，在仅提供 findMany 的轻量单测替身下平滑回退且结果完全一致；
//   4. queryBundle 单次请求最大在途并发查询数 <= 8（低于生产 15 连接池上限），杜绝单请求打爆连接池。
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { Prisma } = require("@prisma/client");

const API_ROOT = path.join(__dirname, "..", "..");
const MIGRATIONS = path.join(API_ROOT, "prisma", "migrations");
const MIGRATION_NAME = "20261215010000_audit_events_order_no_index";

const {
  OrderWorkbenchService,
  SUMMARY_QUERY_COUNT,
  WORKBENCH_QUERY_CONCURRENCY,
} = require("../../dist/modules/order-workbench/order-workbench.service.js");

const MODELS = [
  "bom", "bomItem", "purchaseOrder", "purchaseOrderItem", "purchaseReceipt", "incomingInspection",
  "productionOrder", "operationDailyReport", "rawMaterialMovement", "rawMaterialInbound", "inventoryFact",
  "finishedGoodsQcRecord", "finishedGoodsInbound", "finishedGoodsOutbound", "finishedGoodsInboundNotice",
  "receivableSource", "customerPayment", "receivableAllocation", "payableSource", "supplierPayableEntry",
  "supplierPayment", "supplierPaymentAllocation",
];

test("AuditEvent 订单号复合索引迁移：只建索引、不改数据、与 schema.prisma 默认命名一致", () => {
  const migrationFile = path.join(MIGRATIONS, MIGRATION_NAME, "migration.sql");
  assert.equal(fs.existsSync(migrationFile), true, "必须存在 audit_events 订单号复合索引迁移文件");
  const sql = fs.readFileSync(migrationFile, "utf8");
  const statements = sql.replace(/^--.*$/gm, "");

  assert.match(
    statements,
    /CREATE INDEX "audit_events_order_no_created_at_idx" ON "audit_events"\("order_no", "created_at"\);/,
  );
  assert.equal(/UPDATE\s+|DELETE\s+|INSERT\s+|ALTER TABLE|DROP\s+|NOT NULL/i.test(statements), false);
  assert.equal((statements.match(/CREATE INDEX/g) ?? []).length, 1);

  const schema = fs.readFileSync(path.join(API_ROOT, "prisma", "schema.prisma"), "utf8");
  const auditModel = (schema.match(/model AuditEvent \{[\s\S]*?\r?\n\}/) ?? [""])[0];
  assert.match(auditModel, /@@index\(\[orderNo,\s*createdAt\]\)/);

  const folders = fs.readdirSync(MIGRATIONS).filter((entry) => fs.statSync(path.join(MIGRATIONS, entry)).isDirectory()).sort();
  assert.ok(folders.indexOf(MIGRATION_NAME) > folders.indexOf("20261126090000_agent_session_title"));
});

test("订单工作台剔除冗余列与死 JOIN：不拉 salesOrder 全表宽列、不拉 purchaseReceipt.extensionData、不 JOIN bomItem.unit", async () => {
  const recordedArgs = {};
  const prisma = {
    salesOrder: {
      findMany: async (args) => {
        recordedArgs.salesOrder = args;
        return [{ orderNo: "SO-1", customerSnapshot: { name: "甲" }, status: "confirmed", quantity: new Prisma.Decimal("10"), currency: "CNY", updatedAt: new Date("2026-12-15T00:00:00Z") }];
      },
      count: async () => 1,
    },
  };
  for (const model of MODELS) {
    prisma[model] = {
      findMany: async (args) => {
        recordedArgs[model] = args;
        return [];
      },
    };
  }

  const service = new OrderWorkbenchService(prisma);
  await service.list({ page_size: 20 });

  assert.ok(recordedArgs.salesOrder?.select, "salesOrder.findMany 必须显式指定精简 select");
  assert.equal(Boolean(recordedArgs.salesOrder.select.extensionData), false, "不得拉取 salesOrder.extensionData");
  assert.equal(Boolean(recordedArgs.purchaseReceipt?.select?.extensionData), false, "不得拉取未使用的 purchaseReceipt.extensionData");
  assert.equal(Boolean(recordedArgs.bomItem?.select?.unit), false, "不得对 bomItem 做无用的 unit 关联查询");
});

test("高基数明细表优先走 SQL groupBy 聚合，且与 findMany 回退口径分毫不差；并发度受控不撑爆连接池", async () => {
  assert.equal(typeof WORKBENCH_QUERY_CONCURRENCY, "number");
  assert.ok(WORKBENCH_QUERY_CONCURRENCY >= 4 && WORKBENCH_QUERY_CONCURRENCY <= 10, "单请求并发查询上限必须严控在连接池安全水位内");

  let active = 0;
  let peakActive = 0;
  const groupByCalled = [];
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  const baseOrder = {
    orderNo: "SO-1",
    customerSnapshot: { name: "客户A" },
    status: "confirmed",
    quantity: new Prisma.Decimal("100"),
    currency: "CNY",
    updatedAt: new Date("2026-12-15T00:00:00Z"),
  };

  function makePrisma(withGroupBy) {
    const prisma = {
      salesOrder: {
        findMany: async () => [baseOrder],
        count: async () => 1,
      },
    };
    for (const model of MODELS) {
      prisma[model] = {
        findMany: async () => {
          active += 1;
          peakActive = Math.max(peakActive, active);
          await tick();
          active -= 1;
          if (model === "operationDailyReport") {
            return [
              { orderNo: "SO-1", completedQuantity: new Prisma.Decimal("35.5") },
              { orderNo: "SO-1", completedQuantity: new Prisma.Decimal("14.5") },
            ];
          }
          if (model === "inventoryFact") {
            return [
              { orderNo: "SO-1", inventoryCategory: "raw_material", quantityDelta: new Prisma.Decimal("20") },
              { orderNo: "SO-1", inventoryCategory: "raw_material", quantityDelta: new Prisma.Decimal("-5") },
              { orderNo: "SO-1", inventoryCategory: "finished_goods", quantityDelta: new Prisma.Decimal("50") },
              { orderNo: "SO-1", inventoryCategory: "defective_goods", quantityDelta: new Prisma.Decimal("2") },
            ];
          }
          if (model === "supplierPaymentAllocation") {
            return [
              { orderNo: "SO-1", amount: new Prisma.Decimal("120.25") },
              { orderNo: "SO-1", amount: new Prisma.Decimal("79.75") },
            ];
          }
          if (model === "supplierPayableEntry") {
            return [{ orderNo: "SO-1", payableNo: "AP-1", status: "confirmed", amount: new Prisma.Decimal("300"), currency: "CNY" }];
          }
          return [];
        },
      };
    }

    if (withGroupBy) {
      prisma.operationDailyReport.groupBy = async (args) => {
        groupByCalled.push({ model: "operationDailyReport", by: args.by });
        active += 1;
        peakActive = Math.max(peakActive, active);
        await tick();
        active -= 1;
        return [{ orderNo: "SO-1", _sum: { completedQuantity: new Prisma.Decimal("50") } }];
      };
      prisma.inventoryFact.groupBy = async (args) => {
        groupByCalled.push({ model: "inventoryFact", by: args.by });
        active += 1;
        peakActive = Math.max(peakActive, active);
        await tick();
        active -= 1;
        return [
          { orderNo: "SO-1", inventoryCategory: "raw_material", _sum: { quantityDelta: new Prisma.Decimal("15") } },
          { orderNo: "SO-1", inventoryCategory: "finished_goods", _sum: { quantityDelta: new Prisma.Decimal("50") } },
          { orderNo: "SO-1", inventoryCategory: "defective_goods", _sum: { quantityDelta: new Prisma.Decimal("2") } },
        ];
      };
      prisma.supplierPaymentAllocation.groupBy = async (args) => {
        groupByCalled.push({ model: "supplierPaymentAllocation", by: args.by });
        active += 1;
        peakActive = Math.max(peakActive, active);
        await tick();
        active -= 1;
        return [{ orderNo: "SO-1", _sum: { amount: new Prisma.Decimal("200") } }];
      };
    }
    return prisma;
  }

  const fallbackRes = await new OrderWorkbenchService(makePrisma(false)).list({ page_size: 10 });
  peakActive = 0;
  const groupedRes = await new OrderWorkbenchService(makePrisma(true)).list({ page_size: 10 });

  assert.equal(groupByCalled.length, 3, "三张高基数事实表均应走 SQL groupBy");
  assert.ok(peakActive <= WORKBENCH_QUERY_CONCURRENCY, `并发峰值 ${peakActive} 不得超过 ${WORKBENCH_QUERY_CONCURRENCY}`);
  assert.equal(SUMMARY_QUERY_COUNT, 22);
  assert.deepEqual(groupedRes, fallbackRes, "SQL groupBy 路径与明细汇总路径产出必须逐字段完全一致");
});
