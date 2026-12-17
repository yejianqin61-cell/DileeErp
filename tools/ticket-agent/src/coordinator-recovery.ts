import { recoveredFailureCard, recoveredGatedCard } from './coordinator-cards.ts'
import type { FeishuCard } from './feishu-transport.ts'
import type { StoredTicket, TicketStore } from './ticket-store.ts'

const COMPLETED_TURN_STATES = new Set(['gated', 'deploying', 'done', 'rolled_back'])

/**
 * 推断某张工单已消费完成的轮次数。
 *
 * 兼容旧版无 `consumedTurns` 字段的工单 JSON：
 *   - 已完结态（`gated` / `deploying` / `done` / `rolled_back`）：全部轮次已消费；
 *   - `sessionId === null`：从未启动过会话，已消费 0 轮；
 *   - 其它态（如 `queued` / `received` / `building` / `failed`）且 `sessionId !== null`：
 *       若存在 `kind === 'append'` 轮次，首条 `append` 之前的轮次视为前序会话基线，保留所有 `append` 为待执行；
 *       若全为 `create`（单轮尚未完成），返回 0，确保走 `buildCreatePrompt` 而非伪造「追加第 2 轮」。
 */
export function inferConsumedTurns(ticket: StoredTicket): number {
  if (typeof ticket.consumedTurns === 'number' && Number.isSafeInteger(ticket.consumedTurns)) {
    return Math.max(0, Math.min(ticket.turns.length, ticket.consumedTurns))
  }
  if (COMPLETED_TURN_STATES.has(ticket.state)) {
    return ticket.turns.length
  }
  if (ticket.sessionId === null) {
    return 0
  }
  const firstAppendIndex = ticket.turns.findIndex((turn) => turn.kind === 'append')
  return firstAppendIndex > 0 ? firstAppendIndex : 0
}

/**
 * 在对旧版（无 `consumedTurns` 字段）工单追加新一轮 `appendTurn` 之前，初始化基线游标：
 * 若旧工单已建过 DSH 会话或处于完结态，当前已有轮次均已在旧会话中发送过，新追加的一轮走增量续接。
 */
export function inferConsumedBeforeAppend(ticket: StoredTicket): number {
  if (typeof ticket.consumedTurns === 'number' && Number.isSafeInteger(ticket.consumedTurns)) {
    return Math.max(0, Math.min(ticket.turns.length, ticket.consumedTurns))
  }
  if (ticket.sessionId !== null || COMPLETED_TURN_STATES.has(ticket.state)) {
    return ticket.turns.length
  }
  return 0
}

export function combineCreateTurnsText(turns: StoredTicket['turns']): string {
  if (turns.length <= 1) return turns[0]?.text ?? ''
  return turns
    .map((turn, index) => (index === 0 ? turn.text : `补充说明（第 ${index + 1} 轮）：\n${turn.text}`))
    .join('\n\n')
}

export function combineAppendTurnsText(turns: StoredTicket['turns']): string {
  if (turns.length <= 1) return turns[0]?.text ?? ''
  return turns.map((turn, index) => `（追加 ${index + 1}）${turn.text}`).join('\n\n')
}

export interface StartupRecoveryResult {
  /** 上次进程异常退出遗留的僵尸 `building` 工单（已重置为 `failed`）。 */
  readonly resetBuilding: readonly string[]
  /** 上次进程在部署中途退出遗留的 `deploying` 工单（已回退为 `gated` 保留产出）。 */
  readonly resetDeploying: readonly string[]
  /** 启动时恢复排队的 `received` / `queued` 工单。 */
  readonly resumedQueued: readonly string[]
  /** 启动时是否存在存量 `gated` 工单并在 `autoDeploy` 下自动排入部署批次。 */
  readonly triggeredAutoDeploy: boolean
}

export interface StartupRecoveryDeps {
  readonly store: TicketStore
  readonly stamp: () => string
  readonly log: (line: string) => void
  readonly autoDeploy: boolean
  readonly deployEnabled: boolean
  readonly enqueue: (ticket: StoredTicket, forceRerun: boolean) => void
  readonly scheduleCard: (ticketId: string, build: (ticket: StoredTicket) => FeishuCard) => void
  readonly enqueueAutoDeploy: (trigger: {
    chatId: string
    ticketNo: string
    messageId: string | null
  }) => void
}

const STALE_BUILDING_SUMMARY =
  '进程重启时发现上次施工未正常结束，已重置为未完成；如需继续请回复卡片或发送重跑指令。'

/**
 * 进程启动时的持久化状态自愈：
 *   1. `building`：清理旧 `progress`、`watch` 与残留 `resume` 标记，重置为 `failed` 并原地刷新飞书卡片；
 *   2. `deploying`：回退为 `gated`（未启用自动部署时同步把卡片从「部署中」刷新回「有产出待部署」）；
 *   3. `received` / `queued`：按票号升序排入执行队列；
 *   4. 若开启 `autoDeploy` 且存在存量 `gated` 工单（含刚从 `deploying` 回退的单），在队列末尾排入一次自动部署，
 *      确保即使没有 `queued` 单或后序 `queued` 单失败，存量 `gated` 产出也不会永久滞留。
 */
export function recoverCoordinatorOnStartup(deps: StartupRecoveryDeps): StartupRecoveryResult {
  const at = deps.stamp()
  const resetBuilding: string[] = []
  const resetDeploying: string[] = []
  const resumedQueued: string[] = []
  const willAutoDeploy = deps.autoDeploy && deps.deployEnabled

  for (const ticket of deps.store.all()) {
    if (ticket.state === 'building') {
      if (ticket.watch !== undefined && ticket.watch !== null) {
        deps.store.setWatch(ticket.id, null, at)
      }
      if (ticket.progress !== undefined && ticket.progress !== null) {
        deps.store.setProgress(ticket.id, null, at)
      }
      if (ticket.resume === true) {
        deps.store.setResume(ticket.id, false, at)
      }
      deps.store.setResult(
        ticket.id,
        {
          outcome: 'failed',
          summary: STALE_BUILDING_SUMMARY,
          durationMs: 0,
          at,
        },
        at,
      )
      deps.store.setState(ticket.id, 'failed', at)
      deps.scheduleCard(ticket.id, (latest) => recoveredFailureCard(latest, STALE_BUILDING_SUMMARY))
      resetBuilding.push(ticket.no)
      deps.log(`[coord] recover stale building ${ticket.no} -> failed`)
      continue
    }

    if (ticket.state === 'deploying') {
      deps.store.setState(ticket.id, 'gated', at)
      if (!willAutoDeploy) {
        deps.scheduleCard(ticket.id, (latest) => recoveredGatedCard(latest))
      }
      resetDeploying.push(ticket.no)
      deps.log(`[coord] recover interrupted deploying ${ticket.no} -> gated`)
      continue
    }

    if (ticket.state === 'received' || ticket.state === 'queued') {
      const queued = ticket.state === 'received' ? deps.store.setState(ticket.id, 'queued', at) : ticket
      const forceRerun = inferConsumedTurns(queued) >= queued.turns.length
      deps.enqueue(queued, forceRerun)
      resumedQueued.push(queued.no)
      deps.log(`[coord] recover queued ${queued.no} forceRerun=${forceRerun}`)
    }
  }

  let triggeredAutoDeploy = false
  if (willAutoDeploy) {
    const firstGated = deps.store.all().find((ticket) => ticket.state === 'gated')
    if (firstGated !== undefined) {
      deps.enqueueAutoDeploy({
        chatId: firstGated.chatId,
        ticketNo: firstGated.no,
        messageId: firstGated.turns[0]?.messageId ?? null,
      })
      triggeredAutoDeploy = true
      deps.log(`[coord] recover pending gated auto-deploy anchor=${firstGated.no}`)
    }
  }

  return { resetBuilding, resetDeploying, resumedQueued, triggeredAutoDeploy }
}
