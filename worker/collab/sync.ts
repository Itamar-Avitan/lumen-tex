// Git fetch, pull (ff-only / merge), push risk preflight (with TTL + Overleaf displacement heuristics), and push.
import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import type { CollabStatus, MergeConflictFile, MergePreview, MergeStrategy, PushPreflight } from '../../src/protocol'
import { readSecretSafe, SECRET_GIT_TOKEN } from '../review/overleaf'
import type { CompileTransport, WorkspaceEntry } from '../transport/index'
import { createCollabBackend } from './backend'
import { detectCollabStatus, hostKeyOf, invalidateCollabCache } from './detect'
import { computeOverleafExcludedTrackedFiles } from './ignore'
import { redact } from './redact'

const PREFLIGHT_TTL_MS = 2 * 60 * 1000

interface StoredPreflight {
  preflight: PushPreflight
  projectDir: string
  head: string | null
  remote: string
  branch: string
  localBranch: string
  isOverleaf: boolean
}

const preflightStore = new Map<string, StoredPreflight>()

function prunePreflights(): void {
  const now = Date.now()
  for (const [id, item] of preflightStore) {
    if (item.preflight.expiresAt <= now) preflightStore.delete(id)
  }
}

const MISSING_OVERLEAF_REMOTE_MSG =
  'No Overleaf Git remote configured. Add an Overleaf remote in Collaboration Setup, or switch mode to Auto/Git.'
const DETACHED_HEAD_MSG = 'Detached HEAD: checkout or create a branch before pulling/pushing'
const UNBORN_REPO_MSG = 'Repository has no commits yet. Create an initial commit first.'

interface ResolvedSyncTarget {
  remote: string | null
  localBranch: string | null
  detachedHead: boolean
  remoteBranch: string
  isOverleaf: boolean
  token?: string
  missingOverleafRemote?: boolean
}

async function resolveTargetRemoteAndToken(
  orca: OrcaWorkerApi,
  status: CollabStatus
): Promise<ResolvedSyncTarget> {
  const localBranch = status.branch ?? null
  const detachedHead = localBranch === null

  if (status.effective === 'overleaf') {
    const remote = status.overleaf?.remoteName || status.remotes.find((r) => r.kind === 'overleaf')?.name || null
    if (!remote) {
      return {
        remote: null,
        localBranch,
        detachedHead,
        remoteBranch: 'master',
        isOverleaf: true,
        missingOverleafRemote: true
      }
    }
    const remoteBranch = status.sync?.remote === remote ? status.sync.remoteBranch : 'master'
    const token = (await readSecretSafe(orca, SECRET_GIT_TOKEN)) ?? undefined
    return { remote, localBranch, detachedHead, remoteBranch, isOverleaf: true, token }
  }

  const remote =
    status.sync?.remote ||
    status.remotes.find((r) => r.isUpstream && r.kind !== 'overleaf')?.name ||
    status.remotes.find((r) => r.kind !== 'overleaf' && r.kind !== 'local-path')?.name ||
    status.remotes[0]?.name ||
    'origin'
  const remoteInfo = status.remotes.find((r) => r.name === remote)
  const isOverleaf = remoteInfo?.kind === 'overleaf'
  const remoteBranch =
    status.sync?.remote === remote ? status.sync.remoteBranch : isOverleaf ? 'master' : localBranch || 'main'
  const token = isOverleaf ? (await readSecretSafe(orca, SECRET_GIT_TOKEN)) ?? undefined : undefined
  return { remote, localBranch, detachedHead, remoteBranch, isOverleaf, token }
}

export async function collabFetch({
  orca,
  projectDir,
  transport,
  workspace
}: {
  orca: OrcaWorkerApi
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
}): Promise<CollabStatus> {
  const status = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true, emit: false })
  const backend = createCollabBackend(projectDir, transport, workspace)
  const { remote, localBranch, remoteBranch, isOverleaf, token, missingOverleafRemote } =
    await resolveTargetRemoteAndToken(orca, status)

  if (missingOverleafRemote || !remote) {
    return { ...status, readiness: 'needs-setup', message: MISSING_OVERLEAF_REMOTE_MSG }
  }
  if (isOverleaf && !token) {
    return { ...status, readiness: 'needs-setup', message: 'Overleaf Git token required.' }
  }

  const overleafExclude = isOverleaf ? await computeOverleafExcludedTrackedFiles(backend) : []
  const res = await backend.gitSync({
    action: 'fetch',
    remote,
    branch: localBranch || remoteBranch,
    targetBranch: remoteBranch,
    ...(overleafExclude.length > 0 ? { overleafExclude } : {}),
    ...(token ? { credential: { kind: 'askpass-token', token } } : {})
  })

  invalidateCollabCache(hostKeyOf(workspace, transport), projectDir)
  const updated = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true })
  if (!res.ok) {
    return {
      ...updated,
      readiness: 'degraded',
      message: redact(res.stderr || 'Git fetch failed', [token])
    }
  }
  if (updated.sync && (res.ahead !== undefined || res.behind !== undefined)) {
    return {
      ...updated,
      sync: {
        ...updated.sync,
        ahead: res.ahead ?? updated.sync.ahead,
        behind: res.behind ?? updated.sync.behind
      }
    }
  }
  return updated
}

export async function collabMergePreview({
  orca,
  projectDir,
  transport,
  workspace
}: {
  orca: OrcaWorkerApi
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
}): Promise<MergePreview> {
  const status = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true, emit: false })
  const backend = createCollabBackend(projectDir, transport, workspace)
  const { remote, localBranch, remoteBranch, isOverleaf, missingOverleafRemote } =
    await resolveTargetRemoteAndToken(orca, status)

  if (missingOverleafRemote || !remote) {
    return {
      remote: 'overleaf',
      remoteBranch: 'master',
      localBranch: localBranch ?? '(detached HEAD)',
      isOverleaf: true,
      ahead: 0,
      behind: 0,
      inMerge: Boolean(status.inMerge),
      localFiles: [],
      remoteFiles: [],
      overlappingFiles: [],
      dirtyOverlapFiles: [],
      dirtyOtherFiles: [],
      conflictFiles: [],
      blocked: MISSING_OVERLEAF_REMOTE_MSG
    }
  }

  const overleafExclude = isOverleaf ? await computeOverleafExcludedTrackedFiles(backend) : []
  const [counts, state] = await Promise.all([
    backend
      .gitSync({
        action: 'counts',
        remote,
        branch: localBranch || remoteBranch,
        targetBranch: remoteBranch,
        ...(overleafExclude.length > 0 ? { overleafExclude } : {})
      })
      .catch(() => ({ ok: false, code: -1, ahead: status.sync?.ahead ?? 0, behind: status.sync?.behind ?? 0 })),
    backend.gitMergeState
      ? backend
          .gitMergeState({
            remote,
            targetBranch: remoteBranch,
            ...(overleafExclude.length > 0 ? { overleafExclude } : {})
          })
          .catch(() => null)
      : Promise.resolve(null)
  ])

  return {
    remote,
    remoteBranch,
    localBranch: localBranch ?? '(detached HEAD)',
    isOverleaf,
    ahead: counts.ahead ?? status.sync?.ahead ?? 0,
    behind: counts.behind ?? status.sync?.behind ?? 0,
    inMerge: state?.inMerge ?? Boolean(status.inMerge),
    localFiles: state?.localFiles ?? [],
    remoteFiles: state?.remoteFiles ?? [],
    overlappingFiles: state?.overlappingFiles ?? [],
    dirtyOverlapFiles: state?.dirtyOverlapFiles ?? [],
    dirtyOtherFiles: state?.dirtyOtherFiles ?? [],
    conflictFiles: state?.conflictFiles ?? []
  }
}

export async function collabPull({
  orca,
  projectDir,
  transport,
  workspace,
  mode = 'ff-only',
  discardDirtyOverlap = false
}: {
  orca: OrcaWorkerApi
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  mode: 'ff-only' | MergeStrategy
  discardDirtyOverlap?: boolean
}): Promise<{
  ok: boolean
  diverged?: boolean
  dirtyOverlap?: string[]
  conflicts?: string[]
  conflictFiles?: MergeConflictFile[]
  message?: string
  status: CollabStatus
}> {
  const status = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true, emit: false })
  const backend = createCollabBackend(projectDir, transport, workspace)
  const { remote, localBranch, detachedHead, remoteBranch, isOverleaf, token, missingOverleafRemote } =
    await resolveTargetRemoteAndToken(orca, status)

  if (missingOverleafRemote || !remote) {
    return { ok: false, message: MISSING_OVERLEAF_REMOTE_MSG, status }
  }
  if (!status.head) {
    return { ok: false, message: UNBORN_REPO_MSG, status }
  }
  if (detachedHead || !localBranch) {
    return { ok: false, message: DETACHED_HEAD_MSG, status }
  }
  if (isOverleaf && !token) {
    return { ok: false, message: 'Overleaf Git token required.', status }
  }

  const isMergeMode = mode !== 'ff-only'
  const action = isMergeMode ? 'merge' : 'pull_ff'
  const strategy: 'default' | 'theirs' | 'ours' = mode === 'theirs' ? 'theirs' : mode === 'ours' ? 'ours' : 'default'
  const overleafExclude = isOverleaf ? await computeOverleafExcludedTrackedFiles(backend) : []
  let effectiveRemoteBranch = remoteBranch

  // For merge strategies, ensure the remote ref is fresh and compute any overlapping dirty files
  // if the user explicitly opted to replace them.
  let discardDirtyFiles: string[] | undefined
  if (isMergeMode) {
    const fetchRes = await backend.gitSync({
      action: 'fetch',
      remote,
      branch: localBranch,
      targetBranch: effectiveRemoteBranch,
      ...(overleafExclude.length > 0 ? { overleafExclude } : {}),
      ...(token ? { credential: { kind: 'askpass-token', token } } : {})
    })
    if (fetchRes.ok) {
      invalidateCollabCache(hostKeyOf(workspace, transport), projectDir)
      const fresh = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true, emit: false })
      if (fresh.sync?.remote === remote && fresh.sync.remoteBranch) {
        effectiveRemoteBranch = fresh.sync.remoteBranch
      }
    }
    if (discardDirtyOverlap && backend.gitMergeState) {
      const preState = await backend
        .gitMergeState({
          remote,
          targetBranch: effectiveRemoteBranch,
          ...(overleafExclude.length > 0 ? { overleafExclude } : {})
        })
        .catch(() => null)
      if (preState && preState.dirtyOverlapFiles.length > 0) {
        discardDirtyFiles = preState.dirtyOverlapFiles
      }
    }
  }

  let res = await backend.gitSync({
    action,
    remote,
    branch: localBranch,
    targetBranch: effectiveRemoteBranch,
    ...(overleafExclude.length > 0 ? { overleafExclude } : {}),
    ...(isMergeMode ? { strategy, ...(discardDirtyFiles ? { discardDirtyFiles } : {}) } : {}),
    ...(token ? { credential: { kind: 'askpass-token', token } } : {})
  })

  // If Overleaf uses a different default branch (e.g. `main` vs `master`) and this clone hasn't
  // fetched it yet, fetch once to discover the remote's actual branch and retry the pull.
  if (!res.ok && isOverleaf && /couldn't find remote ref/i.test(res.stderr || '')) {
    const fetchRes = await backend.gitSync({
      action: 'fetch',
      remote,
      branch: localBranch,
      targetBranch: effectiveRemoteBranch,
      ...(overleafExclude.length > 0 ? { overleafExclude } : {}),
      ...(token ? { credential: { kind: 'askpass-token', token } } : {})
    })
    if (fetchRes.ok) {
      invalidateCollabCache(hostKeyOf(workspace, transport), projectDir)
      const redetected = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true, emit: false })
      const discoveredBranch =
        redetected.sync?.remote === remote
          ? redetected.sync.remoteBranch
          : effectiveRemoteBranch === 'master'
            ? 'main'
            : 'master'
      if (discoveredBranch && discoveredBranch !== effectiveRemoteBranch) {
        effectiveRemoteBranch = discoveredBranch
        res = await backend.gitSync({
          action,
          remote,
          branch: localBranch,
          targetBranch: effectiveRemoteBranch,
          ...(overleafExclude.length > 0 ? { overleafExclude } : {}),
          ...(isMergeMode ? { strategy, ...(discardDirtyFiles ? { discardDirtyFiles } : {}) } : {}),
          ...(token ? { credential: { kind: 'askpass-token', token } } : {})
        })
      }
    }
  }

  invalidateCollabCache(hostKeyOf(workspace, transport), projectDir)
  const updated = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true })

  let errorMsg: string | undefined
  let diverged = false
  let dirtyOverlap: string[] | undefined
  let conflictFiles: MergeConflictFile[] | undefined

  if (!res.ok) {
    const rawStderr = res.stderr || ''
    if (
      mode === 'ff-only' &&
      /not possible to fast-forward|cannot fast-forward|diverging branches/i.test(rawStderr)
    ) {
      diverged = true
      errorMsg = 'Remote branch has diverged and cannot be fast-forwarded. Choose "Merge" to combine remote and local changes.'
    } else if (/would be overwritten by (?:merge|cherry-pick)/i.test(rawStderr)) {
      const state = backend.gitMergeState
        ? await backend
            .gitMergeState({
              remote,
              targetBranch: effectiveRemoteBranch,
              ...(overleafExclude.length > 0 ? { overleafExclude } : {})
            })
            .catch(() => null)
        : null
      dirtyOverlap = state?.dirtyOverlapFiles ?? []
      errorMsg =
        dirtyOverlap.length > 0
          ? `Uncommitted local edits in ${dirtyOverlap.join(', ')} overlap with ${remote}/${effectiveRemoteBranch}.`
          : 'Uncommitted local changes overlap with incoming remote changes.'
    } else if (res.conflicts && res.conflicts.length > 0) {
      const state = backend.gitMergeState
        ? await backend
            .gitMergeState({
              remote,
              targetBranch: effectiveRemoteBranch,
              ...(overleafExclude.length > 0 ? { overleafExclude } : {})
            })
            .catch(() => null)
        : null
      conflictFiles = state?.conflictFiles
      errorMsg = `Merge paused with conflicts in ${res.conflicts.length} file(s). Resolve conflicts to finish.`
    } else {
      errorMsg = redact(rawStderr || 'Git pull failed', [token])
    }
  }

  return {
    ok: res.ok,
    ...(diverged ? { diverged: true } : {}),
    ...(dirtyOverlap && dirtyOverlap.length > 0 ? { dirtyOverlap } : {}),
    ...(res.conflicts && res.conflicts.length > 0 ? { conflicts: res.conflicts } : {}),
    ...(conflictFiles && conflictFiles.length > 0 ? { conflictFiles } : {}),
    ...(errorMsg ? { message: errorMsg } : {}),
    status: updated
  }
}

export async function collabResolveMerge({
  orca,
  projectDir,
  transport,
  workspace,
  action,
  resolutions
}: {
  orca: OrcaWorkerApi
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  action: 'complete' | 'abort'
  resolutions?: Array<{ rel: string; text?: string; pick?: 'ours' | 'theirs' }>
}): Promise<{ ok: boolean; conflicts?: string[]; message?: string; status: CollabStatus }> {
  const backend = createCollabBackend(projectDir, transport, workspace)
  if (!backend.gitResolveMerge) {
    const status = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true })
    return { ok: false, message: 'Merge resolution is not supported on this backend.', status }
  }
  const res = await backend.gitResolveMerge({ action, resolutions })
  invalidateCollabCache(hostKeyOf(workspace, transport), projectDir)
  const updated = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true })
  return {
    ok: res.ok,
    ...(res.conflicts && res.conflicts.length > 0 ? { conflicts: res.conflicts } : {}),
    ...(!res.ok ? { message: res.stderr || (action === 'abort' ? 'Failed to abort merge.' : 'Failed to complete merge.') } : {}),
    status: updated
  }
}

export async function collabPushPreflight({
  orca,
  projectDir,
  transport,
  workspace
}: {
  orca: OrcaWorkerApi
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
}): Promise<PushPreflight> {
  prunePreflights()
  const status = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true, emit: false })
  const backend = createCollabBackend(projectDir, transport, workspace)
  const { remote, localBranch, detachedHead, remoteBranch, isOverleaf, missingOverleafRemote } =
    await resolveTargetRemoteAndToken(orca, status)

  if (missingOverleafRemote || !remote) {
    return {
      preflightId: randomUUID(),
      expiresAt: Date.now() + PREFLIGHT_TTL_MS,
      target: { remote: 'overleaf', branch: 'master', kind: 'overleaf' },
      commits: 0,
      behind: 0,
      files: [],
      risk: 'none',
      reasons: [],
      affectedExternalThreads: [],
      blocked: MISSING_OVERLEAF_REMOTE_MSG
    }
  }

  const targetKind =
    status.remotes.find((r) => r.name === remote)?.kind ?? (isOverleaf ? 'overleaf' : 'generic-network')

  if (!status.head || detachedHead || !localBranch) {
    const uncommitted = backend.gitWorkingChanges ? await backend.gitWorkingChanges().catch(() => []) : []
    return {
      preflightId: randomUUID(),
      expiresAt: Date.now() + PREFLIGHT_TTL_MS,
      target: { remote, branch: remoteBranch, kind: targetKind },
      commits: 0,
      behind: 0,
      files: [],
      risk: 'none',
      reasons: [],
      affectedExternalThreads: [],
      uncommitted,
      blocked: !status.head ? UNBORN_REPO_MSG : DETACHED_HEAD_MSG
    }
  }

  const overleafExclude = isOverleaf ? await computeOverleafExcludedTrackedFiles(backend) : []
  const overleafExcludedSet = new Set(overleafExclude)

  let [counts, uncommitted] = await Promise.all([
    backend
      .gitSync({
        action: 'counts',
        remote,
        branch: localBranch,
        targetBranch: remoteBranch,
        ...(overleafExclude.length > 0 ? { overleafExclude } : {})
      })
      .catch(() => ({
        ok: false,
        code: -1,
        ahead: status.sync?.ahead ?? 0,
        behind: status.sync?.behind ?? 0,
        remoteTipKnown: undefined as boolean | undefined
      })),
    backend.gitWorkingChanges ? backend.gitWorkingChanges().catch(() => []) : Promise.resolve([])
  ])

  let unfetchedOverleafTipMsg: string | undefined
  if (isOverleaf && overleafExclude.length > 0 && counts.remoteTipKnown === false) {
    const token = (await readSecretSafe(orca, SECRET_GIT_TOKEN)) ?? undefined
    if (token) {
      const fetchRes = await backend
        .gitSync({
          action: 'fetch',
          remote,
          branch: localBranch,
          targetBranch: remoteBranch,
          overleafExclude,
          credential: { kind: 'askpass-token', token }
        })
        .catch(() => null)
      if (fetchRes?.ok) {
        counts = await backend
          .gitSync({
            action: 'counts',
            remote,
            branch: localBranch,
            targetBranch: remoteBranch,
            overleafExclude
          })
          .catch(() => counts)
      }
    }
    if (counts.remoteTipKnown === false) {
      unfetchedOverleafTipMsg = `Remote tip for ${remote}/${remoteBranch} is not fetched yet. Fetch from Overleaf before pushing with .overleafignore.`
    }
  }

  const commits = counts.ahead ?? 0
  const behind = counts.behind ?? 0

  const remoteRef = `${remote}/${remoteBranch}`
  let diffStat: Awaited<ReturnType<typeof backend.gitDiffStat>> = { numstat: [], eol: [], hunks: [] }
  try {
    diffStat = await backend.gitDiffStat({
      base: remoteRef,
      target: 'HEAD',
      unified0: true
    })
  } catch {
    diffStat = { numstat: [], eol: [], hunks: [] }
  }

  const eolMap = new Map(diffStat.eol.map((e) => [e.rel, e.ratio]))
  const hunksByFile = new Map((diffStat.hunks ?? []).map((f) => [f.file, f]))

  const files: PushPreflight['files'] = []
  const reasons: string[] = []
  let risk: PushPreflight['risk'] = 'none'
  const affectedExternalThreads: PushPreflight['affectedExternalThreads'] = []

  const raiseRisk = (level: 'low' | 'high', reason: string) => {
    if (level === 'high') risk = 'high'
    else if (risk === 'none') risk = 'low'
    reasons.push(reason)
  }

  const nonBinaryRels = diffStat.numstat
    .filter((item) => !overleafExcludedSet.has(item.rel) && !item.binary)
    .map((item) => item.rel)
  const batchedLineCounts =
    nonBinaryRels.length > 0 && backend.gitCountLinesBatch
      ? await backend.gitCountLinesBatch({ rev: remoteRef, rels: nonBinaryRels }).catch(() => null)
      : null

  for (const item of diffStat.numstat) {
    if (overleafExcludedSet.has(item.rel)) continue
    const fileDiff = hunksByFile.get(item.rel)
    const eolRatio = eolMap.get(item.rel) ?? 0
    const eolChurn = eolRatio >= 0.3 && (item.added + item.deleted) > 0
    let remoteLineCount = item.deleted
    if (!item.binary) {
      if (batchedLineCounts && typeof batchedLineCounts[item.rel] === 'number') {
        remoteLineCount = Math.max(1, batchedLineCounts[item.rel])
      } else if (!batchedLineCounts) {
        const remoteShown = await backend.gitShowFile({ rev: remoteRef, rel: item.rel }).catch(() => null)
        if (remoteShown?.found) {
          remoteLineCount = Math.max(1, remoteShown.text.split(/\r?\n/).length)
        }
      }
    }
    const rewriteRatio = remoteLineCount > 0 ? item.deleted / remoteLineCount : 0
    files.push({
      rel: item.rel,
      added: item.added,
      deleted: item.deleted,
      rewriteRatio,
      eolChurn
    })

    if (fileDiff?.status === 'deleted') {
      raiseRisk('high', `File deleted: ${item.rel}`)
    } else if (item.deleted > 200) {
      raiseRisk('high', `${item.rel}: ${item.deleted} deleted/modified lines (> 200)`)
    } else if (rewriteRatio >= 0.4 && item.deleted > 0) {
      raiseRisk('high', `${item.rel}: ${(rewriteRatio * 100).toFixed(0)}% of remote lines modified/deleted`)
    } else if (eolChurn) {
      raiseRisk('high', `${item.rel}: whitespace/EOL churn on ${(eolRatio * 100).toFixed(0)}% of changed lines`)
    } else if (item.deleted > 0) {
      raiseRisk('low', `${item.rel}: ${item.deleted} lines deleted/modified`)
    }
  }

  const reviewExcludedFromOverleaf =
    overleafExcludedSet.size > 0 &&
    (overleafExclude.some(
      (p) => p === '.lumen-review' || p === '.lumen-review.json' || p.startsWith('.lumen-review/')
    ) ||
      !status.review.tracked)

  if (isOverleaf && status.review.tracked && !reviewExcludedFromOverleaf) {
    reasons.push('review files (.lumen-review/) are git-tracked and will appear in your Overleaf project (you can exclude them in Ignore rules → Overleaf only)')
  }

  const preflightId = randomUUID()

  const preflight: PushPreflight = {
    preflightId,
    expiresAt: Date.now() + PREFLIGHT_TTL_MS,
    target: { remote, branch: remoteBranch, kind: targetKind },
    commits,
    behind,
    files,
    risk,
    reasons,
    affectedExternalThreads,
    uncommitted,
    ...(overleafExclude.length > 0 ? { overleafExcluded: overleafExclude } : {}),
    ...(behind > 0
      ? { blocked: `Remote is ${behind} commit(s) ahead. Pull first.` }
      : unfetchedOverleafTipMsg
        ? { blocked: unfetchedOverleafTipMsg }
        : {})
  }

  preflightStore.set(preflightId, {
    preflight,
    projectDir,
    head: status.head,
    remote,
    branch: remoteBranch,
    localBranch,
    isOverleaf
  })

  return preflight
}

export async function collabPush({
  orca,
  projectDir,
  transport,
  workspace,
  preflightId,
  acknowledgeRisk = false
}: {
  orca: OrcaWorkerApi
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  preflightId: string
  acknowledgeRisk?: boolean
}): Promise<{ ok: boolean; message?: string; status: CollabStatus }> {
  prunePreflights()
  const stored = preflightStore.get(preflightId)
  const currentStatus = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true, emit: false })

  if (!stored || stored.projectDir !== projectDir || stored.preflight.expiresAt <= Date.now()) {
    throw Object.assign(new Error('conflict: push preflight expired or invalid; run preflight again'), {
      code: 'conflict'
    })
  }
  if (stored.head !== currentStatus.head) {
    throw Object.assign(new Error('conflict: HEAD changed since preflight; run preflight again'), {
      code: 'conflict'
    })
  }
  if (!currentStatus.head) {
    return {
      ok: false,
      message: UNBORN_REPO_MSG,
      status: currentStatus
    }
  }
  if (currentStatus.branch === null || !stored.localBranch) {
    return {
      ok: false,
      message: DETACHED_HEAD_MSG,
      status: currentStatus
    }
  }
  if (stored.preflight.blocked || stored.preflight.behind > 0) {
    return {
      ok: false,
      message: stored.preflight.blocked || 'Remote is ahead; pull first.',
      status: currentStatus
    }
  }
  if (stored.preflight.risk === 'high' && !acknowledgeRisk) {
    return {
      ok: false,
      message: 'High-risk push requires explicit acknowledgement.',
      status: currentStatus
    }
  }

  const token = stored.isOverleaf ? (await readSecretSafe(orca, SECRET_GIT_TOKEN)) ?? undefined : undefined
  if (stored.isOverleaf && !token) {
    return { ok: false, message: 'Overleaf Git token required.', status: currentStatus }
  }

  const backend = createCollabBackend(projectDir, transport, workspace)
  const overleafExclude = stored.isOverleaf ? await computeOverleafExcludedTrackedFiles(backend) : []
  const res = await backend.gitSync({
    action: 'push',
    remote: stored.remote,
    branch: stored.localBranch,
    targetBranch: stored.branch,
    ...(overleafExclude.length > 0 ? { overleafExclude } : {}),
    ...(token ? { credential: { kind: 'askpass-token', token } } : {})
  })

  if (res.ok) preflightStore.delete(preflightId)
  invalidateCollabCache(hostKeyOf(workspace, transport), projectDir)
  const updated = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true })

  return {
    ok: res.ok,
    ...(!res.ok ? { message: redact(res.stderr || 'Git push failed', [token]) } : {}),
    status: updated
  }
}

export async function collabCommitFiles({
  orca,
  projectDir,
  transport,
  workspace,
  paths,
  message
}: {
  orca: OrcaWorkerApi
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  paths: string[]
  message: string
}): Promise<{ ok: boolean; commit?: string; message?: string; status: CollabStatus }> {
  const backend = createCollabBackend(projectDir, transport, workspace)
  if (!backend.gitCommitFiles) {
    const status = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true })
    return { ok: false, message: 'Committing files is not supported on this backend.', status }
  }
  const res = await backend.gitCommitFiles({ paths, message })
  invalidateCollabCache(hostKeyOf(workspace, transport), projectDir)
  const updated = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true })
  return {
    ok: res.ok,
    ...(res.commit ? { commit: res.commit } : {}),
    ...(!res.ok ? { message: res.stderr || 'Git commit failed.' } : {}),
    status: updated
  }
}
