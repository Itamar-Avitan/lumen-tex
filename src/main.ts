import { Transaction, type TransactionSpec } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { buildPaletteActions, createKeyboardController, extractIssuesFromSnapshot } from './controllers/commands'
import { createBuildSyncController } from './controllers/build-sync'
import { computeWordStats, buildAgentLensOptions, buildEditorActionsHost, buildSharedDiagnosticsExtension, buildSharedEditorExtensions, createEditorWiringController, extOfRel, fetchPdfFromWorker, pickFromZoteroAndInsert, uploadLargeText } from './controllers/editor-wiring'
import { createFileSessionController } from './controllers/file-session'
import {
  applyColorTheme,
  applyEditorZoom,
  applyPersistedUiState,
  bindEditorWheelZoom,
  bindHostLifecycleListeners,
  createOrcaFileSessionStorage,
  createSplitLayoutController,
  createWorkbenchDom,
  hydrateEditorZoomFromStorage,
  hydrateProjectSessionFromStorage,
  mountManagedFileSidebar,
  mountManagedPdfPane,
  mountManagedToolbar,
  openBeamerPresenterWithPane,
  readBoolPref,
  readEditorModePref,
  readEditorZoomFromHostStorage,
  readEditorZoomPref,
  readSmartIndentPref,
  stepEditorZoom,
  syncHostTypographyAndSpellcheck,
  updateProjectMetricsAndOutline,
  writeBoolPref,
  writeEditorModePref,
  writeEditorZoomPref,
  writeProjectSession,
  writeSmartIndentPref
} from './controllers/layout'
import { createReviewCollabController } from './controllers/review-collab'
import { createReviewWiringController } from './controllers/review-wiring'
import { createTemplateExportController, saveAsOrDownload } from './controllers/template-export'
import { applyAgentAttribution, getOutsideEdits, keepAllOutsideEdits, nextOutsideEdit, recordPendingAgentEdit, setAgentLensEnabled } from './editor/agent-lens'
import { jumpToLine } from './editor/commands'
import { setProjectMetadata } from './editor/completions'
import { setDiagnostics } from './editor/diagnostics'
import { createFocusController, setFocusMode } from './editor/focus'
import { reviewExtension } from './editor/review'
import { createEditor, createEditorState, fromOutside, isTexFile, replaceText, setMode, setQuietDiagnostics, setReadOnly, setSmartIndent, setSpellcheck } from './editor/setup'
import { clearSyncForwardCache, syncForwardBatch } from './editor/sync-batch'
import { historyDelta, setSuggesting } from './editor/track-changes'
import { revealLine } from './editor/visual'
import { uiText } from './i18n/index'
import { ImageStore } from './images'
import { DEFAULT_CITE_FORMAT_SETTINGS, type CiteFormatSettings } from './latex/cite-format'
import { CONFLICT_OUTSIDE } from './merge'
import { PictureStore } from './pictures'
import type { Issue, Loc, ProjectData, TexLocation, BuildReport } from './protocol'
import { start as startDocumentSession } from './sync'
import { createAssistantPanel } from './ui/assistant-panel'
import type { BeamerPresenterController } from './ui/beamer-presenter'
import { createDiagnosticsDrawer } from './ui/diagnostics-drawer'
import { createFileTabs } from './ui/file-tabs'
import type { PaletteController } from './ui/palette'
import type { PdfPaneController } from './ui/pdf-pane'
import { createShortcutsModal, type ShortcutsModalController } from './ui/shortcuts-modal'
import type { EditorMode, VenueBudgetOverride } from './ui/toolbar'

const BOUNDARIES_PREF_KEY = 'lumen-tex:boundaries'
const QUIET_DIAGNOSTICS_PREF_KEY = 'lumen-tex:quiet-diagnostics'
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
  let suggestingMode = false, editorMode: EditorMode = readEditorModePref(), reviewAuthor = 'Author', agentEditLensOn = true
  let editorZoom = applyEditorZoom(readEditorZoomPref())
  let editorZoomPillTimer: number | null = null
  let draftModeOn = false, autoOpenErrorsDrawerOn = false
  let citeFormatSettings: CiteFormatSettings = { ...DEFAULT_CITE_FORMAT_SETTINGS }
  const initialSmartIndent = readSmartIndentPref()
  let quietDiagnosticsOn = readBoolPref(QUIET_DIAGNOSTICS_PREF_KEY, false)
  const boundariesMode = readBoolPref(BOUNDARIES_PREF_KEY, false)
  let venueOverride: VenueBudgetOverride | null = null
  let overlayTimer: number | null = null, waitStopped = false, waitLoopRunning = false, cleaned = false
  let attachInFlight = false, remoteCompileDisabledShown = false
  let compileInFlight = false, compileQueued = false
  let primaryDocSyncTimer: number | null = null, primaryExternalGen = 0
  let primaryViewportSaveTimer: number | null = null, primaryViewportRestored = false
  let pushedPrimaryKey = ''
  const pushedSecKeys = new Map<string, string>()
  let liveWordCount = 0, reloadSeq = 0, focusRefreshInFlight = false, lastFocusRefreshAt = 0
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

  function showToast(
    message: string,
    variant: 'info' | 'success' | 'error' = 'info',
    opts?: { actionLabel?: string; onAction?: () => void }
  ): void {
    if (pdfPane && layout.isPdfVisible()) { pdfPane.showToast(message, variant, opts); return }
    const toast = document.createElement('div')
    toast.className = `lt-toast lt-toast-${variant}`
    toast.setAttribute('role', variant === 'error' ? 'alert' : 'status')
    const msgSpan = document.createElement('span')
    msgSpan.textContent = message
    toast.append(msgSpan)
    if (opts?.actionLabel && opts?.onAction) {
      const actionBtn = document.createElement('button')
      actionBtn.type = 'button'
      actionBtn.className = 'lt-btn lt-btn-sm lt-toast-action'
      actionBtn.textContent = opts.actionLabel
      actionBtn.addEventListener('click', () => {
        toast.remove()
        opts.onAction?.()
      })
      toast.append(actionBtn)
    }
    toastHostEl.append(toast)
    window.setTimeout(() => toast.remove(), opts?.actionLabel ? 6500 : 3600)
  }

  function flushPendingPrimaryChange(): void {
    if (primaryDocSyncTimer !== null) {
      window.clearTimeout(primaryDocSyncTimer)
      primaryDocSyncTimer = null
      if (docSession) docSession.change(primaryView.state.doc.toString())
    }
  }

  const fileTabs = createFileTabs({
    onSelectTab: (rel) => void switchToFile(rel),
    onCloseTab: async (rel, opts) => {
      const closed = await fileSession.closeSecondary(rel, opts)
      if (closed) pushedSecKeys.delete(normRel(rel))
    },
    onOpenInOrcaTab: (rel) => void openInOrcaTab(rel),
    onTabsChanged: (openTabs) => {
      if (projectKey) writeProjectSession(projectKey, { openTabs })
    }
  })
  secondaryBannerEl.replaceWith(fileTabs.element)

  function setDiagnosticsDrawerOpen(open: boolean): void {
    if (open) {
      const dr = reviewWiring.getReviewDrawer()
      if (dr?.isOpen()) {
        dr.setOpen(false)
        toolbar.setDiffOpen(false)
      }
    }
    diagnosticsDrawer.setOpen(open)
    toolbar.setDiagnosticsOpen(open)
    if (!open) buildSync.dismissErrors()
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
    onRailOpenChanged: (open) => {
      toolbar.setReviewOpen(open)
      if (projectKey) writeProjectSession(projectKey, { reviewOpen: open })
    },
    onDrawerOpenChanged: (open) => {
      if (open && diagnosticsDrawer.isOpen()) {
        diagnosticsDrawer.setOpen(false)
        toolbar.setDiagnosticsOpen(false)
      }
      toolbar.setDiffOpen(open)
    }
  })

  const diagnosticsDrawer = createDiagnosticsDrawer({
    onJumpToIssue: (issue) => void jumpToProjectLocation(issue.file, issue.line ?? 1, true),
    onQuickFix: (issue, fix) => void templateExport.runQuickFix(issue, fix),
    onAskAgentForIssue: (issue) => void reviewWiring.openAskAgentForIssue(issue),
    onPauseAutoCompile: () => void templateExport.pauseAutoCompile(),
    onConfigureSshCompile: () => void templateExport.configureSshCompile(),
    onRecompile: () => void compileNow(),
    onRunPreflight: (blind) => void runPreflightChecks(blind),
    onClose: () => setDiagnosticsDrawerOpen(false)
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
    onEntryMoved: (f, t) => {
      pushedSecKeys.delete(normRel(f))
      pushedSecKeys.delete(normRel(t))
      fileSession.handleEntryMoved(f, t)
      fileTabs.handleEntryMoved(f, t)
    },
    onEntryDeleted: (rel) => {
      pushedSecKeys.delete(normRel(rel))
      fileSession.handleEntryDeleted(rel)
      fileTabs.handleEntryDeleted(rel)
    },
    onOpenChanged: (open) => toolbar.setFilesOpen(open)
  })

  function applyEditorMode(mode: EditorMode, opts: { persist?: boolean } = {}): void {
    editorMode = mode
    const curRel = activeRel || primaryRel
    const tex = isTexFile(curRel)
    toolbar.setMode(mode, { disabled: !tex, reason: tex ? undefined : uiText('codeForcedNonTex', { ext: extOfRel(curRel) || 'non-TeX' }) })
    setMode(primaryView, mode, primaryRel || curRel)
    if (secondaryView) setMode(secondaryView, mode, curRel)
    if (opts.persist !== false) {
      writeEditorModePref(mode)
      if (projectKey) writeProjectSession(projectKey, { editorMode: mode })
    }
  }

  const toolbar = mountManagedToolbar({
    getEditorMode: () => editorMode,
    setEditorMode: (m) => {
      editorMode = m
      writeEditorModePref(m)
      if (projectKey) writeProjectSession(projectKey, { editorMode: m })
    },
    setModeOnViews: (mode) => {
      setMode(primaryView, mode, primaryRel)
      if (secondaryView) setMode(secondaryView, mode, activeRel)
    },
    setSuggestingMode: (on) => setSuggestingMode(on),
    setSpellcheckEnabled: (enabled) => editorWiring.setSpellcheckEnabled(enabled, { persist: true }),
    setSmartIndentEnabled: (enabled) => editorWiring.setSmartIndentEnabled(enabled, { persist: true }),
    setQuietDiagnostics: (quiet) => applyQuietDiagnostics(quiet, { persist: true }),
    runEditAction: (action) => editorWiring.runEditAction(action),
    setDraftMode: (enabled) => void setDraftModeEnabled(enabled),
    togglePdf: () => layout.setPdfPaneVisible(!layout.isPdfVisible()),
    toggleFiles: () => {
      const next = !fileSidebar.isOpen()
      fileSidebar.setOpen(next); toolbar.setFilesOpen(next)
      if (projectKey) writeProjectSession(projectKey, { sidebarOpen: next })
    },
    toggleReview: () => {
      const rail = reviewWiring.ensureReviewRail()
      const next = !rail.isOpen(); rail.setOpen(next); toolbar.setReviewOpen(next)
      if (projectKey) writeProjectSession(projectKey, { reviewOpen: next })
    },
    toggleDiff: () => {
      const dr = reviewWiring.ensureReviewDrawer()
      const next = !dr.isOpen()
      if (next) setDiagnosticsDrawerOpen(false)
      dr.setOpen(next)
      toolbar.setDiffOpen(next)
    },
    toggleDiagnostics: () => {
      const next = !diagnosticsDrawer.isOpen()
      if (next) diagnosticsDrawer.setTab('issues')
      setDiagnosticsDrawerOpen(next)
    },
    compileNow: () => void compileNow(), openPalette: () => void openPalette(), openShortcuts: () => openShortcutsModal(),
    runFormat: (a) => editorWiring.runFormatAction(a), insertSymbol: (c) => editorWiring.insertSymbol(c),
    insertTableSize: (r, c) => editorWiring.insertTableSize(r, c), saveActiveFile: () => void saveActiveFile(),
    onCite: () => editorWiring.openCiteModal(), onAskAgent: () => reviewWiring.openAskAgentForSelection(),
    onNewFromTemplate: () => templateExport.openTemplateModal(), onExportBundle: () => templateExport.openBundleModal(),
    onToggleFocus: () => focusController.toggle(),
    onEditorZoomStep: (dir) => setEditorZoomScale(stepEditorZoom(editorZoom, dir), { announce: true }),
    onEditorZoomReset: () => setEditorZoomScale(1, { announce: true }),
    onRunPreflight: () => void runPreflightChecks(false),
    onCycleAgentEdits: () => { if (!nextOutsideEdit(activeViewNow())) showToast(uiText('paletteNextAgentEditEmpty'), 'info') },
    onBudgetOverride: (ov) => { venueOverride = ov; if (lastProjectData) refreshBudgetAndHeatmap(lastProjectData) },
    getPrimaryText: () => primaryView.state.doc.toString(),
    replacePrimaryBudgetComment: (nextText) => primaryView.dispatch({ changes: { from: 0, to: primaryView.state.doc.length, insert: nextText }, userEvent: 'input.budget' }),
    setVenueOverride: (ov) => { venueOverride = ov }, showToast, collabElement: reviewWiring.getCollabBadge().element
  })
  editorPaneEl.prepend(toolbar.editorBar)
  toolbar.setMode(editorMode)
  toolbar.setEditorZoom?.(editorZoom)
  toolbar.setSmartIndentEnabled?.(initialSmartIndent)
  toolbar.setQuietDiagnostics?.(quietDiagnosticsOn)

  const editorZoomPillEl = document.createElement('div')
  editorZoomPillEl.className = 'lt-editor-zoom-pill'
  editorZoomPillEl.setAttribute('role', 'status')
  editorZoomPillEl.setAttribute('aria-live', 'polite')
  editorZoomPillEl.hidden = true
  editorHostEl.append(editorZoomPillEl)

  function showEditorZoomPill(scale: number): void {
    editorZoomPillEl.textContent = `${Math.round(scale * 100)}%`
    editorZoomPillEl.hidden = false
    editorZoomPillEl.classList.add('is-visible')
    if (editorZoomPillTimer !== null) window.clearTimeout(editorZoomPillTimer)
    editorZoomPillTimer = window.setTimeout(() => {
      editorZoomPillTimer = null
      editorZoomPillEl.classList.remove('is-visible')
      editorZoomPillEl.hidden = true
    }, 950)
  }

  function requestViewsMeasure(): void {
    try { primaryView.requestMeasure() } catch { /* Ignore during boot/teardown */ }
    try { secondaryView?.requestMeasure() } catch { /* Ignore during boot/teardown */ }
  }

  function setEditorZoomScale(
    next: number,
    opts: { persist?: boolean; announce?: boolean } = {}
  ): void {
    const applied = applyEditorZoom(next)
    const changed = applied !== editorZoom
    editorZoom = applied
    toolbar.setEditorZoom?.(editorZoom)
    if (changed) requestViewsMeasure()
    if (opts.persist !== false) writeEditorZoomPref(editorZoom)
    if (opts.announce) showEditorZoomPill(editorZoom)
  }

  const disposeEditorWheelZoom = bindEditorWheelZoom({
    targetEl: editorHostEl,
    onStep: (dir) => setEditorZoomScale(stepEditorZoom(editorZoom, dir), { announce: true })
  })

  const layout = createSplitLayoutController({
    appEl: shellEl, workbenchEl: mainSplitEl, editorPaneEl, pdfSlotEl, dividerEl, getPdfPane: () => pdfPane,
    onPdfVisibleChanged: (vis) => {
      toolbar.setPdfOpen(vis)
      if (projectKey) writeProjectSession(projectKey, { pdfVisible: vis })
      const docVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden'
      if (sessionId) void orca.plugin.request('latex.visibility', { sessionId, visible: vis && docVisible }).catch(() => undefined)
    },
    onSplitRatioChanged: (ratio) => {
      if (projectKey) writeProjectSession(projectKey, { splitRatio: ratio })
    }
  })
  toolbar.setPdfOpen(layout.isPdfVisible())

  const editorWiring = createEditorWiringController({
    getSessionId: () => sessionId, getLoc, getLocation: () => currentLocation,
    getCitations: () => lastProjectData?.citations ?? [],
    getBibFiles: () => lastProjectData?.files.bib ?? [],
    getPackages: () => lastProjectData?.packages ?? [],
    getCiteFormatSettings: () => citeFormatSettings,
    pastePillHostEl: editorHostEl,
    getActiveRel: () => activeRel || primaryRel, getActiveView: activeViewNow,
    getPrimaryView: () => primaryView, getSecondaryView: () => secondaryView,
    getToolbar: () => toolbar, getImageStore: () => imageStore, isTexFile,
    jumpToProjectLocation: (f, l, r) => jumpToProjectLocation(f, l, r),
    openReviewComposer: (m) => reviewWiring.openReviewComposer(m),
    onPickCitation: (q, ins) => pickFromZotero(q, ins),
    onAfterBibChange: () => { void refreshProjectFiles(); void refreshProjectMetadata() },
    showToast,
    onSpellcheckChanged: (enabled) => { if (projectKey) writeProjectSession(projectKey, { spellcheck: enabled }) },
    initialSmartIndent,
    onSmartIndentChanged: (enabled) => {
      writeSmartIndentPref(enabled)
      if (projectKey) writeProjectSession(projectKey, { smartIndent: enabled })
    },
    onWordStatsChanged: (stats) => {
      liveWordCount = stats.words
      if (focusController.isActive()) focusController.updateWords(stats.words)
    }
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
      onOpenDiagnostics: () => setDiagnosticsDrawerOpen(true),
      onReturnToLivePdf: () => {
        pdfPane?.clearDiffBanner()
        const snap = buildSync.getLastSnapshot()
        if (snap?.rev) void loadPdfFromWorker(snap.rev, snap.chunks ?? 0)
      },
      onDownload: (bytes) => void saveAsOrDownload('document.pdf', 'application/pdf', bytes, (m) => showToast(m, 'error')),
      onOutlineJump: (e) => void jumpToProjectLocation(e.rel || e.file, e.line, true),
      onPresentBeamer: () => void openBeamerPresenter(), onWelcomeCompile: () => void compileNow(),
      onWelcomeToggleMode: () => {
        const next: EditorMode = editorMode === 'visual' ? 'code' : 'visual'
        applyEditorMode(next, { persist: true })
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

  const followUndo = EditorView.updateListener.of((update) => {
    const delta = historyDelta(update.transactions)
    if (delta) void reviewWiring.followHistory(delta, activeRel || primaryRel, update.state).catch(() => undefined)
  })
  const buildSharedExtensions = (isPrimary: boolean) => [
    buildSharedEditorExtensions({
      isPrimary, imageStore, pictureStore, onSyncForward: () => void syncForward(), onSecondaryActivity: () => {},
      onPlainPaste: (v, from, to, t) => editorWiring.handlePlainPaste(v, from, to, t),
      onPlainPasteDismiss: () => editorWiring.dismissPastePill(),
      onDropFiles: (_v, f, p) => editorWiring.handleDroppedImages(f, p)
    }),
    followUndo
  ]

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
      getCiteFormatSettings: () => citeFormatSettings,
      openAskAgentForSelection: () => reviewWiring.openAskAgentForSelection(),
      syncForward, jumpToTarget: (t) => editorWiring.jumpToTarget(t),
      getMenuContainer: () => shellEl,
      resolveTrackIds: (ids, action) => reviewWiring.resolveTrackIds(ids, action)
    })
  const agentLensOpts = () => buildAgentLensOptions((count) => toolbar.setAgentEditCount(count))

  const primaryView = createEditor({
    parent: primaryEditorHostEl, text: '', readOnly: false, mode: editorMode, boundaries: boundariesMode,
    spellcheck: editorWiring.isSpellcheckEnabled(), smartIndent: editorWiring.isSmartIndentEnabled(), trackAuthor: reviewAuthor,
    quietDiagnostics: quietDiagnosticsOn,
    agentLens: agentLensOpts(), editorActions: editorActions(),
    onLocalChange: (view) => {
      fileSession.noteLocalEdit(primaryRel || 'main.tex', () => view.state.doc.toString(), view.state.doc.length)
      editorWiring.scheduleWordStatsUpdate()
      if (suggestingMode) reviewWiring.scheduleTrackedSync()
    },
    onUpdate: (_view, docChanged) => {
      if (docChanged) editorWiring.scheduleWordStatsUpdate()
      schedulePrimaryViewportSave()
    },
    diagnostics: buildDiagnosticsExt(), review: railExt(), extensions: buildSharedExtensions(true)
  })
  reviewWiring.attachEditorView(primaryView)

  function flushPrimaryViewportSave(): void {
    if (primaryViewportSaveTimer !== null) {
      window.clearTimeout(primaryViewportSaveTimer)
      primaryViewportSaveTimer = null
    }
    if (!projectKey) return
    const sel = primaryView.state.selection.main
    const place = pdfPane?.getPlace()
    writeProjectSession(projectKey, {
      primaryCursor: { anchor: sel.anchor, head: sel.head },
      primaryScrollTop: Math.max(0, Math.round(primaryView.scrollDOM.scrollTop)),
      ...(place ? { pdfPage: place.index + 1, pdfPlace: place } : {})
    })
  }

  function schedulePrimaryViewportSave(): void {
    if (!projectKey || !primaryViewportRestored) return
    if (primaryViewportSaveTimer !== null) window.clearTimeout(primaryViewportSaveTimer)
    primaryViewportSaveTimer = window.setTimeout(() => {
      primaryViewportSaveTimer = null
      flushPrimaryViewportSave()
    }, 350)
  }

  const onPrimaryScroll = () => schedulePrimaryViewportSave()
  primaryView.scrollDOM.addEventListener('scroll', onPrimaryScroll, { passive: true })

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
        smartIndent: editorWiring.isSmartIndentEnabled(),
        quietDiagnostics: quietDiagnosticsOn,
        trackAuthor: reviewAuthor, agentLens: agentLensOpts(), editorActions: editorActions(),
        onLocalChange: (view) => {
          fileSession.noteLocalEdit(rel, () => view.state.doc.toString(), view.state.doc.length)
          editorWiring.scheduleWordStatsUpdate()
          if (suggestingMode && isTexFile(rel)) reviewWiring.scheduleTrackedSync()
        },
        onUpdate: (_view, docChanged) => { if (docChanged) editorWiring.scheduleWordStatsUpdate() },
        diagnostics: buildDiagnosticsExt(), review: railExt(), extensions: buildSharedExtensions(false)
      }),
    getViewState: () => activeViewNow().state,
    setViewState: (state) => {
      const targetRel = fileSession.getActiveRel()
      const isPrimary = !fileSession.getPrimaryRelPath() || targetRel === fileSession.getPrimaryRelPath()
      primaryEditorHostEl.hidden = !isPrimary; primaryEditorHostEl.style.display = isPrimary ? 'flex' : 'none'
      secondaryEditorHostEl.hidden = isPrimary; secondaryEditorHostEl.style.display = isPrimary ? 'none' : 'flex'
      if (isPrimary) {
        if (primaryView.state !== state) primaryView.setState(state)
      } else {
        if (!secondaryView) { secondaryView = new EditorView({ parent: secondaryEditorHostEl, state }); setAgentLensEnabled(secondaryView, agentEditLensOn) }
        else secondaryView.setState(state)
      }
    },
    focusView: () => activeViewNow().focus(),
    applyMergedToActiveView: (text) => replaceText(activeViewNow(), text),
    applyMergedToBackgroundState: (state, text) =>
      state.update({ changes: { from: 0, to: state.doc.length, insert: text }, annotations: [fromOutside.of(true), Transaction.addToHistory.of(false)], userEvent: 'outside' }).state,
    flushPrimaryDocument: async () => {
      flushPendingPrimaryChange()
      if (docSession) await docSession.flush()
    },
    onPrimaryChange: (text) => {
      if (!docSession) return
      if (primaryDocSyncTimer !== null) window.clearTimeout(primaryDocSyncTimer)
      primaryDocSyncTimer = window.setTimeout(() => {
        primaryDocSyncTimer = null
        if (docSession && !cleaned) docSession.change(primaryView.state.doc.toString())
      }, 60)
      void text
    },
    onDirtyChanged: (dirtyRels, activeDirty, rel) => {
      fileSidebar.setDirtyFiles(dirtyRels)
      fileTabs.setDirtyFiles(dirtyRels)
      toolbar.setDirty(activeDirty, activeDirty ? rel : undefined)
    },
    onFileSwitched: (rel) => {
      editorWiring.dismissPastePill()
      activeRel = rel
      if (projectKey) writeProjectSession(projectKey, { activeRel: rel })
      const view = activeViewNow(), tex = isTexFile(rel)
      setMode(view, editorMode, rel); setSpellcheck(view, editorWiring.isSpellcheckEnabled())
      setSmartIndent(view, editorWiring.isSmartIndentEnabled())
      setQuietDiagnostics(view, quietDiagnosticsOn)
      setSuggesting(view, tex ? suggestingMode : false, reviewAuthor); setAgentLensEnabled(view, agentEditLensOn)
      setFocusMode(view, focusController.isActive())
      imageStore.setLocation(dirOfRel(rel), baseOfRel(rel))
      toolbar.setSuggesting(tex ? suggestingMode : false, { disabled: !tex, reason: tex ? undefined : uiText('onlyForTexFiles') })
      toolbar.setMode(editorMode, { disabled: !tex, reason: tex ? undefined : uiText('codeForcedNonTex', { ext: extOfRel(rel) || 'non-TeX' }) })
      toolbar.setAgentEditCount(getOutsideEdits(view.state).length)
      fileTabs.setActiveTab(rel)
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
    appRoot: shellEl,
    getWordCount: () => {
      const view = activeViewNow()
      const rel = activeRel || primaryRel
      const stats = computeWordStats(view.state.doc.toString(), isTexFile(rel))
      liveWordCount = stats.words
      return stats.words || lastProjectData?.bodyWordCount || lastProjectData?.words || 0
    },
    onToggle: (active) => {
      layout.setFocusModeVisual(active)
      toolbar.setFocusOpen(active)
      setFocusMode(primaryView, active)
      if (secondaryView) setFocusMode(secondaryView, active)
      if (active) focusController.updateWords(liveWordCount)
    }
  })

  function applyQuietDiagnostics(quiet: boolean, opts: { persist?: boolean } = {}): void {
    quietDiagnosticsOn = Boolean(quiet)
    setQuietDiagnostics(primaryView, quietDiagnosticsOn)
    if (secondaryView) setQuietDiagnostics(secondaryView, quietDiagnosticsOn)
    toolbar.setQuietDiagnostics?.(quietDiagnosticsOn)
    if (opts.persist !== false) {
      writeBoolPref(QUIET_DIAGNOSTICS_PREF_KEY, quietDiagnosticsOn)
      if (projectKey) writeProjectSession(projectKey, { quietDiagnostics: quietDiagnosticsOn })
    }
  }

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
      const currentPrimaryKey = `${sessionId}\0${fileSession.getPrimaryEditGen()}\0${primaryExternalGen}`
      const primaryChanged = currentPrimaryKey !== pushedPrimaryKey
      const overlays: Array<{ file: string; text?: string; textId?: string }> = []
      const pendingPrimaryKey = currentPrimaryKey
      const pendingSecUpdates = new Map<string, string>()

      let pPayload: { text?: string; textId?: string } | null = null
      if (primaryChanged) {
        pPayload = await uploadLargeText(fileSession.getPrimaryText())
        overlays.push({ file: primaryRel, ...pPayload })
      }

      for (const [rel, sec] of fileSession.listSecondaries()) {
        const secKey = `${sessionId}\0${sec.editGen}\0${sec.baseSha256}`
        if (pushedSecKeys.get(rel) === secKey) continue
        const txt = activeRel === rel && secondaryView ? secondaryView.state.doc.toString() : sec.editorState.doc.toString()
        overlays.push({ file: rel, ...(await uploadLargeText(txt)) })
        pendingSecUpdates.set(rel, secKey)
      }

      if (overlays.length === 0) return

      await orca.plugin.request('latex.update', {
        sessionId,
        ...(pPayload ? { file: primaryRel, ...pPayload } : {}),
        overlays
      })
      if (primaryChanged) pushedPrimaryKey = pendingPrimaryKey
      for (const [rel, key] of pendingSecUpdates) pushedSecKeys.set(rel, key)
    } catch { /* Ignore shutdown race */ }
  }

  async function compileNow(): Promise<void> {
    if (compileInFlight) {
      compileQueued = true
      return
    }
    compileInFlight = true
    try {
      do {
        compileQueued = false
        await pushOverlaysToWorker()
        if (!sessionId || cleaned) break
        const next = await orca.plugin.request('latex.compile', { sessionId })
        if (next) await buildSync.handleSnapshot(next)
      } while (compileQueued && !cleaned && sessionId)
    } finally {
      compileInFlight = false
    }
  }

  /** Compiles the editor's text and waits for that run; null after three minutes or when `alive` turns false. */
  async function buildForFix(alive: () => boolean): Promise<BuildReport | null> {
    const sid = sessionId
    if (!sid) return null
    await pushOverlaysToWorker()
    const next = await orca.plugin.request('latex.compile', { sessionId: sid })
    if (!next) return null
    await buildSync.handleSnapshot(next)
    for (const end = Date.now() + 180_000; Date.now() < end && alive() && sid === sessionId; ) {
      // Raced against a tick, so Stop does not wait out the long poll.
      const request = orca.plugin.request('latex.report', { sessionId: sid, run: next.run }, { timeoutMs: 30_000 })
      let report: BuildReport | null = null
      const settled = request.then((r) => void (report = r))
      while (!report && alive()) await Promise.race([settled, new Promise((r) => window.setTimeout(r, 250))])
      const done = report as BuildReport | null
      if (done?.done) return alive() ? done : null
    }
    return null
  }

  async function saveActiveFile(): Promise<void> {
    if (activeRel && activeRel !== primaryRel) { await fileSession.saveActiveFile({ ifDirty: true }); return }
    if (docSession) {
      if (primaryDocSyncTimer !== null) {
        window.clearTimeout(primaryDocSyncTimer)
        primaryDocSyncTimer = null
      }
      docSession.change(primaryView.state.doc.toString())
      await docSession.flush()
      showToast(uiText('saved'), 'success')
    }
  }

  async function switchToFile(rel: string): Promise<void> {
    const clean = normRel(rel)
    if (!clean) return
    try {
      await fileSession.switchToFile(clean)
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  async function refreshProjectFiles(): Promise<void> {
    if (!projectDir && !sessionId) return
    const res = await orca.plugin.request('project.listFiles', getLoc(), { timeoutMs: 45_000 })
    if (res?.files) {
      editableProjectRels = new Set(res.files.filter((f) => f.editable).map((f) => normRel(f.rel)))
      fileSidebar.setFiles(res.files, { dirs: res.dirs, projectDir: res.projectDir || projectDir, isRemote: res.isRemote })
      fileTabs.setProjectFiles(res.files)
    }
  }

  async function reloadOpenFilesAfterSync(): Promise<void> {
    const seq = ++reloadSeq
    const keyAtStart = projectKey
    await refreshProjectFiles()
    for (const [rel] of fileSession.listSecondaries()) {
      if (cleaned || seq !== reloadSeq || projectKey !== keyAtStart) return
      const res = await orca.plugin.request('project.readFile', { ...getLoc(), rel }).catch(() => null)
      if (cleaned || seq !== reloadSeq || projectKey !== keyAtStart) return
      if (res && typeof res.text === 'string') fileSession.reconcileExternalFileUpdate(rel, res.text, res.sha256, { mode: 'merge' })
    }
  }

  async function reconcileCleanSecondaryBuffers(): Promise<void> {
    if (!sessionId || cleaned) return
    const sidAtStart = sessionId
    const keyAtStart = projectKey
    const targets: Array<{ rel: string; baseSha256: string }> = []
    for (const [rel, sec] of fileSession.listSecondaries()) {
      if (!sec.dirty) targets.push({ rel, baseSha256: sec.baseSha256 })
    }
    for (const { rel, baseSha256 } of targets) {
      if (cleaned || sessionId !== sidAtStart || projectKey !== keyAtStart) return
      const res = await orca.plugin.request('project.readFile', { ...getLoc(), sessionId: sidAtStart, rel }).catch(() => null)
      if (cleaned || sessionId !== sidAtStart || projectKey !== keyAtStart) return
      const latestSec = fileSession.getSecondary(rel)
      if (latestSec && !latestSec.dirty && res && typeof res.text === 'string' && res.sha256 !== baseSha256) {
        fileSession.reconcileExternalFileUpdate(rel, res.text, res.sha256, { mode: 'merge' })
      }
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
    if (projectKey) writeProjectSession(projectKey, { hasBuiltPdf: true })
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
      if (typeof snap?.draftMode === 'boolean') {
        draftModeOn = snap.draftMode
        toolbar.setDraftMode?.(draftModeOn)
      }
    },
    setFocusBuildStatus: (s, l) => focusController.setBuildStatus(s, l),
    setEditorDiagnostics: (issues) => { setDiagnostics(primaryView, issues); if (secondaryView) setDiagnostics(secondaryView, issues); assistant.refreshContext() },
    updateDiagnosticsDrawer: (data) => { diagnosticsDrawer.update(data); pdfPane?.setToolsFound?.(lastToolsInfo.found) },
    openDiagnosticsDrawer: () => { diagnosticsDrawer.setTab('issues'); setDiagnosticsDrawerOpen(true) },
    shouldAutoOpenDiagnostics: () => autoOpenErrorsDrawerOn,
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
    setDiagnosticsDrawerOpen(true)
    return issue
  }

  const pickFromZotero = (query?: string, insertCite = true) =>
    pickFromZoteroAndInsert({
      sessionId,
      projectDir,
      workspaceId,
      hostKey,
      view: activeViewNow(),
      query,
      insertCite,
      citeFormatSettings,
      showToast
    })

  const runPreflightChecks = async (blind: boolean) => {
    if (!sessionId) return
    diagnosticsDrawer.setPreflightReport(await orca.plugin.request('latex.preflight', { sessionId, blind }))
    diagnosticsDrawer.setTab('preflight'); setDiagnosticsDrawerOpen(true)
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

  const assistant = createAssistantPanel({
    getView: () => activeViewNow(), getActiveRel: () => activeRel || primaryRel, getSessionId: () => sessionId,
    getIssues: () => buildSync.getLastIssues(), isQuiet: () => quietDiagnosticsOn,
    getBibRels: () => [...editableProjectRels].filter((r) => r.toLowerCase().endsWith('.bib')),
    readFile: async (rel) => (await orca.plugin.request('project.readFile', { ...getLoc(), rel }, { timeoutMs: 45_000 })).text,
    getOutline: () => lastProjectData?.outline ?? [], upload: (text) => uploadLargeText(text),
    build: (alive) => buildForFix(alive),
    report: async () => (sessionId ? orca.plugin.request('latex.report', { sessionId }) : null),
    getEditableRels: () => [...new Set([primaryRel, ...editableProjectRels])].filter(Boolean),
    // Orca does not say whether its own document is saved, so the main file is always listed when Fix changed it.
    getUnsavedRels: () => [primaryRel, ...[...fileSession.listSecondaries()].filter(([, sec]) => sec.dirty).map(([rel]) => rel)],
    onLayoutChange: ({ open, height }) => { if (projectKey) writeProjectSession(projectKey, { chatOpen: open, chatHeight: height }) },
    showToast,
    files: {
      getState: (rel) => {
        if (rel === (activeRel || primaryRel)) return activeViewNow().state
        if (rel === primaryRel) return primaryView.state
        return fileSession.getSecondary(rel)?.editorState ?? null
      },
      // Never switches: that would move focus, and what you are typing would land in the paper.
      open: async (rel) => {
        await fileSession.loadFile(rel)
        if (!fileSession.getSecondary(rel)) return
        reviewWiring.hydrateBuffer(rel, {
          get state() { return fileSession.getSecondary(rel)!.editorState },
          dispatch: (spec: TransactionSpec) => fileSession.updateBackground(rel, spec)
        } as EditorView)
        fileTabs.ensureTab(rel)
      },
      isEditable: (rel) => Boolean(rel) && (rel === primaryRel || editableProjectRels.has(rel)),
      dispatch: (rel, spec) => {
        const view = rel === (activeRel || primaryRel) ? activeViewNow() : rel === primaryRel ? primaryView : null
        if (view) view.dispatch(spec)
        else fileSession.updateBackground(rel, spec)
        // A hidden primary view must not be overwritten by its older snapshot on the next tab switch.
        if (rel === primaryRel) fileSession.setPrimaryState(primaryView.state)
        return rel === (activeRel || primaryRel) ? view : null
      },
      saveSuggestions: async (rels) => {
        await reviewWiring.persistTracked(rels.flatMap((rel) => {
          const state = rel === (activeRel || primaryRel) ? activeViewNow().state : rel === primaryRel ? primaryView.state : fileSession.getSecondary(rel)?.editorState
          return state ? [{ rel, state }] : []
        }))
      }
    }
  })

  const cmdDeps = {
    toggleAssistant: () => assistant.toggle(),
    editInstructions: () => assistant.editInstructions(),
    compileNow, syncForward: () => syncForward(), togglePdf: () => layout.setPdfPaneVisible(!layout.isPdfVisible()),
    toggleMode: () => {
      if (!isTexFile(activeRel || primaryRel)) return
      applyEditorMode(editorMode === 'visual' ? 'code' : 'visual', { persist: true })
    },
    toggleSidebar: () => {
      const next = !fileSidebar.isOpen(); fileSidebar.setOpen(next); toolbar.setFilesOpen(next)
      if (projectKey) writeProjectSession(projectKey, { sidebarOpen: next })
    },
    openOutlineTab: () => {
      fileSidebar.setOpen(true); toolbar.setFilesOpen(true); fileSidebar.setActiveTab?.('outline')
      if (projectKey) writeProjectSession(projectKey, { sidebarOpen: true, sidebarTab: 'outline' })
    },
    toggleFocusMode: () => focusController.toggle(),
    stepEditorZoom: (dir: 1 | -1) => setEditorZoomScale(stepEditorZoom(editorZoom, dir), { announce: true }),
    resetEditorZoom: () => setEditorZoomScale(1, { announce: true }),
    isFocusModeActive: () => focusController.isActive(),
    exitFocusMode: () => { if (focusController.isActive()) focusController.toggle(false) },
    toggleSuggesting: () => setSuggestingMode(!suggestingMode),
    toggleSpellcheck: () => editorWiring.toggleSpellcheck(),
    toggleSmartIndent: () => editorWiring.toggleSmartIndent(),
    toggleQuietDiagnostics: () => {
      applyQuietDiagnostics(!quietDiagnosticsOn, { persist: true })
      showToast(uiText('quietDiagnosticsStatus', { state: quietDiagnosticsOn ? uiText('toggleOn') : uiText('toggleOff') }), 'info')
    },
    runEditAction: (action: Parameters<typeof editorWiring.runEditAction>[0]) => editorWiring.runEditAction(action),
    toggleDraftMode: () => void setDraftModeEnabled(!draftModeOn),
    setPdf2Up: (on: boolean) => ensurePdfPane().setLayoutMode?.(on ? 'two-up' : 'single'),
    isPdf2Up: () => ensurePdfPane().getLayoutMode?.() === 'two-up',
    setPdfFitPage: () => ensurePdfPane().setZoom('fit-page'),
    openTemplateModal: () => templateExport.openTemplateModal(), openBundleModal: () => templateExport.openBundleModal(),
    openPalette: (q?: string) => void openPalette(q), openShortcutsModal,
    openDiagnosticsDrawer: () => setDiagnosticsDrawerOpen(true),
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

  async function setDraftModeEnabled(enabled: boolean): Promise<void> {
    draftModeOn = enabled
    toolbar.setDraftMode?.(enabled)
    try {
      if (typeof orca !== 'undefined' && orca.settings?.set) {
        await orca.settings.set('draftMode', enabled)
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const syncSettingsFromHost = () =>
    syncHostTypographyAndSpellcheck(
      (enabled) => editorWiring.setSpellcheckEnabled(enabled, { persist: false }),
      (s) => {
        reviewAuthor = s.reviewAuthor; agentEditLensOn = s.agentEditLens
        draftModeOn = s.draftMode
        autoOpenErrorsDrawerOn = s.autoOpenErrorsDrawer
        citeFormatSettings = s.citeFormatSettings
        toolbar.setDraftMode?.(draftModeOn)
        setAgentLensEnabled(primaryView, agentEditLensOn)
        if (secondaryView) setAgentLensEnabled(secondaryView, agentEditLensOn)
        pdfPane?.setLayoutDiffFlashEnabled(s.layoutDiffFlash)
      },
      requestViewsMeasure
    )

  shellEl.append(toolbar.element, workbenchEl, assistant.element, toastHostEl)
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
      pushedPrimaryKey = ''; pushedSecKeys.clear()
      workspaceId = attached.workspaceId ?? null; projectDir = attached.projectDir || ''
      primaryRel = normRel(attached.rel || attached.file || ''); activeRel = primaryRel
      lastIsRemote = Boolean(attached.isRemote); projectKey = `${hostKey}:${projectDir}`
      fileSession.setLocation({ sessionId, projectDir, workspaceId, hostId: hostKey, primaryRelPath: primaryRel })
      fileTabs.setPrimaryRel(primaryRel)
      fileTabs.setActiveTab(primaryRel)
      imageStore.setSessionId(sessionId); imageStore.setLocation(dirOfRel(primaryRel), baseOfRel(primaryRel))
      imageStore.finishAttach()

      const persisted = await hydrateProjectSessionFromStorage(projectKey)
      void assistant.setProject(projectKey, { open: persisted.chatOpen, height: persisted.chatHeight })
      const pane = ensurePdfPane()
      pane.setRemoteCompileDisabled?.(false)
      applyPersistedUiState({
        persisted,
        fileSidebar,
        pane,
        setSpellcheck: (on) => editorWiring.setSpellcheckEnabled(on, { persist: false }),
        setSmartIndent: (on) => {
          writeSmartIndentPref(on)
          editorWiring.setSmartIndentEnabled(on, { persist: false })
        },
        setQuietDiagnostics: (on) => {
          writeBoolPref(QUIET_DIAGNOSTICS_PREF_KEY, on)
          applyQuietDiagnostics(on, { persist: false })
        },
        setEditorMode: (mode) => {
          writeEditorModePref(mode)
          applyEditorMode(mode, { persist: false })
        },
        setPdfVisible: (vis) => {
          layout.setPdfPaneVisible(vis, { persist: false })
          toolbar.setPdfOpen(vis)
        },
        setSplitRatio: (ratio) => layout.setSplitRatio(ratio, { persist: false }),
        setReviewOpen: (open) => {
          if (open) {
            const rail = reviewWiring.ensureReviewRail()
            rail.setOpen(true)
            toolbar.setReviewOpen(true)
          }
        }
      })
      if (!primaryViewportRestored) {
        primaryViewportRestored = true
        const len = primaryView.state.doc.length
        if (persisted.primaryCursor && typeof persisted.primaryCursor.anchor === 'number') {
          const anchor = Math.max(0, Math.min(len, persisted.primaryCursor.anchor))
          const head = Math.max(0, Math.min(len, persisted.primaryCursor.head ?? anchor))
          primaryView.dispatch({ selection: { anchor, head }, userEvent: 'select.restore' })
        }
        if (typeof persisted.primaryScrollTop === 'number' && persisted.primaryScrollTop > 0) {
          const savedScroll = persisted.primaryScrollTop
          requestAnimationFrame(() => {
            if (!cleaned) primaryView.scrollDOM.scrollTop = savedScroll
          })
        }
      }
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
          .then(() => {
            const validTabs = Array.isArray(persisted.openTabs)
              ? persisted.openTabs
                  .filter((r): r is string => typeof r === 'string' && editableProjectRels.has(normRel(r)))
                  .slice(0, 20)
              : []
            if (validTabs.length > 0) fileTabs.setOpenTabs(validTabs)
            return fileSession.restoreSecondaryDrafts()
          })
          .catch((err) => console.warn('Lumen TeX: refreshProjectFiles failed', err)),
        reviewWiring.loadReviewState({ reconcile: true }),
        reviewWiring.refreshCollabStatus()
      ])

      editorWiring.updateWordStats()
      if (persisted.activeRel && persisted.activeRel !== primaryRel) await switchToFile(persisted.activeRel).catch(() => undefined)
    } finally {
      if (!sessionId) void assistant.setProject('', {})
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
        if (primaryDocSyncTimer !== null) {
          window.clearTimeout(primaryDocSyncTimer)
          primaryDocSyncTimer = null
        }
        primaryExternalGen += 1
        replaceText(primaryView, nextText); fileSession.setPrimaryState(primaryView.state)
        editorWiring.updateWordStats(); scheduleOverlaySync(20)
      })
      replaceText(primaryView, docSession.value, { skipLens: true }); setReadOnly(primaryView, docSession.readOnly)
      fileSession.setPrimaryState(primaryView.state)

      disposeLifecycle = bindHostLifecycleListeners({
        onTheme: (scheme) => { currentColorScheme = scheme; applyColorTheme(scheme, { primaryView, secondaryView, pdfPane }) },
        onTypographyChanged: requestViewsMeasure,
        onEditorZoomStorageChanged: () => {
          void readEditorZoomFromHostStorage().then((remote) => {
            if (remote !== null && !cleaned) setEditorZoomScale(remote, { persist: false, announce: false })
          })
        },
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
          flushPendingPrimaryChange()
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
        onVisibilityChange: (visible) => {
          if (sessionId) {
            void orca.plugin.request('latex.visibility', { sessionId, visible: visible && layout.isPdfVisible() }).catch(() => undefined)
          }
        },
        onWindowFocusOrVisible: () => {
          if (!sessionId || cleaned || focusRefreshInFlight) return
          const now = Date.now()
          if (now - lastFocusRefreshAt < 1500) return
          lastFocusRefreshAt = now
          focusRefreshInFlight = true
          void Promise.allSettled([
            refreshProjectFiles(),
            reviewWiring.refreshCollabStatus(),
            reconcileCleanSecondaryBuffers()
          ]).finally(() => {
            focusRefreshInFlight = false
          })
        },
        onLocaleRefreshed: () => {
          for (const c of [toolbar, fileTabs, fileSidebar, pdfPane, diagnosticsDrawer, reviewWiring, templateExport, editorWiring, shortcutsModal, palette, beamerPresenter, assistant]) c?.refreshLocale?.()
        }
      })

      await syncSettingsFromHost()
      const hydratedZoom = await hydrateEditorZoomFromStorage()
      if (!cleaned && hydratedZoom !== editorZoom) {
        setEditorZoomScale(hydratedZoom, { persist: false, announce: false })
      }
      await attachDocument(); void startWaitLoop()
    } catch (err) {
      imageStore.finishAttach()
      showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  }

  const cleanup = () => {
    if (cleaned) return
    flushPrimaryViewportSave()
    cleaned = true; waitStopped = true
    if (overlayTimer !== null) window.clearTimeout(overlayTimer)
    if (editorZoomPillTimer !== null) window.clearTimeout(editorZoomPillTimer)
    primaryView.scrollDOM.removeEventListener('scroll', onPrimaryScroll)
    flushPendingPrimaryChange()
    disposeEditorWheelZoom()
    disposeKeyboard(); disposeLifecycle?.(); docSession?.dispose()
    for (const d of [fileSession, buildSync, reviewCollab]) d.dispose()
    for (const c of [layout, templateExport, editorWiring, reviewWiring, pdfPane, toolbar, fileTabs, fileSidebar, diagnosticsDrawer, palette, shortcutsModal, beamerPresenter, assistant, focusController, imageStore, pictureStore, primaryView, secondaryView]) c?.destroy()
    if (sessionId && typeof orca !== 'undefined' && orca.plugin?.request) void orca.plugin.request('latex.detach', { sessionId }).catch(() => undefined)
  }

  window.addEventListener('pagehide', cleanup, { once: true })
  window.addEventListener('beforeunload', cleanup, { once: true })
}

void boot()
