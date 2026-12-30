const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  assembleOriginalText,
  parseTicketDraft,
} = require("../../dist/modules/business-query-agent/tools/ticket-intake.js");
const {
  normalizePagePath,
} = require("../../dist/modules/agent-tickets/ticket-intake-utils.js");
const {
  TicketIntakeReadService,
} = require("../../dist/modules/agent-tickets/ticket-intake-read.service.js");

test("引文校验拒绝零宽字符、全半角替换、换行伪造与跨消息拼接", () => {
  const ctx = ["第一句订单页没有导出", "第二句要Excel格式"];
  const current = "第三句包含客户名称";

  assert.equal(assembleOriginalText(["订单页\u200b没有导出"], ctx, current).code, "TICKET_QUOTE_INVALID");
  assert.equal(assembleOriginalText(["要Ｅｘｃｅｌ格式"], ctx, current).code, "TICKET_QUOTE_INVALID");
  assert.equal(assembleOriginalText(["订单页\n没有导出"], ctx, current).code, "TICKET_QUOTE_INVALID");
  assert.equal(assembleOriginalText(["没有导出第二句要"], ctx, current).code, "TICKET_QUOTE_INVALID");
  assert.equal(assembleOriginalText(["要Excel格式第三句"], ctx, current).code, "TICKET_QUOTE_INVALID");

  const valid = assembleOriginalText(["要Excel格式", "订单页没有导出"], ctx, current);
  assert.equal(valid.ok, true);
  assert.equal(valid.value, "订单页没有导出\n要Excel格式\n第三句包含客户名称");
});

test("normalizePagePath 拒绝控制字符、反斜杠、连续斜杠、协议头与超长路径", () => {
  assert.equal(normalizePagePath("/a\rb"), null);
  assert.equal(normalizePagePath("/a\nb"), null);
  assert.equal(normalizePagePath("/a\tb"), null);
  assert.equal(normalizePagePath("/a\\b"), null);
  assert.equal(normalizePagePath("//example.com"), null);
  assert.equal(normalizePagePath("https://example.com/a"), null);
  assert.equal(normalizePagePath("javascript:alert(1)"), null);
  assert.equal(normalizePagePath("/" + "a".repeat(300)), null);
  assert.equal(normalizePagePath("/" + "a".repeat(299)), "/" + "a".repeat(299));
});

test("parseTicketDraft 拒绝非布尔 finance_related 与未知字段", () => {
  const base = { title: "导出功能", goal: "支持导出", acceptance: ["能下载"] };
  assert.equal(parseTicketDraft({ ...base, finance_related: "true" }).ok, false);
  assert.equal(parseTicketDraft({ ...base, original_text: "伪造原话" }).ok, false);
});

test("TicketIntakeReadService.findSimilarTickets 对普通与管理员角色均不泄露他人财务工单", async () => {
  const rows = [
    {
      id: "t-fin-1",
      ticketNo: "T-9001",
      title: "客户应收金额导出",
      originalText: "导出客户应收金额汇总",
      requesterId: "owner-1",
      visibility: "finance",
      execState: "building",
      execSnapshot: null,
      cancelledAt: null,
      acceptedAt: null,
      revertedByTicketNo: null,
    },
    {
      id: "t-norm-1",
      ticketNo: "T-9002",
      title: "销售订单导出",
      originalText: "导出销售订单汇总",
      requesterId: "owner-1",
      visibility: "normal",
      execState: "building",
      execSnapshot: null,
      cancelledAt: null,
      acceptedAt: null,
      revertedByTicketNo: null,
    },
  ];
  const service = new TicketIntakeReadService({
    agentTicket: {
      async findMany() {
        return rows;
      },
    },
  });

  const opResult = await service.findSimilarTickets("other-1", ["xiaoshou"], "客户应收金额导出", "导出客户应收金额汇总");
  assert.equal(opResult.some((item) => item.ticket_id === "t-fin-1"), false);
  assert.equal(opResult.some((item) => item.ticket_no === "T-9001"), false);

  const adminResult = await service.findSimilarTickets("admin-1", ["administrator"], "客户应收金额导出", "导出客户应收金额汇总");
  assert.equal(adminResult.some((item) => item.ticket_id === "t-fin-1"), false);
  assert.equal(adminResult.some((item) => item.ticket_no === "T-9001"), false);

  const ownerResult = await service.findSimilarTickets("owner-1", ["xiaoshou"], "客户应收金额导出", "导出客户应收金额汇总");
  assert.equal(ownerResult.some((item) => item.ticket_id === "t-fin-1"), true);
});
