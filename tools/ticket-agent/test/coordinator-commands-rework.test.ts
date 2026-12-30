import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { ChannelRouter } from '../src/channel-router.ts'
import { Coordinator } from '../src/coordinator.ts'
import { defaultDeployTimeouts, type DeployConfig, type DeployResult } from '../src/deploy.ts'
import { FakeFeishuTransport } from '../src/feishu-fake.ts'
import type { IncomingMessage } from '../src/feishu-event.ts'
import { GitWorkspace } from '../src/git-workspace.ts'
import type { HarnessResult } from '../src/harness-runner.ts'
import { TicketStore, type StoredTicket } from '../src/ticket-store.ts'

const FIXED = new Date('2026-12-30T10:00:00.000Z')
const RELEASE = 'a'.repeat(40)
const PREV = 'b'.repeat(40)

function harnessOk(sessionId = 'session-1'): HarnessResult {
  return {
    outcome: 'completed',
    sessionId,
    finalText: 'done',
    events: [],
    counts: { toolCalls: 2, subagentCalls: 0, textEvents: 1 },
    exitCode: 0,
    durationMs: 1_000,
  }
}

function harnessFailed(sessionId = 'session-1'): HarnessResult {
  return {
    outcome: 'failed',
    sessionId,
    finalText: 'failed',
    error: 'boom',
    events: [],
    counts: { toolCalls: 1, subagentCalls: 0, textEvents: 1 },
    exitCode: 1,
    durationMs: 500,
  }
}

function deployResult(overrides: Partial<DeployResult> = {}): DeployResult {
  return {
    ok: true,
    pushed: true,
    rolledBack: false,
    release: RELEASE,
    previousVersion: PREV,
    phase: 'done',
    failure: null,
    warning: null,
    startedAt: FIXED.toISOString(),
    finishedAt: FIXED.toISOString(),
    durationMs: 5_000,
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

function makeCoordinator(options: {
  dir: string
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
  workspace?: GitWorkspace | null
  repoPath?: string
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
    repoPath: options.repoPath ?? '/fake/repo',
    now: () => FIXED,
    log: () => {},
    cardUpdateMs: -1,
    autoDeploy: options.autoDeploy ?? false,
    deployConfig: options.deployConfig === undefined ? deployConfig() : options.deployConfig,
    deployImpl: async (input) => {
      deploys += 1
      return options.deployImpl ? await options.deployImpl(input) : deployResult()
    },
    workspace: options.workspace ?? null,
    dispatchImpl: async () => ({ action: { kind: 'reply', text: 'nope' }, source: 'model' }),
    runHarnessImpl: async (input) => {
      runs += 1
      prompts.push(input.prompt)
      if (options.runHarnessImpl) {
        return await options.runHarnessImpl({
          prompt: input.prompt,
          sessionId: input.sessionId,
          abortSignal: input.abortSignal,
        })
      }
      return harnessOk()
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

function setup(options: Omit<Parameters<typeof makeCoordinator>[0], 'dir' | 'store' | 'feishu'> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-rework-'))
  const store = new TicketStore(dir)
  const feishu = new FakeFeishuTransport()
  const mc = makeCoordinator({ dir, store, feishu, ...options })
  return {
    dir,
    store,
    feishu,
    ...mc,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

function feishuMessage(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    messageId: 'om_msg_1',
    chatId: 'oc_group_1',
    chatType: 'group',
    senderOpenId: 'ou_user',
    senderType: 'user',
    text: '补充说明',
    mentionsBot: true,
    eventId: 'ev_1',
    createTime: '1763272800000',
    threadId: null,
    parentId: null,
    rootId: null,
    ...overrides,
  }
}

function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const check = () => {
      if (predicate()) return resolve()
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timed out'))
      setTimeout(check, 5)
    }
    check()
  })
}

test('item 1: kill then retry to round 2, replaying old kill does not abort round 2', async () => {
  let runIndex = 0
  let round2Aborted = false
  let releaseRound2!: () => void
  const round2Gate = new Promise<void>((resolve) => {
    releaseRound2 = resolve
  })

  const ctx = setup({
    runHarnessImpl: async ({ abortSignal }) => {
      runIndex += 1
      if (runIndex === 1) {
        await new Promise<void>((resolve) => {
          if (abortSignal?.aborted) return resolve()
          abortSignal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return harnessFailed('sess-r1')
      }
      abortSignal?.addEventListener('abort', () => {
        round2Aborted = true
      })
      await round2Gate
      return harnessOk('sess-r2')
    },
  })
  try {
    const created = await ctx.coordinator.executeCommand({
      commandId: 'cmd-kr-submit',
      type: 'submit',
      ticketId: 'web-kr',
      ticketNo: null,
      payload: { text: 'Initial task' },
    })
    await waitFor(() => runIndex === 1)

    const kill1 = await ctx.coordinator.executeCommand({
      commandId: 'cmd-kr-kill',
      type: 'kill',
      ticketId: 'web-kr',
      ticketNo: created.ticketNo ?? null,
      payload: {},
    })
    assert.equal(kill1.status, 'accepted')
    await ctx.coordinator.drain()
    assert.equal(ctx.store.getByNo(created.ticketNo ?? '')?.state, 'failed')

    const retryRes = await ctx.coordinator.executeCommand({
      commandId: 'cmd-kr-retry',
      type: 'retry',
      ticketId: 'web-kr',
      ticketNo: created.ticketNo ?? null,
      payload: {},
    })
    assert.equal(retryRes.status, 'accepted')
    await waitFor(() => runIndex === 2)

    const killReplay = await ctx.coordinator.executeCommand({
      commandId: 'cmd-kr-kill',
      type: 'kill',
      ticketId: 'web-kr',
      ticketNo: created.ticketNo ?? null,
      payload: {},
    })
    assert.deepEqual(killReplay, kill1)
    assert.equal(round2Aborted, false)

    releaseRound2()
    await ctx.coordinator.drain()
    assert.equal(ctx.store.getByNo(created.ticketNo ?? '')?.state, 'gated')
  } finally {
    ctx.cleanup()
  }
})

test('item 1: retry, redeploy, cancel replays do not cause second effect and survive restart', async () => {
  const ctx = setup({
    deployImpl: async () => deployResult({ ok: false, rolledBack: false, phase: 'engine', failure: 'err' }),
  })
  try {
    const tRetry = ctx.store.create({
      messageId: 'web:init-r',
      chatId: 'web:web-r',
      text: 'retry task',
      at: FIXED.toISOString(),
      state: 'failed',
      webTicketId: 'web-r',
    })
    const r1 = await ctx.coordinator.executeCommand({
      commandId: 'cmd-r1',
      type: 'retry',
      ticketId: 'web-r',
      ticketNo: tRetry.no,
      payload: {},
    })
    await ctx.coordinator.drain()
    assert.equal(r1.status, 'accepted')
    assert.equal(ctx.getRuns(), 1)
    const r2 = await ctx.coordinator.executeCommand({
      commandId: 'cmd-r1',
      type: 'retry',
      ticketId: 'web-r',
      ticketNo: tRetry.no,
      payload: {},
    })
    await ctx.coordinator.drain()
    assert.deepEqual(r2, r1)
    assert.equal(ctx.getRuns(), 1)

    const tRedeploy = ctx.store.create({
      messageId: 'web:init-rd',
      chatId: 'web:web-rd',
      text: 'redeploy task',
      at: FIXED.toISOString(),
      state: 'gated',
      webTicketId: 'web-rd',
    })
    const d1 = await ctx.coordinator.executeCommand({
      commandId: 'cmd-d1',
      type: 'redeploy',
      ticketId: 'web-rd',
      ticketNo: tRedeploy.no,
      payload: {},
    })
    await ctx.coordinator.drain()
    assert.equal(d1.status, 'accepted')
    assert.equal(ctx.getDeploys(), 1)
    const d2 = await ctx.coordinator.executeCommand({
      commandId: 'cmd-d1',
      type: 'redeploy',
      ticketId: 'web-rd',
      ticketNo: tRedeploy.no,
      payload: {},
    })
    await ctx.coordinator.drain()
    assert.deepEqual(d2, d1)
    assert.equal(ctx.getDeploys(), 1)

    const tCancel = ctx.store.create({
      messageId: 'web:init-c',
      chatId: 'web:web-c',
      text: 'cancel task',
      at: FIXED.toISOString(),
      state: 'queued',
      webTicketId: 'web-c',
    })
    const c1 = await ctx.coordinator.executeCommand({
      commandId: 'cmd-c1',
      type: 'cancel',
      ticketId: 'web-c',
      ticketNo: tCancel.no,
      payload: {},
    })
    assert.equal(c1.status, 'accepted')

    const reopenedStore = new TicketStore(ctx.dir)
    const reopened = makeCoordinator({
      dir: ctx.dir,
      store: reopenedStore,
      feishu: ctx.feishu,
    })
    assert.deepEqual(
      await reopened.coordinator.executeCommand({
        commandId: 'cmd-r1',
        type: 'retry',
        ticketId: 'web-r',
        ticketNo: tRetry.no,
        payload: {},
      }),
      r1,
    )
    assert.deepEqual(
      await reopened.coordinator.executeCommand({
        commandId: 'cmd-d1',
        type: 'redeploy',
        ticketId: 'web-rd',
        ticketNo: tRedeploy.no,
        payload: {},
      }),
      d1,
    )
    assert.deepEqual(
      await reopened.coordinator.executeCommand({
        commandId: 'cmd-c1',
        type: 'cancel',
        ticketId: 'web-c',
        ticketNo: tCancel.no,
        payload: {},
      }),
      c1,
    )
    await reopened.coordinator.drain()
    assert.equal(reopened.getRuns(), 0)
    assert.equal(reopened.getDeploys(), 0)
  } finally {
    ctx.cleanup()
  }
})

test('item 1: rejected outcome is recorded on ticket and replay returns same rejection', async () => {
  const ctx = setup()
  try {
    const ticket = ctx.store.create({
      messageId: 'web:init-rej',
      chatId: 'web:web-rej',
      text: 'rej task',
      at: FIXED.toISOString(),
      state: 'done',
      webTicketId: 'web-rej',
    })
    const first = await ctx.coordinator.executeCommand({
      commandId: 'cmd-rej-cancel',
      type: 'cancel',
      ticketId: 'web-rej',
      ticketNo: ticket.no,
      payload: {},
    })
    assert.equal(first.status, 'rejected')
    assert.equal(first.code, 'INVALID_STATE')

    ctx.store.setState(ticket.id, 'queued', FIXED.toISOString())

    const second = await ctx.coordinator.executeCommand({
      commandId: 'cmd-rej-cancel',
      type: 'cancel',
      ticketId: 'web-rej',
      ticketNo: ticket.no,
      payload: {},
    })
    assert.deepEqual(second, first)
    assert.equal(ctx.store.get(ticket.id)?.state, 'queued')
  } finally {
    ctx.cleanup()
  }
})

test('item 1: appliedCommands is written in the same disk save as state change and capped at 50', async () => {
  const ctx = setup()
  try {
    const ticket = ctx.store.create({
      messageId: 'web:init-cap',
      chatId: 'web:web-cap',
      text: 'cap task',
      at: FIXED.toISOString(),
      state: 'queued',
      webTicketId: 'web-cap',
    })
    const events: Array<{ state: string; appliedCount: number }> = []
    ctx.store.onChange((t: StoredTicket) => {
      if (t.id === ticket.id) {
        events.push({ state: t.state, appliedCount: t.appliedCommands?.length ?? 0 })
      }
    })
    await ctx.coordinator.executeCommand({
      commandId: 'cmd-single-save',
      type: 'cancel',
      ticketId: 'web-cap',
      ticketNo: ticket.no,
      payload: {},
    })
    assert.equal(events.length, 1)
    assert.equal(events[0]?.state, 'failed')
    assert.equal(events[0]?.appliedCount, 1)

    for (let i = 0; i < 60; i += 1) {
      await ctx.coordinator.executeCommand({
        commandId: `cmd-cap-${i}`,
        type: 'kill',
        ticketId: 'web-cap',
        ticketNo: ticket.no,
        payload: {},
      })
    }
    const raw = JSON.parse(readFileSync(join(ctx.dir, `${ticket.id}.json`), 'utf8')) as StoredTicket
    assert.equal(raw.appliedCommands?.length, 50)
    assert.equal(raw.appliedCommands?.[0]?.commandId, 'cmd-cap-10')
    assert.equal(raw.appliedCommands?.[49]?.commandId, 'cmd-cap-59')
  } finally {
    ctx.cleanup()
  }
})

test('item 2: append, retry, redeploy after failed deploy clear deploy to null in same save', async () => {
  const failedDeploy = {
    ok: false,
    rolledBack: false,
    release: PREV,
    failure: '502 bad gateway',
    warning: null,
    at: FIXED.toISOString(),
  }

  for (const kind of ['append', 'retry', 'redeploy'] as const) {
    const ctx = setup({
      deployImpl: async () => deployResult({ ok: false, rolledBack: false, phase: 'engine', failure: 'fail' }),
    })
    try {
      const ticket = ctx.store.create({
        messageId: `web:init-${kind}`,
        chatId: `web:web-${kind}`,
        text: 'task',
        at: FIXED.toISOString(),
        state: kind === 'retry' ? 'failed' : kind === 'redeploy' ? 'rolled_back' : 'gated',
        webTicketId: `web-${kind}`,
      })
      ctx.store.setDeploy(ticket.id, failedDeploy, FIXED.toISOString())

      const writes: Array<{ state: string; deploy: unknown }> = []
      ctx.store.onChange((t: StoredTicket) => {
        if (t.id === ticket.id) {
          writes.push({ state: t.state, deploy: t.deploy })
        }
      })

      await ctx.coordinator.executeCommand({
        commandId: `cmd-${kind}`,
        type: kind,
        ticketId: `web-${kind}`,
        ticketNo: ticket.no,
        payload: kind === 'append' ? { text: 'fix it' } : {},
      })

      assert.equal(writes[0]?.deploy, null)
      if (kind !== 'redeploy') {
        await ctx.coordinator.drain()
        const after = ctx.store.get(ticket.id)
        assert.equal(after?.state, 'gated')
        assert.equal(after?.deploy, null)
      }
    } finally {
      ctx.cleanup()
    }
  }
})

test('item 2: append during deploying keeps deploy result of current batch and clears it when next round starts', async () => {
  let releaseDeploy!: () => void
  const deployGate = new Promise<void>((resolve) => {
    releaseDeploy = resolve
  })
  let deployStarted = false
  let deployDuringRound2: unknown = 'unset'
  const ctx = setup({
    deployImpl: async () => {
      deployStarted = true
      await deployGate
      return deployResult({ ok: false, rolledBack: false, phase: 'engine', failure: 'deploy failed' })
    },
    runHarnessImpl: async () => {
      const ticket = ctx.store.all()[0]
      deployDuringRound2 = ticket?.deploy
      return harnessOk('sess-after-deploy')
    },
  })
  try {
    const ticket = ctx.store.create({
      messageId: 'web:init-dep-app',
      chatId: 'web:web-dep-app',
      text: 'task',
      at: FIXED.toISOString(),
      state: 'gated',
      webTicketId: 'web-dep-app',
    })
    ctx.store.setConsumedTurns(ticket.id, 1, FIXED.toISOString())

    await ctx.coordinator.executeCommand({
      commandId: 'cmd-dep-start',
      type: 'redeploy',
      ticketId: 'web-dep-app',
      ticketNo: ticket.no,
      payload: {},
    })
    await waitFor(() => deployStarted)

    const recordedDeploys: Array<unknown> = []
    ctx.store.onChange((t: StoredTicket) => {
      if (t.id === ticket.id && t.deploy != null) {
        recordedDeploys.push(t.deploy)
      }
    })

    await ctx.coordinator.executeCommand({
      commandId: 'cmd-dep-append',
      type: 'append',
      ticketId: 'web-dep-app',
      ticketNo: ticket.no,
      payload: { text: 'round 2' },
    })

    releaseDeploy()
    await ctx.coordinator.drain()

    assert.ok(recordedDeploys.length >= 1)
    assert.equal(deployDuringRound2, null)
    const after = ctx.store.get(ticket.id)
    assert.equal(after?.state, 'gated')
    assert.equal(after?.deploy, null)
  } finally {
    ctx.cleanup()
  }
})

test('item 2: Feishu append and retry clear deploy to null', async () => {
  const failedDeploy = {
    ok: false,
    rolledBack: false,
    release: PREV,
    failure: '502',
    warning: null,
    at: FIXED.toISOString(),
  }
  const dir = mkdtempSync(join(tmpdir(), 'dilee-feishu-dep-'))
  const store = new TicketStore(dir)
  const feishu = new FakeFeishuTransport()
  const coordinator = new Coordinator({
    store,
    transport: feishu,
    dshBin: '/fake/dsh.js',
    nodePath: '/fake/node',
    repoPath: '/fake/repo',
    now: () => FIXED,
    log: () => {},
    cardUpdateMs: -1,
    dispatchImpl: async (input) => {
      if (input.text.includes('重试')) {
        return { action: { kind: 'start_run', ticketNo: 'T-0002' }, source: 'model' }
      }
      return { action: { kind: 'append_ticket', ticketNo: 'T-0001' }, source: 'model' }
    },
    runHarnessImpl: async () => harnessOk(),
  })
  try {
    const t1 = store.create({
      messageId: 'om_f1',
      chatId: 'oc_1',
      text: 'task 1',
      at: FIXED.toISOString(),
      state: 'gated',
    })
    store.setDeploy(t1.id, failedDeploy, FIXED.toISOString())
    await coordinator.handle(feishuMessage({ messageId: 'om_f1_a', text: '再改一下' }))
    await coordinator.drain()
    assert.equal(store.get(t1.id)?.deploy, null)

    const t2 = store.create({
      messageId: 'om_f2',
      chatId: 'oc_1',
      text: 'task 2',
      at: FIXED.toISOString(),
      state: 'failed',
    })
    store.setDeploy(t2.id, failedDeploy, FIXED.toISOString())
    await coordinator.handle(feishuMessage({ messageId: 'om_f2_r', text: '重试 T-0002' }))
    await coordinator.drain()
    assert.equal(store.get(t2.id)?.deploy, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('item 3: replay after state save crash re-enqueues submit, append, retry, redeploy, revert_confirm once', async () => {
  function failOnceAfterState(store: TicketStore, targetState: string) {
    let fired = false
    const origApply = store.applyUpdate.bind(store)
    store.applyUpdate = (id, patch, at) => {
      const res = origApply(id, patch, at)
      if (!fired && res.state === targetState) {
        fired = true
        throw new Error(`simulated crash after ${targetState}`)
      }
      return res
    }
    const origSetState = store.setState.bind(store)
    store.setState = (id, state, at) => {
      const res = origSetState(id, state, at)
      if (!fired && res.state === targetState) {
        fired = true
        throw new Error(`simulated crash after ${targetState}`)
      }
      return res
    }
  }

  {
    const ctx = setup()
    try {
      failOnceAfterState(ctx.store, 'queued')
      const cmd = {
        commandId: 'cmd-r-sub',
        type: 'submit' as const,
        ticketId: 'web-r-sub',
        ticketNo: null,
        payload: { text: 'submit task' },
      }
      const first = await ctx.coordinator.executeCommand(cmd)
      assert.equal(first.status, 'rejected')
      const second = await ctx.coordinator.executeCommand(cmd)
      await ctx.coordinator.drain()
      assert.equal(second.status, 'accepted')
      assert.equal(ctx.getRuns(), 1)
    } finally {
      ctx.cleanup()
    }
  }

  {
    const ctx = setup()
    try {
      const t = ctx.store.create({
        messageId: 'web:r-app-init',
        chatId: 'web:web-r-app',
        text: 'init',
        at: FIXED.toISOString(),
        state: 'gated',
        webTicketId: 'web-r-app',
      })
      failOnceAfterState(ctx.store, 'queued')
      const cmd = {
        commandId: 'cmd-r-app',
        type: 'append' as const,
        ticketId: 'web-r-app',
        ticketNo: t.no,
        payload: { text: 'append task' },
      }
      const first = await ctx.coordinator.executeCommand(cmd)
      assert.equal(first.status, 'rejected')
      const second = await ctx.coordinator.executeCommand(cmd)
      await ctx.coordinator.drain()
      assert.equal(second.status, 'accepted')
      assert.equal(ctx.getRuns(), 1)
    } finally {
      ctx.cleanup()
    }
  }

  {
    const ctx = setup()
    try {
      const t = ctx.store.create({
        messageId: 'web:r-ret-init',
        chatId: 'web:web-r-ret',
        text: 'init',
        at: FIXED.toISOString(),
        state: 'failed',
        webTicketId: 'web-r-ret',
      })
      failOnceAfterState(ctx.store, 'queued')
      const cmd = {
        commandId: 'cmd-r-ret',
        type: 'retry' as const,
        ticketId: 'web-r-ret',
        ticketNo: t.no,
        payload: {},
      }
      const first = await ctx.coordinator.executeCommand(cmd)
      assert.equal(first.status, 'rejected')
      const second = await ctx.coordinator.executeCommand(cmd)
      await ctx.coordinator.drain()
      assert.equal(second.status, 'accepted')
      assert.equal(ctx.getRuns(), 1)
    } finally {
      ctx.cleanup()
    }
  }

  {
    const ctx = setup()
    try {
      const t = ctx.store.create({
        messageId: 'web:r-dep-init',
        chatId: 'web:web-r-dep',
        text: 'init',
        at: FIXED.toISOString(),
        state: 'rolled_back',
        webTicketId: 'web-r-dep',
      })
      failOnceAfterState(ctx.store, 'gated')
      const cmd = {
        commandId: 'cmd-r-dep',
        type: 'redeploy' as const,
        ticketId: 'web-r-dep',
        ticketNo: t.no,
        payload: {},
      }
      const first = await ctx.coordinator.executeCommand(cmd)
      assert.equal(first.status, 'rejected')
      const second = await ctx.coordinator.executeCommand(cmd)
      await ctx.coordinator.drain()
      assert.equal(second.status, 'accepted')
      assert.equal(ctx.getDeploys(), 1)
      assert.equal(ctx.store.get(t.id)?.state, 'done')
    } finally {
      ctx.cleanup()
    }
  }

  {
    const repo = mkdtempSync(join(tmpdir(), 'dilee-r-rev-'))
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
    const write = (file: string, content: string) => {
      mkdirSync(dirname(join(repo, file)), { recursive: true })
      writeFileSync(join(repo, file), content)
    }
    git('init', '-b', 'main')
    git('config', 'user.name', 'test')
    git('config', 'user.email', 'test@example.com')
    write('base.txt', 'v1\n')
    git('add', '-A')
    git('commit', '-m', 'init')

    const ctx = setup({
      repoPath: repo,
      workspace: new GitWorkspace({ repoPath: repo, mainBranch: 'main' }),
    })
    try {
      const target = ctx.store.create({
        messageId: 'web:ship',
        chatId: 'web:ship',
        text: 'feat',
        at: FIXED.toISOString(),
        state: 'done',
        webTicketId: 'ship',
      })
      git('checkout', '-b', 'work')
      write('feat.txt', 'hello\n')
      git('add', '-A')
      git('commit', '-m', target.no)
      git('checkout', 'main')
      git('merge', '--no-ff', '-m', `merge(${target.no}): 工单收尾合入`, 'work')
      git('branch', '-d', 'work')
      const mainSha = git('rev-parse', 'main')

      failOnceAfterState(ctx.store, 'queued')
      const cmd = {
        commandId: 'cmd-r-rev',
        type: 'revert_confirm' as const,
        ticketId: 'web-r-rev',
        ticketNo: null,
        payload: { target_ticket_no: target.no, preview_main_sha: mainSha },
      }
      const first = await ctx.coordinator.executeCommand(cmd)
      assert.equal(first.status, 'rejected')
      const second = await ctx.coordinator.executeCommand(cmd)
      await ctx.coordinator.drain()
      assert.equal(second.status, 'accepted')
      assert.equal(ctx.store.getByNo(second.ticketNo ?? '')?.state, 'gated')
    } finally {
      ctx.cleanup()
      rmSync(repo, { recursive: true, force: true })
    }
  }
})

test('item 4: web ticket never calls feishu updateCard regardless of cardMessageId', async () => {
  for (const cardMessageId of [null, '', 'om_legacy_card', 'web-card:abc'] as const) {
    const ctx = setup({ useRouter: false })
    try {
      const ticket = ctx.store.create({
        messageId: 'web:card-guard',
        chatId: 'web:web-card-guard',
        text: 'task',
        at: FIXED.toISOString(),
        state: 'building',
        webTicketId: 'web-card-guard',
      })
      if (cardMessageId !== null) {
        ctx.store.bindCard(ticket.id, cardMessageId, FIXED.toISOString())
      }
      ctx.coordinator.recoverOnStartup()
      await ctx.coordinator.drain()
      assert.equal(ctx.feishu.ofKind('update').length, 0)
    } finally {
      ctx.cleanup()
    }
  }
})

test('recoverOnStartup after retry preserves prompt text for both create and append rounds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-retry-recover-'))
  const feishu = new FakeFeishuTransport()
  try {
    const store1 = new TicketStore(dir)
    const c1 = makeCoordinator({
      dir,
      store: store1,
      feishu,
      runHarnessImpl: async () => harnessFailed('sess-fail-1'),
    })
    const created = await c1.coordinator.executeCommand({
      commandId: 'cmd-rr-s1',
      type: 'submit',
      ticketId: 'web-rr-1',
      ticketNo: null,
      payload: { text: 'Original need', brief: 'Brief note' },
    })
    await c1.coordinator.drain()
    const t1 = store1.getByNo(created.ticketNo ?? '')!
    assert.equal(t1.state, 'failed')
    store1.applyUpdate(t1.id, { state: 'queued', deploy: null }, FIXED.toISOString())

    const store2 = new TicketStore(dir)
    const c2 = makeCoordinator({ dir, store: store2, feishu })
    c2.coordinator.recoverOnStartup()
    await c2.coordinator.drain()
    assert.equal(c2.prompts.length, 1)
    assert.match(c2.prompts[0], /Original need/)
    assert.match(c2.prompts[0], /Brief note/)

    const t2 = store2.create({
      messageId: 'web:rr-s2',
      chatId: 'web:web-rr-2',
      text: 'Round 1 text',
      at: FIXED.toISOString(),
      state: 'gated',
      webTicketId: 'web-rr-2',
    })
    store2.bindSession(t2.id, 'sess-rr-2', FIXED.toISOString())
    store2.setConsumedTurns(t2.id, 1, FIXED.toISOString())
    store2.appendTurn(t2.id, {
      messageId: 'web:rr-a2',
      text: 'Round 2 append text',
      at: FIXED.toISOString(),
    })
    store2.setState(t2.id, 'queued', FIXED.toISOString())

    const store3 = new TicketStore(dir)
    const c3 = makeCoordinator({ dir, store: store3, feishu })
    c3.coordinator.recoverOnStartup()
    await c3.coordinator.drain()
    assert.equal(c3.prompts.length, 1)
    assert.match(c3.prompts[0], /Round 2 append text/)
    assert.doesNotMatch(c3.prompts[0], /Round 1 text/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
