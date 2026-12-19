// Persistence facade for project-local anchored review threads and suggested edits.
// Dual-read/single-write over Storage v2 (.lumen-review/) with legacy .lumen-review.json support
// and baseIds-aware save compatibility shim (F1, F2, F7, F9, F10).
import * as path from 'node:path'
import type { ReviewOp, ReviewState } from '../../src/protocol'
import type { CompileTransport, WorkspaceEntry } from '../transport/index'
import {
  applyReviewOps,
  loadReviewTreeDetailed,
  sanitizeAnchorV2,
  sanitizeMessageV2,
  sanitizeSuggestionV2,
  sanitizeThreadV2
} from './store-v2'

export const REVIEW_FILENAME = '.lumen-review.json'
export const REVIEW_TMP_FILENAME = '.lumen-review.json.tmp'
export const REVIEW_V2_DIRNAME = '.lumen-review'

export function isReviewSidecarName(filename: string | null | undefined): boolean {
  if (!filename) return false
  const base = path.posix.basename(String(filename).replace(/\\/g, '/')).toLowerCase()
  return (
    base === REVIEW_FILENAME ||
    base === REVIEW_TMP_FILENAME ||
    base === REVIEW_V2_DIRNAME ||
    base.startsWith(`${REVIEW_FILENAME}.`) ||
    base.startsWith('.lumen-review.tmp-')
  )
}

export function isReviewSidecarPath(rel: string | null | undefined): boolean {
  if (!rel) return false
  const norm = String(rel).replace(/\\/g, '/')
  const parts = norm.split('/').filter(Boolean)
  if (parts.length === 0) return false
  for (let i = 0; i < parts.length; i += 1) {
    const lower = parts[i].toLowerCase()
    if (lower === REVIEW_V2_DIRNAME || lower.startsWith('.lumen-review.tmp-')) return true
    if (lower === '.lumen' && parts[i + 1]?.toLowerCase() === 'agent-suggestions') return true
  }
  return isReviewSidecarName(parts[parts.length - 1])
}

export function emptyReviewState(): ReviewState {
  return { version: 1, threads: [], suggestions: [] }
}

export const sanitizeAnchor = sanitizeAnchorV2
export const sanitizeMessage = sanitizeMessageV2
export const sanitizeThread = sanitizeThreadV2
export const sanitizeSuggestion = sanitizeSuggestionV2

export function normalizeReviewState(raw: unknown): ReviewState {
  if (!raw || typeof raw !== 'object') return emptyReviewState()
  const obj = raw as Record<string, unknown>
  const threads = Array.isArray(obj.threads)
    ? obj.threads.map(sanitizeThreadV2).filter((t): t is NonNullable<typeof t> => t !== null)
    : []
  const suggestions = Array.isArray(obj.suggestions)
    ? obj.suggestions.map(sanitizeSuggestionV2).filter((s): s is NonNullable<typeof s> => s !== null)
    : []
  return { version: 1, threads, suggestions }
}

export async function loadReviewState({
  projectDir,
  transport,
  workspace,
  onHealed
}: {
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  onHealed?: (paths: string[]) => void
}): Promise<ReviewState> {
  if (!projectDir) return emptyReviewState()
  const loaded = await loadReviewTreeDetailed({ projectDir, transport, workspace, onHealed })
  return loaded.state
}

function anchorsEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

export async function saveReviewState({
  projectDir,
  transport,
  workspace,
  state,
  baseIds,
  author = 'Author'
}: {
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  state: ReviewState
  baseIds?: string[]
  author?: string
}): Promise<{ ok: true; mtimeMs: number }> {
  if (!projectDir) throw Object.assign(new Error('invalid_params: project directory is required'), { code: 'invalid_params' })
  const normalized = normalizeReviewState(state)
  const existing = await loadReviewTreeDetailed({ projectDir, transport, workspace })

  const ops: ReviewOp[] = []
  const diskThreads = new Map(existing.state.threads.map((t) => [t.id, t]))
  const diskSuggestions = new Map(existing.state.suggestions.map((s) => [s.id, s]))
  const incomingThreadIds = new Set(normalized.threads.map((t) => t.id))
  const incomingSuggIds = new Set(normalized.suggestions.map((s) => s.id))
  const baseSet = Array.isArray(baseIds) ? new Set(baseIds) : null

  for (const t of normalized.threads) {
    if (t.source === 'github' || t.external?.kind === 'github') continue
    const prev = diskThreads.get(t.id)
    if (!prev) {
      ops.push({ op: 'thread.create', thread: t })
      continue
    }
    if (t.status !== prev.status && (t.status === 'open' || t.status === 'resolved')) {
      ops.push({ op: 'thread.setStatus', threadId: t.id, status: t.status, at: t.updatedAt || Date.now() })
    }
    if (!anchorsEqual(t.anchor, prev.anchor)) {
      ops.push({ op: 'thread.reanchor', threadId: t.id, anchor: t.anchor })
    }
    const prevMsgIds = new Set(prev.messages.map((m) => m.id))
    for (const msg of t.messages.slice(1)) {
      if (!prevMsgIds.has(msg.id)) {
        ops.push({ op: 'thread.reply', threadId: t.id, message: msg })
      }
    }
  }

  if (baseSet) {
    for (const prev of existing.state.threads) {
      if (prev.source === 'github' || prev.external?.kind === 'github') continue
      if (baseSet.has(prev.id) && !incomingThreadIds.has(prev.id)) {
        ops.push({ op: 'thread.delete', threadId: prev.id })
      }
    }
  }

  for (const s of normalized.suggestions) {
    if (s.source === 'github' || s.external?.kind === 'github') continue
    const prev = diskSuggestions.get(s.id)
    if (!prev) {
      ops.push({ op: 'suggestion.create', suggestion: s })
      continue
    }
    if (
      s.status !== prev.status &&
      (s.status === 'pending' || s.status === 'accepted' || s.status === 'rejected')
    ) {
      ops.push({
        op: 'suggestion.setStatus',
        suggestionId: s.id,
        status: s.status,
        at: s.updatedAt || Date.now()
      })
    }
    if (!anchorsEqual(s.anchor, prev.anchor)) {
      ops.push({ op: 'suggestion.reanchor', suggestionId: s.id, anchor: s.anchor })
    }
  }

  if (baseSet) {
    for (const prev of existing.state.suggestions) {
      if (prev.source === 'github' || prev.external?.kind === 'github') continue
      if (baseSet.has(prev.id) && !incomingSuggIds.has(prev.id)) {
        ops.push({ op: 'suggestion.delete', suggestionId: prev.id })
      }
    }
  }

  if (ops.length > 0 || existing.layout === 'none' || existing.layout === 'legacy') {
    await applyReviewOps({ projectDir, transport, workspace, ops, author })
  }

  return { ok: true, mtimeMs: Date.now() }
}
