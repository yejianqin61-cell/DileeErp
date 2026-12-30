import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync, chmodSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import {
  BridgeOutbox,
  buildSnapshotData,
  type BridgeEvent,
} from '../src/bridge-outbox.ts'
import { TicketStore } from '../src/ticket-store.ts'

const dirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-bridge-outbox-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!
    try {
      chmodSync(dir, 0o755)
      const outbox = join(dir, 'outbox')
      if (existsSync(outbox)) chmodSync(outbox, 0o755)
    } catch {
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('BridgeOutbox', () => {
  it('recovers seq strictly greater than prior values when outbox-seq.json is deleted (case 6)', () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const logs: string[] = []
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: (l) => logs.push(l) })

    const ticket = store.create({
      messageId: 'web:cmd-seq-1',
      chatId: 'web:00000000-0000-4000-8000-000000000001',
      text: '测试序列恢复',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '00000000-0000-4000-8000-000000000001',
    })

    const e1 = outbox.enqueueSnapshot(ticket, { at: '2026-12-30T10:00:01.000Z' })
    assert.ok(e1 !== null)
    assert.equal(e1.seq, 1)

    const updated1 = store.setState(ticket.id, 'building', '2026-12-30T10:00:02.000Z')
    const e2 = outbox.enqueueSnapshot(updated1, { at: '2026-12-30T10:00:02.000Z' })
    assert.ok(e2 !== null)
    assert.equal(e2.seq, 2)

    const pending = outbox.listPending()
    assert.equal(pending.length, 2)
    outbox.remove(pending[0]!.fileName)
    outbox.remove(pending[1]!.fileName)

    assert.equal(store.get(ticket.id)?.eventSeq, 2)

    unlinkSync(join(dir, 'outbox-seq.json'))

    const rebuilt = new BridgeOutbox({ ticketsDir: dir, store, log: (l) => logs.push(l) })
    const updated2 = store.setState(ticket.id, 'done', '2026-12-30T10:00:03.000Z')
    const e3 = rebuilt.enqueueSnapshot(updated2, { at: '2026-12-30T10:00:03.000Z' })
    assert.ok(e3 !== null)
    assert.ok(e3.seq > 2, `expected seq > 2, got ${e3.seq}`)
  })

  it('deduplicates snapshots ignoring updated_at and eventSeq', () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })

    const ticket = store.create({
      messageId: 'web:cmd-dedup',
      chatId: 'web:00000000-0000-4000-8000-000000000002',
      text: '去重测试',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '00000000-0000-4000-8000-000000000002',
    })

    const e1 = outbox.enqueueSnapshot(ticket, { at: '2026-12-30T10:00:00.000Z' })
    assert.ok(e1 !== null)

    const touched = store.setState(ticket.id, 'queued', '2026-12-30T10:05:00.000Z')
    const e2 = outbox.enqueueSnapshot(touched, { at: '2026-12-30T10:05:00.000Z' })
    assert.equal(e2, null)

    const forced = outbox.enqueueSnapshot(touched, { force: true, at: '2026-12-30T10:06:00.000Z' })
    assert.ok(forced !== null)
    assert.equal(forced.seq, 2)
  })

  it('truncates oversized event fields so events cannot permanently exceed limits', () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })

    const hugeText = 'A'.repeat(50_000)
    const ticket = store.create({
      messageId: 'web:cmd-huge',
      chatId: 'web:00000000-0000-4000-8000-000000000003',
      text: hugeText,
      at: '2026-12-30T10:00:00.000Z',
      state: 'failed',
      webTicketId: '00000000-0000-4000-8000-000000000003',
    })
    const withResult = store.setResult(
      ticket.id,
      { outcome: 'failed', summary: 'B'.repeat(20_000), durationMs: 100, at: '2026-12-30T10:00:01.000Z' },
      '2026-12-30T10:00:01.000Z',
    )

    const snap = buildSnapshotData(withResult)
    assert.ok(typeof snap.original_text === 'string' && snap.original_text.length <= 16_000)
    const res = snap.result as Record<string, unknown>
    assert.ok(typeof res.summary === 'string' && res.summary.length <= 4_000)

    const notice = outbox.enqueueNotice(withResult, 'C'.repeat(20_000), { at: '2026-12-30T10:00:02.000Z' })
    assert.ok(notice !== null)
    assert.ok(typeof notice.data.text === 'string' && notice.data.text.length <= 4_000)
    assert.equal('kind' in notice.data, false)
  })

  it('preserves kind=question on question notices and omits kind on ordinary notices', () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const outbox = new BridgeOutbox({ ticketsDir: dir, store })
    const ticket = store.create({
      messageId: 'web:cmd-question',
      chatId: 'web:00000000-0000-4000-8000-000000000009',
      text: '有问题',
      at: '2026-12-30T10:00:00.000Z',
      state: 'needs_info',
      webTicketId: '00000000-0000-4000-8000-000000000009',
    })

    const questionNotice = outbox.enqueueNotice(ticket, '请问具体是哪一页？', {
      at: '2026-12-30T10:00:01.000Z',
      kind: 'question',
    })
    assert.ok(questionNotice !== null)
    assert.deepEqual(questionNotice.data, { text: '请问具体是哪一页？', kind: 'question' })

    const ordinaryNotice = outbox.enqueueNotice(ticket, '已收到你的补充，正在排队', {
      at: '2026-12-30T10:00:02.000Z',
    })
    assert.ok(ordinaryNotice !== null)
    assert.deepEqual(ordinaryNotice.data, { text: '已收到你的补充，正在排队' })
  })

  it('does not throw on outbox write failure, logs it, and retries snapshot later', () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const logs: string[] = []
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: (l) => logs.push(l) })

    const ticket = store.create({
      messageId: 'web:cmd-fail-write',
      chatId: 'web:00000000-0000-4000-8000-000000000004',
      text: '写入失败恢复',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '00000000-0000-4000-8000-000000000004',
    })

    const blockerPath = join(dir, 'outbox')
    rmSync(blockerPath, { recursive: true, force: true })
    writeFileSync(blockerPath, 'not-a-directory', 'utf8')

    const failed = outbox.enqueueSnapshot(ticket, { at: '2026-12-30T10:00:01.000Z' })
    assert.equal(failed, null)
    assert.ok(logs.some((l) => l.includes('outbox')))
    assert.equal(outbox.dirtySnapshotCount(), 1)

    rmSync(blockerPath, { force: true })
    const retried = outbox.flushDirtySnapshots()
    assert.equal(retried, 1)
    assert.equal(outbox.dirtySnapshotCount(), 0)
    const pending = outbox.listPending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0]!.event.bot_ticket_id, ticket.id)
    assert.equal(pending[0]!.event.seq, 1)
  })

  it('moves corrupt pending event JSON to dead/ without blocking valid events', () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const logs: string[] = []
    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: (l) => logs.push(l) })

    const ticket = store.create({
      messageId: 'web:cmd-corrupt',
      chatId: 'web:00000000-0000-4000-8000-000000000005',
      text: '坏文件跳过',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '00000000-0000-4000-8000-000000000005',
    })
    writeFileSync(join(dir, 'outbox', '000000000001-bad.json'), '{broken', 'utf8')
    const valid = outbox.enqueueSnapshot(ticket, { at: '2026-12-30T10:00:01.000Z' })
    assert.ok(valid !== null)

    const pending = outbox.listPending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0]!.event.bot_ticket_id, ticket.id)

    const deadFiles = readdirSync(join(dir, 'outbox', 'dead'))
    assert.equal(deadFiles.length, 1)
    assert.equal(readFileSync(join(dir, 'outbox', 'dead', deadFiles[0]!), 'utf8'), '{broken')
  })

  it('never reuses seq when pending file write fails after seq persistence', () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    let failWriteOnce = true
    const outbox = new BridgeOutbox({
      ticketsDir: dir,
      store,
      log: () => {},
      writeEventFile: (targetPath, event: BridgeEvent) => {
        if (failWriteOnce) {
          failWriteOnce = false
          throw new Error('simulated crash before rename')
        }
        writeFileSync(targetPath, `${JSON.stringify(event)}\n`, 'utf8')
      },
    })

    const ticket = store.create({
      messageId: 'web:cmd-gap',
      chatId: 'web:00000000-0000-4000-8000-000000000006',
      text: '跳号安全',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '00000000-0000-4000-8000-000000000006',
    })

    const first = outbox.enqueueSnapshot(ticket, { at: '2026-12-30T10:00:01.000Z' })
    assert.equal(first, null)

    const flushed = outbox.flushDirtySnapshots()
    assert.equal(flushed, 1)
    const pending = outbox.listPending()
    assert.equal(pending.length, 1)
    assert.equal(pending[0]!.event.seq, 2)
  })

  it('recovers ticket seq without NaN when outbox-seq.json has invalid ticket values', () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const t1 = store.create({
      messageId: 'web:bad-seq-1',
      chatId: 'web:00000000-0000-4000-8000-000000000011',
      text: 't1',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '00000000-0000-4000-8000-000000000011',
    })
    const t2 = store.create({
      messageId: 'web:bad-seq-2',
      chatId: 'web:00000000-0000-4000-8000-000000000012',
      text: 't2',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '00000000-0000-4000-8000-000000000012',
    })
    const t3 = store.create({
      messageId: 'web:bad-seq-3',
      chatId: 'web:00000000-0000-4000-8000-000000000013',
      text: 't3',
      at: '2026-12-30T10:00:00.000Z',
      state: 'queued',
      webTicketId: '00000000-0000-4000-8000-000000000013',
    })

    store.setEventSeq(t1.id, 4)
    store.setEventSeq(t2.id, 2)
    writeFileSync(
      join(dir, 'outbox-seq.json'),
      JSON.stringify({
        nextOrder: 10,
        tickets: {
          [t1.id]: 'corrupt',
          [t2.id]: -5,
          [t3.id]: 1.5,
        },
        signatures: {},
      }),
      'utf8',
    )

    const outbox = new BridgeOutbox({ ticketsDir: dir, store, log: () => {} })
    const e1 = outbox.enqueueSnapshot(store.get(t1.id)!, { force: true, at: '2026-12-30T10:00:01.000Z' })
    const e2 = outbox.enqueueSnapshot(store.get(t2.id)!, { force: true, at: '2026-12-30T10:00:01.000Z' })
    const e3 = outbox.enqueueSnapshot(store.get(t3.id)!, { force: true, at: '2026-12-30T10:00:01.000Z' })

    assert.ok(e1 !== null && Number.isSafeInteger(e1.seq) && e1.seq === 5, `got ${e1?.seq}`)
    assert.ok(e2 !== null && Number.isSafeInteger(e2.seq) && e2.seq === 3, `got ${e2?.seq}`)
    assert.ok(e3 !== null && Number.isSafeInteger(e3.seq) && e3.seq === 1, `got ${e3?.seq}`)
  })
})
