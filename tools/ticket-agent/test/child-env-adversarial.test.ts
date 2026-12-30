import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { buildChildEnv } from '../src/child-env.ts'
import { runHarness } from '../src/harness-runner.ts'
import { RUN_TAG_ENV } from '../src/run-janitor.ts'

test('允许名单阻止未列入名单的普通敏感环境变量', () => {
  const env = buildChildEnv({
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    JWT_SECRET: 'jwt-secret',
    REDIS_URL: 'redis://localhost',
    GITHUB_TOKEN: 'ghp_token',
    SMTP_PASS: 'smtp-pass',
    DEEPSEEK_API_KEY: 'parent-key',
    PATH: '/usr/bin',
  })
  for (const key of [
    'AWS_SECRET_ACCESS_KEY',
    'JWT_SECRET',
    'REDIS_URL',
    'GITHUB_TOKEN',
    'SMTP_PASS',
    'DEEPSEEK_API_KEY',
  ]) {
    assert.equal(key in env, false)
  }
  assert.equal(env.PATH, '/usr/bin')
})

test('前缀命中但属于拒绝规则的变量仍被拦截，且 DSH_ENV_ALLOW 去除空白', () => {
  const env = buildChildEnv({
    DSH_ENV_ALLOW: '  FOO , , FEISHU_APP_ID , TICKET_WORKER_KEY , MY_DATABASE_URL , ',
    FOO: 'ok',
    FEISHU_APP_ID: 'blocked',
    TICKET_WORKER_KEY: 'blocked',
    MY_DATABASE_URL: 'blocked',
    DSH_DATABASE_URL: 'blocked',
    npm_config_DATABASE_URL: 'blocked',
    LC_DATABASE_URL: 'blocked',
    DSH_NORMAL: 'yes',
    npm_config_registry: 'https://registry.npmjs.org',
    LC_ALL: 'C.UTF-8',
  })
  assert.equal(env.FOO, 'ok')
  assert.equal(env.DSH_NORMAL, 'yes')
  assert.equal(env.npm_config_registry, 'https://registry.npmjs.org')
  assert.equal(env.LC_ALL, 'C.UTF-8')
  for (const key of [
    'FEISHU_APP_ID',
    'TICKET_WORKER_KEY',
    'MY_DATABASE_URL',
    'DSH_DATABASE_URL',
    'npm_config_DATABASE_URL',
    'LC_DATABASE_URL',
  ]) {
    assert.equal(key in env, false)
  }
})

test('优先级链：默认 < 允许的父环境 < options.env < 运行标记', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dilee-env-priority-'))
  const outFile = join(dir, 'env.json')
  const saved = {
    VITEST_MAX_WORKERS: process.env.VITEST_MAX_WORKERS,
    DEEPSEEK_MODEL: process.env.DEEPSEEK_MODEL,
    [RUN_TAG_ENV]: process.env[RUN_TAG_ENV],
  }
  process.env.VITEST_MAX_WORKERS = '2'
  process.env.DEEPSEEK_MODEL = 'parent-model'
  process.env[RUN_TAG_ENV] = 'stale-run-id'
  try {
    const bin = join(dir, 'fake-dsh.mjs')
    writeFileSync(
      bin,
      `
        import { writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.env), 'utf8');
        process.stdout.write(JSON.stringify({ type: 'session', sessionId: 's-env-prio' }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'final', text: 'ok' }) + '\\n');
        process.exit(0);
      `,
      'utf8',
    )
    const result = await runHarness({
      dshBin: bin,
      nodePath: process.execPath,
      cwd: dir,
      prompt: 'check priority',
      timeoutMs: 10_000,
      env: {
        VITEST_MAX_WORKERS: '4',
        DEEPSEEK_MODEL: 'extra-model',
        [RUN_TAG_ENV]: 'spoofed-run-id',
        FOO_EXTRA: 'from-extra',
      },
    })
    assert.equal(result.outcome, 'completed')
    const childEnv = JSON.parse(readFileSync(outFile, 'utf8')) as Record<string, string | undefined>
    assert.equal(childEnv.VITEST_MAX_WORKERS, '4')
    assert.equal(childEnv.DEEPSEEK_MODEL, 'extra-model')
    assert.equal(childEnv.FOO_EXTRA, 'from-extra')
    assert.ok(childEnv[RUN_TAG_ENV])
    assert.notEqual(childEnv[RUN_TAG_ENV], 'stale-run-id')
    assert.notEqual(childEnv[RUN_TAG_ENV], 'spoofed-run-id')
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('全部 28 个允许名称放行，近似名与大小写变体不放行', () => {
  const allowed = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'LANG',
    'LANGUAGE',
    'TZ',
    'TERM',
    'TMPDIR',
    'XDG_CACHE_HOME',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'NODE_EXTRA_CA_CERTS',
    'NODE_OPTIONS',
    'VITEST_MAX_WORKERS',
    'DEEPSEEK_BASE_URL',
    'DEEPSEEK_MODEL',
  ]
  const parent: NodeJS.ProcessEnv = Object.fromEntries(allowed.map((k, i) => [k, `v${i}`]))
  Object.assign(parent, {
    lc_all: 'no',
    NPM_CONFIG_REGISTRY: 'no',
    dsh_bin: 'no',
    MY_LC_ALL: 'no',
    DATABASE_URL_EXTRA: 'no',
  })
  const env = buildChildEnv(parent)
  for (const key of allowed) {
    assert.equal(env[key], parent[key])
  }
  for (const key of ['lc_all', 'NPM_CONFIG_REGISTRY', 'dsh_bin', 'MY_LC_ALL', 'DATABASE_URL_EXTRA']) {
    assert.equal(key in env, false)
  }
})

test('异常 DSH_ENV_ALLOW、原型键、undefined 覆盖与空字符串值处理', () => {
  const env = buildChildEnv(
    {
      DSH_ENV_ALLOW: 'FOO;BAR,__proto__,constructor',
      FOO: 'no',
      BAR: 'no',
      VITEST_MAX_WORKERS: '3',
      __proto__: 'pollute',
      constructor: 'ctor',
    },
    {
      VITEST_MAX_WORKERS: undefined,
      EMPTY_VAL: '',
    },
  )
  assert.equal(Object.getPrototypeOf(env), Object.prototype)
  assert.equal(env.VITEST_MAX_WORKERS, '3')
  assert.equal(env.EMPTY_VAL, '')
  assert.equal('FOO' in env, false)
  assert.equal('BAR' in env, false)
})

test('buildChildEnv 不修改传入的 parent 和 extra 对象', () => {
  const parent: NodeJS.ProcessEnv = { PATH: '/bin', FEISHU_APP_SECRET: 's' }
  const extra: NodeJS.ProcessEnv = { DEEPSEEK_API_KEY: 'k' }
  const parentBefore = JSON.stringify(parent)
  const extraBefore = JSON.stringify(extra)
  buildChildEnv(parent, extra)
  assert.equal(JSON.stringify(parent), parentBefore)
  assert.equal(JSON.stringify(extra), extraBefore)
})
