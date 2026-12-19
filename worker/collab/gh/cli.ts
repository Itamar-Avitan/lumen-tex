// GitHub CLI (`gh`) invocation contract, endpoint allowlist, runner resolution, and rate-limit tracker (S2, S3, S7).
import { spawn } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { CollabBackend } from '../backend'
import { redact } from '../redact'

const SAFE_HOSTNAME_RE = /^[A-Za-z0-9.-]{1,253}$/
const SAFE_FIELD_KEY_RE = /^[A-Za-z0-9_.-]+$/

const GH_OWNER = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?'
const GH_REPO = '[A-Za-z0-9._][A-Za-z0-9._-]{0,99}'

const GH_ENDPOINT_RES: RegExp[] = [
  /^graphql$/,
  /^user$/,
  new RegExp(`^repos/${GH_OWNER}/${GH_REPO}$`),
  new RegExp(`^repos/${GH_OWNER}/${GH_REPO}/pulls(?:\\?.*)?$`),
  new RegExp(`^repos/${GH_OWNER}/${GH_REPO}/pulls/\\d+$`),
  new RegExp(`^repos/${GH_OWNER}/${GH_REPO}/pulls/\\d+/(?:comments|reviews|files)(?:\\?.*)?$`),
  new RegExp(`^repos/${GH_OWNER}/${GH_REPO}/pulls/\\d+/comments/\\d+/replies$`),
  new RegExp(`^repos/${GH_OWNER}/${GH_REPO}/issues/\\d+/comments(?:\\?.*)?$`),
  new RegExp(`^repos/${GH_OWNER}/${GH_REPO}/contents/[A-Za-z0-9._/%~()'!*\\-]+\\?ref=[0-9a-f]{40}$`)
]

export function validateGhHostname(host: unknown): string {
  if (typeof host !== 'string' || !SAFE_HOSTNAME_RE.test(host) || host.startsWith('-')) {
    throw Object.assign(new Error('invalid_params: invalid GitHub hostname'), { code: 'invalid_params' })
  }
  return host
}

export function validateGhEndpoint(endpoint: unknown): string {
  if (
    typeof endpoint !== 'string' ||
    !endpoint ||
    endpoint.startsWith('-') ||
    endpoint.includes('\0') ||
    endpoint.includes('\r') ||
    endpoint.includes('\n') ||
    endpoint.includes('..')
  ) {
    throw Object.assign(new Error('invalid_params: invalid GitHub API endpoint'), { code: 'invalid_params' })
  }
  if (!GH_ENDPOINT_RES.some((re) => re.test(endpoint))) {
    throw Object.assign(new Error(`not_permitted: GitHub endpoint not allowlisted: ${endpoint}`), {
      code: 'not_permitted'
    })
  }
  return endpoint
}

async function isExecutable(file: string): Promise<boolean> {
  try {
    await access(file, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

export async function findLocalGhBin(ghPathSetting = ''): Promise<string | null> {
  const custom = ghPathSetting.trim()
  if (custom) {
    return (await isExecutable(custom)) ? custom : null
  }
  const home = os.homedir()
  const dirs = [
    ...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    '/usr/bin'
  ]
  const suffix = process.platform === 'win32' ? '.exe' : ''
  for (const d of dirs) {
    const cand = path.join(d, `gh${suffix}`)
    if (await isExecutable(cand)) return cand
  }
  return null
}

function ghEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
    GH_PAGER: 'cat',
    PAGER: 'cat',
    NO_COLOR: '1',
    CLICOLOR: '0',
    GIT_TERMINAL_PROMPT: '0',
    GH_SPINNER_DISABLED: '1'
  }
}

function spawnGhProcess(
  ghBin: string,
  args: string[],
  { stdinText, timeoutMs = 25_000, maxOutputBytes = 8 * 1024 * 1024 }: { stdinText?: string; timeoutMs?: number; maxOutputBytes?: number }
): Promise<{ code: number; stdout: Buffer; stderr: string; timedOut: boolean; spawnError?: string }> {
  return new Promise((resolve) => {
    const child = spawn(ghBin, args, {
      shell: false,
      windowsHide: true,
      env: ghEnv(),
      stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe']
    })
    if (stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(stdinText)
    }
    const chunks: Buffer[] = []
    let len = 0
    let stderr = ''
    let timedOut = false
    child.stdout?.on('data', (c: Buffer) => {
      if (len + c.length <= maxOutputBytes) {
        chunks.push(c)
        len += c.length
      }
    })
    child.stderr?.on('data', (c: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += c.toString('utf8')
    })
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
    }, timeoutMs)
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: err.message, timedOut, spawnError: err.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, stdout: Buffer.concat(chunks, len), stderr, timedOut })
    })
  })
}

export interface GhRateLimitInfo {
  remaining: number
  resetAt: number
  retryUntil?: number
}

const MAX_GH_CACHE_ENTRIES = 256
const rateLimits = new Map<string, GhRateLimitInfo>()
const authCache = new Map<string, { at: number; authed: boolean; login: string | null }>()
const AUTH_TTL_MS = 10 * 60 * 1000

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const val = map.get(key)
  if (val !== undefined) {
    map.delete(key)
    map.set(key, val)
  }
  return val
}

function lruSet<K, V>(map: Map<K, V>, key: K, val: V, max = MAX_GH_CACHE_ENTRIES): void {
  if (map.has(key)) map.delete(key)
  map.set(key, val)
  while (map.size > max) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export function getGhRateLimit(runner: 'local' | 'remote', host: string): GhRateLimitInfo | null {
  return lruGet(rateLimits, `${runner}:${host}`) ?? null
}

export function invalidateGhAuthCache(host?: string): void {
  if (!host) {
    authCache.clear()
    return
  }
  authCache.delete(`local:${host}`)
  authCache.delete(`remote:${host}`)
}

export interface ResolvedGhRunner {
  runner: 'local' | 'remote' | null
  ghFound: boolean
  authed: boolean
  login: string | null
  ghPath: string | null
}

export async function resolveGhRunner({
  host,
  ghPathSetting = '',
  backend,
  probeGhPath = null,
  forceRefresh = false
}: {
  host: string
  ghPathSetting?: string
  backend?: CollabBackend | null
  probeGhPath?: string | null
  forceRefresh?: boolean
}): Promise<ResolvedGhRunner> {
  const safeHost = validateGhHostname(host)
  const localGh = await findLocalGhBin(ghPathSetting)

  if (localGh) {
    const cacheKey = `local:${safeHost}:${localGh}`
    const cached = !forceRefresh ? lruGet(authCache, cacheKey) : undefined
    if (cached && Date.now() - cached.at < AUTH_TTL_MS) {
      return { runner: 'local', ghFound: true, authed: cached.authed, login: cached.login, ghPath: localGh }
    }
    const authRes = await spawnGhProcess(localGh, ['auth', 'status', '--hostname', safeHost], { timeoutMs: 10_000 })
    if (authRes.code === 0) {
      const userRes = await spawnGhProcess(localGh, ['api', '--hostname', safeHost, '--include', 'user'], {
        timeoutMs: 10_000
      })
      let login: string | null = null
      if (userRes.code === 0) {
        try {
          const parsed = parseHttpWithHeaders(userRes.stdout.toString('utf8'))
          const u = JSON.parse(parsed.body) as { login?: string }
          if (typeof u.login === 'string') login = u.login
        } catch {
          // ignore
        }
      }
      lruSet(authCache, cacheKey, { at: Date.now(), authed: true, login })
      return { runner: 'local', ghFound: true, authed: true, login, ghPath: localGh }
    }
    lruSet(authCache, cacheKey, { at: Date.now(), authed: false, login: null })
    // If local gh exists but is not authed, check remote fallback if SSH workspace has gh
    if (!(backend?.kind === 'ssh' && probeGhPath && backend.ghExec)) {
      return { runner: 'local', ghFound: true, authed: false, login: null, ghPath: localGh }
    }
  }

  if (backend?.kind === 'ssh' && probeGhPath && backend.ghExec) {
    const cacheKey = `remote:${safeHost}`
    const cached = !forceRefresh ? lruGet(authCache, cacheKey) : undefined
    if (cached && Date.now() - cached.at < AUTH_TTL_MS) {
      return { runner: 'remote', ghFound: true, authed: cached.authed, login: cached.login, ghPath: probeGhPath }
    }
    const statusRes = await backend.ghExec({ action: 'auth_status', hostname: safeHost }).catch(() => null)
    if (statusRes?.ok) {
      const userRes = await backend
        .ghExec({ action: 'api', hostname: safeHost, method: 'GET', endpoint: 'user' })
        .catch(() => null)
      let login: string | null = null
      if (userRes?.ok && userRes.body) {
        try {
          const u = JSON.parse(userRes.body) as { login?: string }
          if (typeof u.login === 'string') login = u.login
        } catch {
          // ignore
        }
      }
      lruSet(authCache, cacheKey, { at: Date.now(), authed: true, login })
      return { runner: 'remote', ghFound: true, authed: true, login, ghPath: probeGhPath }
    }
    lruSet(authCache, cacheKey, { at: Date.now(), authed: false, login: null })
    return { runner: 'remote', ghFound: true, authed: false, login: null, ghPath: probeGhPath }
  }

  return {
    runner: localGh ? 'local' : null,
    ghFound: Boolean(localGh),
    authed: false,
    login: null,
    ghPath: localGh
  }
}

export function parseHttpWithHeaders(rawText: string): {
  status: number
  headers: Record<string, string>
  body: string
} {
  const sep = rawText.includes('\r\n\r\n') ? '\r\n\r\n' : '\n\n'
  const idx = rawText.indexOf(sep)
  if (idx === -1) {
    return { status: 200, headers: {}, body: rawText }
  }
  const head = rawText.slice(0, idx)
  const body = rawText.slice(idx + sep.length)
  const lines = head.split(/\r?\n/)
  let status = 200
  if (lines[0]) {
    const sm = /^HTTP\/\S+\s+(\d{3})/.exec(lines[0])
    if (sm) status = Number.parseInt(sm[1], 10)
  }
  const headers: Record<string, string> = {}
  for (const ln of lines.slice(1)) {
    const colon = ln.indexOf(':')
    if (colon > 0) {
      headers[ln.slice(0, colon).trim().toLowerCase()] = ln.slice(colon + 1).trim()
    }
  }
  return { status, headers, body }
}

export interface RunGhOptions {
  host: string
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  fields?: Record<string, string>
  intFields?: Record<string, number>
  stdinJson?: unknown
  headers?: Record<string, string>
  runner: 'local' | 'remote'
  ghPath?: string | null
  backend?: CollabBackend | null
  timeoutMs?: number
  includeHeaders?: boolean
}

export interface RunGhResult<T = unknown> {
  ok: boolean
  status: number
  headers: Record<string, string>
  body: string
  data?: T
  rateLimit?: GhRateLimitInfo
  retryAfterSec?: number
  error?: string
  networkError?: boolean
}

function updateRateLimitFromHeaders(
  runner: 'local' | 'remote',
  host: string,
  status: number,
  headers: Record<string, string>
): { rateLimit?: GhRateLimitInfo; retryAfterSec?: number } {
  const remRaw = headers['x-ratelimit-remaining']
  const resetRaw = headers['x-ratelimit-reset']
  const retryRaw = headers['retry-after']
  const prev = rateLimits.get(`${runner}:${host}`)

  const remaining = remRaw !== undefined ? Number.parseInt(remRaw, 10) : prev?.remaining
  const resetAt = resetRaw !== undefined ? Number.parseInt(resetRaw, 10) * 1000 : prev?.resetAt
  let retryAfterSec: number | undefined
  if (retryRaw !== undefined) {
    const n = Number.parseInt(retryRaw, 10)
    if (Number.isFinite(n) && n > 0) retryAfterSec = Math.max(60, n)
  } else if (status === 429 || (status === 403 && headers['x-ratelimit-remaining'] === '0')) {
    retryAfterSec = 60
  }

  let rateLimit: GhRateLimitInfo | undefined
  if (typeof remaining === 'number' && Number.isFinite(remaining)) {
    rateLimit = {
      remaining,
      resetAt: typeof resetAt === 'number' && Number.isFinite(resetAt) ? resetAt : Date.now() + 60_000,
      ...(retryAfterSec ? { retryUntil: Date.now() + retryAfterSec * 1000 } : {})
    }
    lruSet(rateLimits, `${runner}:${host}`, rateLimit)
  }
  return { rateLimit, retryAfterSec }
}

export async function runGh<T = unknown>(endpoint: string, opts: RunGhOptions): Promise<RunGhResult<T>> {
  const safeHost = validateGhHostname(opts.host)
  const safeEndpoint = validateGhEndpoint(endpoint)
  const method = opts.method ?? 'GET'
  const includeHeaders = opts.includeHeaders !== false

  if (opts.fields) {
    for (const [k, v] of Object.entries(opts.fields)) {
      if (!SAFE_FIELD_KEY_RE.test(k) || typeof v !== 'string') {
        throw Object.assign(new Error(`invalid_params: invalid gh string field ${k}`), { code: 'invalid_params' })
      }
    }
  }
  if (opts.intFields) {
    for (const [k, v] of Object.entries(opts.intFields)) {
      if (!SAFE_FIELD_KEY_RE.test(k) || !Number.isSafeInteger(v)) {
        throw Object.assign(new Error(`invalid_params: invalid gh int field ${k}`), { code: 'invalid_params' })
      }
    }
  }

  const bodyJson = opts.stdinJson !== undefined ? JSON.stringify(opts.stdinJson) : undefined

  if (opts.runner === 'remote') {
    if (!opts.backend?.ghExec) {
      return { ok: false, status: 0, headers: {}, body: '', error: 'Remote gh runner unavailable', networkError: true }
    }
    const res = await opts.backend.ghExec({
      action: 'api',
      hostname: safeHost,
      method,
      endpoint: safeEndpoint,
      ...(opts.headers ? { headers: opts.headers } : {}),
      ...(opts.fields ? { fields: opts.fields } : {}),
      ...(opts.intFields ? { intFields: opts.intFields } : {}),
      ...(bodyJson !== undefined ? { bodyJson } : {})
    })
    if (res.status === 401) invalidateGhAuthCache(safeHost)
    const { rateLimit, retryAfterSec } = updateRateLimitFromHeaders('remote', safeHost, res.status, res.headers ?? {})
    let data: T | undefined
    if (res.body && res.status !== 304) {
      try {
        data = JSON.parse(res.body) as T
      } catch {
        // non-JSON body
      }
    }
    return {
      ok: res.ok,
      status: res.status,
      headers: res.headers ?? {},
      body: res.body ?? '',
      data,
      rateLimit,
      retryAfterSec,
      ...(res.ok ? {} : { error: redact(res.stderr || res.body || `gh HTTP ${res.status}`) })
    }
  }

  const ghBin = opts.ghPath || (await findLocalGhBin())
  if (!ghBin) {
    return { ok: false, status: 0, headers: {}, body: '', error: 'gh binary not found', networkError: true }
  }

  const args: string[] = ['api', '--hostname', safeHost]
  if (includeHeaders) args.push('--include')
  args.push('-X', method)

  if (opts.headers) {
    for (const [hk, hv] of Object.entries(opts.headers)) {
      if ((hk === 'If-None-Match' || hk === 'Accept') && !/[\r\n\0]/.test(hv)) {
        args.push('-H', `${hk}: ${hv}`)
      }
    }
  }
  if (opts.fields) {
    for (const [k, v] of Object.entries(opts.fields)) {
      args.push('-f', `${k}=${v}`)
    }
  }
  if (opts.intFields) {
    for (const [k, v] of Object.entries(opts.intFields)) {
      args.push('-F', `${k}=${v}`)
    }
  }
  if (bodyJson !== undefined) {
    args.push('--input', '-')
  }
  args.push(safeEndpoint)

  const proc = await spawnGhProcess(ghBin, args, {
    stdinText: bodyJson,
    timeoutMs: opts.timeoutMs ?? 25_000
  })

  if (proc.spawnError || proc.timedOut) {
    return {
      ok: false,
      status: 0,
      headers: {},
      body: '',
      error: redact(proc.spawnError || 'gh timed out'),
      networkError: true
    }
  }

  const rawText = proc.stdout.toString('utf8')
  const parsed = includeHeaders ? parseHttpWithHeaders(rawText) : { status: proc.code === 0 ? 200 : 500, headers: {}, body: rawText }
  if (proc.code !== 0 && parsed.status === 200) {
    parsed.status = /401|bad credentials|not logged/i.test(proc.stderr) ? 401 : 500
  }
  if (parsed.status === 401) invalidateGhAuthCache(safeHost)

  const { rateLimit, retryAfterSec } = updateRateLimitFromHeaders('local', safeHost, parsed.status, parsed.headers)
  const networkError =
    proc.code !== 0 &&
    parsed.status >= 500 &&
    /timeout|could not resolve|network|connect|econn|enotfound/i.test(proc.stderr + parsed.body)

  let data: T | undefined
  if (parsed.body && parsed.status !== 304) {
    try {
      data = JSON.parse(parsed.body) as T
    } catch {
      // non-JSON body (e.g. raw file contents)
    }
  }

  const ok = (proc.code === 0 && parsed.status < 400) || parsed.status === 304
  return {
    ok,
    status: parsed.status,
    headers: parsed.headers,
    body: parsed.body,
    data,
    rateLimit,
    retryAfterSec,
    ...(networkError ? { networkError: true } : {}),
    ...(!ok ? { error: redact(proc.stderr || parsed.body || `gh HTTP ${parsed.status}`) } : {})
  }
}
