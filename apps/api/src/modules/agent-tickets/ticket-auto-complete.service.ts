import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import { PrismaService } from "../../platform/database/prisma.service";
import { resolveDisplayStatus } from "./display-status";
import { TICKET_CLOCK } from "./ticket-clock";
import { TicketEventsService } from "./ticket-events.service";
import { FEEDBACK_COMMAND_TYPES, UNSETTLED_COMMAND_STATES } from "./ticket-policy";
import { TicketProjectionService } from "./ticket-projection.service";

const AUTO_COMPLETE_INITIAL_DELAY_MS = 60 * 1000;
const AUTO_COMPLETE_INTERVAL_MS = 60 * 60 * 1000;
const AUTO_COMPLETE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

@Injectable()
export class TicketAutoCompleteService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TicketAutoCompleteService.name);
  private readonly clock: () => Date;
  private initialTimer: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly projection: TicketProjectionService,
    private readonly events: TicketEventsService,
    @Optional() @Inject(TICKET_CLOCK) clock?: () => Date,
  ) {
    this.clock = clock ?? (() => new Date());
  }

  onModuleInit(): void {
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.runOnce().catch((err: unknown) => {
        this.logger.error(`auto-complete failed: ${this.errorName(err)}`);
      });
    }, AUTO_COMPLETE_INITIAL_DELAY_MS);
    this.initialTimer.unref?.();

    this.timer = setInterval(() => {
      void this.runOnce().catch((err: unknown) => {
        this.logger.error(`auto-complete failed: ${this.errorName(err)}`);
      });
    }, AUTO_COMPLETE_INTERVAL_MS);
    this.timer.unref?.();
  }

  private errorName(err: unknown): string {
    return err instanceof Error && err.name ? err.name : typeof err;
  }

  onModuleDestroy(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runOnce(): Promise<number> {
    const now = this.clock();
    const cutoff = new Date(now.getTime() - AUTO_COMPLETE_AFTER_MS);

    const updatedCount = await this.prisma.$transaction(async (tx) => {
      const candidates = await tx.agentTicket.findMany({
        where: {
          execState: "done",
          acceptedAt: null,
          cancelledAt: null,
          revertedByTicketNo: null,
          liveAt: { not: null, lt: cutoff },
        },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      if (candidates.length === 0) return 0;

      const ids = candidates.map((row) => row.id);
      await this.projection.lockTickets(tx, ids);

      const lockedRows = await tx.agentTicket.findMany({
        where: {
          id: { in: ids },
          execState: "done",
          acceptedAt: null,
          cancelledAt: null,
          revertedByTicketNo: null,
          liveAt: { not: null, lt: cutoff },
        },
        select: {
          id: true,
          execState: true,
          execSnapshot: true,
          cancelledAt: true,
          acceptedAt: true,
          revertedByTicketNo: true,
        },
      });
      const awaitingIds = lockedRows
        .filter((row) => {
          if (row.revertedByTicketNo !== null) return false;
          return (
            resolveDisplayStatus({
              execState: row.execState,
              execSnapshot: row.execSnapshot,
              cancelledAt: row.cancelledAt,
              acceptedAt: row.acceptedAt,
              revertedByTicketNo: row.revertedByTicketNo,
            }).display_status === "awaiting_acceptance"
          );
        })
        .map((row) => row.id);
      if (awaitingIds.length === 0) return 0;

      const pendingFeedbackRows = await tx.agentTicketCommand.findMany({
        where: {
          ticketId: { in: awaitingIds },
          type: { in: [...FEEDBACK_COMMAND_TYPES] },
          state: { in: [...UNSETTLED_COMMAND_STATES] },
        },
        select: { ticketId: true },
      });
      const blockedIds = new Set(pendingFeedbackRows.map((row) => row.ticketId));
      const eligibleIds = awaitingIds.filter((id) => !blockedIds.has(id));
      if (eligibleIds.length === 0) return 0;

      const result = await tx.agentTicket.updateMany({
        where: {
          id: { in: eligibleIds },
          execState: "done",
          acceptedAt: null,
          cancelledAt: null,
          revertedByTicketNo: null,
          liveAt: { not: null, lt: cutoff },
          commands: {
            none: {
              type: { in: [...FEEDBACK_COMMAND_TYPES] },
              state: { in: [...UNSETTLED_COMMAND_STATES] },
            },
          },
        },
        data: {
          acceptedAt: now,
          acceptedBy: null,
          acceptanceKind: "timeout",
          updatedAt: now,
        },
      });

      if (result.count > 0) {
        const updatedRows = await tx.agentTicket.findMany({
          where: {
            id: { in: eligibleIds },
            acceptedAt: now,
            acceptedBy: null,
            acceptanceKind: "timeout",
          },
          select: { id: true },
        });
        const updatedIds = updatedRows.map((row) => row.id);
        if (updatedIds.length > 0) {
          await tx.agentNotification.updateMany({
            where: {
              ticketId: { in: updatedIds },
              kind: "awaiting_acceptance",
              readAt: null,
            },
            data: { readAt: now },
          });
        }
      }

      return result.count;
    });

    if (updatedCount > 0) {
      this.events.emitChanged();
    }
    return updatedCount;
  }
}
