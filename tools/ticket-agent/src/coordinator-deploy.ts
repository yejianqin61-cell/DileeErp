import type { DeployConfig, DeployPhase, DeployResult, runDeploy } from './deploy.ts'
import type { FeishuCard, FeishuTransport } from './feishu-transport.ts'
import type { StoredTicket, TicketStore } from './ticket-store.ts'
import {
  deployProgressCard,
  deployResultCard,
  deployResultText,
  deployStartText,
} from './coordinator-cards.ts'

export type DeployTrigger =
  | { kind: 'command'; messageId: string }
  | { kind: 'auto'; chatId: string; ticketNo: string; messageId: string | null; ticketId?: string }

export interface DeployBatchDeps {
  readonly store: TicketStore
  readonly transport: FeishuTransport
  readonly deployConfig: DeployConfig | null
  readonly deployImpl: typeof runDeploy
  readonly nowMs: () => number
  readonly stamp: () => string
  readonly log: (line: string) => void
  readonly scheduleCard: (ticketId: string, build: (ticket: StoredTicket) => FeishuCard) => void
  readonly flushCards: () => Promise<void>
}

async function sendDeployNotice(
  transport: FeishuTransport,
  log: (line: string) => void,
  trigger: DeployTrigger,
  text: string,
): Promise<void> {
  try {
    if (trigger.kind === 'command') {
      await transport.replyText(trigger.messageId, text)
      return
    }
    if (trigger.messageId !== null) {
      await transport.replyText(trigger.messageId, text)
      return
    }
    await transport.sendText(trigger.chatId, text)
  } catch (error) {
    log(`[coord] deployNotice failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function executeDeployBatch(
  trigger: DeployTrigger,
  deps: DeployBatchDeps,
): Promise<void> {
  const config = deps.deployConfig
  if (config === null) {
    await sendDeployNotice(
      deps.transport,
      deps.log,
      trigger,
      '这台机器没有配置部署能力（缺 deployConfig），部署没有执行。',
    )
    return
  }
  const gated = deps.store.all().filter((ticket) => ticket.state === 'gated')
  if (gated.length === 0) {
    // autoDeploy 连续多单排队时，前一批部署已把全部 gated 工单打包上线；残余 auto 触发静默跳过，避免群内误报刷屏
    if (trigger.kind === 'auto') {
      deps.log(
        `[coord] auto-deploy skipped (already deployed in previous batch) ticket=${trigger.ticketNo}`,
      )
      return
    }
    await sendDeployNotice(
      deps.transport,
      deps.log,
      trigger,
      '现在没有待部署的改动：要么已经上线，要么工单还没跑完。',
    )
    return
  }

  const turnCountById = new Map(gated.map((ticket) => [ticket.id, ticket.turns.length]))
  const at = deps.stamp()
  for (const ticket of gated) deps.store.setState(ticket.id, 'deploying', at)
  deps.log(
    `[coord] deploy start tickets=${gated.map((ticket) => ticket.no).join(',')} trigger=${trigger.kind}`,
  )
  await sendDeployNotice(deps.transport, deps.log, trigger, deployStartText(gated))

  let phase: DeployPhase = 'preflight'
  let phaseMessage = '预检'
  const startedAt = deps.nowMs()
  const paint = (): void => {
    const elapsedMs = deps.nowMs() - startedAt
    for (const ticket of gated) {
      deps.scheduleCard(ticket.id, (current) =>
        deployProgressCard(current, phase, phaseMessage, elapsedMs),
      )
    }
  }
  paint()

  let result: DeployResult
  try {
    result = await deps.deployImpl({
      config,
      hooks: {
        onPhase: (nextPhase, message) => {
          phase = nextPhase
          phaseMessage = message
          paint()
          deps.log(`[coord] deploy phase=${nextPhase} ${message}`)
        },
      },
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    deps.log(`[coord] deployImpl threw: ${reason}`)
    result = {
      ok: false,
      pushed: false,
      rolledBack: false,
      release: '(unknown)',
      previousVersion: '(unknown)',
      phase: 'failed',
      failure: `部署器异常：${reason}`,
      warning: null,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: deps.stamp(),
      durationMs: Math.max(0, deps.nowMs() - startedAt),
    }
  }

  const outcomeState = result.ok ? 'done' : result.rolledBack ? 'rolled_back' : 'gated'
  const finishedAt = deps.stamp()
  const deployRecord = {
    ok: result.ok,
    rolledBack: result.rolledBack,
    release: result.release,
    failure: result.failure,
    warning: result.warning,
    at: finishedAt,
  }
  const settled: StoredTicket[] = []
  for (const snapshot of gated) {
    const current = deps.store.get(snapshot.id)
    if (current === null) continue
    const expectedTurns = turnCountById.get(snapshot.id) ?? snapshot.turns.length
    const hasAppendedTurns = current.turns.length > expectedTurns
    if (current.state !== 'deploying') {
      deps.log(
        `[coord] deploy finish skip state overwrite ${current.no}: current=${current.state}`,
      )
      continue
    }
    deps.store.setDeploy(current.id, deployRecord, finishedAt)
    if (hasAppendedTurns) {
      deps.store.setState(current.id, 'queued', finishedAt)
      deps.log(
        `[coord] deploy finish move ${current.no} -> queued (appended turns=${current.turns.length - expectedTurns})`,
      )
      continue
    }
    const updated = deps.store.setState(current.id, outcomeState, finishedAt)
    settled.push(updated)
    deps.scheduleCard(current.id, (latest) => deployResultCard(latest, result))
  }
  await deps.flushCards()
  await sendDeployNotice(
    deps.transport,
    deps.log,
    trigger,
    deployResultText(settled.length > 0 ? settled : gated, result, config),
  )
  deps.log(
    `[coord] deploy done ok=${String(result.ok)} rolledBack=${String(result.rolledBack)} phase=${result.phase} release=${result.release.slice(0, 8)}`,
  )
}
