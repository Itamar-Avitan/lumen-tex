// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Itamar Avitan and Lumen TeX contributors.

/**
 * Multi-file session, draft storage, edit-generation tracking, serialized per-file saves,
 * and epoch-guarded file switching for Lumen TeX.
 */
import type { EditorState, TransactionSpec, Transaction } from '@codemirror/state'
import { mergeText } from '../merge'

export interface StoredDraft {
  text: string
  baseText?: string
  baseSha256: string
  updatedAt: number
}

export interface SecondarySession {
  rel: string
  editorState: EditorState
  baseText: string
  baseSha256: string
  dirty: boolean
  editGen: number
}

export interface ProjectReadFileResult {
  rel: string
  text: string
  sha256: string
  size: number
  mtimeMs: number
}

export interface ProjectWriteFileResult {
  ok: boolean
  rel: string
  sha256: string
  size: number
  mtimeMs: number
  merged?: boolean
  text?: string
  conflict?: boolean
}

export interface FileSessionLocation {
  sessionId: string | null
  projectDir: string
  workspaceId: string | null
  hostId: string | null
  primaryRelPath: string
}

export interface FileSessionStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  keys(): Promise<string[]>
}

export interface FileSessionDeps {
  storage: FileSessionStorage
  readFile: (sessionId: string, rel: string) => Promise<ProjectReadFileResult>
  writeFile: (
    sessionId: string,
    rel: string,
    text: string,
    baseSha256: string
  ) => Promise<ProjectWriteFileResult>
  createSecondaryState: (opts: { rel: string; text: string }) => EditorState
  getViewState: () => EditorState
  setViewState: (state: EditorState) => void
  focusView: () => void
  applyMergedToActiveView: (text: string) => void
  applyMergedToBackgroundState: (state: EditorState, text: string) => EditorState
  flushPrimaryDocument: () => Promise<void>
  onPrimaryChange: (text: string) => void
  onDirtyChanged: (dirtyRels: ReadonlySet<string>, activeDirty: boolean, activeRel: string) => void
  onFileSwitched: (rel: string) => void
  onOverlaySyncNeeded: (delayMs?: number) => void
  onAfterSecondarySave: (opts: { rel: string; sha256: string; text: string }) => Promise<void>
  onToast: (message: string) => void
  getEditableProjectRels: () => ReadonlySet<string>
  messages: {
    fileMerged: (file: string) => string
    fileMergeConflict: (file: string) => string
    saveFailed: (file: string, detail: string) => string
  }
  conflictMarker: string
  draftDebounceMs?: number
}

export function normRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
}

export function canonicalProjectKey(
  hostId: string | null | undefined,
  workspaceId: string | null | undefined,
  projectDir: string
): string {
  return `${hostId || 'local'}\0${workspaceId ?? ''}\0${projectDir}`
}

export function draftStorageKey(
  hostId: string | null | undefined,
  workspaceId: string | null | undefined,
  projectDir: string,
  rel: string
): string {
  return `lt:draft:${hostId || 'local'}:${workspaceId || ''}:${projectDir}:${normRel(rel)}`
}

export function legacyDraftStorageKey(projectDir: string, rel: string): string {
  return `lt:draft:${projectDir}:${normRel(rel)}`
}

export function venueOverrideStorageKey(
  hostId: string | null | undefined,
  workspaceId: string | null | undefined,
  projectDir: string
): string | null {
  return projectDir ? `lt:venueOverride:${canonicalProjectKey(hostId, workspaceId, projectDir)}` : null
}

export function isLocalHostIdentity(hostId: string | null | undefined): boolean {
  return !hostId || hostId === 'local'
}

export interface FileSessionController {
  setLocation(loc: FileSessionLocation): void
  getLocation(): FileSessionLocation
  getActiveRel(): string
  getPrimaryRelPath(): string
  setPrimaryState(state: EditorState): void
  getPrimaryState(): EditorState
  getPrimaryText(): string
  getPrimaryEditGen(): number
  getSecondary(rel: string): SecondarySession | undefined
  listSecondaries(): ReadonlyMap<string, SecondarySession>
  noteLocalEdit(rel: string, getText: () => string, docLength?: number): void
  /** Edits a loaded secondary file that is not on screen; it becomes unsaved, as if typed. */
  updateBackground(rel: string, spec: TransactionSpec): void
  switchToFile(rel: string): Promise<boolean>
  /** Loads a file's buffer without showing it or moving focus. */
  loadFile(rel: string): Promise<void>
  saveActiveFile(opts?: { compilePrimary?: boolean; ifDirty?: boolean }): Promise<void>
  saveSecondaryFile(rel: string): Promise<boolean>
  closeSecondary(rel: string, opts?: { saveFirst?: boolean; nextActiveRel?: string }): Promise<boolean>
  restoreSecondaryDrafts(): Promise<void>
  reconcileExternalFileUpdate(rel: string, text: string, sha256: string, opts?: { mode?: 'merge' | 'replace' }): void
  snapshotActiveState(): void
  updateDirtyIndicators(): void
  handleEntryMoved(fromRel: string, toRel: string): void
  handleEntryDeleted(deletedRel: string): void
  dispose(): void
  isDestroyed(): boolean
}

function parseDraftObject(raw: unknown): StoredDraft | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.text !== 'string' || typeof obj.baseSha256 !== 'string') return null
  return {
    text: obj.text,
    baseText: typeof obj.baseText === 'string' ? obj.baseText : undefined,
    baseSha256: obj.baseSha256,
    updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : 0
  }
}

export function createFileSessionController(deps: FileSessionDeps): FileSessionController {
  let loc: FileSessionLocation = {
    sessionId: null,
    projectDir: '',
    workspaceId: null,
    hostId: null,
    primaryRelPath: 'main.tex'
  }
  let activeRel = 'main.tex'
  let primaryState!: EditorState
  let primaryEditGen = 0
  const secondaryFiles = new Map<string, SecondarySession>()
  const draftTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const inFlightReads = new Map<string, Promise<ProjectReadFileResult>>()
  const saveQueues = new Map<string, Promise<void>>()
  let switchEpoch = 0
  let mutationEpoch = 0
  let destroyed = false
  const draftDebounceMs = deps.draftDebounceMs ?? 350

  function readDocText(state: EditorState): string {
    return state.doc.toString()
  }

  function currentActiveText(): string {
    return readDocText(deps.getViewState())
  }

  function currentBufferText(rel: string): string {
    const clean = normRel(rel)
    if (clean === activeRel) return currentActiveText()
    if (clean === loc.primaryRelPath) return readDocText(primaryState)
    const sec = secondaryFiles.get(clean)
    return sec ? readDocText(sec.editorState) : ''
  }

  function updateDirtyIndicators(): void {
    const dirty = new Set<string>()
    for (const [rel, sec] of secondaryFiles) {
      if (sec.dirty) dirty.add(rel)
    }
    const activeDirty = activeRel !== loc.primaryRelPath && Boolean(secondaryFiles.get(activeRel)?.dirty)
    deps.onDirtyChanged(dirty, activeDirty, activeRel)
  }

  function scheduleSecondaryDraftSave(rel: string): void {
    const clean = normRel(rel)
    const prev = draftTimers.get(clean)
    if (prev !== undefined) clearTimeout(prev)
    const timer = setTimeout(() => {
      draftTimers.delete(clean)
      void persistSecondaryDraft(clean)
    }, draftDebounceMs)
    draftTimers.set(clean, timer)
  }

  async function persistSecondaryDraft(rel: string): Promise<void> {
    if (destroyed || !loc.projectDir) return
    const clean = normRel(rel)
    if (clean === loc.primaryRelPath) return
    const sec = secondaryFiles.get(clean)
    if (!sec) return
    const key = draftStorageKey(loc.hostId, loc.workspaceId, loc.projectDir, clean)
    try {
      if (!sec.dirty) {
        await deps.storage.delete(key)
        return
      }
      const text = activeRel === clean ? currentActiveText() : readDocText(sec.editorState)
      const payload: StoredDraft = {
        text,
        baseText: sec.baseText,
        baseSha256: sec.baseSha256,
        updatedAt: Date.now()
      }
      await deps.storage.set(key, payload)
    } catch {
      // Ignore storage quota/availability errors
    }
  }

  async function readStoredDraft(rel: string): Promise<StoredDraft | null> {
    if (!loc.projectDir) return null
    const clean = normRel(rel)
    const canonicalKey = draftStorageKey(loc.hostId, loc.workspaceId, loc.projectDir, clean)
    try {
      const raw = await deps.storage.get(canonicalKey)
      const parsed = parseDraftObject(raw)
      if (parsed) return parsed

      if (isLocalHostIdentity(loc.hostId)) {
        const legacyKey = legacyDraftStorageKey(loc.projectDir, clean)
        const legacyRaw = await deps.storage.get(legacyKey)
        const legacyParsed = parseDraftObject(legacyRaw)
        if (legacyParsed) {
          await deps.storage.set(canonicalKey, legacyParsed).catch(() => undefined)
          await deps.storage.delete(legacyKey).catch(() => undefined)
          return legacyParsed
        }
      }
    } catch {
      // Ignore storage errors
    }
    return null
  }

  function readCacheKey(rel: string): string {
    return `${canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir)}\0${normRel(rel)}`
  }

  function invalidatePendingReadsForPrefix(cleanPrefix: string): void {
    const projPrefix = `${canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir)}\0`
    for (const key of [...inFlightReads.keys()]) {
      if (!key.startsWith(projPrefix)) continue
      const rel = key.slice(projPrefix.length)
      if (rel === cleanPrefix || rel.startsWith(`${cleanPrefix}/`)) {
        inFlightReads.delete(key)
      }
    }
    switchEpoch += 1
    mutationEpoch += 1
  }

  function deduplicatedReadFile(sessionId: string, rel: string): Promise<ProjectReadFileResult> {
    const clean = normRel(rel)
    const cacheKey = readCacheKey(clean)
    const existing = inFlightReads.get(cacheKey)
    if (existing) return existing
    const req = deps.readFile(sessionId, clean).finally(() => {
      if (inFlightReads.get(cacheKey) === req) inFlightReads.delete(cacheKey)
    })
    inFlightReads.set(cacheKey, req)
    return req
  }

  function snapshotActiveState(): void {
    const cur = deps.getViewState()
    if (activeRel === loc.primaryRelPath) {
      primaryState = cur
    } else {
      const sec = secondaryFiles.get(activeRel)
      if (sec) sec.editorState = cur
    }
  }

  /** Reads a file into a secondary buffer. Changes nothing on screen. */
  async function loadSecondary(cleanRel: string, stale: () => boolean): Promise<SecondarySession | null> {
    const startProjectKey = canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir)
    if (!loc.sessionId) return null
    const readRes = await deduplicatedReadFile(loc.sessionId, cleanRel)
    if (
      destroyed ||
      stale() ||
      canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir) !== startProjectKey
    ) {
      return null
    }

    let initialText = readRes.text
    let dirty = false
    const draft = await readStoredDraft(cleanRel)
    if (
      destroyed ||
      stale() ||
      canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir) !== startProjectKey
    ) {
      return null
    }

    if (draft && draft.text !== readRes.text) {
      if (draft.baseSha256 === readRes.sha256) {
        initialText = draft.text
        dirty = true
      } else if (typeof draft.baseText === 'string') {
        initialText = mergeText(draft.baseText, readRes.text, draft.text)
        dirty = initialText !== readRes.text
      }
    }

    // Re-check in case another path populated secondaryFiles while awaiting
    let sec = secondaryFiles.get(cleanRel)
    if (!sec) {
      const state = deps.createSecondaryState({ rel: cleanRel, text: initialText })
      sec = {
        rel: cleanRel,
        editorState: state,
        baseText: readRes.text,
        baseSha256: readRes.sha256,
        dirty,
        editGen: 0
      }
      secondaryFiles.set(cleanRel, sec)
    }
    return sec
  }

  async function switchToFile(rel: string): Promise<boolean> {
    if (destroyed) return false
    const epoch = ++switchEpoch
    const startMutationEpoch = mutationEpoch
    const cleanRel = normRel(rel)
    if (cleanRel === activeRel) {
      deps.focusView()
      return true
    }

    const startProjectKey = canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir)
    let preparedTargetState: EditorState | null = null

    if (cleanRel === loc.primaryRelPath) {
      preparedTargetState = primaryState
    } else {
      const existingSec = secondaryFiles.get(cleanRel)
      if (existingSec) {
        preparedTargetState = existingSec.editorState
      } else {
        const sec = await loadSecondary(cleanRel, () => epoch !== switchEpoch || mutationEpoch !== startMutationEpoch)
        if (!sec) return false
        preparedTargetState = sec.editorState
      }
    }

    if (
      destroyed ||
      epoch !== switchEpoch ||
      mutationEpoch !== startMutationEpoch ||
      !preparedTargetState ||
      canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir) !== startProjectKey
    ) {
      return false
    }

    // Atomically snapshot the outgoing view state right before installing target state
    snapshotActiveState()

    activeRel = cleanRel
    deps.setViewState(preparedTargetState)
    updateDirtyIndicators()
    deps.onFileSwitched(cleanRel)
    deps.focusView()
    return true
  }

  async function saveSecondaryFileSerialized(sec: SecondarySession, opts: { ifDirty?: boolean } = {}): Promise<void> {
    if (destroyed || !loc.sessionId) return
    if (opts.ifDirty && !sec.dirty && currentBufferText(sec.rel) === sec.baseText) return
    const sessionId = loc.sessionId
    const projectDirAtStart = loc.projectDir
    const hostIdAtStart = loc.hostId
    const workspaceIdAtStart = loc.workspaceId
    const startProjectKey = canonicalProjectKey(hostIdAtStart, workspaceIdAtStart, projectDirAtStart)

    const snapGen = sec.editGen
    const snapText = currentBufferText(sec.rel)
    const snapBaseText = sec.baseText
    const snapBaseSha = sec.baseSha256

    const applyReconciled = (expectedServerText: string) => {
      const liveText = currentBufferText(sec.rel)
      const editedDuringSave = sec.editGen !== snapGen || liveText !== snapText
      const targetText = editedDuringSave ? mergeText(snapText, expectedServerText, liveText) : expectedServerText
      if (targetText === liveText) return
      if (activeRel === sec.rel) {
        deps.applyMergedToActiveView(targetText)
      } else {
        sec.editorState = deps.applyMergedToBackgroundState(sec.editorState, targetText)
      }
    }

    try {
      let sentPayload = snapText
      let res = await deps.writeFile(sessionId, sec.rel, sentPayload, snapBaseSha)
      if (destroyed || canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir) !== startProjectKey) return

      if (!res.ok && res.conflict && typeof res.text === 'string') {
        const mergedText = mergeText(snapBaseText, res.text, snapText)
        sec.baseText = res.text
        sec.baseSha256 = res.sha256

        if (!mergedText.includes(deps.conflictMarker)) {
          sentPayload = mergedText
          applyReconciled(mergedText)
          res = await deps.writeFile(sessionId, sec.rel, sentPayload, res.sha256)
          if (destroyed || canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir) !== startProjectKey) {
            return
          }
          if (res.ok) {
            deps.onToast(deps.messages.fileMerged(sec.rel))
          }
        } else {
          applyReconciled(mergedText)
          sec.dirty = true
          updateDirtyIndicators()
          await persistSecondaryDraft(sec.rel)
          deps.onToast(deps.messages.fileMergeConflict(sec.rel))
          return
        }
      }

      if (res.ok) {
        const ackPayload = res.merged && typeof res.text === 'string' ? res.text : sentPayload
        if (res.merged && typeof res.text === 'string') {
          applyReconciled(res.text)
          deps.onToast(
            res.conflict ? deps.messages.fileMergeConflict(sec.rel) : deps.messages.fileMerged(sec.rel)
          )
        }

        sec.baseText = ackPayload
        sec.baseSha256 = res.sha256

        const finalLiveText = currentBufferText(sec.rel)
        const bufferMatchesAck = sec.editGen === snapGen && finalLiveText === ackPayload
        if (bufferMatchesAck) {
          sec.dirty = false
          const pendingTimer = draftTimers.get(sec.rel)
          if (pendingTimer !== undefined) {
            clearTimeout(pendingTimer)
            draftTimers.delete(sec.rel)
          }
          await deps.storage
            .delete(draftStorageKey(hostIdAtStart, workspaceIdAtStart, projectDirAtStart, sec.rel))
            .catch(() => undefined)
          if (isLocalHostIdentity(hostIdAtStart)) {
            await deps.storage.delete(legacyDraftStorageKey(projectDirAtStart, sec.rel)).catch(() => undefined)
          }
        } else {
          sec.dirty = finalLiveText !== ackPayload
          await persistSecondaryDraft(sec.rel)
        }

        updateDirtyIndicators()
        await deps.onAfterSecondarySave({ rel: sec.rel, sha256: res.sha256, text: ackPayload })
      }
    } catch (err) {
      if (destroyed) return
      deps.onToast(deps.messages.saveFailed(sec.rel, err instanceof Error ? err.message : String(err)))
    }
  }

  function enqueueSecondarySave(sec: SecondarySession, opts: { ifDirty?: boolean } = {}): Promise<void> {
    const prev = saveQueues.get(sec.rel) ?? Promise.resolve()
    const next = prev
      .catch(() => undefined)
      .then(() => saveSecondaryFileSerialized(sec, opts))
      .finally(() => {
        if (saveQueues.get(sec.rel) === next) saveQueues.delete(sec.rel)
      })
    saveQueues.set(sec.rel, next)
    return next
  }

  async function saveActiveFile(opts: { compilePrimary?: boolean; ifDirty?: boolean } = {}): Promise<void> {
    if (destroyed) return
    if (activeRel === loc.primaryRelPath) {
      try {
        await deps.flushPrimaryDocument()
      } catch {
        // Ignore flush conflict
      }
      if (opts.compilePrimary !== false) {
        // Caller hooks compile in onAfterPrimarySave or handles primary separately if needed
      }
      return
    }
    const sec = secondaryFiles.get(activeRel)
    if (!sec || !loc.sessionId) return
    if (opts.ifDirty && !sec.dirty && currentBufferText(sec.rel) === sec.baseText) return
    await enqueueSecondarySave(sec, { ifDirty: opts.ifDirty })
  }

  async function saveSecondaryFile(rel: string): Promise<boolean> {
    if (destroyed) return false
    const clean = normRel(rel)
    if (!clean || clean === loc.primaryRelPath) return true
    const sec = secondaryFiles.get(clean)
    if (!sec || !loc.sessionId) return true
    if (!sec.dirty && currentBufferText(clean) === sec.baseText) return true
    await enqueueSecondarySave(sec, { ifDirty: true })
    if (destroyed) return false
    const after = secondaryFiles.get(clean)
    return !after || !after.dirty
  }

  async function closeSecondary(
    rel: string,
    opts: { saveFirst?: boolean; nextActiveRel?: string } = {}
  ): Promise<boolean> {
    if (destroyed) return false
    const clean = normRel(rel)
    if (!clean || clean === loc.primaryRelPath) return false
    const sec = secondaryFiles.get(clean)
    if (sec && opts.saveFirst && sec.dirty) {
      const saved = await saveSecondaryFile(clean)
      if (!saved || destroyed) return false
    }

    const wasActive = activeRel === clean
    const hadSec = secondaryFiles.has(clean)
    const wasDirty = Boolean(secondaryFiles.get(clean)?.dirty)
    if (hadSec) {
      secondaryFiles.delete(clean)
    }
    const timer = draftTimers.get(clean)
    if (timer !== undefined) {
      clearTimeout(timer)
      draftTimers.delete(clean)
    }
    if (loc.projectDir) {
      await deps.storage
        .delete(draftStorageKey(loc.hostId, loc.workspaceId, loc.projectDir, clean))
        .catch(() => undefined)
      if (isLocalHostIdentity(loc.hostId)) {
        await deps.storage.delete(legacyDraftStorageKey(loc.projectDir, clean)).catch(() => undefined)
      }
    }

    if (wasActive) {
      const fallback = opts.nextActiveRel ? normRel(opts.nextActiveRel) : ''
      if (fallback && fallback !== clean && (fallback === loc.primaryRelPath || secondaryFiles.has(fallback))) {
        await switchToFile(fallback)
      } else if (primaryState) {
        activeRel = loc.primaryRelPath
        deps.setViewState(primaryState)
        deps.onFileSwitched(activeRel)
        deps.focusView()
      }
    }

    updateDirtyIndicators()
    if (hadSec || wasDirty) deps.onOverlaySyncNeeded(50)
    return true
  }

  async function restoreSecondaryDrafts(): Promise<void> {
    if (destroyed || !loc.projectDir || !loc.sessionId) return
    const sessionId = loc.sessionId
    const startProjectKey = canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir)
    const canonicalPrefix = `lt:draft:${loc.hostId || 'local'}:${loc.workspaceId || ''}:${loc.projectDir}:`
    const legacyPrefix = `lt:draft:${loc.projectDir}:`
    const allowLegacy = isLocalHostIdentity(loc.hostId)

    const startMutationEpoch = mutationEpoch
    let keys: string[] = []
    try {
      keys = await deps.storage.keys()
    } catch {
      return
    }
    if (
      destroyed ||
      mutationEpoch !== startMutationEpoch ||
      canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir) !== startProjectKey
    ) {
      return
    }

    const relToKey = new Map<string, { key: string; isLegacy: boolean }>()
    for (const key of keys) {
      if (key.startsWith(canonicalPrefix)) {
        const rel = normRel(key.slice(canonicalPrefix.length))
        if (rel) relToKey.set(rel, { key, isLegacy: false })
      } else if (allowLegacy && key.startsWith(legacyPrefix)) {
        const rel = normRel(key.slice(legacyPrefix.length))
        if (rel && !relToKey.has(rel)) {
          relToKey.set(rel, { key, isLegacy: true })
        }
      }
    }

    const editable = deps.getEditableProjectRels()
    for (const [rel, meta] of relToKey) {
      if (
        destroyed ||
        mutationEpoch !== startMutationEpoch ||
        canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir) !== startProjectKey
      ) {
        return
      }
      if (!rel || rel === loc.primaryRelPath || secondaryFiles.has(rel)) continue
      if (!editable.has(rel)) continue
      const draft = await readStoredDraft(rel)
      if (
        destroyed ||
        mutationEpoch !== startMutationEpoch ||
        canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir) !== startProjectKey
      ) {
        return
      }
      if (!draft) continue
      try {
        const disk = await deduplicatedReadFile(sessionId, rel)
        if (
          destroyed ||
          mutationEpoch !== startMutationEpoch ||
          canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir) !== startProjectKey
        ) {
          return
        }
        if (draft.text === disk.text) {
          await deps.storage.delete(meta.key).catch(() => undefined)
          continue
        }
        let restoredText = draft.text
        if (draft.baseSha256 !== disk.sha256) {
          if (draft.updatedAt <= disk.mtimeMs && typeof draft.baseText !== 'string') {
            await deps.storage.delete(meta.key).catch(() => undefined)
            continue
          }
          if (typeof draft.baseText === 'string') {
            restoredText = mergeText(draft.baseText, disk.text, draft.text)
          }
        }
        if (secondaryFiles.has(rel)) continue
        const state = deps.createSecondaryState({ rel, text: restoredText })
        secondaryFiles.set(rel, {
          rel,
          editorState: state,
          baseText: disk.text,
          baseSha256: disk.sha256,
          dirty: restoredText !== disk.text,
          editGen: 0
        })
      } catch {
        // Ignore unreadable draft files
      }
    }

    updateDirtyIndicators()
    if (secondaryFiles.size > 0) deps.onOverlaySyncNeeded(50)
  }

  return {
    setLocation(next) {
      const normalizedPrimary = normRel(next.primaryRelPath)
      const prevPrimary = loc.primaryRelPath
      const prevProjKey = canonicalProjectKey(loc.hostId, loc.workspaceId, loc.projectDir)
      const nextProjKey = canonicalProjectKey(next.hostId, next.workspaceId, next.projectDir)
      if (prevProjKey !== nextProjKey) {
        inFlightReads.clear()
        switchEpoch += 1
        mutationEpoch += 1
      }
      loc = {
        ...next,
        primaryRelPath: normalizedPrimary
      }
      if (activeRel === prevPrimary) {
        activeRel = normalizedPrimary
      }
    },

    getLocation() {
      return loc
    },

    getActiveRel() {
      return activeRel
    },

    getPrimaryRelPath() {
      return loc.primaryRelPath
    },

    setPrimaryState(state) {
      primaryState = state
    },

    getPrimaryState() {
      return primaryState
    },

    getPrimaryText() {
      return activeRel === loc.primaryRelPath ? currentActiveText() : readDocText(primaryState)
    },

    getPrimaryEditGen() {
      return primaryEditGen
    },

    getSecondary(rel) {
      return secondaryFiles.get(normRel(rel))
    },

    listSecondaries() {
      return secondaryFiles
    },

    noteLocalEdit(rel, getText, docLength) {
      if (destroyed) return
      const clean = normRel(rel)
      if (clean === loc.primaryRelPath) {
        primaryEditGen += 1
        deps.onPrimaryChange(getText())
      } else {
        const sec = secondaryFiles.get(clean)
        if (sec) {
          sec.editGen += 1
          const prevDirty = sec.dirty
          const nextDirty =
            docLength !== undefined && docLength !== sec.baseText.length
              ? true
              : getText() !== sec.baseText
          sec.dirty = nextDirty
          if (nextDirty !== prevDirty) {
            updateDirtyIndicators()
          }
          scheduleSecondaryDraftSave(clean)
        }
      }
      deps.onOverlaySyncNeeded(80)
    },

    updateBackground(rel, spec) {
      const clean = normRel(rel)
      const sec = secondaryFiles.get(clean)
      if (destroyed || !sec || clean === activeRel) return
      sec.editorState = sec.editorState.update(spec).state
      this.noteLocalEdit(clean, () => sec.editorState.doc.toString(), sec.editorState.doc.length)
    },

    switchToFile,
    async loadFile(rel) {
      const clean = normRel(rel)
      if (destroyed || clean === loc.primaryRelPath || secondaryFiles.has(clean)) return
      const startMutationEpoch = mutationEpoch
      await loadSecondary(clean, () => mutationEpoch !== startMutationEpoch)
    },
    saveActiveFile,
    saveSecondaryFile,
    closeSecondary,
    restoreSecondaryDrafts,

    reconcileExternalFileUpdate(rel, text, sha256, opts = {}) {
      if (destroyed) return
      const clean = normRel(rel)
      if (clean === loc.primaryRelPath) return
      const sec = secondaryFiles.get(clean)
      if (!sec) return

      const clearDraftTimer = () => {
        const pendingTimer = draftTimers.get(clean)
        if (pendingTimer !== undefined) {
          clearTimeout(pendingTimer)
          draftTimers.delete(clean)
        }
      }

      const deleteStoredDraft = () => {
        void deps.storage
          .delete(draftStorageKey(loc.hostId, loc.workspaceId, loc.projectDir, clean))
          .catch(() => undefined)
        if (isLocalHostIdentity(loc.hostId)) {
          void deps.storage.delete(legacyDraftStorageKey(loc.projectDir, clean)).catch(() => undefined)
        }
      }

      const applyBufferText = (nextText: string) => {
        if (activeRel === clean) {
          deps.applyMergedToActiveView(nextText)
        } else {
          sec.editorState = deps.applyMergedToBackgroundState(sec.editorState, nextText)
        }
      }

      const mode = opts.mode ?? 'merge'
      if (mode === 'replace') {
        clearDraftTimer()
        sec.baseText = text
        sec.baseSha256 = sha256
        applyBufferText(text)
        sec.dirty = false
        updateDirtyIndicators()
        deleteStoredDraft()
        return
      }

      const liveText = currentBufferText(clean)
      const prevBase = sec.baseText
      if (liveText === text) {
        clearDraftTimer()
        sec.baseText = text
        sec.baseSha256 = sha256
        sec.dirty = false
        updateDirtyIndicators()
        deleteStoredDraft()
        return
      }

      if (liveText === prevBase) {
        clearDraftTimer()
        applyBufferText(text)
        sec.baseText = text
        sec.baseSha256 = sha256
        sec.dirty = false
        updateDirtyIndicators()
        deleteStoredDraft()
        return
      }

      const merged = mergeText(prevBase, text, liveText)
      sec.baseText = text
      sec.baseSha256 = sha256
      if (merged !== liveText) {
        applyBufferText(merged)
        sec.editGen += 1
      }
      const hasConflict = merged.includes(deps.conflictMarker)
      sec.dirty = merged !== text || hasConflict
      clearDraftTimer()
      void persistSecondaryDraft(clean)
      deps.onOverlaySyncNeeded(80)
      updateDirtyIndicators()
      if (hasConflict) {
        deps.onToast(deps.messages.fileMergeConflict(clean))
      } else if (merged !== liveText) {
        deps.onToast(deps.messages.fileMerged(clean))
      }
    },

    snapshotActiveState,
    updateDirtyIndicators,

    handleEntryMoved(fromRel: string, toRel: string) {
      const cleanFrom = normRel(fromRel)
      const cleanTo = normRel(toRel)
      if (!cleanFrom || !cleanTo || cleanFrom === cleanTo) return
      const remap = (p: string) =>
        p === cleanFrom ? cleanTo : p.startsWith(`${cleanFrom}/`) ? `${cleanTo}${p.slice(cleanFrom.length)}` : p

      // Snapshot active view BEFORE remapping or persisting drafts so live edits are captured
      snapshotActiveState()
      invalidatePendingReadsForPrefix(cleanFrom)
      invalidatePendingReadsForPrefix(cleanTo)

      const prevActive = activeRel
      const nextActive = remap(activeRel)
      const toPersist: string[] = []
      let movedDirty = false
      const entries = [...secondaryFiles.entries()]
      for (const [rel, sec] of entries) {
        const nextRel = remap(rel)
        if (nextRel !== rel) {
          secondaryFiles.delete(rel)
          sec.rel = nextRel
          secondaryFiles.set(nextRel, sec)
          const oldTimer = draftTimers.get(rel)
          if (oldTimer !== undefined) {
            clearTimeout(oldTimer)
            draftTimers.delete(rel)
          }
          if (loc.projectDir) {
            void deps.storage
              .delete(draftStorageKey(loc.hostId, loc.workspaceId, loc.projectDir, rel))
              .catch(() => undefined)
          }
          if (sec.dirty) {
            movedDirty = true
            toPersist.push(nextRel)
          }
        }
      }
      // Update activeRel BEFORE persisting drafts so persistSecondaryDraft reads live text consistently
      if (nextActive !== prevActive) {
        activeRel = nextActive
      }
      for (const nextRel of toPersist) {
        void persistSecondaryDraft(nextRel)
      }
      if (nextActive !== prevActive) {
        deps.onFileSwitched(activeRel)
      }
      if (movedDirty) deps.onOverlaySyncNeeded(80)
      updateDirtyIndicators()
    },

    handleEntryDeleted(deletedRel: string) {
      const clean = normRel(deletedRel)
      if (!clean) return
      const matches = (p: string) => p === clean || p.startsWith(`${clean}/`)
      invalidatePendingReadsForPrefix(clean)
      let deletedDirty = false
      for (const rel of [...secondaryFiles.keys()]) {
        if (matches(rel)) {
          if (secondaryFiles.get(rel)?.dirty) deletedDirty = true
          secondaryFiles.delete(rel)
          const t = draftTimers.get(rel)
          if (t !== undefined) {
            clearTimeout(t)
            draftTimers.delete(rel)
          }
          if (loc.projectDir) {
            void deps.storage
              .delete(draftStorageKey(loc.hostId, loc.workspaceId, loc.projectDir, rel))
              .catch(() => undefined)
          }
        }
      }
      if (activeRel !== loc.primaryRelPath && matches(activeRel)) {
        if (primaryState) {
          activeRel = loc.primaryRelPath
          deps.setViewState(primaryState)
          deps.onFileSwitched(activeRel)
        }
      }
      if (deletedDirty) deps.onOverlaySyncNeeded(80)
      updateDirtyIndicators()
    },

    dispose() {
      destroyed = true
      switchEpoch += 1
      for (const timer of draftTimers.values()) clearTimeout(timer)
      draftTimers.clear()
      inFlightReads.clear()
    },

    isDestroyed() {
      return destroyed
    }
  }
}

export type { Transaction }
