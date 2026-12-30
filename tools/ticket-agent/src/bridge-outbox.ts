import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import type { StoredTicket, TicketStore } from './ticket-store.ts'

export type BridgeEventType = 'snapshot' | 'progress' | 'notice'

export interface BridgeEvent {
  readonly bot_ticket_id: string
  readonly web_ticket_id: string | null
  readonly ticket_no: string
  readonly seq: number
  readonly type: BridgeEventType
  readonly at: string
  readonly data: Record<string, unknown>
}

export interface PendingOutboxEntry {
  readonly fileName: string
  readonly event: BridgeEvent
}

interface OutboxSeqState {
  nextOrder: number
  tickets: Record<string, number>
  signatures: Record<string, string>
}

export interface BridgeOutboxOptions {
  readonly ticketsDir: string
  readonly store: TicketStore
  readonly log?: (line: string) => void
  readonly now?: () => Date
  readonly logThrottleMs?: number
  readonly writeEventFile?: (targetPath: string, event: BridgeEvent) => void
}

const TRUNCATION_SUFFIX = '…[truncated]'
const MAX_BOT_TICKET_ID = 64
const MAX_TICKET_NO = 20
const MAX_ORIGINAL_TEXT = 16_000
const MAX_SUMMARY = 4_000
const MAX_DETAIL = 2_000
const MAX_RELEASE = 200
const MAX_REF = 200
const MAX_PHASE = 80
const MAX_NOTICE = 4_000
const DEFAULT_LOG_THROTTLE_MS = 30_000

function truncateString(value: string, maxLen: number): string {
  if (value.length <= maxLen) return value
  if (maxLen <= TRUNCATION_SUFFIX.length) return value.slice(0, maxLen)
  return `${value.slice(0, maxLen - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`
}

function truncateOptional(value: string | null | undefined, maxLen: number): string | null {
  if (typeof value !== 'string') return null
  return truncateString(value, maxLen)
}

function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
  writeFileSync(tmp, `${JSON.stringify(value)}\n`, 'utf8')
  renameSync(tmp, path)
}

function readJson(path: string): unknown | null {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function isValidEvent(value: unknown): value is BridgeEvent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.bot_ticket_id === 'string' &&
    rec.bot_ticket_id.length > 0 &&
    typeof rec.ticket_no === 'string' &&
    rec.ticket_no.length > 0 &&
    typeof rec.seq === 'number' &&
    Number.isSafeInteger(rec.seq) &&
    rec.seq >= 1 &&
    (rec.type === 'snapshot' || rec.type === 'progress' || rec.type === 'notice') &&
    typeof rec.at === 'string' &&
    typeof rec.data === 'object' &&
    rec.data !== null &&
    !Array.isArray(rec.data)
  )
}

function parseOrderFromName(fileName: string): number {
  const match = /^(\d+)-/.exec(fileName)
  if (!match) return 0
  const parsed = Number(match[1])
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0
}

export function buildSnapshotData(ticket: StoredTicket): Record<string, unknown> {
  return {
    state: ticket.state,
    turns_count: ticket.turns.length,
    original_text: truncateString(ticket.turns[0]?.text ?? '', MAX_ORIGINAL_TEXT),
    created_at: ticket.createdAt,
    updated_at: ticket.updatedAt,
    branch: truncateOptional(ticket.branch, MAX_REF),
    base_sha: truncateOptional(ticket.baseSha, MAX_REF),
    revert_of: truncateOptional(ticket.revertOf, MAX_REF),
    reverted_by: truncateOptional(ticket.revertedBy, MAX_REF),
    watch: ticket.watch
      ? {
          asked_at: ticket.watch.askedAt,
          detail: truncateString(ticket.watch.detail, MAX_DETAIL),
          decided: ticket.watch.decided,
        }
      : null,
    result: ticket.result
      ? {
          outcome: ticket.result.outcome,
          summary: truncateString(ticket.result.summary, MAX_SUMMARY),
          duration_ms: ticket.result.durationMs,
          at: ticket.result.at,
        }
      : null,
    deploy: ticket.deploy
      ? {
          ok: ticket.deploy.ok,
          rolled_back: ticket.deploy.rolledBack,
          release: truncateString(ticket.deploy.release, MAX_RELEASE),
          failure: truncateOptional(ticket.deploy.failure, MAX_DETAIL),
          warning: truncateOptional(ticket.deploy.warning, MAX_DETAIL),
          at: ticket.deploy.at,
        }
      : null,
  }
}

export function snapshotSignature(snapshot: Record<string, unknown>): string {
  const { updated_at: _ignored, ...rest } = snapshot
  return JSON.stringify(rest)
}

export class BridgeOutbox {
  private readonly outboxDir: string
  private readonly deadDir: string
  private readonly seqPath: string
  private readonly store: TicketStore
  private readonly log: (line: string) => void
  private readonly now: () => Date
  private readonly logThrottleMs: number
  private readonly writeEventFile: (targetPath: string, event: BridgeEvent) => void
  private readonly lastSnapshotSignatures = new Map<string, string>()
  private readonly lastErrorLogAt = new Map<string, number>()
  private readonly dirtySnapshots = new Set<string>()
  private seqState: OutboxSeqState | null = null

  constructor(options: BridgeOutboxOptions) {
    this.outboxDir = join(options.ticketsDir, 'outbox')
    this.deadDir = join(this.outboxDir, 'dead')
    this.seqPath = join(options.ticketsDir, 'outbox-seq.json')
    this.store = options.store
    this.log = options.log ?? ((line) => console.log(line))
    this.now = options.now ?? (() => new Date())
    this.logThrottleMs = options.logThrottleMs ?? DEFAULT_LOG_THROTTLE_MS
    this.writeEventFile =
      options.writeEventFile ?? ((targetPath, event) => writeJsonAtomic(targetPath, event))
    this.ensureDirs()
  }

  private logThrottled(key: string, line: string): void {
    const nowMs = this.now().getTime()
    const prev = this.lastErrorLogAt.get(key)
    if (prev !== undefined && nowMs - prev < this.logThrottleMs) {
      return
    }
    this.lastErrorLogAt.set(key, nowMs)
    this.log(line)
  }

  private ensureDirs(): void {
    try {
      mkdirSync(this.outboxDir, { recursive: true })
    } catch (error) {
      this.log(`[outbox] ensure dir failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private ensureDeadDir(): void {
    mkdirSync(this.deadDir, { recursive: true })
  }

  private scanDirForMax(dir: string, state: OutboxSeqState): void {
    if (!existsSync(dir)) return
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const order = parseOrderFromName(name)
      if (order >= state.nextOrder) {
        state.nextOrder = order + 1
      }
      const parsed = readJson(join(dir, name))
      if (isValidEvent(parsed)) {
        const prev = state.tickets[parsed.bot_ticket_id] ?? 0
        if (parsed.seq > prev) {
          state.tickets[parsed.bot_ticket_id] = parsed.seq
        }
      }
    }
  }

  private loadSeqState(): OutboxSeqState {
    if (this.seqState !== null) return this.seqState
    const raw = readJson(this.seqPath)
    if (
      typeof raw === 'object' &&
      raw !== null &&
      !Array.isArray(raw) &&
      typeof (raw as Record<string, unknown>).nextOrder === 'number' &&
      Number.isSafeInteger((raw as Record<string, unknown>).nextOrder) &&
      (raw as Record<string, unknown>).nextOrder as number >= 1 &&
      typeof (raw as Record<string, unknown>).tickets === 'object' &&
      (raw as Record<string, unknown>).tickets !== null &&
      !Array.isArray((raw as Record<string, unknown>).tickets)
    ) {
      const rec = raw as {
        nextOrder: number
        tickets: Record<string, number>
        signatures?: Record<string, unknown>
      }
      const signatures: Record<string, string> = {}
      if (
        typeof rec.signatures === 'object' &&
        rec.signatures !== null &&
        !Array.isArray(rec.signatures)
      ) {
        for (const [k, v] of Object.entries(rec.signatures)) {
          if (typeof v === 'string') {
            signatures[k] = v
            if (!this.lastSnapshotSignatures.has(k)) {
              this.lastSnapshotSignatures.set(k, v)
            }
          }
        }
      }
      const tickets: Record<string, number> = {}
      const invalidTicketIds = new Set<string>()
      for (const [k, v] of Object.entries(rec.tickets)) {
        if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) {
          tickets[k] = v
        } else {
          invalidTicketIds.add(k)
        }
      }
      const state: OutboxSeqState = {
        nextOrder: rec.nextOrder,
        tickets,
        signatures,
      }
      if (invalidTicketIds.size > 0) {
        const scanned: OutboxSeqState = { nextOrder: state.nextOrder, tickets: {}, signatures: {} }
        this.scanDirForMax(this.outboxDir, scanned)
        this.scanDirForMax(this.deadDir, scanned)
        if (scanned.nextOrder > state.nextOrder) {
          state.nextOrder = scanned.nextOrder
        }
        for (const ticketId of invalidTicketIds) {
          const fromScan = scanned.tickets[ticketId] ?? 0
          const fromStore = this.store.get(ticketId)?.eventSeq ?? 0
          const safeStore = Number.isSafeInteger(fromStore) && fromStore >= 0 ? fromStore : 0
          state.tickets[ticketId] = Math.max(fromScan, safeStore)
        }
      }
      this.seqState = state
      return state
    }

    const recovered: OutboxSeqState = { nextOrder: 1, tickets: {}, signatures: {} }
    this.scanDirForMax(this.outboxDir, recovered)
    this.scanDirForMax(this.deadDir, recovered)
    for (const ticket of this.store.all()) {
      const recorded = ticket.eventSeq ?? 0
      const prev = recovered.tickets[ticket.id] ?? 0
      if (recorded > prev) {
        recovered.tickets[ticket.id] = recorded
      }
    }
    this.seqState = recovered
    return recovered
  }

  private allocateAndPersist(botTicketId: string): { order: number; seq: number } {
    const state = this.loadSeqState()
    const order = state.nextOrder
    const prevSeq = state.tickets[botTicketId] ?? 0
    const storeSeq = this.store.get(botTicketId)?.eventSeq ?? 0
    const seq = Math.max(prevSeq, storeSeq) + 1
    state.nextOrder = order + 1
    state.tickets[botTicketId] = seq
    writeJsonAtomic(this.seqPath, state)
    try {
      this.store.setEventSeq(botTicketId, seq)
    } catch (error) {
      this.log(
        `[outbox] persist eventSeq failed ticket=${botTicketId}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return { order, seq }
  }

  advanceSeqTo(botTicketId: string, minSeq: number): void {
    if (!Number.isSafeInteger(minSeq) || minSeq <= 0) return
    try {
      const state = this.loadSeqState()
      const current = Math.max(
        state.tickets[botTicketId] ?? 0,
        this.store.get(botTicketId)?.eventSeq ?? 0,
      )
      if (minSeq <= current) return
      state.tickets[botTicketId] = minSeq
      writeJsonAtomic(this.seqPath, state)
      try {
        this.store.setEventSeq(botTicketId, minSeq)
      } catch (error) {
        this.logThrottled(
          `event-seq:${botTicketId}`,
          `[outbox] persist eventSeq failed ticket=${botTicketId}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    } catch (error) {
      this.logThrottled(
        `advance-seq:${botTicketId}`,
        `[outbox] advance seq failed ticket=${botTicketId}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  private persistSignature(botTicketId: string, sig: string): void {
    try {
      const state = this.loadSeqState()
      state.signatures[botTicketId] = sig
      writeJsonAtomic(this.seqPath, state)
    } catch (error) {
      this.logThrottled(
        `persist-sig:${botTicketId}`,
        `[outbox] persist signature failed ticket=${botTicketId}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  private enqueueEvent(
    ticket: StoredTicket,
    type: BridgeEventType,
    data: Record<string, unknown>,
    at?: string,
  ): BridgeEvent | null {
    try {
      mkdirSync(this.outboxDir, { recursive: true })
      const { order, seq } = this.allocateAndPersist(ticket.id)
      const event: BridgeEvent = {
        bot_ticket_id: truncateString(ticket.id, MAX_BOT_TICKET_ID),
        web_ticket_id: ticket.webTicketId ?? null,
        ticket_no: truncateString(ticket.no, MAX_TICKET_NO),
        seq,
        type,
        at: at ?? this.now().toISOString(),
        data,
      }
      const fileName = `${String(order).padStart(12, '0')}-${event.bot_ticket_id}-${seq}.json`
      this.writeEventFile(join(this.outboxDir, fileName), event)
      return event
    } catch (error) {
      this.logThrottled(
        `enqueue:${type}:${ticket.id}`,
        `[outbox] enqueue ${type} failed ticket=${ticket.no}: ${error instanceof Error ? error.message : String(error)}`,
      )
      return null
    }
  }

  enqueueSnapshot(
    ticket: StoredTicket,
    options?: { force?: boolean; at?: string },
  ): BridgeEvent | null {
    this.loadSeqState()
    const data = buildSnapshotData(ticket)
    const sig = snapshotSignature(data)
    if (!options?.force && this.lastSnapshotSignatures.get(ticket.id) === sig) {
      return null
    }
    const event = this.enqueueEvent(ticket, 'snapshot', data, options?.at)
    if (event === null) {
      this.dirtySnapshots.add(ticket.id)
      return null
    }
    this.dirtySnapshots.delete(ticket.id)
    this.lastSnapshotSignatures.set(ticket.id, sig)
    this.persistSignature(ticket.id, sig)
    return event
  }

  enqueueProgress(
    ticket: StoredTicket,
    phase: string,
    filesChanged: number,
    options?: { at?: string },
  ): BridgeEvent | null {
    return this.enqueueEvent(
      ticket,
      'progress',
      {
        phase: truncateString(phase, MAX_PHASE),
        files_changed: Math.max(0, Math.round(filesChanged)),
      },
      options?.at,
    )
  }

  enqueueNotice(
    ticket: StoredTicket,
    text: string,
    options?: { at?: string; kind?: 'question' },
  ): BridgeEvent | null {
    const data: Record<string, unknown> = { text: truncateString(text, MAX_NOTICE) }
    if (options?.kind === 'question') {
      data.kind = 'question'
    }
    return this.enqueueEvent(ticket, 'notice', data, options?.at)
  }

  dirtySnapshotCount(): number {
    return this.dirtySnapshots.size
  }

  flushDirtySnapshots(): number {
    if (this.dirtySnapshots.size === 0) return 0
    let flushed = 0
    for (const ticketId of [...this.dirtySnapshots]) {
      const latest = this.store.get(ticketId)
      if (latest === null) {
        this.dirtySnapshots.delete(ticketId)
        continue
      }
      if (this.enqueueSnapshot(latest, { force: true }) !== null) {
        flushed += 1
      }
    }
    return flushed
  }

  peekFirst(): PendingOutboxEntry | null {
    if (!existsSync(this.outboxDir)) return null
    let names: string[]
    try {
      names = readdirSync(this.outboxDir)
        .filter((name) => name.endsWith('.json') && !name.includes('.tmp-'))
        .sort()
    } catch (error) {
      this.logThrottled(
        'list',
        `[outbox] list failed: ${error instanceof Error ? error.message : String(error)}`,
      )
      return null
    }
    for (const fileName of names) {
      const fullPath = join(this.outboxDir, fileName)
      const parsed = readJson(fullPath)
      if (!isValidEvent(parsed)) {
        this.moveToDead(fileName, 'corrupt-json')
        continue
      }
      return { fileName, event: parsed }
    }
    return null
  }

  listPending(): PendingOutboxEntry[] {
    if (!existsSync(this.outboxDir)) return []
    let names: string[]
    try {
      names = readdirSync(this.outboxDir)
        .filter((name) => name.endsWith('.json') && !name.includes('.tmp-'))
        .sort()
    } catch (error) {
      this.log(`[outbox] list failed: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
    const entries: PendingOutboxEntry[] = []
    for (const fileName of names) {
      const fullPath = join(this.outboxDir, fileName)
      const parsed = readJson(fullPath)
      if (!isValidEvent(parsed)) {
        this.moveToDead(fileName, 'corrupt-json')
        continue
      }
      entries.push({ fileName, event: parsed })
    }
    return entries
  }

  remove(fileName: string): void {
    try {
      unlinkSync(join(this.outboxDir, fileName))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        this.log(
          `[outbox] remove failed file=${fileName}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  moveToDead(fileName: string, reason: string): void {
    try {
      this.ensureDeadDir()
      renameSync(join(this.outboxDir, fileName), join(this.deadDir, fileName))
      this.log(`[outbox] moved to dead file=${fileName} reason=${reason}`)
    } catch (error) {
      this.log(
        `[outbox] move to dead failed file=${fileName} reason=${reason}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
}
