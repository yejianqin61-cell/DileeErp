import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  createCommandRunner,
  defaultDeployTimeouts,
  runDeploy,
  shortVersion,
  type CommandInput,
  type CommandResult,
  type CommandRunner,
  type DeployConfig,
  type DeployPhase,
} from '../src/deploy.ts'

const HEAD = 'a'.repeat(40)
const PREV = 'b'.repeat(40)
const REMOTE_AHEAD = 'c'.repeat(40)
const REBASED = 'd'.repeat(40)

interface FakeOptions {
  status?: string
  branch?: string
  /** 远端 main 上有本地没有的提交：远端不是 HEAD 的祖先。 */
  remoteAhead?: boolean
  /** 本地只是落后（HEAD 是远端祖先）：应该快进，不该 rebase。 */
  behindRemote?: boolean
  remoteHead?: string
  headAfterSync?: string
  syncCode?: number
  pushCode?: number
  engineCode?: number
  /** 引擎跑完后状态是否已覆盖本次提交。 */
  processed?: boolean
  deployed?: boolean
  engineError?: string
  requirePush?: boolean
}

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' })

function setup(options: FakeOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dilee-deploy-test-'))
  mkdirSync(join(root, 'state'), { recursive: true })
  const writeState = (processed: string, deployed: string, error: string | null): void =>
    writeFileSync(
      join(root, 'state/deploy-state.json'),
      JSON.stringify({ last_processed: processed, last_deployed: deployed, last_error: error }),
      'utf8',
    )
  writeState(PREV, PREV, null)

  const calls: CommandInput[] = []
  const phases: DeployPhase[] = []
  let synced = false
  const head = (): string => (synced ? (options.headAfterSync ?? HEAD) : HEAD)

  const runner: CommandRunner = async (input) => {
    calls.push(input)
    const args = [...input.args]
    const joined = `${input.command} ${args.join(' ')}`

    if (joined.startsWith('git status --porcelain')) return ok(options.status ?? '')
    if (joined.startsWith('git rev-parse --abbrev-ref')) return ok(options.branch ?? 'main')
    if (joined.startsWith('git rev-parse HEAD')) return ok(head())
    if (joined.startsWith('git rev-parse origin/main')) return ok(options.remoteHead ?? HEAD)
    if (joined.startsWith('git merge-base --is-ancestor')) {
      const target = args[2]
      const descendant = args[3]
      if (descendant === 'HEAD') {
        if (options.behindRemote === true || options.remoteAhead === true) {
          return { code: synced ? 0 : 1, stdout: '', stderr: '' }
        }
        return ok('')
      }
      // 「本次提交是否被引擎状态覆盖」：状态里写的就是 head 时才算。
      if (target === head()) return { code: descendant === head() ? 0 : 1, stdout: '', stderr: '' }
      return { code: options.behindRemote === true ? 0 : 1, stdout: '', stderr: '' }
    }
    if (joined.startsWith('git rebase') || joined.startsWith('git merge --ff-only')) {
      if (args[1] === '--abort') return ok('')
      const code = options.syncCode ?? 0
      if (code === 0) synced = true
      return { code, stdout: '', stderr: code === 0 ? '' : 'CONFLICT (content)' }
    }
    if (joined.startsWith('git push')) return { code: options.pushCode ?? 0, stdout: '', stderr: '' }
    if (input.command === 'bash' && (args[0] ?? '').endsWith('dilee-deployctl')) {
      writeState(
        (options.processed ?? true) ? head() : PREV,
        (options.deployed ?? options.processed ?? true) ? head() : PREV,
        options.engineError ?? null,
      )
      return { code: options.engineCode ?? 0, stdout: 'DEPLOY_OK', stderr: '' }
    }
    return ok('')
  }

  const config: DeployConfig = {
    repoPath: join(root, 'repo'),
    rootDir: root,
    recordsDir: join(root, 'deploys'),
    gitRemote: 'origin',
    gitBranch: 'main',
    requirePush: options.requirePush ?? true,
    mainBranch: 'main',
    gateWaitSec: 1500,
    lockWaitSec: 3600,
    timeouts: defaultDeployTimeouts(),
    now: () => new Date('2026-11-16T06:00:00.000Z'),
    log: () => {},
    runner,
  }
  return {
    config,
    calls,
    phases,
    run: () => runDeploy({ config, hooks: { onPhase: (phase) => phases.push(phase) } }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

type Harness = ReturnType<typeof setup>

const called = (harness: Harness, fragment: string): boolean =>
  harness.calls.some((call) => `${call.command} ${call.args.join(' ')}`.includes(fragment))

async function withHarness(options: FakeOptions, body: (harness: Harness) => Promise<void>): Promise<void> {
  const harness = setup(options)
  try {
    await body(harness)
  } finally {
    harness.cleanup()
  }
}

test('成功路径：推送后交给引擎，不在机器人里构建或切换', () =>
  withHarness({}, async (h) => {
    const result = await h.run()
    assert.equal(result.ok, true, result.failure ?? '')
    assert.equal(result.pushed, true)
    assert.equal(result.release, HEAD)
    assert.equal(result.previousVersion, PREV)
    assert.equal(result.warning, null)
    assert.deepEqual(h.phases.filter((p, i, all) => all.indexOf(p) === i), ['preflight', 'push', 'engine', 'done'])
    assert.ok(called(h, 'git push origin HEAD:refs/heads/main'))
    const engine = h.calls.find((call) => String(call.args[0]).endsWith('dilee-deployctl'))
    assert.deepEqual(engine?.args.slice(1), ['deploy'])
    // 引擎会 pm2 start：不能带清场标记（2026-11-16 真实事故）。
    assert.equal(engine?.keepRunTag, false)
    assert.equal(engine?.env?.DIL_GATE_WAIT, '1500')
    assert.equal(engine?.env?.DIL_LOCK_WAIT, '3600')
    assert.equal(called(h, 'npm '), false)
    assert.equal(called(h, 'pm2'), false)
    assert.ok(readdirSync(h.config.recordsDir).length >= 1)
  }))

test('工作区脏：拒绝部署，不推送不触发引擎', () =>
  withHarness({ status: ' M apps/web/page.tsx' }, async (h) => {
    const result = await h.run()
    assert.equal(result.ok, false)
    assert.equal(result.phase, 'preflight')
    assert.equal(called(h, 'git push'), false)
    assert.equal(called(h, 'dilee-deployctl'), false)
  }))

test('停在工单分支：拒绝部署', () =>
  withHarness({ branch: 'ticket/T-0001' }, async (h) => {
    const result = await h.run()
    assert.equal(result.ok, false)
    assert.match(result.failure ?? '', /不是主干/)
  }))

test('远端有本地没有的提交：rebase 后推送，发布版本跟着新 HEAD', () =>
  withHarness({ remoteAhead: true, remoteHead: REMOTE_AHEAD, headAfterSync: REBASED }, async (h) => {
    const result = await h.run()
    assert.equal(result.ok, true, result.failure ?? '')
    assert.ok(called(h, 'git rebase --rebase-merges origin/main'))
    assert.equal(result.release, REBASED)
  }))

test('本地只是落后远端：走快进，不动历史', () =>
  withHarness({ behindRemote: true, remoteHead: REMOTE_AHEAD, headAfterSync: REMOTE_AHEAD }, async (h) => {
    const result = await h.run()
    assert.equal(result.ok, true, result.failure ?? '')
    assert.ok(called(h, 'git merge --ff-only origin/main'))
    assert.equal(called(h, 'git rebase'), false)
  }))

test('同步冲突：回退 rebase 并中止，不触发引擎', () =>
  withHarness({ remoteAhead: true, remoteHead: REMOTE_AHEAD, syncCode: 1 }, async (h) => {
    const result = await h.run()
    assert.equal(result.phase, 'push')
    assert.ok(called(h, 'git rebase --abort'))
    assert.equal(called(h, 'dilee-deployctl'), false)
  }))

test('push 失败：中止，不触发引擎', () =>
  withHarness({ pushCode: 1 }, async (h) => {
    const result = await h.run()
    assert.equal(result.phase, 'push')
    assert.match(result.failure ?? '', /git push 失败/)
    assert.equal(called(h, 'dilee-deployctl'), false)
  }))

test('引擎报 CI 门禁未通过：如实回报，带引擎记录的原因', () =>
  withHarness({ engineCode: 7, processed: false, engineError: 'CI 门禁未通过（sha=x）' }, async (h) => {
    const result = await h.run()
    assert.equal(result.ok, false)
    assert.equal(result.rolledBack, false)
    assert.equal(result.phase, 'engine')
    assert.match(result.failure ?? '', /门禁未通过.*sha=x/)
  }))

test('引擎回滚（退出码 5）：标记 rolledBack', () =>
  withHarness({ engineCode: 5, processed: false }, async (h) => {
    const result = await h.run()
    assert.equal(result.rolledBack, true)
    assert.equal(result.phase, 'rolled-back')
  }))

test('回滚失败（退出码 6）：不假装回滚成功', () =>
  withHarness({ engineCode: 6, processed: false }, async (h) => {
    const result = await h.run()
    assert.equal(result.rolledBack, false)
    assert.match(result.failure ?? '', /需要人工介入/)
  }))

test('引擎退出 0 但没覆盖本次提交（门禁无结论）：不能报已上线', () =>
  withHarness({ processed: false }, async (h) => {
    const result = await h.run()
    assert.equal(result.ok, false)
    assert.match(result.failure ?? '', /还没上线/)
  }))

test('改动不影响任何服务：成功但注明线上版本不变', () =>
  withHarness({ processed: true, deployed: false }, async (h) => {
    const result = await h.run()
    assert.equal(result.ok, true, result.failure ?? '')
    assert.match(result.warning ?? '', /线上版本不变/)
  }))

test('requirePush=false：跳过推送但仍触发引擎', () =>
  withHarness({ requirePush: false }, async (h) => {
    const result = await h.run()
    assert.equal(result.pushed, false)
    assert.equal(called(h, 'git push'), false)
    assert.ok(called(h, 'dilee-deployctl'))
  }))

test('createCommandRunner：非 0 退出码与超长输出截断', async () => {
  const result = await createCommandRunner({ tag: 'test-runner' })({
    command: process.execPath,
    args: ['-e', 'process.stdout.write("x".repeat(200000)); process.exitCode = 3'],
    cwd: tmpdir(),
    timeoutMs: 30_000,
  })
  assert.equal(result.code, 3)
  assert.ok(result.stdout.length <= 64 * 1024)
})

test('shortVersion', () => {
  assert.equal(shortVersion(HEAD), 'aaaaaaaa')
  assert.equal(shortVersion(''), '(unknown)')
})
