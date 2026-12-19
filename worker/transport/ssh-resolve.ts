// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
// SSH target resolution, ~/.ssh/config parsing, and paired/SSH workspace discovery.
import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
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

export function orcaDataDirs(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): string[] {
  const bases =
    platform === 'win32'
      ? [env.APPDATA, env.USERPROFILE && path.join(env.USERPROFILE, 'AppData', 'Roaming')]
      : platform === 'darwin'
        ? [path.join(home, 'Library', 'Application Support')]
        : [env.XDG_CONFIG_HOME, path.join(home, '.config')]
  const dirs: string[] = []
  for (const base of bases) {
    if (!base) continue
    for (const name of ['orca', 'Orca']) {
      const dir = path.join(base, name)
      if (!dirs.includes(dir)) dirs.push(dir)
    }
  }
  return dirs
}

async function readJsonSafe(file: string, readFn: (p: string, enc: BufferEncoding) => Promise<string> = fsReadFile): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFn(file, 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

async function readProfileDbDocuments(file: string, domains: string[]): Promise<Record<string, unknown> | null> {
  if (!existsSync(file)) return null
  let db: { prepare: (q: string) => { get: (d: string) => { payload: string } | undefined }; close: () => void } | undefined
  try {
    const sqlite = await import('node:sqlite')
    db = new sqlite.DatabaseSync(file, { readOnly: true }) as unknown as typeof db
    const out: Record<string, unknown> = {}
    const stmt = db!.prepare('SELECT payload FROM profile_state_documents WHERE domain = ?')
    for (const domain of domains) {
      const row = stmt.get(domain)
      if (row) {
        try {
          out[domain] = JSON.parse(row.payload)
        } catch {
          out[domain] = null
        }
      }
    }
    return out
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore
    }
  }
}

export interface OrcaProfileSshState {
  targets: Map<string, SshTargetSpec>
  tombstones: Array<{ host?: string; configHost?: string; username?: string }>
  deletedAliases: Set<string>
}

export async function readOrcaProfileSshState(
  dirs: string[] = orcaDataDirs(),
  readFn: (p: string, enc: BufferEncoding) => Promise<string> = fsReadFile
): Promise<OrcaProfileSshState> {
  const targets = new Map<string, SshTargetSpec>()
  const tombstones: Array<{ host?: string; configHost?: string; username?: string }> = []
  const deletedAliases = new Set<string>()
  const seenDirs = new Set<string>()
  for (const dir of dirs) {
    let realDir = dir
    try {
      if (existsSync(dir)) realDir = realpathSync(dir)
    } catch {
      // Ignore
    }
    if (seenDirs.has(realDir)) continue
    seenDirs.add(realDir)
    const index = await readJsonSafe(path.join(dir, 'orca-profile-index.json'), readFn)
    const profile = typeof index?.activeProfileId === 'string' ? index.activeProfileId : 'local-default'
    const profileDir = path.join(dir, 'profiles', profile)
    const dbDocs = await readProfileDbDocuments(path.join(profileDir, 'profile-state.db'), [
      'sshTargets',
      'removedSshTargetTombstones',
      'deletedSshConfigAliases'
    ])
    const jsonProfile = dbDocs ? null : await readJsonSafe(path.join(profileDir, 'orca-data.json'), readFn)
    const jsonRoot = dbDocs || jsonProfile ? null : await readJsonSafe(path.join(dir, 'orca-data.json'), readFn)

    const rawTargets = dbDocs?.sshTargets ?? jsonProfile?.sshTargets ?? jsonRoot?.sshTargets
    if (Array.isArray(rawTargets)) {
      for (const target of rawTargets) {
        if (target && typeof (target as SshTargetSpec).id === 'string' && !targets.has((target as SshTargetSpec).id!)) {
          targets.set((target as SshTargetSpec).id!, target as SshTargetSpec)
        }
      }
    }
    const rawTombstones =
      dbDocs?.removedSshTargetTombstones ?? jsonProfile?.removedSshTargetTombstones ?? jsonRoot?.removedSshTargetTombstones
    if (Array.isArray(rawTombstones)) {
      for (const t of rawTombstones) {
        if (t && typeof t === 'object') tombstones.push(t as { host?: string; configHost?: string; username?: string })
      }
    }
    const rawDeleted =
      dbDocs?.deletedSshConfigAliases ?? jsonProfile?.deletedSshConfigAliases ?? jsonRoot?.deletedSshConfigAliases
    if (Array.isArray(rawDeleted)) {
      for (const alias of rawDeleted) {
        if (typeof alias === 'string' && alias) deletedAliases.add(alias)
      }
    }
  }
  return { targets, tombstones, deletedAliases }
}

export async function readSshTargets(dirs: string[] = orcaDataDirs()): Promise<Map<string, SshTargetSpec>> {
  const { targets } = await readOrcaProfileSshState(dirs)
  return targets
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
  home = os.homedir(),
  dirs = orcaDataDirs(platform, env, home)
}: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  dirs?: string[]
} = {}): string[] {
  const pathDirs = String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)
  if (platform === 'linux') {
    return [
      ...dirs.map((dir) => path.join(dir, 'linux-orca-cli-shim', 'orca')),
      ...pathDirs.map((dir) => path.join(dir, 'orca-ide')),
      path.join(home, '.local', 'bin', 'orca-ide')
    ]
  }
  if (platform === 'darwin') {
    return ['/usr/local/bin/orca', path.join(home, '.local', 'bin', 'orca'), '/Applications/Orca.app/Contents/Resources/bin/orca']
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
    return [...pathDirs.map((dir) => path.join(dir, 'orca.exe')), path.join(local, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe')]
  }
  return []
}

function runCli(command: string, args: string[], { timeoutMs = 20_000 } = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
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

async function defaultExecCli(cli: string, args: string[]): Promise<Record<string, unknown>> {
  const result = await runCli(cli, [...args, '--json'])
  let answer: { ok?: boolean; result?: Record<string, unknown>; error?: { message?: string } }
  try {
    answer = JSON.parse(result.stdout) as typeof answer
  } catch {
    throw new Error(`orca ${args.join(' ')}: ${(result.stderr || result.stdout).trim().slice(-300) || `exit code ${result.code}`}`)
  }
  if (!answer.ok) throw new Error(`orca ${args.join(' ')}: ${answer.error?.message ?? 'failed'}`)
  return answer.result ?? {}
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

function parseHostMap(remoteHostMapSetting: unknown): Record<string, unknown> {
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

function scoreConfigBlock(
  block: SshConfigBlock,
  {
    endpointHosts,
    environmentName,
    tombstones
  }: {
    endpointHosts: string[]
    environmentName: string | null
    tombstones: Array<{ host?: string; configHost?: string; username?: string }>
  }
): number {
  const aliases = (block.aliases ?? [block.host]).map((a) => a.toLowerCase())
  const hostName = (block.hostName || '').toLowerCase()
  const envLower = (environmentName || '').toLowerCase()
  const epLowers = endpointHosts.map((h) => h.toLowerCase())
  const shortEpHosts = epLowers.map((h) => h.split('.')[0])

  let score = 0
  if (hostName && epLowers.includes(hostName)) score += 100
  if (aliases.some((a) => epLowers.includes(a))) score += 90
  if (envLower && aliases.includes(envLower)) score += 85
  for (const t of tombstones) {
    const tHost = (t.host || '').toLowerCase()
    const tConfig = (t.configHost || '').toLowerCase()
    const tUser = (t.username || '').toLowerCase()
    const tombstoneMatchesEndpoint = tHost && epLowers.includes(tHost)
    const tombstoneMatchesEnv = envLower && (tConfig === envLower || tConfig.startsWith(`${envLower}-`) || tHost.startsWith(`${envLower}.`))
    if (tombstoneMatchesEndpoint || tombstoneMatchesEnv) {
      if (tConfig && aliases.includes(tConfig)) {
        score += 60
        if (tUser && block.user && block.user.toLowerCase() === tUser) score += 20
      }
    }
  }
  const tokens = [envLower, ...shortEpHosts].filter(Boolean)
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
  orcaDataDirs: dirs = orcaDataDirs(),
  sshConfigPath = path.join(os.homedir(), '.ssh', 'config'),
  readFile = (p: string) => fsReadFile(p, 'utf8'),
  readProfileState = null
}: {
  hostId?: string | null
  environmentName?: string | null
  endpoints?: Array<string | { endpoint?: string; url?: string; host?: string }>
  remoteHostMapSetting?: unknown
  orcaDataDirs?: string[]
  sshConfigPath?: string
  readFile?: (p: string, enc?: BufferEncoding) => Promise<string>
  readProfileState?: (() => Promise<OrcaProfileSshState>) | null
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

  const profileState = readProfileState ? await readProfileState() : await readOrcaProfileSshState(dirs, readFile)
  if (sshId && profileState.targets?.has(sshId)) {
    const t = profileState.targets.get(sshId)!
    return {
      ...t,
      destination: t.configHost || t.host || undefined,
      source: 'orcaProfile',
      fromSshConfig: t.source === 'ssh-config' && Boolean(t.configHost)
    }
  }
  if (rtId && profileState.targets) {
    for (const t of profileState.targets.values()) {
      if (t.orcadFence?.environmentId === rtId) {
        return {
          ...t,
          destination: t.configHost || t.host || undefined,
          source: 'orcaProfile',
          fromSshConfig: t.source === 'ssh-config' && Boolean(t.configHost)
        }
      }
    }
  }

  const configBlocks = sshConfigPath ? await parseSshConfig(sshConfigPath, { readFile }) : []
  if (configBlocks.length > 0) {
    const tombstones = profileState.tombstones ?? []
    let best: SshConfigBlock | null = null
    let bestScore = 0
    for (const block of configBlocks) {
      const s = scoreConfigBlock(block, { endpointHosts, environmentName, tombstones })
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
