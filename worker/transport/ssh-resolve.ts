// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
// SSH target resolution, ~/.ssh/config parsing, and paired/SSH workspace discovery.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readdir, readFile as fsReadFile } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { SshTargetSpec } from './ssh-connection'

export interface SshConfigBlock {
  host: string
  aliases: string[]
  hostName: string | null
  user: string | null
  port: number | null
  identityFile: string | null
  identityFiles: string[]
  identitiesOnly: boolean
  identityAgent: string | null
  jumpHost: string | null
  proxyCommand: string | null
}

export interface RemoteWorkspaceRow {
  id: string
  kind?: 'worktree' | 'folder'
  name: string
  path: string
  branch: string | null
  hostId: string | null
  environment?: string | null
  environmentId?: string
  environmentName?: string
  runtimeId?: string | null
  endpoints?: Array<{ endpoint?: string; url?: string; host?: string }>
}

export function isWslUncPath(p: string | null | undefined): boolean {
  if (typeof p !== 'string') return false
  return /^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)(?:[\\/]|$)/i.test(p.trim())
}

export function sshTargetId(hostId: string | null | undefined): string | null {
  if (typeof hostId !== 'string' || !hostId.startsWith('ssh:')) return null
  try {
    return decodeURIComponent(hostId.slice(4)) || null
  } catch {
    return null
  }
}

export function runtimeTargetId(hostId: string | null | undefined): string | null {
  if (typeof hostId !== 'string' || !hostId.startsWith('runtime:')) return null
  try {
    return decodeURIComponent(hostId.slice(8)) || null
  } catch {
    return null
  }
}

const expandTilde = (value: string, home = os.homedir()): string => {
  if (!value) return value
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2))
  return value
}

function tokenizeSshLine(rawLine: string): string[] {
  const line = rawLine.trim()
  if (!line || line.startsWith('#')) return []
  const tokens: string[] = []
  let cur = ''
  let quote: string | null = null
  let sawEquals = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote) {
      if (ch === quote) quote = null
      else cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#') break
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur)
        cur = ''
      }
      continue
    }
    if (ch === '=' && tokens.length === 0 && !sawEquals && cur.length > 0) {
      tokens.push(cur)
      cur = ''
      sawEquals = true
      continue
    }
    if (ch === '=' && tokens.length === 1 && cur.length === 0 && !sawEquals) {
      sawEquals = true
      continue
    }
    cur += ch
  }
  if (cur.length > 0) tokens.push(cur)
  return tokens
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

async function expandIncludePattern(
  pattern: string,
  baseDir: string,
  home: string,
  listDirFn: (d: string) => Promise<string[]>
): Promise<string[]> {
  const expanded = expandTilde(pattern, home)
  const resolved = path.isAbsolute(expanded) ? expanded : path.resolve(baseDir, expanded)
  if (!/[*?]/.test(resolved)) return [resolved]
  const dir = path.dirname(resolved)
  const filePattern = path.basename(resolved)
  if (/[*?]/.test(dir)) return []
  const rx = globToRegex(filePattern)
  try {
    const entries = await listDirFn(dir)
    return entries
      .filter((name) => rx.test(name))
      .sort()
      .map((name) => path.join(dir, name))
  } catch {
    return []
  }
}

const isWildcardAlias = (pattern: string) => !pattern || pattern.startsWith('!') || /[*?]/.test(pattern)

export async function parseSshConfig(
  textOrPath: string,
  {
    readFile = (p: string) => fsReadFile(p, 'utf8'),
    listDir = (d: string) => readdir(d),
    maxDepth = 5,
    home = os.homedir(),
    baseDir = null,
    isText = null
  }: {
    readFile?: (p: string, enc?: BufferEncoding) => Promise<string>
    listDir?: (d: string) => Promise<string[]>
    maxDepth?: number
    home?: string
    baseDir?: string | null
    isText?: boolean | null
  } = {}
): Promise<SshConfigBlock[]> {
  if (typeof textOrPath !== 'string' || !textOrPath.trim()) return []
  const visited = new Set<string>()
  const blocks: SshConfigBlock[] = []

  const looksLikeText =
    isText === true ||
    textOrPath.includes('\n') ||
    textOrPath.includes('\r') ||
    (isText !== false && /^\s*(?:Host|HostName|Match|Include)\b/i.test(textOrPath) && !existsSync(expandTilde(textOrPath, home)))

  async function parseText(text: string, currentDir: string, depth: number): Promise<void> {
    let activeBlocks: SshConfigBlock[] = []
    let inMatchBlock = false

    const lines = text.split(/\r?\n/)
    for (const rawLine of lines) {
      const tokens = tokenizeSshLine(rawLine)
      if (tokens.length < 2) continue
      const key = tokens[0].toLowerCase()
      const rest = tokens.slice(1)

      if (key === 'include') {
        if (depth >= maxDepth) continue
        const includeBase = currentDir || path.join(home, '.ssh')
        for (const pattern of rest) {
          const targets = await expandIncludePattern(pattern, includeBase, home, listDir)
          for (const target of targets) {
            await parsePath(target, depth + 1)
          }
        }
        continue
      }

      if (key === 'match') {
        inMatchBlock = true
        activeBlocks = []
        continue
      }

      if (key === 'host') {
        inMatchBlock = false
        const aliases = rest.filter((p) => !isWildcardAlias(p))
        if (aliases.length === 0) {
          activeBlocks = []
          continue
        }
        const block: SshConfigBlock = {
          host: aliases[0],
          aliases,
          hostName: null,
          user: null,
          port: null,
          identityFile: null,
          identityFiles: [],
          identitiesOnly: false,
          identityAgent: null,
          jumpHost: null,
          proxyCommand: null
        }
        blocks.push(block)
        activeBlocks = [block]
        continue
      }

      if (inMatchBlock || activeBlocks.length === 0) continue

      const value = rest.join(' ')
      for (const block of activeBlocks) {
        switch (key) {
          case 'hostname':
            if (block.hostName === null) block.hostName = rest[0]
            break
          case 'user':
            if (block.user === null) block.user = rest[0]
            break
          case 'port': {
            if (block.port === null) {
              const parsed = Number.parseInt(rest[0], 10)
              if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) block.port = parsed
            }
            break
          }
          case 'identityfile': {
            const expanded = expandTilde(rest[0], home)
            if (!block.identityFile) block.identityFile = expanded
            block.identityFiles.push(expanded)
            break
          }
          case 'identitiesonly':
            block.identitiesOnly = rest[0].toLowerCase() === 'yes'
            break
          case 'identityagent':
            if (block.identityAgent === null) block.identityAgent = value
            break
          case 'proxyjump':
            if (block.jumpHost === null) block.jumpHost = rest[0]
            break
          case 'proxycommand':
            if (block.proxyCommand === null) block.proxyCommand = value
            break
          default:
            break
        }
      }
    }
  }

  async function parsePath(filePath: string, depth: number): Promise<void> {
    if (depth > maxDepth) return
    const resolved = path.resolve(expandTilde(filePath, home))
    if (visited.has(resolved)) return
    visited.add(resolved)
    let text: string
    try {
      text = await readFile(resolved, 'utf8')
    } catch {
      return
    }
    if (typeof text !== 'string') return
    await parseText(text, path.dirname(resolved), depth)
  }

  if (looksLikeText) {
    await parseText(textOrPath, baseDir || path.join(home, '.ssh'), 0)
  } else {
    await parsePath(textOrPath, 0)
  }

  return blocks
}

export function orcaCliCandidates({
  platform = process.platform,
  env = process.env,
  home = os.homedir()
}: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
} = {}): string[] {
  const explicit = typeof env.ORCA_CLI_COMMAND === 'string' ? env.ORCA_CLI_COMMAND.trim() : ''
  const pathDirs = String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)
  const prefix = explicit ? [explicit] : []
  if (platform === 'linux') {
    const xdgBase = env.XDG_CONFIG_HOME || path.join(home, '.config')
    return [
      ...prefix,
      path.join(xdgBase, 'orca', 'linux-orca-cli-shim', 'orca'),
      path.join(xdgBase, 'Orca', 'linux-orca-cli-shim', 'orca'),
      ...pathDirs.map((dir) => path.join(dir, 'orca-ide')),
      path.join(home, '.local', 'bin', 'orca-ide')
    ]
  }
  if (platform === 'darwin') {
    return [
      ...prefix,
      '/usr/local/bin/orca',
      path.join(home, '.local', 'bin', 'orca'),
      '/Applications/Orca.app/Contents/Resources/bin/orca'
    ]
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    return [
      ...prefix,
      ...pathDirs.map((dir) => path.join(dir, 'orca.exe')),
      path.join(local, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe')
    ]
  }
  return prefix
}

export function findOrcaCli(opts?: Parameters<typeof orcaCliCandidates>[0]): string | null {
  for (const candidate of orcaCliCandidates(opts)) {
    if (!candidate) continue
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Splits a synthetic paired-environment workspace ID (`environment:<envId>:<wtId>`) into parts. */
export function parseEnvironmentWorkspaceId(id: string | null | undefined): {
  environmentId: string | null
  worktreeId: string | null
} {
  if (typeof id !== 'string') return { environmentId: null, worktreeId: null }
  const trimmed = id.trim()
  if (!trimmed) return { environmentId: null, worktreeId: null }
  if (!trimmed.startsWith('environment:')) {
    return { environmentId: null, worktreeId: trimmed }
  }
  const rest = trimmed.slice('environment:'.length)
  const colonIdx = rest.indexOf(':')
  if (colonIdx <= 0) return { environmentId: null, worktreeId: trimmed }
  const environmentId = rest.slice(0, colonIdx).trim() || null
  const worktreeId = rest.slice(colonIdx + 1).trim() || null
  return { environmentId, worktreeId }
}

/** Builds a valid `--worktree <selector>` value for `orca agent launch` / `orca terminal create`. */
export function worktreeSelectorForWorkspace(
  rawWorktreeId: string | null | undefined,
  projectDir?: string | null
): string | null {
  const id = typeof rawWorktreeId === 'string' ? rawWorktreeId.trim() : ''
  if (id) {
    if (/^(?:id|identity|folder|path|name|branch):/.test(id)) return id
    if (id.includes('::')) return `id:${id}`
  }
  const dir = typeof projectDir === 'string' ? projectDir.trim() : ''
  if (dir) return `path:${dir}`
  return id ? `id:${id}` : null
}

function runCli(command: string, args: string[], { timeoutMs = 20_000 } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 4 * 1024 * 1024) stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 32_000) stderr += chunk.toString('utf8')
    })
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

export async function execOrcaCliRaw(
  args: string[],
  opts: { cli?: string | null; timeoutMs?: number } = {}
): Promise<unknown> {
  const cli = opts.cli ?? findOrcaCli()
  if (!cli) {
    throw new Error('Orca CLI executable was not found on this machine.')
  }
  const result = await runCli(cli, [...args, '--json'], { timeoutMs: opts.timeoutMs ?? 20_000 })
  let answer: { ok?: boolean; result?: unknown; error?: { message?: string } }
  try {
    answer = JSON.parse(result.stdout) as typeof answer
  } catch {
    throw new Error(`orca ${args[0] ?? ''}: ${(result.stderr || result.stdout).trim().slice(-300) || `exit code ${result.code}`}`)
  }
  if (!answer.ok) throw new Error(answer.error?.message ?? `orca ${args[0] ?? ''} failed`)
  return answer.result
}

async function defaultExecCli(cli: string, args: string[]): Promise<Record<string, unknown>> {
  const res = await execOrcaCliRaw(args, { cli })
  return res && typeof res === 'object' && !Array.isArray(res) ? (res as Record<string, unknown>) : {}
}

const normalizePosixPath = (p: string) => {
  const clean = path.posix.normalize(String(p || '').replace(/\\/g, '/'))
  return clean.length > 1 ? clean.replace(/\/+$/, '') : clean
}

export async function listAllRemoteWorkspaces(
  orcaHost: { has?: (m: string) => boolean; call: (m: string, p: Record<string, unknown>) => Promise<{ workspaces?: RemoteWorkspaceRow[] }> } | null,
  deps: {
    log?: (msg: string) => void
    candidates?: string[]
    cli?: string
    execCli?: (args: string[]) => Promise<Record<string, unknown>>
    listWorkspaces?: () => Promise<RemoteWorkspaceRow[]>
  } = {}
): Promise<{ local: RemoteWorkspaceRow[]; remote: RemoteWorkspaceRow[]; environments: unknown[] }> {
  const log = deps.log ?? (() => {})
  const candidates = deps.candidates ?? orcaCliCandidates()
  const cli = deps.cli ?? (deps.execCli ? 'orca' : candidates.find((file) => existsSync(file)))
  const execCli = deps.execCli ?? (cli ? (args: string[]) => defaultExecCli(cli, args) : null)

  let hostListWorkspaces: RemoteWorkspaceRow[] = []
  if (deps.listWorkspaces) {
    hostListWorkspaces = (await deps.listWorkspaces()) ?? []
  } else if (orcaHost && (!orcaHost.has || orcaHost.has('workspace.list'))) {
    const res = await orcaHost.call('workspace.list', {}).catch(() => ({ workspaces: [] as RemoteWorkspaceRow[] }))
    hostListWorkspaces = res?.workspaces ?? []
  }

  interface EnvEntry {
    id: string
    name: string
    runtimeId?: string | null
    pairedDeviceId?: string | null
    endpoints?: Array<{ endpoint?: string; url?: string; host?: string }>
    orcadDeployment?: { sshTargetId?: string }
  }
  let environments: EnvEntry[] = []
  const envWorkspaces: RemoteWorkspaceRow[] = []
  if (execCli) {
    try {
      const envRes = await execCli(['environment', 'list'])
      environments = (envRes?.environments as EnvEntry[]) ?? []
    } catch (error) {
      log(`cannot list Orca environments: ${(error as Error).message}`)
    }
    const perEnv = await Promise.all(
      environments.map(async (env) => {
        const sshId = env.orcadDeployment?.sshTargetId
        const isPaired = Boolean(env.endpoints?.length || env.pairedDeviceId || env.runtimeId)
        if (!sshId && !isPaired) return []
        const hostId = sshId ? `ssh:${encodeURIComponent(sshId)}` : `runtime:${env.id}`
        try {
          const wtRes = await execCli(['worktree', 'list', '--environment', env.id, '--limit', '500'])
          const worktrees = (wtRes?.worktrees as Array<{ id: string; hostId?: string; displayName?: string; path: string; branch?: string }>) ?? []
          return worktrees
            .filter((wt) => !wt.hostId || wt.hostId === 'local')
            .map((wt): RemoteWorkspaceRow => ({
              id: `environment:${env.id}:${wt.id}`,
              kind: 'worktree',
              name: wt.displayName || path.posix.basename(wt.path),
              path: wt.path,
              branch: wt.branch ? String(wt.branch).replace(/^refs\/heads\//, '') : null,
              hostId,
              environment: env.name,
              environmentId: env.id,
              environmentName: env.name,
              runtimeId: env.runtimeId ?? null,
              endpoints: Array.isArray(env.endpoints) ? env.endpoints : []
            }))
        } catch (error) {
          log(`cannot list the workspaces of ${env.name}: ${(error as Error).message}`)
          return []
        }
      })
    )
    for (const items of perEnv) envWorkspaces.push(...items)
  }

  const envById = new Map<string, EnvEntry>()
  const envByRuntime = new Map<string, EnvEntry>()
  const envBySsh = new Map<string, EnvEntry>()
  for (const env of environments) {
    if (env.id) envById.set(env.id, env)
    if (env.runtimeId) envByRuntime.set(env.runtimeId, env)
    if (env.orcadDeployment?.sshTargetId) envBySsh.set(env.orcadDeployment.sshTargetId, env)
  }

  const findEnvForHostId = (hostId: string | null) => {
    const rt = runtimeTargetId(hostId)
    if (rt) return envById.get(rt) ?? envByRuntime.get(rt) ?? null
    const ssh = sshTargetId(hostId)
    if (ssh) return envBySsh.get(ssh) ?? null
    return null
  }

  const canonicalHostKey = (hostId: string | null) => {
    const env = findEnvForHostId(hostId)
    if (env) {
      if (env.orcadDeployment?.sshTargetId) return `ssh:${env.orcadDeployment.sshTargetId}`
      return `runtime:${env.id}`
    }
    const ssh = sshTargetId(hostId)
    if (ssh) return `ssh:${ssh}`
    const rt = runtimeTargetId(hostId)
    if (rt) return `runtime:${rt}`
    return String(hostId || 'local')
  }

  const deduped = new Map<string, RemoteWorkspaceRow>()
  const localRows: RemoteWorkspaceRow[] = []

  for (const ws of hostListWorkspaces) {
    if (!ws) continue
    if (isWslUncPath(ws.path)) {
      if (!ws.hostId || ws.hostId === 'local') continue
    }
    if (!ws.hostId || ws.hostId === 'local') {
      localRows.push(ws)
      continue
    }
    if (!sshTargetId(ws.hostId) && !runtimeTargetId(ws.hostId)) continue
    const env = findEnvForHostId(ws.hostId)
    const enriched: RemoteWorkspaceRow = {
      ...ws,
      ...(env
        ? {
            environmentId: ws.environmentId ?? env.id,
            environmentName: ws.environmentName ?? env.name,
            runtimeId: ws.runtimeId ?? env.runtimeId ?? null,
            endpoints: ws.endpoints ?? (Array.isArray(env.endpoints) ? env.endpoints : [])
          }
        : {})
    }
    const key = `${canonicalHostKey(ws.hostId)}\0${normalizePosixPath(ws.path)}`
    if (!deduped.has(key)) deduped.set(key, enriched)
  }

  for (const ws of envWorkspaces) {
    const key = `${canonicalHostKey(ws.hostId)}\0${normalizePosixPath(ws.path)}`
    const existing = deduped.get(key)
    if (existing) {
      if (!existing.environmentId && ws.environmentId) existing.environmentId = ws.environmentId
      if (!existing.environmentName && ws.environmentName) existing.environmentName = ws.environmentName
      if (!existing.runtimeId && ws.runtimeId) existing.runtimeId = ws.runtimeId
      if ((!existing.endpoints || existing.endpoints.length === 0) && ws.endpoints?.length) existing.endpoints = ws.endpoints
    } else {
      deduped.set(key, ws)
    }
  }

  return {
    local: localRows,
    remote: [...deduped.values()],
    environments
  }
}

export function extractEndpointHostnames(endpoints: Array<string | { endpoint?: string; url?: string; host?: string }> = []): string[] {
  const hosts: string[] = []
  for (const ep of endpoints ?? []) {
    const raw = typeof ep === 'string' ? ep : ep?.endpoint || ep?.url || ep?.host
    if (!raw || typeof raw !== 'string') continue
    let host: string | null = null
    if (/^[a-z]+:\/\//i.test(raw)) {
      try {
        host = new URL(raw).hostname
      } catch {
        host = null
      }
    } else {
      const m = /^([^:/\s]+)(?::\d+)?$/.exec(raw.trim())
      if (m) host = m[1]
    }
    if (host && !hosts.includes(host)) hosts.push(host)
  }
  return hosts
}

function parseTargetSpec(spec: unknown, fallbackLabel: string): SshTargetSpec | null {
  if (typeof spec === 'string') {
    const trimmed = spec.trim()
    if (!trimmed) return null
    let rest = trimmed
    let username: string | null = null
    const at = rest.lastIndexOf('@')
    if (at > 0) {
      username = rest.slice(0, at)
      rest = rest.slice(at + 1)
    }
    let port: number | null = null
    const colon = rest.lastIndexOf(':')
    if (colon > 0 && /^\d+$/.test(rest.slice(colon + 1))) {
      port = Number.parseInt(rest.slice(colon + 1), 10)
      rest = rest.slice(0, colon)
    }
    return {
      destination: rest,
      host: rest,
      configHost: rest,
      username,
      port,
      identityFile: null,
      jumpHost: null,
      proxyCommand: null,
      label: fallbackLabel || rest,
      source: 'remoteHostMap',
      fromSshConfig: !username && !port
    }
  }
  if (spec && typeof spec === 'object') {
    const obj = spec as Record<string, unknown>
    const configHost = (obj.configHost || obj.host || obj.destination || null) as string | null
    const host = (obj.host || configHost) as string | null
    if (!host && !configHost) return null
    const port = obj.port ? Number(obj.port) : null
    return {
      destination: configHost || host || undefined,
      host: host || configHost,
      configHost: configHost || host,
      username: (obj.username ?? obj.user ?? null) as string | null,
      port: Number.isFinite(port) && (port as number) > 0 ? port : null,
      identityFile: (obj.identityFile ?? null) as string | null,
      identitiesOnly: Boolean(obj.identitiesOnly),
      identityAgent: (obj.identityAgent ?? null) as string | null,
      jumpHost: (obj.jumpHost ?? obj.proxyJump ?? null) as string | null,
      proxyCommand: (obj.proxyCommand ?? null) as string | null,
      label: String(obj.label || fallbackLabel || configHost || host),
      source: 'remoteHostMap',
      fromSshConfig: false
    }
  }
  return null
}

export function parseHostMap(remoteHostMapSetting: unknown): Record<string, unknown> {
  if (!remoteHostMapSetting) return {}
  if (typeof remoteHostMapSetting === 'object' && !Array.isArray(remoteHostMapSetting)) {
    return remoteHostMapSetting as Record<string, unknown>
  }
  if (typeof remoteHostMapSetting === 'string') {
    try {
      const parsed = JSON.parse(remoteHostMapSetting)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  }
  return {}
}

export function isWorkspaceInHostMap(
  ws: {
    hostId?: string | null
    environmentName?: string | null
    environment?: string | null
    name?: string | null
    endpoints?: Array<string | { endpoint?: string; url?: string; host?: string }>
  },
  remoteHostMapSetting: unknown
): boolean {
  const hostMap = parseHostMap(remoteHostMapSetting)
  if (Object.keys(hostMap).length === 0) return false
  const sshId = sshTargetId(ws.hostId)
  const rtId = runtimeTargetId(ws.hostId)
  const endpointHosts = extractEndpointHostnames(ws.endpoints ?? [])
  const keys = [ws.hostId, sshId, rtId, ws.environmentName, ws.environment, ws.name, ...endpointHosts].filter(
    (x): x is string => Boolean(x)
  )
  return keys.some((k) => Object.prototype.hasOwnProperty.call(hostMap, k))
}

function scoreConfigBlock(
  block: SshConfigBlock,
  {
    endpointHosts,
    environmentName,
    sshId
  }: {
    endpointHosts: string[]
    environmentName: string | null
    sshId: string | null
  }
): number {
  const aliases = (block.aliases ?? [block.host]).map((a) => a.toLowerCase())
  const hostName = (block.hostName || '').toLowerCase()
  const envLower = (environmentName || '').toLowerCase()
  const sshLower = (sshId || '').toLowerCase()
  const epLowers = endpointHosts.map((h) => h.toLowerCase())
  const shortEpHosts = epLowers.map((h) => h.split('.')[0])

  let score = 0
  if (hostName && epLowers.includes(hostName)) score += 100
  if (aliases.some((a) => epLowers.includes(a))) score += 90
  if (sshLower && aliases.includes(sshLower)) score += 90
  if (envLower && aliases.includes(envLower)) score += 85
  const tokens = [sshLower, envLower, ...shortEpHosts].filter(Boolean)
  for (const tok of tokens) {
    if (aliases.some((a) => a === tok)) score += 40
    else if (aliases.some((a) => a.startsWith(`${tok}-`) || a.startsWith(`${tok}.`) || a.startsWith(`${tok}_`))) score += 25
    else if (aliases.some((a) => a.split(/[-_.]/).includes(tok))) score += 20
    else if (aliases.some((a) => a.includes(tok))) score += 10
    if (hostName && (hostName === tok || hostName.startsWith(`${tok}.`))) score += 15
  }
  return score
}

export async function resolveSshTarget({
  hostId,
  environmentName = null,
  endpoints = [],
  remoteHostMapSetting = '{}',
  sshConfigPath = path.join(os.homedir(), '.ssh', 'config'),
  readFile = (p: string) => fsReadFile(p, 'utf8')
}: {
  hostId?: string | null
  environmentName?: string | null
  endpoints?: Array<string | { endpoint?: string; url?: string; host?: string }>
  remoteHostMapSetting?: unknown
  sshConfigPath?: string
  readFile?: (p: string, enc?: BufferEncoding) => Promise<string>
} = {}): Promise<SshTargetSpec> {
  const endpointHosts = extractEndpointHostnames(endpoints)
  const hostMap = parseHostMap(remoteHostMapSetting)
  const sshId = sshTargetId(hostId)
  const rtId = runtimeTargetId(hostId)
  const mapKeys = [hostId, sshId, rtId, environmentName, ...endpointHosts].filter((x): x is string => Boolean(x))
  for (const key of mapKeys) {
    if (Object.prototype.hasOwnProperty.call(hostMap, key)) {
      const target = parseTargetSpec(hostMap[key], environmentName || key)
      if (target) return target
    }
  }

  const configBlocks = sshConfigPath ? await parseSshConfig(sshConfigPath, { readFile }) : []
  if (configBlocks.length > 0) {
    let best: SshConfigBlock | null = null
    let bestScore = 0
    for (const block of configBlocks) {
      const s = scoreConfigBlock(block, { endpointHosts, environmentName, sshId })
      if (s > bestScore) {
        bestScore = s
        best = block
      }
    }
    if (best && bestScore > 0) {
      return {
        destination: best.host,
        configHost: best.host,
        host: best.hostName || best.host,
        username: best.user,
        port: best.port,
        identityFile: best.identityFile,
        identitiesOnly: best.identitiesOnly,
        identityAgent: best.identityAgent,
        jumpHost: best.jumpHost,
        proxyCommand: best.proxyCommand,
        label: environmentName || best.host,
        source: 'sshConfig',
        fromSshConfig: true
      }
    }
  }

  if (endpointHosts.length > 0) {
    const host = endpointHosts[0]
    return {
      destination: host,
      configHost: host,
      host,
      username: null,
      port: null,
      identityFile: null,
      jumpHost: null,
      label: environmentName || host,
      source: 'endpoint',
      fromSshConfig: false
    }
  }

  throw new Error(
    `Could not resolve an SSH target for ${environmentName ? `"${environmentName}" (${hostId})` : hostId}. ` +
      `Add an entry in ~/.ssh/config or set "remoteHostMap" in plugin settings.`
  )
}
