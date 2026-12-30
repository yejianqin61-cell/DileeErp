import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, it } from 'node:test'

const WORKER_KEY = 'audit-import-worker-key-0123456789'
const scriptPath = fileURLToPath(new URL('../scripts/import-history.ts', import.meta.url))
const cleanupFns: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanupFns.length > 0) {
    await cleanupFns.pop()!()
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-import-audit-'))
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
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('import script timed out'))
    }, 15_000)
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (status) => {
      clearTimeout(timer)
      resolve({ status, stdout, stderr })
    })
  })
}

async function startFakeApi(): Promise<{ baseUrl: string; seen: Array<Array<Record<string, unknown>>> }> {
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
    res.end(JSON.stringify({ data: { created: body.tickets.length, updated: 0, skipped: 0 } }))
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

describe('import-history rework audit', () => {
  it('accepts legacy tickets missing optional fields like consumedTurns and deploy', async () => {
    const dir = makeTempDir()
    writeFileSync(
      join(dir, 'tk_old.json'),
      JSON.stringify({
        id: 'tk_old',
        no: 'T-0001',
        chatId: 'oc_1',
        cardMessageId: null,
        sessionId: null,
        state: 'done',
        turns: [
          {
            messageId: 'om_1',
            text: 'old ticket',
            at: '2026-12-01T08:00:00.000Z',
            kind: 'create',
          },
        ],
        createdAt: '2026-12-01T08:00:00.000Z',
        updatedAt: '2026-12-01T09:00:00.000Z',
      }),
      'utf8',
    )

    const api = await startFakeApi()
    const res = await runImport(['--tickets-dir', dir, '--apply'], {
      TICKET_API_URL: api.baseUrl,
      TICKET_WORKER_KEY: WORKER_KEY,
    })

    assert.equal(res.status, 0, res.stderr || res.stdout)
    assert.equal(api.seen.length, 1)
    assert.equal(api.seen[0]![0]!.last_seq, 0)
    const snapshot = api.seen[0]![0]!.snapshot as Record<string, unknown>
    assert.equal(snapshot.deploy, null)
  })

  it('rejects historical ticket missing required turns[0].kind to match ImportTurnDto', async () => {
    const dir = makeTempDir()
    writeFileSync(
      join(dir, 'tk_no_kind.json'),
      JSON.stringify({
        id: 'tk_no_kind',
        no: 'T-0002',
        chatId: 'oc_1',
        cardMessageId: null,
        sessionId: null,
        state: 'done',
        turns: [
          {
            messageId: 'om_2',
            text: 'missing kind',
            at: '2026-12-01T08:00:00.000Z',
          },
        ],
        createdAt: '2026-12-01T08:00:00.000Z',
        updatedAt: '2026-12-01T09:00:00.000Z',
      }),
      'utf8',
    )

    const api = await startFakeApi()
    const res = await runImport(['--tickets-dir', dir, '--apply'], {
      TICKET_API_URL: api.baseUrl,
      TICKET_WORKER_KEY: WORKER_KEY,
    })

    assert.notEqual(res.status, 0)
    assert.equal(api.seen.length, 0)
    assert.match(res.stderr, /tk_no_kind\.json/)
    assert.match(res.stderr, /kind/)
  })
})
