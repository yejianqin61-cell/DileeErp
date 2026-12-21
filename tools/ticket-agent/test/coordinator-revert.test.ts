/** 端到端：真实 git 仓库里撤销工单，断言主干上的最终内容。 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

import { parseRevertCommand } from '../src/coordinator-revert.ts'
import { Coordinator } from '../src/coordinator.ts'
import { FakeFeishuTransport } from '../src/feishu-fake.ts'
import type { IncomingMessage } from '../src/feishu-event.ts'
import { GitWorkspace } from '../src/git-workspace.ts'
import { TicketStore } from '../src/ticket-store.ts'

function setup() {
  const repo = mkdtempSync(join(tmpdir(), 'dilee-revert-'))
  const storeDir = mkdtempSync(join(tmpdir(), 'dilee-revert-store-'))
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  const write = (file: string, content: string) => {
    mkdirSync(dirname(join(repo, file)), { recursive: true })
    writeFileSync(join(repo, file), content)
  }
  git('init', '-b', 'main')
  git('config', 'user.name', 'test')
  git('config', 'user.email', 'test@example.com')
  git('config', 'core.autocrlf', 'false')
  write('app.txt', 'base\n')
  git('add', '-A')
  git('commit', '-m', 'init')

  const store = new TicketStore(storeDir)
  const transport = new FakeFeishuTransport()
  const coordinator = new Coordinator({
    store,
    transport,
    dshBin: '/fake/dsh.js',
    nodePath: '/fake/node',
    repoPath: repo,
    log: () => {},
    dispatchImpl: async () => ({ action: { kind: 'reply', text: '模型' }, source: 'model' }),
    workspace: new GitWorkspace({ repoPath: repo, mainBranch: 'main' }),
    runHarnessImpl: async () => {
      throw new Error('撤销不应启动 Coding Agent')
    },
  })

  /** 造一张已上线的工单：分支上改文件后 --no-ff 合入。 */
  const ship = (files: Record<string, string>) => {
    const ticket = store.create({
      messageId: `om_ship_${store.all().length}`,
      chatId: 'oc_1',
      text: '加一列',
      at: new Date().toISOString(),
      state: 'done',
    })
    git('checkout', '-b', 'work')
    for (const [file, content] of Object.entries(files)) write(file, content)
    git('add', '-A')
    git('commit', '-m', ticket.no)
    git('checkout', 'main')
    git('merge', '--no-ff', '-m', `merge(${ticket.no}): 工单收尾合入`, 'work')
    git('branch', '-d', 'work')
    return ticket
  }

  let seq = 0
  const say = async (text: string) => {
    seq += 1
    const outcome = await coordinator.handle({
      messageId: `om_say_${seq}`,
      chatId: 'oc_1',
      chatType: 'group',
      senderOpenId: 'ou_user',
      senderType: 'user',
      text,
      mentionsBot: true,
      eventId: `ev_${seq}`,
      createTime: '1763265600000',
      threadId: null,
      parentId: null,
      rootId: null,
    } satisfies IncomingMessage)
    await coordinator.drain()
    return outcome
  }

  return {
    store,
    transport,
    git,
    ship,
    say,
    read: (file: string) => readFileSync(join(repo, file), 'utf8'),
    has: (file: string) => existsSync(join(repo, file)),
    cleanup: () => {
      rmSync(repo, { recursive: true, force: true })
      rmSync(storeDir, { recursive: true, force: true })
    },
  }
}

test('指令解析：整句才算，普通需求不命中', () => {
  assert.deepEqual(parseRevertCommand('撤销55号工单'), { confirmed: false, ticketNo: 'T-0055' })
  assert.deepEqual(parseRevertCommand('确认撤销 T-0055。'), { confirmed: true, ticketNo: 'T-0055' })
  assert.deepEqual(parseRevertCommand('撤销这张单'), { confirmed: false, ticketNo: null })
  assert.equal(parseRevertCommand('撤销按钮点了没反应'), null)
  assert.equal(parseRevertCommand('撤销55号订单的入库'), null)
})

test('预览不改主干；确认后撤掉该单，后续工单保留', async () => {
  const ctx = setup()
  try {
    const first = ctx.ship({ 'a.txt': '功能A\n' })
    ctx.ship({ 'b.txt': '功能B\n' })
    const before = ctx.git('rev-parse', 'main')

    await ctx.say(`撤销 ${first.no}`)
    assert.equal(ctx.git('rev-parse', 'main'), before)

    const outcome = await ctx.say(`确认撤销 ${first.no}`)
    assert.equal(ctx.has('a.txt'), false)
    assert.equal(ctx.has('b.txt'), true)
    const revert = ctx.store.getByNo(outcome.ticketNo ?? '')
    assert.equal(revert?.state, 'gated')
    assert.equal(ctx.store.getByNo(first.no)?.revertedBy, revert?.no)

    // 撤销单本身也能撤销：功能回来。
    await ctx.say(`确认撤销 ${revert?.no}`)
    assert.equal(ctx.read('a.txt'), '功能A\n')
  } finally {
    ctx.cleanup()
  }
})

test('同一单多次合入全部撤掉；数据库迁移保留', async () => {
  const ctx = setup()
  try {
    const ticket = ctx.ship({ 'a.txt': '一\n', 'apps/api/prisma/migrations/1/migration.sql': 'ALTER\n' })
    ctx.git('checkout', '-b', 'more')
    writeFileSync(join(ctx.git('rev-parse', '--show-toplevel'), 'a.txt'), '一\n二\n')
    ctx.git('commit', '-am', 'more')
    ctx.git('checkout', 'main')
    ctx.git('merge', '--no-ff', '-m', `merge(${ticket.no}): 工单收尾合入`, 'more')

    await ctx.say(`确认撤销 ${ticket.no}`)
    assert.equal(ctx.has('a.txt'), false)
    assert.equal(ctx.has('apps/api/prisma/migrations/1/migration.sql'), true)
  } finally {
    ctx.cleanup()
  }
})

test('与后续改动冲突：主干原样，撤销单记为失败', async () => {
  const ctx = setup()
  try {
    const first = ctx.ship({ 'app.txt': 'base\nA\n' })
    ctx.ship({ 'app.txt': 'base\nA 改过\n' })
    const before = ctx.git('rev-parse', 'main')

    const outcome = await ctx.say(`确认撤销 ${first.no}`)
    assert.equal(ctx.git('rev-parse', 'main'), before)
    assert.equal(ctx.git('status', '--porcelain'), '')
    assert.equal(ctx.git('rev-parse', '--abbrev-ref', 'HEAD'), 'main')
    assert.equal(ctx.read('app.txt'), 'base\nA 改过\n')
    assert.equal(ctx.store.getByNo(outcome.ticketNo ?? '')?.state, 'failed')
  } finally {
    ctx.cleanup()
  }
})
