import { BadRequestException, ForbiddenException, Inject, Injectable, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import type { CurrentUser } from "../../platform/auth/auth.service";
import { PrismaService } from "../../platform/database/prisma.service";
import { resolveDisplayStatus } from "./display-status";
import { resolveTicketReadLevel } from "./ticket-policy";
import { TICKET_CLOCK } from "./ticket-clock";

export const NOTIFICATION_KINDS = [
  "needs_info",
  "stalled",
  "awaiting_acceptance",
  "failed",
  "not_live",
] as const;

export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

type DbClient = Prisma.TransactionClient | PrismaService;

type NotificationStateInput = {
  execState: string | null;
  execSnapshot: unknown;
  cancelledAt: Date | null;
  acceptedAt: Date | null;
  revertedByTicketNo: string | null;
};

function hasPendingWatch(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return false;
  const watch = (snapshot as Record<string, unknown>).watch;
  if (!watch || typeof watch !== "object" || Array.isArray(watch)) return false;
  return (watch as Record<string, unknown>).decided == null;
}

function activeKindsFor(state: NotificationStateInput): Set<NotificationKind> {
  const active = new Set<NotificationKind>();
  if (state.cancelledAt != null) return active;
  const status = resolveDisplayStatus({
    execState: state.execState,
    execSnapshot: state.execSnapshot,
    cancelledAt: state.cancelledAt,
    acceptedAt: state.acceptedAt,
    revertedByTicketNo: state.revertedByTicketNo,
  }).display_status;

  if (status === "needs_info") active.add("needs_info");
  if (status === "awaiting_acceptance") active.add("awaiting_acceptance");
  if (status === "failed") active.add("failed");
  if (status === "not_live") active.add("not_live");
  if (hasPendingWatch(state.execSnapshot)) active.add("stalled");
  return active;
}

@Injectable()
export class TicketNotificationsService {
  private readonly clock: () => Date;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(TICKET_CLOCK) clock?: () => Date,
  ) {
    this.clock = clock ?? (() => new Date());
  }

  async syncForProjection(
    tx: DbClient,
    params: {
      ticketId: string;
      source: string;
      requesterId: string | null;
      seq: number;
      prev: NotificationStateInput;
      next: NotificationStateInput;
      now: Date;
    },
  ): Promise<void> {
    const prevKinds = activeKindsFor(params.prev);
    const nextKinds = activeKindsFor(params.next);

    const inactiveKinds = NOTIFICATION_KINDS.filter((kind) => !nextKinds.has(kind));
    if (inactiveKinds.length > 0) {
      await tx.agentNotification.updateMany({
        where: {
          ticketId: params.ticketId,
          kind: { in: inactiveKinds },
          readAt: null,
        },
        data: { readAt: params.now },
      });
    }

    if (params.source === "import") return;

    const enteredKinds = NOTIFICATION_KINDS.filter((kind) => nextKinds.has(kind) && !prevKinds.has(kind));
    if (enteredKinds.length === 0) return;

    const rows: Prisma.AgentNotificationCreateManyInput[] = [];
    let adminIds: string[] | null = null;

    for (const kind of enteredKinds) {
      const dedupeKey = `${params.ticketId}:${kind}:${params.seq}`;
      if (params.requesterId) {
        rows.push({
          userId: params.requesterId,
          ticketId: params.ticketId,
          kind,
          dedupeKey,
          createdAt: params.now,
          updatedAt: params.now,
        });
      }
      if (kind === "not_live") {
        if (adminIds === null) {
          const admins = await tx.userRole.findMany({
            where: {
              role: { key: "administrator", deletedAt: null },
              user: { isActive: true, deletedAt: null },
            },
            select: { userId: true },
          });
          adminIds = [...new Set(admins.map((a) => a.userId))];
        }
        for (const adminId of adminIds) {
          if (adminId === params.requesterId) continue;
          rows.push({
            userId: adminId,
            ticketId: params.ticketId,
            kind,
            dedupeKey,
            createdAt: params.now,
            updatedAt: params.now,
          });
        }
      }
    }

    if (rows.length > 0) {
      await tx.agentNotification.createMany({ data: rows, skipDuplicates: true });
    }
  }

  async markTicketKindsRead(
    tx: DbClient,
    ticketId: string,
    kinds: NotificationKind[],
    now: Date,
  ): Promise<void> {
    if (kinds.length === 0) return;
    await tx.agentNotification.updateMany({
      where: { ticketId, kind: { in: kinds }, readAt: null },
      data: { readAt: now },
    });
  }

  async countUnread(userId: string): Promise<number> {
    return this.prisma.agentNotification.count({
      where: { userId, readAt: null },
    });
  }

  private async readActiveRoleKeys(userId: string): Promise<string[]> {
    const rows = await this.prisma.userRole.findMany({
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

  async list(user: CurrentUser, query: { unread?: string; limit?: number }) {
    const roleKeys = await this.readActiveRoleKeys(user.id);
    const limit = Math.min(Math.max(query.limit ?? 20, 1), 100);
    const unreadOnly = query.unread === "1" || query.unread === "true";

    const rows = await this.prisma.agentNotification.findMany({
      where: {
        userId: user.id,
        ...(unreadOnly ? { readAt: null } : {}),
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit,
      include: {
        ticket: {
          select: {
            id: true,
            ticketNo: true,
            title: true,
            requesterId: true,
            visibility: true,
            execState: true,
            execSnapshot: true,
            cancelledAt: true,
            acceptedAt: true,
            revertedByTicketNo: true,
          },
        },
      },
    });

    const items = rows.map((row) => {
      const readLevel = resolveTicketReadLevel(
        roleKeys,
        row.ticket.requesterId === user.id,
        row.ticket.visibility,
      );
      const redacted = readLevel === "redacted" || readLevel === "none";
      const display = resolveDisplayStatus({
        execState: row.ticket.execState,
        execSnapshot: row.ticket.execSnapshot,
        cancelledAt: row.ticket.cancelledAt,
        acceptedAt: row.ticket.acceptedAt,
        revertedByTicketNo: row.ticket.revertedByTicketNo,
      });
      return {
        id: row.id,
        ticket_id: row.ticketId,
        ticket_no: row.ticket.ticketNo,
        title: redacted ? "财务工单" : row.ticket.title,
        redacted,
        kind: row.kind,
        display_status: display.display_status,
        read_at: row.readAt ? row.readAt.toISOString() : null,
        created_at: row.createdAt.toISOString(),
      };
    });

    return { items };
  }

  async markRead(user: CurrentUser, body: { ids?: string[]; ticket_id?: string }) {
    const hasIds = Array.isArray(body.ids) && body.ids.length > 0;
    const hasTicketId = typeof body.ticket_id === "string" && body.ticket_id.length > 0;
    if (!hasIds && !hasTicketId) {
      throw new BadRequestException({
        code: "VALIDATION_ERROR",
        message: "必须提供 ids 或 ticket_id",
      });
    }
    const now = this.clock();
    const where: Prisma.AgentNotificationWhereInput = {
      userId: user.id,
      readAt: null,
    };
    if (hasIds) where.id = { in: body.ids };
    if (hasTicketId) where.ticketId = body.ticket_id;

    const result = await this.prisma.agentNotification.updateMany({
      where,
      data: { readAt: now },
    });
    return { updated: result.count };
  }
}
