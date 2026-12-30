import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, it } from 'node:test'

import { BridgeClient, BridgeHttpError } from '../src/bridge-client.ts'

const WORKER_KEY = 'import-test-worker-key-0123456789'
const scriptPath = fileURLToPath(new URL('../scripts/import-history.ts', import.meta.url))
const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    await cleanupFns.pop()!()
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-import-adv-'))
  cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runImport(
  args: string[],
  env: Record<string, string>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', scriptPath, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', reject)
    child.on('close', (status) => {
      resolve({ status, stdout, stderr })
    })
  })
}

async function startFakeApi(
  handler: (body: { tickets: Array<Record<string, unknown>> }) => { created: number; updated: number; skipped: number },
): Promise<{ baseUrl: string; seen: Array<Array<Record<string, unknown>>> }> {
  const seen: Array<Array<Record<string, unknown>>> = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(chunk as Buffer)
    }
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw.length > 0 ? (JSON.parse(raw) as { tickets: Array<Record<string, unknown>> }) : { tickets: [] }
    seen.push(body.tickets)
    res.statusCode = 200
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ data: handler(body) }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  cleanupFns.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  )
  return { baseUrl: `http://127.0.0.1:${address.port}/api/v1`, seen }
}

describe('import-history adversarial checks', () => {
  it('legacy ticket without consumedTurns and negative eventSeq normalizes last_seq to 0', async () => {
    const dir = makeTempDir()
    writeFileSync(
      join(dir, 'tk_legacy.json'),
      JSON.stringify({
        id: 'tk_legacy',
        no: 'T-0001',
        chatId: 'oc_1',
        cardMessageId: null,
        sessionId: null,
        state: 'done',
        eventSeq: -5,
        turns: [
          {
            messageId: 'om_1',
            text: 'legacy',
            at: '2026-12-20T08:00:00.000Z',
            kind: 'create',
          },
        ],
        createdAt: '2026-12-20T08:00:00.000Z',
        updatedAt: '2026-12-20T09:00:00.000Z',
      }),
      'utf8',
    )

    const api = await startFakeApi((body) => ({ created: body.tickets.length, updated: 0, skipped: 0 }))
    const res = await runImport(['--tickets-dir', dir, '--apply'], {
      TICKET_API_URL: api.baseUrl,
      TICKET_WORKER_KEY: WORKER_KEY,
    })

    assert.equal(res.status, 0, res.stderr || res.stdout)
    assert.equal(api.seen.length, 1)
    assert.equal(api.seen[0]![0]!.last_seq, 0)
  })

  it('idempotent rerun passes verification when API reports skipped', async () => {
    const dir = makeTempDir()
    writeFileSync(
      join(dir, 'tk_1.json'),
      JSON.stringify({
        id: 'tk_1',
        no: 'T-0001',
        chatId: 'oc_1',
        cardMessageId: null,
        sessionId: null,
        state: 'done',
        turns: [
          {
            messageId: 'om_1',
            text: 'first',
            at: '2026-12-20T08:00:00.000Z',
            kind: 'create',
          },
        ],
        createdAt: '2026-12-20T08:00:00.000Z',
        updatedAt: '2026-12-20T09:00:00.000Z',
      }),
      'utf8',
    )

    let calls = 0
    const api = await startFakeApi((body) => {
      calls += 1
      return calls === 1
        ? { created: body.tickets.length, updated: 0, skipped: 0 }
        : { created: 0, updated: 0, skipped: body.tickets.length }
    })

    const r1 = await runImport(['--tickets-dir', dir, '--apply'], {
      TICKET_API_URL: api.baseUrl,
      TICKET_WORKER_KEY: WORKER_KEY,
    })
    const r2 = await runImport(['--tickets-dir', dir, '--apply'], {
      TICKET_API_URL: api.baseUrl,
      TICKET_WORKER_KEY: WORKER_KEY,
    })
    assert.equal(r1.status, 0, r1.stderr || r1.stdout)
    assert.equal(r2.status, 0, r2.stderr || r2.stdout)
  })

  it('返工5: 发送前按 worker.dto.ts 逐张校验并在不合格时列出文件名和原因、不发请求、退出非 0', async () => {
    const cases: Array<{ name: string; file: string; mutate: (t: Record<string, unknown>) => void; expectedReason: RegExp }> = [
      {
        name: 'id-too-long',
        file: `tk_${'a'.repeat(65)}.json`,
        mutate: (t) => {
          t.id = `tk_${'a'.repeat(65)}`
        },
        expectedReason: /bot_ticket_id|id/i,
      },
      {
        name: 'no-too-long',
        file: 'tk_long_no.json',
        mutate: (t) => {
          t.no = 'T-' + '9'.repeat(25)
        },
        expectedReason: /ticket_no|no/i,
      },
      {
        name: 'turn-kind-too-long',
        file: 'tk_long_kind.json',
        mutate: (t) => {
          const turns = t.turns as Array<Record<string, unknown>>
          turns[0]!.kind = 'k'.repeat(21)
        },
        expectedReason: /kind/i,
      },
      {
        name: 'turn-invalid-date',
        file: 'tk_bad_date.json',
        mutate: (t) => {
          const turns = t.turns as Array<Record<string, unknown>>
          turns[0]!.at = 'not-a-valid-date'
        },
        expectedReason: /at|date/i,
      },
      {
        name: 'turn-text-non-string',
        file: 'tk_bad_text.json',
        mutate: (t) => {
          const turns = t.turns as Array<Record<string, unknown>>
          turns[0]!.text = 12345
        },
        expectedReason: /text/i,
      },
    ]

    for (const tc of cases) {
      const dir = makeTempDir()
      const ticket: Record<string, unknown> = {
        id: 'tk_ok',
        no: 'T-0001',
        chatId: 'oc_1',
        cardMessageId: null,
        sessionId: null,
        state: 'done',
        turns: [
          {
            messageId: 'om_1',
            text: 'SECRET_BODY_DO_NOT_PRINT',
            at: '2026-12-20T08:00:00.000Z',
            kind: 'create',
          },
        ],
        createdAt: '2026-12-20T08:00:00.000Z',
        updatedAt: '2026-12-20T09:00:00.000Z',
      }
      tc.mutate(ticket)
      writeFileSync(join(dir, tc.file), JSON.stringify(ticket), 'utf8')

      const api = await startFakeApi((body) => ({ created: body.tickets.length, updated: 0, skipped: 0 }))
      const res = await runImport(['--tickets-dir', dir, '--apply'], {
        TICKET_API_URL: api.baseUrl,
        TICKET_WORKER_KEY: WORKER_KEY,
      })

      assert.notEqual(res.status, 0, `${tc.name} should fail`)
      assert.equal(api.seen.length, 0, `${tc.name} should send 0 requests`)
      assert.ok(res.stderr.includes(tc.file), `${tc.name} stderr missing filename: ${res.stderr}`)
      assert.match(res.stderr, tc.expectedReason, `${tc.name} stderr missing reason: ${res.stderr}`)
      assert.doesNotMatch(res.stderr + res.stdout, /SECRET_BODY_DO_NOT_PRINT/)
    }
  })

  it('返工5: 超长历史原话在 turns[0].text 中不被悄悄截断', async () => {
    const dir = makeTempDir()
    const longText = 'X'.repeat(20_000)
    writeFileSync(
      join(dir, 'tk_long.json'),
      JSON.stringify({
        id: 'tk_long',
        no: 'T-0001',
        chatId: 'oc_1',
        cardMessageId: null,
        sessionId: null,
        state: 'done',
        turns: [
          {
            messageId: 'om_1',
            text: longText,
            at: '2026-12-20T08:00:00.000Z',
            kind: 'create',
          },
        ],
        createdAt: '2026-12-20T08:00:00.000Z',
        updatedAt: '2026-12-20T09:00:00.000Z',
      }),
      'utf8',
    )

    const api = await startFakeApi((body) => ({ created: body.tickets.length, updated: 0, skipped: 0 }))
    const res = await runImport(['--tickets-dir', dir, '--apply'], {
      TICKET_API_URL: api.baseUrl,
      TICKET_WORKER_KEY: WORKER_KEY,
    })

    assert.equal(res.status, 0, res.stderr || res.stdout)
    const sentTurns = api.seen[0]![0]!.turns as Array<{ text: string }>
    assert.equal(sentTurns[0]!.text.length, 20_000)
  })

  it('返工6: 接口返回 400 且 message 为数组时输出校验信息与工单编号、不输出正文', async () => {
    const dir = makeTempDir()
    for (const [id, no] of [
      ['tk_1', 'T-0001'],
      ['tk_2', 'T-0002'],
    ] as const) {
      writeFileSync(
        join(dir, `${id}.json`),
        JSON.stringify({
          id,
          no,
          chatId: 'oc_1',
          cardMessageId: null,
          sessionId: null,
          state: 'done',
          turns: [
            {
              messageId: `om_${id}`,
              text: `SENSITIVE_400_BODY_${id}`,
              at: '2026-12-20T08:00:00.000Z',
              kind: 'create',
            },
          ],
          createdAt: '2026-12-20T08:00:00.000Z',
          updatedAt: '2026-12-20T09:00:00.000Z',
        }),
        'utf8',
      )
    }

    const server = createServer(async (req, res) => {
      for await (const _chunk of req) {
        // drain
      }
      res.statusCode = 400
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          statusCode: 400,
          message: ['tickets.1.turns.0.at must be a valid ISO 8601 date string'],
          error: 'Bad Request',
        }),
      )
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    cleanupFns.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.()
          server.close(() => resolve())
        }),
    )

    const baseUrl = `http://127.0.0.1:${address.port}/api/v1`
    const res = await runImport(['--tickets-dir', dir, '--apply'], {
      TICKET_API_URL: baseUrl,
      TICKET_WORKER_KEY: WORKER_KEY,
    })

    assert.notEqual(res.status, 0)
    assert.match(res.stderr, /must be a valid ISO 8601 date string/)
    assert.match(res.stderr, /T-0002/)
    assert.doesNotMatch(res.stderr + res.stdout, /SENSITIVE_400_BODY_/)

    const client = new BridgeClient({ baseUrl, workerKey: WORKER_KEY })
    await assert.rejects(
      () =>
        client.importTickets([
          {
            bot_ticket_id: 'tk_1',
            ticket_no: 'T-0001',
            last_seq: 0,
            turns: [],
            snapshot: {},
          },
        ]),
      (err: unknown) => {
        assert.ok(err instanceof BridgeHttpError)
        assert.equal(err.status, 400)
        assert.match(err.message, /must be a valid ISO 8601 date string/)
        return true
      },
    )
  })

  it('返工7: 删除 --worker-key 参数后传入该参数立即失败', async () => {
    const dir = makeTempDir()
    writeFileSync(
      join(dir, 'tk_1.json'),
      JSON.stringify({
        id: 'tk_1',
        no: 'T-0001',
        chatId: 'oc_1',
        cardMessageId: null,
        sessionId: null,
        state: 'done',
        turns: [],
        createdAt: '2026-12-20T08:00:00.000Z',
        updatedAt: '2026-12-20T09:00:00.000Z',
      }),
      'utf8',
    )

    for (const extra of [['--worker-key', WORKER_KEY], [`--worker-key=${WORKER_KEY}`]]) {
      const res = await runImport(['--tickets-dir', dir, ...extra], {})
      assert.notEqual(res.status, 0)
      assert.match(res.stderr, /unknown argument/i)
    }
  })

  it('返工8: last_seq 取工单 eventSeq 与 outbox-seq.json 中记录的较大者', async () => {
    const dir = makeTempDir()
    const tickets = [
      { id: 'tk_1', no: 'T-0001', eventSeq: 3 },
      { id: 'tk_2', no: 'T-0002', eventSeq: 12 },
      { id: 'tk_3', no: 'T-0003' },
    ]
    for (const t of tickets) {
      writeFileSync(
        join(dir, `${t.id}.json`),
        JSON.stringify({
          ...t,
          chatId: 'oc_1',
          cardMessageId: null,
          sessionId: null,
          state: 'done',
          turns: [],
          createdAt: '2026-12-20T08:00:00.000Z',
          updatedAt: '2026-12-20T09:00:00.000Z',
        }),
        'utf8',
      )
    }
    writeFileSync(
      join(dir, 'outbox-seq.json'),
      JSON.stringify({ nextOrder: 10, tickets: { tk_1: 9, tk_2: 4, tk_3: 5 }, signatures: {} }),
      'utf8',
    )

    const api = await startFakeApi((body) => ({ created: body.tickets.length, updated: 0, skipped: 0 }))
    const res = await runImport(['--tickets-dir', dir, '--apply'], {
      TICKET_API_URL: api.baseUrl,
      TICKET_WORKER_KEY: WORKER_KEY,
    })

    assert.equal(res.status, 0, res.stderr || res.stdout)
    const sent = api.seen[0]!
    assert.equal(sent.find((x) => x.bot_ticket_id === 'tk_1')!.last_seq, 9)
    assert.equal(sent.find((x) => x.bot_ticket_id === 'tk_2')!.last_seq, 12)
    assert.equal(sent.find((x) => x.bot_ticket_id === 'tk_3')!.last_seq, 5)
  })
})
