import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, it } from 'node:test'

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
})
