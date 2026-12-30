import { Inject, Injectable, OnModuleDestroy, Optional } from "@nestjs/common";
import { EventEmitter } from "node:events";
import type { Response } from "express";
import { PrismaService } from "../../platform/database/prisma.service";
import { resolveDisplayStatus } from "./display-status";
import { resolveTicketReadLevel } from "./ticket-policy";
import { TICKET_CLOCK } from "./ticket-clock";

const POLL_INTERVAL_MS = 5_000;
const HEARTBEAT_MS = 15_000;
const LOOKBACK_MS = 10_000;
const PRUNE_WINDOW_MS = 60_000;
const ROLE_CACHE_TTL_MS = 30_000;
const MAX_CONNECTIONS_PER_USER = 5;
const CHANGE_EVENT = "changed";

type RoleCacheEntry = {
  roleKeys: string[];
  expiresAt: number;
};

type ConnectionHandle = {
  close: () => void;
};

function parseLastEventId(raw: string | string[] | undefined): { ms: number; ticketId: string } | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || typeof value !== "string") return null;
  const idx = value.indexOf(":");
  if (idx <= 0) return null;
  const ms = Number(value.slice(0, idx));
  const ticketId = value.slice(idx + 1).trim();
  if (!Number.isFinite(ms) || ms < 0 || ticketId.length === 0) return null;
  return { ms, ticketId };
}

@Injectable()
export class TicketEventsService implements OnModuleDestroy {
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
    const nowMs = Date.now();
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
    const parsed = parseLastEventId(lastEventIdHeader);
    const nowMs = this.clock().getTime();
    let cursorMs = parsed ? parsed.ms : nowMs;
    const initialFloorMs = parsed ? null : nowMs;
    const sentVersion = new Map<string, number>();
    if (parsed) {
      sentVersion.set(parsed.ticketId, parsed.ms);
    }

    response.status(200);
    response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    response.setHeader("Cache-Control", "no-cache");
    response.setHeader("Connection", "keep-alive");
    response.setHeader("X-Accel-Buffering", "no");
    response.flushHeaders?.();

    const write = (chunk: string) => {
      if (!response.writableEnded) {
        response.write(chunk);
      }
    };

    let closed = false;
    let flushing = false;
    let pendingFlush = false;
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
      if (flushing) {
        pendingFlush = true;
        return;
      }
      flushing = true;
      try {
        do {
          pendingFlush = false;
          const roleKeys = await this.getRoleKeys(userId).catch(() => [] as string[]);
          if (closed || response.writableEnded) return;
          if (roleKeys.length === 0) {
            cleanup();
            return;
          }

          const lookbackFloor = cursorMs - LOOKBACK_MS;
          const queryFloorMs = initialFloorMs === null ? lookbackFloor : Math.max(initialFloorMs, lookbackFloor);
          const rows = await this.prisma.agentTicket.findMany({
            where: { updatedAt: { gte: new Date(queryFloorMs) } },
            orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
            select: {
              id: true,
              ticketNo: true,
              requesterId: true,
              visibility: true,
              execState: true,
              execSnapshot: true,
              cancelledAt: true,
              acceptedAt: true,
              revertedByTicketNo: true,
              updatedAt: true,
            },
          });
          if (closed || response.writableEnded) return;

          let sentInBatch = false;
          for (const row of rows) {
            const updatedAtMs = row.updatedAt.getTime();
            const prevSent = sentVersion.get(row.id);
            if (prevSent !== undefined && updatedAtMs <= prevSent) {
              continue;
            }
            const readLevel = resolveTicketReadLevel(
              roleKeys,
              row.requesterId === userId,
              row.visibility,
            );
            if (readLevel === "none") {
              sentVersion.set(row.id, updatedAtMs);
              if (updatedAtMs > cursorMs) cursorMs = updatedAtMs;
              continue;
            }
            const display = resolveDisplayStatus({
              execState: row.execState,
              execSnapshot: row.execSnapshot,
              cancelledAt: row.cancelledAt,
              acceptedAt: row.acceptedAt,
              revertedByTicketNo: row.revertedByTicketNo,
            });
            const eventId = `${updatedAtMs}:${row.id}`;
            const payload = {
              ticket_id: row.id,
              ticket_no: row.ticketNo,
              display_status: display.display_status,
              updated_at: row.updatedAt.toISOString(),
            };
            write(`id: ${eventId}\ndata: ${JSON.stringify(payload)}\n\n`);
            sentVersion.set(row.id, updatedAtMs);
            if (updatedAtMs > cursorMs) cursorMs = updatedAtMs;
            sentInBatch = true;
            lastSentAt = Date.now();
          }

          if (sentVersion.size > 1000) {
            const pruneBefore = cursorMs - PRUNE_WINDOW_MS;
            for (const [id, ts] of sentVersion.entries()) {
              if (ts < pruneBefore) sentVersion.delete(id);
            }
          }

          if (!sentInBatch && Date.now() - lastSentAt >= HEARTBEAT_MS) {
            write(": ping\n\n");
            lastSentAt = Date.now();
          }
        } while (pendingFlush && !closed && !response.writableEnded);
      } catch {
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

    if (parsed) {
      await flush();
    } else {
      const initialRoles = await this.getRoleKeys(userId).catch(() => [] as string[]);
      if (initialRoles.length === 0) {
        cleanup();
      }
    }

    await done;
  }
}
