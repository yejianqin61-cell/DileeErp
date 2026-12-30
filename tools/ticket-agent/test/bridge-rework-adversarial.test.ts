import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { BridgeClient } from '../src/bridge-client.ts'
import { BridgeOutbox, type BridgeEvent } from '../src/bridge-outbox.ts'
import { BridgeWorker } from '../src/bridge-worker.ts'
import { ChannelRouter } from '../src/channel-router.ts'
import type { FeishuCard, FeishuTransport } from '../src/feishu-transport.ts'
import { readConfig, runShutdownSequence } from '../src/main.ts'
import { TicketStore } from '../src/ticket-store.ts'

const WORKER_KEY = 'k'.repeat(32)
const cleanupPaths: string[] = []
const closeServers: Array<() => Promise<void>> = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-bridge-rework-adv-'))
  cleanupPaths.push(dir)
  return dir
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const raw = Buffer.concat(chunks).toString('utf8')
  return raw.length > 0 ? JSON.parse(raw) : null
}

async function startFakeApi(
  handler: (url: string, body: unknown, res: ServerResponse) => void,
): Promise<{ baseUrl: string }> {
  const server = createServer(async (req, res) => {
    const body = await readBody(req)
    handler(req.url ?? '', body, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  closeServers.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return { baseUrl: `http://127.0.0.1:${addr.port}` }
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error(`timed out after ${timeoutMs}ms`)
}

afterEach(async () => {
  while (closeServers.length > 0) {
    const close = closeServers.pop()
    if (close) await close()
  }
  while (cleanupPaths.length > 0) {
    const path = cleanupPaths.pop()
    if (path) rmSync(path, { recursive: true, force: true })
  }
})

describe('Bridge rework adversarial checks', () => {
  it('stops resync loop even when server reports behind on the resync snapshot itself', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const ticket = store.create({
      messageId: 'web:behind-persistent',
      chatId: 'web:10101010-1010-4010-8010-101010101010',
      text: 'persistent behind',
      at: '2026-12-30T10:00:00.000Z',
      state: 'done',
      webTicketId: '10101010-1010-4010-8010-101010101010',
    })
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    outbox.enqueueSnapshot(ticket, { force: true })

    const seen: BridgeEvent[] = []
    const api = await startFakeApi((url, body, res) => {
      if (url.endsWith('/claim')) return sendJson(res, 200, { data: { command: null } })
      if (url.endsWith('/heartbeat')) return sendJson(res, 200, { data: {} })
      if (url.endsWith('/events')) {
        const ev = (body as { events: BridgeEvent[] }).events[0]!
        seen.push(ev)
        return sendJson(res, 200, {
          data: {
            accepted: 0,
            duplicates: 1,
            behind: [{ bot_ticket_id: ticket.id, last_seq: 10 }],
          },
        })
      }
    })

    const worker = new BridgeWorker({
      client: new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY, timeoutMs: 500 }),
      outbox,
      store,
      coordinator: { executeCommand: async () => ({ status: 'accepted' }) },
      workerId: 'w-behind-loop',
      version: '0.1.0',
      waitMs: 20,
      idlePollMs: 10,
      heartbeatIntervalMs: 60_000,
      log: () => {},
    })

    worker.start()
    try {
      await waitFor(() => seen.length >= 2 && outbox.listPending().length === 0)
      await new Promise((r) => setTimeout(r, 80))
    } finally {
      await worker.stop()
    }

    assert.deepEqual(
      seen.map((e) => e.seq),
      [1, 11],
    )
  })

  it('completes shutdown within request timeout when events and heartbeat hang', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const ticket = store.create({
      messageId: 'web:shutdown-hang',
      chatId: 'web:20202020-2020-4020-8020-202020202020',
      text: 'hang test',
      at: '2026-12-30T10:00:00.000Z',
      state: 'building',
      webTicketId: '20202020-2020-4020-8020-202020202020',
    })
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    outbox.enqueueSnapshot(ticket, { force: true })

    const hungResponses: ServerResponse[] = []
    const api = await startFakeApi((url, _body, res) => {
      if (url.endsWith('/claim')) return sendJson(res, 200, { data: { command: null } })
      hungResponses.push(res)
    })

    const worker = new BridgeWorker({
      client: new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY, timeoutMs: 250 }),
      outbox,
      store,
      coordinator: { executeCommand: async () => ({ status: 'accepted' }) },
      workerId: 'w-hang',
      version: '0.1.0',
      waitMs: 50,
      idlePollMs: 10,
      heartbeatIntervalMs: 60_000,
      log: () => {},
    })

    worker.start()
    await waitFor(() => hungResponses.length >= 2)
    const started = Date.now()
    await runShutdownSequence({
      bridgeWorker: worker,
      coordinator: { drain: async () => {} },
      flushTimeoutMs: 100,
    })
    const elapsedMs = Date.now() - started
    for (const res of hungResponses) {
      res.destroy()
    }

    assert.ok(elapsedMs < 1_500)
    assert.equal(outbox.listPending().length, 1)
  })

  it('resends latest snapshot after restart when persisted signature is missing', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const ticket = store.create({
      messageId: 'web:sig-crash',
      chatId: 'web:30303030-3030-4030-8030-303030303030',
      text: 'sig crash test',
      at: '2026-12-30T10:00:00.000Z',
      state: 'building',
      webTicketId: '30303030-3030-4030-8030-303030303030',
    })
    const outbox1 = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    assert.ok(outbox1.enqueueSnapshot(ticket))
    outbox1.remove(outbox1.listPending()[0]!.fileName)

    const seqFile = join(dir, 'outbox-seq.json')
    const saved = JSON.parse(readFileSync(seqFile, 'utf8')) as {
      nextOrder: number
      tickets: Record<string, number>
      signatures: Record<string, string>
    }
    saved.signatures = {}
    writeFileSync(seqFile, JSON.stringify(saved))
    store.setState(ticket.id, 'done', '2026-12-30T10:05:00.000Z')

    const outbox2 = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const delivered: BridgeEvent[] = []
    const api = await startFakeApi((url, body, res) => {
      if (url.endsWith('/claim')) return sendJson(res, 200, { data: { command: null } })
      if (url.endsWith('/heartbeat')) return sendJson(res, 200, { data: {} })
      if (url.endsWith('/events')) {
        delivered.push(...(body as { events: BridgeEvent[] }).events)
        return sendJson(res, 200, { data: { accepted: 1, duplicates: 0, behind: [] } })
      }
    })

    const worker = new BridgeWorker({
      client: new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY }),
      outbox: outbox2,
      store,
      coordinator: { executeCommand: async () => ({ status: 'accepted' }) },
      workerId: 'w-sig-crash',
      version: '0.1.0',
      waitMs: 20,
      idlePollMs: 10,
      heartbeatIntervalMs: 60_000,
      log: () => {},
    })

    worker.start()
    try {
      await waitFor(() => delivered.some((e) => e.data.state === 'done'))
    } finally {
      await worker.stop()
    }

    assert.equal(delivered.length, 1)
    assert.equal(delivered[0]!.seq, 2)
    assert.equal(delivered[0]!.data.state, 'done')
  })

  it('keeps feishu-only mode isolated and deduplicates rapid progress updates', async () => {
    const cfg = readConfig({
      FEISHU_APP_ID: 'cli_a',
      FEISHU_APP_SECRET: 'sec_a',
      FEISHU_BOT_OPEN_ID: 'ou_bot',
      DEEPSEEK_API_KEY: 'sk-test',
    })
    assert.ok(!('missing' in cfg))
    assert.equal(cfg.feishuEnabled, true)
    assert.equal(cfg.bridgeEnabled, false)

    const calls: string[] = []
    const fakeFeishu: FeishuTransport = {
      sendText: async (chatId, text) => {
        calls.push(`sendText:${chatId}:${text}`)
        return { messageId: 'om_1' }
      },
      sendCard: async (chatId, card: FeishuCard) => {
        calls.push(`sendCard:${chatId}:${card.title}`)
        return { messageId: 'om_card_1' }
      },
      updateCard: async (messageId, card: FeishuCard) => {
        calls.push(`updateCard:${messageId}:${card.title}`)
      },
      replyText: async (messageId, text) => {
        calls.push(`replyText:${messageId}:${text}`)
        return { messageId: 'om_2' }
      },
    }
    const router = new ChannelRouter({ feishu: fakeFeishu })
    const card: FeishuCard = { title: 'T-0001', template: 'blue', lines: ['ok'] }
    const r1 = await router.sendText('oc_g', 'hi')
    const r2 = await router.sendCard('oc_g', card)
    await router.updateCard('om_card_1', card)
    const r3 = await router.replyText('om_1', 're')
    assert.deepEqual([r1.messageId, r2.messageId, r3.messageId], ['om_1', 'om_card_1', 'om_2'])
    assert.equal(calls.length, 4)

    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const ticket = store.create({
      messageId: 'web:progress-burst',
      chatId: 'web:40404040-4040-4040-8040-404040404040',
      text: 'progress burst',
      at: '2026-12-30T10:00:00.000Z',
      state: 'building',
      webTicketId: '40404040-4040-4040-8040-404040404040',
    })
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const seen: BridgeEvent[] = []
    const api = await startFakeApi((url, body, res) => {
      if (url.endsWith('/claim')) return sendJson(res, 200, { data: { command: null } })
      if (url.endsWith('/heartbeat')) return sendJson(res, 200, { data: {} })
      if (url.endsWith('/events')) {
        seen.push(...(body as { events: BridgeEvent[] }).events)
        return sendJson(res, 200, { data: { accepted: 1, duplicates: 0, behind: [] } })
      }
    })

    const worker = new BridgeWorker({
      client: new BridgeClient({ baseUrl: api.baseUrl, workerKey: WORKER_KEY }),
      outbox,
      store,
      coordinator: { executeCommand: async () => ({ status: 'accepted' }) },
      workerId: 'w-progress-burst',
      version: '0.1.0',
      waitMs: 20,
      idlePollMs: 10,
      heartbeatIntervalMs: 60_000,
      log: () => {},
    })

    worker.start()
    try {
      await waitFor(() => seen.some((e) => e.type === 'snapshot'))
      for (let i = 0; i < 10; i++) {
        const at = `2026-12-30T10:00:0${i}.000Z`
        store.setProgress(
          ticket.id,
          {
            phase: 'thinking',
            startedAt: '2026-12-30T10:00:00.000Z',
            updatedAt: at,
            toolCalls: i,
            subagentCalls: 0,
            filesChanged: i,
            lastAction: null,
            lastText: null,
          },
          at,
        )
      }
      for (let i = 0; i < 10; i++) {
        const at = `2026-12-30T10:01:0${i}.000Z`
        store.setProgress(
          ticket.id,
          {
            phase: 'editing',
            startedAt: '2026-12-30T10:00:00.000Z',
            updatedAt: at,
            toolCalls: 10 + i,
            subagentCalls: 0,
            filesChanged: 10 + i,
            lastAction: null,
            lastText: null,
          },
          at,
        )
      }
      await waitFor(() => seen.filter((e) => e.type === 'progress').length >= 2)
      await new Promise((r) => setTimeout(r, 80))
    } finally {
      await worker.stop()
    }

    assert.equal(seen.filter((e) => e.type === 'snapshot').length, 1)
    assert.deepEqual(
      seen.filter((e) => e.type === 'progress').map((e) => e.data.phase),
      ['thinking', 'editing'],
    )
  })
})
