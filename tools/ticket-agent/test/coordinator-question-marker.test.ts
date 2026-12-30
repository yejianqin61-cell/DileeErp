import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { BridgeOutbox } from '../src/bridge-outbox.ts'
import { ChannelRouter } from '../src/channel-router.ts'
import { Coordinator } from '../src/coordinator.ts'
import type { DispatchAction } from '../src/dispatcher.ts'
import { FakeFeishuTransport } from '../src/feishu-fake.ts'
import { TicketStore } from '../src/ticket-store.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-question-marker-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('question marker propagation', () => {
  it('marks askMoreInfo replies with kind=question for both new and existing web tickets while leaving ordinary notices unmarked', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const outbox = new BridgeOutbox({ ticketsDir: dir, store })
    const feishu = new FakeFeishuTransport()

    const notices: Array<{ target: string; text: string; kind: string | undefined }> = []
    const router = new ChannelRouter({
      feishu,
      onNotice: (target, text, options) => {
        notices.push({ target, text, kind: options?.kind })
        const ticket =
          store
            .all()
            .find((item) => item.chatId === target || item.turns.some((turn) => turn.messageId === target)) ??
          null
        if (ticket !== null && ticket.chatId.startsWith('web:')) {
          outbox.enqueueNotice(ticket, text, options)
        }
      },
    })

    let nextAction: DispatchAction = {
      kind: 'ask_more_info',
      question: '请问要改哪一页？',
      ticketNo: null,
    }
    const coord = new Coordinator({
      store,
      transport: router,
      dshBin: '/bin/false',
      nodePath: process.execPath,
      repoPath: dir,
      timeoutMs: 60_000,
      graceMs: 0,
      dispatchKey: 'test-key',
      dispatchBaseUrl: 'http://127.0.0.1:1',
      dispatchModel: 'test',
      progressNoticeMs: 0,
      cardUpdateMs: 0,
      autoDeploy: false,
      workspace: null,
      dispatchImpl: async () => ({ action: nextAction, source: 'llm' }),
      log: () => {},
    })

    const r1 = await coord.handle({
      messageId: 'web:msg-new',
      chatId: 'web:ticket-new',
      text: '这里不对',
      senderId: 'u1',
      at: '2026-12-30T10:00:00.000Z',
    })
    assert.equal(r1.outcome, 'needs-info')
    assert.ok(r1.ticketNo)

    nextAction = {
      kind: 'ask_more_info',
      question: '已上线页面具体是哪一个按钮？',
      ticketNo: r1.ticketNo,
    }
    await coord.handle({
      messageId: 'web:msg-existing',
      chatId: 'web:ticket-new',
      text: '我又看了一下',
      senderId: 'u1',
      at: '2026-12-30T10:01:00.000Z',
    })

    nextAction = {
      kind: 'reply',
      text: '收到，稍后查看',
    }
    await coord.handle({
      messageId: 'web:msg-reply',
      chatId: 'web:ticket-new',
      text: '谢谢',
      senderId: 'u1',
      at: '2026-12-30T10:02:00.000Z',
    })
    await coord.drain()

    assert.equal(notices.length, 3)
    assert.equal(notices[0]?.kind, 'question')
    assert.equal(notices[1]?.kind, 'question')
    assert.equal(notices[2]?.kind, undefined)

    const pending = outbox.listPending()
    const newAskEvent = pending.find((p) => p.event.data.text === '请问要改哪一页？')
    assert.ok(newAskEvent)
    assert.deepEqual(newAskEvent.event.data, { text: '请问要改哪一页？', kind: 'question' })
  })

  it('keeps feishu replyText behavior and payload unchanged for askMoreInfo', async () => {
    const dir = makeTempDir()
    const store = new TicketStore(dir)
    const feishu = new FakeFeishuTransport()
    const calls: unknown[][] = []
    const origReply = feishu.replyText.bind(feishu)
    feishu.replyText = async (...args: unknown[]) => {
      calls.push(args)
      return origReply(args[0] as string, args[1] as string)
    }
    const router = new ChannelRouter({ feishu })
    const coord = new Coordinator({
      store,
      transport: router,
      dshBin: '/bin/false',
      nodePath: process.execPath,
      repoPath: dir,
      timeoutMs: 60_000,
      graceMs: 0,
      dispatchKey: 'test-key',
      dispatchBaseUrl: 'http://127.0.0.1:1',
      dispatchModel: 'test',
      progressNoticeMs: 0,
      cardUpdateMs: 0,
      autoDeploy: false,
      workspace: null,
      dispatchImpl: async () => ({
        action: {
          kind: 'ask_more_info',
          question: '飞书端请问是哪张单？',
          ticketNo: null,
        },
        source: 'llm',
      }),
      log: () => {},
    })

    await coord.handle({
      messageId: 'om_feishu_1',
      chatId: 'oc_feishu_1',
      text: '有问题',
      senderId: 'u1',
      at: '2026-12-30T10:00:00.000Z',
    })
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], ['om_feishu_1', '飞书端请问是哪张单？'])
  })
})
