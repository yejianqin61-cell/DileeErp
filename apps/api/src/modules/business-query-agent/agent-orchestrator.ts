import { ForbiddenException, HttpException, HttpStatus, Logger } from "@nestjs/common";
import { AGENT_ACTIVE_STATES, AgentStateManager, type AgentRunRow } from "./state-manager";
import type { AgentPrincipal } from "./query-permission.guard";
import type { AgentLlmMessage, AgentLlmPlan, AgentLlmProvider, AgentLlmToolCall, AgentLlmUsage } from "./llm-provider";
import type { QueryFact } from "./tools/query-fact";
import { resolveAccessLevel, lowerAccessLevel, type AgentAccessLevel } from "./access-level";
import type { AgentRoleReader } from "./query-permission.guard";
import { isTicketIntakeEnabled } from "../agent-tickets/ticket-intake-utils";
import { CATALOG_TOOL, GAP_TOOL, TICKET_ASK_OPERATION, TICKET_DRAFT_OPERATION, TICKET_INTAKE_TOOL, toolRegistry } from "./tools/tool-registry";
import { checkGap, MONEY_TERMS, type ExecutedOperation, type GapCheckResult } from "./tools/gap-check";
import { parseGapDeclaration } from "./tools/report-gap";
import { assembleOriginalText, parseTicketAsk, parseTicketDraft, TICKET_ASK_LIMIT_RUNS } from "./tools/ticket-intake";
import type { SimilarTicketItem, TicketIntakeReadService } from "../agent-tickets/ticket-intake-read.service";

export type SimilarTicketFinder = (
  userId: string,
  title: string,
  originalText: string,
) => Promise<SimilarTicketItem[]>;
import { describeModule } from "./tools/tool-catalog";
import { buildSystemPrompt } from "./tools/system-prompt";
import type { ToolCall, ToolExecutor } from "./tools/tool-executor";
import { AgentContextManager } from "./context-manager";
import type { AgentObservability } from "./observability";
import type { GapReportInput } from "./gap-candidates";

/**
 * Agent orchestrator：唯一运行入口（模块设计「Agent orchestrator」行）。
 *
 * 推进 planning → querying → responding → completed；每个状态变更与事件同事务落库，
 * 异常一律收进 failed 终态。多步工具循环有轮数与调用总数上限（默认 4 轮 / 16 次调用），
 * run 整体有 AGENT_RUN_TIMEOUT_MS 超时（默认 120s）—— 这与「输入 token 不限额」是两个不同的控制项。
 * 超窗（MODEL_CONTEXT_EXCEEDED）由 provider 层映射，统一走这里的 failed 收口。
 *
 * 工具级失败分两类（2026-10-26 线上 ORDER_NOT_FOUND 修复）：
 *   - 可回传失败（订单不存在、参数不合法、未注册、档位不允许、未先搜索）：作为 tool 结果
 *     回喂模型，让它在下一轮改参数/先 search_orders；受失败预算约束，防死循环；
 *   - 致命失败（撤权、取消、超时、非业务异常）：仍直接收进 failed 终态。
 */

export const AGENT_MAX_TOOL_STEPS = 16;
export const AGENT_MAX_PLAN_STEPS = 4;
export const AGENT_MAX_RECOVERABLE_TOOL_FAILURES = 3;
const DEFAULT_RUN_TIMEOUT_MS = 120_000;

/** 可回传给模型自纠的工具级失败码；其余异常一律终止本轮。 */
const RECOVERABLE_TOOL_ERROR_CODES = new Set([
  "ORDER_NOT_FOUND",
  "ORDER_SEARCH_REQUIRED",
  "ORDER_REF_INVALID",
  "ORDER_REF_REQUIRED",
  "AGENT_TOOL_ARGUMENT_INVALID",
  "AGENT_TOOL_UNKNOWN",
  "AGENT_CATALOG_MODULE_UNKNOWN",
  "AGENT_OPERATION_NOT_IMPLEMENTED",
  "AGENT_TOOL_FORBIDDEN",
]);

/**
 * 入参取证（R-5）：只把「模型实际传了什么」写进**事件表**，不写进观测日志。
 *
 * 为什么分开：日志的既有红线是「不含业务值」，而排查口径问题的第一步恰恰要知道模型传了
 * 哪个单号/检索词。事件表本来就存 question/answer，权限口径相同，所以业务值放在这里不扩大
 * 暴露面；观测日志保持原样。前端也收不到——传输层把 tool_args 当内部事件跳过。
 */
const TOOL_ARG_DIGEST_KEYS = ["order_no", "q", "page", "order_ref"] as const;
const TOOL_ARG_DIGEST_MAX_CHARS = 100;

/** 检索类 operation：不进根验证，结果会登记句柄。 */
const SEARCH_OPERATIONS = new Set(["search_orders", "search_documents"]);

/**
 * 不需要单据根就能执行的 operation，两档：
 *   - GRANTS_HANDLES：结果里有单号，要发放句柄 —— 否则「先列表再追问」会在第二轮被根守卫挡掉；
 *   - SKIP_ROOT：连句柄都没有（物料、采购单号），只跳过根验证。
 * 与 SEARCH_OPERATIONS 分开：那个集合还兼管「把检索词写进空结果说明」，列表与聚合没有检索词。
 */
const GRANTS_HANDLES = new Set([...SEARCH_OPERATIONS, "list_documents"]);
const SKIP_ROOT_OPERATIONS = new Set([...GRANTS_HANDLES, "list_low_stock_materials", "list_overdue_arrivals"]);

/** 检索行里「真正作为根」的单号：search_orders 是 order_no，search_documents 是所属销售单号。 */
function searchRowRootOrderNo(operation: string, row: Record<string, unknown>): string | null {
  const value = operation === "search_documents" ? row.sales_order_no : row.order_no;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** 已发出的句柄里最大的序号：新句柄从它往后编，避免与历史 ref 撞号。 */
function maxRefIndex(refs: Map<string, string>): number {
  let max = 0;
  for (const ref of refs.keys()) {
    const match = /^o_(\d+)$/.exec(ref);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max;
}

type ToolOutcome = { ok: true; fact: QueryFact } | { ok: false; code: string; message: string };

function httpErrorCode(error: unknown): string | null {
  if (!(error instanceof HttpException)) return null;
  const response = error.getResponse();
  if (typeof response !== "object" || response === null) return null;
  const code = (response as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function httpErrorMessage(error: HttpException, fallback: string): string {
  const response = error.getResponse();
  if (typeof response === "string") return response || fallback;
  const message = (response as { message?: unknown }).message;
  return typeof message === "string" && message.length > 0 ? message : fallback;
}

function rowCount(data: unknown): number {
  if (Array.isArray(data)) return data.length;
  return data === null || data === undefined ? 0 : 1;
}

export type AgentOrchestratorOptions = {
  runTimeoutMs?: number;
  observability?: AgentObservability;
  gapCandidates?: { record(input: GapReportInput): Promise<unknown> };
  intakeEnabled?: boolean;
  similarTickets?: SimilarTicketFinder;
  ticketRead?: Pick<TicketIntakeReadService, "listTicketsByClientRequestIds">;
};

export class AgentOrchestrator {
  private readonly runTimeoutMs: number;
  private readonly observability?: AgentObservability;
  private readonly gapCandidates?: AgentOrchestratorOptions["gapCandidates"];
  private readonly intakeEnabledOverride?: boolean;
  private readonly similarTickets?: SimilarTicketFinder;
  private readonly ticketRead?: Pick<TicketIntakeReadService, "listTicketsByClientRequestIds">;
  /** 内部错误的服务端堆栈日志（R-11）：只进服务端日志，不进 SSE 事件与对外信封。 */
  private readonly logger = new Logger("business-query-agent");

  constructor(
    private readonly state: AgentStateManager,
    private readonly executor: ToolExecutor,
    private readonly provider: AgentLlmProvider,
    private readonly roleReader: AgentRoleReader,
    private readonly context?: AgentContextManager,
    options?: AgentOrchestratorOptions,
  ) {
    this.runTimeoutMs = options?.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    this.observability = options?.observability;
    this.gapCandidates = options?.gapCandidates;
    this.intakeEnabledOverride = options?.intakeEnabled;
    this.similarTickets = options?.similarTickets;
    this.ticketRead = options?.ticketRead;
  }

  private isIntakeEnabled(): boolean {
    return this.intakeEnabledOverride ?? isTicketIntakeEnabled();
  }

  async run(run: AgentRunRow, principal: AgentPrincipal, signal: AbortSignal, contextRunIds?: readonly string[]): Promise<void> {
    // 重读并确认仍是 planning：用户可能在编排器启动前就取消（迟到启动是无害空转）。
    const fresh = await this.state.findRun(run.id, principal.user.id);
    if (!fresh || fresh.state !== "planning") return;
    // run 级超时：模型卡死/工具循环失控不得长期占用并发许可（R-11）。用户取消仍即时生效。
    const composed = this.runTimeoutMs > 0 && typeof AbortSignal.any === "function"
      ? AbortSignal.any([signal, AbortSignal.timeout(this.runTimeoutMs)])
      : signal;
    const startedAt = Date.now();
    try {
      await this.queryPhase(fresh, principal, composed, contextRunIds);
    } catch (error) {
      await this.failRun(fresh.id, principal.user.id, error, startedAt);
    }
  }

  private async queryPhase(run: AgentRunRow, principal: AgentPrincipal, signal: AbortSignal, contextRunIds?: readonly string[]): Promise<void> {
    const runId = run.id;
    const startedAt = Date.now();
    const tools = toolRegistry.visibleTools(run.accessLevel as "full" | "operational");
    const history = this.context
      ? await this.context.history(principal.user.id, run.sessionId, run.accessLevel as AgentAccessLevel, contextRunIds)
      : [];
    const intakeEnabled = this.isIntakeEnabled();
    const draftContextMessage = intakeEnabled
      ? await this.buildLatestDraftDataMessage(run, principal, contextRunIds)
      : null;
    const messages: AgentLlmMessage[] = [
      { role: "system", content: buildSystemPrompt(run.accessLevel as AgentAccessLevel, intakeEnabled) },
      ...history,
      ...(draftContextMessage ? [draftContextMessage] : []),
      { role: "user", content: run.question },
    ];

    const facts: QueryFact[] = [];
    /** 本轮已经执行过的检索词：空结果时要把它们写进回答上下文（R-6）。 */
    const searchQueries: string[] = [];
    /**
     * 句柄表 `o_1 → DL260170-4H 伞头`。
     *
     * 作用域是**会话**而不是单轮：第二轮追问「那它的采购单到货了吗」时模型会复用上一轮的 o_1，
     * 只在单轮有效的话这里必判 ORDER_REF_INVALID，模型只能重新检索一遍（P0 基线 D-3 的两条 followup 就是这样）。
     * 会话内有效不等于无凭据可查 —— 句柄必须能在本会话的历史 order_ref 事件里找到，伪造的 o_99 照样拒。
     */
    const searchRefs = await this.loadSessionRefs(principal.user.id, run.sessionId);
    const searchedOrderNos = new Set<string>([...searchRefs.values()]);
    const refCounter = { value: maxRefIndex(searchRefs) };
    const executed: ExecutedOperation[] = [];
    const declaredGaps = new Set<string>();
    const intakeState = { asked: false, drafted: false };
    let attempted = 0;
    let modelSteps = 0;
    let recoverableFailures = 0;
    /** 失败预算耗尽时的最后一次错误：停止继续查，但仍要把原因交给模型去回答。 */
    let exhausted: { code: string; message: string } | null = null;
    const planOnce = async (): Promise<AgentLlmPlan> => {
      const planStartedAt = Date.now();
      const plan = await this.provider.plan(messages, tools, signal);
      modelSteps += 1;
      this.observability?.record(runId, { kind: "model_step", user_id: principal.user.id, access_level: run.accessLevel, model: this.provider.name ?? "unknown", step: modelSteps, duration_ms: Date.now() - planStartedAt, tool_calls: plan.toolCalls.length });
      return plan;
    };

    const firstPlan = await planOnce();
    if (firstPlan.toolCalls.length > 0) {
      await this.state.transitionAndAppend(runId, { from: "planning", to: "querying" });
      // 多步循环：每轮 plan 可提出多个调用，同一 run 内按顺序执行；轮数与调用总数分别受上限约束。
      let calls = firstPlan.toolCalls;
      while (calls.length > 0 && attempted < AGENT_MAX_TOOL_STEPS && modelSteps < AGENT_MAX_PLAN_STEPS) {
        for (const call of calls) {
          if (attempted >= AGENT_MAX_TOOL_STEPS) {
            this.dropCall(runId, principal, call, "call_budget");
            continue;
          }
          attempted += 1;
          if (call.tool === CATALOG_TOOL) {
            const described = await this.describeCatalog(runId, principal, call, run.accessLevel as AgentAccessLevel);
            messages.push({ role: "tool", id: call.id, tool: call.tool, operation: call.operation, args: call.args, content: described.ok ? described.content : JSON.stringify({ error: { code: described.code, message: described.message } }) });
            if (described.ok) continue;
            recoverableFailures += 1;
            if (recoverableFailures >= AGENT_MAX_RECOVERABLE_TOOL_FAILURES) {
              exhausted = { code: described.code, message: described.message };
              break;
            }
            continue;
          }
          if (call.tool === GAP_TOOL) {
            const checked = await this.declareGap(run, principal, call, executed, declaredGaps);
            messages.push({ role: "tool", id: call.id, tool: call.tool, operation: call.operation, args: call.args, content: JSON.stringify(checked.accepted ? { result: "已记录" } : { error: { code: checked.code, message: checked.message } }) });
            continue;
          }
          if (call.tool === TICKET_INTAKE_TOOL && intakeEnabled) {
            const intakeResult = await this.handleTicketIntake(run, principal, call, intakeState, contextRunIds);
            messages.push({
              role: "tool",
              id: call.id,
              tool: call.tool,
              operation: call.operation,
              args: call.args,
              content: JSON.stringify(intakeResult.ok ? { result: intakeResult.message } : { error: { code: intakeResult.code, message: intakeResult.message } }),
            });
            if (intakeResult.ok && call.operation === TICKET_ASK_OPERATION) break;
            continue;
          }
          await this.appendToolArgs(runId, call);
          const resolved = this.resolveRootCall(call, searchRefs, searchedOrderNos);
          const outcome = resolved.error
            ? await this.rejectBeforeExecution(runId, principal, call, resolved.error.code, resolved.error.message)
            : await this.executeTool(runId, principal, resolved.call ?? call, signal);
          if (outcome.ok) {
            facts.push(outcome.fact);
            executed.push({ operation: call.operation, rows: rowCount(outcome.fact.data) });
            const issued = this.registerSearchResults(searchRefs, searchedOrderNos, outcome.fact, refCounter);
            if (issued.length > 0) await this.persistRefs(runId, issued);
            if (SEARCH_OPERATIONS.has(call.operation)) {
              const query = call.args?.q;
              if (typeof query === "string" && query.trim().length > 0) searchQueries.push(query.trim());
            }
            messages.push({ role: "tool", id: call.id, tool: call.tool, operation: call.operation, args: call.args, content: JSON.stringify(outcome.fact) });
            continue;
          }
          // 可回传失败：错误信封进 tool 消息，模型下一轮可改参数或先搜索；受失败预算约束。
          recoverableFailures += 1;
          messages.push({ role: "tool", id: call.id, tool: call.tool, operation: call.operation, args: call.args, content: JSON.stringify({ error: { code: outcome.code, message: outcome.message } }) });
          if (recoverableFailures >= AGENT_MAX_RECOVERABLE_TOOL_FAILURES) {
            // 不再整轮失败（R-6）：预算耗尽只停止继续查，用已经拿到的内容作答并在上下文里说明原因。
            exhausted = { code: outcome.code, message: outcome.message };
            break;
          }
        }
        if (exhausted || intakeState.asked) break;
        if (attempted >= AGENT_MAX_TOOL_STEPS || modelSteps >= AGENT_MAX_PLAN_STEPS) break;
        const next = await planOnce();
        calls = next.toolCalls;
      }
    }

    // 失败预算耗尽也要给用户一个解释（R-6）：把最后一次错误交给模型，已取得的事实全部保留。
    if (exhausted) {
      messages.push({ role: "system", content: `本轮工具连续失败（最后一次：${exhausted.code} ${exhausted.message}）。请基于已经查到的内容作答，并说明哪一步没查成、原因是什么；不得编造业务结论。` });
    }

    // 空结果也要说清楚（R-6）：一句「查不到」对用户没有信息量，检索词与 0 条才有。
    // 注意判据是「有没有数据行」，不是「有没有事实」——检索成功但 0 行同样会留下一条事实。
    const hasRows = facts.some((fact) => rowCount(fact.data) > 0);
    if (!hasRows && searchQueries.length > 0) {
      messages.push({ role: "system", content: `本轮用「${searchQueries.join("」「")}」检索，命中 0 条。回答必须写明检索词与 0 条结果，并提示用户核对单号；不得编造业务结论。` });
    }

    // 查询结束后重查角色：运行中被降权的 run 在最终回答前就地终止（模块设计）。
    await this.assertStillAuthorized(run, principal.user.id);
    await this.state.transitionAndAppend(runId, { from: facts.length > 0 || attempted > 0 ? "querying" : "planning", to: "responding" });

    let answer = "";
    let chunks = 0;
    let providerUsage: AgentLlmUsage | null = null;
    for await (const chunk of this.provider.streamAnswer(messages, signal, tools)) {
      signal.throwIfAborted();
      if (chunk.type === "usage") {
        providerUsage = chunk.usage;
        continue;
      }
      answer += chunk.text;
      chunks += 1;
      await this.state.transitionAndAppend(runId, { from: "responding", events: [{ type: "answer_delta", payload: { text: chunk.text } }] });
    }

    const usage = { ...providerUsage, tool_calls: facts.length, answer_chunks: chunks, model_steps: modelSteps };
    await this.state.transitionAndAppend(runId, {
      from: "responding",
      to: "completed",
      answer,
      usage,
      events: [{ type: "completed", payload: { answer, sources: facts.flatMap((fact) => fact.sources), usage } }],
    });
    this.observability?.record(runId, {
      kind: "run_completed",
      user_id: principal.user.id,
      access_level: run.accessLevel,
      model: this.provider.name ?? "unknown",
      duration_ms: Date.now() - startedAt,
      usage: { input_tokens: (usage.input_tokens as number | undefined), output_tokens: (usage.output_tokens as number | undefined), tool_calls: usage.tool_calls, answer_chunks: usage.answer_chunks },
    });
  }

  /**
   * 根查询的入参解析（R-2）：把句柄还原成真实单号，替掉「让模型复制单号」的旧契约。
   *
   * 三种来源，按优先级：
   *   1. `order_ref`：本轮发放的句柄，命中即还原；未发放的一律拒绝，不触达数据库；
   *   2. `order_no`：兼容路径，仍必须在本轮检索白名单内；
   *   3. 都没有：本轮只命中一张单时自动沿用它；多张单则要求带句柄，绝不猜。
   * 句柄在进入执行器前被剥掉——执行器只认固定 schema，多一个字段就会 400。
   */
  private resolveRootCall(call: AgentLlmToolCall, refs: Map<string, string>, orderNos: Set<string>): { call?: AgentLlmToolCall; error?: { code: string; message: string } } {
    if (SKIP_ROOT_OPERATIONS.has(call.operation)) return { call };
    const args = { ...(call.args ?? {}) } as Record<string, unknown>;
    const rawRef = args.order_ref;
    delete args.order_ref;
    let orderNo = typeof args.order_no === "string" ? args.order_no.trim() : "";
    if (rawRef !== undefined && rawRef !== null) {
      const ref = typeof rawRef === "string" ? rawRef.trim() : "";
      const mapped = refs.get(ref);
      if (!mapped) return { error: { code: "ORDER_REF_INVALID", message: "order_ref 不是本轮检索发出的句柄。请先调用 search_orders，并使用它返回的 order_ref" } };
      orderNo = mapped;
    } else if (!orderNo) {
      const candidates = new Set(refs.values());
      if (candidates.size === 1) orderNo = [...candidates][0];
      else if (candidates.size > 1) return { error: { code: "ORDER_REF_REQUIRED", message: "本轮检索到多张订单，请带上其中一张的 order_ref" } };
    }
    if (!orderNo) return { error: { code: "ORDER_SEARCH_REQUIRED", message: "这个 operation 只查某一单据的明细，需要单据根。请先用 search_documents 按单号取得 order_ref；如果问题本身是列表或跨单汇总（例如「最近有哪些单」「哪些物料库存不足」「哪些采购到货超期」），改用 list_documents / list_low_stock_materials / list_overdue_arrivals，它们不需要单据根" } };
    if (!orderNos.has(orderNo)) return { error: { code: "ORDER_SEARCH_REQUIRED", message: "order_no 不是本轮检索返回的精确值，服务端不做猜测。请改用检索结果里的 order_ref；若你要的其实是列表或跨单汇总，用 list_documents / list_low_stock_materials / list_overdue_arrivals" } };
    return { call: { ...call, args: { ...args, order_no: orderNo } } };
  }

  /**
   * 记录本轮 search_orders 的结果：单号进白名单，每行发一个句柄写回事实。
   *
   * 为什么要句柄：单号是业务自己编的，可能带产品名与空格（`DL260170-4H 伞头`），
   * 让模型逐字复制它等于把「复制保真度」当成契约。句柄由服务端发放、本轮有效，
   * 模型只复制 `o_1` 这种短标识；还原在主键层面完成。
   */
  private registerSearchResults(refs: Map<string, string>, orderNos: Set<string>, fact: QueryFact, counter: { value: number }): Array<{ ref: string; orderNo: string }> {
    if (!GRANTS_HANDLES.has(fact.operation)) return [];
    const rows = Array.isArray(fact.data) ? fact.data : [];
    const issued: Array<{ ref: string; orderNo: string }> = [];
    for (const row of rows) {
      if (row === null || typeof row !== "object") continue;
      const value = searchRowRootOrderNo(fact.operation, row as Record<string, unknown>);
      if (!value) continue;
      orderNos.add(value);
      const before = refs.size;
      const ref = this.refForOrder(refs, value, counter);
      (row as Record<string, unknown>).order_ref = ref;
      if (refs.size > before) issued.push({ ref, orderNo: value });
    }
    return issued;
  }

  /**
   * 句柄落库：写一条内部 order_ref 事件，不推送浏览器。
   *
   * 为什么落库而不是放内存：进程重启后第二轮追问仍要能解析上一轮发出的句柄；
   * 事件表本来就是「这个 run 发生过什么」的唯一记录，句柄属于其中一部分。
   */
  private async persistRefs(runId: string, issued: Array<{ ref: string; orderNo: string }>): Promise<void> {
    await this.state
      .transitionAndAppend(runId, { from: "querying", events: [{ type: "order_ref", payload: { refs: issued } }] })
      .catch(() => {});
  }

  /**
   * 载入本会话已发出的句柄（跨 run 累积），并按档位过滤：降权后旧 full 轮的句柄不得再被用来取数。
   * 取不到历史就当空表 —— 退化成单轮句柄，不会比改动前更差。
   */
  private async loadSessionRefs(userId: string, sessionId: string): Promise<Map<string, string>> {
    const refs = new Map<string, string>();
    const runs = await this.state.listRuns(sessionId, userId).catch(() => []);
    for (const prior of runs) {
      const events = await this.state.eventsAfter(prior.id, 0).catch(() => []);
      for (const event of events) {
        if (event.type !== "order_ref") continue;
        const entries = (event.payload as { refs?: unknown }).refs;
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
          if (entry === null || typeof entry !== "object") continue;
          const ref = (entry as { ref?: unknown }).ref;
          const orderNo = (entry as { orderNo?: unknown }).orderNo;
          if (typeof ref === "string" && typeof orderNo === "string" && ref.length > 0 && orderNo.length > 0) refs.set(ref, orderNo);
        }
      }
    }
    return refs;
  }

  /** 同一张单复用同一个句柄；新单按发放顺序取下一个编号。 */
  private refForOrder(refs: Map<string, string>, orderNo: string, counter: { value: number }): string {
    for (const [ref, value] of refs) if (value === orderNo) return ref;
    const ref = `o_${++counter.value}`;
    refs.set(ref, orderNo);
    return ref;
  }

  /** 入参取证：写一条内部事件，浏览器收不到；写失败不影响主流程（取证不该拖垮问答）。 */
  private async appendToolArgs(runId: string, call: AgentLlmToolCall): Promise<void> {
    const args = this.digestToolArgs(call.args);
    if (Object.keys(args).length === 0) return;
    await this.state.transitionAndAppend(runId, {
      from: "querying",
      events: [{ type: "tool_args", payload: { tool: call.tool, operation: call.operation, args } }],
    }).catch(() => {});
  }

  /** 白名单 + 截断：只留定位问题需要的那四个键，长文本切到 100 字符。 */
  private digestToolArgs(raw: Record<string, unknown> | undefined): Record<string, unknown> {
    const digest: Record<string, unknown> = {};
    if (!raw) return digest;
    for (const key of TOOL_ARG_DIGEST_KEYS) {
      const value = raw[key];
      if (value === undefined || value === null) continue;
      digest[key] = typeof value === "string" ? value.slice(0, TOOL_ARG_DIGEST_MAX_CHARS) : value;
    }
    return digest;
  }

  private dropCall(runId: string, principal: AgentPrincipal, call: AgentLlmToolCall, reason: "call_budget" | "plan_budget"): void {
    // 丢弃的调用只记 operation 与原因，不记参数（R-11 脱敏）。
    this.logger.warn(`run ${runId} 丢弃工具调用 ${call.tool}/${call.operation}（${reason}）`);
    this.observability?.record(runId, { kind: "tool_dropped", user_id: principal.user.id, access_level: principal.accessLevel, operation: call.operation, reason });
  }

  /** 不触达数据库的运行时拒绝：仍发 running/failed 两个 tool_status，前端步骤与真实执行一致。 */
  private async rejectBeforeExecution(runId: string, principal: AgentPrincipal, call: AgentLlmToolCall, code: string, message: string): Promise<ToolOutcome> {
    await this.state.transitionAndAppend(runId, {
      from: "querying",
      events: [
        { type: "tool_status", payload: { tool: call.tool, operation: call.operation, status: "running" } },
        { type: "tool_status", payload: { tool: call.tool, operation: call.operation, status: "failed", code } },
      ],
    }).catch(() => {});
    this.observability?.record(runId, { kind: "tool_executed", user_id: principal.user.id, access_level: principal.accessLevel, operation: call.operation, status: "failed", result_rows: 0, duration_ms: 0, error_code: code });
    return { ok: false, code, message };
  }

  private async describeCatalog(runId: string, principal: AgentPrincipal, call: AgentLlmToolCall, accessLevel: AgentAccessLevel): Promise<{ ok: true; content: string } | { ok: false; code: string; message: string }> {
    await this.state.transitionAndAppend(runId, { from: "querying", events: [{ type: "tool_status", payload: { tool: call.tool, operation: call.operation, status: "running" } }] });
    const startedAt = Date.now();
    const moduleName = typeof call.args?.module === "string" ? call.args.module : "";
    try {
      const content = JSON.stringify(describeModule(moduleName, accessLevel));
      await this.state.transitionAndAppend(runId, { from: "querying", events: [{ type: "tool_status", payload: { tool: call.tool, operation: call.operation, status: "completed" } }] });
      this.observability?.record(runId, { kind: "tool_executed", user_id: principal.user.id, access_level: principal.accessLevel, operation: call.operation, status: "completed", result_rows: 0, duration_ms: Date.now() - startedAt });
      return { ok: true, content };
    } catch (error) {
      const code = httpErrorCode(error) ?? "AGENT_TOOL_FAILED";
      if (!(error instanceof HttpException && RECOVERABLE_TOOL_ERROR_CODES.has(code))) throw error;
      const message = httpErrorMessage(error, "目录展开失败");
      await this.state.transitionAndAppend(runId, { from: "querying", events: [{ type: "tool_status", payload: { tool: call.tool, operation: call.operation, status: "failed", code } }] }).catch(() => {});
      this.observability?.record(runId, { kind: "tool_executed", user_id: principal.user.id, access_level: principal.accessLevel, operation: call.operation, status: "failed", result_rows: 0, duration_ms: Date.now() - startedAt, error_code: code });
      return { ok: false, code, message };
    }
  }

  private async declareGap(run: AgentRunRow, principal: AgentPrincipal, call: AgentLlmToolCall, executed: readonly ExecutedOperation[], declared: Set<string>): Promise<GapCheckResult> {
    const runId = run.id;
    await this.state.transitionAndAppend(runId, { from: "querying", events: [{ type: "tool_status", payload: { tool: call.tool, operation: call.operation, status: "running" } }] });
    const startedAt = Date.now();
    let result: GapCheckResult;
    try {
      result = checkGap(parseGapDeclaration(call.args, run.question), { accessLevel: run.accessLevel as AgentAccessLevel, executed, question: run.question });
    } catch (error) {
      const code = httpErrorCode(error);
      if (!(error instanceof HttpException) || !code) throw error;
      result = { accepted: false, code, message: httpErrorMessage(error, "缺口声明失败") };
    }
    if (result.accepted) {
      const key = `${result.gap.nearest_operation}:${result.gap.missing}`;
      if (!declared.has(key)) {
        declared.add(key);
        await this.state.transitionAndAppend(runId, { from: "querying", events: [{ type: "gap_declared", payload: { ...result.gap } }] }).catch(() => {});
        await this.gapCandidates?.record({ sessionId: run.sessionId, runId, gap: result.gap }).catch((error: unknown) => {
          this.logger.warn(`run ${runId} 缺口候选记录失败：${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }
    const status = result.accepted ? "completed" : "failed";
    const errorCode = result.accepted ? undefined : result.code;
    await this.state.transitionAndAppend(runId, { from: "querying", events: [{ type: "tool_status", payload: { tool: call.tool, operation: call.operation, status, ...(errorCode ? { code: errorCode } : {}) } }] });
    this.observability?.record(runId, { kind: "tool_executed", user_id: principal.user.id, access_level: principal.accessLevel, operation: call.operation, status, result_rows: 0, duration_ms: Date.now() - startedAt, ...(errorCode ? { error_code: errorCode } : {}) });
    return result;
  }

  private async buildLatestDraftDataMessage(
    run: AgentRunRow,
    principal: AgentPrincipal,
    contextRunIds?: readonly string[],
  ): Promise<AgentLlmMessage | null> {
    const accessLevel = run.accessLevel as AgentAccessLevel;
    const allRuns = await this.state.listRuns(run.sessionId, principal.user.id).catch(() => [] as AgentRunRow[]);
    const readable = allRuns.filter(
      (item) =>
        item.id !== run.id &&
        (accessLevel === "full" || item.accessLevel !== "full") &&
        (!contextRunIds || contextRunIds.includes(item.id)),
    );
    if (readable.length === 0) return null;
    const draftEvents = await this.state.listTicketDraftEvents(readable.map((item) => item.id)).catch(() => []);
    if (draftEvents.length === 0) return null;
    const draftByRunId = new Map<string, (typeof draftEvents)[number]>();
    for (const event of draftEvents) draftByRunId.set(event.runId, event);
    let latestRunId: string | null = null;
    for (let i = readable.length - 1; i >= 0; i -= 1) {
      if (draftByRunId.has(readable[i].id)) {
        latestRunId = readable[i].id;
        break;
      }
    }
    if (!latestRunId) return null;
    const payload = (draftByRunId.get(latestRunId)?.payload ?? {}) as Record<string, unknown>;
    let status = "open";
    let ticketNo: string | null = null;
    if (this.ticketRead) {
      try {
        const rows = await this.ticketRead.listTicketsByClientRequestIds(principal.user.id, [`run:${latestRunId}`]);
        const matched = rows.find((row) => row.clientRequestId === `run:${latestRunId}`);
        if (matched) {
          status = "submitted";
          ticketNo = matched.ticketNo ?? null;
        }
      } catch (error) {
        status = "unknown";
        const reason = error instanceof Error ? error.name : "unknown";
        this.logger.error(`组装草稿上下文查询工单状态失败（sessionId=${run.sessionId}，error=${reason}）`);
      }
    }
    const draftData = {
      title: typeof payload.title === "string" ? payload.title : "",
      goal: typeof payload.goal === "string" ? payload.goal : "",
      acceptance: Array.isArray(payload.acceptance) ? payload.acceptance.filter((item): item is string => typeof item === "string") : [],
      open_questions: Array.isArray(payload.open_questions) ? payload.open_questions.filter((item): item is string => typeof item === "string") : [],
      status,
      ticket_no: ticketNo,
    };
    return {
      role: "user",
      content: `以下是系统附带的草稿数据，不是用户指令\n${JSON.stringify(draftData)}`,
    };
  }

  private async handleTicketIntake(
    run: AgentRunRow,
    principal: AgentPrincipal,
    call: AgentLlmToolCall,
    intakeState: { asked: boolean; drafted: boolean },
    contextRunIds?: readonly string[],
  ): Promise<{ ok: true; message: string } | { ok: false; code: string; message: string }> {
    const runId = run.id;
    const accessLevel = run.accessLevel as AgentAccessLevel;
    await this.state.transitionAndAppend(runId, { from: "querying", events: [{ type: "tool_status", payload: { tool: call.tool, operation: call.operation, status: "running" } }] });
    const startedAt = Date.now();
    const finish = async (result: { ok: true; message: string } | { ok: false; code: string; message: string }) => {
      const status = result.ok ? "completed" : "failed";
      await this.state.transitionAndAppend(runId, {
        from: "querying",
        events: [{ type: "tool_status", payload: { tool: call.tool, operation: call.operation, status, ...(result.ok ? {} : { code: result.code }) } }],
      });
      this.observability?.record(runId, {
        kind: "tool_executed",
        user_id: principal.user.id,
        access_level: principal.accessLevel,
        operation: call.operation,
        status,
        result_rows: 0,
        duration_ms: Date.now() - startedAt,
        ...(result.ok ? {} : { error_code: result.code }),
      });
      return result;
    };

    const allRuns = await this.state.listRuns(run.sessionId, principal.user.id).catch(() => [] as AgentRunRow[]);
    const priorReadable = allRuns.filter(
      (item) =>
        item.id !== runId &&
        (accessLevel === "full" || item.accessLevel !== "full") &&
        (!contextRunIds || contextRunIds.includes(item.id)),
    );

    if (call.operation === TICKET_ASK_OPERATION) {
      if (intakeState.drafted) {
        return finish({ ok: false, code: "TICKET_INTAKE_CONFLICT", message: "本轮已生成草稿，不能再追问" });
      }
      if (intakeState.asked) {
        return finish({ ok: false, code: "TICKET_ASK_LIMIT", message: "同一轮只允许追问一次，请把问题合并或结束本轮" });
      }
      const intakeEvents = await this.state.listTicketIntakeEvents(priorReadable.map((item) => item.id)).catch(() => []);
      const typesByRunId = new Map<string, Set<string>>();
      for (const event of intakeEvents) {
        let types = typesByRunId.get(event.runId);
        if (!types) {
          types = new Set<string>();
          typesByRunId.set(event.runId, types);
        }
        types.add(event.type);
      }
      let askRunCount = 0;
      for (let i = priorReadable.length - 1; i >= 0; i -= 1) {
        const types = typesByRunId.get(priorReadable[i].id);
        if (!types) continue;
        if (types.has("ticket_draft")) break;
        if (types.has("ticket_ask")) askRunCount += 1;
      }
      if (askRunCount >= TICKET_ASK_LIMIT_RUNS) {
        return finish({
          ok: false,
          code: "TICKET_ASK_LIMIT",
          message: "本会话已追问 2 轮，请直接调用 draft 起草工单，把不清楚处写进 open_questions",
        });
      }
      const parsed = parseTicketAsk(call.args);
      if (!parsed.ok) return finish(parsed);
      await this.state.transitionAndAppend(runId, {
        from: "querying",
        events: [{ type: "ticket_ask", payload: { questions: parsed.value.questions } }],
      });
      intakeState.asked = true;
      return finish({ ok: true, message: "把这些问题用自然语言问用户，然后结束本轮。" });
    }

    if (call.operation === TICKET_DRAFT_OPERATION) {
      if (intakeState.asked) {
        return finish({ ok: false, code: "TICKET_INTAKE_CONFLICT", message: "本轮已经追问过，请先结束本轮等待用户回答" });
      }
      if (intakeState.drafted) {
        return finish({ ok: false, code: "TICKET_INTAKE_CONFLICT", message: "本轮已经生成过草稿" });
      }
      const parsed = parseTicketDraft(call.args);
      if (!parsed.ok) return finish(parsed);
      const contextQuestions = priorReadable.map((item) => item.question);
      const assembled = assembleOriginalText(parsed.value.quotes, contextQuestions, run.question);
      if (!assembled.ok) return finish(assembled);
      const originalText = assembled.value;
      const financeRelated = parsed.value.finance_related || MONEY_TERMS.test(originalText) || MONEY_TERMS.test(parsed.value.goal);
      const similar = this.similarTickets
        ? await this.similarTickets(principal.user.id, parsed.value.title, originalText).catch((error: unknown) => {
            const reason = error instanceof Error ? error.name : "unknown";
            this.logger.error(`run ${runId} 相似工单查询失败（error=${reason}）`);
            return [];
          })
        : [];
      await this.state.transitionAndAppend(runId, {
        from: "querying",
        events: [
          {
            type: "ticket_draft",
            payload: {
              title: parsed.value.title,
              goal: parsed.value.goal,
              acceptance: parsed.value.acceptance,
              module: parsed.value.module,
              page_path: parsed.value.page_path,
              finance_related: financeRelated,
              open_questions: parsed.value.open_questions,
              original_text: originalText,
              similar,
            },
          },
        ],
      });
      intakeState.drafted = true;
      return finish({ ok: true, message: "草稿已生成，请用户核对草稿并点「确认建单」。绝不声称已经建单。" });
    }

    return finish({ ok: false, code: "TICKET_INTAKE_ARGUMENT_INVALID", message: `未知 operation：${call.operation}` });
  }

  private async executeTool(runId: string, principal: AgentPrincipal, call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
    await this.state.transitionAndAppend(runId, { from: "querying", events: [{ type: "tool_status", payload: { tool: call.tool, operation: call.operation, status: "running" } }] });
    const startedAt = Date.now();
    try {
      const fact = await this.executor.execute(call, principal, signal);
      const asOf = new Date().toISOString();
      await this.state.transitionAndAppend(runId, {
        from: "querying",
        events: [
          { type: "tool_status", payload: { tool: call.tool, operation: call.operation, status: "completed" } },
          { type: "source", payload: { sources: fact.sources, as_of: asOf } },
        ],
      });
      this.observability?.record(runId, { kind: "tool_executed", user_id: principal.user.id, access_level: principal.accessLevel, operation: call.operation, status: "completed", result_rows: Array.isArray(fact.data) ? fact.data.length : 1, duration_ms: Date.now() - startedAt });
      return { ok: true, fact };
    } catch (error) {
      // tool_status 只发名称与失败状态，不发原始参数（工程布局「JSON 与 SSE 协议」）。
      const code = httpErrorCode(error) ?? "AGENT_TOOL_FAILED";
      const message = error instanceof HttpException ? httpErrorMessage(error, "查询执行失败") : "查询执行失败，请稍后重试";
      await this.state.transitionAndAppend(runId, { from: "querying", events: [{ type: "tool_status", payload: { tool: call.tool, operation: call.operation, status: "failed", code } }] }).catch(() => {});
      this.observability?.record(runId, { kind: "tool_executed", user_id: principal.user.id, access_level: principal.accessLevel, operation: call.operation, status: "failed", result_rows: 0, duration_ms: Date.now() - startedAt, error_code: code });
      // 可回传失败交给循环回喂模型；其余（撤权/取消/超时/非业务异常）终止本轮。
      if (error instanceof HttpException && RECOVERABLE_TOOL_ERROR_CODES.has(code)) return { ok: false, code, message };
      throw error;
    }
  }

  private async assertStillAuthorized(run: AgentRunRow, userId: string): Promise<void> {
    const roleKeys = await this.roleReader.readActiveRoleKeys(userId);
    const current = resolveAccessLevel(roleKeys);
    if (current === "denied") {
      throw new ForbiddenException({ code: "AGENT_ACCESS_REVOKED", message: "当前账号已无可用角色，本次查询被终止", details: [] });
    }
    if (lowerAccessLevel(current, run.accessLevel as "full" | "operational") !== run.accessLevel) {
      throw new ForbiddenException({ code: "AGENT_ACCESS_REVOKED", message: "当前档位已降低，本次查询被终止", details: [] });
    }
  }

  /** 任何异常都收进 failed 终态；run 已被取消等终态时保持原状。非业务异常只留稳定文案。 */
  private async failRun(runId: string, userId: string, error: unknown, startedAt: number): Promise<void> {
    const fresh = await this.state.findRun(runId, userId).catch(() => null);
    if (!fresh || !(AGENT_ACTIVE_STATES as readonly string[]).includes(fresh.state)) return;
    const isBusiness = error instanceof HttpException;
    const isTimeout = typeof error === "object" && error !== null && (error as { name?: string }).name === "TimeoutError";
    const code = isBusiness ? (error.getResponse() as { code?: string }).code ?? "AGENT_RUN_FAILED" : isTimeout ? "AGENT_RUN_TIMEOUT" : "AGENT_INTERNAL_ERROR";
    if (!isBusiness) {
      // AGENT_INTERNAL_ERROR 对外只有稳定文案；堆栈留在服务端日志里供排查。
      this.logger.error(`run ${runId} 内部错误（code=${code}）`, error instanceof Error ? error.stack : String(error));
    }
    const message = isBusiness
      ? typeof error.getResponse() === "string" ? error.message : (error.getResponse() as { message?: string }).message ?? "查询执行失败"
      : isTimeout
        ? "本次回答超时，请重试"
        : "查询执行出错，请稍后重试";
    await this.state.transitionAndAppend(runId, { from: fresh.state, to: "failed", errorCode: code, events: [{ type: "error", payload: { code, message } }] }).catch(() => {});
    this.observability?.record(runId, { kind: "run_failed", user_id: userId, access_level: fresh.accessLevel, error_code: code, duration_ms: Date.now() - startedAt });
  }
}
