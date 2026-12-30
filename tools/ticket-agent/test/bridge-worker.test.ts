import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { BridgeClient, isLoopbackApiUrl } from '../src/bridge-client.ts'
import { BridgeOutbox, type BridgeEvent } from '../src/bridge-outbox.ts'
import { BridgeWorker } from '../src/bridge-worker.ts'
import { ChannelRouter } from '../src/channel-router.ts'
import { Coordinator } from '../src/coordinator.ts'
import { FakeFeishuTransport } from '../src/feishu-fake.ts'
import { executeWorkerCommand } from '../src/coordinator-commands.ts'
import { readConfig } from '../src/main.ts'
import { TicketStore } from '../src/ticket-store.ts'
import type { DeployConfig } from '../src/deploy.ts'

const WORKER_KEY = 'test-worker-key-0123456789abcdef'

const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!
    await fn()
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-bridge-worker-'))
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

interface FakeCommand {
  command_id: string
  type: string
  ticket_id: string
  ticket_no: string | null
  payload: Record<string, unknown>
  attempt: number
  lease_until: string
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

    if (req.headers['x-worker-key'] !== WORKER_KEY) {
      sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not Found' })
      return
    }

    if (req.method === 'POST' && url === '/api/v1/internal/ticket-worker/claim') {
      if (handlers.onClaim) {
        handlers.onClaim(body, req, res)
      } else {
        sendJson(res, 200, { data: { command: null } })
      }
      return
    }

    const ackMatch = /^\/api\/v1\/internal\/ticket-worker\/commands\/([^/]+)\/ack$/.exec(url)
    if (req.method === 'POST' && ackMatch) {
      if (handlers.onAck) {
        handlers.onAck(ackMatch[1]!, body, req, res)
      } else {
        sendJson(res, 200, { data: { ok: true } })
      }
      return
    }

    if (req.method === 'POST' && url === '/api/v1/internal/ticket-worker/events') {
      const events = Array.isArray(body.events) ? (body.events as BridgeEvent[]) : []
      if (handlers.onEvents) {
        handlers.onEvents(events, req, res)
      } else {
        sendJson(res, 200, { data: { accepted: events.length, duplicates: 0 } })
      }
      return
    }

    if (req.method === 'POST' && url === '/api/v1/internal/ticket-worker/heartbeat') {
      if (handlers.onHeartbeat) {
        handlers.onHeartbeat(body, req, res)
      } else {
        sendJson(res, 200, { data: { ok: true } })
      }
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
        server.close(() => resolve())
      }),
  )
  return { baseUrl: `http://127.0.0.1:${address.port}/api/v1` }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error('waitFor timed out')
}

function fakeDeployConfig(repoPath: string): DeployConfig {
  return {
    repoPath,
    rootDir: repoPath,
    recordsDir: join(repoPath, 'deploys'),
    gitRemote: 'origin',
    gitBranch: 'main',
    requirePush: false,
    gateWaitSec: 1,
    lockWaitSec: 1,
    timeouts: { gitMs: 1_000, engineMs: 1_000 },
  }
}

function createHarness(store: TicketStore, dir: string, outbox: BridgeOutbox, onHarnessRun?: () => void) {
  const transport = new ChannelRouter({
    feishu: new FakeFeishuTransport(),
    onNotice: (target, text) => {
      const ticket = store.all().find((t) => t.chatId === target || t.turns.some((turn) => turn.messageId === target))
      if (ticket) outbox.enqueueNotice(ticket, text)
    },
    log: () => {},
  })
  const coordinator = new Coordinator({
    store,
    transport,
    dshBin: '/bin/true',
    nodePath: process.execPath,
    repoPath: dir,
    autoDeploy: true,
    deployConfig: fakeDeployConfig(dir),
    runHarnessImpl: async () => {
      onHarnessRun?.()
      return {
        outcome: 'completed',
        sessionId: 'sess-1',
        durationMs: 10,
        finalText: '已完成修改',
        events: [],
        counts: { toolCalls: 1, subagentCalls: 0, textEvents: 0 },
        exitCode: 0,
        signal: null,
      }
    },
    deployImpl: async () => ({
      ok: true,
      pushed: true,
      rolledBack: false,
      release: 'abc123456789',
      previousVersion: '000000000000',
      phase: 'done',
      failure: null,
      warning: null,
      startedAt: '2026-12-30T10:00:00.000Z',
      finishedAt: '2026-12-30T10:00:01.000Z',
      durationMs: 100,
    }),
    log: () => {},
  })
  return { store, coordinator }
}

describe('BridgeWorker', () => {
  it('claims submit, acks, and reports snapshots through done with contiguous seq (case 1)', async () => {
    const dir = makeTempDir()
    const acks: Array<{ commandId: string; body: Record<string, unknown> }> = []
    const receivedEvents: BridgeEvent[] = []
    let served = false

    const api = await startFakeApi({
      onClaim: (_body, _req, res) => {
        if (!served) {
          served = true
          const cmd: FakeCommand = {
            command_id: '11111111-1111-4111-8111-111111111111',
            type: 'submit',
            ticket_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            ticket_no: null,
            payload: { text: '修复登录页按钮间距', attachments: [] },
            attempt: 1,
            lease_until: '2026-12-30T12:00:00.000Z',
          }
          sendJson(res, 200, { data: { command: cmd } })
          return
        }
        sendJson(res, 200, { data: { command: null } })
      },
      onAck: (commandId, body, _req, res) => {
        acks.push({ commandId, body })
        sendJson(res, 200, { data: { ok: true } })
      },
      onEvents: (events, _req, res) => {
        receivedEvents.push(...events)
        sendJson(res, 200, { data: { accepted: events.length, duplicates: 0 } })
      },
    })

    const store = new TicketStore(dir)
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const { coordinator } = createHarness(store, dir, outbox)
    const client = new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY })
    const worker = new BridgeWorker({
      client,
      outbox,
      store,
      coordinator,
      workerId: 'test-worker',
      version: '0.1.0',
      waitMs: 100,
      idlePollMs: 10,
      backoffBaseMs: 20,
      backoffMaxMs: 100,
      heartbeatIntervalMs: 60_000,
      jitter: () => 0,
      log: () => {},
    })

    worker.start()
    try {
      await waitFor(
        () =>
          acks.length === 1 &&
          receivedEvents.some((e) => e.type === 'snapshot' && e.data.state === 'done'),
      )
      await coordinator.drain()
      await waitFor(() => outbox.listPending().length === 0)
    } finally {
      await worker.stop()
    }

    assert.equal(acks[0]!.commandId, '11111111-1111-4111-8111-111111111111')
    assert.equal(acks[0]!.body.status, 'accepted')
    assert.equal(acks[0]!.body.ticket_no, 'T-0001')
    assert.ok(typeof (acks[0]!.body.data as Record<string, unknown>).bot_ticket_id === 'string')

    const seqs = receivedEvents.map((e) => e.seq)
    for (let i = 0; i < seqs.length; i += 1) {
      assert.equal(seqs[i], i + 1)
    }
    const states = receivedEvents.filter((e) => e.type === 'snapshot').map((e) => e.data.state)
    assert.equal(states[states.length - 1], 'done')
  })

  it('keeps 1 ticket and runs once when ack fails and same command is redelivered (case 2)', async () => {
    const dir = makeTempDir()
    const acks: Array<Record<string, unknown>> = []
    let claimCount = 0
    let runCount = 0
    const cmd: FakeCommand = {
      command_id: '22222222-2222-4222-8222-222222222222',
      type: 'submit',
      ticket_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      ticket_no: null,
      payload: { text: '只执行一次' },
      attempt: 1,
      lease_until: '2026-12-30T12:00:00.000Z',
    }

    const api = await startFakeApi({
      onClaim: (_body, _req, res) => {
        claimCount += 1
        if (claimCount <= 2) {
          sendJson(res, 200, { data: { command: { ...cmd, attempt: claimCount } } })
          return
        }
        sendJson(res, 200, { data: { command: null } })
      },
      onAck: (_id, body, _req, res) => {
        acks.push(body)
        if (acks.length === 1) {
          res.destroy()
          return
        }
        sendJson(res, 200, { data: { ok: true } })
      },
    })

    const store = new TicketStore(dir)
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const { coordinator } = createHarness(store, dir, outbox, () => {
      runCount += 1
    })
    const client = new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY })
    const worker = new BridgeWorker({
      client,
      outbox,
      store,
      coordinator,
      workerId: 'test-worker',
      version: '0.1.0',
      waitMs: 50,
      idlePollMs: 10,
      backoffBaseMs: 10,
      backoffMaxMs: 50,
      heartbeatIntervalMs: 60_000,
      jitter: () => 0,
      log: () => {},
    })

    worker.start()
    try {
      await waitFor(() => acks.length >= 2)
      await coordinator.drain()
    } finally {
      await worker.stop()
    }

    assert.equal(store.all().length, 1)
    assert.equal(runCount, 1)
    assert.equal(acks[1]!.status, 'accepted')
    assert.equal(acks[1]!.ticket_no, acks[0]!.ticket_no)
  })

  it('continues executing while API rejects 5 event requests, then flushes in order with no leftover files (case 3)', async () => {
    const dir = makeTempDir()
    let eventAttempts = 0
    const delivered: BridgeEvent[] = []
    let served = false

    const api = await startFakeApi({
      onClaim: (_body, _req, res) => {
        if (!served) {
          served = true
          sendJson(res, 200, {
            data: {
              command: {
                command_id: '33333333-3333-4333-8333-333333333333',
                type: 'submit',
                ticket_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
                ticket_no: null,
                payload: { text: '断网也执行' },
                attempt: 1,
                lease_until: '2026-12-30T12:00:00.000Z',
              },
            },
          })
          return
        }
        sendJson(res, 200, { data: { command: null } })
      },
      onEvents: (events, _req, res) => {
        eventAttempts += 1
        if (eventAttempts <= 5) {
          sendJson(res, 503, { code: 'UNAVAILABLE', message: 'down' })
          return
        }
        delivered.push(...events)
        sendJson(res, 200, { data: { accepted: events.length, duplicates: 0 } })
      },
    })

    const store = new TicketStore(dir)
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const { coordinator } = createHarness(store, dir, outbox)
    const client = new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY })
    const worker = new BridgeWorker({
      client,
      outbox,
      store,
      coordinator,
      workerId: 'test-worker',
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
      await waitFor(() => delivered.some((e) => e.type === 'snapshot' && e.data.state === 'done'))
      await waitFor(() => outbox.listPending().length === 0)
    } finally {
      await worker.stop()
    }

    assert.ok(eventAttempts >= 6)
    const files = readdirSync(join(dir, 'outbox')).filter((f) => f.endsWith('.json'))
    assert.equal(files.length, 0)
    for (let i = 1; i < delivered.length; i += 1) {
      assert.equal(delivered[i]!.seq, delivered[i - 1]!.seq + 1)
    }
  })

  it('sends 3 existing pending events in original order after worker restart (case 4)', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const ticket = store.create({
      messageId: 'web:cmd-restart',
      chatId: 'web:dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      text: '重启补发',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    })
    const outbox1 = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    outbox1.enqueueSnapshot(ticket, { at: '2026-12-30T10:00:01.000Z' })
    const t2 = store.setState(ticket.id, 'building', '2026-12-30T10:00:02.000Z')
    outbox1.enqueueSnapshot(t2, { at: '2026-12-30T10:00:02.000Z' })
    const t3 = store.setState(ticket.id, 'done', '2026-12-30T10:00:03.000Z')
    outbox1.enqueueSnapshot(t3, { at: '2026-12-30T10:00:03.000Z' })

    const delivered: BridgeEvent[] = []
    const api = await startFakeApi({
      onEvents: (events, _req, res) => {
        delivered.push(...events)
        sendJson(res, 200, { data: { accepted: events.length, duplicates: 0 } })
      },
    })

    const outbox2 = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const { coordinator } = createHarness(store, dir, outbox2)
    const client = new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY })
    const worker = new BridgeWorker({
      client,
      outbox: outbox2,
      store,
      coordinator,
      workerId: 'test-worker',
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
      await waitFor(() => delivered.length >= 3)
    } finally {
      await worker.stop()
    }

    assert.deepEqual(
      delivered.slice(0, 3).map((e) => e.data.state),
      ['queued', 'building', 'done'],
    )
    assert.deepEqual(
      delivered.slice(0, 3).map((e) => e.seq),
      [1, 2, 3],
    )
  })

  it('moves 400 and 409 TICKET_UNKNOWN events to dead/ and sends subsequent events (case 5)', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const ticket = store.create({
      messageId: 'web:cmd-dead',
      chatId: 'web:eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      text: '死信隔离',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    })
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const e1 = outbox.enqueueNotice(ticket, 'bad-400', { at: '2026-12-30T10:00:01.000Z' })
    const e2 = outbox.enqueueNotice(ticket, 'bad-409', { at: '2026-12-30T10:00:02.000Z' })
    const e3 = outbox.enqueueNotice(ticket, 'good-200', { at: '2026-12-30T10:00:03.000Z' })
    assert.ok(e1 && e2 && e3)

    const delivered: string[] = []
    const api = await startFakeApi({
      onEvents: (events, _req, res) => {
        if (events[0]?.type !== 'notice') {
          sendJson(res, 200, { data: { accepted: 1, duplicates: 0 } })
          return
        }
        const text = String(events[0]?.data.text ?? '')
        if (text === 'bad-400') {
          sendJson(res, 400, { code: 'BAD_REQUEST', message: 'invalid event' })
          return
        }
        if (text === 'bad-409') {
          sendJson(res, 409, { code: 'TICKET_UNKNOWN', message: 'unknown ticket' })
          return
        }
        delivered.push(text)
        sendJson(res, 200, { data: { accepted: 1, duplicates: 0 } })
      },
    })

    const { coordinator } = createHarness(store, dir, outbox)
    const client = new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY })
    const worker = new BridgeWorker({
      client,
      outbox,
      store,
      coordinator,
      workerId: 'test-worker',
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
      await waitFor(() => delivered.includes('good-200'))
    } finally {
      await worker.stop()
    }

    const deadDir = join(dir, 'outbox', 'dead')
    assert.ok(existsSync(deadDir))
    const deadTexts = readdirSync(deadDir).map((name) => {
      const parsed = JSON.parse(readFileSync(join(deadDir, name), 'utf8')) as BridgeEvent
      return parsed.data.text
    })
    assert.ok(deadTexts.includes('bad-400'))
    assert.ok(deadTexts.includes('bad-409'))
    assert.deepEqual(delivered, ['good-200'])
  })

  it('logs key/switch mismatch on 401/404 and sends heartbeat', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const ticket = store.create({
      messageId: 'web:cmd-auth',
      chatId: 'web:ffffffff-ffff-4fff-8fff-ffffffffffff',
      text: '认证日志',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    })
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const logs: string[] = []
    let heartbeats = 0
    const api = await startFakeApi({
      onEvents: (_events, _req, res) => {
        sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not Found' })
      },
      onHeartbeat: (_body, _req, res) => {
        heartbeats += 1
        sendJson(res, 200, { data: { ok: true } })
      },
    })
    const { coordinator } = createHarness(store, dir, outbox)
    const client = new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY })
    const worker = new BridgeWorker({
      client,
      outbox,
      store,
      coordinator,
      workerId: 'test-worker',
      version: '0.1.0',
      waitMs: 50,
      idlePollMs: 10,
      backoffBaseMs: 10,
      backoffMaxMs: 30,
      authRetryMs: 30,
      heartbeatIntervalMs: 30,
      jitter: () => 0,
      log: (l) => logs.push(l),
    })

    worker.start()
    try {
      await waitFor(() => logs.some((l) => l.includes('密钥或开关不匹配')) && heartbeats >= 1)
    } finally {
      await worker.stop()
    }
    assert.ok(ticket.id.startsWith('tk_'))
  })

  it('treats non-array appliedCommands in coordinator-commands as empty array', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const ticket = store.create({
      messageId: 'web:cmd-bad-applied',
      chatId: 'web:12345678-1234-4123-8123-123456789012',
      text: '异常 appliedCommands',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '12345678-1234-4123-8123-123456789012',
    })
    const filePath = join(dir, `${ticket.id}.json`)
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    raw.appliedCommands = { corrupt: true }
    writeFileSync(filePath, JSON.stringify(raw, null, 2), 'utf8')

    const outcome = await executeWorkerCommand(
      {
        commandId: 'cmd-cancel-corrupt',
        type: 'cancel',
        ticketId: '12345678-1234-4123-8123-123456789012',
        ticketNo: ticket.no,
        payload: {},
      },
      {
        store,
        transport: new FakeFeishuTransport(),
        workspace: null,
        deployConfig: null,
        stamp: () => '2026-12-30T10:00:01.000Z',
        log: () => {},
        pendingAhead: () => 0,
        enqueue: () => {},
        isQueuedOrActive: () => false,
        markRerun: () => {},
        enqueueDeploy: () => {},
        isDeployQueuedOrActive: () => false,
        activeRun: () => null,
        watchdogDeps: () => {
          throw new Error('unexpected')
        },
        reply: async () => {},
      },
    )

    assert.equal(outcome.status, 'accepted')
    const saved = store.get(ticket.id)
    assert.ok(Array.isArray(saved?.appliedCommands))
    assert.equal(saved?.appliedCommands?.length, 1)
  })
})

describe('main readConfig and loopback validation', () => {
  it('accepts only loopback TICKET_API_URL hosts', () => {
    assert.equal(isLoopbackApiUrl('http://127.0.0.1:3001/api/v1'), true)
    assert.equal(isLoopbackApiUrl('http://localhost:3001/api/v1'), true)
    assert.equal(isLoopbackApiUrl('http://[::1]:3001/api/v1'), true)
    assert.equal(isLoopbackApiUrl('http://example.com/api/v1'), false)
    assert.equal(isLoopbackApiUrl('https://10.0.0.1:3001/api/v1'), false)
    assert.equal(isLoopbackApiUrl('not-a-url'), false)
  })

  it('rejects TICKET_API_URL=http://example.com (case 7)', () => {
    const cfg = readConfig({
      DEEPSEEK_API_KEY: 'dummy-key',
      TICKET_WORKER_KEY: WORKER_KEY,
      TICKET_API_URL: 'http://example.com',
    })
    assert.ok('missing' in cfg)
    assert.ok(cfg.missing.some((m) => m.includes('TICKET_API_URL')))
  })

  it('allows bridge-only mode when all three Feishu vars are empty (case 8)', () => {
    const cfg = readConfig({
      DEEPSEEK_API_KEY: 'dummy-key',
      TICKET_WORKER_KEY: WORKER_KEY,
    })
    assert.ok(!('missing' in cfg))
    assert.equal(cfg.feishuEnabled, false)
    assert.equal(cfg.bridgeEnabled, true)
    assert.equal(cfg.ticketApiUrl, 'http://127.0.0.1:3001/api/v1')
  })

  it('rejects partial Feishu config and rejects neither Feishu nor bridge', () => {
    const partial = readConfig({
      DEEPSEEK_API_KEY: 'dummy-key',
      FEISHU_APP_ID: 'app-id',
      TICKET_WORKER_KEY: WORKER_KEY,
    })
    assert.ok('missing' in partial)
    assert.ok(partial.missing.includes('FEISHU_APP_SECRET'))
    assert.ok(partial.missing.includes('FEISHU_BOT_OPEN_ID'))

    const neither = readConfig({
      DEEPSEEK_API_KEY: 'dummy-key',
    })
    assert.ok('missing' in neither)
  })
})
