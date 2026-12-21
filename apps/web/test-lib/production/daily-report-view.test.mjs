// 工序员工日报查看契约测试（apps/web/lib/production/daily-report-view.ts）。
// 运行：npm run test:unit --workspace=@dilee/web （Node >= 22.18 直接以 type stripping 加载 .ts）。
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  computeEmployeeDateTotals,
  employeeDateTotalKey,
  hoursText,
  hoursToMinutes,
  minutesToHours,
  resolveBatchReportDate,
  resolveEntryDate,
  selectVisibleReports,
  viewDateLabel,
} from "../../lib/production/daily-report-view.ts";

const row = (overrides = {}) => ({
  employeeId: "emp-1",
  reportDate: "2026-02-03",
  calculatedAmount: "100",
  productionOrderOperation: { id: "op-1" },
  ...overrides,
});

test("selectVisibleReports: 未选查看日期时展示当前工序所有日期、所有员工的每日条目", () => {
  const reports = [
    row({ reportDate: "2026-02-03", employeeId: "emp-1" }),
    row({ reportDate: "2026-02-04", employeeId: "emp-2" }),
    row({ reportDate: "2026-02-05", employeeId: "emp-1" }),
    row({ reportDate: "2026-02-03", productionOrderOperation: { id: "op-2" } }),
  ];
  const visible = selectVisibleReports(reports, "op-1", "");
  assert.equal(visible.length, 3, "其它工序的条目不应出现，本工序所有日期都应出现");
  assert.deepEqual([...new Set(visible.map((item) => item.reportDate.slice(0, 10)))].sort(), ["2026-02-03", "2026-02-04", "2026-02-05"]);
  assert.deepEqual([...new Set(visible.map((item) => item.employeeId))].sort(), ["emp-1", "emp-2"]);
});

test("selectVisibleReports: 选择日期后才按日期过滤（回归保护）", () => {
  const reports = [
    row({ reportDate: "2026-02-03T08:00:00.000Z" }),
    row({ reportDate: "2026-02-04T08:00:00.000Z" }),
    row({ reportDate: "2026-02-03T08:00:00.000Z", productionOrderOperation: { id: "op-2" } }),
  ];
  const visible = selectVisibleReports(reports, "op-1", "2026-02-03");
  assert.equal(visible.length, 1);
  assert.equal(visible[0].reportDate.slice(0, 10), "2026-02-03");
  assert.equal(visible[0].productionOrderOperation.id, "op-1");
  // 未打开工序对话框（operationId 为空）时没有任何可见条目，与历史行为一致。
  assert.equal(selectVisibleReports(reports, null, "").length, 0);
  assert.equal(selectVisibleReports(reports, null, "2026-02-03").length, 0);
});

test("computeEmployeeDateTotals: 按 员工+日期 聚合，跨工序合计", () => {
  const reports = [
    row({ employeeId: "emp-1", reportDate: "2026-02-03", calculatedAmount: "100" }),
    row({ employeeId: "emp-1", reportDate: "2026-02-03", calculatedAmount: "40.5", productionOrderOperation: { id: "op-2" } }),
    row({ employeeId: "emp-1", reportDate: "2026-02-04", calculatedAmount: "7" }),
    row({ employeeId: "emp-2", reportDate: "2026-02-03", calculatedAmount: "9" }),
  ];
  const totals = computeEmployeeDateTotals(reports);
  assert.equal(totals.size, 3);
  assert.equal(totals.get(employeeDateTotalKey("emp-1", "2026-02-03")), 140.5);
  assert.equal(totals.get(employeeDateTotalKey("emp-1", "2026-02-04")), 7);
  assert.equal(totals.get(employeeDateTotalKey("emp-2", "2026-02-03")), 9);
});

test("选中日期时行内“当日该员工总薪资”与历史口径一致（回归保护）", () => {
  // 历史行为：选中 2026-02-03 时，总计 = 该员工当日所有工序（不限于当前工序）的合计。
  // 新实现按行的自身日期取键；过滤态下可见行日期都等于查看日期，两者必须相等。
  const reports = [
    row({ employeeId: "emp-1", reportDate: "2026-02-03", calculatedAmount: "100" }),
    row({ employeeId: "emp-1", reportDate: "2026-02-03", calculatedAmount: "40.5", productionOrderOperation: { id: "op-2" } }),
    row({ employeeId: "emp-1", reportDate: "2026-02-04", calculatedAmount: "7" }),
  ];
  const totals = computeEmployeeDateTotals(reports);
  const legacySelectedDateTotal = reports
    .filter((item) => item.reportDate.slice(0, 10) === "2026-02-03" && item.employeeId === "emp-1")
    .reduce((sum, item) => sum + Number(item.calculatedAmount), 0);
  assert.equal(totals.get(employeeDateTotalKey("emp-1", "2026-02-03")), legacySelectedDateTotal);
  // 未选日期（全日期视图）：每行取该行自身日期的合计。
  assert.equal(totals.get(employeeDateTotalKey("emp-1", "2026-02-04")), 7);
});

test("resolveEntryDate: 新草稿默认当天，选择查看日期后用查看日期", () => {
  assert.equal(resolveEntryDate("", "2026-02-03"), "2026-02-03");
  assert.equal(resolveEntryDate("2026-02-05", "2026-02-03"), "2026-02-05");
});

test("resolveBatchReportDate: 查看日期优先，其次草稿行日期，最后当天", () => {
  assert.equal(resolveBatchReportDate("2026-02-05", ["2026-02-03"], "2026-02-03"), "2026-02-05");
  assert.equal(resolveBatchReportDate("", ["2026-02-03", "2026-02-04"], "2026-02-01"), "2026-02-03");
  assert.equal(resolveBatchReportDate("", [], "2026-02-01"), "2026-02-01");
  assert.equal(resolveBatchReportDate("", [""], "2026-02-01"), "2026-02-01");
});

test("viewDateLabel: 未选日期展示“全部日期”", () => {
  assert.equal(viewDateLabel(""), "全部日期");
  assert.equal(viewDateLabel("2026-02-03"), "2026-02-03");
});

// 计时单位口径：接口/数据库按分钟存储，界面统一按小时录入与展示（全站统一为小时）。
test("minutesToHours/hoursText: 分钟换算成小时展示，整数不带小数、小数去掉尾随零", () => {
  assert.equal(minutesToHours(90), 1.5);
  assert.equal(minutesToHours("120"), 2);
  assert.equal(minutesToHours(0), 0);
  assert.equal(minutesToHours(null), 0);
  assert.equal(minutesToHours(undefined), 0);
  assert.equal(minutesToHours("not-a-number"), 0);
  assert.equal(hoursText(90), "1.5");
  assert.equal(hoursText(120), "2");
  assert.equal(hoursText(75), "1.25");
  assert.equal(hoursText(0), "0");
  assert.equal(hoursText(null), "");
  assert.equal(hoursText(undefined), "");
  assert.equal(hoursText(""), "");
});

test("hoursToMinutes: 小时换算成分钟，保留 4 位小数（与 Decimal(18,4) 一致）", () => {
  assert.equal(hoursToMinutes(1.5), 90);
  assert.equal(hoursToMinutes("2"), 120);
  assert.equal(hoursToMinutes(0.0001), 0.006);
  assert.equal(hoursToMinutes(""), 0);
  assert.equal(hoursToMinutes(null), 0);
});

test("分钟与小时往返不丢精度：录入 1.5 小时 -> 落库 90 分钟 -> 界面仍旧 1.5 小时", () => {
  for (const hours of ["0.5", "1", "1.25", "1.5", "7.75", "12"]) {
    const minutes = hoursToMinutes(hours);
    assert.equal(hoursText(minutes), String(Number(hours)), `${hours} 小时往返后应保持不变`);
  }
});

test("hoursText: 极小非零时长不会被显示成 0（与后端 toHoursText/导出 hours() 同口径）", () => {
  assert.equal(hoursText(0.0001), "0.00000167");
  assert.equal(hoursText(0), "0");
  // 常规值仍走 4 位小数口径，保持界面简洁。
  assert.equal(hoursText(100), "1.6667");
  assert.equal(hoursText(6), "0.1");
});

// 半值处 JS 的 Number.toFixed 与 decimal.js 的 ROUND_HALF_UP 会分歧（33.333 分钟：JS "0.5555" / decimal.js "0.5556"），
// 而后端要拿这个文案判断“客户端回传的是否还是当前值”。这里锁定与后端逐字符一致的期望值。
test("hoursText: 半值进位必须与后端 decimal.js 完全一致（避免后端误判时长被改动）", () => {
  const expectations = [
    [0.009, "0.0002"],
    [1.005, "0.0168"],
    [2.505, "0.0418"],
    [7.005, "0.1168"],
    [30.003, "0.5001"],
    [33.333, "0.5556"],
    [100.005, "1.6668"],
    [120.015, "2.0003"],
    [480.015, "8.0003"],
  ];
  for (const [minutes, expected] of expectations) {
    assert.equal(hoursText(minutes), expected, `${minutes} 分钟应显示为 ${expected}`);
  }
});


test("selectVisibleReports: 颜色筛选只保留匹配颜色的条目，留空/all 不过滤", () => {
  const reports = [
    row({ reportDate: "2026-02-03", color: "红色" }),
    row({ reportDate: "2026-02-03", color: "蓝色" }),
    row({ reportDate: "2026-02-04", color: null }),
  ];
  assert.equal(selectVisibleReports(reports, "op-1", "", "").length, 3);
  assert.equal(selectVisibleReports(reports, "op-1", "", "all").length, 3);
  assert.deepEqual(selectVisibleReports(reports, "op-1", "", "红色").map((item) => item.color), ["红色"]);
  assert.equal(selectVisibleReports(reports, "op-1", "2026-02-03", "蓝色").length, 1);
  assert.equal(selectVisibleReports(reports, "op-1", "", "绿色").length, 0);
});
