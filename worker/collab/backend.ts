// Transport-agnostic CollabBackend (LocalCollabBackend + SshCollabBackend).
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { GitDiffFile } from '../../src/protocol'
import { parseUnifiedDiff, validateGitRev } from '../review/git-diff'
import { isInside, relativeSegments } from '../tex/paths'
import { detectTools } from '../tex/tools'
import type { CompileTransport, WorkspaceEntry } from '../transport/index'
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
}

export type GitSyncAction = 'fetch' | 'ls_remote' | 'pull_ff' | 'merge' | 'push' | 'counts'

export interface GitSyncParams {
  action: GitSyncAction
  remote: string
  branch: string
  targetBranch?: string
  credential?: { kind: 'askpass-token'; token: string }
}

export interface GitSyncResult {
  ok: boolean
  code: number
  ahead?: number
  behind?: number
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
  gitDiffStat(params: { base: string; target: string; unified0?: boolean; file?: string }): Promise<GitDiffStatResult>
  gitShowFile(params: { rev: string; rel: string; maxBytes?: number }): Promise<{ found: boolean; text: string; sha256: string }>
  gitFetchCommit(params: { remote: string; oid: string }): Promise<{ ok: boolean; stderr?: string }>
  gitInfoExclude(action: 'add' | 'remove'): Promise<{ ok: boolean; path?: string }>
  gitCommitPaths(message: string): Promise<{ ok: boolean; commit?: string; stderr?: string }>
  gitSetRemoteUrl?(remote: string, cleanUrl: string): Promise<{ ok: boolean; stderr?: string }>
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
  if (typeof remote !== 'string' || !SAFE_REMOTE_RE.test(remote) || remote.startsWith('-')) {
    throw Object.assign(new Error('invalid_params: invalid git remote name'), { code: 'invalid_params' })
  }
  return remote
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

async function countAheadBehindLocal(
  gitBin: string,
  realRoot: string,
  remote: string,
  branch: string
): Promise<{ ahead: number; behind: number }> {
  for (const ref of [`${remote}/${branch}`, `${remote}/master`]) {
    const res = await runArgv(gitBin, ['-C', realRoot, 'rev-list', '--left-right', '--count', `HEAD...${ref}`], {
      cwd: realRoot,
      timeoutMs: 8000
    })
    if (res.code === 0) {
      const parts = res.stdout.toString('utf8').trim().split(/\s+/)
      if (parts.length >= 2) {
        return {
          ahead: Number.parseInt(parts[0], 10) || 0,
          behind: Number.parseInt(parts[1], 10) || 0
        }
      }
    }
  }
  return { ahead: 0, behind: 0 }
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

async function atomicWriteLocal(target: string, text: string, realRoot?: string): Promise<number> {
  const raw = Buffer.from(text, 'utf8')
  if (raw.length > MAX_REVIEW_RECORD_BYTES) {
    throw Object.assign(new Error('too_large: review record exceeds 256 KiB'), { code: 'too_large' })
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
        const st = at === null ? await fs.stat(lockPath).catch(() => null) : null
        if (raw === null && st === null && Date.now() < deadline) {
          continue
        }
        const lockAt = at ?? st?.mtimeMs
        if (pid !== null && typeof lockAt === 'number' && Date.now() - lockAt > REVIEW_LOCK_STALE_MS) {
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

export class LocalCollabBackend implements CollabBackend {
  readonly kind = 'local' as const
  readonly projectDir: string

  constructor(projectDir: string) {
    this.projectDir = projectDir
  }

  async probe(): Promise<CollabProbe> {
    const realRoot = await fs.realpath(this.projectDir).catch(() => this.projectDir)
    const gitBin = await getLocalGitBin()

    const [overleafSyncFile, revLegacy, revV2, rpRes, brRes, cfgRes, statusRes, userNameRes] = await Promise.all([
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
      runArgv(gitBin, ['-C', realRoot, 'rev-parse', '--show-toplevel', '--git-dir', 'HEAD'], {
        cwd: realRoot,
        timeoutMs: 6000
      }),
      runArgv(gitBin, ['-C', realRoot, 'symbolic-ref', '-q', '--short', 'HEAD'], {
        cwd: realRoot,
        timeoutMs: 6000
      }),
      runArgv(
        gitBin,
        ['-C', realRoot, 'config', '--get-regexp', '^(remote\\..*\\.(url|pushurl)|branch\\..*\\.(remote|merge))$'],
        { cwd: realRoot, timeoutMs: 6000 }
      ),
      runArgv(gitBin, ['-C', realRoot, 'status', '--porcelain=v1', '--', '.lumen-review', '.lumen-review.json'], {
        cwd: realRoot,
        timeoutMs: 6000
      }),
      runArgv(gitBin, ['-C', realRoot, 'config', '--get', 'user.name'], { cwd: realRoot, timeoutMs: 4000 })
    ])

    let topLevel: string | null = null
    let gitDirRaw = '.git'
    let head: string | null = null
    let isGitRepo = false

    if (rpRes.code === 0) {
      isGitRepo = true
      const lines = rpRes.stdout.toString('utf8').split(/\r?\n/)
      topLevel = lines[0]?.trim() || realRoot
      gitDirRaw = lines[1]?.trim() || '.git'
      head = lines[2]?.trim() || null
    } else {
      const unborn = await runArgv(gitBin, ['-C', realRoot, 'rev-parse', '--show-toplevel', '--git-dir'], {
        cwd: realRoot,
        timeoutMs: 5000
      })
      if (unborn.code === 0) {
        isGitRepo = true
        const lines = unborn.stdout.toString('utf8').split(/\r?\n/)
        topLevel = lines[0]?.trim() || realRoot
        gitDirRaw = lines[1]?.trim() || '.git'
      }
    }

    if (!isGitRepo) {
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

    const realTop = await fs.realpath(topLevel!).catch(() => topLevel!)
    const relToTop = path.relative(realTop, realRoot).split(path.sep).join('/')
    const projectRelToTop = relToTop === '.' ? '' : relToTop
    const gitDir = path.isAbsolute(gitDirRaw) ? gitDirRaw : path.resolve(realRoot, gitDirRaw)

    const branch = brRes.code === 0 ? brRes.stdout.toString('utf8').trim() || null : null
    const remotesMap = new Map<
      string,
      { name: string; fetchUrl: string; pushUrl: string | null; hadEmbeddedCredential?: boolean }
    >()
    const branchCfg = new Map<string, { remote?: string; merge?: string }>()

    for (const line of cfgRes.stdout.toString('utf8').split(/\r?\n/)) {
      const idx = line.search(/\s/)
      if (idx === -1) continue
      const k = line.slice(0, idx)
      const v = line.slice(idx).trim()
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

    const [fetchHeadMtimeMs, gitConfigMtimeMs, trackingCounts, lsRes, ignRes, aliasEntries] = await Promise.all([
      fs
        .stat(path.join(gitDir, 'FETCH_HEAD'))
        .then((s) => s.mtimeMs)
        .catch(() => null),
      fs
        .stat(path.join(gitDir, 'config'))
        .then((s) => s.mtimeMs)
        .catch(() => null),
      head && upstream
        ? runArgv(gitBin, ['-C', realRoot, 'rev-list', '--left-right', '--count', 'HEAD...@{u}'], {
            cwd: realRoot,
            timeoutMs: 5000
          }).then((res) => {
            if (res.code !== 0) return null
            const parts = res.stdout.toString('utf8').trim().split(/\s+/)
            if (parts.length < 2) return null
            return {
              ahead: Number.parseInt(parts[0], 10) || 0,
              behind: Number.parseInt(parts[1], 10) || 0
            }
          })
        : Promise.resolve(null),
      runArgv(gitBin, ['-C', realRoot, 'ls-files', '--', '.lumen-review', '.lumen-review.json'], {
        cwd: realRoot,
        timeoutMs: 5000
      }),
      runArgv(gitBin, ['-C', realRoot, 'check-ignore', '-q', '.lumen-review/manifest.json'], {
        cwd: realRoot,
        timeoutMs: 5000
      }),
      Promise.all(
        [...aliasCandidates].map(async (alias) => [alias, await resolveSshAlias(alias)] as const)
      )
    ])

    const sshAliases: Record<string, string> = {}
    for (const [alias, host] of aliasEntries) {
      if (host) sshAliases[alias] = host
    }

    const tracked = lsRes.code === 0 && lsRes.stdout.toString('utf8').trim().length > 0
    const ignored = ignRes.code === 0
    const uncommitted =
      statusRes.code === 0
        ? statusRes.stdout
            .toString('utf8')
            .split(/\r?\n/)
            .filter((ln) => ln.trim().length > 0).length
        : 0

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
      gitUserName: userNameRes.code === 0 ? userNameRes.stdout.toString('utf8').trim() || null : null,
      sshAliases
    }
  }

  async gitSync(params: GitSyncParams): Promise<GitSyncResult> {
    const realRoot = await fs.realpath(this.projectDir)
    const gitBin = await getLocalGitBin()
    const remote = validateRemoteName(params.remote)
    const branch = await validateBranchName(gitBin, realRoot, params.branch || 'master')
    const targetBranch = await validateBranchName(gitBin, realRoot, params.targetBranch || branch)

    if (params.action === 'counts') {
      const counts = await countAheadBehindLocal(gitBin, realRoot, remote, targetBranch)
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
      const counts = res.code === 0 ? await countAheadBehindLocal(gitBin, realRoot, remote, targetBranch) : { ahead: 0, behind: 0 }
      return { ok: res.code === 0, code: res.code, ...counts, stderr: redact(res.stderr, [tok]) }
    }
    if (params.action === 'pull_ff') {
      const res = await runGit(['pull', '--ff-only', '--', remote, targetBranch], 45_000)
      const counts = await countAheadBehindLocal(gitBin, realRoot, remote, targetBranch)
      return { ok: res.code === 0, code: res.code, ...counts, stderr: redact(res.stderr, [tok]) }
    }
    if (params.action === 'merge') {
      const res = await runGit(['merge', '--no-edit', `${remote}/${targetBranch}`], 45_000)
      let conflicts: string[] = []
      if (res.code !== 0) {
        const cf = await runArgv(gitBin, ['-C', realRoot, 'diff', '--name-only', '--diff-filter=U'], {
          cwd: realRoot,
          timeoutMs: 10_000
        })
        conflicts = cf.stdout
          .toString('utf8')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      }
      const counts = await countAheadBehindLocal(gitBin, realRoot, remote, targetBranch)
      return { ok: res.code === 0, code: res.code, ...counts, conflicts, stderr: redact(res.stderr, [tok]) }
    }
    if (params.action === 'push') {
      const res = await runGit(['push', '--', remote, `${branch}:${targetBranch}`], 45_000)
      const counts = await countAheadBehindLocal(gitBin, realRoot, remote, targetBranch)
      return { ok: res.code === 0, code: res.code, ...counts, stderr: redact(res.stderr, [tok]) }
    }
    return { ok: false, code: -1, stderr: 'Unsupported action' }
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
      runArgv(gitBin, ['-C', realRoot, 'diff', '--numstat', '-M', ...revArgs, ...tail], {
        cwd: realRoot,
        timeoutMs: 30_000
      }),
      runArgv(gitBin, ['-C', realRoot, 'diff', '-w', '--numstat', '-M', ...revArgs, ...tail], {
        cwd: realRoot,
        timeoutMs: 30_000
      }),
      unified0
        ? runArgv(gitBin, ['-C', realRoot, 'diff', '--no-color', '-U0', ...revArgs, ...tail], {
            cwd: realRoot,
            timeoutMs: 30_000
          })
        : Promise.resolve(null)
    ])

    const numstat: GitDiffStatResult['numstat'] = []
    for (const line of nsRes.stdout.toString('utf8').split(/\r?\n/)) {
      const parts = line.split('\t')
      if (parts.length < 3) continue
      const binary = parts[0] === '-' || parts[1] === '-'
      numstat.push({
        rel: parts[parts.length - 1],
        added: binary ? 0 : Number.parseInt(parts[0], 10) || 0,
        deleted: binary ? 0 : Number.parseInt(parts[1], 10) || 0,
        binary
      })
    }

    const wMap = new Map<string, number>()
    for (const line of wRes.stdout.toString('utf8').split(/\r?\n/)) {
      const parts = line.split('\t')
      if (parts.length >= 3 && parts[0] !== '-') {
        wMap.set(parts[parts.length - 1], (Number.parseInt(parts[0], 10) || 0) + (Number.parseInt(parts[1], 10) || 0))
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

      for (const w of writes) {
        const checkTarget = await resolveContainedReviewPath(realRoot, w.rel, { createParents: false })
        if (w.rel in expect) {
          const expectedSha = expect[w.rel] ?? ''
          const curRaw = await fs.readFile(checkTarget).catch(() => null)
          const curSha = curRaw ? sha256Hex(curRaw) : ''
          if (curSha !== expectedSha) {
            conflicts.push(w.rel)
            continue
          }
        }
        const writeTarget = await resolveContainedReviewPath(realRoot, w.rel, { createParents: true })
        latestMtime = Math.max(latestMtime, await atomicWriteLocal(writeTarget, w.text, realRoot))
      }

      for (const rel of deletes) {
        const target = await resolveContainedReviewPath(realRoot, rel, { createParents: false })
        if (rel in expect) {
          const expectedSha = expect[rel] ?? ''
          const curRaw = await fs.readFile(target).catch(() => null)
          const curSha = curRaw ? sha256Hex(curRaw) : ''
          if (curSha !== expectedSha) {
            conflicts.push(rel)
            continue
          }
        }
        await fs.rm(target, { force: true }).catch(() => {})
      }

      return { ok: conflicts.length === 0, mtimeMs: latestMtime, conflicts }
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

  async gitDiffStat(params: { base: string; target: string; unified0?: boolean; file?: string }): Promise<GitDiffStatResult> {
    return this.exec<GitDiffStatResult>('git_diff_stat', params)
  }

  async gitShowFile(params: { rev: string; rel: string; maxBytes?: number }): Promise<{ found: boolean; text: string; sha256: string }> {
    return this.exec<{ found: boolean; text: string; sha256: string }>('git_show_file', params)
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
