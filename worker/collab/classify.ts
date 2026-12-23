// Pure git remote URL classifier, credential redactor, and SSH host alias resolver.
import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { GitRemoteInfo, RemoteKind } from '../../src/protocol'

const OVERLEAF_ID_RE = /^([0-9a-f]{24}|[A-Za-z0-9_-]{4,64})(?:\.git)?\/?$/i
const SCP_LIKE_RE = /^(?:([A-Za-z0-9._-]+)@)?([A-Za-z0-9._-]+):(.+)$/
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/

export function redactUrl(rawUrl: string): { displayUrl: string; hadEmbeddedCredential: boolean } {
  const trimmed = String(rawUrl ?? '').trim()
  if (!trimmed) return { displayUrl: '', hadEmbeddedCredential: false }

  // Check scheme://[userinfo@]host...
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+)@(.*)$/.exec(trimmed)
  if (schemeMatch) {
    const [, scheme, userinfo, rest] = schemeMatch
    const isSshGitUser = scheme.toLowerCase() === 'ssh://' && userinfo === 'git'
    const hasPass = userinfo.includes(':')
    const hadEmbeddedCredential = hasPass || !isSshGitUser
    const displayUrl = isSshGitUser ? `${scheme}git@${rest}` : `${scheme}${rest}`
    return { displayUrl, hadEmbeddedCredential }
  }

  // SCP-style user@host:path (check for user:pass@host:path)
  const scpPass = /^([^/@:\s]+):([^/@\s]+)@([A-Za-z0-9._-]+):(.*)$/.exec(trimmed)
  if (scpPass) {
    return {
      displayUrl: `${scpPass[1]}@${scpPass[3]}:${scpPass[4]}`,
      hadEmbeddedCredential: true
    }
  }

  return { displayUrl: trimmed, hadEmbeddedCredential: false }
}

function stripDotGit(s: string): string {
  return s.replace(/\/+$/, '').replace(/\.git$/i, '')
}

function parseOwnerRepo(pathStr: string): { owner: string; repo: string } | null {
  const clean = stripDotGit(pathStr.replace(/^\/+/, ''))
  const parts = clean.split('/').filter(Boolean)
  if (parts.length < 2) return null
  const owner = parts[0]
  const repo = parts[1]
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(owner) || !/^[A-Za-z0-9._-]{1,100}$/.test(repo)) return null
  return { owner, repo }
}

export interface ClassifyRemoteOptions {
  isUpstream?: boolean
  gheHosts?: string[]
  sshAliases?: Record<string, string>
  overleafHostOverride?: string | null
}

export function classifyRemote(
  name: string,
  rawUrl: string,
  opts: ClassifyRemoteOptions = {}
): GitRemoteInfo {
  const { displayUrl, hadEmbeddedCredential } = redactUrl(rawUrl)
  const isUpstream = Boolean(opts.isUpstream)
  const trimmed = String(rawUrl ?? '').trim()
  const gheSet = new Set((opts.gheHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean))
  const olOverride = (opts.overleafHostOverride ?? process.env.OVERLEAF_HOST_OVERRIDE ?? '').trim().toLowerCase()

  const makeResult = (
    kind: RemoteKind,
    host: string | null,
    extra: Partial<GitRemoteInfo> = {}
  ): GitRemoteInfo => ({
    name,
    kind,
    host,
    displayUrl,
    ...(hadEmbeddedCredential ? { hadEmbeddedCredential: true } : {}),
    isUpstream,
    ...extra
  })

  if (!trimmed) return makeResult('local-path', null)

  // Local path patterns: file://, /abs, ./rel, ../rel, Windows drive
  if (
    /^file:\/\//i.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed === '.' ||
    trimmed === '..' ||
    WINDOWS_ABS_RE.test(trimmed)
  ) {
    return makeResult('local-path', null)
  }

  let parsedHost: string | null = null
  let parsedPath = ''
  let isHttp = false

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const u = new URL(trimmed)
      isHttp = u.protocol === 'http:' || u.protocol === 'https:'
      parsedHost = u.hostname ? u.hostname.toLowerCase() : null
      // Include port when comparing against OVERLEAF_HOST_OVERRIDE (e.g. 127.0.0.1:12345)
      const hostWithPort = u.port && parsedHost ? `${parsedHost}:${u.port}` : parsedHost
      if (olOverride && (hostWithPort === olOverride || parsedHost === olOverride)) {
        const cleanPath = u.pathname.replace(/^\/+/, '')
        const idMatch = OVERLEAF_ID_RE.exec(cleanPath)
        if (idMatch) {
          return makeResult('overleaf', hostWithPort, { overleafProjectId: idMatch[1] })
        }
      }
      parsedPath = u.pathname.replace(/^\/+/, '')
    } catch {
      return makeResult('generic-network', null)
    }
  } else {
    const scp = SCP_LIKE_RE.exec(trimmed)
    if (!scp) {
      return makeResult('local-path', null)
    }
    const rawHost = scp[2].toLowerCase()
    parsedHost = opts.sshAliases?.[rawHost]?.toLowerCase() || rawHost
    parsedPath = scp[3]
  }

  if (!parsedHost) return makeResult('generic-network', null)

  // Resolve SSH host alias if present
  if (opts.sshAliases?.[parsedHost]) {
    parsedHost = opts.sshAliases[parsedHost].toLowerCase()
  }

  if (parsedHost === 'git.overleaf.com' && (isHttp || trimmed.startsWith('http'))) {
    const olMatch = OVERLEAF_ID_RE.exec(parsedPath)
    if (olMatch) {
      return makeResult('overleaf', 'git.overleaf.com', { overleafProjectId: olMatch[1] })
    }
  }

  if (parsedHost === 'github.com') {
    const or = parseOwnerRepo(parsedPath)
    return makeResult('github', 'github.com', or ? { owner: or.owner, repo: or.repo } : {})
  }

  if (gheSet.has(parsedHost)) {
    const or = parseOwnerRepo(parsedPath)
    return makeResult('ghe', parsedHost, or ? { owner: or.owner, repo: or.repo } : {})
  }

  if (parsedHost === 'gitlab.com') {
    const or = parseOwnerRepo(parsedPath)
    return makeResult('gitlab', 'gitlab.com', or ? { owner: or.owner, repo: or.repo } : {})
  }

  if (parsedHost === 'bitbucket.org') {
    const or = parseOwnerRepo(parsedPath)
    return makeResult('bitbucket', 'bitbucket.org', or ? { owner: or.owner, repo: or.repo } : {})
  }

  return makeResult('generic-network', parsedHost)
}

export function extractSshAliasCandidate(rawUrl: string): string | null {
  const trimmed = String(rawUrl ?? '').trim()
  if (!trimmed || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    if (/^ssh:\/\//i.test(trimmed)) {
      try {
        const u = new URL(trimmed)
        const h = u.hostname.toLowerCase()
        if (h && h !== 'github.com' && h !== 'gitlab.com' && h !== 'bitbucket.org' && h !== 'git.overleaf.com') {
          return h
        }
      } catch {
        return null
      }
    }
    return null
  }
  if (WINDOWS_ABS_RE.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('.')) return null
  const scp = SCP_LIKE_RE.exec(trimmed)
  if (!scp) return null
  const host = scp[2].toLowerCase()
  if (host === 'github.com' || host === 'gitlab.com' || host === 'bitbucket.org' || host === 'git.overleaf.com') {
    return null
  }
  return host
}

const SSH_ALIAS_CACHE_TTL_MS = 30_000
const MAX_SSH_ALIAS_CACHE = 64
const sshAliasCache = new Map<string, { host: string | null; configMtimeMs: number; at: number }>()

export async function resolveSshAlias(alias: string, timeoutMs = 2000): Promise<string | null> {
  if (!alias || !/^[A-Za-z0-9._-]+$/.test(alias) || alias.startsWith('-')) {
    return null
  }
  const home = process.env.HOME || os.homedir()
  const configMtimeMs = await stat(path.join(home, '.ssh', 'config'))
    .then((s) => s.mtimeMs)
    .catch(() => 0)
  const cacheKey = `${home}\0${process.env.PATH ?? ''}\0${alias}`
  const cached = sshAliasCache.get(cacheKey)
  if (cached && cached.configMtimeMs === configMtimeMs && Date.now() - cached.at < SSH_ALIAS_CACHE_TTL_MS) {
    return cached.host
  }

  const resolved = await new Promise<string | null>((resolve) => {
    const child = spawn('ssh', ['-G', alias], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    })
    let stdout = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 64 * 1024) stdout += chunk.toString('utf8')
    })
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      resolve(null)
    }, timeoutMs)
    child.on('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        resolve(null)
        return
      }
      for (const line of stdout.split(/\r?\n/)) {
        const m = /^hostname\s+(\S+)$/i.exec(line.trim())
        if (m) {
          resolve(m[1].toLowerCase())
          return
        }
      }
      resolve(null)
    })
  })

  if (sshAliasCache.size >= MAX_SSH_ALIAS_CACHE) {
    const oldest = sshAliasCache.keys().next().value
    if (oldest !== undefined) sshAliasCache.delete(oldest)
  }
  sshAliasCache.set(cacheKey, { host: resolved, configMtimeMs, at: Date.now() })
  return resolved
}
