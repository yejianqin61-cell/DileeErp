import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { ChannelRouter } from '../src/channel-router.ts'
import { Coordinator } from '../src/coordinator.ts'
import { defaultDeployTimeouts, type DeployConfig, type DeployResult } from '../src/deploy.ts'
import { FakeFeishuTransport } from '../src/feishu-fake.ts'
import { GitWorkspace } from '../src/git-workspace.ts'
import type { HarnessResult } from '../src/harness-runner.ts'
import { TicketStore } from '../src/ticket-store.ts'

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

function setup(options: {
  autoDeploy?: boolean
  deployConfig?: DeployConfig | null
  deployImpl?: (input: unknown) => Promise<DeployResult>
  runHarnessImpl?: (input: { prompt: string; abortSignal?: AbortSignal }) => Promise<HarnessResult>
  workspace?: GitWorkspace | null
  repoPath?: string
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-coord-cmd-'))
  const store = new TicketStore(dir)
  const feishu = new FakeFeishuTransport()
  const notices: Array<{ target: string; text: string }> = []
  const transport = new ChannelRouter({
    feishu,
    onNotice: (target, text) => notices.push({ target, text }),
  })
  let dispatchCalls = 0
  const prompts: string[] = []
  const coordinator = new Coordinator({
    store,
    transport,
    dshBin: '/fake/dsh.js',
    nodePath: '/fake/node',
    repoPath: options.repoPath ?? '/fake/repo',
    now: () => FIXED,
    log: () => {},
    cardUpdateMs: -1,
    autoDeploy: options.autoDeploy ?? false,
    deployConfig: options.deployConfig === undefined ? deployConfig() : options.deployConfig,
    deployImpl: async (input) =>
      options.deployImpl ? await options.deployImpl(input) : deployResult(),
    workspace: options.workspace ?? null,
    dispatchImpl: async () => {
      dispatchCalls += 1
      return { action: { kind: 'reply', text: 'nope' }, source: 'model' }
    },
    runHarnessImpl: async (input) => {
      prompts.push(input.prompt)
      if (options.runHarnessImpl) {
        return await options.runHarnessImpl({ prompt: input.prompt, abortSignal: input.abortSignal })
      }
      return harnessOk()
    },
  })
  return {
    dir,
    store,
    feishu,
    notices,
    prompts,
    getDispatchCalls: () => dispatchCalls,
    coordinator,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

test('case 1: submit builds, runs, deploys to done with zero feishu and zero dispatch calls', async () => {
  const ctx = setup({ autoDeploy: true })
  try {
    const outcome = await ctx.coordinator.executeCommand({
      commandId: 'cmd-1',
      type: 'submit',
      ticketId: 'web-t1',
      ticketNo: null,
      payload: {
        text: 'Export button is broken',
        brief: 'Fix export button click handler',
        attachments: [{ id: 'att-1', file_name: 'screenshot.png' }],
      },
    })
    await ctx.coordinator.drain()

    assert.equal(outcome.status, 'accepted')
    assert.equal(outcome.ticketNo, 'T-0001')
    assert.equal(ctx.feishu.sent.length, 0)
    assert.equal(ctx.getDispatchCalls(), 0)
    assert.equal(ctx.prompts.length, 1)
    assert.match(ctx.prompts[0], /Export button is broken/)
    assert.match(ctx.prompts[0], /助手整理，仅供参考，与原话冲突时以原话为准/)
    assert.match(ctx.prompts[0], /Fix export button click handler/)
    assert.match(ctx.prompts[0], /screenshot\.png/)
    assert.match(ctx.prompts[0], /附件内容未提供/)

    const ticket = ctx.store.getByNo('T-0001')
    assert.equal(ticket?.state, 'done')
    assert.equal(ticket?.webTicketId, 'web-t1')
    assert.equal(ticket?.chatId, 'web:web-t1')
    assert.equal(ticket?.turns[0]?.text, 'Export button is broken')
    assert.equal(ticket?.turns[0]?.brief, 'Fix export button click handler')
    assert.equal(ticket?.deploy?.ok, true)
    assert.equal(outcome.data?.bot_ticket_id, ticket?.id)
  } finally {
    ctx.cleanup()
  }
})

test('case 2: duplicate submit returns same ticketNo and executes once', async () => {
  const ctx = setup({ autoDeploy: true })
  try {
    const first = await ctx.coordinator.executeCommand({
      commandId: 'cmd-dup',
      type: 'submit',
      ticketId: 'web-t2',
      ticketNo: null,
      payload: { text: 'Add column' },
    })
    const second = await ctx.coordinator.executeCommand({
      commandId: 'cmd-dup',
      type: 'submit',
      ticketId: 'web-t2',
      ticketNo: null,
      payload: { text: 'Add column' },
    })
    await ctx.coordinator.drain()

    assert.equal(first.status, 'accepted')
    assert.equal(second.status, 'accepted')
    assert.equal(first.ticketNo, second.ticketNo)
    assert.equal(ctx.store.all().length, 1)
    assert.equal(ctx.prompts.length, 1)
  } finally {
    ctx.cleanup()
  }
})

test('case 3: resending submit for ticket stuck in received queues and runs to terminal state', async () => {
  const ctx = setup({ autoDeploy: true })
  try {
    const ticket = ctx.store.create({
      messageId: 'web:cmd-stuck',
      chatId: 'web:web-t3',
      text: 'Stuck request',
      at: FIXED.toISOString(),
      state: 'received',
      webTicketId: 'web-t3',
    })
    ctx.store.setConsumedTurns(ticket.id, 0, FIXED.toISOString())

    const outcome = await ctx.coordinator.executeCommand({
      commandId: 'cmd-stuck',
      type: 'submit',
      ticketId: 'web-t3',
      ticketNo: null,
      payload: { text: 'Stuck request' },
    })
    await ctx.coordinator.drain()

    assert.equal(outcome.status, 'accepted')
    assert.equal(outcome.ticketNo, ticket.no)
    assert.equal(ctx.store.get(ticket.id)?.state, 'done')
    assert.equal(ctx.prompts.length, 1)
  } finally {
    ctx.cleanup()
  }
})

test('case 4: append during execution twice with same commandId adds only one extra run', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let runCount = 0
  const ctx = setup({
    runHarnessImpl: async () => {
      runCount += 1
      if (runCount === 1) await firstGate
      return harnessOk('session-append')
    },
  })
  try {
    const created = await ctx.coordinator.executeCommand({
      commandId: 'cmd-s4',
      type: 'submit',
      ticketId: 'web-t4',
      ticketNo: null,
      payload: { text: 'Initial request' },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    const a1 = await ctx.coordinator.executeCommand({
      commandId: 'cmd-a4',
      type: 'append',
      ticketId: 'web-t4',
      ticketNo: created.ticketNo ?? null,
      payload: { text: 'Extra tweak', message_id: 'msg-1', attachments: [] },
    })
    const a2 = await ctx.coordinator.executeCommand({
      commandId: 'cmd-a4',
      type: 'append',
      ticketId: 'web-t4',
      ticketNo: created.ticketNo ?? null,
      payload: { text: 'Extra tweak', message_id: 'msg-1', attachments: [] },
    })
    releaseFirst()
    await ctx.coordinator.drain()

    assert.equal(a1.status, 'accepted')
    assert.equal(a2.status, 'accepted')
    assert.equal(runCount, 2)
    assert.equal(ctx.store.getByNo(created.ticketNo ?? '')?.turns.length, 2)
  } finally {
    ctx.cleanup()
  }
})

test('case 5: cancel skips queued ticket and rejects running ticket with INVALID_STATE', async () => {
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const ranPrompts: string[] = []
  const ctx = setup({
    runHarnessImpl: async ({ prompt }) => {
      ranPrompts.push(prompt)
      if (ranPrompts.length === 1) await firstGate
      return harnessOk()
    },
  })
  try {
    const first = await ctx.coordinator.executeCommand({
      commandId: 'cmd-c1',
      type: 'submit',
      ticketId: 'web-c1',
      ticketNo: null,
      payload: { text: 'First running ticket' },
    })
    const second = await ctx.coordinator.executeCommand({
      commandId: 'cmd-c2',
      type: 'submit',
      ticketId: 'web-c2',
      ticketNo: null,
      payload: { text: 'Second queued ticket' },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    const cancelActive = await ctx.coordinator.executeCommand({
      commandId: 'cmd-cancel-1',
      type: 'cancel',
      ticketId: 'web-c1',
      ticketNo: first.ticketNo ?? null,
      payload: {},
    })
    const cancelQueued = await ctx.coordinator.executeCommand({
      commandId: 'cmd-cancel-2',
      type: 'cancel',
      ticketId: 'web-c2',
      ticketNo: second.ticketNo ?? null,
      payload: {},
    })
    releaseFirst()
    await ctx.coordinator.drain()

    assert.equal(cancelActive.status, 'rejected')
    assert.equal(cancelActive.code, 'INVALID_STATE')
    assert.equal(cancelQueued.status, 'accepted')
    assert.equal(ranPrompts.length, 1)
    assert.equal(ctx.store.getByNo(second.ticketNo ?? '')?.state, 'failed')
    assert.equal(ctx.store.getByNo(second.ticketNo ?? '')?.result?.summary, '用户已取消')
  } finally {
    ctx.cleanup()
  }
})

test('case 6: kill on non-active ticket returns NOT_ACTIVE', async () => {
  const ctx = setup()
  try {
    const ticket = ctx.store.create({
      messageId: 'web:cmd-k',
      chatId: 'web:web-k',
      text: 'Idle ticket',
      at: FIXED.toISOString(),
      state: 'failed',
      webTicketId: 'web-k',
    })
    const killRes = await ctx.coordinator.executeCommand({
      commandId: 'cmd-kill-1',
      type: 'kill',
      ticketId: 'web-k',
      ticketNo: ticket.no,
      payload: {},
    })
    assert.equal(killRes.status, 'rejected')
    assert.equal(killRes.code, 'NOT_ACTIVE')
  } finally {
    ctx.cleanup()
  }
})

test('continue on active ticket without pending watch returns INVALID_STATE', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const ctx = setup({
    runHarnessImpl: async () => {
      await gate
      return harnessOk()
    },
  })
  try {
    const created = await ctx.coordinator.executeCommand({
      commandId: 'cmd-cw-s',
      type: 'submit',
      ticketId: 'web-cw',
      ticketNo: null,
      payload: { text: 'Running ticket' },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    const res = await ctx.coordinator.executeCommand({
      commandId: 'cmd-cw-c',
      type: 'continue',
      ticketId: 'web-cw',
      ticketNo: created.ticketNo ?? null,
      payload: {},
    })
    release()
    await ctx.coordinator.drain()

    assert.equal(res.status, 'rejected')
    assert.equal(res.code, 'INVALID_STATE')
  } finally {
    ctx.cleanup()
  }
})

test('case 7: revert_preview then main advances then revert_confirm returns PREVIEW_STALE', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'dilee-cmd-revert-'))
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  const write = (file: string, content: string) => {
    mkdirSync(dirname(join(repo, file)), { recursive: true })
    writeFileSync(join(repo, file), content)
  }
  git('init', '-b', 'main')
  git('config', 'user.name', 'test')
  git('config', 'user.email', 'test@example.com')
  git('config', 'core.autocrlf', 'false')
  write('app.txt', 'base\n')
  git('add', '-A')
  git('commit', '-m', 'init')

  const ctx = setup({
    repoPath: repo,
    workspace: new GitWorkspace({ repoPath: repo, mainBranch: 'main' }),
  })
  try {
    const target = ctx.store.create({
      messageId: 'web:ship-1',
      chatId: 'web:web-ship-1',
      text: 'Feature A',
      at: FIXED.toISOString(),
      state: 'done',
      webTicketId: 'web-ship-1',
    })
    git('checkout', '-b', 'work')
    write('a.txt', 'feature-a\n')
    git('add', '-A')
    git('commit', '-m', target.no)
    git('checkout', 'main')
    git('merge', '--no-ff', '-m', `merge(${target.no}): 工单收尾合入`, 'work')
    git('branch', '-d', 'work')

    const preview = await ctx.coordinator.executeCommand({
      commandId: 'cmd-rp',
      type: 'revert_preview',
      ticketId: 'web-ship-1',
      ticketNo: target.no,
      payload: {},
    })
    assert.equal(preview.status, 'accepted')
    const mainSha = String(preview.data?.main_sha ?? '')
    assert.ok(mainSha.length >= 7)
    assert.deepEqual(preview.data?.files, ['a.txt'])

    write('other.txt', 'advance\n')
    git('add', '-A')
    git('commit', '-m', 'advance')
    const headAfterAdvance = git('rev-parse', 'main')

    const confirm = await ctx.coordinator.executeCommand({
      commandId: 'cmd-rc',
      type: 'revert_confirm',
      ticketId: 'web-rev-1',
      ticketNo: null,
      payload: {
        target_ticket_no: target.no,
        preview_main_sha: mainSha,
      },
    })
    await ctx.coordinator.drain()

    assert.equal(confirm.status, 'rejected')
    assert.equal(confirm.code, 'PREVIEW_STALE')
    assert.equal(git('rev-parse', 'main'), headAfterAdvance)
  } finally {
    ctx.cleanup()
    rmSync(repo, { recursive: true, force: true })
  }
})

test('case 8: deploy fail and rollback persist deploy field, redeploy moves rolled_back to done', async () => {
  const queue: DeployResult[] = [
    deployResult({ ok: false, rolledBack: false, phase: 'engine', failure: 'build failed' }),
    deployResult({ ok: false, rolledBack: true, phase: 'rolled-back', failure: '502 rolled back' }),
    deployResult({ ok: true, rolledBack: false, phase: 'done', failure: null }),
  ]
  const ctx = setup({
    deployImpl: async () => queue.shift() ?? deployResult(),
  })
  try {
    const ticket = ctx.store.create({
      messageId: 'web:cmd-d8',
      chatId: 'web:web-d8',
      text: 'Deploy test',
      at: FIXED.toISOString(),
      state: 'gated',
      webTicketId: 'web-d8',
    })

    const r1 = await ctx.coordinator.executeCommand({
      commandId: 'cmd-rd1',
      type: 'redeploy',
      ticketId: 'web-d8',
      ticketNo: ticket.no,
      payload: {},
    })
    await ctx.coordinator.drain()
    assert.equal(r1.status, 'accepted')
    const afterFail = ctx.store.get(ticket.id)
    assert.equal(afterFail?.state, 'gated')
    assert.equal(afterFail?.deploy?.ok, false)
    assert.equal(afterFail?.deploy?.rolledBack, false)
    assert.equal(afterFail?.deploy?.failure, 'build failed')

    const r2 = await ctx.coordinator.executeCommand({
      commandId: 'cmd-rd2',
      type: 'redeploy',
      ticketId: 'web-d8',
      ticketNo: ticket.no,
      payload: {},
    })
    await ctx.coordinator.drain()
    assert.equal(r2.status, 'accepted')
    const afterRollback = ctx.store.get(ticket.id)
    assert.equal(afterRollback?.state, 'rolled_back')
    assert.equal(afterRollback?.deploy?.ok, false)
    assert.equal(afterRollback?.deploy?.rolledBack, true)

    const r3 = await ctx.coordinator.executeCommand({
      commandId: 'cmd-rd3',
      type: 'redeploy',
      ticketId: 'web-d8',
      ticketNo: ticket.no,
      payload: {},
    })
    await ctx.coordinator.drain()
    assert.equal(r3.status, 'accepted')
    const afterDone = ctx.store.get(ticket.id)
    assert.equal(afterDone?.state, 'done')
    assert.equal(afterDone?.deploy?.ok, true)
    assert.equal(afterDone?.deploy?.rolledBack, false)
  } finally {
    ctx.cleanup()
  }
})
