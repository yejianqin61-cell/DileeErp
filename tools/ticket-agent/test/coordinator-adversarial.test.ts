/**
 * 独立对抗性测试套件：飞书工单机器人核心编排器重构审查 (e2b87702..804a4f47)
 *
 * 覆盖五大攻击面：
 *   1. 公开导出符号与类型契约完整性
 *   2. 看门狗 runId 闭环与重跑唯一性
 *   3. 看门狗交互状态机（错票号拦截、继续后二次发问、截断后禁重问、RunSampler.reset 假 0% 立即误报漏洞）
 *   4. appendTicket / startRun 并发与多轮追加竞态（丢中间轮次、重复跑末轮导致已合入主干工单翻红 failed、
 *      queued/needs_info 追加丢失首轮需求、追加未推进 queued 状态、重复 messageId 覆盖状态）
 *   5. drain() 排空完整性（含慢速/抛错 cardChain、autoDeploy 级联、脱离队列的 void notify 漏排空）
 *      与 executeDeployBatch 批量部署边界（异常恢复、新单隔离、部署期状态覆盖、双单 autoDeploy 误报空部署）
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
const REPO_TICKET_AGENT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

import {
  Coordinator,
  decideRoute,
  resultCard,
  summarize,
  type CoordinatorOptions,
  type CpuSampler,
  type HandleOutcome,
  type RouteDecision,
  type WatchdogConfig,
} from '../src/coordinator.ts'
import {
  defaultDeployTimeouts,
  type DeployConfig,
  type DeployResult,
} from '../src/deploy.ts'
import type { DispatchAction } from '../src/dispatcher.ts'
import type { IncomingMessage } from '../src/feishu-event.ts'
import { FakeFeishuTransport } from '../src/feishu-fake.ts'
import type {
  FeishuCard,
  FeishuTransport,
  FeishuMessageRef,
} from '../src/feishu-transport.ts'
import { GitWorkspace } from '../src/git-workspace.ts'
import type {
  HarnessResult,
  HarnessRunOptions,
} from '../src/harness-runner.ts'
import { RunSampler } from '../src/run-sampler.ts'
import { TicketStore } from '../src/ticket-store.ts'
import {
  describeVerdict,
  judge,
  resolveWatchdogOptions,
  type ProgressSample,
} from '../src/watchdog.ts'

const BASE_TIME = new Date('2026-12-13T06:00:00.000Z')

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'adv-qa',
  GIT_AUTHOR_EMAIL: 'adv-qa@example.com',
  GIT_COMMITTER_NAME: 'adv-qa',
  GIT_COMMITTER_EMAIL: 'adv-qa@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()
}

function makeMsg(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    messageId: `om_${Math.random().toString(36).slice(2, 10)}`,
    chatId: 'oc_adv',
    chatType: 'group',
    senderOpenId: 'ou_tester',
    senderType: 'user',
    text: '采购单列表新增供应商列',
    mentionsBot: true,
    eventId: 'ev_adv',
    createTime: '1763265600000',
    threadId: null,
    parentId: null,
    rootId: null,
    ...overrides,
  }
}

function okResult(overrides: Partial<HarnessResult> = {}): HarnessResult {
  return {
    outcome: 'completed',
    sessionId: 'sess-adv-1',
    finalText: '已完成修改并通过验证',
    events: [],
    counts: { toolCalls: 4, subagentCalls: 1, textEvents: 2 },
    exitCode: 0,
    durationMs: 30_000,
    ...overrides,
  }
}

function fakeDeployConfig(): DeployConfig {
  return {
    repoPath: REPO_TICKET_AGENT,
    rootDir: '/opt/dilee',
    recordsDir: '/opt/dilee/agent/deploys',
    gitRemote: 'origin',
    gitBranch: 'main',
    requirePush: true,
    gateWaitSec: 0,
    lockWaitSec: 0,
    timeouts: defaultDeployTimeouts(),
  }
}

function okDeployResult(overrides: Partial<DeployResult> = {}): DeployResult {
  return {
    ok: true,
    pushed: true,
    rolledBack: false,
    release: '1111222233334444555566667777888899990000',
    previousVersion: 'aaaabbbbccccddddeeeeffff0000111122223333',
    phase: 'done',
    failure: null,
    warning: null,
    startedAt: BASE_TIME.toISOString(),
    finishedAt: BASE_TIME.toISOString(),
    durationMs: 60_000,
    ...overrides,
  }
}

// ───────────────────────────── 1. 公开导出契约校验 ─────────────────────────────

test('[Probe 1] coordinator.ts 公开导出符号与类型签名完整保留', () => {
  assert.equal(typeof Coordinator, 'function')
  assert.equal(typeof decideRoute, 'function')
  assert.equal(typeof resultCard, 'function')
  assert.equal(typeof summarize, 'function')

  // 类型级契约验证（tsc / tsx 编译期 + 运行期形状验证）
  const _typeCheck = (
    opts: CoordinatorOptions,
    wd: WatchdogConfig,
    sampler: CpuSampler,
    route: RouteDecision,
    outcome: HandleOutcome,
  ) => ({ opts, wd, sampler, route, outcome })
  assert.equal(typeof _typeCheck, 'function')
})

// ───────────────────────────── 2. 看门狗 runId 闭环与唯一性 ─────────────────────────────

test('[Probe 2] 看门狗 runId 闭环：runHarnessImpl.runId 与 createSampler.runId 严格一致且每次重跑唯一', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adv-runid-'))
  try {
    const store = new TicketStore(dir)
    const transport = new FakeFeishuTransport()
    const harnessRunIds: Array<string | undefined> = []
    const samplerInputs: Array<{ runId: string; mainPid: number }> = []
    let runCount = 0

    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/fake/dsh.js',
      nodePath: '/fake/node',
      repoPath: '/fake/repo',
      // 固定同一毫秒时间戳，验证即便在同一毫秒重跑，UUID 后缀仍能保证 runId 唯一
      now: () => BASE_TIME,
      log: () => {},
      cardUpdateMs: -1,
      watchdog: {
        createSampler: (input) => {
          samplerInputs.push(input)
          return {
            sample: () => ({ totalPercent: 12, busiestChildPercent: 5, processCount: 2 }),
            reset: () => {},
          }
        },
      },
      dispatchImpl: async (input) => {
        if (input.text.startsWith('重跑')) return { action: { kind: 'start_run', ticketNo: 'T-0001' }, source: 'model' }
        return { action: { kind: 'create_ticket' }, source: 'model' }
      },
      runHarnessImpl: async (opts) => {
        runCount += 1
        harnessRunIds.push(opts.runId)
        // 触发两次 readCpu：验证同一个 run 内只实例化一次 sampler，且 mainPid 透传正确
        opts.watchdog?.readCpu(4000 + runCount)
        opts.watchdog?.readCpu(4000 + runCount)
        if (runCount === 1) {
          return okResult({ outcome: 'failed', exitCode: 1, error: '首轮失败以便测试 start_run' })
        }
        return okResult({ outcome: 'completed' })
      },
    })

    // 第 1 次运行：新建
    await coordinator.handle(makeMsg({ messageId: 'om_create', text: '新建工单' }))
    await coordinator.drain()

    // 第 2 次运行：failed -> start_run 重跑
    await coordinator.handle(makeMsg({ messageId: 'om_rerun', text: '重跑 T-0001' }))
    await coordinator.drain()

    // 第 3 次运行：回复卡片追加
    const cardId = transport.ofKind('card')[0]!.messageId!
    await coordinator.handle(makeMsg({ messageId: 'om_append', text: '追加一点细节', parentId: cardId }))
    await coordinator.drain()

    assert.equal(harnessRunIds.length, 3)
    assert.equal(samplerInputs.length, 3)
    for (let i = 0; i < 3; i += 1) {
      assert.ok(typeof harnessRunIds[i] === 'string' && harnessRunIds[i]!.startsWith('ticket-T-0001-'))
      assert.equal(
        harnessRunIds[i],
        samplerInputs[i]!.runId,
        `第 ${i + 1} 次运行的 runHarness.runId 必须与 createSampler.runId 严格相等`,
      )
      assert.equal(samplerInputs[i]!.mainPid, 4001 + i)
    }
    assert.equal(new Set(harnessRunIds).size, 3, '三次运行的 runId 必须两两唯一')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ───────────────────────────── 3. 看门狗交互状态机与重计时漏洞攻击 ─────────────────────────────

test('[Probe 3A] 看门狗状态机：错票号拦截 → 继续重置 → 二次死锁再问 → 截断期间绝不再重问', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adv-wd-fsm-'))
  try {
    const store = new TicketStore(dir)
    const transport = new FakeFeishuTransport()
    let resetCalls = 0
    let capturedOpts: HarnessRunOptions | null = null
    let startedResolve!: () => void
    const started = new Promise<void>((r) => {
      startedResolve = r
    })
    let finishResolve!: () => void
    const finishGate = new Promise<void>((r) => {
      finishResolve = r
    })

    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/fake/dsh.js',
      nodePath: '/fake/node',
      repoPath: '/fake/repo',
      now: () => BASE_TIME,
      log: () => {},
      cardUpdateMs: -1,
      watchdog: {
        createSampler: () => ({
          sample: () => ({ totalPercent: 0.2, busiestChildPercent: 0, processCount: 1 }),
          reset: () => {
            resetCalls += 1
          },
        }),
      },
      dispatchImpl: async (input) => {
        if (input.text === '继续错票') return { action: { kind: 'continue_run', ticketNo: 'T-9999' }, source: 'model' }
        if (input.text === '截断错票') return { action: { kind: 'kill_run', ticketNo: 'T-9999' }, source: 'model' }
        if (input.text === '继续') return { action: { kind: 'continue_run', ticketNo: 'T-0001' }, source: 'model' }
        if (input.text === '截断') return { action: { kind: 'kill_run', ticketNo: 'T-0001' }, source: 'model' }
        return { action: { kind: 'create_ticket' }, source: 'model' }
      },
      runHarnessImpl: async (opts) => {
        capturedOpts = opts
        opts.watchdog?.readCpu(5555)
        startedResolve()
        await finishGate
        return okResult({ outcome: 'truncated', error: '用户选择截断' })
      },
    })

    await coordinator.handle(makeMsg({ messageId: 'om_t1', text: '复杂任务' }))
    await started

    const fireSuspect = (ageMin: number) => {
      capturedOpts!.watchdog!.onSuspect!({
        sample: {
          at: BASE_TIME.getTime() + ageMin * 60_000,
          lastEventAgeMs: ageMin * 60_000,
          cpuPercent: 0.2,
          maxChildCpuPercent: 0,
          toolCalls: 10,
        },
        description: `已 ${ageMin} 分钟无事件进展`,
        elapsedMs: ageMin * 60_000,
        runStartedAtMs: BASE_TIME.getTime(),
      })
    }

    // 1) 第一次疑似死锁（连续触发两次只问一次）
    fireSuspect(12)
    fireSuspect(13)
    const suspectMsgs1 = transport.sent.filter((m) => m.payload.includes('疑似卡住'))
    assert.equal(suspectMsgs1.length, 1, '未回复前连续 suspect 只问一次')

    // 2) 对非当前在跑票号 T-9999 发 continue_run 与 kill_run：必须拦截，不 reset、不 abort
    const badCont = await coordinator.handle(makeMsg({ messageId: 'om_bad_c', text: '继续错票' }))
    assert.equal(badCont.note, 'continue:mismatch')
    assert.equal(resetCalls, 0, '错票号 continue 不得重置当前 run 的采样器')

    const badKill = await coordinator.handle(makeMsg({ messageId: 'om_bad_k', text: '截断错票' }))
    assert.equal(badKill.note, 'kill:mismatch')
    assert.equal(capturedOpts!.abortSignal?.aborted, false, '错票号 kill 不得 abort 当前 run')

    // 3) 用户对 T-0001 回「继续」：重置采样器并清除 askedAtMs，之后若再次死锁允许二次发问
    const goodCont = await coordinator.handle(makeMsg({ messageId: 'om_good_c', text: '继续' }))
    assert.equal(goodCont.note, 'continue')
    assert.equal(resetCalls, 1, '正确票号 continue 必须调用 sampler.reset()')
    assert.equal(store.all()[0]!.watch?.decided, 'continue')

    fireSuspect(30)
    const suspectMsgs2 = transport.sent.filter((m) => m.payload.includes('疑似卡住'))
    assert.equal(suspectMsgs2.length, 2, '用户回继续后若再次长时间死锁，应能二次发问')

    // 4) 用户回「截断」：abort 触发，且在 grace 收口期即使 onSuspect 再次触发也绝不再重问
    // 先把 askedAtMs 清空的潜在路径也测到：即便在未问过或刚继续后立刻截断，decision==='kill' 也必须封死
    await coordinator.handle(makeMsg({ messageId: 'om_good_c2', text: '继续' }))
    const goodKill = await coordinator.handle(makeMsg({ messageId: 'om_good_k', text: '截断' }))
    assert.equal(goodKill.note, 'kill')
    assert.equal(capturedOpts!.abortSignal?.aborted, true)

    fireSuspect(31)
    fireSuspect(32)
    const suspectMsgs3 = transport.sent.filter((m) => m.payload.includes('疑似卡住'))
    assert.equal(suspectMsgs3.length, 2, 'decision === kill 期间即使 onSuspect 再次触发也绝不再重问')

    finishResolve()
    await coordinator.drain()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[Probe 3B - DEFECT] 用户回「继续」后仅 60 秒，即使子进程恢复 100% CPU 满载也会因 RunSampler.reset 首帧 0% + 未重计时而立即误报二次死锁', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'adv-wd-false-suspect-'))
  const procDir = mkdtempSync(join(tmpdir(), 'adv-fake-proc-'))
  try {
    const store = new TicketStore(dir)
    const transport = new FakeFeishuTransport()
    const clock = { ms: BASE_TIME.getTime() }
    const childPid = 7777
    let cpuTicks = 100

    const writeFakeProc = (runId: string, ticks: number) => {
      const p = join(procDir, String(childPid))
      mkdirSync(p, { recursive: true })
      writeFileSync(join(p, 'environ'), `PATH=/usr/bin\0DILEE_RUN_ID=${runId}\0`, 'utf8')
      // pid (comm) state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime
      writeFileSync(
        join(p, 'stat'),
        `${childPid} (node) S 1 ${childPid} ${childPid} 0 -1 0 0 0 0 0 ${ticks} 0 0 0 20 0 1 0 100\n`,
        'utf8',
      )
    }

    let stepReady!: () => void
    const readyPromise = new Promise<void>((r) => {
      stepReady = r
    })
    let afterContinue!: () => void
    const continueGate = new Promise<void>((r) => {
      afterContinue = r
    })

    const wdOpts = resolveWatchdogOptions({
      sampleIntervalMs: 60_000,
      idleThresholdMs: 10 * 60_000,
      suspectStreak: 2,
    })

    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/fake/dsh.js',
      nodePath: '/fake/node',
      repoPath: '/fake/repo',
      now: () => new Date(clock.ms),
      log: () => {},
      cardUpdateMs: -1,
      watchdog: {
        options: wdOpts,
        // 使用真实 RunSampler（仅把 procRoot 与 now 指向受控测试环境）
        createSampler: ({ runId, mainPid }) =>
          new RunSampler({ runId, mainPid, procRoot: procDir, now: () => clock.ms }),
      },
      dispatchImpl: async (input) => {
        if (input.text === '继续') return { action: { kind: 'continue_run', ticketNo: 'T-0001' }, source: 'model' }
        return { action: { kind: 'create_ticket' }, source: 'model' }
      },
      // 完整复刻 harness-runner.ts:440-478 的真实 tick 采样循环
      runHarnessImpl: async (opts) => {
        const startedAt = clock.ms
        const lastEventAtMs = startedAt
        const samples: ProgressSample[] = []
        writeFakeProc(opts.runId!, cpuTicks)

        const runTick = () => {
          writeFakeProc(opts.runId!, cpuTicks)
          const cpu = opts.watchdog!.readCpu(childPid)
          if (cpu === null) return
          const sample: ProgressSample = {
            at: clock.ms,
            lastEventAgeMs: clock.ms - lastEventAtMs,
            cpuPercent: cpu.cpuPercent,
            maxChildCpuPercent: cpu.maxChildCpuPercent,
            toolCalls: 5,
          }
          samples.push(sample)
          const verdict = judge(samples, clock.ms, startedAt, wdOpts)
          const description = describeVerdict(verdict, samples, clock.ms, startedAt, wdOpts)
          if (verdict === 'suspect') {
            opts.watchdog!.onSuspect!({
              sample,
              description,
              elapsedMs: clock.ms - startedAt,
              runStartedAtMs: startedAt,
            })
          }
        }

        // t = 1m：首帧建基线
        clock.ms += 60_000
        runTick()
        // t = 11m、12m：无事件且 CPU 0% → 触发首次疑似死锁发问
        clock.ms = startedAt + 11 * 60_000
        runTick()
        clock.ms = startedAt + 12 * 60_000
        runTick()

        stepReady()
        await continueGate

        // 用户在 t = 12m10s 回复了「继续」，机器人承诺「已重新计时观察」。
        // 紧接着子进程火力全开，在接下来 50 秒内消耗满 100% CPU（50 秒 * 100 ticks/s = 5000 ticks）！
        clock.ms = startedAt + 13 * 60_000
        cpuTicks += 5000
        runTick()

        return okResult()
      },
    })

    await coordinator.handle(makeMsg({ messageId: 'om_1', text: '全量重构任务' }))
    await readyPromise

    assert.equal(
      transport.sent.filter((m) => m.payload.includes('疑似卡住')).length,
      1,
      't=12m 时应首次询问是否截断',
    )

    clock.ms += 10_000
    await coordinator.handle(makeMsg({ messageId: 'om_cont', text: '继续' }))
    afterContinue()
    await coordinator.drain()

    const suspectQuestions = transport.sent.filter((m) => m.payload.includes('疑似卡住'))
    // 期望：用户刚回「继续」不到 1 分钟，且子进程正在跑 100% CPU，绝不应再次报「疑似卡住」！
    assert.equal(
      suspectQuestions.length,
      1,
      `用户回「继续」仅 50 秒且 CPU 100% 满载，绝不应再次误报死锁！实际发问 ${suspectQuestions.length} 次：${suspectQuestions.map((m) => m.payload).join(' || ')}`,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(procDir, { recursive: true, force: true })
  }
})

// ───────────────────────────── 4. 追加 (appendTicket) 与重跑并发竞态攻击 ─────────────────────────────

test('[Probe 4A - DEFECT] 工单 building 期间连续两次回复卡片追加需求（第 2、3 轮）：第 2 轮需求不得丢失，且不得重复执行第 3 轮把已合入主干的工单翻红成 failed', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'adv-append-race-repo-'))
  const storeDir = mkdtempSync(join(tmpdir(), 'adv-append-race-store-'))
  try {
    git(repo, 'init', '-b', 'main')
    git(repo, 'config', 'core.autocrlf', 'false')
    git(repo, 'config', 'user.name', 'adv-qa')
    git(repo, 'config', 'user.email', 'adv-qa@example.com')
    writeFileSync(join(repo, 'README.md'), 'init\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-m', 'init')

    const store = new TicketStore(storeDir)
    const transport = new FakeFeishuTransport()
    const workspace = new GitWorkspace({ repoPath: repo, mainBranch: 'main', now: () => BASE_TIME })
    const prompts: string[] = []
    const implementedFeatures = new Set<string>()

    let turn1Started!: () => void
    const turn1Ready = new Promise<void>((r) => {
      turn1Started = r
    })
    let releaseTurn1!: () => void
    const turn1Gate = new Promise<void>((r) => {
      releaseTurn1 = r
    })

    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/fake/dsh.js',
      nodePath: '/fake/node',
      repoPath: repo,
      now: () => BASE_TIME,
      log: () => {},
      cardUpdateMs: -1,
      workspace,
      autoDeploy: true,
      deployConfig: fakeDeployConfig(),
      deployImpl: async () => okDeployResult(),
      dispatchImpl: async () => ({ action: { kind: 'create_ticket' }, source: 'model' }),
      runHarnessImpl: async (opts) => {
        prompts.push(opts.prompt)
        if (prompts.length === 1) {
          turn1Started()
          await turn1Gate
        }
        // 模拟真实 Agent：按 prompt 中的 <user_text> 需求写对应文件；若该需求已在主干实现，则无需产生新提交
        const match = /<user_text>\n([\s\S]*?)\n<\/user_text>/.exec(opts.prompt)
        const req = match?.[1]?.trim() ?? 'unknown'
        if (!implementedFeatures.has(req)) {
          implementedFeatures.add(req)
          writeFileSync(join(repo, `feat-${implementedFeatures.size}.txt`), `${req}\n`)
          git(repo, 'add', '.')
          git(repo, 'commit', '-m', `feat: ${req}`)
        }
        return okResult({ finalText: `已处理：${req}` })
      },
    })

    // 1) 创建工单（第 1 轮），进入 building
    await coordinator.handle(makeMsg({ messageId: 'om_turn1', text: '需求1：加供应商列' }))
    await turn1Ready

    // 2) 在第 1 轮尚在 building 时，用户连续回复主卡片追加第 2 轮、第 3 轮需求
    const cardId = transport.ofKind('card')[0]!.messageId!
    await coordinator.handle(makeMsg({ messageId: 'om_turn2', text: '需求2：表头居中', parentId: cardId }))
    await coordinator.handle(makeMsg({ messageId: 'om_turn3', text: '需求3：导出带供应商', parentId: cardId }))

    // 3) 放行第 1 轮并排空全部队列
    releaseTurn1()
    await coordinator.drain()

    const ticket = store.all()[0]!
    const allPromptsText = prompts.join('\n---\n')

    // 同时收集两项致命违规证据（一次性打印完整因果链）
    const violations: string[] = []
    if (!allPromptsText.includes('需求2：表头居中')) {
      violations.push(
        `[丢轮] 第 2 轮追加需求「需求2：表头居中」在 ${prompts.length} 次 run 中被完全丢弃`,
      )
    }
    const turn3Count = prompts.filter((p) => p.includes('需求3：导出带供应商')).length
    if (turn3Count !== 1) {
      violations.push(`[重跑同一轮] 第 3 轮「需求3：导出带供应商」被重复执行了 ${turn3Count} 次`)
    }
    const mainFiles = git(repo, 'ls-tree', '--name-only', 'main').split('\n')
    if (ticket.state === 'failed') {
      violations.push(
        `[状态腐化+漏部署] 主干 main 已合入 ${JSON.stringify(mainFiles)}，但因第 3 次重复 run 零提交导致 T-0001 状态被覆盖为 failed 且未上线`,
      )
    }
    assert.deepEqual(violations, [], violations.join('；'))
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(storeDir, { recursive: true, force: true })
  }
})

test('[Probe 4B - DEFECT] queued 排队中（或 needs_info 未跑过会话）的工单被追加需求时，首轮未执行的需求不得丢失', async () => {
  const storeDir = mkdtempSync(join(tmpdir(), 'adv-queued-append-'))
  try {
    const store = new TicketStore(storeDir)
    const transport = new FakeFeishuTransport()
    const calls: Array<{ prompt: string; sessionId: string | undefined }> = []

    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/fake/dsh.js',
      nodePath: '/fake/node',
      repoPath: '/fake/repo',
      now: () => BASE_TIME,
      log: () => {},
      cardUpdateMs: -1,
      dispatchImpl: async (input): Promise<{ action: DispatchAction; source: 'model' }> => {
        if (input.text.includes('金额不对')) {
          return {
            action: { kind: 'ask_more_info', question: '请问按含税还是未税？', ticketNo: null },
            source: 'model',
          }
        }
        return {
          action: { kind: 'append_ticket', ticketNo: 'T-0001' },
          source: 'model',
        }
      },
      runHarnessImpl: async (opts) => {
        calls.push({ prompt: opts.prompt, sessionId: opts.sessionId })
        return okResult()
      },
    })

    // 第 1 条：含糊需求 → 建 needs_info 单 T-0001（尚未启动过任何 DSH 会话，sessionId === null）
    const r1 = await coordinator.handle(makeMsg({ messageId: 'om_ni_1', text: '采购单导出表格的金额不对' }))
    assert.equal(r1.outcome, 'needs-info')

    // 第 2 条：用户补充一句话「用含税金额」→ 模型路由到 append_ticket(T-0001)
    await coordinator.handle(makeMsg({ messageId: 'om_ni_2', text: '用含税金额' }))
    await coordinator.drain()

    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.sessionId, undefined, '此前从未跑过 DSH，没有可续接的 sessionId')
    // 既然没有前序 DSH 会话，首轮原话「采购单导出表格的金额不对」必须包含在 prompt 中，否则新会话只收到「用含税金额」四个字！
    assert.ok(
      calls[0]!.prompt.includes('采购单导出表格的金额不对'),
      'needs_info 工单尚无前序 DSH 会话，追加补充后首次运行必须携带首轮需求原话，否则新会话只看到「用含税金额」！',
    )
  } finally {
    rmSync(storeDir, { recursive: true, force: true })
  }
})

test('[Probe 4C - DEFECT] appendTicket 回复「排队中」但未更新工单状态为 queued：排队期间会被前序 deploy 误当成已完成上线，且进度查询仍显示旧状态', async () => {
  const storeDir = mkdtempSync(join(tmpdir(), 'adv-append-state-'))
  try {
    const store = new TicketStore(storeDir)
    const transport = new FakeFeishuTransport()

    // T-0001 处于 gated（第 1 轮刚跑完待部署）
    const t1 = store.create({
      messageId: 'om_t1',
      chatId: 'oc_adv',
      text: '第1轮需求',
      at: BASE_TIME.toISOString(),
      state: 'gated',
    })
    store.bindCard(t1.id, 'om_card_t1', BASE_TIME.toISOString())

    let releaseT2!: () => void
    const t2Gate = new Promise<void>((r) => {
      releaseT2 = r
    })
    let runIdx = 0

    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/fake/dsh.js',
      nodePath: '/fake/node',
      repoPath: '/fake/repo',
      now: () => BASE_TIME,
      log: () => {},
      cardUpdateMs: -1,
      deployConfig: fakeDeployConfig(),
      deployImpl: async () => okDeployResult(),
      dispatchImpl: async (input) => {
        if (input.text === '部署') return { action: { kind: 'deploy' }, source: 'model' }
        if (input.text === '查T1进度') return { action: { kind: 'status', ticketNo: 'T-0001' }, source: 'model' }
        return { action: { kind: 'create_ticket' }, source: 'model' }
      },
      runHarnessImpl: async () => {
        runIdx += 1
        if (runIdx === 1) await t2Gate
        return okResult()
      },
    })

    // 让 T-0002 先占住单车道（building）
    await coordinator.handle(makeMsg({ messageId: 'om_t2', text: '另一张正在跑的单' }))
    await Promise.resolve()

    // 用户先发了「部署」（排在 T-0002 后面），紧接着回复 T-0001 卡片追加需求（「T-0001 还没改完，再补一个校验！」）
    await coordinator.handle(makeMsg({ messageId: 'om_dep', text: '部署' }))
    const appended = await coordinator.handle(
      makeMsg({ messageId: 'om_t1_app', text: '再补一个金额非负校验', parentId: 'om_card_t1' }),
    )

    // 机器人刚回复了「已收到 T-0001 的追加需求，排队中。」，此时 T-0001 在 store 中应当是 queued，不能还停在 gated/done！
    assert.equal(
      appended.state,
      'queued',
      `T-0001 已进入排队等待跑第 2 轮，状态应推进为 queued，实际仍是 ${String(appended.state)}（导致后续排队的 deploy 把尚未跑完第 2 轮的 T-0001 提前标为已上线！）`,
    )

    releaseT2()
    await coordinator.drain()
  } finally {
    rmSync(storeDir, { recursive: true, force: true })
  }
})

test('[Probe 4D - DEFECT] 飞书重推相同 messageId 时，createTicket 重复发卡并把已 done/building 的工单状态回退覆盖为 queued 重跑', async () => {
  const storeDir = mkdtempSync(join(tmpdir(), 'adv-dup-msg-'))
  try {
    const store = new TicketStore(storeDir)
    const transport = new FakeFeishuTransport()
    let runs = 0

    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/fake/dsh.js',
      nodePath: '/fake/node',
      repoPath: '/fake/repo',
      now: () => BASE_TIME,
      log: () => {},
      cardUpdateMs: -1,
      autoDeploy: true,
      deployConfig: fakeDeployConfig(),
      deployImpl: async () => okDeployResult(),
      dispatchImpl: async () => ({ action: { kind: 'create_ticket' }, source: 'model' }),
      runHarnessImpl: async () => {
        runs += 1
        return okResult()
      },
    })

    const dupMsg = makeMsg({ messageId: 'om_exact_same_id', text: '销售单加备注列' })
    await coordinator.handle(dupMsg)
    await coordinator.drain()
    assert.equal(store.all()[0]!.state, 'done')
    assert.equal(runs, 1)

    // 模拟飞书长连接因 >3s 超时重推同一条 messageId
    const secondOutcome = await coordinator.handle(dupMsg)
    await coordinator.drain()

    assert.equal(
      runs,
      1,
      `同一 messageId 重推不应触发第 2 次 DSH 运行（实际跑了 ${runs} 次，outcome=${secondOutcome.outcome}）`,
    )
    assert.equal(
      transport.ofKind('card').length,
      1,
      `同一 messageId 重推不应重复发送第 2 张受理主卡片`,
    )
  } finally {
    rmSync(storeDir, { recursive: true, force: true })
  }
})

// ───────────────────────────── 5. drain() 排空完整性与 executeDeployBatch 边界攻击 ─────────────────────────────

test('[Probe 5A] drain() 在 autoDeploy=true、cardChain 抛错与慢速更新、answerQueue 交织下的基础排空', async () => {
  const storeDir = mkdtempSync(join(tmpdir(), 'adv-drain-ok-'))
  try {
    const store = new TicketStore(storeDir)
    const events: string[] = []
    let cardSeq = 0

    const slowThrowingTransport: FeishuTransport = {
      async sendText(_chatId, text): Promise<FeishuMessageRef> {
        await new Promise((r) => setTimeout(r, 10))
        events.push(`sendText:${text.slice(0, 12)}`)
        return { messageId: `om_st_${++cardSeq}` }
      },
      async replyText(_msgId, text): Promise<FeishuMessageRef> {
        await new Promise((r) => setTimeout(r, 15))
        events.push(`replyText:${text.slice(0, 12)}`)
        return { messageId: `om_rt_${++cardSeq}` }
      },
      async sendCard(_chatId, card): Promise<FeishuMessageRef> {
        events.push(`sendCard:${card.title}`)
        return { messageId: `om_sc_${++cardSeq}` }
      },
      async updateCard(_msgId, card): Promise<void> {
        await new Promise((r) => setTimeout(r, 20))
        if (card.title.startsWith('施工中')) {
          events.push(`updateCardThrow:${card.title}`)
          throw new Error('feishu 429 rate limit')
        }
        events.push(`updateCard:${card.title}`)
      },
    }

    const coordinator = new Coordinator({
      store,
      transport: slowThrowingTransport,
      dshBin: '/fake/dsh.js',
      nodePath: '/fake/node',
      repoPath: '/fake/repo',
      now: () => BASE_TIME,
      log: () => {},
      cardUpdateMs: 0,
      autoDeploy: true,
      deployConfig: fakeDeployConfig(),
      deployImpl: async ({ hooks }) => {
        hooks?.onPhase?.('push', '推送远端')
        await new Promise((r) => setTimeout(r, 10))
        return okDeployResult()
      },
      dispatchImpl: async (input) => {
        if (input.text === '查进度') return { action: { kind: 'status', ticketNo: null }, source: 'model' }
        return { action: { kind: 'create_ticket' }, source: 'model' }
      },
      runHarnessImpl: async (opts) => {
        opts.onEvent?.({ type: 'tool_call', name: 'edit', input: { path: 'a.ts' } })
        return okResult()
      },
    })

    await coordinator.handle(makeMsg({ messageId: 'om_d1', text: '改一个按钮文案' }))
    await coordinator.handle(makeMsg({ messageId: 'om_d2', text: '查进度' }))
    await coordinator.drain()

    // drain 返回时：autoDeploy 必须已跑完、卡片虽曾抛错但后续已上线绿卡必须已刷完、answerQueue 回复也已完成
    assert.equal(store.all()[0]!.state, 'done')
    assert.ok(events.includes('updateCard:已上线｜T-0001'), 'cardChain 抛错后不能断裂，且 drain 返回前绿卡必须落完')
    assert.ok(events.some((e) => e.startsWith('replyText:T-0001 已上线')), 'autoDeploy 完成通知必须在 drain 前发完')
  } finally {
    rmSync(storeDir, { recursive: true, force: true })
  }
})

test('[Probe 5B - DEFECT] drain() 漏排空脱离队列的 void notify()（收尾播报 / 看门狗疑似死锁与上限预告在真实异步网络下被提前截断）', async () => {
  const storeDir = mkdtempSync(join(tmpdir(), 'adv-drain-floating-notify-'))
  try {
    const store = new TicketStore(storeDir)
    const deliveredReplies: string[] = []
    let seq = 0

    const realisticAsyncTransport: FeishuTransport = {
      async sendText(): Promise<FeishuMessageRef> {
        return { messageId: `om_${++seq}` }
      },
      async replyText(_msgId, text): Promise<FeishuMessageRef> {
        // 模拟真实飞书 REST 请求 30ms 网络 RTT
        await new Promise((r) => setTimeout(r, 30))
        deliveredReplies.push(text)
        return { messageId: `om_${++seq}` }
      },
      async sendCard(): Promise<FeishuMessageRef> {
        return { messageId: `om_card_${++seq}` }
      },
      async updateCard(): Promise<void> {},
    }

    const coordinator = new Coordinator({
      store,
      transport: realisticAsyncTransport,
      dshBin: '/fake/dsh.js',
      nodePath: '/fake/node',
      repoPath: '/fake/repo',
      now: () => BASE_TIME,
      log: () => {},
      cardUpdateMs: -1,
      watchdog: {
        createSampler: () => ({
          sample: () => ({ totalPercent: 0.1, busiestChildPercent: 0, processCount: 1 }),
          reset: () => {},
        }),
      },
      dispatchImpl: async () => ({ action: { kind: 'create_ticket' }, source: 'model' }),
      runHarnessImpl: async (opts) => {
        // 触发收尾播报（coordinator.ts:514 `void this.notify(...)`，由 final 事件切入 finishing 阶段）与看门狗告警（coordinator-watchdog.ts:79/104 `void deps.notify(...)`）
        opts.onEvent?.({ type: 'final', text: '收尾完成' })
        opts.watchdog?.onCeilingWarning?.({
          sample: { at: 1, lastEventAgeMs: 1000, cpuPercent: 10, maxChildCpuPercent: 0, toolCalls: 1 },
          description: '快到上限',
          elapsedMs: 330 * 60_000,
          runStartedAtMs: 0,
        })
        return okResult()
      },
    })

    await coordinator.handle(makeMsg({ messageId: 'om_float_1', text: '测试排空' }))
    await coordinator.drain()

    // drain() 返回后（main.ts 在 SIGTERM 时紧接着就会 process.exit(0)），所有已触发的飞书通知必须均已送达！
    assert.ok(
      deliveredReplies.some((t) => t.includes('在收尾')),
      `drain() 返回时「在收尾」通知尚未送达！已送达：${JSON.stringify(deliveredReplies)}`,
    )
    assert.ok(
      deliveredReplies.some((t) => t.includes('快到绝对上限')),
      `drain() 返回时「快到绝对上限」通知尚未送达！已送达：${JSON.stringify(deliveredReplies)}`,
    )
  } finally {
    rmSync(storeDir, { recursive: true, force: true })
  }
})

test('[Probe 5C] executeDeployBatch 异常恢复与新单隔离：多张 gated 单部署抛错时全部回退 gated，且绝不触碰部署期间新建的 queued 工单', async () => {
  const storeDir = mkdtempSync(join(tmpdir(), 'adv-deploy-batch-recover-'))
  try {
    const store = new TicketStore(storeDir)
    const transport = new FakeFeishuTransport()

    const t1 = store.create({
      messageId: 'om_g1',
      chatId: 'oc_adv',
      text: '单1',
      at: BASE_TIME.toISOString(),
      state: 'gated',
    })
    store.bindCard(t1.id, 'om_c1', BASE_TIME.toISOString())
    const t2 = store.create({
      messageId: 'om_g2',
      chatId: 'oc_adv',
      text: '单2',
      at: BASE_TIME.toISOString(),
      state: 'gated',
    })
    store.bindCard(t2.id, 'om_c2', BASE_TIME.toISOString())

    let deployStarted!: () => void
    const deployReady = new Promise<void>((r) => {
      deployStarted = r
    })
    let releaseDeploy!: () => void
    const deployGate = new Promise<void>((r) => {
      releaseDeploy = r
    })
    let t3RanDuringDeploy = false
    let deployingNow = false

    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/fake/dsh.js',
      nodePath: '/fake/node',
      repoPath: '/fake/repo',
      now: () => BASE_TIME,
      log: () => {},
      cardUpdateMs: -1,
      deployConfig: fakeDeployConfig(),
      deployImpl: async () => {
        deployingNow = true
        deployStarted()
        await deployGate
        deployingNow = false
        throw new Error('disk full during release build')
      },
      dispatchImpl: async (input) => {
        if (input.text === '部署') return { action: { kind: 'deploy' }, source: 'model' }
        return { action: { kind: 'create_ticket' }, source: 'model' }
      },
      runHarnessImpl: async () => {
        if (deployingNow) t3RanDuringDeploy = true
        return okResult()
      },
    })

    await coordinator.handle(makeMsg({ messageId: 'om_cmd_dep', text: '部署' }))
    await deployReady

    // 部署途中：T-0001、T-0002 均为 deploying；此时新建 T-0003
    assert.equal(store.getByNo('T-0001')!.state, 'deploying')
    assert.equal(store.getByNo('T-0002')!.state, 'deploying')
    await coordinator.handle(makeMsg({ messageId: 'om_new_t3', text: '部署期间新来的需求' }))
    assert.equal(store.getByNo('T-0003')!.state, 'queued')

    releaseDeploy()
    await coordinator.drain()

    assert.equal(t3RanDuringDeploy, false, '新工单绝不能与部署并发执行')
    assert.equal(store.getByNo('T-0001')!.state, 'gated', 'deployImpl 抛错后 T-0001 必须回退到 gated')
    assert.equal(store.getByNo('T-0002')!.state, 'gated', 'deployImpl 抛错后 T-0002 必须回退到 gated')
    assert.equal(store.getByNo('T-0003')!.state, 'gated', '部署结束后 T-0003 正常执行完落 gated')
  } finally {
    rmSync(storeDir, { recursive: true, force: true })
  }
})

test('[Probe 5D - DEFECT] autoDeploy=true 下连续两张工单排队完成：第 1 次自动部署已批量上线两张单后，第 2 次自动部署不应在群里刷屏误报「现在没有待部署的改动」', async () => {
  const storeDir = mkdtempSync(join(tmpdir(), 'adv-autodeploy-double-'))
  try {
    const store = new TicketStore(storeDir)
    const transport = new FakeFeishuTransport()
    let deployRuns = 0

    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/fake/dsh.js',
      nodePath: '/fake/node',
      repoPath: '/fake/repo',
      now: () => BASE_TIME,
      log: () => {},
      cardUpdateMs: -1,
      autoDeploy: true,
      deployConfig: fakeDeployConfig(),
      deployImpl: async () => {
        deployRuns += 1
        return okDeployResult()
      },
      dispatchImpl: async () => ({ action: { kind: 'create_ticket' }, source: 'model' }),
      runHarnessImpl: async () => okResult(),
    })

    // 连续收到两条新需求（T-0001、T-0002）
    await coordinator.handle(makeMsg({ messageId: 'om_ad_1', text: '需求A' }))
    await coordinator.handle(makeMsg({ messageId: 'om_ad_2', text: '需求B' }))
    await coordinator.drain()

    assert.equal(deployRuns, 1, '一次批量部署已把 T-0001 和 T-0002 一起上线，实际只应调用一次 deployImpl')
    assert.equal(store.getByNo('T-0001')!.state, 'done')
    assert.equal(store.getByNo('T-0002')!.state, 'done')

    const falseAlarms = transport.sent.filter((m) => m.payload.includes('现在没有待部署的改动'))
    assert.equal(
      falseAlarms.length,
      0,
      `用户从未手动发「部署」，且 T-0001、T-0002 已成功自动上线，机器人不应向群里额外发送误导性的「现在没有待部署的改动」！实际发送：${falseAlarms.map((m) => m.payload).join(' | ')}`,
    )
  } finally {
    rmSync(storeDir, { recursive: true, force: true })
  }
})

test('[Probe 5E - DEFECT] executeDeployBatch 部署途中工单被改变状态或追加需求时，收尾无条件按快照覆盖为 done/gated', async () => {
  const storeDir = mkdtempSync(join(tmpdir(), 'adv-deploy-mid-change-'))
  try {
    const store = new TicketStore(storeDir)
    const transport = new FakeFeishuTransport()

    const t1 = store.create({
      messageId: 'om_m1',
      chatId: 'oc_adv',
      text: '单1',
      at: BASE_TIME.toISOString(),
      state: 'gated',
    })
    store.bindCard(t1.id, 'om_mc1', BASE_TIME.toISOString())
    const t2 = store.create({
      messageId: 'om_m2',
      chatId: 'oc_adv',
      text: '单2',
      at: BASE_TIME.toISOString(),
      state: 'gated',
    })
    store.bindCard(t2.id, 'om_mc2', BASE_TIME.toISOString())

    let deployStarted!: () => void
    const deployReady = new Promise<void>((r) => {
      deployStarted = r
    })
    let finishDeploy!: () => void
    const deployGate = new Promise<void>((r) => {
      finishDeploy = r
    })
    let blockNextRun!: () => void
    const runGate = new Promise<void>((r) => {
      blockNextRun = r
    })
    let nextRunStarted!: () => void
    const nextRunReady = new Promise<void>((r) => {
      nextRunStarted = r
    })

    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/fake/dsh.js',
      nodePath: '/fake/node',
      repoPath: '/fake/repo',
      now: () => BASE_TIME,
      log: () => {},
      cardUpdateMs: -1,
      deployConfig: fakeDeployConfig(),
      // 模拟部署在切换前失败（例如 CI 门禁红了，线上未切换）
      deployImpl: async () => {
        deployStarted()
        await deployGate
        return okDeployResult({
          ok: false,
          pushed: true,
          rolledBack: false,
          phase: 'engine',
          failure: 'CI 门禁未通过',
        })
      },
      dispatchImpl: async (input) => {
        if (input.text === '部署') return { action: { kind: 'deploy' }, source: 'model' }
        return { action: { kind: 'create_ticket' }, source: 'model' }
      },
      runHarnessImpl: async () => {
        nextRunStarted()
        await runGate
        return okResult()
      },
    })

    await coordinator.handle(makeMsg({ messageId: 'om_dep_m', text: '部署' }))
    await deployReady

    // 部署途中：T-0001 被追加新需求（或状态已变为 queued 等待重跑），而 T-0002 没有变动
    await coordinator.handle(
      makeMsg({ messageId: 'om_app_m1', text: '修一下刚发现的 CI 报错', parentId: 'om_mc1' }),
    )
    // 同时模拟若 store 中某单状态已被推进为 queued（待施工），部署失败收尾绝不应把它倒退覆盖回 gated！
    store.setState(t1.id, 'queued', BASE_TIME.toISOString())

    // 观察 executeDeployBatch 收尾瞬间（在下一轮 runTicket 把 T-0001 改成 building 之前）写进 store 的状态轨迹
    const setStatesOnT1: string[] = []
    const origSetState = store.setState.bind(store)
    store.setState = (id: string, state: string, at: string) => {
      if (id === t1.id) setStatesOnT1.push(state)
      return origSetState(id, state, at)
    }

    finishDeploy()
    await nextRunReady
    store.setState = origSetState

    blockNextRun()
    await coordinator.drain()

    assert.ok(
      !setStatesOnT1.includes('gated'),
      `T-0001 在部署途中已变为 queued（有新追加轮次待跑），executeDeployBatch 收尾却无条件按旧快照把它覆盖回 gated！状态写入序列：${JSON.stringify(setStatesOnT1)}`,
    )
  } finally {
    rmSync(storeDir, { recursive: true, force: true })
  }
})
