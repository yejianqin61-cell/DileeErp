import type { BridgeEvent } from './bridge-outbox.ts'
import type { CommandOutcome, WorkerCommand, WorkerCommandType } from './coordinator-commands.ts'

export interface BridgeClientOptions {
  readonly baseUrl: string
  readonly workerKey: string
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

export interface ClaimedWorkerCommand extends WorkerCommand {
  readonly attempt: number
  readonly leaseUntil: string
}

export interface BehindEntry {
  readonly bot_ticket_id: string
  readonly last_seq: number
}

export interface EventsSendResult {
  readonly ok: true
  readonly accepted: number
  readonly duplicates: number
  readonly behind: readonly BehindEntry[]
}

export interface EventsErrorResult {
  readonly ok: false
  readonly status: number
  readonly code: string | null
  readonly message: string
}

export interface ImportTicketItem {
  readonly bot_ticket_id: string
  readonly ticket_no: string
  readonly last_seq: number
  readonly turns: ReadonlyArray<{
    readonly text: string
    readonly at: string
    readonly kind: 'create' | 'append'
  }>
  readonly snapshot: Record<string, unknown>
}

export interface ImportTicketsResult {
  readonly created: number
  readonly updated: number
  readonly skipped: number
}

export class BridgeHttpError extends Error {
  readonly status: number
  readonly code: string | null

  constructor(status: number, code: string | null, message: string) {
    super(message)
    this.name = 'BridgeHttpError'
    this.status = status
    this.code = code
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const MAX_ACK_MESSAGE = 2_000
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000

export function isLoopbackApiUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return false
  }
  return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

function formatErrorMessage(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.length > 0) return raw
  if (Array.isArray(raw)) {
    const parts = raw.filter((item): item is string => typeof item === 'string' && item.length > 0)
    if (parts.length > 0) return parts.join('; ')
  }
  return null
}

function extractErrorInfo(body: unknown, fallback: string): { code: string | null; message: string } {
  if (typeof body !== 'object' || body === null) {
    return { code: null, message: fallback }
  }
  const rec = body as Record<string, unknown>
  const nested =
    typeof rec.error === 'object' && rec.error !== null ? (rec.error as Record<string, unknown>) : null
  const code =
    typeof rec.code === 'string'
      ? rec.code
      : typeof nested?.code === 'string'
        ? nested.code
        : null
  const message =
    formatErrorMessage(rec.message) ??
    formatErrorMessage(nested?.message) ??
    fallback
  return { code, message }
}

function parseClaimedCommand(raw: unknown): ClaimedWorkerCommand | null {
  if (typeof raw !== 'object' || raw === null) return null
  const rec = raw as Record<string, unknown>
  if (
    typeof rec.command_id !== 'string' ||
    typeof rec.type !== 'string' ||
    typeof rec.ticket_id !== 'string'
  ) {
    return null
  }
  const payload =
    typeof rec.payload === 'object' && rec.payload !== null && !Array.isArray(rec.payload)
      ? (rec.payload as Record<string, unknown>)
      : {}
  return {
    commandId: rec.command_id,
    type: rec.type as WorkerCommandType,
    ticketId: rec.ticket_id,
    ticketNo: typeof rec.ticket_no === 'string' ? rec.ticket_no : null,
    payload,
    attempt: typeof rec.attempt === 'number' ? rec.attempt : 1,
    leaseUntil: typeof rec.lease_until === 'string' ? rec.lease_until : '',
  }
}

export class BridgeClient {
  private readonly baseUrl: string
  private readonly workerKey: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(options: BridgeClientOptions) {
    this.baseUrl = trimTrailingSlash(options.baseUrl)
    this.workerKey = options.workerKey
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  }

  private async post(
    path: string,
    body: unknown,
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<{ status: number; json: unknown }> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`request timeout after ${timeoutMs}ms`)), timeoutMs)
    const onExternalAbort = (): void => {
      controller.abort(externalSignal?.reason)
    }
    if (externalSignal !== undefined) {
      if (externalSignal.aborted) {
        onExternalAbort()
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      }
    }
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-worker-key': this.workerKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      let json: unknown = null
      if (text.length > 0) {
        try {
          json = JSON.parse(text)
        } catch {
          json = null
        }
      }
      return { status: response.status, json }
    } finally {
      clearTimeout(timer)
      if (externalSignal !== undefined) {
        externalSignal.removeEventListener('abort', onExternalAbort)
      }
    }
  }

  async claim(input: {
    workerId: string
    version: string
    waitMs: number
    signal?: AbortSignal
  }): Promise<ClaimedWorkerCommand | null> {
    const clampedWaitMs = Math.min(Math.max(Math.round(input.waitMs), 0), 20_000)
    const res = await this.post(
      '/internal/ticket-worker/claim',
      {
        worker_id: input.workerId,
        version: input.version,
        wait_ms: clampedWaitMs,
      },
      clampedWaitMs + this.timeoutMs,
      input.signal,
    )
    if (res.status < 200 || res.status >= 300) {
      const info = extractErrorInfo(res.json, `HTTP ${res.status}`)
      throw new BridgeHttpError(res.status, info.code, info.message)
    }
    const envelope = res.json as { data?: { command?: unknown } } | null
    return parseClaimedCommand(envelope?.data?.command ?? null)
  }

  async ack(commandId: string, outcome: CommandOutcome): Promise<void> {
    const body: Record<string, unknown> = { status: outcome.status }
    if (outcome.ticketNo !== undefined) body.ticket_no = outcome.ticketNo
    if (outcome.code !== undefined) body.code = outcome.code
    if (outcome.message !== undefined) {
      body.message =
        outcome.message.length > MAX_ACK_MESSAGE
          ? outcome.message.slice(0, MAX_ACK_MESSAGE)
          : outcome.message
    }
    if (outcome.data !== undefined) body.data = outcome.data

    const res = await this.post(
      `/internal/ticket-worker/commands/${encodeURIComponent(commandId)}/ack`,
      body,
      this.timeoutMs,
    )
    if (res.status < 200 || res.status >= 300) {
      const info = extractErrorInfo(res.json, `HTTP ${res.status}`)
      throw new BridgeHttpError(res.status, info.code, info.message)
    }
  }

  async sendEvents(events: readonly BridgeEvent[]): Promise<EventsSendResult | EventsErrorResult> {
    const res = await this.post('/internal/ticket-worker/events', { events }, this.timeoutMs)
    if (res.status < 200 || res.status >= 300) {
      const info = extractErrorInfo(res.json, `HTTP ${res.status}`)
      return {
        ok: false,
        status: res.status,
        code: info.code,
        message: info.message,
      }
    }
    const data = (
      res.json as { data?: { accepted?: unknown; duplicates?: unknown; behind?: unknown } } | null
    )?.data
    const behind: BehindEntry[] = []
    if (Array.isArray(data?.behind)) {
      for (const item of data.behind) {
        if (typeof item === 'object' && item !== null) {
          const rec = item as Record<string, unknown>
          if (
            typeof rec.bot_ticket_id === 'string' &&
            typeof rec.last_seq === 'number' &&
            Number.isSafeInteger(rec.last_seq) &&
            rec.last_seq >= 0
          ) {
            behind.push({ bot_ticket_id: rec.bot_ticket_id, last_seq: rec.last_seq })
          }
        }
      }
    }
    return {
      ok: true,
      accepted: typeof data?.accepted === 'number' ? data.accepted : events.length,
      duplicates: typeof data?.duplicates === 'number' ? data.duplicates : 0,
      behind,
    }
  }

  async heartbeat(input: {
    workerId: string
    version: string
    queueLength: number
    currentTicketNo: string | null
  }): Promise<void> {
    const res = await this.post(
      '/internal/ticket-worker/heartbeat',
      {
        worker_id: input.workerId,
        version: input.version,
        queue_length: Math.max(0, Math.round(input.queueLength)),
        current_ticket_no: input.currentTicketNo,
      },
      this.timeoutMs,
    )
    if (res.status < 200 || res.status >= 300) {
      const info = extractErrorInfo(res.json, `HTTP ${res.status}`)
      throw new BridgeHttpError(res.status, info.code, info.message)
    }
  }

  async importTickets(tickets: readonly ImportTicketItem[]): Promise<ImportTicketsResult> {
    const res = await this.post('/internal/ticket-worker/import', { tickets }, this.timeoutMs)
    if (res.status < 200 || res.status >= 300) {
      const info = extractErrorInfo(res.json, `HTTP ${res.status}`)
      throw new BridgeHttpError(res.status, info.code, info.message)
    }
    const raw = (
      res.json as {
        data?: { created?: unknown; updated?: unknown; skipped?: unknown }
        created?: unknown
        updated?: unknown
        skipped?: unknown
      } | null
    )
    const data = raw?.data ?? raw
    return {
      created: typeof data?.created === 'number' && Number.isSafeInteger(data.created) ? data.created : -1,
      updated: typeof data?.updated === 'number' && Number.isSafeInteger(data.updated) ? data.updated : -1,
      skipped: typeof data?.skipped === 'number' && Number.isSafeInteger(data.skipped) ? data.skipped : -1,
    }
  }
}
