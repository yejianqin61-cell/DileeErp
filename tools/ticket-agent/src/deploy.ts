/**
 * 自主部署：把「推送 GitHub → 构建 → 测试 → 迁移检查 → 切换 → 核验 → 回滚」固化成一条腿。
 *
 * 为什么不重写部署流程：生产部署标准已经存在
 * （.agent/deployment/server-incremental-deployment-standard.md），
 * 并固化成 scripts/deploy/remote-*.sh。这里只做编排与判定，部署细节仍然只有一份实现。
 *
 * 为什么先推 GitHub 再部署：线上跑的代码必须能在 GitHub 找到对应提交；
 * 否则回滚、比对、追责都没有锚点。推送失败就中止，不继续花 20 分钟构建。
 *
 * 为什么有未应用迁移就停：用户 2026-11-13 定的唯一硬黑名单是「不准动生产库」。
 * 迁移是 DDL，必须人工执行；这里只核对迁移数，不自动跑。
 *
 * 为什么失败要自动回滚：用户 2026-11-13 拍板「全自动上线失败自动回滚」。
 * 备份只有一份，回滚也只有一次机会，所以回滚失败要大声报出来，不能假装成功。
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import { RUN_TAG_ENV, sweepRun } from './run-janitor.ts'

/** 服务器上构建/部署用的 PATH。刻意不含 /opt/node24：部署标准一直用系统 node（v22）。 */
export const DEFAULT_DEPLOY_PATH =
  '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

export type DeployPhase =
  | 'preflight'
  | 'push'
  | 'pack'
  | 'build'
  | 'test'
  | 'migrate'
  | 'switch'
  | 'verify'
  | 'edge'
  | 'done'
  | 'rollback'
  | 'rolled-back'
  | 'failed'

export interface CommandInput {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd?: string
  readonly env?: Record<string, string>
  readonly timeoutMs?: number
  /** 每收到一行 stdout 回调一次，用于把构建/测试进度透出去。 */
  readonly onLine?: (line: string) => void
  /**
   * 是否注入 DILEE_RUN_ID 清理标记。默认 true。
   *
   * 调 `pm2 start` 的命令必须传 false：PM2 启动的进程会继承这个标记，
   * 机器人下次启动清场时会把生产应用当成残留进程杀掉（2026-11-16 真实事故）。
   */
  readonly keepRunTag?: boolean
}

export interface CommandResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  /**
   * 流式输出期间抓到的**失败行**（测试门禁用）。
   *
   * 为什么必须边读边抓（2026-11-30 真实教训）：`stdout` 只保留最后 64KB，
   * 而 `node --test` 跑 460 个用例的 TAP 输出远超这个量 —— 失败行 `not ok 43`
   * 落在中段，等命令结束后再从 `stdout` 里找，它早就被截掉了。
   * 当时的表现是门禁红了两轮却只说得出「退出码 1」，谁也看不出是哪条用例，
   * 只能靠人在服务器上手工重跑才定位到 `audit-columns-coverage`。
   *
   * 所以这里在**每一行到达时**就判一次，命中的存进这个数组。
   * 它和 `stdout` 的截断策略解耦：内存里最多留 `failureLimit` 条，不会被刷爆。
   */
  readonly failureLines?: readonly string[]
  /** 命中的失败行总数（`failureLines` 可能只留了前几条）。 */
  readonly failureCount?: number
}

export type CommandRunner = (input: CommandInput) => Promise<CommandResult>

export interface DeployTimeouts {
  gitMs: number
  packMs: number
  buildMs: number
  testMs: number
  migrateMs: number
  switchMs: number
  verifyMs: number
  edgeMs: number
  rollbackMs: number
}

export interface DeployConfig {
  /** Agent 工作区（git 仓库）。 */
  repoPath: string
  /** /opt/dilee。 */
  rootDir: string
  /** /opt/dilee/app。 */
  appDir: string
  /** 临时工作目录，放部署脚本与日志。 */
  workDir: string
  /** 发布包路径。 */
  archivePath: string
  /** 部署审计记录目录。 */
  recordsDir: string
  /** remote-build 写出暂存目录的 env 文件，默认 /tmp/dilee-staging.env。测试可覆盖。 */
  stagingEnvPath?: string
  /**
   * 复用已构建好的候选目录（只重跑测试门禁/切换）。默认 null。
   * 用途：测试门禁因环境问题失败、修完后不想再花十几分钟重建。
   * 会校验目录里的 RELEASE_VERSION 与 HEAD 一致，不一致直接拒绝。
   */
  reuseStaging?: string | null
  gitRemote: string
  gitBranch: string
  keepBackups: number
  requirePush: boolean
  skipTests: boolean
  minFreeGb: number
  /**
   * 部署必须是「站在主干上」的。为空表示不校验（测试与本地用）。
   *
   * 2026-11-23 加了工单分支：正常流程是「run 成功 → 合入主干 → 再部署」。
   * 若此时 HEAD 还停在 `ticket/T-00XX` 上，说明该单没收尾成功，
   * 部署上去的就是半成品 —— 宁可拒绝。
   */
  mainBranch?: string
  /**
   * 敏感路径探针的 base URL，默认本机 API 端口。
   *
   * 为什么是可选且默认 127.0.0.1：部署机就是 API 所在机，打本机最稳，
   * 也不依赖 DNS/证书；测试里再覆盖成假地址。可选是为了不改动现有调用方。
   */
  probeBaseUrl?: string
  timeouts: DeployTimeouts
  /** 子进程 PATH 覆盖，测试用。 */
  path?: string
  /** 注入用：替换真实命令执行。 */
  runner?: CommandRunner
  now?: () => Date
  log?: (line: string) => void
}

export interface DeployResult {
  ok: boolean
  /** 是否推送到了 GitHub（或本来就没有可推的提交）。 */
  pushed: boolean
  /** 是否执行过自动回滚。 */
  rolledBack: boolean
  release: string
  previousVersion: string
  backupDir: string | null
  phase: DeployPhase
  failure: string | null
  /** 非致命问题（例如边缘探针失败：应用已上线，但上传体积核验没过）。 */
  warning: string | null
  startedAt: string
  finishedAt: string
  durationMs: number
}

export interface DeployHooks {
  onPhase?: (phase: DeployPhase, message: string) => void
  /** 构建/测试输出行。已经由部署脚本写日志文件，这里只适合做少量透传。 */
  onLine?: (phase: DeployPhase, line: string) => void
}

export interface DeployInput {
  config: DeployConfig
  hooks?: DeployHooks
}

/** 部署失败。phase 是失败发生的阶段，用于决定是否回滚。 */
export class DeployFailure extends Error {
  readonly phase: DeployPhase

  constructor(phase: DeployPhase, message: string) {
    super(message)
    this.name = 'DeployFailure'
    this.phase = phase
  }
}

/** 默认超时。构建实测约 10–11 分钟，测试门禁约 8–12 分钟，留足余量。 */
export function defaultDeployTimeouts(): DeployTimeouts {
  return {
    gitMs: 2 * 60 * 1000,
    packMs: 3 * 60 * 1000,
    buildMs: 40 * 60 * 1000,
    testMs: 30 * 60 * 1000,
    migrateMs: 5 * 60 * 1000,
    switchMs: 10 * 60 * 1000,
    verifyMs: 3 * 60 * 1000,
    edgeMs: 6 * 60 * 1000,
    rollbackMs: 6 * 60 * 1000,
  }
}

/**
 * 真实命令执行器。
 *
 * 超时后先杀进程组，再按 DILEE_RUN_ID 标记扫 /proc 清理孙进程 ——
 * 与 harness-runner 同一个教训：npm/next 会 setsid，`kill(-pid)` 够不着。
 */
export function createCommandRunner(options: { tag?: string; baseEnv?: NodeJS.ProcessEnv } = {}): CommandRunner {
  return (input) => {
    const tag = options.tag ?? `deploy-${randomUUID()}`
    const timeoutMs = input.timeoutMs ?? 10 * 60 * 1000
    return new Promise<CommandResult>((resolve) => {
      let settled = false
      let stdout = ''
      let stderr = ''
      let buffer = ''
      let timedOut = false
      // 失败行在流式阶段就抓走：`stdout` 会被截断，这些不能跟着被截。
      const failureLines: string[] = []
      let failureCount = 0

      const finish = (code: number): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ code, stdout, stderr, failureLines, failureCount })
      }

      const child = spawn(input.command, [...input.args], {
        cwd: input.cwd,
        env: {
          ...process.env,
          ...options.baseEnv,
          PATH: DEFAULT_DEPLOY_PATH,
          // 调 pm2 start 的命令不能带标记：否则 PM2 托管的 api/web 会继承它，
          // 机器人下次启动清场时把它们当残留杀掉（2026-11-16 真实事故）。
          ...(input.keepRunTag === false ? {} : { [RUN_TAG_ENV]: tag }),
          ...input.env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      })

      const timer = setTimeout(() => {
        timedOut = true
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
        } catch {
          try {
            child.kill('SIGKILL')
          } catch {
            // 已经退出
          }
        }
        // keepRunTag=false 的命令没有标记，扫不到东西；跳过即可。
        if (input.keepRunTag === false) return
        try {
          sweepRun(tag)
        } catch {
          // 清理失败由下次启动清场兜住
        }
      }, timeoutMs)

      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        // 只留最后 64KB：测试输出可能几千行，保留全量没有意义。
        stdout = (stdout + chunk).slice(-64 * 1024)
        buffer += chunk
        let newline = buffer.indexOf('\n')
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          // 边读边判：这一行是不是失败行？只留前若干条，避免长输出把内存吃满。
          if (isFailureLine(line)) {
            failureCount += 1
            if (failureLines.length < FAILURE_LINE_LIMIT) failureLines.push(line.trim().slice(0, 400))
          }
          try {
            input.onLine?.(line)
          } catch {
            // 回调失败不影响命令
          }
          newline = buffer.indexOf('\n')
        }
      })

      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk: string) => {
        stderr = (stderr + chunk).slice(-32 * 1024)
      })

      child.on('error', (error) => {
        stderr = `${stderr}\n${error.message}`.trim()
        finish(-1)
      })

      child.on('close', (code) => {
        if (timedOut) {
          stderr = `${stderr}\n[deploy] 命令超过 ${methodLabel(timeoutMs)}未结束，已杀进程组`.trim()
          finish(124)
          return
        }
        finish(code ?? -1)
      })
    })
  }
}

function methodLabel(ms: number): string {
  const minutes = Math.round(ms / 60000)
  return `${minutes} 分钟`
}

/** 最多留几条失败行。够看清是哪几条用例红了，又不会被一个全红套件刷爆内存。 */
export const FAILURE_LINE_LIMIT = 12

/**
 * 判断一行是不是「测试失败」的标志行。
 *
 * 认这几种（覆盖仓库里三套测试框架）：
 *   - `node --test`（TAP）：`not ok 43 - 用例名`、`  not ok 1 - ...`
 *   - vitest：` FAIL  path > suite > case`、`× 用例名`
 *   - tsc：`src/x.ts(3,1): error TS2322`
 *
 * 抽成独立纯函数是为了能直接单测：这条判断错了，门禁就又会「红了但说不出哪里红」。
 */
export function isFailureLine(line: string): boolean {
  const text = line.replace(/\u001b\[[0-9;]*m/g, '')
  if (/^\s*not ok \d+/.test(text)) return true
  if (/^\s*(FAIL|×|✗)\s/.test(text)) return true
  if (/^\s*\S*\.(ts|tsx|mjs|cjs|js)\(\d+,\d+\):\s*error TS\d+/.test(text)) return true
  return false
}

/**
 * 部署门禁要探测的敏感路径（2026-11-30：线上日志里真的出现过这些扫描）。
 *
 * 为什么部署时还要再探一遍：现在它们全是 404，但这个「安全」靠的是
 * 「Nest 里没有这条路由」这一个前提。前提一旦被别的配置打破
 * （nginx 把 /api/ 当静态目录、某个中间件把 `/.env` 当文件吐出来），
 * 泄露就发生在切换那一刻，而日志里的历史 404 只会给人事后错觉。
 * 所以宁可这次不上线，也不上会把 .env 吐出去的那一版。
 */
export const SENSITIVE_PROBE_PATHS = [
  '/api/.env', '/api/.git/config', '/api/mcp', '/api/datasources',
  '/api/postman.json', '/api/v1/targets', '/api/v1/status/flags',
  '/api/requestlogs', '/api/frontend/settings', '/api/v1/status/config',
  '/api/v1/canal/config/1/1', '/api/v1/version',
] as const

/** 一条探测结果。`status === null` 表示没探到（连不上/超时/输出不是状态码）。 */
export interface ProbeOutcome {
  readonly path: string
  readonly status: number | null
}

/**
 * 探针默认打本机 API 端口。
 *
 * 为什么不打生产公网域名：部署机就是 API 所在机，127.0.0.1 不依赖 DNS、
 * 证书、机房防火墙，探到的就是「即将被切上去的那个进程/这层 nginx」，
 * 少一个会偶发失败的外界变量。
 */
export const DEFAULT_PROBE_BASE_URL = 'http://127.0.0.1:3001'

/** 单个探针的子进程超时。curl 自己 `--max-time 5`，这里只给进程退出留余量。 */
export const PROBE_TIMEOUT_MS = 20_000

/**
 * 从 `curl -w '%{http_code}'` 的输出里读状态码。
 *
 * 为什么不用 `Number(stdout)`：`Number('')` 是 0、`Number('abc')` 是 NaN，
 * 前者会把「根本没输出」伪装成一个合法状态码，于是连接失败被说成
 * 「状态 0，安全」—— 这正是「拿没探到当好结果」的谎报。只认三位数字，
 * 且必须落在 HTTP 状态码的合法区间（curl 连不上时打印的 `000` 因此记 null）。
 */
export function parseProbeStatus(stdout: string): number | null {
  const text = stdout.trim()
  if (!/^\d{3}$/.test(text)) return null
  const code = Number(text)
  return code >= 100 && code <= 599 ? code : null
}

/**
 * 把探测结果翻译成问题列表；空数组 = 全部安全。
 *
 * 判定规则（每条都对应一种「会不会漏/会不会误挡」）：
 * - 200：唯一能确定「这个路径取得到了内容」的状态。扫描器要的就是它，必须挡。
 * - 401/403：要认证才给看，文件内容没出去，安全。挡在这里会让「给 API 补鉴权」也上不了线。
 * - 404：没有这条路由（当前线上就是它），安全。
 * - 3xx：重定向本身不返回文件内容，安全（curl 没跟跳转，跳过去之后的页面另有路由管）。
 * - 5xx：服务端自己出错，没有正常返回内容，安全。
 * - null（连接失败/超时/读不到状态码）：**不算问题**。部署时目标服务可能还没起来，
 *   拿它挡住上线等于把「没探到」当成「泄露了」；但也不能装成成功 ——
 *   调用方要用 `undetectedProbes()` 把它如实记为「未探测」。
 */
export function auditProbes(outcomes: readonly ProbeOutcome[]): string[] {
  return outcomes
    .filter((outcome) => outcome.status === 200)
    .map((outcome) => `敏感路径可访问：${outcome.path} 返回 200`)
}

/**
 * 没探到的路径（`status === null`），用于日志与警告里如实交代。
 *
 * 单独一个函数而不是塞进 auditProbes：问题列表必须保持「非空 = 挡住上线」的语义，
 * 把「未探测」混进去会让调用方在部署机没起来时也拒绝上线。
 */
export function undetectedProbes(outcomes: readonly ProbeOutcome[]): string[] {
  return outcomes.filter((outcome) => outcome.status === null).map((outcome) => outcome.path)
}

function readTrim(path: string): string | null {
  try {
    const text = readFileSync(path, 'utf8').trim()
    return text.length === 0 ? null : text
  } catch {
    return null
  }
}

export function shortVersion(version: string | null): string {
  return version === null || version.length === 0 ? '(unknown)' : version.slice(0, 8)
}

/** 数仓库里的迁移目录。升级/回退判断都靠它。 */
export function countMigrationDirs(dir: string): number {
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length
}

function tail(result: CommandResult, lines = 8): string {
  const text = `${result.stderr}\n${result.stdout}`.trim()
  if (text.length === 0) return `退出码 ${result.code}`
  return text.split('\n').slice(-lines).join(' | ')
}

/**
 * 从门禁输出里把「哪一条测试红了」挑出来，放在报错的最前面。
 *
 * 为什么需要（2026-11-24）：T-0028 的门禁连续失败三次，群里看到的都是一屏
 * 「✓ ... ✓ ...」加最后一行的 `Test Files 1 failed`。失败的那条
 * （`testid-pages.test.ts` 的「没有未登记的页面」）被压在几百行 ✓ 中间，
 * 于是三次重试都像同一个说不清的怪问题。**报错要指向那一行，而不是指向整个套件。**
 *
 * 认这几种标记，够覆盖 vitest 与 node:test：
 *   - vitest：` FAIL  path > suite > case`、`AssertionError: ...`
 *   - node:test：`not ok N - 名字`、`# Subtest: ...`
 *   - tsc/vitest 通用：`error TS####`、`× 名字`
 */
export function pickGateFailures(output: string, limit = 6): string[] {
  const lines = output.split('\n').map((line) => line.replace(/\u001b\[[0-9;]*m/g, '').trimEnd())
  const picked: string[] = []
  const push = (line: string): void => {
    if (line.length === 0) return
    if (picked.includes(line)) return
    picked.push(line.length > 240 ? `${line.slice(0, 240)}…` : line)
  }
  for (const line of lines) {
    if (/^\s*(FAIL|×|✗)\s/.test(line)) push(line.trim())
    else if (/^\s*not ok \d+ - /.test(line)) push(line.trim())
    else if (/AssertionError|Expected:|Received:/.test(line) && picked.length > 0) push(line.trim())
    else if (/^\s*(src|apps|test)\/.*error TS\d+/.test(line)) push(line.trim())
    if (picked.length >= limit) break
  }
  return picked
}

interface DeployState {
  phase: DeployPhase
  release: string
  previousVersion: string
  backupDir: string | null
  pushed: boolean
  rolledBack: boolean
  switched: boolean
  warning: string | null
}

/**
 * 跑一次完整部署。
 *
 * 返回值而不是抛异常：调用方（Coordinator）无论如何都要把结果写回工单与飞书，
 * 用返回值能让「失败也要有结果」变成类型层面的事实。
 */
export async function runDeploy(input: DeployInput): Promise<DeployResult> {
  const config = input.config
  const hooks = input.hooks ?? {}
  const runner = config.runner ?? createCommandRunner()
  const now = config.now ?? (() => new Date())
  const log = config.log ?? ((line) => console.log(line))
  const path = config.path ?? DEFAULT_DEPLOY_PATH
  const startedAt = now()
  const state: DeployState = {
    phase: 'preflight',
    release: '',
    previousVersion: '',
    backupDir: null,
    pushed: false,
    rolledBack: false,
    switched: false,
    warning: null,
  }

  const elapsed = (): number => now().getTime() - startedAt.getTime()

  const emit = (phase: DeployPhase, message: string): void => {
    state.phase = phase
    log(`[deploy] ${phase} +${Math.round(elapsed() / 1000)}s ${message}`)
    try {
      hooks.onPhase?.(phase, message)
    } catch {
      // 上报失败不影响部署
    }
  }

  /** 执行命令，失败即抛 DeployFailure。 */
  const must = async (
    phase: DeployPhase,
    command: string,
    args: readonly string[],
    options: { cwd?: string; env?: Record<string, string>; timeoutMs: number; onLine?: (line: string) => void } = {
      timeoutMs: 60_000,
    },
  ): Promise<CommandResult> => {
    const result = await runner({
      command,
      args,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: { PATH: path, DILEE_ROOT: config.rootDir, ...(options.env ?? {}) },
      timeoutMs: options.timeoutMs,
      ...(options.onLine === undefined ? {} : { onLine: options.onLine }),
    })
    if (result.code !== 0) {
      throw new DeployFailure(phase, `${command} ${args.join(' ')} 失败（退出码 ${result.code}）：${tail(result)}`)
    }
    return result
  }

  /** 只读命令，失败返回 null 而不是抛错（例如迁移状态读不到时给更准的错误）。 */
  const probe = async (
    command: string,
    args: readonly string[],
    timeoutMs = 60_000,
    cwd?: string,
  ): Promise<CommandResult> => {
    return await runner({
      command,
      args,
      ...(cwd === undefined ? {} : { cwd }),
      env: { PATH: path, DILEE_ROOT: config.rootDir },
      timeoutMs,
    })
  }

  const readPgCount = async (sql: string): Promise<number | null> => {
    const result = await probe(
      'sudo',
      ['-n', 'docker', 'exec', 'app-postgres-1', 'psql', '-U', 'dilee', '-d', 'dilee_erp', '-tAc', sql],
      60_000,
    )
    if (result.code !== 0) return null
    const value = Number(result.stdout.trim())
    return Number.isFinite(value) ? value : null
  }

  const readDiskFreeKb = async (): Promise<number | null> => {
    const result = await probe('df', ['-Pk', '/'], 30_000)
    if (result.code !== 0) return null
    const line = result.stdout.trim().split('\n').at(-1) ?? ''
    const available = Number(line.split(/\s+/)[3])
    return Number.isFinite(available) ? available : null
  }

  const readErrlogLines = async (): Promise<number> => {
    const result = await probe('bash', ['-lc', 'wc -l < /home/ubuntu/.pm2/logs/dilee-api-error.log'], 30_000)
    const value = Number(result.stdout.trim())
    return Number.isFinite(value) ? value : 0
  }

  const stagingDir = (): string | null => {
    const envPath = config.stagingEnvPath ?? '/tmp/dilee-staging.env'
    const content = readTrim(envPath)
    if (content === null) return null
    const match = /^STAGING=(.+)$/m.exec(content)
    return match === null ? null : match[1].trim()
  }

  const liveVersion = (): string | null => readTrim(join(config.appDir, 'RELEASE_VERSION'))

  const writeRecord = (result: DeployResult): void => {
    try {
      mkdirSync(config.recordsDir, { recursive: true })
      const name = `deploy-${result.startedAt.replace(/[:.]/g, '-')}.json`
      writeFileSync(join(config.recordsDir, name), `${JSON.stringify(result, null, 2)}\n`, 'utf8')
    } catch (error) {
      log(`[deploy] 写审计记录失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const rollback = async (reason: string): Promise<boolean> => {
    emit('rollback', `自动回滚（原因：${reason}）`)
    const result = await runner({
      command: 'bash',
      args: [join(config.workDir, 'remote-rollback.sh')],
      env: { PATH: path, DILEE_ROOT: config.rootDir },
      timeoutMs: config.timeouts.rollbackMs,
    })
    const ok = result.code === 0 && result.stdout.includes('ROLLBACK_OK')
    if (ok) {
      state.rolledBack = true
      emit('rolled-back', `已回滚到 ${shortVersion(liveVersion())}`)
    } else {
      log(`[deploy] 回滚失败：${tail(result)}`)
    }
    return ok
  }

  const finishFailure = async (error: unknown): Promise<DeployResult> => {
    const message = error instanceof Error ? error.message : String(error)
    const failedPhase = state.phase
    let rollbackNote = ''
    if (state.switched && !state.rolledBack) {
      const ok = await rollback(message)
      rollbackNote = ok
        ? '（已自动回滚）'
        : '（自动回滚失败！需要人工按标准 §回滚 处理）'
    }
    const finishedAt = now()
    const result: DeployResult = {
      ok: false,
      pushed: state.pushed,
      rolledBack: state.rolledBack,
      release: state.release,
      previousVersion: state.previousVersion,
      backupDir: state.backupDir,
      phase: state.rolledBack ? 'rolled-back' : failedPhase,
      failure: `${message}${rollbackNote}`,
      warning: state.warning,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    }
    log(`[deploy] 失败：${result.failure}`)
    try {
      hooks.onPhase?.(result.phase, result.failure ?? '部署失败')
    } catch {
      // ignore
    }
    writeRecord(result)
    return result
  }

  try {
    // ───────────────────────── 1. 预检 ─────────────────────────
    emit('preflight', '预检：工作区、基线、迁移、磁盘')
    const status = await must('preflight', 'git', ['status', '--porcelain'], {
      cwd: config.repoPath,
      timeoutMs: config.timeouts.gitMs,
    })
    if (status.stdout.trim().length > 0) {
      throw new DeployFailure(
        'preflight',
        `工作区有未提交改动，拒绝部署：${status.stdout.trim().split('\n').slice(0, 5).join(' / ')}`,
      )
    }

    // 必须站在主干上：停在工单分支等于该单没收尾成功，部署上去就是半成品。
    if (config.mainBranch !== undefined) {
      const branch = await probe('git', ['rev-parse', '--abbrev-ref', 'HEAD'], config.timeouts.gitMs, config.repoPath)
      const current = branch.stdout.trim()
      if (branch.code === 0 && current.length > 0 && current !== config.mainBranch) {
        throw new DeployFailure(
          'preflight',
          `当前在分支 ${current} 上，不是主干 ${config.mainBranch}。工单分支未合入，拒绝部署半成品。`,
        )
      }
    }

    state.release = (
      await must('preflight', 'git', ['rev-parse', 'HEAD'], { cwd: config.repoPath, timeoutMs: config.timeouts.gitMs })
    ).stdout.trim()
    if (!/^[0-9a-f]{40}$/.test(state.release)) {
      throw new DeployFailure('preflight', `读不到有效 HEAD：${state.release}`)
    }

    const live = liveVersion()
    if (live === null) throw new DeployFailure('preflight', `读不到线上版本：${config.appDir}/RELEASE_VERSION`)
    state.previousVersion = live

    if (live !== state.release) {
      const ancestor = await probe(
        'git',
        ['merge-base', '--is-ancestor', live, 'HEAD'],
        config.timeouts.gitMs,
        config.repoPath,
      )
      if (ancestor.code !== 0) {
        throw new DeployFailure(
          'preflight',
          `线上版本 ${shortVersion(live)} 不是当前 HEAD 的祖先（工作区基线落后于线上）。先把工作区同步到线上版本，再部署。`,
        )
      }
    }

    const repoMigrations = countMigrationDirs(join(config.repoPath, 'apps/api/prisma/migrations'))
    const appliedMigrations = await readPgCount(
      'select count(*) from _prisma_migrations where finished_at is not null and rolled_back_at is null',
    )
    if (appliedMigrations === null) {
      throw new DeployFailure('preflight', '读不到生产库迁移状态（docker/psql 不可用），拒绝部署')
    }
    const failedMigrations = await readPgCount(
      'select count(*) from _prisma_migrations where finished_at is null and rolled_back_at is null',
    )
    if (failedMigrations === null) {
      throw new DeployFailure('preflight', '读不到生产库失败迁移数，拒绝部署')
    }
    if (failedMigrations > 0) {
      throw new DeployFailure(
        'preflight',
        `生产库存在 ${failedMigrations} 条失败迁移（finished_at IS NULL），需先人工 migrate resolve；按黑名单不自动处理`,
      )
    }
    if (repoMigrations > appliedMigrations) {
      throw new DeployFailure(
        'preflight',
        `仓库有 ${repoMigrations} 个迁移、生产库已应用 ${appliedMigrations} 个：有 ${repoMigrations - appliedMigrations} 个未应用迁移。` +
          '按「不准动生产库」黑名单，不自动执行迁移，请人工处理后再部署。',
      )
    }

    const freeKb = await readDiskFreeKb()
    if (freeKb === null) throw new DeployFailure('preflight', '读不到磁盘可用空间')
    if (freeKb < config.minFreeGb * 1024 * 1024) {
      throw new DeployFailure('preflight', `磁盘可用 ${Math.round(freeKb / 1024)} MB < ${config.minFreeGb} GB，拒绝部署`)
    }

    const packScript = join(config.repoPath, 'scripts/agent/agent-pack.sh')
    if (!existsSync(packScript)) throw new DeployFailure('preflight', `缺少打包脚本：${packScript}`)
    const deployScripts = join(config.repoPath, 'scripts/deploy')
    if (!existsSync(deployScripts)) throw new DeployFailure('preflight', `缺少部署脚本目录：${deployScripts}`)

    log(
      `[deploy] release=${shortVersion(state.release)} previous=${shortVersion(live)} ` +
        `migrations=${repoMigrations}/${appliedMigrations} free=${Math.round(freeKb / 1024)}MB`,
    )

    // ───────────────────────── 2. 推送 GitHub ─────────────────────────
    if (config.requirePush) {
      emit('push', '推送 GitHub')
      const fetch = await runner({
        command: 'git',
        args: ['fetch', config.gitRemote, config.gitBranch],
        cwd: config.repoPath,
        env: { PATH: path },
        timeoutMs: config.timeouts.gitMs,
      })
      if (fetch.code !== 0) {
        throw new DeployFailure('push', `git fetch ${config.gitRemote} 失败（检查网络/远端地址）：${tail(fetch)}`)
      }
      const remoteRef = `${config.gitRemote}/${config.gitBranch}`
      const remoteHeadResult = await probe('git', ['rev-parse', remoteRef], config.timeouts.gitMs, config.repoPath)
      if (remoteHeadResult.code !== 0) {
        throw new DeployFailure('push', `读不到远端分支 ${remoteRef}`)
      }
      const remoteHead = remoteHeadResult.stdout.trim()
      const isAncestor = async (sha: string): Promise<boolean> => {
        const result = await probe(
          'git',
          ['merge-base', '--is-ancestor', sha, 'HEAD'],
          config.timeouts.gitMs,
          config.repoPath,
        )
        return result.code === 0
      }
      if (remoteHead.length > 0 && !(await isAncestor(remoteHead))) {
        // 远端有本地没有的提交（典型：文档提交从别的机器直接推了 main），
        // 本地 HEAD 推到 main 不是快进。
        //
        // 旧行为是直接拒绝并回一句「先同步仓库再部署」——人到场当然会 `git pull`，
        // 但机器人没有这个动作，只能卡死等人（2026-11-17 真实卡住一次）。
        // 现在自己同步：本地只落后就快进；本地有提交就 rebase 到远端之上（失败可原子回退）。
        const behindOnly = await probe(
          'git',
          ['merge-base', '--is-ancestor', 'HEAD', remoteHead],
          config.timeouts.gitMs,
          config.repoPath,
        )
        const syncArgs = behindOnly.code === 0 ? ['merge', '--ff-only', remoteRef] : ['rebase', remoteRef]
        emit('push', '推送 GitHub（先同步远端）')
        log(
          `[deploy] 远端 ${remoteRef}=${shortVersion(remoteHead)} 不在 HEAD 历史里，` +
            `执行 git ${syncArgs.join(' ')}`,
        )
        const sync = await runner({
          command: 'git',
          args: syncArgs,
          cwd: config.repoPath,
          env: { PATH: path },
          timeoutMs: config.timeouts.gitMs,
        })
        if (sync.code !== 0) {
          if (syncArgs[0] === 'rebase') {
            const abort = await runner({
              command: 'git',
              args: ['rebase', '--abort'],
              cwd: config.repoPath,
              env: { PATH: path },
              timeoutMs: config.timeouts.gitMs,
            })
            log(`[deploy] 同步失败，已回退 rebase（exit ${abort.code}）`)
          }
          throw new DeployFailure(
            'push',
            `同步 ${remoteRef} 失败（本地提交与远端 ${config.gitBranch} 冲突，需人工解决后再部署）：${tail(sync)}`,
          )
        }
        const headAfterSync = await probe('git', ['rev-parse', 'HEAD'], config.timeouts.gitMs, config.repoPath)
        const syncedRelease = headAfterSync.stdout.trim()
        if (/^[0-9a-f]{40}$/.test(syncedRelease)) {
          log(`[deploy] 仓库已同步，release ${shortVersion(state.release)} -> ${shortVersion(syncedRelease)}`)
          state.release = syncedRelease
        }
        if (!(await isAncestor(remoteHead))) {
          throw new DeployFailure(
            'push',
            `同步后远端 ${config.gitBranch} 仍不是 HEAD 的祖先（远端 ${shortVersion(remoteHead)}），拒绝强推。`,
          )
        }
      }
      const push = await runner({
        command: 'git',
        args: ['push', config.gitRemote, `HEAD:refs/heads/${config.gitBranch}`],
        cwd: config.repoPath,
        env: { PATH: path },
        timeoutMs: config.timeouts.gitMs,
      })
      if (push.code !== 0) {
        throw new DeployFailure(
          'push',
          `git push 失败（服务器 GitHub 凭据未配置或没有写权限？）：${tail(push)}`,
        )
      }
      state.pushed = true
      log(`[deploy] pushed ${shortVersion(state.release)} -> ${config.gitRemote}/${config.gitBranch}`)
    } else {
      log('[deploy] requirePush=false，跳过 GitHub 推送')
    }

    // ───────────────────────── 3. 打包 ─────────────────────────
    emit('pack', '准备部署工作目录')
    rmSync(config.workDir, { recursive: true, force: true })
    mkdirSync(config.workDir, { recursive: true })
    for (const name of readdirSync(deployScripts)) {
      // `.conf` 也要带走：边缘探针在**切换之后**跑，那时 staging 目录已经被提升成 app，
      // 原路径不存在；固定用 workDir 里的副本，别依赖 staging 还在原地。
      if (name.endsWith('.sh') || name.endsWith('.conf')) {
        cpSync(join(deployScripts, name), join(config.workDir, name))
      }
    }

    let staging: string
    if (config.reuseStaging !== undefined && config.reuseStaging !== null && config.reuseStaging.length > 0) {
      // 复用已构建好的候选目录：只重跑门禁，不再花十几分钟重建。
      emit('build', `复用候选目录（跳过打包与构建）：${config.reuseStaging}`)
      const versionInStaging = readTrim(join(config.reuseStaging, 'RELEASE_VERSION'))
      if (versionInStaging !== state.release) {
        throw new DeployFailure(
          'build',
          `复用目录版本不符：${config.reuseStaging} 是 ${shortVersion(versionInStaging)}，HEAD 是 ${shortVersion(state.release)}`,
        )
      }
      if (!existsSync(join(config.reuseStaging, 'package.json'))) {
        throw new DeployFailure('build', `复用目录缺少 package.json：${config.reuseStaging}`)
      }
      staging = config.reuseStaging
    } else {
      const pack = await must(
        'pack',
        'bash',
        [packScript, config.repoPath, 'HEAD', config.archivePath],
        { timeoutMs: config.timeouts.packMs },
      )
      if (!pack.stdout.includes('PACK_OK')) {
        throw new DeployFailure('pack', '打包未输出 PACK_OK')
      }
      let archiveSize = 0
      try {
        archiveSize = statSync(config.archivePath).size
      } catch {
        archiveSize = 0
      }
      if (archiveSize < 1024 * 1024) {
        throw new DeployFailure('pack', `发布包异常小（${archiveSize} 字节）`)
      }
      log(`[deploy] archive=${Math.round(archiveSize / 1024 / 1024)}MB`)

      // ───────────────────────── 4. 构建 ─────────────────────────
      emit('build', '服务器构建（npm ci + prisma generate + api/web build）')
      const build = await must('build', 'bash', [join(config.workDir, 'remote-build.sh')], {
        cwd: config.workDir,
        env: { ARCHIVE: config.archivePath },
        timeoutMs: config.timeouts.buildMs,
        onLine: (line) => hooks.onLine?.('build', line),
      })
      if (!build.stdout.includes('BUILD_OK')) {
        throw new DeployFailure('build', '构建完成但未输出 BUILD_OK')
      }
      const built = stagingDir()
      if (built === null) throw new DeployFailure('build', '构建完成但读不到暂存目录（/tmp/dilee-staging.env）')
      staging = built
    }
    log(`[deploy] staging=${staging}`)

    // ───────────────────────── 5. 测试门禁 ─────────────────────────
    if (!config.skipTests) {
      emit('test', '测试门禁（typecheck + 部署守卫 + API 单测 + Web 单测）')
      const gateLog: string[] = []
      const runGateStep = async (
        label: string,
        command: string,
        args: readonly string[],
        cwd: string,
      ): Promise<void> => {
        const result = await runner({
          command,
          args,
          cwd,
          env: {
            // 2 核机器，别让 tsc/vitest 按默认堆把内存打满（实测踩过 OOM）。
            PATH: path,
            NODE_OPTIONS: '--max-old-space-size=1536',
          },
          timeoutMs: config.timeouts.testMs,
          onLine: (line) => hooks.onLine?.('test', line),
        })
        gateLog.push(`===== ${label} (exit ${result.code}) =====\n${result.stdout}\n${result.stderr}`)
        if (result.code !== 0) {
          // 测试输出可能几千行，失败时必须落盘：只回 8 行根本看不出哪条红了。
          const logPath = join(config.workDir, 'test-gate.log')
          // 落盘的正文也被截断过（runner 只留最后 64KB），所以把流式抓到的失败行**另起一段**写在最前面，
          // 否则「完整日志」里同样找不到那条 not ok —— 2026-11-30 就是在这里白查了两轮。
          const streamedEarly = result.failureLines ?? []
          const summaryHead =
            streamedEarly.length === 0
              ? '（本步没有抓到失败行标志，可能是超时/被打断）'
              : streamedEarly.map((line) => `- ${line}`).join('\n')
          try {
            writeFileSync(
              logPath,
              `===== 失败用例（流式抓取，未受截断影响）=====\n${summaryHead}\n\n${gateLog.join('\n\n')}`,
              'utf8',
            )
          } catch {
            // 落盘失败不改变失败结论
          }
          throw new DeployFailure(
            'test',
            (() => {
              /**
               * 失败用例优先用**流式抓到的**（`result.failureLines`）。
               *
               * 2026-11-30 的教训：从 `result.stdout` 里事后捞是不可靠的 ——
               * stdout 只保留最后 64KB，而 460 个用例的 TAP 输出远超它，
               * `not ok 43` 在中段早被截掉，于是连续两轮门禁只知道「退出码 1」。
               * 现在 `createCommandRunner` 边读边判，这里直接拿来用。
               */
              const streamed = result.failureLines ?? []
              const resumed = streamed.length > 0 ? [] : pickGateFailures(`${result.stdout}\n${result.stderr}`)
              const failures = streamed.length > 0 ? streamed : resumed
              const more = (result.failureCount ?? 0) > failures.length
                ? `\n（共 ${result.failureCount} 条失败，只列前 ${failures.length} 条；完整日志见下）`
                : ''
              const head =
                failures.length === 0
                  ? '\n（没抓到失败行标志；这类失败多半是超时或进程被打断，看下面的输出尾部）'
                  : `\n失败的具体用例：\n- ${failures.join('\n- ')}${more}`
              return `测试门禁失败：${label}（退出码 ${result.code}）${head}\n输出尾部：${tail(result, 20)}\n完整日志：${logPath}`
            })(),
          )
        }
      }
      await runGateStep('typecheck', 'npm', ['run', 'typecheck'], staging)
      await runGateStep('部署脚本守卫', 'npm', ['run', 'test:deploy'], staging)
      await runGateStep('API 单测', 'npm', ['run', 'test:unit:api'], staging)
      await runGateStep('Web lib 单测', 'npm', ['run', 'test:lib', '--workspace=@dilee/web'], staging)
      // 2 核机器上 vitest 默认 4 worker 会把 CPU 打满，实测出现一片
      // "Test timed out in 10000ms" 的假红；限到 2 worker、放宽单测超时，
      // 并对 load 敏感的用例重试一次（--retry=1）：确定性失败仍会红。
      await runGateStep(
        'Web 组件测试（maxWorkers=2，60s 超时，失败重试 1 次）',
        'npx',
        ['vitest', 'run', '--maxWorkers=2', '--testTimeout=60000', '--retry=1'],
        join(staging, 'apps/web'),
      )
      log('[deploy] tests passed: typecheck / 部署守卫 / API / Web lib / Web 组件')
    } else {
      log('[deploy] skipTests=true，跳过测试门禁')
    }

    // ───────────────────────── 6. 迁移检查 ─────────────────────────
    emit('migrate', '迁移检查（只核对，不新增迁移）')
    const migrate = await must('migrate', 'bash', [join(config.workDir, 'remote-migrate.sh')], {
      env: { EXPECTED_MIGRATIONS: String(appliedMigrations) },
      timeoutMs: config.timeouts.migrateMs,
    })
    if (!migrate.stdout.includes('MIGRATE_OK')) {
      throw new DeployFailure('migrate', '迁移脚本未输出 MIGRATE_OK')
    }

    // ───────────────────────── 7. 敏感路径探测 ─────────────────────────
    // 为什么放在切换之前（测试门禁之后）：此刻候选版本已过全部门禁、线上旧版还在跑，
    // 探测的是**当前正在服务的这一层**（部署机就是 API 所在机，127.0.0.1 走的是
    // nginx → 现役 API 这条真实链路）。只要 /api/.env 这类路径已经能取到内容，
    // 就说明这一层配置本身是漏的 —— 切上去只是把同样的漏点换个版本，不该上线。
    //
    // phase 复用 'verify' 而不新增 'probe'：coordinator.ts 里
    // `DEPLOY_PHASE_LABELS` 是 `Record<DeployPhase, string>`，往联合类型里加成员会让
    // 那个文件类型报错，而本次改动不允许碰它。'verify'（核验）语义也贴切：
    // 核验「敏感路径取不到内容」。失败时 switched 仍是 false，不会触发回滚。
    emit('verify', '敏感路径探测（.env/.git/mcp 等不得返回 200）')
    const probeBaseUrl = (config.probeBaseUrl ?? DEFAULT_PROBE_BASE_URL).replace(/\/+$/, '')
    const outcomes: ProbeOutcome[] = []
    for (const probePath of SENSITIVE_PROBE_PATHS) {
      // 走注入的 runner 调 curl（不用 fetch）：部署机上 curl 一定在，
      // 退出码/超时语义确定，测试里也能直接伪造，不必真的开端口。
      const result = await probe(
        'curl',
        ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '5', `${probeBaseUrl}${probePath}`],
        PROBE_TIMEOUT_MS,
      )
      // 退出码非 0（连不上/超时/curl 不存在）时 stdout 可能是空串或 `000`：
      // 一律记 null = 未探测。绝不能拿 0 之类当合法状态码混进判定 ——
      // 那会把「什么都没探到」伪装成「探测通过了」。
      const status = result.code === 0 ? parseProbeStatus(result.stdout) : null
      outcomes.push({ path: probePath, status })
    }
    const accessible = auditProbes(outcomes)
    const undetected = undetectedProbes(outcomes)
    if (accessible.length > 0) {
      throw new DeployFailure(
        'verify',
        `敏感路径探测拦下本次部署（这些路径能取到内容，宁可不上线）：${accessible.join('；')}。` +
          '请检查 nginx 是否把 /api/ 当静态目录放行、以及 API 是否新增了对应路由。',
      )
    }
    /**
     * 一条都没探到 → 探测本身失效，拒绝上线（2026-12-01 补）。
     *
     * `status === null` 单条不算问题，是为了容纳「部署时目标服务可能刚好没起来」，
     * 但**全部为 null** 不是那种临时情况，而是探测整体坏了：base URL 端口改错、
     * 部署机没装 curl、或 127.0.0.1 上没有监听。此时门禁会一路绿着通过 ——
     * 而它其实什么都没看。**一个失明的守卫比没有守卫更危险**：它给出的是虚假保证。
     *
     * 所以这里把「全空」升级为失败：宁可拒绝一次部署，也不要在不确认的情况下上线。
     * 单条或少数几条未探测仍然只记日志 —— 不拿偶发网络抖动挡上线。
     */
    if (undetected.length === outcomes.length) {
      throw new DeployFailure(
        'verify',
        `敏感路径探测全部未探测到（${outcomes.length} 条均无状态码），探测本身可能已失效：` +
          `请确认 ${probeBaseUrl} 有 API 在监听、部署机有 curl。拒绝在「没确认」的情况下上线。`,
      )
    }
    if (undetected.length > 0) {
      // 部分未探测必须留痕：没探到 ≠ 安全。否则哪天探测局部失效，
      // 门禁会一直绿着而没人知道它其实有一段没看。
      log(`[deploy] 敏感路径未探测（连不上/超时，不算失败）：${undetected.join(', ')}`)
    }
    log(
      `[deploy] 敏感路径探测通过：${outcomes.length - undetected.length}/${outcomes.length} 个路径确认不返回内容`,
    )

    // ───────────────────────── 8. 切换 ─────────────────────────
    emit('switch', '切换目录并重启 PM2')
    const errlogBaseline = await readErrlogLines()
    const switchResult = await runner({
      command: 'bash',
      args: [join(config.workDir, 'remote-switch.sh')],
      env: {
        PATH: path,
        DILEE_ROOT: config.rootDir,
        KEEP_BACKUPS: String(config.keepBackups),
        ERRLOG_BASELINE: String(errlogBaseline),
      },
      timeoutMs: config.timeouts.switchMs,
      // 这个脚本会 `pm2 start`：绝不能带 DILEE_RUN_ID，否则生产应用会继承标记，
      // 机器人下次重启的清场逻辑会把它们 SIGKILL（2026-11-16 真实事故）。
      keepRunTag: false,
      onLine: (line) => hooks.onLine?.('switch', line),
    })
    // 目录被提升后，app/RELEASE_VERSION 就是新版本 —— 这是「是否已切换」的唯一可信判据。
    state.switched = liveVersion() === state.release
    const backupMatch = /backup=(\S+)/.exec(`${switchResult.stdout}\n${switchResult.stderr}`)
    state.backupDir = backupMatch === null ? null : backupMatch[1]
    if (switchResult.code !== 0 || !switchResult.stdout.includes('SWITCH_OK')) {
      throw new DeployFailure('switch', `切换失败：${tail(switchResult)}`)
    }
    emit('switch', `已切换 ${shortVersion(state.previousVersion)} → ${shortVersion(state.release)}`)

    // ───────────────────────── 9. 核验 ─────────────────────────
    emit('verify', '部署后核验（版本/健康/页面）')
    const verify = await must('verify', 'bash', [join(config.workDir, 'remote-verify.sh')], {
      env: { EXPECTED_MIGRATIONS: String(appliedMigrations) },
      timeoutMs: config.timeouts.verifyMs,
      onLine: (line) => hooks.onLine?.('verify', line),
    })
    const liveAfter = liveVersion()
    if (liveAfter !== state.release) {
      throw new DeployFailure('verify', `线上版本 ${shortVersion(liveAfter)} 与发布版本 ${shortVersion(state.release)} 不一致`)
    }
    if (!verify.stdout.includes(`release:            ${state.release}`) && !verify.stdout.includes(state.release)) {
      log('[deploy] 核验输出里没看到版本号，跳过文本比对（已用 RELEASE_VERSION 确认）')
    }

    // ───────────────────────── 9. 边缘探针（非致命） ─────────────────────────
    emit('edge', '边缘上传体积探针')
    const edge = await runner({
      command: 'bash',
      args: [join(config.workDir, 'remote-nginx.sh')],
      env: {
        PATH: path,
        DILEE_ROOT: config.rootDir,
        // 用 workDir 里的配置副本：切换后 staging 已改名为 app，原路径不再存在。
        CONF_SRC: join(config.workDir, 'nginx-dilee.conf'),
      },
      timeoutMs: config.timeouts.edgeMs,
      onLine: (line) => hooks.onLine?.('edge', line),
    })
    if (edge.code !== 0) {
      // 应用已经在跑新版本；回滚修不了 nginx。如实记警告，不假装成功也回滚。
      state.warning = `边缘探针未通过（应用已上线，上传体积核验需人工确认）：${tail(edge, 3)}`
      log(`[deploy] warning: ${state.warning}`)
    }

    emit('done', `已上线 ${shortVersion(state.release)}（上一版 ${shortVersion(state.previousVersion)}）`)
    const finishedAt = now()
    const result: DeployResult = {
      ok: true,
      pushed: state.pushed,
      rolledBack: false,
      release: state.release,
      previousVersion: state.previousVersion,
      backupDir: state.backupDir,
      phase: 'done',
      failure: null,
      warning: state.warning,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    }
    writeRecord(result)
    return result
  } catch (error) {
    return await finishFailure(error)
  }
}

/** 从环境变量构造配置的便捷函数。 */
export function deployConfigFromEnv(input: {
  env: NodeJS.ProcessEnv
  repoPath: string
  rootDir?: string
  now?: () => Date
  log?: (line: string) => void
  runner?: CommandRunner
}): DeployConfig {
  const env = input.env
  const rootDir = input.rootDir ?? '/opt/dilee'
  const number = (raw: string | undefined, fallback: number): number => {
    const value = Number(raw)
    return raw === undefined || raw.trim() === '' || !Number.isFinite(value) ? fallback : value
  }
  const flag = (raw: string | undefined, fallback: boolean): boolean => {
    if (raw === undefined || raw.trim() === '') return fallback
    return !['0', 'false', 'off', 'no'].includes(raw.trim().toLowerCase())
  }
  return {
    repoPath: input.repoPath,
    rootDir,
    appDir: `${rootDir}/app`,
    workDir: env.DEPLOY_WORK_DIR?.trim() || '/tmp/dilee-deploy',
    archivePath: env.DEPLOY_ARCHIVE?.trim() || '/tmp/dilee-agent-release.tar.gz',
    recordsDir: env.DEPLOY_RECORDS_DIR?.trim() || `${rootDir}/deploys`,
    stagingEnvPath: env.DEPLOY_STAGING_ENV?.trim() || '/tmp/dilee-staging.env',
    reuseStaging: env.DEPLOY_REUSE_STAGING?.trim() || null,
    gitRemote: env.DEPLOY_GIT_REMOTE?.trim() || 'origin',
    gitBranch: env.DEPLOY_GIT_BRANCH?.trim() || 'main',
    keepBackups: Math.max(0, Math.round(number(env.DEPLOY_KEEP_BACKUPS, 3))),
    requirePush: flag(env.DEPLOY_REQUIRE_PUSH, true),
    skipTests: flag(env.DEPLOY_SKIP_TESTS, false),
    mainBranch: env.WORKSPACE_MAIN_BRANCH?.trim() || undefined,
    minFreeGb: Math.max(1, number(env.DEPLOY_MIN_FREE_GB, 5)),
    timeouts: defaultDeployTimeouts(),
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.log === undefined ? {} : { log: input.log }),
    ...(input.runner === undefined ? {} : { runner: input.runner }),
  }
}
