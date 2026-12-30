import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, it } from 'node:test'

import { BridgeOutbox } from '../src/bridge-outbox.ts'
import { TicketStore, type StoredTicket } from '../src/ticket-store.ts'

const WORKER_KEY = 'import-test-worker-key-0123456789'
const scriptPath = fileURLToPath(new URL('../scripts/import-history.ts', import.meta.url))
const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    await cleanupFns.pop()!()
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-import-history-'))
  cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function sha256Dir(dir: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const name of readdirSync(dir).sort()) {
    const content = readFileSync(join(dir, name))
    result[name] = createHash('sha256').update(content).digest('hex')
  }
  return result
}

function writeTicket(dir: string, ticket: StoredTicket): void {
  writeFileSync(join(dir, `${ticket.id}.json`), `${JSON.stringify(ticket, null, 2)}\n`, 'utf8')
}

function makeTicket(index: number, overrides: Partial<StoredTicket> = {}): StoredTicket {
  const id = `tk_${String(index).padStart(4, '0')}`
  const no = `T-${String(index).padStart(4, '0')}`
  return {
    id,
    no,
    chatId: 'oc_test_chat',
    cardMessageId: `om_card_${index}`,
    sessionId: null,
    state: index % 3 === 0 ? 'failed' : index % 2 === 0 ? 'done' : 'queued',
    turns: [
      {
        messageId: `om_msg_${index}`,
        text: `SENSITIVE_TICKET_BODY_${index}`,
        at: '2026-12-20T08:00:00.000Z',
        kind: 'create',
      },
    ],
    createdAt: '2026-12-20T08:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
    ...overrides,
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk as Buffer))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function startFakeImportApi(
  onImport?: (
    body: { tickets: Array<Record<string, unknown>> },
    req: IncomingMessage,
    res: ServerResponse,
  ) => void,
): Promise<{
  baseUrl: string
  requests: Array<{ tickets: Array<Record<string, unknown>>; workerKey: string | undefined }>
}> {
  const requests: Array<{ tickets: Array<Record<string, unknown>>; workerKey: string | undefined }> = []
  const server = createServer(async (req, res) => {
    const raw = await readBody(req)
    const body = raw.length > 0 ? (JSON.parse(raw) as { tickets: Array<Record<string, unknown>> }) : { tickets: [] }
    if (req.method === 'POST' && req.url === '/api/v1/internal/ticket-worker/import') {
      requests.push({
        tickets: body.tickets,
        workerKey: req.headers['x-worker-key'] as string | undefined,
      })
      if (onImport) {
        onImport(body, req, res)
        return
      }
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          data: { created: body.tickets.length, updated: 0, skipped: 0 },
        }),
      )
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  cleanupFns.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  )
  return { baseUrl: `http://127.0.0.1:${address.port}/api/v1`, requests }
}

function runImport(
  args: string[],
  env: Record<string, string>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', scriptPath, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (status) => {
      resolve({ status, stdout, stderr })
    })
  })
}

describe('import-history CLI', () => {
  it('用例1: 默认只预览，只输出统计且假 API 收到 0 次写请求', async () => {
    const dir = makeTempDir()
    writeTicket(dir, makeTicket(1, { state: 'done' }))
    writeTicket(dir, makeTicket(2, { state: 'queued' }))
    writeTicket(dir, makeTicket(3, { state: 'done', webTicketId: '00000000-0000-4000-8000-000000000001' }))
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ nextNo: 4 }), 'utf8')

    const before = sha256Dir(dir)
    const api = await startFakeImportApi()
    const res = await runImport(['--tickets-dir', dir], {
      TICKET_API_URL: api.baseUrl,
      TICKET_WORKER_KEY: WORKER_KEY,
    })

    assert.equal(res.status, 0, res.stderr || res.stdout)
    assert.equal(api.requests.length, 0)
    assert.match(res.stdout, /2/)
    assert.match(res.stdout, /T-0002/)
    assert.match(res.stdout, /done/)
    assert.match(res.stdout, /queued/)
    assert.doesNotMatch(res.stdout, /SENSITIVE_TICKET_BODY_/)
    assert.doesNotMatch(res.stderr, /SENSITIVE_TICKET_BODY_/)
    assert.deepEqual(sha256Dir(dir), before)
  })

  it('用例2 & 4: 60 张工单 --apply 分批不超过 50、跳过 webTicketId 非空、校验 last_seq 且目录不变', async () => {
    const dir = makeTempDir()
    for (let i = 1; i <= 60; i += 1) {
      const overrides: Partial<StoredTicket> =
        i === 1 ? { eventSeq: 7 } : i === 2 ? { eventSeq: undefined } : {}
      writeTicket(dir, makeTicket(i, overrides))
    }
    writeTicket(
      dir,
      makeTicket(61, { webTicketId: '00000000-0000-4000-8000-000000000061', eventSeq: 3 }),
    )
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ nextNo: 62 }), 'utf8')
    writeFileSync(join(dir, 'by-card.json'), JSON.stringify({}), 'utf8')

    const before = sha256Dir(dir)
    const api = await startFakeImportApi()
    const res = await runImport(['--tickets-dir', dir, '--apply'], {
      TICKET_API_URL: api.baseUrl,
      TICKET_WORKER_KEY: WORKER_KEY,
    })

    assert.equal(res.status, 0, res.stderr || res.stdout)
    assert.equal(api.requests.length, 2)
    assert.equal(api.requests[0]!.tickets.length, 50)
    assert.equal(api.requests[1]!.tickets.length, 10)
    assert.equal(api.requests[0]!.workerKey, WORKER_KEY)

    const allSent = api.requests.flatMap((r) => r.tickets)
    assert.equal(allSent.length, 60)
    assert.equal(allSent.some((t) => t.bot_ticket_id === 'tk_0061'), false)

    const sent1 = allSent.find((t) => t.bot_ticket_id === 'tk_0001')!
    const sent2 = allSent.find((t) => t.bot_ticket_id === 'tk_0002')!
    assert.equal(sent1.last_seq, 7)
    assert.equal(sent2.last_seq, 0)
    assert.equal(sent1.ticket_no, 'T-0001')
    assert.ok(Array.isArray(sent1.turns))
    assert.ok(sent1.snapshot && typeof sent1.snapshot === 'object')

    assert.doesNotMatch(res.stdout, /SENSITIVE_TICKET_BODY_/)
    assert.deepEqual(sha256Dir(dir), before)

    const store = new TicketStore(dir)
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const t1 = store.get('tk_0001')!
    const t2 = store.get('tk_0002')!
    const ev1 = outbox.enqueueSnapshot(t1, { force: true, at: '2026-12-30T10:00:00.000Z' })
    const ev2 = outbox.enqueueSnapshot(t2, { force: true, at: '2026-12-30T10:00:00.000Z' })
    assert.ok(ev1 !== null && ev1.seq > (sent1.last_seq as number))
    assert.ok(ev2 !== null && ev2.seq > (sent2.last_seq as number))
  })

  it('用例3: 有损坏 JSON 时非 0 退出并输出文件名且不发写请求', async () => {
    const dir = makeTempDir()
    writeTicket(dir, makeTicket(1))
    writeFileSync(join(dir, 'tk_corrupt_99.json'), '{broken json', 'utf8')

    const api = await startFakeImportApi()
    const res = await runImport(['--tickets-dir', dir, '--apply'], {
      TICKET_API_URL: api.baseUrl,
      TICKET_WORKER_KEY: WORKER_KEY,
    })

    assert.notEqual(res.status, 0)
    assert.match(res.stderr + res.stdout, /tk_corrupt_99\.json/)
    assert.equal(api.requests.length, 0)
  })

  it('核对数量不一致时返回非 0', async () => {
    const dir = makeTempDir()
    writeTicket(dir, makeTicket(1))
    writeTicket(dir, makeTicket(2))

    const api = await startFakeImportApi((_body, _req, res) => {
      res.statusCode = 200
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ data: { created: 1, updated: 0, skipped: 0 } }))
    })
    const res = await runImport(['--tickets-dir', dir, '--apply'], {
      TICKET_API_URL: api.baseUrl,
      TICKET_WORKER_KEY: WORKER_KEY,
    })

    assert.notEqual(res.status, 0)
  })
})
