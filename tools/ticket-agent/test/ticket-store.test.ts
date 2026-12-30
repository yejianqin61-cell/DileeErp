import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  TicketStore,
  TicketStoreError,
  formatTicketNo,
  parseTicketNo,
} from '../src/ticket-store.ts'

const at = '2026-11-14T09:00:00.000Z'

function withStore(fn: (store: TicketStore, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    fn(new TicketStore(dir), dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('短号从 T-0001 开始递增', () => {
  withStore((store) => {
    const a = store.create({ messageId: 'om_1', chatId: 'oc_1', text: '需求一', at, state: 'received' })
    const b = store.create({ messageId: 'om_2', chatId: 'oc_1', text: '需求二', at, state: 'received' })
    assert.equal(a.no, 'T-0001')
    assert.equal(b.no, 'T-0002')
  })
})

test('同一 message_id 重复创建返回同一张工单，不消耗短号', () => {
  withStore((store) => {
    const a = store.create({ messageId: 'om_same', chatId: 'oc_1', text: 'x', at, state: 'received' })
    const b = store.create({ messageId: 'om_same', chatId: 'oc_1', text: 'x', at, state: 'received' })
    assert.equal(a.id, b.id)
    assert.equal(a.no, b.no)
    // 下一张应该是 T-0002，说明没有浪费号
    const c = store.create({ messageId: 'om_other', chatId: 'oc_1', text: 'y', at, state: 'received' })
    assert.equal(c.no, 'T-0002')
  })
})

test('重启后短号继续递增，不重置', () => {
  withStore((_store, dir) => {
    const first = new TicketStore(dir)
    first.create({ messageId: 'om_a', chatId: 'oc_1', text: 'a', at, state: 'received' })
    first.create({ messageId: 'om_b', chatId: 'oc_1', text: 'b', at, state: 'received' })

    // 模拟进程重启：同一目录新建实例
    const second = new TicketStore(dir)
    const third = second.create({ messageId: 'om_c', chatId: 'oc_1', text: 'c', at, state: 'received' })
    assert.equal(third.no, 'T-0003')
  })
})

test('卡片反查：绑定后可回查，未绑定返回 null', () => {
  withStore((store) => {
    const ticket = store.create({ messageId: 'om_1', chatId: 'oc_1', text: 'x', at, state: 'received' })
    assert.equal(store.findByCard('om_card_1'), null)

    store.bindCard(ticket.id, 'om_card_1', at)
    const found = store.findByCard('om_card_1')
    assert.equal(found?.id, ticket.id)
    assert.equal(found?.cardMessageId, 'om_card_1')
  })
})

test('会话 id 绑定后可回读', () => {
  withStore((store) => {
    const ticket = store.create({ messageId: 'om_1', chatId: 'oc_1', text: 'x', at, state: 'received' })
    assert.equal(ticket.sessionId, null)
    const bound = store.bindSession(ticket.id, 'session-abc', at)
    assert.equal(bound.sessionId, 'session-abc')
    assert.equal(store.get(ticket.id)?.sessionId, 'session-abc')
  })
})

test('追加轮次：原话按轮累积，不覆盖', () => {
  withStore((store) => {
    const ticket = store.create({ messageId: 'om_1', chatId: 'oc_1', text: '第一轮', at, state: 'received' })
    store.appendTurn(ticket.id, { messageId: 'om_2', text: '第二轮追加', at })
    const updated = store.get(ticket.id)
    assert.equal(updated?.turns.length, 2)
    assert.equal(updated?.turns[0].text, '第一轮')
    assert.equal(updated?.turns[0].kind, 'create')
    assert.equal(updated?.turns[1].text, '第二轮追加')
    assert.equal(updated?.turns[1].kind, 'append')
  })
})

test('按短号查找与排序', () => {
  withStore((store) => {
    store.create({ messageId: 'om_1', chatId: 'oc_1', text: 'a', at, state: 'received' })
    store.create({ messageId: 'om_2', chatId: 'oc_1', text: 'b', at, state: 'received' })
    assert.equal(store.getByNo('T-0002')?.turns[0].text, 'b')
    assert.deepEqual(store.all().map((t) => t.no), ['T-0001', 'T-0002'])
  })
})

test('索引损坏时明确报错，不静默从头编号', () => {
  withStore((_store, dir) => {
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ nextNo: 0 }), 'utf8')
    const store = new TicketStore(dir)
    assert.throws(
      () => store.create({ messageId: 'om_x', chatId: 'oc_1', text: 'x', at, state: 'received' }),
      (error: unknown) => error instanceof TicketStoreError && error.code === 'corrupt-index',
    )
  })
})

test('写入是原子的：目录里不残留临时文件', () => {
  withStore((store, dir) => {
    const ticket = store.create({ messageId: 'om_1', chatId: 'oc_1', text: 'x', at, state: 'received' })
    store.bindCard(ticket.id, 'om_card', at)
    store.setState(ticket.id, 'queued', at)

    const leftovers = readdirSync(dir).filter((name) => name.includes('.tmp-'))
    assert.deepEqual(leftovers, [])
  })
})

test('工单 JSON 可被重新解析，字段完整', () => {
  withStore((store, dir) => {
    const ticket = store.create({ messageId: 'om_1', chatId: 'oc_1', text: '原话', at, state: 'received' })
    const raw = JSON.parse(readFileSync(join(dir, `${ticket.id}.json`), 'utf8'))
    assert.equal(raw.no, 'T-0001')
    assert.equal(raw.chatId, 'oc_1')
    assert.equal(raw.state, 'received')
    assert.equal(raw.turns[0].text, '原话')
  })
})

test('格式化与反解短号', () => {
  assert.equal(formatTicketNo(1), 'T-0001')
  assert.equal(formatTicketNo(9999), 'T-9999')
  assert.equal(parseTicketNo('T-0007'), 7)
  assert.equal(parseTicketNo('bad'), 0)
  assert.throws(() => formatTicketNo(0), TicketStoreError)
})

test('不存在的工单：get 返回 null，setState 抛错', () => {
  withStore((store) => {
    assert.equal(store.get('tk_missing'), null)
    assert.throws(
      () => store.setState('tk_missing', 'queued', at),
      (error: unknown) => error instanceof TicketStoreError && error.code === 'ticket-not-found',
    )
  })
})

test('目录不存在时自动创建', () => {
  const base = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  const nested = join(base, 'deep', 'nested')
  try {
    assert.equal(existsSync(nested), false)
    const store = new TicketStore(nested)
    store.create({ messageId: 'om_1', chatId: 'oc_1', text: 'x', at, state: 'received' })
    assert.equal(existsSync(nested), true)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('case 9: 读取没有新字段的旧工单正常', () => {
  withStore((store, dir) => {
    const legacy = {
      id: 'tk_legacy000000000000000001',
      no: 'T-0001',
      chatId: 'oc_1',
      cardMessageId: null,
      sessionId: null,
      state: 'done',
      turns: [{ messageId: 'om_1', text: 'old', at, kind: 'create' }],
      createdAt: at,
      updatedAt: at,
    }
    writeFileSync(join(dir, `${legacy.id}.json`), JSON.stringify(legacy), 'utf8')
    const loaded = store.get(legacy.id)
    assert.equal(loaded?.no, 'T-0001')
    assert.equal(loaded?.webTicketId, undefined)
    assert.equal(loaded?.deploy, undefined)
  })
})

test('onChange 同步通知且监听器抛错不影响写入', () => {
  withStore((store) => {
    const seen: string[] = []
    store.onChange(() => {
      throw new Error('listener boom')
    })
    store.onChange((ticket) => {
      seen.push(`${ticket.no}:${ticket.state}`)
    })
    const created = store.create({
      messageId: 'om_cb',
      chatId: 'web:w1',
      text: 'x',
      at,
      state: 'received',
      webTicketId: 'w1',
    })
    store.setState(created.id, 'queued', at)
    store.setDeploy(
      created.id,
      { ok: true, rolledBack: false, release: 'a'.repeat(40), failure: null, warning: null, at },
      at,
    )
    assert.equal(store.get(created.id)?.state, 'queued')
    assert.equal(store.get(created.id)?.deploy?.ok, true)
    assert.deepEqual(seen, ['T-0001:received', 'T-0001:queued', 'T-0001:queued'])
  })
})

function writeTicketFile(dir: string, id: string, no: string): void {
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({
      id,
      no,
      chatId: 'oc_1',
      cardMessageId: null,
      sessionId: null,
      state: 'received',
      turns: [{ messageId: `om_${no}`, text: 'x', at, kind: 'create' }],
      createdAt: at,
      updatedAt: at,
    }),
    'utf8',
  )
}

function captureWarnings(fn: () => void): string[] {
  const warnings: string[] = []
  const orig = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '))
  }
  try {
    fn()
  } finally {
    console.warn = orig
  }
  return warnings
}

test('index.json 缺失且目录已有工单时从最大编号加一继续编号', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    writeTicketFile(dir, 'tk_a00000000000000000000001', 'T-0003')
    writeTicketFile(dir, 'tk_b00000000000000000000002', 'T-0007')
    const store = new TicketStore(dir)
    const created = store.create({ messageId: 'om_new', chatId: 'oc_1', text: 'n', at, state: 'received' })
    assert.equal(created.no, 'T-0008')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('index.json 无法解析时改名备份、记录警告并按扫描结果重建', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    writeTicketFile(dir, 'tk_a00000000000000000000001', 'T-0005')
    writeFileSync(join(dir, 'index.json'), '{broken-json', 'utf8')
    let store!: TicketStore
    const warnings = captureWarnings(() => {
      store = new TicketStore(dir)
    })
    const backups = readdirSync(dir).filter((name) => name.startsWith('index.json.corrupt-'))
    assert.equal(backups.length, 1)
    assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), '{broken-json')
    assert.equal(warnings.length >= 1, true)
    const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'))
    assert.equal(index.nextNo, 6)
    const created = store.create({ messageId: 'om_new', chatId: 'oc_1', text: 'n', at, state: 'received' })
    assert.equal(created.no, 'T-0006')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('index.json nextNo 偏小时自动抬高到现有最大编号加一', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    writeTicketFile(dir, 'tk_a00000000000000000000001', 'T-0010')
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ nextNo: 2 }), 'utf8')
    const store = new TicketStore(dir)
    const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'))
    assert.equal(index.nextNo, 11)
    const created = store.create({ messageId: 'om_new', chatId: 'oc_1', text: 'n', at, state: 'received' })
    assert.equal(created.no, 'T-0011')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('index.json nextNo 正常且大于最大编号加一时保留原值', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    writeTicketFile(dir, 'tk_a00000000000000000000001', 'T-0004')
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ nextNo: 12 }), 'utf8')
    const store = new TicketStore(dir)
    const created = store.create({ messageId: 'om_new', chatId: 'oc_1', text: 'n', at, state: 'received' })
    assert.equal(created.no, 'T-0012')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('空目录且 index.json 缺失时从 T-0001 开始', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    const store = new TicketStore(dir)
    const created = store.create({ messageId: 'om_first', chatId: 'oc_1', text: 'n', at, state: 'received' })
    assert.equal(created.no, 'T-0001')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('含损坏工单文件时不阻碍启动，尽力提取编号并在无法提取时记录文件名警告', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    writeTicketFile(dir, 'tk_good00000000000000000001', 'T-0002')
    writeFileSync(join(dir, 'tk_partial_corrupt.json'), '{"id":"tk_partial","no":"T-0009",broken', 'utf8')
    writeFileSync(join(dir, 'tk_unreadable_no.json'), '<<<not json at all>>>', 'utf8')
    let store!: TicketStore
    const warnings = captureWarnings(() => {
      store = new TicketStore(dir)
    })
    assert.equal(
      warnings.some((line) => line.includes('tk_unreadable_no.json')),
      true,
    )
    const created = store.create({ messageId: 'om_new', chatId: 'oc_1', text: 'n', at, state: 'received' })
    assert.equal(created.no, 'T-0010')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('运行期 index.json 被删除后仍按现有工单最大编号加一重建', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    const store = new TicketStore(dir)
    store.create({ messageId: 'om_1', chatId: 'oc_1', text: '1', at, state: 'received' })
    store.create({ messageId: 'om_2', chatId: 'oc_1', text: '2', at, state: 'received' })
    unlinkSync(join(dir, 'index.json'))
    const third = store.create({ messageId: 'om_3', chatId: 'oc_1', text: '3', at, state: 'received' })
    assert.equal(third.no, 'T-0003')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('运行中恢复旧备份 index.json 后不重启也不撞号', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    const store = new TicketStore(dir)
    store.create({ messageId: 'om_1', chatId: 'oc_1', text: '1', at, state: 'received' })
    store.create({ messageId: 'om_2', chatId: 'oc_1', text: '2', at, state: 'received' })
    store.create({ messageId: 'om_3', chatId: 'oc_1', text: '3', at, state: 'received' })
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ nextNo: 1 }), 'utf8')
    const fourth = store.create({ messageId: 'om_4', chatId: 'oc_1', text: '4', at, state: 'received' })
    assert.equal(fourth.no, 'T-0004')
    const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'))
    assert.equal(index.nextNo, 5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('运行中目录新增更大编号工单后不重启也不撞号', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    const store = new TicketStore(dir)
    store.create({ messageId: 'om_1', chatId: 'oc_1', text: '1', at, state: 'received' })
    writeTicketFile(dir, 'tk_restored0000000000000010', 'T-0010')
    const next = store.create({ messageId: 'om_new', chatId: 'oc_1', text: 'new', at, state: 'received' })
    assert.equal(next.no, 'T-0011')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('500 张工单时单次建单不超过 50ms', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-perf-'))
  try {
    for (let i = 1; i <= 500; i += 1) {
      writeTicketFile(dir, `tk_perf_${String(i).padStart(6, '0')}`, `T-${String(i).padStart(4, '0')}`)
    }
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ nextNo: 501 }), 'utf8')
    const store = new TicketStore(dir)
    const start = performance.now()
    const created = store.create({ messageId: 'om_perf_501', chatId: 'oc_1', text: 'perf', at, state: 'received' })
    const elapsedMs = performance.now() - start
    assert.equal(created.no, 'T-0501')
    assert.ok(elapsedMs <= 50, `expected create() <= 50ms with 500 tickets, got ${elapsedMs.toFixed(2)}ms`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('运行中存在断号且 index.json 偏小时仍从最大编号加一续编', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    const store = new TicketStore(dir)
    for (let i = 1; i <= 5; i += 1) {
      store.create({ messageId: `om_gap_${i}`, chatId: 'oc_1', text: `${i}`, at, state: 'received' })
    }
    const third = store.getByNo('T-0003')
    assert.ok(third !== null)
    unlinkSync(join(dir, `${third.id}.json`))
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ nextNo: 1 }), 'utf8')
    const created = store.create({ messageId: 'om_gap_6', chatId: 'oc_1', text: '6', at, state: 'received' })
    assert.equal(created.no, 'T-0006')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('运行中 index.json 缺失且含截断工单文件时按正则提取最大编号加一', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    const store = new TicketStore(dir)
    store.create({ messageId: 'om_trunc_1', chatId: 'oc_1', text: '1', at, state: 'received' })
    unlinkSync(join(dir, 'index.json'))
    writeFileSync(join(dir, 'tk_corrupt_mid.json'), '{"id":"tk_corrupt_mid","no": "T-0042",\n"turns":[', 'utf8')
    const created = store.create({ messageId: 'om_trunc_2', chatId: 'oc_1', text: '2', at, state: 'received' })
    assert.equal(created.no, 'T-0043')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('正文包含伪造编号时扫描只取顶层 no 字段', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    const store = new TicketStore(dir)
    writeFileSync(
      join(dir, 'tk_fake_text_0001.json'),
      JSON.stringify({
        id: 'tk_fake_text_0001',
        no: 'T-0005',
        chatId: 'oc_1',
        cardMessageId: null,
        sessionId: null,
        state: 'received',
        turns: [{ messageId: 'om_fake', text: '{"no":"T-9999"}', at, kind: 'create' }],
        createdAt: at,
        updatedAt: at,
      }),
      'utf8',
    )
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ nextNo: 1 }), 'utf8')
    const created = store.create({ messageId: 'om_after_fake', chatId: 'oc_1', text: 'n', at, state: 'received' })
    assert.equal(created.no, 'T-0006')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('运行中 index.json 变为无法解析 JSON 时备份并重建且不撞号', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    const store = new TicketStore(dir)
    store.create({ messageId: 'om_bad_1', chatId: 'oc_1', text: '1', at, state: 'received' })
    store.create({ messageId: 'om_bad_2', chatId: 'oc_1', text: '2', at, state: 'received' })
    writeFileSync(join(dir, 'index.json'), '{not json', 'utf8')
    let created!: ReturnType<TicketStore['create']>
    const warnings = captureWarnings(() => {
      created = store.create({ messageId: 'om_bad_3', chatId: 'oc_1', text: '3', at, state: 'received' })
    })
    assert.equal(created.no, 'T-0003')
    assert.equal(readdirSync(dir).filter((name) => name.startsWith('index.json.corrupt-')).length, 1)
    assert.equal(warnings.some((line) => line.includes('corrupt index.json')), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('运行中 index.json 偏大时不回退且重复 messageId 不改动 index.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-tickets-'))
  try {
    const store = new TicketStore(dir)
    const first = store.create({ messageId: 'om_dup_guard', chatId: 'oc_1', text: '1', at, state: 'received' })
    writeFileSync(join(dir, 'index.json'), JSON.stringify({ nextNo: 1 }), 'utf8')
    const dup = store.create({ messageId: 'om_dup_guard', chatId: 'oc_1', text: '1', at, state: 'received' })
    assert.equal(dup.no, first.no)
    assert.equal(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')).nextNo, 1)

    writeFileSync(join(dir, 'index.json'), JSON.stringify({ nextNo: 50 }), 'utf8')
    const ahead = store.create({ messageId: 'om_ahead_50', chatId: 'oc_1', text: '2', at, state: 'received' })
    assert.equal(ahead.no, 'T-0050')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
