import { createdTicketCard } from './coordinator-cards.ts'
import { inferConsumedBeforeAppend, inferConsumedTurns } from './coordinator-recovery.ts'
import { revertBlocker } from './coordinator-revert.ts'
import { handleContinueRun, handleKillRun, type ActiveRun, type WatchdogDeps } from './coordinator-watchdog.ts'
import type { IncomingMessage } from './feishu-event.ts'
import type { FeishuTransport } from './feishu-transport.ts'
import type { GitWorkspace } from './git-workspace.ts'
import type { DeployConfig } from './deploy.ts'
import type { AppliedCommand, StoredTicket, TicketAttachmentRef, TicketStore } from './ticket-store.ts'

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
  readonly isQueuedOrActive: (ticketId: string) => boolean
  readonly markRerun: (ticketId: string) => void
  readonly enqueueDeploy: (ticket: StoredTicket) => void
  readonly isDeployQueuedOrActive: (ticketId: string) => boolean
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

function findAppliedCommand(ticket: StoredTicket, commandId: string): CommandOutcome | null {
  if (!Array.isArray(ticket.appliedCommands)) return null
  const entry = ticket.appliedCommands.find((item) => item.commandId === commandId)
  return entry ? (entry.outcome as CommandOutcome) : null
}

function recordApplied(command: WorkerCommand, outcome: CommandOutcome, at: string): AppliedCommand {
  return {
    commandId: command.commandId,
    type: command.type,
    outcome,
    at,
  }
}

function rejectAndRecord(
  store: TicketStore,
  target: StoredTicket,
  command: WorkerCommand,
  code: CommandRejectCode,
  message: string,
  at: string,
): CommandOutcome {
  const outcome = reject(code, message, target.no)
  store.applyUpdate(target.id, { appliedCommand: recordApplied(command, outcome, at) }, at)
  return outcome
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
    } else if (ticket.state === 'queued' && !deps.isQueuedOrActive(ticket.id)) {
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
    const applied = findAppliedCommand(target, command.commandId)
    if (applied !== null) {
      if (applied.status === 'accepted') {
        const existingIndex = target.turns.findIndex((turn) => turn.messageId === messageId)
        if (
          existingIndex !== -1 &&
          existingIndex >= inferConsumedTurns(target) &&
          target.state === 'queued' &&
          !deps.isQueuedOrActive(target.id)
        ) {
          deps.enqueue(target)
        }
      }
      return applied
    }
    if (target.revertOf !== undefined) {
      return rejectAndRecord(
        deps.store,
        target,
        command,
        'INVALID_STATE',
        `${target.no} 是撤销单，不接追加需求`,
        at,
      )
    }
    const existingIndex = target.turns.findIndex((turn) => turn.messageId === messageId)
    if (existingIndex !== -1) {
      const outcome: CommandOutcome = { status: 'accepted', ticketNo: target.no, data: {} }
      const needsQueue =
        existingIndex >= inferConsumedTurns(target) &&
        target.state !== 'building' &&
        target.state !== 'deploying'
      const current = deps.store.applyUpdate(
        target.id,
        {
          ...(needsQueue && target.state !== 'queued' ? { state: 'queued', deploy: null } : {}),
          appliedCommand: recordApplied(command, outcome, at),
        },
        at,
      )
      if (needsQueue && !deps.isQueuedOrActive(current.id)) {
        deps.enqueue(current)
      }
      return outcome
    }

    const attachments = parseAttachments(command.payload.attachments)
    const outcome: CommandOutcome = { status: 'accepted', ticketNo: target.no, data: {} }
    const isBusy = target.state === 'building' || target.state === 'deploying'
    const updated = deps.store.applyUpdate(
      target.id,
      {
        ...(target.consumedTurns === undefined
          ? { consumedTurns: inferConsumedBeforeAppend(target) }
          : {}),
        appendTurn: {
          messageId,
          text: rawText,
          at,
          ...(attachments.length > 0 ? { attachments } : {}),
        },
        ...(isBusy ? {} : { state: 'queued', deploy: null }),
        appliedCommand: recordApplied(command, outcome, at),
      },
      at,
    )
    await deps.reply(updated.chatId, `已收到 ${updated.no} 的追加需求，排队中。`)
    deps.enqueue(updated)
    return outcome
  }

  if (command.type === 'cancel') {
    const target = findTargetTicket(deps.store, command)
    if (target === null) {
      return reject('TICKET_NOT_FOUND', `ticket not found: ${command.ticketNo ?? command.ticketId}`)
    }
    const applied = findAppliedCommand(target, command.commandId)
    if (applied !== null) {
      return applied
    }
    if (!CANCELABLE_STATES.has(target.state)) {
      return rejectAndRecord(
        deps.store,
        target,
        command,
        'INVALID_STATE',
        `${target.no} 当前状态为 ${target.state}，不能取消`,
        at,
      )
    }
    const outcome: CommandOutcome = { status: 'accepted', ticketNo: target.no, data: {} }
    deps.store.applyUpdate(
      target.id,
      {
        result: { outcome: 'failed', summary: CANCELLED_SUMMARY, durationMs: 0, at },
        state: 'failed',
        appliedCommand: recordApplied(command, outcome, at),
      },
      at,
    )
    return outcome
  }

  if (command.type === 'kill') {
    const target = findTargetTicket(deps.store, command)
    if (target === null) {
      return reject('TICKET_NOT_FOUND', `ticket not found: ${command.ticketNo ?? command.ticketId}`)
    }
    const applied = findAppliedCommand(target, command.commandId)
    if (applied !== null) {
      return applied
    }
    const active = deps.activeRun()
    if (active === null || active.ticketNo !== target.no) {
      return rejectAndRecord(
        deps.store,
        target,
        command,
        'NOT_ACTIVE',
        `${target.no} 不是当前正在执行的工单`,
        at,
      )
    }
    const outcome: CommandOutcome = { status: 'accepted', ticketNo: target.no, data: {} }
    deps.store.applyUpdate(target.id, { appliedCommand: recordApplied(command, outcome, at) }, at)
    handleKillRun(active, target.no, webMessage(command), deps.watchdogDeps())
    return outcome
  }

  if (command.type === 'continue') {
    const target = findTargetTicket(deps.store, command)
    if (target === null) {
      return reject('TICKET_NOT_FOUND', `ticket not found: ${command.ticketNo ?? command.ticketId}`)
    }
    const applied = findAppliedCommand(target, command.commandId)
    if (applied !== null) {
      return applied
    }
    const active = deps.activeRun()
    if (active === null || active.ticketNo !== target.no) {
      return rejectAndRecord(
        deps.store,
        target,
        command,
        'NOT_ACTIVE',
        `${target.no} 不是当前正在执行的工单`,
        at,
      )
    }
    const hasPendingWatch =
      active.askedAtMs !== null ||
      (target.watch !== undefined && target.watch !== null && target.watch.decided === null)
    if (!hasPendingWatch) {
      return rejectAndRecord(
        deps.store,
        target,
        command,
        'INVALID_STATE',
        `${target.no} 当前没有疑似卡住的询问`,
        at,
      )
    }
    const outcome: CommandOutcome = { status: 'accepted', ticketNo: target.no, data: {} }
    deps.store.applyUpdate(target.id, { appliedCommand: recordApplied(command, outcome, at) }, at)
    handleContinueRun(active, target.no, webMessage(command), deps.watchdogDeps())
    return outcome
  }

  if (command.type === 'retry') {
    const target = findTargetTicket(deps.store, command)
    if (target === null) {
      return reject('TICKET_NOT_FOUND', `ticket not found: ${command.ticketNo ?? command.ticketId}`)
    }
    const applied = findAppliedCommand(target, command.commandId)
    if (applied !== null) {
      if (
        applied.status === 'accepted' &&
        target.state === 'queued' &&
        !deps.isQueuedOrActive(target.id)
      ) {
        deps.markRerun(target.id)
        deps.enqueue(target)
      }
      return applied
    }
    if (!RETRYABLE_STATES.has(target.state)) {
      return rejectAndRecord(
        deps.store,
        target,
        command,
        'INVALID_STATE',
        `${target.no} 当前状态为 ${target.state}，不能重试`,
        at,
      )
    }
    const outcome: CommandOutcome = { status: 'accepted', ticketNo: target.no, data: {} }
    const queued = deps.store.applyUpdate(
      target.id,
      {
        state: 'queued',
        deploy: null,
        appliedCommand: recordApplied(command, outcome, at),
      },
      at,
    )
    deps.markRerun(queued.id)
    deps.enqueue(queued)
    return outcome
  }

  if (command.type === 'redeploy') {
    const target = findTargetTicket(deps.store, command)
    if (target === null) {
      return reject('TICKET_NOT_FOUND', `ticket not found: ${command.ticketNo ?? command.ticketId}`)
    }
    const applied = findAppliedCommand(target, command.commandId)
    if (applied !== null) {
      if (
        applied.status === 'accepted' &&
        target.state === 'gated' &&
        target.deploy == null &&
        !deps.isDeployQueuedOrActive(target.id)
      ) {
        deps.enqueueDeploy(target)
      }
      return applied
    }
    if (deps.deployConfig === null) {
      return rejectAndRecord(deps.store, target, command, 'INVALID_STATE', '部署能力未配置', at)
    }
    const canRedeploy =
      target.state === 'rolled_back' ||
      (target.state === 'gated' && target.deploy?.ok !== true)
    if (!canRedeploy) {
      return rejectAndRecord(
        deps.store,
        target,
        command,
        'INVALID_STATE',
        `${target.no} 当前状态为 ${target.state}，不能重新部署`,
        at,
      )
    }
    const outcome: CommandOutcome = { status: 'accepted', ticketNo: target.no, data: {} }
    const ready = deps.store.applyUpdate(
      target.id,
      {
        state: 'gated',
        deploy: null,
        appliedCommand: recordApplied(command, outcome, at),
      },
      at,
    )
    deps.enqueueDeploy(ready)
    return outcome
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
      } else if (existing.state === 'queued' && !deps.isQueuedOrActive(existing.id)) {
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
