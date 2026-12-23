// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
// Argv-only OpenSSH process runner with persistent ControlMaster multiplexing,
// stale socket recovery, SSH agent socket discovery, cached remote helper, and 96 MiB binary-safe stdout buffering.
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, readdir, unlink } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { redact } from '../collab/redact'

export const DEFAULT_MAX_STDOUT_BYTES = 96 * 1024 * 1024
export const DEFAULT_TIMEOUT_MS = 180_000
export const HELPER_CACHE_MISS_CODE = 42

export const STATIC_REMOTE_CMD =
  'python3 -c \'import sys,base64,json;d=sys.stdin.read().split("\\n",1);req=json.loads(base64.b64decode(d[0]));exec(compile(base64.b64decode(d[1]),"remote-helper.py","exec"),{"__name__":"__main__","REQ":req})\''

export function buildCachedRemoteCmd(helperSha: string, stdinWatch = false): string {
  if (!/^[0-9a-f]{16}$/.test(helperSha)) {
    throw new Error(`Invalid helper SHA-256 prefix: ${helperSha}`)
  }
  const watchFlag = stdinWatch ? 'True' : 'False'
  return `python3 -c 'import sys,os,base64,json,hashlib;p=os.path.expanduser("~/.cache/lumen-tex/helper-${helperSha}.py");src=open(p,"rb").read() if os.path.isfile(p) else b"";(sys.exit(${HELPER_CACHE_MISS_CODE}) if not src or hashlib.sha256(src).hexdigest()[:16]!="${helperSha}" else None);req=json.loads(base64.b64decode(sys.stdin.readline().strip()));exec(compile(src,p,"exec"),{"__name__":"__main__","REQ":req,"STDIN_WATCH":${watchFlag}})'`
}

export function buildUploadRemoteCmd(helperSha: string, stdinWatch = false): string {
  if (!/^[0-9a-f]{16}$/.test(helperSha)) {
    throw new Error(`Invalid helper SHA-256 prefix: ${helperSha}`)
  }
  const watchFlag = stdinWatch ? 'True' : 'False'
  return `python3 -c 'import sys,os,base64,json;req=json.loads(base64.b64decode(sys.stdin.readline().strip()));src=base64.b64decode(sys.stdin.readline().strip());c=os.path.expanduser("~/.cache/lumen-tex");p=os.path.join(c,"helper-${helperSha}.py");h=os.path.expanduser("~");d=os.path.dirname(c);w=os.access(c,os.W_OK) if os.path.isdir(c) else os.access(d,os.W_OK) if os.path.isdir(d) else os.access(h,os.W_OK);(os.makedirs(c,exist_ok=True) if w else None);t=f"{p}.tmp.{os.getpid()}";(lambda:(f:=open(t,"wb"),f.write(src),f.close(),os.replace(t,p)))() if w else None;exec(compile(src,p if w else "remote-helper.py","exec"),{"__name__":"__main__","REQ":req,"STDIN_WATCH":${watchFlag}})'`
}

export function buildPersistentRemoteCmd(helperSha: string): string {
  if (!/^[0-9a-f]{16}$/.test(helperSha)) {
    throw new Error(`Invalid helper SHA-256 prefix: ${helperSha}`)
  }
  return `python3 -c 'import sys,os,base64,json,hashlib;p=os.path.expanduser("~/.cache/lumen-tex/helper-${helperSha}.py");src=open(p,"rb").read() if os.path.isfile(p) else b"";(sys.exit(${HELPER_CACHE_MISS_CODE}) if not src or hashlib.sha256(src).hexdigest()[:16]!="${helperSha}" else None);req=json.loads(base64.b64decode(sys.stdin.readline().strip()));exec(compile(src,p,"exec"),{"__name__":"__main__","REQ":req,"PERSISTENT":True})'`
}

export interface SshTargetSpec {
  id?: string
  label?: string
  destination?: string
  configHost?: string | null
  host?: string | null
  username?: string | null
  user?: string | null
  port?: number | null
  identityFile?: string | null
  identitiesOnly?: boolean
  identityAgent?: string | null
  jumpHost?: string | null
  proxyJump?: string | null
  proxyCommand?: string | null
  source?: string
  fromSshConfig?: boolean
  orcadFence?: { environmentId?: string }
}

const expandHome = (file: string | null | undefined, home: string): string | null | undefined => {
  if (!file) return file
  if (file === '~') return home
  if (file.startsWith('~/') || file.startsWith('~\\')) return path.join(home, file.slice(2))
  return file
}

export function validateSshValue(value: unknown, fieldName: string): string | null {
  if (value === null || value === undefined || value === '') return null
  const str = String(value)
  if (str.startsWith('-')) {
    throw new Error(`Invalid SSH ${fieldName}: cannot start with "-"`)
  }
  if (/[\0\r\n]/.test(str)) {
    throw new Error(`Invalid SSH ${fieldName}: cannot contain control characters`)
  }
  return str
}

export function resolveControlPath({
  controlDir = null,
  platform = process.platform,
  tmpDir = os.tmpdir(),
  uid = null
}: {
  controlDir?: string | null
  platform?: NodeJS.Platform
  tmpDir?: string
  uid?: number | string | null
} = {}): string | null {
  if (platform === 'win32') return null
  const effUid = uid ?? (typeof process.getuid === 'function' ? process.getuid() : '0')
  if (controlDir) {
    const expandedLen = Buffer.byteLength(path.join(controlDir, `ltx-${effUid}-${'x'.repeat(40)}`))
    if (expandedLen < 96) return path.join(controlDir, `ltx-${effUid}-%C`)
  }
  const tmpCandidate = path.join(tmpDir, `ltx-${effUid}-%C`)
  const tmpExpandedLen = Buffer.byteLength(path.join(tmpDir, `ltx-${effUid}-${'x'.repeat(40)}`))
  if (tmpExpandedLen < 96) return tmpCandidate
  return `/tmp/ltx-${effUid}-%C`
}

export async function findAgentSocket(
  target: SshTargetSpec | null | undefined,
  { env = process.env, home = os.homedir(), platform = process.platform }: { env?: NodeJS.ProcessEnv; home?: string; platform?: NodeJS.Platform } = {}
): Promise<string | null> {
  const own = expandHome(target?.identityAgent, home)
  if (own && own !== 'none' && !own.startsWith('$')) return own
  if (env.SSH_AUTH_SOCK) return env.SSH_AUTH_SOCK
  if (platform === 'win32') return null
  const candidates = [path.join(home, '.1password', 'agent.sock')]
  if (platform === 'darwin') {
    try {
      for (const name of await readdir('/private/tmp')) {
        if (name.startsWith('com.apple.launchd.')) candidates.push(path.join('/private/tmp', name, 'Listeners'))
      }
    } catch {
      // Ignore
    }
  } else if (typeof process.getuid === 'function') {
    const runtime = env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`
    candidates.unshift(
      path.join(runtime, 'ssh-agent.socket'),
      path.join(runtime, 'gcr', 'ssh'),
      path.join(runtime, 'keyring', 'ssh'),
      path.join(runtime, 'openssh_agent')
    )
  }
  return candidates.find((socket) => existsSync(socket)) ?? null
}

export function sshArgs(
  target: SshTargetSpec,
  {
    controlDir = null,
    controlPath: explicitControlPath = null,
    platform = process.platform,
    home = os.homedir(),
    tmpDir = os.tmpdir(),
    uid = null
  }: {
    controlDir?: string | null
    controlPath?: string | null
    platform?: NodeJS.Platform
    home?: string
    tmpDir?: string
    uid?: number | string | null
  } = {}
): string[] {
  if (!target || typeof target !== 'object') throw new Error('Missing SSH target.')
  const rawDest = target.destination || target.configHost || target.host || ''
  const destination = validateSshValue(rawDest, 'host')
  if (!destination) throw new Error(`SSH host "${target.label ?? target.id ?? 'unknown'}" has no address.`)

  if (target.host) validateSshValue(target.host, 'host')
  if (target.configHost) validateSshValue(target.configHost, 'host')
  const user = validateSshValue(target.username ?? target.user ?? null, 'user')
  const jumpHost = validateSshValue(target.jumpHost ?? target.proxyJump ?? null, 'jumpHost')
  const identityRaw = expandHome(target.identityFile ?? null, home)
  const identityFile = validateSshValue(identityRaw, 'identityFile')
  if (target.proxyCommand && /[\0\r\n]/.test(String(target.proxyCommand))) {
    throw new Error('Invalid SSH proxyCommand: cannot contain control characters')
  }

  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=2'
  ]

  const controlPath = explicitControlPath ?? resolveControlPath({ controlDir, platform, tmpDir, uid })
  if (controlPath && platform !== 'win32') {
    args.push('-o', 'ControlMaster=auto', '-o', `ControlPath=${controlPath}`, '-o', 'ControlPersist=600')
  }

  if (!target.fromSshConfig) {
    const port = Number(target.port)
    if (Number.isInteger(port) && port > 0 && port !== 22) args.push('-p', String(port))
    if (user) args.push('-l', user)
    if (identityFile) args.push('-i', identityFile)
    if (target.identitiesOnly) args.push('-o', 'IdentitiesOnly=yes')
    if (jumpHost) args.push('-J', jumpHost)
    if (target.proxyCommand) args.push('-o', `ProxyCommand=${target.proxyCommand}`)
  }

  args.push('--', destination)
  return args
}

const MUX_ERROR_RE =
  /ControlSocket .* already exists|mux_client_hello_exchange|muxserver_listen|Failed to connect to new control master|Control socket connect\([^)]+\):/i

const TRANSIENT_SSH_RE =
  /kex_exchange_identification|Connection reset by peer|Broken pipe|Connection closed by remote host/i

const MAX_CONCURRENT_PER_HOST = 4

const establishedMasters = new Set<string>()
const establishingMasters = new Map<string, Promise<void>>()
const hostQueues = new Map<string, { active: number; waiting: Array<() => void> }>()

export interface TrackedSshMaster {
  controlKey: string
  target: SshTargetSpec
  controlPath: string
  destination: string
  sshBinary: string
  spawnImpl: typeof spawn
  env: NodeJS.ProcessEnv
}

export interface SshProcessTracker {
  processes: Set<ChildProcess>
  masters: Map<string, TrackedSshMaster>
  persistentClients?: Set<{ dispose(): void }>
}

export function createSshProcessTracker(): SshProcessTracker {
  return {
    processes: new Set(),
    masters: new Map(),
    persistentClients: new Set()
  }
}

export function disposeSshTracker(tracker: SshProcessTracker): void {
  if (tracker.persistentClients) {
    for (const client of [...tracker.persistentClients]) {
      try {
        client.dispose()
      } catch {
        // Ignore
      }
    }
    tracker.persistentClients.clear()
  }
  for (const child of tracker.processes) {
    try {
      child.stdin?.end()
    } catch {
      // Ignore
    }
    try {
      child.kill('SIGTERM')
    } catch {
      // Ignore
    }
  }
  tracker.processes.clear()

  for (const master of tracker.masters.values()) {
    establishedMasters.delete(master.controlKey)
    try {
      const proc = master.spawnImpl(
        master.sshBinary,
        ['-o', `ControlPath=${master.controlPath}`, '-O', 'exit', '--', master.destination],
        {
          env: master.env,
          windowsHide: true,
          stdio: 'ignore'
        }
      )
      proc?.on?.('error', () => {})
      proc?.unref?.()
      const killTimer = setTimeout(() => {
        try {
          proc?.kill?.('SIGKILL')
        } catch {
          // Ignore
        }
      }, 3000)
      killTimer.unref?.()
      proc?.on?.('close', () => clearTimeout(killTimer))
    } catch {
      // Ignore
    }
  }
  tracker.masters.clear()
}

function abortError(): Error {
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function waitForLeader(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortError())
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(abortError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
    )
  })
}

async function acquireHostSlot(controlKey: string, signal?: AbortSignal): Promise<() => void> {
  if (signal?.aborted) throw abortError()
  let state = hostQueues.get(controlKey)
  if (!state) {
    state = { active: 0, waiting: [] }
    hostQueues.set(controlKey, state)
  }
  if (state.active >= MAX_CONCURRENT_PER_HOST) {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = state!.waiting.indexOf(wake)
        if (idx >= 0) state!.waiting.splice(idx, 1)
        reject(abortError())
      }
      const wake = () => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      state!.waiting.push(wake)
    })
  }
  state.active += 1
  let released = false
  return () => {
    if (released) return
    released = true
    const current = hostQueues.get(controlKey)
    if (!current) return
    current.active = Math.max(0, current.active - 1)
    const next = current.waiting.shift()
    if (next) next()
    else if (current.active === 0) hostQueues.delete(controlKey)
  }
}

function spawnSshOnce(
  command: string,
  args: string[],
  {
    env,
    signal,
    input,
    keepStdinOpen = false,
    timeoutMs,
    maxStdoutBytes,
    spawnImpl,
    tracker
  }: {
    env: NodeJS.ProcessEnv
    signal?: AbortSignal
    input?: string
    keepStdinOpen?: boolean
    timeoutMs: number
    maxStdoutBytes: number
    spawnImpl: typeof spawn
    tracker?: SshProcessTracker
  }
): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  if (signal?.aborted) {
    return Promise.reject(abortError())
  }
  return new Promise((resolve, reject) => {
    const child = spawnImpl(command, args, {
      env,
      signal,
      windowsHide: true,
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe']
    })
    tracker?.processes.add(child)

    const onAbort = () => {
      try {
        child.stdin?.end()
      } catch {
        // Ignore
      }
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      if (keepStdinOpen) {
        child.stdin.write(input)
      } else {
        child.stdin.end(input)
      }
    }

    const stdoutChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderr = ''
    let overflowed = false

    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      stdoutBytes += buf.length
      if (stdoutBytes > maxStdoutBytes) {
        overflowed = true
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore
        }
        return
      }
      stdoutChunks.push(buf)
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 32_768) stderr += chunk.toString('utf8')
    })

    const timer = setTimeout(() => {
      try {
        child.stdin?.end()
      } catch {
        // Ignore
      }
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore
      }
    }, timeoutMs)

    const cleanup = () => {
      clearTimeout(timer)
      tracker?.processes.delete(child)
      signal?.removeEventListener('abort', onAbort)
      try {
        child.stdin?.end()
      } catch {
        // Ignore
      }
    }

    child.on('error', (error) => {
      cleanup()
      if (signal?.aborted) {
        reject(abortError())
        return
      }
      reject(error)
    })

    child.on('close', (code) => {
      cleanup()
      if (signal?.aborted) {
        reject(abortError())
        return
      }
      if (overflowed) {
        reject(new Error(`SSH helper stdout exceeded ${maxStdoutBytes} bytes.`))
        return
      }
      resolve({
        code: code ?? -1,
        stdout: Buffer.concat(stdoutChunks, stdoutBytes),
        stderr
      })
    })
  })
}

export function isOwnedControlSocketPath(candidate: string | null | undefined, controlPath: string | null): boolean {
  if (!candidate || !controlPath) return false
  const resolvedCand = path.resolve(candidate)
  if (!controlPath.includes('%C')) {
    return resolvedCand === path.resolve(controlPath)
  }
  const resolvedCtrl = path.resolve(controlPath)
  if (path.dirname(resolvedCand) !== path.dirname(resolvedCtrl)) return false
  const escaped = resolvedCtrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('%C', '[0-9A-Za-z._-]{8,64}')
  return new RegExp(`^${escaped}$`).test(resolvedCand)
}

export async function ensureControlPathClean(controlPath: string | null): Promise<void> {
  if (!controlPath) return
  try {
    const st = await lstat(controlPath)
    if (!st.isSocket()) {
      await unlink(controlPath).catch(() => {})
    }
  } catch {
    // Does not exist
  }
}

async function cleanupStaleControlSocket({
  target,
  controlPath,
  stderr,
  env,
  spawnImpl,
  sshBinary = 'ssh'
}: {
  target: SshTargetSpec
  controlPath: string | null
  stderr: string
  env: NodeJS.ProcessEnv
  spawnImpl: typeof spawn
  sshBinary?: string
}): Promise<void> {
  const destination = target.destination || target.configHost || target.host
  if (controlPath && destination) {
    await spawnSshOnce(sshBinary, ['-o', `ControlPath=${controlPath}`, '-O', 'exit', '--', destination], {
      env,
      timeoutMs: 5000,
      maxStdoutBytes: 64 * 1024,
      spawnImpl
    }).catch(() => {})
  }
  await ensureControlPathClean(controlPath)
  const match = /Control socket connect\(([^)]+)\)|ControlSocket ([^\s]+) already exists/i.exec(stderr || '')
  const sock = match?.[1] || match?.[2]
  if (sock && isOwnedControlSocketPath(sock, controlPath)) {
    await unlink(sock).catch(() => {})
  }
}

export async function runSshHelper<T = Record<string, unknown>>(
  target: SshTargetSpec,
  helperSrc: string,
  req: Record<string, unknown>,
  {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxStdoutBytes = DEFAULT_MAX_STDOUT_BYTES,
    signal,
    spawnImpl = spawn,
    sshBinary = 'ssh',
    controlDir = null,
    env: extraEnv = null,
    platform = process.platform,
    home = os.homedir(),
    tmpDir = os.tmpdir(),
    uid = null,
    idempotent = false,
    tracker
  }: {
    timeoutMs?: number
    maxStdoutBytes?: number
    signal?: AbortSignal
    spawnImpl?: typeof spawn
    sshBinary?: string
    controlDir?: string | null
    env?: NodeJS.ProcessEnv | null
    platform?: NodeJS.Platform
    home?: string
    tmpDir?: string
    uid?: number | string | null
    idempotent?: boolean
    tracker?: SshProcessTracker
  } = {}
): Promise<T> {
  if (signal?.aborted) throw abortError()
  const controlPath = resolveControlPath({ controlDir, platform, tmpDir, uid })
  const baseArgs = sshArgs(target, { controlPath, platform, home, tmpDir, uid })
  const destination = baseArgs[baseArgs.length - 1] || ''
  const controlKey = `${controlPath || ''}:${destination}`

  const helperSha = createHash('sha256').update(helperSrc, 'utf8').digest('hex').slice(0, 16)
  const keepStdinOpen = Boolean(signal) && spawnImpl === spawn && !idempotent
  const cachedArgs = [...baseArgs, buildCachedRemoteCmd(helperSha, keepStdinOpen)]
  const uploadArgs = [...baseArgs, buildUploadRemoteCmd(helperSha, keepStdinOpen)]

  const reqB64 = Buffer.from(JSON.stringify(req), 'utf8').toString('base64')
  const helperB64 = Buffer.from(helperSrc, 'utf8').toString('base64')
  const cachedPayload = `${reqB64}\n`
  const uploadPayload = `${reqB64}\n${helperB64}\n`

  const env: NodeJS.ProcessEnv = { ...process.env, ...(extraEnv || {}) }
  if (!env.SSH_AUTH_SOCK) {
    const agent = await findAgentSocket(target, { env, home, platform })
    if (agent) env.SSH_AUTH_SOCK = agent
  }

  if (platform !== 'win32') {
    await ensureControlPathClean(controlPath)
  }

  let releaseLeader: (() => void) | null = null
  if (!establishedMasters.has(controlKey)) {
    while (!establishedMasters.has(controlKey) && establishingMasters.has(controlKey)) {
      await waitForLeader(establishingMasters.get(controlKey)!, signal)
    }
    if (!establishedMasters.has(controlKey)) {
      let resolveLeader!: () => void
      const leaderPromise = new Promise<void>((resolve) => {
        resolveLeader = resolve
      })
      establishingMasters.set(controlKey, leaderPromise)
      releaseLeader = () => {
        if (establishingMasters.get(controlKey) === leaderPromise) {
          establishingMasters.delete(controlKey)
        }
        resolveLeader()
      }
    }
  }

  let releaseSlot: (() => void) | null = null
  let result: { code: number; stdout: Buffer; stderr: string }
  try {
    releaseSlot = await acquireHostSlot(controlKey, signal)

    const runAttempt = async () => {
      if (tracker && controlPath && platform !== 'win32' && destination) {
        tracker.masters.set(controlKey, {
          controlKey,
          target,
          controlPath,
          destination,
          sshBinary,
          spawnImpl,
          env
        })
      }
      let res = await spawnSshOnce(sshBinary, cachedArgs, {
        env,
        signal,
        input: cachedPayload,
        keepStdinOpen,
        timeoutMs,
        maxStdoutBytes,
        spawnImpl,
        tracker
      })
      if (res.code === HELPER_CACHE_MISS_CODE) {
        res = await spawnSshOnce(sshBinary, uploadArgs, {
          env,
          signal,
          input: uploadPayload,
          keepStdinOpen,
          timeoutMs,
          maxStdoutBytes,
          spawnImpl,
          tracker
        })
      }
      return res
    }

    result = await runAttempt()

    if (MUX_ERROR_RE.test(result.stderr)) {
      establishedMasters.delete(controlKey)
      await cleanupStaleControlSocket({ target, controlPath, stderr: result.stderr, env, spawnImpl, sshBinary })
      if (result.code !== 0 && idempotent) {
        result = await runAttempt()
      }
    } else if (result.code !== 0 && TRANSIENT_SSH_RE.test(result.stderr)) {
      establishedMasters.delete(controlKey)
      if (idempotent) {
        await delay(150 + Math.floor(Math.random() * 150), signal)
        result = await runAttempt()
      }
    }

    if (result.code === 0 && !MUX_ERROR_RE.test(result.stderr)) {
      establishedMasters.add(controlKey)
    }
  } finally {
    releaseSlot?.()
    releaseLeader?.()
  }

  if (result.code !== 0) {
    if (result.code === 127 || /python3:\s*(?:command )?not found/i.test(result.stderr)) {
      throw new Error(
        `Remote host "${target.label || target.destination}" does not have python3 installed (required for remote LaTeX compilation).`
      )
    }
    const detail = redact(result.stderr.trim().split('\n').slice(-4).join(' ').slice(0, 500))
    throw new Error(`SSH command to ${target.label || target.destination} failed (exit ${result.code}): ${detail || 'unknown error'}`)
  }

  const rawText = result.stdout.toString('utf8').trim()
  if (!rawText) {
    throw new Error(`Remote helper on ${target.label || target.destination} returned empty output.`)
  }
  const lastLine = rawText.includes('\n') ? rawText.slice(rawText.lastIndexOf('\n') + 1).trim() : rawText
  try {
    return JSON.parse(lastLine) as T
  } catch (error) {
    try {
      return JSON.parse(rawText) as T
    } catch {
      throw new Error(`Invalid JSON from remote helper: ${(error as Error).message} (${redact(rawText.slice(0, 200))})`)
    }
  }
}

const PERSISTENT_IDLE_TTL_MS = 60_000

interface PendingPersistentReq {
  resolve: (val: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  onAbort?: () => void
  signal?: AbortSignal
}

class PersistentFallbackError extends Error {
  readonly codeValue: number
  readonly stderrText: string
  constructor(message: string, codeValue = -1, stderrText = '') {
    super(message)
    this.codeValue = codeValue
    this.stderrText = stderrText
  }
}

export class PersistentSshClient {
  private readonly tracker?: SshProcessTracker
  private disposed = false
  private unsupported = false
  private cacheMissStreak = 0
  private nextMuxId = 1
  private sessionKey: string | null = null
  private child: ChildProcess | null = null
  private muxConfirmed = false
  private connecting: Promise<void> | null = null
  private pending = new Map<number, PendingPersistentReq>()
  private stdoutBuf = ''
  private stderrBuf = ''
  private idleTimer: ReturnType<typeof setTimeout> | null = null

  constructor(tracker?: SshProcessTracker) {
    this.tracker = tracker
    tracker?.persistentClients?.add(this)
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private touchIdleTimer(): void {
    this.clearIdleTimer()
    if (this.disposed || !this.child || this.pending.size > 0) return
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) {
        this.closeSession(new PersistentFallbackError('Idle timeout'))
      }
    }, PERSISTENT_IDLE_TTL_MS)
    this.idleTimer.unref?.()
  }

  private closeSession(err?: Error): void {
    this.clearIdleTimer()
    const proc = this.child
    this.child = null
    this.sessionKey = null
    this.muxConfirmed = false
    this.stdoutBuf = ''
    if (proc) {
      this.tracker?.processes.delete(proc)
      try {
        proc.stdin?.end()
      } catch {
        // Ignore
      }
      try {
        proc.kill('SIGTERM')
      } catch {
        // Ignore
      }
    }
    if (this.pending.size > 0) {
      const rejectErr = err ?? new PersistentFallbackError('Persistent SSH session closed')
      for (const [id, entry] of this.pending) {
        this.pending.delete(id)
        clearTimeout(entry.timer)
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener('abort', entry.onAbort)
        }
        entry.reject(rejectErr)
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.closeSession(abortError())
  }

  async exec<T = Record<string, unknown>>(
    target: SshTargetSpec,
    helperSrc: string,
    req: Record<string, unknown>,
    opts: {
      timeoutMs?: number
      maxStdoutBytes?: number
      signal?: AbortSignal
      sshBinary?: string
      controlDir?: string | null
      env?: NodeJS.ProcessEnv | null
      platform?: NodeJS.Platform
      home?: string
      tmpDir?: string
      uid?: number | string | null
      idempotent?: boolean
    } = {}
  ): Promise<T> {
    if (this.disposed) throw abortError()
    if (opts.signal?.aborted) throw abortError()
    if (this.unsupported) {
      return runSshHelper<T>(target, helperSrc, req, { ...opts, tracker: this.tracker })
    }

    const platform = opts.platform ?? process.platform
    const home = opts.home ?? os.homedir()
    const tmpDir = opts.tmpDir ?? os.tmpdir()
    const uid = opts.uid ?? null
    const sshBinary = opts.sshBinary ?? 'ssh'
    const controlPath = resolveControlPath({ controlDir: opts.controlDir ?? null, platform, tmpDir, uid })
    const baseArgs = sshArgs(target, { controlPath, platform, home, tmpDir, uid })
    const destination = baseArgs[baseArgs.length - 1] || ''
    const controlKey = `${controlPath || ''}:${destination}`
    if (!establishedMasters.has(controlKey)) {
      return runSshHelper<T>(target, helperSrc, req, { ...opts, tracker: this.tracker })
    }
    const helperSha = createHash('sha256').update(helperSrc, 'utf8').digest('hex').slice(0, 16)
    const desiredKey = `${sshBinary}\0${controlKey}\0${helperSha}`
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const maxStdoutBytes = opts.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES

    try {
      while (this.connecting) {
        await waitForLeader(this.connecting, opts.signal)
        if (this.disposed) throw abortError()
        if (this.unsupported) {
          return runSshHelper<T>(target, helperSrc, req, { ...opts, tracker: this.tracker })
        }
      }

      if (this.child && this.sessionKey !== desiredKey) {
        this.closeSession(new PersistentFallbackError('Session target changed'))
      }

      if (this.child && this.muxConfirmed && this.child.stdin && !this.child.stdin.destroyed) {
        return await this.sendOnOpenSession<T>(req, { timeoutMs, signal: opts.signal })
      }

      // Start new persistent session with initial request #1
      let resolveConnect!: () => void
      const connectPromise = new Promise<void>((r) => {
        resolveConnect = r
      })
      this.connecting = connectPromise

      try {
        const env: NodeJS.ProcessEnv = { ...process.env, ...(opts.env || {}) }
        if (!env.SSH_AUTH_SOCK) {
          const agent = await findAgentSocket(target, { env, home, platform })
          if (agent) env.SSH_AUTH_SOCK = agent
        }
        if (platform !== 'win32') {
          await ensureControlPathClean(controlPath)
        }
        if (this.disposed) throw abortError()
        if (opts.signal?.aborted) throw abortError()

        if (!establishedMasters.has(controlKey)) {
          while (!establishedMasters.has(controlKey) && establishingMasters.has(controlKey)) {
            await waitForLeader(establishingMasters.get(controlKey)!, opts.signal)
          }
        }

        if (this.tracker && controlPath && platform !== 'win32' && destination) {
          this.tracker.masters.set(controlKey, {
            controlKey,
            target,
            controlPath,
            destination,
            sshBinary,
            spawnImpl: spawn,
            env
          })
        }

        const cmdArgs = [...baseArgs, buildPersistentRemoteCmd(helperSha)]
        const proc = spawn(sshBinary, cmdArgs, {
          env,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe']
        })
        this.child = proc
        this.sessionKey = desiredKey
        this.muxConfirmed = false
        this.stdoutBuf = ''
        this.stderrBuf = ''
        this.tracker?.processes.add(proc)

        const firstMuxId = this.nextMuxId++
        const firstLine = `${Buffer.from(JSON.stringify({ __muxId: firstMuxId, ...req }), 'utf8').toString('base64')}\n`
        const handshakeTimeoutMs = Math.min(timeoutMs, 1500)

        const firstPromise = new Promise<unknown>((resolve, reject) => {
          const timer = setTimeout(() => {
            if (this.pending.delete(firstMuxId)) {
              if (opts.signal && onAbort) opts.signal.removeEventListener('abort', onAbort)
              this.unsupported = true
              this.closeSession(new PersistentFallbackError(`SSH helper handshake timed out after ${handshakeTimeoutMs} ms`))
              reject(new PersistentFallbackError('Persistent session handshake timeout'))
            }
          }, handshakeTimeoutMs)
          const onAbort = () => {
            if (this.pending.delete(firstMuxId)) {
              clearTimeout(timer)
              if (!this.muxConfirmed) {
                this.closeSession(abortError())
              }
              reject(abortError())
            }
          }
          opts.signal?.addEventListener('abort', onAbort, { once: true })
          this.pending.set(firstMuxId, { resolve, reject, timer, onAbort, signal: opts.signal })
        })

        let finishedHandshake = false
        const finishConnect = () => {
          if (finishedHandshake) return
          finishedHandshake = true
          if (this.connecting === connectPromise) this.connecting = null
          resolveConnect()
        }

        proc.stderr?.on('data', (chunk: Buffer | string) => {
          if (this.stderrBuf.length < 32_768) {
            this.stderrBuf += chunk.toString('utf8')
          }
        })

        proc.stdout?.on('data', (chunk: Buffer | string) => {
          if (this.child !== proc) return
          const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
          this.stdoutBuf += text
          if (Buffer.byteLength(this.stdoutBuf, 'utf8') > maxStdoutBytes) {
            this.closeSession(new Error(`SSH helper stdout exceeded ${maxStdoutBytes} bytes.`))
            finishConnect()
            return
          }
          let nl = this.stdoutBuf.indexOf('\n')
          while (nl !== -1) {
            const line = this.stdoutBuf.slice(0, nl).trim()
            this.stdoutBuf = this.stdoutBuf.slice(nl + 1)
            nl = this.stdoutBuf.indexOf('\n')
            if (!line) continue
            let parsed: Record<string, unknown>
            try {
              parsed = JSON.parse(line) as Record<string, unknown>
            } catch {
              continue
            }
            if (typeof parsed.__muxId === 'number' && 'res' in parsed) {
              this.muxConfirmed = true
              this.cacheMissStreak = 0
              establishedMasters.add(controlKey)
              finishConnect()
              const entry = this.pending.get(parsed.__muxId)
              if (entry) {
                this.pending.delete(parsed.__muxId)
                clearTimeout(entry.timer)
                if (entry.signal && entry.onAbort) {
                  entry.signal.removeEventListener('abort', entry.onAbort)
                }
                entry.resolve(parsed.res)
                this.touchIdleTimer()
              }
            } else if (!this.muxConfirmed && this.pending.has(firstMuxId)) {
              // One-shot ssh shim responded without __muxId envelope
              this.unsupported = true
              const entry = this.pending.get(firstMuxId)!
              this.pending.delete(firstMuxId)
              clearTimeout(entry.timer)
              if (entry.signal && entry.onAbort) {
                entry.signal.removeEventListener('abort', entry.onAbort)
              }
              entry.resolve(parsed)
              finishConnect()
            }
          }
        })

        proc.on('error', (err) => {
          if (this.child === proc) {
            this.closeSession(new PersistentFallbackError(err.message))
          }
          finishConnect()
        })

        proc.on('close', (code) => {
          if (this.child !== proc) {
            finishConnect()
            return
          }
          const exitCode = code ?? -1
          if (!this.muxConfirmed && exitCode === HELPER_CACHE_MISS_CODE) {
            this.cacheMissStreak += 1
            if (this.cacheMissStreak >= 2) this.unsupported = true
          } else if (!this.muxConfirmed && this.stdoutBuf.trim() && exitCode === 0 && this.pending.has(firstMuxId)) {
            try {
              const parsed = JSON.parse(this.stdoutBuf.trim()) as Record<string, unknown>
              this.unsupported = true
              const entry = this.pending.get(firstMuxId)!
              this.pending.delete(firstMuxId)
              clearTimeout(entry.timer)
              if (entry.signal && entry.onAbort) entry.signal.removeEventListener('abort', entry.onAbort)
              entry.resolve(parsed)
            } catch {
              // Fall through to closeSession
            }
          }
          if (MUX_ERROR_RE.test(this.stderrBuf)) {
            establishedMasters.delete(controlKey)
            void cleanupStaleControlSocket({
              target,
              controlPath,
              stderr: this.stderrBuf,
              env,
              spawnImpl: spawn,
              sshBinary
            })
          } else if (exitCode !== 0 && TRANSIENT_SSH_RE.test(this.stderrBuf)) {
            establishedMasters.delete(controlKey)
          }
          this.closeSession(new PersistentFallbackError(`Persistent session exited (${exitCode})`, exitCode, this.stderrBuf))
          finishConnect()
        })

        proc.stdin?.on('error', () => {})
        proc.stdin?.write(firstLine)

        return (await firstPromise) as T
      } finally {
        if (this.connecting === connectPromise) {
          this.connecting = null
          resolveConnect()
        }
      }
    } catch (err) {
      if (this.disposed || opts.signal?.aborted) throw abortError()
      if (err instanceof PersistentFallbackError) {
        if (err.codeValue === 127 || /python3:\s*(?:command )?not found/i.test(err.stderrText)) {
          throw new Error(
            `Remote host "${target.label || target.destination}" does not have python3 installed (required for remote LaTeX compilation).`
          )
        }
        return runSshHelper<T>(target, helperSrc, req, { ...opts, tracker: this.tracker })
      }
      throw err
    }
  }

  private sendOnOpenSession<T>(
    req: Record<string, unknown>,
    { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal }
  ): Promise<T> {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new PersistentFallbackError('Session stdin unavailable'))
    }
    this.clearIdleTimer()
    const muxId = this.nextMuxId++
    const line = `${Buffer.from(JSON.stringify({ __muxId: muxId, ...req }), 'utf8').toString('base64')}\n`

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(muxId)) {
          if (signal && onAbort) signal.removeEventListener('abort', onAbort)
          this.closeSession(new PersistentFallbackError(`SSH helper timed out after ${timeoutMs} ms`))
          reject(new PersistentFallbackError(`SSH helper timed out after ${timeoutMs} ms`))
        }
      }, timeoutMs)
      const onAbort = () => {
        if (this.pending.delete(muxId)) {
          clearTimeout(timer)
          this.touchIdleTimer()
          reject(abortError())
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(muxId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        onAbort,
        signal
      })
      try {
        this.child!.stdin!.write(line)
      } catch (err) {
        if (this.pending.delete(muxId)) {
          clearTimeout(timer)
          if (signal) signal.removeEventListener('abort', onAbort)
        }
        reject(new PersistentFallbackError(err instanceof Error ? err.message : 'Write failed'))
      }
    })
  }
}
