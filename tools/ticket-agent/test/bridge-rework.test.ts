import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { BridgeClient, isLoopbackApiUrl } from '../src/bridge-client.ts'
import { BridgeOutbox, type BridgeEvent } from '../src/bridge-outbox.ts'
import { BridgeWorker } from '../src/bridge-worker.ts'
import { ChannelRouter } from '../src/channel-router.ts'
import { Coordinator } from '../src/coordinator.ts'
import { FakeFeishuTransport } from '../src/feishu-fake.ts'
import { readConfig, runShutdownSequence } from '../src/main.ts'
import { TicketStore } from '../src/ticket-store.ts'

const WORKER_KEY = 'rework-worker-key-0123456789abcd'
const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    await cleanupFns.pop()!()
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-bridge-rework-'))
  cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk as Buffer))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(body))
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error('waitFor timed out')
}

async function startFakeApi(handlers: {
  onClaim?: (body: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => void
  onAck?: (commandId: string, body: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => void
  onEvents?: (events: BridgeEvent[], req: IncomingMessage, res: ServerResponse) => void
  onHeartbeat?: (body: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => void
}): Promise<{ baseUrl: string }> {
  const server = createServer(async (req, res) => {
    const url = req.url ?? '/'
    const raw = await readBody(req)
    const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {}

    if (req.method === 'POST' && url === '/api/v1/internal/ticket-worker/claim') {
      if (handlers.onClaim) handlers.onClaim(body, req, res)
      else sendJson(res, 200, { data: { command: null } })
      return
    }
    const ackMatch = /^\/api\/v1\/internal\/ticket-worker\/commands\/([^/]+)\/ack$/.exec(url)
    if (req.method === 'POST' && ackMatch) {
      if (handlers.onAck) handlers.onAck(ackMatch[1]!, body, req, res)
      else sendJson(res, 200, { data: { ok: true } })
      return
    }
    if (req.method === 'POST' && url === '/api/v1/internal/ticket-worker/events') {
      const events = Array.isArray(body.events) ? (body.events as BridgeEvent[]) : []
      if (handlers.onEvents) handlers.onEvents(events, req, res)
      else sendJson(res, 200, { data: { accepted: events.length, duplicates: 0, behind: [] } })
      return
    }
    if (req.method === 'POST' && url === '/api/v1/internal/ticket-worker/heartbeat') {
      if (handlers.onHeartbeat) handlers.onHeartbeat(body, req, res)
      else sendJson(res, 200, { data: { ok: true } })
      return
    }
    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not Found' })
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
  return { baseUrl: `http://127.0.0.1:${address.port}/api/v1` }
}

describe('Bridge rework regressions', () => {
  it('1. times out hung claim/ack/events/heartbeat and recovers when server resumes', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const ticket = store.create({
      messageId: 'web:timeout-1',
      chatId: 'web:11111111-1111-4111-8111-111111111111',
      text: 'timeout test',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '11111111-1111-4111-8111-111111111111',
    })
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })

    let claimAttempts = 0
    let ackAttempts = 0
    let eventAttempts = 0
    let heartbeatAttempts = 0
    let claimRecovered = false
    let ackRecovered = false
    let eventRecovered = false
    let heartbeatRecovered = false

    const api = await startFakeApi({
      onClaim: (_body, _req, res) => {
        claimAttempts += 1
        if (claimAttempts === 1) return
        if (claimAttempts === 2) {
          claimRecovered = true
          sendJson(res, 200, {
            data: {
              command: {
                command_id: 'cmd-timeout-1',
                type: 'cancel',
                ticket_id: '11111111-1111-4111-8111-111111111111',
                ticket_no: ticket.no,
                payload: {},
                attempt: 1,
                lease_until: '2026-12-30T12:00:00.000Z',
              },
            },
          })
          return
        }
        sendJson(res, 200, { data: { command: null } })
      },
      onAck: (_id, _body, _req, res) => {
        ackAttempts += 1
        if (ackAttempts === 1) return
        ackRecovered = true
        sendJson(res, 200, { data: { ok: true } })
      },
      onEvents: (events, _req, res) => {
        eventAttempts += 1
        if (eventAttempts === 1) return
        eventRecovered = true
        sendJson(res, 200, { data: { accepted: events.length, duplicates: 0, behind: [] } })
      },
      onHeartbeat: (_body, _req, res) => {
        heartbeatAttempts += 1
        if (heartbeatAttempts === 1) return
        heartbeatRecovered = true
        sendJson(res, 200, { data: { ok: true } })
      },
    })

    const client = new BridgeClient({
      baseUrl: api.baseUrl,
      workerKey: WORKER_KEY,
      timeoutMs: 80,
    })

    await assert.rejects(() => client.ack('cmd-timeout-1', { status: 'accepted', ticketNo: ticket.no }))
    await client.ack('cmd-timeout-1', { status: 'accepted', ticketNo: ticket.no })
    assert.equal(ackRecovered, true)

    const worker = new BridgeWorker({
      client,
      outbox,
      store,
      coordinator: { executeCommand: async () => ({ status: 'accepted', ticketNo: ticket.no }) },
      workerId: 'w-timeout',
      version: '0.1.0',
      waitMs: 10,
      idlePollMs: 10,
      backoffBaseMs: 15,
      backoffMaxMs: 40,
      heartbeatIntervalMs: 30,
      jitter: () => 0,
      log: () => {},
    })

    worker.start()
    try {
      await waitFor(() => claimRecovered && eventRecovered && heartbeatRecovered && claimAttempts >= 3)
    } finally {
      await worker.stop()
    }

    assert.equal(claimRecovered, true)
    assert.equal(eventRecovered, true)
    assert.equal(heartbeatRecovered, true)
  })

  it('1b. stop() immediately aborts an in-flight claim wait', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    let claimStarted = false

    const api = await startFakeApi({
      onClaim: () => {
        claimStarted = true
      },
    })

    const client = new BridgeClient({
      baseUrl: api.baseUrl,
      workerKey: WORKER_KEY,
      timeoutMs: 10_000,
    })
    const worker = new BridgeWorker({
      client,
      outbox,
      store,
      coordinator: { executeCommand: async () => ({ status: 'accepted' }) },
      workerId: 'w-stop',
      version: '0.1.0',
      waitMs: 10_000,
      idlePollMs: 10,
      heartbeatIntervalMs: 60_000,
      log: () => {},
    })

    worker.start()
    await waitFor(() => claimStarted)
    const stopStart = Date.now()
    await worker.stop()
    assert.ok(Date.now() - stopStart < 1_000)
  })

  it('2. moves permanent 4xx errors to dead/ and retries 408/429/5xx', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const ticket = store.create({
      messageId: 'web:dead-4xx',
      chatId: 'web:22222222-2222-4222-8222-222222222222',
      text: 'dead 4xx',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '22222222-2222-4222-8222-222222222222',
    })
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const texts = [
      'e-409-conflict',
      'e-409-unknown-code',
      'e-413',
      'e-422',
      'e-408-retry',
      'e-429-retry',
      'e-final-ok',
    ]
    texts.forEach((text, idx) => {
      outbox.enqueueNotice(ticket, text, { at: `2026-12-30T10:00:0${idx + 1}.000Z` })
    })

    const attempts = new Map<string, number>()
    const delivered: string[] = []
    const api = await startFakeApi({
      onEvents: (events, _req, res) => {
        if (events[0]?.type !== 'notice') {
          sendJson(res, 200, { data: { accepted: 1, duplicates: 0, behind: [] } })
          return
        }
        const text = String(events[0].data.text ?? '')
        const count = (attempts.get(text) ?? 0) + 1
        attempts.set(text, count)
        if (text === 'e-409-conflict') {
          sendJson(res, 409, { code: 'TICKET_IDENTITY_CONFLICT', message: 'conflict' })
          return
        }
        if (text === 'e-409-unknown-code') {
          sendJson(res, 409, { code: 'SOME_OTHER_CONFLICT', message: 'other' })
          return
        }
        if (text === 'e-413') {
          sendJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', message: 'too large' })
          return
        }
        if (text === 'e-422') {
          sendJson(res, 422, { code: 'UNPROCESSABLE', message: 'unprocessable' })
          return
        }
        if (text === 'e-408-retry' && count === 1) {
          sendJson(res, 408, { code: 'TIMEOUT', message: 'timeout' })
          return
        }
        if (text === 'e-429-retry' && count === 1) {
          sendJson(res, 429, { code: 'RATE_LIMIT', message: 'slow down' })
          return
        }
        delivered.push(text)
        sendJson(res, 200, { data: { accepted: 1, duplicates: 0, behind: [] } })
      },
    })

    const client = new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY })
    const worker = new BridgeWorker({
      client,
      outbox,
      store,
      coordinator: { executeCommand: async () => ({ status: 'accepted' }) },
      workerId: 'w-4xx',
      version: '0.1.0',
      waitMs: 50,
      idlePollMs: 10,
      backoffBaseMs: 10,
      backoffMaxMs: 30,
      heartbeatIntervalMs: 60_000,
      jitter: () => 0,
      log: () => {},
    })

    worker.start()
    try {
      await waitFor(() => delivered.includes('e-final-ok'))
    } finally {
      await worker.stop()
    }

    const deadDir = join(dir, 'outbox', 'dead')
    assert.ok(existsSync(deadDir))
    const deadTexts = readdirSync(deadDir).map((name) => {
      const parsed = JSON.parse(readFileSync(join(deadDir, name), 'utf8')) as BridgeEvent
      return String(parsed.data.text)
    })
    assert.ok(deadTexts.includes('e-409-conflict'))
    assert.ok(deadTexts.includes('e-409-unknown-code'))
    assert.ok(deadTexts.includes('e-413'))
    assert.ok(deadTexts.includes('e-422'))
    assert.equal(attempts.get('e-408-retry'), 2)
    assert.equal(attempts.get('e-429-retry'), 2)
    assert.deepEqual(delivered, ['e-408-retry', 'e-429-retry', 'e-final-ok'])
  })

  it('3. emits progress events on phase change without duplicates for all tickets', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const feishu = new FakeFeishuTransport()
    const notices: Array<{ target: string; text: string }> = []
    const transport = new ChannelRouter({
      feishu,
      onNotice: (target, text) => {
        notices.push({ target, text })
      },
      log: () => {},
    })
    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/bin/true',
      nodePath: process.execPath,
      repoPath: dir,
      autoDeploy: false,
      runHarnessImpl: async (opts) => {
        opts.onEvent?.({ type: 'tool_call', name: 'read_file', input: { path: 'a.ts' } })
        opts.onEvent?.({ type: 'tool_call', name: 'read_file', input: { path: 'b.ts' } })
        opts.onEvent?.({ type: 'tool_call', name: 'edit_file', input: { path: 'a.ts' } })
        opts.onEvent?.({ type: 'tool_call', name: 'bash', input: { command: 'npm test' } })
        return {
          outcome: 'completed',
          sessionId: 'sess-p',
          durationMs: 20,
          finalText: 'done',
          events: [],
          counts: { toolCalls: 4, subagentCalls: 0, textEvents: 0 },
          exitCode: 0,
          signal: null,
        }
      },
      log: () => {},
    })

    const received: BridgeEvent[] = []
    const api = await startFakeApi({
      onEvents: (events, _req, res) => {
        received.push(...events)
        sendJson(res, 200, { data: { accepted: events.length, duplicates: 0, behind: [] } })
      },
    })
    const client = new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY })
    const worker = new BridgeWorker({
      client,
      outbox,
      store,
      coordinator,
      workerId: 'w-progress',
      version: '0.1.0',
      waitMs: 50,
      idlePollMs: 10,
      heartbeatIntervalMs: 60_000,
      log: () => {},
    })

    worker.start()
    try {
      await coordinator.executeCommand({
        commandId: 'cmd-prog-1',
        type: 'submit',
        ticketId: '33333333-3333-4333-8333-333333333333',
        ticketNo: null,
        payload: { text: 'progress test' },
      })
      await coordinator.drain()
      await waitFor(() => received.some((e) => e.type === 'progress' && e.data.phase === 'verifying'))
    } finally {
      await worker.stop()
    }

    const phases = received
      .filter((e) => e.type === 'progress')
      .map((e) => String(e.data.phase))
    assert.deepEqual(phases, ['starting', 'reading', 'editing', 'verifying'])
    assert.ok(notices.every((n) => n.target.startsWith('web:')))
  })

  it('4. shutdown order keeps store subscription alive during coordinator.drain()', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const ticket = store.create({
      messageId: 'web:drain-1',
      chatId: 'web:44444444-4444-4444-8444-444444444444',
      text: 'drain snapshot',
      at: '2026-12-30T10:00:00.000Z',
      state: 'building',
      webTicketId: '44444444-4444-4444-8444-444444444444',
    })
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const delivered: BridgeEvent[] = []
    const api = await startFakeApi({
      onEvents: (events, _req, res) => {
        delivered.push(...events)
        sendJson(res, 200, { data: { accepted: events.length, duplicates: 0, behind: [] } })
      },
    })
    const client = new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY })
    const worker = new BridgeWorker({
      client,
      outbox,
      store,
      coordinator: { executeCommand: async () => ({ status: 'accepted' }) },
      workerId: 'w-drain',
      version: '0.1.0',
      waitMs: 50,
      idlePollMs: 10,
      heartbeatIntervalMs: 60_000,
      log: () => {},
    })

    worker.start()
    await waitFor(() => delivered.some((e) => e.data.state === 'building'))

    await runShutdownSequence({
      bridgeWorker: worker,
      coordinator: {
        drain: async () => {
          await new Promise((r) => setTimeout(r, 30))
          store.setState(ticket.id, 'done', '2026-12-30T10:05:00.000Z')
        },
      },
      flushTimeoutMs: 2_000,
    })

    const deliveredDone = delivered.some((e) => e.type === 'snapshot' && e.data.state === 'done')
    const pendingDone = outbox
      .listPending()
      .some((entry) => entry.event.type === 'snapshot' && entry.event.data.state === 'done')
    assert.ok(deliveredDone || pendingDone)
  })

  it('5. handles behind response by advancing seq and resending current snapshot once without looping', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const ticket = store.create({
      messageId: 'web:behind-1',
      chatId: 'web:55555555-5555-4555-8555-555555555555',
      text: 'behind test',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '55555555-5555-4555-8555-555555555555',
    })
    store.setEventSeq(ticket.id, 1)
    const updated = store.setState(ticket.id, 'done', '2026-12-30T10:01:00.000Z')
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const initial = outbox.enqueueSnapshot(updated, { force: true })
    assert.equal(initial?.seq, 2)

    const seen: BridgeEvent[] = []
    let behindReturned = false
    const api = await startFakeApi({
      onEvents: (events, _req, res) => {
        seen.push(...events)
        const ev = events[0]!
        if (!behindReturned && ev.seq === 2) {
          behindReturned = true
          sendJson(res, 200, {
            data: {
              accepted: 0,
              duplicates: 1,
              behind: [{ bot_ticket_id: ticket.id, last_seq: 5 }],
            },
          })
          return
        }
        sendJson(res, 200, { data: { accepted: 1, duplicates: 0, behind: [] } })
      },
    })
    const client = new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY })
    const worker = new BridgeWorker({
      client,
      outbox,
      store,
      coordinator: { executeCommand: async () => ({ status: 'accepted' }) },
      workerId: 'w-behind',
      version: '0.1.0',
      waitMs: 50,
      idlePollMs: 10,
      heartbeatIntervalMs: 60_000,
      log: () => {},
    })

    worker.start()
    try {
      await waitFor(() => seen.some((e) => e.type === 'snapshot' && e.seq > 5))
      await new Promise((r) => setTimeout(r, 80))
    } finally {
      await worker.stop()
    }

    const resynced = seen.filter((e) => e.type === 'snapshot' && e.seq > 5)
    assert.equal(resynced.length, 1)
    assert.equal(resynced[0]!.data.state, 'done')
  })

  it('6a. skips startup snapshot when persisted signature matches (web and feishu with eventSeq)', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const webTicket = store.create({
      messageId: 'web:sig-match',
      chatId: 'web:66666666-6666-4666-8666-666666666666',
      text: 'unchanged web',
      at: '2026-12-30T10:00:00.000Z',
      state: 'done',
      webTicketId: '66666666-6666-4666-8666-666666666666',
    })
    const feishuTicket = store.create({
      messageId: 'om_feishu_sig_match',
      chatId: 'oc_chat',
      text: 'unchanged feishu',
      at: '2026-12-30T10:00:00.000Z',
      state: 'done',
    })
    const outbox1 = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    outbox1.enqueueSnapshot(webTicket)
    outbox1.enqueueSnapshot(feishuTicket)
    for (const entry of outbox1.listPending()) {
      outbox1.remove(entry.fileName)
    }

    const delivered: BridgeEvent[] = []
    const api = await startFakeApi({
      onEvents: (events, _req, res) => {
        delivered.push(...events)
        sendJson(res, 200, { data: { accepted: events.length, duplicates: 0, behind: [] } })
      },
    })
    const outbox2 = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const worker = new BridgeWorker({
      client: new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY }),
      outbox: outbox2,
      store,
      coordinator: { executeCommand: async () => ({ status: 'accepted' }) },
      workerId: 'w-sig-same',
      version: '0.1.0',
      waitMs: 50,
      idlePollMs: 10,
      heartbeatIntervalMs: 60_000,
      log: () => {},
    })

    worker.start()
    await new Promise((r) => setTimeout(r, 80))
    await worker.stop()

    assert.equal(delivered.length, 0)
  })

  it('6b. enqueues startup snapshot when persisted signature differs (web and feishu with eventSeq)', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const webTicket = store.create({
      messageId: 'web:sig-diff',
      chatId: 'web:77777777-7777-4777-8777-777777777777',
      text: 'changed web',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '77777777-7777-4777-8777-777777777777',
    })
    const feishuTicket = store.create({
      messageId: 'om_feishu_sig_diff',
      chatId: 'oc_chat',
      text: 'changed feishu',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
    })
    const outbox1 = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    outbox1.enqueueSnapshot(webTicket)
    outbox1.enqueueSnapshot(feishuTicket)
    for (const entry of outbox1.listPending()) {
      outbox1.remove(entry.fileName)
    }

    store.setState(webTicket.id, 'done', '2026-12-30T10:02:00.000Z')
    store.setState(feishuTicket.id, 'done', '2026-12-30T10:02:00.000Z')

    const delivered: BridgeEvent[] = []
    const api = await startFakeApi({
      onEvents: (events, _req, res) => {
        delivered.push(...events)
        sendJson(res, 200, { data: { accepted: events.length, duplicates: 0, behind: [] } })
      },
    })
    const outbox2 = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const worker = new BridgeWorker({
      client: new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY }),
      outbox: outbox2,
      store,
      coordinator: { executeCommand: async () => ({ status: 'accepted' }) },
      workerId: 'w-sig-diff',
      version: '0.1.0',
      waitMs: 50,
      idlePollMs: 10,
      heartbeatIntervalMs: 60_000,
      log: () => {},
    })

    worker.start()
    try {
      await waitFor(() => delivered.length === 2)
    } finally {
      await worker.stop()
    }

    const nos = delivered.map((e) => e.ticket_no).sort()
    assert.deepEqual(nos, [feishuTicket.no, webTicket.no].sort())
  })

  it('7. peeks only first pending file and throttles disk write failure logs', () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const logs: string[] = []
    let nowMs = 1_000
    const outbox = new BridgeOutbox({
      ticketsDir: dir,
      store,
      log: (l) => logs.push(l),
      now: () => new Date(nowMs),
      logThrottleMs: 10_000,
      writeEventFile: () => {
        throw new Error('ENOSPC')
      },
    })
    const ticket = store.create({
      messageId: 'web:throttle',
      chatId: 'web:88888888-8888-4888-8888-888888888888',
      text: 'throttle',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '88888888-8888-4888-8888-888888888888',
    })

    outbox.enqueueSnapshot(ticket)
    nowMs += 1_000
    outbox.flushDirtySnapshots()
    nowMs += 1_000
    outbox.flushDirtySnapshots()
    assert.equal(logs.length, 1)

    nowMs += 11_000
    outbox.flushDirtySnapshots()
    assert.equal(logs.length, 2)

    const outboxDir = join(dir, 'outbox')
    writeFileSync(
      join(outboxDir, '000000000001-tk_a-1.json'),
      JSON.stringify({
        bot_ticket_id: 'tk_a',
        web_ticket_id: null,
        ticket_no: 'T-0001',
        seq: 1,
        type: 'notice',
        at: '2026-12-30T10:00:00.000Z',
        data: { text: 'first' },
      }),
    )
    writeFileSync(join(outboxDir, '000000000002-bad.json'), '{broken')
    const first = outbox.peekFirst()
    assert.equal(first?.event.data.text, 'first')
    assert.equal(existsSync(join(outboxDir, 'dead')), false)
  })

  it('8. rejects short TICKET_WORKER_KEY and URLs with credentials without logging the key', () => {
    const shortKey = 'short-secret-value'
    const cfgShort = readConfig({
      DEEPSEEK_API_KEY: 'dummy-key',
      TICKET_WORKER_KEY: shortKey,
    })
    assert.ok('missing' in cfgShort)
    assert.ok(cfgShort.missing.some((m) => m.includes('TICKET_WORKER_KEY')))
    assert.equal(cfgShort.missing.join(' ').includes(shortKey), false)

    assert.equal(isLoopbackApiUrl('http://user:pass@127.0.0.1:3001/api/v1'), false)
    assert.equal(isLoopbackApiUrl('http://user@127.0.0.1:3001/api/v1'), false)

    const cfgCreds = readConfig({
      DEEPSEEK_API_KEY: 'dummy-key',
      TICKET_WORKER_KEY: WORKER_KEY,
      TICKET_API_URL: 'http://user:pass@127.0.0.1:3001/api/v1',
    })
    assert.ok('missing' in cfgCreds)
    assert.ok(cfgCreds.missing.some((m) => m.includes('TICKET_API_URL')))
  })

  it('9. does not enqueue duplicate resync snapshot when behind arrives again while one is pending', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const ticket = store.create({
      messageId: 'web:behind-dedup-1',
      chatId: 'web:22222222-2222-4222-8222-222222222222',
      text: 'behind dedup',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '22222222-2222-4222-8222-222222222222',
    })
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const e1 = outbox.enqueueSnapshot(ticket, { at: '2026-12-30T10:00:01.000Z' })
    const e2 = outbox.enqueueSnapshot(store.setState(ticket.id, 'building', '2026-12-30T10:00:02.000Z'), {
      at: '2026-12-30T10:00:02.000Z',
    })
    assert.ok(e1 !== null && e2 !== null)

    const receivedSeqs: Array<{ seq: number; type: string }> = []
    const api = await startFakeApi({
      onEvents: (events, _req, res) => {
        const ev = events[0]!
        receivedSeqs.push({ seq: ev.seq, type: ev.type })
        if (ev.seq <= 2) {
          sendJson(res, 200, {
            data: {
              accepted: 1,
              duplicates: 0,
              behind: [{ bot_ticket_id: ticket.id, last_seq: 10 }],
            },
          })
          return
        }
        sendJson(res, 200, { data: { accepted: 1, duplicates: 0, behind: [] } })
      },
    })

    const worker = new BridgeWorker({
      client: new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY, timeoutMs: 2_000 }),
      outbox,
      store,
      coordinator: { executeCommand: async () => ({ status: 'accepted' }) },
      workerId: 'test-behind-dedup',
      version: '0.1.0',
      waitMs: 0,
      idlePollMs: 20,
      heartbeatIntervalMs: 60_000,
      log: () => {},
    })
    worker.start()
    cleanupFns.push(() => worker.stop())

    await waitFor(() => receivedSeqs.length >= 3)
    await new Promise((resolve) => setTimeout(resolve, 100))

    assert.deepEqual(
      receivedSeqs.map((item) => item.seq),
      [1, 2, 11],
    )
    assert.equal(outbox.listPending().length, 0)
  })
})
