import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma } from "@prisma/client";
import { AttachmentsService } from "../../platform/attachments/attachments.service";
import { AuditService } from "../../platform/audit/audit.service";
import type { CurrentUser } from "../../platform/auth/auth.service";
import { resolveAccessLevel } from "../../platform/authorization/agent-access-level";
import { PrismaService } from "../../platform/database/prisma.service";
import { resolveDisplayStatus } from "./display-status";
import { formatTicketBrief, normalizePagePath } from "./ticket-intake-utils";
import { TicketCommandsService } from "./ticket-commands.service";
import { TicketEventsService } from "./ticket-events.service";
import { TicketNotificationsService } from "./ticket-notifications.service";
import {
  FEEDBACK_COMMAND_TYPES,
  UNSETTLED_COMMAND_STATES,
  isTicketActionRequired,
  resolveAvailableActions,
  resolveTicketPermissions,
  resolveTicketReadLevel,
  resolveTicketVisibility,
  type TicketReadLevel,
} from "./ticket-policy";
import { TICKET_CLOCK, TicketProjectionService } from "./ticket-projection.service";
import type {
  AcceptTicketDto,
  AppendMessageDto,
  CreateTicketDto,
  CreateTicketFromDraftDto,
  EditTicketDto,
  ListTicketsQueryDto,
  TicketActionDto,
} from "./tickets.dto";

const PREVIEW_MAX_AGE_MS = 15 * 60_000;
const FINISHED_REVERT_STATES = ["done", "failed", "rolled_back"];
const SINGLE_PENDING_ACTIONS = new Set([
  "cancel",
  "kill",
  "continue",
  "retry",
  "redeploy",
  "revert_preview",
]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

type CursorPayload = {
  updated_at: string;
  id: string;
};

type AttachmentItem = {
  id: string;
  file_name: string;
  mime_type: string;
  file_size: string;
};

type TicketRow = {
  id: string;
  botTicketId: string | null;
  ticketNo: string | null;
  source: string;
  requesterId: string | null;
  title: string;
  originalText: string;
  brief: string | null;
  module: string | null;
  pagePath: string | null;
  visibility: string;
  clientRequestId: string | null;
  execState: string | null;
  execSnapshot: Prisma.JsonValue | null;
  lastSeq: number;
  liveRelease: string | null;
  liveAt: Date | null;
  acceptedAt: Date | null;
  acceptedBy: string | null;
  acceptanceKind: string | null;
  cancelledAt: Date | null;
  revertOfTicketId: string | null;
  revertedByTicketNo: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function defaultTitle(text: string, fallback?: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (firstLine.length > 0) return firstLine.slice(0, 40);
  return (fallback ?? "工单").slice(0, 40);
}

function dedupIds(ids?: string[]): string[] {
  if (!ids || ids.length === 0) return [];
  return [...new Set(ids)].sort();
}

function dedupIdsPreserveOrder(ids?: string[]): string[] {
  if (!ids || ids.length === 0) return [];
  return [...new Set(ids)];
}

function sameIdSet(a: string[], b: string[]): boolean {
  const sa = dedupIds(a);
  const sb = dedupIds(b);
  if (sa.length !== sb.length) return false;
  return sa.every((id, index) => id === sb[index]);
}

function escapeLikePattern(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function encodeCursor(updatedAt: Date, id: string): string {
  const payload: CursorPayload = { updated_at: updatedAt.toISOString(), id };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(raw?: string): { updatedAt: Date; id: string } | null {
  if (!raw) return null;
  if (!BASE64URL_RE.test(raw)) {
    throw new BadRequestException({ code: "INVALID_CURSOR", message: "分页游标无效" });
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<CursorPayload>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof parsed.updated_at !== "string" ||
      typeof parsed.id !== "string" ||
      !UUID_RE.test(parsed.id)
    ) {
      throw new Error("invalid");
    }
    const updatedAt = new Date(parsed.updated_at);
    if (Number.isNaN(updatedAt.getTime())) {
      throw new Error("invalid");
    }
    return { updatedAt, id: parsed.id };
  } catch {
    throw new BadRequestException({ code: "INVALID_CURSOR", message: "分页游标无效" });
  }
}

function redactSnapshot(snapshot: unknown): Record<string, unknown> | null {
  const root = asRecord(snapshot);
  if (!root) return null;
  const result: Record<string, unknown> = {};
  if (typeof root.state === "string") result.state = root.state;
  if (typeof root.turns_count === "number") result.turns_count = root.turns_count;
  if (typeof root.created_at === "string") result.created_at = root.created_at;
  if (typeof root.updated_at === "string") result.updated_at = root.updated_at;
  const deploy = asRecord(root.deploy);
  if (deploy) {
    result.deploy = {
      ok: typeof deploy.ok === "boolean" ? deploy.ok : null,
      rolled_back: typeof deploy.rolled_back === "boolean" ? deploy.rolled_back : null,
      release: typeof deploy.release === "string" ? deploy.release : null,
      at: typeof deploy.at === "string" ? deploy.at : null,
    };
  }
  const watch = asRecord(root.watch);
  if (watch) {
    result.watch = {
      asked_at: typeof watch.asked_at === "string" ? watch.asked_at : null,
      decided: watch.decided ?? null,
    };
  }
  return result;
}

function redactCommandData(type: string, raw: unknown): Record<string, unknown> | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  if (type === "revert_preview") {
    return {
      main_sha: typeof obj.main_sha === "string" ? obj.main_sha : null,
      touches_database: typeof obj.touches_database === "boolean" ? obj.touches_database : null,
      already_reverted_by: obj.already_reverted_by ?? null,
    };
  }
  return null;
}

function readCommandResult(cmd: { type: string; state: string; result: Prisma.JsonValue | null }, redacted: boolean) {
  const result = asRecord(cmd.result);
  const code = typeof result?.code === "string" ? result.code : null;
  const message = redacted ? null : (typeof result?.message === "string" ? result.message : null);
  const ticketNo = typeof result?.ticket_no === "string" ? result.ticket_no : null;
  const data = redacted
    ? redactCommandData(cmd.type, result?.data)
    : (asRecord(result?.data) ?? null);
  return {
    status: cmd.state,
    ticket_no: ticketNo,
    code,
    message,
    data,
  };
}

function extractPayloadAttachmentIds(payload: unknown): string[] {
  const obj = asRecord(payload);
  const items = obj && Array.isArray(obj.attachments) ? obj.attachments : [];
  const ids: string[] = [];
  for (const item of items) {
    const rec = asRecord(item);
    if (rec && typeof rec.id === "string") ids.push(rec.id);
  }
  return dedupIds(ids);
}

@Injectable()
export class TicketsService {
  private readonly clock: () => Date;

  constructor(
    private readonly prisma: PrismaService,
    private readonly projection: TicketProjectionService,
    private readonly commands: TicketCommandsService,
    private readonly events: TicketEventsService,
    private readonly notifications: TicketNotificationsService,
    private readonly audit: AuditService,
    private readonly attachments: AttachmentsService,
    @Optional() private readonly config?: ConfigService,
    @Optional() @Inject(TICKET_CLOCK) clock?: () => Date,
  ) {
    this.clock = clock ?? (() => new Date());
  }

  now(): Date {
    return this.clock();
  }

  isEnabled(): boolean {
    const raw =
      process.env.AGENT_TICKETS_ENABLED !== undefined
        ? process.env.AGENT_TICKETS_ENABLED
        : this.config?.get<string>("AGENT_TICKETS_ENABLED");
    return raw === "true";
  }

  private assertEnabled(): void {
    if (!this.isEnabled()) {
      throw new ServiceUnavailableException({
        code: "AGENT_TICKETS_DISABLED",
        message: "工单功能当前已关闭",
      });
    }
  }

  async readActiveRoleKeys(
    userId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<string[]> {
    const rows = await db.userRole.findMany({
      where: {
        userId,
        user: { isActive: true, deletedAt: null },
        role: { deletedAt: null },
      },
      select: { role: { select: { key: true } } },
    });
    const keys = rows.map((row) => row.role.key);
    if (keys.length === 0) {
      throw new ForbiddenException({
        code: "AGENT_TICKETS_FORBIDDEN",
        message: "当前账号没有可用角色",
      });
    }
    return keys;
  }

  private async loadUserDisplayNames(
    userIds: Array<string | null | undefined>,
  ): Promise<Map<string, string>> {
    const uniqueIds = [...new Set(userIds.filter((id): id is string => typeof id === "string" && id.length > 0))];
    const map = new Map<string, string>();
    if (uniqueIds.length === 0) return map;
    const rows = await this.prisma.user.findMany({
      where: { id: { in: uniqueIds } },
      select: { id: true, displayName: true },
    });
    for (const row of rows) {
      map.set(row.id, row.displayName);
    }
    return map;
  }

  private async validateOwnedAttachments(
    db: Prisma.TransactionClient | PrismaService,
    userId: string,
    attachmentIds?: string[],
  ): Promise<Array<{ id: string; fileName: string }>> {
    const ids = dedupIdsPreserveOrder(attachmentIds);
    if (ids.length === 0) return [];
    const rows = await db.attachment.findMany({
      where: {
        id: { in: ids },
        deletedAt: null,
        createdBy: userId,
      },
      select: { id: true, fileName: true },
    });
    if (rows.length !== ids.length) {
      throw new BadRequestException({
        code: "INVALID_ATTACHMENT",
        message: "附件不存在、已删除或不属于当前用户",
      });
    }
    return ids.map((id) => {
      const row = rows.find((item) => item.id === id)!;
      return { id: row.id, fileName: row.fileName };
    });
  }

  private formatListItem(
    ticket: TicketRow,
    roleKeys: string[],
    userId: string,
    userNames: Map<string, string>,
  ) {
    const isRequester = ticket.requesterId === userId;
    const readLevel = resolveTicketReadLevel(roleKeys, isRequester, ticket.visibility);
    const display = resolveDisplayStatus({
      execState: ticket.execState,
      execSnapshot: ticket.execSnapshot,
      cancelledAt: ticket.cancelledAt,
      acceptedAt: ticket.acceptedAt,
      revertedByTicketNo: ticket.revertedByTicketNo,
    });
    const redacted = readLevel === "redacted";
    return {
      id: ticket.id,
      ticket_no: ticket.ticketNo,
      source: ticket.source,
      requester_id: ticket.requesterId,
      requester_name: ticket.requesterId ? (userNames.get(ticket.requesterId) ?? null) : null,
      accepted_by_name: ticket.acceptedBy ? (userNames.get(ticket.acceptedBy) ?? null) : null,
      title: redacted ? "财务工单" : ticket.title,
      module: ticket.module,
      page_path: redacted ? null : ticket.pagePath,
      visibility: ticket.visibility,
      redacted,
      exec_state: ticket.execState,
      display_status: display.display_status,
      display_label: display.label,
      reverted_by_ticket_no: ticket.revertedByTicketNo,
      revert_of_ticket_id: ticket.revertOfTicketId,
      created_at: ticket.createdAt.toISOString(),
      updated_at: ticket.updatedAt.toISOString(),
    };
  }

  private async matchExistingCreate(
    userId: string,
    dto: CreateTicketDto,
    title: string,
    visibility: string,
    attachmentIds: string[],
  ) {
    const existing = await this.prisma.agentTicket.findFirst({
      where: { requesterId: userId, clientRequestId: dto.client_request_id },
    });
    if (!existing) return null;
    const cmd = await this.prisma.agentTicketCommand.findFirst({
      where: { ticketId: existing.id, type: "submit" },
      orderBy: { queueNo: "asc" },
      select: { id: true, payload: true },
    });
    const existingAttachmentIds = extractPayloadAttachmentIds(cmd?.payload);
    const sameContent =
      existing.originalText === dto.text &&
      existing.title === title &&
      (existing.module ?? null) === (dto.module ?? null) &&
      (existing.pagePath ?? null) === (dto.page_path ?? null) &&
      existing.visibility === visibility &&
      sameIdSet(existingAttachmentIds, attachmentIds);
    if (!sameContent) {
      throw new ConflictException({
        code: "IDEMPOTENCY_CONFLICT",
        message: "相同幂等键的请求内容不一致",
      });
    }
    return {
      id: existing.id,
      ticket_no: existing.ticketNo,
      command_id: cmd?.id ?? null,
      visibility: existing.visibility,
      title: existing.title,
      display_status: resolveDisplayStatus({
        execState: existing.execState,
        execSnapshot: existing.execSnapshot,
        cancelledAt: existing.cancelledAt,
        acceptedAt: existing.acceptedAt,
        revertedByTicketNo: existing.revertedByTicketNo,
      }).display_status,
    };
  }

  async createTicket(user: CurrentUser, dto: CreateTicketDto) {
    this.assertEnabled();
    await this.readActiveRoleKeys(user.id);
    const title = dto.title?.trim() ? dto.title.trim().slice(0, 120) : defaultTitle(dto.text);
    const visibility = resolveTicketVisibility({
      financeRelated: dto.finance_related,
      module: dto.module,
      pagePath: dto.page_path,
    });
    const attachmentIds = dedupIds(dto.attachment_ids);
    const orderedAttachmentIds = dedupIdsPreserveOrder(dto.attachment_ids);

    const existing = await this.matchExistingCreate(user.id, dto, title, visibility, attachmentIds);
    if (existing) return existing;

    const now = this.now();
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const ownedAttachments = await this.validateOwnedAttachments(tx, user.id, orderedAttachmentIds);
        const ticket = await tx.agentTicket.create({
          data: {
            source: "web",
            requesterId: user.id,
            title,
            originalText: dto.text,
            module: dto.module ?? null,
            pagePath: dto.page_path ?? null,
            visibility,
            clientRequestId: dto.client_request_id,
            createdAt: now,
            updatedAt: now,
          },
        });
        if (ownedAttachments.length > 0) {
          await tx.attachmentLink.createMany({
            data: ownedAttachments.map((att, index) => ({
              attachmentId: att.id,
              entityType: "agent_ticket",
              entityId: ticket.id,
              createdBy: user.id,
              updatedBy: user.id,
              createdAt: new Date(now.getTime() + index),
              updatedAt: new Date(now.getTime() + index),
            })),
          });
        }
        const cmd = await tx.agentTicketCommand.create({
          data: {
            ticketId: ticket.id,
            type: "submit",
            actorId: user.id,
            clientRequestId: dto.client_request_id,
            payload: {
              text: dto.text,
              title,
              page_path: dto.page_path ?? null,
              attachments: ownedAttachments.map((att) => ({ id: att.id, file_name: att.fileName })),
            },
            createdAt: now,
            updatedAt: now,
          },
        });
        await this.audit.record(
          "agent_ticket.create",
          "agent_ticket",
          user.id,
          ticket.id,
          {
            client_request_id: dto.client_request_id,
            command_id: cmd.id,
            visibility,
            module: dto.module ?? null,
            attachment_count: ownedAttachments.length,
          },
          tx,
        );
        return {
          id: ticket.id,
          ticket_no: ticket.ticketNo,
          command_id: cmd.id,
          visibility: ticket.visibility,
          title: ticket.title,
          display_status: "queued",
        };
      });
      this.commands.notifyCommandAvailable();
      this.events.emitChanged();
      return created;
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const retried = await this.matchExistingCreate(user.id, dto, title, visibility, attachmentIds);
        if (retried) return retried;
      }
      throw error;
    }
  }

  private async findExistingFromDraft(userId: string, clientRequestId: string) {
    const existing = await this.prisma.agentTicket.findFirst({
      where: { requesterId: userId, clientRequestId },
    });
    if (!existing) return null;
    const cmd = await this.prisma.agentTicketCommand.findFirst({
      where: { ticketId: existing.id, type: "submit" },
      orderBy: { queueNo: "asc" },
      select: { id: true },
    });
    return {
      id: existing.id,
      ticket_no: existing.ticketNo,
      command_id: cmd?.id ?? null,
      visibility: existing.visibility,
      title: existing.title,
      display_status: resolveDisplayStatus({
        execState: existing.execState,
        execSnapshot: existing.execSnapshot,
        cancelledAt: existing.cancelledAt,
        acceptedAt: existing.acceptedAt,
        revertedByTicketNo: existing.revertedByTicketNo,
      }).display_status,
      already_submitted: true,
    };
  }

  async createTicketFromDraft(user: CurrentUser, dto: CreateTicketFromDraftDto) {
    this.assertEnabled();
    const roleKeys = await this.readActiveRoleKeys(user.id);
    const accessLevel = resolveAccessLevel(roleKeys);

    const run = await this.prisma.agentRun.findFirst({
      where: { id: dto.run_id, userId: user.id },
      select: { id: true, sessionId: true, createdAt: true, accessLevel: true },
    });
    if (!run || (run.accessLevel === "full" && accessLevel !== "full")) {
      throw new NotFoundException({ code: "DRAFT_NOT_FOUND", message: "草稿不存在" });
    }
    const draftEvent = await this.prisma.agentRunEvent.findFirst({
      where: { runId: run.id, type: "ticket_draft" },
      orderBy: { seq: "desc" },
      select: { id: true, payload: true, createdAt: true },
    });
    if (!draftEvent) {
      throw new NotFoundException({ code: "DRAFT_NOT_FOUND", message: "草稿不存在" });
    }

    const clientRequestId = `run:${run.id}`;
    const existing = await this.findExistingFromDraft(user.id, clientRequestId);
    if (existing) return existing;

    let newerRunIds: string[];
    if (dto.context_run_ids !== undefined) {
      const uniqueContextIds = [...new Set(dto.context_run_ids)];
      if (uniqueContextIds.length === 0 || !uniqueContextIds.includes(run.id)) {
        throw new BadRequestException({ code: "CONTEXT_INVALID", message: "上下文轮次无效" });
      }
      const contextRuns = await this.prisma.agentRun.findMany({
        where: {
          sessionId: run.sessionId,
          userId: user.id,
          id: { in: uniqueContextIds },
        },
        select: { id: true, createdAt: true, accessLevel: true },
      });
      if (contextRuns.length !== uniqueContextIds.length) {
        throw new BadRequestException({ code: "CONTEXT_INVALID", message: "上下文轮次无效" });
      }
      newerRunIds = contextRuns
        .filter(
          (item) =>
            item.id !== run.id &&
            item.createdAt > run.createdAt &&
            (accessLevel === "full" || item.accessLevel !== "full"),
        )
        .map((item) => item.id);
    } else {
      const newerRuns = await this.prisma.agentRun.findMany({
        where: {
          sessionId: run.sessionId,
          userId: user.id,
          id: { not: run.id },
          createdAt: { gt: run.createdAt },
          ...(accessLevel === "full" ? {} : { accessLevel: { not: "full" } }),
        },
        select: { id: true },
      });
      newerRunIds = newerRuns.map((item) => item.id);
    }
    if (newerRunIds.length > 0) {
      const newerDraft = await this.prisma.agentRunEvent.findFirst({
        where: {
          type: "ticket_draft",
          runId: { in: newerRunIds },
        },
        select: { id: true },
      });
      if (newerDraft) {
        throw new ConflictException({
          code: "DRAFT_SUPERSEDED",
          message: "该草稿已被更新的草稿替代，请使用最新草稿提交",
        });
      }
    }

    const title = dto.title.trim();
    const goal = dto.goal.trim();
    if (!title) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "标题不能为空" });
    }
    if (!goal) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "目标不能为空" });
    }
    if (dto.acceptance.some((item) => item.trim().length === 0)) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "验收方法不能为空" });
    }
    if (dto.open_questions?.some((item) => item.trim().length === 0)) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "待确认事项不能为空" });
    }

    const payload = asRecord(draftEvent.payload);
    const originalText = typeof payload?.original_text === "string" ? payload.original_text : "";
    const pagePath = normalizePagePath(dto.page_path);
    const brief = formatTicketBrief({
      goal,
      acceptance: dto.acceptance,
      open_questions: dto.open_questions,
    });
    const draftFinanceRelated = payload?.finance_related === true;
    const financeRelated = dto.finance_related != null ? dto.finance_related : draftFinanceRelated;
    const financeDowngraded = draftFinanceRelated && dto.finance_related === false;
    const visibility = resolveTicketVisibility({
      financeRelated,
      module: dto.module,
      pagePath,
    });
    const orderedAttachmentIds = dedupIdsPreserveOrder(dto.attachment_ids);
    const now = this.now();

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const ownedAttachments = await this.validateOwnedAttachments(tx, user.id, orderedAttachmentIds);
        const ticket = await tx.agentTicket.create({
          data: {
            source: "web",
            requesterId: user.id,
            title,
            originalText,
            brief,
            module: dto.module ?? null,
            pagePath,
            visibility,
            clientRequestId,
            createdAt: now,
            updatedAt: now,
          },
        });
        if (ownedAttachments.length > 0) {
          await tx.attachmentLink.createMany({
            data: ownedAttachments.map((att, index) => ({
              attachmentId: att.id,
              entityType: "agent_ticket",
              entityId: ticket.id,
              createdBy: user.id,
              updatedBy: user.id,
              createdAt: new Date(now.getTime() + index),
              updatedAt: new Date(now.getTime() + index),
            })),
          });
        }
        const cmd = await tx.agentTicketCommand.create({
          data: {
            ticketId: ticket.id,
            type: "submit",
            actorId: user.id,
            clientRequestId,
            payload: {
              text: originalText,
              brief,
              title,
              page_path: pagePath,
              attachments: ownedAttachments.map((att) => ({ id: att.id, file_name: att.fileName })),
            },
            createdAt: now,
            updatedAt: now,
          },
        });
        await this.audit.record(
          "agent_ticket.create",
          "agent_ticket",
          user.id,
          ticket.id,
          {
            source: "chat",
            session_id: run.sessionId,
            run_id: run.id,
            client_request_id: clientRequestId,
            command_id: cmd.id,
            visibility,
            module: dto.module ?? null,
            attachment_count: ownedAttachments.length,
            ...(financeDowngraded ? { finance_downgraded: true } : {}),
          },
          tx,
        );
        return {
          id: ticket.id,
          ticket_no: ticket.ticketNo,
          command_id: cmd.id,
          visibility: ticket.visibility,
          title: ticket.title,
          display_status: "queued",
          already_submitted: false,
        };
      });
      this.commands.notifyCommandAvailable();
      this.events.emitChanged();
      return created;
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const retried = await this.findExistingFromDraft(user.id, clientRequestId);
        if (retried) return retried;
      }
      throw error;
    }
  }

  private buildListWhere(
    userId: string,
    roleKeys: string[],
    query: ListTicketsQueryDto,
    cursor: { updatedAt: Date; id: string } | null,
  ): Prisma.AgentTicketWhereInput {
    const andClauses: Prisma.AgentTicketWhereInput[] = [];
    const hasFullFinance = roleKeys.includes("laoban") || roleKeys.includes("caiwu");
    const hasAdmin = roleKeys.includes("administrator");

    if (!hasFullFinance && !hasAdmin) {
      andClauses.push({
        OR: [{ visibility: "normal" }, { requesterId: userId }],
      });
    }

    if (query.scope === "mine") {
      andClauses.push({ requesterId: userId });
    }
    if (query.module) {
      andClauses.push({ module: query.module });
    }
    if (query.q && query.q.trim().length > 0) {
      const q = escapeLikePattern(query.q.trim());
      if (hasFullFinance) {
        andClauses.push({
          OR: [
            { ticketNo: { contains: q, mode: "insensitive" } },
            { title: { contains: q, mode: "insensitive" } },
            { originalText: { contains: q, mode: "insensitive" } },
          ],
        });
      } else if (hasAdmin) {
        andClauses.push({
          OR: [
            {
              visibility: "normal",
              OR: [
                { ticketNo: { contains: q, mode: "insensitive" } },
                { title: { contains: q, mode: "insensitive" } },
                { originalText: { contains: q, mode: "insensitive" } },
              ],
            },
            {
              requesterId: userId,
              OR: [
                { ticketNo: { contains: q, mode: "insensitive" } },
                { title: { contains: q, mode: "insensitive" } },
                { originalText: { contains: q, mode: "insensitive" } },
              ],
            },
            {
              visibility: "finance",
              ticketNo: { contains: q, mode: "insensitive" },
            },
          ],
        });
      } else {
        andClauses.push({
          OR: [
            { ticketNo: { contains: q, mode: "insensitive" } },
            { title: { contains: q, mode: "insensitive" } },
            { originalText: { contains: q, mode: "insensitive" } },
          ],
        });
      }
    }

    if (cursor) {
      andClauses.push({
        OR: [
          { updatedAt: { lt: cursor.updatedAt } },
          { updatedAt: cursor.updatedAt, id: { lt: cursor.id } },
        ],
      });
    }

    return andClauses.length > 0 ? { AND: andClauses } : {};
  }

  private isActionRequired(ticket: Pick<TicketRow, "requesterId" | "source" | "execState" | "execSnapshot" | "cancelledAt" | "acceptedAt" | "revertedByTicketNo">, roleKeys: string[], userId: string): boolean {
    return isTicketActionRequired(roleKeys, ticket.requesterId === userId, ticket);
  }

  async listTickets(user: CurrentUser, query: ListTicketsQueryDto) {
    const roleKeys = await this.readActiveRoleKeys(user.id);
    if (typeof query.q === "string" && query.q.includes("\0")) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "搜索关键词包含非法字符" });
    }
    const limit = Math.min(Math.max(query.limit ?? 20, 1), 50);
    let cursor = decodeCursor(query.cursor);
    const needPostFilter = Boolean(query.status) || query.scope === "action_required";
    const batchSize = needPostFilter ? 50 : limit + 1;
    const collected: TicketRow[] = [];
    let hasMore = false;

    while (collected.length <= limit) {
      const where = this.buildListWhere(user.id, roleKeys, query, cursor);
      const rows = await this.prisma.agentTicket.findMany({
        where,
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: batchSize,
      });
      if (rows.length === 0) break;

      for (const row of rows) {
        if (query.status) {
          const status = resolveDisplayStatus({
            execState: row.execState,
            execSnapshot: row.execSnapshot,
            cancelledAt: row.cancelledAt,
            acceptedAt: row.acceptedAt,
            revertedByTicketNo: row.revertedByTicketNo,
          }).display_status;
          if (status !== query.status) continue;
        }
        if (query.scope === "action_required" && !this.isActionRequired(row, roleKeys, user.id)) {
          continue;
        }
        collected.push(row);
        if (collected.length > limit) {
          hasMore = true;
          break;
        }
      }

      if (hasMore || rows.length < batchSize) break;
      const last = rows[rows.length - 1];
      cursor = { updatedAt: last.updatedAt, id: last.id };
    }

    const pageRows = collected.slice(0, limit);
    const userNames = await this.loadUserDisplayNames(
      pageRows.flatMap((row) => [row.requesterId, row.acceptedBy]),
    );
    const lastRow = pageRows[pageRows.length - 1];
    return {
      items: pageRows.map((row) => this.formatListItem(row, roleKeys, user.id, userNames)),
      next_cursor: hasMore && lastRow ? encodeCursor(lastRow.updatedAt, lastRow.id) : null,
    };
  }

  async getSummary(user: CurrentUser) {
    const roleKeys = await this.readActiveRoleKeys(user.id);
    const where = this.buildListWhere(user.id, roleKeys, { scope: "all" }, null);
    const isOperator = roleKeys.includes("laoban") || roleKeys.includes("administrator");
    const statusOr: Prisma.AgentTicketWhereInput[] = [
      { requesterId: user.id, execState: "needs_info" },
      { requesterId: user.id, execState: "done", acceptedAt: null },
      { requesterId: user.id, execState: "rolled_back" },
      { requesterId: user.id, execState: "gated" },
      { requesterId: user.id, execState: "failed" },
      { requesterId: user.id, execSnapshot: { not: Prisma.JsonNull } },
    ];
    if (isOperator) {
      statusOr.push(
        { execState: "rolled_back" },
        { execState: "gated" },
        { execSnapshot: { not: Prisma.JsonNull } },
      );
    }
    const rows = await this.prisma.agentTicket.findMany({
      where: {
        AND: [
          where,
          {
            cancelledAt: null,
            revertedByTicketNo: null,
            source: { not: "import" },
            OR: statusOr,
          },
        ],
      },
      select: {
        requesterId: true,
        source: true,
        execState: true,
        execSnapshot: true,
        cancelledAt: true,
        acceptedAt: true,
        revertedByTicketNo: true,
      },
    });
    let actionRequired = 0;
    for (const row of rows) {
      if (this.isActionRequired(row, roleKeys, user.id)) actionRequired += 1;
    }
    const worker = await this.projection.getWorkerStatus();
    const unread = await this.notifications.countUnread(user.id);
    const enabled = this.isEnabled();
    return {
      action_required: actionRequired,
      unread,
      worker,
      enabled,
      can_create: enabled && roleKeys.length > 0,
    };
  }

  private async loadTicketForRead(ticketId: string, userId: string, roleKeys: string[]): Promise<{
    ticket: TicketRow;
    readLevel: TicketReadLevel;
    isRequester: boolean;
  }> {
    const ticket = await this.prisma.agentTicket.findUnique({ where: { id: ticketId } });
    if (!ticket) {
      throw new NotFoundException({ code: "TICKET_NOT_FOUND", message: "工单不存在" });
    }
    const isRequester = ticket.requesterId === userId;
    const readLevel = resolveTicketReadLevel(roleKeys, isRequester, ticket.visibility);
    if (readLevel === "none") {
      throw new NotFoundException({ code: "TICKET_NOT_FOUND", message: "工单不存在" });
    }
    return { ticket, readLevel, isRequester };
  }

  private async loadAttachmentsForEntities(
    entityType: string,
    entityIds: string[],
  ): Promise<Map<string, AttachmentItem[]>> {
    const map = new Map<string, AttachmentItem[]>();
    if (entityIds.length === 0) return map;
    const links = await this.prisma.attachmentLink.findMany({
      where: { entityType, entityId: { in: entityIds } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { entityId: true, attachmentId: true },
    });
    if (links.length === 0) return map;
    const attIds = [...new Set(links.map((l) => l.attachmentId))];
    const rows = await this.prisma.attachment.findMany({
      where: { id: { in: attIds }, deletedAt: null },
      select: { id: true, fileName: true, mimeType: true, fileSize: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const link of links) {
      const att = byId.get(link.attachmentId);
      if (!att) continue;
      const list = map.get(link.entityId) ?? [];
      list.push({
        id: att.id,
        file_name: att.fileName,
        mime_type: att.mimeType,
        file_size: att.fileSize.toString(),
      });
      map.set(link.entityId, list);
    }
    return map;
  }

  async getTicket(user: CurrentUser, ticketId: string) {
    const roleKeys = await this.readActiveRoleKeys(user.id);
    const { ticket, readLevel, isRequester } = await this.loadTicketForRead(ticketId, user.id, roleKeys);
    const redacted = readLevel === "redacted";
    const display = resolveDisplayStatus({
      execState: ticket.execState,
      execSnapshot: ticket.execSnapshot,
      cancelledAt: ticket.cancelledAt,
      acceptedAt: ticket.acceptedAt,
      revertedByTicketNo: ticket.revertedByTicketNo,
    });
    const pendingCommandRows = await this.prisma.agentTicketCommand.findMany({
      where: {
        ticketId: ticket.id,
        state: { in: [...UNSETTLED_COMMAND_STATES] },
      },
      orderBy: { queueNo: "asc" },
      select: { id: true, type: true, createdAt: true },
    });
    const hasPendingFeedback = pendingCommandRows.some((cmd) =>
      (FEEDBACK_COMMAND_TYPES as readonly string[]).includes(cmd.type),
    );
    const pendingCommands = pendingCommandRows.map((cmd) => ({
      command_id: cmd.id,
      type: cmd.type,
      created_at: cmd.createdAt.toISOString(),
    }));
    const submitCmd = await this.prisma.agentTicketCommand.findFirst({
      where: { ticketId: ticket.id, type: "submit" },
      orderBy: { queueNo: "asc" },
      select: { state: true, attempt: true },
    });
    const canEditBrief = submitCmd?.state === "pending" && submitCmd?.attempt === 0;
    const actions = resolveAvailableActions(roleKeys, isRequester, ticket.visibility, {
      ...ticket,
      hasPendingFeedback,
      canEditBrief,
    });

    const lastPreviewCmd = await this.prisma.agentTicketCommand.findFirst({
      where: { ticketId: ticket.id, type: "revert_preview" },
      orderBy: { queueNo: "desc" },
    });
    const lastRevertPreview = lastPreviewCmd
      ? {
          command_id: lastPreviewCmd.id,
          created_at: lastPreviewCmd.createdAt.toISOString(),
          settled_at: lastPreviewCmd.settledAt?.toISOString() ?? null,
          ...readCommandResult(lastPreviewCmd, redacted),
        }
      : null;

    if (redacted) {
      const userNames = await this.loadUserDisplayNames([ticket.requesterId, ticket.acceptedBy]);
      return {
        id: ticket.id,
        ticket_no: ticket.ticketNo,
        source: ticket.source,
        requester_id: ticket.requesterId,
        requester_name: ticket.requesterId ? (userNames.get(ticket.requesterId) ?? null) : null,
        accepted_by_name: ticket.acceptedBy ? (userNames.get(ticket.acceptedBy) ?? null) : null,
        title: "财务工单",
        module: ticket.module,
        visibility: ticket.visibility,
        redacted: true,
        exec_state: ticket.execState,
        display_status: display.display_status,
        display_label: display.label,
        exec_snapshot: redactSnapshot(ticket.execSnapshot),
        live_release: ticket.liveRelease,
        live_at: ticket.liveAt?.toISOString() ?? null,
        accepted_at: ticket.acceptedAt?.toISOString() ?? null,
        accepted_by: ticket.acceptedBy,
        acceptance_kind: ticket.acceptanceKind,
        cancelled_at: ticket.cancelledAt?.toISOString() ?? null,
        revert_of_ticket_id: ticket.revertOfTicketId,
        reverted_by_ticket_no: ticket.revertedByTicketNo,
        messages: [],
        attachments: [],
        notices: [],
        actions,
        pending_commands: pendingCommands,
        last_revert_preview: lastRevertPreview,
        created_at: ticket.createdAt.toISOString(),
        updated_at: ticket.updatedAt.toISOString(),
      };
    }

    const messages = await this.prisma.agentTicketMessage.findMany({
      where: { ticketId: ticket.id },
      orderBy: { createdAt: "asc" },
    });
    const ticketAttachmentsMap = await this.loadAttachmentsForEntities("agent_ticket", [ticket.id]);
    const msgAttachmentsMap = await this.loadAttachmentsForEntities(
      "agent_ticket_message",
      messages.map((m) => m.id),
    );
    const noticeEvents = await this.prisma.agentTicketEvent.findMany({
      where: { ticketId: ticket.id, type: "notice" },
      orderBy: { seq: "asc" },
    });
    const userNames = await this.loadUserDisplayNames([
      ticket.requesterId,
      ticket.acceptedBy,
      ...messages.map((m) => m.authorId),
    ]);

    return {
      id: ticket.id,
      ticket_no: ticket.ticketNo,
      source: ticket.source,
      requester_id: ticket.requesterId,
      requester_name: ticket.requesterId ? (userNames.get(ticket.requesterId) ?? null) : null,
      accepted_by_name: ticket.acceptedBy ? (userNames.get(ticket.acceptedBy) ?? null) : null,
      title: ticket.title,
      original_text: ticket.originalText,
      brief: ticket.brief,
      module: ticket.module,
      page_path: ticket.pagePath,
      visibility: ticket.visibility,
      redacted: false,
      exec_state: ticket.execState,
      display_status: display.display_status,
      display_label: display.label,
      exec_snapshot: ticket.execSnapshot,
      live_release: ticket.liveRelease,
      live_at: ticket.liveAt?.toISOString() ?? null,
      accepted_at: ticket.acceptedAt?.toISOString() ?? null,
      accepted_by: ticket.acceptedBy,
      acceptance_kind: ticket.acceptanceKind,
      cancelled_at: ticket.cancelledAt?.toISOString() ?? null,
      revert_of_ticket_id: ticket.revertOfTicketId,
      reverted_by_ticket_no: ticket.revertedByTicketNo,
      messages: messages.map((m) => ({
        id: m.id,
        author_id: m.authorId,
        author_name: m.authorId ? (userNames.get(m.authorId) ?? null) : null,
        kind: m.kind,
        body: m.body,
        attachments: msgAttachmentsMap.get(m.id) ?? [],
        created_at: m.createdAt.toISOString(),
      })),
      attachments: ticketAttachmentsMap.get(ticket.id) ?? [],
      notices: noticeEvents.map((ev) => ({
        seq: ev.seq,
        at: ev.at.toISOString(),
        data: ev.data,
      })),
      actions,
      pending_commands: pendingCommands,
      last_revert_preview: lastRevertPreview,
      created_at: ticket.createdAt.toISOString(),
      updated_at: ticket.updatedAt.toISOString(),
    };
  }

  private async matchExistingMessage(
    db: Prisma.TransactionClient | PrismaService,
    ticketId: string,
    clientRequestId: string,
    body: string,
    attachmentIds: string[],
  ) {
    const existing = await db.agentTicketMessage.findUnique({
      where: { ticketId_clientRequestId: { ticketId, clientRequestId } },
    });
    const cmd = await db.agentTicketCommand.findUnique({
      where: { ticketId_clientRequestId: { ticketId, clientRequestId } },
      select: { id: true, type: true, payload: true },
    });
    if (!existing && !cmd) return null;
    if (!existing || !cmd || cmd.type !== "append" || existing.kind !== "append") {
      throw new ConflictException({
        code: "IDEMPOTENCY_CONFLICT",
        message: "相同幂等键已被其他操作使用",
      });
    }
    const existingAttachmentIds = extractPayloadAttachmentIds(cmd.payload);
    if (existing.body !== body || !sameIdSet(existingAttachmentIds, attachmentIds)) {
      throw new ConflictException({
        code: "IDEMPOTENCY_CONFLICT",
        message: "相同幂等键的请求内容不一致",
      });
    }
    return { message_id: existing.id, command_id: cmd.id };
  }

  async appendMessage(user: CurrentUser, ticketId: string, dto: AppendMessageDto) {
    this.assertEnabled();
    const roleKeys = await this.readActiveRoleKeys(user.id);
    const { ticket, isRequester } = await this.loadTicketForRead(ticketId, user.id, roleKeys);
    const perms = resolveTicketPermissions(roleKeys, isRequester, ticket.visibility);
    if (!perms.canAppend) {
      throw new ForbiddenException({ code: "FORBIDDEN", message: "无权向该工单补充说明" });
    }
    const attachmentIds = dedupIds(dto.attachment_ids);
    const orderedAttachmentIds = dedupIdsPreserveOrder(dto.attachment_ids);
    const now = this.now();
    try {
      const outcome = await this.prisma.$transaction(async (tx) => {
        await this.projection.lockTickets(tx, [ticket.id]);
        const existing = await this.matchExistingMessage(tx, ticket.id, dto.client_request_id, dto.body, attachmentIds);
        if (existing) return { result: existing, created: false };

        const latest = await tx.agentTicket.findUnique({ where: { id: ticket.id } });
        if (!latest || latest.cancelledAt != null || latest.revertOfTicketId != null) {
          throw new ConflictException({ code: "INVALID_STATE", message: "当前状态不能补充说明" });
        }
        const ownedAttachments = await this.validateOwnedAttachments(tx, user.id, orderedAttachmentIds);
        await tx.agentTicket.update({
          where: { id: ticket.id },
          data: { updatedAt: now },
        });
        const message = await tx.agentTicketMessage.create({
          data: {
            ticketId: ticket.id,
            authorId: user.id,
            kind: "append",
            body: dto.body,
            clientRequestId: dto.client_request_id,
            createdAt: now,
          },
        });
        if (ownedAttachments.length > 0) {
          await tx.attachmentLink.createMany({
            data: ownedAttachments.map((att, index) => ({
              attachmentId: att.id,
              entityType: "agent_ticket_message",
              entityId: message.id,
              createdBy: user.id,
              updatedBy: user.id,
              createdAt: new Date(now.getTime() + index),
              updatedAt: new Date(now.getTime() + index),
            })),
          });
        }
        const cmd = await tx.agentTicketCommand.create({
          data: {
            ticketId: ticket.id,
            type: "append",
            actorId: user.id,
            clientRequestId: dto.client_request_id,
            payload: {
              text: dto.body,
              message_id: message.id,
              attachments: ownedAttachments.map((att) => ({ id: att.id, file_name: att.fileName })),
            },
            createdAt: now,
            updatedAt: now,
          },
        });
        await this.audit.record(
          "agent_ticket.append",
          "agent_ticket",
          user.id,
          ticket.id,
          {
            client_request_id: dto.client_request_id,
            message_id: message.id,
            command_id: cmd.id,
            attachment_count: ownedAttachments.length,
          },
          tx,
        );
        return { result: { message_id: message.id, command_id: cmd.id }, created: true };
      });
      if (outcome.created) {
        this.commands.notifyCommandAvailable();
      }
      this.events.emitChanged();
      return outcome.result;
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const retried = await this.matchExistingMessage(this.prisma, ticket.id, dto.client_request_id, dto.body, attachmentIds);
        if (retried) return retried;
        throw new ConflictException({
          code: "IDEMPOTENCY_CONFLICT",
          message: "相同幂等键已被其他操作使用",
        });
      }
      throw error;
    }
  }

  private async matchExistingRevertConfirm(
    db: Prisma.TransactionClient | PrismaService,
    userId: string,
    targetTicketId: string,
    dto: TicketActionDto,
  ) {
    const existing = await db.agentTicket.findFirst({
      where: { requesterId: userId, clientRequestId: dto.client_request_id },
    });
    const targetMsg = await db.agentTicketMessage.findUnique({
      where: { ticketId_clientRequestId: { ticketId: targetTicketId, clientRequestId: dto.client_request_id } },
      select: { id: true },
    });
    const targetCmd = await db.agentTicketCommand.findUnique({
      where: { ticketId_clientRequestId: { ticketId: targetTicketId, clientRequestId: dto.client_request_id } },
      select: { id: true },
    });
    if (targetMsg || targetCmd) {
      throw new ConflictException({
        code: "IDEMPOTENCY_CONFLICT",
        message: "相同幂等键已被其他操作使用",
      });
    }
    if (!existing) return null;
    const cmd = await db.agentTicketCommand.findFirst({
      where: { ticketId: existing.id, type: "revert_confirm" },
      select: { id: true, payload: true },
    });
    const payload = asRecord(cmd?.payload);
    if (
      !cmd ||
      existing.revertOfTicketId !== targetTicketId ||
      payload?.preview_command_id !== (dto.preview_command_id ?? null)
    ) {
      throw new ConflictException({
        code: "IDEMPOTENCY_CONFLICT",
        message: "相同幂等键的请求内容不一致",
      });
    }
    return { command_id: cmd.id, ticket_id: existing.id };
  }

  private async matchExistingAction(
    db: Prisma.TransactionClient | PrismaService,
    ticketId: string,
    dto: TicketActionDto,
  ) {
    const existing = await db.agentTicketCommand.findUnique({
      where: { ticketId_clientRequestId: { ticketId, clientRequestId: dto.client_request_id } },
      select: { id: true, type: true },
    });
    const existingMsg = await db.agentTicketMessage.findUnique({
      where: { ticketId_clientRequestId: { ticketId, clientRequestId: dto.client_request_id } },
      select: { id: true },
    });
    if (!existing && !existingMsg) return null;
    if (!existing || existingMsg || existing.type !== dto.action) {
      throw new ConflictException({
        code: "IDEMPOTENCY_CONFLICT",
        message: "相同幂等键已被其他操作使用",
      });
    }
    return { command_id: existing.id };
  }

  async performAction(user: CurrentUser, ticketId: string, dto: TicketActionDto) {
    this.assertEnabled();
    const roleKeys = await this.readActiveRoleKeys(user.id);
    const { ticket, isRequester } = await this.loadTicketForRead(ticketId, user.id, roleKeys);
    const perms = resolveTicketPermissions(roleKeys, isRequester, ticket.visibility);
    if (!perms.canOperate) {
      throw new ForbiddenException({ code: "FORBIDDEN", message: "无权执行此操作" });
    }

    if (dto.action === "revert_confirm") {
      const now = this.now();
      try {
        const outcome = await this.prisma.$transaction(async (tx) => {
          await this.projection.lockTickets(tx, [ticket.id]);
          const existing = await this.matchExistingRevertConfirm(tx, user.id, ticket.id, dto);
          if (existing) return { result: existing, created: false };

          if (!dto.preview_command_id) {
            throw new BadRequestException({ code: "PREVIEW_REQUIRED", message: "确认撤销必须提供预览命令 ID" });
          }
          const latest = await tx.agentTicket.findUnique({ where: { id: ticket.id } });
          if (!latest) {
            throw new NotFoundException({ code: "TICKET_NOT_FOUND", message: "工单不存在" });
          }
          const allowed = resolveAvailableActions(roleKeys, latest.requesterId === user.id, latest.visibility, latest);
          if (!allowed.includes("revert_confirm")) {
            throw new ConflictException({ code: "INVALID_STATE", message: "当前状态不能确认撤销" });
          }
          const preview = await tx.agentTicketCommand.findUnique({
            where: { id: dto.preview_command_id },
          });
          if (!preview || preview.ticketId !== latest.id || preview.type !== "revert_preview") {
            throw new BadRequestException({ code: "PREVIEW_INVALID", message: "撤销预览不存在或不属于该工单" });
          }
          if (preview.state !== "accepted") {
            throw new ConflictException({ code: "PREVIEW_INVALID", message: "撤销预览未被接受" });
          }
          const previewTime = preview.settledAt ?? preview.createdAt;
          if (now.getTime() - previewTime.getTime() > PREVIEW_MAX_AGE_MS) {
            throw new ConflictException({ code: "PREVIEW_EXPIRED", message: "撤销预览已过期，请重新预览" });
          }
          const previewResult = asRecord(preview.result);
          const previewData = asRecord(previewResult?.data);
          const mainSha = typeof previewData?.main_sha === "string" ? previewData.main_sha : "";
          if (!mainSha) {
            throw new ConflictException({ code: "PREVIEW_INVALID", message: "撤销预览缺少主干提交信息" });
          }
          const activeRevert = await tx.agentTicket.findFirst({
            where: {
              revertOfTicketId: latest.id,
              cancelledAt: null,
              OR: [
                { execState: null },
                { execState: { notIn: FINISHED_REVERT_STATES } },
              ],
            },
            select: { id: true },
          });
          if (activeRevert) {
            throw new ConflictException({
              code: "REVERT_ALREADY_IN_PROGRESS",
              message: "该工单已有未结束的撤销单",
            });
          }
          await tx.agentTicket.update({
            where: { id: latest.id },
            data: { updatedAt: now },
          });
          const revertTicket = await tx.agentTicket.create({
            data: {
              source: "web",
              requesterId: user.id,
              title: `撤销 ${latest.ticketNo}`,
              originalText: `撤销 ${latest.ticketNo}`,
              module: latest.module,
              visibility: latest.visibility,
              revertOfTicketId: latest.id,
              clientRequestId: dto.client_request_id,
              createdAt: now,
              updatedAt: now,
            },
          });
          const cmd = await tx.agentTicketCommand.create({
            data: {
              ticketId: revertTicket.id,
              type: "revert_confirm",
              actorId: user.id,
              clientRequestId: dto.client_request_id,
              payload: {
                target_ticket_no: latest.ticketNo,
                preview_main_sha: mainSha,
                preview_command_id: preview.id,
              },
              createdAt: now,
              updatedAt: now,
            },
          });
          await this.audit.record(
            "agent_ticket.revert_confirm",
            "agent_ticket",
            user.id,
            latest.id,
            {
              client_request_id: dto.client_request_id,
              revert_ticket_id: revertTicket.id,
              command_id: cmd.id,
              preview_command_id: preview.id,
            },
            tx,
          );
          return { result: { command_id: cmd.id, ticket_id: revertTicket.id }, created: true };
        });
        if (outcome.created) {
          this.commands.notifyCommandAvailable();
        }
        this.events.emitChanged();
        return outcome.result;
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          const retried = await this.matchExistingRevertConfirm(this.prisma, user.id, ticket.id, dto);
          if (retried) return retried;
          throw new ConflictException({
            code: "IDEMPOTENCY_CONFLICT",
            message: "相同幂等键已被其他操作使用",
          });
        }
        throw error;
      }
    }

    const now = this.now();
    try {
      const outcome = await this.prisma.$transaction(async (tx) => {
        await this.projection.lockTickets(tx, [ticket.id]);
        const existing = await this.matchExistingAction(tx, ticket.id, dto);
        if (existing) return { result: existing, created: false };

        const latest = await tx.agentTicket.findUnique({ where: { id: ticket.id } });
        if (!latest) {
          throw new NotFoundException({ code: "TICKET_NOT_FOUND", message: "工单不存在" });
        }
        const allowed = resolveAvailableActions(roleKeys, latest.requesterId === user.id, latest.visibility, latest);
        if (!allowed.includes(dto.action)) {
          throw new ConflictException({ code: "INVALID_STATE", message: "当前状态不允许执行此操作" });
        }
        if (SINGLE_PENDING_ACTIONS.has(dto.action)) {
          const pendingSame = await tx.agentTicketCommand.findFirst({
            where: {
              ticketId: latest.id,
              type: dto.action,
              state: { in: [...UNSETTLED_COMMAND_STATES] },
            },
            select: { id: true },
          });
          if (pendingSame) {
            throw new ConflictException({ code: "ACTION_PENDING", message: "同类操作正在处理中，请等待结果" });
          }
        }
        await tx.agentTicket.update({
          where: { id: latest.id },
          data: { updatedAt: now },
        });
        const cmd = await tx.agentTicketCommand.create({
          data: {
            ticketId: latest.id,
            type: dto.action,
            actorId: user.id,
            clientRequestId: dto.client_request_id,
            payload: {},
            createdAt: now,
            updatedAt: now,
          },
        });
        await this.audit.record(
          `agent_ticket.${dto.action}`,
          "agent_ticket",
          user.id,
          latest.id,
          { client_request_id: dto.client_request_id, command_id: cmd.id },
          tx,
        );
        return { result: { command_id: cmd.id }, created: true };
      });
      if (outcome.created) {
        this.commands.notifyCommandAvailable();
      }
      this.events.emitChanged();
      return outcome.result;
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const retried = await this.matchExistingAction(this.prisma, ticket.id, dto);
        if (retried) return retried;
        throw new ConflictException({
          code: "IDEMPOTENCY_CONFLICT",
          message: "相同幂等键已被其他操作使用",
        });
      }
      throw error;
    }
  }

  async getCommand(user: CurrentUser, ticketId: string, commandId: string) {
    const roleKeys = await this.readActiveRoleKeys(user.id);
    const { ticket, readLevel } = await this.loadTicketForRead(ticketId, user.id, roleKeys);
    const cmd = await this.prisma.agentTicketCommand.findFirst({
      where: { id: commandId, ticketId: ticket.id },
    });
    if (!cmd) {
      throw new NotFoundException({ code: "COMMAND_NOT_FOUND", message: "命令不存在" });
    }
    const redacted = readLevel === "redacted";
    return {
      command_id: cmd.id,
      ticket_id: cmd.ticketId,
      type: cmd.type,
      created_at: cmd.createdAt.toISOString(),
      settled_at: cmd.settledAt?.toISOString() ?? null,
      ...readCommandResult(cmd, redacted),
    };
  }

  private async matchExistingAcceptance(
    db: Prisma.TransactionClient | PrismaService,
    ticket: TicketRow,
    dto: AcceptTicketDto,
  ) {
    const existing = await db.agentTicketMessage.findUnique({
      where: { ticketId_clientRequestId: { ticketId: ticket.id, clientRequestId: dto.client_request_id } },
    });
    const linkedCmd = await db.agentTicketCommand.findUnique({
      where: { ticketId_clientRequestId: { ticketId: ticket.id, clientRequestId: dto.client_request_id } },
      select: { id: true, type: true },
    });
    if (!existing && !linkedCmd) return null;
    if (!existing || existing.kind !== "acceptance") {
      throw new ConflictException({
        code: "IDEMPOTENCY_CONFLICT",
        message: "相同幂等键已被其他操作使用",
      });
    }
    if (linkedCmd && linkedCmd.type !== "append") {
      throw new ConflictException({
        code: "IDEMPOTENCY_CONFLICT",
        message: "相同幂等键已被其他操作使用",
      });
    }
    const expectedBody = dto.verdict === "ok" ? (dto.body?.trim() || "验收通过") : (dto.body?.trim() ?? "");
    const existingVerdict = linkedCmd?.type === "append" ? "not_ok" : "ok";
    if (existingVerdict !== dto.verdict || existing.body !== expectedBody) {
      throw new ConflictException({
        code: "IDEMPOTENCY_CONFLICT",
        message: "相同幂等键的请求内容不一致",
      });
    }
    return {
      ticket_id: ticket.id,
      verdict: existingVerdict,
      command_id: linkedCmd?.id ?? null,
      acceptance_kind: ticket.acceptanceKind,
      display_status: resolveDisplayStatus({
        execState: ticket.execState,
        execSnapshot: ticket.execSnapshot,
        cancelledAt: ticket.cancelledAt,
        acceptedAt: ticket.acceptedAt,
        revertedByTicketNo: ticket.revertedByTicketNo,
      }).display_status,
    };
  }

  async acceptTicket(user: CurrentUser, ticketId: string, dto: AcceptTicketDto) {
    this.assertEnabled();
    const roleKeys = await this.readActiveRoleKeys(user.id);
    const { ticket, isRequester } = await this.loadTicketForRead(ticketId, user.id, roleKeys);
    const perms = resolveTicketPermissions(roleKeys, isRequester, ticket.visibility);
    if (!perms.acceptanceKind) {
      throw new ForbiddenException({ code: "FORBIDDEN", message: "无权验收该工单" });
    }
    if (dto.verdict === "not_ok" && !dto.body?.trim()) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "验收不通过时必须填写说明" });
    }

    const now = this.now();
    const body = dto.verdict === "ok" ? (dto.body?.trim() || "验收通过") : dto.body!.trim();
    try {
      const outcome = await this.prisma.$transaction(async (tx) => {
        await this.projection.lockTickets(tx, [ticket.id]);
        const latest = await tx.agentTicket.findUnique({ where: { id: ticket.id } });
        if (!latest) {
          throw new NotFoundException({ code: "TICKET_NOT_FOUND", message: "工单不存在" });
        }
        const existing = await this.matchExistingAcceptance(tx, latest, dto);
        if (existing) return { result: existing, created: false };

        const status = resolveDisplayStatus({
          execState: latest.execState,
          execSnapshot: latest.execSnapshot,
          cancelledAt: latest.cancelledAt,
          acceptedAt: latest.acceptedAt,
          revertedByTicketNo: latest.revertedByTicketNo,
        }).display_status;
        if (status !== "awaiting_acceptance") {
          throw new ConflictException({ code: "INVALID_STATE", message: "当前状态不能验收" });
        }
        const pendingFeedback = await tx.agentTicketCommand.findFirst({
          where: {
            ticketId: latest.id,
            type: { in: [...FEEDBACK_COMMAND_TYPES] },
            state: { in: [...UNSETTLED_COMMAND_STATES] },
          },
          select: { id: true },
        });
        if (pendingFeedback) {
          throw new ConflictException({ code: "FEEDBACK_PENDING", message: "有尚未处理的补充或重试命令，暂不能验收" });
        }

        const message = await tx.agentTicketMessage.create({
          data: {
            ticketId: latest.id,
            authorId: user.id,
            kind: "acceptance",
            body,
            clientRequestId: dto.client_request_id,
            createdAt: now,
          },
        });

        if (dto.verdict === "ok") {
          const updated = await tx.agentTicket.update({
            where: { id: latest.id },
            data: {
              acceptedAt: now,
              acceptedBy: user.id,
              acceptanceKind: perms.acceptanceKind,
              updatedAt: now,
            },
          });
          await this.notifications.markTicketKindsRead(tx, latest.id, ["awaiting_acceptance"], now);
          await this.audit.record(
            "agent_ticket.accept_ok",
            "agent_ticket",
            user.id,
            latest.id,
            {
              client_request_id: dto.client_request_id,
              acceptance_kind: perms.acceptanceKind,
            },
            tx,
          );
          return {
            result: {
              ticket_id: updated.id,
              verdict: "ok",
              command_id: null,
              acceptance_kind: updated.acceptanceKind,
              display_status: resolveDisplayStatus({
                execState: updated.execState,
                execSnapshot: updated.execSnapshot,
                cancelledAt: updated.cancelledAt,
                acceptedAt: updated.acceptedAt,
                revertedByTicketNo: updated.revertedByTicketNo,
              }).display_status,
            },
            created: false,
          };
        }

        await tx.agentTicket.update({
          where: { id: latest.id },
          data: { updatedAt: now },
        });
        const cmd = await tx.agentTicketCommand.create({
          data: {
            ticketId: latest.id,
            type: "append",
            actorId: user.id,
            clientRequestId: dto.client_request_id,
            payload: {
              text: body,
              message_id: message.id,
              attachments: [],
            },
            createdAt: now,
            updatedAt: now,
          },
        });
        await this.audit.record(
          "agent_ticket.accept_not_ok",
          "agent_ticket",
          user.id,
          latest.id,
          {
            client_request_id: dto.client_request_id,
            message_id: message.id,
            command_id: cmd.id,
          },
          tx,
        );
        return {
          result: {
            ticket_id: latest.id,
            verdict: "not_ok",
            command_id: cmd.id,
            acceptance_kind: null,
            display_status: status,
          },
          created: true,
        };
      });
      if (outcome.created) {
        this.commands.notifyCommandAvailable();
      }
      this.events.emitChanged();
      return outcome.result;
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        const latest = await this.prisma.agentTicket.findUnique({ where: { id: ticket.id } });
        if (latest) {
          const retried = await this.matchExistingAcceptance(this.prisma, latest, dto);
          if (retried) return retried;
        }
        throw new ConflictException({
          code: "IDEMPOTENCY_CONFLICT",
          message: "相同幂等键已被其他操作使用",
        });
      }
      throw error;
    }
  }

  async editTicket(user: CurrentUser, ticketId: string, dto: EditTicketDto) {
    this.assertEnabled();
    const hasTitle = dto.title !== undefined;
    const hasModule = dto.module !== undefined;
    const hasBrief = dto.brief !== undefined;
    if (!hasTitle && !hasModule && !hasBrief) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "至少提供一个可修改字段" });
    }
    const nextTitle = hasTitle ? dto.title!.trim() : undefined;
    if (hasTitle && !nextTitle) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "标题不能为空" });
    }
    const nextBrief = hasBrief ? dto.brief!.replaceAll("\r\n", "\n") : undefined;
    if (hasBrief && nextBrief!.trim().length === 0) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "整理稿不能为空" });
    }
    const expected = dto.expected;
    if (!expected || typeof expected !== "object" || Array.isArray(expected)) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "缺少旧值对象" });
    }
    if (hasTitle && (!Object.hasOwn(expected, "title") || typeof expected.title !== "string")) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "修改标题必须提供旧值" });
    }
    if (hasModule && (!Object.hasOwn(expected, "module") || expected.module === undefined)) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "修改模块必须提供旧值" });
    }
    if (hasBrief && (!Object.hasOwn(expected, "brief") || expected.brief === undefined)) {
      throw new BadRequestException({ code: "VALIDATION_ERROR", message: "修改整理稿必须提供旧值" });
    }

    const roleKeys = await this.readActiveRoleKeys(user.id);
    const { ticket, readLevel, isRequester } = await this.loadTicketForRead(ticketId, user.id, roleKeys);
    const perms = resolveTicketPermissions(roleKeys, isRequester, ticket.visibility);
    if (!perms.canOperate) {
      throw new ForbiddenException({ code: "FORBIDDEN", message: "无权编辑该工单" });
    }
    if (readLevel === "redacted" && (hasTitle || hasBrief)) {
      throw new ForbiddenException({ code: "FORBIDDEN", message: "无权修改该工单的正文内容" });
    }

    const now = this.now();
    const outcome = await this.prisma.$transaction(async (tx) => {
      await this.projection.lockTickets(tx, [ticket.id]);
      const latest = await tx.agentTicket.findUnique({ where: { id: ticket.id } });
      if (!latest) {
        throw new NotFoundException({ code: "TICKET_NOT_FOUND", message: "工单不存在" });
      }

      const latestRoleKeys = await this.readActiveRoleKeys(user.id, tx);
      const latestIsRequester = latest.requesterId === user.id;
      const latestPerms = resolveTicketPermissions(latestRoleKeys, latestIsRequester, latest.visibility);
      if (latestPerms.readLevel === "none") {
        throw new NotFoundException({ code: "TICKET_NOT_FOUND", message: "工单不存在" });
      }
      if (!latestPerms.canOperate) {
        throw new ForbiddenException({ code: "FORBIDDEN", message: "无权编辑该工单" });
      }
      if (latestPerms.readLevel === "redacted" && (hasTitle || hasBrief)) {
        throw new ForbiddenException({ code: "FORBIDDEN", message: "无权修改该工单的正文内容" });
      }

      if (latest.cancelledAt != null || latest.acceptedAt != null) {
        throw new ConflictException({ code: "INVALID_STATE", message: "当前状态不能编辑工单" });
      }

      const expectedTitle = hasTitle ? expected.title!.trim() : undefined;
      const latestTitle = latest.title.trim();
      const expectedBrief = hasBrief
        ? (expected.brief === null ? null : expected.brief!.replaceAll("\r\n", "\n"))
        : undefined;
      const latestBrief = latest.brief === null ? null : latest.brief.replaceAll("\r\n", "\n");

      if (
        (hasTitle && latestTitle !== expectedTitle) ||
        (hasModule && (latest.module ?? null) !== (expected.module ?? null)) ||
        (hasBrief && latestBrief !== expectedBrief)
      ) {
        throw new ConflictException({ code: "TICKET_CHANGED", message: "工单已被他人修改，请刷新后重试" });
      }

      const titleChanged = hasTitle && nextTitle !== latestTitle;
      const moduleChanged = hasModule && (dto.module ?? null) !== (latest.module ?? null);
      const briefChanged = hasBrief && nextBrief !== latestBrief;
      if (!titleChanged && !moduleChanged && !briefChanged) {
        return { changed: false, commandUpdated: false };
      }

      const changedFields: string[] = [];
      if (titleChanged) changedFields.push("title");
      if (moduleChanged) changedFields.push("module");
      if (briefChanged) changedFields.push("brief");

      let commandUpdated = false;
      if (titleChanged || briefChanged) {
        const submitRows = await tx.$queryRaw<Array<{ id: string; state: string; attempt: number; payload: Prisma.JsonValue }>>`
          SELECT "id", "state", "attempt", "payload"
          FROM "agent_ticket_commands"
          WHERE "ticket_id" = ${latest.id}::uuid AND "type" = 'submit'
          ORDER BY "queue_no" ASC
          LIMIT 1
          FOR UPDATE
        `;
        const submitCmd = submitRows[0] ?? null;
        const submitEditable = submitCmd !== null && submitCmd.state === "pending" && submitCmd.attempt === 0;

        if (briefChanged && !submitEditable) {
          throw new ConflictException({
            code: "TICKET_ALREADY_STARTED",
            message: "已开始处理，请用补充说明",
          });
        }

        if (submitCmd && submitEditable) {
          const basePayload = asRecord(submitCmd.payload) ?? {};
          const nextPayload: Record<string, unknown> = { ...basePayload };
          let touched = false;
          if (titleChanged && Object.hasOwn(basePayload, "title")) {
            nextPayload.title = nextTitle;
            touched = true;
          }
          if (briefChanged) {
            nextPayload.brief = nextBrief;
            touched = true;
          }
          if (touched) {
            await tx.agentTicketCommand.update({
              where: { id: submitCmd.id },
              data: {
                payload: nextPayload as Prisma.InputJsonValue,
                updatedAt: now,
              },
            });
            commandUpdated = true;
          }
        }
      }

      const nextVisibility = moduleChanged && dto.module === "finance" ? "finance" : latest.visibility;
      const visibilityChanged = nextVisibility !== latest.visibility;
      const nextUpdatedAt = new Date(Math.max(now.getTime(), latest.updatedAt.getTime() + 1));

      const data: Prisma.AgentTicketUpdateInput = {
        updatedAt: nextUpdatedAt,
      };
      if (titleChanged) data.title = nextTitle;
      if (moduleChanged) data.module = dto.module;
      if (briefChanged) data.brief = nextBrief;
      if (visibilityChanged) data.visibility = nextVisibility;

      await tx.agentTicket.update({
        where: { id: latest.id },
        data,
      });

      await this.audit.record(
        "agent_ticket.edit",
        "agent_ticket",
        user.id,
        latest.id,
        {
          fields: changedFields,
          ...(visibilityChanged ? { visibility: nextVisibility } : {}),
        },
        tx,
      );
      return { changed: true, commandUpdated };
    });

    if (outcome.changed) {
      if (outcome.commandUpdated) {
        this.commands.notifyCommandAvailable();
      }
      this.events.emitChanged();
    }
    return this.getTicket(user, ticket.id);
  }

  async downloadAttachment(user: CurrentUser, ticketId: string, attachmentId: string) {
    const roleKeys = await this.readActiveRoleKeys(user.id);
    const { ticket, readLevel } = await this.loadTicketForRead(ticketId, user.id, roleKeys);
    if (readLevel !== "full") {
      throw new NotFoundException({ code: "ATTACHMENT_NOT_FOUND", message: "附件不存在" });
    }
    const direct = await this.prisma.attachmentLink.findFirst({
      where: { entityType: "agent_ticket", entityId: ticket.id, attachmentId },
      select: { id: true },
    });
    if (!direct) {
      const messages = await this.prisma.agentTicketMessage.findMany({
        where: { ticketId: ticket.id },
        select: { id: true },
      });
      const msgIds = messages.map((m) => m.id);
      const viaMessage = msgIds.length > 0
        ? await this.prisma.attachmentLink.findFirst({
            where: { entityType: "agent_ticket_message", entityId: { in: msgIds }, attachmentId },
            select: { id: true },
          })
        : null;
      if (!viaMessage) {
        throw new NotFoundException({ code: "ATTACHMENT_NOT_FOUND", message: "附件不存在" });
      }
    }
    return this.attachments.download(attachmentId);
  }
}
