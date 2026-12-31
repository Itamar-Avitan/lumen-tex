// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Itamar Avitan and Lumen TeX contributors.

/**
 * Canonical build snapshot identity, monotonic version filtering, and post-await
 * PDF-load freshness verification for Lumen TeX.
 */
import type { BuildSnapshot, Issue } from '../protocol'

export function buildIdentityKey(
  hostKey: string | null | undefined,
  workspaceId: string | null | undefined,
  root: string
): string {
  return `${hostKey || 'local'}\0${workspaceId ?? ''}\0${root}`
}

export interface BuildSyncDeps {
  hasPdfDocument: () => boolean
  setPdfEmpty: (title: string, subtitle?: string) => void
  setPdfStale: (stale: boolean, errorCount?: number) => void
  setToolbarBuildState: (snapshot: BuildSnapshot | null) => void
  setFocusBuildStatus: (status: BuildSnapshot['status'], label: string) => void
  setEditorDiagnostics: (issues: Issue[]) => void
  updateDiagnosticsDrawer: (data: {
    status: BuildSnapshot['status']
    issues: Issue[]
    requirements: NonNullable<BuildSnapshot['result']>['requirements']
    logTail: string
    durationMs: number
  }) => void
  openDiagnosticsDrawer: () => void
  /** When true, failed builds auto-open the Diagnostics drawer (default false so typing never blocks the user). */
  shouldAutoOpenDiagnostics?: () => boolean
  clearSyncForwardCache: () => void
  loadPdf: (rev: number, chunks: number) => Promise<boolean>
  onRefreshMetadata: () => Promise<void> | void
  messages: {
    compiling: string
    buildFailed: string
    remoteHost: (hostLabel: string) => string
  }
  onWarn?: (msg: string, err: unknown) => void
}

export interface BuildSyncController {
  handleSnapshot(snapshot: BuildSnapshot): Promise<void>
  getLastSnapshot(): BuildSnapshot | null
  getLastBuildVersion(): number
  getLastLoadedPdfRev(): number
  markLoadedPdfRev(rev: number): void
  getLastIssues(): Issue[]
  dismissErrors(): void
  isCurrentSnapshot(snapshot: BuildSnapshot): boolean
  resetSession(): void
  dispose(): void
  isDestroyed(): boolean
}

export function issueSignature(issues: readonly Issue[]): string {
  return issues
    .filter((i) => i.severity === 'error')
    .map((i) => `${i.file ?? ''}:${i.line ?? ''}:${i.message}`)
    .join('\n')
}

export function createBuildSyncController(deps: BuildSyncDeps): BuildSyncController {
  let lastBuildSnapshot: BuildSnapshot | null = null
  let lastBuildVersion = 0
  let lastBuildKey: string | null = null
  let lastLoadedPdfRev = 0
  let lastIssues: Issue[] = []
  let dismissedErrorSig: string | null = null
  let destroyed = false

  function isCurrentSnapshot(snapshot: BuildSnapshot): boolean {
    if (destroyed) return false
    const key = buildIdentityKey(snapshot.hostKey, snapshot.workspaceId, snapshot.root)
    return lastBuildKey === key && lastBuildVersion === snapshot.version
  }

  async function handleSnapshot(snapshot: BuildSnapshot): Promise<void> {
    if (destroyed) return
    const snapKey = buildIdentityKey(snapshot.hostKey, snapshot.workspaceId, snapshot.root)
    if (lastBuildKey === snapKey && snapshot.version < lastBuildVersion) {
      return
    }
    if (lastBuildKey !== snapKey) {
      lastLoadedPdfRev = 0
      dismissedErrorSig = null
    }
    lastBuildKey = snapKey
    lastBuildVersion = snapshot.version
    lastBuildSnapshot = snapshot
    deps.setToolbarBuildState(snapshot)
    deps.setFocusBuildStatus(snapshot.status, snapshot.status)

    if (snapshot.status === 'compiling') {
      if (!deps.hasPdfDocument()) {
        deps.setPdfEmpty(
          deps.messages.compiling,
          snapshot.isRemote ? deps.messages.remoteHost(snapshot.hostLabel ?? 'SSH') : ''
        )
      }
      return
    }

    const result = snapshot.result
    if (!result) {
      if (snapshot.status === 'failed') {
        deps.setPdfStale(true, 0)
        if (!deps.hasPdfDocument()) {
          deps.setPdfEmpty(deps.messages.buildFailed, '')
        }
        if (deps.shouldAutoOpenDiagnostics?.() && dismissedErrorSig !== '') {
          deps.openDiagnosticsDrawer()
        }
      }
      return
    }

    lastIssues = result.issues ?? []
    deps.setEditorDiagnostics(lastIssues)
    deps.updateDiagnosticsDrawer({
      status: snapshot.status,
      issues: lastIssues,
      requirements: result.requirements,
      logTail: result.logTail,
      durationMs: result.durationMs
    })

    const failed = snapshot.status === 'failed' || !result.produced
    const errorCount = lastIssues.filter((i) => i.severity === 'error').length

    if (!failed && snapshot.rev > 0 && snapshot.rev !== lastLoadedPdfRev && snapshot.chunks > 0) {
      try {
        deps.clearSyncForwardCache()
        const loaded = await deps.loadPdf(snapshot.rev, snapshot.chunks)
        if (loaded && isCurrentSnapshot(snapshot)) {
          lastLoadedPdfRev = snapshot.rev
        }
      } catch (err) {
        if ((err as { code?: string })?.code !== 'conflict') {
          deps.onWarn?.('Lumen TeX: failed to stream PDF chunks', err)
        }
      }
    }

    // Re-check destroyed & snapshot version/identity after awaited PDF streaming
    if (!isCurrentSnapshot(snapshot)) return

    deps.setPdfStale(failed, errorCount)

    if (failed && !deps.hasPdfDocument()) {
      deps.setPdfEmpty(deps.messages.buildFailed, lastIssues[0]?.message ?? '')
    }

    if (failed || errorCount > 0) {
      const sig = issueSignature(lastIssues)
      if (deps.shouldAutoOpenDiagnostics?.() && sig !== dismissedErrorSig) {
        deps.openDiagnosticsDrawer()
      }
    } else {
      dismissedErrorSig = null
    }

    void deps.onRefreshMetadata()
  }

  return {
    handleSnapshot,
    getLastSnapshot: () => lastBuildSnapshot,
    getLastBuildVersion: () => lastBuildVersion,
    getLastLoadedPdfRev: () => lastLoadedPdfRev,
    markLoadedPdfRev(rev) {
      if (rev > lastLoadedPdfRev) lastLoadedPdfRev = rev
    },
    getLastIssues: () => lastIssues,
    dismissErrors() {
      dismissedErrorSig = issueSignature(lastIssues)
    },
    isCurrentSnapshot,
    resetSession() {
      lastBuildSnapshot = null
      lastBuildVersion = 0
      lastBuildKey = null
      lastLoadedPdfRev = 0
      lastIssues = []
      dismissedErrorSig = null
    },
    dispose() {
      destroyed = true
    },
    isDestroyed: () => destroyed
  }
}
