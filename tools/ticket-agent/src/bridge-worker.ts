import { BridgeClient, BridgeHttpError } from './bridge-client.ts'
import type { BridgeOutbox } from './bridge-outbox.ts'
import type { CommandOutcome, WorkerCommand } from './coordinator-commands.ts'
import type { TicketStore } from './ticket-store.ts'

export interface BridgeCommandExecutor {
  executeCommand(command: WorkerCommand): Promise<CommandOutcome>
}

export interface BridgeWorkerOptions {
  readonly client: BridgeClient
  readonly outbox: BridgeOutbox
  readonly store: TicketStore
  readonly coordinator: BridgeCommandExecutor
  readonly workerId: string
  readonly version: string
  readonly waitMs?: number
  readonly idlePollMs?: number
  readonly backoffBaseMs?: number
  readonly backoffMaxMs?: number
  readonly authRetryMs?: number
  readonly heartbeatIntervalMs?: number
  readonly jitter?: () => number
  readonly log?: (line: string) => void
}

const DEFAULT_WAIT_MS = 20_000
const DEFAULT_IDLE_POLL_MS = 100
const DEFAULT_BACKOFF_BASE_MS = 1_000
const DEFAULT_BACKOFF_MAX_MS = 30_000
const DEFAULT_AUTH_RETRY_MS = 30_000
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000

export class BridgeWorker {
  private readonly client: BridgeClient
  private readonly outbox: BridgeOutbox
  private readonly store: TicketStore
  private readonly coordinator: BridgeCommandExecutor
  private readonly workerId: string
  private readonly version: string
  private readonly waitMs: number
  private readonly idlePollMs: number
  private readonly backoffBaseMs: number
  private readonly backoffMaxMs: number
  private readonly authRetryMs: number
  private readonly heartbeatIntervalMs: number
  private readonly jitter: () => number
  private readonly log: (line: string) => void

  private stopping = false
  private claimStopping = false
  private started = false
  private unsubscribeStore: (() => void) | null = null
  private claimAbort: AbortController | null = null
  private claimLoopPromise: Promise<void> | null = null
  private outboxLoopPromise: Promise<void> | null = null
  private heartbeatLoopPromise: Promise<void> | null = null
  private readonly sleepWakers = new Set<() => void>()
  private readonly claimSleepWakers = new Set<() => void>()
  private readonly lastProgressPhase = new Map<string, string>()
  private readonly pendingResyncSeqs = new Map<string, number>()

  constructor(options: BridgeWorkerOptions) {
    this.client = options.client
    this.outbox = options.outbox
    this.store = options.store
    this.coordinator = options.coordinator
    this.workerId = options.workerId
    this.version = options.version
    this.waitMs = options.waitMs ?? DEFAULT_WAIT_MS
    this.idlePollMs = options.idlePollMs ?? DEFAULT_IDLE_POLL_MS
    this.backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS
    this.authRetryMs = options.authRetryMs ?? DEFAULT_AUTH_RETRY_MS
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    this.jitter = options.jitter ?? Math.random
    this.log = options.log ?? ((line) => console.log(line))
  }

  private computeBackoff(attempt: number): number {
    const raw = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.max(0, attempt))
    const spread = Math.round(raw * 0.2 * this.jitter())
    return Math.min(this.backoffMaxMs, raw + spread)
  }

  private sleep(ms: number): Promise<void> {
    if (this.stopping || ms <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.sleepWakers.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.sleepWakers.add(done)
    })
  }

  private sleepClaim(ms: number): Promise<void> {
    if (this.stopping || this.claimStopping || ms <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.claimSleepWakers.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.claimSleepWakers.add(done)
    })
  }

  private wakeAllSleeps(): void {
    for (const wake of [...this.sleepWakers]) {
      wake()
    }
    this.wakeClaimSleeps()
  }

  private wakeClaimSleeps(): void {
    for (const wake of [...this.claimSleepWakers]) {
      wake()
    }
  }

  private handleTicketChange(ticket: ReturnType<TicketStore['all']>[number]): void {
    this.outbox.enqueueSnapshot(ticket)
    if (ticket.state === 'building' && ticket.progress != null) {
      const phase = ticket.progress.phase
      if (phase !== this.lastProgressPhase.get(ticket.id)) {
        this.lastProgressPhase.set(ticket.id, phase)
        this.outbox.enqueueProgress(ticket, phase, ticket.progress.filesChanged)
      }
    } else {
      this.lastProgressPhase.delete(ticket.id)
    }
  }

  private enqueueStartupSnapshots(): void {
    const tickets = this.store.all()
    for (const ticket of tickets) {
      const isWeb = typeof ticket.webTicketId === 'string' && ticket.webTicketId.length > 0
      const hasSeq = typeof ticket.eventSeq === 'number' && ticket.eventSeq > 0
      if (isWeb || hasSeq) {
        this.outbox.enqueueSnapshot(ticket)
      }
    }
  }

  start(): void {
    if (this.started) return
    this.started = true
    this.stopping = false
    this.claimStopping = false

    this.unsubscribeStore = this.store.onChange((ticket) => {
      this.handleTicketChange(ticket)
    })
    this.enqueueStartupSnapshots()

    this.claimLoopPromise = this.runClaimLoop()
    this.outboxLoopPromise = this.runOutboxLoop()
    this.heartbeatLoopPromise = this.runHeartbeatLoop()
  }

  async stopClaiming(): Promise<void> {
    if (!this.started) return
    this.claimStopping = true
    this.claimAbort?.abort()
    this.wakeClaimSleeps()
    if (this.claimLoopPromise !== null) {
      await this.claimLoopPromise
      this.claimLoopPromise = null
    }
  }

  async flushOutbox(timeoutMs = 5_000): Promise<void> {
    if (!this.started) return
    const deadline = Date.now() + Math.max(0, timeoutMs)
    while (!this.stopping && Date.now() < deadline) {
      if (this.outbox.dirtySnapshotCount() > 0) {
        this.outbox.flushDirtySnapshots()
      }
      if (this.outbox.peekFirst() === null && this.outbox.dirtySnapshotCount() === 0) {
        return
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) return
      await this.sleep(Math.min(50, remaining))
    }
  }

  async stop(): Promise<void> {
    if (!this.started) return
    await this.stopClaiming()
    this.stopping = true
    this.wakeAllSleeps()
    if (this.outboxLoopPromise !== null) {
      await this.outboxLoopPromise
      this.outboxLoopPromise = null
    }
    if (this.heartbeatLoopPromise !== null) {
      await this.heartbeatLoopPromise
      this.heartbeatLoopPromise = null
    }
    this.unsubscribeStore?.()
    this.unsubscribeStore = null
    this.started = false
  }

  private async runClaimLoop(): Promise<void> {
    let failureAttempt = 0
    while (!this.stopping && !this.claimStopping) {
      const controller = new AbortController()
      this.claimAbort = controller
      try {
        const command = await this.client.claim({
          workerId: this.workerId,
          version: this.version,
          waitMs: this.waitMs,
          signal: controller.signal,
        })
        failureAttempt = 0
        if (this.stopping || this.claimStopping) break
        if (command === null) {
          await this.sleepClaim(this.idlePollMs)
          continue
        }
        const outcome = await this.coordinator.executeCommand(command)
        try {
          await this.client.ack(command.commandId, outcome)
        } catch (ackError) {
          if (ackError instanceof BridgeHttpError && (ackError.status === 401 || ackError.status === 404)) {
            this.log(`[bridge] ack 密钥或开关不匹配 status=${ackError.status}`)
          } else {
            this.log(
              `[bridge] ack failed command=${command.commandId}: ${ackError instanceof Error ? ackError.message : String(ackError)}`,
            )
          }
        }
      } catch (error) {
        if (this.stopping || this.claimStopping) break
        if (error instanceof BridgeHttpError && (error.status === 401 || error.status === 404)) {
          this.log(`[bridge] claim 密钥或开关不匹配 status=${error.status}`)
          await this.sleepClaim(this.authRetryMs)
          continue
        }
        const delay = this.computeBackoff(failureAttempt)
        failureAttempt += 1
        this.log(
          `[bridge] claim failed (retry in ${delay}ms): ${error instanceof Error ? error.message : String(error)}`,
        )
        await this.sleepClaim(delay)
      } finally {
        if (this.claimAbort === controller) {
          this.claimAbort = null
        }
      }
    }
  }

  private async runOutboxLoop(): Promise<void> {
    let failureAttempt = 0
    let dirtyFailureAttempt = 0
    let nextDirtyFlushAt = 0
    while (!this.stopping) {
      if (this.outbox.dirtySnapshotCount() > 0 && Date.now() >= nextDirtyFlushAt) {
        const prevDirty = this.outbox.dirtySnapshotCount()
        this.outbox.flushDirtySnapshots()
        const remainingDirty = this.outbox.dirtySnapshotCount()
        if (remainingDirty > 0 && remainingDirty >= prevDirty) {
          const delay = this.computeBackoff(dirtyFailureAttempt)
          dirtyFailureAttempt += 1
          nextDirtyFlushAt = Date.now() + delay
        } else {
          dirtyFailureAttempt = 0
          nextDirtyFlushAt = 0
        }
      }

      const entry = this.outbox.peekFirst()
      if (entry === null) {
        await this.sleep(this.idlePollMs)
        continue
      }

      try {
        const result = await this.client.sendEvents([entry.event])
        if (result.ok) {
          const isResyncEvent = this.pendingResyncSeqs.get(entry.event.bot_ticket_id) === entry.event.seq
          if (isResyncEvent) {
            this.pendingResyncSeqs.delete(entry.event.bot_ticket_id)
          }
          if (result.behind.length > 0) {
            const handled = new Set<string>()
            for (const item of result.behind) {
              if (handled.has(item.bot_ticket_id)) continue
              handled.add(item.bot_ticket_id)
              this.outbox.advanceSeqTo(item.bot_ticket_id, item.last_seq)
              if (isResyncEvent) {
                this.log(
                  `[bridge] behind reported on resync snapshot ticket=${item.bot_ticket_id} last_seq=${item.last_seq}`,
                )
                continue
              }
              if (this.pendingResyncSeqs.has(item.bot_ticket_id)) {
                continue
              }
              const ticket = this.store.get(item.bot_ticket_id)
              if (ticket !== null) {
                const resync = this.outbox.enqueueSnapshot(ticket, { force: true })
                if (resync !== null) {
                  this.pendingResyncSeqs.set(resync.bot_ticket_id, resync.seq)
                }
              }
            }
          }
          this.outbox.remove(entry.fileName)
          failureAttempt = 0
          continue
        }
        if (result.status === 401 || result.status === 404) {
          this.log(`[bridge] events 密钥或开关不匹配 status=${result.status}`)
          await this.sleep(this.authRetryMs)
          continue
        }
        const isPermanentEventError =
          result.status >= 400 &&
          result.status < 500 &&
          result.status !== 408 &&
          result.status !== 429
        if (isPermanentEventError) {
          if (this.pendingResyncSeqs.get(entry.event.bot_ticket_id) === entry.event.seq) {
            this.pendingResyncSeqs.delete(entry.event.bot_ticket_id)
          }
          this.outbox.moveToDead(entry.fileName, `${result.status}:${result.code ?? 'rejected'}`)
          failureAttempt = 0
          continue
        }
        const delay = this.computeBackoff(failureAttempt)
        failureAttempt += 1
        this.log(
          `[bridge] events failed status=${result.status} code=${result.code ?? ''} (retry in ${delay}ms): ${result.message}`,
        )
        await this.sleep(delay)
      } catch (error) {
        if (this.stopping) break
        const delay = this.computeBackoff(failureAttempt)
        failureAttempt += 1
        this.log(
          `[bridge] events error (retry in ${delay}ms): ${error instanceof Error ? error.message : String(error)}`,
        )
        await this.sleep(delay)
      }
    }
  }

  private async sendHeartbeatOnce(): Promise<boolean> {
    const tickets = this.store.all()
    const current = tickets.find((t) => t.state === 'building' || t.state === 'deploying') ?? null
    const queueLength = tickets.filter((t) => t.state === 'queued' || t.state === 'building').length
    try {
      await this.client.heartbeat({
        workerId: this.workerId,
        version: this.version,
        queueLength,
        currentTicketNo: current?.no ?? null,
      })
      return true
    } catch (error) {
      if (error instanceof BridgeHttpError && (error.status === 401 || error.status === 404)) {
        this.log(`[bridge] heartbeat 密钥或开关不匹配 status=${error.status}`)
        return false
      }
      this.log(
        `[bridge] heartbeat failed: ${error instanceof Error ? error.message : String(error)}`,
      )
      return false
    }
  }

  private async runHeartbeatLoop(): Promise<void> {
    let failureAttempt = 0
    while (!this.stopping) {
      const ok = await this.sendHeartbeatOnce()
      if (ok) {
        failureAttempt = 0
        await this.sleep(this.heartbeatIntervalMs)
      } else {
        const delay = Math.min(this.heartbeatIntervalMs, this.computeBackoff(failureAttempt))
        failureAttempt += 1
        await this.sleep(delay)
      }
    }
  }
}
