// Git fetch, pull (ff-only / merge), push risk preflight (with TTL + Overleaf displacement heuristics), and push.
import { randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import type { CollabStatus, PushPreflight } from '../../src/protocol'
import { readSecretSafe, SECRET_GIT_TOKEN } from '../review/overleaf'
import type { CompileTransport, WorkspaceEntry } from '../transport/index'
import { createCollabBackend } from './backend'
import { detectCollabStatus, hostKeyOf, invalidateCollabCache } from './detect'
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

async function resolveTargetRemoteAndToken(
  orca: OrcaWorkerApi,
  status: CollabStatus
): Promise<{ remote: string; localBranch: string; remoteBranch: string; isOverleaf: boolean; token?: string }> {
  const isOverleaf = status.effective === 'overleaf' || Boolean(status.overleaf?.remoteName)
  const remote = status.sync?.remote || status.overleaf?.remoteName || status.remotes[0]?.name || 'origin'
  const localBranch = status.branch || 'master'
  const remoteBranch = isOverleaf ? 'master' : status.sync?.remoteBranch || localBranch
  const token = isOverleaf ? (await readSecretSafe(orca, SECRET_GIT_TOKEN)) ?? undefined : undefined
  return { remote, localBranch, remoteBranch, isOverleaf, token }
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
  const { remote, localBranch, remoteBranch, isOverleaf, token } = await resolveTargetRemoteAndToken(orca, status)

  if (isOverleaf && !token) {
    return { ...status, readiness: 'needs-setup', message: 'Overleaf Git token required.' }
  }

  const res = await backend.gitSync({
    action: 'fetch',
    remote,
    branch: localBranch,
    targetBranch: remoteBranch,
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

export async function collabPull({
  orca,
  projectDir,
  transport,
  workspace,
  mode = 'ff-only'
}: {
  orca: OrcaWorkerApi
  projectDir: string
  transport: CompileTransport
  workspace?: WorkspaceEntry | null
  mode: 'ff-only' | 'merge'
}): Promise<{ ok: boolean; conflicts?: string[]; message?: string; status: CollabStatus }> {
  const status = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true, emit: false })
  const backend = createCollabBackend(projectDir, transport, workspace)
  const { remote, localBranch, remoteBranch, isOverleaf, token } = await resolveTargetRemoteAndToken(orca, status)

  if (isOverleaf && !token) {
    return { ok: false, message: 'Overleaf Git token required.', status }
  }

  const action = mode === 'merge' ? 'merge' : 'pull_ff'
  const res = await backend.gitSync({
    action,
    remote,
    branch: localBranch,
    targetBranch: remoteBranch,
    ...(token ? { credential: { kind: 'askpass-token', token } } : {})
  })

  invalidateCollabCache(hostKeyOf(workspace, transport), projectDir)
  const updated = await detectCollabStatus({ orca, projectDir, transport, workspace, refresh: true })

  let errorMsg: string | undefined
  if (!res.ok) {
    const rawStderr = res.stderr || ''
    if (
      mode === 'ff-only' &&
      /not possible to fast-forward|cannot fast-forward|diverging branches/i.test(rawStderr)
    ) {
      errorMsg = 'Remote branch has diverged and cannot be fast-forwarded. Choose "Merge" to combine remote and local changes.'
    } else {
      errorMsg = redact(rawStderr || 'Git pull failed', [token])
    }
  }

  return {
    ok: res.ok,
    ...(res.conflicts && res.conflicts.length > 0 ? { conflicts: res.conflicts } : {}),
    ...(errorMsg ? { message: errorMsg } : {}),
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
  const { remote, localBranch, remoteBranch, isOverleaf } = await resolveTargetRemoteAndToken(orca, status)

  const counts = await backend
    .gitSync({ action: 'counts', remote, branch: localBranch, targetBranch: remoteBranch })
    .catch(() => ({ ok: false, code: -1, ahead: status.sync?.ahead ?? 0, behind: status.sync?.behind ?? 0 }))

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

  for (const item of diffStat.numstat) {
    const fileDiff = hunksByFile.get(item.rel)
    const eolRatio = eolMap.get(item.rel) ?? 0
    const eolChurn = eolRatio >= 0.3 && (item.added + item.deleted) > 0
    let remoteLineCount = item.deleted
    if (!item.binary) {
      const remoteShown = await backend.gitShowFile({ rev: remoteRef, rel: item.rel }).catch(() => null)
      if (remoteShown?.found) {
        remoteLineCount = Math.max(1, remoteShown.text.split(/\r?\n/).length)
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

  if (isOverleaf && status.review.tracked) {
    reasons.push('review files (.lumen-review/) are git-tracked and will appear in your Overleaf project')
  }

  const preflightId = randomUUID()
  const targetKind =
    status.remotes.find((r) => r.name === remote)?.kind ?? (isOverleaf ? 'overleaf' : 'generic-network')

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
    ...(behind > 0 ? { blocked: `Remote is ${behind} commit(s) ahead. Pull first.` } : {})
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
  const res = await backend.gitSync({
    action: 'push',
    remote: stored.remote,
    branch: stored.localBranch,
    targetBranch: stored.branch,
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
