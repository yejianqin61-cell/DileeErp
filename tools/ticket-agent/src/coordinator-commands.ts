import { createdTicketCard } from './coordinator-cards.ts'
import { inferConsumedBeforeAppend, inferConsumedTurns } from './coordinator-recovery.ts'
import { revertBlocker } from './coordinator-revert.ts'
import { handleContinueRun, handleKillRun, type ActiveRun, type WatchdogDeps } from './coordinator-watchdog.ts'
import type { IncomingMessage } from './feishu-event.ts'
import type { FeishuTransport } from './feishu-transport.ts'
import type { GitWorkspace } from './git-workspace.ts'
import type { DeployConfig } from './deploy.ts'
import type { StoredTicket, TicketAttachmentRef, TicketStore } from './ticket-store.ts'

export type WorkerCommandType =
  | 'submit'
  | 'append'
  | 'cancel'
  | 'kill'
  | 'continue'
  | 'retry'
  | 'redeploy'
  | 'revert_preview'
  | 'revert_confirm'

export interface WorkerCommand {
  readonly commandId: string
  readonly type: WorkerCommandType
  readonly ticketId: string
  readonly ticketNo: string | null
  readonly payload: Record<string, unknown>
}

export type CommandRejectCode =
  | 'TICKET_NOT_FOUND'
  | 'INVALID_STATE'
  | 'NOT_ACTIVE'
  | 'PREVIEW_STALE'
  | 'NOTHING_TO_REVERT'
  | 'REVERT_BLOCKED'
  | 'WORKSPACE_UNAVAILABLE'
  | 'INVALID_PAYLOAD'
  | 'INTERNAL_ERROR'

export interface CommandOutcome {
  readonly status: 'accepted' | 'rejected'
  readonly ticketNo?: string
  readonly code?: CommandRejectCode
  readonly message?: string
  readonly data?: Record<string, unknown>
}

export interface CommandDeps {
  readonly store: TicketStore
  readonly transport: FeishuTransport
  readonly workspace: GitWorkspace | null
  readonly deployConfig: DeployConfig | null
  readonly stamp: () => string
  readonly log: (line: string) => void
  readonly pendingAhead: () => number
  readonly enqueue: (ticket: StoredTicket) => void
  readonly markRerun: (ticketId: string) => void
  readonly enqueueDeploy: (ticket: StoredTicket) => void
  readonly activeRun: () => ActiveRun | null
  readonly watchdogDeps: () => WatchdogDeps
  readonly reply: (messageId: string, text: string) => Promise<void>
}

const CANCELABLE_STATES = new Set(['received', 'queued', 'needs_info'])
const RETRYABLE_STATES = new Set(['failed', 'needs_info'])
export const CANCELLED_SUMMARY = '用户已取消'

function reject(code: CommandRejectCode, message: string, ticketNo?: string): CommandOutcome {
  return {
    status: 'rejected',
    code,
    message,
    ...(ticketNo === undefined ? {} : { ticketNo }),
  }
}

function parseAttachments(raw: unknown): TicketAttachmentRef[] {
  if (!Array.isArray(raw)) return []
  const result: TicketAttachmentRef[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const fileName = typeof rec.file_name === 'string' ? rec.file_name.trim() : ''
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    if (fileName.length > 0) {
      result.push({ id, fileName })
    }
  }
  return result
}

function findTicketByMessageId(store: TicketStore, messageId: string): StoredTicket | null {
  return store.all().find((ticket) => ticket.turns.some((turn) => turn.messageId === messageId)) ?? null
}

function findTargetTicket(store: TicketStore, command: WorkerCommand): StoredTicket | null {
  if (command.ticketNo !== null) {
    const byNo = store.getByNo(command.ticketNo)
    if (byNo !== null) return byNo
  }
  return store.all().find((ticket) => ticket.webTicketId === command.ticketId) ?? null
}

function webMessage(command: WorkerCommand, text = ''): IncomingMessage {
  return {
    messageId: `web:${command.commandId}`,
    chatId: `web:${command.ticketId}`,
    chatType: 'group',
    senderOpenId: 'web',
    senderType: 'user',
    text,
    mentionsBot: true,
    eventId: `web:${command.commandId}`,
    createTime: String(Date.now()),
    threadId: null,
    parentId: null,
    rootId: null,
  }
}

export function formatTurnText(turn: StoredTicket['turns'][number]): string {
  let out = turn.text
  if (typeof turn.brief === 'string' && turn.brief.trim().length > 0) {
    out += `\n\n助手整理，仅供参考，与原话冲突时以原话为准：\n${turn.brief.trim()}`
  }
  if (Array.isArray(turn.attachments) && turn.attachments.length > 0) {
    const list = turn.attachments.map((att) => `- ${att.fileName}`).join('\n')
    out += `\n\n附件（附件内容未提供）：\n${list}`
  }
  return out
}

export async function executeWorkerCommand(
  command: WorkerCommand,
  deps: CommandDeps,
): Promise<CommandOutcome> {
  const at = deps.stamp()
  const messageId = `web:${command.commandId}`

  if (command.type === 'submit') {
    const rawText = command.payload.text
    if (typeof rawText !== 'string' || rawText.trim().length === 0) {
      return reject('INVALID_PAYLOAD', 'submit text is required')
    }
    const brief =
      typeof command.payload.brief === 'string' && command.payload.brief.trim().length > 0
        ? command.payload.brief.trim()
        : null
    const title =
      typeof command.payload.title === 'string' && command.payload.title.trim().length > 0
        ? command.payload.title.trim()
        : undefined
    const attachments = parseAttachments(command.payload.attachments)

    let ticket = findTicketByMessageId(deps.store, messageId)
    if (ticket === null) {
      ticket = deps.store.create({
        messageId,
        chatId: `web:${command.ticketId}`,
        text: rawText,
        at,
        state: 'received',
        webTicketId: command.ticketId,
        brief,
        ...(attachments.length > 0 ? { attachments } : {}),
      })
      deps.store.setConsumedTurns(ticket.id, 0, at)
    }
    if (ticket.cardMessageId === null) {
      const sent = await deps.transport.sendCard(
        ticket.chatId,
        createdTicketCard({
          ticketNo: ticket.no,
          ahead: deps.pendingAhead(),
          ...(title === undefined ? {} : { title }),
          userText: rawText,
        }),
      )
      ticket = deps.store.bindCard(ticket.id, sent.messageId, at)
    }
    if (ticket.state === 'received') {
      ticket = deps.store.setState(ticket.id, 'queued', at)
      deps.enqueue(ticket)
    }
    return {
      status: 'accepted',
      ticketNo: ticket.no,
      data: { bot_ticket_id: ticket.id },
    }
  }

  if (command.type === 'append') {
    const rawText = command.payload.text
    if (typeof rawText !== 'string' || rawText.trim().length === 0) {
      return reject('INVALID_PAYLOAD', 'append text is required')
    }
    const target = findTargetTicket(deps.store, command)
    if (target === null) {
      return reject('TICKET_NOT_FOUND', `ticket not found: ${command.ticketNo ?? command.ticketId}`)
    }
    if (target.revertOf !== undefined) {
      return reject('INVALID_STATE', `${target.no} 是撤销单，不接追加需求`, target.no)
    }
    const existingIndex = target.turns.findIndex((turn) => turn.messageId === messageId)
    if (existingIndex !== -1) {
      let current = deps.store.get(target.id) ?? target
      if (
        existingIndex >= inferConsumedTurns(current) &&
        current.state !== 'building' &&
        current.state !== 'deploying'
      ) {
        if (current.state !== 'queued') {
          current = deps.store.setState(current.id, 'queued', at)
        }
        deps.enqueue(current)
      }
      return { status: 'accepted', ticketNo: current.no, data: {} }
    }

    if (target.consumedTurns === undefined) {
      deps.store.setConsumedTurns(target.id, inferConsumedBeforeAppend(target), at)
    }
    const attachments = parseAttachments(command.payload.attachments)
    let updated = deps.store.appendTurn(target.id, {
      messageId,
      text: rawText,
      at,
      ...(attachments.length > 0 ? { attachments } : {}),
    })
    if (updated.state !== 'building' && updated.state !== 'deploying') {
      updated = deps.store.setState(updated.id, 'queued', at)
    }
    await deps.reply(updated.chatId, `已收到 ${updated.no} 的追加需求，排队中。`)
    deps.enqueue(updated)
    return { status: 'accepted', ticketNo: updated.no, data: {} }
  }

  if (command.type === 'cancel') {
    const target = findTargetTicket(deps.store, command)
    if (target === null) {
      return reject('TICKET_NOT_FOUND', `ticket not found: ${command.ticketNo ?? command.ticketId}`)
    }
    if (target.state === 'failed' && target.result?.summary === CANCELLED_SUMMARY) {
      return { status: 'accepted', ticketNo: target.no, data: {} }
    }
    if (!CANCELABLE_STATES.has(target.state)) {
      return reject('INVALID_STATE', `${target.no} 当前状态为 ${target.state}，不能取消`, target.no)
    }
    deps.store.setResult(
      target.id,
      { outcome: 'failed', summary: CANCELLED_SUMMARY, durationMs: 0, at },
      at,
    )
    deps.store.setState(target.id, 'failed', at)
    return { status: 'accepted', ticketNo: target.no, data: {} }
  }

  if (command.type === 'kill') {
    const target = findTargetTicket(deps.store, command)
    if (target === null) {
      return reject('TICKET_NOT_FOUND', `ticket not found: ${command.ticketNo ?? command.ticketId}`)
    }
    const active = deps.activeRun()
    if (active === null || active.ticketNo !== target.no) {
      return reject('NOT_ACTIVE', `${target.no} 不是当前正在执行的工单`, target.no)
    }
    handleKillRun(active, target.no, webMessage(command), deps.watchdogDeps())
    return { status: 'accepted', ticketNo: target.no, data: {} }
  }

  if (command.type === 'continue') {
    const target = findTargetTicket(deps.store, command)
    if (target === null) {
      return reject('TICKET_NOT_FOUND', `ticket not found: ${command.ticketNo ?? command.ticketId}`)
    }
    const active = deps.activeRun()
    if (active === null || active.ticketNo !== target.no) {
      return reject('NOT_ACTIVE', `${target.no} 不是当前正在执行的工单`, target.no)
    }
    const hasPendingWatch =
      active.askedAtMs !== null ||
      (target.watch !== undefined && target.watch !== null && target.watch.decided === null)
    if (!hasPendingWatch) {
      return reject('INVALID_STATE', `${target.no} 当前没有疑似卡住的询问`, target.no)
    }
    handleContinueRun(active, target.no, webMessage(command), deps.watchdogDeps())
    return { status: 'accepted', ticketNo: target.no, data: {} }
  }

  if (command.type === 'retry') {
    const target = findTargetTicket(deps.store, command)
    if (target === null) {
      return reject('TICKET_NOT_FOUND', `ticket not found: ${command.ticketNo ?? command.ticketId}`)
    }
    if (!RETRYABLE_STATES.has(target.state)) {
      return reject('INVALID_STATE', `${target.no} 当前状态为 ${target.state}，不能重试`, target.no)
    }
    deps.markRerun(target.id)
    const queued = deps.store.setState(target.id, 'queued', at)
    deps.enqueue(queued)
    return { status: 'accepted', ticketNo: target.no, data: {} }
  }

  if (command.type === 'redeploy') {
    const target = findTargetTicket(deps.store, command)
    if (target === null) {
      return reject('TICKET_NOT_FOUND', `ticket not found: ${command.ticketNo ?? command.ticketId}`)
    }
    if (deps.deployConfig === null) {
      return reject('INVALID_STATE', '部署能力未配置', target.no)
    }
    const canRedeploy =
      target.state === 'rolled_back' ||
      (target.state === 'gated' && target.deploy?.ok !== true)
    if (!canRedeploy) {
      return reject('INVALID_STATE', `${target.no} 当前状态为 ${target.state}，不能重新部署`, target.no)
    }
    const ready =
      target.state === 'rolled_back' ? deps.store.setState(target.id, 'gated', at) : target
    deps.enqueueDeploy(ready)
    return { status: 'accepted', ticketNo: ready.no, data: {} }
  }

  if (command.type === 'revert_preview') {
    if (deps.workspace === null) {
      return reject('WORKSPACE_UNAVAILABLE', '工单分支隔离未启用')
    }
    const target = findTargetTicket(deps.store, command)
    if (target === null) {
      return reject('TICKET_NOT_FOUND', `ticket not found: ${command.ticketNo ?? command.ticketId}`)
    }
    const blocker = revertBlocker(target, deps.store.all())
    if (blocker !== null) {
      return reject('REVERT_BLOCKED', blocker, target.no)
    }
    const impact = await deps.workspace.revertImpact(target.no)
    if (impact.merges.length === 0) {
      return reject('NOTHING_TO_REVERT', `主干历史里找不到 ${target.no} 的合入记录`, target.no)
    }
    const mainSha = await deps.workspace.mainSha()
    if (mainSha === null) {
      return reject('WORKSPACE_UNAVAILABLE', '无法读取主干提交', target.no)
    }
    return {
      status: 'accepted',
      ticketNo: target.no,
      data: {
        main_sha: mainSha,
        merges: [...impact.merges],
        files: [...impact.files],
        later_overlaps: [...impact.laterOverlaps],
        touches_database: impact.touchesDatabase,
        already_reverted_by: target.revertedBy ?? null,
      },
    }
  }

  if (command.type === 'revert_confirm') {
    const targetTicketNo = command.payload.target_ticket_no
    const previewMainSha = command.payload.preview_main_sha
    if (
      typeof targetTicketNo !== 'string' ||
      targetTicketNo.trim().length === 0 ||
      typeof previewMainSha !== 'string' ||
      previewMainSha.trim().length === 0
    ) {
      return reject('INVALID_PAYLOAD', 'target_ticket_no and preview_main_sha are required')
    }

    let existing = findTicketByMessageId(deps.store, messageId)
    if (existing !== null) {
      if (existing.cardMessageId === null) {
        const sent = await deps.transport.sendCard(
          existing.chatId,
          createdTicketCard({
            ticketNo: existing.no,
            ahead: deps.pendingAhead(),
            title: `撤销 ${existing.revertOf ?? targetTicketNo}`,
            userText: existing.turns[0]?.text ?? '',
          }),
        )
        existing = deps.store.bindCard(existing.id, sent.messageId, at)
      }
      if (existing.state === 'received') {
        existing = deps.store.setState(existing.id, 'queued', at)
        deps.enqueue(existing)
      }
      return {
        status: 'accepted',
        ticketNo: existing.no,
        data: { bot_ticket_id: existing.id },
      }
    }

    if (deps.workspace === null) {
      return reject('WORKSPACE_UNAVAILABLE', '工单分支隔离未启用')
    }
    const target = deps.store.getByNo(targetTicketNo.trim())
    if (target === null) {
      return reject('TICKET_NOT_FOUND', `ticket not found: ${targetTicketNo}`)
    }
    const blocker = revertBlocker(target, deps.store.all())
    if (blocker !== null) {
      return reject('REVERT_BLOCKED', blocker, target.no)
    }
    const impact = await deps.workspace.revertImpact(target.no)
    if (impact.merges.length === 0) {
      return reject('NOTHING_TO_REVERT', `主干历史里找不到 ${target.no} 的合入记录`, target.no)
    }
    const currentMainSha = await deps.workspace.mainSha()
    if (currentMainSha === null || currentMainSha !== previewMainSha.trim()) {
      return reject('PREVIEW_STALE', '主干提交已变化，请重新预览撤销影响', target.no)
    }

    let ticket = deps.store.create({
      messageId,
      chatId: `web:${command.ticketId}`,
      text: `确认撤销 ${target.no}`,
      at,
      state: 'received',
      revertOf: target.no,
      webTicketId: command.ticketId,
    })
    deps.store.setConsumedTurns(ticket.id, 0, at)
    const sent = await deps.transport.sendCard(
      ticket.chatId,
      createdTicketCard({
        ticketNo: ticket.no,
        ahead: deps.pendingAhead(),
        title: `撤销 ${target.no}`,
        userText: ticket.turns[0]?.text ?? '',
      }),
    )
    ticket = deps.store.bindCard(ticket.id, sent.messageId, at)
    ticket = deps.store.setState(ticket.id, 'queued', at)
    deps.log(`[coord] created revert ${ticket.no} of ${target.no} (web)`)
    deps.enqueue(ticket)
    return {
      status: 'accepted',
      ticketNo: ticket.no,
      data: { bot_ticket_id: ticket.id },
    }
  }

  return reject('INVALID_PAYLOAD', `unknown command type: ${String((command as { type?: unknown }).type)}`)
}
