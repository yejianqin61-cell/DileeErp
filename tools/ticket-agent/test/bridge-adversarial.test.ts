import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { BridgeClient, isLoopbackApiUrl } from '../src/bridge-client.ts'
import { BridgeOutbox } from '../src/bridge-outbox.ts'
import { BridgeWorker } from '../src/bridge-worker.ts'
import { buildChildEnv } from '../src/child-env.ts'
import { TicketStore } from '../src/ticket-store.ts'

const dirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-bridge-adv-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('Bridge adversarial passing checks', () => {
  it('recovers seq when outbox-seq.json is corrupt JSON', () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const ticket = store.create({
      messageId: 'm1',
      chatId: 'web:1',
      text: 'hi',
      at: '2026-12-30T00:00:00.000Z',
      state: 'queued',
      webTicketId: 'w1',
    })
    store.setEventSeq(ticket.id, 10)
    writeFileSync(join(dir, 'outbox-seq.json'), '{bad json')

    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const event = outbox.enqueueSnapshot(store.get(ticket.id)!, { force: true })
    assert.ok(event !== null)
    assert.ok(event.seq > 10)
  })

  it('rejects host spoofing and non-http schemes in isLoopbackApiUrl', () => {
    assert.equal(isLoopbackApiUrl('http://127.0.0.1.evil.com/api/v1'), false)
    assert.equal(isLoopbackApiUrl('http://localhost@evil.com/api/v1'), false)
    assert.equal(isLoopbackApiUrl('ftp://127.0.0.1:3001/api/v1'), false)
    assert.equal(isLoopbackApiUrl('http://127.0.0.2:3001/api/v1'), false)
    assert.equal(isLoopbackApiUrl('http://[::1]:3001/api/v1'), true)
    assert.equal(isLoopbackApiUrl('http://127.0.0.1:3001/api/v1'), true)
  })

  it('enqueues startup snapshots only for webTicketId tickets before first claim', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const feishuTicket = store.create({
      messageId: 'm1',
      chatId: 'oc_1',
      text: 'feishu',
      at: '2026-12-30T00:00:00.000Z',
      state: 'queued',
    })
    const webTicket = store.create({
      messageId: 'm2',
      chatId: 'web:w1',
      text: 'web',
      at: '2026-12-30T00:00:00.000Z',
      state: 'queued',
      webTicketId: 'w1',
    })
    const sent: string[] = []
    let pendingAtFirstClaim: number | null = null
    const client = new BridgeClient({
      baseUrl: 'http://127.0.0.1:1',
      workerKey: 'k'.repeat(32),
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/claim')) {
          if (pendingAtFirstClaim === null) {
            pendingAtFirstClaim = outbox.listPending().length
          }
          return new Response(JSON.stringify({ data: { command: null } }), { status: 200 })
        }
        if (String(url).endsWith('/events')) {
          const body = JSON.parse(String(init?.body)) as { events: Array<{ ticket_no: string }> }
          sent.push(body.events[0]!.ticket_no)
          return new Response(JSON.stringify({ data: { accepted: 1, duplicates: 0 } }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
    })
    const worker = new BridgeWorker({
      client,
      outbox,
      store,
      coordinator: { executeCommand: async () => ({ status: 'accepted' }) },
      workerId: 'w',
      version: '0.1.0',
      waitMs: 0,
      idlePollMs: 20,
      log: () => {},
    })
    worker.start()
    await new Promise((r) => setTimeout(r, 80))
    await worker.stop()

    assert.equal(pendingAtFirstClaim, 1)
    assert.deepEqual(sent, [webTicket.no])
    assert.equal(sent.includes(feishuTicket.no), false)
  })

  it('strips TICKET_WORKER_KEY and FEISHU_APP_SECRET even when listed in DSH_ENV_ALLOW', () => {
    const env = buildChildEnv({
      TICKET_WORKER_KEY: 'super-secret',
      FEISHU_APP_SECRET: 'feishu-secret',
      DSH_ENV_ALLOW: 'TICKET_WORKER_KEY,FEISHU_APP_SECRET',
    })
    assert.equal('TICKET_WORKER_KEY' in env, false)
    assert.equal('FEISHU_APP_SECRET' in env, false)
  })

  it('ignores leftover .tmp- files without moving them to dead/', () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const outboxDir = join(dir, 'outbox')
    mkdirSync(outboxDir, { recursive: true })
    writeFileSync(join(outboxDir, '000000000001-tk_x-1.json.tmp-123-456'), '{partial')

    assert.equal(outbox.listPending().length, 0)
    assert.equal(existsSync(join(outboxDir, 'dead')), false)
  })

  it('keeps claim loop alive when ack returns 409 COMMAND_ALREADY_SETTLED', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    let claimCalls = 0
    let ackCalls = 0
    const client = new BridgeClient({
      baseUrl: 'http://127.0.0.1:1',
      workerKey: 'k'.repeat(32),
      fetchImpl: async (url) => {
        if (String(url).endsWith('/claim')) {
          claimCalls += 1
          if (claimCalls === 1) {
            return new Response(
              JSON.stringify({
                data: {
                  command: {
                    command_id: 'c1',
                    type: 'cancel',
                    ticket_id: 'w1',
                    ticket_no: 'T-0001',
                    payload: {},
                    attempt: 1,
                    lease_until: '',
                  },
                },
              }),
              { status: 200 },
            )
          }
          return new Response(JSON.stringify({ data: { command: null } }), { status: 200 })
        }
        if (String(url).endsWith('/ack')) {
          ackCalls += 1
          return new Response(
            JSON.stringify({ code: 'COMMAND_ALREADY_SETTLED', message: 'conflict' }),
            { status: 409 },
          )
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
    })
    const worker = new BridgeWorker({
      client,
      outbox,
      store,
      coordinator: { executeCommand: async () => ({ status: 'accepted', ticketNo: 'T-0001' }) },
      workerId: 'w',
      version: '0.1.0',
      waitMs: 0,
      idlePollMs: 20,
      log: () => {},
    })
    worker.start()
    await new Promise((r) => setTimeout(r, 100))
    await worker.stop()

    assert.equal(ackCalls, 1)
    assert.ok(claimCalls > 1)
  })
})
