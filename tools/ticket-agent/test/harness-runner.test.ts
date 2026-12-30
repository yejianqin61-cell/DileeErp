import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildArgs,
  countEvents,
  extractFinalText,
  extractSessionId,
  buildTimeoutHandover,
  type HarnessEvent,
  parseEventLine,
  runHarness,
} from '../src/harness-runner.ts'

test('首轮不带 --session-id', () => {
  const args = buildArgs({ prompt: 'x' })
  assert.ok(!args.includes('--session-id'))
  assert.ok(args.includes('--json'))
  assert.ok(args.includes('headless'))
  assert.equal(args[args.length - 1], '-', 'prompt 应走 stdin')
})

test('续接轮带 --session-id 与 id 值', () => {
  const args = buildArgs({ prompt: 'x', sessionId: 'session-abc' })
  const index = args.indexOf('--session-id')
  assert.ok(index >= 0)
  assert.equal(args[index + 1], 'session-abc')
})

test('空 sessionId 视同未提供，不产出空参数', () => {
  const args = buildArgs({ prompt: 'x', sessionId: '' })
  assert.ok(!args.includes('--session-id'))
})

test('审批策略固定 never，沙箱固定 workspace-write', () => {
  const args = buildArgs({ prompt: 'x' })
  assert.equal(args[args.indexOf('--approval-policy') + 1], 'never')
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'workspace-write')
})

test('解析 NDJSON：合法行被解析，垃圾行返回 null', () => {
  assert.deepEqual(parseEventLine('{"type":"session","sessionId":"s1"}'), {
    type: 'session',
    sessionId: 's1',
  })
  assert.equal(parseEventLine(''), null)
  assert.equal(parseEventLine('   '), null)
  assert.equal(parseEventLine('not json'), null)
  assert.equal(parseEventLine('{"no":"type"}'), null)
  assert.equal(parseEventLine('[1,2,3]'), null)
})

test('抽取 sessionId：只认 session 事件', () => {
  const events = [
    { type: 'status', status: 'running' },
    { type: 'session', sessionId: 'session-x' },
  ]
  assert.equal(extractSessionId(events), 'session-x')
  assert.equal(extractSessionId([{ type: 'text', text: 'hi' }]), null)
  assert.equal(extractSessionId([]), null)
})

test('抽取 final 文本：取最后一个 final', () => {
  const events = [
    { type: 'final', text: '第一次' },
    { type: 'text', text: '中间' },
    { type: 'final', text: '最后一次' },
  ]
  assert.equal(extractFinalText(events), '最后一次')
  assert.equal(extractFinalText([]), '')
})

test('统计工具调用与 subagent 调用', () => {
  const events = [
    { type: 'tool_call', name: 'bash' },
    { type: 'tool_call', name: 'tool-subagent' },
    { type: 'tool_call', name: 'subagent-control' },
    { type: 'text', text: 'a' },
    { type: 'final', text: 'b' },
  ]
  assert.deepEqual(countEvents(events), { toolCalls: 3, subagentCalls: 2, textEvents: 1 })
})

/** 写一个假的 dsh 可执行脚本，用来测运行器而不真跑模型。 */
function fakeDsh(dir: string, script: string): string {
  const path = join(dir, 'fake-dsh.mjs')
  writeFileSync(path, script, 'utf8')
  chmodSync(path, 0o755)
  return path
}

test('成功的 run：捕获 sessionId 与 final 文本', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-harness-'))
  try {
    const bin = fakeDsh(dir, `
      const lines = [
        { type: 'session', sessionId: 'session-fake-1' },
        { type: 'status', status: 'running' },
        { type: 'tool_call', name: 'bash' },
        { type: 'tool_call', name: 'tool-subagent' },
        { type: 'text', text: '改好了' },
        { type: 'final', text: '最终结论：已修复' },
      ];
      for (const line of lines) process.stdout.write(JSON.stringify(line) + '\\n');
      process.exit(0);
    `)
    const result = await runHarness({
      dshBin: bin,
      nodePath: process.execPath,
      cwd: dir,
      prompt: '测试',
      timeoutMs: 10_000,
    })

    assert.equal(result.outcome, 'completed')
    assert.equal(result.sessionId, 'session-fake-1')
    assert.equal(result.finalText, '最终结论：已修复')
    assert.equal(result.counts.toolCalls, 2)
    assert.equal(result.counts.subagentCalls, 1)
    assert.equal(result.exitCode, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('prompt 通过 stdin 送入，脚本能读到', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-harness-'))
  try {
    const bin = fakeDsh(dir, `
      let input = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => { input += c; });
      process.stdin.on('end', () => {
        process.stdout.write(JSON.stringify({ type: 'session', sessionId: 's' }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'final', text: 'len=' + input.length + ' has=' + input.includes('采购单') }) + '\\n');
        process.exit(0);
      });
    `)
    const result = await runHarness({
      dshBin: bin,
      nodePath: process.execPath,
      cwd: dir,
      prompt: '采购单列表页要能搜',
      timeoutMs: 10_000,
    })
    assert.equal(result.outcome, 'completed')
    assert.ok(result.finalText.includes('has=true'), `实际: ${result.finalText}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('非零退出码 → failed，错误摘要来自 stderr', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-harness-'))
  try {
    const bin = fakeDsh(dir, `
      process.stdout.write(JSON.stringify({ type: 'session', sessionId: 's' }) + '\\n');
      process.stderr.write('dsh: MISSING_CREDENTIAL: no API key\\n');
      process.exit(1);
    `)
    const result = await runHarness({
      dshBin: bin,
      nodePath: process.execPath,
      cwd: dir,
      prompt: 'x',
      timeoutMs: 10_000,
    })
    assert.equal(result.outcome, 'failed')
    assert.equal(result.exitCode, 1)
    assert.ok(result.error?.includes('MISSING_CREDENTIAL'), `实际: ${result.error}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('超时被强制终止 → timeout，不是 completed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-harness-'))
  try {
    const bin = fakeDsh(dir, `
      process.stdout.write(JSON.stringify({ type: 'session', sessionId: 's-timeout' }) + '\\n');
      // 故意不退出
      setInterval(() => {}, 1000);
    `)
    const result = await runHarness({
      dshBin: bin,
      nodePath: process.execPath,
      cwd: dir,
      prompt: 'x',
      timeoutMs: 1200,
    })
    assert.equal(result.outcome, 'timeout')
    assert.ok(result.error?.includes('1200'), `实际: ${result.error}`)
    assert.equal(result.sessionId, 's-timeout', '超时前已捕获的会话 id 仍应返回')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('解释器不存在 → spawn-error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-harness-'))
  try {
    const result = await runHarness({
      dshBin: join(dir, 'any.mjs'),
      nodePath: join(dir, 'no-such-node'),
      cwd: dir,
      prompt: 'x',
      timeoutMs: 5_000,
    })
    assert.equal(result.outcome, 'spawn-error')
    assert.ok(result.error !== undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DSH 脚本不存在 → failed（解释器在，脚本不在）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-harness-'))
  try {
    const result = await runHarness({
      dshBin: join(dir, 'does-not-exist.mjs'),
      nodePath: process.execPath,
      cwd: dir,
      prompt: 'x',
      timeoutMs: 10_000,
    })
    // node 能启动，但找不到模块，退出码 1。这是 failed 而不是 spawn-error。
    assert.equal(result.outcome, 'failed')
    assert.equal(result.exitCode, 1)
    assert.match(
      result.error ?? '',
      /Cannot find module/,
      `MODULE_NOT_FOUND 应保留主报错行而不只是栈尾，实际: ${result.error}`,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('onEvent 实时回调，且回调抛错不影响 run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-harness-'))
  try {
    const bin = fakeDsh(dir, `
      for (const line of [
        { type: 'session', sessionId: 's' },
        { type: 'text', text: 'a' },
        { type: 'final', text: 'done' },
      ]) process.stdout.write(JSON.stringify(line) + '\\n');
      process.exit(0);
    `)
    const seen: string[] = []
    const result = await runHarness({
      dshBin: bin,
      nodePath: process.execPath,
      cwd: dir,
      prompt: 'x',
      timeoutMs: 10_000,
      onEvent: (event) => {
        seen.push(event.type)
        if (event.type === 'text') throw new Error('回调故意抛错')
      },
    })
    assert.equal(result.outcome, 'completed')
    assert.deepEqual(seen, ['session', 'text', 'final'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('最后一行无换行符也能被解析', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-harness-'))
  try {
    const bin = fakeDsh(dir, `
      process.stdout.write(JSON.stringify({ type: 'session', sessionId: 's' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'final', text: 'no-newline-tail' }));
      process.exit(0);
    `)
    const result = await runHarness({
      dshBin: bin,
      nodePath: process.execPath,
      cwd: dir,
      prompt: 'x',
      timeoutMs: 10_000,
    })
    assert.equal(result.finalText, 'no-newline-tail')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 软截止（2026-11-22）───────────────────────────────────────────────────────
// 用户原话：「tickbot 现在是 45 分钟没收口强制截断」。
// 这两条钉住：到点前先 SIGTERM 收口、并留下「做到哪了」的交接信息。

test('buildTimeoutHandover：有 text 事件时给出「工具调用次数 + 最后进展」', () => {
  const events: HarnessEvent[] = [
    { type: 'session', sessionId: 's1' },
    { type: 'tool_call', name: 'read' },
    { type: 'tool_call', name: 'subagent-worker' },
    { type: 'text', text: '正在改 order-workbench.service.ts' },
    { type: 'text', text: '已改完批量取数，正在跑测试' },
  ]
  const handover = buildTimeoutHandover(events)
  assert.match(handover, /工具 2 次/)
  assert.match(handover, /子 Agent 1 次/)
  assert.match(handover, /正在跑测试/, '应带上最后进展')
})

test('buildTimeoutHandover：没有 text 时至少报告工具调用次数（不能是空串）', () => {
  const events: HarnessEvent[] = [{ type: 'tool_call', name: 'read' }]
  const handover = buildTimeoutHandover(events)
  assert.equal(handover, '已调用工具 1 次（含子 Agent 0 次）')
  assert.ok(handover.length > 0)
})

test('buildTimeoutHandover：超长文本按尾部截断（保留最新的进展）', () => {
  const events: HarnessEvent[] = [{ type: 'text', text: `${'x'.repeat(1000)}关键结尾` }]
  const handover = buildTimeoutHandover(events, 50)
  assert.ok(handover.endsWith('关键结尾'), '应保留尾部而不是开头')
  assert.ok(handover.length < 200)
})

test('软截止：超过 timeoutMs 后结果为 timeout，且 error 里带交接摘要', { timeout: 30_000 }, async () => {
  // 用一个必然挂住的假 CLI：node -e 里 sleep，直到被信号打断
  const dir = mkdtempSync(join(tmpdir(), 'dilee-grace-'))
  const script = join(dir, 'hang.mjs')
  writeFileSync(script, `
    process.stdout.write(JSON.stringify({ type: 'session', sessionId: 's-grace' }) + '\\n')
    process.stdout.write(JSON.stringify({ type: 'text', text: '做到一半' }) + '\\n')
    setInterval(() => {}, 1000)
  `)
  try {
    const result = await runHarness({
      dshBin: script,
      nodePath: process.execPath,
      cwd: dir,
      prompt: 'x',
      timeoutMs: 1500,
      graceMs: 800, // 第 700ms 先 SIGTERM，第 1500ms 再 SIGKILL
    })
    assert.equal(result.outcome, 'timeout')
    assert.match(result.error ?? '', /SIGTERM/, 'error 应说明已先送 SIGTERM 收口')
    assert.match(result.error ?? '', /做到一半/, 'error 应带上截止时的进展（交接信息）')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('graceMs=0 时退回旧行为：不打招呼直接强制终止', { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-grace0-'))
  const script = join(dir, 'hang.mjs')
  writeFileSync(script, `setInterval(() => {}, 1000)`)
  try {
    const result = await runHarness({
      dshBin: script,
      nodePath: process.execPath,
      cwd: dir,
      prompt: 'x',
      timeoutMs: 800,
      graceMs: 0,
    })
    assert.equal(result.outcome, 'timeout')
    assert.match(result.error ?? '', /未设收口时间/, '应明确说明没有收口时间')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('[P1-4] summarizeFailureStderr：正确处理信号强杀、V8 FATAL ERROR OOM、压缩单行 bundle 与嵌套 [cause] 错误', async () => {
  const { summarizeFailureStderr } = await import('../src/harness-runner.ts')

  // 1. 信号强杀（无 stderr、exitCode === null）绝不输出「退出码 null」
  assert.equal(summarizeFailureStderr('', null, 'SIGKILL'), '进程被信号 SIGKILL 终止')
  assert.doesNotMatch(summarizeFailureStderr('', null, null), /null/)

  // 2. V8 OOM 全大写 FATAL ERROR
  const v8Oom = [
    '<--- Last few GCs --->',
    'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
    ' 1: 0xb7a940 node::Abort() [node]',
    ' 2: 0xef81d0 v8::Utils::ReportOOMFailure() [node]',
    ' 3: 0x7f9a10234 __libc_start_main [libc.so.6]',
    ' 4: 0xad231e _start [node]',
  ].join('\n')
  assert.match(summarizeFailureStderr(v8Oom, null, 'SIGABRT'), /JavaScript heap out of memory/)

  // 3. 打包单行超长源码含 "Error:" 字面量时，不得吞掉真正的 TypeError 且总长受控
  const minifiedLine = `(function(){const msg="Error: fake";${'x=1;'.repeat(900)}})()`
  const minifiedCrash = [
    '/opt/dilee/agent/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js:1',
    minifiedLine,
    '                                    ^',
    "TypeError: Cannot read properties of undefined (reading 'apiKey')",
    '    at Object.<anonymous> (/opt/dilee/agent/dsh/lib/bin.js:1:3200)',
    'Node.js v24.22.3',
  ].join('\n')
  const minifiedSummary = summarizeFailureStderr(minifiedCrash, 1)
  assert.match(minifiedSummary, /TypeError: Cannot read properties of undefined/)
  assert.ok(minifiedSummary.length <= 500, `摘要长度应受控 <= 500，实际 ${minifiedSummary.length}`)

  // 4. Node 24 fetch failed 嵌套 [cause] 根因保留
  const nestedFetch = [
    'TypeError: fetch failed',
    '    at node:internal/deps/undici/undici:13502:13',
    '    [cause]: Error: connect ECONNREFUSED 127.0.0.1:15432',
    '        at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1634:16) {',
    '      errno: -111,',
    "      code: 'ECONNREFUSED'",
    '    }',
    '}',
    'Node.js v24.24.0',
  ].join('\n')
  const nestedSummary = summarizeFailureStderr(nestedFetch, 1)
  assert.match(nestedSummary, /TypeError: fetch failed/)
  assert.match(nestedSummary, /ECONNREFUSED 127\.0\.0\.1:15432/)
})

test('工单子进程资源围栏：默认降权 nice >= 10 且默认注入 VITEST_MAX_WORKERS=1（支持显式覆盖），run-bot.sh 具备 ionice 降权与 LF 行尾', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-harness-prio-'))
  try {
    const bin = fakeDsh(dir, `
      import * as os from 'node:os';
      await new Promise((r) => setTimeout(r, 15));
      const prio = os.getPriority(process.pid);
      const workers = process.env.VITEST_MAX_WORKERS;
      process.stdout.write(JSON.stringify({ type: 'session', sessionId: 's-prio' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'final', text: JSON.stringify({ prio, workers }) }) + '\\n');
      process.exit(0);
    `)
    const prevWorkersEnv = process.env.VITEST_MAX_WORKERS
    delete process.env.VITEST_MAX_WORKERS
    let defaultRun
    try {
      defaultRun = await runHarness({
        dshBin: bin,
        nodePath: process.execPath,
        cwd: dir,
        prompt: 'check priority',
        timeoutMs: 10_000,
      })
    } finally {
      if (prevWorkersEnv !== undefined) process.env.VITEST_MAX_WORKERS = prevWorkersEnv
    }
    assert.equal(defaultRun.outcome, 'completed')
    const parsed = JSON.parse(defaultRun.finalText) as { prio: number; workers: string }
    if (process.platform === 'linux') {
      assert.ok(parsed.prio >= 10, `Linux 下 DSH 子进程应降权至 nice >= 10，实际 ${parsed.prio}`)
    }
    assert.equal(parsed.workers, '1', '默认应限制 VITEST_MAX_WORKERS=1 防止撑爆小内存宿主机')

    const overrideRun = await runHarness({
      dshBin: bin,
      nodePath: process.execPath,
      cwd: dir,
      prompt: 'check override',
      timeoutMs: 10_000,
      env: { VITEST_MAX_WORKERS: '2' },
    })
    assert.equal(overrideRun.outcome, 'completed')
    const overrideParsed = JSON.parse(overrideRun.finalText) as { prio: number; workers: string }
    assert.equal(overrideParsed.workers, '2', '显式传入的 env 应可覆盖默认值')

    const runBotPath = join(import.meta.dirname, '../scripts/run-bot.sh')
    const runBotText = readFileSync(runBotPath, 'utf8')
    assert.equal(runBotText.includes('\r'), false, 'run-bot.sh 必须为纯 LF 行尾')
    assert.match(runBotText, /ionice -c 3/, 'run-bot.sh 应在支持 ionice 时以空闲 I/O 调度级运行')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('用例 1：子进程不包含敏感父环境变量', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-env-deny-'))
  const outFile = join(dir, 'env-keys.json')
  const saved = {
    FEISHU_APP_SECRET: process.env.FEISHU_APP_SECRET,
    DATABASE_URL: process.env.DATABASE_URL,
    TICKET_WORKER_KEY: process.env.TICKET_WORKER_KEY,
  }
  process.env.FEISHU_APP_SECRET = 'fake-secret'
  process.env.DATABASE_URL = 'postgres://fake'
  process.env.TICKET_WORKER_KEY = 'fake-worker-key'
  try {
    const bin = fakeDsh(dir, `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(Object.keys(process.env)), 'utf8');
      process.stdout.write(JSON.stringify({ type: 'session', sessionId: 's-env-1' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'final', text: 'ok' }) + '\\n');
      process.exit(0);
    `)
    const result = await runHarness({
      dshBin: bin,
      nodePath: process.execPath,
      cwd: dir,
      prompt: 'check env deny',
      timeoutMs: 10_000,
    })
    assert.equal(result.outcome, 'completed')
    const keys = JSON.parse(readFileSync(outFile, 'utf8')) as string[]
    assert.equal(keys.includes('FEISHU_APP_SECRET'), false)
    assert.equal(keys.includes('DATABASE_URL'), false)
    assert.equal(keys.includes('TICKET_WORKER_KEY'), false)
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('用例 2：允许名单中的父环境变量原值传入子进程', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-env-allow-'))
  const outFile = join(dir, 'env-vals.json')
  const savedProxy = process.env.HTTPS_PROXY
  process.env.HTTPS_PROXY = 'http://127.0.0.1:7890'
  try {
    const bin = fakeDsh(dir, `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        HTTPS_PROXY: process.env.HTTPS_PROXY,
      }), 'utf8');
      process.stdout.write(JSON.stringify({ type: 'session', sessionId: 's-env-2' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'final', text: 'ok' }) + '\\n');
      process.exit(0);
    `)
    const result = await runHarness({
      dshBin: bin,
      nodePath: process.execPath,
      cwd: dir,
      prompt: 'check env allow',
      timeoutMs: 10_000,
    })
    assert.equal(result.outcome, 'completed')
    const vals = JSON.parse(readFileSync(outFile, 'utf8')) as Record<string, string | undefined>
    assert.equal(vals.PATH, process.env.PATH)
    assert.equal(vals.HOME, process.env.HOME)
    assert.equal(vals.HTTPS_PROXY, 'http://127.0.0.1:7890')
  } finally {
    if (savedProxy === undefined) delete process.env.HTTPS_PROXY
    else process.env.HTTPS_PROXY = savedProxy
    rmSync(dir, { recursive: true, force: true })
  }
})

test('用例 3：options.env 显式传入的值不过滤并传给子进程', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-env-extra-'))
  const outFile = join(dir, 'env-extra.json')
  try {
    const bin = fakeDsh(dir, `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
        DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
      }), 'utf8');
      process.stdout.write(JSON.stringify({ type: 'session', sessionId: 's-env-3' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'final', text: 'ok' }) + '\\n');
      process.exit(0);
    `)
    const result = await runHarness({
      dshBin: bin,
      nodePath: process.execPath,
      cwd: dir,
      prompt: 'check env extra',
      timeoutMs: 10_000,
      env: { DEEPSEEK_API_KEY: 'k' },
    })
    assert.equal(result.outcome, 'completed')
    const vals = JSON.parse(readFileSync(outFile, 'utf8')) as Record<string, string | undefined>
    assert.equal(vals.DEEPSEEK_API_KEY, 'k')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})