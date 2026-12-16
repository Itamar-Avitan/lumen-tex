// Transport-agnostic ignore-rule manager (.gitignore, .git/info/exclude, .overleafignore).
import type { OrcaWorkerApi } from 'orca/worker'
import {
  extractActivePatterns,
  matchIgnorePatterns,
  parseIgnoreFile,
  serializeIgnoreFile,
  type IgnoreScope
} from '../../src/ignore-rules'
import type { CollabStatus, IgnoreManagerState, IgnoreScopeState } from '../../src/protocol'
import type { CompileTransport, WorkspaceEntry } from '../transport/index'
import { createCollabBackend, type CollabBackend, type GitIgnoreReadResult } from './backend'
import { detectCollabStatus, hostKeyOf, invalidateCollabCache } from './detect'

function emptyScope(scope: IgnoreScope): IgnoreScopeState {
  return {
    scope,
    exists: false,
    enabledPresetIds: [],
    customPatterns: [],
    stillTrackedFiles: [],
    excludedTrackedFiles: []
  }
}

export function buildIgnoreManagerState(
  raw: GitIgnoreReadResult,
  hasOverleaf: boolean
): IgnoreManagerState {
  if (!raw.isGitRepo) {
    return {
      isGitRepo: false,
      hasOverleaf,
      scopes: {
        gitignore: emptyScope('gitignore'),
        local: emptyScope('local'),
        overleaf: emptyScope('overleaf')
      },
      entries: []
    }
  }

  const trackedSet = new Set(raw.trackedFiles)
  const uncommittedSet = new Set(raw.uncommittedFiles)

  const makeScope = (scope: IgnoreScope, file: { exists: boolean; text: string }): IgnoreScopeState => {
    const parsed = parseIgnoreFile(file.text)
    const activePatterns = extractActivePatterns(file.text)
    const matchedTracked =
      activePatterns.length > 0
        ? raw.trackedFiles.filter((rel) => matchIgnorePatterns(rel, activePatterns))
        : []
    return {
      scope,
      exists: file.exists,
      enabledPresetIds: parsed.enabledPresetIds,
      customPatterns: parsed.customPatterns,
      stillTrackedFiles: scope === 'overleaf' ? [] : matchedTracked,
      excludedTrackedFiles: scope === 'overleaf' ? matchedTracked : []
    }
  }

  // Build project file & folder entries for the Ignore Manager picker
  const dirSet = new Set<string>()
  const fileSet = new Set<string>()
  for (const rel of [...raw.trackedFiles, ...raw.untrackedFiles, ...raw.uncommittedFiles]) {
    if (!rel) continue
    fileSet.add(rel)
    const parts = rel.split('/')
    for (let i = 1; i < parts.length; i += 1) {
      dirSet.add(`${parts.slice(0, i).join('/')}/`)
    }
  }
  for (const d of raw.extraDirs ?? []) {
    if (d) dirSet.add(d.endsWith('/') ? d : `${d}/`)
  }

  const entries: IgnoreManagerState['entries'] = []
  for (const dir of [...dirSet].sort()) {
    const prefix = dir
    const hasTracked = raw.trackedFiles.some((f) => f.startsWith(prefix))
    const hasUncommitted = raw.uncommittedFiles.some((f) => f.startsWith(prefix))
    entries.push({ path: dir, isDir: true, tracked: hasTracked, uncommitted: hasUncommitted })
  }
  for (const file of [...fileSet].sort()) {
    entries.push({
      path: file,
      isDir: false,
      tracked: trackedSet.has(file),
      uncommitted: uncommittedSet.has(file)
    })
  }

  return {
    isGitRepo: true,
    hasOverleaf,
    scopes: {
      gitignore: makeScope('gitignore', raw.gitignore),
      local: makeScope('local', raw.local),
      overleaf: makeScope('overleaf', raw.overleaf)
    },
    entries
  }
}

/**
 * Compute the exact list of tracked files in HEAD that should be omitted when pushing to Overleaf
 * based on `.overleafignore`. Always excludes `.overleafignore` itself when any rule is active.
 */
export async function computeOverleafExcludedTrackedFiles(backend: CollabBackend): Promise<string[]> {
  if (!backend.gitIgnoreRead) return []
  const raw = await backend.gitIgnoreRead().catch(() => null)
  if (!raw || !raw.isGitRepo || !raw.overleaf.exists) return []
  const patterns = extractActivePatterns(raw.overleaf.text)
  if (patterns.length === 0) return []
  const excluded = new Set<string>()
  for (const rel of raw.trackedFiles) {
    if (rel === '.overleafignore' || matchIgnorePatterns(rel, patterns)) {
      excluded.add(rel)
    }
  }
  return [...excluded].sort()
}

export async function collabIgnoreGet({
  orca,
  projectDir,
  transport,
  workspace
}: {
  orca: OrcaWorkerApi
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
}): Promise<IgnoreManagerState> {
  const [status, backend] = await Promise.all([
    detectCollabStatus({ orca, projectDir, transport, workspace, emit: false }),
    Promise.resolve(createCollabBackend(projectDir, transport, workspace))
  ])
  const hasOverleaf = status.effective === 'overleaf' || Boolean(status.overleaf?.remoteName || status.overleaf?.projectId)
  if (!backend.gitIgnoreRead) {
    return buildIgnoreManagerState(
      {
        isGitRepo: false,
        gitignore: { exists: false, text: '' },
        local: { exists: false, text: '' },
        overleaf: { exists: false, text: '' },
        trackedFiles: [],
        untrackedFiles: [],
        uncommittedFiles: []
      },
      hasOverleaf
    )
  }
  const raw = await backend.gitIgnoreRead()
  return buildIgnoreManagerState(raw, hasOverleaf)
}

export async function collabIgnoreSave({
  orca,
  projectDir,
  transport,
  workspace,
  scope,
  enabledPresetIds,
  customPatterns
}: {
  orca: OrcaWorkerApi
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  scope: IgnoreScope
  enabledPresetIds: string[]
  customPatterns: string[]
}): Promise<{ ok: boolean; message?: string; state: IgnoreManagerState; status: CollabStatus }> {
  const backend = createCollabBackend(projectDir, transport, workspace)
  if (!backend.gitIgnoreRead || !backend.gitIgnoreWrite) {
    const status = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true })
    const state = await collabIgnoreGet({ orca, projectDir, transport, workspace })
    return { ok: false, message: 'Ignore management is not supported on this backend.', state, status }
  }
  const existing = await backend.gitIgnoreRead()
  const existingText =
    scope === 'gitignore'
      ? existing.gitignore.text
      : scope === 'local'
        ? existing.local.text
        : existing.overleaf.text
  const nextText = serializeIgnoreFile(existingText, enabledPresetIds, customPatterns)
  const writeRes = await backend.gitIgnoreWrite({ scope, text: nextText })
  invalidateCollabCache(hostKeyOf(workspace, transport), projectDir)
  const status = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true })
  const state = await collabIgnoreGet({ orca, projectDir, transport, workspace })
  return {
    ok: writeRes.ok,
    ...(!writeRes.ok ? { message: writeRes.stderr || 'Failed to save ignore rules.' } : {}),
    state,
    status
  }
}

export async function collabIgnoreUntrack({
  orca,
  projectDir,
  transport,
  workspace,
  paths
}: {
  orca: OrcaWorkerApi
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  paths: string[]
}): Promise<{ ok: boolean; message?: string; state: IgnoreManagerState; status: CollabStatus }> {
  const backend = createCollabBackend(projectDir, transport, workspace)
  if (!backend.gitUntrackPaths) {
    const status = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true })
    const state = await collabIgnoreGet({ orca, projectDir, transport, workspace })
    return { ok: false, message: 'Untracking files is not supported on this backend.', state, status }
  }
  const res = await backend.gitUntrackPaths({ paths })
  invalidateCollabCache(hostKeyOf(workspace, transport), projectDir)
  const status = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true })
  const state = await collabIgnoreGet({ orca, projectDir, transport, workspace })
  return {
    ok: res.ok,
    ...(!res.ok ? { message: res.stderr || 'Failed to untrack paths from Git.' } : {}),
    state,
    status
  }
}
