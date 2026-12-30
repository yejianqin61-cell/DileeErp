import { Logger } from "@nestjs/common";
import type { PrismaClient } from "@prisma/client";
import { resolveDisplayStatus } from "../agent-tickets/display-status";
import { diceCoefficient } from "../agent-tickets/ticket-intake-utils";
import { resolveTicketReadLevel } from "../agent-tickets/ticket-policy";
import type { SimilarTicketItem } from "../agent-tickets/ticket-intake-read.service";
import type { AgentRoleReader } from "./query-permission.guard";

export type { SimilarTicketItem };

const logger = new Logger("business-query-agent");

export type SimilarTicketFinder = (
  userId: string,
  title: string,
  originalText: string,
) => Promise<SimilarTicketItem[]>;

const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;
const SIMILARITY_THRESHOLD = 0.35;
const MAX_SIMILAR_RESULTS = 3;
const MAX_CANDIDATES = 500;
const FINISHED_STATES = ["done", "failed", "rolled_back"];

export function createSimilarTicketFinder(
  client: Pick<PrismaClient, "agentTicket">,
  roleReader: AgentRoleReader,
  now: () => Date = () => new Date(),
): SimilarTicketFinder {
  return async (userId: string, title: string, originalText: string): Promise<SimilarTicketItem[]> => {
    try {
      const roleKeys = await roleReader.readActiveRoleKeys(userId);
      if (roleKeys.length === 0) return [];
      const since = new Date(now().getTime() - SIXTY_DAYS_MS);
      const rows = await client.agentTicket.findMany({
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
      logger.error(`相似工单查询失败（userId=${userId}，error=${reason}）`);
      return [];
    }
  };
}
