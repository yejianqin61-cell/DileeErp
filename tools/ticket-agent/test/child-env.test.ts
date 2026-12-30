import assert from 'node:assert/strict'
import test from 'node:test'

import { buildChildEnv } from '../src/child-env.ts'

test('用例 4：DSH_ENV_ALLOW 可放行普通变量，但拒绝敏感变量', () => {
  const env = buildChildEnv({
    DSH_ENV_ALLOW: 'FOO,FEISHU_APP_ID,AGENT_READ_DATABASE_URL',
    FOO: 'ok',
    FEISHU_APP_ID: 'blocked-feishu',
    AGENT_READ_DATABASE_URL: 'postgres://blocked',
    TICKET_WORKER_KEY: 'blocked-worker',
  })
  assert.equal(env.FOO, 'ok')
  assert.equal('FEISHU_APP_ID' in env, false)
  assert.equal('AGENT_READ_DATABASE_URL' in env, false)
  assert.equal('TICKET_WORKER_KEY' in env, false)
})

test('用例 5：VITEST_MAX_WORKERS 默认为 1，父环境有值时保留父环境值', () => {
  const defaulted = buildChildEnv({})
  assert.equal(defaulted.VITEST_MAX_WORKERS, '1')

  const overridden = buildChildEnv({ VITEST_MAX_WORKERS: '2' })
  assert.equal(overridden.VITEST_MAX_WORKERS, '2')
})
