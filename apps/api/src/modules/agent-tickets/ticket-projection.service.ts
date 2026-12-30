import { ConflictException, Inject, Injectable, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { PrismaService } from "../../platform/database/prisma.service";
import { TICKET_CLOCK } from "./ticket-clock";
import { TicketEventsService } from "./ticket-events.service";
import { TicketNotificationsService } from "./ticket-notifications.service";
import type { HeartbeatDto, ImportTicketDto, WorkerEventItemDto } from "./worker.dto";

export { TICKET_CLOCK };
export const WORKER_ONLINE_WINDOW_MS = 90_000;

const REVERT_LINK_STATES = new Set(["gated", "deploying", "done"]);
const MAX_UNIQUE_RETRIES = 3;

function normalizeEventData(
  type: WorkerEventItemDto["type"],
  data: Record<string, unknown>,
): Record<string, unknown> {
  if (type !== "notice" || !Object.prototype.hasOwnProperty.call(data, "kind")) {
    return data;
  }
  if (data.kind === "question") {
    return data;
  }
  const rest = { ...data };
  delete rest.kind;
  return rest;
}

const TICKET_RECORD_SELECT = {
  id: true,
  botTicketId: true,
  ticketNo: true,
  source: true,
  requesterId: true,
  title: true,
  originalText: true,
  execState: true,
  execSnapshot: true,
  lastSeq: true,
  liveAt: true,
  liveRelease: true,
  acceptedAt: true,
  cancelledAt: true,
  revertedByTicketNo: true,
  updatedAt: true,
} as const;

type DbClient = Prisma.TransactionClient | PrismaService;

type SnapshotShape = {
  state?: unknown;
  turns_count?: unknown;
  original_text?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
  revert_of?: unknown;
  deploy?: {
    ok?: unknown;
    release?: unknown;
    at?: unknown;
  } | null;
  result?: Record<string, unknown> | null;
};

type TicketRecord = {
  id: string;
  botTicketId: string | null;
  ticketNo: string | null;
  source: string;
  requesterId: string | null;
  title: string;
  originalText: string;
  execState: string | null;
  execSnapshot: Prisma.JsonValue | null;
  lastSeq: number;
  liveAt: Date | null;
  liveRelease: string | null;
  acceptedAt: Date | null;
  cancelledAt: Date | null;
  revertedByTicketNo: string | null;
  updatedAt: Date;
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

function stripSnapshotUpdatedAt(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const copy: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  delete copy.updated_at;
  return copy;
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

function defaultTitle(text: string | null | undefined, fallback: string): string {
  const firstLine = (text ?? "").split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (firstLine.length === 0) return fallback.slice(0, 120);
  return firstLine.slice(0, 40);
}

function asObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function parseOptionalDate(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

@Injectable()
export class TicketProjectionService {
  private readonly clock: () => Date;

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: TicketEventsService,
    private readonly notifications: TicketNotificationsService,
    @Optional() @Inject(TICKET_CLOCK) clock?: () => Date,
  ) {
    this.clock = clock ?? (() => new Date());
  }

  now(): Date {
    return this.clock();
  }

  private async runWithUniqueRetry<T>(fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await fn();
      } catch (error) {
        if (isUniqueConstraintError(error) && attempt < MAX_UNIQUE_RETRIES) {
          continue;
        }
        throw error;
      }
    }
  }

  async lockTickets(tx: DbClient, ticketIds: string[]): Promise<void> {
    const uniqueIds = [...new Set(ticketIds)].sort();
    if (uniqueIds.length === 0) return;
    await tx.$queryRaw`
      SELECT "id" FROM "agent_tickets"
      WHERE "id" IN (${Prisma.join(uniqueIds.map((id) => Prisma.sql`${id}::uuid`))})
      ORDER BY "id" ASC
      FOR UPDATE
    `;
  }

  async reconcileIdentity(
    tx: DbClient,
    ticketId: string,
    ticketNo: string,
    botTicketId: string,
  ): Promise<void> {
    const ticket = await tx.agentTicket.findUnique({
      where: { id: ticketId },
      select: { id: true, botTicketId: true, ticketNo: true },
    });
    if (!ticket) {
      throw new ConflictException({ code: "TICKET_UNKNOWN", message: "工单不存在" });
    }
    if (ticket.botTicketId && ticket.botTicketId !== botTicketId) {
      throw new ConflictException({ code: "TICKET_IDENTITY_CONFLICT", message: "工单身份标识冲突" });
    }
    if (ticket.ticketNo && ticket.ticketNo !== ticketNo) {
      throw new ConflictException({ code: "TICKET_IDENTITY_CONFLICT", message: "工单编号冲突" });
    }
    const otherByBot = await tx.agentTicket.findFirst({
      where: { botTicketId, NOT: { id: ticketId } },
      select: { id: true },
    });
    if (otherByBot) {
      throw new ConflictException({ code: "TICKET_IDENTITY_CONFLICT", message: "bot_ticket_id 已被占用" });
    }
    const otherByNo = await tx.agentTicket.findFirst({
      where: { ticketNo, NOT: { id: ticketId } },
      select: { id: true },
    });
    if (otherByNo) {
      throw new ConflictException({ code: "TICKET_IDENTITY_CONFLICT", message: "ticket_no 已被占用" });
    }
    if (ticket.botTicketId === botTicketId && ticket.ticketNo === ticketNo) {
      return;
    }
    try {
      await tx.agentTicket.update({
        where: { id: ticketId },
        data: { botTicketId, ticketNo },
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ConflictException({ code: "TICKET_IDENTITY_CONFLICT", message: "工单身份标识或编号已被占用" });
      }
      throw error;
    }
  }

  async markSubmitRejected(tx: DbClient, ticketId: string, summary: string, at: Date): Promise<void> {
    const ticket = await tx.agentTicket.findUnique({
      where: { id: ticketId },
      select: { execSnapshot: true, lastSeq: true },
    });
    if (!ticket || ticket.lastSeq > 0 || ticket.execSnapshot !== null) {
      return;
    }
    const prev = asObject(ticket.execSnapshot);
    const prevResult = asObject(prev.result);
    const nextSnapshot: Record<string, unknown> = {
      ...prev,
      state: "failed",
      result: {
        ...prevResult,
        outcome: "failed",
        summary,
        at: at.toISOString(),
      },
    };
    await tx.agentTicket.update({
      where: { id: ticketId },
      data: {
        execState: "failed",
        execSnapshot: nextSnapshot as Prisma.InputJsonValue,
      },
    });
  }

  async markCancelled(tx: DbClient, ticketId: string, at: Date): Promise<void> {
    await tx.agentTicket.update({
      where: { id: ticketId },
      data: { cancelledAt: at },
    });
    await this.notifications.markTicketKindsRead(
      tx,
      ticketId,
      ["needs_info", "stalled", "awaiting_acceptance", "failed", "not_live"],
      at,
    );
  }

  async touchWorker(
    workerId: string,
    version: string,
    extra?: { queueLength: number; currentTicketNo: string | null },
  ): Promise<Date> {
    const now = this.now();
    await this.prisma.agentTicketWorker.upsert({
      where: { workerId },
      create: {
        workerId,
        version,
        queueLength: extra?.queueLength ?? 0,
        currentTicketNo: extra?.currentTicketNo ?? null,
        lastSeenAt: now,
      },
      update: {
        version,
        lastSeenAt: now,
        ...(extra
          ? {
              queueLength: extra.queueLength,
              currentTicketNo: extra.currentTicketNo,
            }
          : {}),
      },
    });
    return now;
  }

  async recordHeartbeat(dto: HeartbeatDto): Promise<{ ok: true; last_seen_at: string }> {
    const now = await this.touchWorker(dto.worker_id, dto.version, {
      queueLength: dto.queue_length,
      currentTicketNo: dto.current_ticket_no ?? null,
    });
    return { ok: true, last_seen_at: now.toISOString() };
  }

  async getWorkerStatus(): Promise<{
    online: boolean;
    last_seen_at: string | null;
    current_ticket_no: string | null;
    queue_length: number;
  }> {
    const worker = await this.prisma.agentTicketWorker.findFirst({
      orderBy: { lastSeenAt: "desc" },
    });
    if (!worker) {
      return { online: false, last_seen_at: null, current_ticket_no: null, queue_length: 0 };
    }
    const online = this.now().getTime() - worker.lastSeenAt.getTime() <= WORKER_ONLINE_WINDOW_MS;
    return {
      online,
      last_seen_at: worker.lastSeenAt.toISOString(),
      current_ticket_no: worker.currentTicketNo,
      queue_length: worker.queueLength,
    };
  }

  async ingestEvents(events: WorkerEventItemDto[]): Promise<{
    accepted: number;
    duplicates: number;
    behind: Array<{ bot_ticket_id: string; last_seq: number }>;
  }> {
    let anyChanged = false;
    const result = await this.runWithUniqueRetry(() =>
      this.prisma.$transaction(async (tx) => {
        anyChanged = false;
        const webIds = new Set<string>();
        const botIds = new Set<string>();
        const ticketNos = new Set<string>();
        for (const event of events) {
          if (event.web_ticket_id) webIds.add(event.web_ticket_id);
          botIds.add(event.bot_ticket_id);
          ticketNos.add(event.ticket_no);
          if (event.type === "snapshot") {
            const revertOf = (event.data as SnapshotShape).revert_of;
            if (typeof revertOf === "string" && revertOf.length > 0) {
              ticketNos.add(revertOf);
            }
          }
        }
        const orClauses: Prisma.AgentTicketWhereInput[] = [];
        if (webIds.size > 0) orClauses.push({ id: { in: [...webIds] } });
        if (botIds.size > 0) orClauses.push({ botTicketId: { in: [...botIds] } });
        if (ticketNos.size > 0) orClauses.push({ ticketNo: { in: [...ticketNos] } });
        if (orClauses.length > 0) {
          const matched = await tx.agentTicket.findMany({
            where: { OR: orClauses },
            select: { id: true },
          });
          await this.lockTickets(tx, matched.map((row) => row.id));
        }

        let accepted = 0;
        let duplicates = 0;
        const cache = new Map<string, TicketRecord>();
        const behindTicketIds = new Map<string, string>();

        for (const event of events) {
          const ticket = await this.resolveOrCreateTicket(tx, event, cache);
          const preLastSeq = ticket.lastSeq;
          const eventAt = new Date(event.at);
          const normalizedData = normalizeEventData(event.type, event.data);
          const inserted = await tx.agentTicketEvent.createMany({
            data: [
              {
                ticketId: ticket.id,
                seq: event.seq,
                type: event.type,
                data: normalizedData as Prisma.InputJsonValue,
                at: eventAt,
              },
            ],
            skipDuplicates: true,
          });
          if (inserted.count === 0) {
            duplicates += 1;
            const existing = await tx.agentTicketEvent.findUnique({
              where: { ticketId_seq: { ticketId: ticket.id, seq: event.seq } },
              select: { type: true, at: true, data: true },
            });
            if (
              existing &&
              (existing.type !== event.type ||
                existing.at.getTime() !== eventAt.getTime() ||
                stableStringify(existing.data) !== stableStringify(normalizedData))
            ) {
              behindTicketIds.set(ticket.id, event.bot_ticket_id);
            }
            continue;
          }
          accepted += 1;
          if (event.seq < preLastSeq) {
            behindTicketIds.set(ticket.id, event.bot_ticket_id);
          }
          if (event.seq > ticket.lastSeq) {
            const updated = await this.applyProjection(tx, ticket, event);
            if (updated.execSnapshot !== ticket.execSnapshot || updated.execState !== ticket.execState) {
              anyChanged = true;
            }
            cache.set(updated.id, updated);
          }
        }

        const behind: Array<{ bot_ticket_id: string; last_seq: number }> = [];
        for (const [ticketId, botTicketId] of behindTicketIds.entries()) {
          const current = cache.get(ticketId);
          behind.push({ bot_ticket_id: botTicketId, last_seq: current?.lastSeq ?? 0 });
        }

        return { accepted, duplicates, behind };
      }),
    );
    if (anyChanged) {
      this.events.emitChanged();
    }
    return result;
  }

  private async resolveOrCreateTicket(
    tx: Prisma.TransactionClient,
    event: WorkerEventItemDto,
    cache: Map<string, TicketRecord>,
  ): Promise<TicketRecord> {
    if (event.web_ticket_id) {
      let ticket = cache.get(event.web_ticket_id) ?? null;
      if (!ticket) {
        ticket = await tx.agentTicket.findUnique({
          where: { id: event.web_ticket_id },
          select: TICKET_RECORD_SELECT,
        });
      }
      if (!ticket) {
        throw new ConflictException({ code: "TICKET_UNKNOWN", message: "找不到对应的工单" });
      }
      await this.reconcileIdentity(tx, ticket.id, event.ticket_no, event.bot_ticket_id);
      const merged: TicketRecord = {
        ...ticket,
        botTicketId: event.bot_ticket_id,
        ticketNo: event.ticket_no,
      };
      cache.set(merged.id, merged);
      return merged;
    }

    for (const cached of cache.values()) {
      if (cached.botTicketId === event.bot_ticket_id) {
        await this.reconcileIdentity(tx, cached.id, event.ticket_no, event.bot_ticket_id);
        return { ...cached, ticketNo: event.ticket_no };
      }
    }

    const existing = await tx.agentTicket.findUnique({
      where: { botTicketId: event.bot_ticket_id },
      select: TICKET_RECORD_SELECT,
    });
    if (existing) {
      await this.reconcileIdentity(tx, existing.id, event.ticket_no, event.bot_ticket_id);
      const merged: TicketRecord = { ...existing, ticketNo: event.ticket_no };
      cache.set(merged.id, merged);
      return merged;
    }

    const existingByNo = await tx.agentTicket.findUnique({
      where: { ticketNo: event.ticket_no },
      select: { id: true },
    });
    if (existingByNo) {
      throw new ConflictException({ code: "TICKET_IDENTITY_CONFLICT", message: "ticket_no 已被占用" });
    }

    const snap = event.type === "snapshot" ? (event.data as SnapshotShape) : {};
    const originalText = typeof snap.original_text === "string" ? snap.original_text : "";
    const created = await tx.agentTicket.create({
      data: {
        botTicketId: event.bot_ticket_id,
        ticketNo: event.ticket_no,
        source: "feishu",
        requesterId: null,
        title: defaultTitle(originalText, event.ticket_no),
        originalText,
        lastSeq: 0,
      },
      select: TICKET_RECORD_SELECT,
    });
    cache.set(created.id, created);
    return created;
  }

  private async applyProjection(
    tx: Prisma.TransactionClient,
    ticket: TicketRecord,
    event: WorkerEventItemDto,
  ): Promise<TicketRecord> {
    if (event.type !== "snapshot") {
      await tx.agentTicket.update({
        where: { id: ticket.id },
        data: { lastSeq: event.seq },
      });
      return { ...ticket, lastSeq: event.seq };
    }

    const snap = event.data as SnapshotShape;
    const oldSnap = asObject(ticket.execSnapshot) as SnapshotShape;
    const sameContent =
      ticket.execSnapshot !== null &&
      stableStringify(stripSnapshotUpdatedAt(ticket.execSnapshot)) ===
        stableStringify(stripSnapshotUpdatedAt(event.data));
    if (sameContent) {
      await tx.agentTicket.update({
        where: { id: ticket.id },
        data: { lastSeq: event.seq, updatedAt: ticket.updatedAt },
      });
      return { ...ticket, lastSeq: event.seq };
    }

    const newState = typeof snap.state === "string" ? snap.state : ticket.execState;
    const oldTurns = typeof oldSnap.turns_count === "number" ? oldSnap.turns_count : 0;
    const newTurns = typeof snap.turns_count === "number" ? snap.turns_count : oldTurns;

    const now = this.now();
    const data: Prisma.AgentTicketUpdateInput = {
      execState: newState,
      execSnapshot: event.data as Prisma.InputJsonValue,
      lastSeq: event.seq,
      updatedAt: now,
    };

    let nextTitle = ticket.title;
    let nextOriginalText = ticket.originalText;
    if (
      ticket.originalText.length === 0 &&
      typeof snap.original_text === "string" &&
      snap.original_text.length > 0
    ) {
      nextOriginalText = snap.original_text;
      data.originalText = nextOriginalText;
      if (ticket.title.length === 0 || (ticket.ticketNo !== null && ticket.title === ticket.ticketNo)) {
        nextTitle = defaultTitle(snap.original_text, ticket.ticketNo ?? event.ticket_no);
        data.title = nextTitle;
      }
    }

    let nextLiveAt = ticket.liveAt;
    let nextLiveRelease = ticket.liveRelease;
    let nextAcceptedAt = ticket.acceptedAt;

    if (newState === "done" && snap.deploy?.ok === true && !ticket.liveAt) {
      nextLiveAt = parseOptionalDate(snap.deploy.at) ?? new Date(event.at);
      nextLiveRelease = typeof snap.deploy.release === "string" ? snap.deploy.release : null;
      data.liveAt = nextLiveAt;
      data.liveRelease = nextLiveRelease;
    }

    if (newTurns > oldTurns && ticket.execState === "done" && newState !== "done") {
      data.acceptedAt = null;
      data.acceptedBy = null;
      data.acceptanceKind = null;
      data.liveAt = null;
      data.liveRelease = null;
      nextLiveAt = null;
      nextLiveRelease = null;
      nextAcceptedAt = null;
    }

    const saved = await tx.agentTicket.update({
      where: { id: ticket.id },
      data,
      select: { updatedAt: true },
    });

    await this.notifications.syncForProjection(tx, {
      ticketId: ticket.id,
      source: ticket.source,
      requesterId: ticket.requesterId,
      seq: event.seq,
      prev: {
        execState: ticket.execState,
        execSnapshot: ticket.execSnapshot,
        cancelledAt: ticket.cancelledAt,
        acceptedAt: ticket.acceptedAt,
        revertedByTicketNo: ticket.revertedByTicketNo,
      },
      next: {
        execState: newState,
        execSnapshot: event.data,
        cancelledAt: ticket.cancelledAt,
        acceptedAt: nextAcceptedAt,
        revertedByTicketNo: ticket.revertedByTicketNo,
      },
      now,
    });

    if (
      typeof snap.revert_of === "string" &&
      snap.revert_of.length > 0 &&
      typeof newState === "string" &&
      REVERT_LINK_STATES.has(newState)
    ) {
      await tx.agentTicket.updateMany({
        where: { ticketNo: snap.revert_of },
        data: { revertedByTicketNo: event.ticket_no },
      });
    }

    return {
      ...ticket,
      title: nextTitle,
      originalText: nextOriginalText,
      execState: newState,
      execSnapshot: event.data as Prisma.JsonValue,
      lastSeq: event.seq,
      liveAt: nextLiveAt,
      liveRelease: nextLiveRelease,
      acceptedAt: nextAcceptedAt,
      updatedAt: saved.updatedAt,
    };
  }

  async importTickets(
    items: ImportTicketDto[],
  ): Promise<{ created: number; updated: number; skipped: number }> {
    const result = await this.runWithUniqueRetry(() =>
      this.prisma.$transaction(async (tx) => {
        const botIds = items.map((item) => item.bot_ticket_id);
        const ticketNos = items.map((item) => item.ticket_no);
        if (items.length > 0) {
          const matched = await tx.agentTicket.findMany({
            where: {
              OR: [
                { botTicketId: { in: botIds } },
                { ticketNo: { in: ticketNos } },
              ],
            },
            select: { id: true },
          });
          await this.lockTickets(tx, matched.map((row) => row.id));
        }

        let created = 0;
        let updated = 0;
        let skipped = 0;

        for (const item of items) {
          const existing = await tx.agentTicket.findFirst({
            where: {
              OR: [{ botTicketId: item.bot_ticket_id }, { ticketNo: item.ticket_no }],
            },
          });
          const snap = item.snapshot as SnapshotShape;
          const execState = typeof snap.state === "string" ? snap.state : null;
          const isTerminal = execState === "done" || execState === "failed";
          const deployOk = snap.deploy?.ok === true;
          const liveAt =
            execState === "done" && deployOk
              ? (parseOptionalDate(snap.deploy?.at) ?? parseOptionalDate(snap.updated_at) ?? this.now())
              : null;
          const liveRelease =
            execState === "done" && deployOk && typeof snap.deploy?.release === "string"
              ? snap.deploy.release
              : null;
          const originalText =
            typeof snap.original_text === "string"
              ? snap.original_text
              : (item.turns[0]?.text ?? "");
          const createdAt = parseOptionalDate(snap.created_at) ?? this.now();
          const updatedAt = parseOptionalDate(snap.updated_at) ?? createdAt;

          if (!existing) {
            const ticket = await tx.agentTicket.create({
              data: {
                botTicketId: item.bot_ticket_id,
                ticketNo: item.ticket_no,
                source: "import",
                requesterId: null,
                title: defaultTitle(originalText, item.ticket_no),
                originalText,
                execState,
                execSnapshot: item.snapshot as Prisma.InputJsonValue,
                lastSeq: item.last_seq,
                liveAt,
                liveRelease,
                acceptedAt: execState === "done" ? updatedAt : null,
                acceptanceKind: isTerminal ? "import" : null,
                createdAt,
                updatedAt,
              },
            });
            if (item.turns.length > 0) {
              await tx.agentTicketMessage.createMany({
                data: item.turns.map((turn, index) => ({
                  ticketId: ticket.id,
                  authorId: null,
                  kind: turn.kind.slice(0, 20),
                  body: turn.text,
                  clientRequestId: `import:${index}`,
                  createdAt: new Date(turn.at),
                })),
                skipDuplicates: true,
              });
            }
            created += 1;
            continue;
          }

          if (existing.source !== "import") {
            skipped += 1;
            continue;
          }

          if (existing.botTicketId !== item.bot_ticket_id || existing.ticketNo !== item.ticket_no) {
            throw new ConflictException({ code: "TICKET_IDENTITY_CONFLICT", message: "工单身份标识冲突" });
          }

          if (item.last_seq > existing.lastSeq) {
            await tx.agentTicket.update({
              where: { id: existing.id },
              data: {
                execState,
                execSnapshot: item.snapshot as Prisma.InputJsonValue,
                lastSeq: item.last_seq,
                liveAt: existing.liveAt ?? liveAt,
                liveRelease: existing.liveRelease ?? liveRelease,
                acceptedAt: execState === "done" ? (existing.acceptedAt ?? updatedAt) : existing.acceptedAt,
                acceptanceKind: isTerminal ? (existing.acceptanceKind ?? "import") : existing.acceptanceKind,
                updatedAt,
              },
            });
            if (item.turns.length > 0) {
              await tx.agentTicketMessage.createMany({
                data: item.turns.map((turn, index) => ({
                  ticketId: existing.id,
                  authorId: null,
                  kind: turn.kind.slice(0, 20),
                  body: turn.text,
                  clientRequestId: `import:${index}`,
                  createdAt: new Date(turn.at),
                })),
                skipDuplicates: true,
              });
            }
            updated += 1;
          } else {
            skipped += 1;
          }
        }

        return { created, updated, skipped };
      }),
    );
    if (result.created > 0 || result.updated > 0) {
      this.events.emitChanged();
    }
    return result;
  }
}
