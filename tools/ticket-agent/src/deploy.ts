/**
 * 自主部署：预检 → 推送 GitHub → 交给服务器上的自动部署引擎（dilee-autodeploy）。
 *
 * 生产只有一条部署管线：构建、CI 门禁、迁移、切换、核验、回滚全部在引擎里
 * （scripts/deploy/autodeploy/）。这里不重复实现任何一步，只负责把提交送到 main、
 * 触发一轮、再把引擎的结论翻译给工单与飞书。
 */

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { RUN_TAG_ENV, sweepRun } from './run-janitor.ts'

/** 服务器上部署用的 PATH。刻意不含 /opt/node24：引擎一直用系统 node（v22）。 */
export const DEFAULT_DEPLOY_PATH =
  '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

export type DeployPhase = 'preflight' | 'push' | 'engine' | 'done' | 'rolled-back' | 'failed'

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
}

export type CommandRunner = (input: CommandInput) => Promise<CommandResult>

export interface DeployTimeouts {
  gitMs: number
  /** 引擎一整轮：等锁 + 等 CI 门禁 + 构建 + 切换。 */
  engineMs: number
}

export interface DeployConfig {
  /** Agent 工作区（git 仓库）。 */
  repoPath: string
  /** /opt/dilee。 */
  rootDir: string
  /** 部署审计记录目录。 */
  recordsDir: string
  gitRemote: string
  gitBranch: string
  requirePush: boolean
  /**
   * 部署必须是「站在主干上」的。为空表示不校验（测试与本地用）。
   * 停在工单分支上说明该单没收尾成功，推上去就是半成品。
   */
  mainBranch?: string
  /** 引擎等 CI 门禁出结论的最长秒数。 */
  gateWaitSec: number
  /** 引擎等上一轮释放部署锁的最长秒数。 */
  lockWaitSec: number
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
  /** 引擎是否执行过自动回滚。 */
  rolledBack: boolean
  release: string
  previousVersion: string
  phase: DeployPhase
  failure: string | null
  /** 非致命说明（例如本次改动不影响任何服务）。 */
  warning: string | null
  startedAt: string
  finishedAt: string
  durationMs: number
}

export interface DeployHooks {
  onPhase?: (phase: DeployPhase, message: string) => void
  /** 引擎输出行。 */
  onLine?: (phase: DeployPhase, line: string) => void
}

export interface DeployInput {
  config: DeployConfig
  hooks?: DeployHooks
}

/** 部署失败。phase 是失败发生的阶段。 */
export class DeployFailure extends Error {
  readonly phase: DeployPhase

  constructor(phase: DeployPhase, message: string) {
    super(message)
    this.name = 'DeployFailure'
    this.phase = phase
  }
}

export function defaultDeployTimeouts(): DeployTimeouts {
  return {
    gitMs: 2 * 60 * 1000,
    engineMs: 150 * 60 * 1000,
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

      const finish = (code: number): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ code, stdout, stderr })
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
        // 只留最后 64KB：构建输出可能几千行，保留全量没有意义。
        stdout = (stdout + chunk).slice(-64 * 1024)
        buffer += chunk
        let newline = buffer.indexOf('\n')
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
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

export function shortVersion(version: string | null): string {
  return version === null || version.length === 0 ? '(unknown)' : version.slice(0, 8)
}

function tail(result: CommandResult, lines = 8): string {
  const text = `${result.stderr}\n${result.stdout}`.trim()
  if (text.length === 0) return `退出码 ${result.code}`
  return text.split('\n').slice(-lines).join(' | ')
}

/** dil-poll.sh 的非 0 退出码。 */
const ENGINE_EXIT: Readonly<Record<number, string>> = {
  2: '另一轮部署一直占着锁',
  3: '引擎配置或主线连续性错误',
  4: '构建、敏感路径探测或迁移失败',
  5: '新版本就绪检查失败，引擎已回滚',
  6: '回滚也失败了，需要人工介入',
  7: 'CI 门禁未通过',
}

export interface EngineState {
  last_processed: string | null
  last_deployed: string | null
  last_error: string | null
}

/**
 * 跑一次完整部署。
 *
 * 返回值而不是抛异常：调用方（Coordinator）无论如何都要把结果写回工单与飞书。
 */
export async function runDeploy(input: DeployInput): Promise<DeployResult> {
  const config = input.config
  const hooks = input.hooks ?? {}
  const runner = config.runner ?? createCommandRunner()
  const now = config.now ?? (() => new Date())
  const log = config.log ?? ((line) => console.log(line))
  const path = config.path ?? DEFAULT_DEPLOY_PATH
  const startedAt = now()
  const state = {
    phase: 'preflight' as DeployPhase,
    release: '',
    previousVersion: '',
    pushed: false,
    rolledBack: false,
    warning: null as string | null,
  }

  const emit = (phase: DeployPhase, message: string): void => {
    state.phase = phase
    log(`[deploy] ${phase} +${Math.round((now().getTime() - startedAt.getTime()) / 1000)}s ${message}`)
    try {
      hooks.onPhase?.(phase, message)
    } catch {
      // 上报失败不影响部署
    }
  }

  /** 只读命令，失败返回非 0 结果而不是抛错。 */
  const probe = async (
    command: string,
    args: readonly string[],
    timeoutMs = config.timeouts.gitMs,
    cwd: string = config.repoPath,
  ): Promise<CommandResult> => await runner({ command, args, cwd, env: { PATH: path }, timeoutMs })

  /** 执行命令，失败即抛 DeployFailure。 */
  const must = async (
    phase: DeployPhase,
    command: string,
    args: readonly string[],
    options: { cwd: string; timeoutMs: number },
  ): Promise<CommandResult> => {
    const result = await probe(command, args, options.timeoutMs, options.cwd)
    if (result.code !== 0) {
      throw new DeployFailure(phase, `${command} ${args.join(' ')} 失败（退出码 ${result.code}）：${tail(result)}`)
    }
    return result
  }

  const readEngineState = (): EngineState | null => {
    try {
      return JSON.parse(readFileSync(join(config.rootDir, 'state/deploy-state.json'), 'utf8')) as EngineState
    } catch {
      return null
    }
  }

  const finish = (ok: boolean, failure: string | null): DeployResult => {
    const finishedAt = now()
    const result: DeployResult = {
      ok,
      pushed: state.pushed,
      rolledBack: state.rolledBack,
      release: state.release,
      previousVersion: state.previousVersion,
      phase: ok ? 'done' : state.rolledBack ? 'rolled-back' : state.phase,
      failure,
      warning: state.warning,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    }
    if (!ok) log(`[deploy] 失败：${failure}`)
    try {
      mkdirSync(config.recordsDir, { recursive: true })
      const name = `deploy-${result.startedAt.replace(/[:.]/g, '-')}.json`
      writeFileSync(join(config.recordsDir, name), `${JSON.stringify(result, null, 2)}\n`, 'utf8')
    } catch (error) {
      log(`[deploy] 写审计记录失败：${error instanceof Error ? error.message : String(error)}`)
    }
    return result
  }

  try {
    // ───────────────────────── 1. 预检 ─────────────────────────
    emit('preflight', '预检：工作区、分支')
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

    if (config.mainBranch !== undefined) {
      const branch = await probe('git', ['rev-parse', '--abbrev-ref', 'HEAD'])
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
    state.previousVersion = readEngineState()?.last_deployed ?? ''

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
        const syncArgs = behindOnly.code === 0 ? ['merge', '--ff-only', remoteRef] : ['rebase', '--rebase-merges', remoteRef]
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

    // ───────────────────────── 3. 交给引擎 ─────────────────────────
    emit('engine', '自动部署引擎：等 CI 门禁 → 构建 → 迁移 → 切换 → 核验')
    const run = await runner({
      command: 'bash',
      args: [join(config.rootDir, 'deploy/bin/dilee-deployctl'), 'deploy'],
      env: {
        PATH: path,
        DILEE_ROOT: config.rootDir,
        DIL_GATE_WAIT: String(config.gateWaitSec),
        DIL_LOCK_WAIT: String(config.lockWaitSec),
      },
      timeoutMs: config.timeouts.engineMs,
      // 引擎会 `pm2 start`：绝不能带 DILEE_RUN_ID，否则清场逻辑会把生产应用当残留杀掉。
      keepRunTag: false,
      onLine: (line) => hooks.onLine?.('engine', line),
    })
    const after = readEngineState()
    if (run.code !== 0) {
      state.rolledBack = run.code === 5
      const why = ENGINE_EXIT[run.code] ?? `引擎退出码 ${run.code}`
      throw new DeployFailure('engine', `${why}：${after?.last_error ?? tail(run)}`)
    }

    // 退出码 0 不等于上线了（门禁没结论、主干又前进都是 0）：以引擎状态是否覆盖本次提交为准。
    await probe('git', ['fetch', config.gitRemote, config.gitBranch])
    const covers = async (sha: string | null | undefined): Promise<boolean> =>
      typeof sha === 'string' &&
      sha.length > 0 &&
      (await probe('git', ['merge-base', '--is-ancestor', state.release, sha])).code === 0
    if (!(await covers(after?.last_processed))) {
      throw new DeployFailure(
        'engine',
        `本次提交还没上线（CI 门禁尚无结论，或主干又有新提交）；定时器会继续处理。${after?.last_error ?? tail(run, 3)}`,
      )
    }
    if (!(await covers(after?.last_deployed))) {
      state.warning = '本次改动不影响任何服务，线上版本不变'
    }

    emit('done', `引擎已处理 ${shortVersion(state.release)}（上一版 ${shortVersion(state.previousVersion)}）`)
    return finish(true, null)
  } catch (error) {
    return finish(false, error instanceof Error ? error.message : String(error))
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
    recordsDir: env.DEPLOY_RECORDS_DIR?.trim() || `${rootDir}/deploys`,
    gitRemote: env.DEPLOY_GIT_REMOTE?.trim() || 'origin',
    gitBranch: env.DEPLOY_GIT_BRANCH?.trim() || 'main',
    requirePush: flag(env.DEPLOY_REQUIRE_PUSH, true),
    mainBranch: env.WORKSPACE_MAIN_BRANCH?.trim() || undefined,
    gateWaitSec: Math.max(0, number(env.DEPLOY_GATE_WAIT_SEC, 25 * 60)),
    lockWaitSec: Math.max(0, number(env.DEPLOY_LOCK_WAIT_SEC, 60 * 60)),
    timeouts: defaultDeployTimeouts(),
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.log === undefined ? {} : { log: input.log }),
    ...(input.runner === undefined ? {} : { runner: input.runner }),
  }
}
