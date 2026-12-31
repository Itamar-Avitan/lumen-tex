// SPDX-License-Identifier: MIT
// Portions derived from shakedm100/orca-latex-preview (MIT, © 2026 Shaked M.); modified for Lumen TeX.
// Lumen TeX trusted Node worker entrypoint.
// Zero runtime npm dependencies: Node built-ins + relative imports only.
import type { OrcaWorkerApi } from 'orca/worker'
import { createHash, randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { mergeText } from '../src/merge'
import {
  MAX_TEXT_FILE_BYTES,
  PDF_CHUNK_BYTES,
  type BuildSnapshot,
  type BuildStatus,
  type LiveResultsData,
  type LocateCandidate,
  type Loc,
  type ProjectData,
  type TexLocation,
  type UploadState
} from '../src/protocol'
import { clearBundleExports, exportProjectBundle, readBundleExportChunk } from './bundle-export'
import { registerAgentHandlers, syncStatusBar } from './agent/register'
import { registerChatHandlers } from './chat/register'
import { collectAgentSuggestions } from './agent/suggestions'
import { registerBibHandlers } from './bib/resolve'
import { createCollabBackend } from './collab/backend'
import { detectCollabStatus, getCachedProbe, hostKeyOf, invalidateCollabCache } from './collab/detect'
import { redact } from './collab/redact'
import { registerCollabHandlers } from './collab/register'
import { fail, listProjectFilesLocal, makeFolder, readProjectTreePrefs, registerFilesAndImages, resolveContainedLocalFile, type ResolvedTarget } from './files'
import { registerPictures } from './pictures'
import { DiffJobManager, gitDiff, gitLog } from './review/git-diff'
import { overleafStatus } from './review/overleaf'
import { registerReviewHandlers } from './review/register'
import { isReviewSidecarName, isReviewSidecarPath } from './review/store'
import { applyReviewOps } from './review/store-v2'
import { logExcerpt, rebuildAgain, shellEscapePossible } from './tex/fix-report'
import { GENERATED } from './tex/compile'
import { isInside, isInsidePosix, isSensitiveRelPath, normalizeHostKey, projectIdentityKey, relativeSegments, samePath } from './tex/paths'
import { RootFinder } from './tex/picture/root'
import { ToolchainCache } from './tex/picture/tools'
import { createPreambleCache } from './tex/preamble'
import { registerPreflightHandler } from './tex/preflight'
import { parseBibText } from './tex/project'
import { buildResultsBridge, VIRTUAL_RESULTS_FILENAME } from './tex/results'
import { syncForwardBatch, syncForwardBufferBatch } from './tex/synctex'
import { detectTools, type DetectedTools } from './tex/tools'
import {
  createTransport,
  execOrcaCliRaw,
  isWorkspaceInHostMap,
  listAllRemoteWorkspaces,
  parseEnvironmentWorkspaceId,
  worktreeSelectorForWorkspace,
  type CompileDocumentResult,
  type CompileTransport,
  type EngineName,
  type ForwardHit,
  type SshTransport,
  type WorkspaceEntry
} from './transport/index'
import { isWslUncPath } from './transport/ssh-resolve'

const MAX_CHAINED_REBUILDS = 3
const WAIT_MS = 25_000
const SESSION_TTL_MS = 90_000
const BUILD_LINGER_MS = 15 * 60_000
const MAX_LINGERING_BUILDS = 6
const MAX_LAST_KNOWN_TEXTS_PER_BUILD = 16
const REMOTE_SYNC_MS = 4_000
const UPLOAD_TTL_MS = 60_000
const MAX_UPLOAD_PARTS = 4096
const JUMP_TTL_MS = 60_000
const MAX_PENDING_JUMPS = 128

const CACHE_ROOT = path.join(
  process.platform === 'win32'
    ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    : process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Caches')
      : process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
  'lumen-tex'
)

const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex')
const coded = (code: string, message: string) => Object.assign(new Error(message), { code })
const isTexFile = (file: string) => /\.(?:tex|ltx|latex)$/i.test(file)
const isRemoteWorkspace = (workspace: WorkspaceEntry | null | undefined) =>
  Boolean(workspace?.hostId && workspace.hostId !== 'local' && (workspace.hostId.startsWith('ssh:') || workspace.hostId.startsWith('runtime:')))

/** Strips the synthetic `environment:<envId>:` prefix added when discovering paired-environment worktrees. */
export function stripEnvironmentWorkspacePrefix(id: string): string {
  if (!id.startsWith('environment:')) return id
  const secondColon = id.indexOf(':', 'environment:'.length)
  return secondColon >= 0 ? id.slice(secondColon + 1) : id
}

/** Matches workspace IDs even when one side has the paired `environment:<envId>:` prefix and the other does not. */
export function workspaceIdMatches(wsId: string | null | undefined, targetId: string | null | undefined): boolean {
  if (!wsId || !targetId) return false
  if (wsId === targetId) return true
  return stripEnvironmentWorkspacePrefix(wsId) === stripEnvironmentWorkspacePrefix(targetId)
}

/** Resolves the currently focused workspace from host `workspace.readContext`, handling paired-environment IDs and embedded paths. */
export function matchFocusedWorkspace(
  usable: readonly WorkspaceEntry[],
  context: { workspaceId?: string; displayName?: string; branch?: string; path?: string } | null | undefined
): WorkspaceEntry | null {
  if (!context) return null
  const ctxId = typeof context.workspaceId === 'string' ? context.workspaceId.trim() : ''
  if (ctxId) {
    const exact = usable.find((ws) => ws.id === ctxId)
    if (exact) return exact
    const strippedCtxId = stripEnvironmentWorkspacePrefix(ctxId)
    const byStripped = usable.find((ws) => stripEnvironmentWorkspacePrefix(ws.id) === strippedCtxId)
    if (byStripped) return byStripped
    const sepIdx = strippedCtxId.indexOf('::')
    if (sepIdx >= 0) {
      const embeddedPath = strippedCtxId.slice(sepIdx + 2)
      if (embeddedPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(embeddedPath)) {
        const normEmbedded = path.posix.normalize(embeddedPath.replace(/\\/g, '/'))
        const byEmbedded = usable.filter(
          (ws) => path.posix.normalize(String(ws.path).replace(/\\/g, '/')) === normEmbedded
        )
        if (byEmbedded.length > 0) {
          return byEmbedded.find((ws) => !context.branch || ws.branch === context.branch) ?? byEmbedded[0]
        }
      }
    }
  }
  if (typeof context.path === 'string' && context.path.trim()) {
    const normCtxPath = path.posix.normalize(context.path.trim().replace(/\\/g, '/'))
    const byPath = usable.filter(
      (ws) => path.posix.normalize(String(ws.path).replace(/\\/g, '/')) === normCtxPath
    )
    if (byPath.length > 0) {
      return byPath.find((ws) => !context.branch || ws.branch === context.branch) ?? byPath[0]
    }
  }
  if (context.displayName) {
    const byName = usable.filter((ws) => ws.name === context.displayName)
    return byName.find((ws) => !context.branch || ws.branch === context.branch) ?? byName[0] ?? null
  }
  return null
}

interface BuildRecord {
  key: string
  hostKey: string
  workspaceId: string | null
  root: string
  rootDir: string
  projectDir: string
  workspace: WorkspaceEntry | null
  transport: CompileTransport
  cacheDir: string
  overlayDir: string
  outDir: string
  outSetting: string
  engine: EngineName
  status: BuildStatus
  version: number
  pdf: {
    rev: number
    mtime: number
    bytes: Buffer
    sha256?: string | null
    sources: Map<string, string>
    inputs: string | null
  } | null
  result: (CompileDocumentResult & { remotePaths?: unknown; preservedPdf?: boolean }) | null
  synctexGzBytes: Buffer | null
  remotePaths: unknown
  remoteDiskTexts: Map<string, string | null>
  remoteStats: Map<string, { size: number; mtimeMs: number } | null>
  compiling: boolean
  startedRuns?: number
  doneRun?: number
  /** The newest run number latex.recompile has promised. */
  requestedRun?: number
  queued: boolean
  chain: number
  trigger: string | null
  overlays: Map<string, string>
  virtualOverlays: Map<string, string>
  saved: Map<string, string>
  lastKnownTexts: Map<string, string>
  detachedAt?: number
  sessions: Set<string>
  waiters: Array<() => void>
  abort: AbortController
  debounce?: ReturnType<typeof setTimeout>
  linger?: ReturnType<typeof setTimeout>
  remoteTimer?: ReturnType<typeof setInterval>
  pollingPromise?: Promise<void> | null
  pollGen?: number
  pollFailures?: number
  nextPollAt?: number
  reviewChangeTimer?: ReturnType<typeof setTimeout>
  remoteError?: string | null
  watcher?: FSWatcher
  extraWatchers?: FSWatcher[]
  upload?: UploadState | null
  uploading?: boolean
  uploadAgain?: boolean
  project?: { key: string; data: ProjectData }
  resultsSourceRel?: string | null
  lastResultsUpdatedAt?: number
  lastResultsBridge?: LiveResultsData | null
  lastCompiledAt?: number
  lastReviewDigest?: string | null
  processingSuggestions?: boolean
  draftMode?: boolean
}

interface SessionRecord {
  id: string
  file: string
  build: BuildRecord
  lastSeen: number
  lastText?: string
  visible?: boolean
  jump?: { line: number; at: number } | null
}

export function collectActiveProtectedPaths(
  targetHostKey: string,
  sessions: Iterable<{ file: string; build: { hostKey: string; root: string } }>,
  builds: Iterable<{ hostKey: string; root: string; sessions: ReadonlySet<string> }>
): string[] {
  const normTargetHost = normalizeHostKey(targetHostKey)
  const out = new Set<string>()
  for (const s of sessions) {
    if (normalizeHostKey(s.build.hostKey) !== normTargetHost) continue
    if (s.file) out.add(s.file)
    if (s.build.root) out.add(s.build.root)
  }
  for (const b of builds) {
    if (b.sessions.size === 0) continue
    if (normalizeHostKey(b.hostKey) !== normTargetHost) continue
    if (b.root) out.add(b.root)
  }
  return [...out]
}

let activeDeactivate: (() => void) | null = null

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const setting = async <T>(key: string, fallback: T): Promise<T> => {
    try {
      const val = await orca.settings.get(key)
      return val === undefined || val === null ? fallback : (val as T)
    } catch {
      return fallback
    }
  }

  const readTransportSettings = async () => {
    const [texBinDir, remoteHostMap, remoteCompile] = await Promise.all([
      setting('texBinDir', ''),
      setting('remoteHostMap', '{}'),
      setting('remoteCompile', false)
    ])
    return { texBinDir, remoteHostMap, remoteCompile: remoteCompile === true }
  }

  let toolInfo: DetectedTools = await detectTools(await setting('texBinDir', ''))
  orca.log(`node ${process.version}; tools ${JSON.stringify(toolInfo.tools)}`)

  // One-time upgrade cleanup for removed v0.2.0 Overleaf cookie secret
  try {
    const migrated = await orca.storage.get('lumen:migrated:drop_ol_cookie_v1').catch(() => false)
    if (!migrated) {
      await orca.secrets.delete('overleaf_session2')
      await orca.storage.set('lumen:migrated:drop_ol_cookie_v1', true).catch(() => {})
    }
  } catch {
    // Ignore if secrets/storage unavailable; retry on next activation
  }

  const builds = new Map<string, BuildRecord>()
  const sessions = new Map<string, SessionRecord>()
  const opening = new Map<string, Promise<BuildRecord>>()
  const uploads = new Map<string, { parts: Array<string | undefined>; received: number; at: number }>()
  const pendingJumps = new Map<string, { line: number; at: number }>()
  let chat: ReturnType<typeof registerChatHandlers> | null = null
  const uploadRecords = new Map<string, { inputs: string; size: number; at: number }>()
  const agentRequestMeta = new Map<string, { kind: string; label: string; projectDir?: string | null }>()
  let disposed = false

  let pdfRev = 0
  const preambleCache = createPreambleCache()
  const roots = new RootFinder()
  const toolchains = new ToolchainCache()
  const diffJobs = new DiffJobManager()

  // Hide status bar item when no active sessions are running
  void syncStatusBar(orca, { visible: false })

  const transportFor = (workspace: WorkspaceEntry | null, transportSettings: Record<string, unknown>) =>
    createTransport(workspace, transportSettings, { preambleCache, toolInfo })

  // ------------------------------------------------------------------ workspaces & locating

  async function workspaces(): Promise<{
    focused: WorkspaceEntry | null
    all: WorkspaceEntry[]
    settings: { texBinDir: string; remoteHostMap: string; remoteCompile: boolean }
    remoteWorkspacesSkipped: boolean
  }> {
    const transportSettings = await readTransportSettings()
    if (!orca.host.has('workspace.list')) {
      return { focused: null, all: [], settings: transportSettings, remoteWorkspacesSkipped: false }
    }
    const useRemoteCompile = transportSettings.remoteCompile === true
    const [context, rawHostRes, discovered] = await Promise.all([
      orca.host.has('workspace.readContext')
        ? orca.host.call('workspace.readContext', {}).catch((err) => {
            orca.log(`workspace.readContext failed: ${err instanceof Error ? err.message : String(err)}`)
            return null
          })
        : Promise.resolve(null),
      useRemoteCompile
        ? Promise.resolve(null)
        : orca.host.call('workspace.list', {}).catch(() => ({ workspaces: [] as WorkspaceEntry[] })),
      useRemoteCompile
        ? listAllRemoteWorkspaces(orca.host as Parameters<typeof listAllRemoteWorkspaces>[0], {
            log: (msg) => orca.log(msg)
          })
        : Promise.resolve(null)
    ])

    const usable: WorkspaceEntry[] = []
    let remoteWorkspacesSkipped = false

    if (useRemoteCompile && discovered) {
      for (const ws of discovered.local ?? []) {
        usable.push(ws as WorkspaceEntry)
      }
      for (const ws of discovered.remote ?? []) {
        const remotePath = path.posix.normalize(String(ws.path).replace(/\\/g, '/'))
        usable.push({
          ...(ws as WorkspaceEntry),
          path: remotePath,
          remote: {
            hostId: ws.hostId ?? '',
            path: remotePath,
            environmentId: ws.environmentId,
            environmentName: ws.environmentName,
            endpoints: ws.endpoints
          }
        })
      }
    } else {
      const hostRows = ((rawHostRes as { workspaces?: WorkspaceEntry[] } | null)?.workspaces ?? []) as WorkspaceEntry[]
      for (const ws of hostRows) {
        if (!ws) continue
        if (!ws.hostId || ws.hostId === 'local') {
          if (isWslUncPath(ws.path)) continue
          usable.push(ws)
        } else {
          remoteWorkspacesSkipped = true
        }
      }
    }

    const focused = matchFocusedWorkspace(
      usable,
      context as { workspaceId?: string; displayName?: string; branch?: string; path?: string } | null
    )

    const rank = (ws: WorkspaceEntry) => (ws === focused ? 0 : isRemoteWorkspace(ws) ? 2 : 1)
    usable.sort((a, b) => rank(a) - rank(b))
    return { focused, all: usable, settings: transportSettings, remoteWorkspacesSkipped }
  }

  async function locate(text: string): Promise<{
    match: { file: string; workspace: WorkspaceEntry; transport: CompileTransport; score?: number } | null
    candidates: LocateCandidate[]
    problems: string[]
  }> {
    const { focused, all, settings: transportSettings, remoteWorkspacesSkipped } = await workspaces()
    const bytes = Buffer.byteLength(text, 'utf8')
    const sha256 = sha256Hex(text)
    const exact: Array<{ file: string; workspace: WorkspaceEntry; transport: CompileTransport }> = []
    const scored: Array<{ file: string; workspace: WorkspaceEntry; transport: CompileTransport; score: number }> = []
    const problems: string[] = []

    const jobs = new Map<
      WorkspaceEntry,
      Promise<{
        exact: Array<{ file: string }>
        scored: Array<{ file: string; score: number }>
        transport: CompileTransport
      }>
    >()

    const locateInWorkspace = (workspace: WorkspaceEntry) => {
      if (!jobs.has(workspace)) {
        const transport = transportFor(workspace, transportSettings)
        const job = transport
          .locateTex(workspace, { sha256, bytes, text })
          .then((res) => ({ ...res, transport }))
          .catch((error: Error) => {
            problems.push(`${workspace.name}: ${error.message}`)
            orca.log(`cannot read ${workspace.name} (${workspace.remote?.path ?? workspace.path}): ${error.message}`)
            return { exact: [], scored: [], transport }
          })
        jobs.set(workspace, job)
      }
      return jobs.get(workspace)!
    }

    for (const workspace of all) {
      // Never fan out SSH connections across unrelated remote workspaces during file lookup:
      // only probe remote workspaces when remoteCompile is explicitly enabled AND the workspace
      // is either currently focused or explicitly mapped in remoteHostMap.
      if (isRemoteWorkspace(workspace)) {
        if (transportSettings.remoteCompile !== true) continue
        if (workspace !== focused && !isWorkspaceInHostMap(workspace, transportSettings.remoteHostMap)) {
          continue
        }
      }
      const res = await locateInWorkspace(workspace)
      for (const item of res.exact ?? []) exact.push({ file: item.file, workspace, transport: res.transport })
      if (exact.length === 0) {
        for (const item of res.scored ?? []) {
          scored.push({ file: item.file, workspace, transport: res.transport, score: item.score })
        }
      }
      if (exact.length > 0 && (workspace === focused || isRemoteWorkspace(workspace))) break
    }
    if (remoteWorkspacesSkipped && exact.length === 0 && scored.length === 0) {
      problems.push(
        'Remote SSH compilation is disabled by default. Enable "Remote · Compile on remote SSH host" (remoteCompile) in Lumen TeX settings to connect to remote SSH workspaces.'
      )
    }

    const describe = ({ file, workspace }: { file: string; workspace: WorkspaceEntry }): LocateCandidate => {
      const ssh = isRemoteWorkspace(workspace)
      const base = ssh ? path.posix.basename(workspace.path) : path.basename(workspace.path)
      const rel = ssh
        ? path.posix.relative(workspace.path, file)
        : path.relative(workspace.path, file).split(path.sep).join('/')
      return {
        path: file,
        label: `${base}/${rel}`,
        workspaceId: workspace.id,
        hostId: workspace.hostId
      }
    }

    if (exact.length === 1) return { match: exact[0], candidates: [], problems }
    if (exact.length > 1) {
      const inFocus = exact.filter((entry) => entry.workspace === focused)
      if (inFocus.length === 1) return { match: inFocus[0], candidates: [], problems }
      return { match: null, candidates: exact.map(describe), problems }
    }
    scored.sort((a, b) => b.score - a.score)
    const best = scored[0]
    if (best && best.score >= 0.6 && (!scored[1] || best.score - scored[1].score >= 0.15)) {
      return { match: best, candidates: [], problems }
    }
    return {
      match: null,
      candidates: scored.filter((entry) => entry.score > 0.05).slice(0, 12).map(describe),
      problems
    }
  }

  async function workspaceFor(
    file: string,
    workspaceId?: string
  ): Promise<{ workspace: WorkspaceEntry | null; settings: Record<string, unknown> }> {
    const { all, settings: transportSettings } = await workspaces()
    const cleanPosix = path.posix.normalize(String(file).replace(/\\/g, '/'))
    const workspace =
      (workspaceId ? all.find((entry) => workspaceIdMatches(entry.id, workspaceId)) : undefined) ??
      all.find((entry) => {
        if (isRemoteWorkspace(entry)) {
          const wsRoot = path.posix.normalize(entry.path).replace(/\/+$/, '') || '/'
          return cleanPosix === wsRoot || cleanPosix.startsWith(wsRoot + '/')
        }
        const resolved = path.resolve(file)
        const wsPath = path.resolve(entry.path)
        return resolved === wsPath || resolved.startsWith(wsPath + path.sep)
      }) ??
      null
    return { workspace, settings: transportSettings }
  }

  async function resolveTarget(input: {
    sessionId?: string
    workspaceId?: string
    projectDir?: string
    hostId?: string | null
    hostKey?: string
    location?: TexLocation | null
  }): Promise<ResolvedTarget | null> {
    if (input.sessionId) {
      const sess = sessions.get(input.sessionId)
      if (!sess) fail('invalid_params', 'session_lost: the worker restarted.')
      return {
        projectDir: sess.build.projectDir,
        rootDir: sess.build.rootDir,
        workspace: sess.build.workspace,
        transport: sess.build.transport,
        hostKey: sess.build.hostKey,
        workspaceId: sess.build.workspaceId
      }
    }
    const { focused, all, settings: transportSettings } = await workspaces()
    const requestedHostKey = input.hostKey ?? input.hostId ?? input.location?.hostId ?? undefined
    const hasExplicitHost = requestedHostKey !== undefined && requestedHostKey !== null && requestedHostKey !== ''
    const normReqHost = hasExplicitHost ? normalizeHostKey(requestedHostKey) : null
    if (input.workspaceId) {
      const ws = all.find((entry) => workspaceIdMatches(entry.id, input.workspaceId))
      if (!ws) throw coded('invalid_params', `workspace not found: ${input.workspaceId}`)
      const transport = transportFor(ws, transportSettings)
      const wsHostKey = hostKeyOf(ws, transport)
      if (normReqHost !== null && normalizeHostKey(ws.hostId) !== normReqHost && wsHostKey !== normReqHost) {
        throw coded('invalid_params', `workspace ${input.workspaceId} does not match host ${requestedHostKey}`)
      }
      if (input.projectDir) {
        const wsMatchesPath = isRemoteWorkspace(ws)
          ? path.posix.normalize(ws.path) === path.posix.normalize(input.projectDir)
          : samePath(ws.path, input.projectDir)
        if (!wsMatchesPath) {
          throw coded('invalid_params', `projectDir does not match workspace ${input.workspaceId}`)
        }
      }
      return {
        projectDir: ws.path,
        rootDir: ws.path,
        workspace: ws,
        transport,
        hostKey: wsHostKey,
        workspaceId: ws.id
      }
    }
    if (input.projectDir) {
      const ws = all.find((entry) => {
        const pathMatches = isRemoteWorkspace(entry)
          ? path.posix.normalize(entry.path) === path.posix.normalize(input.projectDir!)
          : samePath(entry.path, input.projectDir!)
        if (!pathMatches) return false
        if (normReqHost !== null) {
          return normalizeHostKey(entry.hostId) === normReqHost
        }
        return true
      })
      if (ws) {
        const transport = transportFor(ws, transportSettings)
        return {
          projectDir: ws.path,
          rootDir: ws.path,
          workspace: ws,
          transport,
          hostKey: hostKeyOf(ws, transport),
          workspaceId: ws.id
        }
      }
      if (!input.location?.isRemote && !hasExplicitHost) {
        const transport = transportFor(null, transportSettings)
        return {
          projectDir: input.projectDir,
          rootDir: input.projectDir,
          workspace: null,
          transport,
          hostKey: 'local',
          workspaceId: null
        }
      }
      if (!input.location?.isRemote && normReqHost === 'local' && (!focused || samePath(focused.path, input.projectDir))) {
        const transport = transportFor(null, transportSettings)
        return {
          projectDir: input.projectDir,
          rootDir: input.projectDir,
          workspace: null,
          transport,
          hostKey: 'local',
          workspaceId: null
        }
      }
      throw coded('invalid_params', `projectDir could not be resolved: ${input.projectDir}`)
    }
    if (hasExplicitHost) {
      const hostWs =
        focused && normalizeHostKey(focused.hostId) === normReqHost
          ? focused
          : all.find((entry) => normalizeHostKey(entry.hostId) === normReqHost)
      if (hostWs) {
        const transport = transportFor(hostWs, transportSettings)
        return {
          projectDir: hostWs.path,
          rootDir: hostWs.path,
          workspace: hostWs,
          transport,
          hostKey: hostKeyOf(hostWs, transport),
          workspaceId: hostWs.id
        }
      }
      throw coded('invalid_params', `host could not be resolved: ${requestedHostKey}`)
    }
    if (input.location) {
      const ws =
        (input.location.workspaceId ? all.find((w) => w.id === input.location!.workspaceId) : undefined) ??
        all.find((w) => {
          const pathMatches = isRemoteWorkspace(w)
            ? path.posix.normalize(w.path) === path.posix.normalize(input.location!.root)
            : samePath(w.path, input.location!.root)
          if (!pathMatches) return false
          if (input.location!.hostId) {
            return normalizeHostKey(w.hostId) === normalizeHostKey(input.location!.hostId)
          }
          return true
        }) ??
        null
      if (ws) {
        const transport = transportFor(ws, transportSettings)
        return {
          projectDir: ws.path,
          rootDir: ws.path,
          workspace: ws,
          transport,
          hostKey: hostKeyOf(ws, transport),
          workspaceId: ws.id
        }
      }
      if (!input.location.isRemote && input.location.root && (!input.location.hostId || normalizeHostKey(input.location.hostId) === 'local')) {
        const transport = transportFor(null, transportSettings)
        return {
          projectDir: input.location.root,
          rootDir: path.join(input.location.root, input.location.dir || ''),
          workspace: null,
          transport,
          hostKey: 'local',
          workspaceId: null
        }
      }
      throw coded('invalid_params', 'location could not be resolved to an active workspace')
    }
    if (focused) {
      const transport = transportFor(focused, transportSettings)
      return {
        projectDir: focused.path,
        rootDir: focused.path,
        workspace: focused,
        transport,
        hostKey: hostKeyOf(focused, transport),
        workspaceId: focused.id
      }
    }
    return null
  }

  // ------------------------------------------------------------------ text chunking

  function takeText(input: { text?: string; textId?: string }): string | undefined {
    if (input.textId === undefined) return input.text
    const upload = uploads.get(input.textId)
    uploads.delete(input.textId)
    if (!upload || upload.received !== upload.parts.length) {
      throw coded('invalid_params', 'The document text did not arrive in full; try again.')
    }
    return upload.parts.join('')
  }

  // ------------------------------------------------------------------ build lifecycle

  function hostLabelFor(build: BuildRecord): string | null {
    if (build.transport.kind !== 'ssh' && !build.workspace?.remote) return null
    const ws = build.workspace
    return ws?.environmentName ?? ws?.environment ?? ws?.hostId ?? 'SSH host'
  }

  function snapshot(build: BuildRecord | null | undefined): BuildSnapshot | null {
    if (!build) return null
    const r = build.result
    const isRemote = build.transport.kind === 'ssh' || isRemoteWorkspace(build.workspace)
    return {
      version: build.version,
      root: build.root,
      rootDir: build.rootDir,
      projectDir: build.projectDir,
      hostKey: build.hostKey,
      workspaceId: build.workspaceId,
      name: isRemote ? path.posix.basename(build.root) : path.basename(build.root),
      engine: build.engine,
      status: build.status,
      rev: build.pdf ? build.pdf.rev : 0,
      pdfSize: build.pdf ? build.pdf.bytes.length : 0,
      chunks: build.pdf ? Math.ceil(build.pdf.bytes.length / PDF_CHUNK_BYTES) : 0,
      outDir: build.outDir,
      isRemote,
      hostLabel: hostLabelFor(build),
      upload: build.upload ?? null,
      ...(build.draftMode ? { draftMode: true } : {}),
      ...(r?.preservedPdf ? { preservedPdf: true } : {}),
      result: r
        ? {
            ok: r.ok,
            produced: r.produced,
            ...(r.preservedPdf ? { preservedPdf: true } : {}),
            ...(r.pdfUnchanged ? { pdfUnchanged: true } : {}),
            ...(r.buildHash ? { buildHash: r.buildHash } : {}),
            durationMs: r.durationMs,
            usedLatexmk: r.usedLatexmk,
            usedPreamble: r.usedPreamble ?? false,
            issues: r.issues,
            requirements: r.requirements ?? [],
            logTail: (r.logTail ?? '').slice(-8000)
          }
        : null
    } as BuildSnapshot
  }

  function changed(build: BuildRecord): void {
    build.version += 1
    const waiters = build.waiters.splice(0)
    for (const resolve of waiters) resolve()
    const snap = snapshot(build)
    if (snap) {
      try {
        orca.panels.post('build.changed', snap)
      } catch {
        // Ignore if no panel is open
      }
    }
  }

  function isOnScreen(build: BuildRecord): boolean {
    return [...build.sessions].some((id) => sessions.get(id)?.visible !== false)
  }

  function pdfRel(build: BuildRecord): string {
    if (build.transport.kind === 'ssh') {
      const wsPath = path.posix.normalize(build.projectDir).replace(/\/+$/, '') || '/'
      return path.posix.relative(wsPath, build.root.replace(/\.[^./]+$/, '.pdf'))
    }
    return path.relative(build.projectDir, build.root.replace(/\.[^.\\/]+$/, '.pdf')).split(path.sep).join('/')
  }

  function isIgnoredRemoteRel(build: BuildRecord, rel: string): boolean {
    if (!rel || typeof rel !== 'string') return true
    const clean = path.posix.normalize(rel.replace(/\\/g, '/'))
    if (clean.startsWith('..') || path.posix.isAbsolute(clean)) return true
    if (isReviewSidecarName(clean)) return true
    const parts = clean.split('/')
    if (parts.some((part) => !part || part.startsWith('.') || part === 'node_modules' || part.startsWith('_minted') || part === 'svg-inkscape')) {
      return true
    }
    const name = path.posix.basename(clean).toLowerCase()
    if (name.includes('(busy)') || name.endsWith('~') || name.startsWith('.#') || name.startsWith('.~')) return true
    if (name.endsWith('.synctex.gz') || name.endsWith('.run.xml')) return true
    const ext = path.posix.extname(name)
    if (GENERATED.has(ext)) return true
    if (build.outSetting) {
      const wsPath = path.posix.normalize(build.projectDir).replace(/\/+$/, '') || '/'
      const outAbs = path.posix.resolve(build.rootDir, build.outSetting)
      const outRel = path.posix.relative(wsPath, outAbs)
      if (outRel && !outRel.startsWith('..') && (clean === outRel || clean.startsWith(outRel + '/'))) return true
    }
    if (clean.toLowerCase() === pdfRel(build).toLowerCase()) return true
    return false
  }

  function collectRemoteTrackedRelPaths(build: BuildRecord): string[] {
    if (!build.workspace) return []
    const wsPath = path.posix.normalize(build.projectDir).replace(/\/+$/, '') || '/'
    const rels = new Set<string>()
    const addAbs = (abs: string | undefined | null) => {
      if (!abs) return
      const rel = path.posix.relative(wsPath, path.posix.normalize(String(abs).replace(/\\/g, '/')))
      if (rel && !rel.startsWith('..') && !path.posix.isAbsolute(rel) && !isIgnoredRemoteRel(build, rel)) {
        rels.add(rel)
      }
    }
    addAbs(build.root)
    for (const id of build.sessions) addAbs(sessions.get(id)?.file)
    for (const file of build.overlays.keys()) addAbs(file)
    const project = build.project?.data
    if (project) {
      for (const src of project.sources ?? []) addAbs(src)
      for (const tex of project.files?.tex ?? []) addAbs(path.posix.join(build.rootDir, tex.endsWith('.tex') ? tex : `${tex}.tex`))
      for (const bib of project.files?.bib ?? []) addAbs(path.posix.join(build.rootDir, bib))
      for (const img of project.files?.images ?? []) addAbs(path.posix.join(build.rootDir, img))
    }
    return [...rels].slice(0, 500)
  }

  const isBuildAlive = (build: BuildRecord): boolean => builds.get(build.key) === build

  async function seedRemoteStats(build: BuildRecord): Promise<void> {
    if (!build.workspace || build.transport.kind !== 'ssh') return
    const rels = collectRemoteTrackedRelPaths(build)
    if (build.resultsSourceRel && !rels.includes(build.resultsSourceRel)) rels.push(build.resultsSourceRel)
    const statsRes = build.transport.statInputsWithReview
      ? await build.transport.statInputsWithReview(build.workspace, rels, { reviewDigest: true, agentSuggestions: true }).catch(() => null)
      : rels.length > 0
        ? { stats: await build.transport.statInputs(build.workspace, rels).catch(() => ({} as Record<string, { size: number; mtimeMs: number } | null>)) }
        : null
    if (!statsRes || !isBuildAlive(build)) return
    for (const rel of rels) {
      if (!build.remoteStats.has(rel)) build.remoteStats.set(rel, statsRes.stats[rel] ?? null)
    }
    if (statsRes.reviewDigest !== undefined) build.lastReviewDigest = statsRes.reviewDigest ?? null
    if (statsRes.agentSuggestions && statsRes.agentSuggestions.length > 0) {
      void processAgentSuggestions(build)
    }
  }

  async function pollRemoteInputs(build: BuildRecord): Promise<void> {
    if (build.pollingPromise) return build.pollingPromise
    if (!isBuildAlive(build) || build.compiling || !build.workspace || build.transport.kind !== 'ssh') return
    const gen = build.pollGen ?? 0
    const run = (async () => {
      const rels = collectRemoteTrackedRelPaths(build)
      if (build.resultsSourceRel && !rels.includes(build.resultsSourceRel)) rels.push(build.resultsSourceRel)
      const statsRes = build.transport.statInputsWithReview
        ? await build.transport.statInputsWithReview(build.workspace!, rels, { reviewDigest: true, agentSuggestions: true })
        : rels.length > 0
          ? { stats: await build.transport.statInputs(build.workspace!, rels) }
          : { stats: {} as Record<string, { size: number; mtimeMs: number } | null> }
      if (!isBuildAlive(build) || (build.pollGen ?? 0) !== gen) return

      if (statsRes.reviewDigest !== undefined) {
        const nextDigest = statsRes.reviewDigest ?? null
        if (build.lastReviewDigest !== undefined && build.lastReviewDigest !== null && nextDigest !== build.lastReviewDigest) {
          try {
            orca.panels.post('review.changed', {
              hostKey: build.hostKey,
              workspaceId: build.workspaceId,
              projectDir: build.projectDir,
              reason: 'disk'
            })
          } catch {
            // Ignore
          }
        }
        build.lastReviewDigest = nextDigest
      }
      if (statsRes.agentSuggestions && statsRes.agentSuggestions.length > 0) {
        void processAgentSuggestions(build)
      }

      const stats = statsRes.stats
      const changedRels: string[] = []
      const pendingStats: Array<[string, { size: number; mtimeMs: number } | null]> = []
      for (const rel of rels) {
        const cur = stats[rel] ?? null
        if (!build.remoteStats.has(rel)) {
          pendingStats.push([rel, cur])
          continue
        }
        const prev = build.remoteStats.get(rel)
        if ((prev?.size ?? null) !== (cur?.size ?? null) || (prev?.mtimeMs ?? null) !== (cur?.mtimeMs ?? null)) {
          pendingStats.push([rel, cur])
          changedRels.push(rel)
        }
      }
      if (changedRels.length === 0) {
        if (!isBuildAlive(build) || (build.pollGen ?? 0) !== gen) return
        for (const [rel, cur] of pendingStats) build.remoteStats.set(rel, cur)
        return
      }

      const wsPath = path.posix.normalize(build.projectDir).replace(/\/+$/, '') || '/'
      const needRebuildRels: string[] = []
      const pendingDiskTexts: Array<[string, string | null]> = []
      const pendingOverlayClears: string[] = []
      const pendingSavedUpdates: Array<[string, string]> = []
      const pendingSavedDeletes: string[] = []
      let savedOverlayMatched = false
      const toRead: Array<{ rel: string; full: string }> = []
      for (const rel of changedRels) {
        if (!isBuildAlive(build) || (build.pollGen ?? 0) !== gen) return
        if (build.resultsSourceRel && rel === build.resultsSourceRel) {
          const updated = await syncResultsBridge(build, { emitOnUpdate: true })
          if (!isBuildAlive(build) || (build.pollGen ?? 0) !== gen) return
          if (updated) needRebuildRels.push(rel)
          continue
        }
        const full = path.posix.join(wsPath, rel)
        if (build.overlays.has(full) || build.saved.has(full)) {
          toRead.push({ rel, full })
        } else {
          needRebuildRels.push(rel)
        }
      }

      let batchedTexts: Record<string, string | null> | null = null
      if (toRead.length >= 2 && build.transport.readFiles) {
        batchedTexts = await build.transport
          .readFiles(
            build.workspace!,
            toRead.map((item) => item.rel),
            4 * 1024 * 1024
          )
          .catch(() => null)
        if (!isBuildAlive(build) || (build.pollGen ?? 0) !== gen) return
      }

      for (const { rel, full } of toRead) {
        if (!isBuildAlive(build) || (build.pollGen ?? 0) !== gen) return
        let disk: string | null
        if (batchedTexts !== null) {
          disk = batchedTexts[rel] ?? null
        } else {
          const info = await build.transport.statAndReadTex(build.workspace!, full, 4 * 1024 * 1024).catch(() => null)
          if (!isBuildAlive(build) || (build.pollGen ?? 0) !== gen) return
          disk = info?.text ?? null
        }
        pendingDiskTexts.push([full, disk])
        if (build.overlays.has(full) && disk === build.overlays.get(full)) {
          pendingOverlayClears.push(full)
          pendingSavedUpdates.push([full, disk])
          savedOverlayMatched = true
          continue
        }
        if (!build.overlays.has(full) && disk !== null && disk === build.saved.get(full)) continue
        pendingSavedDeletes.push(full)
        needRebuildRels.push(rel)
      }
      if (!isBuildAlive(build) || (build.pollGen ?? 0) !== gen) return
      for (const [rel, cur] of pendingStats) build.remoteStats.set(rel, cur)
      for (const [full, disk] of pendingDiskTexts) {
        if (disk !== null) build.remoteDiskTexts.set(full, disk)
        else build.remoteDiskTexts.delete(full)
      }
      for (const full of pendingOverlayClears) build.overlays.delete(full)
      for (const [full, disk] of pendingSavedUpdates) build.saved.set(full, disk)
      for (const full of pendingSavedDeletes) build.saved.delete(full)
      if (savedOverlayMatched && needRebuildRels.length === 0) {
        void uploadPdf(build)
        return
      }
      if (needRebuildRels.length === 0 || !(await setting('autoCompile', true))) return
      if (!isBuildAlive(build) || (build.pollGen ?? 0) !== gen) return
      if (build.compiling) {
        build.queued = true
        return
      }
      build.trigger = `changed on host: ${needRebuildRels[0]}`
      scheduleBuild(build, Number(await setting('debounceMs', 500)))
    })().finally(() => {
      if (build.pollingPromise === run) {
        build.pollingPromise = null
      }
    })
    build.pollingPromise = run
    return run
  }

  function startRemotePolling(build: BuildRecord): void {
    build.remoteTimer = setInterval(() => {
      if (!isBuildAlive(build) || build.compiling || build.pollingPromise || !isOnScreen(build)) return
      if (build.nextPollAt && Date.now() < build.nextPollAt) return
      pollRemoteInputs(build).then(
        () => {
          build.remoteError = null
          build.pollFailures = 0
          build.nextPollAt = 0
        },
        (error: Error) => {
          const safeMsg = redact(error.message)
          if (build.remoteError !== safeMsg) {
            orca.log(`statInputs of ${build.workspace?.name ?? 'remote'} failed: ${safeMsg}`)
          }
          build.remoteError = safeMsg
          const failures = (build.pollFailures ?? 0) + 1
          build.pollFailures = failures
          const backoffMs = Math.min(60_000, REMOTE_SYNC_MS * 2 ** Math.min(4, failures))
          build.nextPollAt = Date.now() + backoffMs
        }
      )
    }, REMOTE_SYNC_MS)
    build.remoteTimer.unref?.()
  }

  async function builtFromSaved(build: BuildRecord): Promise<boolean> {
    if (!build.pdf) return false
    for (const [file, text] of build.pdf.sources) {
      if (build.transport.kind === 'ssh' && build.workspace) {
        let disk = build.remoteDiskTexts.get(file)
        if (disk === undefined) {
          const info = await build.transport.statAndReadTex(build.workspace, file, 4 * 1024 * 1024).catch(() => null)
          disk = info?.text ?? null
          build.remoteDiskTexts.set(file, disk)
        }
        if (disk !== text) return false
      } else {
        if ((await readFile(file, 'utf8').catch(() => null)) !== text) return false
      }
    }
    return true
  }

  async function uploadPdf(build: BuildRecord): Promise<void> {
    if (!build.workspace || build.transport.kind !== 'ssh' || !build.transport.uploadPdf || build.compiling) return
    if (!(await setting('uploadPdf', true))) {
      if (build.upload) {
        build.upload = null
        changed(build)
      }
      return
    }
    const workspace = build.workspace
    const target = await (build.transport as SshTransport).resolveTarget(workspace).catch(() => null)
    const host = workspace.environmentName ?? workspace.environment ?? target?.label ?? target?.configHost ?? target?.host ?? 'remote host'
    const rel = pdfRel(build)

    // Strict gating: never upload Draft placeholder PDFs, and only upload when status === 'ok' (0 errors) AND 0 overlays.
    if (build.status !== 'ok' || !build.pdf || build.draftMode) {
      if (build.upload?.state !== 'held') {
        build.upload = { state: 'held', host, file: rel }
        changed(build)
      }
      return
    }
    if (build.overlays.size > 0 || !(await builtFromSaved(build))) {
      if (!isBuildAlive(build)) return
      if (build.upload?.state !== 'unsaved') {
        build.upload = { state: 'unsaved', host, file: rel }
        changed(build)
      }
      return
    }
    if (!isBuildAlive(build)) return
    if (build.upload?.rev === build.pdf.rev && build.upload.state === 'synced') return
    if (build.uploading) {
      build.uploadAgain = true
      return
    }

    const pdf = build.pdf
    build.uploading = true
    build.upload = { state: 'syncing', host, file: rel, rev: pdf.rev }
    changed(build)
    try {
      const remoteFile = path.posix.join(build.projectDir, rel)
      const recordKey = projectIdentityKey(build.hostKey, build.workspaceId, remoteFile)
      const last = pdf.inputs ? uploadRecords.get(recordKey) ?? null : null
      const stats = last?.inputs === pdf.inputs ? await build.transport.statInputs(workspace, [rel]).catch(() => null) : null
      if (!isBuildAlive(build)) return
      const currentRemoteSize = stats?.[rel]?.size ?? null
      if (last && last.inputs === pdf.inputs && currentRemoteSize === last.size) {
        build.upload = { state: 'synced', host, file: rel, rev: pdf.rev, at: last.at, unchanged: true }
      } else {
        await build.transport.uploadPdf(workspace, rel, pdf.bytes, build.abort.signal)
        if (!isBuildAlive(build)) return
        const at = Date.now()
        if (pdf.inputs) {
          uploadRecords.delete(recordKey)
          uploadRecords.set(recordKey, { inputs: pdf.inputs, size: pdf.bytes.length, at })
          if (uploadRecords.size > 128) uploadRecords.delete(uploadRecords.keys().next().value as string)
        }
        build.upload = { state: 'synced', host, file: rel, rev: pdf.rev, at }
        orca.log(`uploaded ${rel} to ${host}`)
      }
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : String(error)
      build.upload = {
        state: 'failed',
        host,
        file: rel,
        rev: pdf.rev,
        message: redact(rawMsg)
      }
      orca.log(`upload of ${rel} to ${host} failed: ${build.upload.message}`)
    } finally {
      build.uploading = false
    }
    if (!isBuildAlive(build)) return
    changed(build)
    if (build.uploadAgain) {
      build.uploadAgain = false
      void uploadPdf(build)
    }
  }

  function dropBuild(build: BuildRecord): void {
    clearTimeout(build.debounce)
    clearTimeout(build.linger)
    clearTimeout(build.reviewChangeTimer)
    clearInterval(build.remoteTimer)
    build.abort.abort()
    try {
      build.watcher?.close()
    } catch {
      // Ignore
    }
    for (const extra of build.extraWatchers ?? []) {
      try {
        extra.close()
      } catch {
        // Ignore
      }
    }
    build.extraWatchers = []
    build.transport.dispose?.()
    changed(build)
    if (builds.get(build.key) === build) {
      builds.delete(build.key)
    }
  }

  function scheduleBuild(build: BuildRecord, delay: number): void {
    clearTimeout(build.debounce)
    build.debounce = setTimeout(() => void runBuild(build), Math.max(0, delay))
    build.debounce.unref?.()
  }

  async function readProjectTextWithStat(
    build: BuildRecord,
    rel: string
  ): Promise<{ text: string; mtimeMs: number } | null> {
    const cleanRel = String(rel).replace(/\\/g, '/')
    const full = resolveProjectSourcePath(build, cleanRel)
    if (!full) return null
    if (build.overlays.has(full)) {
      return { text: build.overlays.get(full)!, mtimeMs: Date.now() }
    }
    if (build.transport.kind === 'ssh' && build.workspace) {
      if (build.transport.execHelper) {
        const res = await build.transport
          .execHelper<{ ok?: boolean; text?: string; mtimeMs?: number }>(
            'read_file',
            { workspaceRoot: build.projectDir, rel: cleanRel, maxBytes: 2 * 1024 * 1024 },
            { workspace: build.workspace }
          )
          .catch(() => null)
        if (res?.ok && typeof res.text === 'string') {
          return { text: res.text, mtimeMs: Number(res.mtimeMs ?? Date.now()) }
        }
      }
      const texInfo = await build.transport.statAndReadTex(build.workspace, full, 2 * 1024 * 1024).catch(() => null)
      return texInfo ? { text: texInfo.text, mtimeMs: Date.now() } : null
    }
    try {
      const [st, text] = await Promise.all([stat(full), readFile(full, 'utf8')])
      return { text, mtimeMs: st.mtimeMs }
    } catch {
      return null
    }
  }

  async function syncResultsBridge(
    build: BuildRecord,
    opts: { emitOnUpdate?: boolean } = {}
  ): Promise<boolean> {
    const rootRel =
      build.transport.kind === 'ssh'
        ? path.posix.relative(build.projectDir, build.root)
        : path.relative(build.projectDir, build.root).split(path.sep).join('/')
    const mainInfo = await readProjectTextWithStat(build, rootRel)
    if (!mainInfo?.text) {
      build.virtualOverlays.delete(
        build.transport.kind === 'ssh'
          ? path.posix.join(build.rootDir, VIRTUAL_RESULTS_FILENAME)
          : path.join(build.rootDir, VIRTUAL_RESULTS_FILENAME)
      )
      build.resultsSourceRel = null
      build.lastResultsBridge = null
      return false
    }
    const bridge = await buildResultsBridge({
      mainTexText: mainInfo.text,
      readFileWithStat: (rel) => readProjectTextWithStat(build, rel),
      lastCompiledAt: build.lastCompiledAt ?? 0
    })
    const virtualPath =
      build.transport.kind === 'ssh'
        ? path.posix.join(build.rootDir, VIRTUAL_RESULTS_FILENAME)
        : path.join(build.rootDir, VIRTUAL_RESULTS_FILENAME)
    if (!bridge) {
      const had = build.virtualOverlays.delete(virtualPath)
      build.resultsSourceRel = null
      build.lastResultsBridge = null
      return had
    }
    const prevUpdatedAt = build.lastResultsUpdatedAt ?? 0
    const prevTex = build.virtualOverlays.get(virtualPath)
    build.resultsSourceRel = bridge.data.sourceFile.replace(/\\/g, '/')
    build.lastResultsBridge = bridge.data
    build.virtualOverlays.set(virtualPath, bridge.virtualTex)
    const changedData = prevTex !== bridge.virtualTex || bridge.data.updatedAt !== prevUpdatedAt
    build.lastResultsUpdatedAt = bridge.data.updatedAt
    if (opts.emitOnUpdate && changedData) {
      try {
        orca.panels.post('results.changed', {
          hostKey: build.hostKey,
          workspaceId: build.workspaceId,
          projectDir: build.projectDir,
          sourceFile: bridge.data.sourceFile,
          stale: bridge.data.stale
        })
      } catch {
        // Ignore
      }
    }
    return changedData
  }

  async function processAgentSuggestions(build: BuildRecord): Promise<void> {
    if (build.processingSuggestions) return
    build.processingSuggestions = true
    try {
      const collected = await collectAgentSuggestions({
        projectDir: build.projectDir,
        transport: build.transport,
        readProjectFile: async (rel) => {
          const info = await readProjectTextWithStat(build, rel)
          return info?.text ?? null
        },
        defaultAgent: { kind: 'agent', label: 'Agent' }
      })
      if (collected.errors.length > 0 && orca.host.has('notifications.show')) {
        void orca.host
          .call('notifications.show', {
            title: 'Lumen TeX',
            body: `Skipped malformed agent suggestion file: ${collected.errors[0].file}`
          })
          .catch(() => {})
      }
      for (const fileName of collected.zeroParsedFiles) {
        agentRequestMeta.delete(fileName.replace(/\.json$/i, ''))
      }
      if (collected.suggestions.length > 0) {
        const consumedMetas = collected.consumedFiles
          .map((fileName) => {
            const requestId = fileName.replace(/\.json$/i, '')
            const meta = agentRequestMeta.get(requestId)
            if (meta) agentRequestMeta.delete(requestId)
            return meta ? { requestId, meta } : null
          })
          .filter((x): x is { requestId: string; meta: { kind: string; label: string; projectDir?: string | null } } => x !== null)

        const enrichedSuggestions =
          consumedMetas.length > 0
            ? collected.suggestions.map((s, idx) => {
                if (s.agent && !(s.agent.kind === 'agent' && s.agent.label === 'Agent')) return s
                let matched = consumedMetas.length === 1 ? consumedMetas[0] : undefined
                if (!matched) {
                  matched = consumedMetas.find(({ requestId }) => {
                    for (let i = 0; i <= idx; i += 1) {
                      const d = createHash('sha256')
                        .update(`${requestId}|${i}|${s.anchor.file}|${s.anchor.line}|${s.anchor.originalText}|${s.proposedText}`)
                        .digest('hex')
                        .slice(0, 12)
                      if (s.id === `agent_${d}`) return true
                    }
                    return false
                  })
                }
                if (!matched) return s
                return {
                  ...s,
                  author: matched.meta.label,
                  agent: { kind: matched.meta.kind, label: matched.meta.label }
                }
              })
            : collected.suggestions

        await applyReviewOps({
          projectDir: build.projectDir,
          transport: build.transport,
          workspace: build.workspace,
          ops: enrichedSuggestions.map((suggestion) => ({
            op: 'suggestion.create' as const,
            suggestion
          }))
        })
        if (!isBuildAlive(build)) return
        try {
          orca.panels.post('review.changed', {
            hostKey: build.hostKey,
            workspaceId: build.workspaceId,
            projectDir: build.projectDir,
            reason: 'agent'
          })
        } catch {
          // Ignore
        }
      }
    } catch (error) {
      orca.log(`agent suggestion ingestion failed: ${redact(error instanceof Error ? error.message : String(error))}`)
    } finally {
      build.processingSuggestions = false
    }
  }

  async function runBuild(build: BuildRecord, { chained = false }: { chained?: boolean } = {}): Promise<void> {
    if (!isBuildAlive(build)) return
    if (build.compiling) {
      build.queued = true
      return
    }
    build.compiling = true
    build.queued = false
    const run = (build.startedRuns = (build.startedRuns ?? 0) + 1)
    build.status = 'compiling'
    build.chain = chained ? build.chain + 1 : 0
    build.pollGen = (build.pollGen ?? 0) + 1
    changed(build)
    try {
      await syncResultsBridge(build).catch(() => false)
      if (!isBuildAlive(build)) return
      const sources = new Map(build.overlays)
      const compileTransport = build.transport as CompileTransport & {
        compileDocument(
          params: Parameters<CompileTransport['compileDocument']>[0] & { virtualOverlays?: Map<string, string> }
        ): ReturnType<CompileTransport['compileDocument']>
      }
      const [useLatexmk, fastLiveCompile, draftMode, shellEscape, trustProjectLatexmkrc, precompilePreamble] = await Promise.all([
        setting('useLatexmk', true),
        setting('fastLiveCompile', true),
        setting('draftMode', false),
        setting('shellEscape', false),
        setting('trustProjectLatexmkrc', false),
        setting('precompilePreamble', true)
      ])
      if (!isBuildAlive(build)) return
      const draftModeChanged = Boolean(build.draftMode) !== Boolean(draftMode)
      const trig = build.trigger ?? ''
      const isLiveEditTrigger =
        trig === 'edited' ||
        trig === 'typing' ||
        (trig.startsWith('changed on host:') && !/\.(?:bib|bst|sty|cls|latexmkrc)$/i.test(trig))
      const hasBibOrStyleOverlay = [...build.overlays.keys()].some((p) => /\.(?:bib|bst|sty|cls)$/i.test(p))
      const fastPass = Boolean(
        fastLiveCompile &&
          !trustProjectLatexmkrc &&
          !draftModeChanged &&
          build.pdf &&
          build.pdf.bytes.length > 0 &&
          isLiveEditTrigger &&
          !hasBibOrStyleOverlay
      )
      build.draftMode = Boolean(draftMode)
      const result = await compileTransport.compileDocument({
        ctx: {
          workspace: build.workspace,
          root: build.root,
          rootDir: build.rootDir,
          projectDir: build.projectDir,
          outDir: build.outDir,
          overlayDir: build.overlayDir
        },
        engine: build.engine,
        useLatexmk,
        fastPass,
        draftMode: Boolean(draftMode),
        shellEscape,
        trustProjectLatexmkrc,
        precompilePreamble,
        knownPdfSha256: build.pdf?.sha256 ?? null,
        hostKey: build.hostKey,
        overlays: build.overlays,
        virtualOverlays: build.virtualOverlays,
        outSetting: build.outSetting ?? '',
        signal: build.abort.signal
      })
      if (!isBuildAlive(build)) return
      const errorCount = (result.issues ?? []).filter((issue) => issue.severity === 'error').length
      const hasValidPdf = Boolean(build.pdf && build.pdf.bytes.length > 0)
      const failed = errorCount > 0 || !result.ok || !result.produced

      if (failed) {
        build.status = 'failed'
        build.result = {
          ...(result as NonNullable<BuildRecord['result']>),
          ok: false,
          produced: false,
          preservedPdf: hasValidPdf
        }
      } else {
        if ((result as { remotePaths?: unknown }).remotePaths) {
          const rp = (result as { remotePaths?: { outDir?: string; overlayDir?: string; rootDir?: string } }).remotePaths
          build.remotePaths = rp
          if (build.transport.kind === 'ssh' && rp?.outDir && !build.outSetting) {
            build.outDir = rp.outDir
          }
        }
        const resultBuildHash = (result as { buildHash?: string }).buildHash
        if (
          build.transport.kind === 'ssh' &&
          typeof resultBuildHash === 'string' &&
          /^[a-f0-9]{16}$/i.test(resultBuildHash) &&
          build.cacheDir &&
          !build.cacheDir.endsWith(`/${resultBuildHash}`)
        ) {
          const baseCache = build.cacheDir.replace(/\/[^/]+$/, '')
          build.cacheDir = `${baseCache}/${resultBuildHash}`
          build.overlayDir = `${build.cacheDir}/overlay`
          if (!build.outSetting) {
            build.outDir = (result as { remotePaths?: { outDir?: string } }).remotePaths?.outDir ?? `${build.cacheDir}/out`
          }
        }
        if (result.synctexGzBytes !== undefined) build.synctexGzBytes = result.synctexGzBytes
        build.result = {
          ...(result as NonNullable<BuildRecord['result']>),
          preservedPdf: false
        }

        const hasPdf = Boolean(result.pdfBytes && result.pdfBytes.length > 0)
        const existingPdfSha =
          build.pdf?.sha256 ?? (build.pdf ? createHash('sha256').update(build.pdf.bytes).digest('hex') : null)
        const verifiedUnchanged = Boolean(
          result.pdfUnchanged &&
            result.produced &&
            build.pdf &&
            existingPdfSha &&
            result.pdfSha256 &&
            result.pdfSha256 === existingPdfSha
        )
        if (verifiedUnchanged && build.pdf) {
          build.pdf.mtime = result.pdfMtime
          build.pdf.sources = sources
          if (result.inputsDigest) build.pdf.inputs = result.inputsDigest
          build.pdf.sha256 = existingPdfSha!
        } else {
          const pdfChanged =
            hasPdf &&
            (!build.pdf ||
              build.pdf.mtime !== result.pdfMtime ||
              (result.produced && Buffer.compare(build.pdf.bytes, result.pdfBytes!) !== 0))

          if (pdfChanged) {
            pdfRev += 1
            build.pdf = {
              rev: pdfRev,
              mtime: result.pdfMtime,
              bytes: result.pdfBytes!,
              sha256: result.pdfSha256 ?? createHash('sha256').update(result.pdfBytes!).digest('hex'),
              sources,
              inputs: result.inputsDigest ?? null
            }
          } else if (hasPdf && result.produced && build.pdf) {
            build.pdf.sources = sources
            if (result.inputsDigest) build.pdf.inputs = result.inputsDigest
          }
        }

        build.status = 'ok'
        build.lastCompiledAt = Date.now()
        if (build.lastResultsBridge) {
          build.lastResultsBridge = {
            ...build.lastResultsBridge,
            stale: false
          }
        }
      }
      for (const req of result.requirements ?? []) {
        orca.log(`[requirement] ${req.title}. ${req.detail}`)
      }
      const baseName = build.transport.kind === 'ssh' ? path.posix.basename(build.root) : path.basename(build.root)
      orca.log(
        `${baseName}: ${build.status} in ${result.durationMs} ms, ${result.issues.length} issues` +
          (build.trigger ? ` (${build.trigger})` : '')
      )
    } catch (error) {
      if (!isBuildAlive(build)) return
      const msg = redact(error instanceof Error ? error.message : String(error))
      const rawTail = error instanceof Error ? (error.stack ?? error.message) : String(error)
      build.status = 'failed'
      build.result = {
        ok: false,
        produced: false,
        preservedPdf: Boolean(build.pdf && build.pdf.bytes.length > 0),
        pdfBytes: null,
        pdfSize: 0,
        pdfMtime: 0,
        synctexGzBytes: null,
        inputsDigest: null,
        logText: '',
        issues: [{ severity: 'error', file: null, line: null, message: `Build crashed: ${msg}` }],
        requirements: [],
        steps: [],
        engine: build.engine,
        usedLatexmk: false,
        usedPreamble: false,
        durationMs: 0,
        logTail: redact(rawTail)
      }
    } finally {
      build.compiling = false
      build.trigger = null
      build.doneRun = run
    }
    if (!isBuildAlive(build)) return
    changed(build)
    if (!build.queued) void uploadPdf(build)
    if (build.queued) {
      // A run someone asked for by number still has to happen, however long the chain is.
      if (rebuildAgain(build.chain, MAX_CHAINED_REBUILDS, build.requestedRun ?? 0, run)) void runBuild(build, { chained: true })
      else {
        build.queued = false
        void uploadPdf(build)
      }
    }
  }

  const SOURCE_EXTS = new Set(['.tex', '.bib', '.sty', '.cls', '.bst', '.ltx', '.latex'])
  function isSourceChange(build: BuildRecord, filename: string): boolean {
    if (!filename) return true
    if (isReviewSidecarName(filename) || isReviewSidecarPath(filename)) return false
    const parts = filename.split(path.sep)
    if (
      parts.some(
        (part) =>
          part === '.git' ||
          part === 'node_modules' ||
          part === '.lumen' ||
          part === '.lumen-review' ||
          part.startsWith('.lumen-review.tmp-') ||
          part.startsWith('_minted') ||
          part === 'svg-inkscape'
      )
    ) {
      return false
    }
    const full = path.resolve(build.projectDir, filename)
    if (full === build.outDir || full.startsWith(build.outDir + path.sep)) return false
    const name = path.basename(filename).toLowerCase()
    if (name.includes('(busy)') || name.endsWith('~') || name.startsWith('.#') || name.startsWith('.~')) return false
    if (name.endsWith('.synctex.gz') || name.endsWith('.run.xml')) return false
    const ext = path.extname(name)
    if (GENERATED.has(ext)) return false
    const rootBase = path.basename(build.root).replace(/\.[^.]+$/, '').toLowerCase()
    if (path.dirname(full) === build.rootDir && name.startsWith(`${rootBase}.`) && !SOURCE_EXTS.has(ext)) return false
    return true
  }

  function startWatching(build: BuildRecord): void {
    if (build.transport.kind === 'ssh') return
    void processAgentSuggestions(build)
    const onChange = async (_event: string, filename: string | Buffer | null) => {
      try {
        const name = filename ? String(filename) : ''
        if (!isBuildAlive(build)) return
        const normRel = name.split(path.sep).join('/')
        if (normRel === '.lumen' || normRel.startsWith('.lumen/')) {
          if (
            normRel.startsWith('.lumen/agent-suggestions/') &&
            normRel.endsWith('.json') &&
            !normRel.includes('/.processed/')
          ) {
            void processAgentSuggestions(build)
          }
          return
        }
        if (isReviewSidecarName(name) || isReviewSidecarPath(normRel)) {
          clearTimeout(build.reviewChangeTimer)
          build.reviewChangeTimer = setTimeout(() => {
            if (!isBuildAlive(build)) return
            try {
              orca.panels.post('review.changed', {
                hostKey: build.hostKey,
                workspaceId: build.workspaceId,
                projectDir: build.projectDir,
                reason: 'disk'
              })
            } catch {
              // Ignore
            }
          }, 120)
          build.reviewChangeTimer.unref?.()
          return
        }
        if (build.resultsSourceRel && normRel === build.resultsSourceRel) {
          const updated = await syncResultsBridge(build, { emitOnUpdate: true })
          if (!isBuildAlive(build)) return
          if (updated && (await setting('autoCompile', true))) {
            if (!isBuildAlive(build)) return
            if (build.compiling) {
              build.queued = true
            } else {
              build.trigger = `results updated: ${name}`
              scheduleBuild(build, Number(await setting('debounceMs', 500)))
            }
          }
          return
        }
        if (!isSourceChange(build, name)) return
        const full = path.resolve(build.projectDir, name)
        if (build.overlays.has(full) || build.saved.has(full)) {
          const disk = await readFile(full, 'utf8').catch(() => null)
          if (!isBuildAlive(build)) return
          if (build.overlays.has(full) && disk === build.overlays.get(full)) {
            build.overlays.delete(full)
            build.saved.set(full, disk)
            void uploadPdf(build)
            return
          }
          if (!build.overlays.has(full) && disk !== null && disk === build.saved.get(full)) return
          build.saved.delete(full)
        }
        if (!(await setting('autoCompile', true))) return
        if (!isBuildAlive(build)) return
        if (build.compiling) {
          build.queued = true
          return
        }
        build.trigger = `changed on disk: ${name}`
        scheduleBuild(build, Number(await setting('debounceMs', 500)))
      } catch (err) {
        orca.log(`watch handler error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    const attachSubdirWatchers = () => {
      const MAX_FALLBACK_DIRS = 32
      const extra: FSWatcher[] = []
      const candidates = [
        'sections',
        'chapters',
        'src',
        'tex',
        'figures',
        'images',
        '.lumen',
        '.lumen/agent-suggestions',
        '.lumen-review'
      ]
      void (async () => {
        try {
          const entries = await import('node:fs/promises').then((m) => m.readdir(build.projectDir, { withFileTypes: true })).catch(() => [])
          for (const ent of entries) {
            if (!ent.isDirectory()) continue
            if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === 'out' || ent.name === 'build') continue
            if (!candidates.includes(ent.name)) candidates.push(ent.name)
          }
        } catch {
          // Ignore
        }
        for (const relSub of candidates) {
          if (extra.length >= MAX_FALLBACK_DIRS || !isBuildAlive(build)) break
          const absSub = path.join(build.projectDir, relSub)
          try {
            const w = watch(absSub, (ev, fn) => {
              const joined = fn ? path.join(relSub, String(fn)) : relSub
              void onChange(ev, joined)
            })
            w.on('error', () => undefined)
            extra.push(w)
          } catch {
            // Subdirectory may not exist
          }
        }
        if (!isBuildAlive(build)) {
          for (const w of extra) {
            try {
              w.close()
            } catch {
              // Ignore
            }
          }
          return
        }
        build.extraWatchers = extra
      })()
    }
    try {
      build.watcher = watch(build.projectDir, { recursive: true }, onChange)
    } catch (error) {
      orca.log(`recursive watch unavailable (${(error as Error).message}); watching ${build.projectDir} and key subdirectories`)
      build.watcher = watch(build.projectDir, onChange)
      attachSubdirWatchers()
    }
    build.watcher.on('error', (error) => orca.log(`watch error: ${error.message}`))
  }

  async function buildIdentityFor(
    root: string,
    workspace: WorkspaceEntry | null,
    transport: CompileTransport
  ): Promise<{ key: string; hostKey: string; workspaceId: string | null }> {
    const hKey = hostKeyOf(workspace, transport)
    const wsId = workspace?.id ?? null
    const isSsh = transport.kind === 'ssh'
    const canonicalRoot = isSsh
      ? path.posix.normalize(String(root).replace(/\\/g, '/'))
      : await realpath(root).catch(() => path.resolve(root))
    return {
      key: projectIdentityKey(hKey, wsId, canonicalRoot),
      hostKey: hKey,
      workspaceId: wsId
    }
  }

  async function openBuild(
    root: string,
    workspace: WorkspaceEntry | null,
    transport: CompileTransport,
    identity?: { key: string; hostKey: string; workspaceId: string | null }
  ): Promise<BuildRecord> {
    const transportSettings = await readTransportSettings()
    const resolvedTransport = transport ?? transportFor(workspace, transportSettings)
    const isSsh = resolvedTransport.kind === 'ssh'
    const outSetting = String(await setting('outDir', '')).trim()
    const id = identity ?? (await buildIdentityFor(root, workspace, resolvedTransport))

    if (isSsh) {
      const rootPosix = path.posix.normalize(String(root).replace(/\\/g, '/'))
      const rootDir = path.posix.dirname(rootPosix)
      const wsPath = workspace ? path.posix.normalize(workspace.path).replace(/\/+$/, '') || '/' : null
      const projectDir = wsPath && isInsidePosix(wsPath, rootPosix) ? wsPath : rootDir
      const relFromProj = path.posix.relative(projectDir, rootPosix)
      const remoteBuildHash = sha256Hex(`${id.hostKey}\0${projectDir}/${relFromProj}`).slice(0, 16)
      const cacheDir = `~/.cache/lumen-tex/remote-builds/${remoteBuildHash}`
      const outDir = outSetting ? path.posix.resolve(rootDir, outSetting) : `${cacheDir}/out`
      const build: BuildRecord = {
        key: id.key,
        hostKey: id.hostKey,
        workspaceId: id.workspaceId,
        root: rootPosix,
        rootDir,
        projectDir,
        workspace: workspace ?? null,
        transport: resolvedTransport,
        cacheDir,
        overlayDir: `${cacheDir}/overlay`,
        outDir,
        outSetting,
        engine: await resolvedTransport.chooseEngine(rootPosix, await setting('engine', 'auto')),
        status: 'idle',
        version: 1,
        pdf: null,
        result: null,
        synctexGzBytes: null,
        remotePaths: null,
        remoteDiskTexts: new Map(),
        remoteStats: new Map(),
        compiling: false,
        queued: false,
        chain: 0,
        trigger: null,
        overlays: new Map(),
        virtualOverlays: new Map(),
        saved: new Map(),
        lastKnownTexts: new Map(),
        sessions: new Set(),
        waiters: [],
        abort: new AbortController(),
        pollGen: 0,
        lastReviewDigest: null,
        resultsSourceRel: null,
        lastResultsUpdatedAt: 0,
        lastResultsBridge: null
      }
      builds.set(build.key, build)
      void seedRemoteStats(build)
      startRemotePolling(build)
      return build
    }

    const rootDir = path.dirname(root)
    const projectDir = workspace && isInside(path.resolve(workspace.path), path.resolve(root)) ? workspace.path : rootDir
    const cacheDir = path.join(CACHE_ROOT, sha256Hex(id.key).slice(0, 16))
    const build: BuildRecord = {
      key: id.key,
      hostKey: id.hostKey,
      workspaceId: id.workspaceId,
      root,
      rootDir,
      projectDir,
      workspace: workspace ?? null,
      transport: resolvedTransport,
      cacheDir,
      overlayDir: path.join(cacheDir, 'overlay'),
      outDir: outSetting ? path.resolve(rootDir, outSetting) : path.join(cacheDir, 'out'),
      outSetting,
      engine: await resolvedTransport.chooseEngine(root, await setting('engine', 'auto')),
      status: 'idle',
      version: 1,
      pdf: null,
      result: null,
      synctexGzBytes: null,
      remotePaths: null,
      remoteDiskTexts: new Map(),
      remoteStats: new Map(),
      compiling: false,
      queued: false,
      chain: 0,
      trigger: null,
      overlays: new Map(),
      virtualOverlays: new Map(),
      saved: new Map(),
      lastKnownTexts: new Map(),
      sessions: new Set(),
      waiters: [],
      abort: new AbortController(),
      pollGen: 0,
      lastReviewDigest: null,
      resultsSourceRel: null,
      lastResultsUpdatedAt: 0,
      lastResultsBridge: null
    }
    builds.set(build.key, build)
    startWatching(build)
    return build
  }

  async function getBuild(root: string, workspace: WorkspaceEntry | null, transport: CompileTransport): Promise<BuildRecord> {
    const id = await buildIdentityFor(root, workspace, transport)
    const existing = builds.get(id.key)
    if (existing) {
      clearTimeout(existing.linger)
      existing.linger = undefined
      existing.detachedAt = undefined
      return existing
    }
    if (!opening.has(id.key)) {
      opening.set(id.key, openBuild(root, workspace, transport, id).finally(() => opening.delete(id.key)))
    }
    return opening.get(id.key)!
  }

  function sessionOf(id: unknown): SessionRecord {
    const session = typeof id === 'string' ? sessions.get(id) : undefined
    if (!session) throw coded('invalid_params', 'session_lost: the worker restarted.')
    session.lastSeen = Date.now()
    return session
  }

  function rememberBuildText(build: BuildRecord, file: string, text: string | null | undefined): void {
    if (!file || typeof text !== 'string') return
    build.lastKnownTexts.delete(file)
    build.lastKnownTexts.set(file, text)
    while (build.lastKnownTexts.size > MAX_LAST_KNOWN_TEXTS_PER_BUILD) {
      const oldest = build.lastKnownTexts.keys().next().value as string | undefined
      if (!oldest) break
      build.lastKnownTexts.delete(oldest)
    }
  }

  function evictExcessLingeringBuilds(): void {
    const lingering = [...builds.values()]
      .filter((b) => b.sessions.size === 0)
      .sort((a, b) => (a.detachedAt ?? 0) - (b.detachedAt ?? 0))
    while (lingering.length > MAX_LINGERING_BUILDS) {
      const victim = lingering.shift()
      if (victim) dropBuild(victim)
    }
  }

  function findWarmBuildForText(text: string): { build: BuildRecord; file: string } | null {
    if (!text) return null
    const matches: Array<{ build: BuildRecord; file: string }> = []
    for (const build of builds.values()) {
      // Check root file first, then any recently attached / overlaid files on this warm build
      const candidates = new Set<string>([
        build.root,
        ...build.overlays.keys(),
        ...build.lastKnownTexts.keys(),
        ...build.remoteDiskTexts.keys()
      ])
      for (const file of candidates) {
        if (
          build.overlays.get(file) === text ||
          build.lastKnownTexts.get(file) === text ||
          build.remoteDiskTexts.get(file) === text
        ) {
          matches.push({ build, file })
          break
        }
      }
    }
    if (matches.length === 1) return matches[0]
    return null
  }

  function detach(session: SessionRecord): void {
    sessions.delete(session.id)
    chat?.stopSession(session.id)
    const build = session.build
    const knownText = session.lastText ?? build.overlays.get(session.file) ?? build.remoteDiskTexts.get(session.file)
    rememberBuildText(build, session.file, knownText)
    build.sessions.delete(session.id)
    if (![...build.sessions].some((id) => sessions.get(id)?.file === session.file)) {
      build.overlays.delete(session.file)
    }
    if (build.sessions.size === 0) {
      build.detachedAt = Date.now()
      clearTimeout(build.linger)
      build.linger = setTimeout(() => {
        if (build.sessions.size === 0) dropBuild(build)
      }, BUILD_LINGER_MS)
      build.linger.unref?.()
      evictExcessLingeringBuilds()
    }
    if (sessions.size === 0) {
      void syncStatusBar(orca, { visible: false })
      stopGhPollTimer()
    }
  }

  async function setOverlay(
    build: BuildRecord,
    file: string,
    text: string,
    { refreshRemote = false }: { refreshRemote?: boolean } = {}
  ): Promise<boolean> {
    build.pollGen = (build.pollGen ?? 0) + 1
    let disk: string | null = null
    if (build.transport.kind === 'ssh' && build.workspace) {
      if (refreshRemote || !build.remoteDiskTexts.has(file)) {
        const info = await build.transport.statAndReadTex(build.workspace, file, 4 * 1024 * 1024).catch(() => null)
        disk = info?.text ?? null
        build.remoteDiskTexts.set(file, disk)
      } else {
        disk = build.remoteDiskTexts.get(file) ?? null
      }
    } else {
      disk = await readFile(file, 'utf8').catch(() => null)
    }
    const before = build.overlays.get(file) ?? disk
    build.saved.delete(file)
    rememberBuildText(build, file, text)
    if (disk === text) build.overlays.delete(file)
    else build.overlays.set(file, text)
    return before !== text
  }

  function resolveProjectSourcePath(build: BuildRecord, relOrAbs: string): string | null {
    const isSsh = build.transport.kind === 'ssh'
    if (isSsh) {
      const clean = String(relOrAbs).replace(/\\/g, '/')
      const candidate = path.posix.isAbsolute(clean)
        ? path.posix.normalize(clean)
        : path.posix.resolve(build.projectDir, clean)
      return isInsidePosix(build.projectDir, candidate) ? candidate : null
    }
    const clean = String(relOrAbs)
    const candidate = path.isAbsolute(clean) ? path.normalize(clean) : path.resolve(build.projectDir, clean)
    return isInside(path.resolve(build.projectDir), candidate) ? candidate : null
  }

  async function applyIncomingOverlays(
    build: BuildRecord,
    list: Array<{ file: string; text?: string; textId?: string }> | undefined
  ): Promise<boolean> {
    if (!Array.isArray(list) || list.length === 0) return false
    let anyChanged = false
    for (const item of list) {
      if (!item || typeof item.file !== 'string') continue
      const targetFile = resolveProjectSourcePath(build, item.file)
      if (!targetFile) continue
      const text = takeText(item)
      if (typeof text !== 'string') continue
      if (await setOverlay(build, targetFile, text)) anyChanged = true
    }
    return anyChanged
  }

  const cleanupTimer = setInterval(() => {
    const now = Date.now()
    for (const session of sessions.values()) {
      if (now - session.lastSeen > SESSION_TTL_MS) detach(session)
    }
    for (const [id, upload] of uploads) {
      if (now - upload.at > UPLOAD_TTL_MS) uploads.delete(id)
    }
  }, 15_000)
  cleanupTimer.unref?.()

  // ------------------------------------------------------------------ register shared Files, Images & Pictures handlers

  registerFilesAndImages(orca, {
    resolveTarget,
    takeText,
    roots,
    toolchains,
    getProtectedPaths: (target) => {
      const tHost = normalizeHostKey(target.hostKey ?? hostKeyOf(target.workspace, target.transport))
      return collectActiveProtectedPaths(tHost, sessions.values(), builds.values())
    },
    onProjectEntryMutated: (ev) => {
      const evHost = normalizeHostKey(ev.target.hostKey ?? ev.target.workspace?.hostId ?? (ev.target.transport.kind === 'ssh' ? 'ssh' : 'local'))
      const evWs = ev.target.workspaceId ?? ev.target.workspace?.id ?? null
      const evId = projectIdentityKey(evHost, evWs, ev.target.projectDir)
      for (const rec of builds.values()) {
        if (projectIdentityKey(rec.hostKey, rec.workspaceId, rec.projectDir) !== evId) continue
        const isSsh = rec.transport.kind === 'ssh'
        const joinProj = (rel: string) => (isSsh ? path.posix.join(rec.projectDir, rel) : path.resolve(rec.projectDir, ...rel.split('/')))
        const sep = isSsh ? '/' : path.sep
        if (ev.kind === 'move') {
          const oldAbs = joinProj(ev.fromRel)
          const newAbs = joinProj(ev.toRel)
          const remapAbs = (k: string) => (k === oldAbs ? newAbs : k.startsWith(`${oldAbs}${sep}`) ? `${newAbs}${k.slice(oldAbs.length)}` : k)
          for (const map of [rec.overlays, rec.saved, rec.lastKnownTexts] as Array<Map<string, string>>) {
            for (const [k, v] of [...map.entries()]) {
              const next = remapAbs(k)
              if (next !== k) {
                map.delete(k)
                map.set(next, v)
              }
            }
          }
          for (const map of [rec.remoteDiskTexts, rec.remoteStats] as Array<Map<string, unknown>>) {
            for (const k of [...map.keys()]) {
              if (k === oldAbs || k.startsWith(`${oldAbs}${sep}`)) map.delete(k)
            }
          }
        } else {
          const delAbs = joinProj(ev.rel)
          for (const map of [rec.overlays, rec.saved, rec.lastKnownTexts, rec.remoteDiskTexts, rec.remoteStats] as Array<Map<string, unknown>>) {
            for (const k of [...map.keys()]) {
              if (k === delAbs || k.startsWith(`${delAbs}${sep}`)) map.delete(k)
            }
          }
        }
        rec.project = undefined
      }
    },
    locateTex: async ({ sha256, bytes, text }) => {
      const { focused, all, settings: transportSettings } = await workspaces()
      const exact: Array<{ file: string; workspace: WorkspaceEntry }> = []
      const scored: Array<{ file: string; workspace: WorkspaceEntry; score: number }> = []
      for (const ws of all) {
        if (isRemoteWorkspace(ws)) {
          if (transportSettings.remoteCompile !== true) continue
          if (ws !== focused && !isWorkspaceInHostMap(ws, transportSettings.remoteHostMap)) {
            continue
          }
        }
        const transport = transportFor(ws, transportSettings)
        const res = await transport.locateTex(ws, { sha256, bytes, text }).catch(() => ({ exact: [], scored: [] }))
        for (const e of res.exact) exact.push({ file: e.file, workspace: ws })
        for (const s of res.scored) scored.push({ file: s.file, workspace: ws, score: s.score })
        if (exact.length > 0 && (ws === focused || isRemoteWorkspace(ws))) break
      }
      let picked: { file: string; workspace: WorkspaceEntry } | null = null
      if (exact.length === 1) picked = exact[0]
      else if (exact.length > 1) picked = exact.find((e) => e.workspace === focused) ?? exact[0]
      else {
        scored.sort((a, b) => b.score - a.score)
        const best = scored[0]
        if (best && best.score >= 0.6 && (!scored[1] || best.score - scored[1].score >= 0.15)) picked = best
      }
      if (!picked) return { location: null, workspace: null }
      const isRemote = isRemoteWorkspace(picked.workspace)
      const relDir = isRemote
        ? path.posix.dirname(path.posix.relative(picked.workspace.path, picked.file))
        : path.dirname(path.relative(picked.workspace.path, picked.file)).split(path.sep).join('/')
      return {
        location: {
          root: picked.workspace.path,
          dir: relDir === '.' ? '' : relDir,
          file: isRemote ? path.posix.basename(picked.file) : path.basename(picked.file),
          workspaceId: picked.workspace.id,
          hostId: picked.workspace.hostId,
          isRemote
        },
        workspace: picked.workspace.name,
        isRemote,
        hostId: picked.workspace.hostId
      }
    }
  })

  registerPictures(orca, {
    resolveTarget,
    roots,
    toolchains
  })

  // ------------------------------------------------------------------ LaTeX RPC handlers

  orca.panels.handle('latex.text', async ({ uploadId, index, count, part }) => {
    if (
      typeof uploadId !== 'string' ||
      typeof part !== 'string' ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > MAX_UPLOAD_PARTS ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= count
    ) {
      throw coded('invalid_params', 'Bad document part.')
    }
    let upload = uploads.get(uploadId)
    if (!upload) {
      upload = { parts: new Array(count), received: 0, at: Date.now() }
      uploads.set(uploadId, upload)
    }
    if (upload.parts.length !== count) throw coded('invalid_params', 'Bad document part.')
    if (upload.parts[index] === undefined) upload.received += 1
    upload.parts[index] = part
    return { ok: true as const }
  })

  orca.panels.handle('latex.attach', async (input) => {
    const { path: chosen, workspaceId } = input ?? {}
    const text = takeText(input ?? {})
    let file: string
    let workspace: WorkspaceEntry | null
    let transport: CompileTransport
    let build: BuildRecord
    let warmResume = false

    if (chosen) {
      const found = await workspaceFor(String(chosen), workspaceId)
      workspace = found.workspace
      transport = transportFor(workspace, found.settings)
      file = transport.kind === 'ssh' ? path.posix.normalize(String(chosen).replace(/\\/g, '/')) : path.resolve(chosen)
      if (!isTexFile(file)) throw coded('invalid_params', 'Pick a .tex file.')
      const root = await transport.resolveRoot(file, workspace?.path)
      build = await getBuild(root, workspace, transport)
    } else {
      const warm = typeof text === 'string' ? findWarmBuildForText(text) : null
      if (warm && (warm.build.pdf || warm.build.result || warm.build.compiling)) {
        build = warm.build
        file = warm.file
        workspace = build.workspace
        transport = build.transport
        clearTimeout(build.linger)
        build.linger = undefined
        build.detachedAt = undefined
        warmResume = true
      } else {
        const { match, candidates, problems } = await locate(String(text ?? ''))
        if (!match) return { sessionId: null, candidates, problems }
        file = match.file
        workspace = match.workspace
        transport = match.transport
        const root = await transport.resolveRoot(file, workspace?.path)
        build = await getBuild(root, workspace, transport)
      }
    }

    const isSsh = transport.kind === 'ssh'
    const root = build.root
    const session: SessionRecord = {
      id: randomUUID(),
      file,
      build,
      lastSeen: Date.now(),
      ...(typeof text === 'string' ? { lastText: text } : {})
    }
    sessions.set(session.id, session)
    build.sessions.add(session.id)
    if (!ghPollTimer) void refreshGhPollTimer()
    const baseName = isSsh ? path.posix.basename(file) : path.basename(file)
    if (warmResume) {
      // Restore overlay cleanly against cached disk text without blocking on SSH statAndReadTex;
      // kick off an async background remote poll so external disk changes still sync cleanly.
      if (typeof text === 'string') {
        rememberBuildText(build, file, text)
        if (isSsh) {
          const cachedDisk = build.remoteDiskTexts.get(file)
          if (cachedDisk !== undefined && cachedDisk !== text) {
            build.overlays.set(file, text)
          }
        } else {
          const localDisk = await readFile(file, 'utf8').catch(() => null)
          if (localDisk !== text) build.overlays.set(file, text)
          else build.overlays.delete(file)
        }
      }
      if (isSsh && build.workspace && !build.compiling) {
        void pollRemoteInputs(build).catch((error: Error) =>
          orca.log(`warmResume pollRemoteInputs failed: ${error.message}`)
        )
      }
      orca.log(`warm-attached ${file} (main ${root}, transport ${build.transport.kind})`)
    } else {
      const edited = typeof text === 'string' ? await setOverlay(build, file, text, { refreshRemote: true }) : false
      if ((!build.result && !build.compiling) || edited) {
        build.trigger = `opened ${baseName}`
        scheduleBuild(build, 0)
      }
      orca.log(`attached ${file} (main ${root}, transport ${build.transport.kind})`)
    }

    const jumpKey = `${build.hostKey}\0${isSsh ? path.posix.normalize(file) : path.normalize(file)}`
    const pending = pendingJumps.get(jumpKey)
    pendingJumps.delete(jumpKey)
    for (const [key, jump] of pendingJumps) {
      if (Date.now() - jump.at > JUMP_TTL_MS) pendingJumps.delete(key)
    }

    return {
      sessionId: session.id,
      file,
      rel: workspace
        ? isSsh
          ? path.posix.relative(workspace.path, file)
          : path.relative(workspace.path, file).split(path.sep).join('/')
        : baseName,
      relToRoot: isSsh
        ? path.posix.relative(path.posix.dirname(root), file)
        : path.relative(path.dirname(root), file).split(path.sep).join('/'),
      rootDir: build.rootDir,
      projectDir: build.projectDir,
      workspaceId: workspace?.id ?? null,
      hostId: workspace?.hostId ?? null,
      isRemote: isSsh || isRemoteWorkspace(workspace),
      state: snapshot(build),
      jump: pending && Date.now() - pending.at < JUMP_TTL_MS ? { line: pending.line } : null
    }
  })

  orca.panels.handle('latex.update', async (input) => {
    const session = sessionOf(input.sessionId)
    const build = session.build
    const text = takeText(input)
    let anyChanged = false

    if (typeof text === 'string') {
      const targetFile = input.file ? resolveProjectSourcePath(build, input.file) : session.file
      if (targetFile === session.file) session.lastText = text
      if (targetFile && (await setOverlay(build, targetFile, text))) {
        anyChanged = true
      }
    }
    if (await applyIncomingOverlays(build, input.overlays)) {
      anyChanged = true
    }

    if (anyChanged && (await setting('autoCompile', true))) {
      const targetLabel = input.file
        ? path.posix.basename(String(input.file).replace(/\\/g, '/'))
        : build.transport.kind === 'ssh'
          ? path.posix.basename(session.file)
          : path.basename(session.file)
      build.trigger = `edited ${targetLabel}`
      if (build.compiling) build.queued = true
      else scheduleBuild(build, Number(await setting('debounceMs', 500)))
    }
    return { ok: true as const }
  })

  orca.panels.handle('latex.wait', async ({ sessionId, since }, context) => {
    const session = sessionOf(sessionId)
    const build = session.build
    if (build.version === since) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, WAIT_MS)
        function done() {
          clearTimeout(timer)
          context?.signal?.removeEventListener('abort', done)
          resolve()
        }
        build.waiters.push(done)
        context?.signal?.addEventListener('abort', done, { once: true })
      })
    }
    session.lastSeen = Date.now()
    const state = snapshot(build)!
    if (session.jump) {
      const out = { ...state, jump: { line: session.jump.line } }
      session.jump = null
      return out
    }
    return state
  })

  orca.panels.handle('latex.open', async ({ sessionId, file, line }) => {
    const session = sessionOf(sessionId)
    const build = session.build
    const isSsh = build.transport.kind === 'ssh'
    const target = isSsh
      ? path.posix.resolve(build.rootDir, String(file).replace(/\\/g, '/'))
      : path.resolve(build.rootDir, String(file))
    const normTarget = isSsh ? path.posix.normalize(target) : path.normalize(target)
    const lineNumber = Math.max(1, Number(line) || 1)
    let notified = false
    for (const other of sessions.values()) {
      const same =
        other.build.hostKey === build.hostKey &&
        (isSsh ? path.posix.normalize(other.file) === normTarget : samePath(other.file, target))
      if (other !== session && same) {
        other.jump = { line: lineNumber, at: Date.now() }
        notified = true
      }
    }
    if (notified) changed(build)
    else {
      const now = Date.now()
      for (const [k, v] of pendingJumps) {
        if (now - v.at > JUMP_TTL_MS) pendingJumps.delete(k)
      }
      const key = `${build.hostKey}\0${normTarget}`
      pendingJumps.delete(key)
      while (pendingJumps.size >= MAX_PENDING_JUMPS) {
        const oldest = pendingJumps.keys().next().value
        if (oldest === undefined) break
        pendingJumps.delete(oldest)
      }
      pendingJumps.set(key, { line: lineNumber, at: now })
    }

    const workspace = build.workspace ?? (await workspaceFor(target)).workspace
    const rel = workspace
      ? isSsh
        ? path.posix.relative(workspace.path, target)
        : path.relative(workspace.path, target).split(path.sep).join('/')
      : null
    if (!rel || rel.startsWith('..') || (isSsh ? path.posix.isAbsolute(rel) : path.isAbsolute(rel))) {
      return {
        opened: false,
        reason: 'outside',
        rel: isSsh ? path.posix.basename(target) : path.basename(target)
      }
    }
    const isSyntheticEnv = typeof workspace?.id === 'string' && workspace.id.startsWith('environment:')
    if (!orca.host.has('editor.open') || workspace?.environment || isSyntheticEnv || !workspace) {
      return { opened: false, reason: 'unsupported', rel }
    }
    try {
      await orca.host.call('editor.open', { workspaceId: workspace.id, path: rel })
      return { opened: true, rel }
    } catch (error) {
      const code = (error as { code?: string })?.code ?? 'failed'
      const msg = error instanceof Error ? error.message : String(error)
      const unsupported = /unsupported|not_found|unknown_workspace|cross_host/i.test(`${code} ${msg}`)
      return { opened: false, reason: unsupported ? 'unsupported' : code, message: msg, rel }
    }
  })

  orca.panels.handle('latex.compile', async ({ sessionId, overlays }) => {
    const build = sessionOf(sessionId).build
    await applyIncomingOverlays(build, overlays)
    const transportSettings = await readTransportSettings()
    if ('settings' in build.transport) {
      ;(build.transport as SshTransport).settings = transportSettings
    }
    if ('extraTexBinDir' in build.transport) {
      ;(build.transport as { extraTexBinDir: string }).extraTexBinDir = transportSettings.texBinDir
    }
    const detected = await build.transport.detectTools(transportSettings.texBinDir)
    if (build.transport.kind === 'local') {
      toolInfo = {
        tools: detected.tools,
        dirs: detected.dirs,
        tex: detected.tex as unknown as DetectedTools['tex']
      }
    }
    build.engine = await build.transport.chooseEngine(build.root, await setting('engine', 'auto'))
    build.outSetting = String(await setting('outDir', '')).trim()
    if (build.transport.kind === 'ssh' && build.workspace && build.overlays.size > 0) {
      for (const file of [...build.overlays.keys()]) {
        const info = await build.transport.statAndReadTex(build.workspace, file, 4 * 1024 * 1024).catch(() => null)
        if (info) {
          build.remoteDiskTexts.set(file, info.text)
          if (info.text === build.overlays.get(file)) {
            build.overlays.delete(file)
            build.saved.set(file, info.text)
          }
        }
      }
    }
    build.trigger = 'recompile'
    // The first run to start from here reads these overlays.
    const run = (build.startedRuns ?? 0) + 1
    build.requestedRun = run
    scheduleBuild(build, 0)
    const state = snapshot(build)
    return state && { ...state, run }
  })

  orca.panels.handle('latex.report', async ({ sessionId, run }, context) => {
    const session = sessionOf(sessionId)
    const build = session.build
    const wanted = Number.isInteger(run) ? Number(run) : 0
    if ((build.doneRun ?? 0) < wanted) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, WAIT_MS)
        function done() {
          clearTimeout(timer)
          context?.signal?.removeEventListener('abort', done)
          resolve()
        }
        build.waiters.push(done)
        context?.signal?.addEventListener('abort', done, { once: true })
      })
    }
    session.lastSeen = Date.now()
    const result = build.result
    const log = result?.logText ?? ''
    const [shellEscape, trustRc, useLatexmk, engineSetting] = await Promise.all([
      setting('shellEscape', false),
      setting('trustProjectLatexmkrc', false),
      setting('useLatexmk', true),
      setting('engine', 'auto')
    ])
    return {
      done: (build.doneRun ?? 0) >= wanted,
      root: build.root,
      produced: Boolean(result?.produced),
      issues: (result?.issues ?? []).slice(0, 100).map((i) => ({ ...i, message: i.message.slice(0, 400) })),
      // Counted before the cut, so Fix sees progress on a long list.
      errorCount: (result?.issues ?? []).filter((i) => i.severity === 'error').length,
      warningCount: (result?.issues ?? []).filter((i) => i.severity === 'warning').length,
      requirements: (result?.requirements ?? []).slice(0, 10),
      engine: build.engine,
      engineSetting: String(engineSetting),
      latexmk: Boolean(useLatexmk && result?.usedLatexmk),
      logExcerpt: redact(logExcerpt(log)),
      shellEscape: shellEscapePossible({ shellEscape, trustRc }, log),
      commandsAllowed: Boolean(shellEscape || trustRc),
      noLog: !log
    }
  })

  orca.panels.handle('latex.visibility', async ({ sessionId, visible }) => {
    const session = sessionOf(sessionId)
    const wasOnScreen = isOnScreen(session.build)
    session.visible = Boolean(visible)
    const build = session.build
    if (!wasOnScreen && isOnScreen(build) && build.workspace && build.transport.kind === 'ssh' && !build.compiling) {
      pollRemoteInputs(build).catch((error: Error) =>
        orca.log(`statInputs of ${build.workspace?.name ?? 'remote'} failed: ${error.message}`)
      )
    }
    return { ok: true as const }
  })

  orca.panels.handle('latex.detach', async ({ sessionId }) => {
    const session = sessions.get(sessionId)
    if (session) detach(session)
    return { ok: true as const }
  })

  orca.panels.handle('latex.chunk', async ({ sessionId, rev, index }) => {
    const pdf = sessionOf(sessionId).build.pdf
    if (!pdf || pdf.rev !== rev) throw coded('conflict', 'That PDF was replaced by a newer build.')
    const total = Math.ceil(pdf.bytes.length / PDF_CHUNK_BYTES)
    const start = index * PDF_CHUNK_BYTES
    if (!Number.isInteger(index) || index < 0 || start >= pdf.bytes.length) {
      throw coded('invalid_params', 'Chunk out of range.')
    }
    return {
      rev: pdf.rev,
      index,
      total,
      data: pdf.bytes.subarray(start, start + PDF_CHUNK_BYTES).toString('base64')
    }
  })

  const sameProjectDir = (build: BuildRecord, dir: string) =>
    build.transport.kind === 'ssh'
      ? path.posix.normalize(build.projectDir) === path.posix.normalize(dir)
      : samePath(build.projectDir, dir)

  const findBuildByTarget = (
    hostKey: string | undefined,
    workspaceId: string | null | undefined,
    projectDir: string
  ): BuildRecord | undefined => {
    const normHost = hostKey !== undefined ? normalizeHostKey(hostKey) : undefined
    return [...builds.values()].find((b) => {
      if (!sameProjectDir(b, projectDir)) return false
      if (normHost !== undefined && b.hostKey !== normHost) return false
      if (workspaceId !== undefined && workspaceId !== null && b.workspaceId !== workspaceId) return false
      return true
    })
  }

  const toProjectRel = (build: BuildRecord, file: string): string =>
    build.transport.kind === 'ssh'
      ? path.posix.relative(build.projectDir, path.posix.normalize(file.replace(/\\/g, '/')))
      : path.relative(build.projectDir, path.resolve(file)).split(path.sep).join('/')

  async function ensureProjectScan(build: BuildRecord, activeFile?: string): Promise<ProjectData> {
    await syncResultsBridge(build).catch(() => false)
    const key = `${build.version}|${build.overlays.get(activeFile ?? build.root)?.length ?? -1}|${build.lastResultsUpdatedAt ?? 0}`
    if (build.project?.key !== key) {
      const scanTransport = build.transport as CompileTransport & {
        scanProject(
          arg: Parameters<CompileTransport['scanProject']>[0] & { virtualOverlays?: Map<string, string> }
        ): Promise<ProjectData>
      }
      const data = await scanTransport.scanProject({
        root: build.root,
        rootDir: build.rootDir,
        outDir: build.outDir,
        outSetting: build.outSetting,
        workspace: build.workspace,
        overlays: build.overlays,
        virtualOverlays: build.virtualOverlays
      })
      data.resultsBridge = build.lastResultsBridge ?? null
      build.project = { key, data }
    } else if (build.project.data) {
      build.project.data.resultsBridge = build.lastResultsBridge ?? null
    }
    return build.project.data
  }

  orca.panels.handle('latex.project', async ({ sessionId }) => {
    const session = sessionOf(sessionId)
    return ensureProjectScan(session.build, session.file)
  })

  orca.panels.handle('latex.syncForward', async ({ sessionId, file, line }) => {
    const session = sessionOf(sessionId)
    const build = session.build
    const targetFile = file
      ? build.transport.kind === 'ssh'
        ? path.posix.resolve(build.rootDir, String(file).replace(/\\/g, '/'))
        : path.resolve(build.rootDir, file)
      : session.file
    return build.transport.synctexForward(build, targetFile, Number(line))
  })

  orca.panels.handle('latex.syncForwardBatch', async ({ sessionId, targets }) => {
    const session = sessionOf(sessionId)
    const build = session.build
    const list = Array.isArray(targets) ? targets : []
    if (list.length === 0) return { hits: [] }
    const resolved = list.map((t) => ({
      file: t.file
        ? build.transport.kind === 'ssh'
          ? path.posix.resolve(build.rootDir, String(t.file).replace(/\\/g, '/'))
          : path.resolve(build.rootDir, t.file)
        : session.file,
      line: Number(t.line)
    }))
    const batchTransport = build.transport as CompileTransport & {
      synctexForwardBatch?(
        b: BuildRecord,
        items: Array<{ file: string; line: number }>
      ): Promise<Array<ForwardHit | null>>
    }
    if (typeof batchTransport.synctexForwardBatch === 'function') {
      return { hits: await batchTransport.synctexForwardBatch(build, resolved) }
    }
    if (build.synctexGzBytes) {
      return {
        hits: syncForwardBufferBatch(build.synctexGzBytes, build.projectDir, resolved, {
          rootDir: build.rootDir,
          overlayDir: build.overlayDir,
          workDir: build.transport.kind === 'local' && build.overlayDir ? `${path.resolve(build.overlayDir)}-work` : undefined,
          defaultFile: session.file,
          posix: build.transport.kind === 'ssh'
        })
      }
    }
    if (build.transport.kind === 'local') {
      return {
        hits: await syncForwardBatch(build.root, build.outDir, resolved, {
          rootDir: build.rootDir,
          overlayDir: build.overlayDir,
          workDir: build.overlayDir ? `${path.resolve(build.overlayDir)}-work` : undefined,
          defaultFile: session.file,
          posix: false
        })
      }
    }
    return {
      hits: await Promise.all(resolved.map((item) => build.transport.synctexForward(build, item.file, item.line)))
    }
  })

  orca.panels.handle('latex.syncInverse', async ({ sessionId, page, x, y }) => {
    const session = sessionOf(sessionId)
    const build = session.build
    const hit = await build.transport.synctexInverse(build, Number(page), Number(x), Number(y))
    if (!hit?.file) return null
    const isSsh = build.transport.kind === 'ssh'
    return {
      file: hit.file,
      rel: isSsh
        ? path.posix.relative(build.rootDir, hit.file)
        : path.relative(build.rootDir, hit.file).split(path.sep).join('/'),
      line: hit.line
    }
  })

  orca.panels.handle('latex.diagnostics', async ({ sessionId }) => {
    const build = sessionOf(sessionId).build
    return {
      status: build.status,
      issues: build.result?.issues ?? [],
      requirements: build.result?.requirements ?? [],
      logTail: build.result?.logTail ?? '',
      durationMs: build.result?.durationMs ?? 0,
      engine: build.engine,
      usedLatexmk: build.result?.usedLatexmk ?? false,
      usedPreamble: build.result?.usedPreamble ?? false
    }
  })

  // ------------------------------------------------------------------ Review, Collab, Bib, Preflight & Agent handlers

  const readTargetFileText = async (
    target: ResolvedTarget,
    rel: string,
    build?: BuildRecord
  ): Promise<string | null> => {
    const tHostKey = target.hostKey ?? hostKeyOf(target.workspace, target.transport)
    const tWorkspaceId = target.workspaceId ?? target.workspace?.id ?? null
    const activeBuild = build ?? findBuildByTarget(tHostKey, tWorkspaceId, target.projectDir)
    if (activeBuild) {
      const info = await readProjectTextWithStat(activeBuild, rel)
      return info?.text ?? null
    }
    const cleanRel = String(rel).replace(/\\/g, '/')
    if (target.transport.kind === 'ssh' && target.workspace) {
      const full = path.posix.resolve(target.projectDir, cleanRel)
      if (!isInsidePosix(target.projectDir, full)) return null
      if (target.transport.execHelper) {
        const res = await target.transport
          .execHelper<{ ok?: boolean; text?: string }>(
            'read_file',
            { workspaceRoot: target.projectDir, rel: cleanRel, maxBytes: 2 * 1024 * 1024 },
            { workspace: target.workspace }
          )
          .catch(() => null)
        if (res?.ok && typeof res.text === 'string') return res.text
      }
      const texInfo = await target.transport.statAndReadTex(target.workspace, full, 2 * 1024 * 1024).catch(() => null)
      return texInfo?.text ?? null
    }
    const full = path.resolve(target.projectDir, cleanRel)
    if (!isInside(path.resolve(target.projectDir), full)) return null
    return readFile(full, 'utf8').catch(() => null)
  }

  registerCollabHandlers(orca, {
    resolveTarget: (loc) => resolveTarget(loc),
    getOverlays: (loc) => {
      if (typeof loc === 'string') return findBuildByTarget(undefined, undefined, loc)?.overlays
      return findBuildByTarget(loc.hostKey, loc.workspaceId, loc.projectDir)?.overlays
    },
    readWorkingFile: (target, rel) => readTargetFileText(target, rel)
  })

  registerReviewHandlers(orca, {
    resolveTarget: (loc) => resolveTarget(loc),
    getSessionFiles: async (sessionId) => {
      const session = sessions.get(sessionId)
      const out: Array<{ rel: string; text: string; sha256: string }> = []
      if (!session) return out
      const build = session.build
      const scan = await ensureProjectScan(build, session.file).catch(() => null)
      const candidates = new Set<string>()
      candidates.add(toProjectRel(build, build.root))
      candidates.add(toProjectRel(build, session.file))
      for (const sid of build.sessions) {
        const s = sessions.get(sid)
        if (s) candidates.add(toProjectRel(build, s.file))
      }
      for (const file of build.overlays.keys()) {
        const rel = toProjectRel(build, file)
        if (rel && !rel.startsWith('..')) candidates.add(rel)
      }
      if (scan) {
        for (const src of scan.sources ?? []) {
          const rel = toProjectRel(build, src)
          if (rel && !rel.startsWith('..')) candidates.add(rel)
        }
        for (const tex of scan.files?.tex ?? []) {
          const texPath =
            build.transport.kind === 'ssh'
              ? path.posix.join(build.rootDir, tex.endsWith('.tex') ? tex : `${tex}.tex`)
              : path.join(build.rootDir, tex.endsWith('.tex') ? tex : `${tex}.tex`)
          const rel = toProjectRel(build, texPath)
          if (rel && !rel.startsWith('..')) candidates.add(rel)
        }
      }
      for (const rel of candidates) {
        const info = await readProjectTextWithStat(build, rel)
        if (info?.text !== undefined) {
          out.push({ rel, text: info.text, sha256: sha256Hex(info.text) })
        }
      }
      return out
    },
    getActiveFile: async (sessionId) => {
      const session = sessions.get(sessionId)
      if (!session) return null
      const rel = toProjectRel(session.build, session.file)
      const info = await readProjectTextWithStat(session.build, rel)
      if (!info) return null
      return { rel, text: info.text }
    },
    readProjectFile: async (target, rel) => {
      const text = await readTargetFileText(target, rel)
      if (text === null) return null
      return { rel, text, sha256: sha256Hex(text) }
    }
  })

  const resolveBibRelToProject = async (
    target: {
      projectDir: string
      rootDir: string
      hostKey?: string
      workspaceId?: string | null
      transport?: CompileTransport
    },
    rel: string,
    { allowMissing = true } = {}
  ): Promise<{ isSsh: boolean; cleanRelFromProj: string; fullPath: string }> => {
    const clean = String(rel ?? '').replace(/\\/g, '/').trim()
    if (!clean || clean.includes('\0') || path.posix.isAbsolute(clean) || path.isAbsolute(clean)) {
      fail('invalid_path', `Invalid bibliography path: ${rel}`)
    }
    const build = findBuildByTarget(target.hostKey, target.workspaceId, target.projectDir)
    const effectiveRootDir = build?.rootDir ?? target.rootDir
    const isSsh = target.transport?.kind === 'ssh'
    if (isSsh) {
      const fullPath = path.posix.resolve(effectiveRootDir, clean)
      const relFromProj = path.posix.relative(target.projectDir, fullPath).replace(/\\/g, '/')
      if (!relFromProj || relFromProj === '..' || relFromProj.startsWith('../') || isSensitiveRelPath(relFromProj) || isReviewSidecarPath(relFromProj)) {
        fail('path_traversal_rejected', `Unsafe bibliography path: ${rel}`)
      }
      return { isSsh: true, cleanRelFromProj: relFromProj, fullPath }
    }
    const realProj = await realpath(target.projectDir).catch(() => path.resolve(target.projectDir))
    const fullPath = path.resolve(effectiveRootDir, clean)
    if (!isInside(path.resolve(target.projectDir), fullPath)) {
      fail('path_traversal_rejected', `Bibliography path escapes project root: ${rel}`)
    }
    if (!allowMissing) {
      const realFull = await realpath(fullPath)
      if (!isInside(realProj, realFull)) {
        fail('path_traversal_rejected', `Bibliography symlink escapes project root: ${rel}`)
      }
      const segs = relativeSegments(path.relative(realProj, realFull))
      const realRel = segs ? segs.join('/') : ''
      if (!segs || isSensitiveRelPath(realRel) || isReviewSidecarPath(realRel)) {
        fail('not_permitted', `Sensitive bibliography target rejected: ${realRel}`)
      }
    } else {
      const segs = relativeSegments(path.relative(path.resolve(target.projectDir), fullPath))
      const relFromProj = segs ? segs.join('/') : ''
      if (!segs || isSensitiveRelPath(relFromProj) || isReviewSidecarPath(relFromProj)) {
        fail('not_permitted', `Sensitive bibliography target rejected: ${relFromProj}`)
      }
    }
    const cleanSegs = relativeSegments(path.relative(path.resolve(target.projectDir), fullPath))
    if (!cleanSegs) fail('path_traversal_rejected', `Bibliography path escapes project root: ${rel}`)
    return {
      isSsh: false,
      cleanRelFromProj: cleanSegs.join('/'),
      fullPath
    }
  }

  registerBibHandlers(orca, {
    resolveTarget: async (loc) => {
      const target = await resolveTarget(loc)
      if (!target) return null
      const tHostKey = target.hostKey ?? hostKeyOf(target.workspace, target.transport)
      const tWorkspaceId = target.workspaceId ?? target.workspace?.id ?? null
      const build = loc.sessionId
        ? sessions.get(loc.sessionId)?.build
        : findBuildByTarget(tHostKey, tWorkspaceId, target.projectDir)
      const effectiveRootDir = build?.rootDir ?? target.rootDir
      return {
        projectDir: target.projectDir,
        rootDir: effectiveRootDir,
        hostKey: tHostKey,
        workspaceId: tWorkspaceId,
        transport: target.transport,
        workspace: target.workspace,
        scan: build?.project?.data ?? undefined,
        readBibFallback: async () => {
          const entries =
            target.transport.kind === 'ssh' && target.transport.execHelper
              ? ((
                  await target.transport
                    .execHelper<{ files?: Array<{ rel: string; category?: string }> }>(
                      'list_files',
                      { workspaceRoot: target.projectDir },
                      { workspace: target.workspace }
                    )
                    .catch(() => null)
                )?.files ?? [])
              : await listProjectFilesLocal(target.projectDir).catch(() => [])
          const bibRelsFromProj = entries
            .filter((f) => f.category === 'bib' || f.rel.toLowerCase().endsWith('.bib'))
            .map((f) => f.rel)
          const bibFiles: string[] = []
          const citations = []
          for (const relFromProj of bibRelsFromProj) {
            const abs =
              target.transport.kind === 'ssh'
                ? path.posix.resolve(target.projectDir, relFromProj)
                : path.resolve(target.projectDir, relFromProj)
            const bibRel =
              target.transport.kind === 'ssh'
                ? path.posix.relative(effectiveRootDir, abs)
                : path.relative(effectiveRootDir, abs).split(path.sep).join('/')
            bibFiles.push(bibRel)
            const text = await readTargetFileText(target, relFromProj, build)
            if (text) citations.push(...parseBibText(text, bibRel))
          }
          return { citations, bibFiles }
        }
      }
    },
    readBibFile: async (target, rel) => {
      const typedTarget = target as {
        projectDir: string
        rootDir: string
        hostKey?: string
        workspaceId?: string | null
        transport?: CompileTransport
        workspace?: WorkspaceEntry | null
      }
      const { isSsh, cleanRelFromProj } = await resolveBibRelToProject(typedTarget, rel, { allowMissing: true })
      if (isSsh && typedTarget.transport?.kind === 'ssh' && typedTarget.transport.execHelper && typedTarget.workspace) {
        const res = await typedTarget.transport.execHelper<{
          ok?: boolean
          found?: boolean
          text?: string
          sha256?: string
          error?: string
        }>(
          'read_file',
          { workspaceRoot: typedTarget.projectDir, rel: cleanRelFromProj, allowMissing: true, maxBytes: 4 * 1024 * 1024 },
          { workspace: typedTarget.workspace }
        )
        if (!res?.ok) throw coded('io_error', res?.error || `Failed to read ${rel}`)
        if (res.found === false || typeof res.text !== 'string') return null
        return { text: res.text, sha256: res.sha256 || sha256Hex(res.text) }
      }
      try {
        const { fullPath: checkedPath } = await resolveBibRelToProject(typedTarget, rel, { allowMissing: false })
        const text = await readFile(checkedPath, 'utf8')
        return { text, sha256: sha256Hex(text) }
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
          return null
        }
        throw err
      }
    },
    writeBibFile: async (target, rel, text, baseSha256) => {
      const typedTarget = target as {
        projectDir: string
        rootDir: string
        hostKey?: string
        workspaceId?: string | null
        transport?: CompileTransport
        workspace?: WorkspaceEntry | null
      }
      const { isSsh, cleanRelFromProj, fullPath } = await resolveBibRelToProject(typedTarget, rel, { allowMissing: true })
      if (isSsh && typedTarget.transport?.kind === 'ssh' && typedTarget.transport.execHelper && typedTarget.workspace) {
        const res = await typedTarget.transport.execHelper<{
          ok?: boolean
          conflict?: boolean
          sha256?: string
          error?: string
        }>(
          'write_file',
          {
            workspaceRoot: typedTarget.projectDir,
            rel: cleanRelFromProj,
            text,
            baseSha256: baseSha256 ?? null
          },
          { workspace: typedTarget.workspace }
        )
        if (res?.conflict) return { ok: false, sha256: res.sha256 || '', conflict: true }
        if (!res?.ok) return { ok: false, sha256: res?.sha256 || '' }
        return { ok: true, sha256: res.sha256 || sha256Hex(text) }
      }
      const realProj = await realpath(typedTarget.projectDir).catch(() => path.resolve(typedTarget.projectDir))
      let currentSha: string | null = null
      try {
        const realFull = await realpath(fullPath)
        if (!isInside(realProj, realFull)) return { ok: false, sha256: '' }
        const segs = relativeSegments(path.relative(realProj, realFull))
        const realRel = segs ? segs.join('/') : ''
        if (!segs || isSensitiveRelPath(realRel) || isReviewSidecarPath(realRel)) return { ok: false, sha256: '' }
        const existingText = await readFile(realFull, 'utf8')
        currentSha = sha256Hex(existingText)
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
          return { ok: false, sha256: '' }
        }
      }
      if ((currentSha ?? null) !== (baseSha256 ?? null)) {
        return { ok: false, sha256: currentSha ?? '', conflict: true }
      }
      const realParent = await makeFolder(realProj, path.dirname(fullPath))
      const parentSegs = relativeSegments(path.relative(realProj, realParent))
      const parentRel = parentSegs ? parentSegs.join('/') : ''
      if (parentSegs === null || isSensitiveRelPath(parentRel) || isReviewSidecarPath(parentRel)) {
        return { ok: false, sha256: '' }
      }
      const targetRel = parentRel ? `${parentRel}/${path.basename(fullPath)}` : path.basename(fullPath)
      if (isSensitiveRelPath(targetRel) || isReviewSidecarPath(targetRel)) {
        return { ok: false, sha256: '' }
      }
      const tmp = path.join(realParent, `.${path.basename(fullPath)}.lumen-bib-${process.pid}-${randomUUID().slice(0, 8)}`)
      await writeFile(tmp, text, 'utf8')
      await rename(tmp, path.join(realParent, path.basename(fullPath)))
      return { ok: true, sha256: sha256Hex(text) }
    },
    onBibMutated: async ({
      hostKey,
      workspaceId,
      projectDir,
      rel,
      text,
      prevText
    }: {
      hostKey: string
      workspaceId: string | null
      projectDir: string
      rel: string
      text: string
      sha256: string
      keys: string[]
      prevText?: string
    }) => {
      const build = findBuildByTarget(hostKey, workspaceId, projectDir)
      if (!build || !isBuildAlive(build)) return
      const fullPath =
        build.transport.kind === 'ssh'
          ? path.posix.resolve(build.rootDir, rel.replace(/\\/g, '/'))
          : path.resolve(build.rootDir, rel)
      if (build.transport.kind === 'ssh') {
        build.remoteDiskTexts.set(fullPath, text)
      }
      if (build.overlays.has(fullPath)) {
        const curOverlay = build.overlays.get(fullPath)!
        const merged = mergeText(prevText ?? '', text, curOverlay)
        if (merged === text) {
          build.overlays.delete(fullPath)
          build.saved.set(fullPath, text)
        } else {
          build.overlays.set(fullPath, merged)
          build.saved.delete(fullPath)
        }
      } else {
        build.saved.set(fullPath, text)
      }
      build.project = undefined
    }
  })

  registerPreflightHandler(orca, {
    resolveSession: async (sessionId) => {
      const session = sessions.get(sessionId)
      if (!session) return null
      const build = session.build
      const scan = await ensureProjectScan(build, session.file)
      const hostKey = hostKeyOf(build.workspace, build.transport)
      let probe = getCachedProbe(hostKey, build.projectDir)
      if (!probe) {
        probe = await createCollabBackend(build.projectDir, build.transport, build.workspace).probe().catch(() => null)
      }
      const reviewAuthor = String(await setting('reviewAuthor', '')).trim() || undefined
      const gitUserName = probe?.gitUserName ?? null
      const treePrefs = await readProjectTreePrefs(
        orca,
        hostKey,
        build.workspace?.id ?? null,
        build.projectDir,
        build.transport.kind === 'ssh'
      )
      return {
        projectDir: build.projectDir,
        reviewAuthor,
        gitUserName,
        hiddenPaths: treePrefs.hiddenPaths,
        readFile: async (rel) => {
          const info = await readProjectTextWithStat(build, rel)
          return info?.text ?? null
        },
        readFiles: async (rels) => {
          const out: Record<string, string | null> = {}
          const needDisk: Array<{ orig: string; cleanRel: string; full: string }> = []
          for (const rel of rels) {
            const cleanRel = String(rel).replace(/\\/g, '/')
            const full = resolveProjectSourcePath(build, cleanRel)
            if (!full) {
              out[rel] = null
              continue
            }
            if (build.overlays.has(full)) {
              out[rel] = build.overlays.get(full)!
            } else {
              needDisk.push({ orig: rel, cleanRel, full })
            }
          }
          if (needDisk.length > 0) {
            if (build.transport.kind === 'ssh' && build.workspace && build.transport.execHelper) {
              const res = await build.transport
                .execHelper<{ ok?: boolean; files?: Record<string, string | null> }>(
                  'read_files',
                  { workspaceRoot: build.projectDir, rels: needDisk.map((d) => d.cleanRel), maxBytes: 2 * 1024 * 1024 },
                  { workspace: build.workspace }
                )
                .catch(() => null)
              if (res?.ok && res.files) {
                for (const item of needDisk) {
                  out[item.orig] = res.files[item.cleanRel] ?? null
                }
              } else {
                for (const item of needDisk) {
                  const info = await readProjectTextWithStat(build, item.cleanRel)
                  out[item.orig] = info?.text ?? null
                }
              }
            } else {
              await Promise.all(
                needDisk.map(async (item) => {
                  const info = await readProjectTextWithStat(build, item.cleanRel)
                  out[item.orig] = info?.text ?? null
                })
              )
            }
          }
          return out
        },
        listFiles: async () => {
          const ws: WorkspaceEntry = build.workspace ?? {
            id: 'local',
            name: path.basename(build.projectDir),
            path: build.projectDir,
            hostId: 'local',
            branch: null
          }
          const listed = await build.transport.listTexFiles(ws).catch(() => ({ files: [] as string[], dirs: [] as string[] }))
          const out = new Set<string>()
          for (const f of listed.files ?? []) {
            const rel = toProjectRel(build, f)
            if (rel && !rel.startsWith('..')) out.add(rel)
          }
          for (const src of scan.sources ?? []) {
            const rel = toProjectRel(build, src)
            if (rel && !rel.startsWith('..')) out.add(rel)
          }
          for (const bib of scan.files?.bib ?? []) {
            const p =
              build.transport.kind === 'ssh'
                ? path.posix.join(build.rootDir, bib)
                : path.join(build.rootDir, bib)
            const rel = toProjectRel(build, p)
            if (rel && !rel.startsWith('..')) out.add(rel)
          }
          for (const img of scan.files?.images ?? []) {
            const p =
              build.transport.kind === 'ssh'
                ? path.posix.join(build.rootDir, img)
                : path.join(build.rootDir, img)
            const rel = toProjectRel(build, p)
            if (rel && !rel.startsWith('..')) out.add(rel)
          }
          return [...out]
        },
        scan,
        issues: build.result?.issues ?? []
      }
    }
  })

  registerAgentHandlers(orca, {
    getActiveProjectDirs: () => {
      const seen = new Set<string>()
      const out: Array<{ projectDir: string; isRemote: boolean; hostKey: string; workspaceId: string | null }> = []
      for (const b of builds.values()) {
        const id = projectIdentityKey(b.hostKey, b.workspaceId, b.projectDir)
        if (seen.has(id)) continue
        seen.add(id)
        out.push({
          projectDir: b.projectDir,
          isRemote: b.transport.kind === 'ssh' || isRemoteWorkspace(b.workspace),
          hostKey: b.hostKey,
          workspaceId: b.workspaceId
        })
      }
      return out
    },
    resolveSessionWorkspace: async (sessionId) => {
      const session = sessions.get(sessionId)
      if (!session) return null
      const ws = session.build.workspace
      return {
        projectDir: session.build.projectDir,
        workspaceId: ws?.id ?? null,
        environmentId: ws?.remote?.environmentId ?? ws?.environmentId ?? null,
        environmentName: ws?.remote?.environmentName ?? ws?.environmentName ?? ws?.environment ?? null
      }
    },
    recordRequestMeta: (requestId, meta) => {
      agentRequestMeta.set(requestId, meta)
      if (agentRequestMeta.size > 100) {
        const first = agentRequestMeta.keys().next().value
        if (first) agentRequestMeta.delete(first)
      }
    }
  })

  chat = registerChatHandlers(orca, {
    resolveSessionWorkspace: async () => null,
    takeText,
    invalid: (message) => coded('invalid_params', message)
  })

  orca.panels.handle('review.gitLog', async (input) => {
    const target = await resolveTarget({
      sessionId: input?.sessionId,
      projectDir: input?.projectDir,
      workspaceId: input?.workspaceId,
      hostId: input?.hostId,
      hostKey: input?.hostKey
    })
    if (!target) fail('invalid_params', 'no workspace or project is active')
    return gitLog({
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      limit: input?.limit
    })
  })

  orca.panels.handle('review.gitDiff', async (input) => {
    const target = await resolveTarget({
      sessionId: input?.sessionId,
      projectDir: input?.projectDir,
      workspaceId: input?.workspaceId,
      hostId: input?.hostId,
      hostKey: input?.hostKey
    })
    if (!target) fail('invalid_params', 'no workspace or project is active')
    const session = input?.sessionId ? sessions.get(input.sessionId) : undefined
    return gitDiff({
      projectDir: target.projectDir,
      transport: target.transport,
      workspace: target.workspace,
      baseRev: input?.baseRev ?? 'HEAD',
      targetRev: input?.targetRev ?? 'WORKTREE',
      file: input?.file,
      overlays: session?.build.overlays
    })
  })

  orca.panels.handle('review.startLatexDiffPdf', async (input) => {
    const session = sessionOf(input?.sessionId)
    const build = session.build
    const texBinDir = await setting('texBinDir', '')
    return diffJobs.start({
      projectDir: build.projectDir,
      mainFile: build.root,
      engine: build.engine,
      transport: build.transport,
      workspace: build.workspace,
      baseRev: input?.baseRev ?? 'HEAD~1',
      targetRev: input?.targetRev ?? 'WORKTREE',
      overlays: build.overlays,
      extraTexBinDir: texBinDir
    })
  })

  orca.panels.handle('review.pollLatexDiffPdf', async (input, context) => {
    if (typeof input?.jobId !== 'string' || !input.jobId) fail('invalid_params', 'jobId is required')
    return diffJobs.poll(input.jobId, context?.signal)
  })

  orca.panels.handle('review.diffChunk', async (input) => {
    if (typeof input?.jobId !== 'string' || !input.jobId) fail('invalid_params', 'jobId is required')
    if (!Number.isInteger(input?.index)) fail('invalid_params', 'index must be an integer')
    return diffJobs.chunk(input.jobId, input.index)
  })

  orca.panels.handle('review.overleafStatus', async (input) => {
    const target = await resolveTarget({
      sessionId: input?.sessionId,
      projectDir: input?.projectDir,
      workspaceId: input?.workspaceId,
      hostId: input?.hostId,
      hostKey: input?.hostKey
    })
    if (!target) fail('invalid_params', 'no workspace or project is active')
    return overleafStatus({ orca, projectDir: target.projectDir, transport: target.transport })
  })

  // ------------------------------------------------------------------ Commands, GitHub PR Polling, Orca settings & workspace events

  let ghPollTimer: ReturnType<typeof setInterval> | undefined

  function stopGhPollTimer(): void {
    if (ghPollTimer) {
      clearInterval(ghPollTimer)
      ghPollTimer = undefined
    }
  }

  async function refreshGhPollTimer(): Promise<void> {
    stopGhPollTimer()
    if (disposed || sessions.size === 0) return
    const enabled = await setting('githubSync', true)
    if (disposed || sessions.size === 0 || !enabled) return
    const rawSec = await setting('githubPollSeconds', 60)
    if (disposed || sessions.size === 0) return
    const sec = Math.max(30, Math.min(3600, Number(rawSec) || 60))
    stopGhPollTimer()
    ghPollTimer = setInterval(() => {
      if (disposed || sessions.size === 0) {
        stopGhPollTimer()
        return
      }
      void (async () => {
        try {
          const visibleBuilds = [...builds.values()].filter((b) => isOnScreen(b))
          for (const build of visibleBuilds) {
            if (disposed) return
            const status = await detectCollabStatus({
              orca,
              projectDir: build.projectDir,
              transport: build.transport,
              workspace: build.workspace,
              refresh: false
            }).catch(() => null)
            if (!status || (status.provider !== 'github' && status.provider !== 'ghe')) continue
            const backend = createCollabBackend(build.projectDir, build.transport, build.workspace)
            const remote = status.sync?.remote || status.remotes[0]?.name || 'origin'
            const branch = status.branch || 'main'
            await backend.gitSync({ action: 'fetch', remote, branch }).catch(() => null)
            if (disposed) return
            await detectCollabStatus({
              orca,
              projectDir: build.projectDir,
              transport: build.transport,
              workspace: build.workspace,
              refresh: true,
              emit: true
            }).catch(() => null)
          }
        } catch {
          // Ignore background poll failures (including host shutdown `unavailable`).
        }
      })()
    }, sec * 1000)
    ghPollTimer.unref?.()
  }

  const commandSubs: Array<{ dispose(): void }> = []
  try {
    if (typeof orca.commands?.register === 'function') {
      commandSubs.push(
        orca.commands.register('lumen-tex.review.add', () => {
          const active = [...sessions.values()].find((s) => s.visible !== false) ?? [...sessions.values()][0]
          if (active) {
            try {
              orca.panels.post('review.changed', {
                hostKey: active.build.hostKey,
                workspaceId: active.build.workspaceId,
                projectDir: active.build.projectDir,
                reason: 'local'
              })
            } catch {
              // Ignore
            }
          }
        }),
        orca.commands.register('lumen-tex.focusStatus', () => {
          const active = [...sessions.values()].find((s) => s.visible !== false) ?? [...sessions.values()][0]
          if (active) changed(active.build)
        })
      )
    }
  } catch {
    // Commands registration may vary in test harnesses
  }

  const SAFE_TLMGR_PKG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/
  const REMOTE_TOOLS_TTL_MS = 60_000
  const remoteToolsCache = new Map<
    string,
    { at: number; tools: Record<string, string | null>; tex: { kind?: string; userWritable?: boolean } }
  >()

  orca.panels.handle('project.exportBundleStart', async (input) => {
    const target = await resolveTarget({
      sessionId: input?.sessionId,
      projectDir: input?.projectDir,
      workspaceId: input?.workspaceId,
      hostId: input?.hostId,
      hostKey: input?.hostKey
    })
    if (!target) fail('invalid_params', 'no workspace or project is active')
    const session = input?.sessionId ? sessions.get(input.sessionId) : undefined
    const build =
      session?.build ??
      [...builds.values()].find(
        (b) => b.hostKey === target.hostKey && (b.projectDir === target.projectDir || b.rootDir === target.rootDir)
      ) ??
      null
    if (!build) fail('invalid_params', 'no active project build found for bundle export')
    return exportProjectBundle({
      projectDir: build.projectDir,
      outDir: build.outDir,
      outSetting: build.outSetting,
      hostKey: build.hostKey,
      rootFile: build.root,
      overlays: build.overlays,
      transport: target.transport,
      workspace: target.workspace,
      stripComments: input?.stripComments,
      excludeUnused: input?.excludeUnused,
      includeBbl: input?.includeBbl
    })
  })

  orca.panels.handle('project.exportBundleChunk', async (input) => {
    const exportId = typeof input?.exportId === 'string' ? input.exportId : ''
    const index = Number(input?.index)
    if (!exportId || !Number.isInteger(index) || index < 0) {
      fail('invalid_params', 'exportId and non-negative integer index are required')
    }
    return readBundleExportChunk(exportId, index)
  })

  orca.panels.handle('tex.installPackage', async (input) => {
    const pkg = typeof input?.package === 'string' ? input.package.trim() : ''
    if (!SAFE_TLMGR_PKG_RE.test(pkg)) {
      fail('invalid_params', 'invalid TeX package name')
    }
    const command = `tlmgr install -- ${pkg}`
    const target = await resolveTarget({
      sessionId: input?.sessionId,
      projectDir: input?.projectDir,
      workspaceId: input?.workspaceId,
      hostId: input?.hostId,
      hostKey: input?.hostKey
    })
    if (!target) {
      fail('invalid_params', 'no workspace or project is active')
    }
    let effectiveTools: { tools: Record<string, string | null>; tex: { kind?: string; userWritable?: boolean } } | null =
      target.transport.kind !== 'ssh' ? toolInfo : null
    if (target.transport.kind === 'ssh' && target.transport.execHelper) {
      const cacheKey = target.hostKey || 'ssh'
      const cached = remoteToolsCache.get(cacheKey)
      if (cached && Date.now() - cached.at < REMOTE_TOOLS_TTL_MS) {
        effectiveTools = cached
      } else {
        const extraTexBinDir = await setting('texBinDir', '')
        const probed = await target.transport
          .execHelper<{
            ok?: boolean
            tools?: Record<string, string | null>
            tex?: { kind?: string; userWritable?: boolean }
          }>(
            'probe_tools' as Parameters<NonNullable<CompileTransport['execHelper']>>[0],
            {
              workspaceRoot: target.projectDir,
              ...(extraTexBinDir ? { extraTexBinDir } : {})
            },
            { workspace: target.workspace }
          )
          .catch(() => null)
        if (probed && probed.ok !== false && probed.tools && probed.tex) {
          effectiveTools = { tools: probed.tools, tex: probed.tex }
          remoteToolsCache.set(cacheKey, { at: Date.now(), ...effectiveTools })
        }
      }
    }
    if (effectiveTools) {
      if (effectiveTools.tex.kind === 'miktex') {
        return {
          ok: false,
          message: `MiKTeX detected (tlmgr unavailable). Run \`mpm --install=${pkg}\` or install via MiKTeX Console.`
        }
      }
      if (effectiveTools.tex.kind === 'nix') {
        return {
          ok: false,
          message: `Nix TeX distribution is immutable; add \`${pkg}\` to your texlive.withPackages set instead of running tlmgr.`
        }
      }
      if (!effectiveTools.tools.tlmgr) {
        return {
          ok: false,
          message: `\`tlmgr\` was not found on PATH; install \`${pkg}\` via your TeX/system package manager or TinyTeX.`
        }
      }
    }
    const workspaceId = target.workspaceId
    if (!workspaceId) {
      return {
        ok: false,
        message: `Open a workspace to run \`${command}\` automatically, or run it manually.`
      }
    }
    const parsedWs = parseEnvironmentWorkspaceId(workspaceId)
    const envId = target.workspace?.remote?.environmentId ?? target.workspace?.environmentId ?? parsedWs.environmentId
    const sudoNote =
      effectiveTools?.tex.userWritable === false
        ? ` (Note: TeX distribution is not user-writable; you may need \`sudo ${command}\`.)`
        : ''
    if (envId) {
      const selector = worktreeSelectorForWorkspace(parsedWs.worktreeId, target.projectDir)
      if (!selector) {
        return {
          ok: false,
          message: `Open a workspace to run \`${command}\` automatically, or run it manually.`
        }
      }
      const createdRaw = (await execOrcaCliRaw(
        ['terminal', 'create', '--environment', envId, '--worktree', selector, '--title', `tlmgr install ${pkg}`, '--command', command],
        { timeoutMs: 25_000 }
      )) as { terminal?: { handle?: string }; terminalId?: string } | null
      const terminalId = createdRaw?.terminal?.handle ?? createdRaw?.terminalId ?? ''
      return {
        ok: true,
        ...(terminalId ? { terminalId } : {}),
        message: `${command}${sudoNote}`
      }
    }
    if (!orca.host.has('terminal.create')) {
      return {
        ok: false,
        message: `Host does not support creating terminals; run \`${command}\` manually.`
      }
    }
    const res = await orca.host.call('terminal.create', {
      workspaceId: parsedWs.worktreeId ?? workspaceId,
      title: `tlmgr install ${pkg}`,
      command
    })
    return {
      ok: true,
      terminalId: res.terminalId,
      message: `${command}${sudoNote}`
    }
  })

  const settingsSub = orca.settings.onDidChange(async ({ key }) => {
    try {
      const transportSettings = await readTransportSettings()
      if (key === 'texBinDir' || key === 'remoteCompile' || key === 'remoteHostMap') {
        if (key === 'texBinDir') toolInfo = await detectTools(transportSettings.texBinDir)
        remoteToolsCache.clear()
      }
      if (key === 'githubSync' || key === 'githubPollSeconds') {
        void refreshGhPollTimer()
      }
      for (const build of builds.values()) {
        if ('settings' in build.transport) {
          ;(build.transport as SshTransport).settings = transportSettings
        }
        if ('extraTexBinDir' in build.transport) {
          ;(build.transport as { extraTexBinDir: string }).extraTexBinDir = transportSettings.texBinDir
        }
        if (key === 'outDir') {
          const outSetting = String(await setting('outDir', '')).trim()
          build.outSetting = outSetting
          build.outDir =
            build.transport.kind === 'ssh'
              ? outSetting
                ? path.posix.resolve(build.rootDir, outSetting)
                : `${build.cacheDir}/out`
              : outSetting
                ? path.resolve(build.rootDir, outSetting)
                : path.join(build.cacheDir, 'out')
          build.remoteStats.clear()
          build.remoteDiskTexts.clear()
          build.pdf = null
          build.result = null
          build.project = undefined
          build.synctexGzBytes = null
          build.remotePaths = null
          delete (build as { _synctexParsed?: unknown })._synctexParsed
          build.trigger = 'outDir changed'
          if (build.compiling) build.queued = true
          else scheduleBuild(build, 80)
        }
        if (key === 'engine') {
          build.engine = await build.transport.chooseEngine(build.root, await setting('engine', 'auto'))
        }
        if (key === 'draftMode') {
          build.trigger = 'draftMode changed'
          if (build.compiling) build.queued = true
          else scheduleBuild(build, 40)
        }
      }
    } catch (error) {
      orca.log(`settings.onDidChange handler error: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  const workspaceSubs: Array<{ dispose(): void }> = []
  try {
    workspaceSubs.push(
      orca.events.on('workspace.removed', (ev: { path?: string; workspaceId?: string; hostId?: string }) => {
        const removedPath = ev?.path ?? ''
        const removedWorkspaceId = ev?.workspaceId ?? null
        const removedHostKey = ev?.hostId ? normalizeHostKey(ev.hostId) : null
        for (const build of [...builds.values()]) {
          const matchesId = Boolean(removedWorkspaceId && workspaceIdMatches(build.workspaceId, removedWorkspaceId))
          const matchesPath = Boolean(removedPath && sameProjectDir(build, removedPath))
          const matchesHost = !removedHostKey || build.hostKey === removedHostKey
          if (matchesId || (matchesPath && matchesHost)) {
            invalidateCollabCache(hostKeyOf(build.workspace, build.transport), build.projectDir)
            dropBuild(build)
          }
        }
      })
    )
  } catch {
    // workspace.removed may not be subscribed if manifest excludes it
  }
  try {
    workspaceSubs.push(
      orca.events.on('workspace.created', () => {
        orca.log('workspace.created observed')
      })
    )
  } catch {
    // Ignore
  }
  try {
    workspaceSubs.push(
      orca.events.on('workspace.changed', (payload) => {
        const changedWorkspaceId = payload?.context?.workspaceId ?? ''
        for (const build of builds.values()) {
          if (!changedWorkspaceId || workspaceIdMatches(build.workspace?.id, changedWorkspaceId)) {
            invalidateCollabCache(hostKeyOf(build.workspace, build.transport), build.projectDir)
            void detectCollabStatus({
              orca,
              projectDir: build.projectDir,
              transport: build.transport,
              workspace: build.workspace,
              refresh: true,
              emit: true
            }).catch(() => {})
          }
        }
      })
    )
  } catch {
    // Ignore
  }
  try {
    workspaceSubs.push(
      orca.events.on('agent.status.changed', () => {
        for (const build of builds.values()) {
          void processAgentSuggestions(build)
        }
      })
    )
  } catch {
    // Ignore
  }

  activeDeactivate = () => {
    disposed = true
    clearInterval(cleanupTimer)
    chat?.dispose()
    stopGhPollTimer()
    try {
      settingsSub.dispose()
    } catch {
      // Ignore during shutdown
    }
    for (const sub of commandSubs) {
      try {
        sub.dispose()
      } catch {
        // Ignore during shutdown
      }
    }
    for (const sub of workspaceSubs) {
      try {
        sub.dispose()
      } catch {
        // Ignore during shutdown
      }
    }
    for (const build of [...builds.values()]) {
      try {
        dropBuild(build)
      } catch {
        // Ignore during shutdown
      }
    }
    sessions.clear()
    opening.clear()
    pendingJumps.clear()
    uploads.clear()
    uploadRecords.clear()
    agentRequestMeta.clear()
    remoteToolsCache.clear()
    clearBundleExports()
    try {
      const dj = diffJobs as unknown as {
        dispose?: () => void
        jobs?: Map<string, { waiters?: Set<() => void> }>
      }
      if (typeof dj.dispose === 'function') {
        dj.dispose()
      } else if (dj.jobs instanceof Map) {
        for (const job of dj.jobs.values()) {
          if (job?.waiters) {
            for (const w of job.waiters) {
              try {
                w()
              } catch {
                // Ignore
              }
            }
            job.waiters.clear()
          }
        }
        dj.jobs.clear()
      }
    } catch {
      // Ignore during shutdown
    }
    void Promise.resolve(syncStatusBar(orca, { visible: false })).catch(() => undefined)
  }
}

export function deactivate(): void {
  activeDeactivate?.()
  activeDeactivate = null
}
