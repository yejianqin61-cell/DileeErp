/**
 * 撤销工单：用户收回某张工单的功能时，对它的合并提交做确定性的 `git revert`。
 *
 * 全程不经过 Coding Agent：撤销的内容由 git 历史决定，不靠模型照着回忆改回去。
 * 两步走：`撤销 T-0055` 只给影响预览，`确认撤销 T-0055` 才动代码。
 * 第二步只认原话（这里的正则），模型没有触发它的入口。
 */

import type { FeishuCard } from './feishu-transport.ts'
import type { RevertImpact, RevertOutcome } from './git-workspace.ts'
import type { StoredTicket } from './ticket-store.ts'

export interface RevertCommand {
  readonly confirmed: boolean
  /** 规范化票号；回复卡片只说「撤销」时为 null。 */
  readonly ticketNo: string | null
}

const COMMAND =
  /^(?:请|帮我)?\s*(确认)?\s*撤销\s*(?:工单)?\s*(?:(?:T-?\s*)?(\d{1,4})\s*号?|这张|这个|本)?\s*(?:工单|单)?\s*[。.!！]?$/i

/** 整句就是撤销指令才算；「撤销按钮点了没反应」这类需求不会命中。 */
export function parseRevertCommand(text: string): RevertCommand | null {
  const match = COMMAND.exec(text.trim())
  if (match === null) return null
  const digits = match[2]
  return {
    confirmed: match[1] !== undefined,
    ticketNo: digits === undefined ? null : `T-${String(Number(digits)).padStart(4, '0')}`,
  }
}

const ACTIVE_STATES = new Set(['received', 'queued', 'building', 'deploying'])

/** 现在不能撤销的原因；可以撤销返回 null。 */
export function revertBlocker(target: StoredTicket, tickets: readonly StoredTicket[]): string | null {
  if (ACTIVE_STATES.has(target.state)) {
    return `${target.no} 还在排队、施工或部署中，等它结束再撤销。`
  }
  const pending = tickets.find(
    (ticket) => ticket.revertOf === target.no && (ACTIVE_STATES.has(ticket.state) || ticket.state === 'gated'),
  )
  if (pending !== undefined) return `${target.no} 的撤销单 ${pending.no} 还没走完，不用重复发。`
  return null
}

export function revertPreviewText(target: StoredTicket, impact: RevertImpact): string {
  const lines = [
    `撤销 ${target.no} 的影响（还没有动任何东西）：`,
    `原需求：${(target.turns[0]?.text ?? '').replace(/\s+/g, ' ').slice(0, 80)}`,
    `会反向撤掉 ${impact.merges.length} 次合入，涉及 ${impact.files.length} 个文件。`,
  ]
  if (target.revertedBy !== undefined) lines.push(`注意：它已经被 ${target.revertedBy} 撤销过。`)
  if (impact.laterOverlaps.length > 0) {
    lines.push(
      `之后又改过同一批文件的：${impact.laterOverlaps.join('、')}。它们的改动会保留；如果撤不干净，我会停下来告诉你。`,
    )
  }
  if (impact.touchesDatabase) {
    lines.push('这单改过数据库结构：只撤代码，已建的列和录入的数据保留。')
  }
  lines.push(`确定要撤销，发：确认撤销 ${target.no}`)
  return lines.join('\n')
}

export function revertResultCard(input: {
  ticket: StoredTicket
  ok: boolean
  detail: string
  willDeploy: boolean
}): FeishuCard {
  const { ticket, ok } = input
  return {
    title: ok ? `撤销完成，待上线｜${ticket.no}` : `撤销没做成｜${ticket.no}`,
    template: ok ? 'green' : 'red',
    lines: [
      `**撤销对象**：${ticket.revertOf ?? ''}`,
      `**结果**：${input.detail}`,
      ...(ok ? [`**下一步**：${input.willDeploy ? '自动部署' : '发送「部署」上线'}`] : []),
    ],
    footer: `${ticket.no}｜${ok ? 'gated' : 'failed'}`,
  }
}

export function revertFailureDetail(targetNo: string, outcome: RevertOutcome): string {
  if (outcome.status === 'conflict') {
    return (
      `后续改动和 ${targetNo} 纠缠在一起，自动撤销会冲突（${outcome.files.slice(0, 5).join('、')}），主干没有改。` +
      '把想去掉的效果当新需求直接说，我按新单来改。'
    )
  }
  return `主干里已经没有 ${targetNo} 的代码改动可撤（可能早就撤过，或只动了数据库结构）。主干没有改。`
}
