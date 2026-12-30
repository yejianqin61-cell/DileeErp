import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { ChannelRouter } from '../src/channel-router.ts'
import { Coordinator } from '../src/coordinator.ts'
import { defaultDeployTimeouts, type DeployConfig, type DeployResult } from '../src/deploy.ts'
import { FakeFeishuTransport } from '../src/feishu-fake.ts'
import type { IncomingMessage } from '../src/feishu-event.ts'
import type { HarnessResult } from '../src/harness-runner.ts'
import { TicketStore, type StoredTicket } from '../src/ticket-store.ts'

const FIXED = new Date('2026-12-30T10:00:00.000Z')
const RELEASE_1 = '1'.repeat(40)
const RELEASE_2 = '2'.repeat(40)
const PREV = '0'.repeat(40)

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function harnessOk(sessionId = 'session-1'): HarnessResult {
  return {
    outcome: 'completed',
    sessionId,
    finalText: 'done',
    events: [],
    counts: { toolCalls: 1, subagentCalls: 0, textEvents: 1 },
    exitCode: 0,
    durationMs: 100,
  }
}

function deployResult(overrides: Partial<DeployResult> = {}): DeployResult {
  return {
    ok: true,
    pushed: true,
    rolledBack: false,
    release: RELEASE_1,
    previousVersion: PREV,
    phase: 'done',
    failure: null,
    warning: null,
    startedAt: FIXED.toISOString(),
    finishedAt: FIXED.toISOString(),
    durationMs: 100,
    ...overrides,
  }
}

function deployConfig(): DeployConfig {
  return {
    repoPath: '/fake/repo',
    rootDir: '/fake',
    recordsDir: '/fake/deploys',
    gitRemote: 'origin',
    gitBranch: 'main',
    requirePush: true,
    gateWaitSec: 0,
    lockWaitSec: 0,
    timeouts: defaultDeployTimeouts(),
  }
}

function feishuMsg(id: string, text: string, extra: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    messageId: id,
    chatId: 'oc_group_1',
    chatType: 'group',
    senderOpenId: 'ou_user_1',
    senderType: 'user',
    text,
    mentionsBot: true,
    eventId: `ev_${id}`,
    createTime: String(FIXED.getTime()),
    threadId: null,
    parentId: null,
    rootId: null,
    ...extra,
  }
}

function makeCoord(options: {
  store: TicketStore
  feishu: FakeFeishuTransport
  useRouter?: boolean
  autoDeploy?: boolean
  deployConfig?: DeployConfig | null
  deployImpl?: (input: unknown) => Promise<DeployResult>
  runHarnessImpl?: (input: {
    prompt: string
    sessionId?: string
    abortSignal?: AbortSignal
  }) => Promise<HarnessResult>
  dispatchImpl?: () => Promise<{ action: unknown; source: 'model' }>
}) {
  const notices: Array<{ target: string; text: string }> = []
  const transport =
    options.useRouter === false
      ? options.feishu
      : new ChannelRouter({
          feishu: options.feishu,
          onNotice: (target, text) => notices.push({ target, text }),
        })
  const prompts: string[] = []
  let runs = 0
  let deploys = 0
  const coordinator = new Coordinator({
    store: options.store,
    transport,
    dshBin: '/fake/dsh.js',
    nodePath: '/fake/node',
    repoPath: '/fake/repo',
    now: () => FIXED,
    log: () => {},
    cardUpdateMs: -1,
    autoDeploy: options.autoDeploy ?? false,
    deployConfig: options.deployConfig === undefined ? deployConfig() : options.deployConfig,
    deployImpl: async (input) => {
      deploys += 1
      return options.deployImpl ? await options.deployImpl(input) : deployResult()
    },
    workspace: null,
    dispatchImpl: (options.dispatchImpl as never) ?? (async () => ({ action: { kind: 'reply', text: 'nope' }, source: 'model' })),
    runHarnessImpl: async (input) => {
      runs += 1
      prompts.push(input.prompt)
      return options.runHarnessImpl ? await options.runHarnessImpl(input) : harnessOk()
    },
  })
  return {
    coordinator,
    notices,
    prompts,
    getRuns: () => runs,
    getDeploys: () => deploys,
  }
}

test('submit and redeploy replays while queued behind slow run do not duplicate execution', async () => {
  const dir = makeTempDir('t5-indep-dup-')
  try {
    const store = new TicketStore(dir)
    const feishu = new FakeFeishuTransport()
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const { coordinator, getRuns, getDeploys } = makeCoord({
      store,
      feishu,
      runHarnessImpl: async ({ prompt }) => {
        if (prompt.includes('slow-first')) {
          await firstGate
        }
        return harnessOk()
      },
    })

    const slow = await coordinator.executeCommand({
      commandId: 'cmd-slow',
      type: 'submit',
      ticketId: 'wt-slow',
      ticketNo: null,
      payload: { text: 'slow-first' },
    })
    assert.equal(slow.status, 'accepted')

    const second = await coordinator.executeCommand({
      commandId: 'cmd-second',
      type: 'submit',
      ticketId: 'wt-second',
      ticketNo: null,
      payload: { text: 'second-task' },
    })
    const secondReplay = await coordinator.executeCommand({
      commandId: 'cmd-second',
      type: 'submit',
      ticketId: 'wt-second',
      ticketNo: null,
      payload: { text: 'second-task' },
    })
    assert.equal(second.ticketNo, secondReplay.ticketNo)

    releaseFirst()
    await coordinator.drain()
    assert.equal(getRuns(), 2)

    const target = store.getByNo(second.ticketNo!)!
    store.setDeploy(
      target.id,
      {
        ok: false,
        rolledBack: true,
        release: RELEASE_1,
        failure: 'failed',
        warning: null,
        at: FIXED.toISOString(),
      },
      FIXED.toISOString(),
    )
    store.setState(target.id, 'rolled_back', FIXED.toISOString())

    let releaseBlocker!: () => void
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve
    })
    const { coordinator: coord2, getDeploys: getDeploys2 } = makeCoord({
      store,
      feishu,
      runHarnessImpl: async ({ prompt }) => {
        if (prompt.includes('blocker')) {
          await blockerGate
        }
        return harnessOk()
      },
    })
    await coord2.executeCommand({
      commandId: 'cmd-blocker',
      type: 'submit',
      ticketId: 'wt-blocker',
      ticketNo: null,
      payload: { text: 'blocker' },
    })
    const r1 = await coord2.executeCommand({
      commandId: 'cmd-redeploy-1',
      type: 'redeploy',
      ticketId: 'wt-second',
      ticketNo: target.no,
      payload: {},
    })
    const r1Replay = await coord2.executeCommand({
      commandId: 'cmd-redeploy-1',
      type: 'redeploy',
      ticketId: 'wt-second',
      ticketNo: target.no,
      payload: {},
    })
    const r2 = await coord2.executeCommand({
      commandId: 'cmd-redeploy-2',
      type: 'redeploy',
      ticketId: 'wt-second',
      ticketNo: target.no,
      payload: {},
    })
    assert.equal(r1.status, 'accepted')
    assert.equal(r1Replay.status, 'accepted')
    assert.equal(r2.status, 'accepted')

    releaseBlocker()
    await coord2.drain()
    assert.equal(getDeploys(), 0)
    assert.equal(getDeploys2(), 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('append during deploying preserves batch deploy conclusion before next round clears it', async () => {
  const dir = makeTempDir('t5-indep-deploy-append-')
  try {
    const store = new TicketStore(dir)
    const feishu = new FakeFeishuTransport()
    const history: Array<{ state: string; deployOk: boolean | null | undefined; turns: number; release: string | null | undefined }> = []
    store.onChange((ticket) => {
      history.push({
        state: ticket.state,
        deployOk: ticket.deploy === undefined ? undefined : ticket.deploy === null ? null : ticket.deploy.ok,
        turns: ticket.turns.length,
        release: ticket.deploy === undefined ? undefined : ticket.deploy === null ? null : ticket.deploy.release,
      })
    })

    let releaseDeploy!: () => void
    let deployStarted!: () => void
    const deployStartedPromise = new Promise<void>((resolve) => {
      deployStarted = resolve
    })
    const deployGate = new Promise<void>((resolve) => {
      releaseDeploy = resolve
    })
    let deployCount = 0

    const { coordinator, getRuns } = makeCoord({
      store,
      feishu,
      autoDeploy: true,
      deployImpl: async () => {
        deployCount += 1
        if (deployCount === 1) {
          deployStarted()
          await deployGate
          return deployResult({ ok: false, rolledBack: true, release: RELEASE_1, failure: 'health fail' })
        }
        return deployResult({ ok: true, rolledBack: false, release: RELEASE_2 })
      },
    })

    const sub = await coordinator.executeCommand({
      commandId: 'cmd-sub',
      type: 'submit',
      ticketId: 'wt-1',
      ticketNo: null,
      payload: { text: 'round 1' },
    })
    await deployStartedPromise

    const app = await coordinator.executeCommand({
      commandId: 'cmd-app',
      type: 'append',
      ticketId: 'wt-1',
      ticketNo: sub.ticketNo!,
      payload: { text: 'round 2' },
    })
    assert.equal(app.status, 'accepted')

    releaseDeploy()
    await coordinator.drain()

    assert.equal(getRuns(), 2)
    assert.equal(deployCount, 2)

    const deployWrittenIdx = history.findIndex((item) => item.state === 'deploying' && item.deployOk === false && item.release === RELEASE_1 && item.turns === 2)
    const queuedAfterDeployIdx = history.findIndex((item, idx) => idx > deployWrittenIdx && item.state === 'queued' && item.deployOk === false)
    const clearedOnRound2Idx = history.findIndex((item, idx) => idx > queuedAfterDeployIdx && item.state === 'building' && item.deployOk === null)
    const finalDoneIdx = history.findIndex((item, idx) => idx > clearedOnRound2Idx && item.state === 'done' && item.deployOk === true && item.release === RELEASE_2)

    assert.ok(deployWrittenIdx >= 0, 'batch 1 deploy result must be written while still deploying')
    assert.ok(queuedAfterDeployIdx > deployWrittenIdx, 'state must move to queued after deploy result is written')
    assert.ok(clearedOnRound2Idx > queuedAfterDeployIdx, 'round 2 building must clear stale deploy')
    assert.ok(finalDoneIdx > clearedOnRound2Idx, 'round 2 deploy must finish as done')

    const finalTicket = store.getByNo(sub.ticketNo!)!
    assert.equal(finalTicket.state, 'done')
    assert.equal(finalTicket.deploy?.ok, true)
    assert.equal(finalTicket.deploy?.release, RELEASE_2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('web ticket does not call feishu result card even without ChannelRouter, and feishu ticket still gets cards', async () => {
  const dir = makeTempDir('t5-indep-cards-')
  try {
    const store = new TicketStore(dir)
    const feishu = new FakeFeishuTransport()
    const { coordinator } = makeCoord({
      store,
      feishu,
      useRouter: false,
      dispatchImpl: async () => ({
        action: { kind: 'create_ticket', title: '飞书单', hint: null },
        source: 'model',
      }),
    })

    const webTicket = store.create({
      messageId: 'web:cmd-direct',
      chatId: 'web:wt-direct',
      text: 'web task',
      at: FIXED.toISOString(),
      state: 'received',
      webTicketId: 'wt-direct',
    })
    store.bindCard(webTicket.id, 'web-card:preset-1', FIXED.toISOString())
    store.setState(webTicket.id, 'queued', FIXED.toISOString())
    coordinator.recoverOnStartup()
    await coordinator.drain()

    assert.equal(feishu.sent.filter((r) => r.kind === 'card').length, 0)
    assert.equal(feishu.sent.filter((r) => r.kind === 'update').length, 0)

    const handled = await coordinator.handle(feishuMsg('om_f_1', '帮我改个按钮'))
    assert.equal(handled.outcome, 'created')
    await coordinator.drain()

    assert.equal(feishu.sent.filter((r) => r.kind === 'card').length, 1)
    assert.ok(feishu.sent.filter((r) => r.kind === 'update').length >= 1)
    const feishuTicket = store.getByNo(handled.ticketNo!)!
    assert.equal(feishuTicket.state, 'gated')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('recoverOnStartup preserves separate brief, original text, and attachments in prompt', async () => {
  const dir = makeTempDir('t5-indep-recover-text-')
  try {
    const store = new TicketStore(dir)
    const feishu = new FakeFeishuTransport()
    const ticket = store.create({
      messageId: 'web:cmd-r1',
      chatId: 'web:wt-r1',
      text: '原始需求正文',
      at: FIXED.toISOString(),
      state: 'received',
      webTicketId: 'wt-r1',
      brief: '助手整理的摘要',
      attachments: [{ id: 'att-1', fileName: 'screen.png' }],
    })
    store.setConsumedTurns(ticket.id, 0, FIXED.toISOString())

    const { coordinator, prompts } = makeCoord({ store, feishu })
    const recovery = coordinator.recoverOnStartup()
    await coordinator.drain()

    assert.deepEqual(recovery.resumedQueued, [ticket.no])
    assert.equal(prompts.length, 1)
    assert.ok(prompts[0]!.includes('原始需求正文'))
    assert.ok(prompts[0]!.includes('助手整理，仅供参考，与原话冲突时以原话为准'))
    assert.ok(prompts[0]!.includes('助手整理的摘要'))
    assert.ok(prompts[0]!.includes('screen.png'))
    assert.ok(prompts[0]!.includes('附件内容未提供'))

    const saved = JSON.parse(readFileSync(join(dir, `${ticket.id}.json`), 'utf8')) as StoredTicket
    assert.equal(saved.turns[0]?.text, '原始需求正文')
    assert.equal(saved.turns[0]?.brief, '助手整理的摘要')

    store.applyUpdate(
      ticket.id,
      {
        state: 'queued',
        appendTurn: {
          messageId: 'web:cmd-r2',
          text: '第二轮补充',
          at: FIXED.toISOString(),
          attachments: [{ id: 'att-2', fileName: 'log.txt' }],
        },
      },
      FIXED.toISOString(),
    )

    const { coordinator: coord2, prompts: prompts2 } = makeCoord({ store, feishu })
    coord2.recoverOnStartup()
    await coord2.drain()

    assert.equal(prompts2.length, 1)
    assert.ok(prompts2[0]!.includes('第二轮补充'))
    assert.ok(prompts2[0]!.includes('log.txt'))
    assert.ok(prompts2[0]!.includes('附件内容未提供'))
    assert.equal(prompts2[0]!.includes('助手整理的摘要'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('appliedCommands caps at 50 entries and evicts oldest', async () => {
  const dir = makeTempDir('t5-indep-cap-')
  try {
    const store = new TicketStore(dir)
    const feishu = new FakeFeishuTransport()
    const { coordinator } = makeCoord({ store, feishu })

    const sub = await coordinator.executeCommand({
      commandId: 'cmd-c1',
      type: 'submit',
      ticketId: 'wt-c1',
      ticketNo: null,
      payload: { text: 'task' },
    })
    await coordinator.drain()

    const ticket = store.getByNo(sub.ticketNo!)!
    for (let i = 0; i < 55; i += 1) {
      const res = await coordinator.executeCommand({
        commandId: `cmd-fill-${i}`,
        type: 'kill',
        ticketId: 'wt-c1',
        ticketNo: ticket.no,
        payload: {},
      })
      assert.equal(res.status, 'rejected')
      assert.equal(res.code, 'NOT_ACTIVE')
    }
    const after = store.get(ticket.id)!
    assert.equal(after.appliedCommands?.length, 50)
    assert.equal(after.appliedCommands?.[0]?.commandId, 'cmd-fill-5')
    assert.equal(after.appliedCommands?.[49]?.commandId, 'cmd-fill-54')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
