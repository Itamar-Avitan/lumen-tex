import { Transaction } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { buildPaletteActions, createKeyboardController, extractIssuesFromSnapshot } from './controllers/commands'
import { createBuildSyncController } from './controllers/build-sync'
import {
  buildAgentLensOptions,
  buildEditorActionsHost,
  buildSharedDiagnosticsExtension,
  buildSharedEditorExtensions,
  createEditorWiringController,
  extOfRel,
  fetchPdfFromWorker,
  pickFromZoteroAndInsert,
  uploadLargeText
} from './controllers/editor-wiring'
import { createFileSessionController } from './controllers/file-session'
import {
  applyColorTheme,
  applyPersistedUiState,
  bindHostLifecycleListeners,
  createOrcaFileSessionStorage,
  createSplitLayoutController,
  createWorkbenchDom,
  hydrateProjectSessionFromStorage,
  mountManagedFileSidebar,
  mountManagedPdfPane,
  mountManagedToolbar,
  openBeamerPresenterWithPane,
  readBoolPref,
  syncHostTypographyAndSpellcheck,
  updateProjectMetricsAndOutline,
  writeProjectSession
} from './controllers/layout'
import { createReviewCollabController } from './controllers/review-collab'
import { createReviewWiringController } from './controllers/review-wiring'
import { createTemplateExportController, saveAsOrDownload } from './controllers/template-export'
import { applyAgentAttribution, getOutsideEdits, keepAllOutsideEdits, nextOutsideEdit, recordPendingAgentEdit, setAgentLensEnabled } from './editor/agent-lens'
import { jumpToLine } from './editor/commands'
import { setProjectMetadata } from './editor/completions'
import { setDiagnostics } from './editor/diagnostics'
import { createFocusController } from './editor/focus'
import { reviewExtension } from './editor/review'
import { createEditor, createEditorState, fromOutside, isTexFile, replaceText, setMode, setReadOnly, setSpellcheck } from './editor/setup'
import { clearSyncForwardCache, syncForwardBatch } from './editor/sync-batch'
import { setSuggesting } from './editor/track-changes'
import { revealLine } from './editor/visual'
import { uiText } from './i18n/index'
import { ImageStore } from './images'
import { CONFLICT_OUTSIDE } from './merge'
import { PictureStore } from './pictures'
import type { Issue, Loc, ProjectData, TexLocation } from './protocol'
import { start as startDocumentSession } from './sync'
import type { BeamerPresenterController } from './ui/beamer-presenter'
import { createDiagnosticsDrawer } from './ui/diagnostics-drawer'
import type { PaletteController } from './ui/palette'
import type { PdfPaneController } from './ui/pdf-pane'
import { createShortcutsModal, type ShortcutsModalController } from './ui/shortcuts-modal'
import type { EditorMode, VenueBudgetOverride } from './ui/toolbar'

const BOUNDARIES_PREF_KEY = 'lumen-tex:boundaries'
const LOCAL_OVERLAY_DEBOUNCE_MS = 120
const normRel = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
const dirOfRel = (rel: string) => { const n = normRel(rel); const i = n.lastIndexOf('/'); return i >= 0 ? n.slice(0, i) : '' }
const baseOfRel = (rel: string) => { const n = normRel(rel); const i = n.lastIndexOf('/'); return i >= 0 ? n.slice(i + 1) : n }

export async function boot(): Promise<void> {
  const appEl = document.getElementById('app')
  if (!appEl) throw new Error('Missing #app mount root')
  appEl.replaceChildren()

  const {
    shellEl, workbenchEl, mainSplitEl, sidebarSlotEl, editorPaneEl, editorHostEl,
    secondaryBannerEl, secondaryEditorHostEl, primaryEditorHostEl,
    dividerEl, pdfSlotEl, railSlotEl, drawerSlotEl, toastHostEl
  } = createWorkbenchDom()

  let sessionId = '', hostKey = 'local', projectDir = '', primaryRel = '', activeRel = '', projectKey = ''
  let workspaceId: string | null = null, currentLocation: TexLocation | null = null, lastProjectData: ProjectData | null = null
  let lastToolsInfo: { found: boolean; distribution?: string; engines?: string[]; message?: string | null } = { found: true }
  let lastHostLabel: string | null = null, lastIsRemote = false, lastBuildRev = -1, lastIssueIndex = -1
  let lastBodyEndHit: { page: number; y: number } | null = null
  let suggestingMode = false, editorMode: EditorMode = 'visual', reviewAuthor = 'Author', agentEditLensOn = true
  const boundariesMode = readBoolPref(BOUNDARIES_PREF_KEY, false)
  let venueOverride: VenueBudgetOverride | null = null
  let overlayTimer: number | null = null, waitStopped = false, waitLoopRunning = false, cleaned = false
  let attachInFlight = false, remoteCompileDisabledShown = false
  let editableProjectRels = new Set<string>()
  let secondaryView: EditorView | null = null, pdfPane: PdfPaneController | null = null
  let palette: PaletteController | null = null, shortcutsModal: ShortcutsModalController | null = null
  let beamerPresenter: BeamerPresenterController | null = null
  let docSession: Awaited<ReturnType<typeof startDocumentSession>> | null = null
  let disposeLifecycle: (() => void) | null = null
  let currentColorScheme: 'light' | 'dark' = document.documentElement.classList.contains('dark') ? 'dark' : 'light'

  const getLoc = (): Loc => ({
    ...(sessionId ? { sessionId } : {}),
    ...(projectDir ? { projectDir } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    hostId: hostKey,
    hostKey
  })
  const activeViewNow = (): EditorView => (secondaryView && !secondaryEditorHostEl.hidden ? secondaryView : primaryView)

  function showToast(message: string, variant: 'info' | 'success' | 'error' = 'info'): void {
    if (pdfPane && layout.isPdfVisible()) { pdfPane.showToast(message); return }
    const toast = document.createElement('div')
    toast.className = `lt-toast lt-toast-${variant}`
    toast.textContent = message
    toastHostEl.append(toast)
    window.setTimeout(() => toast.remove(), 3600)
  }

  const imageStore = new ImageStore(() => activeViewNow().state.doc.toString(), () => sessionId || undefined)
  const pictureStore = new PictureStore(imageStore, () => sessionId || undefined)

  const reviewWiring = createReviewWiringController({
    drawerSlotEl, railSlotEl,
    getSessionId: () => sessionId, getLoc, getProjectDir: () => projectDir,
    getPrimaryRel: () => primaryRel, getActiveRel: () => activeRel || primaryRel, getAuthorName: () => reviewAuthor,
    getPrimaryView: () => primaryView, getSecondaryView: () => secondaryView, getActiveView: activeViewNow,
    getFileText: (rel) => {
      const clean = normRel(rel)
      if (!clean || clean === normRel(primaryRel)) return primaryView.state.doc.toString()
      if (secondaryView && clean === normRel(activeRel)) return secondaryView.state.doc.toString()
      return fileSession.getSecondary(clean)?.editorState.doc.toString() ?? null
    },
    isTexFile, setSuggestingMode: (next) => setSuggestingMode(next),
    getVenueName: () => lastProjectData?.venueBudget?.venue,
    jumpToProjectLocation: (f, l, r) => jumpToProjectLocation(f, l, r),
    reloadOpenFilesAfterSync: () => reloadOpenFilesAfterSync(), compileNow: () => compileNow(),
    showVisualDiffPdfBytes: async (bytes, info) => ensurePdfPane().showDiffPdf(bytes, info),
    showToast,
    onReviewCountChanged: (c) => toolbar.setReviewBadge(c),
    onRailOpenChanged: (open) => toolbar.setReviewOpen(open),
    onDrawerOpenChanged: (open) => toolbar.setDiffOpen(open)
  })

  const diagnosticsDrawer = createDiagnosticsDrawer({
    onJumpToIssue: (issue) => void jumpToProjectLocation(issue.file, issue.line ?? 1, true),
    onQuickFix: (issue, fix) => void templateExport.runQuickFix(issue, fix),
    onAskAgentForIssue: (issue) => void reviewWiring.openAskAgentForIssue(issue),
    onPauseAutoCompile: () => void templateExport.pauseAutoCompile(),
    onConfigureSshCompile: () => void templateExport.configureSshCompile(),
    onRecompile: () => void compileNow(),
    onRunPreflight: (blind) => void runPreflightChecks(blind),
    onClose: () => { diagnosticsDrawer.setOpen(false); toolbar.setDiagnosticsOpen(false); buildSync.dismissErrors() }
  })
  drawerSlotEl.append(diagnosticsDrawer.element)

  const fileSidebar = mountManagedFileSidebar({
    sidebarSlotEl, getLoc, getProjectKey: () => projectKey,
    onSelectFile: (rel) => void switchToFile(rel), onSaveActiveFile: () => void saveActiveFile(),
    onInsertImage: (rel) => void editorWiring.insertImageReference(rel),
    onOpenInOrcaTab: (rel) => void openInOrcaTab(rel),
    onJumpToOutline: (entry) => void jumpToProjectLocation(entry.rel || entry.file, entry.line, true),
    onRefresh: () => void refreshProjectFiles(), onFilesUpdated: () => refreshProjectFiles(),
    onSwitchToFile: (rel) => switchToFile(rel),
    onEntryMoved: (f, t) => fileSession.handleEntryMoved(f, t),
    onEntryDeleted: (rel) => fileSession.handleEntryDeleted(rel),
    onOpenChanged: (open) => toolbar.setFilesOpen(open)
  })

  const toolbar = mountManagedToolbar({
    getEditorMode: () => editorMode, setEditorMode: (m) => { editorMode = m },
    setModeOnViews: (mode) => { setMode(primaryView, mode, primaryRel); if (secondaryView) setMode(secondaryView, mode, activeRel) },
    setSuggestingMode: (on) => setSuggestingMode(on),
    setSpellcheckEnabled: (enabled) => editorWiring.setSpellcheckEnabled(enabled, { persist: true }),
    togglePdf: () => layout.setPdfPaneVisible(!layout.isPdfVisible()),
    toggleFiles: () => {
      const next = !fileSidebar.isOpen()
      fileSidebar.setOpen(next); toolbar.setFilesOpen(next)
      if (projectKey) writeProjectSession(projectKey, { sidebarOpen: next })
    },
    toggleReview: () => {
      const rail = reviewWiring.ensureReviewRail()
      const next = !rail.isOpen(); rail.setOpen(next); toolbar.setReviewOpen(next)
    },
    toggleDiff: () => {
      const dr = reviewWiring.ensureReviewDrawer()
      const next = !dr.isOpen(); dr.setOpen(next); toolbar.setDiffOpen(next)
    },
    toggleDiagnostics: () => {
      const next = !diagnosticsDrawer.isOpen()
      diagnosticsDrawer.setOpen(next); toolbar.setDiagnosticsOpen(next)
      if (!next) buildSync.dismissErrors()
    },
    compileNow: () => void compileNow(), openPalette: () => void openPalette(), openShortcuts: () => openShortcutsModal(),
    runFormat: (a) => editorWiring.runFormatAction(a), insertSymbol: (c) => editorWiring.insertSymbol(c),
    insertTableSize: (r, c) => editorWiring.insertTableSize(r, c), saveActiveFile: () => void saveActiveFile(),
    onCite: () => editorWiring.openCiteModal(), onAskAgent: () => reviewWiring.openAskAgentForSelection(),
    onNewFromTemplate: () => templateExport.openTemplateModal(), onExportBundle: () => templateExport.openBundleModal(),
    onToggleFocus: () => focusController.toggle(), onRunPreflight: () => void runPreflightChecks(false),
    onCycleAgentEdits: () => { if (!nextOutsideEdit(activeViewNow())) showToast(uiText('paletteNextAgentEditEmpty'), 'info') },
    onBudgetOverride: (ov) => { venueOverride = ov; if (lastProjectData) refreshBudgetAndHeatmap(lastProjectData) },
    getPrimaryText: () => primaryView.state.doc.toString(),
    replacePrimaryBudgetComment: (nextText) => primaryView.dispatch({ changes: { from: 0, to: primaryView.state.doc.length, insert: nextText }, userEvent: 'input.budget' }),
    setVenueOverride: (ov) => { venueOverride = ov }, showToast, collabElement: reviewWiring.getCollabBadge().element
  })
  editorPaneEl.prepend(toolbar.editorBar)

  const layout = createSplitLayoutController({
    appEl: shellEl, workbenchEl: mainSplitEl, editorPaneEl, pdfSlotEl, dividerEl, getPdfPane: () => pdfPane,
    onPdfVisibleChanged: (vis) => {
      toolbar.setPdfOpen(vis)
      if (sessionId) void orca.plugin.request('latex.visibility', { sessionId, visible: vis }).catch(() => undefined)
    }
  })

  const editorWiring = createEditorWiringController({
    getSessionId: () => sessionId, getLoc, getLocation: () => currentLocation,
    getCitations: () => lastProjectData?.citations ?? [],
    getBibFiles: () => lastProjectData?.files.bib ?? [],
    getPackages: () => lastProjectData?.packages ?? [],
    pastePillHostEl: editorHostEl,
    getActiveRel: () => activeRel || primaryRel, getActiveView: activeViewNow,
    getPrimaryView: () => primaryView, getSecondaryView: () => secondaryView,
    getToolbar: () => toolbar, getImageStore: () => imageStore, isTexFile,
    jumpToProjectLocation: (f, l, r) => jumpToProjectLocation(f, l, r),
    openReviewComposer: (m) => reviewWiring.openReviewComposer(m),
    onPickCitation: (q, ins) => pickFromZotero(q, ins),
    onAfterBibChange: () => { void refreshProjectFiles(); void refreshProjectMetadata() },
    showToast,
    onSpellcheckChanged: (enabled) => { if (projectKey) writeProjectSession(projectKey, { spellcheck: enabled }) }
  })

  const templateExport = createTemplateExportController({
    getLoc, getActiveView: activeViewNow, isTexActive: () => isTexFile(activeRel || primaryRel),
    isPrimaryEmpty: () => primaryView.state.doc.toString().trim().length === 0,
    insertTemplateIntoPrimary: (text) => {
      primaryView.dispatch({ changes: { from: 0, to: primaryView.state.doc.length, insert: text }, userEvent: 'input.template' })
      primaryView.focus()
    },
    switchToFile: (rel) => switchToFile(rel).then(() => undefined),
    refreshProjectFiles: () => refreshProjectFiles(), compileNow: () => compileNow(),
    openCiteModal: (opts) => editorWiring.openCiteModal(opts), pickFromZotero: (q, ins) => pickFromZotero(q, ins),
    getSshInfo: () => ({ isRemoteWorkspace: lastIsRemote, hostLabel: lastHostLabel, toolsFound: lastToolsInfo.found, distribution: lastToolsInfo.distribution, engines: lastToolsInfo.engines, message: lastToolsInfo.message }),
    onAfterEnableRemoteCompile: async () => {
      if (!sessionId) await reattachAfterRemoteOptIn()
    },
    onToolsUpdated: (tools) => {
      lastToolsInfo = tools; pdfPane?.setToolsFound?.(tools.found)
      const engLabel = tools.engines?.join(', ') || tools.distribution || ''
      if (engLabel) pdfPane?.setDetectedEngineInfo(engLabel)
    },
    showToast
  })

  function ensurePdfPane(): PdfPaneController {
    if (pdfPane) return pdfPane
    pdfPane = mountManagedPdfPane({
      pdfSlotEl, getProjectKey: () => projectKey, getResolvedTheme: () => currentColorScheme,
      getToolsFound: () => lastToolsInfo.found, isPdfVisible: () => layout.isPdfVisible(),
      onInverseSync: (pt) => void handleInverseSync(pt),
      onOpenDiagnostics: () => { diagnosticsDrawer.setOpen(true); toolbar.setDiagnosticsOpen(true) },
      onReturnToLivePdf: () => {
        pdfPane?.clearDiffBanner()
        const snap = buildSync.getLastSnapshot()
        if (snap?.rev) void loadPdfFromWorker(snap.rev, snap.chunks ?? 0)
      },
      onDownload: (bytes) => void saveAsOrDownload('document.pdf', 'application/pdf', bytes, (m) => showToast(m, 'error')),
      onOutlineJump: (e) => void jumpToProjectLocation(e.rel || e.file, e.line, true),
      onPresentBeamer: () => void openBeamerPresenter(), onWelcomeCompile: () => void compileNow(),
      onWelcomeToggleMode: () => {
        const curRel = activeRel || primaryRel, tex = isTexFile(curRel)
        const next: EditorMode = editorMode === 'visual' ? 'code' : 'visual'
        editorMode = next
        toolbar.setMode(next, { disabled: !tex, reason: tex ? undefined : uiText('codeForcedNonTex', { ext: extOfRel(curRel) || 'non-TeX' }) })
        setMode(primaryView, next, primaryRel || curRel); if (secondaryView) setMode(secondaryView, next, curRel)
      },
      onWelcomeAskAgent: () => reviewWiring.openAskAgentForSelection(),
      onPauseAutoCompile: () => void templateExport.pauseAutoCompile(),
      onConfigureSshCompile: () => void templateExport.configureSshCompile(),
      onEnableRemoteCompile: () => enableRemoteCompileAndReattach()
    })
    return pdfPane
  }

  function scheduleOverlaySync(delayMs = LOCAL_OVERLAY_DEBOUNCE_MS): void {
    if (overlayTimer !== null) window.clearTimeout(overlayTimer)
    overlayTimer = window.setTimeout(() => { overlayTimer = null; void pushOverlaysToWorker() }, delayMs)
  }

  const buildDiagnosticsExt = () =>
    buildSharedDiagnosticsExtension({
      getSessionId: () => sessionId, getBuildRev: () => lastBuildRev, hasPdf: () => Boolean(pdfPane?.hasDocument()),
      imageStore, getPageHeightsPt: () => pdfPane?.getPageHeightsPt() ?? [],
      renderCrop: (p, r, s, k) => (pdfPane ? pdfPane.renderCrop(p, r, s, k) : Promise.resolve(null)),
      onAskAgentForIssue: (i) => void reviewWiring.openAskAgentForIssue(i),
      onQuickFix: (i, f) => void templateExport.runQuickFix(i, f),
      onJumpToLocation: (f, l) => void jumpToProjectLocation(f, l, true)
    })

  const buildSharedExtensions = (isPrimary: boolean) =>
    buildSharedEditorExtensions({
      isPrimary, imageStore, pictureStore, onSyncForward: () => void syncForward(), onSecondaryActivity: () => {},
      onPlainPaste: (v, from, to, t) => editorWiring.handlePlainPaste(v, from, to, t),
      onPlainPasteDismiss: () => editorWiring.dismissPastePill(),
      onDropFiles: (_v, f, p) => editorWiring.handleDroppedImages(f, p)
    })

  const railExt = () => [
    reviewExtension({
      onHoverItem: (id) => reviewWiring.ensureReviewRail().setHoverId(id),
      onSelectItem: (id) => reviewWiring.ensureReviewRail().setActiveId(id),
      onRevealLine: (view, line) => view.dispatch({ effects: revealLine.of(line) })
    }),
    reviewWiring.ensureReviewRail().getExtension()
  ]

  const editorActions = () =>
    buildEditorActionsHost({
      getActiveView: activeViewNow, getActiveRel: () => activeRel || primaryRel,
      hasPdf: () => Boolean(pdfPane?.hasDocument()), isTexFile,
      isSuggesting: () => suggestingMode, setSuggestingMode,
      openReviewComposer: (m) => reviewWiring.openReviewComposer(m),
      openCiteModal: (o) => editorWiring.openCiteModal(o),
      onSmartConvertSelection: (v, from, to, t) => { void editorWiring.convertSelectionWithSmartPaste(v, from, to, t) },
      openAskAgentForSelection: () => reviewWiring.openAskAgentForSelection(),
      syncForward, jumpToTarget: (t) => editorWiring.jumpToTarget(t),
      getMenuContainer: () => shellEl,
      resolveTrackIds: (ids, action) => reviewWiring.resolveTrackIds(ids, action)
    })
  const agentLensOpts = () => buildAgentLensOptions((count) => toolbar.setAgentEditCount(count))

  const primaryView = createEditor({
    parent: primaryEditorHostEl, text: '', readOnly: false, mode: editorMode, boundaries: boundariesMode,
    spellcheck: editorWiring.isSpellcheckEnabled(), trackAuthor: reviewAuthor,
    agentLens: agentLensOpts(), editorActions: editorActions(),
    onLocalChange: (view) => {
      fileSession.noteLocalEdit(primaryRel || 'main.tex', () => view.state.doc.toString())
      editorWiring.updateWordStats()
      if (suggestingMode) reviewWiring.scheduleTrackedSync()
    },
    onUpdate: () => editorWiring.updateWordStats(),
    diagnostics: buildDiagnosticsExt(), review: railExt(), extensions: buildSharedExtensions(true)
  })
  reviewWiring.attachEditorView(primaryView)

  const fileSession = createFileSessionController({
    storage: createOrcaFileSessionStorage(),
    readFile: (sid, rel) => orca.plugin.request('project.readFile', { ...getLoc(), sessionId: sid, rel }, { timeoutMs: 45_000 }),
    writeFile: (sid, rel, text, baseSha256) =>
      orca.plugin.request(
        'project.writeFile',
        { ...getLoc(), sessionId: sid, rel, text, ...(baseSha256 !== undefined ? { baseSha256 } : {}) },
        { timeoutMs: 45_000 }
      ),
    createSecondaryState: ({ rel, text }) =>
      createEditorState({
        text, readOnly: false, mode: editorMode, boundaries: boundariesMode, fileName: rel,
        suggesting: isTexFile(rel) ? suggestingMode : false, spellcheck: editorWiring.isSpellcheckEnabled(),
        trackAuthor: reviewAuthor, agentLens: agentLensOpts(), editorActions: editorActions(),
        onLocalChange: (view) => {
          fileSession.noteLocalEdit(rel, () => view.state.doc.toString())
          editorWiring.updateWordStats()
          if (suggestingMode && isTexFile(rel)) reviewWiring.scheduleTrackedSync()
        },
        onUpdate: () => editorWiring.updateWordStats(),
        diagnostics: buildDiagnosticsExt(), review: railExt(), extensions: buildSharedExtensions(false)
      }),
    getViewState: () => activeViewNow().state,
    setViewState: (state) => {
      const targetRel = fileSession.getActiveRel()
      const isPrimary = !fileSession.getPrimaryRelPath() || targetRel === fileSession.getPrimaryRelPath()
      primaryEditorHostEl.hidden = !isPrimary; primaryEditorHostEl.style.display = isPrimary ? 'flex' : 'none'
      secondaryEditorHostEl.hidden = isPrimary; secondaryEditorHostEl.style.display = isPrimary ? 'none' : 'flex'
      secondaryBannerEl.hidden = isPrimary
      if (isPrimary) { if (primaryView.state !== state) primaryView.setState(state) }
      else {
        if (!secondaryView) { secondaryView = new EditorView({ parent: secondaryEditorHostEl, state }); setAgentLensEnabled(secondaryView, agentEditLensOn) }
        else secondaryView.setState(state)
        secondaryBannerEl.textContent = targetRel
      }
    },
    focusView: () => activeViewNow().focus(),
    applyMergedToActiveView: (text) => replaceText(activeViewNow(), text),
    applyMergedToBackgroundState: (state, text) =>
      state.update({ changes: { from: 0, to: state.doc.length, insert: text }, annotations: [fromOutside.of(true), Transaction.addToHistory.of(false)], userEvent: 'outside' }).state,
    flushPrimaryDocument: async () => { if (docSession) await docSession.flush() },
    onPrimaryChange: (text) => { if (docSession) docSession.change(text) },
    onDirtyChanged: (dirtyRels, activeDirty, rel) => { fileSidebar.setDirtyFiles(dirtyRels); toolbar.setDirty(activeDirty, activeDirty ? rel : undefined) },
    onFileSwitched: (rel) => {
      editorWiring.dismissPastePill()
      activeRel = rel
      if (projectKey) writeProjectSession(projectKey, { activeRel: rel })
      const view = activeViewNow(), tex = isTexFile(rel)
      setMode(view, editorMode, rel); setSpellcheck(view, editorWiring.isSpellcheckEnabled())
      setSuggesting(view, tex ? suggestingMode : false, reviewAuthor); setAgentLensEnabled(view, agentEditLensOn)
      imageStore.setLocation(dirOfRel(rel), baseOfRel(rel))
      toolbar.setSuggesting(tex ? suggestingMode : false, { disabled: !tex, reason: tex ? undefined : uiText('onlyForTexFiles') })
      toolbar.setMode(editorMode, { disabled: !tex, reason: tex ? undefined : uiText('codeForcedNonTex', { ext: extOfRel(rel) || 'non-TeX' }) })
      toolbar.setAgentEditCount(getOutsideEdits(view.state).length)
      fileSidebar.setActiveFile(rel); reviewWiring.syncReviewToEditor(); reviewWiring.syncTrackedInActiveView(); editorWiring.updateWordStats()
    },
    onOverlaySyncNeeded: (delayMs) => scheduleOverlaySync(delayMs),
    onAfterSecondarySave: async ({ rel }) => { showToast(uiText('savedFile', { path: rel }), 'success'); void pushOverlaysToWorker() },
    onToast: (msg) => showToast(msg, 'info'), getEditableProjectRels: () => editableProjectRels,
    messages: { fileMerged: (file) => uiText('fileMerged', { file }), fileMergeConflict: (file) => uiText('fileMergeConflict', { file }), saveFailed: (f, d) => `${f}: ${d}` },
    conflictMarker: CONFLICT_OUTSIDE
  })
  fileSession.setPrimaryState(primaryView.state)

  const focusController = createFocusController({
    appRoot: shellEl, getWordCount: () => lastProjectData?.bodyWordCount ?? lastProjectData?.words ?? 0,
    onToggle: (active) => { layout.setFocusModeVisual(active); toolbar.setFocusOpen(active) }
  })

  function setSuggestingMode(next: boolean): void {
    const tex = isTexFile(activeRel || primaryRel)
    suggestingMode = tex ? next : false
    toolbar.setSuggesting(suggestingMode, { disabled: !tex, reason: tex ? undefined : uiText('onlyForTexFiles') })
    setSuggesting(primaryView, suggestingMode && isTexFile(primaryRel || 'main.tex'), reviewAuthor)
    if (secondaryView) setSuggesting(secondaryView, suggestingMode && tex, reviewAuthor)
  }

  async function pushOverlaysToWorker(): Promise<void> {
    if (!sessionId) return
    try {
      fileSession.snapshotActiveState()
      const overlays: Array<{ file: string; text?: string; textId?: string }> = []
      const pPayload = await uploadLargeText(fileSession.getPrimaryText())
      overlays.push({ file: primaryRel, ...pPayload })
      for (const [rel, sec] of fileSession.listSecondaries()) {
        const txt = activeRel === rel && secondaryView ? secondaryView.state.doc.toString() : sec.editorState.doc.toString()
        overlays.push({ file: rel, ...(await uploadLargeText(txt)) })
      }
      await orca.plugin.request('latex.update', { sessionId, file: primaryRel, ...pPayload, overlays })
    } catch { /* Ignore shutdown race */ }
  }

  async function compileNow(): Promise<void> {
    await pushOverlaysToWorker()
    if (!sessionId) return
    const next = await orca.plugin.request('latex.compile', { sessionId })
    if (next) await buildSync.handleSnapshot(next)
  }

  async function saveActiveFile(): Promise<void> {
    if (activeRel && activeRel !== primaryRel) { await fileSession.saveActiveFile({ ifDirty: true }); return }
    if (docSession) { docSession.change(primaryView.state.doc.toString()); await docSession.flush(); showToast(uiText('saved'), 'success') }
  }

  async function switchToFile(rel: string): Promise<void> {
    const clean = normRel(rel)
    if (clean) await fileSession.switchToFile(clean)
  }

  async function refreshProjectFiles(): Promise<void> {
    if (!projectDir && !sessionId) return
    const res = await orca.plugin.request('project.listFiles', getLoc(), { timeoutMs: 45_000 })
    if (res?.files) {
      editableProjectRels = new Set(res.files.filter((f) => f.editable).map((f) => normRel(f.rel)))
      fileSidebar.setFiles(res.files, { dirs: res.dirs, projectDir: res.projectDir || projectDir, isRemote: res.isRemote })
    }
  }

  async function reloadOpenFilesAfterSync(): Promise<void> {
    await refreshProjectFiles()
    for (const [rel] of fileSession.listSecondaries()) {
      const res = await orca.plugin.request('project.readFile', { ...getLoc(), rel }).catch(() => null)
      if (res && typeof res.text === 'string') fileSession.reconcileExternalFileUpdate(rel, res.text, res.sha256, { mode: 'merge' })
    }
  }

  async function openInOrcaTab(rel: string): Promise<void> {
    if (sessionId) await orca.plugin.request('latex.open', { sessionId, file: normRel(rel) })
  }

  async function jumpToProjectLocation(fileOrRel: string | null | undefined, line: number, revealSource: boolean): Promise<void> {
    const clean = fileOrRel ? normRel(fileOrRel) : normRel(activeRel || primaryRel)
    if (clean && clean !== normRel(activeRel || primaryRel)) await switchToFile(clean)
    const targetView = activeViewNow(), targetLine = Math.max(1, line || 1)
    jumpToLine(targetView, targetLine, { revealSource, focus: true })
    if (revealSource) targetView.dispatch({ effects: revealLine.of(targetLine) })
  }

  async function loadPdfFromWorker(rev: number, chunks: number): Promise<boolean> {
    const bytes = await fetchPdfFromWorker(sessionId, rev, chunks)
    if (!bytes) return false
    lastBuildRev = rev
    await ensurePdfPane().showLivePdf(bytes, rev)
    if (lastProjectData) refreshBudgetAndHeatmap(lastProjectData)
    return true
  }

  function refreshBudgetAndHeatmap(data: ProjectData): void {
    const activeView = activeViewNow()
    const line = activeView.state.doc.lineAt(activeView.state.selection.main.from).number
    updateProjectMetricsAndOutline({
      data, activeDocText: primaryView.state.doc.toString(), activeLine: line, activeRel: activeRel || primaryRel,
      venueOverride, issues: buildSync.getLastIssues(), reviewState: reviewWiring.getReviewState(),
      toolbar, fileSidebar, pdfPane, bodyEndHit: lastBodyEndHit,
      onJumpToOutline: (entry) => void jumpToProjectLocation(entry.rel || entry.file, entry.line, true)
    })
  }

  async function refreshProjectMetadata(): Promise<void> {
    if (!sessionId) return
    const proj = await orca.plugin.request('latex.project', { sessionId }).catch(() => null)
    if (!proj) return
    lastProjectData = proj
    setProjectMetadata(primaryView, proj)
    if (secondaryView) setProjectMetadata(secondaryView, proj)
    pdfPane?.setDocumentClass?.(proj.documentClass ?? null)
    pdfPane?.setWordCount?.(proj.bodyWordCount ?? proj.words ?? 0)
    if (proj.labels) pdfPane?.setLabelsForDiff?.(proj.labels)
    editorWiring.refreshCiteEntries()
    const loc = proj.bodyEndLocation
    if (loc && pdfPane?.hasDocument() && lastBuildRev > 0) {
      const revAtStart = lastBuildRev
      const hits = await syncForwardBatch(sessionId, revAtStart, [{ file: normRel(loc.rel || loc.file), line: loc.line }])
      if (revAtStart === lastBuildRev) lastBodyEndHit = hits[0] ? { page: hits[0].page, y: (hits[0].boxes[0]?.y ?? 0) + (hits[0].boxes[0]?.h ?? 0) } : null
    } else lastBodyEndHit = null
    refreshBudgetAndHeatmap(proj)
  }

  const buildSync = createBuildSyncController({
    hasPdfDocument: () => Boolean(pdfPane?.hasDocument()),
    setPdfEmpty: (t, s) => pdfPane?.setEmpty(t, s),
    setPdfStale: (s, c) => pdfPane?.setStale(s, c),
    setToolbarBuildState: (snap) => {
      toolbar.setBuildState(snap)
      if (snap?.engine) pdfPane?.setDetectedEngineInfo(snap.engine)
      if (snap?.hostLabel !== undefined) lastHostLabel = snap.hostLabel
      if (snap?.isRemote !== undefined) lastIsRemote = snap.isRemote
    },
    setFocusBuildStatus: (s, l) => focusController.setBuildStatus(s, l),
    setEditorDiagnostics: (issues) => { setDiagnostics(primaryView, issues); if (secondaryView) setDiagnostics(secondaryView, issues) },
    updateDiagnosticsDrawer: (data) => { diagnosticsDrawer.update(data); pdfPane?.setToolsFound?.(lastToolsInfo.found) },
    openDiagnosticsDrawer: () => { diagnosticsDrawer.setTab('issues'); diagnosticsDrawer.setOpen(true); toolbar.setDiagnosticsOpen(true) },
    clearSyncForwardCache: () => clearSyncForwardCache(sessionId),
    loadPdf: (rev, chunks) => loadPdfFromWorker(rev, chunks),
    onRefreshMetadata: () => refreshProjectMetadata(),
    messages: { compiling: uiText('compiling'), buildFailed: uiText('buildFailed'), remoteHost: (host) => uiText('remoteHostBadge', { host }) }
  })

  const reviewCollab = createReviewCollabController({
    getTarget: () => ({ hostKey, workspaceId, projectDir }),
    onReviewChanged: () => reviewWiring.loadReviewState({ reconcile: true }),
    onCollabChanged: (status) => reviewWiring.applyCollabStatus(status),
    onAgentEdited: (ev) => {
      recordPendingAgentEdit(ev)
      const rel = normRel(ev.rel), attr = { agent: ev.agent, terminalId: ev.terminalId, at: ev.at, file: rel }
      if (rel === normRel(primaryRel)) applyAgentAttribution(primaryView, attr)
      else if (secondaryView && rel === normRel(activeRel)) applyAgentAttribution(secondaryView, attr)
    },
    onResultsChanged: () => refreshProjectMetadata()
  })

  async function syncForward(explicitLine?: number): Promise<void> {
    if (!sessionId) return
    const view = activeViewNow()
    const line = explicitLine ?? view.state.doc.lineAt(view.state.selection.main.from).number
    const hits = await syncForwardBatch(sessionId, lastBuildRev, [{ file: normRel(activeRel || primaryRel), line }])
    if (hits[0]) { layout.setPdfPaneVisible(true); ensurePdfPane().reveal(hits[0].page, hits[0].boxes) }
  }

  async function handleInverseSync(pt: { page: number; x: number; y: number }): Promise<void> {
    if (!sessionId) return
    const hit = await orca.plugin.request('latex.syncInverse', { sessionId, ...pt })
    if (hit?.file || hit?.rel) await jumpToProjectLocation(hit.rel ?? hit.file, hit.line, true)
  }

  const stepIssue = (direction: 1 | -1): Issue | null => {
    const issues = extractIssuesFromSnapshot(buildSync.getLastSnapshot())
    if (issues.length === 0) return null
    lastIssueIndex = (lastIssueIndex + direction + issues.length) % issues.length
    const issue = issues[lastIssueIndex]
    void jumpToProjectLocation(issue.file, issue.line ?? 1, true)
    diagnosticsDrawer.setOpen(true); toolbar.setDiagnosticsOpen(true)
    return issue
  }

  const pickFromZotero = (query?: string, insertCite = true) =>
    pickFromZoteroAndInsert({ sessionId, projectDir, workspaceId, hostKey, view: activeViewNow(), query, insertCite, showToast })

  const runPreflightChecks = async (blind: boolean) => {
    if (!sessionId) return
    diagnosticsDrawer.setPreflightReport(await orca.plugin.request('latex.preflight', { sessionId, blind }))
    diagnosticsDrawer.setTab('preflight'); diagnosticsDrawer.setOpen(true); toolbar.setDiagnosticsOpen(true)
  }

  const openBeamerPresenter = async () => { beamerPresenter = await openBeamerPresenterWithPane({ pane: ensurePdfPane(), notes: lastProjectData?.beamerNotes ?? [], existing: beamerPresenter }) }
  const openShortcutsModal = () => { (shortcutsModal ??= createShortcutsModal()).open() }

  async function openPalette(initialQuery?: string): Promise<void> {
    if (!palette) {
      const { createPalette } = await import('./ui/palette')
      palette = createPalette({
        getView: activeViewNow, getProjectData: () => lastProjectData, getActions: () => buildPaletteActions(cmdDeps),
        onJumpToFileLine: (f, l) => jumpToProjectLocation(f, l, true), onOpenFile: (r) => switchToFile(r), onOpenShortcuts: openShortcutsModal
      })
    }
    palette.open(initialQuery)
  }

  const cmdDeps = {
    compileNow, syncForward: () => syncForward(), togglePdf: () => layout.setPdfPaneVisible(!layout.isPdfVisible()),
    toggleSidebar: () => {
      const next = !fileSidebar.isOpen(); fileSidebar.setOpen(next); toolbar.setFilesOpen(next)
      if (projectKey) writeProjectSession(projectKey, { sidebarOpen: next })
    },
    openOutlineTab: () => {
      fileSidebar.setOpen(true); toolbar.setFilesOpen(true); fileSidebar.setActiveTab?.('outline')
      if (projectKey) writeProjectSession(projectKey, { sidebarOpen: true, sidebarTab: 'outline' })
    },
    toggleFocusMode: () => focusController.toggle(), toggleSuggesting: () => setSuggestingMode(!suggestingMode),
    toggleSpellcheck: () => editorWiring.toggleSpellcheck(),
    setPdf2Up: (on: boolean) => ensurePdfPane().setLayoutMode?.(on ? 'two-up' : 'single'),
    isPdf2Up: () => ensurePdfPane().getLayoutMode?.() === 'two-up',
    setPdfFitPage: () => ensurePdfPane().setZoom('fit-page'),
    openTemplateModal: () => templateExport.openTemplateModal(), openBundleModal: () => templateExport.openBundleModal(),
    openPalette: (q?: string) => void openPalette(q), openShortcutsModal,
    openDiagnosticsDrawer: () => { diagnosticsDrawer.setOpen(true); toolbar.setDiagnosticsOpen(true) },
    stepIssue, openReviewRail: () => reviewWiring.openReviewRail(),
    openReviewComposer: (m: 'comment' | 'suggestion') => reviewWiring.openReviewComposer(m),
    stepReviewItem: (d: 1 | -1) => reviewWiring.stepReviewItem(d),
    acceptNextTracked: () => reviewWiring.acceptNextTracked(), rejectNextTracked: () => reviewWiring.rejectNextTracked(),
    jumpToNextAgentEdit: async () => {
      const view = activeViewNow(), hit = nextOutsideEdit(view)
      if (!hit) return false
      jumpToLine(view, view.state.doc.lineAt(hit.from).number, { revealSource: true, focus: true })
      return true
    },
    acceptAllAgentEdits: async () => { keepAllOutsideEdits(activeViewNow()) },
    openAskAgentForSelection: () => reviewWiring.openAskAgentForSelection(),
    openCollabWizard: () => reviewWiring.openCollabWizard(), refreshCollabStatus: () => reviewWiring.refreshCollabStatus(),
    openIgnoreModal: () => reviewWiring.openIgnoreModal(), runPreflight: () => runPreflightChecks(false),
    openCiteModal: () => editorWiring.openCiteModal(), openSshSetup: () => templateExport.configureSshCompile(),
    pickFromZotero: async () => { await pickFromZotero(undefined, true) },
    openBeamerPresenter, saveActiveFile,
    runFormatAction: (a: Parameters<typeof editorWiring.runFormatAction>[0]) => editorWiring.runFormatAction(a),
    getPdfPane: () => pdfPane, getPdfSlotEl: () => pdfSlotEl, getActiveView: activeViewNow, showToast
  }

  const disposeKeyboard = createKeyboardController(cmdDeps)
  const syncSettingsFromHost = () =>
    syncHostTypographyAndSpellcheck(
      (enabled) => editorWiring.setSpellcheckEnabled(enabled, { persist: false }),
      (s) => {
        reviewAuthor = s.reviewAuthor; agentEditLensOn = s.agentEditLens
        setAgentLensEnabled(primaryView, agentEditLensOn)
        if (secondaryView) setAgentLensEnabled(secondaryView, agentEditLensOn)
        pdfPane?.setLayoutDiffFlashEnabled(s.layoutDiffFlash)
      }
    )

  shellEl.append(toolbar.element, workbenchEl, toastHostEl)
  appEl.append(shellEl)

  function handleUnattachedResult(attached: { problems?: string[] } | null | undefined): void {
    const problems = Array.isArray(attached?.problems) ? attached.problems : []
    const isRemoteDisabled = problems.some((p) => /remoteCompile/i.test(p))
    const pane = ensurePdfPane()
    if (isRemoteDisabled) {
      lastIsRemote = true
      remoteCompileDisabledShown = true
      pane.setRemoteCompileDisabled?.(true)
      toolbar.setCustomStatus('idle', uiText('remoteSshLabel'), problems[0])
      return
    }
    remoteCompileDisabledShown = false
    pane.setRemoteCompileDisabled?.(false)
    if (problems.length > 0) {
      pane.setEmpty(uiText('couldNotStart'), problems[0])
    }
  }

  async function reattachAfterRemoteOptIn(): Promise<void> {
    if (attachInFlight) return
    remoteCompileDisabledShown = false
    pdfPane?.setRemoteCompileDisabled?.(false)
    pdfPane?.setEmpty(uiText('compiling'), '')
    await attachDocument()
    if (sessionId && !waitLoopRunning) void startWaitLoop()
  }

  async function enableRemoteCompileAndReattach(): Promise<void> {
    try {
      if (typeof orca !== 'undefined' && orca.settings?.set) {
        await orca.settings.set('remoteCompile', true)
      }
      await reattachAfterRemoteOptIn()
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  async function attachDocument(explicitPath?: string): Promise<void> {
    if (attachInFlight) return
    attachInFlight = true
    imageStore.beginAttach()
    try {
      const payload = await uploadLargeText(docSession ? docSession.value : primaryView.state.doc.toString())
      const attached = await orca.plugin.request(
        'latex.attach',
        { ...payload, ...(explicitPath ? { path: explicitPath } : {}) },
        { timeoutMs: 45_000 }
      )
      if (!attached?.sessionId) {
        handleUnattachedResult(attached)
        return
      }
      remoteCompileDisabledShown = false
      sessionId = attached.sessionId; if (attached.hostId) hostKey = attached.hostId
      workspaceId = attached.workspaceId ?? null; projectDir = attached.projectDir || ''
      primaryRel = normRel(attached.rel || attached.file || ''); activeRel = primaryRel
      lastIsRemote = Boolean(attached.isRemote); projectKey = `${hostKey}:${projectDir}`
      fileSession.setLocation({ sessionId, projectDir, workspaceId, hostId: hostKey, primaryRelPath: primaryRel })
      imageStore.setSessionId(sessionId); imageStore.setLocation(dirOfRel(primaryRel), baseOfRel(primaryRel))
      imageStore.finishAttach()

      const persisted = await hydrateProjectSessionFromStorage(projectKey)
      const pane = ensurePdfPane()
      pane.setRemoteCompileDisabled?.(false)
      applyPersistedUiState({ persisted, fileSidebar, pane, setSpellcheck: (on) => editorWiring.setSpellcheckEnabled(on, { persist: false }) })
      toolbar.setFilesOpen(fileSidebar.isOpen())

      await Promise.allSettled([
        orca.plugin.request('tex.tools', { sessionId }, { timeoutMs: 45_000 }).then((toolsRes) => {
          if (!toolsRes) return
          lastToolsInfo = toolsRes
          pane.setToolsFound?.(toolsRes.found !== false)
          const engLabel = toolsRes.engines?.join(', ') || toolsRes.distribution || ''
          if (engLabel) pane.setDetectedEngineInfo(engLabel)
        }),
        attached.state ? buildSync.handleSnapshot(attached.state) : Promise.resolve(),
        orca.plugin.request('project.getTreePrefs', getLoc(), { timeoutMs: 45_000 }).then((treePrefs) => {
          if (treePrefs) fileSidebar.setTreePrefs(treePrefs)
        }),
        refreshProjectFiles()
          .then(() => fileSession.restoreSecondaryDrafts())
          .catch((err) => console.warn('Lumen TeX: refreshProjectFiles failed', err)),
        reviewWiring.loadReviewState({ reconcile: true }),
        reviewWiring.refreshCollabStatus()
      ])

      editorWiring.updateWordStats()
      if (persisted.activeRel && persisted.activeRel !== primaryRel) await switchToFile(persisted.activeRel).catch(() => undefined)
    } finally {
      attachInFlight = false
      imageStore.finishAttach()
    }
  }

  async function startWaitLoop(): Promise<void> {
    if (waitLoopRunning) return
    waitLoopRunning = true
    try {
      while (!waitStopped && sessionId) {
        try {
          const snap = await orca.plugin.request('latex.wait', { sessionId, since: buildSync.getLastBuildVersion() })
          if (waitStopped) break
          if (snap) await buildSync.handleSnapshot(snap)
        } catch {
          if (waitStopped) break
          await new Promise((r) => window.setTimeout(r, 800))
        }
      }
    } finally {
      waitLoopRunning = false
    }
  }

  if (typeof orca === 'undefined' || !orca.document) {
    showToast(uiText('couldNotStart'), 'error')
  } else {
    try {
      imageStore.beginAttach()
      docSession = await startDocumentSession()
      docSession.onReplace((nextText) => {
        replaceText(primaryView, nextText); fileSession.setPrimaryState(primaryView.state)
        editorWiring.updateWordStats(); scheduleOverlaySync(20)
      })
      replaceText(primaryView, docSession.value, { skipLens: true }); setReadOnly(primaryView, docSession.readOnly)
      fileSession.setPrimaryState(primaryView.state)

      disposeLifecycle = bindHostLifecycleListeners({
        onTheme: (scheme) => { currentColorScheme = scheme; applyColorTheme(scheme, { primaryView, secondaryView, pdfPane }) },
        onSettingsChanged: () => {
          void syncSettingsFromHost()
          if (!sessionId && remoteCompileDisabledShown && typeof orca !== 'undefined' && orca.settings?.get) {
            void orca.settings.get().then((all) => {
              if (all && typeof all === 'object' && (all as Record<string, unknown>).remoteCompile === true) {
                void reattachAfterRemoteOptIn()
              }
            }).catch(() => undefined)
          }
        },
        onFlush: async () => {
          if (docSession) await docSession.flush().catch(() => undefined)
          if (activeRel && activeRel !== primaryRel) {
            // Never block Orca's short editor.flush timeout on remote SSH secondary-file saves.
            void fileSession.saveActiveFile({ ifDirty: true }).catch(() => undefined)
          }
        },
        onBuildChanged: (snap) => void buildSync.handleSnapshot(snap),
        onReviewChanged: (ev) => reviewCollab.handleReviewChanged(ev),
        onCollabChanged: (st) => reviewCollab.handleCollabChanged(st),
        onAgentEdited: (ev) => reviewCollab.handleAgentEdited(ev),
        onResultsChanged: (ev) => reviewCollab.handleResultsChanged(ev),
        onLocaleRefreshed: () => {
          for (const c of [toolbar, fileSidebar, pdfPane, diagnosticsDrawer, reviewWiring, templateExport, editorWiring, shortcutsModal, palette, beamerPresenter]) c?.refreshLocale?.()
        }
      })

      await syncSettingsFromHost(); await attachDocument(); void startWaitLoop()
    } catch (err) {
      imageStore.finishAttach()
      showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const cleanup = () => {
    if (cleaned) return
    cleaned = true; waitStopped = true
    if (overlayTimer !== null) window.clearTimeout(overlayTimer)
    disposeKeyboard(); disposeLifecycle?.(); docSession?.dispose()
    for (const d of [fileSession, buildSync, reviewCollab]) d.dispose()
    for (const c of [layout, templateExport, editorWiring, reviewWiring, pdfPane, toolbar, fileSidebar, diagnosticsDrawer, palette, shortcutsModal, beamerPresenter, focusController, imageStore, pictureStore, primaryView, secondaryView]) c?.destroy()
    if (sessionId && typeof orca !== 'undefined' && orca.plugin?.request) void orca.plugin.request('latex.detach', { sessionId }).catch(() => undefined)
  }

  window.addEventListener('pagehide', cleanup, { once: true })
  window.addEventListener('beforeunload', cleanup, { once: true })
}

void boot()
