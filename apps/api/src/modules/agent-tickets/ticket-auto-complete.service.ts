import { Inject, Injectable, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import { PrismaService } from "../../platform/database/prisma.service";
import { TicketEventsService } from "./ticket-events.service";
import { TICKET_CLOCK } from "./ticket-clock";
import { TicketProjectionService } from "./ticket-projection.service";

const AUTO_COMPLETE_INTERVAL_MS = 60 * 60 * 1000;
const AUTO_COMPLETE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

@Injectable()
export class TicketAutoCompleteService implements OnModuleInit, OnModuleDestroy {
  private readonly clock: () => Date;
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
    this.timer = setInterval(() => {
      void this.runOnce().catch(() => {});
    }, AUTO_COMPLETE_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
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
          liveAt: { not: null, lt: cutoff },
        },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      if (candidates.length === 0) return 0;

      const ids = candidates.map((row) => row.id);
      await this.projection.lockTickets(tx, ids);

      const eligible = await tx.agentTicket.findMany({
        where: {
          id: { in: ids },
          execState: "done",
          acceptedAt: null,
          cancelledAt: null,
          liveAt: { not: null, lt: cutoff },
        },
        select: { id: true },
      });
      if (eligible.length === 0) return 0;

      const eligibleIds = eligible.map((row) => row.id);
      const result = await tx.agentTicket.updateMany({
        where: {
          id: { in: eligibleIds },
          execState: "done",
          acceptedAt: null,
          cancelledAt: null,
          liveAt: { not: null, lt: cutoff },
        },
        data: {
          acceptedAt: now,
          acceptedBy: null,
          acceptanceKind: "timeout",
          updatedAt: now,
        },
      });

      if (result.count > 0) {
        await tx.agentNotification.updateMany({
          where: {
            ticketId: { in: eligibleIds },
            kind: "awaiting_acceptance",
            readAt: null,
          },
          data: { readAt: now },
        });
      }

      return result.count;
    });

    if (updatedCount > 0) {
      this.events.emitChanged();
    }
    return updatedCount;
  }
}
