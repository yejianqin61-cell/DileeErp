import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../../platform/database/prisma.service";
import { resolveDisplayStatus } from "./display-status";
import { diceCoefficient } from "./ticket-intake-utils";
import { resolveTicketReadLevel } from "./ticket-policy";

export type SimilarTicketItem = {
  ticket_id: string;
  ticket_no: string | null;
  title: string;
  display_status: string;
};

export type TicketLookupRow = {
  id: string;
  ticketNo: string | null;
  title: string;
  clientRequestId: string | null;
  execState: string | null;
  execSnapshot: unknown;
  cancelledAt: Date | null;
  acceptedAt: Date | null;
  revertedByTicketNo: string | null;
};

const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;
const SIMILARITY_THRESHOLD = 0.35;
const MAX_SIMILAR_RESULTS = 3;
const MAX_CANDIDATES = 500;
const FINISHED_STATES = ["done", "failed", "rolled_back"];

@Injectable()
export class TicketIntakeReadService {
  private readonly logger = new Logger("agent-tickets");

  constructor(private readonly prisma: PrismaService) {}

  async listTicketsByClientRequestIds(
    userId: string,
    clientRequestIds: readonly string[],
  ): Promise<TicketLookupRow[]> {
    if (clientRequestIds.length === 0) return [];
    return this.prisma.agentTicket.findMany({
      where: { requesterId: userId, clientRequestId: { in: [...clientRequestIds] } },
      select: {
        id: true,
        ticketNo: true,
        title: true,
        clientRequestId: true,
        execState: true,
        execSnapshot: true,
        cancelledAt: true,
        acceptedAt: true,
        revertedByTicketNo: true,
      },
    });
  }

  async findSimilarTickets(
    userId: string,
    roleKeys: readonly string[],
    title: string,
    originalText: string,
    now: () => Date = () => new Date(),
  ): Promise<SimilarTicketItem[]> {
    try {
      if (roleKeys.length === 0) return [];
      const since = new Date(now().getTime() - SIXTY_DAYS_MS);
      const rows = await this.prisma.agentTicket.findMany({
        where: {
          OR: [
            { createdAt: { gte: since } },
            { cancelledAt: null, execState: null },
            { cancelledAt: null, execState: { notIn: FINISHED_STATES } },
          ],
        },
        orderBy: { updatedAt: "desc" },
        take: MAX_CANDIDATES,
        select: {
          id: true,
          ticketNo: true,
          title: true,
          originalText: true,
          requesterId: true,
          visibility: true,
          execState: true,
          execSnapshot: true,
          cancelledAt: true,
          acceptedAt: true,
          revertedByTicketNo: true,
        },
      });
      const draftCombined = `${title} ${originalText}`;
      const scored: Array<{ score: number; item: SimilarTicketItem }> = [];
      for (const row of rows) {
        const readLevel = resolveTicketReadLevel(roleKeys, row.requesterId === userId, row.visibility);
        if (readLevel !== "full") continue;
        const score = Math.max(
          diceCoefficient(title, row.title),
          diceCoefficient(draftCombined, `${row.title} ${row.originalText}`),
        );
        if (score < SIMILARITY_THRESHOLD) continue;
        const display = resolveDisplayStatus({
          execState: row.execState,
          execSnapshot: row.execSnapshot,
          cancelledAt: row.cancelledAt,
          acceptedAt: row.acceptedAt,
          revertedByTicketNo: row.revertedByTicketNo,
        });
        scored.push({
          score,
          item: {
            ticket_id: row.id,
            ticket_no: row.ticketNo,
            title: row.title,
            display_status: display.display_status,
          },
        });
      }
      scored.sort((a, b) => b.score - a.score);
      return scored.slice(0, MAX_SIMILAR_RESULTS).map((entry) => entry.item);
    } catch (error) {
      const reason = error instanceof Error ? error.name : "unknown";
      this.logger.error(`相似工单查询失败（userId=${userId}，error=${reason}）`);
      return [];
    }
  }
}
