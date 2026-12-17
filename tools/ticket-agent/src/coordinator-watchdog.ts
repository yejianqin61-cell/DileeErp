import type { IncomingMessage } from './feishu-event.ts'
import type { HarnessWatchdog } from './harness-runner.ts'
import { RunSampler } from './run-sampler.ts'
import type { StoredTicket, TicketStore } from './ticket-store.ts'
import { resolveWatchdogOptions, type WatchdogOptions } from './watchdog.ts'

export interface WatchdogConfig {
  readonly options?: WatchdogOptions
  readonly createSampler?: (input: { runId: string; mainPid: number }) => CpuSampler
}

export interface CpuSampler {
  sample(): {
    readonly totalPercent: number
    readonly busiestChildPercent: number
    readonly processCount: number
  }
  reset(): void
}

export interface ActiveRun {
  readonly runId: string
  readonly ticketId: string
  readonly ticketNo: string
  readonly chatId: string
  readonly messageId: string | null
  readonly startedAtMs: number
  readonly controller: AbortController
  sampler: CpuSampler | null
  askedAtMs: number | null
  continuedAtMs: number | null
  needsBaselineSample: boolean
  decision: 'continue' | 'kill' | null
}

export interface WatchdogDeps {
  readonly store: TicketStore
  readonly timeoutMs: number
  readonly nowMs: () => number
  readonly stamp: () => string
  readonly log: (line: string) => void
  readonly notify: (messageId: string | undefined, text: string) => Promise<void>
  readonly enqueueReply: (messageId: string, text: string) => void
}

export function buildRunWatchdog(
  config: WatchdogConfig | null,
  ticket: StoredTicket,
  control: ActiveRun,
  deps: WatchdogDeps,
): HarnessWatchdog | null {
  if (config === null) return null

  const createSampler =
    config.createSampler ??
    ((input: { runId: string; mainPid: number }) => new RunSampler(input))
  const idleThresholdMs = resolveWatchdogOptions(config.options).idleThresholdMs

  return {
    ...(config.options === undefined ? {} : { options: config.options }),
    readCpu: (childPid: number) => {
      try {
        if (control.sampler === null && childPid > 0) {
          // 必须与传给 runHarness 的 runId（DILEE_RUN_ID）严格一致，才能在 /proc 里命中整个进程树
          control.sampler = createSampler({ runId: control.runId, mainPid: childPid })
        }
        if (control.sampler === null) return null
        const snap = control.sampler.sample()
        if (snap.processCount === 0) return null
        if (control.needsBaselineSample) {
          // reset() 之后的首帧仅用于重建采样基线（无增量固定为 0%），绝不能把基线帧当成 0% 空闲上报
          control.needsBaselineSample = false
          return null
        }
        return { cpuPercent: snap.totalPercent, maxChildCpuPercent: snap.busiestChildPercent }
      } catch (error) {
        deps.log(
          `[coord] sampler failed ${ticket.no}: ${error instanceof Error ? error.message : String(error)}`,
        )
        return null
      }
    },
    onSuspect: (notice) => {
      askTruncation(
        ticket,
        control,
        notice.description,
        notice.sample.toolCalls,
        notice.sample.at,
        idleThresholdMs,
        deps,
      )
    },
    onCeilingWarning: (notice) => {
      void deps.notify(
        control.messageId ?? undefined,
        `${ticket.no} 快到绝对上限（${Math.round(notice.elapsedMs / 60_000)} 分钟／上限 ${Math.round(deps.timeoutMs / 3_600_000)} 小时），到点会强制收口。要提前停就回「截断」。`,
      )
    },
  }
}

function askTruncation(
  ticket: StoredTicket,
  control: ActiveRun,
  detail: string,
  toolCalls: number,
  sampleAtMs: number,
  idleThresholdMs: number,
  deps: WatchdogDeps,
): void {
  if (control.askedAtMs !== null || control.decision === 'kill') return
  if (control.continuedAtMs !== null) {
    const referenceNow = Math.max(deps.nowMs(), sampleAtMs)
    if (referenceNow - control.continuedAtMs < idleThresholdMs) return
  }
  control.askedAtMs = deps.nowMs()
  const at = deps.stamp()
  try {
    deps.store.setWatch(ticket.id, { askedAt: at, detail, decided: null }, at)
  } catch (error) {
    deps.log(`[coord] setWatch failed ${ticket.no}: ${String(error)}`)
  }
  const elapsed = Math.round((deps.nowMs() - control.startedAtMs) / 60_000)
  deps.log(`[coord] watchdog suspect ${ticket.no} asked=true tools=${toolCalls}`)
  void deps.notify(
    control.messageId ?? undefined,
    `${ticket.no} 疑似卡住了：${detail}（已跑 ${elapsed} 分钟，工具调用 ${toolCalls} 次）。\n回「继续」我就让它接着跑；回「截断」我就停掉，本单改动按失败处理、不合入主干。不回也行，绝对上限会让它自己收口。`,
  )
}

export function handleContinueRun(
  control: ActiveRun | null,
  ticketNo: string | null,
  message: IncomingMessage,
  deps: WatchdogDeps,
): { outcome: 'answered'; ticketNo?: string; note: string } {
  if (control === null) {
    deps.enqueueReply(message.messageId, '现在没有正在跑的单，不用继续。')
    return { outcome: 'answered', note: 'continue:none' }
  }
  if (ticketNo !== null && ticketNo !== control.ticketNo) {
    deps.enqueueReply(
      message.messageId,
      `正在跑的是 ${control.ticketNo}，不是 ${ticketNo}。要继续 ${ticketNo} 请等它跑完，或再跟一句。`,
    )
    return { outcome: 'answered', ticketNo: control.ticketNo, note: 'continue:mismatch' }
  }

  control.decision = 'continue'
  control.askedAtMs = null
  control.continuedAtMs = deps.nowMs()
  control.needsBaselineSample = true
  control.sampler?.reset()
  const at = deps.stamp()
  try {
    const stored = deps.store.get(control.ticketId)
    if (stored?.watch != null) {
      deps.store.setWatch(control.ticketId, { ...stored.watch, decided: 'continue' }, at)
    }
  } catch (error) {
    deps.log(`[coord] setWatch(continue) failed: ${String(error)}`)
  }
  deps.log(`[coord] watchdog continue ${control.ticketNo}`)
  deps.enqueueReply(
    message.messageId,
    `好，${control.ticketNo} 继续跑，已重新计时观察；需要停随时回「截断」。`,
  )
  return { outcome: 'answered', ticketNo: control.ticketNo, note: 'continue' }
}

export function handleKillRun(
  control: ActiveRun | null,
  ticketNo: string | null,
  message: IncomingMessage,
  deps: WatchdogDeps,
): { outcome: 'answered'; ticketNo?: string; note: string } {
  if (control === null) {
    deps.enqueueReply(message.messageId, '现在没有正在跑的单，没有可截断的。')
    return { outcome: 'answered', note: 'kill:none' }
  }
  if (ticketNo !== null && ticketNo !== control.ticketNo) {
    deps.enqueueReply(
      message.messageId,
      `正在跑的是 ${control.ticketNo}，不是 ${ticketNo}。要截断 ${ticketNo} 得等它开始跑。`,
    )
    return { outcome: 'answered', ticketNo: control.ticketNo, note: 'kill:mismatch' }
  }

  control.decision = 'kill'
  const at = deps.stamp()
  try {
    const stored = deps.store.get(control.ticketId)
    if (stored?.watch != null) {
      deps.store.setWatch(control.ticketId, { ...stored.watch, decided: 'kill' }, at)
    }
  } catch (error) {
    deps.log(`[coord] setWatch(kill) failed: ${String(error)}`)
  }
  deps.log(`[coord] watchdog kill ${control.ticketNo}`)
  control.controller.abort()
  deps.enqueueReply(
    message.messageId,
    `收到，正在停 ${control.ticketNo}（先让它写一句做到哪了，30 秒内收口）。本单改动按失败处理，不会合入主干。`,
  )
  return { outcome: 'answered', ticketNo: control.ticketNo, note: 'kill' }
}
