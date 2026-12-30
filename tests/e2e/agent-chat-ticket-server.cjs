require("reflect-metadata");
const cookieParser = require("cookie-parser");
const { Test } = require("@nestjs/testing");
const { ValidationPipe } = require("@nestjs/common");
const { randomUUID } = require("node:crypto");

const dbUrl = process.env.DATABASE_URL || process.env.TEST_DATABASE_URL || "";
function assertTestDatabase(url) {
  if (!url) throw new Error("DATABASE_URL is required");
  const parsed = new URL(url);
  const dbName = parsed.pathname.replace(/^\//, "").split("?")[0];
  if (!dbName.toLowerCase().includes("test")) {
    throw new Error(`Refusing to start against non-test database: ${dbName}`);
  }
}
assertTestDatabase(dbUrl);

process.env.DATABASE_URL = dbUrl;
process.env.AGENT_STATE_DATABASE_URL = dbUrl;
process.env.AGENT_READ_DATABASE_URL = dbUrl;
process.env.AGENT_TICKETS_ENABLED = "true";
process.env.AGENT_LLM_PROVIDER = "fake";

const { AppModule } = require("../../apps/api/dist/app.module.js");
const { AGENT_LLM_PROVIDER } = require("../../apps/api/dist/modules/business-query-agent/agent-tokens.js");
const { ResponseEnvelopeInterceptor } = require("../../apps/api/dist/platform/http/response-envelope.interceptor.js");
const { ApiExceptionFilter } = require("../../apps/api/dist/platform/http/api-exception.filter.js");
const { validationExceptionFactory } = require("../../apps/api/dist/platform/http/validation-exception.factory.js");
const { installBigIntJson } = require("../../apps/api/dist/platform/http/bigint-json.js");
installBigIntJson();

function lastUserMessage(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user") return String(messages[i].content || "").trim();
  }
  return "";
}

function hasIntakeResult(messages) {
  return messages.some((m) => m.role === "tool" && m.tool === "ticket_intake");
}

function buildToolCall(operation, args) {
  return {
    toolCalls: [
      {
        id: `script-${randomUUID().slice(0, 8)}`,
        tool: "ticket_intake",
        operation,
        args,
      },
    ],
  };
}

function createScriptedLlmProvider() {
  return {
    name: "scripted-fake-e2e",
    async plan(messages) {
      if (hasIntakeResult(messages)) return { toolCalls: [] };
      const text = lastUserMessage(messages);

      if (text === "筛选栏有点难用") {
        return buildToolCall("ask", {
          questions: ["是哪个页面的筛选栏？", "希望怎样调整？"],
        });
      }
      if (text === "销售订单列表的筛选栏间距太挤，改成 12px") {
        return buildToolCall("draft", {
          title: "调整销售订单筛选栏间距",
          goal: "把筛选栏间距调宽",
          acceptance: ["销售订单列表筛选栏间距为 12px"],
          module: "sales",
          page_path: "/sales/orders",
          finance_related: false,
          open_questions: [],
          quotes: ["筛选栏有点难用", "销售订单列表的筛选栏间距太挤，改成 12px"],
        });
      }

      if (text === "请给采购列表增加按供应商筛选的快捷按钮") {
        return buildToolCall("draft", {
          title: "采购列表增加供应商筛选",
          goal: "在采购列表顶部增加按供应商快速筛选的按钮",
          acceptance: ["点击供应商按钮可以筛选对应采购单"],
          module: "procurement",
          page_path: "/procurement/orders",
          finance_related: false,
          open_questions: [],
          quotes: ["请给采购列表增加按供应商筛选的快捷按钮"],
        });
      }
      if (text === "可以") {
        return { toolCalls: [] };
      }

      if (text === "采购入库导出报表有问题") {
        return buildToolCall("ask", {
          questions: ["导出报表具体缺了什么或哪里不对？"],
        });
      }
      if (text === "导出 Excel 里缺了备注列") {
        return buildToolCall("ask", {
          questions: ["是在哪个页面导出的？希望备注列放在哪？"],
        });
      }
      if (text === "页面在采购入库详情页") {
        return buildToolCall("draft", {
          title: "采购入库导出补齐备注列",
          goal: "在采购入库详情页导出的 Excel 中补齐备注列",
          acceptance: ["导出的 Excel 包含备注列"],
          module: "procurement",
          page_path: "/procurement/inbound",
          finance_related: false,
          open_questions: [],
          quotes: ["采购入库导出报表有问题", "导出 Excel 里缺了备注列", "页面在采购入库详情页"],
        });
      }
      if (text === "补充一下，备注列放在最后一列") {
        return buildToolCall("draft", {
          title: "采购入库导出补齐备注列",
          goal: "在采购入库详情页导出的 Excel 最后一列补齐备注列",
          acceptance: ["导出的 Excel 最后一列为备注列"],
          module: "procurement",
          page_path: "/procurement/inbound",
          finance_related: false,
          open_questions: [],
          quotes: [
            "采购入库导出报表有问题",
            "导出 Excel 里缺了备注列",
            "页面在采购入库详情页",
            "补充一下，备注列放在最后一列",
          ],
        });
      }
      if (text === "还有表头文字就叫“入库备注”") {
        return buildToolCall("draft", {
          title: "采购入库导出补齐入库备注列",
          goal: "在采购入库详情页导出的 Excel 最后一列补齐“入库备注”列",
          acceptance: ["导出的 Excel 最后一列表头为“入库备注”"],
          module: "procurement",
          page_path: "/procurement/inbound",
          finance_related: false,
          open_questions: [],
          quotes: [
            "采购入库导出报表有问题",
            "导出 Excel 里缺了备注列",
            "页面在采购入库详情页",
            "补充一下，备注列放在最后一列",
            "还有表头文字就叫“入库备注”",
          ],
        });
      }

      if (text === "销售订单列表增加导出 Excel 按钮") {
        return buildToolCall("draft", {
          title: "销售订单列表增加导出 Excel 按钮",
          goal: "在销售订单列表页提供导出 Excel 功能",
          acceptance: ["点击导出按钮下载 Excel 文件"],
          module: "sales",
          page_path: "/sales/orders",
          finance_related: false,
          open_questions: [],
          quotes: ["销售订单列表增加导出 Excel 按钮"],
        });
      }

      if (text === "刷新状态验证：优化列表分页文案") {
        return buildToolCall("draft", {
          title: "优化列表分页文案",
          goal: "把列表分页文案统一为中文",
          acceptance: ["分页区域显示中文文案"],
          module: "sales",
          page_path: "/sales/orders",
          finance_related: false,
          open_questions: [],
          quotes: ["刷新状态验证：优化列表分页文案"],
        });
      }

      if (text === "隔离测试：仅甲可见的草稿需求") {
        return buildToolCall("draft", {
          title: "仅甲可见的私密草稿",
          goal: "验证退出换账号后不可见他人草稿",
          acceptance: ["乙登录后看不到此草稿"],
          module: "other",
          page_path: null,
          finance_related: false,
          open_questions: [],
          quotes: ["隔离测试：仅甲可见的草稿需求"],
        });
      }

      return { toolCalls: [] };
    },

    async *streamAnswer(messages) {
      const text = lastUserMessage(messages);
      const intakeTool = [...messages].reverse().find((m) => m.role === "tool" && m.tool === "ticket_intake");
      let answer;
      if (intakeTool && intakeTool.operation === "ask") {
        answer = "为了把需求说清楚，请补充：1. 是哪个页面？2. 希望怎样调整？";
      } else if (intakeTool && intakeTool.operation === "draft") {
        answer = "已整理好工单草稿，请核对后点击「确认建单」。";
      } else if (text === "可以") {
        answer = "收到，但我不会代你提交。如需建单，请点击上方草稿卡片里的「确认建单」。";
      } else if (text.includes("查询销售单")) {
        answer = "已收到你的普通查询：演示环境未录入该销售单的明细，本轮不会生成工单草稿。";
      } else {
        answer = `已收到消息：${text}`;
      }
      yield { type: "text", text: answer };
      yield { type: "usage", usage: { model: "scripted-fake-e2e" } };
    },
  };
}

let app;
async function start() {
  const port = Number(process.env.PORT || 0);
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(AGENT_LLM_PROVIDER)
    .useValue(createScriptedLlmProvider())
    .compile();

  app = moduleRef.createNestApplication();
  app.setGlobalPrefix("api/v1");
  app.use(cookieParser());
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      exceptionFactory: validationExceptionFactory,
    }),
  );
  app.useGlobalInterceptors(new ResponseEnvelopeInterceptor());
  app.useGlobalFilters(new ApiExceptionFilter());
  await app.listen(port, "127.0.0.1");
  const addr = app.getHttpServer().address();
  process.stdout.write(`READY:${addr.port}\n`);
}

async function shutdown() {
  try {
    if (app) await app.close();
  } finally {
    process.exit(0);
  }
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
