import { randomUUID } from 'node:crypto'

import type { FeishuCard, FeishuMessageRef, FeishuTransport, ReplyTextOptions } from './feishu-transport.ts'

export interface ChannelRouterOptions {
  feishu: FeishuTransport | null
  onNotice?: (target: string, text: string, options?: ReplyTextOptions) => void
  log?: (line: string) => void
}

function isWebTarget(target: string): boolean {
  return target.startsWith('web:')
}

export class ChannelRouter implements FeishuTransport {
  private readonly feishu: FeishuTransport | null
  private readonly onNotice: ((target: string, text: string, options?: ReplyTextOptions) => void) | undefined
  private readonly log: (line: string) => void

  constructor(options: ChannelRouterOptions) {
    this.feishu = options.feishu
    this.onNotice = options.onNotice
    this.log = options.log ?? ((line) => console.log(line))
  }

  async sendText(chatId: string, text: string): Promise<FeishuMessageRef> {
    if (isWebTarget(chatId)) {
      this.onNotice?.(chatId, text)
      return { messageId: `web-msg:${randomUUID()}` }
    }
    if (this.feishu === null) {
      this.log(`[router] drop sendText chatId=${chatId}`)
      return { messageId: `noop:${randomUUID()}` }
    }
    return await this.feishu.sendText(chatId, text)
  }

  async sendCard(chatId: string, card: FeishuCard): Promise<FeishuMessageRef> {
    if (isWebTarget(chatId)) {
      return { messageId: `web-card:${randomUUID()}` }
    }
    if (this.feishu === null) {
      this.log(`[router] drop sendCard chatId=${chatId} title=${card.title}`)
      return { messageId: `noop:${randomUUID()}` }
    }
    return await this.feishu.sendCard(chatId, card)
  }

  async updateCard(messageId: string, card: FeishuCard): Promise<void> {
    if (isWebTarget(messageId) || messageId.startsWith('web-card:')) {
      return
    }
    if (this.feishu === null) {
      this.log(`[router] drop updateCard messageId=${messageId} title=${card.title}`)
      return
    }
    await this.feishu.updateCard(messageId, card)
  }

  async replyText(messageId: string, text: string, options?: ReplyTextOptions): Promise<FeishuMessageRef> {
    if (isWebTarget(messageId)) {
      this.onNotice?.(messageId, text, options)
      return { messageId: `web-msg:${randomUUID()}` }
    }
    if (this.feishu === null) {
      this.log(`[router] drop replyText messageId=${messageId}`)
      return { messageId: `noop:${randomUUID()}` }
    }
    return await this.feishu.replyText(messageId, text)
  }
}
