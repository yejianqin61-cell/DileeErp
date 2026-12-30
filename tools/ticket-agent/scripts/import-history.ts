import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  BridgeClient,
  BridgeHttpError,
  isLoopbackApiUrl,
  type ImportTicketItem,
  type ImportTicketsResult,
} from '../src/bridge-client.ts'
import { buildSnapshotData } from '../src/bridge-outbox.ts'
import { parseTicketNo, type StoredTicket } from '../src/ticket-store.ts'

const BATCH_SIZE = 50
const MIN_WORKER_KEY_LENGTH = 32
const MAX_BOT_TICKET_ID_LEN = 64
const MAX_TICKET_NO_LEN = 20
const MAX_TURN_KIND_LEN = 20
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

interface CliArgs {
  ticketsDir: string | null
  apply: boolean
  dryRun: boolean
  apiUrl: string
  workerKey: string
}

interface Summary {
  totalToImport: number
  skippedWeb: number
  maxTicketNo: string | null
  byState: Record<string, number>
}

interface LoadedTicket {
  fileName: string
  ticket: StoredTicket
}

function parseArgs(argv: readonly string[]): CliArgs {
  let ticketsDir: string | null = null
  let apply = false
  let dryRun = false
  let apiUrl = process.env.TICKET_API_URL ?? 'http://127.0.0.1:3001/api/v1'
  const workerKey = process.env.TICKET_WORKER_KEY ?? ''

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--tickets-dir') {
      const next = argv[i + 1]
      if (!next) throw new Error('missing value for --tickets-dir')
      ticketsDir = next
      i += 1
    } else if (arg.startsWith('--tickets-dir=')) {
      ticketsDir = arg.slice('--tickets-dir='.length)
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--apply') {
      apply = true
    } else if (arg === '--api-url') {
      const next = argv[i + 1]
      if (!next) throw new Error('missing value for --api-url')
      apiUrl = next
      i += 1
    } else if (arg.startsWith('--api-url=')) {
      apiUrl = arg.slice('--api-url='.length)
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }

  return { ticketsDir, apply, dryRun, apiUrl, workerKey }
}

function isIsoDateString(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) return false
  return Number.isFinite(Date.parse(value))
}

function isStoredTicket(value: unknown): value is StoredTicket {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const rec = value as Record<string, unknown>
  return (
    typeof rec.id === 'string' &&
    rec.id.length > 0 &&
    typeof rec.no === 'string' &&
    rec.no.length > 0 &&
    typeof rec.state === 'string' &&
    rec.state.length > 0 &&
    Array.isArray(rec.turns) &&
    typeof rec.createdAt === 'string' &&
    typeof rec.updatedAt === 'string'
  )
}

function readOutboxSeqMap(ticketsDir: string): Record<string, number> {
  const seqPath = join(ticketsDir, 'outbox-seq.json')
  if (!existsSync(seqPath)) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(seqPath, 'utf8'))
  } catch {
    return {}
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const tickets = (parsed as Record<string, unknown>).tickets
  if (typeof tickets !== 'object' || tickets === null || Array.isArray(tickets)) return {}
  const out: Record<string, number> = {}
  for (const [key, value] of Object.entries(tickets)) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
      out[key] = value
    }
  }
  return out
}

function readTickets(ticketsDir: string): { tickets: LoadedTicket[]; corruptFiles: string[] } {
  const names = readdirSync(ticketsDir)
    .filter((name) => name.startsWith('tk_') && name.endsWith('.json'))
    .sort()
  const tickets: LoadedTicket[] = []
  const corruptFiles: string[] = []

  for (const name of names) {
    const fullPath = join(ticketsDir, name)
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
    } catch {
      corruptFiles.push(name)
      continue
    }
    if (!isStoredTicket(parsed)) {
      corruptFiles.push(name)
      continue
    }
    tickets.push({ fileName: name, ticket: parsed })
  }

  tickets.sort((a, b) => parseTicketNo(a.ticket.no) - parseTicketNo(b.ticket.no))
  return { tickets, corruptFiles }
}

function validateTicketBeforeSnapshot(ticket: StoredTicket): string[] {
  const reasons: string[] = []
  if (ticket.id.length < 1 || ticket.id.length > MAX_BOT_TICKET_ID_LEN) {
    reasons.push(`bot_ticket_id length ${ticket.id.length} must be 1..${MAX_BOT_TICKET_ID_LEN}`)
  }
  if (ticket.no.length < 1 || ticket.no.length > MAX_TICKET_NO_LEN) {
    reasons.push(`ticket_no length ${ticket.no.length} must be 1..${MAX_TICKET_NO_LEN}`)
  }
  if (!Array.isArray(ticket.turns)) {
    reasons.push('turns must be an array')
  } else {
    for (let i = 0; i < ticket.turns.length; i += 1) {
      const turn: unknown = ticket.turns[i]
      if (typeof turn !== 'object' || turn === null || Array.isArray(turn)) {
        reasons.push(`turns[${i}] must be an object`)
        continue
      }
      const rec = turn as Record<string, unknown>
      if (typeof rec.text !== 'string') {
        reasons.push(`turns[${i}].text must be a string`)
      }
      if (!isIsoDateString(rec.at)) {
        reasons.push(`turns[${i}].at must be a valid ISO 8601 date string`)
      }
      if (typeof rec.kind !== 'string' || rec.kind.length < 1 || rec.kind.length > MAX_TURN_KIND_LEN) {
        const len = typeof rec.kind === 'string' ? rec.kind.length : -1
        reasons.push(`turns[${i}].kind length ${len} must be 1..${MAX_TURN_KIND_LEN}`)
      }
    }
  }
  return reasons
}

function validateImportItem(item: ImportTicketItem): string[] {
  const reasons: string[] = []
  if (item.bot_ticket_id.length < 1 || item.bot_ticket_id.length > MAX_BOT_TICKET_ID_LEN) {
    reasons.push(`bot_ticket_id length ${item.bot_ticket_id.length} must be 1..${MAX_BOT_TICKET_ID_LEN}`)
  }
  if (item.ticket_no.length < 1 || item.ticket_no.length > MAX_TICKET_NO_LEN) {
    reasons.push(`ticket_no length ${item.ticket_no.length} must be 1..${MAX_TICKET_NO_LEN}`)
  }
  if (!Number.isSafeInteger(item.last_seq) || item.last_seq < 0) {
    reasons.push('last_seq must be a non-negative integer')
  }
  if (!Array.isArray(item.turns)) {
    reasons.push('turns must be an array')
  } else {
    for (let i = 0; i < item.turns.length; i += 1) {
      const turn: unknown = item.turns[i]
      if (typeof turn !== 'object' || turn === null || Array.isArray(turn)) {
        reasons.push(`turns[${i}] must be an object`)
        continue
      }
      const rec = turn as Record<string, unknown>
      if (typeof rec.text !== 'string') {
        reasons.push(`turns[${i}].text must be a string`)
      }
      if (!isIsoDateString(rec.at)) {
        reasons.push(`turns[${i}].at must be a valid ISO 8601 date string`)
      }
      if (typeof rec.kind !== 'string' || rec.kind.length < 1 || rec.kind.length > MAX_TURN_KIND_LEN) {
        const len = typeof rec.kind === 'string' ? rec.kind.length : -1
        reasons.push(`turns[${i}].kind length ${len} must be 1..${MAX_TURN_KIND_LEN}`)
      }
    }
  }
  if (typeof item.snapshot !== 'object' || item.snapshot === null || Array.isArray(item.snapshot)) {
    reasons.push('snapshot must be an object')
  }
  return reasons
}

function toImportItem(ticket: StoredTicket, outboxSeqMap: Record<string, number>): ImportTicketItem {
  const rawSeq = ticket.eventSeq
  const ticketSeq =
    typeof rawSeq === 'number' && Number.isSafeInteger(rawSeq) && rawSeq >= 0 ? rawSeq : 0
  const rawOutboxSeq = outboxSeqMap[ticket.id]
  const outboxSeq =
    typeof rawOutboxSeq === 'number' && Number.isSafeInteger(rawOutboxSeq) && rawOutboxSeq >= 0
      ? rawOutboxSeq
      : 0
  const lastSeq = Math.max(ticketSeq, outboxSeq)
  return {
    bot_ticket_id: ticket.id,
    ticket_no: ticket.no,
    last_seq: lastSeq,
    turns: ticket.turns.map((turn) => ({
      text: turn.text,
      at: turn.at,
      kind: turn.kind,
    })),
    snapshot: buildSnapshotData(ticket),
  }
}

function summarize(tickets: readonly LoadedTicket[], skippedWeb: number): Summary {
  const byState: Record<string, number> = {}
  let maxNo: string | null = null
  let maxVal = 0

  for (const entry of tickets) {
    const ticket = entry.ticket
    byState[ticket.state] = (byState[ticket.state] ?? 0) + 1
    const num = parseTicketNo(ticket.no)
    if (num > maxVal) {
      maxVal = num
      maxNo = ticket.no
    }
  }

  return {
    totalToImport: tickets.length,
    skippedWeb,
    maxTicketNo: maxNo,
    byState,
  }
}

function printSummary(mode: 'dry-run' | 'apply', summary: Summary, result?: ImportTicketsResult): void {
  const payload: Record<string, unknown> = {
    mode,
    count: summary.totalToImport,
    skipped_web: summary.skippedWeb,
    max_ticket_no: summary.maxTicketNo,
    by_state: summary.byState,
  }
  if (result !== undefined) {
    payload.result = result
  }
  console.log(JSON.stringify(payload, null, 2))
}

function extractAffectedTicketNos(message: string, batch: readonly ImportTicketItem[]): string[] {
  const matched = new Set<string>()
  const re = /\btickets\.(\d+)\b/g
  let m: RegExpExecArray | null
  while ((m = re.exec(message)) !== null) {
    const idx = Number(m[1])
    if (Number.isInteger(idx) && idx >= 0 && idx < batch.length) {
      matched.add(batch[idx]!.ticket_no)
    }
  }
  if (matched.size > 0) return [...matched]
  return batch.map((item) => item.ticket_no)
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.apply && args.dryRun) {
    console.error('cannot combine --dry-run and --apply')
    process.exitCode = 2
    return
  }
  if (!args.ticketsDir) {
    console.error('missing required --tickets-dir')
    process.exitCode = 2
    return
  }
  if (!existsSync(args.ticketsDir)) {
    console.error(`tickets directory not found: ${args.ticketsDir}`)
    process.exitCode = 1
    return
  }

  const { tickets, corruptFiles } = readTickets(args.ticketsDir)
  if (corruptFiles.length > 0) {
    console.error(`corrupt ticket files: ${corruptFiles.join(', ')}`)
    process.exitCode = 1
    return
  }

  const eligible: LoadedTicket[] = []
  let skippedWeb = 0
  for (const entry of tickets) {
    if (typeof entry.ticket.webTicketId === 'string' && entry.ticket.webTicketId.trim().length > 0) {
      skippedWeb += 1
      continue
    }
    eligible.push(entry)
  }

  const preInvalid: Array<{ fileName: string; reasons: string[] }> = []
  for (const entry of eligible) {
    const reasons = validateTicketBeforeSnapshot(entry.ticket)
    if (reasons.length > 0) {
      preInvalid.push({ fileName: entry.fileName, reasons })
    }
  }
  if (preInvalid.length > 0) {
    for (const entry of preInvalid) {
      console.error(`invalid ticket ${entry.fileName}: ${entry.reasons.join('; ')}`)
    }
    process.exitCode = 1
    return
  }

  const outboxSeqMap = readOutboxSeqMap(args.ticketsDir)
  const items = eligible.map((entry) => ({
    fileName: entry.fileName,
    item: toImportItem(entry.ticket, outboxSeqMap),
  }))

  const invalid: Array<{ fileName: string; reasons: string[] }> = []
  for (const entry of items) {
    const reasons = validateImportItem(entry.item)
    if (reasons.length > 0) {
      invalid.push({ fileName: entry.fileName, reasons })
    }
  }
  if (invalid.length > 0) {
    for (const entry of invalid) {
      console.error(`invalid ticket ${entry.fileName}: ${entry.reasons.join('; ')}`)
    }
    process.exitCode = 1
    return
  }

  const summary = summarize(eligible, skippedWeb)

  if (!args.apply) {
    printSummary('dry-run', summary)
    return
  }

  if (!isLoopbackApiUrl(args.apiUrl)) {
    console.error('TICKET_API_URL must be a loopback http(s) URL without credentials')
    process.exitCode = 2
    return
  }
  if (args.workerKey.length < MIN_WORKER_KEY_LENGTH) {
    console.error('TICKET_WORKER_KEY must be at least 32 characters')
    process.exitCode = 2
    return
  }

  const client = new BridgeClient({
    baseUrl: args.apiUrl,
    workerKey: args.workerKey,
  })
  const payloadItems = items.map((entry) => entry.item)
  let created = 0
  let updated = 0
  let skipped = 0

  for (let i = 0; i < payloadItems.length; i += BATCH_SIZE) {
    const batch = payloadItems.slice(i, i + BATCH_SIZE)
    let res: ImportTicketsResult
    try {
      res = await client.importTickets(batch)
    } catch (error) {
      if (error instanceof BridgeHttpError && error.status === 400) {
        const ticketNos = extractAffectedTicketNos(error.message, batch)
        console.error(
          `import rejected (400) for tickets [${ticketNos.join(', ')}]: ${error.message}`,
        )
        process.exitCode = 1
        return
      }
      throw error
    }
    if (res.created < 0 || res.updated < 0 || res.skipped < 0) {
      console.error(`invalid import response for batch starting at index ${i}`)
      process.exitCode = 1
      return
    }
    created += res.created
    updated += res.updated
    skipped += res.skipped
  }

  const totals: ImportTicketsResult = { created, updated, skipped }
  printSummary('apply', summary, totals)

  if (created + updated + skipped !== payloadItems.length) {
    console.error(
      `verification mismatch: expected=${payloadItems.length} actual=${created + updated + skipped}`,
    )
    process.exitCode = 1
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
