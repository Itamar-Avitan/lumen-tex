// Persistent idempotent GitHub outbox (batched PR reviews, replies, resolve/unresolve, backoff, 422 downgrade).
import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import type { GhOutboxEntry, ReviewSuggestion, ReviewThread } from '../../../src/protocol'
import type { CollabBackend } from '../backend'
import { redact } from '../redact'
import { runGh, validateGhHostname } from './cli'
import {
  buildSuggestionBody,
  extractLumenMarker,
  selectPublishFidelity,
  type GraphqlReviewThreadNode
} from './convert'
import { buildCommentableLines, buildLineMapFromDiffU0 } from './linemap'
import { validateOwnerRepo, validatePrNumber } from './pr'
import { syncPrThreads } from './threads'

const OUTBOX_PREFIX = 'gh.outbox:'
const OUTBOX_PAUSE_PREFIX = 'gh.outbox.pause:'
const MAX_OUTBOX_ENTRIES = 500
const MIN_BACKOFF_MS = 2000
const MAX_BACKOFF_MS = 5 * 60 * 1000

const outboxMutexes = new Map<string, Promise<void>>()

async function withOutboxMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = outboxMutexes.get(key) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => next, () => next)
  outboxMutexes.set(key, tail)
  await prev.catch(() => {})
  try {
    return await fn()
  } finally {
    release()
    if (outboxMutexes.get(key) === tail) {
      outboxMutexes.delete(key)
    }
  }
}

function ghOutboxPauseKey(host: string): string {
  return `${OUTBOX_PAUSE_PREFIX}${host}`
}

async function readOutboxPause(orca: OrcaWorkerApi, host: string): Promise<number> {
  try {
    const raw = await orca.storage.get(ghOutboxPauseKey(host))
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0
  } catch {
    return 0
  }
}

async function writeOutboxPause(orca: OrcaWorkerApi, host: string, pausedUntil: number): Promise<void> {
  try {
    if (pausedUntil <= 0) {
      await orca.storage.delete(ghOutboxPauseKey(host)).catch(() => {})
    } else {
      await orca.storage.set(ghOutboxPauseKey(host), pausedUntil)
    }
  } catch {
    // ignore storage errors
  }
}

const RESOLVE_MUTATION = `
mutation($threadId:ID!) {
  resolveReviewThread(input:{threadId:$threadId}) {
    thread { id isResolved }
  }
}`.trim()

const UNRESOLVE_MUTATION = `
mutation($threadId:ID!) {
  unresolveReviewThread(input:{threadId:$threadId}) {
    thread { id isResolved }
  }
}`.trim()

export interface StoredOutboxItem extends GhOutboxEntry {
  nextAttemptAt: number
  downgraded?: boolean
  payload: Record<string, unknown>
}

export function ghOutboxKey(host: string, owner: string, repo: string, pr: number): string {
  return `${OUTBOX_PREFIX}${host}/${owner}/${repo}#${pr}`
}

export async function readOutbox(
  orca: OrcaWorkerApi,
  host: string,
  owner: string,
  repo: string,
  pr: number
): Promise<StoredOutboxItem[]> {
  try {
    const raw = await orca.storage.get(ghOutboxKey(host, owner, repo, pr))
    if (!Array.isArray(raw)) return []
    return raw as unknown as StoredOutboxItem[]
  } catch {
    return []
  }
}

export async function writeOutbox(
  orca: OrcaWorkerApi,
  host: string,
  owner: string,
  repo: string,
  pr: number,
  entries: StoredOutboxItem[]
): Promise<void> {
  const capped = entries.slice(-MAX_OUTBOX_ENTRIES)
  await orca.storage.set(ghOutboxKey(host, owner, repo, pr), capped as unknown as import('orca/worker').JsonValue)
}

export function toPublicOutboxEntries(entries: StoredOutboxItem[]): GhOutboxEntry[] {
  return entries.map((e) => ({
    opId: e.opId,
    kind: e.kind,
    state: e.state,
    itemId: e.itemId,
    summary: e.summary,
    attempts: e.attempts,
    ...(e.lastError ? { lastError: e.lastError } : {}),
    createdAt: e.createdAt
  }))
}

export async function enqueueOutboxItems(
  orca: OrcaWorkerApi,
  host: string,
  owner: string,
  repo: string,
  pr: number,
  items: Array<Omit<StoredOutboxItem, 'opId' | 'attempts' | 'createdAt' | 'nextAttemptAt'> & { opId?: string }>
): Promise<StoredOutboxItem[]> {
  if (items.length === 0) return []
  const key = ghOutboxKey(host, owner, repo, pr)
  return withOutboxMutex(key, async () => {
    const list = await readOutbox(orca, host, owner, repo, pr)
    const now = Date.now()
    const created: StoredOutboxItem[] = items.map((item) => ({
      opId: item.opId ?? randomUUID().replace(/-/g, '').slice(0, 20),
      kind: item.kind,
      state: item.state,
      itemId: item.itemId,
      summary: item.summary,
      attempts: 0,
      ...(item.lastError ? { lastError: item.lastError } : {}),
      createdAt: now,
      nextAttemptAt: 0,
      ...(item.downgraded ? { downgraded: item.downgraded } : {}),
      payload: item.payload
    }))
    list.push(...created)
    await writeOutbox(orca, host, owner, repo, pr, list)
    return created
  })
}

export async function enqueueOutboxItem(
  orca: OrcaWorkerApi,
  host: string,
  owner: string,
  repo: string,
  pr: number,
  item: Omit<StoredOutboxItem, 'opId' | 'attempts' | 'createdAt' | 'nextAttemptAt'> & { opId?: string }
): Promise<StoredOutboxItem> {
  const [created] = await enqueueOutboxItems(orca, host, owner, repo, pr, [item])
  return created
}

export async function mutateOutbox<T>(
  orca: OrcaWorkerApi,
  host: string,
  owner: string,
  repo: string,
  pr: number,
  fn: (entries: StoredOutboxItem[]) => Promise<{ entries: StoredOutboxItem[]; result: T }> | { entries: StoredOutboxItem[]; result: T }
): Promise<T> {
  const key = ghOutboxKey(host, owner, repo, pr)
  return withOutboxMutex(key, async () => {
    const current = await readOutbox(orca, host, owner, repo, pr)
    const { entries, result } = await fn(current)
    await writeOutbox(orca, host, owner, repo, pr, entries)
    return result
  })
}

export interface PublishInputItem {
  kind: 'thread' | 'suggestion'
  thread?: ReviewThread
  suggestion?: ReviewSuggestion
  opId?: string
}

export interface PublishItemResult {
  itemId: string
  fidelity: 'line' | 'file' | 'conversation' | 'queued-needs-push' | 'failed'
  url?: string
  message?: string
  status?: number
  retryAfterSec?: number
  linkedHome?: {
    kind: 'github'
    host: string
    owner: string
    repo: string
    pr: number
    threadNodeId?: string
    rootCommentId?: number
  }
}

interface PreparedComment {
  itemId: string
  opId: string
  fidelity: 'line' | 'file' | 'conversation'
  repoPath: string
  startLine: number
  endLine: number
  body: string
  quotedExcerpt: string
}

async function fetchPrFilesAndCommentable({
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
  backend: CollabBackend
}): Promise<{ filesInPr: Set<string>; commentableByFile: Map<string, Set<number>> }> {
  const filesInPr = new Set<string>()
  const commentableByFile = new Map<string, Set<number>>()
  const res = await runGh<Array<{ filename: string; patch?: string }>>(
    `repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100`,
    { host, runner, ghPath, backend }
  )
  if (res.ok && Array.isArray(res.data)) {
    for (const f of res.data) {
      filesInPr.add(f.filename)
      if (f.patch) {
        commentableByFile.set(f.filename, buildCommentableLines(f.patch))
      }
    }
  }
  return { filesInPr, commentableByFile }
}

function collectOpIdsFromNodes(nodes: GraphqlReviewThreadNode[] | undefined, into: Set<string>): void {
  if (!nodes) return
  for (const node of nodes) {
    for (const c of node.comments?.nodes ?? []) {
      const m = extractLumenMarker(c.body)
      if (m.opId) into.add(m.opId)
    }
  }
}

export async function publishItemsToPr({
  orca,
  backend,
  host,
  owner,
  repo,
  prNumber,
  headOid,
  projectRelToTop,
  items,
  mode = 'review',
  allowDowngrade = true,
  runner,
  ghPath,
  enqueueOnFailure = true
}: {
  orca: OrcaWorkerApi
  backend: CollabBackend
  host: string
  owner: string
  repo: string
  prNumber: number
  headOid: string
  projectRelToTop: string
  items: PublishInputItem[]
  mode?: 'review' | 'individual'
  allowDowngrade?: boolean
  runner: 'local' | 'remote'
  ghPath?: string | null
  enqueueOnFailure?: boolean
}): Promise<{ results: PublishItemResult[] }> {
  const safeHost = validateGhHostname(host)
  const { owner: o, repo: r } = validateOwnerRepo(owner, repo)
  const n = validatePrNumber(prNumber)

  const { filesInPr, commentableByFile } = await fetchPrFilesAndCommentable({
    host: safeHost,
    owner: o,
    repo: r,
    prNumber: n,
    runner,
    ghPath,
    backend
  })

  const results: PublishItemResult[] = []
  const preparedReviewComments: PreparedComment[] = []
  const preparedConvoComments: PreparedComment[] = []

  for (const item of items) {
    const id = item.thread?.id ?? item.suggestion?.id ?? ''
    const anchor = item.thread?.anchor ?? item.suggestion?.anchor
    if (!id || !anchor) {
      results.push({ itemId: id, fidelity: 'failed', message: 'Missing anchor' })
      continue
    }

    const cleanPrefix = projectRelToTop.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    const repoPath = cleanPrefix ? `${cleanPrefix}/${anchor.file}` : anchor.file

    const spanText = item.suggestion ? (anchor.originalText || anchor.anchorText || '') : ''
    const spanLineCount =
      item.suggestion && spanText ? Math.max(1, spanText.replace(/\r\n/g, '\n').split('\n').length) : 1

    // Reverse line map from worktree -> headOid
    let targetLine = anchor.line
    let targetEndLine = anchor.line + spanLineCount - 1
    let needsPush = false
    if (headOid && /^[0-9a-f]{40}$/.test(headOid)) {
      try {
        const diffStat = await backend.gitDiffStat({
          base: headOid,
          target: 'WORKTREE',
          unified0: true,
          file: anchor.file
        })
        const headers = (diffStat.hunks?.[0]?.hunks ?? []).map((h) => h.header).join('\n')
        if (headers) {
          const lm = buildLineMapFromDiffU0(headers)
          const mappedStart = lm.mapNewToOld(anchor.line)
          const mappedEnd = spanLineCount > 1 ? lm.mapNewToOld(anchor.line + spanLineCount - 1) : mappedStart
          if (mappedStart === null || mappedEnd === null || mappedEnd < mappedStart) {
            needsPush = true
          } else {
            targetLine = mappedStart
            targetEndLine = mappedEnd
          }
        }
      } catch {
        // fallback to current line
      }
    }

    const opId =
      item.opId && /^[a-zA-Z0-9_-]{8,64}$/.test(item.opId)
        ? item.opId
        : randomUUID().replace(/-/g, '').slice(0, 20)

    if (needsPush) {
      if (enqueueOnFailure) {
        await enqueueOutboxItem(orca, safeHost, o, r, n, {
          opId,
          kind: 'publish',
          state: 'needs-push',
          itemId: id,
          summary: `Publish ${id} (needs push)`,
          payload: { item, mode, headOid }
        })
      }
      results.push({ itemId: id, fidelity: 'queued-needs-push', message: 'Anchor modified locally; push commit first' })
      continue
    }

    const marker = `<!-- lumen-tex:item=${id} op=${opId} -->`
    const fidelity = selectPublishFidelity(repoPath, targetLine, targetEndLine, commentableByFile, filesInPr)

    if (fidelity !== 'line' && !allowDowngrade) {
      results.push({ itemId: id, fidelity: 'failed', message: 'Target lines are not part of the PR diff' })
      continue
    }

    let body: string
    if (item.suggestion) {
      const shown = headOid ? await backend.gitShowFile({ rev: headOid, rel: anchor.file }).catch(() => null) : null
      const headLines = shown?.found ? shown.text.replace(/\r\n/g, '\n').split('\n') : []
      const baseSlice =
        headLines.length >= targetEndLine && targetLine >= 1
          ? headLines.slice(targetLine - 1, targetEndLine)
          : (anchor.originalText || anchor.anchorText || '').replace(/\r\n/g, '\n').split('\n')
      if (fidelity === 'line') {
        body = buildSuggestionBody(
          item.suggestion.rationale ?? '',
          baseSlice,
          anchor.startCol,
          anchor.endCol,
          item.suggestion.proposedText,
          marker
        )
      } else {
        body = `${item.suggestion.rationale ? `${item.suggestion.rationale}\n\n` : ''}\`\`\`diff\n- ${anchor.originalText}\n+ ${item.suggestion.proposedText}\n\`\`\`\n\n${marker}`
      }
    } else {
      const rootText = item.thread?.messages[0]?.text ?? ''
      const repliesText = (item.thread?.messages.slice(1) ?? [])
        .map((m) => `\n\n> **${m.author}**: ${m.text}`)
        .join('')
      const excerptPrefix =
        fidelity === 'line'
          ? ''
          : fidelity === 'file'
            ? `> L${targetLine}: ${anchor.anchorText.slice(0, 120)}\n\n`
            : `https://${safeHost}/${o}/${r}/blob/${headOid}/${repoPath}#L${targetLine}\n> L${targetLine}: ${anchor.anchorText.slice(0, 120)}\n\n`
      body = `${excerptPrefix}${rootText}${repliesText}\n\n${marker}`
    }

    const prepared: PreparedComment = {
      itemId: id,
      opId,
      fidelity,
      repoPath,
      startLine: targetLine,
      endLine: targetEndLine,
      body,
      quotedExcerpt: anchor.anchorText.slice(0, 120)
    }

    if (fidelity === 'conversation') {
      preparedConvoComments.push(prepared)
    } else {
      preparedReviewComments.push(prepared)
    }
  }

  // Send line/file review comments (bounded to 30 per PR review)
  const MAX_DIRECT_REVIEW_BATCH = 30
  if (preparedReviewComments.length > 0) {
    if (mode === 'review') {
      for (let offset = 0; offset < preparedReviewComments.length; offset += MAX_DIRECT_REVIEW_BATCH) {
        const chunk = preparedReviewComments.slice(offset, offset + MAX_DIRECT_REVIEW_BATCH)
        const commentsPayload = chunk.map((c) =>
          c.fidelity === 'line'
            ? c.startLine < c.endLine
              ? { path: c.repoPath, start_line: c.startLine, start_side: 'RIGHT', line: c.endLine, side: 'RIGHT', body: c.body }
              : { path: c.repoPath, line: c.endLine, side: 'RIGHT', body: c.body }
            : { path: c.repoPath, subject_type: 'file', body: c.body }
        )
        const res = await runGh<{ html_url?: string; id?: number }>(`repos/${o}/${r}/pulls/${n}/reviews`, {
          host: safeHost,
          method: 'POST',
          runner,
          ghPath,
          backend,
          stdinJson: {
            commit_id: headOid,
            event: 'COMMENT',
            body: `Review from Lumen TeX (${chunk.length} comment${chunk.length === 1 ? '' : 's'})`,
            comments: commentsPayload
          }
        })

        if (res.ok) {
          for (const c of chunk) {
            results.push({
              itemId: c.itemId,
              fidelity: c.fidelity,
              url: res.data?.html_url,
              linkedHome: { kind: 'github', host: safeHost, owner: o, repo: r, pr: n }
            })
          }
        } else if (res.status === 422 && allowDowngrade) {
          // Automatic downgrade to file-level once
          const downgradedPayload = chunk.map((c) => ({
            path: c.repoPath,
            subject_type: 'file',
            body: c.fidelity === 'line' ? `> L${c.endLine}: ${c.quotedExcerpt}\n\n${c.body}` : c.body
          }))
          const retryRes = await runGh<{ html_url?: string }>(`repos/${o}/${r}/pulls/${n}/reviews`, {
            host: safeHost,
            method: 'POST',
            runner,
            ghPath,
            backend,
            stdinJson: {
              commit_id: headOid,
              event: 'COMMENT',
              body: `Review from Lumen TeX (${chunk.length} comments)`,
              comments: downgradedPayload
            }
          })
          if (retryRes.ok) {
            for (const c of chunk) {
              results.push({
                itemId: c.itemId,
                fidelity: 'file',
                url: retryRes.data?.html_url,
                linkedHome: { kind: 'github', host: safeHost, owner: o, repo: r, pr: n }
              })
            }
          } else {
            if (enqueueOnFailure) {
              await enqueueOutboxItems(
                orca,
                safeHost,
                o,
                r,
                n,
                chunk.map((c) => ({
                  opId: c.opId,
                  kind: 'publish' as const,
                  state: retryRes.networkError || retryRes.retryAfterSec ? ('pending' as const) : ('failed' as const),
                  itemId: c.itemId,
                  summary: `Publish ${c.itemId}`,
                  lastError: redact(retryRes.error || `HTTP ${retryRes.status}`),
                  downgraded: true,
                  payload: { comment: c, headOid }
                }))
              )
            }
            for (const c of chunk) {
              results.push({
                itemId: c.itemId,
                fidelity: 'failed',
                message: redact(retryRes.error || `HTTP ${retryRes.status}`),
                status: retryRes.status,
                retryAfterSec: retryRes.retryAfterSec
              })
            }
          }
        } else {
          if (enqueueOnFailure) {
            await enqueueOutboxItems(
              orca,
              safeHost,
              o,
              r,
              n,
              chunk.map((c) => ({
                opId: c.opId,
                kind: 'publish' as const,
                state: res.networkError || res.retryAfterSec ? ('pending' as const) : ('failed' as const),
                itemId: c.itemId,
                summary: `Publish ${c.itemId}`,
                lastError: redact(res.error || `HTTP ${res.status}`),
                payload: { comment: c, headOid }
              }))
            )
          }
          for (const c of chunk) {
            results.push({
              itemId: c.itemId,
              fidelity: 'failed',
              message: redact(res.error || `HTTP ${res.status}`),
              status: res.status,
              retryAfterSec: res.retryAfterSec
            })
          }
        }
      }
    } else {
      // Individual mode
      for (let i = 0; i < preparedReviewComments.length; i += 1) {
        const c = preparedReviewComments[i]
        if (i > 0) await new Promise((r) => setTimeout(r, 1000))
        const payload =
          c.fidelity === 'line'
            ? c.startLine < c.endLine
              ? {
                  commit_id: headOid,
                  path: c.repoPath,
                  start_line: c.startLine,
                  start_side: 'RIGHT',
                  line: c.endLine,
                  side: 'RIGHT',
                  body: c.body
                }
              : { commit_id: headOid, path: c.repoPath, line: c.endLine, side: 'RIGHT', body: c.body }
            : { commit_id: headOid, path: c.repoPath, subject_type: 'file', body: c.body }
        const res = await runGh<{ html_url?: string; id?: number }>(`repos/${o}/${r}/pulls/${n}/comments`, {
          host: safeHost,
          method: 'POST',
          runner,
          ghPath,
          backend,
          stdinJson: payload
        })
        if (res.ok) {
          results.push({
            itemId: c.itemId,
            fidelity: c.fidelity,
            url: res.data?.html_url,
            linkedHome: {
              kind: 'github',
              host: safeHost,
              owner: o,
              repo: r,
              pr: n,
              ...(res.data?.id ? { rootCommentId: res.data.id } : {})
            }
          })
        } else {
          if (enqueueOnFailure) {
            await enqueueOutboxItem(orca, safeHost, o, r, n, {
              opId: c.opId,
              kind: 'publish',
              state: res.networkError || res.retryAfterSec ? 'pending' : 'failed',
              itemId: c.itemId,
              summary: `Publish ${c.itemId}`,
              lastError: redact(res.error || `HTTP ${res.status}`),
              payload: { comment: c, headOid }
            })
          }
          results.push({
            itemId: c.itemId,
            fidelity: 'failed',
            message: redact(res.error || `HTTP ${res.status}`),
            status: res.status,
            retryAfterSec: res.retryAfterSec
          })
        }
      }
    }
  }

  // Send conversation-level issue comments
  for (const c of preparedConvoComments) {
    const res = await runGh<{ html_url?: string }>(`repos/${o}/${r}/issues/${n}/comments`, {
      host: safeHost,
      method: 'POST',
      runner,
      ghPath,
      backend,
      stdinJson: { body: c.body }
    })
    if (res.ok) {
      results.push({
        itemId: c.itemId,
        fidelity: 'conversation',
        url: res.data?.html_url,
        linkedHome: { kind: 'github', host: safeHost, owner: o, repo: r, pr: n }
      })
    } else {
      if (enqueueOnFailure) {
        await enqueueOutboxItem(orca, safeHost, o, r, n, {
          opId: c.opId,
          kind: 'publish',
          state: res.networkError || res.retryAfterSec ? 'pending' : 'failed',
          itemId: c.itemId,
          summary: `Publish ${c.itemId}`,
          lastError: redact(res.error || `HTTP ${res.status}`),
          payload: { comment: c, headOid }
        })
      }
      results.push({
        itemId: c.itemId,
        fidelity: 'failed',
        message: redact(res.error || `HTTP ${res.status}`),
        status: res.status,
        retryAfterSec: res.retryAfterSec
      })
    }
  }

  return { results }
}

export async function flushOutbox({
  orca,
  backend,
  host,
  owner,
  repo,
  prNumber,
  headOid,
  projectRelToTop,
  viewerLogin,
  runner,
  ghPath
}: {
  orca: OrcaWorkerApi
  backend: CollabBackend
  host: string
  owner: string
  repo: string
  prNumber: number
  headOid: string | null
  projectRelToTop: string
  viewerLogin: string | null
  runner: 'local' | 'remote'
  ghPath?: string | null
}): Promise<{ entries: GhOutboxEntry[]; flushed: number }> {
  const safeHost = validateGhHostname(host)
  const { owner: o, repo: r } = validateOwnerRepo(owner, repo)
  const n = validatePrNumber(prNumber)
  const key = ghOutboxKey(safeHost, o, r, n)

  return withOutboxMutex(key, async () => {
    const list = await readOutbox(orca, safeHost, o, r, n)
    if (list.length === 0) return { entries: [], flushed: 0 }

    const now = Date.now()
    let flushed = 0
    let pausedUntil = await readOutboxPause(orca, safeHost)
    let needsPushDirty = false

    for (const entry of list) {
      if (entry.state === 'needs-push' && headOid && entry.payload.headOid !== headOid) {
        entry.state = 'pending'
        needsPushDirty = true
      }
    }

    if (pausedUntil > now) {
      if (needsPushDirty) {
        await writeOutbox(orca, safeHost, o, r, n, list)
      }
      return { entries: toPublicOutboxEntries(list), flushed: 0 }
    }
    if (pausedUntil > 0) {
      pausedUntil = 0
      await writeOutboxPause(orca, safeHost, 0)
    }

    const isEligible = (entry: StoredOutboxItem) =>
      entry.state === 'pending' && (!entry.nextAttemptAt || entry.nextAttemptAt <= now)

    const anyEligibleNeedsIdempotency = list.some(
      (e) => isEligible(e) && (e.kind === 'publish' || e.kind === 'reply' || e.kind === 'applied-reply')
    )
    const anyEligibleNeedsIssueComments = list.some((e) => {
      if (!isEligible(e) || e.kind !== 'publish') return false
      const c = e.payload.comment as PreparedComment | undefined
      if (c?.fidelity === 'conversation') return true
      return !c && Boolean(e.payload.item)
    })
    if (!list.some(isEligible)) {
      if (needsPushDirty) {
        await writeOutbox(orca, safeHost, o, r, n, list)
      }
      return { entries: toPublicOutboxEntries(list), flushed: 0 }
    }

    const computeBackoffMs = (attempts: number) =>
      Math.min(MAX_BACKOFF_MS, MIN_BACKOFF_MS * Math.pow(2, Math.max(0, attempts - 1)))

    const failClosedIdempotency = async (errorMsg: string) => {
      const redacted = redact(errorMsg)
      for (const entry of list) {
        if (isEligible(entry) && (entry.kind === 'publish' || entry.kind === 'reply' || entry.kind === 'applied-reply')) {
          entry.state = 'pending'
          entry.nextAttemptAt = now + computeBackoffMs(entry.attempts)
          entry.lastError = redacted
        }
      }
      await writeOutbox(orca, safeHost, o, r, n, list)
      return { entries: toPublicOutboxEntries(list), flushed: 0 }
    }

    // Unconditional idempotency check BEFORE posting (regardless of attempts count)
    const seenOpIds = new Set<string>()
    if (anyEligibleNeedsIdempotency) {
      const synced = await syncPrThreads({
        orca,
        backend,
        host: safeHost,
        owner: o,
        repo: r,
        prNumber: n,
        projectRelToTop,
        viewerLogin,
        runner,
        ghPath,
        force: true
      })
      if (synced.retryAfterSec) {
        pausedUntil = now + Math.max(60, synced.retryAfterSec) * 1000
        await writeOutboxPause(orca, safeHost, pausedUntil)
        if (needsPushDirty) {
          await writeOutbox(orca, safeHost, o, r, n, list)
        }
        return { entries: toPublicOutboxEntries(list), flushed: 0 }
      }
      if (!synced.ok || !synced.rawNodes || synced.complete === false) {
        return failClosedIdempotency(
          synced.complete === false
            ? 'PR review thread pagination limit reached; skipping automatic retry to prevent duplicates'
            : synced.message || 'Idempotency check failed; will retry'
        )
      }
      collectOpIdsFromNodes(synced.rawNodes, seenOpIds)
    }

    if (anyEligibleNeedsIssueComments) {
      const MAX_ISSUE_COMMENT_PAGES = 20
      let issueCommentsComplete = false
      for (let page = 1; page <= MAX_ISSUE_COMMENT_PAGES; page += 1) {
        const icRes = await runGh<Array<{ id?: number; body?: string }>>(
          `repos/${o}/${r}/issues/${n}/comments?per_page=100&page=${page}`,
          { host: safeHost, runner, ghPath, backend }
        )
        if (icRes.retryAfterSec) {
          pausedUntil = now + Math.max(60, icRes.retryAfterSec) * 1000
          await writeOutboxPause(orca, safeHost, pausedUntil)
          if (needsPushDirty) {
            await writeOutbox(orca, safeHost, o, r, n, list)
          }
          return { entries: toPublicOutboxEntries(list), flushed: 0 }
        }
        if (!icRes.ok || !Array.isArray(icRes.data)) {
          return failClosedIdempotency(icRes.error || 'Issue-comment idempotency check failed; will retry')
        }
        for (const comment of icRes.data) {
          const m = extractLumenMarker(comment.body ?? '')
          if (m.opId) seenOpIds.add(m.opId)
        }
        if (icRes.data.length < 100) {
          issueCommentsComplete = true
          break
        }
      }
      if (!issueCommentsComplete) {
        return failClosedIdempotency(
          'PR issue-comment pagination limit reached; skipping automatic retry to prevent duplicates'
        )
      }
    }

    const applyFailure = async (entry: StoredOutboxItem, status: number, errorMsg: string, retryAfterSec?: number) => {
      if (retryAfterSec) {
        pausedUntil = now + Math.max(60, retryAfterSec) * 1000
        await writeOutboxPause(orca, safeHost, pausedUntil)
        entry.state = 'pending'
        entry.nextAttemptAt = pausedUntil
        entry.lastError = redact(errorMsg || 'Rate limited')
        return
      }
      if (status === 401 || (status >= 400 && status < 500 && status !== 429)) {
        entry.state = 'failed'
        entry.lastError = redact(errorMsg || `HTTP ${status}`)
        return
      }
      entry.state = 'pending'
      entry.nextAttemptAt = now + computeBackoffMs(entry.attempts)
      entry.lastError = redact(errorMsg || 'Transient error; will retry')
    }

    const batchReviewGroups = new Map<string, Array<{ entry: StoredOutboxItem; comment: PreparedComment }>>()
    const batchEntrySet = new Set<StoredOutboxItem>()
    const resolvedByIdempotency = new Set<StoredOutboxItem>()

    for (const entry of list) {
      if (!isEligible(entry)) continue
      if (
        (entry.kind === 'publish' || entry.kind === 'reply' || entry.kind === 'applied-reply') &&
        seenOpIds.has(entry.opId)
      ) {
        resolvedByIdempotency.add(entry)
        flushed += 1
        continue
      }
      if (entry.kind === 'publish') {
        const c = entry.payload.comment as PreparedComment | undefined
        const commitId = String(headOid || entry.payload.headOid || '')
        if (c && commitId && c.fidelity !== 'conversation') {
          const group = batchReviewGroups.get(commitId) ?? []
          group.push({ entry, comment: c })
          batchReviewGroups.set(commitId, group)
          batchEntrySet.add(entry)
        }
      }
    }

    const MAX_REVIEW_BATCH = 30
    const batchSucceeded = new Set<StoredOutboxItem>()
    for (const [commitId, fullGroup] of batchReviewGroups) {
      if (pausedUntil > now) break
      for (let offset = 0; offset < fullGroup.length; offset += MAX_REVIEW_BATCH) {
        if (pausedUntil > now) break
        const group = fullGroup.slice(offset, offset + MAX_REVIEW_BATCH)
        for (const { entry } of group) {
          entry.attempts += 1
          entry.state = 'in-flight'
        }
        const buildCommentsPayload = () =>
          group.map(({ entry, comment: c }) => {
            const useFileLevel = Boolean(entry.downgraded) || c.fidelity === 'file'
            const body = useFileLevel && c.fidelity === 'line' ? `> L${c.endLine}: ${c.quotedExcerpt}\n\n${c.body}` : c.body
            return useFileLevel
              ? { path: c.repoPath, subject_type: 'file', body }
              : c.startLine < c.endLine
                ? { path: c.repoPath, start_line: c.startLine, start_side: 'RIGHT', line: c.endLine, side: 'RIGHT', body }
                : { path: c.repoPath, line: c.endLine, side: 'RIGHT', body }
          })

        let res = await runGh(`repos/${o}/${r}/pulls/${n}/reviews`, {
          host: safeHost,
          method: 'POST',
          runner,
          ghPath,
          backend,
          stdinJson: {
            commit_id: commitId,
            event: 'COMMENT',
            body: `Review from Lumen TeX (${group.length} comment${group.length === 1 ? '' : 's'})`,
            comments: buildCommentsPayload()
          }
        })

        if (!res.ok && res.status === 422 && group.some(({ entry, comment: c }) => !entry.downgraded && c.fidelity === 'line')) {
          for (const { entry, comment: c } of group) {
            if (!entry.downgraded && c.fidelity === 'line') {
              entry.downgraded = true
            }
          }
          res = await runGh(`repos/${o}/${r}/pulls/${n}/reviews`, {
            host: safeHost,
            method: 'POST',
            runner,
            ghPath,
            backend,
            stdinJson: {
              commit_id: commitId,
              event: 'COMMENT',
              body: `Review from Lumen TeX (${group.length} comment${group.length === 1 ? '' : 's'})`,
              comments: buildCommentsPayload()
            }
          })
        }

        if (res.ok) {
          for (const { entry } of group) {
            batchSucceeded.add(entry)
            flushed += 1
          }
        } else {
          for (const { entry } of group) {
            await applyFailure(entry, res.status, res.error ?? '', res.retryAfterSec)
          }
        }
      }
    }

    const remaining: StoredOutboxItem[] = []

    for (const entry of list) {
      if (resolvedByIdempotency.has(entry) || batchSucceeded.has(entry)) {
        continue
      }
      if (batchEntrySet.has(entry)) {
        remaining.push(entry)
        continue
      }
      if (!isEligible(entry) || pausedUntil > now) {
        remaining.push(entry)
        continue
      }

      entry.attempts += 1
      entry.state = 'in-flight'

      let ok = false
      let status = 0
      let errorMsg = ''
      let retryAfterSec: number | undefined

      if (entry.kind === 'reply' || entry.kind === 'applied-reply') {
        const rootCommentId = Number(entry.payload.rootCommentId)
        const text = String(entry.payload.text ?? '')
        if (!Number.isSafeInteger(rootCommentId) || rootCommentId <= 0) {
          entry.state = 'failed'
          entry.lastError = 'Missing root comment databaseId'
          remaining.push(entry)
          continue
        }
        const body = `${text}\n\n<!-- lumen-tex:op=${entry.opId} -->`
        const res = await runGh(`repos/${o}/${r}/pulls/${n}/comments/${rootCommentId}/replies`, {
          host: safeHost,
          method: 'POST',
          runner,
          ghPath,
          backend,
          stdinJson: { body }
        })
        ok = res.ok
        status = res.status
        errorMsg = res.error ?? ''
        retryAfterSec = res.retryAfterSec
      } else if (entry.kind === 'resolve' || entry.kind === 'unresolve') {
        const threadNodeId = String(entry.payload.threadNodeId ?? '')
        if (!threadNodeId) {
          entry.state = 'failed'
          entry.lastError = 'Missing GitHub thread node id'
          remaining.push(entry)
          continue
        }
        const mutation = entry.kind === 'resolve' ? RESOLVE_MUTATION : UNRESOLVE_MUTATION
        const res = await runGh('graphql', {
          host: safeHost,
          method: 'POST',
          runner,
          ghPath,
          backend,
          fields: { query: mutation, threadId: threadNodeId }
        })
        ok = res.ok
        status = res.status
        errorMsg = res.error ?? ''
        retryAfterSec = res.retryAfterSec
      } else if (entry.kind === 'publish') {
        const c = entry.payload.comment as PreparedComment | undefined
        const rawItem = entry.payload.item as PublishInputItem | undefined
        const commitId = String(headOid || entry.payload.headOid || '')

        if (!c && rawItem && commitId) {
          const pubRes = await publishItemsToPr({
            orca,
            backend,
            host: safeHost,
            owner: o,
            repo: r,
            prNumber: n,
            headOid: commitId,
            projectRelToTop,
            items: [{ ...rawItem, opId: entry.opId }],
            mode: (entry.payload.mode as 'review' | 'individual') === 'individual' ? 'individual' : 'review',
            allowDowngrade: true,
            runner,
            ghPath,
            enqueueOnFailure: false
          })
          const r0 = pubRes.results[0]
          if (r0 && r0.fidelity !== 'failed' && r0.fidelity !== 'queued-needs-push') {
            flushed += 1
            continue
          }
          if (r0?.fidelity === 'queued-needs-push') {
            entry.state = 'needs-push'
            entry.payload.headOid = commitId
            remaining.push(entry)
            continue
          }
          await applyFailure(
            entry,
            r0?.status ?? 500,
            r0?.message || 'Publish failed after push',
            r0?.retryAfterSec
          )
          remaining.push(entry)
          continue
        }

        if (!c || !commitId) {
          entry.state = 'failed'
          entry.lastError = 'Missing publish payload'
          remaining.push(entry)
          continue
        }

        const res = await runGh(`repos/${o}/${r}/issues/${n}/comments`, {
          host: safeHost,
          method: 'POST',
          runner,
          ghPath,
          backend,
          stdinJson: { body: c.body }
        })
        ok = res.ok
        status = res.status
        errorMsg = res.error ?? ''
        retryAfterSec = res.retryAfterSec
      }

      if (ok) {
        flushed += 1
        continue
      }

      await applyFailure(entry, status, errorMsg, retryAfterSec)
      remaining.push(entry)
    }

    await writeOutbox(orca, safeHost, o, r, n, remaining)
    return { entries: toPublicOutboxEntries(remaining), flushed }
  })
}
