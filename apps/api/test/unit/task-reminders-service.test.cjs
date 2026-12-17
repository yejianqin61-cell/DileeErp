// 工作台任务提醒：成品出库通知（销售通知仓库出库）。
//
// 用户需求（T-0040）：「在工作台增加成品通知仓库出库提醒」。
// 这条提醒不新建任务表，和其余待办一样是业务单据的状态投影：销售建了出库通知后，
// 通知进入 pending，仓库在工作台就能看到「成品出库通知待仓库出库」并点进成品仓储页建单。
//
// 这里直接测服务层的投影口径（不需要数据库）：
//   - 只投影 pending 通知（建单/过账后提醒自然消失，不跨阶段重复）；
//   - 来源类型与任务类型成对（标记完成时服务端会校验）；
//   - 链接带 order_no，仓库点开后直接看到这一单；
//   - 已标记完成的通知被过滤掉，但同批次其它通知仍在。
//
// 测试直接 require TS 源码而不是 dist：本文件是纯逻辑用例，不依赖构建产物，
// 避免增量构建留下的旧 dist 缺少新来源时出现「代码对、测试跑旧逻辑」。
const assert = require("node:assert/strict");
const test = require("node:test");
require("tsx/cjs");
const { TaskRemindersService } = require("../../src/modules/task-reminders/task-reminders.service.ts");

// 北京时间 2026-09-17 12:00
const NOW = new Date("2026-09-17T04:00:00.000Z");

function notice(overrides = {}) {
  return {
    id: "notice-1",
    noticeNo: "FGON-1",
    orderNo: "SO-1",
    notifiedAt: new Date("2026-09-16T00:00:00.000Z"),
    noticeQuantity: { toString: () => "12" },
    productNameSnapshot: "连衣裙",
    unitNameSnapshot: "件",
    createdAt: new Date("2026-09-16T00:00:00.000Z"),
    productionOrder: { productionOrderNo: "MO-1" },
    unit: { name: "件" },
    ...overrides,
  };
}

function serviceWith({ notices = [], completed = [] } = {}) {
  const empty = async () => [];
  const prisma = {
    purchasePlanItem: { findMany: empty },
    purchaseOrder: { findMany: empty },
    incomingInspection: { findMany: empty },
    rawMaterialInboundNotice: { findMany: empty },
    finishedGoodsOutboundNotice: { findMany: async () => notices },
    rawMaterialMovement: { findMany: empty },
    finishedGoodsInspectionSubmission: { findMany: empty },
    alertHandling: { findMany: async () => completed },
  };
  const audit = { create: () => ({}), update: () => ({}), record: async () => undefined };
  return new TaskRemindersService(prisma, audit);
}

test("成品出库通知 pending 时投影成仓库待办：标题、来源、任务类型与深链都正确", async () => {
  const result = await serviceWith({ notices: [notice()] }).list(NOW);
  const task = result.data.find((row) => row.source_type === "finished_goods_outbound_notice");

  assert.ok(task, "pending 的成品出库通知必须出现在工作台待办里");
  assert.equal(task.task_type, "finished_goods_outbound");
  assert.equal(task.module, "warehouse");
  assert.equal(task.title, "成品出库通知待仓库出库");
  assert.equal(task.document_no, "FGON-1");
  assert.equal(task.order_no, "SO-1");
  assert.equal(task.detail, "SO-1 · MO-1 · 连衣裙 × 12件");
  // 通知后 1 天内建单：9/16 通知 → 9/17 到期（今天），按紧急排序。
  assert.equal(task.due_status, "due_soon");
  assert.equal(task.priority, "urgent");
  assert.equal(task.href, "/warehouse/finished-goods-storage?order_no=SO-1");
  assert.equal(result.meta.by_module.warehouse.total, 1);
  assert.equal(result.meta.by_module.procurement.total, 0);
});

test("已标记完成的成品出库通知不再出现，但同批次其它通知仍然提醒", async () => {
  const result = await serviceWith({
    notices: [notice(), notice({ id: "notice-2", noticeNo: "FGON-2", orderNo: "SO-2" })],
    completed: [{ sourceId: "notice-1", alertType: "finished_goods_outbound" }],
  }).list(NOW);

  const ids = result.data
    .filter((row) => row.source_type === "finished_goods_outbound_notice")
    .map((row) => row.source_id);
  assert.deepEqual(ids, ["notice-2"]);
});

test("summary 单飞与 10s 短缓存：并发请求共享单次扫表、TTL 内直接命中、标记完成与在途竞态不会污染缓存、查询异常不缓存失败", async () => {
  let scanCalls = 0;
  let releaseFirstScan;
  let blockNextScan = false;
  let failNextScan = false;
  let currentNotices = [notice()];
  const completedRows = [];

  const empty = async () => [];
  const prisma = {
    purchasePlanItem: { findMany: empty },
    purchaseOrder: { findMany: empty },
    incomingInspection: { findMany: empty },
    rawMaterialInboundNotice: { findMany: empty },
    finishedGoodsOutboundNotice: {
      findMany: async () => {
        scanCalls += 1;
        if (blockNextScan) {
          blockNextScan = false;
          await new Promise((resolve) => { releaseFirstScan = resolve; });
        }
        if (failNextScan) {
          failNextScan = false;
          throw new Error("DB transient failure");
        }
        return currentNotices;
      },
    },
    rawMaterialMovement: { findMany: empty },
    finishedGoodsInspectionSubmission: { findMany: empty },
    alertHandling: {
      findMany: async () => [...completedRows],
      upsert: async ({ create }) => {
        completedRows.push({ sourceId: create.sourceId, alertType: create.alertType });
        return { id: "handling-1" };
      },
    },
  };
  const audit = { create: () => ({}), update: () => ({}), record: async () => undefined };
  const service = new TaskRemindersService(prisma, audit);

  // 1) 10 个并发 summary 请求：只触发 1 次底层扫表（单飞合并）
  blockNextScan = true;
  const inflight = Array.from({ length: 10 }, () => service.summary(NOW));
  await new Promise((resolve) => setImmediate(resolve));
  releaseFirstScan();
  const results = await Promise.all(inflight);
  assert.equal(scanCalls, 1, "并发 summary 必须合并为 1 次数据库扫描");
  for (const res of results) assert.equal(res.data.total, 1);

  // 2) 5 秒后（< 10s TTL）再次调用：命中短缓存，不打数据库；且修改返回值不会污染缓存
  results[0].data.total = 999;
  const cachedHit = await service.summary(new Date(NOW.getTime() + 5_000));
  assert.equal(scanCalls, 1, "10s TTL 内应直接命中内存缓存");
  assert.equal(cachedHit.data.total, 1, "缓存返回值必须防外部篡改");

  // 3) 11 秒后（>= 10s TTL）：缓存自然过期重算
  currentNotices = [notice(), notice({ id: "notice-2", noticeNo: "FGON-2", orderNo: "SO-2" })];
  const afterExpiry = await service.summary(new Date(NOW.getTime() + 11_000));
  assert.equal(scanCalls, 2, "超过 10s TTL 后应重新扫表");
  assert.equal(afterExpiry.data.total, 2);

  // 4) complete() 主动失效 + 防旧代在途写回（Generation Fence）
  const tRace = new Date(NOW.getTime() + 25_000);
  blockNextScan = true;
  const stalePromise = service.summary(tRace);
  await new Promise((resolve) => setImmediate(resolve));
  await service.complete(
    { source_type: "finished_goods_outbound_notice", source_id: "notice-1", task_type: "finished_goods_outbound" },
    { id: "user-1" },
  );
  releaseFirstScan();
  await stalePromise;
  // complete 发生在旧查询在途期间，旧查询结项不得把已过期的 2 条写进缓存
  const freshAfterComplete = await service.summary(new Date(tRace.getTime() + 500));
  assert.equal(freshAfterComplete.data.total, 1, "标记完成后必须重新拿到剔除已完成项的最新计数");

  // 5) 异常不缓存：数据库偶发报错后下一次请求立即重试恢复
  const tFail = new Date(NOW.getTime() + 40_000);
  failNextScan = true;
  await assert.rejects(() => service.summary(tFail), /DB transient failure/);
  const recovered = await service.summary(new Date(tFail.getTime() + 100));
  assert.equal(recovered.data.total, 1);
});
