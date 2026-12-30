import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PrismaClient } from '@prisma/client'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '../..')
const API_ENTRY = join(REPO_ROOT, 'apps/api/dist/main.js')
const BOT_ENTRY = join(REPO_ROOT, 'tools/ticket-agent/src/main.ts')
const IMPORT_ENTRY = join(REPO_ROOT, 'tools/ticket-agent/scripts/import-history.ts')

const TOTAL_TIMEOUT_MS = 600_000
const STEP_TIMEOUT_MS = 45_000
const LEASE_TIMEOUT_MS = 120_000
const API_DOWN_MS = 30_000

const DB_URL =
  process.env.TEST_DATABASE_URL ||
  process.env.DATABASE_URL ||
  'postgresql://dilee:dilee-gov-local@127.0.0.1:55439/dilee_test?schema=public'

function assertTestDatabase(url) {
  const parsed = new URL(url)
  const dbName = parsed.pathname.replace(/^\//, '').split('?')[0]
  assert.ok(dbName.toLowerCase().includes('test'), `database name must contain test: ${dbName}`)
}

assertTestDatabase(DB_URL)

const WORKER_KEY = randomBytes(32).toString('hex')
assert.ok(WORKER_KEY.length >= 32)

const DRILL_TAG = `drill_${randomBytes(4).toString('hex')}`
const LOG_FILE = join(tmpdir(), `dilee-ticket-drill-${DRILL_TAG}.log`)
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'drill',
  GIT_AUTHOR_EMAIL: 'drill@example.com',
  GIT_COMMITTER_NAME: 'drill',
  GIT_COMMITTER_EMAIL: 'drill@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
}

function redact(text) {
  if (!text) return ''
  let out = String(text)
  out = out.split(WORKER_KEY).join('[REDACTED]')
  out = out.split(DB_URL).join('[REDACTED]')
  return out
}

function writeLog(level, message) {
  const safe = redact(message)
  const line = `${new Date().toISOString()} [${level}] ${safe}\n`
  try {
    appendFileSync(LOG_FILE, line, 'utf8')
  } catch {
  }
  if (level === 'ERR') console.error(safe)
  else console.log(safe)
}

function appendLogOnly(tag, message) {
  const safe = redact(message)
  try {
    appendFileSync(LOG_FILE, `${new Date().toISOString()} [${tag}] ${safe}\n`, 'utf8')
  } catch {
  }
}

function tailLines(lines, count = 40) {
  return redact(lines.slice(-count).join('\n'))
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim()
}

function gitBare(gitDir, ...args) {
  return execFileSync('git', ['--git-dir', gitDir, ...args], { env: GIT_ENV, encoding: 'utf8' }).trim()
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      server.close((err) => {
        if (err) reject(err)
        else resolvePort(addr.port)
      })
    })
    server.on('error', reject)
  })
}

async function waitFor(label, timeoutMs, fn) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value) return value
    } catch (err) {
      lastError = err
    }
    await sleep(200)
  }
  throw new Error(`timeout waiting for ${label} (${timeoutMs}ms)${lastError ? `: ${lastError.message}` : ''}`)
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function killPid(pid, signal = 'SIGTERM', waitMs = 5_000) {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (!isPidAlive(pid)) return
  try {
    process.kill(pid, signal)
  } catch {
    return
  }
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline && isPidAlive(pid)) {
    await sleep(100)
  }
  if (isPidAlive(pid) && signal !== 'SIGKILL') {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      return
    }
    const hardDeadline = Date.now() + 2_000
    while (Date.now() < hardDeadline && isPidAlive(pid)) {
      await sleep(50)
    }
  }
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex')
}

function readBotTickets(ticketsDir) {
  if (!existsSync(ticketsDir)) return []
  const items = []
  for (const name of readdirSync(ticketsDir)) {
    if (!name.endsWith('.json') || name === 'outbox-seq.json') continue
    try {
      const parsed = JSON.parse(readFileSync(join(ticketsDir, name), 'utf8'))
      if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string' && typeof parsed.no === 'string') {
        items.push(parsed)
      }
    } catch {
      continue
    }
  }
  return items.sort((a, b) => String(a.no ?? '').localeCompare(String(b.no ?? '')))
}

function readDshLog(dshLogPath) {
  if (!existsSync(dshLogPath)) return []
  const raw = readFileSync(dshLogPath, 'utf8').trim()
  if (!raw) return []
  return raw.split('\n').map((line) => JSON.parse(line))
}

function repoFiles(repoPath) {
  return git(repoPath, 'ls-tree', '-r', '--name-only', 'HEAD')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
}

function bareHasFile(bareDir, file) {
  try {
    execFileSync('git', ['--git-dir', bareDir, 'cat-file', '-e', `refs/heads/main:${file}`], {
      env: GIT_ENV,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return true
  } catch {
    return false
  }
}

function readDeployLog(rootDir) {
  const logPath = join(rootDir, 'state/deploy-runs.jsonl')
  if (!existsSync(logPath)) return []
  const raw = readFileSync(logPath, 'utf8').trim()
  if (!raw) return []
  return raw.split('\n').map((line) => JSON.parse(line))
}

function withTimeout(promise, timeoutMs, label) {
  let timer
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout waiting for ${label} (${timeoutMs}ms)`)), timeoutMs)
    }),
  ])
}

function writeFakeDsh(tempRoot, dshPath, dshLogPath, dshControlPath) {
  const code = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'

const args = process.argv.slice(2)
const logPath = ${JSON.stringify(dshLogPath)}
const controlPath = ${JSON.stringify(dshControlPath)}
let prompt = ''
try {
  prompt = readFileSync(0, 'utf8')
} catch {
  prompt = ''
}
const sessionMatch = args.indexOf('--session-id')
const existingSession = sessionMatch >= 0 ? args[sessionMatch + 1] : null
const sessionId = existingSession || ('sess-' + process.pid + '-' + Date.now())

const rawControl = controlPath && existsSync(controlPath)
  ? JSON.parse(readFileSync(controlPath, 'utf8'))
  : {}
const matchedRule = Array.isArray(rawControl.rules)
  ? rawControl.rules.find((rule) => rule.match && prompt.includes(rule.match))
  : null
const control = matchedRule ? { ...rawControl, ...matchedRule } : rawControl

const fileName = control.fileName || 'feature.txt'
const fileContent = control.fileContent || ('drill output ' + sessionId + '\\n')

appendFileSync(logPath, JSON.stringify({
  pid: process.pid,
  at: new Date().toISOString(),
  sessionId,
  cwd: process.cwd(),
  fileName,
  promptPreview: prompt.slice(0, 120),
}) + '\\n')

if (control.markerPath) {
  writeFileSync(control.markerPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), fileName }) + '\\n')
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
if (control.waitForFile) {
  const deadline = Date.now() + (control.waitTimeoutMs || 60000)
  while (!existsSync(control.waitForFile) && Date.now() < deadline) {
    await wait(100)
  }
}
if (control.sleepMs > 0) {
  await wait(control.sleepMs)
}

if (control.commit !== false) {
  writeFileSync(join(process.cwd(), fileName), fileContent)
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'drill',
    GIT_AUTHOR_EMAIL: 'drill@example.com',
    GIT_COMMITTER_NAME: 'drill',
    GIT_COMMITTER_EMAIL: 'drill@example.com',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  execFileSync('git', ['add', '.'], { cwd: process.cwd(), env: gitEnv })
  execFileSync('git', ['commit', '-m', 'feat: ' + fileName], { cwd: process.cwd(), env: gitEnv })
}

process.stdout.write(JSON.stringify({ type: 'session', sessionId }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'text', text: 'drill done' }) + '\\n')
process.stdout.write(JSON.stringify({ type: 'final', text: 'drill done' }) + '\\n')
`
  writeFileSync(dshPath, code, 'utf8')
  assert.ok(dshPath.startsWith(tempRoot))
}

function writeFakeDeployEngine(rootDir, bareDir) {
  const binDir = join(rootDir, 'deploy/bin')
  const stateDir = join(rootDir, 'state')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  const scriptPath = join(binDir, 'dilee-deployctl')
  const script = `#!/usr/bin/env bash
set -euo pipefail
ROOT="\${DILEE_ROOT}"
SHA="$(git --git-dir="${bareDir}" rev-parse refs/heads/main)"
mkdir -p "$ROOT/state"
printf '{"last_processed":"%s","last_deployed":"%s","last_error":null}\\n' "$SHA" "$SHA" > "$ROOT/state/deploy-state.json"
printf '{"sha":"%s","at":"%s"}\\n' "$SHA" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$ROOT/state/deploy-runs.jsonl"
exit 0
`
  writeFileSync(scriptPath, script, 'utf8')
  chmodSync(scriptPath, 0o755)
}

function createCaseWorkspace(tempRoot, label) {
  const dir = join(tempRoot, label)
  const bareDir = join(dir, 'remote.git')
  const repoPath = join(dir, 'repo')
  const ticketsDir = join(dir, 'tickets')
  const rootDir = join(dir, 'dilee-root')
  const dshPath = join(dir, 'fake-dsh.mjs')
  const dshLogPath = join(dir, 'dsh-runs.jsonl')
  const dshControlPath = join(dir, 'dsh-control.json')
  mkdirSync(ticketsDir, { recursive: true })
  mkdirSync(repoPath, { recursive: true })

  git(dir, 'init', '--bare', '-b', 'main', bareDir)
  git(repoPath, 'init', '-b', 'main')
  git(repoPath, 'config', 'core.autocrlf', 'false')
  git(repoPath, 'config', 'user.name', 'drill')
  git(repoPath, 'config', 'user.email', 'drill@example.com')
  writeFileSync(join(repoPath, 'README.md'), 'base\n', 'utf8')
  git(repoPath, 'add', '.')
  git(repoPath, 'commit', '-m', 'init')
  git(repoPath, 'remote', 'add', 'origin', bareDir)
  git(repoPath, 'push', '-u', 'origin', 'main')

  const remoteUrl = git(repoPath, 'remote', 'get-url', 'origin')
  assert.ok(remoteUrl.startsWith(tempRoot), `remote url must start with temp root: ${remoteUrl}`)

  writeFakeDsh(tempRoot, dshPath, dshLogPath, dshControlPath)
  writeFakeDeployEngine(rootDir, bareDir)
  writeFileSync(dshControlPath, JSON.stringify({ fileName: 'feature.txt', commit: true }), 'utf8')

  return {
    dir,
    bareDir,
    repoPath,
    ticketsDir,
    rootDir,
    dshPath,
    dshLogPath,
    dshControlPath,
    remoteUrl,
  }
}

function createAckInterceptProxy(targetPort, onIntercept) {
  let predicate = null
  const sockets = new Set()
  const proxyReqs = new Set()
  const server = http.createServer((req, res) => {
    const urlPath = req.url || ''
    if (predicate && req.method === 'POST' && /\/internal\/ticket-worker\/commands\/[^/]+\/ack$/.test(urlPath)) {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks)
        let parsed = null
        try {
          parsed = JSON.parse(rawBody.toString('utf8'))
        } catch {
          parsed = null
        }
        if (predicate && predicate(urlPath, parsed)) {
          predicate = null
          onIntercept(urlPath, parsed)
          res.destroy()
          return
        }
        const proxyReq = http.request(
          {
            hostname: '127.0.0.1',
            port: targetPort,
            path: urlPath,
            method: req.method,
            headers: req.headers,
          },
          (proxyRes) => {
            res.writeHead(proxyRes.statusCode || 502, proxyRes.headers)
            proxyRes.pipe(res)
          },
        )
        proxyReqs.add(proxyReq)
        proxyReq.on('close', () => proxyReqs.delete(proxyReq))
        res.on('close', () => {
          if (!res.writableEnded && !proxyReq.destroyed) {
            proxyReq.destroy()
          }
        })
        proxyReq.on('error', () => {
          if (!res.headersSent) res.writeHead(502)
          res.end()
        })
        proxyReq.end(rawBody)
      })
      return
    }
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        path: urlPath,
        method: req.method,
        headers: req.headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers)
        proxyRes.pipe(res)
      },
    )
    proxyReqs.add(proxyReq)
    proxyReq.on('close', () => proxyReqs.delete(proxyReq))
    res.on('close', () => {
      if (!res.writableEnded && !proxyReq.destroyed) {
        proxyReq.destroy()
      }
    })
    proxyReq.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    req.pipe(proxyReq)
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  return new Promise((resolveProxy, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolveProxy({
        port: addr.port,
        arm: (fn) => {
          predicate = fn
        },
        close: () =>
          new Promise((r) => {
            const done = setTimeout(() => {
              for (const proxyReq of proxyReqs) proxyReq.destroy()
              for (const socket of sockets) socket.destroy()
              r()
            }, 5_000)
            done.unref()
            for (const proxyReq of proxyReqs) proxyReq.destroy()
            server.closeAllConnections?.()
            for (const socket of sockets) socket.destroy()
            server.close(() => {
              clearTimeout(done)
              r()
            })
          }),
      })
    })
    server.on('error', reject)
  })
}

async function main() {
  assert.ok(existsSync(API_ENTRY), `API dist entry missing: ${API_ENTRY}`)
  assert.ok(existsSync(BOT_ENTRY), `bot entry missing: ${BOT_ENTRY}`)

  writeLog('LOG', `[drill] tag=${DRILL_TAG} logFile=${LOG_FILE}`)

  const tempRoot = mkdtempSync(join(tmpdir(), 'dilee-ticket-drill-'))
  const attachmentDir = join(tempRoot, 'attachments')
  mkdirSync(attachmentDir, { recursive: true })

  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } })
  const apiLogs = []
  const botLogs = []
  const trackedPids = new Set()
  const createdTicketIds = new Set()
  const createdWorkerIds = new Set()
  const importedBotIds = new Set()
  let createdUserId = null
  let sessionCookie = ''
  let apiChild = null
  let botChild = null
  let activeProxy = null
  let activeCase = 'init'
  let activeWs = null
  let cleanupPromise = null
  let timedOut = false
  let drillPassed = false

  function runCleanupOnce() {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        if (activeProxy) {
          const p = activeProxy
          activeProxy = null
          await p.close().catch(() => {})
        }
        await stopBot('SIGKILL', { verify: false }).catch(() => {})
        await stopApi('SIGKILL', { verify: false }).catch(() => {})
        for (const pid of [...trackedPids]) {
          await killPid(pid, 'SIGKILL').catch(() => {})
          trackedPids.delete(pid)
        }
        await cleanupDrillData().catch((err) => {
          writeLog('ERR', `[drill] cleanup error: ${err instanceof Error ? err.message : String(err)}`)
        })
        await prisma.$disconnect().catch(() => {})
        rmSync(tempRoot, { recursive: true, force: true })
        if (drillPassed && !timedOut) {
          rmSync(LOG_FILE, { force: true })
        } else {
          console.error(`[drill] log retained: ${LOG_FILE}`)
        }
      })()
    }
    return cleanupPromise
  }

  const totalTimer = setTimeout(() => {
    timedOut = true
    writeLog('ERR', `[drill] total timeout exceeded (${TOTAL_TIMEOUT_MS}ms) at case=${activeCase}`)
    writeLog('ERR', `[drill] apiLogTail:\n${tailLines(apiLogs)}`)
    writeLog('ERR', `[drill] botLogTail:\n${tailLines(botLogs)}`)
    const hardExit = setTimeout(() => {
      try {
        rmSync(tempRoot, { recursive: true, force: true })
      } catch {
      }
      process.exit(2)
    }, 15_000)
    hardExit.unref()
    void runCleanupOnce().finally(() => {
      clearTimeout(hardExit)
      process.exit(2)
    })
  }, TOTAL_TIMEOUT_MS)
  totalTimer.unref()

  async function apiReq(baseUrl, method, path, body) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        cookie: sessionCookie,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const json = await res.json().catch(() => null)
    return { status: res.status, json }
  }

  async function startApi(port) {
    const child = spawn(process.execPath, [API_ENTRY], {
      cwd: join(REPO_ROOT, 'apps/api'),
      env: {
        PATH: process.env.PATH,
        HOME: tempRoot,
        NODE_ENV: 'test',
        PORT: String(port),
        DATABASE_URL: DB_URL,
        AGENT_TICKETS_ENABLED: 'true',
        TICKET_WORKER_KEY: WORKER_KEY,
        ATTACHMENT_STORAGE_PATH: attachmentDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    trackedPids.add(child.pid)
    appendLogOnly('drill', `API started pid=${child.pid} port=${port}`)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      for (const line of chunk.split('\n')) {
        if (line.trim()) {
          apiLogs.push(line)
          appendLogOnly('api', line)
        }
      }
      if (apiLogs.length > 500) apiLogs.splice(0, apiLogs.length - 500)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      for (const line of chunk.split('\n')) {
        if (line.trim()) {
          apiLogs.push(`[err] ${line}`)
          appendLogOnly('api:err', line)
        }
      }
      if (apiLogs.length > 500) apiLogs.splice(0, apiLogs.length - 500)
    })
    child.on('exit', () => trackedPids.delete(child.pid))

    const baseUrl = `http://127.0.0.1:${port}/api/v1`
    await waitFor('API health', STEP_TIMEOUT_MS, async () => {
      if (child.exitCode !== null) throw new Error(`API exited early with code ${child.exitCode}`)
      const res = await fetch(`${baseUrl}/business-query/tickets/summary`, {
        headers: { cookie: sessionCookie },
      })
      return res.status === 200
    })
    apiChild = child
    return child
  }

  async function stopApi(signal = 'SIGTERM', { verify = true } = {}) {
    if (!apiChild) return
    const pid = apiChild.pid
    apiChild = null
    await killPid(pid, signal)
    trackedPids.delete(pid)
    appendLogOnly('drill', `API stopped pid=${pid} signal=${signal} alive=${isPidAlive(pid)}`)
    if (verify) {
      assert.equal(isPidAlive(pid), false, `API process ${pid} is still alive after ${signal}`)
    }
  }

  let activeBotWorkerId = null

  async function assertHeartbeatStopped(workerId) {
    if (!workerId) return
    const before = await prisma.agentTicketWorker.findUnique({
      where: { workerId },
      select: { lastSeenAt: true },
    })
    if (!before) return
    await sleep(1_500)
    const after = await prisma.agentTicketWorker.findUnique({
      where: { workerId },
      select: { lastSeenAt: true },
    })
    if (after) {
      assert.equal(
        after.lastSeenAt.getTime(),
        before.lastSeenAt.getTime(),
        `worker ${workerId} heartbeat advanced after kill: ${before.lastSeenAt.toISOString()} -> ${after.lastSeenAt.toISOString()}`,
      )
    }
  }

  function startBot(ws, apiPort, workerId) {
    assert.ok(ws.remoteUrl.startsWith(tempRoot), `refusing to start bot with non-temp remote: ${ws.remoteUrl}`)
    createdWorkerIds.add(workerId)
    activeBotWorkerId = workerId
    const child = spawn(process.execPath, ['--import', 'tsx', BOT_ENTRY], {
      cwd: join(REPO_ROOT, 'tools/ticket-agent'),
      env: {
        PATH: process.env.PATH,
        HOME: tempRoot,
        TICKET_API_URL: `http://127.0.0.1:${apiPort}/api/v1`,
        TICKET_WORKER_KEY: WORKER_KEY,
        TICKET_WORKER_ID: workerId,
        DEEPSEEK_API_KEY: 'sk-drill-not-real-000000000000',
        DEEPSEEK_BASE_URL: 'http://127.0.0.1:1',
        DSH_BIN: ws.dshPath,
        DSH_NODE: process.execPath,
        DSH_REPO: ws.repoPath,
        DILEE_ROOT: ws.rootDir,
        TICKETS_DIR: ws.ticketsDir,
        WORKSPACE_MAIN_BRANCH: 'main',
        BRANCH_ISOLATION: 'true',
        AUTO_DEPLOY: 'true',
        DEPLOY_ENABLED: 'true',
        DEPLOY_REQUIRE_PUSH: 'true',
        DEPLOY_GIT_REMOTE: 'origin',
        DEPLOY_GIT_BRANCH: 'main',
        DEPLOY_GATE_WAIT_SEC: '0',
        DEPLOY_LOCK_WAIT_SEC: '0',
        WATCHDOG: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    trackedPids.add(child.pid)
    appendLogOnly('drill', `Bot started pid=${child.pid} workerId=${workerId} port=${apiPort}`)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      for (const line of chunk.split('\n')) {
        if (line.trim()) {
          botLogs.push(line)
          appendLogOnly('bot', line)
        }
      }
      if (botLogs.length > 500) botLogs.splice(0, botLogs.length - 500)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      for (const line of chunk.split('\n')) {
        if (line.trim()) {
          botLogs.push(`[err] ${line}`)
          appendLogOnly('bot:err', line)
        }
      }
      if (botLogs.length > 500) botLogs.splice(0, botLogs.length - 500)
    })
    child.on('exit', () => trackedPids.delete(child.pid))
    botChild = child
    return child
  }

  async function stopBot(signal = 'SIGTERM', { verify = true } = {}) {
    if (!botChild) return
    const pid = botChild.pid
    const workerId = activeBotWorkerId
    botChild = null
    activeBotWorkerId = null
    await killPid(pid, signal)
    trackedPids.delete(pid)
    appendLogOnly('drill', `Bot stopped pid=${pid} workerId=${workerId} signal=${signal} alive=${isPidAlive(pid)}`)
    if (verify) {
      assert.equal(isPidAlive(pid), false, `bot process ${pid} is still alive after ${signal}`)
      await assertHeartbeatStopped(workerId)
    }
  }

  async function clearCaseWorkers() {
    if (createdWorkerIds.size > 0) {
      await prisma.agentTicketWorker.deleteMany({
        where: { workerId: { in: [...createdWorkerIds] } },
      })
    }
  }

  async function cleanupDrillData() {
    const ids = [...createdTicketIds]
    if (importedBotIds.size > 0) {
      const imp = await prisma.agentTicket.findMany({
        where: { botTicketId: { in: [...importedBotIds] } },
        select: { id: true },
      })
      for (const row of imp) ids.push(row.id)
    }
    if (createdUserId) {
      const owned = await prisma.agentTicket.findMany({
        where: { requesterId: createdUserId },
        select: { id: true },
      })
      for (const row of owned) ids.push(row.id)
    }
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length > 0) {
      await prisma.agentNotification.deleteMany({ where: { ticketId: { in: uniqueIds } } })
      await prisma.agentTicketEvent.deleteMany({ where: { ticketId: { in: uniqueIds } } })
      await prisma.agentTicketCommand.deleteMany({ where: { ticketId: { in: uniqueIds } } })
      await prisma.agentTicketMessage.deleteMany({ where: { ticketId: { in: uniqueIds } } })
      await prisma.agentTicket.updateMany({
        where: { id: { in: uniqueIds }, revertOfTicketId: { not: null } },
        data: { revertOfTicketId: null },
      })
      await prisma.agentTicket.deleteMany({ where: { id: { in: uniqueIds } } })
      await prisma.auditEvent.deleteMany({
        where: { entityType: 'agent_ticket', entityId: { in: uniqueIds } },
      })
    }
    await clearCaseWorkers()
    if (createdUserId) {
      await prisma.session.deleteMany({ where: { userId: createdUserId } })
      await prisma.userRole.deleteMany({ where: { userId: createdUserId } })
      await prisma.user.deleteMany({ where: { id: createdUserId } })
      createdUserId = null
    }
  }

  async function clearCaseTickets() {
    const ids = [...createdTicketIds]
    if (importedBotIds.size > 0) {
      const imp = await prisma.agentTicket.findMany({
        where: { botTicketId: { in: [...importedBotIds] } },
        select: { id: true },
      })
      for (const row of imp) ids.push(row.id)
    }
    const uniqueIds = [...new Set(ids)]
    if (uniqueIds.length > 0) {
      await prisma.agentNotification.deleteMany({ where: { ticketId: { in: uniqueIds } } })
      await prisma.agentTicketEvent.deleteMany({ where: { ticketId: { in: uniqueIds } } })
      await prisma.agentTicketCommand.deleteMany({ where: { ticketId: { in: uniqueIds } } })
      await prisma.agentTicketMessage.deleteMany({ where: { ticketId: { in: uniqueIds } } })
      await prisma.agentTicket.updateMany({
        where: { id: { in: uniqueIds }, revertOfTicketId: { not: null } },
        data: { revertOfTicketId: null },
      })
      await prisma.agentTicket.deleteMany({ where: { id: { in: uniqueIds } } })
      await prisma.auditEvent.deleteMany({
        where: { entityType: 'agent_ticket', entityId: { in: uniqueIds } },
      })
    }
    createdTicketIds.clear()
    importedBotIds.clear()
    await clearCaseWorkers()
  }

  const results = []
  try {
    const userId = randomUUID()
    const role = await prisma.role.findFirst({ where: { key: 'laoban', deletedAt: null } })
    assert.ok(role, 'laoban role must exist in dilee_test')
    await prisma.user.create({
      data: {
        id: userId,
        username: `${DRILL_TAG}_user`,
        displayName: 'Drill User',
        passwordHash: 'not-a-real-hash',
        isActive: true,
        createdBy: userId,
        updatedBy: userId,
      },
    })
    createdUserId = userId
    await prisma.userRole.create({ data: { userId, roleId: role.id } })
    const token = randomBytes(24).toString('base64url')
    await prisma.session.create({
      data: {
        tokenHash: hashToken(token),
        userId,
        expiresAt: new Date(Date.now() + 3600_000),
        createdBy: userId,
        updatedBy: userId,
      },
    })
    sessionCookie = `dilee_session=${token}`

    const apiPort = await getFreePort()
    const baseUrl = `http://127.0.0.1:${apiPort}/api/v1`
    await startApi(apiPort)

    activeCase = 'case-1'
    {
      const ws = createCaseWorkspace(tempRoot, 'case1')
      activeWs = ws
      writeFileSync(ws.dshControlPath, JSON.stringify({ fileName: 'case1.txt', fileContent: 'v1\n', commit: true }), 'utf8')
      startBot(ws, apiPort, `${DRILL_TAG}-w1`)

      const created = await apiReq(baseUrl, 'POST', '/business-query/tickets', {
        client_request_id: `${DRILL_TAG}_c1_create`,
        text: '新增 case1.txt',
      })
      assert.equal(created.status, 201, `case1 create failed: ${JSON.stringify(created)}`)
      const ticketId = created.json.data.id
      createdTicketIds.add(ticketId)

      await waitFor('case1 awaiting_acceptance', STEP_TIMEOUT_MS, async () => {
        const res = await apiReq(baseUrl, 'GET', `/business-query/tickets/${ticketId}`)
        return res.status === 200 && res.json.data.display_status === 'awaiting_acceptance'
      })

      const db1 = await prisma.agentTicket.findUnique({ where: { id: ticketId } })
      const bot1 = readBotTickets(ws.ticketsDir)
      assert.equal(db1.execState, 'done')
      assert.equal(bot1.length, 1)
      assert.equal(bot1[0].state, 'done')
      assert.equal(bot1[0].no, db1.ticketNo)
      assert.ok(repoFiles(ws.repoPath).includes('case1.txt'))
      assert.ok(bareHasFile(ws.bareDir, 'case1.txt'))
      assert.equal(readDshLog(ws.dshLogPath).length, 1)

      const acc1 = await apiReq(baseUrl, 'POST', `/business-query/tickets/${ticketId}/acceptance`, {
        client_request_id: `${DRILL_TAG}_c1_acc1`,
        verdict: 'ok',
      })
      assert.equal(acc1.status, 200)
      const detailAcc1 = await apiReq(baseUrl, 'GET', `/business-query/tickets/${ticketId}`)
      assert.equal(detailAcc1.json.data.display_status, 'completed')

      const prevRes = await apiReq(baseUrl, 'POST', `/business-query/tickets/${ticketId}/actions`, {
        client_request_id: `${DRILL_TAG}_c1_rprev`,
        action: 'revert_preview',
      })
      assert.equal(prevRes.status, 200)
      const previewCommandId = prevRes.json.data.command_id

      await waitFor('case1 revert_preview accepted', STEP_TIMEOUT_MS, async () => {
        const cmdRes = await apiReq(baseUrl, 'GET', `/business-query/tickets/${ticketId}/commands/${previewCommandId}`)
        return cmdRes.status === 200 && cmdRes.json.data.status === 'accepted'
      })

      const confirmRes = await apiReq(baseUrl, 'POST', `/business-query/tickets/${ticketId}/actions`, {
        client_request_id: `${DRILL_TAG}_c1_rconf`,
        action: 'revert_confirm',
        preview_command_id: previewCommandId,
      })
      assert.equal(confirmRes.status, 200)
      const revertTicketId = confirmRes.json.data.ticket_id
      createdTicketIds.add(revertTicketId)

      await waitFor('case1 revert awaiting_acceptance', STEP_TIMEOUT_MS, async () => {
        const res = await apiReq(baseUrl, 'GET', `/business-query/tickets/${revertTicketId}`)
        return res.status === 200 && res.json.data.display_status === 'awaiting_acceptance'
      })

      const acc2 = await apiReq(baseUrl, 'POST', `/business-query/tickets/${revertTicketId}/acceptance`, {
        client_request_id: `${DRILL_TAG}_c1_acc2`,
        verdict: 'ok',
      })
      assert.equal(acc2.status, 200)

      const dbOrig = await prisma.agentTicket.findUnique({ where: { id: ticketId } })
      const dbRev = await prisma.agentTicket.findUnique({ where: { id: revertTicketId } })
      const botAll = readBotTickets(ws.ticketsDir)
      assert.equal(dbOrig.revertedByTicketNo, dbRev.ticketNo)
      assert.ok(dbRev.acceptedAt !== null)
      assert.equal(dbRev.execState, 'done')
      assert.equal(botAll.length, 2)
      assert.equal(botAll.find((t) => t.no === dbRev.ticketNo)?.state, 'done')
      assert.equal(repoFiles(ws.repoPath).includes('case1.txt'), false)
      assert.equal(bareHasFile(ws.bareDir, 'case1.txt'), false)
      assert.equal(readFileSync(join(ws.repoPath, 'README.md'), 'utf8'), 'base\n')
      assert.equal(readDshLog(ws.dshLogPath).length, 1)

      await stopBot()
      await clearCaseTickets()
      results.push({ case: 1, ok: true, detail: `orig=${dbOrig.ticketNo}, rev=${dbRev.ticketNo}` })
      writeLog('LOG', `[drill] CASE 1 PASS (${dbOrig.ticketNo} -> revert ${dbRev.ticketNo})`)
    }

    activeCase = 'case-2'
    {
      const ws = createCaseWorkspace(tempRoot, 'case2')
      activeWs = ws
      const markerAPath = join(ws.dir, 'case2a.started')
      const continueAPath = join(ws.dir, 'case2a.continue')
      writeFileSync(
        ws.dshControlPath,
        JSON.stringify({
          commit: true,
          rules: [
            {
              match: 'case2a.txt',
              fileName: 'case2a.txt',
              fileContent: 'v2a\n',
              markerPath: markerAPath,
              waitForFile: continueAPath,
              waitTimeoutMs: 120_000,
            },
            {
              match: 'case2b.txt',
              fileName: 'case2b.txt',
              fileContent: 'v2b\n',
            },
          ],
        }),
        'utf8',
      )

      let intercepted = null
      let ackInterceptedResolve
      const ackIntercepted = new Promise((r) => {
        ackInterceptedResolve = r
      })
      activeProxy = await createAckInterceptProxy(apiPort, (urlPath, body) => {
        process.kill(firstBot.pid, 'SIGKILL')
        const diskTickets = readBotTickets(ws.ticketsDir)
        intercepted = { urlPath, body, diskTickets }
        ackInterceptedResolve(intercepted)
      })

      const firstBot = startBot(ws, activeProxy.port, `${DRILL_TAG}-w2a`)

      const createdA = await apiReq(baseUrl, 'POST', '/business-query/tickets', {
        client_request_id: `${DRILL_TAG}_c2a_create`,
        text: '新增 case2a.txt',
      })
      assert.equal(createdA.status, 201)
      const ticketAId = createdA.json.data.id
      createdTicketIds.add(ticketAId)

      await waitFor('case2a dsh started', STEP_TIMEOUT_MS, () => existsSync(markerAPath))
      await waitFor('case2a building state in DB', STEP_TIMEOUT_MS, async () => {
        const row = await prisma.agentTicket.findUnique({ where: { id: ticketAId } })
        return row && row.execState === 'building'
      })
      const dbTicketABuilding = await prisma.agentTicket.findUnique({ where: { id: ticketAId } })
      const ticketANo = dbTicketABuilding.ticketNo

      activeProxy.arm(
        (_urlPath, body) =>
          body?.status === 'accepted' &&
          typeof body?.ticket_no === 'string' &&
          body.ticket_no !== ticketANo &&
          typeof body?.data?.bot_ticket_id === 'string',
      )

      const createdB = await apiReq(baseUrl, 'POST', '/business-query/tickets', {
        client_request_id: `${DRILL_TAG}_c2b_create`,
        text: '新增 case2b.txt',
      })
      assert.equal(createdB.status, 201)
      const ticketBId = createdB.json.data.id
      createdTicketIds.add(ticketBId)

      const hit = await withTimeout(ackIntercepted, STEP_TIMEOUT_MS, 'case2b submit ack intercept')
      const diskTicketBAtKill = hit.diskTickets.find((t) => t.webTicketId === ticketBId)
      const diskTicketAAtKill = hit.diskTickets.find((t) => t.webTicketId === ticketAId)
      assert.ok(diskTicketBAtKill, 'ticket B must exist on disk at kill')
      assert.equal(diskTicketBAtKill.state, 'queued', `ticket B must be queued on disk at kill, got ${diskTicketBAtKill.state}`)
      assert.equal(diskTicketBAtKill.no, hit.body.ticket_no)
      assert.ok(diskTicketAAtKill, 'ticket A must exist on disk at kill')
      assert.equal(diskTicketAAtKill.state, 'building')

      await waitFor('first bot exited after SIGKILL', 5_000, () => !isPidAlive(firstBot.pid))
      botChild = null
      activeBotWorkerId = null
      trackedPids.delete(firstBot.pid)
      assert.equal(isPidAlive(firstBot.pid), false, `first bot process ${firstBot.pid} is still alive after SIGKILL`)
      await activeProxy.close()
      activeProxy = null

      const markerA = JSON.parse(readFileSync(markerAPath, 'utf8'))
      const oldDshAAlive = isPidAlive(markerA.pid)
      writeLog('LOG', `[drill] CASE 2 old fake DSH pid=${markerA.pid} aliveAfterBotKill=${oldDshAAlive}`)
      if (oldDshAAlive) {
        await killPid(markerA.pid, 'SIGKILL')
        assert.equal(isPidAlive(markerA.pid), false, `old fake DSH ${markerA.pid} is still alive after SIGKILL`)
      }
      writeFileSync(continueAPath, 'go\n', 'utf8')

      startBot(ws, apiPort, `${DRILL_TAG}-w2b`)

      await waitFor('case2a failed and case2b awaiting_acceptance after restart', LEASE_TIMEOUT_MS, async () => {
        const resA = await apiReq(baseUrl, 'GET', `/business-query/tickets/${ticketAId}`)
        const resB = await apiReq(baseUrl, 'GET', `/business-query/tickets/${ticketBId}`)
        return (
          resA.status === 200 &&
          resA.json.data.display_status === 'failed' &&
          resB.status === 200 &&
          resB.json.data.display_status === 'awaiting_acceptance'
        )
      })

      await waitFor('case2b submit command re-claimed and accepted', LEASE_TIMEOUT_MS, async () => {
        const cmd = await prisma.agentTicketCommand.findFirst({
          where: { ticketId: ticketBId, type: 'submit' },
        })
        return cmd && cmd.state === 'accepted'
      })

      const dbTicketA = await prisma.agentTicket.findUnique({ where: { id: ticketAId } })
      const dbTicketB = await prisma.agentTicket.findUnique({ where: { id: ticketBId } })
      const dbAll = await prisma.agentTicket.findMany({ where: { requesterId: createdUserId } })
      const botTickets = readBotTickets(ws.ticketsDir)
      const dshAfterRestart = readDshLog(ws.dshLogPath)
      const cmdBSubmit = await prisma.agentTicketCommand.findFirst({
        where: { ticketId: ticketBId, type: 'submit' },
      })

      assert.equal(dbAll.length, 2)
      assert.equal(botTickets.length, 2)
      assert.equal(dbTicketB.execState, 'done')
      assert.equal(dbTicketB.ticketNo, diskTicketBAtKill.no)
      assert.ok(cmdBSubmit)
      assert.equal(cmdBSubmit.state, 'accepted')
      assert.ok(cmdBSubmit.attempt >= 2, `expected submit command re-claimed (attempt>=2), got ${cmdBSubmit.attempt}`)
      assert.equal(botTickets.find((t) => t.webTicketId === ticketBId)?.state, 'done')
      assert.equal(dshAfterRestart.filter((r) => r.fileName === 'case2b.txt').length, 1)
      assert.ok(repoFiles(ws.repoPath).includes('case2b.txt'))
      assert.ok(bareHasFile(ws.bareDir, 'case2b.txt'))

      const failSummary = dbTicketA.execSnapshot?.result?.summary
      assert.equal(dbTicketA.execState, 'failed')
      assert.equal(typeof failSummary, 'string')
      assert.match(failSummary, /[\u4e00-\u9fff]/)
      assert.notEqual(dbTicketA.execSnapshot?.deploy?.ok, true)
      assert.equal(repoFiles(ws.repoPath).includes('case2a.txt'), false)
      assert.equal(bareHasFile(ws.bareDir, 'case2a.txt'), false)
      assert.equal(dshAfterRestart.filter((r) => r.fileName === 'case2a.txt').length, 1)
      const deployCountBeforeRetry = readDeployLog(ws.rootDir).length
      assert.equal(deployCountBeforeRetry, 1)

      const retryRes = await apiReq(baseUrl, 'POST', `/business-query/tickets/${ticketAId}/actions`, {
        client_request_id: `${DRILL_TAG}_c2a_retry`,
        action: 'retry',
      })
      assert.equal(retryRes.status, 200, `case2a retry failed: ${JSON.stringify(retryRes)}`)

      await waitFor('case2a awaiting_acceptance after retry', STEP_TIMEOUT_MS, async () => {
        const res = await apiReq(baseUrl, 'GET', `/business-query/tickets/${ticketAId}`)
        return res.status === 200 && res.json.data.display_status === 'awaiting_acceptance'
      })

      const dbTicketAFinal = await prisma.agentTicket.findUnique({ where: { id: ticketAId } })
      const dbAllFinal = await prisma.agentTicket.findMany({ where: { requesterId: createdUserId } })
      const botTicketsFinal = readBotTickets(ws.ticketsDir)
      const dshFinal = readDshLog(ws.dshLogPath)
      const deployCountAfterRetry = readDeployLog(ws.rootDir).length

      assert.equal(dbAllFinal.length, 2)
      assert.equal(botTicketsFinal.length, 2)
      assert.equal(dbTicketAFinal.execState, 'done')
      assert.equal(dbTicketAFinal.ticketNo, ticketANo)
      assert.equal(dbTicketAFinal.execSnapshot?.deploy?.ok, true)
      assert.ok(repoFiles(ws.repoPath).includes('case2a.txt'))
      assert.ok(bareHasFile(ws.bareDir, 'case2a.txt'))
      assert.equal(dshFinal.filter((r) => r.fileName === 'case2a.txt').length, 2)
      assert.equal(dshFinal.filter((r) => r.fileName === 'case2b.txt').length, 1)
      assert.equal(deployCountAfterRetry - deployCountBeforeRetry, 1)

      await stopBot()
      await clearCaseTickets()
      results.push({
        case: 2,
        ok: true,
        detail: `A=${ticketANo}(dsh=2,deploy=1), B=${dbTicketB.ticketNo}(dsh=1,attempt=${cmdBSubmit.attempt}), oldDshAlive=${oldDshAAlive}`,
      })
      writeLog(
        'LOG',
        `[drill] CASE 2 + 2b PASS (A=${ticketANo}, B=${dbTicketB.ticketNo}, attempt=${cmdBSubmit.attempt}, oldDshAlive=${oldDshAAlive})`,
      )
    }

    activeCase = 'case-3'
    {
      const ws = createCaseWorkspace(tempRoot, 'case3')
      activeWs = ws
      const markerPath = join(ws.dir, 'case3.started')
      const continuePath = join(ws.dir, 'case3.continue')
      writeFileSync(
        ws.dshControlPath,
        JSON.stringify({
          fileName: 'case3.txt',
          fileContent: 'v3\n',
          commit: true,
          markerPath,
          waitForFile: continuePath,
          waitTimeoutMs: 45_000,
        }),
        'utf8',
      )

      startBot(ws, apiPort, `${DRILL_TAG}-w3`)

      const created = await apiReq(baseUrl, 'POST', '/business-query/tickets', {
        client_request_id: `${DRILL_TAG}_c3_create`,
        text: '新增 case3.txt',
      })
      assert.equal(created.status, 201)
      const ticketId = created.json.data.id
      createdTicketIds.add(ticketId)

      await waitFor('case3 dsh started', STEP_TIMEOUT_MS, () => existsSync(markerPath))
      const downAt = Date.now()
      await stopApi('SIGKILL')
      writeFileSync(continuePath, 'go\n', 'utf8')

      await waitFor('case3 bot finished locally while API down', STEP_TIMEOUT_MS, () => {
        const list = readBotTickets(ws.ticketsDir)
        return list.length === 1 && list[0].state === 'done'
      })

      const remaining = API_DOWN_MS - (Date.now() - downAt)
      if (remaining > 0) await sleep(remaining)
      await startApi(apiPort)

      await waitFor('case3 awaiting_acceptance after API restart', STEP_TIMEOUT_MS, async () => {
        const res = await apiReq(baseUrl, 'GET', `/business-query/tickets/${ticketId}`)
        return res.status === 200 && res.json.data.display_status === 'awaiting_acceptance'
      })

      const dbTicket = await prisma.agentTicket.findUnique({ where: { id: ticketId } })
      const dbEvents = await prisma.agentTicketEvent.findMany({
        where: { ticketId },
        orderBy: { seq: 'asc' },
        select: { seq: true },
      })
      const seqs = dbEvents.map((e) => e.seq)
      for (let i = 0; i < seqs.length; i += 1) {
        assert.equal(seqs[i], i + 1, `event seq gap detected: ${JSON.stringify(seqs)}`)
      }
      const botTickets = readBotTickets(ws.ticketsDir)
      assert.equal(dbTicket.execState, 'done')
      assert.equal(botTickets.length, 1)
      assert.equal(botTickets[0].state, 'done')
      assert.ok(repoFiles(ws.repoPath).includes('case3.txt'))
      assert.ok(bareHasFile(ws.bareDir, 'case3.txt'))
      assert.equal(readDshLog(ws.dshLogPath).length, 1)

      await stopBot()
      await clearCaseTickets()
      results.push({ case: 3, ok: true, detail: `ticket=${dbTicket.ticketNo}, events=${seqs.length}` })
      writeLog('LOG', `[drill] CASE 3 PASS (${dbTicket.ticketNo}, events=${seqs.length})`)
    }

    activeCase = 'case-4'
    {
      const ws = createCaseWorkspace(tempRoot, 'case4')
      activeWs = ws
      const markerPath = join(ws.dir, 'case4.started')
      writeFileSync(
        ws.dshControlPath,
        JSON.stringify({
          fileName: 'case4.txt',
          fileContent: 'v4\n',
          commit: true,
          markerPath,
          sleepMs: 120_000,
        }),
        'utf8',
      )

      startBot(ws, apiPort, `${DRILL_TAG}-w4a`)

      const created = await apiReq(baseUrl, 'POST', '/business-query/tickets', {
        client_request_id: `${DRILL_TAG}_c4_create`,
        text: '新增 case4.txt',
      })
      assert.equal(created.status, 201)
      const ticketId = created.json.data.id
      createdTicketIds.add(ticketId)

      await waitFor('case4 dsh started', STEP_TIMEOUT_MS, () => existsSync(markerPath))
      await waitFor('case4 building state in DB', STEP_TIMEOUT_MS, async () => {
        const row = await prisma.agentTicket.findUnique({ where: { id: ticketId } })
        return row && row.execState === 'building'
      })

      const marker = JSON.parse(readFileSync(markerPath, 'utf8'))
      await stopBot('SIGKILL')
      await killPid(marker.pid, 'SIGKILL')
      assert.equal(isPidAlive(marker.pid), false, `dsh process ${marker.pid} is still alive after SIGKILL`)

      startBot(ws, apiPort, `${DRILL_TAG}-w4b`)

      await waitFor('case4 explicit non-building state', STEP_TIMEOUT_MS, async () => {
        const row = await prisma.agentTicket.findUnique({ where: { id: ticketId } })
        return row && row.execState !== 'building' && row.execState !== null
      })

      const dbTicket = await prisma.agentTicket.findUnique({ where: { id: ticketId } })
      const botTickets = readBotTickets(ws.ticketsDir)
      assert.equal(dbTicket.execState, 'failed')
      assert.equal(botTickets.length, 1)
      assert.equal(botTickets[0].state, 'failed')
      assert.equal(git(ws.repoPath, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main')
      assert.equal(repoFiles(ws.repoPath).includes('case4.txt'), false)
      assert.equal(bareHasFile(ws.bareDir, 'case4.txt'), false)

      await stopBot()
      await clearCaseTickets()
      results.push({ case: 4, ok: true, detail: `ticket=${dbTicket.ticketNo}, state=${dbTicket.execState}` })
      writeLog('LOG', `[drill] CASE 4 PASS (${dbTicket.ticketNo}, state=${dbTicket.execState})`)
    }

    activeCase = 'case-5'
    {
      const ws = createCaseWorkspace(tempRoot, 'case5')
      activeWs = ws
      writeFileSync(ws.dshControlPath, JSON.stringify({ fileName: 'case5.txt', fileContent: 'v5\n', commit: true }), 'utf8')

      const summaryBefore = await apiReq(baseUrl, 'GET', '/business-query/tickets/summary')
      assert.equal(summaryBefore.status, 200)
      assert.equal(summaryBefore.json.data.worker.online, false)

      const created = await apiReq(baseUrl, 'POST', '/business-query/tickets', {
        client_request_id: `${DRILL_TAG}_c5_create`,
        text: '新增 case5.txt',
      })
      assert.equal(created.status, 201)
      const ticketId = created.json.data.id
      createdTicketIds.add(ticketId)

      const detailBefore = await apiReq(baseUrl, 'GET', `/business-query/tickets/${ticketId}`)
      assert.equal(detailBefore.json.data.display_status, 'queued')

      startBot(ws, apiPort, `${DRILL_TAG}-w5`)

      await waitFor('case5 awaiting_acceptance', STEP_TIMEOUT_MS, async () => {
        const res = await apiReq(baseUrl, 'GET', `/business-query/tickets/${ticketId}`)
        return res.status === 200 && res.json.data.display_status === 'awaiting_acceptance'
      })

      const dbTicket = await prisma.agentTicket.findUnique({ where: { id: ticketId } })
      const botTickets = readBotTickets(ws.ticketsDir)
      assert.equal(dbTicket.execState, 'done')
      assert.equal(botTickets.length, 1)
      assert.equal(botTickets[0].state, 'done')
      assert.ok(repoFiles(ws.repoPath).includes('case5.txt'))
      assert.ok(bareHasFile(ws.bareDir, 'case5.txt'))
      assert.equal(readDshLog(ws.dshLogPath).length, 1)

      await stopBot()
      await clearCaseTickets()
      results.push({ case: 5, ok: true, detail: `ticket=${dbTicket.ticketNo}` })
      writeLog('LOG', `[drill] CASE 5 PASS (${dbTicket.ticketNo})`)
    }

    activeCase = 'case-6'
    {
      const case6Variants = [
        { name: 'no-index', initialNextNo: null },
        { name: 'stale-index', initialNextNo: 5 },
      ]
      const variantDetails = []
      for (const variant of case6Variants) {
        const ws = createCaseWorkspace(tempRoot, `case6-${variant.name}`)
        activeWs = ws
        writeFileSync(ws.dshControlPath, JSON.stringify({ fileName: 'case6.txt', fileContent: 'v6\n', commit: true }), 'utf8')

        const baseTime = Date.parse('2026-12-01T00:00:00.000Z')
        for (let i = 1; i <= 20; i += 1) {
          const no = `T-${String(i).padStart(4, '0')}`
          const botId = `tk_${DRILL_TAG}_hist_${variant.name}_${i}`
          const at = new Date(baseTime + i * 60_000).toISOString()
          importedBotIds.add(botId)
          const doc = {
            id: botId,
            no,
            chatId: 'oc_drill_history',
            state: 'done',
            sessionId: null,
            cardMessageId: null,
            createdAt: at,
            updatedAt: at,
            turns: [{ messageId: `om_${variant.name}_${i}`, senderOpenId: 'ou_hist', text: `历史工单 ${no}`, at, kind: 'create' }],
            result: { outcome: 'completed', summary: '历史完成', durationMs: 1000, at },
            deploy: { ok: true, rolledBack: false, release: '0'.repeat(40), failure: null, warning: null, at },
          }
          writeFileSync(join(ws.ticketsDir, `${botId}.json`), JSON.stringify(doc, null, 2), 'utf8')
        }
        if (variant.initialNextNo !== null) {
          writeFileSync(join(ws.ticketsDir, 'index.json'), JSON.stringify({ nextNo: variant.initialNextNo }, null, 2), 'utf8')
        }

        const importOut = execFileSync(
          process.execPath,
          ['--import', 'tsx', IMPORT_ENTRY, '--tickets-dir', ws.ticketsDir, '--apply', '--api-url', baseUrl],
          {
            cwd: join(REPO_ROOT, 'tools/ticket-agent'),
            env: {
              PATH: process.env.PATH,
              HOME: tempRoot,
              TICKET_WORKER_KEY: WORKER_KEY,
            },
            encoding: 'utf8',
            timeout: STEP_TIMEOUT_MS,
          },
        )
        appendLogOnly(`import:${variant.name}`, importOut.trim())

        const importedCount = await prisma.agentTicket.count({
          where: { botTicketId: { in: [...importedBotIds] } },
        })
        assert.equal(importedCount, 20)

        startBot(ws, apiPort, `${DRILL_TAG}-w6-${variant.name}`)

        const created = await apiReq(baseUrl, 'POST', '/business-query/tickets', {
          client_request_id: `${DRILL_TAG}_c6_${variant.name}_create`,
          text: '新增 case6.txt',
        })
        assert.equal(created.status, 201)
        const ticketId = created.json.data.id
        createdTicketIds.add(ticketId)

        await waitFor(`case6-${variant.name} awaiting_acceptance`, STEP_TIMEOUT_MS, async () => {
          const res = await apiReq(baseUrl, 'GET', `/business-query/tickets/${ticketId}`)
          return res.status === 200 && res.json.data.display_status === 'awaiting_acceptance'
        })

        const dbTicket = await prisma.agentTicket.findUnique({ where: { id: ticketId } })
        const botTickets = readBotTickets(ws.ticketsDir)
        assert.equal(dbTicket.ticketNo, 'T-0021', `case6-${variant.name} got ${dbTicket.ticketNo}`)
        assert.equal(botTickets.length, 21)
        assert.ok(botTickets.some((t) => t.no === 'T-0021' && t.state === 'done'))
        assert.ok(repoFiles(ws.repoPath).includes('case6.txt'))
        assert.ok(bareHasFile(ws.bareDir, 'case6.txt'))
        assert.equal(readDshLog(ws.dshLogPath).length, 1)

        await stopBot()
        await clearCaseTickets()
        variantDetails.push(`${variant.name}=${dbTicket.ticketNo}`)
      }
      results.push({ case: 6, ok: true, detail: variantDetails.join(', ') })
      writeLog('LOG', `[drill] CASE 6 PASS (${variantDetails.join(', ')})`)
    }

    drillPassed = true
    writeLog('LOG', `[drill] ALL 6 CASES PASSED: ${JSON.stringify(results)}`)
  } catch (err) {
    if (!timedOut) {
      writeLog('ERR', `[drill] FAILED at ${activeCase}: ${err instanceof Error ? err.stack || err.message : String(err)}`)
      if (activeWs) {
        writeLog('ERR', `[drill] dshRuns=${JSON.stringify(readDshLog(activeWs.dshLogPath))}`)
        writeLog('ERR', `[drill] botTickets=${JSON.stringify(readBotTickets(activeWs.ticketsDir).map((t) => ({ no: t.no, state: t.state, revertOf: t.revertOf, revertedBy: t.revertedBy })))}`)
      }
      writeLog('ERR', `[drill] apiLogTail:\n${tailLines(apiLogs)}`)
      writeLog('ERR', `[drill] botLogTail:\n${tailLines(botLogs)}`)
    }
    process.exitCode = 1
  } finally {
    clearTimeout(totalTimer)
    if (!timedOut) {
      await runCleanupOnce()
    }
  }
}

void main()
