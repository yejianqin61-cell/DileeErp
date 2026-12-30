import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  BridgeClient,
  isLoopbackApiUrl,
  type ImportTicketItem,
  type ImportTicketsResult,
} from '../src/bridge-client.ts'
import { buildSnapshotData } from '../src/bridge-outbox.ts'
import { parseTicketNo, type StoredTicket } from '../src/ticket-store.ts'

const BATCH_SIZE = 50
const MIN_WORKER_KEY_LENGTH = 32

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

function parseArgs(argv: readonly string[]): CliArgs {
  let ticketsDir: string | null = null
  let apply = false
  let dryRun = false
  let apiUrl = process.env.TICKET_API_URL ?? 'http://127.0.0.1:3001/api/v1'
  let workerKey = process.env.TICKET_WORKER_KEY ?? ''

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
    } else if (arg === '--worker-key') {
      const next = argv[i + 1]
      if (!next) throw new Error('missing value for --worker-key')
      workerKey = next
      i += 1
    } else if (arg.startsWith('--worker-key=')) {
      workerKey = arg.slice('--worker-key='.length)
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }

  return { ticketsDir, apply, dryRun, apiUrl, workerKey }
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

function readTickets(ticketsDir: string): { tickets: StoredTicket[]; corruptFiles: string[] } {
  const names = readdirSync(ticketsDir)
    .filter((name) => name.startsWith('tk_') && name.endsWith('.json'))
    .sort()
  const tickets: StoredTicket[] = []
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
    tickets.push(parsed)
  }

  tickets.sort((a, b) => parseTicketNo(a.no) - parseTicketNo(b.no))
  return { tickets, corruptFiles }
}

function toImportItem(ticket: StoredTicket): ImportTicketItem {
  const rawSeq = ticket.eventSeq
  const lastSeq =
    typeof rawSeq === 'number' && Number.isSafeInteger(rawSeq) && rawSeq >= 0 ? rawSeq : 0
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

function summarize(tickets: readonly StoredTicket[], skippedWeb: number): Summary {
  const byState: Record<string, number> = {}
  let maxNo: string | null = null
  let maxVal = 0

  for (const ticket of tickets) {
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

  const eligible: StoredTicket[] = []
  let skippedWeb = 0
  for (const ticket of tickets) {
    if (typeof ticket.webTicketId === 'string' && ticket.webTicketId.trim().length > 0) {
      skippedWeb += 1
      continue
    }
    eligible.push(ticket)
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
  const items = eligible.map(toImportItem)
  let created = 0
  let updated = 0
  let skipped = 0

  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const batch = items.slice(i, i + BATCH_SIZE)
    const res = await client.importTickets(batch)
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

  if (created + updated + skipped !== items.length) {
    console.error(
      `verification mismatch: expected=${items.length} actual=${created + updated + skipped}`,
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
