import { HttpException } from "@nestjs/common";
import { generateText, jsonSchema, stepCountIs, streamText, tool as defineTool, type LanguageModel, type ModelMessage, type ToolSet } from "ai";
import { createDeepSeek } from "@ai-sdk/deepseek";
import type { AgentLlmMessage, AgentLlmPlan, AgentLlmProvider, AgentLlmStreamChunk } from "./llm-provider";
import { mapModelError } from "./model-errors";
import { isTicketIntakeEnabled, TICKET_MODULES } from "../agent-tickets/ticket-intake-utils";
import { GAP_MISSING, GAP_MISSING_PARAMS } from "./tools/report-gap";
import { AGENT_TOOLS, CATALOG_TOOL, DECLARE_GAP_OPERATION, DESCRIBE_MODULE_OPERATION, GAP_TOOL, TICKET_ASK_OPERATION, TICKET_DRAFT_OPERATION, TICKET_INTAKE_TOOL, TOOL_CAPABILITIES, type AgentCallableToolName, type AgentToolName } from "./tools/tool-registry";

/**
 * DeepSeek provider（R-4）：模型协议、参数解析与消息组装交给 AI SDK，
 * 本项目保留三件事 —— 工具**不**在 SDK 内执行（plan 只取一轮 toolCalls，执行走 Tool executor）、
 * 最终回答才流式、错误只以稳定码出这个文件。
 *
 * plan 是单步的：generateText + stopWhen(1)，多步由编排器循环驱动（每轮结果经 tool 消息回传，
 * 这里的 toModelMessages 负责把自包含的工具结果消息合成 DeepSeek 要求的
 * assistant(tool_calls) + tool(tool_result) 对）。
 */

export type DeepSeekProviderConfig = { apiKey: string; baseURL?: string; model?: string; timeoutMs?: number };

export const TOOL_DESCRIPTIONS: Record<AgentToolName, string> = {
  order_query: "先调用 search_documents 按单号或关键字检索（销售单号、采购单号、生产单号都可以）。根查询用检索结果里的 order_ref 句柄，不要复制单号原文。可查询该订单的非财务进展。没有具体单号、只是问「最近有哪些单」「已确认的有哪些」时，用 list_documents 按状态/客户/产品/日期筛选。",
  sales_query: "查询某张订单的销售单、客户、BOM 与退货（非财务字段）。order_ref 取本轮 search_documents 的结果。",
  procurement_query: "查询某张订单的采购计划、采购单、到货与来料质检。order_ref 取本轮 search_documents 的结果。问「哪些采购到货超期」这类不针对某张单的问题，用 list_overdue_arrivals，它不需要 order_ref。",
  production_query: "查询某张订单的生产单、工序进度、报工与外加工流转。order_ref 取本轮 search_documents 的结果。",
  warehouse_query: "查询原料库存余额、库存流水、领退报废与成品出入库质检。order_ref 取本轮 search_documents 的结果。问「哪些物料库存不足」这类不针对某张单的问题，用 list_low_stock_materials，它不需要 order_ref。",
  finance_query: "查询某张订单的应收、应付、收付款、对账、成本利润与人工（仅财务档）。order_ref 取本轮 search_documents 的结果。",
};

/** 每个领域工具只公布其在注册表中登记的 operation，执行器仍会二次校验。 */
export function domainInputSchema(tool: AgentToolName) {
  const operations = TOOL_CAPABILITIES.filter((capability) => capability.tool === tool).map((capability) => capability.operation);
  return jsonSchema<{ operation: string; order_ref?: string; order_no?: string; q?: string; page?: number; status?: string; customer_q?: string; product_q?: string; from?: string; to?: string }>({
    type: "object",
    properties: {
      operation: { type: "string", enum: operations, description: `要执行的内部查询能力：${operations.join("、")}` },
      order_ref: { type: "string", description: "检索结果返回的订单句柄（如 o_1）；根查询优先用它，不要复制单号原文" },
      order_no: { type: "string", description: "当前订单号；兼容用，根查询优先用 order_ref" },
      q: { type: "string", description: "搜索关键字；仅检索 operation 使用" },
      page: { type: "number", description: "页码，从 1 开始" },
      status: { type: "string", enum: ["draft", "confirmed", "closed"], description: "仅 list_documents：按销售单状态筛选" },
      customer_q: { type: "string", description: "仅 list_documents：按客户名称片段筛选" },
      product_q: { type: "string", description: "仅 list_documents：按产品名称片段筛选" },
      from: { type: "string", description: "仅 list_documents：更新日期下限，格式 YYYY-MM-DD" },
      to: { type: "string", description: "仅 list_documents：更新日期上限，格式 YYYY-MM-DD" },
    },
    required: ["operation"],
    additionalProperties: false,
  });
}

export const CATALOG_TOOL_DESCRIPTION = "展开某个查询模块里各 operation 的适用问法、输入要求、输出与不覆盖的边界。不确定该用哪个 operation 时先展开对应模块；不查业务数据。";

export function catalogInputSchema(tools: readonly AgentToolName[]) {
  return jsonSchema<{ operation: string; module: string }>({
    type: "object",
    properties: {
      operation: { type: "string", enum: [DESCRIBE_MODULE_OPERATION], description: "固定为 describe_module" },
      module: { type: "string", enum: [...tools], description: "要展开的模块名，取自系统指令里的模块列表" },
    },
    required: ["operation", "module"],
    additionalProperties: false,
  });
}

const GAP_TOOL_DESCRIPTION = "只在确认现有工具都答不了用户的问题时调用；换个问法就能答、或查到 0 行，都不是缺口。从现有 operation 里选最接近用户问题的一个，并说明它差什么。只在缺某个筛选参数时填 missing_param。needed_fields 用 `<Prisma 模型>.<字段>` 格式，例如 SalesOrder.orderNo；不确定就不填。";

function gapInputSchema(tools: readonly AgentToolName[]) {
  const operations = TOOL_CAPABILITIES.filter((capability) => tools.includes(capability.tool)).map((capability) => capability.operation);
  return jsonSchema<Record<string, unknown>>({
    type: "object",
    properties: {
      nearest_operation: { type: "string", enum: operations, description: "现有 operation 里最接近用户问题的一个" },
      missing: { type: "string", enum: [...GAP_MISSING], description: "差异类型" },
      missing_detail: { type: "string", description: "缺口短语，不要照抄用户原话" },
      missing_param: { type: "string", enum: [...GAP_MISSING_PARAMS], description: "仅当缺某个筛选参数时填" },
      needed_fields: { type: "array", items: { type: "string" }, description: "<Prisma 模型>.<字段>" },
    },
    required: ["nearest_operation", "missing", "missing_detail"],
    additionalProperties: false,
  });
}

const TICKET_INTAKE_DESCRIPTION = "需求与问题提单工具。信息不清时用 operation=ask 追问用户（最多 2 轮，每轮 1–3 个业务语言问题）；信息清楚后用 operation=draft 生成工单草稿供用户核对并点击「确认建单」。本工具不会直接建单。";

function ticketIntakeInputSchema() {
  return jsonSchema<Record<string, unknown>>({
    type: "object",
    properties: {
      operation: { type: "string", enum: [TICKET_ASK_OPERATION, TICKET_DRAFT_OPERATION], description: "ask 追问，draft 起草工单草稿" },
      questions: { type: "array", items: { type: "string" }, description: "仅 ask：1–3 个问题，每条 ≤100 字" },
      title: { type: "string", description: "仅 draft：标题，≤60 字" },
      goal: { type: "string", description: "仅 draft：目标描述，≤1000 字" },
      acceptance: { type: "array", items: { type: "string" }, description: "仅 draft：验收标准 1–5 条，每条 ≤200 字" },
      module: { type: "string", enum: [...TICKET_MODULES], description: "仅 draft：所属模块" },
      page_path: { type: "string", description: "仅 draft：页面路径，如 /sales/orders" },
      finance_related: { type: "boolean", description: "仅 draft：是否涉及财务数据" },
      open_questions: { type: "array", items: { type: "string" }, description: "仅 draft：待确认事项，≤5 条，每条 ≤200 字" },
      quotes: { type: "array", items: { type: "string" }, description: "仅 draft：逐字引用的用户原话片段，≤10 条" },
    },
    required: ["operation"],
    additionalProperties: false,
  });
}

export class DeepSeekLlmProvider implements AgentLlmProvider {
  readonly name: string;
  private readonly timeoutMs: number;
  private readonly modelName: string;
  private readonly model: LanguageModel;
  private readonly intakeEnabled?: boolean;

  constructor(config: DeepSeekProviderConfig & { modelOverride?: LanguageModel; intakeEnabled?: boolean }) {
    this.modelName = config.model ?? "deepseek-chat";
    this.name = this.modelName;
    this.model = config.modelOverride ?? createDeepSeek({ apiKey: config.apiKey, ...(config.baseURL ? { baseURL: config.baseURL } : {}) })(this.modelName);
    this.timeoutMs = config.timeoutMs ?? 60_000;
    this.intakeEnabled = config.intakeEnabled;
  }

  private isIntakeEnabled(): boolean {
    return this.intakeEnabled ?? isTicketIntakeEnabled();
  }

  private composeSignal(signal: AbortSignal): AbortSignal {
    return this.timeoutMs > 0 && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]) : signal;
  }

  /**
   * 自包含工具结果消息 → DeepSeek 要求的 assistant(tool_calls) + tool(tool_result) 消息对。
   *
   * AI SDK v7 的 `ToolCallPart.input` 契约是 **JSON 可序列化对象**（provider-utils 类型注释），
   * 由 @ai-sdk/deepseek 统一做 `JSON.stringify(part.input)` 落成 OpenAI 的 arguments 字符串。
   * 这里若先手工 stringify，线上 arguments 会变成“带引号的 JSON 字符串”（双重编码），
   * 真实模型会模仿这种畸形历史并产出顶层无 operation 的调用，随后被 plan() 静默丢弃。
   */
  private toModelMessages(messages: AgentLlmMessage[]): ModelMessage[] {
    const result: ModelMessage[] = [];
    for (const message of messages) {
      if (message.role === "tool") {
        result.push({
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: message.id, toolName: message.tool, input: { operation: message.operation, ...message.args } }],
        } as ModelMessage);
        let parsed: unknown = message.content;
        try {
          parsed = JSON.parse(message.content);
        } catch {
          // content 恒为本项目写入的 JSON；解析失败时按原文传，模型侧仍可读。
        }
        result.push({
          role: "tool",
          content: [{ type: "tool-result", toolCallId: message.id, toolName: message.tool, output: { type: "json", value: parsed } }],
        } as ModelMessage);
        continue;
      }
      result.push({ role: message.role, content: message.content });
    }
    return result;
  }

  /** AI SDK 7 只接受 instructions 里的系统指令，不能把 system 混入 messages。 */
  private promptFor(messages: AgentLlmMessage[]) {
    const instructions = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
    return { ...(instructions ? { instructions } : {}), messages: this.toModelMessages(messages.filter((message) => message.role !== "system")) };
  }

  private toolSetFor(tools: readonly AgentToolName[]): ToolSet {
    const set: ToolSet = {};
    for (const name of tools) {
      set[name] = defineTool({ description: TOOL_DESCRIPTIONS[name], inputSchema: domainInputSchema(name) });
    }
    if (tools.length > 0) {
      set[GAP_TOOL] = defineTool({ description: GAP_TOOL_DESCRIPTION, inputSchema: gapInputSchema(tools) });
      set[CATALOG_TOOL] = defineTool({ description: CATALOG_TOOL_DESCRIPTION, inputSchema: catalogInputSchema(tools) });
      if (this.isIntakeEnabled()) {
        set[TICKET_INTAKE_TOOL] = defineTool({ description: TICKET_INTAKE_DESCRIPTION, inputSchema: ticketIntakeInputSchema() });
      }
    }
    return set;
  }

  async plan(messages: AgentLlmMessage[], tools: readonly AgentToolName[], signal: AbortSignal): Promise<AgentLlmPlan> {
    try {
      const result = await generateText({
        model: this.model,
        ...this.promptFor(messages),
        tools: this.toolSetFor(tools),
        toolChoice: "auto",
        stopWhen: stepCountIs(1),
        abortSignal: this.composeSignal(signal),
      });
      const toolCalls = [];
      for (const call of result.toolCalls) {
        const intakeAllowed = this.isIntakeEnabled() && call.toolName === TICKET_INTAKE_TOOL;
        const local = call.toolName === CATALOG_TOOL || call.toolName === GAP_TOOL || intakeAllowed;
        if (!local && !tools.includes(call.toolName as AgentToolName)) continue; // 未授权工具名直接丢弃
        const parsed = (typeof call.input === "string" ? safeParse(call.input) : call.input) as { operation?: unknown } | null;
        const declared = typeof parsed?.operation === "string" ? parsed.operation : "";
        const operation = call.toolName === GAP_TOOL ? DECLARE_GAP_OPERATION : declared;
        if (!operation) continue;
        const { operation: _omitted, ...rest } = parsed as Record<string, unknown>;
        toolCalls.push({ id: call.toolCallId, tool: call.toolName as AgentCallableToolName, operation, args: rest });
      }
      return { toolCalls };
    } catch (error) {
      throw mapModelError(error);
    }
  }

  /**
   * 最终回答。工具仍然作为声明传入但 `toolChoice: "none"`：DeepSeek 在没有工具声明时，
   * 会继续输出原始工具调用标记（DSML 文本），被当成答案流给用户；强制 none 才能保证只产出文本。
   */
  async *streamAnswer(messages: AgentLlmMessage[], signal: AbortSignal, tools: readonly AgentToolName[] = []): AsyncGenerator<AgentLlmStreamChunk> {
    try {
      const result = streamText({
        model: this.model,
        ...this.promptFor(messages),
        ...(tools.length > 0 ? { tools: this.toolSetFor(tools), toolChoice: "none" as const } : {}),
        abortSignal: this.composeSignal(signal),
      });
      for await (const delta of result.textStream) {
        yield { type: "text", text: delta };
      }
      const usage = await result.usage;
      yield { type: "usage", usage: { model: this.modelName, input_tokens: usage.inputTokens ?? undefined, output_tokens: usage.outputTokens ?? undefined } };
    } catch (error) {
      throw mapModelError(error);
    }
  }
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
