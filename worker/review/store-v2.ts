// Storage v2: per-item .lumen-review/ tree, deterministic serialization, dual-read, and atomic ops.
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import type {
  ReviewAnchor,
  ReviewApplyResult,
  ReviewExternalRef,
  ReviewMessage,
  ReviewOp,
  ReviewState,
  ReviewStateMeta,
  ReviewSuggestion,
  ReviewThread
} from '../../src/protocol'
import { createCollabBackend, type CollabBackend, type ReviewTreeReadResult } from '../collab/backend'
import { hostKeyOf } from '../collab/detect'
import type { CompileTransport, WorkspaceEntry } from '../transport/index'
import { hasConflictMarkers, healConflictedRecord, healConflictedRecordWithGitFallback } from './heal'
import { migrateV1ToV2 } from './migrate'

const reviewMutexes = new Map<string, Promise<void>>()

async function withProjectReviewMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = reviewMutexes.get(key) ?? Promise.resolve()
  let release!: () => void
  const next = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = prev.then(() => next, () => next)
  reviewMutexes.set(key, tail)
  await prev.catch(() => {})
  try {
    return await fn()
  } finally {
    release()
    if (reviewMutexes.get(key) === tail) {
      reviewMutexes.delete(key)
    }
  }
}

export const REVIEW_V2_DIR = '.lumen-review'
export const REVIEW_V2_MANIFEST = '.lumen-review/manifest.json'
export const SAFE_REVIEW_ID_RE = /^[A-Za-z0-9_-]{1,80}$/
export const MAX_RECORD_BYTES = 256 * 1024
export const MAX_RECORDS = 5000
export const MAX_TREE_BYTES = 8 * 1024 * 1024

const KNOWN_THREAD_SOURCES = new Set(['local', 'overleaf', 'latex-comment', 'github'])
const KNOWN_SUGGESTION_SOURCES = new Set(['local', 'changes-pkg', 'track', 'github', 'agent'])

const BASE32_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'

export const KEY_ORDER = [
  'schema',
  'kind',
  'createdBy',
  'migratedFrom',
  'id',
  'threadId',
  'anchor',
  'file',
  'line',
  'startCol',
  'endCol',
  'anchorText',
  'beforeText',
  'afterText',
  'originalText',
  'baseCommit',
  'proposedText',
  'author',
  'rationale',
  'source',
  'status',
  'value',
  'at',
  'by',
  'root',
  'text',
  'track',
  'groupId',
  'orphaned',
  'agent',
  'label',
  'createdAt',
  'editedAt',
  'deleted',
  'home',
  'host',
  'owner',
  'repo',
  'pr',
  'threadNodeId',
  'rootCommentId',
  'url',
  'outdated',
  'mapping',
  'externalId',
  'external',
  'readOnly',
  'legacyId',
  'sha256',
  'items'
] as const

const KEY_RANK = new Map<string, number>(KEY_ORDER.map((k, idx) => [k, idx]))

function sortObjectKeys(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(sortObjectKeys)
  if (!val || typeof val !== 'object') return val
  const obj = val as Record<string, unknown>
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined)
  keys.sort((a, b) => {
    const ra = KEY_RANK.get(a)
    const rb = KEY_RANK.get(b)
    if (ra !== undefined && rb !== undefined) return ra - rb
    if (ra !== undefined) return -1
    if (rb !== undefined) return 1
    return a.localeCompare(b)
  })
  const out: Record<string, unknown> = {}
  for (const k of keys) {
    out[k] = sortObjectKeys(obj[k])
  }
  return out
}

export function serializeRecordV2(record: unknown): string {
  return `${JSON.stringify(sortObjectKeys(record), null, 2)}\n`
}

export function newReviewId(kind: 't' | 'r' | 's'): string {
  const time36 = Date.now().toString(36)
  const bytes = randomBytes(8)
  let rand = ''
  for (let i = 0; i < 8; i += 1) {
    rand += BASE32_ALPHABET[bytes[i] % BASE32_ALPHABET.length]
  }
  return `${kind}_${time36}${rand}`
}

export function toSafeReviewId(id: string): { id: string; legacyId: string | null } {
  if (SAFE_REVIEW_ID_RE.test(id)) {
    return { id, legacyId: null }
  }
  const h = createHash('sha256').update(id).digest('hex').slice(0, 24)
  return { id: `l_${h}`, legacyId: id }
}

export interface StatusRegisterV2 {
  value: string
  at: number
  by: string
}

export interface TombstoneV2 {
  at: number
  by: string
}

export interface HomeRefV2 {
  kind: 'github'
  host: string
  owner: string
  repo: string
  pr: number
  threadNodeId?: string
  rootCommentId?: number
}

export interface ManifestV2 {
  schema: 2
  createdBy: string
  migratedFrom?: { sha256: string; items: number; at: number } | null
}

export interface ConflictRecoveryV2 {
  mode: 'git-history'
  rawText: string
  truncated?: boolean
}

export interface ThreadRecordV2 {
  schema: 2
  kind: 'thread'
  id: string
  anchor: ReviewAnchor
  source: string
  status: StatusRegisterV2
  root: ReviewMessage
  createdAt: number
  deleted: TombstoneV2 | null
  home: HomeRefV2 | null
  externalId?: string
  external?: ReviewExternalRef
  readOnly?: boolean
  legacyId?: string | null
  conflictRecovery?: ConflictRecoveryV2
}

export interface ReplyRecordV2 {
  schema: 2
  kind: 'reply'
  id: string
  threadId: string
  author: string
  text: string
  createdAt: number
  editedAt: number | null
  deleted: TombstoneV2 | null
  external?: { id: string; url?: string }
  agent?: { kind: string; label: string }
  conflictRecovery?: ConflictRecoveryV2
}

export interface SuggestionRecordV2 {
  schema: 2
  kind: 'suggestion'
  id: string
  anchor: ReviewAnchor
  proposedText: string
  author: string
  rationale?: string
  source: string
  status: StatusRegisterV2
  createdAt: number
  deleted: TombstoneV2 | null
  home: HomeRefV2 | null
  track?: ReviewSuggestion['track']
  agent?: ReviewSuggestion['agent']
  threadId?: string
  external?: ReviewExternalRef
  readOnly?: boolean
  legacyId?: string | null
  conflictRecovery?: ConflictRecoveryV2
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function sanitizeAnchorV2(raw: unknown): ReviewAnchor | null {
  if (!raw || typeof raw !== 'object') return null
  const a = raw as Record<string, unknown>
  if (typeof a.file !== 'string' || !a.file) return null
  const line = Number.isInteger(a.line) && (a.line as number) >= 1 ? (a.line as number) : 1
  const startCol = Number.isInteger(a.startCol) && (a.startCol as number) >= 0 ? (a.startCol as number) : 0
  const endCol = Number.isInteger(a.endCol) && (a.endCol as number) >= startCol ? (a.endCol as number) : startCol
  return {
    file: a.file.replace(/\\/g, '/'),
    line,
    startCol,
    endCol,
    anchorText: typeof a.anchorText === 'string' ? a.anchorText : '',
    beforeText: typeof a.beforeText === 'string' ? a.beforeText : '',
    afterText: typeof a.afterText === 'string' ? a.afterText : '',
    originalText: typeof a.originalText === 'string' ? a.originalText : '',
    ...(typeof a.baseCommit === 'string' && a.baseCommit ? { baseCommit: a.baseCommit } : {})
  }
}

function sanitizeExternal(raw: unknown): ReviewExternalRef | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const e = raw as Record<string, unknown>
  if (e.kind !== 'github' && e.kind !== 'overleaf') return undefined
  return {
    kind: e.kind,
    ...(typeof e.url === 'string' ? { url: e.url } : {}),
    ...(typeof e.host === 'string' ? { host: e.host } : {}),
    ...(typeof e.owner === 'string' ? { owner: e.owner } : {}),
    ...(typeof e.repo === 'string' ? { repo: e.repo } : {}),
    ...(typeof e.pr === 'number' && Number.isSafeInteger(e.pr) ? { pr: e.pr } : {}),
    ...(typeof e.threadNodeId === 'string' ? { threadNodeId: e.threadNodeId } : {}),
    ...(typeof e.rootCommentId === 'number' && Number.isSafeInteger(e.rootCommentId) ? { rootCommentId: e.rootCommentId } : {}),
    ...(typeof e.outdated === 'boolean' ? { outdated: e.outdated } : {}),
    ...(e.mapping === 'exact' || e.mapping === 'approximate' || e.mapping === 'unmapped' ? { mapping: e.mapping } : {})
  }
}

function sanitizeAgent(raw: unknown): { kind: string; label: string } | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const a = raw as Record<string, unknown>
  if (typeof a.kind !== 'string' || !a.kind || typeof a.label !== 'string' || !a.label) return undefined
  return { kind: a.kind, label: a.label }
}

function sanitizeTrack(raw: unknown): ReviewSuggestion['track'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const t = raw as Record<string, unknown>
  if ((t.kind !== 'insert' && t.kind !== 'delete') || typeof t.text !== 'string' || typeof t.groupId !== 'string' || !t.groupId) {
    return undefined
  }
  return {
    kind: t.kind,
    text: t.text,
    groupId: t.groupId,
    ...(typeof t.orphaned === 'boolean' ? { orphaned: t.orphaned } : {})
  }
}

export function sanitizeMessageV2(raw: unknown): ReviewMessage | null {
  if (!raw || typeof raw !== 'object') return null
  const m = raw as Record<string, unknown>
  if (typeof m.id !== 'string' || !m.id || typeof m.text !== 'string') return null
  const agent = sanitizeAgent(m.agent)
  let external: ReviewMessage['external']
  if (m.external && typeof m.external === 'object') {
    const ext = m.external as Record<string, unknown>
    if (typeof ext.id === 'string' && ext.id) {
      external = { id: ext.id, ...(typeof ext.url === 'string' ? { url: ext.url } : {}) }
    }
  }
  return {
    id: m.id,
    author: typeof m.author === 'string' && m.author.trim() ? m.author : 'Author',
    text: m.text,
    createdAt: typeof m.createdAt === 'number' && Number.isFinite(m.createdAt) ? m.createdAt : Date.now(),
    ...(external ? { external } : {}),
    ...(m.pending === true ? { pending: true } : {}),
    ...(agent ? { agent } : {})
  }
}

export function sanitizeThreadV2(raw: unknown): ReviewThread | null {
  if (!raw || typeof raw !== 'object') return null
  const t = raw as Record<string, unknown>
  const anchor = sanitizeAnchorV2(t.anchor)
  if (typeof t.id !== 'string' || !t.id || !anchor) return null
  const status = t.status === 'resolved' || t.status === 'drifted' ? t.status : 'open'
  const rawSource = typeof t.source === 'string' && t.source ? t.source : 'local'
  const isKnown = KNOWN_THREAD_SOURCES.has(rawSource)
  const source = rawSource as ReviewThread['source']
  const external = sanitizeExternal(t.external)
  const readOnly = !isKnown ? true : t.readOnly === true ? true : undefined
  const messages = Array.isArray(t.messages)
    ? t.messages.map(sanitizeMessageV2).filter((m): m is ReviewMessage => m !== null)
    : []
  return {
    id: t.id,
    anchor,
    status,
    source,
    ...(typeof t.externalId === 'string' && t.externalId ? { externalId: t.externalId } : {}),
    ...(external ? { external } : {}),
    ...(readOnly ? { readOnly: true } : {}),
    ...(t.conflicted === true ? { conflicted: true } : {}),
    createdAt: typeof t.createdAt === 'number' && Number.isFinite(t.createdAt) ? t.createdAt : Date.now(),
    updatedAt: typeof t.updatedAt === 'number' && Number.isFinite(t.updatedAt) ? t.updatedAt : Date.now(),
    messages
  }
}

export function sanitizeSuggestionV2(raw: unknown): ReviewSuggestion | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Record<string, unknown>
  const anchor = sanitizeAnchorV2(s.anchor)
  if (typeof s.id !== 'string' || !s.id || !anchor || typeof s.proposedText !== 'string') return null
  const status =
    s.status === 'accepted' || s.status === 'rejected' || s.status === 'drifted' ? s.status : 'pending'
  const rawSource = typeof s.source === 'string' && s.source ? s.source : 'local'
  const isKnown = KNOWN_SUGGESTION_SOURCES.has(rawSource)
  const source = rawSource as ReviewSuggestion['source']
  const track = sanitizeTrack(s.track)
  const agent = sanitizeAgent(s.agent)
  const external = sanitizeExternal(s.external)
  const readOnly = !isKnown ? true : s.readOnly === true ? true : undefined
  return {
    id: s.id,
    anchor,
    proposedText: s.proposedText,
    author: typeof s.author === 'string' && s.author.trim() ? s.author : 'Author',
    ...(typeof s.rationale === 'string' && s.rationale ? { rationale: s.rationale } : {}),
    status,
    source,
    ...(track ? { track } : {}),
    ...(external ? { external } : {}),
    ...(typeof s.threadId === 'string' && s.threadId ? { threadId: s.threadId } : {}),
    ...(readOnly ? { readOnly: true } : {}),
    ...(agent ? { agent } : {}),
    createdAt: typeof s.createdAt === 'number' && Number.isFinite(s.createdAt) ? s.createdAt : Date.now(),
    updatedAt: typeof s.updatedAt === 'number' && Number.isFinite(s.updatedAt) ? s.updatedAt : Date.now()
  }
}

function parseLegacyState(text: string): { threads: ReviewThread[]; suggestions: ReviewSuggestion[] } {
  try {
    const obj = JSON.parse(text) as Record<string, unknown>
    const threads = Array.isArray(obj?.threads)
      ? obj.threads.map(sanitizeThreadV2).filter((t): t is ReviewThread => t !== null)
      : []
    const suggestions = Array.isArray(obj?.suggestions)
      ? obj.suggestions.map(sanitizeSuggestionV2).filter((s): s is ReviewSuggestion => s !== null)
      : []
    return { threads, suggestions }
  } catch {
    return { threads: [], suggestions: [] }
  }
}

export function threadToV2Record(thread: ReviewThread, author = 'Author'): {
  record: ThreadRecordV2
  replies: ReplyRecordV2[]
} {
  const { id, legacyId } = toSafeReviewId(thread.id)
  const rootMsg = thread.messages[0] ?? {
    id: newReviewId('r'),
    author,
    text: '',
    createdAt: thread.createdAt
  }
  const { id: rootId } = toSafeReviewId(rootMsg.id)
  const root: ReviewMessage = {
    ...rootMsg,
    id: rootId
  }
  const source = thread.source === 'github' ? 'local' : thread.source
  const record: ThreadRecordV2 = {
    schema: 2,
    kind: 'thread',
    id,
    anchor: thread.anchor,
    source,
    status: {
      value: thread.status,
      at: thread.updatedAt || thread.createdAt || Date.now(),
      by: root.author || author
    },
    root,
    createdAt: thread.createdAt,
    deleted: null,
    home: thread.external?.kind === 'github' && thread.external.host && thread.external.owner && thread.external.repo && thread.external.pr
      ? {
          kind: 'github',
          host: thread.external.host,
          owner: thread.external.owner,
          repo: thread.external.repo,
          pr: thread.external.pr,
          ...(thread.external.threadNodeId ? { threadNodeId: thread.external.threadNodeId } : {}),
          ...(thread.external.rootCommentId ? { rootCommentId: thread.external.rootCommentId } : {})
        }
      : null,
    ...(thread.externalId ? { externalId: thread.externalId } : {}),
    ...(thread.external ? { external: thread.external } : {}),
    ...(thread.readOnly ? { readOnly: true } : {}),
    legacyId
  }
  const replies: ReplyRecordV2[] = thread.messages.slice(1).map((m) => ({
    schema: 2,
    kind: 'reply',
    id: toSafeReviewId(m.id).id,
    threadId: id,
    author: m.author,
    text: m.text,
    createdAt: m.createdAt,
    editedAt: null,
    deleted: null,
    ...(m.external ? { external: m.external } : {}),
    ...(m.agent ? { agent: m.agent } : {})
  }))
  return { record, replies }
}

export function suggestionToV2Record(suggestion: ReviewSuggestion, author = 'Author'): SuggestionRecordV2 {
  const { id, legacyId } = toSafeReviewId(suggestion.id)
  const source = suggestion.source === 'github' ? 'local' : suggestion.source
  return {
    schema: 2,
    kind: 'suggestion',
    id,
    anchor: suggestion.anchor,
    proposedText: suggestion.proposedText,
    author: suggestion.author,
    ...(suggestion.rationale ? { rationale: suggestion.rationale } : {}),
    source,
    status: {
      value: suggestion.status,
      at: suggestion.updatedAt || suggestion.createdAt || Date.now(),
      by: suggestion.author || author
    },
    createdAt: suggestion.createdAt,
    deleted: null,
    home: suggestion.external?.kind === 'github' && suggestion.external.host && suggestion.external.owner && suggestion.external.repo && suggestion.external.pr
      ? {
          kind: 'github',
          host: suggestion.external.host,
          owner: suggestion.external.owner,
          repo: suggestion.external.repo,
          pr: suggestion.external.pr,
          ...(suggestion.external.threadNodeId ? { threadNodeId: suggestion.external.threadNodeId } : {}),
          ...(suggestion.external.rootCommentId ? { rootCommentId: suggestion.external.rootCommentId } : {})
        }
      : null,
    ...(suggestion.track ? { track: suggestion.track } : {}),
    ...(suggestion.agent ? { agent: suggestion.agent } : {}),
    ...(suggestion.threadId ? { threadId: suggestion.threadId } : {}),
    ...(suggestion.external ? { external: suggestion.external } : {}),
    ...(suggestion.readOnly ? { readOnly: true } : {}),
    legacyId
  }
}

function v2RecordToThread(rec: ThreadRecordV2, replies: ReplyRecordV2[]): ReviewThread | null {
  if (rec.deleted) return null
  const anchor = sanitizeAnchorV2(rec.anchor)
  if (!anchor) return null
  const rawSource = typeof rec.source === 'string' && rec.source ? rec.source : 'local'
  const isKnown = KNOWN_THREAD_SOURCES.has(rawSource)
  const rootMsg = sanitizeMessageV2(rec.root)
  const messages: ReviewMessage[] = rootMsg ? [rootMsg] : []
  const sortedReplies = replies
    .filter((r) => !r.deleted)
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
  for (const r of sortedReplies) {
    const msg = sanitizeMessageV2(r)
    if (msg) messages.push(msg)
  }
  const lastMsgAt = messages.reduce((max, m) => Math.max(max, m.createdAt), 0)
  const statusAt = rec.status?.at ?? rec.createdAt ?? Date.now()
  const updatedAt = Math.max(statusAt, lastMsgAt, rec.createdAt ?? 0)
  const statusVal = rec.status?.value === 'resolved' || rec.status?.value === 'drifted' ? rec.status.value : 'open'
  const external =
    rec.external ??
    (rec.home?.kind === 'github'
      ? {
          kind: 'github' as const,
          host: rec.home.host,
          owner: rec.home.owner,
          repo: rec.home.repo,
          pr: rec.home.pr,
          threadNodeId: rec.home.threadNodeId,
          rootCommentId: rec.home.rootCommentId
        }
      : undefined)

  return {
    id: rec.id,
    anchor,
    status: statusVal,
    source: rawSource as ReviewThread['source'],
    ...(rec.externalId ? { externalId: rec.externalId } : {}),
    ...(external ? { external } : {}),
    ...(!isKnown || rec.readOnly ? { readOnly: true } : {}),
    createdAt: rec.createdAt,
    updatedAt,
    messages
  }
}

function v2RecordToSuggestion(rec: SuggestionRecordV2): ReviewSuggestion | null {
  if (rec.deleted) return null
  const anchor = sanitizeAnchorV2(rec.anchor)
  if (!anchor) return null
  const rawSource = typeof rec.source === 'string' && rec.source ? rec.source : 'local'
  const isKnown = KNOWN_SUGGESTION_SOURCES.has(rawSource)
  const statusVal =
    rec.status?.value === 'accepted' || rec.status?.value === 'rejected' || rec.status?.value === 'drifted'
      ? rec.status.value
      : 'pending'
  const track = sanitizeTrack(rec.track)
  const agent = sanitizeAgent(rec.agent)
  const external =
    rec.external ??
    (rec.home?.kind === 'github'
      ? {
          kind: 'github' as const,
          host: rec.home.host,
          owner: rec.home.owner,
          repo: rec.home.repo,
          pr: rec.home.pr,
          threadNodeId: rec.home.threadNodeId,
          rootCommentId: rec.home.rootCommentId
        }
      : undefined)

  return {
    id: rec.id,
    anchor,
    proposedText: rec.proposedText,
    author: rec.author || 'Author',
    ...(rec.rationale ? { rationale: rec.rationale } : {}),
    status: statusVal,
    source: rawSource as ReviewSuggestion['source'],
    ...(track ? { track } : {}),
    ...(external ? { external } : {}),
    ...(rec.threadId ? { threadId: rec.threadId } : {}),
    ...(!isKnown || rec.readOnly ? { readOnly: true } : {}),
    ...(agent ? { agent } : {}),
    createdAt: rec.createdAt,
    updatedAt: rec.status?.at ?? rec.createdAt
  }
}

export interface LoadedTreeInternal {
  state: ReviewState
  layout: ReviewStateMeta['layout']
  manifest: ManifestV2 | null
  manifestSha256: string | null
  threadRecords: Map<string, { rel: string; sha256: string; record: ThreadRecordV2; conflicted?: boolean }>
  replyRecords: Map<string, Map<string, { rel: string; sha256: string; record: ReplyRecordV2; conflicted?: boolean }>>
  suggestionRecords: Map<string, { rel: string; sha256: string; record: SuggestionRecordV2; conflicted?: boolean }>
  healedPaths: string[]
}

async function computeReviewLockKey(
  projectDir: string,
  transport: CompileTransport,
  workspace: WorkspaceEntry | null | undefined,
  backend: CollabBackend
): Promise<string> {
  const canonDir = backend.kind === 'local' ? await fs.realpath(projectDir).catch(() => projectDir) : projectDir
  return `${hostKeyOf(workspace, transport)}\0${workspace?.id ?? ''}\0${canonDir}`
}

function attachGitHistoryConflictRecovery<T extends Record<string, unknown>>(record: T, rawText: string): T {
  const full = {
    ...record,
    conflictRecovery: { mode: 'git-history' as const, rawText }
  }
  if (Buffer.byteLength(serializeRecordV2(full), 'utf8') <= MAX_RECORD_BYTES) {
    return full
  }
  const makeCandidate = (sliceLen: number) => {
    let end = sliceLen
    if (end > 0 && end < rawText.length) {
      const code = rawText.charCodeAt(end - 1)
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1
      }
    }
    return {
      ...record,
      conflictRecovery: {
        mode: 'git-history' as const,
        rawText: rawText.slice(0, end),
        truncated: true
      }
    }
  }
  if (Buffer.byteLength(serializeRecordV2(makeCandidate(0)), 'utf8') > MAX_RECORD_BYTES) {
    return record
  }
  let lo = 0
  let hi = rawText.length
  let best = makeCandidate(0)
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const cand = makeCandidate(mid)
    if (Buffer.byteLength(serializeRecordV2(cand), 'utf8') <= MAX_RECORD_BYTES) {
      best = cand
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return best
}

export async function loadReviewTreeDetailed({
  projectDir,
  transport,
  workspace,
  backend: providedBackend,
  onHealed,
  locked = false,
  allowHeal = true
}: {
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  backend?: CollabBackend
  onHealed?: (paths: string[]) => void
  locked?: boolean
  allowHeal?: boolean
}): Promise<LoadedTreeInternal> {
  if (!projectDir) {
    return {
      state: { version: 1, threads: [], suggestions: [], meta: { layout: 'none', revision: sha256Hex(''), itemRevs: {} } },
      layout: 'none',
      manifest: null,
      manifestSha256: null,
      threadRecords: new Map(),
      replyRecords: new Map(),
      suggestionRecords: new Map(),
      healedPaths: []
    }
  }

  const backend = providedBackend ?? createCollabBackend(projectDir, transport, workspace)
  const tree: ReviewTreeReadResult = await backend.readReviewTree()

  let manifest: ManifestV2 | null = null
  const manifestSha256 = tree.manifest !== null ? sha256Hex(tree.manifest) : null
  if (tree.manifest) {
    try {
      const m = JSON.parse(tree.manifest) as ManifestV2
      if (m && m.schema === 2) manifest = m
    } catch {
      manifest = null
    }
  }

  const threadRecords = new Map<string, { rel: string; sha256: string; record: ThreadRecordV2; conflicted?: boolean }>()
  const replyRecords = new Map<string, Map<string, { rel: string; sha256: string; record: ReplyRecordV2; conflicted?: boolean }>>()
  const suggestionRecords = new Map<string, { rel: string; sha256: string; record: SuggestionRecordV2; conflicted?: boolean }>()
  const healedWrites: Array<{ rel: string; text: string }> = []
  const healedExpect: Record<string, string> = {}
  const healedPaths: string[] = []
  const healedShaByRel = new Map<string, string>()
  const itemRevs: Record<string, string> = {}
  const conflictedThreads: ReviewThread[] = []
  const conflictedSuggestions: ReviewSuggestion[] = []

  // First pass: collect replies (so heal knows latestReplyAt per thread)
  const latestReplyByThread = new Map<string, number>()
  for (const f of tree.files) {
    if (!f.rel.startsWith('.lumen-review/replies/')) continue
    let parsed: ReplyRecordV2 | null = null
    let text = f.text
    let sha = f.sha256
    if (hasConflictMarkers(text)) {
      const healed = allowHeal
        ? backend.kind === 'local'
          ? await healConflictedRecordWithGitFallback({ rawText: text, projectDir, rel: f.rel })
          : healConflictedRecord(text)
        : ({ ok: false, conflicted: true, rawText: text } as const)
      if (healed.ok) {
        let rec = healed.record as Record<string, unknown>
        if ('viaGitHistory' in healed && healed.viaGitHistory) {
          rec = attachGitHistoryConflictRecovery(rec, f.text)
        }
        parsed = rec as unknown as ReplyRecordV2
        text = serializeRecordV2(parsed)
        sha = sha256Hex(text)
        healedWrites.push({ rel: f.rel, text })
        healedExpect[f.rel] = f.sha256
        healedPaths.push(f.rel)
        healedShaByRel.set(f.rel, sha)
      }
    } else {
      try {
        parsed = JSON.parse(text) as ReplyRecordV2
      } catch {
        parsed = null
      }
    }
    if (parsed && parsed.kind === 'reply' && typeof parsed.threadId === 'string' && typeof parsed.id === 'string') {
      let map = replyRecords.get(parsed.threadId)
      if (!map) {
        map = new Map()
        replyRecords.set(parsed.threadId, map)
      }
      map.set(parsed.id, { rel: f.rel, sha256: sha, record: parsed })
      if (!parsed.deleted && typeof parsed.createdAt === 'number') {
        latestReplyByThread.set(parsed.threadId, Math.max(latestReplyByThread.get(parsed.threadId) ?? 0, parsed.createdAt))
      }
    }
  }

  // Second pass: threads & suggestions
  for (const f of tree.files) {
    if (f.rel.startsWith('.lumen-review/threads/')) {
      const baseId = f.rel.slice('.lumen-review/threads/'.length, -'.json'.length)
      let text = f.text
      let sha = f.sha256
      let parsed: ThreadRecordV2 | null = null
      if (hasConflictMarkers(text)) {
        const latestReplyAt = latestReplyByThread.get(baseId)
        const healed = allowHeal
          ? backend.kind === 'local'
            ? await healConflictedRecordWithGitFallback({ rawText: text, projectDir, rel: f.rel, latestReplyAt })
            : healConflictedRecord(text, { latestReplyAt })
          : ({ ok: false, conflicted: true, rawText: text } as const)
        if (healed.ok) {
          let rec = healed.record as Record<string, unknown>
          if ('viaGitHistory' in healed && healed.viaGitHistory) {
            rec = attachGitHistoryConflictRecovery(rec, f.text)
          }
          parsed = rec as unknown as ThreadRecordV2
          text = serializeRecordV2(parsed)
          sha = sha256Hex(text)
          healedWrites.push({ rel: f.rel, text })
          healedExpect[f.rel] = f.sha256
          healedPaths.push(f.rel)
          healedShaByRel.set(f.rel, sha)
        } else {
          conflictedThreads.push({
            id: baseId,
            anchor: {
              file: 'main.tex',
              line: 1,
              startCol: 0,
              endCol: 0,
              anchorText: '',
              beforeText: '',
              afterText: '',
              originalText: ''
            },
            status: 'open',
            source: 'local',
            readOnly: true,
            conflicted: true,
            createdAt: f.mtimeMs || Date.now(),
            updatedAt: f.mtimeMs || Date.now(),
            messages: [{ id: `conflict-${baseId}`, author: 'Git Conflict', text: f.text, createdAt: f.mtimeMs || Date.now() }]
          })
          itemRevs[baseId] = sha
          continue
        }
      } else {
        try {
          parsed = JSON.parse(text) as ThreadRecordV2
        } catch {
          parsed = null
        }
      }
      if (parsed && parsed.kind === 'thread' && typeof parsed.id === 'string') {
        threadRecords.set(parsed.id, { rel: f.rel, sha256: sha, record: parsed })
        itemRevs[parsed.id] = sha
      }
    } else if (f.rel.startsWith('.lumen-review/suggestions/')) {
      const baseId = f.rel.slice('.lumen-review/suggestions/'.length, -'.json'.length)
      let text = f.text
      let sha = f.sha256
      let parsed: SuggestionRecordV2 | null = null
      if (hasConflictMarkers(text)) {
        const healed = allowHeal
          ? backend.kind === 'local'
            ? await healConflictedRecordWithGitFallback({ rawText: text, projectDir, rel: f.rel })
            : healConflictedRecord(text)
          : ({ ok: false, conflicted: true, rawText: text } as const)
        if (healed.ok) {
          let rec = healed.record as Record<string, unknown>
          if ('viaGitHistory' in healed && healed.viaGitHistory) {
            rec = attachGitHistoryConflictRecovery(rec, f.text)
          }
          parsed = rec as unknown as SuggestionRecordV2
          text = serializeRecordV2(parsed)
          sha = sha256Hex(text)
          healedWrites.push({ rel: f.rel, text })
          healedExpect[f.rel] = f.sha256
          healedPaths.push(f.rel)
          healedShaByRel.set(f.rel, sha)
        } else {
          conflictedSuggestions.push({
            id: baseId,
            anchor: {
              file: 'main.tex',
              line: 1,
              startCol: 0,
              endCol: 0,
              anchorText: '',
              beforeText: '',
              afterText: '',
              originalText: ''
            },
            proposedText: f.text,
            author: 'Git Conflict',
            status: 'pending',
            source: 'local',
            readOnly: true,
            createdAt: f.mtimeMs || Date.now(),
            updatedAt: f.mtimeMs || Date.now()
          })
          itemRevs[baseId] = sha
          continue
        }
      } else {
        try {
          parsed = JSON.parse(text) as SuggestionRecordV2
        } catch {
          parsed = null
        }
      }
      if (parsed && parsed.kind === 'suggestion' && typeof parsed.id === 'string') {
        suggestionRecords.set(parsed.id, { rel: f.rel, sha256: sha, record: parsed })
        itemRevs[parsed.id] = sha
      }
    }
  }

  let finalHealedPaths: string[] = []
  if (healedWrites.length > 0) {
    if (!locked) {
      const lockKey = await computeReviewLockKey(projectDir, transport, workspace, backend)
      return withProjectReviewMutex(lockKey, () =>
        loadReviewTreeDetailed({
          projectDir,
          transport,
          workspace,
          backend,
          onHealed,
          locked: true,
          allowHeal: true
        })
      )
    }

    let writeFailed = false
    let writeConflicts: string[] = []
    try {
      const writeRes = await backend.writeReviewTree({
        writes: healedWrites,
        deletes: [],
        expect: healedExpect
      })
      writeConflicts = Array.isArray(writeRes.conflicts) ? writeRes.conflicts : []
      if (writeRes.ok === false && writeConflicts.length === 0) {
        writeFailed = true
      }
    } catch {
      writeFailed = true
    }

    if (writeFailed) {
      const reloaded = await loadReviewTreeDetailed({
        projectDir,
        transport,
        workspace,
        backend,
        locked: true,
        allowHeal: false
      })
      return { ...reloaded, healedPaths: [] }
    }

    const conflictSet = new Set(writeConflicts)
    const persistedPaths = healedPaths.filter((p) => !conflictSet.has(p))
    if (persistedPaths.length > 0) {
      onHealed?.(persistedPaths)
    }

    if (writeConflicts.length > 0) {
      const reloaded = await loadReviewTreeDetailed({
        projectDir,
        transport,
        workspace,
        backend,
        locked: true,
        allowHeal: false
      })
      return { ...reloaded, healedPaths: persistedPaths }
    }

    finalHealedPaths = persistedPaths
  }

  const hasV2 = Boolean(manifest) || threadRecords.size > 0 || suggestionRecords.size > 0 || replyRecords.size > 0
  const hasLegacy = Boolean(tree.legacy)
  let layout: ReviewStateMeta['layout'] = 'none'
  if (!hasV2 && hasLegacy) layout = 'legacy'
  else if (hasV2 && !hasLegacy) layout = 'v2'
  else if (hasV2 && hasLegacy) {
    layout = manifest?.migratedFrom?.sha256 && manifest.migratedFrom.sha256 === tree.legacy!.sha256 ? 'v2' : 'mixed'
  }

  const threads: ReviewThread[] = [...conflictedThreads]
  const suggestions: ReviewSuggestion[] = [...conflictedSuggestions]

  // Build threads from v2
  for (const [tid, entry] of threadRecords) {
    const replies = [...(replyRecords.get(tid)?.values() ?? [])].map((r) => r.record)
    const thread = v2RecordToThread(entry.record, replies)
    if (thread) threads.push(thread)
  }

  // Handle orphan replies (§5.5)
  for (const [tid, rmap] of replyRecords) {
    if (threadRecords.has(tid)) continue
    const activeReplies = [...rmap.values()]
      .map((r) => r.record)
      .filter((r) => !r.deleted)
      .sort((a, b) => a.createdAt - b.createdAt)
    if (activeReplies.length === 0) continue
    const messages = activeReplies.map(sanitizeMessageV2).filter((m): m is ReviewMessage => m !== null)
    if (messages.length === 0) continue
    threads.push({
      id: tid,
      anchor: {
        file: 'main.tex',
        line: 1,
        startCol: 0,
        endCol: 0,
        anchorText: '',
        beforeText: '',
        afterText: '',
        originalText: ''
      },
      status: 'open',
      source: 'local',
      createdAt: messages[0].createdAt,
      updatedAt: messages[messages.length - 1].createdAt,
      messages: [
        {
          id: `recovered-${tid}`,
          author: 'Recovered thread',
          text: 'Recovered thread from orphan replies',
          createdAt: messages[0].createdAt
        },
        ...messages
      ]
    })
  }

  // Build suggestions from v2
  for (const entry of suggestionRecords.values()) {
    const sugg = v2RecordToSuggestion(entry.record)
    if (sugg) suggestions.push(sugg)
  }

  // Dual-read legacy items if layout is 'legacy' or 'mixed'
  if ((layout === 'legacy' || layout === 'mixed') && tree.legacy) {
    const legacyParsed = parseLegacyState(tree.legacy.text)
    const seenThreadIds = new Set<string>()
    for (const entry of threadRecords.values()) {
      seenThreadIds.add(entry.record.id)
      if (entry.record.legacyId) seenThreadIds.add(entry.record.legacyId)
    }
    const seenSuggIds = new Set<string>()
    for (const entry of suggestionRecords.values()) {
      seenSuggIds.add(entry.record.id)
      if (entry.record.legacyId) seenSuggIds.add(entry.record.legacyId)
    }
    for (const t of legacyParsed.threads) {
      const safe = toSafeReviewId(t.id)
      if (!seenThreadIds.has(t.id) && !seenThreadIds.has(safe.id)) {
        threads.push({ ...t, ...(layout === 'legacy' ? {} : {}) })
      }
    }
    for (const s of legacyParsed.suggestions) {
      const safe = toSafeReviewId(s.id)
      if (!seenSuggIds.has(s.id) && !seenSuggIds.has(safe.id)) {
        suggestions.push(s)
      }
    }
  }

  const revision = sha256Hex(
    tree.files
      .map((f) => `${f.rel}:${healedShaByRel.get(f.rel) ?? f.sha256}`)
      .sort()
      .join('\n') + (tree.legacy ? `\nlegacy:${tree.legacy.sha256}` : '')
  )

  return {
    state: {
      version: 1,
      threads,
      suggestions,
      meta: { layout, revision, itemRevs }
    },
    layout,
    manifest,
    manifestSha256,
    threadRecords,
    replyRecords,
    suggestionRecords,
    healedPaths: finalHealedPaths
  }
}

export async function applyReviewOps({
  projectDir,
  transport,
  workspace,
  ops,
  ifRevision,
  author = 'Author',
  backend: providedBackend,
  onHealed,
  knownGithubIds
}: {
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  ops: ReviewOp[]
  ifRevision?: string
  author?: string
  backend?: CollabBackend
  onHealed?: (paths: string[]) => void
  knownGithubIds?: Set<string>
}): Promise<ReviewApplyResult> {
  if (!projectDir) {
    throw Object.assign(new Error('invalid_location: project directory is required'), { code: 'invalid_location' })
  }
  const backend = providedBackend ?? createCollabBackend(projectDir, transport, workspace)
  const lockKey = await computeReviewLockKey(projectDir, transport, workspace, backend)

  return withProjectReviewMutex(lockKey, async () => {
    // Ensure legacy is migrated on first write
    let loaded = await loadReviewTreeDetailed({ projectDir, transport, workspace, backend, onHealed, locked: true })
    if (loaded.layout === 'legacy') {
      await migrateV1ToV2({ projectDir, transport, workspace, dryRun: false, author, backend })
      loaded = await loadReviewTreeDetailed({ projectDir, transport, workspace, backend, onHealed, locked: true })
    }

    const writes = new Map<string, string>()
    const deletes = new Set<string>()
    const expect: Record<string, string> = {}
    const conflicts: ReviewApplyResult['conflicts'] = []
    const queued: ReviewApplyResult['queued'] = []
    const appliedOpRels: string[][] = []

    const setExpectOnce = (rel: string, expectedSha: string) => {
      if (!(rel in expect)) {
        expect[rel] = expectedSha
      }
    }

    if (!loaded.manifest) {
      const manifest: ManifestV2 = { schema: 2, createdBy: 'lumen-tex/1.0.0', migratedFrom: null }
      writes.set(REVIEW_V2_MANIFEST, serializeRecordV2(manifest))
      setExpectOnce(REVIEW_V2_MANIFEST, loaded.manifestSha256 ?? '')
    }

    const revisionMismatch = Boolean(ifRevision && loaded.state.meta?.revision && ifRevision !== loaded.state.meta.revision)

    for (let i = 0; i < ops.length; i += 1) {
      const op = ops[i]

      if (op.op === 'thread.create') {
        const sanitized = sanitizeThreadV2(op.thread)
        if (!sanitized) continue
        if (sanitized.source === 'github' || sanitized.external?.kind === 'github') {
          queued.push({ index: i, opId: `pending-${sanitized.id}` })
          continue
        }
        if (!KNOWN_THREAD_SOURCES.has(sanitized.source)) {
          conflicts.push({ index: i, id: sanitized.id, reason: 'read_only' })
          continue
        }
        const { record, replies } = threadToV2Record(sanitized, author)
        const existingThread = loaded.threadRecords.get(record.id)
        if (existingThread && !existingThread.record.deleted) {
          conflicts.push({ index: i, id: sanitized.id, reason: 'already_exists' })
          continue
        }
        const rel = `.lumen-review/threads/${record.id}.json`
        setExpectOnce(rel, existingThread ? existingThread.sha256 : '')
        writes.set(rel, serializeRecordV2(record))
        loaded.threadRecords.set(record.id, { rel, sha256: existingThread?.sha256 ?? '', record })
        const touchedRels = [rel]
        for (const r of replies) {
          const rRel = `.lumen-review/replies/${record.id}/${r.id}.json`
          const existingReply = loaded.replyRecords.get(record.id)?.get(r.id)
          setExpectOnce(rRel, existingReply ? existingReply.sha256 : '')
          writes.set(rRel, serializeRecordV2(r))
          let rMap = loaded.replyRecords.get(record.id)
          if (!rMap) {
            rMap = new Map()
            loaded.replyRecords.set(record.id, rMap)
          }
          rMap.set(r.id, { rel: rRel, sha256: existingReply?.sha256 ?? '', record: r })
          touchedRels.push(rRel)
        }
        appliedOpRels.push(touchedRels)
        continue
      }

      if (op.op === 'thread.reply') {
        const tid = toSafeReviewId(op.threadId).id
        const existing = loaded.threadRecords.get(tid)
        const isGithubTarget =
          knownGithubIds?.has(op.threadId) ||
          op.threadId.startsWith('gh-') ||
          existing?.record.home?.kind === 'github' ||
          existing?.record.source === 'github' ||
          existing?.record.external?.kind === 'github'
        if (isGithubTarget) {
          queued.push({ index: i, opId: `pending-reply-${tid}` })
          continue
        }
        if (existing && (existing.record.readOnly || !KNOWN_THREAD_SOURCES.has(existing.record.source))) {
          conflicts.push({ index: i, id: op.threadId, reason: 'read_only' })
          continue
        }
        const msg = sanitizeMessageV2(op.message)
        if (!msg) continue
        const mid = toSafeReviewId(msg.id).id
        const rRel = `.lumen-review/replies/${tid}/${mid}.json`
        const existingReply = loaded.replyRecords.get(tid)?.get(mid)
        setExpectOnce(rRel, existingReply ? existingReply.sha256 : '')
        const rRec: ReplyRecordV2 = {
          schema: 2,
          kind: 'reply',
          id: mid,
          threadId: tid,
          author: msg.author,
          text: msg.text,
          createdAt: msg.createdAt,
          editedAt: null,
          deleted: null,
          ...(msg.external ? { external: msg.external } : {}),
          ...(msg.agent ? { agent: msg.agent } : {})
        }
        writes.set(rRel, serializeRecordV2(rRec))
        let rMap = loaded.replyRecords.get(tid)
        if (!rMap) {
          rMap = new Map()
          loaded.replyRecords.set(tid, rMap)
        }
        rMap.set(mid, { rel: rRel, sha256: existingReply?.sha256 ?? '', record: rRec })
        appliedOpRels.push([rRel])
        continue
      }

      if (op.op === 'thread.setStatus') {
        const tid = toSafeReviewId(op.threadId).id
        const existing = loaded.threadRecords.get(tid)
        const isGithubTarget =
          knownGithubIds?.has(op.threadId) ||
          op.threadId.startsWith('gh-') ||
          existing?.record.home?.kind === 'github' ||
          existing?.record.source === 'github' ||
          existing?.record.external?.kind === 'github'
        if (isGithubTarget) {
          queued.push({ index: i, opId: `pending-status-${tid}` })
          continue
        }
        if (!existing) {
          conflicts.push({ index: i, id: op.threadId, reason: 'not_found' })
          continue
        }
        if (existing.record.readOnly || existing.conflicted || !KNOWN_THREAD_SOURCES.has(existing.record.source)) {
          conflicts.push({ index: i, id: op.threadId, reason: 'read_only' })
          continue
        }
        if (revisionMismatch) {
          conflicts.push({ index: i, id: op.threadId, reason: 'concurrent_modification_lww' })
        }
        const at = Number.isFinite(op.at) ? op.at : Date.now()
        if (at >= existing.record.status.at) {
          setExpectOnce(existing.rel, existing.sha256)
          existing.record = {
            ...existing.record,
            status: { value: op.status, at, by: author }
          }
          writes.set(existing.rel, serializeRecordV2(existing.record))
          appliedOpRels.push([existing.rel])
        }
        continue
      }

      if (op.op === 'thread.reanchor') {
        const tid = toSafeReviewId(op.threadId).id
        const existing = loaded.threadRecords.get(tid)
        if (knownGithubIds?.has(op.threadId) || op.threadId.startsWith('gh-')) {
          conflicts.push({ index: i, id: op.threadId, reason: 'read_only' })
          continue
        }
        if (!existing) {
          conflicts.push({ index: i, id: op.threadId, reason: 'not_found' })
          continue
        }
        if (existing.record.readOnly || existing.conflicted || !KNOWN_THREAD_SOURCES.has(existing.record.source)) {
          conflicts.push({ index: i, id: op.threadId, reason: 'read_only' })
          continue
        }
        const anchor = sanitizeAnchorV2(op.anchor)
        if (!anchor) continue
        if (revisionMismatch) {
          conflicts.push({ index: i, id: op.threadId, reason: 'concurrent_reanchor' })
        }
        setExpectOnce(existing.rel, existing.sha256)
        existing.record = { ...existing.record, anchor }
        writes.set(existing.rel, serializeRecordV2(existing.record))
        appliedOpRels.push([existing.rel])
        continue
      }

      if (op.op === 'thread.delete') {
        const tid = toSafeReviewId(op.threadId).id
        const existing = loaded.threadRecords.get(tid)
        if (knownGithubIds?.has(op.threadId) || op.threadId.startsWith('gh-')) {
          conflicts.push({ index: i, id: op.threadId, reason: 'read_only' })
          continue
        }
        if (!existing) continue
        if (existing.record.readOnly || existing.conflicted || !KNOWN_THREAD_SOURCES.has(existing.record.source)) {
          conflicts.push({ index: i, id: op.threadId, reason: 'read_only' })
          continue
        }
        setExpectOnce(existing.rel, existing.sha256)
        existing.record = { ...existing.record, deleted: { at: Date.now(), by: author } }
        writes.set(existing.rel, serializeRecordV2(existing.record))
        appliedOpRels.push([existing.rel])
        continue
      }

      if (op.op === 'message.edit' || op.op === 'message.delete') {
        const tid = toSafeReviewId(op.threadId).id
        const mid = toSafeReviewId(op.messageId).id
        if (knownGithubIds?.has(op.threadId) || op.threadId.startsWith('gh-')) {
          conflicts.push({ index: i, id: op.messageId, reason: 'read_only' })
          continue
        }
        const replyEntry = loaded.replyRecords.get(tid)?.get(mid)
        if (!replyEntry) {
          conflicts.push({ index: i, id: op.messageId, reason: 'not_found' })
          continue
        }
        if (replyEntry.record.author !== author) {
          conflicts.push({ index: i, id: op.messageId, reason: 'author_mismatch' })
          continue
        }
        setExpectOnce(replyEntry.rel, replyEntry.sha256)
        if (op.op === 'message.edit') {
          replyEntry.record = { ...replyEntry.record, text: op.text, editedAt: Date.now() }
        } else {
          replyEntry.record = { ...replyEntry.record, deleted: { at: Date.now(), by: author } }
        }
        writes.set(replyEntry.rel, serializeRecordV2(replyEntry.record))
        appliedOpRels.push([replyEntry.rel])
        continue
      }

      if (op.op === 'suggestion.create') {
        const sanitized = sanitizeSuggestionV2(op.suggestion)
        if (!sanitized) continue
        if (sanitized.source === 'github' || sanitized.external?.kind === 'github') {
          queued.push({ index: i, opId: `pending-${sanitized.id}` })
          continue
        }
        if (!KNOWN_SUGGESTION_SOURCES.has(sanitized.source)) {
          conflicts.push({ index: i, id: sanitized.id, reason: 'read_only' })
          continue
        }
        const record = suggestionToV2Record(sanitized, author)
        const existingSugg = loaded.suggestionRecords.get(record.id)
        if (existingSugg && !existingSugg.record.deleted) {
          conflicts.push({ index: i, id: sanitized.id, reason: 'already_exists' })
          continue
        }
        const rel = `.lumen-review/suggestions/${record.id}.json`
        setExpectOnce(rel, existingSugg ? existingSugg.sha256 : '')
        writes.set(rel, serializeRecordV2(record))
        loaded.suggestionRecords.set(record.id, { rel, sha256: existingSugg?.sha256 ?? '', record })
        appliedOpRels.push([rel])
        continue
      }

      if (op.op === 'suggestion.setStatus') {
        const sid = toSafeReviewId(op.suggestionId).id
        const existing = loaded.suggestionRecords.get(sid)
        const isGithubTarget =
          knownGithubIds?.has(op.suggestionId) ||
          op.suggestionId.startsWith('ghs-') ||
          existing?.record.home?.kind === 'github' ||
          existing?.record.source === 'github' ||
          existing?.record.external?.kind === 'github'
        if (isGithubTarget) {
          queued.push({ index: i, opId: `pending-status-${sid}` })
          continue
        }
        if (!existing) {
          conflicts.push({ index: i, id: op.suggestionId, reason: 'not_found' })
          continue
        }
        if (existing.record.readOnly || existing.conflicted || !KNOWN_SUGGESTION_SOURCES.has(existing.record.source)) {
          conflicts.push({ index: i, id: op.suggestionId, reason: 'read_only' })
          continue
        }
        if (revisionMismatch) {
          conflicts.push({ index: i, id: op.suggestionId, reason: 'concurrent_modification_lww' })
        }
        const at = Number.isFinite(op.at) ? op.at : Date.now()
        if (at >= existing.record.status.at) {
          setExpectOnce(existing.rel, existing.sha256)
          existing.record = {
            ...existing.record,
            status: { value: op.status, at, by: author }
          }
          writes.set(existing.rel, serializeRecordV2(existing.record))
          appliedOpRels.push([existing.rel])
        }
        continue
      }

      if (op.op === 'suggestion.reanchor') {
        const sid = toSafeReviewId(op.suggestionId).id
        const existing = loaded.suggestionRecords.get(sid)
        if (knownGithubIds?.has(op.suggestionId) || op.suggestionId.startsWith('ghs-')) {
          conflicts.push({ index: i, id: op.suggestionId, reason: 'read_only' })
          continue
        }
        if (!existing) {
          conflicts.push({ index: i, id: op.suggestionId, reason: 'not_found' })
          continue
        }
        if (existing.record.readOnly || existing.conflicted || !KNOWN_SUGGESTION_SOURCES.has(existing.record.source)) {
          conflicts.push({ index: i, id: op.suggestionId, reason: 'read_only' })
          continue
        }
        const anchor = sanitizeAnchorV2(op.anchor)
        if (!anchor) continue
        if (revisionMismatch) {
          conflicts.push({ index: i, id: op.suggestionId, reason: 'concurrent_reanchor' })
        }
        setExpectOnce(existing.rel, existing.sha256)
        existing.record = { ...existing.record, anchor }
        writes.set(existing.rel, serializeRecordV2(existing.record))
        appliedOpRels.push([existing.rel])
        continue
      }

      if (op.op === 'suggestion.delete') {
        const sid = toSafeReviewId(op.suggestionId).id
        const existing = loaded.suggestionRecords.get(sid)
        if (knownGithubIds?.has(op.suggestionId) || op.suggestionId.startsWith('ghs-')) {
          conflicts.push({ index: i, id: op.suggestionId, reason: 'read_only' })
          continue
        }
        if (!existing) continue
        if (existing.record.readOnly || existing.conflicted || !KNOWN_SUGGESTION_SOURCES.has(existing.record.source)) {
          conflicts.push({ index: i, id: op.suggestionId, reason: 'read_only' })
          continue
        }
        setExpectOnce(existing.rel, existing.sha256)
        existing.record = { ...existing.record, deleted: { at: Date.now(), by: author } }
        writes.set(existing.rel, serializeRecordV2(existing.record))
        appliedOpRels.push([existing.rel])
        continue
      }
    }

    let backendConflicts: string[] = []
    let writeOk = true
    if (writes.size > 0 || deletes.size > 0) {
      const writeRes = await backend.writeReviewTree({
        writes: [...writes.entries()].map(([rel, text]) => ({ rel, text })),
        deletes: [...deletes],
        expect
      })
      backendConflicts = writeRes.conflicts ?? []
      writeOk = writeRes.ok !== false && backendConflicts.length === 0
    }

    const rejectedSet = new Set(backendConflicts)
    const applied = appliedOpRels.filter((rels) => !rels.some((r) => rejectedSet.has(r))).length

    const fresh = await loadReviewTreeDetailed({ projectDir, transport, workspace, backend, locked: true })
    return {
      ok: writeOk,
      state: fresh.state,
      applied,
      conflicts,
      ...(backendConflicts.length > 0 ? { backendConflicts } : {}),
      queued
    }
  })
}
