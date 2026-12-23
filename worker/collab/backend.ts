// Transport-agnostic CollabBackend (LocalCollabBackend + SshCollabBackend).
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { GitDiffFile, IgnoreScope, MergeConflictFile, UncommittedFileEntry } from '../../src/protocol'
import { parseUnifiedDiff, validateGitRev } from '../review/git-diff'
import { isInside, relativeSegments } from '../tex/paths'
import { detectTools } from '../tex/tools'
import type { CompileTransport, HelperOp, WorkspaceEntry } from '../transport/index'
import { withAskpass } from './askpass'
import { extractSshAliasCandidate, redactUrl, resolveSshAlias } from './classify'
import { redact, withRegisteredSecret } from './redact'

export interface CollabProbe {
  isGitRepo: boolean
  topLevel: string | null
  projectRelToTop: string
  branch: string | null
  head: string | null
  upstream: { remote: string; mergeRef: string } | null
  remotes: Array<{ name: string; fetchUrl: string; pushUrl: string | null; hadEmbeddedCredential?: boolean }>
  trackingCounts: { ahead: number; behind: number } | null
  fetchHeadMtimeMs: number | null
  gitConfigMtimeMs: number | null
  overleafSyncFile: string | null
  review: {
    legacy: boolean
    v2: boolean
    tracked: boolean
    ignored: boolean
    uncommitted: number
  }
  ghPath: string | null
  gitUserName?: string | null
  sshAliases?: Record<string, string>
  remoteBranches?: Record<string, string>
  inMerge?: boolean
  uncommittedCount?: number
}

export type GitSyncAction = 'fetch' | 'ls_remote' | 'pull_ff' | 'merge' | 'push' | 'counts'

export interface GitSyncParams {
  action: GitSyncAction
  remote: string
  branch: string
  targetBranch?: string
  strategy?: 'default' | 'theirs' | 'ours'
  discardDirtyFiles?: string[]
  /** Repo-relative tracked paths to omit when syncing with Overleaf via `.overleafignore`. */
  overleafExclude?: string[]
  credential?: { kind: 'askpass-token'; token: string }
}

export interface GitIgnoreReadResult {
  isGitRepo: boolean
  gitignore: { exists: boolean; text: string }
  local: { exists: boolean; text: string }
  overleaf: { exists: boolean; text: string }
  trackedFiles: string[]
  untrackedFiles: string[]
  uncommittedFiles: string[]
  extraDirs?: string[]
}

export interface GitMergeStateResult {
  inMerge: boolean
  localFiles: string[]
  remoteFiles: string[]
  overlappingFiles: string[]
  dirtyOverlapFiles: string[]
  dirtyOtherFiles: string[]
  conflictFiles: MergeConflictFile[]
}

export interface GitResolveMergeParams {
  action: 'complete' | 'abort'
  resolutions?: Array<{ rel: string; text?: string; pick?: 'ours' | 'theirs' }>
}

export interface GitResolveMergeResult {
  ok: boolean
  conflicts?: string[]
  stderr?: string
}

export interface GitSyncResult {
  ok: boolean
  code: number
  ahead?: number
  behind?: number
  remoteTipKnown?: boolean
  conflicts?: string[]
  stderr?: string
}

export interface GitDiffStatResult {
  numstat: Array<{ rel: string; added: number; deleted: number; binary: boolean }>
  eol: Array<{ rel: string; ratio: number }>
  hunks?: GitDiffFile[]
}

export interface ReviewTreeReadResult {
  legacy: { text: string; sha256: string } | null
  manifest: string | null
  files: Array<{ rel: string; text: string; sha256: string; mtimeMs: number }>
  digest: string
}

export interface ReviewTreeWriteResult {
  ok: boolean
  mtimeMs: number
  conflicts: string[]
}

export interface ReviewMigrateResult {
  dryRun: boolean
  from: 'legacy' | 'none'
  threads: number
  replies: number
  suggestions: number
  backup: string | null
}

export interface GhExecParams {
  action: 'auth_status' | 'api'
  hostname: string
  method?: string
  endpoint?: string
  headers?: Record<string, string>
  bodyJson?: string
  fields?: Record<string, string>
  intFields?: Record<string, number>
}

export interface GhExecResult {
  ok: boolean
  status: number
  headers: Record<string, string>
  body: string
  stderr?: string
}

export interface CollabBackend {
  readonly kind: 'local' | 'ssh'
  readonly projectDir: string
  probe(): Promise<CollabProbe>
  gitSync(params: GitSyncParams): Promise<GitSyncResult>
  gitMergeState?(params: { remote: string; targetBranch: string; overleafExclude?: string[] }): Promise<GitMergeStateResult>
  gitResolveMerge?(params: GitResolveMergeParams): Promise<GitResolveMergeResult>
  gitWorkingChanges?(): Promise<UncommittedFileEntry[]>
  gitCommitFiles?(params: { paths: string[]; message: string }): Promise<{ ok: boolean; commit?: string; stderr?: string }>
  gitIgnoreRead?(): Promise<GitIgnoreReadResult>
  gitIgnoreWrite?(params: { scope: IgnoreScope; text: string }): Promise<{ ok: boolean; stderr?: string }>
  gitUntrackPaths?(params: { paths: string[] }): Promise<{ ok: boolean; stderr?: string }>
  gitDiffStat(params: { base: string; target: string; unified0?: boolean; file?: string }): Promise<GitDiffStatResult>
  gitShowFile(params: { rev: string; rel: string; maxBytes?: number }): Promise<{ found: boolean; text: string; sha256: string }>
  gitCountLinesBatch?(params: { rev: string; rels: string[]; maxBytes?: number }): Promise<Record<string, number>>
  gitFetchCommit(params: { remote: string; oid: string }): Promise<{ ok: boolean; stderr?: string }>
  gitInfoExclude(action: 'add' | 'remove'): Promise<{ ok: boolean; path?: string }>
  gitCommitPaths(message: string): Promise<{ ok: boolean; commit?: string; stderr?: string }>
  gitSetRemoteUrl?(remote: string, cleanUrl: string): Promise<{ ok: boolean; stderr?: string }>
  gitInit?(): Promise<{ ok: boolean; stderr?: string }>
  gitAddOrSetRemote?(remote: string, urlOrId: string): Promise<{ ok: boolean; remoteUrl?: string; stderr?: string }>
  readReviewTree(opts?: { maxFiles?: number; maxBytes?: number }): Promise<ReviewTreeReadResult>
  writeReviewTree(params: {
    writes: Array<{ rel: string; text: string }>
    deletes: string[]
    expect?: Record<string, string>
  }): Promise<ReviewTreeWriteResult>
  migrateReview(dryRun: boolean): Promise<ReviewMigrateResult>
  ghExec?(params: GhExecParams): Promise<GhExecResult>
}

const SAFE_REMOTE_RE = /^[A-Za-z0-9._-]+$/
const SAFE_OID_RE = /^[0-9a-f]{40}$/
const REVIEW_WRITE_REL_RE =
  /^\.lumen-review\/(?:manifest\.json|(?:threads|suggestions)\/[A-Za-z0-9_-]{1,80}\.json|replies\/[A-Za-z0-9_-]{1,80}\/[A-Za-z0-9_-]{1,80}\.json)$/
const MAX_REVIEW_RECORD_BYTES = 256 * 1024
const MAX_REVIEW_FILES = 5000
const MAX_REVIEW_TREE_BYTES = 8 * 1024 * 1024
const MAX_LEGACY_BYTES = 4 * 1024 * 1024

let cachedLocalGitBin: { bin: string; at: number } | null = null
async function getLocalGitBin(): Promise<string> {
  if (cachedLocalGitBin && Date.now() - cachedLocalGitBin.at < 60_000) {
    return cachedLocalGitBin.bin
  }
  const detected = await detectTools().catch(() => null)
  const bin = detected?.tools.git || 'git'
  cachedLocalGitBin = { bin, at: Date.now() }
  return bin
}

export function validateRemoteName(remote: unknown): string {
  if (
    typeof remote !== 'string' ||
    !SAFE_REMOTE_RE.test(remote) ||
    remote === '.' ||
    remote === '..' ||
    remote.includes('..') ||
    remote.startsWith('.') ||
    remote.endsWith('.lock') ||
    remote.startsWith('-')
  ) {
    throw Object.assign(new Error('invalid_params: invalid git remote name'), { code: 'invalid_params' })
  }
  return remote
}

export function normalizeRemoteUrlOrOverleafId(urlOrId: unknown): string {
  if (typeof urlOrId !== 'string') {
    throw Object.assign(new Error('invalid_params: remote URL or Overleaf project ID is required'), {
      code: 'invalid_params'
    })
  }
  const trimmed = urlOrId.trim()
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw Object.assign(new Error('invalid_params: remote URL must not contain whitespace or control characters'), {
      code: 'invalid_params'
    })
  }
  if (/^[0-9a-f]{24}$/i.test(trimmed)) {
    return `https://git.overleaf.com/${trimmed.toLowerCase()}`
  }
  if (!/^https:\/\//i.test(trimmed)) {
    throw Object.assign(new Error('invalid_params: only https:// remote URLs or 24-char Overleaf IDs are allowed'), {
      code: 'invalid_params'
    })
  }
  if (trimmed.includes('@')) {
    throw Object.assign(new Error('invalid_params: remote URL must not contain embedded credentials (@)'), {
      code: 'invalid_params'
    })
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw Object.assign(new Error('invalid_params: malformed https:// remote URL'), { code: 'invalid_params' })
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !parsed.hostname) {
    throw Object.assign(new Error('invalid_params: invalid https:// remote URL'), { code: 'invalid_params' })
  }
  const host = parsed.hostname.toLowerCase()
  if (host === 'www.overleaf.com' || host === 'overleaf.com') {
    const m = /^\/project\/([0-9a-f]{24})(?:\/.*)?$/i.exec(parsed.pathname)
    if (m) return `https://git.overleaf.com/${m[1].toLowerCase()}`
  }
  if (host === 'git.overleaf.com') {
    const m = /^\/([0-9a-f]{24})(?:\.git)?\/?$/i.exec(parsed.pathname)
    if (m) return `https://git.overleaf.com/${m[1].toLowerCase()}`
  }
  return trimmed
}

export function validateOid(oid: unknown): string {
  if (typeof oid !== 'string' || !SAFE_OID_RE.test(oid)) {
    throw Object.assign(new Error('invalid_params: invalid commit oid'), { code: 'invalid_params' })
  }
  return oid
}

function runArgv(
  command: string,
  args: string[],
  {
    cwd,
    env = process.env,
    timeoutMs = 20_000,
    maxOutputBytes = 4 * 1024 * 1024
  }: {
    cwd: string
    env?: NodeJS.ProcessEnv
    timeoutMs?: number
    maxOutputBytes?: number
  }
): Promise<{ code: number; stdout: Buffer; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const outChunks: Buffer[] = []
    let outLen = 0
    let stderr = ''
    let timedOut = false
    child.stdout?.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (outLen + buf.length <= maxOutputBytes) {
        outChunks.push(buf)
        outLen += buf.length
      }
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString('utf8')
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
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: err.message, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, stdout: Buffer.concat(outChunks, outLen), stderr, timedOut })
    })
  })
}

async function validateBranchName(gitBin: string, cwd: string, branch: string): Promise<string> {
  if (typeof branch !== 'string' || !branch || branch.startsWith('-') || /\0|\s/.test(branch)) {
    throw Object.assign(new Error('invalid_params: invalid git branch'), { code: 'invalid_params' })
  }
  const chk = await runArgv(gitBin, ['check-ref-format', '--branch', branch], { cwd, timeoutMs: 5000 })
  if (chk.code !== 0) {
    throw Object.assign(new Error('invalid_params: invalid git branch'), { code: 'invalid_params' })
  }
  return branch
}

function parseRemoteDefaultBranches(
  stdout: string,
  remoteNames: string[],
  localBranch: string | null
): Record<string, string> {
  const sortedRemotes = [...remoteNames].sort((a, b) => b.length - a.length)
  const headTarget = new Map<string, string>()
  const branchesByRemote = new Map<string, string[]>()

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue
    const [refName, symRef = ''] = rawLine.split('\t')
    if (!refName.startsWith('refs/remotes/')) continue
    const rest = refName.slice('refs/remotes/'.length)
    const remote = sortedRemotes.find((r) => rest.startsWith(`${r}/`))
    if (!remote) continue
    const leaf = rest.slice(remote.length + 1)
    if (!leaf) continue
    if (leaf === 'HEAD') {
      const symPrefix = `refs/remotes/${remote}/`
      if (symRef.startsWith(symPrefix)) {
        const target = symRef.slice(symPrefix.length)
        if (target && target !== 'HEAD') headTarget.set(remote, target)
      }
      continue
    }
    const list = branchesByRemote.get(remote) ?? []
    list.push(leaf)
    branchesByRemote.set(remote, list)
  }

  const out: Record<string, string> = {}
  for (const remote of remoteNames) {
    const headBranch = headTarget.get(remote)
    if (headBranch) {
      out[remote] = headBranch
      continue
    }
    const list = branchesByRemote.get(remote) ?? []
    if (list.length === 0) continue
    if (list.length === 1) {
      out[remote] = list[0]
    } else if (localBranch && list.includes(localBranch)) {
      out[remote] = localBranch
    } else if (list.includes('main') && !list.includes('master')) {
      out[remote] = 'main'
    } else if (list.includes('master') && !list.includes('main')) {
      out[remote] = 'master'
    } else if (list.includes('main')) {
      out[remote] = 'main'
    } else {
      out[remote] = list[0]
    }
  }
  return out
}

function assertSafeRepoRel(rel: string): string {
  const norm = rel.replace(/\\/g, '/').replace(/^\/+/, '')
  if (!norm || norm.startsWith('-') || norm.split('/').some((s) => !s || s === '.' || s === '..' || s === '.git')) {
    throw Object.assign(new Error(`invalid_params: unsafe repo path ${rel}`), { code: 'invalid_params' })
  }
  return norm
}

export function normalizeNumstatRenamePath(rawPath: string): string {
  if (!rawPath.includes(' => ')) return rawPath
  const braceM = /^(.*)\{([^{}]*?)\s=>\s([^{}]*?)\}(.*)$/.exec(rawPath)
  if (braceM) {
    const [, prefix, _oldPart, newPart, suffix] = braceM
    const combined = `${prefix}${newPart}${suffix}`.replace(/\/+/g, '/').replace(/^\/+/, '')
    return combined || rawPath
  }
  const idx = rawPath.lastIndexOf(' => ')
  if (idx !== -1) {
    return rawPath.slice(idx + 4)
  }
  return rawPath
}

export function parseNumstatZ(raw: string): Array<{ rel: string; added: number; deleted: number; binary: boolean }> {
  const tokens = raw.split('\0')
  const out: Array<{ rel: string; added: number; deleted: number; binary: boolean }> = []
  let i = 0
  while (i < tokens.length) {
    const rec = tokens[i]
    i += 1
    if (!rec) continue
    const parts = rec.split('\t')
    if (parts.length < 3) continue
    const binary = parts[0] === '-' || parts[1] === '-'
    let rel = parts.slice(2).join('\t')
    if (rel === '') {
      const oldPath = tokens[i] ?? ''
      const newPath = tokens[i + 1] ?? ''
      i += 2
      rel = newPath || oldPath
    } else {
      rel = normalizeNumstatRenamePath(rel)
    }
    if (!rel) continue
    out.push({
      rel,
      added: binary ? 0 : Number.parseInt(parts[0], 10) || 0,
      deleted: binary ? 0 : Number.parseInt(parts[1], 10) || 0,
      binary
    })
  }
  return out
}

function parsePorcelainStatusZ(buf: Buffer): UncommittedFileEntry[] {
  const text = buf.toString('utf8')
  const tokens = text.split('\0')
  const entries: UncommittedFileEntry[] = []
  let i = 0
  while (i < tokens.length) {
    const rec = tokens[i]
    i += 1
    if (!rec || rec.length < 4) continue
    const x = rec[0]
    const y = rec[1]
    const rel = rec.slice(3)
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      // Rename/copy in `-z` format emits the original path as the next NUL-delimited token
      i += 1
    }
    if (!rel) continue
    const isUntracked = x === '?' && y === '?'
    const isDeleted = x === 'D' || y === 'D'
    const isAdded = x === 'A'
    const isRenamed = x === 'R' || y === 'R'
    const status: UncommittedFileEntry['status'] = isUntracked
      ? 'untracked'
      : isDeleted
        ? 'deleted'
        : isRenamed
          ? 'renamed'
          : isAdded
            ? 'added'
            : 'modified'
    entries.push({
      rel,
      status,
      staged: !isUntracked && x !== ' ' && x !== '?',
      unstaged: isUntracked || (y !== ' ' && y !== '?')
    })
  }
  return entries
}

async function resolveLocalRepoRoot(gitBin: string, realRoot: string): Promise<string> {
  const topRes = await runArgv(gitBin, ['-C', realRoot, 'rev-parse', '--show-toplevel'], { cwd: realRoot, timeoutMs: 5000 })
  if (topRes.code !== 0) return realRoot
  return fs.realpath(topRes.stdout.toString('utf8').trim()).catch(() => realRoot)
}

async function resolveGitOidLocal(gitBin: string, repoRoot: string, ref: string): Promise<string | null> {
  const res = await runArgv(gitBin, ['-C', repoRoot, 'rev-parse', '-q', '--verify', ref], {
    cwd: repoRoot,
    timeoutMs: 5000
  })
  if (res.code !== 0) return null
  return res.stdout.toString('utf8').trim() || null
}

async function buildFilteredTreeLocal(
  gitBin: string,
  repoRoot: string,
  excludedPaths: readonly string[]
): Promise<string> {
  const tmpIdx = path.join(os.tmpdir(), `lumen-ol-idx-${process.pid}-${randomBytes(6).toString('hex')}`)
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tmpIdx }
  try {
    const rt = await runArgv(gitBin, ['-C', repoRoot, 'read-tree', 'HEAD'], { cwd: repoRoot, env, timeoutMs: 15_000 })
    if (rt.code !== 0) throw new Error(rt.stderr.trim() || 'git read-tree failed')
    const safePaths = excludedPaths.map((p) => assertSafeRepoRel(p))
    for (let i = 0; i < safePaths.length; i += 200) {
      const chunk = safePaths.slice(i, i + 200)
      const rm = await runArgv(gitBin, ['-C', repoRoot, 'rm', '--cached', '--ignore-unmatch', '-q', '--', ...chunk], {
        cwd: repoRoot,
        env,
        timeoutMs: 15_000
      })
      if (rm.code !== 0) throw new Error(rm.stderr.trim() || 'git rm --cached failed')
    }
    const wt = await runArgv(gitBin, ['-C', repoRoot, 'write-tree'], { cwd: repoRoot, env, timeoutMs: 15_000 })
    if (wt.code !== 0) throw new Error(wt.stderr.trim() || 'git write-tree failed')
    const tree = wt.stdout.toString('utf8').trim()
    if (!tree) throw new Error('git write-tree returned empty OID')
    return tree
  } finally {
    await fs.rm(tmpIdx, { force: true }).catch(() => undefined)
  }
}

async function countAheadBehindWithMirrorLocal(
  gitBin: string,
  repoRoot: string,
  remote: string,
  targetBranch: string,
  excludedPaths?: readonly string[]
): Promise<{ ahead: number; behind: number; remoteTipKnown: boolean }> {
  const baseRef = `refs/lumen/overleaf-base/${remote}`
  const localRef = `refs/lumen/overleaf-local/${remote}`
  const baseOid = await resolveGitOidLocal(gitBin, repoRoot, baseRef)
  if (!baseOid) {
    return countAheadBehindLocal(gitBin, repoRoot, remote, targetBranch)
  }
  const remoteOid =
    (await resolveGitOidLocal(gitBin, repoRoot, `refs/remotes/${remote}/${targetBranch}`)) ??
    (await resolveGitOidLocal(gitBin, repoRoot, `refs/remotes/${remote}/HEAD`))
  let behind = 0
  if (remoteOid && remoteOid !== baseOid) {
    const bRes = await runArgv(gitBin, ['-C', repoRoot, 'rev-list', '--count', `${baseOid}..${remoteOid}`], {
      cwd: repoRoot,
      timeoutMs: 8000
    })
    if (bRes.code === 0) behind = Number.parseInt(bRes.stdout.toString('utf8').trim(), 10) || 0
  }

  let ahead = 0
  try {
    const baseTree = await resolveGitOidLocal(gitBin, repoRoot, `${baseOid}^{tree}`)
    const curFilteredTree = await buildFilteredTreeLocal(gitBin, repoRoot, excludedPaths ?? [])
    if (baseTree && curFilteredTree !== baseTree) {
      const localOid = await resolveGitOidLocal(gitBin, repoRoot, localRef)
      if (localOid) {
        const aRes = await runArgv(gitBin, ['-C', repoRoot, 'rev-list', '--count', `${localOid}..HEAD`], {
          cwd: repoRoot,
          timeoutMs: 8000
        })
        ahead = Math.max(1, Number.parseInt(aRes.stdout.toString('utf8').trim(), 10) || 1)
      } else {
        ahead = 1
      }
    }
  } catch {
    ahead = 0
  }
  return { ahead, behind, remoteTipKnown: Boolean(remoteOid) }
}

async function countAheadBehindLocal(
  gitBin: string,
  realRoot: string,
  remote: string,
  branch: string
): Promise<{ ahead: number; behind: number; remoteTipKnown: boolean }> {
  const candidates = [...new Set([`${remote}/${branch}`, `${remote}/HEAD`, `${remote}/main`, `${remote}/master`])]
  for (const ref of candidates) {
    const res = await runArgv(gitBin, ['-C', realRoot, 'rev-list', '--left-right', '--count', `HEAD...${ref}`], {
      cwd: realRoot,
      timeoutMs: 8000
    })
    if (res.code === 0) {
      const parts = res.stdout.toString('utf8').trim().split(/\s+/)
      if (parts.length >= 2) {
        return {
          ahead: Number.parseInt(parts[0], 10) || 0,
          behind: Number.parseInt(parts[1], 10) || 0,
          remoteTipKnown: true
        }
      }
    }
  }
  return { ahead: 0, behind: 0, remoteTipKnown: false }
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

async function resolveContainedReviewPath(
  realRoot: string,
  rel: string,
  { createParents }: { createParents: boolean }
): Promise<string> {
  if (!REVIEW_WRITE_REL_RE.test(rel)) {
    throw Object.assign(new Error(`not_permitted: invalid review path ${rel}`), { code: 'not_permitted' })
  }
  const segments = rel.split('/')
  let curDir = realRoot
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]
    const nextDir = path.join(curDir, seg)
    const st = await fs.lstat(nextDir).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null
      throw err
    })
    if (st === null) {
      if (!createParents) {
        const curReal = await fs.realpath(curDir).catch(() => null)
        if (!curReal || !isInside(realRoot, curReal)) {
          throw Object.assign(new Error('not_permitted: review path escaped workspace root'), { code: 'not_permitted' })
        }
        return path.join(curReal, ...segments.slice(i))
      }
      await fs.mkdir(nextDir).catch(async (err: NodeJS.ErrnoException) => {
        if (err?.code !== 'EEXIST') throw err
      })
      const createdSt = await fs.lstat(nextDir)
      if (createdSt.isSymbolicLink() || !createdSt.isDirectory()) {
        throw Object.assign(new Error('not_permitted: symlink or non-directory in review path'), {
          code: 'not_permitted'
        })
      }
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw Object.assign(new Error('not_permitted: symlink or non-directory in review path'), {
        code: 'not_permitted'
      })
    }
    const nextReal = await fs.realpath(nextDir)
    if (!isInside(realRoot, nextReal)) {
      throw Object.assign(new Error('not_permitted: review path escaped workspace root'), { code: 'not_permitted' })
    }
    curDir = nextReal
  }

  const leaf = segments[segments.length - 1]
  const target = path.join(curDir, leaf)
  const leafSt = await fs.lstat(target).catch((err: NodeJS.ErrnoException) => {
    if (err?.code === 'ENOENT') return null
    throw err
  })
  if (leafSt !== null) {
    if (leafSt.isSymbolicLink() || !leafSt.isFile()) {
      throw Object.assign(new Error('not_permitted: symlink or non-file in review target'), {
        code: 'not_permitted'
      })
    }
    const leafReal = await fs.realpath(target)
    if (!isInside(realRoot, leafReal)) {
      throw Object.assign(new Error('not_permitted: review target escaped workspace root'), { code: 'not_permitted' })
    }
    return leafReal
  }
  return target
}

async function atomicWriteLocal(
  target: string,
  text: string,
  realRoot?: string,
  { maxBytes = MAX_REVIEW_RECORD_BYTES }: { maxBytes?: number } = {}
): Promise<number> {
  const raw = Buffer.from(text, 'utf8')
  if (raw.length > maxBytes) {
    throw Object.assign(new Error(`too_large: write exceeds ${maxBytes} bytes`), { code: 'too_large' })
  }
  if (raw.includes(0)) {
    throw Object.assign(new Error('invalid_params: binary data not allowed'), { code: 'invalid_params' })
  }
  const parent = path.dirname(target)
  await fs.mkdir(parent, { recursive: true })
  if (realRoot) {
    const pSt = await fs.lstat(parent).catch(() => null)
    const pReal = await fs.realpath(parent).catch(() => null)
    if (!pSt || pSt.isSymbolicLink() || !pSt.isDirectory() || !pReal || !isInside(realRoot, pReal)) {
      throw Object.assign(new Error('not_permitted: parent path escaped workspace root'), { code: 'not_permitted' })
    }
    const tSt = await fs.lstat(target).catch(() => null)
    if (tSt && tSt.isSymbolicLink()) {
      throw Object.assign(new Error('not_permitted: symlink review target'), { code: 'not_permitted' })
    }
  }
  const tmp = path.join(parent, `.${path.basename(target)}.tmp.${process.pid}.${Date.now()}.${randomBytes(6).toString('hex')}`)
  const handle = await fs.open(tmp, 'wx', 0o644)
  try {
    await handle.writeFile(raw)
    await handle.sync()
    await handle.close()
  } catch (err) {
    await handle.close().catch(() => {})
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
  try {
    await fs.rename(tmp, target)
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
  const st = await fs.stat(target).catch(() => null)
  return st?.mtimeMs ?? Date.now()
}

const REVIEW_LOCK_TIMEOUT_MS = 5000
const REVIEW_LOCK_STALE_MS = 30_000

export async function withLocalReviewWriteLock<T>(realRoot: string, fn: () => Promise<T>): Promise<T> {
  const lockDir = path.join(os.tmpdir(), 'lumen-review-locks')
  await fs.mkdir(lockDir, { recursive: true })
  const lockPath = path.join(lockDir, `${sha256Hex(realRoot)}.lock`)
  const deadline = Date.now() + REVIEW_LOCK_TIMEOUT_MS
  let acquired = false

  try {
    while (true) {
      try {
        const handle = await fs.open(lockPath, 'wx', 0o600)
        acquired = true
        try {
          await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8')
        } finally {
          await handle.close().catch(() => {})
        }
        break
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code
        if (code !== 'EEXIST') throw err

        const raw = await fs.readFile(lockPath, 'utf8').catch(() => null)
        let pid: number | null = null
        let at: number | null = null
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as { pid?: unknown; at?: unknown }
            if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
              pid = parsed.pid
            }
            if (typeof parsed.at === 'number' && Number.isFinite(parsed.at)) {
              at = parsed.at
            }
          } catch {
            // ignore partial/malformed lock JSON
          }
        }
        const st = pid === null || at === null ? await fs.stat(lockPath).catch(() => null) : null
        if (raw === null && st === null && Date.now() < deadline) {
          continue
        }
        const lockAt = at ?? st?.mtimeMs
        if (pid === null) {
          if (st && Date.now() - st.mtimeMs > REVIEW_LOCK_STALE_MS) {
            await fs.unlink(lockPath).catch(() => {})
            if (Date.now() < deadline) continue
          }
        } else if (typeof lockAt === 'number' && Date.now() - lockAt > REVIEW_LOCK_STALE_MS) {
          let dead = false
          try {
            process.kill(pid, 0)
          } catch (killErr) {
            if ((killErr as NodeJS.ErrnoException)?.code === 'ESRCH') {
              dead = true
            }
          }
          if (dead) {
            await fs.unlink(lockPath).catch(() => {})
            if (Date.now() < deadline) continue
          }
        }

        if (Date.now() >= deadline) {
          throw Object.assign(new Error('lock_timeout: timed out waiting for .lumen-review write lock'), {
            code: 'lock_timeout'
          })
        }
        const jitterMs = 15 + Math.floor(Math.random() * 21)
        await new Promise((resolve) => setTimeout(resolve, jitterMs))
      }
    }

    return await fn()
  } finally {
    if (acquired) {
      await fs.unlink(lockPath).catch(() => {})
    }
  }
}

function fieldAfterNSpaces(line: string, n: number): string {
  let pos = 0
  for (let count = 0; count < n; count += 1) {
    const idx = line.indexOf(' ', pos)
    if (idx === -1) return ''
    pos = idx + 1
  }
  return line.slice(pos)
}

function parsePorcelainV2BranchZ(buf: Buffer): {
  head: string | null
  branch: string | null
  ab: { ahead: number; behind: number } | null
  uncommittedCount: number
  reviewUncommitted: number
} {
  const tokens = buf.toString('utf8').split('\0')
  let head: string | null = null
  let branch: string | null = null
  let ab: { ahead: number; behind: number } | null = null
  let uncommittedCount = 0
  let reviewUncommitted = 0

  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i]
    i += 1
    if (!tok) continue
    if (tok.startsWith('# ')) {
      if (tok.startsWith('# branch.oid ')) {
        const oid = tok.slice('# branch.oid '.length).trim()
        head = oid && oid !== '(initial)' ? oid : null
      } else if (tok.startsWith('# branch.head ')) {
        const br = tok.slice('# branch.head '.length).trim()
        branch = br && br !== '(detached)' ? br : null
      } else if (tok.startsWith('# branch.ab ')) {
        const m = /^\+(\d+)\s+-(\d+)$/.exec(tok.slice('# branch.ab '.length).trim())
        if (m) {
          ab = { ahead: Number.parseInt(m[1], 10) || 0, behind: Number.parseInt(m[2], 10) || 0 }
        }
      }
      continue
    }

    let rel = ''
    if (tok.startsWith('1 ')) {
      rel = fieldAfterNSpaces(tok, 8)
    } else if (tok.startsWith('2 ')) {
      rel = fieldAfterNSpaces(tok, 9)
      i += 1
    } else if (tok.startsWith('u ')) {
      rel = fieldAfterNSpaces(tok, 10)
    } else if (tok.startsWith('? ')) {
      rel = tok.slice(2)
    } else {
      continue
    }

    if (!rel) continue
    uncommittedCount += 1
    if (
      rel === '.lumen-review.json' ||
      rel === '.lumen-review' ||
      rel === '.lumen-review/' ||
      rel.startsWith('.lumen-review/')
    ) {
      reviewUncommitted += 1
    }
  }

  return { head, branch, ab, uncommittedCount, reviewUncommitted }
}

export class LocalCollabBackend implements CollabBackend {
  readonly kind = 'local' as const
  readonly projectDir: string

  constructor(projectDir: string) {
    this.projectDir = projectDir
  }

  async probe(): Promise<CollabProbe> {
    const realRoot = await fs.realpath(this.projectDir).catch(() => this.projectDir)
    const gitBin = await getLocalGitBin()

    const [
      overleafSyncFile,
      revLegacy,
      revV2,
      rpRes,
      statusV2Res,
      cfgRes,
      remoteRefsRes,
      lsRes,
      ignRes
    ] = await Promise.all([
      fs
        .readFile(path.join(realRoot, '.overleaf-sync'), 'utf8')
        .then((s) => s.slice(0, 64 * 1024))
        .catch(() => null),
      fs
        .stat(path.join(realRoot, '.lumen-review.json'))
        .then((s) => s.isFile())
        .catch(() => false),
      fs
        .stat(path.join(realRoot, '.lumen-review', 'manifest.json'))
        .then((s) => s.isFile())
        .catch(() => false),
      runArgv(gitBin, ['-C', realRoot, 'rev-parse', '--show-toplevel', '--git-dir'], {
        cwd: realRoot,
        timeoutMs: 6000
      }),
      runArgv(gitBin, ['-C', realRoot, 'status', '--porcelain=v2', '--branch', '-z'], {
        cwd: realRoot,
        timeoutMs: 6000
      }),
      runArgv(
        gitBin,
        ['-C', realRoot, 'config', '--get-regexp', '^(remote\\..*\\.(url|pushurl)|branch\\..*\\.(remote|merge)|user\\.name)$'],
        { cwd: realRoot, timeoutMs: 6000 }
      ),
      runArgv(gitBin, ['-C', realRoot, 'for-each-ref', '--format=%(refname)%09%(symref)', 'refs/remotes'], {
        cwd: realRoot,
        timeoutMs: 5000
      }),
      runArgv(gitBin, ['-C', realRoot, 'ls-files', '--', '.lumen-review', '.lumen-review.json'], {
        cwd: realRoot,
        timeoutMs: 5000
      }),
      runArgv(gitBin, ['-C', realRoot, 'check-ignore', '-q', '.lumen-review/manifest.json'], {
        cwd: realRoot,
        timeoutMs: 5000
      })
    ])

    if (rpRes.code !== 0) {
      return {
        isGitRepo: false,
        topLevel: null,
        projectRelToTop: '',
        branch: null,
        head: null,
        upstream: null,
        remotes: [],
        trackingCounts: null,
        fetchHeadMtimeMs: null,
        gitConfigMtimeMs: null,
        overleafSyncFile,
        review: { legacy: revLegacy, v2: revV2, tracked: false, ignored: false, uncommitted: 0 },
        ghPath: null,
        gitUserName: null,
        sshAliases: {}
      }
    }

    const rpLines = rpRes.stdout.toString('utf8').split(/\r?\n/)
    const topLevel = rpLines[0]?.trim() || realRoot
    const gitDirRaw = rpLines[1]?.trim() || '.git'

    const parsedV2 =
      statusV2Res.code === 0
        ? parsePorcelainV2BranchZ(statusV2Res.stdout)
        : { head: null, branch: null, ab: null, uncommittedCount: 0, reviewUncommitted: 0 }
    const head = parsedV2.head
    const branch = parsedV2.branch

    const realTop = await fs.realpath(topLevel).catch(() => topLevel)
    const relToTop = path.relative(realTop, realRoot).split(path.sep).join('/')
    const projectRelToTop = relToTop === '.' ? '' : relToTop
    const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(realRoot, gitDirRaw)

    const remotesMap = new Map<
      string,
      { name: string; fetchUrl: string; pushUrl: string | null; hadEmbeddedCredential?: boolean }
    >()
    const branchCfg = new Map<string, { remote?: string; merge?: string }>()
    let gitUserName: string | null = null

    for (const line of cfgRes.stdout.toString('utf8').split(/\r?\n/)) {
      const idx = line.search(/\s/)
      if (idx === -1) continue
      const k = line.slice(0, idx)
      const v = line.slice(idx).trim()
      if (k === 'user.name') {
        gitUserName = v || null
        continue
      }
      const rm = /^remote\.([^.]+)\.(url|pushurl)$/.exec(k)
      if (rm) {
        const [, rname, rfield] = rm
        let ent = remotesMap.get(rname)
        if (!ent) {
          ent = { name: rname, fetchUrl: '', pushUrl: null }
          remotesMap.set(rname, ent)
        }
        const { displayUrl, hadEmbeddedCredential } = redactUrl(v)
        if (hadEmbeddedCredential) ent.hadEmbeddedCredential = true
        if (rfield === 'url') ent.fetchUrl = displayUrl
        else ent.pushUrl = displayUrl
        continue
      }
      const bm = /^branch\.(.+)\.(remote|merge)$/.exec(k)
      if (bm) {
        const [, bname, bfield] = bm
        const ent = branchCfg.get(bname) ?? {}
        if (bfield === 'remote') ent.remote = v
        else ent.merge = v
        branchCfg.set(bname, ent)
      }
    }

    const remotes = [...remotesMap.values()].map((ent) => ({
      ...ent,
      fetchUrl: ent.fetchUrl || ent.pushUrl || ''
    }))

    const upstream =
      branch && branchCfg.get(branch)?.remote && branchCfg.get(branch)?.merge
        ? { remote: branchCfg.get(branch)!.remote!, mergeRef: branchCfg.get(branch)!.merge! }
        : null

    const aliasCandidates = new Set<string>()
    for (const r of remotes) {
      for (const u of [r.fetchUrl, r.pushUrl]) {
        if (!u) continue
        const cand = extractSshAliasCandidate(u)
        if (cand) aliasCandidates.add(cand)
      }
    }

    const [
      fetchHeadMtimeMs,
      gitConfigMtimeMs,
      mergeHeadExists,
      cherryPickHeadExists,
      aliasEntries
    ] = await Promise.all([
      fs
        .stat(path.join(gitDir, 'FETCH_HEAD'))
        .then((s) => s.mtimeMs)
        .catch(() => null),
      fs
        .stat(path.join(gitDir, 'config'))
        .then((s) => s.mtimeMs)
        .catch(() => null),
      fs
        .stat(path.join(gitDir, 'MERGE_HEAD'))
        .then(() => true)
        .catch(() => false),
      fs
        .stat(path.join(gitDir, 'CHERRY_PICK_HEAD'))
        .then(() => true)
        .catch(() => false),
      aliasCandidates.size > 0
        ? Promise.all([...aliasCandidates].map(async (alias) => [alias, await resolveSshAlias(alias)] as const))
        : Promise.resolve([] as Array<readonly [string, string | null]>)
    ])

    const trackingCounts = head && upstream ? parsedV2.ab : null
    const remoteBranches =
      remoteRefsRes.code === 0
        ? parseRemoteDefaultBranches(
            remoteRefsRes.stdout.toString('utf8'),
            remotes.map((r) => r.name),
            branch
          )
        : {}

    const sshAliases: Record<string, string> = {}
    for (const [alias, host] of aliasEntries) {
      if (host) sshAliases[alias] = host
    }

    const tracked = lsRes.code === 0 && lsRes.stdout.toString('utf8').trim().length > 0
    const ignored = ignRes.code === 0
    const uncommitted = parsedV2.reviewUncommitted
    const inMerge = mergeHeadExists || cherryPickHeadExists
    const uncommittedCount = parsedV2.uncommittedCount

    return {
      isGitRepo: true,
      topLevel,
      projectRelToTop,
      branch,
      head,
      upstream,
      remotes,
      trackingCounts,
      fetchHeadMtimeMs,
      gitConfigMtimeMs,
      overleafSyncFile,
      review: { legacy: revLegacy, v2: revV2, tracked, ignored, uncommitted },
      ghPath: null,
      gitUserName,
      sshAliases,
      remoteBranches,
      ...(inMerge ? { inMerge: true } : {}),
      uncommittedCount
    }
  }

  async gitSync(params: GitSyncParams): Promise<GitSyncResult> {
    const realRoot = await fs.realpath(this.projectDir)
    const gitBin = await getLocalGitBin()
    const remote = validateRemoteName(params.remote)
    const branch = await validateBranchName(gitBin, realRoot, params.branch || 'master')
    const targetBranch = await validateBranchName(gitBin, realRoot, params.targetBranch || branch)

    const repoRoot = await resolveLocalRepoRoot(gitBin, realRoot)
    const excluded = params.overleafExclude ?? []
    const baseRef = `refs/lumen/overleaf-base/${remote}`
    const localRef = `refs/lumen/overleaf-local/${remote}`
    const pendingRef = `refs/lumen/overleaf-pending/${remote}`

    if (params.action === 'counts') {
      const counts = await countAheadBehindWithMirrorLocal(gitBin, repoRoot, remote, targetBranch, excluded)
      return { ok: true, code: 0, ...counts }
    }

    const runGit = async (args: string[], timeoutMs = 30_000) => {
      if (params.credential?.kind === 'askpass-token' && params.credential.token) {
        return withAskpass(params.credential.token, ({ env, gitPrefixArgs }) =>
          runArgv(gitBin, [...gitPrefixArgs, '-C', realRoot, ...args], { cwd: realRoot, env, timeoutMs })
        )
      }
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never',
        SSH_ASKPASS_REQUIRE: 'never'
      }
      return runArgv(gitBin, ['-c', 'credential.helper=', '-C', realRoot, ...args], {
        cwd: realRoot,
        env,
        timeoutMs
      })
    }

    const tok = params.credential?.kind === 'askpass-token' ? params.credential.token : undefined
    if (params.action === 'ls_remote') {
      const res = await runGit(['ls-remote', '--heads', '--', remote], 25_000)
      return { ok: res.code === 0, code: res.code, stderr: redact(res.stderr, [tok]) }
    }
    if (params.action === 'fetch') {
      const res = await runGit(['fetch', '--prune', '--', remote], 30_000)
      const counts =
        res.code === 0
          ? await countAheadBehindWithMirrorLocal(gitBin, repoRoot, remote, targetBranch, excluded)
          : { ahead: 0, behind: 0 }
      return { ok: res.code === 0, code: res.code, ...counts, stderr: redact(res.stderr, [tok]) }
    }

    const mirrorBaseOid = await resolveGitOidLocal(gitBin, repoRoot, baseRef)

    if (params.action === 'pull_ff') {
      if (mirrorBaseOid) {
        const fetchRes = await runGit(['fetch', '--prune', '--', remote], 30_000)
        if (fetchRes.code !== 0) {
          return { ok: false, code: fetchRes.code, stderr: redact(fetchRes.stderr, [tok]) }
        }
        const remoteTip = await resolveGitOidLocal(gitBin, repoRoot, `refs/remotes/${remote}/${targetBranch}`)
        if (!remoteTip || remoteTip === mirrorBaseOid) {
          const counts = await countAheadBehindWithMirrorLocal(gitBin, repoRoot, remote, targetBranch, excluded)
          return { ok: true, code: 0, ...counts }
        }
        const preCounts = await countAheadBehindWithMirrorLocal(gitBin, repoRoot, remote, targetBranch, excluded)
        if (preCounts.ahead > 0 && preCounts.behind > 0) {
          return { ok: false, code: 1, ...preCounts, stderr: 'Not possible to fast-forward, aborting.' }
        }
        const [baseTree, tipTree] = await Promise.all([
          resolveGitOidLocal(gitBin, repoRoot, `${mirrorBaseOid}^{tree}`),
          resolveGitOidLocal(gitBin, repoRoot, `${remoteTip}^{tree}`)
        ])
        if (baseTree && tipTree && baseTree === tipTree) {
          await runArgv(gitBin, ['-C', repoRoot, 'update-ref', baseRef, remoteTip], { cwd: repoRoot, timeoutMs: 5000 })
          const counts = await countAheadBehindWithMirrorLocal(gitBin, repoRoot, remote, targetBranch, excluded)
          return { ok: true, code: 0, ...counts }
        }
        if (!tipTree) {
          return { ok: false, code: 1, stderr: `Could not read tree for ${remote}/${targetBranch}` }
        }
        const synthRes = await runArgv(
          gitBin,
          ['-C', repoRoot, 'commit-tree', tipTree, '-p', mirrorBaseOid, '-m', 'Update from Overleaf'],
          { cwd: repoRoot, timeoutMs: 10_000 }
        )
        if (synthRes.code !== 0) return { ok: false, code: synthRes.code, stderr: synthRes.stderr.trim() }
        const synthOid = synthRes.stdout.toString('utf8').trim()
        await runArgv(gitBin, ['-C', repoRoot, 'update-ref', pendingRef, remoteTip], { cwd: repoRoot, timeoutMs: 5000 })
        const cp = await runGit(['cherry-pick', synthOid], 45_000)
        if (cp.code === 0) {
          const newHead = await resolveGitOidLocal(gitBin, repoRoot, 'HEAD')
          await runArgv(gitBin, ['-C', repoRoot, 'update-ref', baseRef, remoteTip], { cwd: repoRoot, timeoutMs: 5000 })
          if (newHead) {
            await runArgv(gitBin, ['-C', repoRoot, 'update-ref', localRef, newHead], { cwd: repoRoot, timeoutMs: 5000 })
          }
          await runArgv(gitBin, ['-C', repoRoot, 'update-ref', '-d', pendingRef], { cwd: repoRoot, timeoutMs: 5000 })
        }
        let conflicts: string[] = []
        if (cp.code !== 0) {
          const cf = await runArgv(gitBin, ['-C', repoRoot, '-c', 'core.quotepath=false', 'diff', '--name-only', '-z', '--diff-filter=U'], {
            cwd: repoRoot,
            timeoutMs: 10_000
          })
          conflicts = cf.stdout.toString('utf8').split('\0').filter(Boolean)
          if (conflicts.length === 0) {
            await runArgv(gitBin, ['-C', repoRoot, 'update-ref', '-d', pendingRef], { cwd: repoRoot, timeoutMs: 5000 })
          }
        }
        const counts = await countAheadBehindWithMirrorLocal(gitBin, repoRoot, remote, targetBranch, excluded)
        return { ok: cp.code === 0, code: cp.code, ...counts, conflicts, stderr: redact(cp.stderr, [tok]) }
      }

      const res = await runGit(['pull', '--ff-only', '--', remote, targetBranch], 45_000)
      const counts = await countAheadBehindLocal(gitBin, repoRoot, remote, targetBranch)
      return { ok: res.code === 0, code: res.code, ...counts, stderr: redact(res.stderr, [tok]) }
    }

    if (params.action === 'merge') {
      if (params.discardDirtyFiles && params.discardDirtyFiles.length > 0) {
        const cleanPaths = params.discardDirtyFiles.map((rel) => assertSafeRepoRel(rel))
        const co = await runGit(['checkout', '--', ...cleanPaths], 20_000)
        if (co.code !== 0) {
          return { ok: false, code: co.code, stderr: redact(co.stderr || 'Failed to discard overlapping local changes', [tok]) }
        }
      }

      if (mirrorBaseOid) {
        const remoteTip = await resolveGitOidLocal(gitBin, repoRoot, `refs/remotes/${remote}/${targetBranch}`)
        if (!remoteTip || remoteTip === mirrorBaseOid) {
          const counts = await countAheadBehindWithMirrorLocal(gitBin, repoRoot, remote, targetBranch, excluded)
          return { ok: true, code: 0, ...counts }
        }
        const [baseTree, tipTree] = await Promise.all([
          resolveGitOidLocal(gitBin, repoRoot, `${mirrorBaseOid}^{tree}`),
          resolveGitOidLocal(gitBin, repoRoot, `${remoteTip}^{tree}`)
        ])
        if (baseTree && tipTree && baseTree === tipTree) {
          await runArgv(gitBin, ['-C', repoRoot, 'update-ref', baseRef, remoteTip], { cwd: repoRoot, timeoutMs: 5000 })
          const counts = await countAheadBehindWithMirrorLocal(gitBin, repoRoot, remote, targetBranch, excluded)
          return { ok: true, code: 0, ...counts }
        }
        if (!tipTree) {
          return { ok: false, code: 1, stderr: `Could not read tree for ${remote}/${targetBranch}` }
        }
        const synthRes = await runArgv(
          gitBin,
          ['-C', repoRoot, 'commit-tree', tipTree, '-p', mirrorBaseOid, '-m', 'Merge updates from Overleaf'],
          { cwd: repoRoot, timeoutMs: 10_000 }
        )
        if (synthRes.code !== 0) return { ok: false, code: synthRes.code, stderr: synthRes.stderr.trim() }
        const synthOid = synthRes.stdout.toString('utf8').trim()
        await runArgv(gitBin, ['-C', repoRoot, 'update-ref', pendingRef, remoteTip], { cwd: repoRoot, timeoutMs: 5000 })
        const cpArgs = ['cherry-pick']
        if (params.strategy === 'theirs') cpArgs.push('-X', 'theirs')
        else if (params.strategy === 'ours') cpArgs.push('-X', 'ours')
        cpArgs.push(synthOid)
        const cp = await runGit(cpArgs, 45_000)
        if (cp.code === 0) {
          const newHead = await resolveGitOidLocal(gitBin, repoRoot, 'HEAD')
          await runArgv(gitBin, ['-C', repoRoot, 'update-ref', baseRef, remoteTip], { cwd: repoRoot, timeoutMs: 5000 })
          if (newHead) {
            await runArgv(gitBin, ['-C', repoRoot, 'update-ref', localRef, newHead], { cwd: repoRoot, timeoutMs: 5000 })
          }
          await runArgv(gitBin, ['-C', repoRoot, 'update-ref', '-d', pendingRef], { cwd: repoRoot, timeoutMs: 5000 })
        }
        let conflicts: string[] = []
        if (cp.code !== 0) {
          const cf = await runArgv(gitBin, ['-C', repoRoot, '-c', 'core.quotepath=false', 'diff', '--name-only', '-z', '--diff-filter=U'], {
            cwd: repoRoot,
            timeoutMs: 10_000
          })
          conflicts = cf.stdout.toString('utf8').split('\0').filter(Boolean)
          if (conflicts.length === 0) {
            await runArgv(gitBin, ['-C', repoRoot, 'update-ref', '-d', pendingRef], { cwd: repoRoot, timeoutMs: 5000 })
          }
        }
        const counts = await countAheadBehindWithMirrorLocal(gitBin, repoRoot, remote, targetBranch, excluded)
        return { ok: cp.code === 0, code: cp.code, ...counts, conflicts, stderr: redact(cp.stderr, [tok]) }
      }

      const mergeArgs = ['merge', '--no-edit']
      if (params.strategy === 'theirs') mergeArgs.push('-X', 'theirs')
      else if (params.strategy === 'ours') mergeArgs.push('-X', 'ours')
      mergeArgs.push('--', `${remote}/${targetBranch}`)
      const res = await runGit(mergeArgs, 45_000)
      let conflicts: string[] = []
      if (res.code !== 0) {
        const cf = await runArgv(gitBin, ['-C', repoRoot, '-c', 'core.quotepath=false', 'diff', '--name-only', '-z', '--diff-filter=U'], {
          cwd: repoRoot,
          timeoutMs: 10_000
        })
        conflicts = cf.stdout
          .toString('utf8')
          .split('\0')
          .filter(Boolean)
      }
      const counts = await countAheadBehindLocal(gitBin, repoRoot, remote, targetBranch)
      return { ok: res.code === 0, code: res.code, ...counts, conflicts, stderr: redact(res.stderr, [tok]) }
    }

    if (params.action === 'push') {
      const useFiltered = excluded.length > 0 || Boolean(mirrorBaseOid)
      if (useFiltered) {
        try {
          const headOid = await resolveGitOidLocal(gitBin, repoRoot, 'HEAD')
          if (!headOid) return { ok: false, code: 1, stderr: 'No commits to push yet.' }
          const filteredTree = await buildFilteredTreeLocal(gitBin, repoRoot, excluded)
          let remoteTip = await resolveGitOidLocal(gitBin, repoRoot, `refs/remotes/${remote}/${targetBranch}`)
          if (!remoteTip) {
            const fetchRes = await runGit(['fetch', '--prune', '--', remote], 30_000)
            if (fetchRes.code !== 0) {
              return {
                ok: false,
                code: fetchRes.code || 1,
                stderr: redact(fetchRes.stderr || `Fetch from ${remote} failed before filtered Overleaf push.`, [tok])
              }
            }
            remoteTip = await resolveGitOidLocal(gitBin, repoRoot, `refs/remotes/${remote}/${targetBranch}`)
            if (!remoteTip) {
              const lsRes = await runGit(['ls-remote', '--heads', '--', remote], 25_000)
              if (lsRes.code !== 0 || lsRes.stdout.toString('utf8').trim().length > 0) {
                return {
                  ok: false,
                  code: 1,
                  stderr: `Remote tip for ${remote}/${targetBranch} is unknown; fetch or pull from ${remote} first.`
                }
              }
            }
          }
          if (remoteTip) {
            const remoteTree = await resolveGitOidLocal(gitBin, repoRoot, `${remoteTip}^{tree}`)
            if (remoteTree && remoteTree === filteredTree) {
              await runArgv(gitBin, ['-C', repoRoot, 'update-ref', baseRef, remoteTip], { cwd: repoRoot, timeoutMs: 5000 })
              await runArgv(gitBin, ['-C', repoRoot, 'update-ref', localRef, headOid], { cwd: repoRoot, timeoutMs: 5000 })
              return { ok: true, code: 0, ahead: 0, behind: 0 }
            }
            if (!mirrorBaseOid) {
              const ancRes = await runArgv(gitBin, ['-C', repoRoot, 'merge-base', '--is-ancestor', remoteTip, 'HEAD'], {
                cwd: repoRoot,
                timeoutMs: 5000
              })
              if (ancRes.code !== 0) {
                return {
                  ok: false,
                  code: 1,
                  behind: 1,
                  stderr: `Remote ${remote}/${targetBranch} has commits not in your branch. Pull or merge first.`
                }
              }
            }
          }
          const msgRes = await runArgv(gitBin, ['-C', repoRoot, 'log', '-1', '--format=%B', 'HEAD'], {
            cwd: repoRoot,
            timeoutMs: 5000
          })
          const commitMsg = msgRes.code === 0 && msgRes.stdout.toString('utf8').trim() ? msgRes.stdout.toString('utf8').trim() : 'Update from Lumen TeX'
          const ctArgs = ['-C', repoRoot, 'commit-tree', filteredTree]
          if (remoteTip) ctArgs.push('-p', remoteTip)
          ctArgs.push('-m', commitMsg)
          const ctRes = await runArgv(gitBin, ctArgs, { cwd: repoRoot, timeoutMs: 10_000 })
          if (ctRes.code !== 0) {
            return { ok: false, code: ctRes.code, stderr: ctRes.stderr.trim() || 'git commit-tree failed' }
          }
          const filteredCommit = ctRes.stdout.toString('utf8').trim()
          const pushRes = await runGit(['push', '--', remote, `${filteredCommit}:refs/heads/${targetBranch}`], 45_000)
          if (pushRes.code === 0) {
            await runArgv(gitBin, ['-C', repoRoot, 'update-ref', `refs/remotes/${remote}/${targetBranch}`, filteredCommit], {
              cwd: repoRoot,
              timeoutMs: 5000
            })
            await runArgv(gitBin, ['-C', repoRoot, 'update-ref', baseRef, filteredCommit], { cwd: repoRoot, timeoutMs: 5000 })
            await runArgv(gitBin, ['-C', repoRoot, 'update-ref', localRef, headOid], { cwd: repoRoot, timeoutMs: 5000 })
          }
          const counts = await countAheadBehindWithMirrorLocal(gitBin, repoRoot, remote, targetBranch, excluded)
          return { ok: pushRes.code === 0, code: pushRes.code, ...counts, stderr: redact(pushRes.stderr, [tok]) }
        } catch (err) {
          return { ok: false, code: 1, stderr: redact(err instanceof Error ? err.message : 'Filtered Overleaf push failed', [tok]) }
        }
      }

      const res = await runGit(['push', '--', remote, `${branch}:${targetBranch}`], 45_000)
      const counts = await countAheadBehindLocal(gitBin, repoRoot, remote, targetBranch)
      return { ok: res.code === 0, code: res.code, ...counts, stderr: redact(res.stderr, [tok]) }
    }
    return { ok: false, code: -1, stderr: 'Unsupported action' }
  }

  async gitMergeState(params: { remote: string; targetBranch: string; overleafExclude?: string[] }): Promise<GitMergeStateResult> {
    const gitBin = await getLocalGitBin()
    const realRoot = await fs.realpath(this.projectDir)
    const remote = validateRemoteName(params.remote)
    const targetBranch = await validateBranchName(gitBin, realRoot, params.targetBranch || 'main')
    const remoteRef = `${remote}/${targetBranch}`
    const repoRoot = await resolveLocalRepoRoot(gitBin, realRoot)

    const splitZ = (buf: Buffer) => buf.toString('utf8').split('\0').filter(Boolean)

    const baseOid = await resolveGitOidLocal(gitBin, repoRoot, `refs/lumen/overleaf-base/${remote}`)
    const localBaseOid = await resolveGitOidLocal(gitBin, repoRoot, `refs/lumen/overleaf-local/${remote}`)
    const excludedSet = new Set(params.overleafExclude ?? [])

    const [mhRes, cpRes, localRes, remoteRes, dirtyUnstagedRes, dirtyStagedRes, unmergedRes] = await Promise.all([
      runArgv(gitBin, ['-C', repoRoot, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: repoRoot, timeoutMs: 5000 }),
      runArgv(gitBin, ['-C', repoRoot, 'rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'], { cwd: repoRoot, timeoutMs: 5000 }),
      runArgv(
        gitBin,
        ['-C', repoRoot, '-c', 'core.quotepath=false', 'diff', '--name-only', '-z', baseOid && localBaseOid ? `${localBaseOid}..HEAD` : `${remoteRef}...HEAD`],
        { cwd: repoRoot, timeoutMs: 8000 }
      ),
      runArgv(
        gitBin,
        ['-C', repoRoot, '-c', 'core.quotepath=false', 'diff', '--name-only', '-z', baseOid ? `${baseOid}..${remoteRef}` : `HEAD...${remoteRef}`],
        { cwd: repoRoot, timeoutMs: 8000 }
      ),
      runArgv(gitBin, ['-C', repoRoot, '-c', 'core.quotepath=false', 'diff', '--name-only', '-z'], { cwd: repoRoot, timeoutMs: 5000 }),
      runArgv(gitBin, ['-C', repoRoot, '-c', 'core.quotepath=false', 'diff', '--cached', '--name-only', '-z'], { cwd: repoRoot, timeoutMs: 5000 }),
      runArgv(gitBin, ['-C', repoRoot, '-c', 'core.quotepath=false', 'diff', '--name-only', '-z', '--diff-filter=U'], { cwd: repoRoot, timeoutMs: 5000 })
    ])

    const inMerge = mhRes.code === 0 || cpRes.code === 0
    const rawLocalFiles = localRes.code === 0 ? splitZ(localRes.stdout) : []
    const localFiles = excludedSet.size > 0 ? rawLocalFiles.filter((f) => !excludedSet.has(f)) : rawLocalFiles
    const remoteFiles = remoteRes.code === 0 ? splitZ(remoteRes.stdout) : []
    const dirtySet = new Set([
      ...(dirtyUnstagedRes.code === 0 ? splitZ(dirtyUnstagedRes.stdout) : []),
      ...(dirtyStagedRes.code === 0 ? splitZ(dirtyStagedRes.stdout) : [])
    ])
    const remoteSet = new Set(remoteFiles)
    const overlappingFiles = localFiles.filter((f) => remoteSet.has(f))
    const dirtyOverlapFiles = [...dirtySet].filter((f) => remoteSet.has(f))
    const dirtyOtherFiles = [...dirtySet].filter((f) => !remoteSet.has(f))

    const conflictRels = unmergedRes.code === 0 ? splitZ(unmergedRes.stdout) : []
    const conflictFiles: MergeConflictFile[] = []
    const MAX_CONFLICT_BYTES = 1024 * 1024

    for (const rel of conflictRels) {
      if (rel.split('/').some((s) => !s || s === '.' || s === '..' || s === '.git')) continue
      const fullPath = path.join(repoRoot, ...rel.split('/'))
      const readStage = async (stage: 1 | 2 | 3): Promise<{ text: string | null; binary: boolean }> => {
        const res = await runArgv(gitBin, ['-C', repoRoot, 'show', `:${stage}:${rel}`], {
          cwd: repoRoot,
          timeoutMs: 8000,
          maxOutputBytes: MAX_CONFLICT_BYTES
        })
        if (res.code !== 0) return { text: null, binary: false }
        if (res.stdout.includes(0)) return { text: null, binary: true }
        return { text: res.stdout.toString('utf8'), binary: false }
      }
      const [rawWork, baseSt, oursSt, theirsSt] = await Promise.all([
        fs.readFile(fullPath).catch(() => null),
        readStage(1),
        readStage(2),
        readStage(3)
      ])
      const isBinary = Boolean(
        baseSt.binary || oursSt.binary || theirsSt.binary || (rawWork && rawWork.includes(0))
      )
      conflictFiles.push({
        rel,
        content: !isBinary && rawWork ? rawWork.toString('utf8') : '',
        base: baseSt.text,
        ours: oursSt.text,
        theirs: theirsSt.text,
        ...(isBinary ? { binary: true } : {})
      })
    }

    return {
      inMerge,
      localFiles,
      remoteFiles,
      overlappingFiles,
      dirtyOverlapFiles,
      dirtyOtherFiles,
      conflictFiles
    }
  }

  async gitResolveMerge(params: GitResolveMergeParams): Promise<GitResolveMergeResult> {
    const gitBin = await getLocalGitBin()
    const realRoot = await fs.realpath(this.projectDir)
    const topRes = await runArgv(gitBin, ['-C', realRoot, 'rev-parse', '--show-toplevel'], { cwd: realRoot, timeoutMs: 5000 })
    const repoRoot = topRes.code === 0 ? await fs.realpath(topRes.stdout.toString('utf8').trim()).catch(() => realRoot) : realRoot

    const clearPendingOverleafRefs = async (promote: boolean) => {
      const pendRes = await runArgv(
        gitBin,
        ['-C', repoRoot, 'for-each-ref', '--format=%(refname)%09%(objectname)', 'refs/lumen/overleaf-pending'],
        { cwd: repoRoot, timeoutMs: 5000 }
      )
      if (pendRes.code !== 0) return
      const newHead = promote ? await resolveGitOidLocal(gitBin, repoRoot, 'HEAD') : null
      for (const line of pendRes.stdout.toString('utf8').split(/\r?\n/)) {
        if (!line) continue
        const [refName, oid] = line.split('\t')
        const remoteName = refName?.replace(/^refs\/lumen\/overleaf-pending\//, '')
        if (!remoteName || !oid) continue
        if (promote) {
          await runArgv(gitBin, ['-C', repoRoot, 'update-ref', `refs/lumen/overleaf-base/${remoteName}`, oid], {
            cwd: repoRoot,
            timeoutMs: 5000
          })
          if (newHead) {
            await runArgv(gitBin, ['-C', repoRoot, 'update-ref', `refs/lumen/overleaf-local/${remoteName}`, newHead], {
              cwd: repoRoot,
              timeoutMs: 5000
            })
          }
        }
        await runArgv(gitBin, ['-C', repoRoot, 'update-ref', '-d', refName], { cwd: repoRoot, timeoutMs: 5000 })
      }
    }

    if (params.action === 'abort') {
      const cpHead = await resolveGitOidLocal(gitBin, repoRoot, 'CHERRY_PICK_HEAD')
      const res = await runArgv(gitBin, ['-C', repoRoot, cpHead ? 'cherry-pick' : 'merge', '--abort'], {
        cwd: repoRoot,
        timeoutMs: 20_000
      })
      await clearPendingOverleafRefs(false)
      return { ok: res.code === 0, ...(res.stderr ? { stderr: res.stderr.trim() } : {}) }
    }

    const addedPaths: string[] = []
    for (const item of params.resolutions ?? []) {
      const norm = item.rel.replace(/\\/g, '/').replace(/^\/+/, '')
      if (!norm || norm.startsWith('-') || norm.split('/').some((s) => !s || s === '.' || s === '..' || s === '.git')) {
        throw Object.assign(new Error(`invalid_params: unsafe conflict path ${item.rel}`), { code: 'invalid_params' })
      }
      if (item.pick === 'ours' || item.pick === 'theirs') {
        const co = await runArgv(gitBin, ['-C', repoRoot, 'checkout', `--${item.pick}`, '--', norm], {
          cwd: repoRoot,
          timeoutMs: 15_000
        })
        if (co.code !== 0) {
          return { ok: false, stderr: co.stderr.trim() || `Failed to checkout --${item.pick} for ${norm}` }
        }
      } else if (typeof item.text === 'string') {
        const segs = norm.split('/')
        let curDir = repoRoot
        for (let i = 0; i < segs.length - 1; i += 1) {
          const nextDir = path.join(curDir, segs[i])
          const dirSt = await fs.lstat(nextDir).catch((err: NodeJS.ErrnoException) => {
            if (err?.code === 'ENOENT') return null
            throw err
          })
          if (dirSt !== null) {
            if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
              throw Object.assign(new Error(`not_permitted: symlink or non-directory in conflict path: ${norm}`), {
                code: 'not_permitted'
              })
            }
            const nextReal = await fs.realpath(nextDir)
            if (!isInside(repoRoot, nextReal)) {
              throw Object.assign(new Error(`not_permitted: path escaped repo root: ${norm}`), { code: 'not_permitted' })
            }
            curDir = nextReal
          } else {
            curDir = nextDir
          }
        }
        const target = path.join(repoRoot, ...segs)
        const parentDir = path.dirname(target)
        await fs.mkdir(parentDir, { recursive: true })
        const parentReal = await fs.realpath(parentDir).catch(() => null)
        if (!parentReal || !isInside(repoRoot, parentReal)) {
          throw Object.assign(new Error(`not_permitted: path escaped repo root: ${norm}`), { code: 'not_permitted' })
        }
        const leafTarget = path.join(parentReal, segs[segs.length - 1])
        const st = await fs.lstat(leafTarget).catch(() => null)
        if (st?.isSymbolicLink()) {
          throw Object.assign(new Error(`not_permitted: symlink target not allowed: ${norm}`), { code: 'not_permitted' })
        }
        await atomicWriteLocal(leafTarget, item.text, repoRoot, { maxBytes: 4 * 1024 * 1024 })
      }
      addedPaths.push(norm)
    }

    if (addedPaths.length > 0) {
      const addRes = await runArgv(gitBin, ['-C', repoRoot, 'add', '--', ...addedPaths], {
        cwd: repoRoot,
        timeoutMs: 15_000
      })
      if (addRes.code !== 0) {
        return { ok: false, stderr: addRes.stderr.trim() || 'git add failed' }
      }
    }

    const remRes = await runArgv(gitBin, ['-C', repoRoot, '-c', 'core.quotepath=false', 'diff', '--name-only', '-z', '--diff-filter=U'], {
      cwd: repoRoot,
      timeoutMs: 10_000
    })
    const remaining =
      remRes.code === 0
        ? remRes.stdout
            .toString('utf8')
            .split('\0')
            .filter(Boolean)
        : []
    if (remaining.length > 0) {
      return { ok: false, conflicts: remaining, stderr: `${remaining.length} file(s) still have unresolved conflicts.` }
    }

    const commitRes = await runArgv(gitBin, ['-C', repoRoot, 'commit', '--no-edit'], {
      cwd: repoRoot,
      timeoutMs: 25_000
    })
    if (commitRes.code === 0) {
      await clearPendingOverleafRefs(true)
    }
    return {
      ok: commitRes.code === 0,
      ...(commitRes.stderr ? { stderr: commitRes.stderr.trim() } : {})
    }
  }

  async gitWorkingChanges(): Promise<UncommittedFileEntry[]> {
    const gitBin = await getLocalGitBin()
    const realRoot = await fs.realpath(this.projectDir)
    const repoRoot = await resolveLocalRepoRoot(gitBin, realRoot)
    const res = await runArgv(gitBin, ['-C', repoRoot, 'status', '--porcelain=v1', '-z', '-uall'], {
      cwd: repoRoot,
      timeoutMs: 8000
    })
    if (res.code !== 0) return []
    return parsePorcelainStatusZ(res.stdout)
  }

  async gitCommitFiles(params: { paths: string[]; message: string }): Promise<{ ok: boolean; commit?: string; stderr?: string }> {
    const gitBin = await getLocalGitBin()
    const realRoot = await fs.realpath(this.projectDir)
    const repoRoot = await resolveLocalRepoRoot(gitBin, realRoot)
    const message = String(params.message ?? '').replace(/\0/g, '').trim().slice(0, 500)
    if (!message) return { ok: false, stderr: 'Commit message is required.' }
    const cleanPaths = [...new Set((params.paths ?? []).map((p) => assertSafeRepoRel(p)))]
    if (cleanPaths.length === 0) return { ok: false, stderr: 'Select at least one file to commit.' }

    // Inspect current porcelain status so staged-only deletions (`git rm --cached` on ignored files)
    // are committed via `rm --cached` instead of failing `git add` against `.gitignore`.
    const statusRes = await runArgv(gitBin, ['-C', repoRoot, 'status', '--porcelain=v1', '-z', '-uall'], {
      cwd: repoRoot,
      timeoutMs: 8000
    })
    const statusByRel = new Map<string, UncommittedFileEntry>()
    if (statusRes.code === 0) {
      for (const e of parsePorcelainStatusZ(statusRes.stdout)) statusByRel.set(e.rel, e)
    }

    const toRemove: string[] = []
    const toAdd: string[] = []
    for (const rel of cleanPaths) {
      const ent = statusByRel.get(rel)
      if (ent?.status === 'deleted') {
        toRemove.push(rel)
      } else {
        toAdd.push(rel)
      }
    }

    // Commit ONLY the selected paths using a temporary index seeded from HEAD so unselected staged
    // files are untouched and `git rm --cached` deletions on ignored files commit cleanly.
    const tmpIdx = path.join(os.tmpdir(), `lumen-commit-idx-${process.pid}-${randomBytes(6).toString('hex')}`)
    const tmpEnv: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tmpIdx }
    try {
      const hasHead = Boolean(await resolveGitOidLocal(gitBin, repoRoot, 'HEAD'))
      if (hasHead) {
        const rt = await runArgv(gitBin, ['-C', repoRoot, 'read-tree', 'HEAD'], { cwd: repoRoot, env: tmpEnv, timeoutMs: 15_000 })
        if (rt.code !== 0) return { ok: false, stderr: rt.stderr.trim() || 'git read-tree failed' }
      }
      if (toAdd.length > 0) {
        const addRes = await runArgv(gitBin, ['-C', repoRoot, 'add', '-A', '--', ...toAdd], {
          cwd: repoRoot,
          env: tmpEnv,
          timeoutMs: 15_000
        })
        if (addRes.code !== 0) {
          return { ok: false, stderr: addRes.stderr.trim() || 'git add failed' }
        }
      }
      if (toRemove.length > 0) {
        const rmRes = await runArgv(gitBin, ['-C', repoRoot, 'rm', '--cached', '--ignore-unmatch', '-q', '--', ...toRemove], {
          cwd: repoRoot,
          env: tmpEnv,
          timeoutMs: 15_000
        })
        if (rmRes.code !== 0) {
          return { ok: false, stderr: rmRes.stderr.trim() || 'git rm --cached failed' }
        }
      }
      const commitRes = await runArgv(gitBin, ['-C', repoRoot, 'commit', '-m', message], {
        cwd: repoRoot,
        env: tmpEnv,
        timeoutMs: 20_000
      })
      if (commitRes.code !== 0) {
        return { ok: false, stderr: commitRes.stderr.trim() || commitRes.stdout.toString('utf8').trim() || 'git commit failed' }
      }
    } finally {
      await fs.rm(tmpIdx, { force: true }).catch(() => undefined)
    }

    // Sync the real index entries for the committed paths while leaving unrelated staged changes intact.
    await runArgv(gitBin, ['-C', repoRoot, 'reset', '-q', 'HEAD', '--', ...cleanPaths], {
      cwd: repoRoot,
      timeoutMs: 10_000
    }).catch(() => undefined)

    const headOid = await resolveGitOidLocal(gitBin, repoRoot, 'HEAD')
    return { ok: true, ...(headOid ? { commit: headOid } : {}) }
  }

  async gitIgnoreRead(): Promise<GitIgnoreReadResult> {
    const gitBin = await getLocalGitBin()
    const realRoot = await fs.realpath(this.projectDir)
    const [topRes, gitDirRes] = await Promise.all([
      runArgv(gitBin, ['-C', realRoot, 'rev-parse', '--show-toplevel'], { cwd: realRoot, timeoutMs: 5000 }),
      runArgv(gitBin, ['-C', realRoot, 'rev-parse', '--git-dir'], { cwd: realRoot, timeoutMs: 5000 })
    ])
    if (topRes.code !== 0 || gitDirRes.code !== 0) {
      return {
        isGitRepo: false,
        gitignore: { exists: false, text: '' },
        local: { exists: false, text: '' },
        overleaf: { exists: false, text: '' },
        trackedFiles: [],
        untrackedFiles: [],
        uncommittedFiles: []
      }
    }
    const repoRoot = await fs.realpath(topRes.stdout.toString('utf8').trim()).catch(() => realRoot)
    const rawGitDir = gitDirRes.stdout.toString('utf8').trim()
    const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(realRoot, rawGitDir)

    const readFileOpt = async (p: string): Promise<{ exists: boolean; text: string }> => {
      try {
        const text = await fs.readFile(p, 'utf8')
        return { exists: true, text }
      } catch {
        return { exists: false, text: '' }
      }
    }

    const [gitignore, local, overleaf, trackedRes, untrackedRes, statusRes, rootEntries] = await Promise.all([
      readFileOpt(path.join(repoRoot, '.gitignore')),
      readFileOpt(path.join(gitDir, 'info', 'exclude')),
      readFileOpt(path.join(repoRoot, '.overleafignore')),
      runArgv(gitBin, ['-C', repoRoot, 'ls-files', '-z'], { cwd: repoRoot, timeoutMs: 8000 }),
      runArgv(gitBin, ['-C', repoRoot, 'ls-files', '--others', '--exclude-standard', '-z'], { cwd: repoRoot, timeoutMs: 8000 }),
      runArgv(gitBin, ['-C', repoRoot, 'status', '--porcelain=v1', '-z', '-uall'], { cwd: repoRoot, timeoutMs: 8000 }),
      fs.readdir(repoRoot, { withFileTypes: true }).catch(() => [])
    ])

    const splitZ = (buf: Buffer) => buf.toString('utf8').split('\0').filter(Boolean)
    const trackedFiles = trackedRes.code === 0 ? splitZ(trackedRes.stdout) : []
    const untrackedFiles = untrackedRes.code === 0 ? splitZ(untrackedRes.stdout) : []
    const uncommittedFiles = statusRes.code === 0 ? parsePorcelainStatusZ(statusRes.stdout).map((e) => e.rel) : []
    const extraDirs = rootEntries
      .filter((d) => d.isDirectory() && d.name !== '.git')
      .map((d) => `${d.name}/`)

    return {
      isGitRepo: true,
      gitignore,
      local,
      overleaf,
      trackedFiles,
      untrackedFiles,
      uncommittedFiles,
      extraDirs
    }
  }

  async gitIgnoreWrite(params: { scope: IgnoreScope; text: string }): Promise<{ ok: boolean; stderr?: string }> {
    const gitBin = await getLocalGitBin()
    const realRoot = await fs.realpath(this.projectDir)
    const [topRes, gitDirRes] = await Promise.all([
      runArgv(gitBin, ['-C', realRoot, 'rev-parse', '--show-toplevel'], { cwd: realRoot, timeoutMs: 5000 }),
      runArgv(gitBin, ['-C', realRoot, 'rev-parse', '--git-dir'], { cwd: realRoot, timeoutMs: 5000 })
    ])
    if (topRes.code !== 0 || gitDirRes.code !== 0) {
      return { ok: false, stderr: 'Not a Git repository.' }
    }
    const repoRoot = await fs.realpath(topRes.stdout.toString('utf8').trim()).catch(() => realRoot)
    const rawGitDir = gitDirRes.stdout.toString('utf8').trim()
    const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(realRoot, rawGitDir)

    let targetPath: string
    if (params.scope === 'local') {
      const infoDir = path.join(gitDir, 'info')
      const infoSt = await fs.lstat(infoDir).catch(() => null)
      if (infoSt && (infoSt.isSymbolicLink() || !infoSt.isDirectory())) {
        return { ok: false, stderr: 'Refusing to write through symlink .git/info' }
      }
      await fs.mkdir(infoDir, { recursive: true })
      targetPath = path.join(infoDir, 'exclude')
      const st = await fs.lstat(targetPath).catch(() => null)
      if (st?.isSymbolicLink()) {
        return { ok: false, stderr: 'Refusing to write through symlink .git/info/exclude' }
      }
      const realGitDir = await fs.realpath(gitDir).catch(() => gitDir)
      await atomicWriteLocal(targetPath, params.text, realGitDir, { maxBytes: 1024 * 1024 })
      return { ok: true }
    }

    const fileName = params.scope === 'overleaf' ? '.overleafignore' : '.gitignore'
    targetPath = path.join(repoRoot, fileName)
    const st = await fs.lstat(targetPath).catch(() => null)
    if (st?.isSymbolicLink()) {
      return { ok: false, stderr: `Refusing to write through symlink ${fileName}` }
    }
    if (!params.text.trim() && params.scope === 'overleaf') {
      await fs.rm(targetPath, { force: true }).catch(() => undefined)
      return { ok: true }
    }
    await atomicWriteLocal(targetPath, params.text, repoRoot, { maxBytes: 1024 * 1024 })
    return { ok: true }
  }

  async gitUntrackPaths(params: { paths: string[] }): Promise<{ ok: boolean; stderr?: string }> {
    const gitBin = await getLocalGitBin()
    const realRoot = await fs.realpath(this.projectDir)
    const repoRoot = await resolveLocalRepoRoot(gitBin, realRoot)
    const cleanPaths = [...new Set((params.paths ?? []).map((p) => assertSafeRepoRel(p.replace(/\/+$/, ''))))]
    if (cleanPaths.length === 0) return { ok: false, stderr: 'No paths specified.' }
    const res = await runArgv(gitBin, ['-C', repoRoot, 'rm', '--cached', '--ignore-unmatch', '-r', '--', ...cleanPaths], {
      cwd: repoRoot,
      timeoutMs: 15_000
    })
    return { ok: res.code === 0, ...(res.stderr ? { stderr: res.stderr.trim() } : {}) }
  }

  async gitDiffStat({
    base,
    target,
    unified0,
    file
  }: {
    base: string
    target: string
    unified0?: boolean
    file?: string
  }): Promise<GitDiffStatResult> {
    const realRoot = await fs.realpath(this.projectDir)
    const gitBin = await getLocalGitBin()
    const safeBase = validateGitRev(base || 'HEAD', 'base')
    const safeTarget = validateGitRev(target || 'WORKTREE', 'target')
    let safeFile: string | undefined
    if (file) {
      const segs = relativeSegments(file)
      if (!segs || segs.length === 0) throw new Error('invalid_params: invalid file')
      safeFile = segs.join('/')
    }
    const revArgs = safeTarget === 'WORKTREE' ? [safeBase] : [safeBase, safeTarget]
    const tail = safeFile ? ['--', safeFile] : []

    const [nsRes, wRes, u0Res] = await Promise.all([
      runArgv(gitBin, ['-C', realRoot, '-c', 'core.quotepath=false', 'diff', '--numstat', '-M', '-z', ...revArgs, ...tail], {
        cwd: realRoot,
        timeoutMs: 30_000
      }),
      runArgv(gitBin, ['-C', realRoot, '-c', 'core.quotepath=false', 'diff', '-w', '--numstat', '-M', '-z', ...revArgs, ...tail], {
        cwd: realRoot,
        timeoutMs: 30_000
      }),
      unified0
        ? runArgv(gitBin, ['-C', realRoot, '-c', 'core.quotepath=false', 'diff', '--no-color', '-U0', ...revArgs, ...tail], {
            cwd: realRoot,
            timeoutMs: 30_000
          })
        : Promise.resolve(null)
    ])

    const numstat = parseNumstatZ(nsRes.stdout.toString('utf8'))

    const wMap = new Map<string, number>()
    for (const item of parseNumstatZ(wRes.stdout.toString('utf8'))) {
      if (!item.binary) {
        wMap.set(item.rel, item.added + item.deleted)
      }
    }

    const eol = numstat
      .filter((item) => !item.binary)
      .map((item) => {
        const total = item.added + item.deleted
        const nonWs = wMap.get(item.rel) ?? total
        const wsOnly = Math.max(0, total - nonWs)
        return { rel: item.rel, ratio: total > 0 ? wsOnly / total : 0 }
      })

    return {
      numstat,
      eol,
      ...(u0Res ? { hunks: parseUnifiedDiff(u0Res.stdout.toString('utf8')) } : {})
    }
  }

  async gitShowFile({
    rev,
    rel,
    maxBytes = 4 * 1024 * 1024
  }: {
    rev: string
    rel: string
    maxBytes?: number
  }): Promise<{ found: boolean; text: string; sha256: string }> {
    const realRoot = await fs.realpath(this.projectDir)
    const gitBin = await getLocalGitBin()
    const safeRev = SAFE_OID_RE.test(rev) ? rev : validateGitRev(rev, 'rev')
    const segs = relativeSegments(rel)
    if (!segs || segs.length === 0) throw new Error('invalid_params: invalid rel')
    const relPosix = segs.join('/')
    const res = await runArgv(gitBin, ['-C', realRoot, 'show', `${safeRev}:${relPosix}`], {
      cwd: realRoot,
      timeoutMs: 15_000,
      maxOutputBytes: maxBytes + 1
    })
    if (res.code !== 0) return { found: false, text: '', sha256: '' }
    if (res.stdout.length > maxBytes) throw Object.assign(new Error('too_large'), { code: 'too_large' })
    if (res.stdout.includes(0)) throw Object.assign(new Error('invalid_params: binary file'), { code: 'invalid_params' })
    return {
      found: true,
      text: res.stdout.toString('utf8'),
      sha256: sha256Hex(res.stdout)
    }
  }

  async gitCountLinesBatch({
    rev,
    rels,
    maxBytes = 4 * 1024 * 1024
  }: {
    rev: string
    rels: string[]
    maxBytes?: number
  }): Promise<Record<string, number>> {
    if (rels.length === 0) return {}
    const realRoot = await fs.realpath(this.projectDir)
    const gitBin = await getLocalGitBin()
    const safeRev = SAFE_OID_RE.test(rev) ? rev : validateGitRev(rev, 'rev')
    const validated: Array<{ orig: string; query: string }> = []
    for (const rel of rels) {
      const segs = relativeSegments(rel)
      if (!segs || segs.length === 0) continue
      validated.push({ orig: rel, query: `${safeRev}:${segs.join('/')}` })
    }
    if (validated.length === 0) return {}

    const maxOut = Math.min(64 * 1024 * 1024, Math.max(1024 * 1024, validated.length * (maxBytes + 128)))
    const stdout = await new Promise<Buffer>((resolve, reject) => {
      const child = spawn(gitBin, ['-C', realRoot, 'cat-file', '--batch'], {
        cwd: realRoot,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })
      const chunks: Buffer[] = []
      let total = 0
      let overflowed = false
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        reject(new Error('git cat-file --batch timed out'))
      }, 20_000)
      child.stdout?.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buf.length
        if (total > maxOut) {
          overflowed = true
          try {
            child.kill('SIGKILL')
          } catch {
            // ignore
          }
          return
        }
        chunks.push(buf)
      })
      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (overflowed || code !== 0) {
          reject(new Error(`git cat-file --batch failed (${code})`))
          return
        }
        resolve(Buffer.concat(chunks, total))
      })
      child.stdin?.on('error', () => {})
      child.stdin?.end(`${validated.map((v) => v.query).join('\n')}\n`)
    })

    const counts: Record<string, number> = {}
    let pos = 0
    for (const item of validated) {
      if (pos >= stdout.length) break
      const nl = stdout.indexOf(0x0a, pos)
      if (nl === -1) break
      const header = stdout.subarray(pos, nl).toString('utf8')
      pos = nl + 1
      if (header.endsWith(' missing') || header.endsWith(' ambiguous')) {
        continue
      }
      const sp1 = header.indexOf(' ')
      const sp2 = sp1 >= 0 ? header.indexOf(' ', sp1 + 1) : -1
      if (sp1 === -1 || sp2 === -1) break
      const objType = header.slice(sp1 + 1, sp2)
      const size = Number.parseInt(header.slice(sp2 + 1), 10)
      if (!Number.isFinite(size) || size < 0 || pos + size > stdout.length) break
      const content = stdout.subarray(pos, pos + size)
      pos += size
      if (pos < stdout.length && stdout[pos] === 0x0a) pos += 1
      if (objType === 'blob' && size <= maxBytes && !content.includes(0)) {
        counts[item.orig] = Math.max(1, content.toString('utf8').split(/\r?\n/).length)
      }
    }
    return counts
  }

  async gitFetchCommit({ remote, oid }: { remote: string; oid: string }): Promise<{ ok: boolean; stderr?: string }> {
    const realRoot = await fs.realpath(this.projectDir)
    const gitBin = await getLocalGitBin()
    const safeRemote = validateRemoteName(remote)
    const safeOid = validateOid(oid)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      SSH_ASKPASS_REQUIRE: 'never'
    }
    const res = await runArgv(gitBin, ['-c', 'credential.helper=', '-C', realRoot, 'fetch', '--', safeRemote, safeOid], {
      cwd: realRoot,
      env,
      timeoutMs: 30_000
    })
    return { ok: res.code === 0, stderr: redact(res.stderr) }
  }

  async gitInfoExclude(action: 'add' | 'remove'): Promise<{ ok: boolean; path?: string }> {
    const realRoot = await fs.realpath(this.projectDir)
    const gitBin = await getLocalGitBin()
    const res = await runArgv(gitBin, ['-C', realRoot, 'rev-parse', '--git-common-dir', '--git-path', 'info/exclude'], {
      cwd: realRoot,
      timeoutMs: 8000
    })
    if (res.code !== 0) return { ok: false }
    const lines = res.stdout.toString('utf8').split(/\r?\n/)
    if (lines.length < 2) return { ok: false }
    const commonRaw = lines[0].trim()
    const exclRaw = lines[1].trim()
    const commonAbs = await fs.realpath(path.isAbsolute(commonRaw) ? commonRaw : path.resolve(realRoot, commonRaw))
    const exclAbs = path.isAbsolute(exclRaw) ? path.normalize(exclRaw) : path.resolve(realRoot, exclRaw)
    const expected = path.normalize(path.join(commonAbs, 'info', 'exclude'))
    await fs.mkdir(path.dirname(exclAbs), { recursive: true })
    const exclParentReal = await fs.realpath(path.dirname(exclAbs)).catch(() => path.dirname(exclAbs))
    const exclCanon = path.join(exclParentReal, path.basename(exclAbs))
    const exclReal = await fs.realpath(exclAbs).catch(() => exclCanon)
    if (exclReal !== expected && exclCanon !== expected && exclAbs !== expected) {
      throw Object.assign(new Error('not_permitted: exclude path mismatch'), { code: 'not_permitted' })
    }
    const existing = await fs.readFile(expected, 'utf8').catch(() => '')
    const linesOut: string[] = []
    let inLumenBlock = false
    for (const ln of existing.split(/\r?\n/)) {
      const trimmed = ln.trim()
      if (trimmed === '# lumen-tex:begin') {
        inLumenBlock = true
        continue
      }
      if (trimmed === '# lumen-tex:end') {
        inLumenBlock = false
        continue
      }
      if (inLumenBlock || ln.includes('# lumen-tex')) continue
      linesOut.push(ln)
    }
    while (linesOut.length > 0 && linesOut[linesOut.length - 1] === '') linesOut.pop()
    if (action === 'add') {
      linesOut.push('# lumen-tex:begin', '/.lumen-review/', '/.lumen-review.json', '# lumen-tex:end')
    }
    const newText = linesOut.length > 0 ? `${linesOut.join('\n')}\n` : ''
    await atomicWriteLocal(expected, newText)
    return { ok: true, path: expected }
  }

  async gitCommitPaths(message: string): Promise<{ ok: boolean; commit?: string; stderr?: string }> {
    if (typeof message !== 'string' || !message.trim() || message.length > 200 || message.includes('\0')) {
      throw Object.assign(new Error('invalid_params: invalid commit message'), { code: 'invalid_params' })
    }
    const realRoot = await fs.realpath(this.projectDir)
    const gitBin = await getLocalGitBin()
    const lsRes = await runArgv(gitBin, ['-C', realRoot, 'ls-files', '--', '.lumen-review', '.lumen-review.json'], {
      cwd: realRoot,
      timeoutMs: 8000
    })
    const tracked = new Set(lsRes.stdout.toString('utf8').split(/\r?\n/).filter(Boolean))
    const paths: string[] = []
    const revDirExists = await fs.stat(path.join(realRoot, '.lumen-review')).then(() => true, () => false)
    if (revDirExists || [...tracked].some((p) => p === '.lumen-review' || p.startsWith('.lumen-review/'))) {
      paths.push('.lumen-review')
    }
    const legExists = await fs.stat(path.join(realRoot, '.lumen-review.json')).then(() => true, () => false)
    if (legExists || tracked.has('.lumen-review.json')) {
      paths.push('.lumen-review.json')
    }
    if (paths.length === 0) return { ok: false, stderr: 'No review files to commit.' }

    const addRes = await runArgv(gitBin, ['-C', realRoot, 'add', '-A', '--', ...paths], {
      cwd: realRoot,
      timeoutMs: 15_000
    })
    if (addRes.code !== 0) return { ok: false, stderr: redact(addRes.stderr) }

    const cmRes = await runArgv(gitBin, ['-C', realRoot, 'commit', '--only', '-m', message, '--', ...paths], {
      cwd: realRoot,
      timeoutMs: 20_000
    })
    if (cmRes.code !== 0) {
      return { ok: false, stderr: redact(cmRes.stderr || cmRes.stdout.toString('utf8')) }
    }
    const hdRes = await runArgv(gitBin, ['-C', realRoot, 'rev-parse', 'HEAD'], { cwd: realRoot, timeoutMs: 5000 })
    return {
      ok: true,
      commit: hdRes.code === 0 ? hdRes.stdout.toString('utf8').trim() : undefined
    }
  }

  async gitSetRemoteUrl(remote: string, cleanUrl: string): Promise<{ ok: boolean; stderr?: string }> {
    const safeRemote = validateRemoteName(remote)
    if (typeof cleanUrl !== 'string' || !cleanUrl || cleanUrl.startsWith('-') || /\0|\s/.test(cleanUrl)) {
      throw Object.assign(new Error('invalid_params: invalid remote url'), { code: 'invalid_params' })
    }
    const realRoot = await fs.realpath(this.projectDir)
    const gitBin = await getLocalGitBin()
    const res = await runArgv(gitBin, ['-C', realRoot, 'remote', 'set-url', '--', safeRemote, cleanUrl], {
      cwd: realRoot,
      timeoutMs: 8000
    })
    return { ok: res.code === 0, stderr: redact(res.stderr) }
  }

  async gitInit(): Promise<{ ok: boolean; stderr?: string }> {
    const gitBin = await getLocalGitBin()
    const realRoot = await fs.realpath(this.projectDir)
    const chk = await runArgv(gitBin, ['-C', realRoot, 'rev-parse', '--is-inside-work-tree'], {
      cwd: realRoot,
      timeoutMs: 5000
    })
    if (chk.code === 0 && chk.stdout.toString('utf8').trim() === 'true') {
      return { ok: true }
    }
    let res = await runArgv(gitBin, ['init', '-b', 'main'], {
      cwd: realRoot,
      timeoutMs: 10_000
    })
    if (res.code !== 0) {
      res = await runArgv(gitBin, ['init'], {
        cwd: realRoot,
        timeoutMs: 10_000
      })
      if (res.code === 0) {
        await runArgv(gitBin, ['-C', realRoot, 'symbolic-ref', 'HEAD', 'refs/heads/main'], {
          cwd: realRoot,
          timeoutMs: 5000
        })
      }
    }
    const errText = res.stderr.trim()
    return {
      ok: res.code === 0,
      ...(errText ? { stderr: redact(errText) } : {})
    }
  }

  async gitAddOrSetRemote(
    remote: string,
    urlOrId: string
  ): Promise<{ ok: boolean; remoteUrl?: string; stderr?: string }> {
    const safeRemote = validateRemoteName(remote)
    const cleanUrl = normalizeRemoteUrlOrOverleafId(urlOrId)
    const realRoot = await fs.realpath(this.projectDir)
    const gitBin = await getLocalGitBin()
    const chk = await runArgv(gitBin, ['-C', realRoot, 'rev-parse', '--is-inside-work-tree'], {
      cwd: realRoot,
      timeoutMs: 5000
    })
    if (chk.code !== 0 || chk.stdout.toString('utf8').trim() !== 'true') {
      throw Object.assign(new Error('action_failed: Not a Git repository.'), { code: 'action_failed' })
    }
    const listRes = await runArgv(gitBin, ['-C', realRoot, 'remote'], { cwd: realRoot, timeoutMs: 5000 })
    if (listRes.code !== 0) {
      return { ok: false, remoteUrl: cleanUrl, stderr: redact(listRes.stderr || 'Failed to list remotes') }
    }
    const existing = listRes.stdout
      .toString('utf8')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    const subCmd = existing.includes(safeRemote) ? 'set-url' : 'add'
    const res = await runArgv(gitBin, ['-C', realRoot, 'remote', subCmd, '--', safeRemote, cleanUrl], {
      cwd: realRoot,
      timeoutMs: 8000
    })
    return {
      ok: res.code === 0,
      remoteUrl: cleanUrl,
      ...(res.stderr ? { stderr: redact(res.stderr) } : {})
    }
  }

  async readReviewTree(opts: { maxFiles?: number; maxBytes?: number } = {}): Promise<ReviewTreeReadResult> {
    const realRoot = await fs.realpath(this.projectDir)
    const maxFiles = Math.min(MAX_REVIEW_FILES, opts.maxFiles ?? MAX_REVIEW_FILES)
    const maxBytes = Math.min(MAX_REVIEW_TREE_BYTES, opts.maxBytes ?? MAX_REVIEW_TREE_BYTES)

    let legacy: ReviewTreeReadResult['legacy'] = null
    const legacyPath = path.join(realRoot, '.lumen-review.json')
    const legSt = await fs.lstat(legacyPath).catch(() => null)
    if (legSt && legSt.isFile() && !legSt.isSymbolicLink() && legSt.size <= MAX_LEGACY_BYTES) {
      const legReal = await fs.realpath(legacyPath).catch(() => null)
      if (legReal && isInside(realRoot, legReal)) {
        const raw = await fs.readFile(legReal).catch(() => null)
        if (raw) {
          legacy = { text: raw.toString('utf8'), sha256: sha256Hex(raw) }
        }
      }
    }

    const revDir = path.join(realRoot, '.lumen-review')
    const revSt = await fs.lstat(revDir).catch(() => null)
    const files: ReviewTreeReadResult['files'] = []
    let manifest: string | null = null
    let totalBytes = 0
    let maxMtimeNs = 0

    if (revSt && revSt.isDirectory() && !revSt.isSymbolicLink()) {
      const revReal = await fs.realpath(revDir).catch(() => null)
      if (revReal && isInside(realRoot, revReal)) {
        const walk = async (dir: string, relDir: string) => {
          const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
          entries.sort((a, b) => a.name.localeCompare(b.name))
          for (const entry of entries) {
            if (entry.isSymbolicLink()) continue
            const full = path.join(dir, entry.name)
            const rel = `${relDir}/${entry.name}`
            if (entry.isDirectory()) {
              await walk(full, rel)
            } else if (entry.isFile() && entry.name.endsWith('.json')) {
              const st = await fs.stat(full).catch(() => null)
              if (!st || st.size > MAX_REVIEW_RECORD_BYTES) continue
              totalBytes += st.size
              if (files.length >= maxFiles || totalBytes > maxBytes) {
                throw Object.assign(new Error('too_large: .lumen-review tree exceeds limits'), { code: 'too_large' })
              }
              const raw = await fs.readFile(full).catch(() => null)
              if (!raw) continue
              const text = raw.toString('utf8')
              const sha256 = sha256Hex(raw)
              if (rel === '.lumen-review/manifest.json') manifest = text
              maxMtimeNs = Math.max(maxMtimeNs, Math.round(st.mtimeMs * 1e6))
              files.push({ rel, text, sha256, mtimeMs: st.mtimeMs })
            }
          }
        }
        await walk(revReal, '.lumen-review')
      }
    }

    const count = files.length + (legacy ? 1 : 0)
    const legBytes = legacy ? Buffer.byteLength(legacy.text, 'utf8') : 0
    const digest = `${count}:${maxMtimeNs}:${totalBytes + legBytes}`
    return { legacy, manifest, files, digest }
  }

  async writeReviewTree({
    writes,
    deletes,
    expect = {}
  }: {
    writes: Array<{ rel: string; text: string }>
    deletes: string[]
    expect?: Record<string, string>
  }): Promise<ReviewTreeWriteResult> {
    const realRoot = await fs.realpath(this.projectDir)
    for (const w of writes) {
      if (!REVIEW_WRITE_REL_RE.test(w.rel)) {
        throw Object.assign(new Error(`not_permitted: invalid review path ${w.rel}`), { code: 'not_permitted' })
      }
      if (Buffer.byteLength(w.text, 'utf8') > MAX_REVIEW_RECORD_BYTES) {
        throw Object.assign(new Error('too_large: review record exceeds 256 KiB'), { code: 'too_large' })
      }
    }
    for (const rel of deletes) {
      if (!REVIEW_WRITE_REL_RE.test(rel)) {
        throw Object.assign(new Error(`not_permitted: invalid review path ${rel}`), { code: 'not_permitted' })
      }
    }

    return withLocalReviewWriteLock(realRoot, async () => {
      // Enforce 5000 files & 8 MiB total tree cap
      const existingFiles = new Map<string, number>()
      const revDir = path.join(realRoot, '.lumen-review')
      const revLstat = await fs.lstat(revDir).catch(() => null)
      if (revLstat && (revLstat.isSymbolicLink() || !revLstat.isDirectory())) {
        throw Object.assign(new Error('not_permitted: .lumen-review must be a real directory'), {
          code: 'not_permitted'
        })
      }
      const revExists = Boolean(revLstat && revLstat.isDirectory())
      if (revExists) {
        const revReal = await fs.realpath(revDir).catch(() => null)
        if (!revReal || !isInside(realRoot, revReal)) {
          throw Object.assign(new Error('not_permitted: .lumen-review escaped workspace root'), {
            code: 'not_permitted'
          })
        }
        const countWalk = async (dir: string, relDir: string) => {
          const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
          for (const entry of entries) {
            if (entry.isSymbolicLink()) continue
            const full = path.join(dir, entry.name)
            const rel = `${relDir}/${entry.name}`
            if (entry.isDirectory()) await countWalk(full, rel)
            else if (entry.isFile() && entry.name.endsWith('.json')) {
              const st = await fs.stat(full).catch(() => null)
              if (st) existingFiles.set(rel, st.size)
            }
          }
        }
        await countWalk(revReal, '.lumen-review')
      }
      for (const rel of deletes) existingFiles.delete(rel)
      for (const w of writes) existingFiles.set(w.rel, Buffer.byteLength(w.text, 'utf8'))
      let projectedBytes = 0
      for (const sz of existingFiles.values()) projectedBytes += sz
      if (existingFiles.size > MAX_REVIEW_FILES || projectedBytes > MAX_REVIEW_TREE_BYTES) {
        throw Object.assign(new Error('too_large: .lumen-review tree exceeds 5000 files or 8 MiB limit'), { code: 'too_large' })
      }

      const conflicts: string[] = []
      let latestMtime = Date.now()

      const checkedWrites: Array<{ rel: string; text: string }> = []
      const checkedDeletes: Array<{ rel: string; target: string }> = []

      for (const w of writes) {
        const checkTarget = await resolveContainedReviewPath(realRoot, w.rel, { createParents: false })
        if (w.rel in expect) {
          const expectedSha = expect[w.rel] ?? ''
          const curRaw = await fs.readFile(checkTarget).catch(() => null)
          const curSha = curRaw ? sha256Hex(curRaw) : ''
          if (curSha !== expectedSha) {
            conflicts.push(w.rel)
          }
        }
        checkedWrites.push(w)
      }

      for (const rel of deletes) {
        const target = await resolveContainedReviewPath(realRoot, rel, { createParents: false })
        if (rel in expect) {
          const expectedSha = expect[rel] ?? ''
          const curRaw = await fs.readFile(target).catch(() => null)
          const curSha = curRaw ? sha256Hex(curRaw) : ''
          if (curSha !== expectedSha) {
            conflicts.push(rel)
          }
        }
        checkedDeletes.push({ rel, target })
      }

      if (conflicts.length > 0) {
        return { ok: false, mtimeMs: latestMtime, conflicts }
      }

      for (const w of checkedWrites) {
        const writeTarget = await resolveContainedReviewPath(realRoot, w.rel, { createParents: true })
        latestMtime = Math.max(latestMtime, await atomicWriteLocal(writeTarget, w.text, realRoot))
      }

      for (const { target } of checkedDeletes) {
        await fs.rm(target, { force: true }).catch(() => {})
      }

      return { ok: true, mtimeMs: latestMtime, conflicts: [] }
    })
  }

  async migrateReview(_dryRun: boolean): Promise<ReviewMigrateResult> {
    throw new Error('Local migration is handled by worker/review/migrate.ts')
  }
}

export class SshCollabBackend implements CollabBackend {
  readonly kind = 'ssh' as const
  readonly projectDir: string
  private readonly transport: CompileTransport
  private readonly workspace?: WorkspaceEntry | null

  constructor(projectDir: string, transport: CompileTransport, workspace?: WorkspaceEntry | null) {
    this.projectDir = projectDir
    this.transport = transport
    this.workspace = workspace
  }

  private exec<T>(op: Parameters<NonNullable<CompileTransport['execHelper']>>[0], payload: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    if (!this.transport.execHelper) {
      throw new Error('SSH transport does not support execHelper')
    }
    return this.transport.execHelper<T>(op, { workspaceRoot: this.projectDir, ...payload }, { workspace: this.workspace, timeoutMs })
  }

  async probe(): Promise<CollabProbe> {
    return this.exec<CollabProbe>('collab_probe', {})
  }

  async gitSync(params: GitSyncParams): Promise<GitSyncResult> {
    const fn = async () => {
      const res = await this.exec<GitSyncResult>('git_sync', params as unknown as Record<string, unknown>, 45_000)
      return {
        ...res,
        ...(res.stderr ? { stderr: redact(res.stderr, [params.credential?.token]) } : {})
      }
    }
    if (params.credential?.token) {
      return withRegisteredSecret(params.credential.token, fn)
    }
    return fn()
  }

  async gitMergeState(params: { remote: string; targetBranch: string; overleafExclude?: string[] }): Promise<GitMergeStateResult> {
    return this.exec<GitMergeStateResult>('git_merge_state', params, 20_000)
  }

  async gitResolveMerge(params: GitResolveMergeParams): Promise<GitResolveMergeResult> {
    return this.exec<GitResolveMergeResult>('git_resolve_merge', params as unknown as Record<string, unknown>, 30_000)
  }

  async gitWorkingChanges(): Promise<UncommittedFileEntry[]> {
    const res = await this.exec<{ ok?: boolean; entries?: UncommittedFileEntry[] }>('git_working_changes', {}, 15_000)
    return res.entries ?? []
  }

  async gitCommitFiles(params: { paths: string[]; message: string }): Promise<{ ok: boolean; commit?: string; stderr?: string }> {
    return this.exec<{ ok: boolean; commit?: string; stderr?: string }>('git_commit_files', params, 25_000)
  }

  async gitIgnoreRead(): Promise<GitIgnoreReadResult> {
    return this.exec<GitIgnoreReadResult>('git_ignore_read', {}, 15_000)
  }

  async gitIgnoreWrite(params: { scope: IgnoreScope; text: string }): Promise<{ ok: boolean; stderr?: string }> {
    return this.exec<{ ok: boolean; stderr?: string }>('git_ignore_write', params, 15_000)
  }

  async gitUntrackPaths(params: { paths: string[] }): Promise<{ ok: boolean; stderr?: string }> {
    return this.exec<{ ok: boolean; stderr?: string }>('git_untrack_paths', params, 20_000)
  }

  async gitDiffStat(params: { base: string; target: string; unified0?: boolean; file?: string }): Promise<GitDiffStatResult> {
    return this.exec<GitDiffStatResult>('git_diff_stat', params)
  }

  async gitShowFile(params: { rev: string; rel: string; maxBytes?: number }): Promise<{ found: boolean; text: string; sha256: string }> {
    return this.exec<{ found: boolean; text: string; sha256: string }>('git_show_file', params)
  }

  async gitCountLinesBatch(params: { rev: string; rels: string[]; maxBytes?: number }): Promise<Record<string, number>> {
    if (params.rels.length === 0) return {}
    const res = await this.exec<{ counts?: Record<string, number> }>('git_count_lines_batch', params)
    return res.counts ?? {}
  }

  async gitFetchCommit(params: { remote: string; oid: string }): Promise<{ ok: boolean; stderr?: string }> {
    return this.exec<{ ok: boolean; stderr?: string }>('git_fetch_commit', params)
  }

  async gitInfoExclude(action: 'add' | 'remove'): Promise<{ ok: boolean; path?: string }> {
    return this.exec<{ ok: boolean; path?: string }>('git_info_exclude', { action })
  }

  async gitCommitPaths(message: string): Promise<{ ok: boolean; commit?: string; stderr?: string }> {
    return this.exec<{ ok: boolean; commit?: string; stderr?: string }>('git_commit_paths', { message })
  }

  async readReviewTree(opts: { maxFiles?: number; maxBytes?: number } = {}): Promise<ReviewTreeReadResult> {
    return this.exec<ReviewTreeReadResult>('review_tree_read', opts)
  }

  async writeReviewTree(params: {
    writes: Array<{ rel: string; text: string }>
    deletes: string[]
    expect?: Record<string, string>
  }): Promise<ReviewTreeWriteResult> {
    return this.exec<ReviewTreeWriteResult>('review_tree_write', params)
  }

  async migrateReview(dryRun: boolean): Promise<ReviewMigrateResult> {
    return this.exec<ReviewMigrateResult>('review_migrate', { dryRun })
  }

  async ghExec(params: GhExecParams): Promise<GhExecResult> {
    return this.exec<GhExecResult>('gh_exec', params as unknown as Record<string, unknown>, 30_000)
  }

  async gitInit(): Promise<{ ok: boolean; stderr?: string }> {
    const res = await this.exec<{ ok?: boolean; error?: string; stderr?: string }>('git_init' as HelperOp, {}, 15_000)
    return {
      ok: res.ok !== false,
      ...(res.stderr || res.error ? { stderr: redact(res.stderr || res.error || '') } : {})
    }
  }

  async gitAddOrSetRemote(
    remote: string,
    urlOrId: string
  ): Promise<{ ok: boolean; remoteUrl?: string; stderr?: string }> {
    const safeRemote = validateRemoteName(remote)
    const cleanUrl = normalizeRemoteUrlOrOverleafId(urlOrId)
    const res = await this.exec<{ ok?: boolean; remoteUrl?: string; error?: string; stderr?: string }>(
      'git_remote_set',
      { remote: safeRemote, url: cleanUrl },
      15_000
    )
    return {
      ok: res.ok !== false,
      remoteUrl: res.remoteUrl ?? cleanUrl,
      ...(res.stderr || res.error ? { stderr: redact(res.stderr || res.error || '') } : {})
    }
  }
}

export function createCollabBackend(
  projectDir: string,
  transport: CompileTransport,
  workspace?: WorkspaceEntry | null
): CollabBackend {
  if (transport.kind === 'ssh' && transport.execHelper) {
    return new SshCollabBackend(projectDir, transport, workspace)
  }
  return new LocalCollabBackend(projectDir)
}
