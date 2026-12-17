import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { Coordinator, decideRoute } from '../src/coordinator.ts'
import type { DeployConfig, DeployResult } from '../src/deploy.ts'
import type { IncomingMessage } from '../src/feishu-event.ts'
import { FakeFeishuTransport } from '../src/feishu-fake.ts'
import type { GitWorkspace } from '../src/git-workspace.ts'
import type { HarnessResult } from '../src/harness-runner.ts'
import { TicketStore } from '../src/ticket-store.ts'

function okHarnessResult(sessionId: string, finalText: string): HarnessResult {
  return {
    outcome: 'completed',
    exitCode: 0,
    sessionId,
    finalText,
    durationMs: 25,
    events: [],
    counts: { toolCalls: 3, subagentCalls: 0, textEvents: 1 },
  }
}

function fakeDeployConfig(dir: string): DeployConfig {
  return {
    repoPath: dir,
    rootDir: dir,
    recordsDir: join(dir, 'deploys'),
    requirePush: false,
    gitRemote: 'origin',
    gitBranch: 'main',
    mainBranch: 'agent/main',
    gateWaitSec: 60,
    lockWaitSec: 60,
    timeouts: { gitMs: 5_000, engineMs: 5_000 },
  }
}

function fakeMessage(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    messageId: 'om_1',
    chatId: 'oc_1',
    chatType: 'group',
    senderOpenId: 'ou_user',
    senderType: 'user',
    text: '改销售单',
    mentionsBot: true,
    eventId: 'ev_1',
    createTime: '1763272800000',
    threadId: null,
    parentId: null,
    rootId: null,
    ...overrides,
  }
}

function okDeployResult(): DeployResult {
  return {
    ok: true,
    pushed: true,
    rolledBack: false,
    release: 'be29ce9b650e2c5d4b7ae530bbfe80445ed30f97',
    previousVersion: 'c9e7f3c4bdb545366caef6b8cf3d0bd0e53ff646',
    phase: 'done',
    failure: null,
    warning: null,
    startedAt: '2026-12-14T07:00:00.000Z',
    finishedAt: '2026-12-14T07:01:00.000Z',
    durationMs: 60_000,
  }
}

test('启动自愈：清理僵尸 building（重置卡片/进度/resume）、回退 deploying 为 gated，并按序执行存量 queued 工单', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-coord-recover-'))
  try {
    const store = new TicketStore(dir)
    const transport = new FakeFeishuTransport()

    // T-0001：上次崩溃遗留的僵尸 building + 未决看门狗 + 一个月前旧 progress + 残留 resume=true + 已绑卡
    const zombie = store.create({
      messageId: 'om_zombie',
      chatId: 'oc_1',
      text: '一个月前的遗留工单',
      at: '2026-11-14T10:00:00.000Z',
      state: 'building',
    })
    store.bindCard(zombie.id, 'om_card_zombie', '2026-11-14T10:00:01.000Z')
    store.setProgress(
      zombie.id,
      {
        phase: 'verifying',
        startedAt: '2026-11-14T10:00:02.000Z',
        updatedAt: '2026-11-14T10:05:00.000Z',
        toolCalls: 42,
        subagentCalls: 3,
        filesChanged: 5,
        lastAction: 'bash npm test',
        lastText: 'running',
      },
      '2026-11-14T10:05:00.000Z',
    )
    store.setResume(zombie.id, true, '2026-11-14T10:05:00.000Z')
    store.setWatch(
      zombie.id,
      { askedAt: '2026-11-14T10:15:00.000Z', detail: '疑似死锁', decided: null },
      '2026-11-14T10:15:00.000Z',
    )

    // T-0002：部署中途进程重启遗留的 deploying（autoDeploy=false 下应回退 gated 并刷回待部署卡）
    const deploying = store.create({
      messageId: 'om_deploying',
      chatId: 'oc_1',
      text: '已合入待部署工单',
      at: '2026-12-12T04:00:00.000Z',
      state: 'deploying',
    })
    store.bindCard(deploying.id, 'om_card_deploying', '2026-12-12T04:00:01.000Z')

    // T-0003：新建未跑的 queued 工单
    const queuedFresh = store.create({
      messageId: 'om_q1',
      chatId: 'oc_1',
      text: '出库通知新增通知日期',
      at: '2026-12-14T06:00:00.000Z',
      state: 'queued',
    })
    store.setConsumedTurns(queuedFresh.id, 0, '2026-12-14T06:00:00.000Z')

    // T-0004：曾消费过轮次但被显式重新置为 queued 的重跑工单
    const queuedRerun = store.create({
      messageId: 'om_q2',
      chatId: 'oc_1',
      text: '显式重新排队的工单',
      at: '2026-12-14T06:10:00.000Z',
      state: 'queued',
    })
    store.setConsumedTurns(queuedRerun.id, 1, '2026-12-14T06:10:00.000Z')

    const executedNos: string[] = []
    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/opt/dilee/agent/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js',
      nodePath: process.execPath,
      repoPath: dir,
      autoDeploy: false,
      log: () => {},
      now: () => new Date('2026-12-14T07:00:00.000Z'),
      runHarnessImpl: async (opts) => {
        const match = /^ticket-(T-\d+)-/.exec(opts.runId ?? '')
        executedNos.push(match?.[1] ?? 'unknown')
        return okHarnessResult(`sess-${executedNos.length}`, '已完成修改')
      },
    })

    const recovery = coordinator.recoverOnStartup()
    assert.deepEqual(recovery.resetBuilding, ['T-0001'])
    assert.deepEqual(recovery.resetDeploying, ['T-0002'])
    assert.deepEqual(recovery.resumedQueued, ['T-0003', 'T-0004'])
    assert.equal(recovery.triggeredAutoDeploy, false)

    await coordinator.drain()

    const afterZombie = store.get(zombie.id)!
    assert.equal(afterZombie.state, 'failed')
    assert.equal(afterZombie.watch, null)
    assert.equal(afterZombie.progress, null, '[P1-1] 僵尸单旧 progress 必须被清空，防止 717 小时幽灵耗时')
    assert.equal(afterZombie.resume, false, '[P1-1] 僵尸单残留 resume=true 必须被清除')
    assert.match(afterZombie.result?.summary ?? '', /进程重启时发现上次施工未正常结束/)

    const updates = transport.ofKind('update')
    assert.ok(
      updates.some((u) => u.target === 'om_card_zombie' && u.card?.title === '未完成｜T-0001'),
      '[P1-1] 僵尸 building 单的飞书卡片应被原地刷为红色未完成卡',
    )
    assert.ok(
      updates.some((u) => u.target === 'om_card_deploying' && u.card?.title === '有产出待部署｜T-0002'),
      '[P0-2] autoDeploy=false 时回退的 deploying 单应把卡片从部署中刷回待部署',
    )

    assert.equal(store.get(deploying.id)?.state, 'gated')
    assert.deepEqual(executedNos, ['T-0003', 'T-0004'])
    assert.equal(store.get(queuedFresh.id)?.state, 'gated')
    assert.equal(store.get(queuedRerun.id)?.state, 'gated')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[P0-2 & P0-3] autoDeploy=true 启动自愈：received 未绑卡工单跑完自动补绑卡片，且即使后序 queued 失败也会自动上线回退的 gated 工单', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-coord-p02-p03-'))
  try {
    const store = new TicketStore(dir)
    const transport = new FakeFeishuTransport()

    // T-0001：部署中途崩溃遗留的 deploying 工单
    const t1 = store.create({
      messageId: 'om_dep1',
      chatId: 'oc_1',
      text: '前序已合入主干工单',
      at: '2026-12-14T05:00:00.000Z',
      state: 'deploying',
    })
    store.bindCard(t1.id, 'om_card_dep1', '2026-12-14T05:00:01.000Z')

    // T-0002：建单落盘 received 后尚未发卡即崩溃的工单（cardMessageId === null），本轮成功并上线
    const t2 = store.create({
      messageId: 'om_rec2',
      chatId: 'oc_1',
      text: '未绑卡的 received 工单',
      at: '2026-12-14T05:10:00.000Z',
      state: 'received',
    })

    // T-0003：排在后面的失败工单，验证它失败不会阻止 T-0001 / T-0002 自动部署
    store.create({
      messageId: 'om_fail3',
      chatId: 'oc_1',
      text: '会失败的工单',
      at: '2026-12-14T05:20:00.000Z',
      state: 'queued',
    })

    let deployCalls = 0
    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/opt/dilee/agent/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js',
      nodePath: process.execPath,
      repoPath: dir,
      autoDeploy: true,
      deployConfig: fakeDeployConfig(dir),
      deployImpl: async () => {
        deployCalls += 1
        return okDeployResult()
      },
      log: () => {},
      now: () => new Date('2026-12-14T07:00:00.000Z'),
      runHarnessImpl: async (opts) => {
        if ((opts.runId ?? '').includes('T-0003')) {
          return {
            outcome: 'failed',
            exitCode: 1,
            sessionId: null,
            finalText: '',
            error: '编译失败',
            durationMs: 10,
            events: [],
            counts: { toolCalls: 1, subagentCalls: 0, textEvents: 0 },
          }
        }
        return okHarnessResult('sess-ok', '完成产出')
      },
    })

    const recovery = coordinator.recoverOnStartup()
    assert.equal(recovery.triggeredAutoDeploy, true)
    await coordinator.drain()

    assert.ok(deployCalls >= 1, '[P0-2] 回退为 gated 的工单必须在 autoDeploy=true 下被自动部署')
    assert.equal(store.get(t1.id)?.state, 'done')

    const afterT2 = store.get(t2.id)!
    assert.equal(afterT2.state, 'done')
    assert.ok(afterT2.cardMessageId !== null, '[P0-3] 未绑卡工单发送结果卡后必须回绑 cardMessageId')
    assert.ok(
      transport
        .ofKind('update')
        .some((u) => u.target === afterT2.cardMessageId && u.card?.title === '已上线｜T-0002'),
      '[P0-3] 补绑卡片后，自动部署绿卡必须成功原地更新',
    )
    const route = decideRoute(
      store,
      fakeMessage({
        messageId: 'om_reply',
        text: '再改一点',
        parentId: afterT2.cardMessageId,
      }),
    )
    assert.equal(route.kind, 'append', '[P0-3] 回复补绑的结果卡必须路由为 append 而非另开新单')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[P1-2] 旧版无 consumedTurns 字段的工单在 sessionId !== null 且 state=queued 恢复时：1 轮单走 createPrompt，多轮追加单不丢中间轮次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-coord-p12-'))
  try {
    const store = new TicketStore(dir)
    const transport = new FakeFeishuTransport()

    // 构造两张不含 consumedTurns 字段的历史工单 JSON
    const single = store.create({
      messageId: 'om_legacy1',
      chatId: 'oc_1',
      text: '单轮需求原文',
      at: '2026-12-10T01:00:00.000Z',
      state: 'queued',
    })
    writeFileSync(
      join(dir, `${single.id}.json`),
      JSON.stringify({ ...store.get(single.id)!, sessionId: 'sess-legacy-1', consumedTurns: undefined }, null, 2),
    )

    const multi = store.create({
      messageId: 'om_legacy2',
      chatId: 'oc_1',
      text: '第一轮初始需求',
      at: '2026-12-10T02:00:00.000Z',
      state: 'queued',
    })
    store.appendTurn(multi.id, {
      messageId: 'om_legacy2_a1',
      text: '第二轮关键补充A',
      at: '2026-12-10T02:05:00.000Z',
    })
    store.appendTurn(multi.id, {
      messageId: 'om_legacy2_a2',
      text: '第三轮关键补充B',
      at: '2026-12-10T02:06:00.000Z',
    })
    writeFileSync(
      join(dir, `${multi.id}.json`),
      JSON.stringify({ ...store.get(multi.id)!, sessionId: 'sess-legacy-2', consumedTurns: undefined }, null, 2),
    )

    const prompts = new Map<string, string>()
    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/opt/dilee/agent/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js',
      nodePath: process.execPath,
      repoPath: dir,
      autoDeploy: false,
      log: () => {},
      runHarnessImpl: async (opts) => {
        const match = /^ticket-(T-\d+)-/.exec(opts.runId ?? '')
        prompts.set(match?.[1] ?? 'unknown', opts.prompt)
        return okHarnessResult('sess-next', 'ok')
      },
    })

    coordinator.recoverOnStartup()
    await coordinator.drain()

    const p1 = prompts.get('T-0001') ?? ''
    assert.doesNotMatch(p1, /追加，第 2 轮/, '单轮工单绝不能伪造「追加，第 2 轮」')
    assert.match(p1, /单轮需求原文/)

    const p2 = prompts.get('T-0002') ?? ''
    assert.match(p2, /第二轮关键补充A/, '多轮追加不得丢失中间的第 2 轮需求')
    assert.match(p2, /第三轮关键补充B/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('[P2-2] workspace.begin() 抛错时必须中止本次 run 并置为 failed，严禁在主干裸跑 DSH 或推进自动部署', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-coord-p22-'))
  try {
    const store = new TicketStore(dir)
    const transport = new FakeFeishuTransport()
    let harnessRan = false
    let deployRan = false

    const brokenWorkspace = {
      begin: async () => {
        throw new Error('存在未决冲突索引 UU，拒绝建分支')
      },
    } as unknown as GitWorkspace

    const coordinator = new Coordinator({
      store,
      transport,
      dshBin: '/opt/dilee/agent/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js',
      nodePath: process.execPath,
      repoPath: dir,
      workspace: brokenWorkspace,
      autoDeploy: true,
      deployConfig: fakeDeployConfig(dir),
      deployImpl: async () => {
        deployRan = true
        return okDeployResult()
      },
      dispatchImpl: async () => ({
        action: { kind: 'create_ticket', title: '测试单' },
        source: 'model',
      }),
      log: () => {},
      runHarnessImpl: async () => {
        harnessRan = true
        return okHarnessResult('sess-x', 'bad')
      },
    })

    await coordinator.handle(
      fakeMessage({
        messageId: 'om_ws_fail',
        text: '改销售单',
      }),
    )
    await coordinator.drain()

    const ticket = store.getByNo('T-0001')!
    assert.equal(harnessRan, false, '建分支失败后不得在主干裸跑 DSH')
    assert.equal(deployRan, false, '建分支失败后不得触发部署')
    assert.equal(ticket.state, 'failed')
    assert.match(ticket.result?.summary ?? '', /工作区准备工单分支失败/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
