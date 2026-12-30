import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from "@nestjs/common";
import { EventEmitter } from "node:events";
import type { Prisma } from "@prisma/client";
import type { Response } from "express";
import { PrismaService } from "../../platform/database/prisma.service";
import { resolveDisplayStatus } from "./display-status";
import { TICKET_CLOCK } from "./ticket-clock";
import { resolveTicketReadLevel } from "./ticket-policy";

const POLL_INTERVAL_MS = 5_000;
const HEARTBEAT_MS = 15_000;
const LOOKBACK_MS = 10_000;
const PRUNE_WINDOW_MS = 60_000;
const ROLE_CACHE_TTL_MS = 20_000;
const MAX_CONNECTIONS_PER_USER = 5;
const MAX_WRITABLE_LENGTH_BYTES = 256 * 1024;
const MAX_LAST_EVENT_ID_FUTURE_MS = 60_000;
const MAX_LAST_EVENT_ID_AGE_MS = 24 * 60 * 60 * 1000;
const EVENT_PAGE_SIZE = 200;
const MAX_CONSECUTIVE_FAILURES = 5;
const CHANGE_EVENT = "changed";
const DIGITS_RE = /^\d+$/;

type RoleCacheEntry = {
  roleKeys: string[];
  expiresAt: number;
};

type ConnectionHandle = {
  close: () => void;
};

type SentEntry = {
  updatedAtMs: number;
  key: string;
};

function parseLastEventId(
  raw: string | string[] | undefined,
  nowMs: number,
): { ms: number; ticketId: string } | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || typeof value !== "string") return null;
  const idx = value.indexOf(":");
  if (idx <= 0) return null;
  const msPart = value.slice(0, idx);
  if (!DIGITS_RE.test(msPart)) return null;
  const ms = Number(msPart);
  const ticketId = value.slice(idx + 1).trim();
  if (!Number.isSafeInteger(ms) || ms < 0 || ticketId.length === 0) return null;
  if (ms > nowMs + MAX_LAST_EVENT_ID_FUTURE_MS) return null;
  if (ms < nowMs - MAX_LAST_EVENT_ID_AGE_MS) return null;
  if (Number.isNaN(new Date(ms).getTime())) return null;
  return { ms, ticketId };
}

@Injectable()
export class TicketEventsService implements OnModuleDestroy {
  private readonly logger = new Logger(TicketEventsService.name);
  private readonly clock: () => Date;
  private readonly emitter = new EventEmitter();
  private readonly roleCache = new Map<string, RoleCacheEntry>();
  private readonly connectionsByUser = new Map<string, ConnectionHandle[]>();
  private activeTimers = 0;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(TICKET_CLOCK) clock?: () => Date,
  ) {
    this.clock = clock ?? (() => new Date());
    this.emitter.setMaxListeners(0);
  }

  onModuleDestroy(): void {
    for (const handles of [...this.connectionsByUser.values()]) {
      for (const handle of [...handles]) {
        handle.close();
      }
    }
    this.connectionsByUser.clear();
    this.roleCache.clear();
  }

  emitChanged(): void {
    this.emitter.emit(CHANGE_EVENT);
  }

  invalidateRoleCache(userId?: string): void {
    if (userId) {
      this.roleCache.delete(userId);
    } else {
      this.roleCache.clear();
    }
  }

  getStats(): {
    activeConnections: number;
    changeListeners: number;
    activeTimers: number;
  } {
    let activeConnections = 0;
    for (const handles of this.connectionsByUser.values()) {
      activeConnections += handles.length;
    }
    return {
      activeConnections,
      changeListeners: this.emitter.listenerCount(CHANGE_EVENT),
      activeTimers: this.activeTimers,
    };
  }

  private async getRoleKeys(userId: string): Promise<string[]> {
    const nowMs = this.clock().getTime();
    const cached = this.roleCache.get(userId);
    if (cached && cached.expiresAt > nowMs) {
      return cached.roleKeys;
    }
    const rows = await this.prisma.userRole.findMany({
      where: {
        userId,
        user: { isActive: true, deletedAt: null },
        role: { deletedAt: null },
      },
      select: { role: { select: { key: true } } },
    });
    const roleKeys = rows.map((row) => row.role.key);
    this.roleCache.set(userId, { roleKeys, expiresAt: nowMs + ROLE_CACHE_TTL_MS });
    return roleKeys;
  }

  async subscribe(
    response: Response,
    userId: string,
    lastEventIdHeader?: string | string[],
  ): Promise<void> {
    const nowMs = this.clock().getTime();
    const parsed = parseLastEventId(lastEventIdHeader, nowMs);
    let cursorMs = parsed ? parsed.ms : nowMs;
    const sentVersion = new Map<string, SentEntry>();

    response.status(200);
    response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    response.setHeader("Cache-Control", "no-cache");
    response.setHeader("Connection", "keep-alive");
    response.setHeader("X-Accel-Buffering", "no");
    response.flushHeaders?.();

    let closed = false;
    let flushing = false;
    let pendingFlush = false;
    let consecutiveFailures = 0;
    let lastSentAt = Date.now();
    let pollTimer: NodeJS.Timeout | null = null;
    let doneResolve: (() => void) | null = null;
    const done = new Promise<void>((resolve) => {
      doneResolve = resolve;
    });

    const handle: ConnectionHandle = {
      close: () => cleanup(),
    };

    const userHandles = this.connectionsByUser.get(userId) ?? [];
    while (userHandles.length >= MAX_CONNECTIONS_PER_USER) {
      const oldest = userHandles.shift();
      oldest?.close();
    }
    userHandles.push(handle);
    this.connectionsByUser.set(userId, userHandles);

    const isSlowClient = () =>
      typeof response.writableLength === "number" && response.writableLength > MAX_WRITABLE_LENGTH_BYTES;

    const write = (chunk: string): boolean => {
      if (closed || response.writableEnded) return false;
      if (isSlowClient()) {
        cleanup();
        return false;
      }
      response.write(chunk);
      if (isSlowClient()) {
        cleanup();
        return false;
      }
      return true;
    };

    const onChanged = () => {
      void flush();
    };

    const onClose = () => {
      cleanup();
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      this.emitter.off(CHANGE_EVENT, onChanged);
      response.off("close", onClose);
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
        this.activeTimers = Math.max(0, this.activeTimers - 1);
      }
      const list = this.connectionsByUser.get(userId);
      if (list) {
        const idx = list.indexOf(handle);
        if (idx !== -1) list.splice(idx, 1);
        if (list.length === 0) this.connectionsByUser.delete(userId);
      }
      if (!response.writableEnded) {
        response.end();
      }
      doneResolve?.();
    };

    const flush = async () => {
      if (closed || response.writableEnded) return;
      if (isSlowClient()) {
        cleanup();
        return;
      }
      if (flushing) {
        pendingFlush = true;
        return;
      }
      flushing = true;
      try {
        do {
          pendingFlush = false;
          const roleKeys = await this.getRoleKeys(userId);
          if (closed || response.writableEnded) return;
          if (roleKeys.length === 0) {
            cleanup();
            return;
          }

          const queryFloor = new Date(cursorMs - LOOKBACK_MS);
          let pageCursor: { updatedAt: Date; id: string } | null = null;
          let sentInBatch = false;

          while (!closed && !response.writableEnded) {
            const where: Prisma.AgentTicketWhereInput = pageCursor
              ? {
                  OR: [
                    { updatedAt: { gt: pageCursor.updatedAt } },
                    { updatedAt: pageCursor.updatedAt, id: { gt: pageCursor.id } },
                  ],
                }
              : { updatedAt: { gte: queryFloor } };

            const rows = await this.prisma.agentTicket.findMany({
              where,
              orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
              take: EVENT_PAGE_SIZE,
              select: {
                id: true,
                ticketNo: true,
                requesterId: true,
                visibility: true,
                execState: true,
                execSnapshot: true,
                lastSeq: true,
                cancelledAt: true,
                acceptedAt: true,
                revertedByTicketNo: true,
                updatedAt: true,
              },
            });
            if (closed || response.writableEnded) return;

            for (const row of rows) {
              const updatedAtMs = row.updatedAt.getTime();
              const display = resolveDisplayStatus({
                execState: row.execState,
                execSnapshot: row.execSnapshot,
                cancelledAt: row.cancelledAt,
                acceptedAt: row.acceptedAt,
                revertedByTicketNo: row.revertedByTicketNo,
              });
              const versionKey = `${updatedAtMs}:${display.display_status}:${row.lastSeq}`;
              const prevSent = sentVersion.get(row.id);
              if (prevSent && prevSent.key === versionKey) {
                continue;
              }
              const readLevel = resolveTicketReadLevel(
                roleKeys,
                row.requesterId === userId,
                row.visibility,
              );
              if (readLevel === "none") {
                sentVersion.set(row.id, { updatedAtMs, key: versionKey });
                if (updatedAtMs > cursorMs) cursorMs = updatedAtMs;
                continue;
              }
              const eventId = `${updatedAtMs}:${row.id}`;
              const payload = {
                ticket_id: row.id,
                ticket_no: row.ticketNo,
                display_status: display.display_status,
                updated_at: row.updatedAt.toISOString(),
              };
              if (!write(`id: ${eventId}\ndata: ${JSON.stringify(payload)}\n\n`)) {
                return;
              }
              sentVersion.set(row.id, { updatedAtMs, key: versionKey });
              if (updatedAtMs > cursorMs) cursorMs = updatedAtMs;
              sentInBatch = true;
              lastSentAt = Date.now();
            }

            if (rows.length < EVENT_PAGE_SIZE) break;
            const last = rows[rows.length - 1];
            pageCursor = { updatedAt: last.updatedAt, id: last.id };
          }

          consecutiveFailures = 0;

          if (sentVersion.size > 1000) {
            const pruneBefore = cursorMs - PRUNE_WINDOW_MS;
            for (const [id, entry] of sentVersion.entries()) {
              if (entry.updatedAtMs < pruneBefore) sentVersion.delete(id);
            }
          }

          if (!sentInBatch && Date.now() - lastSentAt >= HEARTBEAT_MS) {
            if (!write(": ping\n\n")) {
              return;
            }
            lastSentAt = Date.now();
          }
        } while (pendingFlush && !closed && !response.writableEnded);
      } catch (error) {
        consecutiveFailures += 1;
        const errName = error instanceof Error ? error.name : "UnknownError";
        this.logger.error(
          `ticket events poll failed (${consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}): ${errName}`,
        );
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          cleanup();
        }
      } finally {
        flushing = false;
      }
    };

    this.emitter.on(CHANGE_EVENT, onChanged);
    response.on("close", onClose);
    pollTimer = setInterval(() => {
      void flush();
    }, POLL_INTERVAL_MS);
    pollTimer.unref?.();
    this.activeTimers += 1;

    await flush();
    await done;
  }
}
