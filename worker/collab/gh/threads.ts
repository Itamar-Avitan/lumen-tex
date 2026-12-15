// GitHub PR thread poller (ETag conditional REST + paginated GraphQL), blob LRU, and orca.storage PR cache.
import type { OrcaWorkerApi } from 'orca/worker'
import type { ReviewSuggestion, ReviewThread } from '../../../src/protocol'
import type { CollabBackend } from '../backend'
import { runGh, validateGhHostname } from './cli'
import { ghThreadToReviewItems, repoRelToProjectRel, type GraphqlReviewThreadNode } from './convert'
import { buildLineMapFromDiffU0, type LineMap } from './linemap'
import { validateOwnerRepo, validatePrNumber } from './pr'

const MAX_GRAPHQL_PAGES = 20
const MAX_CACHE_ENTRY_BYTES = 512 * 1024
const MAX_TOTAL_CACHE_BYTES = 5 * 1024 * 1024
const CACHE_PREFIX = 'gh.cache:'
const BLOB_LRU_CAP = 64

const PR_THREADS_QUERY = `
query($owner:String!, $name:String!, $number:Int!, $cursor:String) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      headRefOid
      baseRefOid
      updatedAt
      state
      isDraft
      url
      reviewThreads(first:50, after:$cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          isResolved
          isOutdated
          path
          diffSide
          subjectType
          line
          startLine
          originalLine
          originalStartLine
          comments(first:50) {
            pageInfo { hasNextPage endCursor }
            nodes {
              id
              databaseId
              body
              createdAt
              updatedAt
              url
              author { login }
              commit { oid }
              originalCommit { oid }
            }
          }
        }
      }
    }
  }
}`.trim()

const THREAD_COMMENTS_QUERY = `
query($threadId:ID!, $cursor:String) {
  node(id:$threadId) {
    ... on PullRequestReviewThread {
      comments(first:100, after:$cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          databaseId
          body
          createdAt
          updatedAt
          url
          author { login }
          commit { oid }
          originalCommit { oid }
        }
      }
    }
  }
}`.trim()

export interface CachedPrThreads {
  etag: string | null
  prUpdatedAt: string | null
  headOid: string | null
  fetchedAt: number
  lastCheckedAt: number
  threads: ReviewThread[]
  suggestions: ReviewSuggestion[]
  linkedNativeIds: Record<string, string> // nativeItemId -> ghThreadId
}

export function ghCacheKey(host: string, owner: string, repo: string, pr: number): string {
  return `${CACHE_PREFIX}${host}/${owner}/${repo}#${pr}`
}

export async function readCachedPrThreads(
  orca: OrcaWorkerApi,
  host: string,
  owner: string,
  repo: string,
  pr: number
): Promise<CachedPrThreads | null> {
  try {
    const raw = await orca.storage.get(ghCacheKey(host, owner, repo, pr))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const c = raw as unknown as CachedPrThreads
    if (!Array.isArray(c.threads)) return null
    return {
      etag: typeof c.etag === 'string' ? c.etag : null,
      prUpdatedAt: typeof c.prUpdatedAt === 'string' ? c.prUpdatedAt : null,
      headOid: typeof c.headOid === 'string' ? c.headOid : null,
      fetchedAt: typeof c.fetchedAt === 'number' ? c.fetchedAt : 0,
      lastCheckedAt: typeof c.lastCheckedAt === 'number' ? c.lastCheckedAt : 0,
      threads: c.threads,
      suggestions: Array.isArray(c.suggestions) ? c.suggestions : [],
      linkedNativeIds: c.linkedNativeIds && typeof c.linkedNativeIds === 'object' ? c.linkedNativeIds : {}
    }
  } catch {
    return null
  }
}

export async function writeCachedPrThreads(
  orca: OrcaWorkerApi,
  host: string,
  owner: string,
  repo: string,
  pr: number,
  entry: CachedPrThreads
): Promise<void> {
  const key = ghCacheKey(host, owner, repo, pr)
  let trimmed = entry
  let json = JSON.stringify(trimmed)
  if (Buffer.byteLength(json, 'utf8') > MAX_CACHE_ENTRY_BYTES) {
    // Trim suggestions/oldest threads to stay under 512 KiB
    trimmed = {
      ...entry,
      threads: entry.threads.slice(0, Math.max(1, Math.floor(entry.threads.length / 2))),
      suggestions: entry.suggestions.slice(0, Math.max(1, Math.floor(entry.suggestions.length / 2)))
    }
    json = JSON.stringify(trimmed)
    if (Buffer.byteLength(json, 'utf8') > MAX_CACHE_ENTRY_BYTES) return
  }
  await orca.storage.set(key, trimmed as unknown as import('orca/worker').JsonValue)

  // LRU eviction across PR caches to keep total <= 5 MiB
  try {
    const allKeys = (await orca.storage.keys()).filter((k) => k.startsWith(CACHE_PREFIX))
    if (allKeys.length <= 1) return
    const items: Array<{ key: string; bytes: number; fetchedAt: number }> = []
    let total = 0
    for (const k of allKeys) {
      const val = await orca.storage.get(k)
      if (!val) continue
      const bytes = Buffer.byteLength(JSON.stringify(val), 'utf8')
      const fetchedAt =
        typeof val === 'object' && !Array.isArray(val) && typeof (val as { fetchedAt?: unknown }).fetchedAt === 'number'
          ? ((val as { fetchedAt: number }).fetchedAt)
          : 0
      items.push({ key: k, bytes, fetchedAt })
      total += bytes
    }
    if (total > MAX_TOTAL_CACHE_BYTES) {
      items.sort((a, b) => a.fetchedAt - b.fetchedAt)
      for (const item of items) {
        if (total <= MAX_TOTAL_CACHE_BYTES) break
        if (item.key === key) continue
        await orca.storage.delete(item.key).catch(() => {})
        total -= item.bytes
      }
    }
  } catch {
    // ignore LRU housekeeping errors
  }
}

// In-memory LRU blob cache keyed by `oid:path`
const blobLru = new Map<string, string | null>()

async function fetchBlobAtOid({
  oid,
  repoPath,
  relPath,
  backend,
  host,
  owner,
  repo,
  runner,
  ghPath
}: {
  oid: string
  repoPath: string
  relPath: string
  backend: CollabBackend
  host: string
  owner: string
  repo: string
  runner: 'local' | 'remote'
  ghPath?: string | null
}): Promise<string | null> {
  const key = `${oid}:${repoPath}`
  if (blobLru.has(key)) {
    const val = blobLru.get(key)!
    blobLru.delete(key)
    blobLru.set(key, val)
    return val
  }

  let text: string | null = null
  try {
    const shown = await backend.gitShowFile({ rev: oid, rel: relPath })
    if (shown.found) text = shown.text
  } catch {
    text = null
  }

  if (text === null) {
    const encodedPath = repoPath
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/')
    const res = await runGh(`repos/${owner}/${repo}/contents/${encodedPath}?ref=${oid}`, {
      host,
      runner,
      ghPath,
      backend,
      headers: { Accept: 'application/vnd.github.raw' }
    }).catch(() => null)
    if (res?.ok && typeof res.body === 'string') {
      text = res.body
    }
  }

  blobLru.set(key, text)
  if (blobLru.size > BLOB_LRU_CAP) {
    const oldest = blobLru.keys().next().value
    if (oldest !== undefined) blobLru.delete(oldest)
  }
  return text
}

interface GraphqlPullData {
  data?: {
    repository?: {
      pullRequest?: {
        headRefOid: string
        baseRefOid: string
        updatedAt: string
        state: 'OPEN' | 'CLOSED' | 'MERGED'
        isDraft: boolean
        url: string
        reviewThreads?: {
          pageInfo: { hasNextPage: boolean; endCursor: string | null }
          nodes: GraphqlReviewThreadNode[]
        }
      } | null
    } | null
  }
}

export async function syncPrThreads({
  orca,
  backend,
  host,
  owner,
  repo,
  prNumber,
  projectRelToTop,
  viewerLogin,
  runner,
  ghPath,
  overlays,
  readWorkingFile,
  force = false
}: {
  orca: OrcaWorkerApi
  backend: CollabBackend
  host: string
  owner: string
  repo: string
  prNumber: number
  projectRelToTop: string
  viewerLogin: string | null
  runner: 'local' | 'remote'
  ghPath?: string | null
  overlays?: Map<string, string>
  readWorkingFile?: (rel: string) => Promise<string | null>
  force?: boolean
}): Promise<{
  ok: boolean
  changed: boolean
  stale: boolean
  fetchedAt: number | null
  headOid: string | null
  prState?: 'OPEN' | 'CLOSED' | 'MERGED'
  threads: ReviewThread[]
  suggestions: ReviewSuggestion[]
  rawNodes?: GraphqlReviewThreadNode[]
  complete?: boolean
  message?: string
  unauthorized?: boolean
  retryAfterSec?: number
}> {
  const safeHost = validateGhHostname(host)
  const { owner: o, repo: r } = validateOwnerRepo(owner, repo)
  const n = validatePrNumber(prNumber)

  const cached = await readCachedPrThreads(orca, safeHost, o, r, n)
  const now = Date.now()
  const safetyNetExpired = !cached || now - cached.fetchedAt >= 5 * 60 * 1000

  // 1. Cheap ETag conditional REST check
  if (!force && cached?.etag) {
    const check = await runGh<{ updated_at?: string; head?: { sha?: string }; state?: string }>(`repos/${o}/${r}/pulls/${n}`, {
      host: safeHost,
      runner,
      ghPath,
      backend,
      headers: { 'If-None-Match': cached.etag }
    })
    if (check.status === 401) {
      return {
        ok: false,
        changed: false,
        stale: true,
        fetchedAt: cached.fetchedAt || null,
        headOid: cached.headOid,
        threads: cached.threads,
        suggestions: cached.suggestions,
        unauthorized: true,
        message: check.error || 'GitHub authentication required'
      }
    }
    if (check.retryAfterSec) {
      return {
        ok: false,
        changed: false,
        stale: true,
        fetchedAt: cached.fetchedAt || null,
        headOid: cached.headOid,
        threads: cached.threads,
        suggestions: cached.suggestions,
        retryAfterSec: check.retryAfterSec,
        message: 'GitHub rate limit reached; serving cached threads'
      }
    }
    if (check.status === 304 && !safetyNetExpired) {
      cached.lastCheckedAt = now
      await writeCachedPrThreads(orca, safeHost, o, r, n, cached)
      return {
        ok: true,
        changed: false,
        stale: false,
        fetchedAt: cached.fetchedAt,
        headOid: cached.headOid,
        threads: cached.threads,
        suggestions: cached.suggestions
      }
    }
    if (check.networkError || !check.ok) {
      return {
        ok: false,
        changed: false,
        stale: true,
        fetchedAt: cached.fetchedAt || null,
        headOid: cached.headOid,
        threads: cached.threads,
        suggestions: cached.suggestions,
        message: check.error || 'Offline; serving cached GitHub threads'
      }
    }
    if (
      !safetyNetExpired &&
      check.data &&
      check.data.updated_at === cached.prUpdatedAt &&
      check.data.head?.sha === cached.headOid
    ) {
      cached.etag = check.headers.etag ?? cached.etag
      cached.lastCheckedAt = now
      await writeCachedPrThreads(orca, safeHost, o, r, n, cached)
      return {
        ok: true,
        changed: false,
        stale: false,
        fetchedAt: cached.fetchedAt,
        headOid: cached.headOid,
        threads: cached.threads,
        suggestions: cached.suggestions
      }
    }
  }

  // Also grab fresh ETag via REST if we didn't have one
  let latestEtag = cached?.etag ?? null
  if (!latestEtag || force) {
    const restPr = await runGh<{ updated_at?: string; head?: { sha?: string } }>(`repos/${o}/${r}/pulls/${n}`, {
      host: safeHost,
      runner,
      ghPath,
      backend
    })
    if (restPr.status === 401) {
      return {
        ok: false,
        changed: false,
        stale: true,
        fetchedAt: cached?.fetchedAt ?? null,
        headOid: cached?.headOid ?? null,
        threads: cached?.threads ?? [],
        suggestions: cached?.suggestions ?? [],
        unauthorized: true,
        message: restPr.error || 'GitHub authentication required'
      }
    }
    if (restPr.retryAfterSec) {
      return {
        ok: false,
        changed: false,
        stale: true,
        fetchedAt: cached?.fetchedAt ?? null,
        headOid: cached?.headOid ?? null,
        threads: cached?.threads ?? [],
        suggestions: cached?.suggestions ?? [],
        retryAfterSec: restPr.retryAfterSec,
        message: 'GitHub rate limit reached'
      }
    }
    if (restPr.networkError || !restPr.ok) {
      return {
        ok: false,
        changed: false,
        stale: true,
        fetchedAt: cached?.fetchedAt ?? null,
        headOid: cached?.headOid ?? null,
        threads: cached?.threads ?? [],
        suggestions: cached?.suggestions ?? [],
        message: restPr.error || 'Failed to fetch PR metadata'
      }
    }
    latestEtag = restPr.headers.etag ?? latestEtag
  }

  // 2. Paginated GraphQL fetch
  const allNodes: GraphqlReviewThreadNode[] = []
  let cursor: string | null = null
  let headRefOid: string | null = null
  let prUpdatedAt: string | null = null
  let prState: 'OPEN' | 'CLOSED' | 'MERGED' | undefined
  let threadsPaginationComplete = true

  for (let page = 0; page < MAX_GRAPHQL_PAGES; page += 1) {
    const fields: Record<string, string> = {
      query: PR_THREADS_QUERY,
      owner: o,
      name: r
    }
    if (cursor) fields.cursor = cursor
    const gqlRes = await runGh<GraphqlPullData>('graphql', {
      host: safeHost,
      method: 'POST',
      runner,
      ghPath,
      backend,
      fields,
      intFields: { number: n }
    })

    if (gqlRes.status === 401) {
      return {
        ok: false,
        changed: false,
        stale: true,
        fetchedAt: cached?.fetchedAt ?? null,
        headOid: cached?.headOid ?? null,
        threads: cached?.threads ?? [],
        suggestions: cached?.suggestions ?? [],
        unauthorized: true,
        message: gqlRes.error || 'GitHub authentication required'
      }
    }
    if (gqlRes.retryAfterSec) {
      return {
        ok: false,
        changed: false,
        stale: true,
        fetchedAt: cached?.fetchedAt ?? null,
        headOid: cached?.headOid ?? null,
        threads: cached?.threads ?? [],
        suggestions: cached?.suggestions ?? [],
        retryAfterSec: gqlRes.retryAfterSec,
        message: 'GitHub rate limit reached'
      }
    }
    if (!gqlRes.ok || !gqlRes.data?.data?.repository?.pullRequest) {
      return {
        ok: false,
        changed: false,
        stale: true,
        fetchedAt: cached?.fetchedAt ?? null,
        headOid: cached?.headOid ?? null,
        threads: cached?.threads ?? [],
        suggestions: cached?.suggestions ?? [],
        message: gqlRes.error || 'Failed to query PR review threads'
      }
    }

    const prData = gqlRes.data.data.repository.pullRequest
    headRefOid = prData.headRefOid
    prUpdatedAt = prData.updatedAt
    prState = prData.state
    const rt = prData.reviewThreads
    if (rt?.nodes) allNodes.push(...rt.nodes)
    const hasNext = Boolean(rt?.pageInfo?.hasNextPage)
    const endCursor = rt?.pageInfo?.endCursor ?? null
    if (!hasNext) break
    if (!endCursor || page + 1 >= MAX_GRAPHQL_PAGES) {
      threadsPaginationComplete = false
      break
    }
    cursor = endCursor
  }

  // Paginate remaining comments on threads that have > 50 comments
  let commentsPaginationComplete = true
  for (const node of allNodes) {
    const commentConn = node.comments as {
      pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
      nodes: GraphqlReviewThreadNode['comments']['nodes']
    }
    let cPageInfo = commentConn?.pageInfo
    let commentPages = 0
    while (cPageInfo?.hasNextPage) {
      if (!cPageInfo.endCursor || commentPages >= MAX_GRAPHQL_PAGES) {
        commentsPaginationComplete = false
        break
      }
      commentPages += 1
      const cRes = await runGh<{
        data?: {
          node?: {
            comments?: {
              pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
              nodes?: GraphqlReviewThreadNode['comments']['nodes']
            }
          } | null
        }
      }>('graphql', {
        host: safeHost,
        method: 'POST',
        runner,
        ghPath,
        backend,
        fields: {
          query: THREAD_COMMENTS_QUERY,
          threadId: node.id,
          cursor: cPageInfo.endCursor
        }
      })

      if (cRes.status === 401) {
        return {
          ok: false,
          changed: false,
          stale: true,
          fetchedAt: cached?.fetchedAt ?? null,
          headOid: cached?.headOid ?? null,
          threads: cached?.threads ?? [],
          suggestions: cached?.suggestions ?? [],
          unauthorized: true,
          message: cRes.error || 'GitHub authentication required'
        }
      }
      if (cRes.retryAfterSec) {
        return {
          ok: false,
          changed: false,
          stale: true,
          fetchedAt: cached?.fetchedAt ?? null,
          headOid: cached?.headOid ?? null,
          threads: cached?.threads ?? [],
          suggestions: cached?.suggestions ?? [],
          retryAfterSec: cRes.retryAfterSec,
          message: 'GitHub rate limit reached'
        }
      }
      if (!cRes.ok || !cRes.data?.data?.node?.comments) {
        return {
          ok: false,
          changed: false,
          stale: true,
          fetchedAt: cached?.fetchedAt ?? null,
          headOid: cached?.headOid ?? null,
          threads: cached?.threads ?? [],
          suggestions: cached?.suggestions ?? [],
          message: cRes.error || 'Failed to query thread comments'
        }
      }

      const nextConn = cRes.data.data.node.comments
      if (Array.isArray(nextConn.nodes) && nextConn.nodes.length > 0) {
        node.comments.nodes.push(...nextConn.nodes)
      }
      cPageInfo = nextConn.pageInfo
    }
  }

  // 3. Build line maps & fetch blobs per unique (oid, path)
  const lineMapCache = new Map<string, LineMap | null>()
  const workingTextCache = new Map<string, string | null>()
  const threads: ReviewThread[] = []
  const suggestions: ReviewSuggestion[] = []
  const linkedNativeIds: Record<string, string> = {}

  for (const node of allNodes) {
    const first = node.comments?.nodes?.[0]
    const oid = (node.isOutdated ? first?.originalCommit?.oid : first?.commit?.oid) ?? first?.commit?.oid ?? headRefOid
    const repoPath = node.path.replace(/\\/g, '/').replace(/^\/+/, '')
    const { rel: projRel, outsideProject } = repoRelToProjectRel(node.path, projectRelToTop)

    let blobText: string | null = null
    if (oid && /^[0-9a-f]{40}$/.test(oid)) {
      if (!outsideProject) {
        blobText = await fetchBlobAtOid({
          oid,
          repoPath,
          relPath: projRel,
          backend,
          host: safeHost,
          owner: o,
          repo: r,
          runner,
          ghPath
        })
      } else {
        const encodedPath = repoPath
          .split('/')
          .map((seg) => encodeURIComponent(seg))
          .join('/')
        const res = await runGh(`repos/${o}/${r}/contents/${encodedPath}?ref=${oid}`, {
          host: safeHost,
          runner,
          ghPath,
          backend,
          headers: { Accept: 'application/vnd.github.raw' }
        }).catch(() => null)
        if (res?.ok && typeof res.body === 'string') {
          blobText = res.body
        }
      }
    }

    let lineMap: LineMap | null = null
    if (!outsideProject && oid && /^[0-9a-f]{40}$/.test(oid) && node.subjectType !== 'FILE') {
      const lmKey = `${oid}:${projRel}`
      if (!lineMapCache.has(lmKey)) {
        try {
          const ds = await backend.gitDiffStat({ base: oid, target: 'WORKTREE', unified0: true, file: projRel })
          const hunks = (ds.hunks?.[0]?.hunks ?? []).map((h) => ({
            oldStart: h.oldStart,
            oldCount: h.oldLines,
            newStart: h.newStart,
            newCount: h.newLines
          }))
          lineMapCache.set(lmKey, hunks.length > 0 ? buildLineMapFromDiffU0(ds.hunks![0].hunks.map((h) => h.header).join('\n')) : null)
        } catch {
          lineMapCache.set(lmKey, null)
        }
      }
      lineMap = lineMapCache.get(lmKey) ?? null
    }

    let workingText: string | null = null
    if (!outsideProject) {
      if (!workingTextCache.has(projRel)) {
        let wt: string | null = null
        if (overlays) {
          for (const [ovKey, ovText] of overlays) {
            if (ovKey.replace(/\\/g, '/').endsWith(`/${projRel}`) || ovKey === projRel) {
              wt = ovText
              break
            }
          }
        }
        if (wt === null && readWorkingFile) {
          wt = await readWorkingFile(projRel).catch(() => null)
        }
        workingTextCache.set(projRel, wt)
      }
      workingText = workingTextCache.get(projRel) ?? null
    }

    const converted = ghThreadToReviewItems(node, {
      host: safeHost,
      owner: o,
      repo: r,
      prNumber: n,
      projectRelToTop,
      viewerLogin,
      blobTextAtOid: blobText,
      lineMap,
      workingText
    })
    threads.push(converted.thread)
    suggestions.push(...converted.suggestions)
    if (converted.linkedItemId) {
      linkedNativeIds[converted.linkedItemId] = converted.thread.id
    }
  }

  const nextEntry: CachedPrThreads = {
    etag: latestEtag,
    prUpdatedAt,
    headOid: headRefOid,
    fetchedAt: now,
    lastCheckedAt: now,
    threads,
    suggestions,
    linkedNativeIds
  }
  await writeCachedPrThreads(orca, safeHost, o, r, n, nextEntry)

  const changed =
    !cached ||
    cached.headOid !== headRefOid ||
    cached.prUpdatedAt !== prUpdatedAt ||
    JSON.stringify(cached.threads) !== JSON.stringify(threads)

  return {
    ok: true,
    changed,
    stale: false,
    fetchedAt: now,
    headOid: headRefOid,
    prState,
    threads,
    suggestions,
    rawNodes: allNodes,
    complete: threadsPaginationComplete && commentsPaginationComplete
  }
}
