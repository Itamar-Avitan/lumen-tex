// Typed editor <-> worker contract for Lumen TeX, shared by src/ (isolated editor frame)
// and worker/ (trusted Node worker). Requests are capped at 64 KiB and responses at 1 MiB,
// so large .tex texts, PDFs, and images are transferred in chunks.
export {}

export const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'pdf'] as const
export type ImageExtension = (typeof IMAGE_EXTENSIONS)[number]

/** Raw bytes per `image.chunk` input (base64 stays well under 64 KiB JSON). */
export const UPLOAD_CHUNK_BYTES = 45 * 1024
/** Raw bytes per `image.read` answer (base64 stays well under 1 MiB JSON). */
export const READ_CHUNK_BYTES = 700 * 1024
/** Largest image the worker accepts or returns. */
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024
/** Raw bytes per PDF chunk in `latex.chunk` and `review.diffChunk` (~800 KiB base64 < 1 MiB). */
export const PDF_CHUNK_BYTES = 600 * 1024
/** Largest text file allowed in `project.readFile` / `project.writeFile`. */
export const MAX_TEXT_FILE_BYTES = 4 * 1024 * 1024

/** A text travels inside `picture.render` when its JSON is at most this many UTF-8 bytes. */
export const INLINE_TEXT_BYTES = 24 * 1024
/** Characters per `text.put` / `latex.text` chunk. */
export const TEXT_CHUNK_CHARS = 12 * 1024
/** Largest preamble or picture source accepted. */
export const MAX_TEXT_CHARS = 1024 * 1024
/** Characters of SVG per `picture.read` answer and inline `picture.render` response. */
export const PICTURE_CHUNK_CHARS = 600 * 1024

export type SnippetMode = 'block' | 'inline' | 'display-math' | 'inline-math'
export type BuildStatus = 'idle' | 'compiling' | 'ok' | 'warnings' | 'failed'
export type FileCategory = 'tex' | 'bib' | 'style' | 'image' | 'other'

export interface TexLocation {
  root: string
  dir: string
  file: string
  workspaceId?: string
  hostId?: string | null
  isRemote?: boolean
}

export interface TextRef {
  sha256: string
  text?: string
}

/**
 * Recursively omits own keys whose value is `undefined` from plain objects so
 * RPC payloads always satisfy Orca's strict JSON schema (`u.json()`).
 */
export function stripUndefinedDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefinedDeep(item)) as unknown as T
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (v !== undefined) out[k] = stripUndefinedDeep(v)
      }
      return out as T
    }
  }
  return value
}

export interface DrawnPicture {
  status: 'drawn'
  key: string
  svg: string | null
  length: number
  width: number
  height: number
  depth: number
  fontSize: number | null
  label: string
  notes: string[]
  wantsLua: boolean
}

export interface FailedPicture {
  status: 'failed'
  key: string
  reason: 'error' | 'timeout' | 'cancelled' | 'busy'
  message: string
  where: 'picture' | 'preamble' | 'file' | 'other'
  line: number | null
  file: string | null
  context: string
  label: string
  notes: string[]
  wantsLua: boolean
}

export type PictureAnswer =
  | { status: 'missing'; missing: string[] }
  | DrawnPicture
  | FailedPicture
  | { status: 'unavailable'; message: string }

export interface IssueQuickFix {
  kind: 'usepackage' | 'shell-escape' | 'cite-resolve' | 'tlmgr'
  value: string
  label?: string
}

export interface Issue {
  severity: 'error' | 'warning' | 'badbox'
  file: string | null
  line: number | null
  message: string
  requirement?: string
  code?: string
  fix?: IssueQuickFix
}

/** The last finished build, as Fix mode reads it. */
export interface BuildReport {
  /** False while the requested run has not finished. */
  done: boolean
  root: string
  produced: boolean
  issues: Issue[]
  /** Totals; `issues` holds at most 100. */
  errorCount?: number
  warningCount?: number
  requirements: Requirement[]
  engine: string
  engineSetting: string
  latexmk: boolean
  logExcerpt: string
  /** True when the settings or the engine log allow it. */
  shellEscape: boolean
  /** Shell escape or a trusted project latexmkrc is switched on. */
  commandsAllowed: boolean
  /** The build left no engine log, so how it ran is not known. */
  noLog: boolean
}

export interface Requirement {
  key: string
  title: string
  detail: string
  install: string[]
  system?: string
}

export interface UploadState {
  state: 'held' | 'unsaved' | 'syncing' | 'synced' | 'failed'
  host: string
  file: string
  rev?: number
  at?: number
  unchanged?: boolean
  message?: string
}

export interface BuildSnapshot {
  version: number
  root: string
  rootDir: string
  projectDir: string
  hostKey?: string
  workspaceId?: string | null
  name: string
  engine: 'pdflatex' | 'xelatex' | 'lualatex'
  status: BuildStatus
  rev: number
  pdfSize: number
  chunks: number
  outDir: string
  isRemote: boolean
  hostLabel?: string | null
  upload: UploadState | null
  draftMode?: boolean
  preservedPdf?: boolean
  result: {
    ok: boolean
    produced: boolean
    preservedPdf?: boolean
    pdfUnchanged?: boolean
    buildHash?: string
    durationMs: number
    usedLatexmk: boolean
    usedPreamble: boolean
    issues: Issue[]
    requirements: Requirement[]
    logTail: string
  } | null
}

export interface LocateCandidate {
  path: string
  label: string
  workspaceId: string
  hostId?: string | null
}

export type Loc = {
  sessionId?: string
  projectDir?: string
  workspaceId?: string
  hostId?: string | null
  hostKey?: string
}

export interface ForwardHit {
  page: number
  line: number
  boxes: Array<{ x: number; y: number; w: number; h: number }>
}

export interface OutlineEntry {
  level: number
  kind: string
  title: string
  file: string
  rel?: string
  line: number
  words?: number
  endLine?: number
}

export interface LabelEntry {
  name: string
  file: string
  rel?: string
  line: number
  context: string
  number?: string | null
  page?: string | null
  env?: string | null
  envStartLine?: number | null
  envEndLine?: number | null
  caption?: string | null
  graphics?: string[]
}

export interface CitationEntry {
  key: string
  type: string
  title: string
  author: string
  year: string
  venue: string
  number?: string
  file?: string
  line?: number
  doi?: string
  arxiv?: string
  url?: string
  abstract?: string
}

export interface VenueBudgetConfig {
  venue: string
  unit: 'pages' | 'words'
  limit: number
  abstractLimit?: number
  cameraReadyBonus?: number
  source: 'magic' | 'class' | 'package'
}

export interface LiveResultsData {
  sourceFile: string
  updatedAt: number
  stale: boolean
  entries: Array<{ key: string; value: string }>
}

export interface BeamerNoteEntry {
  slide: number
  line: number
  rel?: string
  text: string
}

export interface ProjectData {
  outline: OutlineEntry[]
  labels: LabelEntry[]
  commands: Array<{ name: string; args: number; file: string }>
  environments: Array<{ name: string; args: number }>
  packages: string[]
  citations: CitationEntry[]
  citationSources: number
  files: { tex: string[]; images: string[]; bib: string[] }
  sources: string[]
  words: number
  documentClass?: string | null
  documentClassOptions?: string[]
  venueBudget?: VenueBudgetConfig | null
  bodyWordCount?: number
  abstractWordCount?: number
  bodyEndLocation?: { file: string; rel?: string; line: number } | null
  resultsBridge?: LiveResultsData | null
  beamerNotes?: BeamerNoteEntry[]
  authorNames?: string[]
  hasThanks?: boolean
}

export interface PreflightItem {
  id: string
  category: 'blocker' | 'anonymity' | 'warning'
  rule: string
  file: string | null
  line: number | null
  message: string
  snippet?: string
}

export interface PreflightReport {
  mode: 'blind' | 'camera-ready'
  venue: string | null
  blockers: PreflightItem[]
  anonymity: PreflightItem[]
  warnings: PreflightItem[]
  checkedAt: number
}

export interface ProjectFileEntry {
  rel: string
  name: string
  category: FileCategory
  size: number
  mtimeMs: number
  editable: boolean
}

export type FileTreeViewMode = 'categories' | 'folders'

export interface CustomFileGroup {
  id: string
  name: string
  paths: string[]
}

export interface ProjectTreePrefs {
  viewMode: FileTreeViewMode
  hiddenPaths: string[]
  customGroups: CustomFileGroup[]
}

// ------------------------------------------------------------------ Collaboration tiers

export type CollabTier = 'personal' | 'overleaf' | 'shared'
export type CollabTierOverride = 'auto' | CollabTier
export type SharedProvider = 'github' | 'ghe' | 'gitlab' | 'bitbucket' | 'generic'
export type RemoteKind = 'overleaf' | 'github' | 'ghe' | 'gitlab' | 'bitbucket' | 'generic-network' | 'local-path'
export type CollabReadiness = 'ready' | 'needs-setup' | 'degraded' | 'error'
export type ReviewSharing = 'private' | 'shared'

export interface GitRemoteInfo {
  name: string
  kind: RemoteKind
  host: string | null
  /** Userinfo stripped. Never contains credentials. */
  displayUrl: string
  owner?: string | null
  repo?: string | null
  overleafProjectId?: string | null
  hadEmbeddedCredential?: boolean
  isUpstream: boolean
}

export interface SyncCounts {
  remote: string
  localBranch: string | null
  remoteBranch: string
  ahead: number
  behind: number
  fetchedAt: number | null
  stale: boolean
}

export interface CollabSetupStep {
  id:
    | 'keyring'
    | 'overleaf-remote'
    | 'overleaf-token'
    | 'gh-install'
    | 'gh-auth'
    | 'gh-link-pr'
    | 'review-sharing'
    | 'move-embedded-credential'
  title: string
  done: boolean
  detail?: string
  /** Copyable command for the person to run themselves; Lumen never runs it. */
  command?: string
  /** https URL the frame may open with shell.openExternal after a click. */
  url?: string
}

export interface GithubPrRef {
  host: string
  owner: string
  repo: string
  number: number
  url: string
  title: string
  headRefOid: string
  baseRefName: string
  isDraft: boolean
  state: 'open' | 'closed' | 'merged'
}

export interface GithubLinkStatus {
  runner: 'local' | 'remote' | null
  ghFound: boolean
  authed: boolean
  login: string | null
  pr: GithubPrRef | null
  lastSyncAt: number | null
  stale: boolean
  rateLimit: { remaining: number; resetAt: number } | null
}

export interface CollabStatus {
  projectDir: string
  hostKey?: string
  workspaceId?: string | null
  isRemoteWorkspace: boolean
  isGitRepo: boolean
  branch: string | null
  head: string | null
  detected: CollabTier
  override: CollabTierOverride
  effective: CollabTier
  provider: SharedProvider | null
  capabilities: Array<'sync' | 'push-preflight' | 'overleaf-bridge' | 'pr-sync' | 'commit-review'>
  /** Human explanation, e.g. "origin → github.com/acme/paper (upstream of main)". */
  reason: string
  readiness: CollabReadiness
  remotes: GitRemoteInfo[]
  sync: SyncCounts | null
  overleaf: {
    projectId: string | null
    remoteName: string | null
    hasToken: boolean
    protection: 'os-keyring' | 'unavailable'
  } | null
  github: GithubLinkStatus | null
  review: {
    layout: 'none' | 'legacy' | 'v2' | 'mixed'
    sharing: ReviewSharing
    tracked: boolean
    uncommitted: number
  }
  outbox: { pending: number; needsPush: number; failed: number }
  /** True when git has an active MERGE_HEAD or CHERRY_PICK_HEAD (unresolved merge in progress). */
  inMerge?: boolean
  /** Count of uncommitted working-tree files (modified/added/deleted/untracked). */
  uncommittedCount?: number
  setup: CollabSetupStep[]
  checkedAt: number
  message?: string
}

export interface UncommittedFileEntry {
  rel: string
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked'
  staged: boolean
  unstaged: boolean
}

export type IgnoreScope = 'gitignore' | 'local' | 'overleaf'

export interface IgnoreScopeState {
  scope: IgnoreScope
  exists: boolean
  enabledPresetIds: string[]
  customPatterns: string[]
  /** Files matched by rules in this scope that are still tracked by Git (relevant for gitignore/local). */
  stillTrackedFiles: string[]
  /** Tracked files currently excluded from Overleaf pushes (relevant for overleaf scope). */
  excludedTrackedFiles: string[]
}

export interface IgnoreManagerState {
  isGitRepo: boolean
  hasOverleaf: boolean
  scopes: Record<IgnoreScope, IgnoreScopeState>
  /** Project files & folders available in the picker. */
  entries: Array<{ path: string; isDir: boolean; tracked: boolean; uncommitted: boolean }>
}

export type MergeStrategy = 'merge' | 'theirs' | 'ours'

export interface MergeConflictFile {
  rel: string
  content: string
  ours: string | null
  theirs: string | null
  base: string | null
  binary?: boolean
}

export interface MergePreview {
  remote: string
  remoteBranch: string
  localBranch: string
  isOverleaf: boolean
  ahead: number
  behind: number
  inMerge: boolean
  localFiles: string[]
  remoteFiles: string[]
  overlappingFiles: string[]
  dirtyOverlapFiles: string[]
  dirtyOtherFiles: string[]
  conflictFiles: MergeConflictFile[]
  blocked?: string
}

export interface PushPreflight {
  preflightId: string
  expiresAt: number
  target: { remote: string; branch: string; kind: RemoteKind }
  commits: number
  behind: number
  files: Array<{ rel: string; added: number; deleted: number; rewriteRatio: number; eolChurn: boolean }>
  risk: 'none' | 'low' | 'high'
  reasons: string[]
  affectedExternalThreads: Array<{ id: string; file: string; line: number }>
  /** Uncommitted working-tree files that will NOT be pushed unless committed first. */
  uncommitted?: UncommittedFileEntry[]
  /** Tracked files that will be excluded from Overleaf via .overleafignore on this push. */
  overleafExcluded?: string[]
  /** Set when the push must not proceed (e.g. behind > 0). */
  blocked?: string
}

// ------------------------------------------------------------------ Review model

export interface ReviewExternalRef {
  kind: 'github' | 'overleaf'
  url?: string
  host?: string
  owner?: string
  repo?: string
  pr?: number
  threadNodeId?: string
  rootCommentId?: number
  outdated?: boolean
  /** Fidelity of the GitHub ↔ local line mapping. */
  mapping?: 'exact' | 'approximate' | 'unmapped'
}

export interface ReviewAnchor {
  file: string
  line: number
  startCol: number
  endCol: number
  anchorText: string
  beforeText: string
  afterText: string
  originalText: string
  baseCommit?: string
}

export interface ReviewMessage {
  id: string
  author: string
  text: string
  createdAt: number
  external?: { id: string; url?: string }
  pending?: boolean
  agent?: { kind: string; label: string }
}

export interface ReviewThread {
  id: string
  anchor: ReviewAnchor
  status: 'open' | 'resolved' | 'drifted'
  source: 'local' | 'overleaf' | 'latex-comment' | 'github'
  externalId?: string
  external?: ReviewExternalRef
  readOnly?: boolean
  conflicted?: boolean
  createdAt: number
  updatedAt: number
  messages: ReviewMessage[]
}

export interface ReviewSuggestion {
  id: string
  anchor: ReviewAnchor
  proposedText: string
  author: string
  rationale?: string
  status: 'pending' | 'accepted' | 'rejected' | 'drifted'
  source: 'local' | 'changes-pkg' | 'track' | 'github' | 'agent'
  track?: { kind: 'insert' | 'delete'; text: string; groupId: string; orphaned?: boolean }
  external?: ReviewExternalRef
  threadId?: string
  readOnly?: boolean
  agent?: { kind: string; label: string }
  createdAt: number
  updatedAt: number
}

export interface ReviewStateMeta {
  layout: 'none' | 'legacy' | 'v2' | 'mixed'
  /** Hash of the on-disk tree digest; pass back as ifRevision. */
  revision: string
  /** id → content hash, for per-item conflict detection. */
  itemRevs: Record<string, string>
  /** Items served from the GitHub cache. */
  external?: { github?: { pr: number; stale: boolean; fetchedAt: number | null } }
}

export interface ReviewState {
  version: 1
  threads: ReviewThread[]
  suggestions: ReviewSuggestion[]
  meta?: ReviewStateMeta
}

export type ReviewOp =
  | { op: 'thread.create'; thread: ReviewThread }
  | { op: 'thread.reply'; threadId: string; message: ReviewMessage }
  | { op: 'thread.setStatus'; threadId: string; status: 'open' | 'resolved'; at: number }
  | { op: 'thread.reanchor'; threadId: string; anchor: ReviewAnchor }
  | { op: 'thread.delete'; threadId: string }
  | { op: 'message.edit'; threadId: string; messageId: string; text: string }
  | { op: 'message.delete'; threadId: string; messageId: string }
  | { op: 'suggestion.create'; suggestion: ReviewSuggestion }
  | { op: 'suggestion.setStatus'; suggestionId: string; status: 'pending' | 'accepted' | 'rejected'; at: number }
  | { op: 'suggestion.reanchor'; suggestionId: string; anchor: ReviewAnchor }
  | { op: 'suggestion.delete'; suggestionId: string }

export interface ReviewApplyResult {
  ok: boolean
  state: ReviewState
  applied: number
  /** Ops whose target changed since ifRevision; still applied when LWW-safe. */
  conflicts: Array<{ index: number; id: string; reason: string }>
  /** Backend CAS conflict paths rejected on write/delete. */
  backendConflicts?: string[]
  /** Ops routed to the GitHub outbox instead of disk. */
  queued: Array<{ index: number; opId: string }>
}

export interface GhOutboxEntry {
  opId: string
  kind: 'publish' | 'reply' | 'resolve' | 'unresolve' | 'applied-reply'
  state: 'pending' | 'needs-push' | 'in-flight' | 'failed'
  itemId: string | null
  summary: string
  attempts: number
  lastError?: string
  createdAt: number
}

export interface GitCommitInfo {
  hash: string
  shortHash: string
  subject: string
  author: string
  date: string
  refs: string[]
}

export interface GitDiffFile {
  file: string
  status: string
  hunks: Array<{
    header: string
    oldStart: number
    oldLines: number
    newStart: number
    newLines: number
    lines: string[]
  }>
}

export interface AgentModelEffortChoice {
  value: string
  label: string
}

export interface AgentModelChoice {
  id: string
  label: string
  isDefault?: boolean
  defaultEffort?: string
  efforts: AgentModelEffortChoice[]
}

export interface InstalledAgentChoice {
  id: string
  name: string
  isDefault?: boolean
  models: AgentModelChoice[]
}

export interface ChatAgentChoice {
  id: 'claude' | 'codex' | 'antigravity' | 'anthropic-api' | 'openai-api' | 'gemini-api' | 'openrouter-api' | 'ollama'
  name: string
  /** The CLI binary was found, a key is stored, or (Ollama) the local server answers. */
  available: boolean
  models: AgentModelChoice[]
  /** Set on API providers. Whether a key is stored; its value never leaves the worker. */
  api?: boolean
  hasKey?: boolean
  /** Why the model list is empty. */
  error?: 'bad_key' | 'failed'
}

export interface RunningAgentChoice {
  targetKind: 'terminal' | 'chat'
  terminalId?: string
  sessionId?: string
  agent: string
  title: string
  state: string
}

export interface AgentTargetsResult {
  hostLabel?: string
  isRemoteEnvironment: boolean
  running: RunningAgentChoice[]
  installed: InstalledAgentChoice[]
}

declare module 'orca' {
  interface PluginRequests {
    'text.put': {
      input: { sha256: string; index: number; count: number; data: string }
      output: { complete: boolean }
    }
    'latex.text': {
      input: { uploadId: string; index: number; count: number; part: string }
      output: { ok: true }
    }
    'latex.attach': {
      input: { text?: string; textId?: string; path?: string; workspaceId?: string; hostId?: string }
      output: {
        sessionId: string | null
        file?: string
        rel?: string
        relToRoot?: string
        rootDir?: string
        projectDir?: string
        workspaceId?: string | null
        hostId?: string | null
        isRemote?: boolean
        state?: BuildSnapshot | null
        jump?: { line: number } | null
        candidates?: LocateCandidate[]
        problems?: string[]
      }
    }
    'latex.update': {
      input: {
        sessionId: string
        file?: string
        text?: string
        textId?: string
        overlays?: Array<{ file: string; text?: string; textId?: string }>
      }
      output: { ok: true }
    }
    'latex.wait': {
      input: { sessionId: string; since: number }
      output: BuildSnapshot & { jump?: { line: number } | null }
    }
    'latex.compile': {
      input: { sessionId: string; overlays?: Array<{ file: string; text?: string; textId?: string }> }
      output: (BuildSnapshot & { run: number }) | null
    }
    'latex.report': {
      input: { sessionId: string; run?: number }
      output: BuildReport
    }
    'latex.chunk': {
      input: { sessionId: string; rev: number; index: number }
      output: { rev: number; index: number; total: number; data: string }
    }
    'latex.detach': {
      input: { sessionId: string }
      output: { ok: true }
    }
    'latex.visibility': {
      input: { sessionId: string; visible: boolean }
      output: { ok: true }
    }
    'latex.project': {
      input: { sessionId: string }
      output: ProjectData
    }
    'latex.syncForward': {
      input: { sessionId: string; file?: string; line: number }
      output: ForwardHit | null
    }
    'latex.syncForwardBatch': {
      input: { sessionId: string; targets: Array<{ file?: string; line: number }> }
      output: { hits: Array<ForwardHit | null> }
    }
    'latex.preflight': {
      input: { sessionId: string; blind?: boolean }
      output: PreflightReport
    }
    'latex.syncInverse': {
      input: { sessionId: string; page: number; x: number; y: number }
      output: { file: string | null; rel: string | null; line: number } | null
    }
    'latex.open': {
      input: { sessionId: string; file: string; line?: number }
      output: { opened: boolean; reason?: string; message?: string; rel: string }
    }
    'latex.diagnostics': {
      input: { sessionId: string }
      output: {
        status: BuildStatus
        issues: Issue[]
        requirements: Requirement[]
        logTail: string
        durationMs: number
        engine: string
        usedLatexmk: boolean
        usedPreamble: boolean
      }
    }

    'project.listFiles': {
      input: { sessionId?: string; workspaceId?: string; projectDir?: string }
      output: { projectDir: string; isRemote: boolean; files: ProjectFileEntry[]; dirs?: string[] }
    }
    'project.createFolder': {
      input: Loc & { rel: string }
      output: { ok: true; rel: string }
    }
    'project.createFile': {
      input: Loc & { rel: string; text?: string }
      output: { ok: true; rel: string; sha256: string; size: number; mtimeMs: number }
    }
    'project.moveEntry': {
      input: Loc & { fromRel: string; toRel: string }
      output: { ok: true; fromRel: string; toRel: string; kind: 'file' | 'dir' }
    }
    'project.deleteEntry': {
      input: Loc & { rel: string; recursive?: boolean }
      output: { ok: true; rel: string; kind: 'file' | 'dir' }
    }
    'project.exportBundleStart': {
      input: Loc & { stripComments?: boolean; excludeUnused?: boolean; includeBbl?: boolean }
      output: {
        ok: boolean
        exportId: string
        filename: string
        totalBytes: number
        chunks: number
        fileCount: number
        omittedUnused: string[]
        strippedFiles: number
        includedBbl: boolean
        warnings: string[]
        message?: string
      }
    }
    'project.exportBundleChunk': {
      input: { exportId: string; index: number }
      output: { index: number; total: number; data: string }
    }
    'project.getTreePrefs': {
      input: Loc
      output: ProjectTreePrefs
    }
    'project.setTreePrefs': {
      input: Loc & Partial<ProjectTreePrefs>
      output: ProjectTreePrefs
    }
    'project.readFile': {
      input: { sessionId?: string; rel: string; workspaceId?: string; projectDir?: string }
      output: { rel: string; text: string; sha256: string; size: number; mtimeMs: number }
    }
    'project.writeFile': {
      input: {
        sessionId?: string
        rel: string
        text?: string
        textId?: string
        baseSha256?: string | null
        workspaceId?: string
        projectDir?: string
      }
      output: {
        ok: boolean
        rel: string
        sha256: string
        size: number
        mtimeMs: number
        merged?: boolean
        text?: string
        conflict?: boolean
      }
    }

    'tex.tools': {
      input: { refresh?: boolean; sessionId?: string } | null
      output: {
        found: boolean
        distribution: string
        engines: string[]
        converter: string | null
        postscript: boolean
        message: string | null
      }
    }
    'tex.installPackage': {
      input: Loc & { package: string }
      output: { ok: boolean; terminalId?: string; message?: string }
    }
    'tex.locate': {
      input: { sha256: string; bytes: number; text?: string }
      output: { location: TexLocation | null; workspace: string | null; isRemote?: boolean; hostId?: string | null }
    }
    'picture.render': {
      input: {
        sessionId?: string
        location: TexLocation | null
        preamble: TextRef
        snippet: TextRef
        mode: SnippetMode
        graphicsPath: string[]
        force?: boolean
        allowLua?: boolean
      }
      output: PictureAnswer
    }
    'picture.read': {
      input: { key: string; offset: number }
      output: { found: boolean; data: string; next: number | null }
    }
    'picture.check': {
      input: { sessionId?: string; keys: string[] }
      output: { stale: string[] }
    }
    'image.begin': {
      input: { sessionId?: string; location: TexLocation | null; folder: string; name: string; bytes: number }
      output: { uploadId: string; path: string }
    }
    'image.chunk': {
      input: { uploadId: string; index: number; data: string }
      output: { received: number }
    }
    'image.commit': {
      input: { uploadId: string }
      output: { path: string }
    }
    'image.read': {
      input: { sessionId?: string; location: TexLocation | null; ref: string; graphicsPath: string[]; offset: number; drawPdf?: boolean }
      output:
        | { found: false }
        | { found: true; path: string; mime: string; size: number; mtimeMs: number; data: string; next: number | null }
    }
    'image.stat': {
      input: { sessionId?: string; location: TexLocation | null; ref: string; graphicsPath: string[] }
      output: { found: false } | { found: true; path: string; size: number; mtimeMs: number }
    }

    'review.load': {
      input: { sessionId?: string; projectDir?: string }
      output: ReviewState
    }
    'review.save': {
      input: { sessionId?: string; projectDir?: string; state: ReviewState; baseIds?: string[] }
      output: { ok: true; mtimeMs: number }
    }
    'review.apply': {
      input: Loc & { ops: ReviewOp[]; ifRevision?: string }
      output: ReviewApplyResult
    }
    'review.migrate': {
      input: Loc & { dryRun?: boolean }
      output: { dryRun: boolean; from: 'legacy' | 'none'; threads: number; replies: number; suggestions: number; backup: string | null }
    }
    'review.setSharing': {
      input: Loc & { sharing: ReviewSharing; gitattributes?: boolean }
      output: CollabStatus['review']
    }
    'review.commit': {
      input: Loc & { message?: string }
      output: { ok: boolean; commit?: string; message?: string }
    }
    'review.importMarkup': {
      input: { sessionId: string; file?: string }
      output: { threads: ReviewThread[]; suggestions: ReviewSuggestion[]; added: number; unchanged: number }
    }
    'review.exportMarkup': {
      input: { sessionId: string; ids: string[]; style: 'changes' | 'review-comment'; ensurePackage?: boolean }
      output: {
        files: Array<{ rel: string; baseSha256: string; text: string }>
        skipped: Array<{ id: string; reason: string }>
      }
    }
    'review.gitLog': {
      input: Loc & { limit?: number }
      output: { isGitRepo: boolean; branch: string | null; head: string | null; commits: GitCommitInfo[] }
    }
    'review.gitDiff': {
      input: Loc & { baseRev: string; targetRev: string; file?: string }
      output: { isGitRepo: boolean; baseRev: string; targetRev: string; files: GitDiffFile[] }
    }
    'review.startLatexDiffPdf': {
      input: { sessionId: string; baseRev: string; targetRev: string }
      output: { jobId: string }
    }
    'review.pollLatexDiffPdf': {
      input: { jobId: string }
      output: {
        status: 'running' | 'ready' | 'failed'
        rev?: number
        chunks?: number
        pdfSize?: number
        message?: string
        baseRev?: string
        targetRev?: string
      }
    }
    'review.diffChunk': {
      input: { jobId: string; index: number }
      output: { index: number; total: number; data: string }
    }
    'review.overleafStatus': {
      input: Loc
      output: {
        configured: boolean
        projectId: string | null
        remoteName: string | null
        ahead: number
        behind: number
        hasToken: boolean
        protection: 'os-keyring' | 'unavailable'
        message?: string
      }
    }

    // Collaboration & tiers
    'collab.detect': {
      input: Loc & { refresh?: boolean }
      output: CollabStatus
    }
    'collab.setOverride': {
      input: Loc & { override: CollabTierOverride }
      output: CollabStatus
    }
    'collab.addRemote': {
      input: Loc & { name: string; urlOrId: string; initGit?: boolean }
      output: { ok: boolean; remoteUrl?: string; message?: string; status: CollabStatus }
    }
    'collab.verifyOverleafToken': {
      input: Loc
      output: { ok: boolean; message?: string }
    }
    'collab.moveEmbeddedCredential': {
      input: Loc & { remote: string }
      output: { ok: boolean; message?: string }
    }
    'collab.fetch': {
      input: Loc
      output: CollabStatus
    }
    'collab.pull': {
      input: Loc & { mode: 'ff-only' | MergeStrategy; discardDirtyOverlap?: boolean }
      output: {
        ok: boolean
        diverged?: boolean
        dirtyOverlap?: string[]
        conflicts?: string[]
        conflictFiles?: MergeConflictFile[]
        message?: string
        status: CollabStatus
      }
    }
    'collab.mergePreview': {
      input: Loc
      output: MergePreview
    }
    'collab.resolveMerge': {
      input: Loc & {
        action: 'complete' | 'abort'
        resolutions?: Array<{ rel: string; text?: string; pick?: 'ours' | 'theirs' }>
      }
      output: { ok: boolean; conflicts?: string[]; message?: string; status: CollabStatus }
    }
    'collab.pushPreflight': {
      input: Loc
      output: PushPreflight
    }
    'collab.push': {
      input: Loc & { preflightId: string; acknowledgeRisk?: boolean }
      output: { ok: boolean; message?: string; status: CollabStatus }
    }
    'collab.commitFiles': {
      input: Loc & { paths: string[]; message: string }
      output: { ok: boolean; commit?: string; message?: string; status: CollabStatus }
    }
    'collab.ignoreGet': {
      input: Loc
      output: IgnoreManagerState
    }
    'collab.ignoreSave': {
      input: Loc & {
        scope: IgnoreScope
        enabledPresetIds: string[]
        customPatterns: string[]
      }
      output: { ok: boolean; message?: string; state: IgnoreManagerState; status: CollabStatus }
    }
    'collab.ignoreUntrack': {
      input: Loc & { paths: string[] }
      output: { ok: boolean; message?: string; state: IgnoreManagerState; status: CollabStatus }
    }

    // GitHub PR review sync
    'gh.listPrs': {
      input: Loc & { state?: 'open' | 'all'; mine?: boolean }
      output: { prs: GithubPrRef[] }
    }
    'gh.linkPr': {
      input: Loc & { number: number | null }
      output: CollabStatus
    }
    'gh.createPr': {
      input: Loc & { title: string; base?: string; draft?: boolean; mode?: 'changes' | 'whole-document' }
      output: { ok: boolean; pr?: GithubPrRef; message?: string }
    }
    'gh.sync': {
      input: Loc & { force?: boolean }
      output: { ok: boolean; changed: boolean; stale: boolean; fetchedAt: number | null; message?: string }
    }
    'gh.publish': {
      input: Loc & { itemIds: string[]; mode?: 'review' | 'individual'; allowDowngrade?: boolean }
      output: {
        results: Array<{
          itemId: string
          fidelity: 'line' | 'file' | 'conversation' | 'queued-needs-push' | 'failed'
          url?: string
          message?: string
        }>
      }
    }
    'gh.reply': {
      input: Loc & { threadId: string; text: string }
      output: { queued: boolean; opId: string }
    }
    'gh.setResolved': {
      input: Loc & { threadId: string; resolved: boolean }
      output: { queued: boolean; opId: string }
    }
    'gh.outbox': {
      input: Loc
      output: { entries: GhOutboxEntry[] }
    }
    'gh.outboxAction': {
      input: Loc & { opId: string | 'all'; action: 'retry' | 'discard' }
      output: { entries: GhOutboxEntry[] }
    }

    // BibTeX resolution, agents & status bar
    'bib.resolve': {
      input: Loc & { identifier: string }
      output: {
        ok: boolean
        bibtex?: string
        key?: string
        duplicateOf?: string
        summary?: string
        bibFile?: string
        message?: string
      }
    }
    'bib.search': {
      input: Loc & { query: string }
      output: {
        ok: boolean
        results: Array<{
          doi?: string
          title: string
          authors: string
          year?: string
          venue?: string
          bibtex?: string
          key?: string
        }>
        message?: string
      }
    }
    'bib.zoteroStatus': {
      input: Record<string, never> | null
      output: { running: boolean; betterBibTex: boolean; endpoint: string }
    }
    'bib.zoteroPick': {
      input: Loc & { query?: string }
      output: {
        ok: boolean
        canceled?: boolean
        bibtex?: string
        keys?: string[]
        addedKeys?: string[]
        duplicateKeys?: string[]
        bibFile?: string
        bibText?: string
        bibSha256?: string
        message?: string
      }
    }
    'bib.zoteroSyncCollection': {
      input: Loc & { collectionUrl?: string }
      output: {
        ok: boolean
        added: number
        updated: number
        bibFile?: string
        bibText?: string
        bibSha256?: string
        message?: string
      }
    }
    'agent.targets': {
      input: {
        sessionId?: string
        workspaceId?: string
        projectDir?: string
        refresh?: boolean
      }
      output: AgentTargetsResult
    }
    'agent.ask': {
      input: {
        sessionId: string
        file: string
        startLine: number
        endLine: number
        selectedText: string
        prompt: string
        targetTerminalId?: string
        targetSessionId?: string
        agentKind?: string
        model?: string
        effort?: string
        venue?: string
      }
      output: { ok: boolean; mode: 'launched' | 'sent'; terminalId: string; requestId: string; message?: string }
    }
    'agent.focusTerminal': {
      input: { terminalId: string }
      output: { focused: boolean }
    }
    // Chat mode: headless CLIs on this machine with no tools
    'chat.agents': {
      input: { refresh?: boolean }
      /** `instructionsFile`: ~/.config/lumen-tex/assistant-instructions.md is in use. */
      output: { agents: ChatAgentChoice[]; instructionsFile?: boolean }
    }
    'chat.start': {
      input: {
        sessionId?: string
        agent: string
        model: string
        effort: string
        text?: string
        textId?: string
        /** The panel's writing instructions. */
        instructions?: { text?: string; textId?: string }
      }
      output: { runId: string }
    }
    'chat.poll': {
      input: { runId: string; from: number }
      output: {
        text: string
        next: number
        done: boolean
        error?: { code: 'missing' | 'signed_out' | 'bad_key' | 'timeout' | 'too_large' | 'unsafe' | 'stopped' | 'failed'; message: string }
        tokens?: { input: number; output: number }
      }
    }
    'chat.stop': {
      input: { runId: string }
      output: { ok: true }
    }
    'statusBar.sync': {
      input: {
        text: string
        tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
        tooltip?: string
        visible: boolean
      }
      output: { ok: true }
    }
  }

  interface PluginPanelEvents {
    'build.changed': BuildSnapshot
    'collab.changed': CollabStatus
    'review.changed': {
      hostKey?: string
      workspaceId?: string | null
      projectDir: string
      reason?: 'local' | 'disk' | 'github' | 'migration' | 'healed' | 'agent'
    }
    'agent.edited': {
      hostKey?: string
      workspaceId?: string | null
      projectDir: string
      file: string
      rel: string
      agent: string
      terminalId?: string
      at: number
    }
    'results.changed': {
      hostKey?: string
      workspaceId?: string | null
      projectDir: string
      sourceFile: string
      stale: boolean
    }
  }
}
