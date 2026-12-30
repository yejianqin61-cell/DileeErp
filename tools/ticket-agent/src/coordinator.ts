import { randomUUID } from 'node:crypto'

import {
  buildTicketOutcomeSummary,
  coerceDispatchAction,
  createdTicketCard,
  decideRoute,
  deliverResultCard,
  enqueueCardTask,
  recoveredFailureCard,
  resultCard,
  summarize,
  type RouteDecision,
} from './coordinator-cards.ts'
import {
  CANCELLED_SUMMARY,
  executeWorkerCommand,
  formatTurnText,
  type CommandOutcome,
  type CommandRejectCode,
  type WorkerCommand,
  type WorkerCommandType,
} from './coordinator-commands.ts'
import { executeDeployBatch, type DeployTrigger } from './coordinator-deploy.ts'
import {
  combineAppendTurnsText,
  combineCreateTurnsText,
  inferConsumedBeforeAppend,
  inferConsumedTurns,
  recoverCoordinatorOnStartup,
  type StartupRecoveryResult,
} from './coordinator-recovery.ts'
import {
  buildRunWatchdog,
  handleContinueRun,
  handleKillRun,
  type ActiveRun,
  type CpuSampler,
  type WatchdogConfig,
} from './coordinator-watchdog.ts'
import {
  parseRevertCommand,
  revertBlocker,
  revertFailureDetail,
  revertPreviewText,
  revertResultCard,
} from './coordinator-revert.ts'
import { runDeploy, type DeployConfig } from './deploy.ts'
import {
  dispatch,
  summarizeTickets,
  type DispatchAction,
  type DispatchInput,
} from './dispatcher.ts'
import type { IncomingMessage } from './feishu-event.ts'
import type { FeishuCard, FeishuTransport } from './feishu-transport.ts'
import type { GitWorkspace, WorkspaceBegin } from './git-workspace.ts'
import {
  DEFAULT_GRACE_MS,
  DEFAULT_TIMEOUT_MS,
  runHarness,
  type HarnessEvent,
  type HarnessResult,
} from './harness-runner.ts'
import {
  INITIAL_PROGRESS,
  applyEvent,
  overviewText,
  progressCard,
  stateLabel,
  statusText,
  toStoredProgress,
  toView,
  type ProgressState,
  type ProgressView,
} from './progress.ts'
import {
  DEFAULT_ENVIRONMENT,
  buildAppendPrompt,
  buildCreatePrompt,
  type PromptEnvironment,
} from './prompt-builder.ts'
import { TicketStore, parseTicketNo, type StoredTicket } from './ticket-store.ts'

export { decideRoute, resultCard, summarize }
export type {
  CommandOutcome,
  CommandRejectCode,
  CpuSampler,
  RouteDecision,
  StartupRecoveryResult,
  WatchdogConfig,
  WorkerCommand,
  WorkerCommandType,
}

export interface CoordinatorOptions {
  store: TicketStore
  transport: FeishuTransport
  dshBin: string
  nodePath: string
  repoPath: string
  childEnv?: NodeJS.ProcessEnv
  timeoutMs?: number
  graceMs?: number
  log?: (line: string) => void
  now?: () => Date
  runHarnessImpl?: typeof runHarness
  dispatchImpl?: typeof dispatch
  dispatchKey?: string
  dispatchBaseUrl?: string
  dispatchModel?: string
  dispatchFetchImpl?: typeof fetch
  progressNoticeMs?: number
  cardUpdateMs?: number
  deployConfig?: DeployConfig | null
  deployImpl?: typeof runDeploy
  autoDeploy?: boolean
  workspace?: GitWorkspace | null
  watchdog?: WatchdogConfig | null
}

export interface HandleOutcome {
  readonly outcome:
    | 'created'
    | 'appended'
    | 'needs-info'
    | 'ran'
    | 'failed'
    | 'duplicate'
    | 'answered'
  readonly ticketNo?: string
  readonly state?: string
  readonly note?: string
}

const PROGRESS_PERSIST_MS = 5_000
const RERUNNABLE_STATES = new Set(['needs_info', 'failed'])

interface ResolvedOptions {
  store: TicketStore
  transport: FeishuTransport
  dshBin: string
  nodePath: string
  repoPath: string
  now: () => Date
  childEnv: NodeJS.ProcessEnv | undefined
  timeoutMs: number
  graceMs: number
  log: (line: string) => void
  runHarnessImpl: typeof runHarness
  dispatchImpl: typeof dispatch
  dispatchKey: string
  dispatchBaseUrl: string
  dispatchModel: string
  dispatchFetchImpl: typeof fetch | undefined
  progressNoticeMs: number
  cardUpdateMs: number
  deployConfig: DeployConfig | null
  deployImpl: typeof runDeploy
  autoDeploy: boolean
  workspace: GitWorkspace | null
  watchdog: WatchdogConfig | null
}

export class Coordinator {
  private readonly opts: ResolvedOptions
  private queue: Promise<unknown> = Promise.resolve()
  private answerQueue: Promise<unknown> = Promise.resolve()
  private cardChain: Promise<void> = Promise.resolve()
  private readonly pendingNotifications = new Set<Promise<void>>()
  private activeRun: ActiveRun | null = null
  private activeTicketId: string | null = null
  /** 已排入单车道队列、尚未进入 runTicket 执行的工单 id 集合（用于合并同单连续多次追加）。 */
  private readonly pendingTicketIds = new Set<string>()
  private readonly pendingDeployTicketIds = new Set<string>()
  /** 由 start_run 显式触发重跑的工单 id 集合。 */
  private readonly rerunTicketIds = new Set<string>()

  constructor(options: CoordinatorOptions) {
    this.opts = {
      store: options.store,
      transport: options.transport,
      dshBin: options.dshBin,
      nodePath: options.nodePath,
      repoPath: options.repoPath,
      now: options.now ?? (() => new Date()),
      childEnv: options.childEnv,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      graceMs: options.graceMs ?? DEFAULT_GRACE_MS,
      log: options.log ?? ((line) => console.log(line)),
      runHarnessImpl: options.runHarnessImpl ?? runHarness,
      dispatchImpl: options.dispatchImpl ?? dispatch,
      dispatchKey: options.dispatchKey ?? '',
      dispatchBaseUrl: options.dispatchBaseUrl ?? 'https://api.deepseek.com',
      dispatchModel: options.dispatchModel ?? 'deepseek-chat',
      dispatchFetchImpl: options.dispatchFetchImpl,
      progressNoticeMs: options.progressNoticeMs ?? 0,
      cardUpdateMs: options.cardUpdateMs ?? 20 * 1000,
      deployConfig: options.deployConfig ?? null,
      deployImpl: options.deployImpl ?? runDeploy,
      autoDeploy: options.autoDeploy ?? false,
      workspace: options.workspace ?? null,
      watchdog: options.watchdog ?? null,
    }
  }

  private stamp(): string {
    return this.opts.now().toISOString()
  }

  private nowMs(): number {
    return this.opts.now().getTime()
  }

  private envFor(ticketNo: string): PromptEnvironment {
    return {
      ...DEFAULT_ENVIRONMENT,
      repoPath: this.opts.repoPath,
      nodePath: this.opts.nodePath,
      ticketNo,
    }
  }

  private watchdogDeps() {
    return {
      store: this.opts.store,
      timeoutMs: this.opts.timeoutMs,
      nowMs: () => this.nowMs(),
      stamp: () => this.stamp(),
      log: this.opts.log,
      notify: (messageId: string | undefined, text: string) => this.notify(messageId, text),
      enqueueReply: (messageId: string, text: string) =>
        this.enqueueAnswer(() => this.reply(messageId, text)),
    }
  }

  private findTicketByMessageId(messageId: string): StoredTicket | null {
    return (
      this.opts.store
        .all()
        .find((ticket) => ticket.turns.some((turn) => turn.messageId === messageId)) ?? null
    )
  }

  async executeCommand(command: WorkerCommand): Promise<CommandOutcome> {
    try {
      return await executeWorkerCommand(command, {
        store: this.opts.store,
        transport: this.opts.transport,
        workspace: this.opts.workspace,
        deployConfig: this.opts.deployConfig,
        stamp: () => this.stamp(),
        log: this.opts.log,
        pendingAhead: () => this.pendingAhead(),
        enqueue: (ticket) => this.enqueue(ticket),
        isQueuedOrActive: (ticketId) =>
          this.pendingTicketIds.has(ticketId) ||
          this.activeTicketId === ticketId ||
          this.activeRun?.ticketId === ticketId,
        markRerun: (ticketId) => {
          this.rerunTicketIds.add(ticketId)
        },
        enqueueDeploy: (ticket) =>
          this.enqueueDeploy({
            kind: 'auto',
            chatId: ticket.chatId,
            ticketNo: ticket.no,
            messageId: ticket.turns[0]?.messageId ?? null,
            ticketId: ticket.id,
          }),
        isDeployQueuedOrActive: (ticketId) => this.pendingDeployTicketIds.has(ticketId),
        activeRun: () => this.activeRun,
        watchdogDeps: () => this.watchdogDeps(),
        reply: (messageId, text) => this.reply(messageId, text),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.opts.log(`[coord] executeCommand failed type=${command.type}: ${message}`)
      return { status: 'rejected', code: 'INTERNAL_ERROR', message }
    }
  }

  async handle(message: IncomingMessage): Promise<HandleOutcome> {
    const at = this.stamp()
    const route = decideRoute(this.opts.store, message)

    // 撤销指令按原话硬匹配，不问模型。
    const revert = parseRevertCommand(message.text)
    if (revert !== null) {
      const ticketNo = revert.ticketNo ?? (route.kind === 'append' ? route.ticket.no : null)
      if (ticketNo !== null) {
        return revert.confirmed
          ? await this.confirmRevert(ticketNo, message, at)
          : await this.previewRevert(ticketNo, message)
      }
    }

    const tickets = this.opts.store.all()

    const input: DispatchInput = {
      text: message.text,
      tickets: summarizeTickets(tickets, this.nowMs()),
      activeCount: tickets.filter(
        (ticket) => ticket.state === 'queued' || ticket.state === 'building',
      ).length,
      gated: tickets.filter((ticket) => ticket.state === 'gated').map((ticket) => ticket.no),
      deployEnabled: this.opts.deployConfig !== null,
      replyingToTicketNo: route.kind === 'append' ? route.ticket.no : null,
    }

    const dispatched = await this.opts.dispatchImpl(input, {
      apiKey: this.opts.dispatchKey,
      baseUrl: this.opts.dispatchBaseUrl,
      model: this.opts.dispatchModel,
      log: this.opts.log,
      ...(this.opts.dispatchFetchImpl === undefined
        ? {}
        : { fetchImpl: this.opts.dispatchFetchImpl }),
    })
    this.opts.log(
      `[coord] dispatch=${dispatched.action.kind} source=${dispatched.source}` +
        (dispatched.error === undefined ? '' : ` error=${dispatched.error}`),
    )

    const action = coerceDispatchAction(route, dispatched.action, this.opts.log)
    return await this.execute(action, message, route, at)
  }

  private async execute(
    action: DispatchAction,
    message: IncomingMessage,
    route: RouteDecision,
    at: string,
  ): Promise<HandleOutcome> {
    if (action.kind === 'deploy') {
      this.enqueueDeploy({ kind: 'command', messageId: message.messageId })
      return { outcome: 'answered', note: 'deploy:command' }
    }
    if (action.kind === 'status') {
      const answer = this.statusAnswer(action.ticketNo)
      this.enqueueAnswer(() => this.reply(message.messageId, answer))
      return {
        outcome: 'answered',
        note: 'status',
        ...(action.ticketNo === null ? {} : { ticketNo: action.ticketNo }),
      }
    }
    if (action.kind === 'reply') {
      this.enqueueAnswer(() => this.reply(message.messageId, action.text))
      return { outcome: 'answered', note: 'reply' }
    }
    if (action.kind === 'ask_more_info') {
      return await this.askMoreInfo(action.question, action.ticketNo, message, at)
    }
    if (action.kind === 'start_run') {
      return await this.startRun(action.ticketNo, message, at)
    }
    if (action.kind === 'revert_ticket') {
      return await this.previewRevert(action.ticketNo, message)
    }
    if (action.kind === 'kill_run') {
      return handleKillRun(this.activeRun, action.ticketNo, message, this.watchdogDeps())
    }
    if (action.kind === 'continue_run') {
      return handleContinueRun(this.activeRun, action.ticketNo, message, this.watchdogDeps())
    }
    if (action.kind === 'append_ticket') {
      return await this.appendTicket(action, message, route, at)
    }
    return await this.createTicket(action, message, at)
  }

  private async reply(messageId: string, text: string, options?: { kind?: 'question' }): Promise<void> {
    try {
      if (options?.kind) {
        await this.opts.transport.replyText(messageId, text, options)
      } else {
        await this.opts.transport.replyText(messageId, text)
      }
    } catch (error) {
      this.opts.log(
        `[coord] reply failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  private async askMoreInfo(
    question: string,
    ticketNo: string | null,
    message: IncomingMessage,
    at: string,
  ): Promise<HandleOutcome> {
    if (ticketNo !== null) {
      const existing = this.opts.store.getByNo(ticketNo)
      if (existing !== null) {
        await this.reply(message.messageId, question, { kind: 'question' })
        this.opts.log(`[coord] ask-more-info ${existing.no}`)
        return {
          outcome: 'answered',
          ticketNo: existing.no,
          note: 'ask-more-info',
          state: existing.state,
        }
      }
    }
    const dup = this.findTicketByMessageId(message.messageId)
    if (dup !== null) {
      this.opts.log(`[coord] duplicate ask-more-info messageId=${message.messageId} ticket=${dup.no}`)
      return { outcome: 'duplicate', ticketNo: dup.no, state: dup.state }
    }
    const ticket = this.opts.store.create({
      messageId: message.messageId,
      chatId: message.chatId,
      text: message.text,
      at,
      state: 'needs_info',
    })
    this.opts.store.setConsumedTurns(ticket.id, 0, at)
    await this.reply(message.messageId, question, { kind: 'question' })
    this.opts.log(`[coord] needs-info ${ticket.no}`)
    return { outcome: 'needs-info', ticketNo: ticket.no, state: ticket.state }
  }

  private statusAnswer(ticketNo: string | null): string {
    const nowMs = this.nowMs()
    const tickets = this.opts.store.all()
    if (ticketNo === null) return overviewText({ tickets, nowMs })

    const ticket = tickets.find((candidate) => candidate.no === ticketNo) ?? null
    if (ticket === null) {
      const recent = tickets
        .slice(-3)
        .map((candidate) => `${candidate.no}（${stateLabel(candidate.state)}）`)
      const tail = recent.length > 0 ? `最近的工单：${recent.join('、')}。` : '目前还没有工单。'
      return `没找到 ${ticketNo}。${tail}`
    }
    return statusText({ ticket, nowMs, queueAhead: this.queueAhead(ticket) })
  }

  private queueAhead(ticket: StoredTicket): number {
    if (ticket.state !== 'queued') return 0
    const mine = parseTicketNo(ticket.no)
    const tickets = this.opts.store.all()
    const building = tickets.some((candidate) => candidate.state === 'building') ? 1 : 0
    const queuedBefore = tickets.filter(
      (candidate) => candidate.state === 'queued' && parseTicketNo(candidate.no) < mine,
    ).length
    return building + queuedBefore
  }

  private pendingAhead(): number {
    return this.opts.store
      .all()
      .filter((ticket) => ticket.state === 'queued' || ticket.state === 'building').length
  }

  private async createTicket(
    action: Extract<DispatchAction, { kind: 'create_ticket' }>,
    message: IncomingMessage,
    at: string,
  ): Promise<HandleOutcome> {
    const duplicate = this.findTicketByMessageId(message.messageId)
    if (duplicate !== null) {
      this.opts.log(
        `[coord] duplicate create messageId=${message.messageId} ticket=${duplicate.no} state=${duplicate.state}`,
      )
      return { outcome: 'duplicate', ticketNo: duplicate.no, state: duplicate.state }
    }

    const ticket = this.opts.store.create({
      messageId: message.messageId,
      chatId: message.chatId,
      text: message.text,
      at,
      state: 'received',
      hint: action.hint ?? null,
    })
    this.opts.store.setConsumedTurns(ticket.id, 0, at)
    const ahead = this.pendingAhead()
    const sent = await this.opts.transport.sendCard(
      ticket.chatId,
      createdTicketCard({
        ticketNo: ticket.no,
        ahead,
        ...(action.title === undefined ? {} : { title: action.title }),
        userText: message.text,
      }),
    )
    this.opts.store.bindCard(ticket.id, sent.messageId, at)
    const queued = this.opts.store.setState(ticket.id, 'queued', at)

    this.opts.log(`[coord] created ${ticket.no} card=${sent.messageId} ahead=${ahead}`)
    this.enqueue(queued)
    return { outcome: 'created', ticketNo: ticket.no, state: 'queued' }
  }

  private async appendTicket(
    action: Extract<DispatchAction, { kind: 'append_ticket' }>,
    message: IncomingMessage,
    route: RouteDecision,
    at: string,
  ): Promise<HandleOutcome> {
    const target =
      route.kind === 'append' ? route.ticket : this.opts.store.getByNo(action.ticketNo)
    if (target === null) {
      await this.reply(
        message.messageId,
        `没找到 ${action.ticketNo}。如果这是新需求，直接说要改哪里就行，我另开一张单。`,
      )
      return { outcome: 'answered', note: 'append-missing' }
    }

    const latestTarget = this.opts.store.get(target.id) ?? target
    if (latestTarget.revertOf !== undefined) {
      await this.reply(
        message.messageId,
        `${latestTarget.no} 是撤销单，不接追加需求。要改什么，直接发一条新消息（不要回复这张卡片）。`,
      )
      return { outcome: 'answered', ticketNo: latestTarget.no, note: 'append-revert' }
    }
    if (latestTarget.turns.some((turn) => turn.messageId === message.messageId)) {
      this.opts.log(
        `[coord] duplicate append messageId=${message.messageId} ticket=${latestTarget.no}`,
      )
      return { outcome: 'duplicate', ticketNo: latestTarget.no, state: latestTarget.state }
    }

    const isBusy = latestTarget.state === 'building' || latestTarget.state === 'deploying'
    const ticket = this.opts.store.applyUpdate(
      latestTarget.id,
      {
        ...(latestTarget.consumedTurns === undefined
          ? { consumedTurns: inferConsumedBeforeAppend(latestTarget) }
          : {}),
        appendTurn: {
          messageId: message.messageId,
          text: message.text,
          at,
          hint: action.hint ?? null,
        },
        ...(isBusy ? {} : { state: 'queued', deploy: null }),
      },
      at,
    )

    this.opts.log(
      `[coord] append ${ticket.no} reason=${route.kind === 'append' ? route.reason : '模型指名'} state=${ticket.state}`,
    )
    await this.reply(
      ticket.cardMessageId ?? message.messageId,
      `已收到 ${ticket.no} 的追加需求，排队中。`,
    )
    this.enqueue(ticket)
    return { outcome: 'appended', ticketNo: ticket.no, state: ticket.state }
  }

  private async startRun(
    ticketNo: string,
    message: IncomingMessage,
    at: string,
  ): Promise<HandleOutcome> {
    const ticket = this.opts.store.getByNo(ticketNo)
    if (ticket === null) {
      await this.reply(message.messageId, `没找到 ${ticketNo}。`)
      return { outcome: 'answered', note: 'start-run-missing' }
    }
    if (!RERUNNABLE_STATES.has(ticket.state)) {
      await this.reply(
        message.messageId,
        `${ticket.no} 现在是「${stateLabel(ticket.state)}」，重跑不会带来新结果。要有新改动，直接说改哪里。`,
      )
      return { outcome: 'answered', ticketNo: ticket.no, state: ticket.state, note: 'start-run-skip' }
    }
    this.rerunTicketIds.add(ticket.id)
    const queued = this.opts.store.applyUpdate(ticket.id, { state: 'queued', deploy: null }, at)
    await this.reply(ticket.cardMessageId ?? message.messageId, `${ticket.no} 重新排队开工。`)
    this.enqueue(queued)
    return { outcome: 'ran', ticketNo: ticket.no, state: 'queued' }
  }

  /** 能撤销就返回影响面；否则直接回原因并返回 null。 */
  private async checkRevert(ticketNo: string, message: IncomingMessage) {
    const refuse = async (text: string): Promise<null> => {
      await this.reply(message.messageId, text)
      return null
    }
    const workspace = this.opts.workspace
    if (workspace === null) return await refuse('这台机器没开工单分支隔离，撤销指令用不了。')
    const target = this.opts.store.getByNo(ticketNo)
    if (target === null) return await refuse(`没找到 ${ticketNo}。`)
    const blocker = revertBlocker(target, this.opts.store.all())
    if (blocker !== null) return await refuse(blocker)
    try {
      const impact = await workspace.revertImpact(target.no)
      if (impact.merges.length === 0) {
        return await refuse(`主干历史里找不到 ${target.no} 的合入记录（没合入过，或历史已重置），没法自动撤销。`)
      }
      return { target, impact }
    } catch (error) {
      this.opts.log(`[coord] revert impact failed ${target.no}: ${String(error)}`)
      return await refuse(`读取 ${target.no} 的改动记录失败，没有做任何改动。`)
    }
  }

  private async previewRevert(ticketNo: string, message: IncomingMessage): Promise<HandleOutcome> {
    const checked = await this.checkRevert(ticketNo, message)
    if (checked !== null) {
      await this.reply(message.messageId, revertPreviewText(checked.target, checked.impact))
    }
    return { outcome: 'answered', ticketNo, note: 'revert-preview' }
  }

  private async confirmRevert(
    ticketNo: string,
    message: IncomingMessage,
    at: string,
  ): Promise<HandleOutcome> {
    const duplicate = this.findTicketByMessageId(message.messageId)
    if (duplicate !== null) return { outcome: 'duplicate', ticketNo: duplicate.no, state: duplicate.state }
    const checked = await this.checkRevert(ticketNo, message)
    if (checked === null) return { outcome: 'answered', ticketNo, note: 'revert-refused' }

    const ticket = this.opts.store.create({
      messageId: message.messageId,
      chatId: message.chatId,
      text: message.text,
      at,
      state: 'received',
      revertOf: checked.target.no,
    })
    this.opts.store.setConsumedTurns(ticket.id, 0, at)
    const sent = await this.opts.transport.sendCard(
      ticket.chatId,
      createdTicketCard({
        ticketNo: ticket.no,
        ahead: this.pendingAhead(),
        title: `撤销 ${checked.target.no}`,
        userText: message.text,
      }),
    )
    this.opts.store.bindCard(ticket.id, sent.messageId, at)
    const queued = this.opts.store.setState(ticket.id, 'queued', at)
    this.opts.log(`[coord] created revert ${ticket.no} of ${checked.target.no}`)
    this.enqueue(queued)
    return { outcome: 'created', ticketNo: ticket.no, state: 'queued' }
  }

  /** 撤销单的执行：建分支 → git revert → 合入主干，之后和普通工单一样部署。 */
  private async runRevert(ticket: StoredTicket, targetNo: string): Promise<void> {
    const startedAtMs = this.nowMs()
    this.opts.store.setState(ticket.id, 'building', this.stamp())

    let ok = false
    let detail: string
    const workspace = this.opts.workspace
    if (workspace === null) {
      detail = '这台机器没开工单分支隔离，撤销没有执行。'
    } else {
      let begun = false
      try {
        const branch = await workspace.begin(ticket.no)
        begun = true
        this.opts.store.setBranch(ticket.id, branch.branch, branch.baseSha, this.stamp())
        const impact = await workspace.revertImpact(targetNo)
        const outcome = await workspace.revertMerges(ticket.no, targetNo, impact.merges)
        if (outcome.status === 'reverted') {
          const finish = await workspace.finishSuccess(ticket.no)
          ok = finish.merged
          detail = ok
            ? `已撤掉 ${targetNo} 的代码改动并合入主干${impact.touchesDatabase ? '；数据库结构和数据保留' : ''}。`
            : `撤销提交没能合入主干：${finish.detail}`
        } else {
          await workspace.finishFailure(ticket.no)
          detail = revertFailureDetail(targetNo, outcome)
        }
      } catch (error) {
        detail = `撤销出错，主干没有改：${error instanceof Error ? error.message : String(error)}`
        if (begun) await workspace.finishFailure(ticket.no)
      }
    }

    const at = this.stamp()
    this.opts.store.setResult(
      ticket.id,
      { outcome: ok ? 'completed' : 'failed', summary: detail, durationMs: this.nowMs() - startedAtMs, at },
      at,
    )
    this.opts.store.setState(ticket.id, ok ? 'gated' : 'failed', at)
    if (ok) {
      this.opts.store.setConsumedTurns(ticket.id, ticket.turns.length, at)
      const target = this.opts.store.getByNo(targetNo)
      if (target !== null) this.opts.store.setRevertedBy(target.id, ticket.no, at)
    }
    this.scheduleCard(ticket.id, (current) =>
      revertResultCard({ ticket: current, ok, detail, willDeploy: this.opts.autoDeploy }),
    )
    await this.cardChain
    await this.notify(ticket.turns[0]?.messageId, `${ticket.no}：${detail}`)
    this.opts.log(`[coord] revert ${ticket.no} of ${targetNo} ok=${String(ok)} ${detail}`)

    if (ok && this.opts.autoDeploy) {
      this.enqueueDeploy({
        kind: 'auto',
        chatId: ticket.chatId,
        ticketNo: ticket.no,
        messageId: ticket.turns[0]?.messageId ?? null,
      })
    }
  }

  private enqueue(ticket: StoredTicket): void {
    if (this.pendingTicketIds.has(ticket.id)) return
    this.pendingTicketIds.add(ticket.id)
    this.queue = this.queue
      .then(() => {
        this.pendingTicketIds.delete(ticket.id)
        return this.runTicket(ticket)
      })
      .catch((error: unknown) => {
        this.pendingTicketIds.delete(ticket.id)
        this.opts.log(
          `[coord] queue error ${ticket.no}: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
  }

  private enqueueAnswer(task: () => Promise<void>): Promise<void> {
    const next = this.answerQueue.then(task).catch((error: unknown) => {
      this.opts.log(
        `[coord] answer error: ${error instanceof Error ? error.message : String(error)}`,
      )
    })
    this.answerQueue = next
    return next
  }

  recoverOnStartup(): StartupRecoveryResult {
    return recoverCoordinatorOnStartup({
      store: this.opts.store,
      stamp: () => this.stamp(),
      log: this.opts.log,
      autoDeploy: this.opts.autoDeploy,
      deployEnabled: this.opts.deployConfig !== null,
      enqueue: (ticket, forceRerun) => {
        if (forceRerun) this.rerunTicketIds.add(ticket.id)
        this.enqueue(ticket)
      },
      scheduleCard: (ticketId, build) => this.scheduleCard(ticketId, build),
      enqueueAutoDeploy: ({ chatId, ticketNo, messageId }) =>
        this.enqueueDeploy({ kind: 'auto', chatId, ticketNo, messageId }),
    })
  }

  async drain(): Promise<void> {
    for (;;) {
      const runQueue = this.queue
      const answers = this.answerQueue
      const cards = this.cardChain
      const notifications = [...this.pendingNotifications]
      await runQueue
      await answers
      await cards
      if (notifications.length > 0) await Promise.allSettled(notifications)
      if (
        runQueue === this.queue &&
        answers === this.answerQueue &&
        cards === this.cardChain &&
        this.pendingNotifications.size === 0
      ) {
        return
      }
    }
  }

  private async runTicket(ticket: StoredTicket): Promise<void> {
    const latest = this.opts.store.get(ticket.id)
    if (latest === null) return
    if (latest.state === 'failed' && latest.result?.summary === CANCELLED_SUMMARY) {
      this.rerunTicketIds.delete(latest.id)
      this.opts.log(`[coord] skip cancelled ${latest.no}`)
      return
    }

    if (latest.revertOf !== undefined) {
      this.rerunTicketIds.delete(latest.id)
      return await this.runRevert(latest, latest.revertOf)
    }

    const isExplicitRerun = this.rerunTicketIds.delete(latest.id)
    const consumedCount = inferConsumedTurns(latest)
    const turnsSnapshot = latest.turns
    const unconsumedTurns = turnsSnapshot.slice(consumedCount)
    if (unconsumedTurns.length === 0 && !isExplicitRerun) {
      this.opts.log(`[coord] skip empty run ${latest.no} (all ${turnsSnapshot.length} turns consumed)`)
      return
    }

    const startedAtMs = this.nowMs()
    const startedAt = new Date(startedAtMs).toISOString()
    const at = this.stamp()
    this.activeTicketId = latest.id
    try {
      this.opts.store.applyUpdate(latest.id, { state: 'building', deploy: null }, at)

    let progress: ProgressState = INITIAL_PROGRESS
    let view: ProgressView = toView(progress, startedAtMs)
    const firstMessageId = turnsSnapshot[0]?.messageId

    this.scheduleCardUpdate(latest.id, view, startedAtMs)
    await this.notify(firstMessageId, `${latest.no} 已开工，预计 10–20 分钟。`)

    let lastCardAt = startedAtMs
    let lastPersistAt = startedAtMs
    let lastPhase = progress.phase
    let closingNotified = false

    const persist = (force: boolean): void => {
      const nowMs = this.nowMs()
      if (!force && nowMs - lastPersistAt < PROGRESS_PERSIST_MS) return
      lastPersistAt = nowMs
      const updatedAt = new Date(nowMs).toISOString()
      try {
        this.opts.store.setProgress(
          latest.id,
          toStoredProgress({ view, startedAt, updatedAt }),
          updatedAt,
        )
      } catch (error) {
        this.opts.log(
          `[coord] persist progress failed ${latest.no}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    persist(true)

    const onEvent = (event: HarnessEvent): void => {
      progress = applyEvent(progress, event)
      view = toView(progress, startedAtMs)
      const nowMs = this.nowMs()
      const phaseChanged = progress.phase !== lastPhase
      if (phaseChanged) lastPhase = progress.phase

      persist(phaseChanged)

      if (phaseChanged || nowMs - lastCardAt >= this.opts.cardUpdateMs) {
        lastCardAt = nowMs
        this.scheduleCardUpdate(latest.id, view, nowMs)
      }

      if (phaseChanged && progress.phase === 'finishing' && !closingNotified) {
        closingNotified = true
        void this.notify(firstMessageId, `${latest.no} 在收尾，马上出结果。`)
      }
    }

    let result: HarnessResult
    let workspaceBegun: WorkspaceBegin | null = null
    if (this.opts.workspace !== null) {
      try {
        workspaceBegun = await this.opts.workspace.begin(latest.no, {
          resume: latest.resume === true,
        })
        this.opts.store.setBranch(
          latest.id,
          workspaceBegun.branch,
          workspaceBegun.baseSha,
          this.stamp(),
        )
        if (latest.resume === true) this.opts.store.setResume(latest.id, false, this.stamp())
      } catch (error) {
        const errText = error instanceof Error ? error.message : String(error)
        const failSummary = `工作区准备工单分支失败，已中止执行以保护主干：${errText}`
        this.opts.log(`[coord] workspace begin failed ${latest.no}: ${errText}`)
        const failAt = this.stamp()
        this.opts.store.setResult(
          latest.id,
          { outcome: 'failed', summary: failSummary, durationMs: 0, at: failAt },
          failAt,
        )
        const failedTicket = this.opts.store.setState(latest.id, 'failed', failAt)
        this.scheduleCard(latest.id, (cur) => recoveredFailureCard(cur, failSummary))
        await this.cardChain
        if (failedTicket.cardMessageId === null) {
          try {
            const sent = await this.opts.transport.sendCard(
              failedTicket.chatId,
              recoveredFailureCard(failedTicket, failSummary),
            )
            this.opts.store.bindCard(failedTicket.id, sent.messageId, this.stamp())
          } catch (cardErr) {
            this.opts.log(`[coord] send workspace-fail card failed ${latest.no}: ${String(cardErr)}`)
          }
        }
        return
      }
    }

    const hasPriorSession = latest.sessionId !== null && consumedCount > 0
    const activeTurns =
      unconsumedTurns.length > 0 ? unconsumedTurns : turnsSnapshot.slice(-1)
    const userTextForRun = hasPriorSession
      ? combineAppendTurnsText(activeTurns.map((turn) => ({ ...turn, text: formatTurnText(turn) })))
      : combineCreateTurnsText(turnsSnapshot.map((turn) => ({ ...turn, text: formatTurnText(turn) })))
    const lastHint =
      [...(hasPriorSession ? activeTurns : turnsSnapshot)]
        .reverse()
        .find((turn) => turn.hint !== undefined && turn.hint !== null)?.hint ?? undefined

    try {
      const env = this.envFor(latest.no)
      const prompt = hasPriorSession
        ? buildAppendPrompt({
            env,
            userText: userTextForRun,
            ...(lastHint === undefined ? {} : { hint: lastHint }),
            previousTurns: consumedCount,
          })
        : buildCreatePrompt({
            env,
            userText: userTextForRun,
            ...(lastHint === undefined ? {} : { hint: lastHint }),
          })

      const runId = `ticket-${latest.no}-${startedAtMs}-${randomUUID().slice(0, 8)}`
      const controller = new AbortController()
      const runControl: ActiveRun = {
        runId,
        ticketId: latest.id,
        ticketNo: latest.no,
        chatId: latest.chatId,
        messageId: firstMessageId ?? null,
        startedAtMs,
        controller,
        sampler: null,
        askedAtMs: null,
        continuedAtMs: null,
        needsBaselineSample: false,
        decision: null,
      }
      this.activeRun = runControl
      const watchdog = buildRunWatchdog(
        this.opts.watchdog,
        latest,
        runControl,
        this.watchdogDeps(),
      )

      this.opts.log(
        `[coord] run ${latest.no} runId=${runId} append=${String(hasPriorSession)} session=${latest.sessionId ?? '(new)'}`,
      )
      result = await this.opts.runHarnessImpl({
        dshBin: this.opts.dshBin,
        nodePath: this.opts.nodePath,
        cwd: this.opts.repoPath,
        prompt,
        runId,
        ...(latest.sessionId === null ? {} : { sessionId: latest.sessionId }),
        timeoutMs: this.opts.timeoutMs,
        graceMs: this.opts.graceMs,
        abortSignal: controller.signal,
        ...(watchdog === null ? {} : { watchdog }),
        ...(this.opts.childEnv === undefined ? {} : { env: this.opts.childEnv }),
        onEvent,
      })
    } finally {
      this.activeRun = null
    }

    if (result.sessionId !== null && result.sessionId !== latest.sessionId) {
      this.opts.store.bindSession(latest.id, result.sessionId, this.stamp())
    }

    let workspaceNote = ''
    let workspaceMerged: boolean | null = null
    if (this.opts.workspace !== null && workspaceBegun !== null) {
      try {
        const finish =
          result.outcome === 'completed'
            ? await this.opts.workspace.finishSuccess(latest.no)
            : await this.opts.workspace.finishFailure(latest.no)
        workspaceMerged = finish.merged
        if (finish.stashed !== null) {
          this.opts.store.setStash(latest.id, finish.stashed, this.stamp())
        }
        const parts: string[] = []
        if (!finish.merged) parts.push('未合入主干')
        parts.push(finish.detail)
        if (finish.stashed !== null) parts.push(`残留已暂存为 ${finish.stashed}`)
        workspaceNote = `分支 ${workspaceBegun.branch}：${parts.join('；')}`
        this.opts.log(
          `[coord] workspace ${latest.no} merged=${String(finish.merged)} ${workspaceNote}`,
        )
      } catch (error) {
        workspaceNote = `分支收尾失败：${error instanceof Error ? error.message : String(error)}`
        this.opts.log(`[coord] workspace finish failed ${latest.no}: ${workspaceNote}`)
      }
    }

    const mergedOk = workspaceMerged === null ? true : workspaceMerged
    const succeeded = result.outcome === 'completed' && mergedOk
    if (succeeded) {
      this.opts.store.setConsumedTurns(latest.id, turnsSnapshot.length, this.stamp())
    }

    const currentAfterRun = this.opts.store.get(latest.id)
    const hasMorePendingTurns =
      (currentAfterRun !== null && currentAfterRun.turns.length > turnsSnapshot.length) ||
      this.pendingTicketIds.has(latest.id)
    const nextState = hasMorePendingTurns ? 'queued' : succeeded ? 'gated' : 'failed'

    const { outcome, summary } = buildTicketOutcomeSummary(result, workspaceNote)
    try {
      this.opts.store.setResult(
        latest.id,
        { outcome, summary, durationMs: result.durationMs, at: this.stamp() },
        this.stamp(),
      )
    } catch (error) {
      this.opts.log(`[coord] persist result failed ${latest.no}: ${String(error)}`)
    }
    this.opts.store.setState(latest.id, nextState, this.stamp())

    const refreshed = this.opts.store.get(latest.id)
    if (refreshed === null) return
    await this.cardChain
    await deliverResultCard(
      {
        store: this.opts.store,
        transport: this.opts.transport,
        stamp: () => this.stamp(),
        log: this.opts.log,
      },
      refreshed,
      result,
      userTextForRun,
      workspaceNote,
    )

    if (this.opts.autoDeploy && succeeded && !hasMorePendingTurns) {
      this.enqueueDeploy({
        kind: 'auto',
        chatId: latest.chatId,
        ticketNo: latest.no,
        messageId: firstMessageId ?? null,
      })
    } else if (this.opts.autoDeploy && result.outcome === 'completed' && !mergedOk) {
      this.opts.log(`[coord] skip deploy ${latest.no}：完成了但主干没有改动，没有可上线的产出`)
    }

    this.opts.log(
      `[coord] done ${latest.no} outcome=${result.outcome} state=${nextState} duration=${result.durationMs}ms tools=${result.counts.toolCalls} subagents=${result.counts.subagentCalls}`,
    )
    } finally {
      if (this.activeTicketId === latest.id) {
        this.activeTicketId = null
      }
    }
  }

  private enqueueDeploy(trigger: DeployTrigger): void {
    const trackedId = trigger.kind === 'auto' ? trigger.ticketId : undefined
    if (trackedId !== undefined) {
      if (this.pendingDeployTicketIds.has(trackedId)) return
      this.pendingDeployTicketIds.add(trackedId)
    }
    this.queue = this.queue
      .then(() =>
        executeDeployBatch(trigger, {
          store: this.opts.store,
          transport: this.opts.transport,
          deployConfig: this.opts.deployConfig,
          deployImpl: this.opts.deployImpl,
          nowMs: () => this.nowMs(),
          stamp: () => this.stamp(),
          log: this.opts.log,
          scheduleCard: (ticketId, build) => this.scheduleCard(ticketId, build),
          flushCards: () => this.cardChain,
        }),
      )
      .catch((error: unknown) => {
        this.opts.log(
          `[coord] deploy error: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
      .finally(() => {
        if (trackedId !== undefined) {
          this.pendingDeployTicketIds.delete(trackedId)
        }
      })
  }

  private scheduleCardUpdate(ticketId: string, view: ProgressView, nowMs: number): void {
    if (this.opts.cardUpdateMs < 0) return
    this.scheduleCard(ticketId, (ticket) =>
      progressCard({ ticketNo: ticket.no, view, nowMs, queueAhead: 0 }),
    )
  }

  private scheduleCard(ticketId: string, build: (ticket: StoredTicket) => FeishuCard): void {
    this.cardChain = enqueueCardTask(
      this.cardChain,
      { store: this.opts.store, transport: this.opts.transport, log: this.opts.log },
      ticketId,
      build,
    )
  }

  private async notify(messageId: string | undefined, text: string): Promise<void> {
    if (messageId === undefined || messageId.length === 0) return
    const task = this.reply(messageId, text)
    this.pendingNotifications.add(task)
    try {
      await task
    } finally {
      this.pendingNotifications.delete(task)
    }
  }
}
