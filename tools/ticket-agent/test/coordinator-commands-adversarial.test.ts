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
  workspace?: GitWorkspace | null
  repoPath?: string
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-adv-cmd-'))
  const store = new TicketStore(dir)
  const feishu = new FakeFeishuTransport()
  const notices: Array<{ target: string; text: string }> = []
  const transport = new ChannelRouter({
    feishu,
    onNotice: (target, text) => notices.push({ target, text }),
  })
  const prompts: string[] = []
  let runs = 0
  let deploys = 0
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
    deployImpl: async (input) => {
      deploys += 1
      return options.deployImpl ? await options.deployImpl(input) : deployResult()
    },
    workspace: options.workspace ?? null,
    dispatchImpl: async () => ({ action: { kind: 'reply', text: 'nope' }, source: 'model' }),
    runHarnessImpl: async (input) => {
      runs += 1
      prompts.push(input.prompt)
      return harnessOk()
    },
  })
  return {
    dir,
    store,
    feishu,
    notices,
    prompts,
    getRuns: () => runs,
    getDeploys: () => deploys,
    coordinator,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

function makeFailOnceAfterWrite(store: TicketStore, method: keyof TicketStore) {
  const orig = store[method].bind(store) as (...args: unknown[]) => unknown
  let fired = false
  ;(store as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
    const res = orig(...args)
    if (!fired) {
      fired = true
      throw new Error(`simulated crash after ${String(method)}`)
    }
    return res
  }
}

test('submit crash after create, setConsumedTurns, or bindCard recovers on replay', async () => {
  for (const method of ['create', 'setConsumedTurns', 'bindCard'] as const) {
    const ctx = setup({ autoDeploy: false })
    try {
      makeFailOnceAfterWrite(ctx.store, method)
      const cmd = {
        commandId: `cmd-s-${method}`,
        type: 'submit' as const,
        ticketId: `web-s-${method}`,
        ticketNo: null,
        payload: { text: 'crash test' },
      }
      const first = await ctx.coordinator.executeCommand(cmd)
      assert.equal(first.status, 'rejected')
      assert.equal(first.code, 'INTERNAL_ERROR')

      const second = await ctx.coordinator.executeCommand(cmd)
      await ctx.coordinator.drain()
      assert.equal(second.status, 'accepted')
      assert.equal(ctx.store.getByNo(second.ticketNo ?? '')?.state, 'gated')
      assert.equal(ctx.getRuns(), 1)
    } finally {
      ctx.cleanup()
    }
  }
})

test('append crash after setConsumedTurns, appendTurn, or setState recovers on replay', async () => {
  for (const method of ['setConsumedTurns', 'appendTurn', 'setState'] as const) {
    const ctx = setup({ autoDeploy: false })
    try {
      const created = ctx.store.create({
        messageId: 'web:init',
        chatId: `web:web-a-${method}`,
        text: 'initial',
        at: FIXED.toISOString(),
        state: 'gated',
        webTicketId: `web-a-${method}`,
      })
      makeFailOnceAfterWrite(ctx.store, method)
      const cmd = {
        commandId: `cmd-a-${method}`,
        type: 'append' as const,
        ticketId: `web-a-${method}`,
        ticketNo: created.no,
        payload: { text: 'more work' },
      }
      const first = await ctx.coordinator.executeCommand(cmd)
      assert.equal(first.status, 'rejected')
      assert.equal(first.code, 'INTERNAL_ERROR')

      const second = await ctx.coordinator.executeCommand(cmd)
      await ctx.coordinator.drain()
      assert.equal(second.status, 'accepted')
      const ticket = ctx.store.get(created.id)
      assert.equal(ticket?.state, 'gated')
      assert.equal(ticket?.turns.length, 2)
      assert.equal(ctx.getRuns(), 1)
    } finally {
      ctx.cleanup()
    }
  }
})

test('revert_confirm crash after create, setConsumedTurns, or bindCard recovers on replay', async () => {
  for (const method of ['create', 'setConsumedTurns', 'bindCard'] as const) {
    const repo = mkdtempSync(join(tmpdir(), `dilee-rc-${method}-`))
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

      makeFailOnceAfterWrite(ctx.store, method)
      const cmd = {
        commandId: `cmd-rc-${method}`,
        type: 'revert_confirm' as const,
        ticketId: `web-rev-${method}`,
        ticketNo: null,
        payload: { target_ticket_no: target.no, preview_main_sha: mainSha },
      }
      const first = await ctx.coordinator.executeCommand(cmd)
      assert.equal(first.status, 'rejected')
      assert.equal(first.code, 'INTERNAL_ERROR')

      const second = await ctx.coordinator.executeCommand(cmd)
      await ctx.coordinator.drain()
      assert.equal(second.status, 'accepted')
      const rev = ctx.store.getByNo(second.ticketNo ?? '')
      assert.equal(rev?.revertOf, target.no)
      assert.equal(rev?.state, 'gated')
    } finally {
      ctx.cleanup()
      rmSync(repo, { recursive: true, force: true })
    }
  }
})

test('redeploy crash after setState recovers on replay', async () => {
  const ctx = setup({ autoDeploy: false })
  try {
    const ticket = ctx.store.create({
      messageId: 'web:init',
      chatId: 'web:web-rd',
      text: 'task',
      at: FIXED.toISOString(),
      state: 'rolled_back',
      webTicketId: 'web-rd',
    })
    ctx.store.setDeploy(ticket.id, {
      ok: false,
      rolledBack: true,
      release: PREV,
      failure: '502',
      warning: null,
      at: FIXED.toISOString(),
    }, FIXED.toISOString())
    makeFailOnceAfterWrite(ctx.store, 'setState')
    const cmd = {
      commandId: 'cmd-rd',
      type: 'redeploy' as const,
      ticketId: 'web-rd',
      ticketNo: ticket.no,
      payload: {},
    }
    const first = await ctx.coordinator.executeCommand(cmd)
    assert.equal(first.status, 'rejected')
    assert.equal(first.code, 'INTERNAL_ERROR')

    const second = await ctx.coordinator.executeCommand(cmd)
    await ctx.coordinator.drain()
    assert.equal(second.status, 'accepted')
    assert.equal(ctx.store.get(ticket.id)?.state, 'done')
    assert.equal(ctx.getDeploys(), 1)
  } finally {
    ctx.cleanup()
  }
})

test('recoverOnStartup handles web ticket with null or web-card: cardMessageId without calling feishu', async () => {
  for (const cardId of ['web-card:abc', null] as const) {
    const ctx = setup({ autoDeploy: false })
    try {
      const ticket = ctx.store.create({
        messageId: 'web:sub-d',
        chatId: 'web:web-d',
        text: 'task',
        at: FIXED.toISOString(),
        state: 'building',
        webTicketId: 'web-d',
      })
      if (cardId !== null) {
        ctx.store.bindCard(ticket.id, cardId, FIXED.toISOString())
      }
      ctx.coordinator.recoverOnStartup()
      await ctx.coordinator.drain()

      assert.equal(ctx.feishu.ofKind('update').length, 0)
      assert.equal(ctx.store.get(ticket.id)?.state, 'failed')
    } finally {
      ctx.cleanup()
    }
  }
})

test('deploy batch writes deploy field before changing state in onChange listener', async () => {
  const ctx = setup({
    autoDeploy: false,
    deployImpl: async () => deployResult({ ok: false, rolledBack: true, phase: 'rolled-back', failure: 'err' }),
  })
  const events: Array<{ state: string; hasDeploy: boolean }> = []
  ctx.store.onChange((t: StoredTicket) => {
    events.push({ state: t.state, hasDeploy: t.deploy != null })
  })
  try {
    const ticket = ctx.store.create({
      messageId: 'web:ord',
      chatId: 'web:web-ord',
      text: 'order test',
      at: FIXED.toISOString(),
      state: 'gated',
      webTicketId: 'web-ord',
    })
    events.length = 0
    await ctx.coordinator.executeCommand({
      commandId: 'cmd-ord',
      type: 'redeploy',
      ticketId: 'web-ord',
      ticketNo: ticket.no,
      payload: {},
    })
    await ctx.coordinator.drain()

    const rbIndex = events.findIndex((e) => e.state === 'rolled_back')
    assert.ok(rbIndex >= 0)
    assert.equal(events[rbIndex]?.hasDeploy, true)
  } finally {
    ctx.cleanup()
  }
})

test('submit with brief and attachments keeps them separate and formats prompt', async () => {
  const ctx = setup({ autoDeploy: false })
  try {
    const res = await ctx.coordinator.executeCommand({
      commandId: 'cmd-ba',
      type: 'submit',
      ticketId: 'web-ba',
      ticketNo: null,
      payload: {
        text: '原始需求',
        brief: '整理摘要',
        attachments: [{ id: 'a1', file_name: 'screenshot.png' }],
      },
    })
    await ctx.coordinator.drain()
    assert.equal(res.status, 'accepted')
    const ticket = ctx.store.getByNo(res.ticketNo ?? '')
    assert.equal(ticket?.turns[0]?.text, '原始需求')
    assert.equal(ticket?.turns[0]?.brief, '整理摘要')
    assert.ok(ctx.prompts[0]?.includes('助手整理，仅供参考，与原话冲突时以原话为准'))
    assert.ok(ctx.prompts[0]?.includes('screenshot.png'))
    assert.ok(ctx.prompts[0]?.includes('附件内容未提供'))
  } finally {
    ctx.cleanup()
  }
})
