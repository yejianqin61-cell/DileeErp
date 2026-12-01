import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  auditProbes,
  countMigrationDirs,
  createCommandRunner,
  defaultDeployTimeouts,
  isFailureLine,
  parseProbeStatus,
  pickGateFailures,
  runDeploy,
  shortVersion,
  undetectedProbes,
  type CommandInput,
  type CommandResult,
  type CommandRunner,
  type DeployConfig,
  type DeployResult,
  type ProbeOutcome,
} from '../src/deploy.ts'

const HEAD = 'a'.repeat(40)
const PREV = 'b'.repeat(40)
const REMOTE = HEAD

interface FakeOptions {
  status?: string
  head?: string
  prev?: string
  liveAfterSwitch?: string | null
  applied?: number
  failed?: number
  repoMigrations?: number
  diskKb?: number
  ancestorCode?: number
  /** 远端 main 上有本地没有的提交：远端不是 HEAD 的祖先。 */
  remoteAhead?: boolean
  /** 本地只是落后（HEAD 是远端祖先）：应该快进，不该 rebase。 */
  behindRemote?: boolean
  /** 远端 main 的 sha，默认与 HEAD 相同。 */
  remoteHead?: string
  /** 同步成功后 HEAD 变成什么（rebase 会换 sha）。 */
  headAfterSync?: string
  /** git rebase / git merge --ff-only 的返回码（非 0 = 冲突）。 */
  syncCode?: number
  fetchCode?: number
  pushCode?: number
  pushOut?: string
  buildCode?: number
  buildOut?: string
  testCode?: number
  migrateCode?: number
  testOut?: string
  switchCode?: number
  switchWritesRelease?: boolean
  verifyCode?: number
  edgeCode?: number
  rollbackCode?: number
  requirePush?: boolean
  skipTests?: boolean
  reuseStaging?: boolean
  /** 敏感路径探针：路径 → 状态码；返回 null 表示 curl 连不上（退出码 7）。默认全部 404。 */
  probeStatus?: (path: string) => number | null
  /** 覆盖探针 base URL，默认本机 API 端口。 */
  probeBaseUrl?: string
}

interface Harness {
  root: string
  config: DeployConfig
  calls: CommandInput[]
  phases: string[]
  cleanup: () => void
  releaseFile: string
}

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' })

function setup(options: FakeOptions = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'dilee-deploy-test-'))
  const repo = join(root, 'repo')
  const migrations = join(repo, 'apps/api/prisma/migrations')
  mkdirSync(migrations, { recursive: true })
  const migrationCount = options.repoMigrations ?? 119
  for (let index = 0; index < migrationCount; index += 1) {
    mkdirSync(join(migrations, `2026${String(index).padStart(4, '0')}_m`), { recursive: true })
  }
  mkdirSync(join(repo, 'scripts/agent'), { recursive: true })
  writeFileSync(join(repo, 'scripts/agent/agent-pack.sh'), '#!/usr/bin/env bash\n', 'utf8')
  mkdirSync(join(repo, 'scripts/deploy'), { recursive: true })
  for (const name of [
    'common.sh',
    'remote-build.sh',
    'remote-switch.sh',
    'remote-migrate.sh',
    'remote-verify.sh',
    'remote-rollback.sh',
    'remote-nginx.sh',
  ]) {
    writeFileSync(join(repo, 'scripts/deploy', name), '#!/usr/bin/env bash\n', 'utf8')
  }
  writeFileSync(join(repo, 'scripts/deploy', 'nginx-dilee.conf'), 'client_max_body_size 20m;\n', 'utf8')
  const appDir = join(root, 'app')
  mkdirSync(appDir, { recursive: true })
  const releaseFile = join(appDir, 'RELEASE_VERSION')
  writeFileSync(releaseFile, `${options.prev ?? PREV}\n`, 'utf8')
  const staging = join(root, 'staging')
  mkdirSync(staging, { recursive: true })
  const workDir = join(root, 'work')
  mkdirSync(workDir, { recursive: true })
  const recordsDir = join(root, 'deploys')
  const stagingEnvPath = join(root, 'staging.env')
  const archivePath = join(root, 'release.tar.gz')
  const reuseDir = join(root, 'reuse')
  if (options.reuseStaging === true) {
    mkdirSync(reuseDir, { recursive: true })
    writeFileSync(join(reuseDir, 'RELEASE_VERSION'), `${HEAD}\n`, 'utf8')
    writeFileSync(join(reuseDir, 'package.json'), '{"name":"reuse"}\n', 'utf8')
  }
  const calls: CommandInput[] = []
  const phases: string[] = []

  // 同步远端会换 HEAD（rebase）或只是前移（快进）；模拟时要跟着变，
  // 否则「切换后线上版本 == 发布版本」这条判据永远对不上。
  let synced = false
  const currentHead = (): string => (synced ? (options.headAfterSync ?? options.head ?? HEAD) : (options.head ?? HEAD))

  const writeLive = (version: string): void => writeFileSync(releaseFile, `${version}\n`, 'utf8')

  const runner: CommandRunner = async (input) => {
    calls.push(input)
    const args = [...input.args]
    const joined = `${input.command} ${args.join(' ')}`

    if (joined.startsWith('git status --porcelain')) return ok(options.status ?? '')
    if (joined.startsWith('git rev-parse HEAD')) return ok(currentHead())
    if (joined.startsWith('git rev-parse origin/main')) return ok(options.remoteHead ?? REMOTE)
    if (joined.startsWith('git merge-base --is-ancestor')) {
      const target = args[2]
      const descendant = args[3]
      if (target === (options.prev ?? PREV)) return { code: options.ancestorCode ?? 0, stdout: '', stderr: '' }
      if (descendant === 'HEAD') {
        // 「远端是不是当前 HEAD 的祖先」：同步之后才成立。
        if (options.behindRemote === true || options.remoteAhead === true) {
          return { code: synced ? 0 : 1, stdout: '', stderr: '' }
        }
        return ok('')
      }
      // 「当前 HEAD 是不是远端的祖先」：只有本地落后时才成立。
      return { code: options.behindRemote === true ? 0 : 1, stdout: '', stderr: '' }
    }
    if (joined.startsWith('git rebase') || joined.startsWith('git merge --ff-only')) {
      if (args[1] === '--abort') return ok('')
      const code = options.syncCode ?? 0
      if (code === 0) synced = true
      return { code, stdout: '', stderr: code === 0 ? '' : 'CONFLICT (content): apps/web/app/production/page.tsx' }
    }
    if (input.command === 'sudo') {
      const sql = args[args.length - 1] ?? ''
      if (sql.includes('finished_at is not null')) return ok(`${options.applied ?? 119}\n`)
      return ok(`${options.failed ?? 0}\n`)
    }
    if (input.command === 'df') {
      const available = options.diskKb ?? 22 * 1024 * 1024
      return ok(`Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/vda3 40000000 16000000 ${available} 43% /\n`)
    }
    if (input.command === 'bash' && args[0] === '-lc') return ok('120\n')
    if (joined.startsWith('git fetch')) return { code: options.fetchCode ?? 0, stdout: '', stderr: '' }
    if (joined.startsWith('git push')) {
      return { code: options.pushCode ?? 0, stdout: options.pushOut ?? '', stderr: '' }
    }
    if (input.command === 'bash' && (args[0] ?? '').endsWith('agent-pack.sh')) {
      writeFileSync(archivePath, Buffer.alloc(1024 * 1024 + 16))
      return ok('PACK_OK release=x\n')
    }
    if (input.command === 'bash' && (args[0] ?? '').endsWith('remote-build.sh')) {
      writeFileSync(stagingEnvPath, `STAGING=${staging}\n`, 'utf8')
      return {
        code: options.buildCode ?? 0,
        stdout: options.buildOut ?? `BUILD_OK RELEASE=${HEAD} STAGING=${staging}\n`,
        stderr: '',
      }
    }
    if (input.command === 'npm' && args[0] === 'run') {
      return { code: options.testCode ?? 0, stdout: options.testOut ?? '# pass 275\n# fail 0\n', stderr: '' }
    }
    if (input.command === 'npx' && args[0] === 'vitest') {
      return { code: options.testCode ?? 0, stdout: `Test Files  86 passed\n${options.testOut ?? ''}`, stderr: '' }
    }
    if (input.command === 'bash' && (args[0] ?? '').endsWith('remote-migrate.sh')) {
      return { code: options.migrateCode ?? 0, stdout: 'MIGRATE_OK applied=119\n', stderr: '' }
    }
    if (input.command === 'bash' && (args[0] ?? '').endsWith('remote-switch.sh')) {
      const switchCode = options.switchCode ?? 0
      if (options.switchWritesRelease ?? (switchCode === 0)) {
        writeLive(options.liveAfterSwitch ?? currentHead())
      }
      return {
        code: switchCode,
        stdout:
          switchCode === 0
            ? `SWITCH_OK from=${PREV} to=${currentHead()} backup=/opt/dilee/app.backup-test\n`
            : '',
        stderr: switchCode === 0 ? '' : 'health 探测失败',
      }
    }
    if (input.command === 'bash' && (args[0] ?? '').endsWith('remote-verify.sh')) {
      return { code: options.verifyCode ?? 0, stdout: `release:            ${currentHead()}\n`, stderr: '' }
    }
    if (input.command === 'bash' && (args[0] ?? '').endsWith('remote-nginx.sh')) {
      return { code: options.edgeCode ?? 0, stdout: 'OK：边缘放行\n', stderr: '' }
    }
    if (input.command === 'bash' && (args[0] ?? '').endsWith('remote-rollback.sh')) {
      writeLive(options.prev ?? PREV)
      return { code: options.rollbackCode ?? 0, stdout: 'ROLLBACK_OK release=b\n', stderr: '' }
    }
    if (input.command === 'curl') {
      // 敏感路径探针：默认一律 404（现状：这些路径本来就没有路由）。
      // 返回 null 的路径模拟 curl 连不上：退出码 7、stdout 是 curl 的 `000`。
      const url = args[args.length - 1] ?? ''
      const path = url.replace(/^https?:\/\/[^/]+/, '')
      const status = (options.probeStatus ?? (() => 404))(path)
      if (status === null) return { code: 7, stdout: '000', stderr: 'curl: (7) Failed to connect' }
      return ok(String(status))
    }
    return ok('')
  }

  const config: DeployConfig = {
    repoPath: repo,
    rootDir: root,
    appDir,
    workDir,
    archivePath,
    recordsDir,
    stagingEnvPath,
    gitRemote: 'origin',
    gitBranch: 'main',
    keepBackups: 3,
    requirePush: options.requirePush ?? true,
    skipTests: options.skipTests ?? false,
    reuseStaging: options.reuseStaging === true ? reuseDir : null,
    minFreeGb: 1,
    probeBaseUrl: options.probeBaseUrl ?? 'http://127.0.0.1:3001',
    timeouts: defaultDeployTimeouts(),
    now: () => new Date('2026-11-16T06:00:00.000Z'),
    log: () => {},
    runner,
  }

  return {
    root,
    config,
    calls,
    phases,
    releaseFile,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

async function run(harness: Harness): Promise<DeployResult> {
  return await runDeploy({
    config: harness.config,
    hooks: { onPhase: (phase) => harness.phases.push(phase) },
  })
}

function called(harness: Harness, needle: string): boolean {
  return harness.calls.some((call) => `${call.command} ${call.args.join(' ')}`.includes(needle))
}

test('成功路径：推送、构建、测试、迁移、切换、核验、边缘全过', async () => {
  const harness = setup()
  try {
    const result = await run(harness)
    assert.equal(result.ok, true, result.failure ?? '')
    assert.equal(result.pushed, true)
    assert.equal(result.rolledBack, false)
    assert.equal(result.release, HEAD)
    assert.equal(result.previousVersion, PREV)
    assert.equal(result.phase, 'done')
    assert.equal(result.backupDir, '/opt/dilee/app.backup-test')
    assert.ok(harness.phases.includes('build'))
    assert.ok(harness.phases.includes('test'))
    assert.ok(harness.phases.includes('switch'))
    assert.ok(harness.phases.includes('done'))
    assert.ok(called(harness, 'git push origin HEAD:refs/heads/main'))
    assert.ok(called(harness, 'vitest run'))
    assert.ok(called(harness, 'remote-nginx.sh'))
    // 边缘探针在切换之后跑：staging 已改名为 app，CONF_SRC 必须指向 workDir 里的副本。
    const edgeCall = harness.calls.find((call) =>
      call.args.some((arg) => String(arg).endsWith('remote-nginx.sh')),
    )
    assert.equal(edgeCall?.env?.CONF_SRC, join(harness.config.workDir, 'nginx-dilee.conf'))
    // 切换脚本会 pm2 start：绝不能带 DILEE_RUN_ID 标记，否则生产应用继承标记后
    // 会被机器人下次启动的清场杀掉（2026-11-16 真实事故）。
    const switchCall = harness.calls.find((call) =>
      call.args.some((arg) => String(arg).endsWith('remote-switch.sh')),
    )
    assert.equal(switchCall?.keepRunTag, false)
    assert.ok(existsSync(harness.config.recordsDir))
    assert.ok(readdirSync(harness.config.recordsDir).length >= 1)
    // git 只读探测必须带仓库 cwd：漏掉时 `merge-base ... HEAD` 会在进程 cwd 里跑，
    // 线上实测直接误判「基线落后于线上」。
    const mergeBaseCall = harness.calls.find((call) => call.command === 'git' && call.args[0] === 'merge-base')
    assert.equal(mergeBaseCall?.cwd, harness.config.repoPath)
    const remoteRevParse = harness.calls.find(
      (call) => call.command === 'git' && call.args[0] === 'rev-parse' && call.args[1] === 'origin/main',
    )
    assert.equal(remoteRevParse?.cwd, harness.config.repoPath)
  } finally {
    harness.cleanup()
  }
})

test('工作区脏：拒绝部署，不推送不构建', async () => {
  const harness = setup({ status: ' M apps/web/a.tsx\n' })
  try {
    const result = await run(harness)
    assert.equal(result.ok, false)
    assert.equal(result.phase, 'preflight')
    assert.match(result.failure ?? '', /未提交改动/)
    assert.equal(called(harness, 'git push'), false)
    assert.equal(called(harness, 'remote-build.sh'), false)
  } finally {
    harness.cleanup()
  }
})

test('基线倒挂：线上版本不是 HEAD 祖先，拒绝部署', async () => {
  const harness = setup({ ancestorCode: 1 })
  try {
    const result = await run(harness)
    assert.equal(result.ok, false)
    assert.match(result.failure ?? '', /基线落后于线上/)
    assert.equal(called(harness, 'git push'), false)
  } finally {
    harness.cleanup()
  }
})

test('有未应用迁移：按黑名单拒绝，不自动 migrate', async () => {
  const harness = setup({ repoMigrations: 121, applied: 119 })
  try {
    const result = await run(harness)
    assert.equal(result.ok, false)
    assert.match(result.failure ?? '', /2 个未应用迁移/)
    assert.match(result.failure ?? '', /不准动生产库/)
    assert.equal(called(harness, 'remote-migrate.sh'), false)
  } finally {
    harness.cleanup()
  }
})

test('失败迁移残留：拒绝部署', async () => {
  const harness = setup({ failed: 1 })
  try {
    const result = await run(harness)
    assert.equal(result.ok, false)
    assert.match(result.failure ?? '', /失败迁移/)
  } finally {
    harness.cleanup()
  }
})

const REMOTE_AHEAD = 'c'.repeat(40)
const REBASED = 'd'.repeat(40)

test('远端有本地没有的提交：自动 rebase 到远端之上再推，不卡住等人', async () => {
  const harness = setup({ remoteAhead: true, remoteHead: REMOTE_AHEAD, headAfterSync: REBASED })
  try {
    const result = await run(harness)
    assert.equal(result.ok, true, result.failure ?? '')
    assert.ok(called(harness, 'git rebase origin/main'))
    assert.ok(called(harness, 'git push origin HEAD:refs/heads/main'))
    // 同步会换 sha：发布版本必须跟着新 HEAD，否则核验比的是个已经不存在的提交。
    assert.equal(result.release, REBASED)
    assert.equal(result.phase, 'done')
  } finally {
    harness.cleanup()
  }
})

test('本地只是落后远端：走快进，不动历史', async () => {
  const harness = setup({ behindRemote: true, remoteHead: REMOTE_AHEAD, headAfterSync: REMOTE_AHEAD })
  try {
    const result = await run(harness)
    assert.equal(result.ok, true, result.failure ?? '')
    assert.ok(called(harness, 'git merge --ff-only origin/main'))
    assert.equal(called(harness, 'git rebase'), false)
    assert.equal(result.release, REMOTE_AHEAD)
  } finally {
    harness.cleanup()
  }
})

test('同步冲突：回退 rebase 并中止部署，不构建不切换', async () => {
  const harness = setup({ remoteAhead: true, remoteHead: REMOTE_AHEAD, syncCode: 1 })
  try {
    const result = await run(harness)
    assert.equal(result.ok, false)
    assert.equal(result.phase, 'push')
    assert.match(result.failure ?? '', /冲突，需人工解决/)
    assert.ok(called(harness, 'git rebase --abort'))
    assert.equal(called(harness, 'git push origin HEAD'), false)
    assert.equal(called(harness, 'remote-build.sh'), false)
    assert.equal(readFileSync(harness.releaseFile, 'utf8').trim(), PREV)
  } finally {
    harness.cleanup()
  }
})

test('push 失败：中止，不构建不切换', async () => {
  const harness = setup({ pushCode: 1 })
  try {
    const result = await run(harness)
    assert.equal(result.ok, false)
    assert.equal(result.phase, 'push')
    assert.match(result.failure ?? '', /git push 失败/)
    assert.equal(called(harness, 'remote-build.sh'), false)
  } finally {
    harness.cleanup()
  }
})

test('构建失败：不迁移不切换，线上版本不变', async () => {
  const harness = setup({ buildCode: 1, buildOut: 'npm ci 失败\n' })
  try {
    const result = await run(harness)
    assert.equal(result.ok, false)
    assert.equal(result.phase, 'build')
    assert.equal(called(harness, 'remote-migrate.sh'), false)
    assert.equal(called(harness, 'remote-switch.sh'), false)
    assert.equal(readFileSync(harness.releaseFile, 'utf8').trim(), PREV)
  } finally {
    harness.cleanup()
  }
})

test('测试门禁失败：不切换', async () => {
  const harness = setup({ testCode: 1, testOut: '# fail 3\n' })
  try {
    const result = await run(harness)
    assert.equal(result.ok, false)
    assert.equal(result.phase, 'test')
    assert.equal(called(harness, 'remote-switch.sh'), false)
    // 失败输出必须落盘：只回 8 行看不出哪条红了。
    assert.ok(existsSync(join(harness.config.workDir, 'test-gate.log')))
  } finally {
    harness.cleanup()
  }
})

// ── 门禁报错要指名道姓（2026-11-24 T-0028 连续三次部署失败）──────────────
// 群里当时看到的是几百行 ✓ 加一句 `Test Files 1 failed`，没人知道是哪条红的。
// 重试三次都像同一个说不清的怪问题 —— 失败信息必须指向那一行。

test('pickGateFailures：从 vitest 输出里挑出 FAIL 行与断言行', () => {
  const output = [
    ' ✓ test/a.test.ts (3 tests) 100ms',
    ' ✓ test/b.test.ts (2 tests) 90ms',
    ' FAIL  test/testid-pages.test.ts > data-testid 约定 > 没有未登记的页面',
    'AssertionError: expected [ …(56) ] to deeply equal [ …(55) ]',
    ' ✓ test/c.test.ts (1 test) 10ms',
    ' Test Files  1 failed | 88 passed (89)',
  ].join('\n')
  const picked = pickGateFailures(output)
  assert.ok(picked.some((line) => line.includes('FAIL') && line.includes('testid-pages.test.ts')))
  assert.ok(picked.some((line) => line.includes('AssertionError')), '断言细节要带上，否则看不出差在哪')
  assert.ok(!picked.some((line) => line.includes('✓')), '通过的行不该混进来')
})

test('pickGateFailures：也认 node:test 的 not ok 与 tsc 的 error TS', () => {
  const nodeTest = ['ok 1 - 通过', 'not ok 2 - 结算账户必须有 4 项', '  # fail 1'].join('\n')
  assert.deepEqual(pickGateFailures(nodeTest), ['not ok 2 - 结算账户必须有 4 项'])

  const tsc = ['src/a.ts(3,1): error TS2322: Type string is not assignable', 'npm ERR! code 1'].join('\n')
  assert.ok(pickGateFailures(tsc).some((line) => line.includes('error TS2322')))
})

test('pickGateFailures：全绿输出返回空（不能凭空造出失败）', () => {
  const output = [' ✓ test/a.test.ts (3 tests) 100ms', ' Test Files  89 passed (89)'].join('\n')
  assert.deepEqual(pickGateFailures(output), [])
})

// ── 门禁失败必须说得清是哪条（2026-11-30 T-0035 的教训）──────────────────
// 真实事故：Web lib 门禁红了两轮，日志里只说得出「退出码 1」，没人知道是哪条用例。
// 根因是 createCommandRunner 只保留最后 64KB stdout，而 460 个用例的 TAP 输出远超它，
// 失败行 `not ok 43` 落在中段，事后从缓冲区里捞根本捞不到。
// 修法：边读边判（isFailureLine），失败行单独存进 result.failureLines。

test('isFailureLine：认得 node --test 的 not ok（含缩进）', () => {
  assert.equal(isFailureLine('not ok 43 - 渲染表格的文件要么接了两列'), true)
  assert.equal(isFailureLine('  not ok 1 - 嵌套子测试'), true)
  assert.equal(isFailureLine('ok 44 - 通过的不算'), false)
})

test('isFailureLine：认得 vitest 的 FAIL / × 与 tsc 的 error TS', () => {
  assert.equal(isFailureLine(' FAIL  test/testid-pages.test.ts > 没有未登记的页面'), true)
  assert.equal(isFailureLine('× 没有未登记的页面 95ms'), true)
  assert.equal(isFailureLine(' ✗ 另一个失败'), true)
  assert.equal(isFailureLine('src/a.ts(3,1): error TS2322: Type string is not assignable'), true)
  assert.equal(isFailureLine('apps/web/lib/x.mjs(12,5): error TS7006: implicit any'), true)
})

test('isFailureLine：通过行、日志行、空行都不算失败', () => {
  for (const line of [
    'ok 1 - 通过',
    ' ✓ test/a.test.ts (3 tests) 100ms',
    'Test Files  89 passed (89)',
    '# tests 460',
    'duration_ms: 0.29',
    '',
    '   ---',
  ]) {
    assert.equal(isFailureLine(line), false, `不该把这一行当成失败：${JSON.stringify(line)}`)
  }
})

test('isFailureLine：ANSI 颜色码不影响判断', () => {
  assert.equal(isFailureLine('\u001b[31mnot ok 7 - 带颜色的失败\u001b[39m'), true)
  assert.equal(isFailureLine('\u001b[42m ✓ 带颜色的通过\u001b[49m'), false)
})

test('createCommandRunner：失败行在流式阶段被抓住，即使它远在 64KB 截断点之前', async () => {
  // 造一个输出极长的假命令：失败行在第 100 行，后面再灌 2MB 的通过行。
  // 修复前：stdout 只留最后 64KB，失败行必然被丢掉 → 门禁只会说「退出码 1」。
  const script = [
    'let i = 0',
    'for (; i < 100; i += 1) process.stdout.write(`ok ${i} - 通过\\n`)',
    'process.stdout.write("not ok 100 - 这条必须被抓住\\n")',
    'for (; i < 40000; i += 1) process.stdout.write(`ok ${i} - 通过\\n`)',
    'process.exit(1)',
  ].join('\n')
  const result = await createCommandRunner({ tag: 'test-gate-failures' })({
    command: process.execPath,
    args: ['-e', script],
    cwd: tmpdir(),
    timeoutMs: 30_000,
  })

  assert.equal(result.code, 1)
  assert.ok(result.stdout.length <= 64 * 1024, 'stdout 仍然被截断（这是内存策略，不变）')
  assert.ok(
    (result.failureLines ?? []).some((line) => line.includes('not ok 100')),
    `失败行必须在截断前被捕获，实际捕获：${JSON.stringify(result.failureLines)}`,
  )
  assert.equal(result.failureCount, 1, '只该有 1 条失败')
})

test('skipTests 时不跑测试门禁', async () => {
  const harness = setup({ skipTests: true })
  try {
    const result = await run(harness)
    assert.equal(result.ok, true, result.failure ?? '')
    assert.equal(called(harness, 'vitest'), false)
    assert.equal(called(harness, 'run typecheck'), false)
  } finally {
    harness.cleanup()
  }
})

test('切换失败且未切换：不回滚（旧版本还在跑）', async () => {
  const harness = setup({ switchCode: 1, switchWritesRelease: false })
  try {
    const result = await run(harness)
    assert.equal(result.ok, false)
    assert.equal(result.phase, 'switch')
    assert.equal(result.rolledBack, false)
    assert.equal(called(harness, 'remote-rollback.sh'), false)
    assert.equal(readFileSync(harness.releaseFile, 'utf8').trim(), PREV)
  } finally {
    harness.cleanup()
  }
})

test('切换后失败：自动回滚，线上恢复旧版本', async () => {
  const harness = setup({ switchCode: 1, switchWritesRelease: true })
  try {
    const result = await run(harness)
    assert.equal(result.ok, false)
    assert.equal(result.rolledBack, true)
    assert.equal(result.phase, 'rolled-back')
    assert.ok(called(harness, 'remote-rollback.sh'))
    assert.equal(readFileSync(harness.releaseFile, 'utf8').trim(), PREV)
  } finally {
    harness.cleanup()
  }
})

test('核验失败：自动回滚', async () => {
  const harness = setup({ verifyCode: 1 })
  try {
    const result = await run(harness)
    assert.equal(result.ok, false)
    assert.equal(result.rolledBack, true)
    assert.equal(result.phase, 'rolled-back')
    assert.ok(called(harness, 'remote-rollback.sh'))
  } finally {
    harness.cleanup()
  }
})

test('回滚失败：如实报出，不假装成功', async () => {
  const harness = setup({ verifyCode: 1, rollbackCode: 1 })
  try {
    const result = await run(harness)
    assert.equal(result.ok, false)
    assert.equal(result.rolledBack, false)
    assert.match(result.failure ?? '', /回滚失败/)
  } finally {
    harness.cleanup()
  }
})

test('边缘探针失败：应用已上线，记警告不回滚', async () => {
  const harness = setup({ edgeCode: 1 })
  try {
    const result = await run(harness)
    assert.equal(result.ok, true, result.failure ?? '')
    assert.equal(result.rolledBack, false)
    assert.match(result.warning ?? '', /边缘探针/)
    assert.equal(called(harness, 'remote-rollback.sh'), false)
  } finally {
    harness.cleanup()
  }
})

test('requirePush=false：跳过推送但仍部署', async () => {
  const harness = setup({ requirePush: false })
  try {
    const result = await run(harness)
    assert.equal(result.ok, true, result.failure ?? '')
    assert.equal(result.pushed, false)
    assert.equal(called(harness, 'git push'), false)
    assert.ok(called(harness, 'remote-switch.sh'))
  } finally {
    harness.cleanup()
  }
})

test('reuseStaging：跳过打包与构建，只重跑门禁与切换', async () => {
  const harness = setup({ reuseStaging: true })
  try {
    const result = await run(harness)
    assert.equal(result.ok, true, result.failure ?? '')
    assert.equal(called(harness, 'agent-pack.sh'), false)
    assert.equal(called(harness, 'remote-build.sh'), false)
    assert.ok(called(harness, 'vitest run'))
    assert.ok(called(harness, 'remote-switch.sh'))
  } finally {
    harness.cleanup()
  }
})

test('reuseStaging 版本不符：拒绝复用', async () => {
  const harness = setup({ reuseStaging: true })
  try {
    writeFileSync(join(harness.config.reuseStaging ?? '', 'RELEASE_VERSION'), `${'f'.repeat(40)}\n`, 'utf8')
    const result = await run(harness)
    assert.equal(result.ok, false)
    assert.match(result.failure ?? '', /版本不符/)
    assert.equal(called(harness, 'remote-switch.sh'), false)
  } finally {
    harness.cleanup()
  }
})

test('辅助函数：迁移目录计数与短版本号', () => {
  const root = mkdtempSync(join(tmpdir(), 'dilee-deploy-util-'))
  try {
    const dir = join(root, 'migrations')
    mkdirSync(join(dir, 'a'), { recursive: true })
    mkdirSync(join(dir, 'b'), { recursive: true })
    writeFileSync(join(dir, 'README.md'), 'x', 'utf8')
    assert.equal(countMigrationDirs(dir), 2)
    assert.equal(shortVersion(HEAD), 'aaaaaaaa')
    assert.equal(shortVersion(null), '(unknown)')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ── 敏感路径探测（2026-11-30 线上日志里的扫描）──────────────────────────────
// 这些路径现在都 404，但那个「安全」只靠「Nest 没这条路由」撑着。
// nginx 或静态目录配错时 /.env 就会被当文件吐出来 —— 所以部署门禁要真探一遍，
// 宁可不上线，也不上会把 .env 吐出去的那一版。

const probe = (path: string, status: number | null): ProbeOutcome => ({ path, status })

test('auditProbes：空数组 = 全部安全（没探任何路径不该报问题）', () => {
  assert.deepEqual(auditProbes([]), [])
})

test('auditProbes：200 是问题，文案要带路径和状态码', () => {
  const problems = auditProbes([probe('/api/.env', 200), probe('/api/mcp', 404)])
  assert.equal(problems.length, 1)
  assert.match(problems[0] ?? '', /敏感路径可访问/)
  assert.match(problems[0] ?? '', /\/api\/\.env/)
  assert.match(problems[0] ?? '', /200/)
})

test('auditProbes：404 / 401 / 403 / 3xx / 5xx 都安全（这些不返回文件内容）', () => {
  for (const status of [404, 401, 403, 301, 302, 500, 502, 503]) {
    assert.deepEqual(auditProbes([probe('/api/.env', status)]), [], `状态 ${status} 不该算问题`)
  }
})

test('auditProbes：null（连不上/超时）不算问题，但要能用 undetectedProbes 报「未探测」', () => {
  // 部署时目标服务可能还没起来：拿这个挡住上线等于把「没探到」当成「泄露了」。
  assert.deepEqual(auditProbes([probe('/api/.env', null)]), [])
  // 但也不能装成成功：未探测的路径必须能被如实列出来。
  assert.deepEqual(undetectedProbes([probe('/api/.env', null), probe('/api/mcp', 404)]), ['/api/.env'])
})

test('auditProbes：多条 200 全部列出，不能只报第一条', () => {
  const problems = auditProbes([
    probe('/api/.env', 200),
    probe('/api/.git/config', 200),
    probe('/api/v1/version', 200),
    probe('/api/mcp', 404),
  ])
  assert.equal(problems.length, 3)
  assert.ok(problems.some((line) => line.includes('/api/.env')))
  assert.ok(problems.some((line) => line.includes('/api/.git/config')))
  assert.ok(problems.some((line) => line.includes('/api/v1/version')))
  assert.ok(!problems.some((line) => line.includes('/api/mcp')))
})

test('parseProbeStatus：只认三位合法状态码，空串/000/非数字都记未探测', () => {
  assert.equal(parseProbeStatus('200'), 200)
  assert.equal(parseProbeStatus(' 404\n'), 404)
  // curl 连不上时打印 000，空输出也可能出现：这些必须变成 null，
  // 否则「没探到」会被伪装成「探测通过了」。
  assert.equal(parseProbeStatus('000'), null)
  assert.equal(parseProbeStatus(''), null)
  assert.equal(parseProbeStatus('abc'), null)
  assert.equal(parseProbeStatus('20'), null)
  assert.equal(parseProbeStatus('2000'), null)
})

test('敏感路径探测发现 200：拒绝切换并列出所有可访问路径', async () => {
  const harness = setup({
    probeStatus: (path) => (path === '/api/.env' || path === '/api/v1/targets' ? 200 : 404),
  })
  try {
    const result = await run(harness)
    assert.equal(result.ok, false)
    // 失败发生在切换之前：线上还是旧版本，不需要也不应该回滚。
    assert.equal(result.rolledBack, false)
    assert.equal(result.phase, 'verify')
    assert.match(result.failure ?? '', /敏感路径探测/)
    assert.match(result.failure ?? '', /\/api\/\.env/)
    assert.match(result.failure ?? '', /\/api\/v1\/targets/)
    assert.equal(called(harness, 'remote-switch.sh'), false)
    assert.equal(called(harness, 'remote-rollback.sh'), false)
    assert.equal(readFileSync(harness.releaseFile, 'utf8').trim(), PREV)
  } finally {
    harness.cleanup()
  }
})

test('敏感路径探测：12 条路径都真探、打的是本机端口、只取状态码', async () => {
  const harness = setup()
  try {
    const result = await run(harness)
    assert.equal(result.ok, true, result.failure ?? '')
    const curls = harness.calls.filter((call) => call.command === 'curl')
    assert.equal(curls.length, 12)
    for (const call of curls) {
      assert.deepEqual(call.args.slice(0, 6), ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time'])
      assert.equal(call.args[6], '5')
      assert.ok(String(call.args[7]).startsWith('http://127.0.0.1:3001/api/'))
    }
    assert.ok(called(harness, 'remote-switch.sh'))
  } finally {
    harness.cleanup()
  }
})

test('敏感路径全部探不到（连不上）：拒绝上线 —— 失明的守卫比没有守卫更危险', async () => {
  const harness = setup({ probeStatus: () => null })
  try {
    const result = await run(harness)
    // 单条探不到可以容忍（服务偶发抖动），但**全部**探不到意味着探测本身坏了：
    // base URL 端口写错、部署机没 curl、127.0.0.1 上没有监听。
    // 此时若放行，门禁会一路绿着却什么都没看 —— 给出的是虚假保证，必须拒绝。
    assert.equal(result.ok, false, '全部未探测必须拦下，不能拿「没探到」当「安全」')
    assert.equal(result.phase, 'verify')
    assert.match(result.failure ?? '', /全部未探测到/)
    assert.equal(called(harness, 'remote-switch.sh'), false, '被拦下时绝不能切换')
  } finally {
    harness.cleanup()
  }
})

test('敏感路径部分探不到：只记日志，仍照常上线（不拿偶发抖动挡部署）', async () => {
  // 第一条连不上、其余正常 404：这是「目标服务刚好抖了一下」，不该拦。
  let seen = 0
  const harness = setup({ probeStatus: () => (seen++ === 0 ? null : 404) })
  try {
    const result = await run(harness)
    assert.equal(result.ok, true, result.failure ?? '')
    assert.ok(called(harness, 'remote-switch.sh'))
  } finally {
    harness.cleanup()
  }
})
