const assert = require("node:assert/strict");
const { test } = require("node:test");
const { MockLanguageModelV4 } = require("ai/test");
const { DeepSeekLlmProvider } = require("../../dist/modules/business-query-agent/deepseek-llm-provider.js");
const { buildSystemPrompt, buildBaseSystemPrompt } = require("../../dist/modules/business-query-agent/tools/system-prompt.js");

const USAGE = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
const SIGNAL = new AbortController().signal;
const TOOLS = ["order_query", "procurement_query"];

async function planWith(content, intakeEnabled) {
  const model = new MockLanguageModelV4({
    doGenerate: { content, finishReason: { unified: content.length ? "tool-calls" : "stop", raw: "x" }, usage: USAGE },
  });
  const plan = await new DeepSeekLlmProvider({
    apiKey: "test-key",
    timeoutMs: 0,
    modelOverride: model,
    intakeEnabled,
  }).plan([{ role: "user", content: "问" }], TOOLS, SIGNAL);
  return { plan, declared: model.doGenerateCalls[0].tools };
}

test("用例12：开关关闭时工具清单不含 ticket_intake，提示词与改动前逐字一致", async () => {
  const prev = process.env.AGENT_TICKETS_ENABLED;
  delete process.env.AGENT_TICKETS_ENABLED;
  try {
    const { declared } = await planWith([]);
    assert.deepEqual(
      declared.map((tool) => tool.name),
      ["order_query", "procurement_query", "report_gap", "catalog_query"],
    );

    const expectedFull = `${buildBaseSystemPrompt("full")}\n\n如果现有工具确实答不了用户的问题，调用 report_gap 说明缺口，然后告诉用户目前无法回答；能答的就直接查。\n\n判断缺口时：先在上面的模块里找最接近用户问题的 operation，再说它差什么（分组、筛选、度量、时间序列，或现有工具都不以该对象为主体）。`;
    const expectedOp = `${buildBaseSystemPrompt("operational")}\n\n如果现有工具确实答不了用户的问题，调用 report_gap 说明缺口，然后告诉用户目前无法回答；能答的就直接查。\n\n判断缺口时：先在上面的模块里找最接近用户问题的 operation，再说它差什么（分组、筛选、度量、时间序列，或现有工具都不以该对象为主体）。\n\n当前账号没有财务权限：金额、单价、应收应付、收付款、对账、成本利润、工资这些数据系统里有，但本账号看不到。用户问到时直接说明没有权限、需要财务权限的账号，不要说系统查不到或没有这个功能，也不要调用 report_gap。`;
    assert.equal(buildSystemPrompt("full"), expectedFull);
    assert.equal(buildSystemPrompt("operational"), expectedOp);
  } finally {
    if (prev === undefined) delete process.env.AGENT_TICKETS_ENABLED;
    else process.env.AGENT_TICKETS_ENABLED = prev;
  }
});

test("开关打开时声明 ticket_intake 并追加提单提示词", async () => {
  const { declared, plan } = await planWith(
    [{ type: "tool-call", toolCallId: "t1", toolName: "ticket_intake", input: JSON.stringify({ operation: "ask", questions: ["哪个页面？"] }) }],
    true,
  );
  assert.deepEqual(
    declared.map((tool) => tool.name),
    ["order_query", "procurement_query", "report_gap", "catalog_query", "ticket_intake"],
  );
  assert.deepEqual(plan.toolCalls, [
    { id: "t1", tool: "ticket_intake", operation: "ask", args: { questions: ["哪个页面？"] } },
  ]);

  const prompt = buildSystemPrompt("operational", true);
  assert.ok(prompt.includes("ticket_intake"));
  assert.ok(prompt.includes("确认建单"));
  assert.ok(prompt.includes("绝不声称已经建单"));
  assert.ok(prompt.includes("帮我提需求"));
  assert.ok(prompt.includes("当前账号没有财务权限"));
});
