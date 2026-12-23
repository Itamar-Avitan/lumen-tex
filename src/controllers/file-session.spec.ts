import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EditorState } from '@codemirror/state'
import {
  canonicalProjectKey,
  createFileSessionController,
  draftStorageKey,
  legacyDraftStorageKey,
  venueOverrideStorageKey,
  type FileSessionStorage,
  type ProjectReadFileResult,
  type ProjectWriteFileResult
} from './file-session'
import { CONFLICT_OUTSIDE, mergeText } from '../merge'

function makeMemoryStorage(initial: Record<string, unknown> = {}): FileSessionStorage & {
  map: Map<string, unknown>
} {
  const map = new Map<string, unknown>(Object.entries(initial))
  return {
    map,
    async get(key) {
      return map.has(key) ? map.get(key) : undefined
    },
    async set(key, value) {
      map.set(key, value)
    },
    async delete(key) {
      map.delete(key)
    },
    async keys() {
      return [...map.keys()]
    }
  }
}

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('delayed saveActiveFile preserves dirty state and draft when user edits during writeFile await', async () => {
  const storage = makeMemoryStorage()
  let activeState = EditorState.create({ doc: 'Main tex' })
  const writeGate = deferred<ProjectWriteFileResult>()
  const readCalls: string[] = []
  const dirtyUpdates: Array<{ dirty: string[]; activeDirty: boolean; activeRel: string }> = []

  let writeStarted!: () => void
  const writeStartedP = new Promise<void>((res) => {
    writeStarted = res
  })

  const ctrl = createFileSessionController({
    storage,
    async readFile(_sid, rel): Promise<ProjectReadFileResult> {
      readCalls.push(rel)
      return { rel, text: 'Initial v0', sha256: 'sha-v0', size: 10, mtimeMs: 100 }
    },
    async writeFile() {
      writeStarted()
      return writeGate.promise
    },
    createSecondaryState: ({ text }) => EditorState.create({ doc: text }),
    getViewState: () => activeState,
    setViewState: (s) => {
      activeState = s
    },
    focusView: () => {},
    applyMergedToActiveView: (text) => {
      activeState = activeState.update({
        changes: { from: 0, to: activeState.doc.length, insert: text }
      }).state
    },
    applyMergedToBackgroundState: (s, text) =>
      s.update({ changes: { from: 0, to: s.doc.length, insert: text } }).state,
    flushPrimaryDocument: async () => {},
    onPrimaryChange: () => {},
    onDirtyChanged: (dirtyRels, activeDirty, activeRel) => {
      dirtyUpdates.push({ dirty: [...dirtyRels], activeDirty, activeRel })
    },
    onFileSwitched: () => {},
    onOverlaySyncNeeded: () => {},
    onAfterSecondarySave: async () => {},
    onToast: () => {},
    getEditableProjectRels: () => new Set(['main.tex', 'chapters/intro.tex']),
    messages: {
      fileMerged: (f) => `merged ${f}`,
      fileMergeConflict: (f) => `conflict ${f}`,
      saveFailed: (f, d) => `${f}: ${d}`
    },
    conflictMarker: CONFLICT_OUTSIDE,
    draftDebounceMs: 5
  })

  ctrl.setPrimaryState(activeState)
  ctrl.setLocation({
    sessionId: 'sess-1',
    hostId: 'local',
    workspaceId: 'ws-1',
    projectDir: '/paper',
    primaryRelPath: 'main.tex'
  })

  await ctrl.switchToFile('chapters/intro.tex')
  assert.equal(ctrl.getActiveRel(), 'chapters/intro.tex')

  // Edit v1
  activeState = activeState.update({ changes: { from: 0, to: activeState.doc.length, insert: 'Draft v1' } }).state
  ctrl.noteLocalEdit('chapters/intro.tex', () => activeState.doc.toString())
  assert.equal(ctrl.getSecondary('chapters/intro.tex')?.dirty, true)

  // Start saving Draft v1 (in-flight writeFile)
  const savePromise = ctrl.saveActiveFile()
  await writeStartedP

  // While save is awaiting, user types Draft v2
  activeState = activeState.update({ changes: { from: 0, to: activeState.doc.length, insert: 'Draft v2' } }).state
  ctrl.noteLocalEdit('chapters/intro.tex', () => activeState.doc.toString())

  // Now Draft v1 finishes saving on disk
  writeGate.resolve({ ok: true, rel: 'chapters/intro.tex', sha256: 'sha-v1', size: 8, mtimeMs: 200 })
  await savePromise

  const sec = ctrl.getSecondary('chapters/intro.tex')!
  assert.equal(sec.baseText, 'Draft v1')
  assert.equal(sec.baseSha256, 'sha-v1')
  // Dirty MUST remain true because live buffer is Draft v2 != Draft v1!
  assert.equal(sec.dirty, true)
  const draftKey = draftStorageKey('local', 'ws-1', '/paper', 'chapters/intro.tex')
  const stored = storage.map.get(draftKey) as { text: string } | undefined
  assert.equal(stored?.text, 'Draft v2')

  // Now if user reverts back to Draft v1 or saves Draft v2 without intervening edits, dirty clears & draft deletes
  const lastUpdate = dirtyUpdates[dirtyUpdates.length - 1]
  assert.equal(lastUpdate?.activeDirty, true)
  ctrl.dispose()
})

test('saveActiveFile 3-way merges res.text against edits made during writeFile await', async () => {
  const storage = makeMemoryStorage()
  let activeState = EditorState.create({ doc: 'Main' })
  const writeGate = deferred<ProjectWriteFileResult>()

  let writeStarted!: () => void
  const writeStartedP = new Promise<void>((res) => {
    writeStarted = res
  })

  const ctrl = createFileSessionController({
    storage,
    async readFile(_sid, rel) {
      return { rel, text: 'line1\nline2\nline3\n', sha256: 'sha-0', size: 18, mtimeMs: 100 }
    },
    async writeFile() {
      writeStarted()
      return writeGate.promise
    },
    createSecondaryState: ({ text }) => EditorState.create({ doc: text }),
    getViewState: () => activeState,
    setViewState: (s) => {
      activeState = s
    },
    focusView: () => {},
    applyMergedToActiveView: (text) => {
      activeState = activeState.update({
        changes: { from: 0, to: activeState.doc.length, insert: text }
      }).state
    },
    applyMergedToBackgroundState: (s, text) =>
      s.update({ changes: { from: 0, to: s.doc.length, insert: text } }).state,
    flushPrimaryDocument: async () => {},
    onPrimaryChange: () => {},
    onDirtyChanged: () => {},
    onFileSwitched: () => {},
    onOverlaySyncNeeded: () => {},
    onAfterSecondarySave: async () => {},
    onToast: () => {},
    getEditableProjectRels: () => new Set(['main.tex', 'sec.tex']),
    messages: {
      fileMerged: (f) => `merged ${f}`,
      fileMergeConflict: (f) => `conflict ${f}`,
      saveFailed: (f, d) => `${f}: ${d}`
    },
    conflictMarker: CONFLICT_OUTSIDE,
    draftDebounceMs: 5
  })

  ctrl.setPrimaryState(activeState)
  ctrl.setLocation({
    sessionId: 's1',
    hostId: 'local',
    workspaceId: 'w1',
    projectDir: '/p',
    primaryRelPath: 'main.tex'
  })
  await ctrl.switchToFile('sec.tex')

  // User edits line1 before saving
  const v1 = 'line1-userA\nline2\nline3\n'
  activeState = activeState.update({ changes: { from: 0, to: activeState.doc.length, insert: v1 } }).state
  ctrl.noteLocalEdit('sec.tex', () => activeState.doc.toString())

  const saveP = ctrl.saveActiveFile()
  await writeStartedP

  // While saving v1, user edits line3 locally -> v2
  const v2 = 'line1-userA\nline2\nline3-userB\n'
  activeState = activeState.update({ changes: { from: 0, to: activeState.doc.length, insert: v2 } }).state
  ctrl.noteLocalEdit('sec.tex', () => activeState.doc.toString())

  // Server responds with auto-merged res.text changing line2!
  const serverMerged = 'line1-userA\nline2-disk\nline3\n'
  writeGate.resolve({
    ok: true,
    rel: 'sec.tex',
    sha256: 'sha-srv',
    size: serverMerged.length,
    mtimeMs: 200,
    merged: true,
    text: serverMerged
  })
  await saveP

  const finalLive = activeState.doc.toString()
  assert.equal(finalLive, mergeText(v1, serverMerged, v2))
  assert.ok(finalLive.includes('line1-userA'))
  assert.ok(finalLive.includes('line2-disk'))
  assert.ok(finalLive.includes('line3-userB'))
  assert.equal(ctrl.getSecondary('sec.tex')?.dirty, true)
  ctrl.dispose()
})

test('rapid switchToFile(B) -> switchToFile(C) guards stale read of B and deduplicates reads', async () => {
  const storage = makeMemoryStorage()
  let activeState = EditorState.create({ doc: 'Primary A' })
  const gateB = deferred<ProjectReadFileResult>()
  const gateC = deferred<ProjectReadFileResult>()
  const readCounts = new Map<string, number>()

  const ctrl = createFileSessionController({
    storage,
    readFile(_sid, rel) {
      readCounts.set(rel, (readCounts.get(rel) ?? 0) + 1)
      if (rel === 'b.tex') return gateB.promise
      return gateC.promise
    },
    async writeFile(_sid, rel) {
      return { ok: true, rel, sha256: 'x', size: 1, mtimeMs: 1 }
    },
    createSecondaryState: ({ text }) => EditorState.create({ doc: text }),
    getViewState: () => activeState,
    setViewState: (s) => {
      activeState = s
    },
    focusView: () => {},
    applyMergedToActiveView: () => {},
    applyMergedToBackgroundState: (s) => s,
    flushPrimaryDocument: async () => {},
    onPrimaryChange: () => {},
    onDirtyChanged: () => {},
    onFileSwitched: () => {},
    onOverlaySyncNeeded: () => {},
    onAfterSecondarySave: async () => {},
    onToast: () => {},
    getEditableProjectRels: () => new Set(['a.tex', 'b.tex', 'c.tex']),
    messages: {
      fileMerged: (f) => f,
      fileMergeConflict: (f) => f,
      saveFailed: (f, d) => `${f}:${d}`
    },
    conflictMarker: CONFLICT_OUTSIDE
  })

  ctrl.setPrimaryState(activeState)
  ctrl.setLocation({
    sessionId: 's1',
    hostId: 'local',
    workspaceId: 'w1',
    projectDir: '/p',
    primaryRelPath: 'a.tex'
  })

  const pB1 = ctrl.switchToFile('b.tex')
  const pB2 = ctrl.switchToFile('b.tex') // deduplicates in-flight read!
  const pC = ctrl.switchToFile('c.tex')

  gateC.resolve({ rel: 'c.tex', text: 'File C', sha256: 'shaC', size: 6, mtimeMs: 2 })
  assert.equal(await pC, true)
  assert.equal(ctrl.getActiveRel(), 'c.tex')
  assert.equal(activeState.doc.toString(), 'File C')

  gateB.resolve({ rel: 'b.tex', text: 'File B', sha256: 'shaB', size: 6, mtimeMs: 1 })
  assert.equal(await pB1, false)
  assert.equal(await pB2, false)
  // Still on File C! B did NOT clobber C
  assert.equal(ctrl.getActiveRel(), 'c.tex')
  assert.equal(activeState.doc.toString(), 'File C')
  assert.equal(readCounts.get('b.tex'), 1)
  ctrl.dispose()
})

test('dual-host draftStorageKey isolation & local-only legacy draft migration', async () => {
  assert.notEqual(
    draftStorageKey('local', 'ws-1', '/work/paper', 'sec.tex'),
    draftStorageKey('ssh-cluster-1', 'ws-1', '/work/paper', 'sec.tex')
  )
  assert.notEqual(
    canonicalProjectKey('ssh-a', 'ws-1', '/work/paper'),
    canonicalProjectKey('ssh-b', 'ws-1', '/work/paper')
  )

  const legacyKey = legacyDraftStorageKey('/work/paper', 'sec.tex')
  const remoteStorage = makeMemoryStorage({
    [legacyKey]: { text: 'Legacy local draft', baseSha256: 'sha-0', updatedAt: 999 }
  })

  // Remote host MUST NOT read/migrate legacy key
  const remoteCtrl = createFileSessionController({
    storage: remoteStorage,
    async readFile(_sid, rel) {
      return { rel, text: 'Remote disk text', sha256: 'sha-0', size: 16, mtimeMs: 1 }
    },
    async writeFile(_sid, rel) {
      return { ok: true, rel, sha256: 'x', size: 1, mtimeMs: 1 }
    },
    createSecondaryState: ({ text }) => EditorState.create({ doc: text }),
    getViewState: () => EditorState.create({ doc: 'Main' }),
    setViewState: () => {},
    focusView: () => {},
    applyMergedToActiveView: () => {},
    applyMergedToBackgroundState: (s) => s,
    flushPrimaryDocument: async () => {},
    onPrimaryChange: () => {},
    onDirtyChanged: () => {},
    onFileSwitched: () => {},
    onOverlaySyncNeeded: () => {},
    onAfterSecondarySave: async () => {},
    onToast: () => {},
    getEditableProjectRels: () => new Set(['main.tex', 'sec.tex']),
    messages: { fileMerged: (f) => f, fileMergeConflict: (f) => f, saveFailed: (f, d) => `${f}:${d}` },
    conflictMarker: CONFLICT_OUTSIDE
  })
  remoteCtrl.setPrimaryState(EditorState.create({ doc: 'Main' }))
  remoteCtrl.setLocation({
    sessionId: 's-remote',
    hostId: 'ssh-remote-1',
    workspaceId: 'ws-1',
    projectDir: '/work/paper',
    primaryRelPath: 'main.tex'
  })
  await remoteCtrl.restoreSecondaryDrafts()
  assert.equal(remoteCtrl.getSecondary('sec.tex'), undefined)
  assert.ok(remoteStorage.map.has(legacyKey), 'legacy key untouched on remote host')
  remoteCtrl.dispose()

  // Local host DOES restore legacy key and migrates to canonical key on save/draft
  const localCtrl = createFileSessionController({
    storage: remoteStorage,
    async readFile(_sid, rel) {
      return { rel, text: 'Local disk text', sha256: 'sha-0', size: 15, mtimeMs: 1 }
    },
    async writeFile(_sid, rel) {
      return { ok: true, rel, sha256: 'x', size: 1, mtimeMs: 1 }
    },
    createSecondaryState: ({ text }) => EditorState.create({ doc: text }),
    getViewState: () => EditorState.create({ doc: 'Main' }),
    setViewState: () => {},
    focusView: () => {},
    applyMergedToActiveView: () => {},
    applyMergedToBackgroundState: (s) => s,
    flushPrimaryDocument: async () => {},
    onPrimaryChange: () => {},
    onDirtyChanged: () => {},
    onFileSwitched: () => {},
    onOverlaySyncNeeded: () => {},
    onAfterSecondarySave: async () => {},
    onToast: () => {},
    getEditableProjectRels: () => new Set(['main.tex', 'sec.tex']),
    messages: { fileMerged: (f) => f, fileMergeConflict: (f) => f, saveFailed: (f, d) => `${f}:${d}` },
    conflictMarker: CONFLICT_OUTSIDE
  })
  localCtrl.setPrimaryState(EditorState.create({ doc: 'Main' }))
  localCtrl.setLocation({
    sessionId: 's-local',
    hostId: 'local',
    workspaceId: 'ws-1',
    projectDir: '/work/paper',
    primaryRelPath: 'main.tex'
  })
  await localCtrl.restoreSecondaryDrafts()
  assert.equal(localCtrl.getSecondary('sec.tex')?.editorState.doc.toString(), 'Legacy local draft')
  assert.equal(localCtrl.getSecondary('sec.tex')?.dirty, true)
  localCtrl.dispose()
})

test('venueOverrideStorageKey isolates manual overrides by hostId + workspaceId + projectDir', () => {
  assert.equal(venueOverrideStorageKey('local', 'ws-1', ''), null)
  const kLocal = venueOverrideStorageKey('local', 'ws-1', '/paper')
  const kRemote = venueOverrideStorageKey('ssh-1', 'ws-1', '/paper')
  const kWs2 = venueOverrideStorageKey('local', 'ws-2', '/paper')
  assert.ok(kLocal && kRemote && kWs2)
  assert.notEqual(kLocal, kRemote)
  assert.notEqual(kLocal, kWs2)
})

test('re-selecting active file invalidates in-flight switchToFile and dispose suppresses save error toast', async () => {
  const storage = makeMemoryStorage()
  let activeState = EditorState.create({ doc: 'Primary A' })
  const gateB = deferred<ProjectReadFileResult>()
  const writeGate = deferred<ProjectWriteFileResult>()
  let writeStarted!: () => void
  const writeStartedP = new Promise<void>((res) => {
    writeStarted = res
  })
  const toasts: string[] = []

  const ctrl = createFileSessionController({
    storage,
    readFile(_sid, rel) {
      if (rel === 'b.tex') return gateB.promise
      return Promise.resolve({ rel, text: 'Sec C', sha256: 'shaC', size: 5, mtimeMs: 1 })
    },
    writeFile() {
      writeStarted()
      return writeGate.promise
    },
    createSecondaryState: ({ text }) => EditorState.create({ doc: text }),
    getViewState: () => activeState,
    setViewState: (s) => {
      activeState = s
    },
    focusView: () => {},
    applyMergedToActiveView: () => {},
    applyMergedToBackgroundState: (s) => s,
    flushPrimaryDocument: async () => {},
    onPrimaryChange: () => {},
    onDirtyChanged: () => {},
    onFileSwitched: () => {},
    onOverlaySyncNeeded: () => {},
    onAfterSecondarySave: async () => {},
    onToast: (m) => {
      toasts.push(m)
    },
    getEditableProjectRels: () => new Set(['a.tex', 'b.tex', 'c.tex']),
    messages: {
      fileMerged: (f) => f,
      fileMergeConflict: (f) => f,
      saveFailed: (f, d) => `${f}:${d}`
    },
    conflictMarker: CONFLICT_OUTSIDE
  })

  ctrl.setPrimaryState(activeState)
  ctrl.setLocation({
    sessionId: 's1',
    hostId: 'local',
    workspaceId: 'w1',
    projectDir: '/p',
    primaryRelPath: 'a.tex'
  })

  // Start switching to b.tex, then re-select currently active a.tex before b.tex resolves
  const pB = ctrl.switchToFile('b.tex')
  assert.equal(await ctrl.switchToFile('a.tex'), true)
  gateB.resolve({ rel: 'b.tex', text: 'File B', sha256: 'shaB', size: 6, mtimeMs: 1 })
  assert.equal(await pB, false)
  assert.equal(ctrl.getActiveRel(), 'a.tex')

  // Switch to c.tex, start save, dispose while writeFile is pending, then reject writeFile -> no toast
  assert.equal(await ctrl.switchToFile('c.tex'), true)
  activeState = activeState.update({ changes: { from: 0, to: activeState.doc.length, insert: 'Edited C' } }).state
  ctrl.noteLocalEdit('c.tex', () => activeState.doc.toString())
  const saveP = ctrl.saveActiveFile()
  await writeStartedP
  ctrl.dispose()
  writeGate.reject(new Error('network abort'))
  await saveP
  assert.deepEqual(toasts, [])
})

test('dispose() mid-await aborts in-flight switchToFile and saveActiveFile without throwing or mutating', async () => {
  const storage = makeMemoryStorage()
  let activeState = EditorState.create({ doc: 'Main' })
  const readGate = deferred<ProjectReadFileResult>()
  const writeGate = deferred<ProjectWriteFileResult>()
  let switchCallbacks = 0
  let afterSaveCallbacks = 0

  let writeStarted!: () => void
  const writeStartedP = new Promise<void>((res) => {
    writeStarted = res
  })

  const ctrl1 = createFileSessionController({
    storage,
    readFile: () => readGate.promise,
    writeFile: () => writeGate.promise,
    createSecondaryState: ({ text }) => EditorState.create({ doc: text }),
    getViewState: () => activeState,
    setViewState: (s) => {
      activeState = s
    },
    focusView: () => {},
    applyMergedToActiveView: () => {},
    applyMergedToBackgroundState: (s) => s,
    flushPrimaryDocument: async () => {},
    onPrimaryChange: () => {},
    onDirtyChanged: () => {},
    onFileSwitched: () => {
      switchCallbacks += 1
    },
    onOverlaySyncNeeded: () => {},
    onAfterSecondarySave: async () => {
      afterSaveCallbacks += 1
    },
    onToast: () => {},
    getEditableProjectRels: () => new Set(['main.tex', 'b.tex']),
    messages: { fileMerged: (f) => f, fileMergeConflict: (f) => f, saveFailed: (f, d) => `${f}:${d}` },
    conflictMarker: CONFLICT_OUTSIDE
  })
  ctrl1.setPrimaryState(activeState)
  ctrl1.setLocation({
    sessionId: 's1',
    hostId: 'local',
    workspaceId: 'w1',
    projectDir: '/p',
    primaryRelPath: 'main.tex'
  })

  const switchP = ctrl1.switchToFile('b.tex')
  ctrl1.dispose()
  readGate.resolve({ rel: 'b.tex', text: 'B text', sha256: 'shaB', size: 6, mtimeMs: 1 })
  assert.equal(await switchP, false)
  assert.equal(ctrl1.getActiveRel(), 'main.tex')
  assert.equal(activeState.doc.toString(), 'Main')
  assert.equal(switchCallbacks, 0)

  const ctrl2 = createFileSessionController({
    storage,
    readFile: async (_sid, rel) => ({ rel, text: 'B0', sha256: 'sha0', size: 2, mtimeMs: 1 }),
    writeFile: () => {
      writeStarted()
      return writeGate.promise
    },
    createSecondaryState: ({ text }) => EditorState.create({ doc: text }),
    getViewState: () => activeState,
    setViewState: (s) => {
      activeState = s
    },
    focusView: () => {},
    applyMergedToActiveView: () => {},
    applyMergedToBackgroundState: (s) => s,
    flushPrimaryDocument: async () => {},
    onPrimaryChange: () => {},
    onDirtyChanged: () => {},
    onFileSwitched: () => {},
    onOverlaySyncNeeded: () => {},
    onAfterSecondarySave: async () => {
      afterSaveCallbacks += 1
    },
    onToast: () => {},
    getEditableProjectRels: () => new Set(['main.tex', 'b.tex']),
    messages: { fileMerged: (f) => f, fileMergeConflict: (f) => f, saveFailed: (f, d) => `${f}:${d}` },
    conflictMarker: CONFLICT_OUTSIDE
  })
  ctrl2.setPrimaryState(activeState)
  ctrl2.setLocation({
    sessionId: 's2',
    hostId: 'local',
    workspaceId: 'w1',
    projectDir: '/p',
    primaryRelPath: 'main.tex'
  })
  await ctrl2.switchToFile('b.tex')
  activeState = activeState.update({ changes: { from: 0, to: activeState.doc.length, insert: 'B1' } }).state
  ctrl2.noteLocalEdit('b.tex', () => activeState.doc.toString())
  const saveP = ctrl2.saveActiveFile()
  await writeStartedP
  ctrl2.dispose()
  writeGate.resolve({ ok: true, rel: 'b.tex', sha256: 'sha1', size: 2, mtimeMs: 2 })
  await saveP
  assert.equal(ctrl2.getSecondary('b.tex')?.baseText, 'B0')
  assert.equal(ctrl2.getSecondary('b.tex')?.dirty, true)
  assert.equal(afterSaveCallbacks, 0)
  ctrl2.dispose()
})

function createReconcileTestHarness(opts: {
  initialFiles: Record<string, { text: string; sha256: string }>
  primaryRel?: string
}) {
  const storage = makeMemoryStorage()
  let activeState = EditorState.create({ doc: opts.initialFiles[opts.primaryRel ?? 'main.tex']?.text ?? 'Main' })
  const overlaySyncDelays: Array<number | undefined> = []
  const toasts: string[] = []
  const dirtyUpdates: Array<{ dirty: string[]; activeDirty: boolean; activeRel: string }> = []

  const ctrl = createFileSessionController({
    storage,
    async readFile(_sid, rel) {
      const f = opts.initialFiles[rel] ?? { text: '', sha256: 'sha-empty' }
      return { rel, text: f.text, sha256: f.sha256, size: f.text.length, mtimeMs: 100 }
    },
    async writeFile(_sid, rel) {
      return { ok: true, rel, sha256: 'sha-w', size: 1, mtimeMs: 200 }
    },
    createSecondaryState: ({ text }) => EditorState.create({ doc: text }),
    getViewState: () => activeState,
    setViewState: (s) => {
      activeState = s
    },
    focusView: () => {},
    applyMergedToActiveView: (text) => {
      activeState = activeState.update({
        changes: { from: 0, to: activeState.doc.length, insert: text }
      }).state
    },
    applyMergedToBackgroundState: (s, text) =>
      s.update({ changes: { from: 0, to: s.doc.length, insert: text } }).state,
    flushPrimaryDocument: async () => {},
    onPrimaryChange: () => {},
    onDirtyChanged: (dirtyRels, activeDirty, activeRel) => {
      dirtyUpdates.push({ dirty: [...dirtyRels], activeDirty, activeRel })
    },
    onFileSwitched: () => {},
    onOverlaySyncNeeded: (delayMs) => {
      overlaySyncDelays.push(delayMs)
    },
    onAfterSecondarySave: async () => {},
    onToast: (msg) => {
      toasts.push(msg)
    },
    getEditableProjectRels: () => new Set(Object.keys(opts.initialFiles)),
    messages: {
      fileMerged: (f) => `merged:${f}`,
      fileMergeConflict: (f) => `conflict:${f}`,
      saveFailed: (f, d) => `${f}:${d}`
    },
    conflictMarker: CONFLICT_OUTSIDE,
    draftDebounceMs: 5
  })

  ctrl.setPrimaryState(activeState)
  ctrl.setLocation({
    sessionId: 'sess-reconcile',
    hostId: 'local',
    workspaceId: 'ws-1',
    projectDir: '/paper',
    primaryRelPath: opts.primaryRel ?? 'main.tex'
  })

  return {
    ctrl,
    storage,
    overlaySyncDelays,
    toasts,
    dirtyUpdates,
    getActiveText: () => activeState.doc.toString(),
    setActiveText: (text: string) => {
      activeState = activeState.update({
        changes: { from: 0, to: activeState.doc.length, insert: text }
      }).state
    }
  }
}

for (const bibLocation of ['background', 'active'] as const) {
  test(`reconcileExternalFileUpdate merges Zotero additions into dirty ${bibLocation} .bib buffer and keeps draft`, async () => {
    const baseBib = [
      '@article{alpha2024,',
      '  title = {Alpha Paper},',
      '  year = {2024}',
      '}',
      '',
      '@article{beta2024,',
      '  title = {Beta Paper},',
      '  year = {2024}',
      '}',
      ''
    ].join('\n')
    const unsavedUserBib = [
      '@article{alpha2024,',
      '  title = {Alpha Paper (Edited Locally)},',
      '  year = {2024}',
      '}',
      '',
      '@article{beta2024,',
      '  title = {Beta Paper},',
      '  year = {2024}',
      '}',
      ''
    ].join('\n')
    const zoteroDiskBib = [
      baseBib.trimEnd(),
      '',
      '@article{zotero2026,',
      '  title = {Zotero Synced Entry},',
      '  year = {2026}',
      '}',
      ''
    ].join('\n')

    const h = createReconcileTestHarness({
      initialFiles: {
        'main.tex': { text: '\\documentclass{article}', sha256: 'sha-main' },
        'refs.bib': { text: baseBib, sha256: 'sha-bib-0' }
      }
    })

    // Open refs.bib and make an unsaved local edit
    assert.equal(await h.ctrl.switchToFile('refs.bib'), true)
    h.setActiveText(unsavedUserBib)
    h.ctrl.noteLocalEdit('refs.bib', h.getActiveText)
    if (bibLocation === 'background') {
      assert.equal(await h.ctrl.switchToFile('main.tex'), true)
    }

    h.overlaySyncDelays.length = 0
    h.toasts.length = 0

    // Zotero pick / collection sync writes zoteroDiskBib and triggers reconcileExternalFileUpdate
    h.ctrl.reconcileExternalFileUpdate('refs.bib', zoteroDiskBib, 'sha-bib-zotero')
    await new Promise((r) => setTimeout(r, 20))

    const sec = h.ctrl.getSecondary('refs.bib')!
    const liveBuf =
      bibLocation === 'active' ? h.getActiveText() : sec.editorState.doc.toString()

    assert.equal(liveBuf, mergeText(baseBib, zoteroDiskBib, unsavedUserBib))
    assert.ok(liveBuf.includes('Alpha Paper (Edited Locally)'), 'unsaved local edit preserved')
    assert.ok(liveBuf.includes('zotero2026'), 'new Zotero entry merged in')
    assert.equal(sec.baseText, zoteroDiskBib)
    assert.equal(sec.baseSha256, 'sha-bib-zotero')
    assert.equal(sec.dirty, true)
    assert.ok(sec.editGen >= 2)
    assert.deepEqual(h.overlaySyncDelays, [80])
    assert.deepEqual(h.toasts, ['merged:refs.bib'])

    const draftKey = draftStorageKey('local', 'ws-1', '/paper', 'refs.bib')
    const draft = h.storage.map.get(draftKey) as { text: string; baseSha256: string; baseText?: string } | undefined
    assert.equal(draft?.text, liveBuf)
    assert.equal(draft?.baseSha256, 'sha-bib-zotero')
    assert.equal(draft?.baseText, zoteroDiskBib)
    assert.equal(h.dirtyUpdates[h.dirtyUpdates.length - 1]?.dirty.includes('refs.bib'), true)
    h.ctrl.dispose()
  })
}

test('reconcileExternalFileUpdate updates clean secondary buffer without dirty/toast and marks conflicts on overlapping edits', async () => {
  const baseBib = '@article{k1,\n  title = {Original}\n}\n'
  const h = createReconcileTestHarness({
    initialFiles: {
      'main.tex': { text: 'Main', sha256: 'sha-m' },
      'refs.bib': { text: baseBib, sha256: 'sha-b0' }
    }
  })

  await h.ctrl.switchToFile('refs.bib')
  const draftKey = draftStorageKey('local', 'ws-1', '/paper', 'refs.bib')
  await h.storage.set(draftKey, { text: baseBib, baseSha256: 'sha-b0', updatedAt: 1 })

  // Clean buffer receives external Zotero update -> clean update, draft deleted, no toast
  const cleanNext = `${baseBib}\n@article{k2,\n  title = {Added}\n}\n`
  h.ctrl.reconcileExternalFileUpdate('refs.bib', cleanNext, 'sha-b1')
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(h.getActiveText(), cleanNext)
  assert.equal(h.ctrl.getSecondary('refs.bib')?.dirty, false)
  assert.equal(h.ctrl.getSecondary('refs.bib')?.baseSha256, 'sha-b1')
  assert.equal(h.storage.map.has(draftKey), false)
  assert.deepEqual(h.toasts, [])

  // Dirty overlapping edit -> conflict markers, dirty stays true, recovery draft kept, conflict toast emitted
  const mine = '@article{k1,\n  title = {Mine}\n}\n\n@article{k2,\n  title = {Added}\n}\n'
  const theirs = '@article{k1,\n  title = {External}\n}\n\n@article{k2,\n  title = {Added}\n}\n'
  h.setActiveText(mine)
  h.ctrl.noteLocalEdit('refs.bib', h.getActiveText)
  h.overlaySyncDelays.length = 0

  h.ctrl.reconcileExternalFileUpdate('refs.bib', theirs, 'sha-b2')
  await new Promise((r) => setTimeout(r, 15))

  const conflicted = h.getActiveText()
  assert.ok(conflicted.includes(CONFLICT_OUTSIDE))
  assert.ok(conflicted.includes('Mine'))
  assert.ok(conflicted.includes('External'))
  assert.equal(h.ctrl.getSecondary('refs.bib')?.dirty, true)
  assert.equal(h.ctrl.getSecondary('refs.bib')?.baseSha256, 'sha-b2')
  assert.deepEqual(h.overlaySyncDelays, [80])
  assert.deepEqual(h.toasts, ['conflict:refs.bib'])
  const savedDraft = h.storage.map.get(draftKey) as { text: string } | undefined
  assert.equal(savedDraft?.text, conflicted)
  h.ctrl.dispose()
})

test('reconcileExternalFileUpdate with { mode: "replace" } replaces dirty buffer cleanly for review.exportMarkup', async () => {
  const baseSec = 'Line A\nLine B\n'
  const dirtySec = 'Line A (unsaved)\nLine B\n'
  const exportedSec = 'Line A\\added{ markup}\nLine B\n'
  const h = createReconcileTestHarness({
    initialFiles: {
      'main.tex': { text: 'Main', sha256: 'sha-m' },
      'sec.tex': { text: baseSec, sha256: 'sha-s0' }
    }
  })

  await h.ctrl.switchToFile('sec.tex')
  h.setActiveText(dirtySec)
  h.ctrl.noteLocalEdit('sec.tex', h.getActiveText)
  await new Promise((r) => setTimeout(r, 20))
  await h.ctrl.switchToFile('main.tex')

  const draftKey = draftStorageKey('local', 'ws-1', '/paper', 'sec.tex')
  assert.equal(h.storage.map.has(draftKey), true)

  h.overlaySyncDelays.length = 0
  h.toasts.length = 0

  h.ctrl.reconcileExternalFileUpdate('sec.tex', exportedSec, 'sha-exported', { mode: 'replace' })
  await new Promise((r) => setTimeout(r, 15))

  const sec = h.ctrl.getSecondary('sec.tex')!
  assert.equal(sec.editorState.doc.toString(), exportedSec)
  assert.equal(sec.baseText, exportedSec)
  assert.equal(sec.baseSha256, 'sha-exported')
  assert.equal(sec.dirty, false)
  assert.equal(h.storage.map.has(draftKey), false)
  assert.deepEqual(h.toasts, [])
  assert.deepEqual(h.overlaySyncDelays, [])
  assert.equal(h.dirtyUpdates[h.dirtyUpdates.length - 1]?.dirty.includes('sec.tex'), false)

  // Also verify primary / unopened files are ignored without throwing
  h.ctrl.reconcileExternalFileUpdate('main.tex', 'Other', 'sha-x', { mode: 'replace' })
  h.ctrl.reconcileExternalFileUpdate('unopened.tex', 'Other', 'sha-y')
  assert.equal(h.getActiveText(), 'Main')
  h.ctrl.dispose()
})

test('handleEntryMoved snapshots active dirty secondary draft content and remaps keys; handleEntryDeleted switches back to primary', async () => {
  const h = createReconcileTestHarness({
    initialFiles: {
      'main.tex': { text: 'Main doc', sha256: 'sha-m' },
      'sections/intro.tex': { text: 'Intro base', sha256: 'sha-i' }
    }
  })

  await h.ctrl.switchToFile('sections/intro.tex')
  h.setActiveText('Intro dirty edit v1')
  h.ctrl.noteLocalEdit('sections/intro.tex', h.getActiveText)
  await new Promise((r) => setTimeout(r, 20))

  // Make a second live edit right before moving without switching away or waiting for debounce
  h.setActiveText('Intro dirty edit v2 LIVE')
  h.ctrl.noteLocalEdit('sections/intro.tex', h.getActiveText)

  const oldDraftKey = draftStorageKey('local', 'ws-1', '/paper', 'sections/intro.tex')
  const newDraftKey = draftStorageKey('local', 'ws-1', '/paper', 'chapters/intro.tex')
  assert.equal(h.storage.map.has(oldDraftKey), true)

  h.ctrl.handleEntryMoved('sections', 'chapters')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(h.ctrl.getActiveRel(), 'chapters/intro.tex')
  assert.equal(h.ctrl.getSecondary('sections/intro.tex'), undefined)
  assert.ok(h.ctrl.getSecondary('chapters/intro.tex'))
  assert.equal(h.storage.map.has(oldDraftKey), false)
  const movedDraft = h.storage.map.get(newDraftKey) as { text: string } | undefined
  assert.equal(movedDraft?.text, 'Intro dirty edit v2 LIVE')
  assert.equal(h.ctrl.getSecondary('chapters/intro.tex')?.editorState.doc.toString(), 'Intro dirty edit v2 LIVE')

  h.ctrl.handleEntryDeleted('chapters')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(h.ctrl.getActiveRel(), 'main.tex')
  assert.equal(h.getActiveText(), 'Main doc')
  assert.equal(h.ctrl.getSecondary('chapters/intro.tex'), undefined)
  assert.equal(h.storage.map.has(newDraftKey), false)
  h.ctrl.dispose()
})

test('handleEntryDeleted and handleEntryMoved invalidate deferred in-flight reads and draft restores', async () => {
  const storage = makeMemoryStorage()
  let activeState = EditorState.create({ doc: 'Primary doc' })
  const pendingReadA = deferred<ProjectReadFileResult>()
  const pendingReadB = deferred<ProjectReadFileResult>()
  const pendingRestore = deferred<ProjectReadFileResult>()
  let restoreReadStarted = false

  const draftRestoreKey = draftStorageKey('local', 'ws-1', '/paper', 'sections/restore.tex')
  storage.map.set(draftRestoreKey, {
    text: 'Unsaved restored edit',
    baseText: 'Old base',
    baseSha256: 'sha-r0',
    updatedAt: Date.now()
  })

  const ctrl = createFileSessionController({
    storage,
    readFile(_sid, rel) {
      if (rel === 'sections/del.tex') return pendingReadA.promise
      if (rel === 'sections/mov.tex') return pendingReadB.promise
      if (rel === 'sections/restore.tex') {
        restoreReadStarted = true
        return pendingRestore.promise
      }
      return Promise.resolve({ rel, text: 'other', sha256: 'x', size: 5, mtimeMs: 1 })
    },
    async writeFile(_sid, rel) {
      return { ok: true, rel, sha256: 'x', size: 1, mtimeMs: 1 }
    },
    createSecondaryState: ({ text }) => EditorState.create({ doc: text }),
    getViewState: () => activeState,
    setViewState: (s) => {
      activeState = s
    },
    focusView: () => {},
    applyMergedToActiveView: () => {},
    applyMergedToBackgroundState: (s) => s,
    flushPrimaryDocument: async () => {},
    onPrimaryChange: () => {},
    onDirtyChanged: () => {},
    onFileSwitched: () => {},
    onOverlaySyncNeeded: () => {},
    onAfterSecondarySave: async () => {},
    onToast: () => {},
    getEditableProjectRels: () =>
      new Set(['main.tex', 'sections/del.tex', 'sections/mov.tex', 'sections/restore.tex']),
    messages: {
      fileMerged: (f) => f,
      fileMergeConflict: (f) => f,
      saveFailed: (f, d) => `${f}:${d}`
    },
    conflictMarker: CONFLICT_OUTSIDE
  })

  ctrl.setPrimaryState(activeState)
  ctrl.setLocation({
    sessionId: 's1',
    hostId: 'local',
    workspaceId: 'ws-1',
    projectDir: '/paper',
    primaryRelPath: 'main.tex'
  })

  // 1. Delete while switchToFile read is pending -> must not reopen deleted path
  const pDel = ctrl.switchToFile('sections/del.tex')
  ctrl.handleEntryDeleted('sections/del.tex')
  pendingReadA.resolve({ rel: 'sections/del.tex', text: 'ghost', sha256: 'sha-g', size: 5, mtimeMs: 1 })
  assert.equal(await pDel, false)
  assert.equal(ctrl.getActiveRel(), 'main.tex')
  assert.equal(ctrl.getSecondary('sections/del.tex'), undefined)

  // 2. Move folder while switchToFile read is pending -> must not open stale pre-move path
  const pMov = ctrl.switchToFile('sections/mov.tex')
  ctrl.handleEntryMoved('sections', 'chapters')
  pendingReadB.resolve({ rel: 'sections/mov.tex', text: 'stale', sha256: 'sha-s', size: 5, mtimeMs: 1 })
  assert.equal(await pMov, false)
  assert.equal(ctrl.getActiveRel(), 'main.tex')
  assert.equal(ctrl.getSecondary('sections/mov.tex'), undefined)

  // 3. Delete while restoreSecondaryDrafts read is pending -> must not resurrect deleted file
  const pRestore = ctrl.restoreSecondaryDrafts()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(restoreReadStarted, true)
  ctrl.handleEntryDeleted('sections/restore.tex')
  pendingRestore.resolve({ rel: 'sections/restore.tex', text: 'Old base', sha256: 'sha-r0', size: 8, mtimeMs: 1 })
  await pRestore
  assert.equal(ctrl.getSecondary('sections/restore.tex'), undefined)
  ctrl.dispose()
})

test('restoreSecondaryDrafts skips a missing or malformed draft without aborting later valid drafts', async () => {
  const storage = makeMemoryStorage()
  let activeState = EditorState.create({ doc: 'Primary doc' })

  // Seed malformed draft FIRST, then a valid draft SECOND
  const brokenKey = draftStorageKey('local', 'ws-1', '/paper', 'sections/broken.tex')
  const validKey = draftStorageKey('local', 'ws-1', '/paper', 'sections/valid.tex')
  storage.map.set(brokenKey, { malformed: true })
  storage.map.set(validKey, {
    text: 'Recovered valid unsaved text',
    baseText: 'Disk text',
    baseSha256: 'sha-v0',
    updatedAt: Date.now()
  })

  const ctrl = createFileSessionController({
    storage,
    async readFile(_sid, rel) {
      return { rel, text: 'Disk text', sha256: 'sha-v0', size: 9, mtimeMs: 1 }
    },
    async writeFile(_sid, rel) {
      return { ok: true, rel, sha256: 'x', size: 1, mtimeMs: 1 }
    },
    createSecondaryState: ({ text }) => EditorState.create({ doc: text }),
    getViewState: () => activeState,
    setViewState: (s) => {
      activeState = s
    },
    focusView: () => {},
    applyMergedToActiveView: () => {},
    applyMergedToBackgroundState: (s) => s,
    flushPrimaryDocument: async () => {},
    onPrimaryChange: () => {},
    onDirtyChanged: () => {},
    onFileSwitched: () => {},
    onOverlaySyncNeeded: () => {},
    onAfterSecondarySave: async () => {},
    onToast: () => {},
    getEditableProjectRels: () => new Set(['main.tex', 'sections/broken.tex', 'sections/valid.tex']),
    messages: {
      fileMerged: (f) => f,
      fileMergeConflict: (f) => f,
      saveFailed: (f, d) => `${f}:${d}`
    },
    conflictMarker: CONFLICT_OUTSIDE
  })

  ctrl.setPrimaryState(activeState)
  ctrl.setLocation({
    sessionId: 's1',
    hostId: 'local',
    workspaceId: 'ws-1',
    projectDir: '/paper',
    primaryRelPath: 'main.tex'
  })

  await ctrl.restoreSecondaryDrafts()
  assert.equal(ctrl.getSecondary('sections/broken.tex'), undefined)
  const restored = ctrl.getSecondary('sections/valid.tex')
  assert.ok(restored)
  assert.equal(restored.dirty, true)
  assert.equal(restored.editorState.doc.toString(), 'Recovered valid unsaved text')
  ctrl.dispose()
})

test('saveActiveFile({ ifDirty: true }) skips clean files and deduplicates concurrent Mod-S + editor.flush saves', async () => {
  const storage = makeMemoryStorage()
  let activeState = EditorState.create({ doc: 'Primary' })
  let writeCount = 0
  const gate = deferred<ProjectWriteFileResult>()

  let writeStarted!: () => void
  const writeStartedP = new Promise<void>((res) => {
    writeStarted = res
  })

  const ctrl = createFileSessionController({
    storage,
    async readFile(_sid, rel) {
      return { rel, text: '@article{a, year={2025}}', sha256: 'sha-0', size: 24, mtimeMs: 1 }
    },
    async writeFile() {
      writeCount += 1
      writeStarted()
      return gate.promise
    },
    createSecondaryState: ({ text }) => EditorState.create({ doc: text }),
    getViewState: () => activeState,
    setViewState: (s) => {
      activeState = s
    },
    focusView: () => {},
    applyMergedToActiveView: () => {},
    applyMergedToBackgroundState: (s) => s,
    flushPrimaryDocument: async () => {},
    onPrimaryChange: () => {},
    onDirtyChanged: () => {},
    onFileSwitched: () => {},
    onOverlaySyncNeeded: () => {},
    onAfterSecondarySave: async () => {},
    onToast: () => {},
    getEditableProjectRels: () => new Set(['main.tex', 'references.bib']),
    messages: { fileMerged: (f) => f, fileMergeConflict: (f) => f, saveFailed: (f, d) => `${f}:${d}` },
    conflictMarker: CONFLICT_OUTSIDE
  })

  ctrl.setPrimaryState(activeState)
  ctrl.setLocation({
    sessionId: 's1',
    hostId: 'ssh:remote',
    workspaceId: 'environment:e1:repo::/paper',
    projectDir: '/paper',
    primaryRelPath: 'main.tex'
  })

  await ctrl.switchToFile('references.bib')
  // Clean secondary file -> ifDirty: true must NOT call writeFile
  await ctrl.saveActiveFile({ ifDirty: true })
  assert.equal(writeCount, 0)

  // Dirty secondary file -> two back-to-back calls (e.g. Mod-S + editor.flush) must only write ONCE
  activeState = activeState.update({ changes: { from: 0, to: activeState.doc.length, insert: '@article{b, year={2026}}' } }).state
  ctrl.noteLocalEdit('references.bib', () => activeState.doc.toString())

  const p1 = ctrl.saveActiveFile({ ifDirty: true })
  const p2 = ctrl.saveActiveFile({ ifDirty: true })
  await writeStartedP
  gate.resolve({ ok: true, rel: 'references.bib', sha256: 'sha-1', size: 24, mtimeMs: 2 })
  await Promise.all([p1, p2])

  assert.equal(writeCount, 1)
  assert.equal(ctrl.getSecondary('references.bib')?.dirty, false)
  ctrl.dispose()
})

test('closeSecondary supports Save & Close and Discard while switching back to adjacent/primary tab', async () => {
  const storage = makeMemoryStorage()
  let activeState = EditorState.create({ doc: 'Primary main.tex' })
  const writes: Array<{ rel: string; text: string }> = []

  const ctrl = createFileSessionController({
    storage,
    async readFile(_sid, rel) {
      return { rel, text: `Initial ${rel}`, sha256: `sha-${rel}`, size: 16, mtimeMs: 1 }
    },
    async writeFile(_sid, rel, text) {
      writes.push({ rel, text })
      return { ok: true, rel, sha256: `sha-saved-${rel}`, size: text.length, mtimeMs: 2 }
    },
    createSecondaryState: ({ text }) => EditorState.create({ doc: text }),
    getViewState: () => activeState,
    setViewState: (s) => {
      activeState = s
    },
    focusView: () => {},
    applyMergedToActiveView: () => {},
    applyMergedToBackgroundState: (s) => s,
    flushPrimaryDocument: async () => {},
    onPrimaryChange: () => {},
    onDirtyChanged: () => {},
    onFileSwitched: () => {},
    onOverlaySyncNeeded: () => {},
    onAfterSecondarySave: async () => {},
    onToast: () => {},
    getEditableProjectRels: () => new Set(['main.tex', 'references.bib', 'sections/method.tex']),
    messages: { fileMerged: (f) => f, fileMergeConflict: (f) => f, saveFailed: (f, d) => `${f}:${d}` },
    conflictMarker: CONFLICT_OUTSIDE,
    draftDebounceMs: 5
  })

  ctrl.setPrimaryState(activeState)
  ctrl.setLocation({
    sessionId: 's1',
    hostId: 'local',
    workspaceId: 'ws-1',
    projectDir: '/paper',
    primaryRelPath: 'main.tex'
  })

  await ctrl.switchToFile('references.bib')
  await ctrl.switchToFile('sections/method.tex')
  activeState = activeState.update({ changes: { from: 0, to: activeState.doc.length, insert: 'Edited method' } }).state
  ctrl.noteLocalEdit('sections/method.tex', () => activeState.doc.toString())

  // Save & Close method.tex -> switches to adjacent open tab references.bib
  const savedClosed = await ctrl.closeSecondary('sections/method.tex', {
    saveFirst: true,
    nextActiveRel: 'references.bib'
  })
  assert.equal(savedClosed, true)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].rel, 'sections/method.tex')
  assert.equal(writes[0].text, 'Edited method')
  assert.equal(ctrl.getSecondary('sections/method.tex'), undefined)
  assert.equal(ctrl.getActiveRel(), 'references.bib')

  // Dirty references.bib -> Discard close -> does NOT write and switches back to main.tex
  activeState = activeState.update({ changes: { from: 0, to: activeState.doc.length, insert: 'Unsaved bib' } }).state
  ctrl.noteLocalEdit('references.bib', () => activeState.doc.toString())
  const discardedClosed = await ctrl.closeSecondary('references.bib', { saveFirst: false })
  assert.equal(discardedClosed, true)
  assert.equal(writes.length, 1)
  assert.equal(ctrl.getSecondary('references.bib'), undefined)
  assert.equal(ctrl.getActiveRel(), 'main.tex')
  ctrl.dispose()
})
