import { BadRequestException, Body, ConflictException, Controller, Delete, ForbiddenException, Get, HttpCode, HttpException, HttpStatus, Logger, NotFoundException, Optional, Param, ParseUUIDPipe, Patch, Post, Req, Res, UnauthorizedException, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { AuthenticationGuard } from "../../platform/authorization/authentication.guard";
import { resolveDisplayStatus } from "../agent-tickets/display-status";
import { TicketIntakeReadService, type TicketLookupRow } from "../agent-tickets/ticket-intake-read.service";
import { AgentStateManager, AgentStateTransitionError } from "./state-manager";
import { CreateRunDto, UpdateSessionDto } from "./business-query-agent.dto";
import { AgentOrchestrator } from "./agent-orchestrator";
import { ConcurrencyGate } from "./concurrency-gate";
import { StreamTransport } from "./stream-transport";
import { AgentObservability } from "./observability";
import { QueryPermissionGuard, type AgentAuthenticatedRequest, type AgentPrincipal } from "./query-permission.guard";

/**
 * 业务查询 Agent 的 6 条路由（工程布局「JSON 与 SSE 协议」）。
 * 全部先过 AuthenticationGuard（登录）再过 QueryPermissionGuard（两档数据档位）；
 * 归属校验以 userId + 资源 ID 双条件查询，他人资源一律 404（不泄露存在性）。
 */
@Controller("business-query")
@UseGuards(AuthenticationGuard, QueryPermissionGuard)
export class BusinessQueryAgentController {
  /** runId → AbortController：cancel 时中断本进程编排（多副本部署前不共享）。 */
  private readonly aborts = new Map<string, AbortController>();
  private readonly logger = new Logger("business-query-agent");

  constructor(
    private readonly state: AgentStateManager,
    private readonly orchestrator: AgentOrchestrator,
    private readonly transport: StreamTransport,
    private readonly gate: ConcurrencyGate,
    private readonly observability: AgentObservability,
    @Optional() private readonly ticketRead?: TicketIntakeReadService,
  ) {}

  @Post("sessions")
  @HttpCode(201)
  async createSession(@Req() request: AgentAuthenticatedRequest) {
    const principal = requirePrincipal(request);
    const session = await this.state.createSession(principal.user.id);
    return { data: { session_id: session.id }, meta: {} };
  }

  @Get("sessions")
  async listSessions(@Req() request: AgentAuthenticatedRequest) {
    const principal = requirePrincipal(request);
    const sessions = await this.state.listSessions(principal.user.id);
    const hidden = principal.accessLevel === "full" ? new Set<string>() : await this.state.sessionIdsWithFullRuns(principal.user.id);
    const needsFallback = sessions.slice(0, 20).filter((session) => !hidden.has(session.id) && !session.title?.trim()).map((session) => session.id);
    const firstQuestions = await this.state.firstQuestionsBySession(principal.user.id, needsFallback);
    return {
      data: {
        sessions: sessions.map((session) => {
          const isHidden = hidden.has(session.id);
          const title = isHidden ? null : session.title;
          const displayTitle = isHidden ? null : (title?.trim() ? title : (firstQuestions.get(session.id) ?? null));
          return {
            session_id: session.id,
            title,
            display_title: displayTitle,
            created_at: session.createdAt,
            updated_at: session.updatedAt,
          };
        }),
      },
      meta: {},
    };
  }

  @Patch("sessions/:id")
  async renameSession(@Param("id", ParseUUIDPipe) sessionId: string, @Body() dto: UpdateSessionDto, @Req() request: AgentAuthenticatedRequest) {
    const principal = requirePrincipal(request);
    const session = await this.requireSession(sessionId, principal.user.id);
    await this.state.renameSession(sessionId, principal.user.id, dto.title, session.updatedAt);
    return { data: { session_id: sessionId, title: dto.title }, meta: {} };
  }

  @Delete("sessions/:id")
  async deleteSession(@Param("id", ParseUUIDPipe) sessionId: string, @Req() request: AgentAuthenticatedRequest) {
    const principal = requirePrincipal(request);
    const session = await this.requireSession(sessionId, principal.user.id);
    if (await this.state.hasActiveRunInSession(sessionId, principal.user.id)) {
      throw new ConflictException({ code: "RUN_IN_PROGRESS", message: "这个会话还有正在进行的查询，请等待完成或取消后再删除", details: [] });
    }
    await this.state.deleteSession(sessionId, principal.user.id, session.updatedAt);
    return { data: { session_id: sessionId }, meta: {} };
  }

  /** 会话快照：刷新页恢复用。旧 full run 在降权后的档位下不可见，也不可读。 */
  @Get("sessions/:id")
  async sessionSnapshot(@Param("id", ParseUUIDPipe) sessionId: string, @Req() request: AgentAuthenticatedRequest) {
    const principal = requirePrincipal(request);
    await this.requireSession(sessionId, principal.user.id);
    const runs = await this.state.listRuns(sessionId, principal.user.id);
    const visible = runs.filter((run) => isReadableAt(principal, run));
    const draftEvents = await this.state.listTicketDraftEvents(visible.map((run) => run.id));
    const draftByRunId = new Map<string, (typeof draftEvents)[number]>();
    let latestDraftRunCreatedAt: number | null = null;
    const runCreatedAtById = new Map(visible.map((run) => [run.id, run.createdAt.getTime()]));
    for (const event of draftEvents) {
      draftByRunId.set(event.runId, event);
      const createdAt = runCreatedAtById.get(event.runId) ?? 0;
      if (latestDraftRunCreatedAt === null || createdAt > latestDraftRunCreatedAt) {
        latestDraftRunCreatedAt = createdAt;
      }
    }
    const draftRunIds = [...draftByRunId.keys()];
    let tickets: TicketLookupRow[] = [];
    let ticketLookupFailed = false;
    if (draftRunIds.length > 0 && this.ticketRead) {
      try {
        tickets = await this.ticketRead.listTicketsByClientRequestIds(
          principal.user.id,
          draftRunIds.map((id) => `run:${id}`),
        );
      } catch (error) {
        ticketLookupFailed = true;
        const reason = error instanceof Error ? error.name : "unknown";
        this.logger.error(`快照查询工单状态失败（sessionId=${sessionId}，draftCount=${draftRunIds.length}，error=${reason}）`);
      }
    }
    const ticketByKey = new Map(tickets.map((ticket) => [ticket.clientRequestId, ticket]));
    const data = [];
    for (const run of visible) {
      const events = await this.state.eventsAfter(run.id, 0);
      const deltas = events.filter((event) => event.type === "answer_delta").map((event) => String((event.payload as { text?: unknown }).text ?? ""));
      const sources = events.filter((event) => event.type === "source").flatMap((event) => (event.payload as { sources?: unknown[] }).sources ?? []);
      const draftEvent = draftByRunId.get(run.id);
      let ticketDraft: Record<string, unknown> | null = null;
      if (draftEvent) {
        const matched = ticketLookupFailed ? undefined : ticketByKey.get(`run:${run.id}`);
        const isSuperseded = !ticketLookupFailed && !matched && latestDraftRunCreatedAt !== null && run.createdAt.getTime() < latestDraftRunCreatedAt;
        const status = ticketLookupFailed ? "unknown" : matched ? "submitted" : isSuperseded ? "superseded" : "open";
        ticketDraft = {
          ...(draftEvent.payload as Record<string, unknown>),
          status,
          ticket: matched
            ? {
                id: matched.id,
                ticket_no: matched.ticketNo,
                title: matched.title,
                display_status: resolveDisplayStatus({
                  execState: matched.execState,
                  execSnapshot: matched.execSnapshot,
                  cancelledAt: matched.cancelledAt,
                  acceptedAt: matched.acceptedAt,
                  revertedByTicketNo: matched.revertedByTicketNo,
                }).display_status,
              }
            : null,
        };
      }
      data.push({
        run_id: run.id,
        state: run.state,
        question: run.question,
        answer: run.answer ?? deltas.join(""),
        sources,
        ticket_draft: ticketDraft,
        latest_seq: events.length ? events[events.length - 1].seq : 1,
        error_code: run.errorCode,
        access_level: run.accessLevel,
        created_at: run.createdAt,
      });
    }
    return { data: { session_id: sessionId, runs: data }, meta: {} };
  }

  @Post("sessions/:id/runs")
  @HttpCode(202)
  async createRun(@Param("id", ParseUUIDPipe) sessionId: string, @Body() dto: CreateRunDto, @Req() request: AgentAuthenticatedRequest, @Res({ passthrough: true }) response: Response) {
    const principal = requirePrincipal(request);
    await this.requireSession(sessionId, principal.user.id);

    // 幂等：同键同问题返回原 run；同键不同问题 409；已降权的旧 full run 返回权限错误（模块设计）。
    const existing = await this.state.findRunByIdempotencyKey(sessionId, dto.client_message_id);
    if (existing) {
      if (existing.question !== dto.question) {
        throw new ConflictException({ code: "IDEMPOTENCY_CONFLICT", message: "相同幂等键对应了不同的问题，请换一个新的 client_message_id", details: [] });
      }
      if (!isReadableAt(principal, existing)) {
        throw new ForbiddenException({ code: "AGENT_ACCESS_REVOKED", message: "当前档位已无法读取该回答", details: [] });
      }
      this.observability.record(existing.id, { kind: "run_replayed", user_id: principal.user.id });
      return { data: { run_id: existing.id, state: existing.state }, meta: {} };
    }
    if (await this.state.hasActiveRun(principal.user.id)) {
      throw new ConflictException({ code: "RUN_IN_PROGRESS", message: "你已有一个正在进行的查询，请等待完成或取消后再提问", details: [] });
    }

    if (dto.context_run_ids?.length) {
      const own = new Set((await this.state.listRuns(sessionId, principal.user.id)).map((run) => run.id));
      if (dto.context_run_ids.some((id) => !own.has(id))) {
        throw new BadRequestException({ code: "AGENT_CONTEXT_INVALID", message: "上下文轮次不属于当前会话", details: [] });
      }
    }

    // 进程内许可（R-8）：无空位 429 + Retry-After，不建 run、不排队。
    const permit = this.gate.tryAcquire(principal.user.id);
    if (!permit) {
      this.observability.record(`gate:${principal.user.id}`, { kind: "gate_denied", user_id: principal.user.id, active_runs: this.gate.activeCount });
      response.setHeader("Retry-After", "3");
      throw new HttpException({ code: "AGENT_BUSY", message: "当前使用业务查询的人较多，请稍后重试", details: [] }, HttpStatus.TOO_MANY_REQUESTS);
    }

    try {
      let run;
      try {
        run = await this.state.createRun({ sessionId, userId: principal.user.id, clientMessageId: dto.client_message_id, question: dto.question, accessLevel: principal.accessLevel });
      } catch (error) {
        // 部分唯一索引（单用户单活动 run）是并发竞态的最后闸门，撞上即按忙碌处理。
        if (isUniqueViolation(error)) throw new ConflictException({ code: "RUN_IN_PROGRESS", message: "你已有一个正在进行的查询，请等待完成或取消后再提问", details: [] });
        throw error;
      }

      const abort = new AbortController();
      this.aborts.set(run.id, abort);
      this.observability.record(run.id, { kind: "run_created", user_id: principal.user.id, access_level: principal.accessLevel });
      // 许可由编排器 finally 释放；启动前的任何失败走下面的 catch 释放，两条路只释放一次。
      void this.orchestrator.run(run, principal, abort.signal, dto.context_run_ids).finally(() => {
        this.aborts.delete(run.id);
        permit.release();
      });
      return { data: { run_id: run.id, state: run.state }, meta: {} };
    } catch (error) {
      permit.release();
      throw error;
    }
  }

  /** SSE：归属与档位在此校验（401/403/404 仍走 JSON 错误信封），流由 transport 接管响应。 */
  @Get("runs/:id/events")
  async subscribe(@Param("id", ParseUUIDPipe) runId: string, @Req() request: AgentAuthenticatedRequest, @Res() response: Response) {
    const principal = requirePrincipal(request);
    const run = await this.state.findRun(runId, principal.user.id);
    if (!run) throw new NotFoundException({ code: "AGENT_RUN_NOT_FOUND", message: "查询不存在", details: [] });
    if (!isReadableAt(principal, run)) {
      throw new ForbiddenException({ code: "AGENT_ACCESS_REVOKED", message: "当前档位已无法读取该回答", details: [] });
    }
    const afterSeq = parseLastEventId(request.headers["last-event-id"], runId);
    await this.transport.follow(response, run, afterSeq);
  }

  @Post("runs/:id/cancel")
  async cancel(@Param("id", ParseUUIDPipe) runId: string, @Req() request: AgentAuthenticatedRequest) {
    const principal = requirePrincipal(request);
    let run;
    try {
      run = await this.state.cancel(runId, principal.user.id);
    } catch (error) {
      // 与「正常完成」竞争时条件更新失败：回读当前状态返回，取消一个已完成的 run 是无害的。
      if (!(error instanceof AgentStateTransitionError)) throw error;
      run = await this.state.findRun(runId, principal.user.id);
    }
    if (!run) throw new NotFoundException({ code: "AGENT_RUN_NOT_FOUND", message: "查询不存在", details: [] });
    this.aborts.get(runId)?.abort();
    this.observability.record(runId, { kind: "run_cancelled", user_id: principal.user.id, access_level: principal.accessLevel });
    return { data: { state: run.state }, meta: {} };
  }

  private async requireSession(sessionId: string, userId: string) {
    const session = await this.state.findSession(sessionId, userId);
    if (!session) throw new NotFoundException({ code: "AGENT_SESSION_NOT_FOUND", message: "会话不存在", details: [] });
    return session;
  }
}

function requirePrincipal(request: AgentAuthenticatedRequest): AgentPrincipal {
  if (!request.agentPrincipal) throw new UnauthorizedException();
  return request.agentPrincipal;
}

/** 运行内容对当前档位是否可读：创建时 full 的 run，在降权后的 operational 档位下一律不可读。 */
function isReadableAt(principal: AgentPrincipal, run: { accessLevel: string }): boolean {
  return principal.accessLevel === "full" || run.accessLevel !== "full";
}

/** `Last-Event-ID` 形如 `<runId>:<seq>`：只决定重放起点，且必须匹配当前 run（模块设计）。 */
function parseLastEventId(raw: unknown, runId: string): number {
  if (raw === undefined) return 0;
  const [idPart, seqPart] = String(raw).split(":");
  if (idPart !== runId) throw new BadRequestException({ code: "AGENT_LAST_EVENT_ID_INVALID", message: "Last-Event-ID 与当前查询不匹配", details: [] });
  const seq = Number(seqPart);
  if (!Number.isInteger(seq) || seq < 0) throw new BadRequestException({ code: "AGENT_LAST_EVENT_ID_INVALID", message: "Last-Event-ID 的序号必须是非负整数", details: [] });
  return seq;
}

function isUniqueViolation(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "P2002");
}
