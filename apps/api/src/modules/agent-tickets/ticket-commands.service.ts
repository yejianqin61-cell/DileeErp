import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { EventEmitter } from "node:events";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../platform/database/prisma.service";
import { TICKET_CLOCK, TicketProjectionService } from "./ticket-projection.service";
import type { AckCommandDto, ClaimCommandDto } from "./worker.dto";

export { TICKET_CLOCK };

const LEASE_DURATION_MS = 60_000;
const WAIT_POLL_MS = 1_000;
const CANDIDATE_BATCH_SIZE = 50;
const COMMAND_WAKE_EVENT = "command_available";

export type ClaimedCommand = {
  command_id: string;
  type: string;
  ticket_id: string;
  ticket_no: string | null;
  payload: unknown;
  attempt: number;
  lease_until: string;
};

function stableStringify(value: unknown): string {
  if (value === null || value === undefined || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`).join(",")}}`;
}

function normalizeAckResult(dto: AckCommandDto) {
  return {
    status: dto.status,
    ticket_no: dto.ticket_no ?? null,
    code: dto.code ?? null,
    message: dto.message ?? null,
    data: dto.data ?? null,
  };
}

@Injectable()
export class TicketCommandsService {
  private readonly clock: () => Date;
  private readonly emitter = new EventEmitter();

  constructor(
    private readonly prisma: PrismaService,
    private readonly projection: TicketProjectionService,
    @Optional() @Inject(TICKET_CLOCK) clock?: () => Date,
  ) {
    this.clock = clock ?? (() => new Date());
    this.emitter.setMaxListeners(0);
  }

  now(): Date {
    return this.clock();
  }

  notifyCommandAvailable(): void {
    this.emitter.emit(COMMAND_WAKE_EVENT);
  }

  async claim(dto: ClaimCommandDto, signal?: AbortSignal): Promise<{ command: ClaimedCommand | null }> {
    const waitMs = Math.min(Math.max(dto.wait_ms ?? 0, 0), 20_000);
    await this.projection.touchWorker(dto.worker_id, dto.version);
    const deadline = Date.now() + waitMs;

    while (true) {
      if (signal?.aborted) {
        return { command: null };
      }
      const command = await this.claimOnce(dto.worker_id);
      if (command) {
        if (signal?.aborted) {
          await this.releaseClaim(command, dto.worker_id);
          return { command: null };
        }
        return { command };
      }
      const remaining = deadline - Date.now();
      if (waitMs <= 0 || remaining <= 0) {
        return { command: null };
      }
      await this.waitForWake(Math.min(remaining, WAIT_POLL_MS), signal);
    }
  }

  private waitForWake(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.emitter.off(COMMAND_WAKE_EVENT, done);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.emitter.once(COMMAND_WAKE_EVENT, done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  private async claimOnce(workerId: string): Promise<ClaimedCommand | null> {
    const now = this.now();
    let skip = 0;

    while (true) {
      const candidates = await this.prisma.agentTicketCommand.findMany({
        where: {
          OR: [
            { state: "pending" },
            { state: "leased", leaseUntil: { lte: now } },
          ],
        },
        orderBy: { queueNo: "asc" },
        skip,
        take: CANDIDATE_BATCH_SIZE,
        select: {
          id: true,
          ticketId: true,
          queueNo: true,
          state: true,
          leaseUntil: true,
        },
      });
      if (candidates.length === 0) return null;

      for (const candidate of candidates) {
        const earlier = await this.prisma.agentTicketCommand.findFirst({
          where: {
            ticketId: candidate.ticketId,
            queueNo: { lt: candidate.queueNo },
            state: { in: ["pending", "leased"] },
          },
          select: { id: true },
        });
        if (earlier) continue;

        const leaseUntil = new Date(now.getTime() + LEASE_DURATION_MS);
        const whereCondition: Prisma.AgentTicketCommandWhereInput =
          candidate.state === "pending"
            ? { id: candidate.id, state: "pending" }
            : { id: candidate.id, state: "leased", leaseUntil: candidate.leaseUntil };

        const updated = await this.prisma.agentTicketCommand.updateMany({
          where: whereCondition,
          data: {
            state: "leased",
            attempt: { increment: 1 },
            leaseUntil,
            leasedBy: workerId,
            updatedAt: now,
          },
        });
        if (updated.count !== 1) continue;

        const claimed = await this.prisma.agentTicketCommand.findUnique({
          where: { id: candidate.id },
          include: { ticket: { select: { ticketNo: true } } },
        });
        if (!claimed || !claimed.leaseUntil) return null;

        return {
          command_id: claimed.id,
          type: claimed.type,
          ticket_id: claimed.ticketId,
          ticket_no: claimed.ticket.ticketNo,
          payload: claimed.payload,
          attempt: claimed.attempt,
          lease_until: claimed.leaseUntil.toISOString(),
        };
      }

      if (candidates.length < CANDIDATE_BATCH_SIZE) return null;
      skip += CANDIDATE_BATCH_SIZE;
    }
  }

  private async releaseClaim(command: ClaimedCommand, workerId: string): Promise<void> {
    const released = await this.prisma.agentTicketCommand.updateMany({
      where: {
        id: command.command_id,
        state: "leased",
        leasedBy: workerId,
        attempt: command.attempt,
        leaseUntil: new Date(command.lease_until),
      },
      data: {
        state: "pending",
        leaseUntil: null,
        leasedBy: null,
        updatedAt: this.now(),
      },
    });
    if (released.count === 1) {
      this.notifyCommandAvailable();
    }
  }

  async ack(commandId: string, dto: AckCommandDto): Promise<{ ok: true; command_id: string; status: string }> {
    const now = this.now();
    const normalized = normalizeAckResult(dto);
    const normalizedKey = stableStringify(normalized);

    const outcome = await this.prisma.$transaction(async (tx) => {
      const cmd = await tx.agentTicketCommand.findUnique({
        where: { id: commandId },
      });
      if (!cmd) {
        throw new NotFoundException({ code: "COMMAND_NOT_FOUND", message: "命令不存在" });
      }
      if (cmd.state === "accepted" || cmd.state === "rejected") {
        if (stableStringify(cmd.result) === normalizedKey) {
          return { ok: true as const, command_id: cmd.id, status: cmd.state };
        }
        throw new ConflictException({ code: "COMMAND_ALREADY_SETTLED", message: "命令已按不同结果确认" });
      }
      if (cmd.state !== "leased") {
        throw new ConflictException({ code: "INVALID_STATE", message: "命令尚未领取" });
      }

      if (dto.status === "accepted" && (cmd.type === "submit" || cmd.type === "revert_confirm")) {
        const botTicketId =
          dto.data && typeof dto.data.bot_ticket_id === "string" ? dto.data.bot_ticket_id : "";
        if (!dto.ticket_no || botTicketId.length === 0) {
          throw new BadRequestException({
            code: "INVALID_PAYLOAD",
            message: "确认 submit/revert_confirm 时必须提供 ticket_no 和 data.bot_ticket_id",
          });
        }
      }

      await this.projection.lockTickets(tx, [cmd.ticketId]);

      const updated = await tx.agentTicketCommand.updateMany({
        where: { id: cmd.id, state: "leased" },
        data: {
          state: dto.status,
          result: normalized as Prisma.InputJsonValue,
          settledAt: now,
          updatedAt: now,
        },
      });
      if (updated.count !== 1) {
        const latest = await tx.agentTicketCommand.findUnique({ where: { id: cmd.id } });
        if (latest && (latest.state === "accepted" || latest.state === "rejected") && stableStringify(latest.result) === normalizedKey) {
          return { ok: true as const, command_id: latest.id, status: latest.state };
        }
        throw new ConflictException({ code: "COMMAND_ALREADY_SETTLED", message: "命令已按不同结果确认" });
      }

      if (dto.status === "accepted") {
        if (cmd.type === "submit" || cmd.type === "revert_confirm") {
          const botTicketId = dto.data!.bot_ticket_id as string;
          await this.projection.reconcileIdentity(tx, cmd.ticketId, dto.ticket_no!, botTicketId);
        } else if (cmd.type === "cancel") {
          await this.projection.markCancelled(tx, cmd.ticketId, now);
        }
      } else if (cmd.type === "submit" || cmd.type === "revert_confirm") {
        const fallback = cmd.type === "revert_confirm" ? "撤销被拒绝" : "提交被拒绝";
        const summary = dto.message ?? dto.code ?? fallback;
        await this.projection.markSubmitRejected(tx, cmd.ticketId, summary, now);
      }

      return { ok: true as const, command_id: cmd.id, status: dto.status };
    });

    this.notifyCommandAvailable();
    return outcome;
  }
}
