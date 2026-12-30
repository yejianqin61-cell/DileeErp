import type { DispatchAction } from './dispatcher.ts'
import type { DeployConfig, DeployPhase, DeployResult } from './deploy.ts'
import type { IncomingMessage } from './feishu-event.ts'
import type { FeishuCard, FeishuTransport } from './feishu-transport.ts'
import type { HarnessResult } from './harness-runner.ts'
import { formatDuration } from './progress.ts'
import type { StoredTicket, TicketResult, TicketStore } from './ticket-store.ts'

export type RouteDecision =
  | { kind: 'append'; ticket: StoredTicket; reason: string }
  | { kind: 'create'; reason: string }

export const DEPLOY_PHASE_LABELS: Record<DeployPhase, string> = {
  preflight: '预检',
  push: '推送 GitHub',
  engine: '自动部署引擎',
  done: '完成',
  'rolled-back': '已回滚',
  failed: '失败',
}

/**
 * 结构判定路由：消息的 parentId 或 rootId 命中某工单的 cardMessageId → 追加；其余一律新单。
 */
export function decideRoute(store: TicketStore, message: IncomingMessage): RouteDecision {
  const candidates = [message.parentId, message.rootId].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  )
  for (const candidate of candidates) {
    const ticket = store.findByCard(candidate)
    if (ticket !== null) {
      return { kind: 'append', ticket, reason: `回复卡片 ${candidate}` }
    }
  }
  return {
    kind: 'create',
    reason: candidates.length > 0 ? '回复的是普通消息，不是工单卡片' : '不是回复',
  }
}

/**
 * 硬规则纠偏：回复工单卡片一律追加；追问缺少票号时补上卡片关联票号。
 */
export function coerceDispatchAction(
  route: RouteDecision,
  action: DispatchAction,
  log: (line: string) => void,
): DispatchAction {
  if (route.kind !== 'append') return action
  if (action.kind === 'create_ticket') {
    log(`[coord] 纠偏：模型要给卡片回复建新单，按结构判定改成追加 ${route.ticket.no}`)
    return {
      kind: 'append_ticket',
      ticketNo: route.ticket.no,
      ...(action.title === undefined ? {} : { title: action.title }),
      ...(action.hint === undefined ? {} : { hint: action.hint }),
    }
  }
  if (action.kind === 'ask_more_info' && action.ticketNo === null) {
    return { ...action, ticketNo: route.ticket.no }
  }
  return action
}

export function summarize(result: HarnessResult, limit = 600): string {
  const text = result.finalText.trim()
  if (text.length === 0) return ''
  return text.length <= limit ? text : `${text.slice(0, limit)}…（已截断）`
}

export function truncateText(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length <= limit ? clean : `${clean.slice(0, limit)}…`
}

export function createdTicketCard(input: {
  ticketNo: string
  ahead: number
  title?: string
  userText: string
}): FeishuCard {
  const lines: string[] = []
  if (input.ahead > 0) lines.push(`**排队**：前面还有 ${input.ahead} 张单`)
  if (input.title !== undefined) lines.push(`**摘要**：${truncateText(input.title, 60)}`)
  lines.push(`**原话**：${truncateText(input.userText, 200)}`)
  return {
    title: `已受理，排队中｜${input.ticketNo}`,
    template: 'blue',
    lines,
    footer: `${input.ticketNo}｜回复这张卡片可追加需求`,
  }
}

export function resultCard(input: {
  ticketNo: string
  state: string
  result: HarnessResult
  userText: string
  workspaceNote?: string
}): FeishuCard {
  const { result } = input
  const lines: string[] = []

  if (result.outcome === 'completed') {
    lines.push('**结果**：已完成，改动在工作区等待部署')
  } else if (result.outcome === 'truncated') {
    const closed = result.error?.includes('SIGTERM') === true
    lines.push(
      `**结果**：${closed ? '被截断（已收口，未完成）' : '被截断（强制终止，未完成）'}（${Math.round(result.durationMs / 1000)} 秒）`,
    )
  } else if (result.outcome === 'timeout') {
    const closed = result.error?.includes('SIGTERM') === true
    lines.push(
      `**结果**：${closed ? '已尽量收口后超时终止' : '超时终止（强制截断）'}（${Math.round(result.durationMs / 1000)} 秒）`,
    )
  } else {
    lines.push('**结果**：失败')
  }

  lines.push(`**耗时**：${formatDuration(result.durationMs)}`)
  lines.push(
    `**过程**：工具调用 ${result.counts.toolCalls} 次，其中派发子 Agent ${result.counts.subagentCalls} 次`,
  )
  if (result.sessionId !== null) lines.push(`**会话**：${result.sessionId}`)

  const summary = summarize(result)
  if (summary.length > 0) lines.push(`**结论**：${summary}`)
  if (input.workspaceNote !== undefined && input.workspaceNote.length > 0) {
    lines.push(`**工作区**：${input.workspaceNote}`)
  }
  if (result.error !== undefined) lines.push(`**错误**：${result.error}`)

  const template: FeishuCard['template'] =
    result.outcome === 'completed'
      ? 'green'
      : result.outcome === 'truncated' || result.outcome === 'timeout'
        ? 'purple'
        : 'red'

  return {
    title:
      result.outcome === 'completed'
        ? `有产出待部署｜${input.ticketNo}`
        : result.outcome === 'truncated'
          ? `被截断（未完成）｜${input.ticketNo}`
          : result.outcome === 'timeout'
            ? `超时终止｜${input.ticketNo}`
            : `未完成｜${input.ticketNo}`,
    template,
    lines,
    footer: `${input.ticketNo}｜${input.state}｜原话：${truncateText(input.userText, 60)}`,
  }
}

export function deployProgressCard(
  ticket: StoredTicket,
  phase: DeployPhase,
  phaseMessage: string,
  elapsedMs: number,
): FeishuCard {
  return {
    title: `部署中｜${ticket.no}`,
    template: 'blue',
    lines: [
      `**阶段**：${DEPLOY_PHASE_LABELS[phase]}（${phaseMessage}）`,
      `**已用**：${formatDuration(Math.max(0, elapsedMs))}`,
    ],
    footer: `${ticket.no}｜正在部署，失败会自动回滚`,
  }
}

export function deployStartText(gated: readonly StoredTicket[]): string {
  return [
    '开始部署：推送 GitHub → 等 CI 门禁 → 构建 → 迁移 → 切换 → 核验，失败自动回滚。',
    `涉及工单：${gated.map((ticket) => ticket.no).join('、')}。`,
    '预计 20–60 分钟（含等待 CI 门禁），完成后我回一条结果。',
  ].join('\n')
}

export function deployResultCard(ticket: StoredTicket, result: DeployResult): FeishuCard {
  if (result.ok) {
    const lines = [
      `**版本**：${result.release.slice(0, 8)}（上一版 ${result.previousVersion.slice(0, 8)}）`,
      `**用时**：${formatDuration(result.durationMs)}`,
      `**GitHub**：${result.pushed ? '已推送' : '未推送（配置关闭）'}`,
    ]
    if (result.warning !== null) lines.push(`**注意**：${result.warning}`)
    return {
      title: `已上线｜${ticket.no}`,
      template: 'green',
      lines,
      footer: `${ticket.no}｜已上线，回复这张卡片可继续提改进`,
    }
  }
  const lines = [
    `**版本**：${result.release.slice(0, 8)}（线上仍是 ${result.previousVersion.slice(0, 8)}）`,
    `**阶段**：${DEPLOY_PHASE_LABELS[result.phase]}`,
  ]
  if (result.failure !== null) lines.push(`**原因**：${truncateText(result.failure, 240)}`)
  lines.push(`**线上**：${result.rolledBack ? '已回滚到上一版' : '未切换，保持旧版本'}`)
  return {
    title: result.rolledBack ? `已回滚｜${ticket.no}` : `部署失败｜${ticket.no}`,
    template: result.rolledBack ? 'purple' : 'red',
    lines,
    footer: `${ticket.no}｜部署记录：/opt/dilee/deploys/`,
  }
}

export function deployResultText(
  gated: readonly StoredTicket[],
  result: DeployResult,
  config: DeployConfig,
): string {
  const tickets = gated.map((ticket) => ticket.no).join('、')
  if (result.ok) {
    const lines = [
      `${tickets} 已上线：${result.release.slice(0, 8)}（上一版 ${result.previousVersion.slice(0, 8)}）`,
      `用时 ${formatDuration(result.durationMs)}；GitHub ${result.pushed ? '已推送' : '未推送'}。`,
    ]
    if (result.warning !== null) lines.push(`注意：${result.warning}`)
    return lines.join('\n')
  }
  if (result.rolledBack) {
    return [
      `部署失败，已自动回滚（阶段：${DEPLOY_PHASE_LABELS[result.phase]}）。`,
      `线上已恢复 ${result.previousVersion.slice(0, 8)}。`,
      ...(result.failure === null ? [] : [`原因：${truncateText(result.failure, 300)}`]),
      `部署记录：${config.recordsDir}`,
    ].join('\n')
  }
  return [
    `部署失败（阶段：${DEPLOY_PHASE_LABELS[result.phase]}），线上未切换，仍是 ${result.previousVersion.slice(0, 8)}。`,
    ...(result.failure === null ? [] : [`原因：${truncateText(result.failure, 300)}`]),
    '修好后再发「部署」即可重试。',
  ].join('\n')
}

export function recoveredFailureCard(ticket: StoredTicket, reason: string): FeishuCard {
  const userText = ticket.turns[0]?.text ?? ''
  return {
    title: `未完成｜${ticket.no}`,
    template: 'red',
    lines: ['**结果**：失败', `**原因**：${truncateText(reason, 260)}`],
    footer: `${ticket.no}｜failed｜原话：${truncateText(userText, 60)}`,
  }
}

export function recoveredGatedCard(ticket: StoredTicket): FeishuCard {
  const userText = ticket.turns[0]?.text ?? ''
  return {
    title: `有产出待部署｜${ticket.no}`,
    template: 'green',
    lines: ['**结果**：已完成，上次部署中断已回退为待部署，发送「部署」可重新上线'],
    footer: `${ticket.no}｜gated｜原话：${truncateText(userText, 60)}`,
  }
}

export function enqueueCardTask(
  chain: Promise<void>,
  deps: {
    readonly store: TicketStore
    readonly transport: FeishuTransport
    readonly log: (line: string) => void
  },
  ticketId: string,
  build: (ticket: StoredTicket) => FeishuCard,
): Promise<void> {
  return chain
    .then(async () => {
      const ticket = deps.store.get(ticketId)
      if (ticket === null || ticket.chatId.startsWith('web:') || ticket.cardMessageId === null) return
      try {
        await deps.transport.updateCard(ticket.cardMessageId, build(ticket))
      } catch (error) {
        deps.log(
          `[coord] updateCard failed ${ticket.no}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    })
    .catch((error: unknown) => {
      deps.log(`[coord] cardChain error: ${String(error)}`)
    })
}

export async function deliverResultCard(
  deps: {
    readonly store: TicketStore
    readonly transport: FeishuTransport
    readonly stamp: () => string
    readonly log: (line: string) => void
  },
  ticket: StoredTicket,
  result: HarnessResult,
  userText: string,
  workspaceNote = '',
): Promise<void> {
  const card = resultCard({
    ticketNo: ticket.no,
    state: ticket.state,
    result,
    userText,
    ...(workspaceNote.length === 0 ? {} : { workspaceNote }),
  })
  try {
    if (ticket.chatId.startsWith('web:')) return
    if (ticket.cardMessageId !== null) {
      await deps.transport.updateCard(ticket.cardMessageId, card)
    } else {
      const sent = await deps.transport.sendCard(ticket.chatId, card)
      deps.store.bindCard(ticket.id, sent.messageId, deps.stamp())
    }
  } catch (error) {
    deps.log(
      `[coord] sendResult failed ${ticket.no}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export function buildTicketOutcomeSummary(
  result: HarnessResult,
  workspaceNote: string,
): { outcome: TicketResult['outcome']; summary: string } {
  const summaryBase =
    result.outcome === 'completed'
      ? summarize(result, 400) || (result.error ?? '')
      : [result.error ?? '', summarize(result, 400)].filter((part) => part.length > 0).join('\n')
  const summary = workspaceNote.length === 0 ? summaryBase : `${summaryBase}\n${workspaceNote}`
  const outcome: TicketResult['outcome'] =
    result.outcome === 'completed'
      ? 'completed'
      : result.outcome === 'truncated'
        ? 'truncated'
        : result.outcome === 'timeout'
          ? 'timeout'
          : 'failed'
  return { outcome, summary }
}
