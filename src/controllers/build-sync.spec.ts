import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BuildSnapshot } from '../protocol'
import { buildIdentityKey, createBuildSyncController } from './build-sync'

function makeSnap(overrides: Partial<BuildSnapshot> = {}): BuildSnapshot {
  return {
    version: 1,
    rev: 1,
    root: '/paper/main.tex',
    rootDir: '/paper',
    projectDir: '/paper',
    name: 'main.tex',
    hostKey: 'local',
    workspaceId: 'ws-1',
    engine: 'pdflatex',
    isRemote: false,
    pdfSize: 1024,
    outDir: '/paper/build',
    upload: null,
    status: 'ok',
    chunks: 1,
    result: {
      ok: true,
      produced: true,
      usedLatexmk: false,
      usedPreamble: false,
      issues: [],
      requirements: [],
      logTail: '',
      durationMs: 100
    },
    ...overrides
  }
}

test('buildIdentityKey distinguishes identical root paths across hosts and workspaces', () => {
  assert.notEqual(buildIdentityKey('local', 'ws-1', '/paper'), buildIdentityKey('ssh-1', 'ws-1', '/paper'))
  assert.notEqual(buildIdentityKey('local', 'ws-1', '/paper'), buildIdentityKey('local', 'ws-2', '/paper'))
})

test('stale post-await loadPdf guard prevents superseded snapshot from mutating UI state', async () => {
  let pdfLoaded = false
  let staleCalls = 0
  let metadataRefreshes = 0
  let resolveSlowPdf!: (v: boolean) => void
  let callCount = 0

  const ctrl = createBuildSyncController({
    hasPdfDocument: () => pdfLoaded,
    setPdfEmpty: () => {},
    setPdfStale: () => {
      staleCalls += 1
    },
    setToolbarBuildState: () => {},
    setFocusBuildStatus: () => {},
    setEditorDiagnostics: () => {},
    updateDiagnosticsDrawer: () => {},
    openDiagnosticsDrawer: () => {},
    clearSyncForwardCache: () => {},
    loadPdf: async (rev) => {
      callCount += 1
      if (rev === 1) {
        return new Promise<boolean>((res) => {
          resolveSlowPdf = res
        })
      }
      pdfLoaded = true
      return true
    },
    onRefreshMetadata: () => {
      metadataRefreshes += 1
    },
    messages: {
      compiling: 'Compiling',
      buildFailed: 'Failed',
      remoteHost: (h) => h
    }
  })

  // Start build v1 (slow PDF stream)
  const p1 = ctrl.handleSnapshot(makeSnap({ version: 1, rev: 1 }))
  // Superseded immediately by build v2 on same host/workspace/root
  await ctrl.handleSnapshot(makeSnap({ version: 2, rev: 2 }))
  assert.equal(ctrl.getLastLoadedPdfRev(), 2)
  assert.equal(staleCalls, 1)
  assert.equal(metadataRefreshes, 1)

  // Now slow v1 finishes — it MUST NOT update staleCalls/metadataRefreshes or revert lastLoadedPdfRev!
  resolveSlowPdf(true)
  await p1
  assert.equal(callCount, 2)
  assert.equal(ctrl.getLastLoadedPdfRev(), 2)
  assert.equal(staleCalls, 1)
  assert.equal(metadataRefreshes, 1)
  ctrl.dispose()
})

test('monotonic version filter drops older snapshot on same identity, accepts lower version on different host', async () => {
  const seenVersions: number[] = []
  const ctrl = createBuildSyncController({
    hasPdfDocument: () => false,
    setPdfEmpty: () => {},
    setPdfStale: () => {},
    setToolbarBuildState: (s) => {
      if (s) seenVersions.push(s.version)
    },
    setFocusBuildStatus: () => {},
    setEditorDiagnostics: () => {},
    updateDiagnosticsDrawer: () => {},
    openDiagnosticsDrawer: () => {},
    clearSyncForwardCache: () => {},
    loadPdf: async () => false,
    onRefreshMetadata: () => {},
    messages: { compiling: 'c', buildFailed: 'f', remoteHost: (h) => h }
  })

  await ctrl.handleSnapshot(makeSnap({ version: 5, chunks: 0 }))
  await ctrl.handleSnapshot(makeSnap({ version: 3, chunks: 0 })) // ignored stale on same host/ws/root
  assert.deepEqual(seenVersions, [5])

  // Different hostKey with version 1 MUST be accepted!
  await ctrl.handleSnapshot(makeSnap({ hostKey: 'ssh-remote', version: 1, chunks: 0 }))
  assert.deepEqual(seenVersions, [5, 1])
  ctrl.dispose()
})
