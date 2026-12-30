const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  normalizePagePath,
  diceCoefficient,
  formatTicketBrief,
} = require("../../dist/modules/agent-tickets/ticket-intake-utils.js");
const {
  parseTicketAsk,
  parseTicketDraft,
  assembleOriginalText,
} = require("../../dist/modules/business-query-agent/tools/ticket-intake.js");

test("normalizePagePath 校验合法路径并置空非法路径", () => {
  assert.equal(normalizePagePath("/sales/orders"), "/sales/orders");
  assert.equal(normalizePagePath("/finance/receivables?tab=1"), "/finance/receivables?tab=1");
  assert.equal(normalizePagePath("  /hr/users  "), "/hr/users");
  assert.equal(normalizePagePath(""), null);
  assert.equal(normalizePagePath("sales/orders"), null);
  assert.equal(normalizePagePath("//evil.com/path"), null);
  assert.equal(normalizePagePath("/a//b"), null);
  assert.equal(normalizePagePath("/a\\b"), null);
  assert.equal(normalizePagePath("/a\x00b"), null);
  assert.equal(normalizePagePath("http://example.com"), null);
  assert.equal(normalizePagePath("/" + "a".repeat(300)), null);
});

test("diceCoefficient 计算字符二元组相似度", () => {
  assert.equal(diceCoefficient("导出销售订单", "导出销售订单"), 1);
  assert.ok(diceCoefficient("导出销售订单表格", "导出销售订单") >= 0.35);
  assert.equal(diceCoefficient("仓库库存", "财务利润"), 0);
  assert.equal(diceCoefficient("a", "b"), 0);
  assert.equal(diceCoefficient("", ""), 0);
});

test("formatTicketBrief 按固定格式拼装目标、验收方法与待确认", () => {
  const brief = formatTicketBrief({
    goal: "增加导出按钮",
    acceptance: ["点击导出下载 Excel", "包含订单号列"],
    open_questions: ["是否包含已取消订单？"],
  });
  assert.ok(brief.includes("目标：\n增加导出按钮"));
  assert.ok(brief.includes("验收方法：\n- 点击导出下载 Excel\n- 包含订单号列"));
  assert.ok(brief.includes("待确认：\n- 是否包含已取消订单？"));

  const withoutOpen = formatTicketBrief({
    goal: "修复筛选",
    acceptance: ["筛选后列表更新"],
  });
  assert.ok(withoutOpen.includes("待确认：\n无"));
});

test("parseTicketAsk 校验数量、长度与未知字段", () => {
  assert.deepEqual(parseTicketAsk({ questions: ["哪个页面？", "希望怎样？"] }), {
    ok: true,
    value: { questions: ["哪个页面？", "希望怎样？"] },
  });
  assert.equal(parseTicketAsk({ questions: [] }).ok, false);
  assert.equal(parseTicketAsk({ questions: ["1", "2", "3", "4"] }).ok, false);
  assert.equal(parseTicketAsk({ questions: ["a".repeat(101)] }).ok, false);
  assert.equal(parseTicketAsk({ questions: ["ok"], extra: 1 }).ok, false);
});

test("parseTicketDraft 校验字段、module 与 page_path", () => {
  const ok = parseTicketDraft({
    title: "订单导出按钮",
    goal: "在订单页增加导出",
    acceptance: ["可以导出 Excel"],
    module: "sales",
    page_path: "//bad/path",
    open_questions: ["需要哪些列？"],
    quotes: ["增加导出"],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.page_path, null);
  assert.equal(ok.value.module, "sales");

  assert.equal(parseTicketDraft({ title: "t", goal: "g", acceptance: ["a"], module: "invalid_mod" }).ok, false);
  assert.equal(parseTicketDraft({ title: "a".repeat(61), goal: "g", acceptance: ["a"] }).ok, false);
  assert.equal(parseTicketDraft({ title: "t", goal: "g", acceptance: [] }).ok, false);
  assert.equal(parseTicketDraft({ title: "t", goal: "g", acceptance: ["a"], extra: true }).ok, false);
  assert.equal(parseTicketDraft({ title: "t", goal: "g", acceptance: ["a"], quotes: Array(11).fill("q") }).ok, false);
});

test("assembleOriginalText 原话逐字校验并按发言顺序去重", () => {
  const ctx = ["第一轮：订单页没有导出按钮", "第二轮：希望能导出 Excel"];
  const current = "第三轮：还要包含客户名称";

  const bad = assembleOriginalText(["订单页没有导入按钮"], ctx, current);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "TICKET_QUOTE_INVALID");

  const ok = assembleOriginalText(
    ["希望能导出 Excel", "订单页没有导出按钮", "第三轮：还要包含客户名称", "希望能导出 Excel"],
    ctx,
    current,
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.value, "订单页没有导出按钮\n希望能导出 Excel\n第三轮：还要包含客户名称");

  const tooLong = assembleOriginalText([], [], "长".repeat(5001));
  assert.equal(tooLong.ok, false);
});
