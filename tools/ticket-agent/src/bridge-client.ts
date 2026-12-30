import type { BridgeEvent } from './bridge-outbox.ts'
import type { CommandOutcome, WorkerCommand, WorkerCommandType } from './coordinator-commands.ts'

export interface BridgeClientOptions {
  readonly baseUrl: string
  readonly workerKey: string
  readonly fetchImpl?: typeof fetch
}

export interface ClaimedWorkerCommand extends WorkerCommand {
  readonly attempt: number
  readonly leaseUntil: string
}

export interface EventsSendResult {
  readonly ok: true
  readonly accepted: number
  readonly duplicates: number
}

export interface EventsErrorResult {
  readonly ok: false
  readonly status: number
  readonly code: string | null
  readonly message: string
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
  return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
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
    typeof rec.message === 'string'
      ? rec.message
      : typeof nested?.message === 'string'
        ? nested.message
        : fallback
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

  constructor(options: BridgeClientOptions) {
    this.baseUrl = trimTrailingSlash(options.baseUrl)
    this.workerKey = options.workerKey
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  private async post(
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<{ status: number; json: unknown }> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-worker-key': this.workerKey,
      },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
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
  }

  async claim(input: {
    workerId: string
    version: string
    waitMs: number
    signal?: AbortSignal
  }): Promise<ClaimedWorkerCommand | null> {
    const res = await this.post(
      '/internal/ticket-worker/claim',
      {
        worker_id: input.workerId,
        version: input.version,
        wait_ms: Math.min(Math.max(Math.round(input.waitMs), 0), 20_000),
      },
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

    const res = await this.post(`/internal/ticket-worker/commands/${encodeURIComponent(commandId)}/ack`, body)
    if (res.status < 200 || res.status >= 300) {
      const info = extractErrorInfo(res.json, `HTTP ${res.status}`)
      throw new BridgeHttpError(res.status, info.code, info.message)
    }
  }

  async sendEvents(events: readonly BridgeEvent[]): Promise<EventsSendResult | EventsErrorResult> {
    const res = await this.post('/internal/ticket-worker/events', { events })
    if (res.status < 200 || res.status >= 300) {
      const info = extractErrorInfo(res.json, `HTTP ${res.status}`)
      return {
        ok: false,
        status: res.status,
        code: info.code,
        message: info.message,
      }
    }
    const data = (res.json as { data?: { accepted?: unknown; duplicates?: unknown } } | null)?.data
    return {
      ok: true,
      accepted: typeof data?.accepted === 'number' ? data.accepted : events.length,
      duplicates: typeof data?.duplicates === 'number' ? data.duplicates : 0,
    }
  }

  async heartbeat(input: {
    workerId: string
    version: string
    queueLength: number
    currentTicketNo: string | null
  }): Promise<void> {
    const res = await this.post('/internal/ticket-worker/heartbeat', {
      worker_id: input.workerId,
      version: input.version,
      queue_length: Math.max(0, Math.round(input.queueLength)),
      current_ticket_no: input.currentTicketNo,
    })
    if (res.status < 200 || res.status >= 300) {
      const info = extractErrorInfo(res.json, `HTTP ${res.status}`)
      throw new BridgeHttpError(res.status, info.code, info.message)
    }
  }
}
