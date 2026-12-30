import assert from 'node:assert/strict'
import test from 'node:test'

import { ChannelRouter } from '../src/channel-router.ts'
import { FakeFeishuTransport } from '../src/feishu-fake.ts'

test('web: target never calls feishu and forwards text to onNotice', async () => {
  const feishu = new FakeFeishuTransport()
  const notices: Array<{ target: string; text: string }> = []
  const router = new ChannelRouter({
    feishu,
    onNotice: (target, text) => {
      notices.push({ target, text })
    },
  })

  const sentText = await router.sendText('web:t1', 'hello')
  const replied = await router.replyText('web:cmd1', 'world')
  const sentCard = await router.sendCard('web:t1', {
    title: 'T-0001',
    template: 'blue',
    lines: ['line'],
  })
  await router.updateCard(sentCard.messageId, {
    title: 'T-0001',
    template: 'green',
    lines: ['done'],
  })

  assert.equal(feishu.sent.length, 0)
  assert.deepEqual(notices, [
    { target: 'web:t1', text: 'hello' },
    { target: 'web:cmd1', text: 'world' },
  ])
  assert.match(sentText.messageId, /^web-/)
  assert.match(replied.messageId, /^web-/)
  assert.match(sentCard.messageId, /^web-card:/)
})

test('non-web target delegates to feishu when provided', async () => {
  const feishu = new FakeFeishuTransport()
  const router = new ChannelRouter({ feishu })

  await router.sendText('oc_1', 'a')
  await router.replyText('om_1', 'b')
  const cardRef = await router.sendCard('oc_1', {
    title: 'T-0001',
    template: 'blue',
    lines: ['line'],
  })
  await router.updateCard(cardRef.messageId, {
    title: 'T-0001',
    template: 'green',
    lines: ['done'],
  })

  assert.equal(feishu.sent.length, 4)
})

test('non-web target logs only when feishu is null', async () => {
  const logs: string[] = []
  const router = new ChannelRouter({
    feishu: null,
    log: (line) => logs.push(line),
  })

  await router.sendText('oc_1', 'a')
  await router.replyText('om_1', 'b')
  const cardRef = await router.sendCard('oc_1', {
    title: 'T-0001',
    template: 'blue',
    lines: ['line'],
  })
  await router.updateCard(cardRef.messageId, {
    title: 'T-0001',
    template: 'green',
    lines: ['done'],
  })

  assert.equal(logs.length, 4)
})
