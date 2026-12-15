// GitHub PR detection, listing, linking, and creation (including whole-document review PR).
import type { OrcaWorkerApi } from 'orca/worker'
import type { GithubPrRef } from '../../../src/protocol'
import type { CollabBackend } from '../backend'
import { runGh, validateGhHostname } from './cli'

const SAFE_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const SAFE_REPO_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,99}$/

export function validateOwnerRepo(owner: string, repo: string): { owner: string; repo: string } {
  if (!SAFE_OWNER_RE.test(owner) || !SAFE_REPO_RE.test(repo) || repo === '.' || repo === '..') {
    throw Object.assign(new Error('invalid_params: invalid GitHub owner/repo'), { code: 'invalid_params' })
  }
  return { owner, repo }
}

export function validatePrNumber(pr: unknown): number {
  if (typeof pr !== 'number' || !Number.isSafeInteger(pr) || pr <= 0) {
    throw Object.assign(new Error('invalid_params: PR number must be a positive integer'), { code: 'invalid_params' })
  }
  return pr
}

export function prLinkKey(hostKey: string, projectDir: string, branch: string | null): string {
  return `gh.link:${hostKey}:${projectDir}:${branch ?? ''}`
}

export interface StoredPrLink {
  host: string
  owner: string
  repo: string
  pr: number
}

export async function readStoredPrLink(
  orca: OrcaWorkerApi,
  hostKey: string,
  projectDir: string,
  branch: string | null
): Promise<StoredPrLink | null> {
  try {
    const raw = await orca.storage.get(prLinkKey(hostKey, projectDir, branch))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const obj = raw as Record<string, unknown>
    if (
      typeof obj.host === 'string' &&
      typeof obj.owner === 'string' &&
      typeof obj.repo === 'string' &&
      typeof obj.pr === 'number' &&
      Number.isSafeInteger(obj.pr) &&
      obj.pr > 0
    ) {
      return { host: obj.host, owner: obj.owner, repo: obj.repo, pr: obj.pr }
    }
  } catch {
    // ignore
  }
  return null
}

export async function writeStoredPrLink(
  orca: OrcaWorkerApi,
  hostKey: string,
  projectDir: string,
  branch: string | null,
  link: StoredPrLink | null
): Promise<void> {
  const key = prLinkKey(hostKey, projectDir, branch)
  if (!link) {
    await orca.storage.delete(key).catch(() => {})
    return
  }
  await orca.storage.set(key, link as unknown as import('orca/worker').JsonValue)
}

interface GhRestPr {
  number: number
  html_url: string
  title: string
  state: 'open' | 'closed'
  draft?: boolean
  merged_at?: string | null
  updated_at?: string
  user?: { login?: string } | null
  head?: { sha?: string; ref?: string }
  base?: { ref?: string }
}

function toGithubPrRef(host: string, owner: string, repo: string, raw: GhRestPr): GithubPrRef {
  const state: GithubPrRef['state'] = raw.merged_at ? 'merged' : raw.state === 'closed' ? 'closed' : 'open'
  return {
    host,
    owner,
    repo,
    number: raw.number,
    url: raw.html_url || `https://${host}/${owner}/${repo}/pull/${raw.number}`,
    title: raw.title || `PR #${raw.number}`,
    headRefOid: raw.head?.sha || '',
    baseRefName: raw.base?.ref || 'main',
    isDraft: Boolean(raw.draft),
    state
  }
}

export async function fetchPrByNumber({
  host,
  owner,
  repo,
  prNumber,
  runner,
  ghPath,
  backend
}: {
  host: string
  owner: string
  repo: string
  prNumber: number
  runner: 'local' | 'remote'
  ghPath?: string | null
  backend?: CollabBackend | null
}): Promise<GithubPrRef | null> {
  const h = validateGhHostname(host)
  const { owner: o, repo: r } = validateOwnerRepo(owner, repo)
  const n = validatePrNumber(prNumber)
  const res = await runGh<GhRestPr>(`repos/${o}/${r}/pulls/${n}`, {
    host: h,
    runner,
    ghPath,
    backend
  })
  if (!res.ok || !res.data || typeof res.data.number !== 'number') return null
  return toGithubPrRef(h, o, r, res.data)
}

export async function detectPrForBranch({
  host,
  owner,
  repo,
  branch,
  forkOwner,
  runner,
  ghPath,
  backend
}: {
  host: string
  owner: string
  repo: string
  branch: string
  forkOwner?: string | null
  runner: 'local' | 'remote'
  ghPath?: string | null
  backend?: CollabBackend | null
}): Promise<{ pr: GithubPrRef | null; candidates: GithubPrRef[]; networkError?: boolean }> {
  const h = validateGhHostname(host)
  const { owner: o, repo: r } = validateOwnerRepo(owner, repo)
  const headOwners = [o]
  if (forkOwner && forkOwner !== o && SAFE_OWNER_RE.test(forkOwner)) {
    headOwners.push(forkOwner)
  }

  for (const ho of headOwners) {
    const endpoint = `repos/${o}/${r}/pulls?head=${encodeURIComponent(`${ho}:${branch}`)}&state=open&per_page=5`
    const res = await runGh<GhRestPr[]>(endpoint, { host: h, runner, ghPath, backend })
    if (res.networkError) {
      return { pr: null, candidates: [], networkError: true }
    }
    if (res.ok && Array.isArray(res.data) && res.data.length > 0) {
      const refs = res.data.map((item) => toGithubPrRef(h, o, r, item))
      if (refs.length === 1) return { pr: refs[0], candidates: refs }
      return { pr: refs[0], candidates: refs }
    }
  }
  return { pr: null, candidates: [] }
}

export async function listPrs({
  host,
  owner,
  repo,
  state = 'open',
  mine = false,
  viewerLogin,
  runner,
  ghPath,
  backend
}: {
  host: string
  owner: string
  repo: string
  state?: 'open' | 'all'
  mine?: boolean
  viewerLogin?: string | null
  runner: 'local' | 'remote'
  ghPath?: string | null
  backend?: CollabBackend | null
}): Promise<GithubPrRef[]> {
  const h = validateGhHostname(host)
  const { owner: o, repo: r } = validateOwnerRepo(owner, repo)
  const safeState = state === 'all' ? 'all' : 'open'
  const res = await runGh<GhRestPr[]>(`repos/${o}/${r}/pulls?state=${safeState}&per_page=30`, {
    host: h,
    runner,
    ghPath,
    backend
  })
  if (!res.ok || !Array.isArray(res.data)) return []
  let items = res.data
  if (mine && viewerLogin) {
    items = items.filter((p) => p.user?.login === viewerLogin)
  }
  return items.map((p) => toGithubPrRef(h, o, r, p))
}

export async function createReviewPr({
  host,
  owner,
  repo,
  branch,
  title,
  base,
  draft = true,
  runner,
  ghPath,
  backend
}: {
  host: string
  owner: string
  repo: string
  branch: string
  title: string
  base?: string
  draft?: boolean
  runner: 'local' | 'remote'
  ghPath?: string | null
  backend?: CollabBackend | null
}): Promise<{ ok: boolean; pr?: GithubPrRef; message?: string }> {
  const h = validateGhHostname(host)
  const { owner: o, repo: r } = validateOwnerRepo(owner, repo)

  let baseBranch = base?.trim()
  if (!baseBranch) {
    const repoRes = await runGh<{ default_branch?: string }>(`repos/${o}/${r}`, {
      host: h,
      runner,
      ghPath,
      backend
    })
    baseBranch = repoRes.data?.default_branch || 'main'
  }

  const res = await runGh<GhRestPr & { message?: string }>(`repos/${o}/${r}/pulls`, {
    host: h,
    method: 'POST',
    runner,
    ghPath,
    backend,
    stdinJson: {
      title: title.trim() || `Review: ${branch}`,
      head: branch,
      base: baseBranch,
      draft: Boolean(draft),
      body: 'Review PR created from Lumen TeX. Comment inline or use ```suggestion blocks.'
    }
  })

  if (!res.ok || !res.data || typeof res.data.number !== 'number') {
    return {
      ok: false,
      message: res.error || (res.data as { message?: string } | undefined)?.message || `Failed to create PR (HTTP ${res.status})`
    }
  }
  return { ok: true, pr: toGithubPrRef(h, o, r, res.data) }
}
