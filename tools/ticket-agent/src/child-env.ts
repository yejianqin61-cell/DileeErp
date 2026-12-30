const ALLOWED_NAMES = new Set([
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
])

const ALLOWED_PREFIXES = ['LC_', 'npm_config_', 'DSH_']

function isDeniedKey(key: string): boolean {
  return key.startsWith('FEISHU_') || key === 'TICKET_WORKER_KEY' || key.endsWith('DATABASE_URL')
}

function parseExtraAllowed(raw: string | undefined): Set<string> {
  const result = new Set<string>()
  if (!raw) return result
  for (const part of raw.split(',')) {
    const name = part.trim()
    if (name && !isDeniedKey(name)) {
      result.add(name)
    }
  }
  return result
}

function isAllowedParentKey(key: string, extraAllowed: Set<string>): boolean {
  if (isDeniedKey(key)) return false
  if (ALLOWED_NAMES.has(key)) return true
  if (ALLOWED_PREFIXES.some((prefix) => key.startsWith(prefix))) return true
  return extraAllowed.has(key)
}

export function buildChildEnv(parent: NodeJS.ProcessEnv, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    VITEST_MAX_WORKERS: '1',
  }
  const extraAllowed = parseExtraAllowed(parent.DSH_ENV_ALLOW)

  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined) continue
    if (isAllowedParentKey(key, extraAllowed)) {
      env[key] = value
    }
  }

  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) continue
      env[key] = value
    }
  }

  return env
}
