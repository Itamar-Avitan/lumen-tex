// Unified single-window application orchestrator for Lumen TeX.
// Integrates CodeMirror 6 (Visual + Code single-buffer toggle), Orca custom editor document sync,
// multi-file FileSessionManager + draft recovery, live pdf.js preview with SyncTeX & stale handling,
// Diagnostics drawer, and three-tier Review / Git-latexdiff / Overleaf drawer.
import { isolateHistory } from '@codemirror/commands'
import { keymap, EditorView } from '@codemirror/view'
import { Transaction, type EditorState, type Extension } from '@codemirror/state'
import { copyTextToClipboard } from './clipboard'
import {
  createBuildSyncController,
  type BuildSyncController
} from './controllers/build-sync'
import {
  canonicalProjectKey,
  createFileSessionController,
  venueOverrideStorageKey,
  type FileSessionController
} from './controllers/file-session'
import {
  createReviewCollabController,
  type ReviewCollabController
} from './controllers/review-collab'
import {
  applyAgentAttribution,
  getOutsideEdits,
  nextOutsideEdit,
  recordPendingAgentEdit,
  setAgentLensEnabled
} from './editor/agent-lens'
import { analysisField } from './editor/analysis'
import { showChip } from './editor/chip'
import { jumpToLine, insertBlock, insertLink, insertInlineMath, setHeading, toggleFormat } from './editor/commands'
import { setProjectMetadata, zoteroCompletionFacet } from './editor/completions'
import { diagnosticsExtension, setDiagnostics, setResultsBridge } from './editor/diagnostics'
import { createFocusController, setFocusMode } from './editor/focus'
import { imageLoader, refreshImages } from './editor/image-loader'
import { type JumpTarget } from './editor/jump-target'
import { outsideChanges } from './editor/outside'
import { pictureRenderer, refreshPictures } from './editor/picture-spec'
import {
  applySuggestionAccept,
  closeComposer,
  composerField,
  createAnchorFromRange,
  focusReviewItem,
  openComposer,
  reanchorItems,
  reviewAnchorsField,
  reviewExtension,
  setReviewHoverId,
  setReviewState
} from './editor/review'
import {
  createEditorState,
  effectiveMode,
  fromOutside,
  isTexFile,
  replaceText,
  setBoundaries,
  setMode,
  setReadOnly,
  setSuggesting,
  type Mode
} from './editor/setup'
import { clearSyncForwardCache, syncForwardBatch } from './editor/sync-batch'
import {
  hydrateTrackedInView,
  reconcileTrackedInView,
  resolveTracked,
  serializeTracked,
  trackedField
} from './editor/track-changes'
import { revealLine, setFocus } from './editor/visual'
import { uiText } from './i18n/index'
import { ImageStore, imageName, isImageFile } from './images'
import { addBooktabsPackage, detectSmartPaste, wrapImageAsFigure } from './latex/paste-transforms'
import { computeVenueBudgetStatus, detectVenueBudget, isCameraReadyDocument, type VenueBudgetStatus } from './latex/venues'
import { CONFLICT_OUTSIDE } from './merge'
import { PictureStore } from './pictures'
import {
  PDF_CHUNK_BYTES,
  TEXT_CHUNK_CHARS,
  type BuildSnapshot,
  type CollabStatus,
  type GitCommitInfo,
  type Issue,
  type LocateCandidate,
  type OutlineEntry,
  type PreflightItem,
  type PreflightReport,
  type ProjectData,
  type ProjectFileEntry,
  type PushPreflight,
  type ReviewMessage,
  type ReviewOp,
  type ReviewState,
  type ReviewSuggestion,
  type ReviewThread
} from './protocol'
import { sha256Hex } from './sha256'
import { formatShortcut, getShortcut, isEditableEventTarget, matchesShortcut } from './shortcuts'
import { start as startDocumentSession } from './sync'
import type { AskAgentController, AskAgentSelectionContext } from './ui/ask-agent'
import type { BeamerPresenterController } from './ui/beamer-presenter'
import { createCollabBadge } from './ui/collab-badge'
import type { CollabWizardController } from './ui/collab-wizard'
import type { IgnoreModalController } from './ui/ignore-modal'
import type { MergeModalController } from './ui/merge-modal'
import { createDiagnosticsDrawer } from './ui/diagnostics-drawer'
import { createFileSidebar } from './ui/file-sidebar'
import type { PaletteAction, PaletteController } from './ui/palette'
import type { OutlineHeatmapMeta, PdfPaneController, PdfReaderMode } from './ui/pdf-pane'
import type { ReviewDrawerController, ReviewTab } from './ui/review-drawer'
import { createReviewRail } from './ui/review-rail'
import type { ShortcutsModalController } from './ui/shortcuts-modal'
import { createToolbar, type FormatAction, type VenueBudgetOverride } from './ui/toolbar'

const MODE_PREF_KEY = 'lumen-tex:mode'
const PDF_VISIBLE_PREF_KEY = 'lumen-tex:pdf-visible'
const SPLIT_RATIO_PREF_KEY = 'lumen-tex:split-ratio'
const BOUNDARIES_PREF_KEY = 'lumen-tex:boundaries'
const INLINE_RPC_TEXT_BYTES = 32 * 1024
const OVERLAY_BATCH_BYTES = 44 * 1024

const encoder = new TextEncoder()

function normRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
}

function dirOfRel(rel: string): string {
  const clean = normRel(rel)
  const idx = clean.lastIndexOf('/')
  return idx === -1 ? '' : clean.slice(0, idx)
}

function baseNameOf(rel: string): string {
  const clean = normRel(rel)
  const idx = clean.lastIndexOf('/')
  return idx === -1 ? clean : clean.slice(idx + 1)
}

function extOfRel(rel: string): string {
  const name = baseNameOf(rel)
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot)
}

function makeUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID()
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function fromBase64(data: string): Uint8Array {
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key)
    if (raw === null) return fallback
    return raw === '1' || raw === 'true'
  } catch {
    return fallback
  }
}

function writeBoolPref(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? '1' : '0')
  } catch {
    // Ignore storage quota errors
  }
}

function readModePref(): Mode {
  try {
    return localStorage.getItem(MODE_PREF_KEY) === 'code' ? 'code' : 'visual'
  } catch {
    return 'visual'
  }
}

function writeModePref(mode: Mode): void {
  try {
    localStorage.setItem(MODE_PREF_KEY, mode)
  } catch {
    // Ignore
  }
}

function readSplitRatio(): number {
  try {
    const raw = Number(localStorage.getItem(SPLIT_RATIO_PREF_KEY))
    if (Number.isFinite(raw) && raw >= 0.2 && raw <= 0.8) return raw
  } catch {
    // Ignore
  }
  return 0.5
}

function writeSplitRatio(ratio: number): void {
  try {
    localStorage.setItem(SPLIT_RATIO_PREF_KEY, ratio.toFixed(4))
  } catch {
    // Ignore
  }
}

const LOCAL_CHANGE_DEBOUNCE_MS = 120

function outlineHeatmapKey(entry: Pick<OutlineEntry, 'file' | 'rel' | 'line' | 'title'>): string {
  return `${entry.rel ?? entry.file}:${entry.line}:${entry.title}`
}

function downloadBlobFallback(filename: string, mimeType: string, data: string | Uint8Array): void {
  const blobPart: BlobPart = typeof data === 'string' ? data : new Uint8Array(data)
  const blob = new Blob([blobPart], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.style.display = 'none'
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}

async function saveAsOrDownload(filename: string, mimeType: string, data: string | Uint8Array): Promise<void> {
  try {
    if (orca.files?.saveAs) {
      const payload = typeof data === 'string' ? data : (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer)
      await orca.files.saveAs({ suggestedName: filename, mimeType, data: payload })
      return
    }
  } catch {
    // Fallback to browser download
  }
  downloadBlobFallback(filename, mimeType, data)
}

async function uploadLargeText(text: string): Promise<{ text?: string; textId?: string }> {
  const jsonBytes = encoder.encode(JSON.stringify(text)).length
  if (jsonBytes <= INLINE_RPC_TEXT_BYTES) return { text }
  const uploadId = makeUuid()
  const chunkChars = Math.min(TEXT_CHUNK_CHARS, 10 * 1024)
  const count = Math.max(1, Math.ceil(text.length / chunkChars))
  for (let index = 0; index < count; index += 1) {
    const part = text.slice(index * chunkChars, (index + 1) * chunkChars)
    await orca.plugin.request('latex.text', { uploadId, index, count, part }, { timeoutMs: 30_000 })
  }
  return { textId: uploadId }
}

function applyBackgroundOutsideReplace(state: EditorState, nextText: string): EditorState {
  const changes = outsideChanges(state.doc.toString(), nextText.replace(/\r\n/g, '\n')).map((c) => ({
    ...c,
    insert: state.lineBreak === '\n' ? c.insert : c.insert.replace(/\n/g, state.lineBreak)
  }))
  if (changes.length === 0) return state
  return state.update({
    changes,
    annotations: [fromOutside.of(true), Transaction.addToHistory.of(false)],
    userEvent: 'outside'
  }).state
}

function formatReviewMarkdown(state: ReviewState, projectRoot: string): string {
  const lines: string[] = [
    '# Lumen TeX Review Notes',
    '',
    projectRoot ? `Project: \`${projectRoot}\`` : '',
    `Exported: ${new Date().toISOString()}`,
    ''
  ].filter((l, i, arr) => l !== '' || (i > 0 && arr[i - 1] !== ''))

  lines.push('## Suggested Edits', '')
  if (state.suggestions.length === 0) {
    lines.push('_None._', '')
  } else {
    for (const s of state.suggestions) {
      lines.push(`- **${s.anchor.file}:${s.anchor.line}** [${s.status}] by ${s.author}`)
      if (s.anchor.originalText) lines.push(`  - Original: \`${s.anchor.originalText.replace(/\n/g, ' ')}\``)
      lines.push(`  - Proposed: \`${(s.proposedText || '(delete)').replace(/\n/g, ' ')}\``)
      if (s.rationale) lines.push(`  - Rationale: ${s.rationale}`)
    }
    lines.push('')
  }

  lines.push('## Review Threads', '')
  if (state.threads.length === 0) {
    lines.push('_None._', '')
  } else {
    for (const t of state.threads) {
      lines.push(`- **${t.anchor.file}:${t.anchor.line}** [${t.status}, ${t.source}]`)
      if (t.anchor.anchorText) lines.push(`  > ${t.anchor.anchorText.replace(/\n/g, ' ')}`)
      for (const m of t.messages) {
        lines.push(`  - **${m.author}**: ${m.text}`)
      }
      lines.push(`  - LaTeX marker: \`% REVIEW[${t.messages[0]?.author ?? 'Reviewer'}]: ${t.messages[0]?.text ?? ''}\``)
    }
    lines.push('')
  }
  return lines.join('\n')
}

export async function boot(): Promise<void> {
  if (typeof document === 'undefined' || typeof window === 'undefined') return
  const mount = document.getElementById('app')
  if (!mount) return

  if (typeof orca === 'undefined' || !orca.document) {
    mount.textContent = `${uiText('couldNotStart')} Lumen TeX requires the Orca custom editor runtime.`
    return
  }

  // ---- Preferences & App State
  let preferredTexMode: Mode = readModePref()
  let pdfVisible = readBoolPref(PDF_VISIBLE_PREF_KEY, true)
  let splitRatio = readSplitRatio()
  const boundariesOn = readBoolPref(BOUNDARIES_PREF_KEY, false)
  let filesOpen = false
  let reviewOpen = false
  let diffDrawerOpen = false
  let diagnosticsOpen = false
  let suggestingMode = false
  let heatmapPinned = false
  let blindPreflight = false
  let userSetBlindMode = false
  let agentLensEnabled = true
  let layoutDiffFlashEnabled = true
  let venueBudgetAuto = true
  let venueBudgetOverride: VenueBudgetOverride | null = null
  let loadedBudgetOverrideKey: string | null = null
  let pdfReaderSetting: PdfReaderMode = 'auto'
  let destroyed = false

  let sessionId: string | null = null
  let hostId: string | null = null
  let hostKey = 'local'
  let workspaceId: string | null = null
  let projectDir = ''
  let primaryRelPath = 'main.tex'
  let activeRel = 'main.tex'
  let projectFiles: ProjectFileEntry[] = []
  let projectData: ProjectData | null = null
  let reviewState: ReviewState = { version: 1, threads: [], suggestions: [] }
  let activeReviewId: string | null = null
  let pendingComposerAnchor: { from: number; to: number } | null = null
  let reviewAuthorSetting = ''
  let activeDiffJobSeq = 0
  let collabStatus: CollabStatus | null = null
  let githubSyncEnabledSetting = true
  let githubPollSecondsSetting = 90
  let zoteroAvailable = false
  let preflightReport: PreflightReport | null = null
  let ignoredPreflightIds = new Set<string>()
  let lastVenueStatus: VenueBudgetStatus | null = null
  let outlineHeatmapMap = new Map<string, OutlineHeatmapMeta>()
  const hydratedTrackedFiles = new Set<string>()
  let trackedPersistTimer: ReturnType<typeof setTimeout> | undefined
  let docChangeTimer: ReturnType<typeof setTimeout> | undefined
  let shiftKeyHeld = false

  const onWindowShiftTrack = (e: KeyboardEvent) => {
    shiftKeyHeld = e.shiftKey
  }
  window.addEventListener('keydown', onWindowShiftTrack)
  window.addEventListener('keyup', onWindowShiftTrack)

  const currentResolvedTheme = (): 'light' | 'dark' =>
    document.documentElement.classList.contains('dark') ? 'dark' : 'light'

  // Pre-load persisted PDF reader mode + ignored preflight items
  try {
    const storedMode = await orca.storage.get('lt:pdfReaderMode')
    if (
      storedMode === 'auto' ||
      storedMode === 'paper' ||
      storedMode === 'sepia' ||
      storedMode === 'night' ||
      storedMode === 'smart-dark'
    ) {
      pdfReaderSetting = storedMode
    }
  } catch {
    // Ignore
  }
  try {
    const storedIgnored = await orca.storage.get('lt:preflightIgnored')
    if (Array.isArray(storedIgnored)) {
      ignoredPreflightIds = new Set(storedIgnored.filter((x): x is string => typeof x === 'string'))
    }
  } catch {
    // Ignore
  }

  const sentOverlayTexts = new Map<string, string>()

  const getPrimaryText = () =>
    fileSession ? fileSession.getPrimaryText() : doc.value

  // ---- Image & Picture stores
  const imageStore: ImageStore = new ImageStore(
    () => (view ? view.state.doc.toString() : doc.value),
    () => sessionId ?? undefined
  )
  const pictureStore = new PictureStore(imageStore, () => sessionId ?? undefined)

  imageStore.onChange = () => {
    if (view && !destroyed) view.dispatch({ effects: refreshImages.of(null) })
  }
  pictureStore.onChange = () => {
    if (view && !destroyed) view.dispatch({ effects: refreshPictures.of(null) })
  }

  // ---- Shell DOM & Controllers
  const appEl = document.createElement('div')
  appEl.className = 'lt-app'

  const workspaceEl = document.createElement('div')
  workspaceEl.className = 'lt-workspace'

  const mainSplitEl = document.createElement('div')
  mainSplitEl.className = 'lt-main-split'

  const editorColEl = document.createElement('div')
  editorColEl.className = 'lt-editor-col'

  const editorHostEl = document.createElement('div')
  editorHostEl.className = 'lt-editor-host'

  const dividerEl = document.createElement('div')
  dividerEl.className = 'lt-split-divider'
  dividerEl.setAttribute('role', 'separator')
  dividerEl.setAttribute('aria-orientation', 'vertical')
  dividerEl.setAttribute('aria-label', uiText('resizePreview'))
  dividerEl.tabIndex = 0

  function setPreferredMode(mode: Mode): void {
    if (!isTexFile(activeRel)) return
    preferredTexMode = mode
    writeModePref(mode)
    setMode(view, mode, activeRel)
    toolbar.setMode(mode, { disabled: false })
  }

  function toggleEditorMode(): void {
    if (!isTexFile(activeRel)) return
    setPreferredMode(preferredTexMode === 'visual' ? 'code' : 'visual')
  }

  const toolbar = createToolbar({
    onModeChange(mode) {
      if (!isTexFile(activeRel)) return
      setPreferredMode(mode)
      view.focus()
    },
    onFormat(action) {
      runFormatAction(action)
    },
    onToggleFiles() {
      filesOpen = !filesOpen
      fileSidebar.setOpen(filesOpen)
      toolbar.setFilesOpen(filesOpen)
      if (filesOpen && sessionId) void refreshProjectFiles()
    },
    onTogglePdf() {
      setPdfPaneVisible(!pdfVisible)
    },
    onToggleDiagnostics() {
      diagnosticsOpen = !diagnosticsOpen
      diagnosticsDrawer.setOpen(diagnosticsOpen)
      toolbar.setDiagnosticsOpen(diagnosticsOpen)
      if (!diagnosticsOpen) buildSync.dismissErrors()
    },
    onToggleReview() {
      reviewOpen = !reviewOpen
      reviewRail.setOpen(reviewOpen)
      toolbar.setReviewOpen(reviewOpen)
      if (reviewOpen && sessionId) {
        void loadReviewState()
      }
    },
    onToggleDiff() {
      diffDrawerOpen = !diffDrawerOpen
      reviewDrawer.setOpen(diffDrawerOpen)
      toolbar.setDiffOpen(diffDrawerOpen)
      if (diffDrawerOpen && sessionId) {
        void refreshGitLog()
        void refreshOverleafStatus()
      }
    },
    onSuggestingChange(next) {
      setSuggestingMode(next)
    },
    onOpenPalette() {
      void openPalette()
    },
    onOpenShortcuts() {
      void openShortcutsModal()
    },
    onToggleFocus() {
      focusController.toggle()
    },
    onRunPreflight() {
      diagnosticsOpen = true
      diagnosticsDrawer.setOpen(true)
      diagnosticsDrawer.setTab('preflight')
      toolbar.setDiagnosticsOpen(true)
      void runPreflightChecks(blindPreflight)
    },
    onCycleAgentEdits() {
      if (!view) return
      const jumped = nextOutsideEdit(view)
      if (!jumped) {
        pdfPane.showToast('No recent agent/outside edits in this file.')
      }
    },
    onBudgetOverride(override) {
      venueBudgetOverride = override
      const key = venueOverrideStorageKey(hostId, workspaceId, projectDir)
      if (key) {
        const stored = override
          ? {
              limit: override.limit,
              unit: override.unit,
              ...(override.modeLabel ? { modeLabel: override.modeLabel } : {})
            }
          : null
        void orca.storage.set(key, stored).catch(() => undefined)
      }
      if (projectData) void refreshBudgetAndHeatmap(projectData)
      pdfPane.showToast(
        override
          ? `Venue budget set to ${override.limit} ${override.unit === 'pages' ? 'pages' : 'words'}.`
          : 'Venue budget reset to auto-detect.'
      )
    },
    onInsertBudgetComment(override) {
      const unitStr = override.unit === 'pages' ? 'pages' : 'words'
      const lineText = `% !LUMEN budget = ${override.limit}${unitStr}`
      const magicRe = /^\s*%\s*!\s*LUMEN\s+budget\s*=.*$/im
      const applyToPrimary = (targetView: EditorView) => {
        const current = targetView.state.doc.toString()
        const existing = magicRe.exec(current)
        if (existing && existing.index !== undefined) {
          targetView.dispatch({
            changes: { from: existing.index, to: existing.index + existing[0].length, insert: lineText },
            annotations: [isolateHistory.of('full')]
          })
        } else {
          targetView.dispatch({
            changes: { from: 0, to: 0, insert: `${lineText}\n` },
            annotations: [isolateHistory.of('full')]
          })
        }
      }
      void (async () => {
        if (activeRel === primaryRelPath && view) {
          applyToPrimary(view)
        } else {
          await switchToFile(primaryRelPath)
          if (view) applyToPrimary(view)
        }
        // Clear local override so the saved magic comment is the single source of truth
        venueBudgetOverride = null
        const key = venueOverrideStorageKey(hostId, workspaceId, projectDir)
        if (key) void orca.storage.set(key, null).catch(() => undefined)
        pdfPane.showToast(`Saved "${lineText}" in ${primaryRelPath}.`)
        void refreshProjectMetadata()
      })()
    },
    onCompile() {
      void compileNow()
    },
    onSave() {
      void saveActiveFile()
    }
  })

  const pdfSlotEl = document.createElement('div')
  pdfSlotEl.className = 'lt-pdf-pane'
  pdfSlotEl.hidden = !pdfVisible
  let pdfPaneInstance: PdfPaneController | null = null
  let pdfPanePromise: Promise<PdfPaneController> | null = null
  let pendingDetectedEngineInfo: string | null = null
  let pendingEmptyState: { title: string; subtitle: string } | null = null
  let pendingStaleState: { stale: boolean; errorCount: number } | null = null
  let fallbackToastEl: HTMLDivElement | null = null
  let fallbackToastTimer: ReturnType<typeof setTimeout> | undefined

  function showFallbackToast(message: string): void {
    if (pdfPaneInstance) {
      pdfPaneInstance.showToast(message)
      return
    }
    if (!fallbackToastEl) {
      fallbackToastEl = document.createElement('div')
      fallbackToastEl.className = 'lt-toast'
      fallbackToastEl.setAttribute('role', 'status')
      fallbackToastEl.hidden = true
      appEl.append(fallbackToastEl)
    }
    fallbackToastEl.textContent = message
    fallbackToastEl.hidden = false
    clearTimeout(fallbackToastTimer)
    fallbackToastTimer = setTimeout(() => {
      if (fallbackToastEl) fallbackToastEl.hidden = true
    }, 3200)
  }

  async function ensurePdfPane(): Promise<PdfPaneController> {
    if (pdfPaneInstance) return pdfPaneInstance
    if (!pdfPanePromise) {
      pdfPanePromise = import('./ui/pdf-pane').then(({ createPdfPane }) => {
        const inst = createPdfPane({
          initialReaderMode: pdfReaderSetting,
          initialResolvedTheme: currentResolvedTheme(),
          layoutDiffFlashEnabled,
          onReaderModeChange(mode) {
            pdfReaderSetting = mode
            void orca.storage.set('lt:pdfReaderMode', mode).catch(() => undefined)
          },
          onPinOutline() {
            heatmapPinned = !heatmapPinned
            syncHeatmapToSidebar()
          },
          onPresentBeamer(startPage) {
            if (!inst.hasDocument()) return
            const totalSlides = Math.max(1, inst.getPageHeightsPt().length)
            void getBeamerPresenter().then((presenter) => {
              presenter.open({
                totalSlides,
                startSlide: startPage,
                notes: projectData?.beamerNotes ?? [],
                async renderSlide(slideNumber, targetCanvas, maxWidth, maxHeight) {
                  const rendered = await inst.renderCrop(
                    slideNumber,
                    { x: 0, y: 0, w: 10000, h: 10000 },
                    2,
                    `beamer-slide-${buildSync.getLastLoadedPdfRev()}-${slideNumber}`
                  )
                  if (!rendered) return
                  const ctx = targetCanvas.getContext('2d')
                  if (!ctx) return
                  const scale = Math.min(maxWidth / Math.max(1, rendered.width), maxHeight / Math.max(1, rendered.height), 1)
                  const w = Math.max(1, Math.round(rendered.width * scale))
                  const h = Math.max(1, Math.round(rendered.height * scale))
                  targetCanvas.width = w
                  targetCanvas.height = h
                  targetCanvas.style.width = `${w}px`
                  targetCanvas.style.height = `${h}px`
                  ctx.drawImage(rendered, 0, 0, w, h)
                }
              })
            })
          },
          onFloatMoved(moves) {
            if (moves.length === 0) return
            const summary = moves
              .slice(0, 2)
              .map((m) => `${m.name}: p.${m.fromPage} → p.${m.toPage}`)
              .join(', ')
            inst.showToast(moves.length > 2 ? `${summary} (+${moves.length - 2})` : summary)
          },
          onInverseSync(point) {
            void handleInverseSync(point)
          },
          onOpenDiagnostics() {
            diagnosticsOpen = true
            diagnosticsDrawer.setOpen(true)
            toolbar.setDiagnosticsOpen(true)
          },
          onReturnToLivePdf() {
            inst.clearDiffBanner()
            reviewDrawer.setVisualDiffStatus({ state: 'idle' })
            const snap = buildSync.getLastSnapshot()
            if (snap && snap.status !== 'compiling' && snap.status !== 'idle') {
              const failed = snap.status === 'failed' || !snap.result?.produced
              const errs = (snap.result?.issues ?? []).filter((i) => i.severity === 'error').length
              inst.setStale(failed, errs)
            }
          },
          onDownload(bytes, isDiff) {
            const base = baseNameOf(primaryRelPath).replace(/\.[^.]+$/, '') || 'document'
            const suggested = isDiff ? `${base}-diff.pdf` : `${base}.pdf`
            void saveAsOrDownload(suggested, 'application/pdf', bytes)
          },
          onOpenExternalUrl(url) {
            void orca.shell?.openExternal(url).catch(() => undefined)
          },
          onOutlineJump(entry) {
            void jumpToProjectLocation(entry.rel ?? entry.file, entry.line, false)
          },
          onWelcomeCompile() {
            void compileNow()
          },
          onWelcomeToggleMode() {
            toggleEditorMode()
          },
          onWelcomeAskAgent() {
            openAskAgentForSelection()
          }
        })
        if (destroyed) {
          inst.destroy()
          return inst
        }
        pdfPaneInstance = inst
        pdfSlotEl.replaceWith(inst.element)
        inst.element.style.flex = '1 1 0'
        inst.setVisible(pdfVisible)
        if (pendingDetectedEngineInfo) inst.setDetectedEngineInfo(pendingDetectedEngineInfo)
        if (pendingEmptyState) inst.setEmpty(pendingEmptyState.title, pendingEmptyState.subtitle)
        if (pendingStaleState) inst.setStale(pendingStaleState.stale, pendingStaleState.errorCount)
        if (projectData) {
          inst.setDocumentClass(projectData.documentClass ?? null)
          inst.setOutline(projectData.outline, activeRel, outlineHeatmapMap)
          inst.setWordCount(projectData.words)
          if (projectData.labels) inst.setLabelsForDiff(projectData.labels)
        }
        return inst
      })
    }
    return pdfPanePromise
  }

  const pdfPane: PdfPaneController = {
    element: pdfSlotEl,
    async showLivePdf(bytes, rev) {
      const p = await ensurePdfPane()
      await p.showLivePdf(bytes, rev)
    },
    async showDiffPdf(bytes, info) {
      const p = await ensurePdfPane()
      await p.showDiffPdf(bytes, info)
    },
    clearDiffBanner() {
      pdfPaneInstance?.clearDiffBanner()
    },
    isShowingDiff: () => pdfPaneInstance?.isShowingDiff() ?? false,
    setStale(stale, errorCount = 0) {
      pendingStaleState = { stale, errorCount }
      pdfPaneInstance?.setStale(stale, errorCount)
    },
    setVisible(visible) {
      pdfSlotEl.hidden = !visible
      if (visible) {
        void ensurePdfPane().then((p) => p.setVisible(pdfVisible))
      } else {
        pdfPaneInstance?.setVisible(false)
      }
    },
    isVisible: () => pdfVisible,
    setEmpty(title, subtitle = '') {
      pendingEmptyState = { title, subtitle }
      pdfPaneInstance?.setEmpty(title, subtitle)
    },
    setDetectedEngineInfo(info) {
      pendingDetectedEngineInfo = info
      pdfPaneInstance?.setDetectedEngineInfo(info)
    },
    showToast(message) {
      showFallbackToast(message)
    },
    reveal(pageNumber, boxes) {
      void ensurePdfPane().then((p) => p.reveal(pageNumber, boxes))
    },
    setOutline(entries, rel, heatmap) {
      pdfPaneInstance?.setOutline(entries, rel, heatmap)
    },
    setOutlineHeatmap(heatmap) {
      pdfPaneInstance?.setOutlineHeatmap(heatmap)
    },
    setWordCount(words) {
      pdfPaneInstance?.setWordCount(words)
    },
    setReaderMode(mode, opts) {
      pdfPaneInstance?.setReaderMode(mode, opts)
    },
    getReaderMode: () => pdfPaneInstance?.getReaderMode() ?? pdfReaderSetting,
    setResolvedTheme(theme) {
      pdfPaneInstance?.setResolvedTheme(theme)
    },
    setLayoutDiffFlashEnabled(enabled) {
      pdfPaneInstance?.setLayoutDiffFlashEnabled(enabled)
    },
    setLabelsForDiff(labels) {
      return pdfPaneInstance?.setLabelsForDiff(labels) ?? []
    },
    setDocumentClass(documentClass) {
      pdfPaneInstance?.setDocumentClass(documentClass)
    },
    async renderCrop(page, rect, scale, cacheKey) {
      const p = await ensurePdfPane()
      return p.renderCrop(page, rect, scale, cacheKey)
    },
    getPageHeightsPt: () => pdfPaneInstance?.getPageHeightsPt() ?? [],
    getBuildRev: () => pdfPaneInstance?.getBuildRev() ?? 0,
    async inspectPreflight() {
      if (!pdfPaneInstance) {
        return { doubleQuestionHits: [], metadataAuthor: null, metadataCreator: null }
      }
      return pdfPaneInstance.inspectPreflight()
    },
    openFind() {
      void ensurePdfPane().then((p) => p.openFind())
    },
    closeFind() {
      pdfPaneInstance?.closeFind()
    },
    setZoom(zoom) {
      void ensurePdfPane().then((p) => p.setZoom(zoom))
    },
    stepZoom(direction) {
      void ensurePdfPane().then((p) => p.stepZoom(direction))
    },
    resetView() {
      void ensurePdfPane().then((p) => p.resetView())
    },
    goToPage(pageNumber) {
      void ensurePdfPane().then((p) => p.goToPage(pageNumber))
    },
    getPlace: () => pdfPaneInstance?.getPlace() ?? null,
    setPlace(place) {
      pdfPaneInstance?.setPlace(place)
    },
    hasDocument: () => pdfPaneInstance?.hasDocument() ?? false,
    hasFocus: () => pdfPaneInstance?.hasFocus() ?? false,
    getBytes: () => pdfPaneInstance?.getBytes() ?? null,
    destroy() {
      clearTimeout(fallbackToastTimer)
      fallbackToastEl?.remove()
      pdfPaneInstance?.destroy()
      pdfPaneInstance = null
    }
  }

  const diagnosticsDrawer = createDiagnosticsDrawer({
    onJumpToIssue(issue) {
      void jumpToProjectLocation(issue.file ?? primaryRelPath, issue.line ?? 1, true)
    },
    onAskAgentForIssue(issue) {
      void openAskAgentForIssue(issue)
    },
    onClose() {
      diagnosticsOpen = false
      diagnosticsDrawer.setOpen(false)
      toolbar.setDiagnosticsOpen(false)
      buildSync.dismissErrors()
    },
    onRecompile() {
      void compileNow()
    },
    async onRunPreflight(blind) {
      blindPreflight = blind
      await runPreflightChecks(blind)
    },
    onToggleBlindMode(blind) {
      userSetBlindMode = true
      blindPreflight = blind
      diagnosticsDrawer.setBlindMode(blind)
      void runPreflightChecks(blind)
    },
    onJumpToPreflightItem(item) {
      if (item.file) {
        void jumpToProjectLocation(item.file, item.line ?? 1, true)
      } else {
        const pageMatch = /page\s+(\d+)/i.exec(item.message)
        if (pageMatch) {
          if (!pdfVisible) setPdfPaneVisible(true)
          pdfPane.goToPage(Number(pageMatch[1]))
        }
      }
    },
    onIgnorePreflightItem(id) {
      ignoredPreflightIds.add(id)
      void orca.storage.set('lt:preflightIgnored', [...ignoredPreflightIds]).catch(() => undefined)
      diagnosticsDrawer.setPreflightReport(preflightReport, ignoredPreflightIds)
    },
    onUnignorePreflightItem(id) {
      ignoredPreflightIds.delete(id)
      void orca.storage.set('lt:preflightIgnored', [...ignoredPreflightIds]).catch(() => undefined)
      diagnosticsDrawer.setPreflightReport(preflightReport, ignoredPreflightIds)
    }
  })

  const fileSidebar = createFileSidebar({
    onSelectFile(entry) {
      void switchToFile(entry.rel)
    },
    onSaveActiveFile() {
      void saveActiveFile()
    },
    onRefresh() {
      void refreshProjectFiles()
    },
    onInsertIncludeGraphics(entry) {
      void insertImageReference(entry.rel)
    },
    onOpenInOrcaTab(entry) {
      void openInOrcaTab(entry.rel)
    },
    async onLoadImagePreview(entry) {
      const loaded = await imageStore.load(entry.rel)
      return loaded?.url ?? null
    },
    onSelectOutlineEntry(entry) {
      void jumpToProjectLocation(entry.rel ?? entry.file, entry.line, false)
    },
    onUnpinHeatmap() {
      heatmapPinned = false
      syncHeatmapToSidebar()
    },
    onClose() {
      filesOpen = false
      toolbar.setFilesOpen(false)
    },
    async onCreateFile(rel) {
      if (!sessionId) throw new Error('No active project session.')
      const created = await orca.plugin.request('project.createFile', { sessionId, rel, text: '' }, { timeoutMs: 20_000 })
      await refreshProjectFiles()
      void refreshProjectMetadata()
      const ext = created.rel.slice(created.rel.lastIndexOf('.')).toLowerCase()
      if (['.tex', '.ltx', '.latex', '.bib', '.sty', '.cls', '.bst', '.txt', '.md'].includes(ext)) {
        await switchToFile(created.rel)
      }
      pdfPane.showToast(`Created ${created.rel}`)
    },
    async onCreateFolder(rel) {
      if (!sessionId) throw new Error('No active project session.')
      const created = await orca.plugin.request('project.createFolder', { sessionId, rel }, { timeoutMs: 20_000 })
      await refreshProjectFiles()
      pdfPane.showToast(`Created folder ${created.rel}/`)
    },
    async onMoveEntry(fromRel, toRel) {
      if (!sessionId) throw new Error('No active project session.')
      if (fromRel === primaryRelPath || primaryRelPath.startsWith(`${fromRel}/`)) {
        throw new Error('Rename or move the currently open root document from Orca\u2019s file tree so the open tab stays linked.')
      }
      const moved = await orca.plugin.request('project.moveEntry', { sessionId, fromRel, toRel }, { timeoutMs: 20_000 })
      for (const k of [...sentOverlayTexts.keys()]) {
        if (k === moved.fromRel || k.startsWith(`${moved.fromRel}/`)) sentOverlayTexts.delete(k)
      }
      fileSession.handleEntryMoved(moved.fromRel, moved.toRel)
      await refreshProjectFiles()
      void refreshProjectMetadata()
      pdfPane.showToast(`Moved ${moved.fromRel} \u2192 ${moved.toRel}`)
    },
    async onDeleteEntry(rel, recursive) {
      if (!sessionId) throw new Error('No active project session.')
      if (rel === primaryRelPath || primaryRelPath.startsWith(`${rel}/`)) {
        throw new Error('Cannot delete the active root document from inside Lumen TeX.')
      }
      const deleted = await orca.plugin.request('project.deleteEntry', { sessionId, rel, recursive }, { timeoutMs: 20_000 })
      for (const k of [...sentOverlayTexts.keys()]) {
        if (k === deleted.rel || k.startsWith(`${deleted.rel}/`)) sentOverlayTexts.delete(k)
      }
      fileSession.handleEntryDeleted(deleted.rel)
      await refreshProjectFiles()
      void refreshProjectMetadata()
      pdfPane.showToast(`Deleted ${deleted.rel}`)
    },
    async onUpdateTreePrefs(nextPrefs) {
      if (!sessionId) return
      try {
        const saved = await orca.plugin.request(
          'project.setTreePrefs',
          { sessionId, viewMode: nextPrefs.viewMode, hiddenPaths: nextPrefs.hiddenPaths, customGroups: nextPrefs.customGroups },
          { timeoutMs: 10_000 }
        )
        fileSidebar.setTreePrefs(saved)
      } catch {
        // Non-fatal
      }
    }
  })

  let reviewDrawerInstance: ReviewDrawerController | null = null
  let reviewDrawerPromise: Promise<ReviewDrawerController> | null = null
  let cachedGitLog: { isGitRepo: boolean; branch: string | null; head: string | null; commits: GitCommitInfo[] } | null = null
  let cachedDriftedIds: ReadonlySet<string> | undefined

  async function ensureReviewDrawer(): Promise<ReviewDrawerController> {
    if (reviewDrawerInstance) return reviewDrawerInstance
    if (!reviewDrawerPromise) {
      reviewDrawerPromise = import('./ui/review-drawer').then(({ createReviewDrawer }) => {
        const inst = createReviewDrawer({
          async onRefreshGitLog() {
            await refreshGitLog()
          },
          async onLoadGitDiff(baseRev, targetRev) {
            await loadGitDiff(baseRev, targetRev)
          },
          async onGenerateVisualDiffPdf(baseRev, targetRev) {
            await generateVisualDiffPdf(baseRev, targetRev)
          },
          async onRefreshOverleafStatus() {
            await refreshOverleafStatus()
          },
          async onSaveOverleafSecret(key, value) {
            if (key !== 'overleaf_git_token') return
            try {
              await orca.secrets.set(key, value)
              inst.setOverleafMessage('Token saved in Orca\u2019s encrypted plugin secret store.')
            } catch (err) {
              inst.setOverleafMessage(err instanceof Error ? err.message : 'Failed to save secret.', true)
            }
          },
          async onClearOverleafSecret(key) {
            if (key !== 'overleaf_git_token') return
            try {
              await orca.secrets.delete(key)
              inst.setOverleafMessage('Token cleared.')
            } catch (err) {
              inst.setOverleafMessage(err instanceof Error ? err.message : 'Failed to clear secret.', true)
            }
          },
          async onFetchOverleaf() {
            if (!sessionId) return
            const status = await orca.plugin.request('collab.fetch', { sessionId }, { timeoutMs: 25_000 })
            applyCollabStatus(status)
          },
          async onPullOverleaf(mode) {
            await pullCollabRemote(mode)
          },
          async onOpenMerge() {
            await openMergeModal()
          },
          onOpenCollabWizard() {
            if (collabStatus) void openCollabWizard(collabStatus)
          },
          async onSetGithubSync(enabled) {
            try {
              await orca.settings.set('githubSync', enabled)
              githubSyncEnabledSetting = enabled
              inst.setGithubSyncConfig?.({ enabled: githubSyncEnabledSetting, pollSeconds: githubPollSecondsSetting })
            } catch (err) {
              pdfPane.showToast(err instanceof Error ? err.message : 'Failed to update GitHub sync setting.')
            }
          },
          async onRequestPushPreflight() {
            return requestPushPreflight()
          },
          async onExecutePush(preflightId, acknowledgeRisk) {
            await executeCollabPush(preflightId, acknowledgeRisk)
          },
          async onCommitAndPush(params) {
            return commitAndMaybePush(params)
          },
          async onOpenIgnoreManager(opts) {
            await openIgnoreModal(opts)
          },
          async onExportMarkupBeforePush() {
            await exportChangesMarkupAll()
          },
          async onListGithubPrs(opts) {
            if (!sessionId) return []
            const res = await orca.plugin.request('gh.listPrs', { sessionId, ...opts }, { timeoutMs: 25_000 })
            inst.setGithubPrs(res.prs)
            return res.prs
          },
          async onLinkGithubPr(prNumber) {
            if (!sessionId) return
            const status = await orca.plugin.request('gh.linkPr', { sessionId, number: prNumber }, { timeoutMs: 20_000 })
            applyCollabStatus(status)
          },
          async onCreateGithubPr(opts) {
            if (!sessionId) return
            const res = await orca.plugin.request('gh.createPr', { sessionId, ...opts }, { timeoutMs: 30_000 })
            if (!res.ok && res.message) pdfPane.showToast(res.message)
            await refreshCollabStatus()
          },
          async onSyncGithubPr() {
            if (!sessionId) return
            const res = await orca.plugin.request('gh.sync', { sessionId }, { timeoutMs: 30_000 })
            if (!res.ok && res.message) pdfPane.showToast(res.message)
            await refreshCollabStatus()
            await loadReviewState()
          },
          async onPublishGithub(opts) {
            if (!sessionId) return
            const res = await orca.plugin.request('gh.publish', { sessionId, ...opts }, { timeoutMs: 30_000 })
            await refreshCollabStatus()
            return { results: res.results }
          },
          onOpenExternalUrl(url) {
            void orca.shell?.openExternal(url).catch(() => undefined)
          },
          onClose() {
            diffDrawerOpen = false
            toolbar.setDiffOpen(false)
          },
          getSelectionPreview() {
            if (!view) return ''
            const sel = view.state.selection.main
            return sel.empty ? view.state.doc.lineAt(sel.head).text.trim() : view.state.doc.sliceString(sel.from, sel.to)
          }
        })
        if (destroyed) {
          inst.destroy()
          return inst
        }
        reviewDrawerInstance = inst
        workspaceEl.append(inst.element)
        inst.setReviewState(reviewState, cachedDriftedIds)
        inst.setCollabStatus(collabStatus)
        inst.setGithubSyncConfig?.({ enabled: githubSyncEnabledSetting, pollSeconds: githubPollSecondsSetting })
        if (cachedGitLog) inst.setGitLog(cachedGitLog)
        return inst
      })
    }
    return reviewDrawerPromise
  }

  const reviewDrawer: ReviewDrawerController = {
    element: document.createElement('div'),
    setOpen(open) {
      if (open) {
        void ensureReviewDrawer().then((d) => d.setOpen(diffDrawerOpen))
      } else {
        reviewDrawerInstance?.setOpen(false)
      }
    },
    isOpen: () => reviewDrawerInstance?.isOpen() ?? false,
    setTab(tab: ReviewTab) {
      void ensureReviewDrawer().then((d) => d.setTab(tab))
    },
    openCommentComposer() {},
    openSuggestionComposer() {},
    setReviewState(state, driftedIds) {
      cachedDriftedIds = driftedIds
      reviewDrawerInstance?.setReviewState(state, driftedIds)
    },
    setGitLog(log) {
      cachedGitLog = log
      reviewDrawerInstance?.setGitLog(log)
    },
    setGitDiff(diff) {
      reviewDrawerInstance?.setGitDiff(diff)
    },
    setVisualDiffStatus(status) {
      reviewDrawerInstance?.setVisualDiffStatus(status)
    },
    setOverleafStatus(status) {
      reviewDrawerInstance?.setOverleafStatus(status)
    },
    setOverleafMessage(msg, isError) {
      reviewDrawerInstance?.setOverleafMessage(msg, isError)
    },
    setCollabStatus(status) {
      reviewDrawerInstance?.setCollabStatus(status)
    },
    setGithubPrs(prs) {
      reviewDrawerInstance?.setGithubPrs(prs)
    },
    setGithubSyncConfig(cfg) {
      reviewDrawerInstance?.setGithubSyncConfig?.(cfg)
    },
    openPushPreflightDialog(preflight) {
      void ensureReviewDrawer().then((d) => d.openPushPreflightDialog(preflight))
    },
    openGithubPublishDialog(data) {
      void ensureReviewDrawer().then((d) => d.openGithubPublishDialog(data))
    },
    destroy() {
      reviewDrawerInstance?.destroy()
      reviewDrawerInstance = null
    }
  }

  const reviewRail = createReviewRail({
    async onAddComment(text) {
      await addCommentAtSelection(text)
    },
    async onAddSuggestion(proposedText, rationale) {
      await addSuggestionAtSelection(proposedText, rationale)
    },
    async onReplyThread(threadId, text) {
      await replyToThread(threadId, text)
    },
    async onToggleResolveThread(threadId) {
      await toggleResolveThread(threadId)
    },
    async onDeleteThread(threadId) {
      await deleteThread(threadId)
    },
    async onAcceptSuggestion(suggestionId) {
      await acceptSuggestion(suggestionId)
    },
    async onRejectSuggestion(suggestionId) {
      await rejectSuggestion(suggestionId)
    },
    async onDeleteSuggestion(suggestionId) {
      await deleteSuggestion(suggestionId)
    },
    async onAcceptTrackGroup(ids) {
      await resolveTrackIds(ids, 'accept')
    },
    async onRejectTrackGroup(ids) {
      await resolveTrackIds(ids, 'reject')
    },
    async onAcceptAllInFile() {
      const tracked = view.state.field(trackedField, false)?.list ?? []
      if (tracked.length > 0) await resolveTrackIds(tracked.map((r) => r.id), 'accept')
      const activeNorm = normRel(activeRel)
      const pendingInFile = reviewState.suggestions.filter(
        (s) => s.status === 'pending' && s.source !== 'track' && normRel(s.anchor.file) === activeNorm
      )
      for (const s of pendingInFile) {
        await acceptSuggestion(s.id)
      }
    },
    async onRejectAllInFile() {
      const tracked = view.state.field(trackedField, false)?.list ?? []
      if (tracked.length > 0) await resolveTrackIds(tracked.map((r) => r.id), 'reject')
      const activeNorm = normRel(activeRel)
      const pendingInFile = reviewState.suggestions.filter(
        (s) => s.status === 'pending' && s.source !== 'track' && normRel(s.anchor.file) === activeNorm
      )
      for (const s of pendingInFile) {
        await rejectSuggestion(s.id)
      }
    },
    async onAcceptAllFromAgent(agentLabel) {
      const tracked = view.state.field(trackedField, false)?.list ?? []
      const matching = tracked.filter((r) => !agentLabel || r.author === agentLabel)
      if (matching.length > 0) await resolveTrackIds(matching.map((r) => r.id), 'accept')
      const matchingAgentSugs = reviewState.suggestions.filter(
        (s) =>
          s.source === 'agent' &&
          s.status === 'pending' &&
          (!agentLabel || s.agent?.label === agentLabel || s.author === agentLabel)
      )
      for (const s of matchingAgentSugs) {
        await acceptSuggestion(s.id)
      }
    },
    onPublishToGitHub() {
      diffDrawerOpen = true
      reviewDrawer.setOpen(true)
      reviewDrawer.setTab('github')
      toolbar.setDiffOpen(true)
      reviewDrawer.openGithubPublishDialog({
        threads: reviewState.threads,
        suggestions: reviewState.suggestions
      })
    },
    onFocusItem(item) {
      void focusReviewItemAcrossFiles(item)
    },
    onFocusTrackGroup(records) {
      if (records.length === 0) return
      const pos = records[0].from
      view.dispatch({
        selection: { anchor: pos },
        scrollIntoView: true
      })
      view.focus()
    },
    onEditInPlaceInstead() {
      if (view) closeComposer(view)
      setSuggestingMode(true)
      view?.focus()
    },
    onExportReviewNotes() {
      const md = formatReviewMarkdown(reviewState, projectDir)
      void saveAsOrDownload('lumen-review-notes.md', 'text/markdown', md)
    },
    onImportLatexMarkup() {
      void importLatexMarkupFromActiveBuffer()
    },
    onExportChangesMarkup() {
      void exportChangesMarkupAll()
    },
    onOpenExternalUrl(url) {
      void orca.shell?.openExternal(url).catch(() => undefined)
    },
    onSelectInsertedText(from, to) {
      view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true })
      view.focus()
    },
    onCopyDeletedText(text) {
      void copyTextToClipboard(text).then((ok) => {
        pdfPane.showToast(ok ? 'Copied deleted text' : 'Could not copy text')
      })
    },
    onHoverItem(id) {
      if (view) setReviewHoverId(view, id)
    },
    onClose() {
      reviewOpen = false
      toolbar.setReviewOpen(false)
    },
    getSelectionPreview() {
      if (!view) return ''
      const sel = view.state.selection.main
      return sel.empty ? view.state.doc.lineAt(sel.head).text.trim() : view.state.doc.sliceString(sel.from, sel.to)
    }
  })

  const collabBadge = createCollabBadge({
    async onSetOverride(override) {
      if (!sessionId) return
      const status = await orca.plugin.request('collab.setOverride', { sessionId, override }, { timeoutMs: 15_000 })
      applyCollabStatus(status)
    },
    async onSetSharing(sharing) {
      if (!sessionId) return
      await orca.plugin.request('review.setSharing', { sessionId, sharing }, { timeoutMs: 15_000 })
      await refreshCollabStatus()
    },
    async onFetch() {
      if (!sessionId) return
      const status = await orca.plugin.request('collab.fetch', { sessionId }, { timeoutMs: 25_000 })
      applyCollabStatus(status)
    },
    async onPull(mode) {
      await pullCollabRemote(mode)
    },
    async onOpenMerge() {
      await openMergeModal()
    },
    async onOpenIgnoreManager(opts) {
      await openIgnoreModal(opts)
    },
    async onRequestPush() {
      const pf = await requestPushPreflight()
      if (!pf) return
      diffDrawerOpen = true
      reviewDrawer.setOpen(true)
      toolbar.setDiffOpen(true)
      reviewDrawer.openPushPreflightDialog(pf)
    },
    async onCommitReview() {
      if (!sessionId) return
      const res = await orca.plugin.request('review.commit', { sessionId }, { timeoutMs: 20_000 })
      if (!res.ok && res.message) pdfPane.showToast(res.message)
      await refreshCollabStatus()
    },
    async onMigrateReview(dryRun) {
      if (!sessionId) return
      await orca.plugin.request('review.migrate', { sessionId, dryRun }, { timeoutMs: 20_000 })
      if (!dryRun) await refreshCollabStatus()
      await loadReviewState()
    },
    onOpenWizard() {
      if (collabStatus) void openCollabWizard(collabStatus)
    },
    async onMoveEmbeddedCredential(remote) {
      if (!sessionId) return
      const res = await orca.plugin.request('collab.moveEmbeddedCredential', { sessionId, remote }, { timeoutMs: 20_000 })
      if (!res.ok && res.message) pdfPane.showToast(res.message)
      await refreshCollabStatus()
    },
    async onSyncGithub() {
      if (!sessionId) return
      const res = await orca.plugin.request('gh.sync', { sessionId }, { timeoutMs: 30_000 })
      if (!res.ok && res.message) pdfPane.showToast(res.message)
      await refreshCollabStatus()
      await loadReviewState()
    },
    async onOutboxAction(opId, action) {
      if (!sessionId) return
      const ob = await orca.plugin.request('gh.outboxAction', { sessionId, opId, action }, { timeoutMs: 20_000 })
      collabBadge.setOutboxEntries(ob.entries)
    },
    async onLoadOutbox() {
      if (!sessionId) return []
      const ob = await orca.plugin.request('gh.outbox', { sessionId }, { timeoutMs: 15_000 })
      collabBadge.setOutboxEntries(ob.entries)
      return ob.entries
    },
    onOpenExternal(url) {
      void orca.shell?.openExternal(url).catch(() => undefined)
    }
  })

  let collabWizardInstance: CollabWizardController | null = null
  let collabWizardPromise: Promise<CollabWizardController> | null = null

  async function ensureCollabWizard(): Promise<CollabWizardController> {
    if (collabWizardInstance) return collabWizardInstance
    if (!collabWizardPromise) {
      collabWizardPromise = import('./ui/collab-wizard').then(({ createCollabWizard }) => {
        const inst = createCollabWizard({
          getLoc: () => ({ sessionId: sessionId ?? undefined, projectDir: projectDir || undefined }),
          onStatusUpdated(status) {
            applyCollabStatus(status)
          }
        })
        if (destroyed) {
          inst.destroy()
          return inst
        }
        collabWizardInstance = inst
        return inst
      })
    }
    return collabWizardPromise
  }

  async function openCollabWizard(status: CollabStatus): Promise<void> {
    const wizard = await ensureCollabWizard()
    if (!destroyed) wizard.open(status)
  }

  let mergeModalInstance: MergeModalController | null = null
  let mergeModalPromise: Promise<MergeModalController> | null = null

  async function ensureMergeModal(): Promise<MergeModalController> {
    if (mergeModalInstance) return mergeModalInstance
    if (!mergeModalPromise) {
      mergeModalPromise = import('./ui/merge-modal').then(({ createMergeModal }) => {
        const inst = createMergeModal({
          async onLoadPreview() {
            if (!sessionId) throw new Error('No active session')
            return orca.plugin.request('collab.mergePreview', { sessionId }, { timeoutMs: 25_000 })
          },
          async onRunMerge(mode, opts) {
            if (!sessionId) throw new Error('No active session')
            const res = await orca.plugin.request(
              'collab.pull',
              { sessionId, mode, discardDirtyOverlap: Boolean(opts?.discardDirtyOverlap) },
              { timeoutMs: 45_000 }
            )
            applyCollabStatus(res.status)
            return res
          },
          async onResolveMerge(action, resolutions) {
            if (!sessionId) throw new Error('No active session')
            const res = await orca.plugin.request(
              'collab.resolveMerge',
              { sessionId, action, resolutions },
              { timeoutMs: 30_000 }
            )
            applyCollabStatus(res.status)
            return res
          },
          async onDone() {
            await reloadAfterCollabSync()
            pdfPane.showToast('Sync complete.')
          }
        })
        if (destroyed) {
          inst.destroy()
          return inst
        }
        mergeModalInstance = inst
        return inst
      })
    }
    return mergeModalPromise
  }

  async function openMergeModal(notice?: string): Promise<void> {
    if (!sessionId) return
    const modal = await ensureMergeModal()
    if (!destroyed) await modal.open(notice ? { notice } : undefined)
  }

  let ignoreModalInstance: IgnoreModalController | null = null
  let ignoreModalPromise: Promise<IgnoreModalController> | null = null

  async function ensureIgnoreModal(): Promise<IgnoreModalController> {
    if (ignoreModalInstance) return ignoreModalInstance
    if (!ignoreModalPromise) {
      ignoreModalPromise = import('./ui/ignore-modal').then(({ createIgnoreModal }) => {
        const inst = createIgnoreModal({
          async onLoadState() {
            if (!sessionId) throw new Error('No active session')
            return orca.plugin.request('collab.ignoreGet', { sessionId }, { timeoutMs: 20_000 })
          },
          async onSaveScope(params) {
            if (!sessionId) throw new Error('No active session')
            const res = await orca.plugin.request('collab.ignoreSave', { sessionId, ...params }, { timeoutMs: 20_000 })
            applyCollabStatus(res.status)
            return res
          },
          async onUntrackPaths(paths) {
            if (!sessionId) throw new Error('No active session')
            const res = await orca.plugin.request('collab.ignoreUntrack', { sessionId, paths }, { timeoutMs: 20_000 })
            applyCollabStatus(res.status)
            return res
          },
          async onDone() {
            await refreshProjectFiles()
          }
        })
        if (destroyed) {
          inst.destroy()
          return inst
        }
        ignoreModalInstance = inst
        return inst
      })
    }
    return ignoreModalPromise
  }

  async function openIgnoreModal(opts?: {
    initialScope?: 'gitignore' | 'local' | 'overleaf'
    addPattern?: string
  }): Promise<void> {
    if (!sessionId) return
    const modal = await ensureIgnoreModal()
    if (!destroyed) await modal.open(opts)
  }

  const collabWizard: CollabWizardController = {
    open(status) {
      void openCollabWizard(status)
    },
    update(status) {
      collabWizardInstance?.update(status)
    },
    close() {
      collabWizardInstance?.close()
    },
    isOpen: () => collabWizardInstance?.isOpen() ?? false,
    destroy() {
      collabWizardInstance?.destroy()
      collabWizardInstance = null
    }
  }

  toolbar.setCollabElement(collabBadge.element)

  const focusController = createFocusController({
    appRoot: appEl,
    getWordCount: () => projectData?.words ?? 0,
    onToggle(active) {
      if (view) setFocusMode(view, active)
      toolbar.setFocusOpen(active)
    },
    onExit() {
      if (view) setFocusMode(view, false)
      toolbar.setFocusOpen(false)
    }
  })

  let paletteInstance: PaletteController | null = null
  let palettePromise: Promise<PaletteController> | null = null

  async function ensurePalette(): Promise<PaletteController> {
    if (paletteInstance) return paletteInstance
    if (!palettePromise) {
      palettePromise = import('./ui/palette').then(({ createPalette }) => {
        const inst = createPalette({
          getView: () => view,
          getProjectData: () => projectData,
          getActions: buildPaletteActions,
          onJumpToFileLine: (file, line) => jumpToProjectLocation(file, line, true),
          onOpenFile: (rel) => switchToFile(rel),
          onOpenShortcuts: () => void openShortcutsModal()
        })
        if (destroyed) {
          inst.destroy()
          return inst
        }
        paletteInstance = inst
        return inst
      })
    }
    return palettePromise
  }

  async function openPalette(initialQuery?: string): Promise<void> {
    const inst = await ensurePalette()
    if (!destroyed) inst.open(initialQuery)
  }

  const palette: PaletteController = {
    open(initialQuery) {
      void openPalette(initialQuery)
    },
    close() {
      paletteInstance?.close()
    },
    isOpen: () => paletteInstance?.isOpen() ?? false,
    destroy() {
      paletteInstance?.destroy()
      paletteInstance = null
    }
  }

  let shortcutsModalInstance: ShortcutsModalController | null = null
  let shortcutsModalPromise: Promise<ShortcutsModalController> | null = null

  async function openShortcutsModal(): Promise<void> {
    if (!shortcutsModalInstance) {
      if (!shortcutsModalPromise) {
        shortcutsModalPromise = import('./ui/shortcuts-modal').then(({ createShortcutsModal }) => {
          const inst = createShortcutsModal()
          if (destroyed) {
            inst.destroy()
            return inst
          }
          shortcutsModalInstance = inst
          return inst
        })
      }
      await shortcutsModalPromise
    }
    if (!destroyed) shortcutsModalInstance?.open()
  }

  let askAgentModalInstance: AskAgentController | null = null
  let askAgentModalPromise: Promise<AskAgentController> | null = null

  async function ensureAskAgentModal(): Promise<AskAgentController> {
    if (askAgentModalInstance) return askAgentModalInstance
    if (!askAgentModalPromise) {
      askAgentModalPromise = import('./ui/ask-agent').then(({ createAskAgentModal }) => {
        const inst = createAskAgentModal({
          async onSubmit(payload) {
            if (!sessionId) return
            const res = await orca.plugin.request('agent.ask', { sessionId, ...payload }, { timeoutMs: 25_000 })
            if (res.ok) {
              pdfPane.showToast(
                res.mode === 'launched' ? 'Launched agent session with selection context.' : 'Sent prompt to active agent terminal.'
              )
            } else {
              pdfPane.showToast(res.message ?? 'Could not deliver prompt to agent.')
            }
          }
        })
        if (destroyed) {
          inst.destroy()
          return inst
        }
        askAgentModalInstance = inst
        return inst
      })
    }
    return askAgentModalPromise
  }

  const askAgentModal: AskAgentController = {
    async open(context: AskAgentSelectionContext) {
      const inst = await ensureAskAgentModal()
      if (!destroyed) await inst.open(context)
    },
    close() {
      askAgentModalInstance?.close()
    },
    isOpen: () => askAgentModalInstance?.isOpen() ?? false,
    destroy() {
      askAgentModalInstance?.destroy()
      askAgentModalInstance = null
    }
  }

  let beamerPresenterInstance: BeamerPresenterController | null = null
  let beamerPresenterPromise: Promise<BeamerPresenterController> | null = null

  async function getBeamerPresenter(): Promise<BeamerPresenterController> {
    if (beamerPresenterInstance) return beamerPresenterInstance
    if (!beamerPresenterPromise) {
      beamerPresenterPromise = import('./ui/beamer-presenter').then(({ createBeamerPresenter }) => {
        const inst = createBeamerPresenter()
        if (destroyed) {
          inst.destroy()
          return inst
        }
        beamerPresenterInstance = inst
        return inst
      })
    }
    return beamerPresenterPromise
  }

  editorColEl.append(toolbar.editorBar, editorHostEl, diagnosticsDrawer.element)
  mainSplitEl.append(editorColEl, dividerEl, pdfSlotEl)
  workspaceEl.append(mainSplitEl, fileSidebar.element)
  appEl.append(toolbar.element, workspaceEl)
  mount.replaceChildren(appEl)

  function applySplitLayout(): void {
    pdfPane.setVisible(pdfVisible)
    dividerEl.hidden = !pdfVisible
    toolbar.setPdfOpen(pdfVisible)
    const activePdfEl = pdfPaneInstance?.element ?? pdfSlotEl
    if (pdfVisible) {
      const pct = Math.min(80, Math.max(20, splitRatio * 100))
      editorColEl.style.flex = `0 0 ${pct}%`
      activePdfEl.style.flex = '1 1 0'
    } else {
      editorColEl.style.flex = '1 1 auto'
    }
  }

  function setPdfPaneVisible(next: boolean): void {
    pdfVisible = next
    writeBoolPref(PDF_VISIBLE_PREF_KEY, next)
    applySplitLayout()
  }

  applySplitLayout()

  // ---- Split divider drag & dblclick reset
  let dragging = false
  dividerEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !pdfVisible) return
    e.preventDefault()
    dragging = true
    dividerEl.classList.add('dragging')
    dividerEl.setPointerCapture(e.pointerId)
  })
  dividerEl.addEventListener('pointermove', (e) => {
    if (!dragging) return
    const rect = mainSplitEl.getBoundingClientRect()
    if (rect.width <= 0) return
    splitRatio = Math.min(0.8, Math.max(0.2, (e.clientX - rect.left) / rect.width))
    applySplitLayout()
  })
  const stopDrag = (e: PointerEvent) => {
    if (!dragging) return
    dragging = false
    dividerEl.classList.remove('dragging')
    try {
      dividerEl.releasePointerCapture(e.pointerId)
    } catch {
      // Ignore
    }
    writeSplitRatio(splitRatio)
  }
  dividerEl.addEventListener('pointerup', stopDrag)
  dividerEl.addEventListener('pointercancel', stopDrag)
  dividerEl.addEventListener('dblclick', () => {
    splitRatio = 0.5
    writeSplitRatio(splitRatio)
    applySplitLayout()
  })
  dividerEl.addEventListener('keydown', (e) => {
    if (!pdfVisible) return
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      splitRatio = Math.max(0.2, splitRatio - 0.03)
      writeSplitRatio(splitRatio)
      applySplitLayout()
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      splitRatio = Math.min(0.8, splitRatio + 0.03)
      writeSplitRatio(splitRatio)
      applySplitLayout()
    } else if (e.key === 'Home') {
      e.preventDefault()
      splitRatio = 0.5
      writeSplitRatio(splitRatio)
      applySplitLayout()
    }
  })

  // ---- Start Orca document session
  const doc = await startDocumentSession()

  function setSuggestingMode(next: boolean): void {
    suggestingMode = next
    const tex = isTexFile(activeRel)
    setSuggesting(view, tex ? next : false, currentReviewAuthor())
    toolbar.setSuggesting(next, {
      disabled: !tex,
      reason: tex ? undefined : uiText('codeForcedNonTex', { ext: extOfRel(activeRel) || 'non-TeX' })
    })
  }

  function stepReviewItem(direction: 1 | -1): boolean {
    const anchors = view.state.field(reviewAnchorsField, false)
    if (!anchors) return false
    const items = [...anchors.byId.values()]
      .filter((a) => a.inActiveFile)
      .sort((a, b) => a.from - b.from)
    if (items.length === 0) return false
    const curIdx = activeReviewId ? items.findIndex((i) => i.id === activeReviewId) : -1
    const nextIdx =
      curIdx === -1
        ? direction > 0
          ? 0
          : items.length - 1
        : (curIdx + direction + items.length) % items.length
    const target = items[nextIdx]
    const item =
      reviewState.threads.find((t) => t.id === target.id) ??
      reviewState.suggestions.find((s) => s.id === target.id)
    if (!item) return false
    activeReviewId = item.id
    if (!reviewOpen) {
      reviewOpen = true
      reviewRail.setOpen(true)
      toolbar.setReviewOpen(true)
    }
    syncReviewToEditor()
    focusReviewItem(view, item, (tv, line) => {
      tv.dispatch({ effects: [setFocus.of(true), revealLine.of(line)] })
    })
    return true
  }

  async function jumpToTarget(target: JumpTarget): Promise<void> {
    if (target.kind === 'file') {
      if (target.command === 'includegraphics') {
        const imgRel = resolveProjectRel(target.rel)
        filesOpen = true
        fileSidebar.setOpen(true)
        toolbar.setFilesOpen(true)
        fileSidebar.setActiveFile(imgRel)
        if (sessionId) void refreshProjectFiles()
        return
      }
      const candidate = projectFiles.find((f) => normRel(f.rel) === normRel(target.rel))
        ? target.rel
        : target.rel.endsWith('.tex')
          ? target.rel
          : `${target.rel}.tex`
      await switchToFile(resolveProjectRel(candidate))
      return
    }
    if (target.kind === 'label') {
      if (target.localPos !== undefined) {
        const line = view.state.doc.lineAt(Math.max(0, Math.min(view.state.doc.length, target.localPos))).number
        jumpToLine(view, line, { revealSource: true })
        return
      }
      if (target.rel) await jumpToProjectLocation(target.rel, target.line ?? 1, true)
      return
    }
    if (target.kind === 'macro') {
      if (target.localPos !== undefined) {
        const line = view.state.doc.lineAt(Math.max(0, Math.min(view.state.doc.length, target.localPos))).number
        jumpToLine(view, line, { revealSource: true })
        return
      }
      if (target.rel) await jumpToProjectLocation(target.rel, 1, true)
      return
    }
    if (target.rel) {
      await jumpToProjectLocation(target.rel, target.line ?? 1, true)
    }
  }

  async function handleSmartPasteText(targetView: EditorView, text: string): Promise<boolean> {
    const packages = projectData?.packages ?? []
    const match = detectSmartPaste(text, packages)
    if (!match) return false

    const sel = targetView.state.selection.main
    const insertFrom = sel.from
    const insertTo = sel.from + text.length
    targetView.dispatch({
      changes: { from: sel.from, to: sel.to, insert: text },
      selection: { anchor: insertTo },
      scrollIntoView: true,
      userEvent: 'input.paste'
    })

    const replacePastedRange = (v: EditorView, replacement: string, userEvent = 'input.smartPaste') => {
      if (insertTo > v.state.doc.length) return
      if (v.state.sliceDoc(insertFrom, insertTo) !== text) return
      v.dispatch({
        changes: { from: insertFrom, to: insertTo, insert: replacement },
        selection: { anchor: insertFrom + replacement.length },
        annotations: [isolateHistory.of('full')],
        scrollIntoView: true,
        userEvent
      })
    }

    if (match.kind === 'citation') {
      showChip(targetView, {
        pos: insertTo,
        label: `Detected ${match.identifier.raw}`,
        primaryText: 'Cite & add to .bib',
        onPrimary: async (v) => {
          if (!sessionId) return
          const res = await orca.plugin.request(
            'bib.resolve',
            { sessionId, identifier: match.identifier.raw },
            { timeoutMs: 25_000 }
          )
          if (!res.ok) {
            pdfPane.showToast(res.message ?? 'Could not resolve citation identifier.')
            return
          }
          const citeKey = res.duplicateOf || res.key
          if (!citeKey) return
          if (!res.duplicateOf && res.bibtex && res.bibFile) {
            try {
              const targetBibRel = normRel(res.bibFile)
              const existing = await orca.plugin
                .request('project.readFile', { sessionId, rel: targetBibRel }, { timeoutMs: 15_000 })
                .catch(() => null)
              const prefix = existing?.text
                ? existing.text.endsWith('\n')
                  ? `${existing.text}\n`
                  : `${existing.text}\n\n`
                : ''
              const nextBib = `${prefix}${res.bibtex}\n`
              const payload = await uploadLargeText(nextBib)
              await orca.plugin.request(
                'project.writeFile',
                { sessionId, rel: targetBibRel, ...payload, ...(existing?.sha256 ? { baseSha256: existing.sha256 } : {}) },
                { timeoutMs: 20_000 }
              )
              void refreshProjectFiles()
              void refreshProjectMetadata()
            } catch (err) {
              pdfPane.showToast(err instanceof Error ? err.message : 'Failed to update .bib file.')
            }
          }
          replacePastedRange(v, `\\citep{${citeKey}}`, 'bib.citeInsert')
          void compileNow()
          pdfPane.showToast(
            res.duplicateOf
              ? `Using existing key \\citep{${citeKey}}`
              : `Added @${citeKey} to ${res.bibFile ?? 'references.bib'}`
          )
        }
      })
      return true
    }

    if (match.kind === 'table') {
      showChip(targetView, {
        pos: insertTo,
        label: 'Tabular data pasted',
        primaryText: 'Convert to LaTeX table',
        onPrimary(v) {
          replacePastedRange(v, match.latex)
        },
        ...(!match.hasBooktabs
          ? {
              secondaryText: '+ \\usepackage{booktabs}',
              onSecondary(v) {
                if (insertTo > v.state.doc.length || v.state.sliceDoc(insertFrom, insertTo) !== text) return
                const addEdit = addBooktabsPackage(v.state.doc.toString())
                if (addEdit && (addEdit.to <= insertFrom || addEdit.from >= insertTo)) {
                  const changes = [
                    { from: addEdit.from, to: addEdit.to, insert: addEdit.insert },
                    { from: insertFrom, to: insertTo, insert: match.latex }
                  ].sort((a, b) => a.from - b.from)
                  const shift = addEdit.to <= insertFrom ? addEdit.insert.length - (addEdit.to - addEdit.from) : 0
                  v.dispatch({
                    changes,
                    selection: { anchor: insertFrom + shift + match.latex.length },
                    annotations: [isolateHistory.of('full')],
                    scrollIntoView: true,
                    userEvent: 'input.smartPaste'
                  })
                } else {
                  replacePastedRange(v, match.latex)
                }
              }
            }
          : {})
      })
      return true
    }

    if (match.kind === 'markdown') {
      showChip(targetView, {
        pos: insertTo,
        label: 'Markdown pasted',
        primaryText: 'Convert to LaTeX',
        onPrimary(v) {
          replacePastedRange(v, match.latex)
        }
      })
      return true
    }

    if (match.kind === 'url') {
      showChip(targetView, {
        pos: insertTo,
        label: 'URL pasted',
        primaryText: '\\url{…}',
        onPrimary(v) {
          replacePastedRange(v, match.urlLatex)
        },
        secondaryText: '\\href{…}{link}',
        onSecondary(v) {
          replacePastedRange(v, match.hrefLatex)
        }
      })
      return true
    }
    return false
  }

  // ---- Shared CM6 extensions for all open file states
  const appKeymap = keymap.of([
    {
      key: getShortcut('toggle-pdf').cmKey,
      run: () => {
        setPdfPaneVisible(!pdfVisible)
        return true
      }
    },
    {
      key: getShortcut('compile').cmKey,
      run: () => {
        void compileNow()
        return true
      }
    },
    {
      key: getShortcut('save').cmKey,
      run: () => {
        if (activeRel !== primaryRelPath) {
          void saveActiveFile()
          return true
        }
        clearTimeout(docChangeTimer)
        const current = getPrimaryText()
        if (current !== doc.value) doc.change(current)
        void doc.flush().catch(() => undefined)
        void compileNow()
        return false
      }
    },
    {
      key: getShortcut('toggle-mode').cmKey,
      run: () => {
        if (!isTexFile(activeRel)) return false
        toggleEditorMode()
        return true
      }
    },
    {
      key: getShortcut('toggle-suggesting').cmKey,
      run: () => {
        if (!isTexFile(activeRel)) return false
        setSuggestingMode(!suggestingMode)
        return true
      }
    },
    {
      key: getShortcut('add-comment').cmKey,
      run: () => {
        openReviewComposer('comment')
        return true
      }
    },
    {
      key: getShortcut('add-suggestion').cmKey,
      run: () => {
        openReviewComposer('suggestion')
        return true
      }
    },
    {
      key: getShortcut('palette').cmKey,
      run: () => {
        void openPalette()
        return true
      }
    },
    {
      key: getShortcut('shortcuts-sheet').cmKey,
      run: () => {
        void openShortcutsModal()
        return true
      }
    },
    {
      key: 'Mod-?',
      run: () => {
        void openShortcutsModal()
        return true
      }
    },
    {
      key: getShortcut('toggle-focus').cmKey,
      run: () => {
        focusController.toggle()
        return true
      }
    },
    {
      key: getShortcut('ask-agent').cmKey,
      run: () => {
        openAskAgentForSelection()
        return true
      }
    },
    {
      key: getShortcut('sync-forward').cmKey,
      run: () => {
        void syncForward()
        return true
      }
    }
  ])

  const imageDropAndPaste = EditorView.domEventHandlers({
    drop(event, targetView) {
      if (targetView.state.readOnly || !isTexFile(activeRel)) return false
      const files = [...(event.dataTransfer?.files ?? [])].filter(isImageFile)
      if (files.length === 0) return false
      event.preventDefault()
      const pos = targetView.posAtCoords({ x: event.clientX, y: event.clientY })
      if (pos !== null) {
        targetView.dispatch({ selection: { anchor: pos } })
      }
      void handleDroppedImages(files, false)
      return true
    },
    paste(event, targetView) {
      if (targetView.state.readOnly || !isTexFile(activeRel)) return false
      const files = [...(event.clipboardData?.files ?? [])].filter(isImageFile)
      if (files.length > 0) {
        event.preventDefault()
        void handleDroppedImages(files, true)
        return true
      }
      if (!shiftKeyHeld) {
        const pastedText = event.clipboardData?.getData('text/plain') ?? ''
        if (pastedText) {
          const packages = projectData?.packages ?? []
          if (detectSmartPaste(pastedText, packages)) {
            event.preventDefault()
            void handleSmartPasteText(targetView, pastedText)
            return true
          }
        }
      }
      return false
    }
  })

  const reviewExt = reviewExtension({
    onRevealLine(targetView, line) {
      targetView.dispatch({ effects: [setFocus.of(true), revealLine.of(line)] })
    },
    onSelectItem(id) {
      activeReviewId = id
      reviewOpen = true
      reviewRail.setOpen(true)
      toolbar.setReviewOpen(true)
      syncReviewToEditor()
    },
    onHoverItem(id) {
      reviewRail.setHoverId(id)
    }
  })

  const editorActionsHost = {
    openComposer(mode: 'comment' | 'suggestion') {
      openReviewComposer(mode)
    },
    canJumpToPdf() {
      const snap = buildSync.getLastSnapshot()
      if (!sessionId || !snap?.result?.produced) {
        return { ok: false, reason: 'Compile PDF first' }
      }
      return { ok: true }
    },
    syncForward(line: number) {
      return syncForward(line)
    },
    jumpToTarget(target: JumpTarget) {
      return jumpToTarget(target)
    },
    isSuggesting: () => suggestingMode,
    toggleSuggesting: () => setSuggestingMode(!suggestingMode),
    isTexFile: () => isTexFile(activeRel),
    getMenuContainer: () => appEl,
    onAcceptTracked(ids: readonly string[]) {
      void resolveTrackIds(ids, 'accept')
    },
    onRejectTracked(ids: readonly string[]) {
      void resolveTrackIds(ids, 'reject')
    }
  }

  const diagnosticsExt = diagnosticsExtension({
    getSessionId: () => sessionId,
    getBuildRev: () => buildSync.getLastLoadedPdfRev(),
    hasPdf: () => pdfPane.hasDocument(),
    renderCrop: (page, rect, scale, cacheKey) => pdfPane.renderCrop(page, rect, scale, cacheKey),
    getPageHeightsPt: () => pdfPane.getPageHeightsPt(),
    openExternal: (url) => void orca.shell?.openExternal(url).catch(() => undefined),
    loadImage: (ref, baseFile) => imageStore.load(ref, baseFile),
    jumpToLocation: (file, line) => void jumpToProjectLocation(file, line, true),
    onAskAgentForIssue: (issue) => void openAskAgentForIssue(issue)
  })

  const agentLensOptions = {
    onJumpToTerminal(terminalId: string) {
      if (!sessionId) return
      void orca.plugin.request('agent.focusTerminal', { terminalId }, { timeoutMs: 10_000 }).catch(() => undefined)
    },
    onChange(records: readonly { id: string }[]) {
      toolbar.setAgentEditCount(records.length)
    }
  }

  const sharedExtensions: Extension = [
    appKeymap,
    imageDropAndPaste,
    imageLoader.of(imageStore),
    pictureRenderer.of(pictureStore),
    zoteroCompletionFacet.of({
      isAvailable: () => zoteroAvailable,
      pickAndCite: (query) => pickFromZotero(query, false)
    }),
    reviewRail.getExtension()
  ]

  let overlayTimer: ReturnType<typeof setTimeout> | undefined
  function scheduleOverlaySync(delayMs = 90): void {
    clearTimeout(overlayTimer)
    overlayTimer = setTimeout(() => {
      void pushOverlaysToWorker()
    }, delayMs)
  }

  const onLocalEditorChange = (targetView: EditorView) => {
    const getText = () => targetView.state.doc.toString()
    fileSession.noteLocalEdit(activeRel, getText)
    scheduleOverlaySync(80)
  }

  const onEditorUpdate = (targetView: EditorView, docChanged = false) => {
    if (docChanged) {
      const analysis = targetView.state.field(analysisField, false)
      imageStore.setGraphicsPath(analysis?.graphicsPaths ?? [])
    }
    if (targetView === view) {
      toolbar.setAgentEditCount(getOutsideEdits(targetView.state).length)
      const composer = targetView.state.field(composerField, false)
      if (composer && !reviewOpen) {
        reviewOpen = true
        reviewRail.setOpen(true)
        toolbar.setReviewOpen(true)
      }
      if (docChanged && focusController.isActive()) {
        const text = targetView.state.doc.toString()
        const words = text.trim() ? text.trim().split(/\s+/).length : 0
        focusController.updateWords(words)
      }
      if (docChanged) scheduleTrackedSync()
    }
  }

  const createFileState = (opts: { rel: string; text: string }): EditorState =>
    createEditorState({
      text: opts.text,
      readOnly: doc.readOnly,
      mode: preferredTexMode,
      boundaries: boundariesOn,
      fileName: opts.rel,
      suggesting: isTexFile(opts.rel) ? suggestingMode : false,
      trackAuthor: currentReviewAuthor(),
      agentLens: agentLensOptions,
      editorActions: editorActionsHost,
      diagnostics: diagnosticsExt,
      onLocalChange: onLocalEditorChange,
      onUpdate: onEditorUpdate,
      extensions: sharedExtensions,
      review: reviewExt
    })

  const fileSession: FileSessionController = createFileSessionController({
    storage: orca.storage,
    readFile: (sid, rel) => orca.plugin.request('project.readFile', { sessionId: sid, rel }, { timeoutMs: 30_000 }),
    writeFile: async (sid, rel, text, baseSha256) => {
      const payload = await uploadLargeText(text)
      return orca.plugin.request(
        'project.writeFile',
        { sessionId: sid, rel, ...payload, baseSha256 },
        { timeoutMs: 30_000 }
      )
    },
    createSecondaryState: createFileState,
    getViewState: () => view.state,
    setViewState: (state) => view.setState(state),
    focusView: () => view.focus(),
    applyMergedToActiveView: (text) => replaceText(view, text),
    applyMergedToBackgroundState: applyBackgroundOutsideReplace,
    flushPrimaryDocument: async () => {
      clearTimeout(docChangeTimer)
      const current = getPrimaryText()
      if (current !== doc.value) doc.change(current)
      await doc.flush()
    },
    onPrimaryChange(text) {
      clearTimeout(docChangeTimer)
      docChangeTimer = setTimeout(() => {
        if (!destroyed && text !== doc.value) doc.change(text)
      }, LOCAL_CHANGE_DEBOUNCE_MS)
    },
    onDirtyChanged(dirtyRels, activeDirty, dirtyActiveRel) {
      fileSidebar.setDirtyFiles(dirtyRels)
      toolbar.setDirty(activeDirty, dirtyActiveRel)
      fileSidebar.setSaveEnabled(activeDirty)
    },
    onFileSwitched(cleanRel) {
      activeRel = cleanRel
      const tex = isTexFile(cleanRel)
      setMode(view, preferredTexMode, cleanRel)
      setSuggesting(view, tex ? suggestingMode : false, currentReviewAuthor())
      setAgentLensEnabled(view, agentLensEnabled)
      setFocusMode(view, focusController.isActive())
      toolbar.setMode(effectiveMode(preferredTexMode, cleanRel), {
        disabled: !tex,
        reason: tex ? undefined : uiText('codeForcedNonTex', { ext: extOfRel(cleanRel) || 'non-TeX' })
      })
      toolbar.setSuggesting(suggestingMode, {
        disabled: !tex,
        reason: tex ? undefined : uiText('codeForcedNonTex', { ext: extOfRel(cleanRel) || 'non-TeX' })
      })
      toolbar.setAgentEditCount(getOutsideEdits(view.state).length)

      const dir = dirOfRel(cleanRel)
      const file = baseNameOf(cleanRel)
      imageStore.setLocation(dir, file)
      imageStore.setGraphicsPath(view.state.field(analysisField, false)?.graphicsPaths ?? [])
      pictureStore.setLocation(dir, file)

      if (projectData) {
        setProjectMetadata(view, {
          labels: projectData.labels,
          citations: projectData.citations,
          files: projectData.files,
          commands: projectData.commands,
          activeFile: cleanRel,
          rootFile: primaryRelPath
        })
        setResultsBridge(view, projectData.resultsBridge ?? null)
      } else {
        setProjectMetadata(view, { activeFile: cleanRel, rootFile: primaryRelPath })
      }
      setDiagnostics(view, buildSync.getLastIssues(), cleanRel)
      syncTrackedInActiveView(reviewState.suggestions)
      reviewRail.setActiveFile(cleanRel)
      syncReviewToEditor()
      fileSidebar.setActiveFile(cleanRel)
      pdfPane.setOutline(projectData?.outline ?? [], cleanRel, outlineHeatmapMap)
      syncHeatmapToSidebar()
    },
    onOverlaySyncNeeded(delayMs) {
      scheduleOverlaySync(delayMs ?? 90)
    },
    async onAfterSecondarySave({ rel }) {
      sentOverlayTexts.delete(rel)
      await pushOverlaysToWorker()
      if (autoCompileEnabled) await compileNow()
    },
    onToast(msg) {
      pdfPane.showToast(msg)
    },
    getEditableProjectRels() {
      return new Set(projectFiles.filter((f) => f.editable).map((f) => normRel(f.rel)))
    },
    messages: {
      fileMerged: (file) => uiText('fileMerged', { file }),
      fileMergeConflict: (file) => uiText('fileMergeConflict', { file }),
      saveFailed: (file, detail) => detail || `Failed to save ${file}`
    },
    conflictMarker: CONFLICT_OUTSIDE
  })

  const buildSync: BuildSyncController = createBuildSyncController({
    hasPdfDocument: () => pdfPane.hasDocument(),
    setPdfEmpty: (title, subtitle) => pdfPane.setEmpty(title, subtitle),
    setPdfStale: (stale, errorCount) => pdfPane.setStale(stale, errorCount),
    setToolbarBuildState: (snap) => toolbar.setBuildState(snap),
    setFocusBuildStatus: (status, label) => focusController.setBuildStatus(status, label),
    setEditorDiagnostics: (issues) => {
      if (view && !destroyed) setDiagnostics(view, issues, activeRel)
    },
    updateDiagnosticsDrawer: (data) => diagnosticsDrawer.update(data),
    openDiagnosticsDrawer: () => {
      diagnosticsOpen = true
      diagnosticsDrawer.setOpen(true)
      toolbar.setDiagnosticsOpen(true)
    },
    clearSyncForwardCache: () => clearSyncForwardCache(sessionId ?? undefined),
    loadPdf: (rev, chunks) => loadPdfFromWorker(rev, chunks),
    onRefreshMetadata: () => refreshProjectMetadata(),
    messages: {
      compiling: uiText('compiling'),
      buildFailed: uiText('buildFailed'),
      remoteHost: (hostLabel) => `Remote host: ${hostLabel}`
    },
    onWarn: (msg, err) => console.warn(msg, err)
  })

  const reviewCollab: ReviewCollabController = createReviewCollabController({
    getTarget: () => ({ hostKey, workspaceId, projectDir }),
    onReviewChanged: () => loadReviewState({ reconcile: true }),
    onCollabChanged: (status) => applyCollabStatus(status),
    onAgentEdited(payload) {
      const rel = normRel(payload.rel || payload.file)
      recordPendingAgentEdit({
        projectDir: payload.projectDir,
        file: payload.file,
        rel,
        agent: payload.agent || 'Agent',
        terminalId: payload.terminalId,
        at: payload.at
      })
      if (rel === normRel(activeRel)) {
        applyAgentAttribution(view, {
          agent: payload.agent || 'Agent',
          terminalId: payload.terminalId,
          at: payload.at
        })
        toolbar.setAgentEditCount(getOutsideEdits(view.state).length)
      }
    },
    onResultsChanged: () => refreshProjectMetadata()
  })

  const initialPrimaryState: EditorState = createFileState({ rel: primaryRelPath, text: doc.value })
  fileSession.setPrimaryState(initialPrimaryState)

  const view: EditorView = new EditorView({
    parent: editorHostEl,
    state: initialPrimaryState
  })
  editorHostEl.append(reviewRail.element)
  reviewRail.attachView(view, editorColEl)

  toolbar.setMode(effectiveMode(preferredTexMode, activeRel), { disabled: !isTexFile(activeRel) })
  toolbar.setSuggesting(suggestingMode, { disabled: !isTexFile(activeRel) })

  // ---- Helpers
  function issueSignature(issues: Issue[]): string {
    return issues
      .filter((i) => i.severity === 'error')
      .map((i) => `${i.file ?? ''}:${i.line ?? ''}:${i.message}`)
      .join('\n')
  }

  function openReviewComposer(mode: 'comment' | 'suggestion'): void {
    const sel = view.state.selection.main
    pendingComposerAnchor = { from: sel.from, to: sel.to }
    reviewOpen = true
    reviewRail.setOpen(true)
    reviewRail.setTab('current')
    toolbar.setReviewOpen(true)
    openComposer(view, mode)
  }

  function runFormatAction(action: FormatAction): void {
    if (view.state.readOnly || !isTexFile(activeRel)) return
    switch (action) {
      case 'bold':
        toggleFormat('textbf')(view)
        break
      case 'italic':
        toggleFormat('textit')(view)
        break
      case 'math':
        insertInlineMath(view)
        break
      case 'section':
        setHeading('section')(view)
        break
      case 'link':
        insertLink(view)
        break
      case 'figure':
        insertBlock(
          view,
          '\\begin{figure}[#{htbp}]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{#{file}}\n  \\caption{#{caption}}\n  \\label{fig:#{key}}\n\\end{figure}'
        )
        break
      case 'table':
        insertBlock(
          view,
          '\\begin{table}[#{htbp}]\n  \\centering\n  \\caption{#{caption}}\n  \\label{tab:#{key}}\n  \\begin{tabular}{#{lcr}}\n    \\hline\n    #{a} & #{b} & #{c} \\\\\n    \\hline\n  \\end{tabular}\n\\end{table}'
        )
        break
    }
    view.focus()
  }

  async function handleDroppedImages(files: File[], pasted: boolean): Promise<void> {
    const savedPaths: string[] = []
    for (const file of files) {
      try {
        const name = imageName(file, pasted)
        const savedPath = await imageStore.save(file, name)
        savedPaths.push(savedPath)
      } catch (err) {
        pdfPane.showToast(uiText('imageNotSaved', { reason: err instanceof Error ? err.message : String(err) }))
      }
    }
    if (savedPaths.length === 0) return
    const snippetText = savedPaths.map((p) => `\\includegraphics[width=0.8\\linewidth]{${p}}`).join('\n')
    const main = view.state.selection.main
    const insertFrom = main.from
    const insertTo = main.from + snippetText.length
    view.dispatch({
      changes: { from: main.from, to: main.to, insert: snippetText },
      selection: { anchor: insertTo },
      scrollIntoView: true,
      userEvent: 'input.drop'
    })
    showChip(view, {
      pos: insertTo,
      label: 'Image saved',
      primaryText: 'Wrap in figure environment',
      onPrimary(v) {
        if (insertTo <= v.state.doc.length && v.state.sliceDoc(insertFrom, insertTo) === snippetText) {
          const wrapped = wrapImageAsFigure(savedPaths)
          v.dispatch({
            changes: { from: insertFrom, to: insertTo, insert: wrapped },
            selection: { anchor: insertFrom + wrapped.length },
            annotations: [isolateHistory.of('full')],
            scrollIntoView: true,
            userEvent: 'input.figureWrap'
          })
        }
      }
    })
    view.focus()
    void refreshProjectFiles()
  }

  async function insertImageReference(rel: string): Promise<void> {
    if (!isTexFile(activeRel)) {
      await switchToFile(primaryRelPath)
    }
    if (view.state.readOnly) return
    const activeDir = dirOfRel(activeRel)
    const relFromActive =
      activeDir && rel.startsWith(`${activeDir}/`) ? rel.slice(activeDir.length + 1) : rel
    const text = `\\includegraphics[width=0.8\\linewidth]{${relFromActive}}`
    const sel = view.state.selection.main
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: text },
      selection: { anchor: sel.from + text.length },
      scrollIntoView: true
    })
    view.focus()
  }

  async function openInOrcaTab(rel: string): Promise<void> {
    if (!sessionId) return
    try {
      const res = await orca.plugin.request('latex.open', { sessionId, file: rel }, { timeoutMs: 15_000 })
      if (!res.opened) {
        pdfPane.showToast(res.message || `Cannot open ${res.rel} in a separate Orca tab on this host; editing inline.`)
      }
    } catch (err) {
      pdfPane.showToast(err instanceof Error ? err.message : 'Failed to open file in Orca tab.')
    }
  }

  function resolveProjectRel(fileOrRel: string | null | undefined): string {
    if (!fileOrRel) return primaryRelPath
    const clean = normRel(fileOrRel)
    if (!clean) return primaryRelPath
    // Match exact project file
    const exact = projectFiles.find((f) => normRel(f.rel) === clean)
    if (exact) return exact.rel
    // Match relative to primary directory
    const primDir = dirOfRel(primaryRelPath)
    if (primDir) {
      const combined = normRel(`${primDir}/${clean}`)
      const inPrim = projectFiles.find((f) => normRel(f.rel) === combined)
      if (inPrim) return inPrim.rel
    }
    // Strip projectDir prefix if absolute
    if (projectDir) {
      const cleanRoot = normRel(projectDir)
      if (clean.startsWith(`${cleanRoot}/`)) {
        const sub = clean.slice(cleanRoot.length + 1)
        const hit = projectFiles.find((f) => normRel(f.rel) === sub)
        if (hit) return hit.rel
        return sub
      }
    }
    // Suffix match
    const suffix = projectFiles.find((f) => normRel(f.rel).endsWith(`/${clean}`) || clean.endsWith(`/${normRel(f.rel)}`))
    if (suffix) return suffix.rel
    if (clean === normRel(primaryRelPath) || baseNameOf(clean) === baseNameOf(primaryRelPath)) return primaryRelPath
    return clean
  }

  async function jumpToProjectLocation(fileOrRel: string | null | undefined, line: number, revealSource: boolean): Promise<void> {
    const targetRel = resolveProjectRel(fileOrRel)
    if (targetRel !== activeRel) {
      try {
        await switchToFile(targetRel)
      } catch {
        // Stay on current file if target is unreadable
      }
    }
    jumpToLine(view, line, { revealSource })
  }

  // ---- Overlays & Build Coordination
  async function buildSecondaryOverlayPayloads(): Promise<Array<{ file: string; text?: string; textId?: string }>> {
    const items: Array<{ file: string; text: string }> = []
    for (const [rel, sec] of fileSession.listSecondaries()) {
      const curText = activeRel === rel ? view.state.doc.toString() : sec.editorState.doc.toString()
      if (sec.dirty || curText !== sec.baseText || sentOverlayTexts.has(rel)) {
        items.push({ file: rel, text: curText })
      }
    }

    const out: Array<{ file: string; text?: string; textId?: string }> = []
    for (const item of items) {
      const payload = await uploadLargeText(item.text)
      out.push({ file: item.file, ...payload })
      const sec = fileSession.getSecondary(item.file)
      if (sec && !sec.dirty && item.text === sec.baseText) sentOverlayTexts.delete(item.file)
      else sentOverlayTexts.set(item.file, item.text)
    }
    return out
  }

  async function pushOverlaysToWorker(): Promise<void> {
    if (!sessionId || destroyed) return
    const primaryText = getPrimaryText()
    const primaryPayload = await uploadLargeText(primaryText)
    const secondaryOverlays = await buildSecondaryOverlayPayloads()
    if (secondaryOverlays.length === 0) {
      await orca.plugin.request('latex.update', { sessionId, file: primaryRelPath, ...primaryPayload }, { timeoutMs: 30_000 })
      return
    }

    // Batch secondary overlays so no single RPC exceeds 64 KiB
    const batches: Array<Array<{ file: string; text?: string; textId?: string }>> = []
    let currentBatch: Array<{ file: string; text?: string; textId?: string }> = []
    let currentBytes = 0
    for (const ov of secondaryOverlays) {
      const est = encoder.encode(JSON.stringify(ov)).length
      if (currentBatch.length > 0 && currentBytes + est > OVERLAY_BATCH_BYTES) {
        batches.push(currentBatch)
        currentBatch = []
        currentBytes = 0
      }
      currentBatch.push(ov)
      currentBytes += est
    }
    if (currentBatch.length > 0) batches.push(currentBatch)

    const firstBatch = batches.shift() ?? []
    await orca.plugin.request(
      'latex.update',
      { sessionId, file: primaryRelPath, ...primaryPayload, overlays: firstBatch },
      { timeoutMs: 30_000 }
    )
    for (const batch of batches) {
      await orca.plugin.request('latex.update', { sessionId, overlays: batch }, { timeoutMs: 30_000 })
    }
  }

  async function compileNow(): Promise<void> {
    if (!sessionId || destroyed) return
    clearTimeout(overlayTimer)
    toolbar.setCompileEnabled(false)
    try {
      await pushOverlaysToWorker()
      const snap = await orca.plugin.request('latex.compile', { sessionId }, { timeoutMs: 30_000 })
      if (snap) await handleBuildSnapshot(snap)
    } catch (err) {
      pdfPane.showToast(err instanceof Error ? err.message : 'Compile request failed.')
    } finally {
      toolbar.setCompileEnabled(true)
    }
  }

  // ---- File Switching & Saving
  async function switchToFile(rel: string): Promise<void> {
    await fileSession.switchToFile(rel)
  }

  async function saveActiveFile(): Promise<void> {
    const wasPrimary = activeRel === primaryRelPath
    await fileSession.saveActiveFile()
    if (wasPrimary) {
      await compileNow()
    }
  }

  async function refreshProjectFiles(): Promise<void> {
    if (!sessionId) return
    try {
      const [res, treePrefs] = await Promise.all([
        orca.plugin.request('project.listFiles', { sessionId }, { timeoutMs: 20_000 }),
        orca.plugin.request('project.getTreePrefs', { sessionId }, { timeoutMs: 10_000 }).catch(() => null)
      ])
      projectFiles = res.files
      if (res.projectDir) projectDir = res.projectDir
      fileSession.setLocation({
        sessionId,
        hostId,
        workspaceId,
        projectDir,
        primaryRelPath
      })
      if (treePrefs) fileSidebar.setTreePrefs(treePrefs)
      fileSidebar.setFiles(res.files, { dirs: res.dirs ?? [], projectDir: res.projectDir, isRemote: res.isRemote })
      fileSidebar.setActiveFile(activeRel)
      fileSession.updateDirtyIndicators()
    } catch {
      // Non-fatal
    }
  }

  // ---- Build & PDF Streaming
  let autoCompileEnabled = true

  async function loadPdfFromWorker(rev: number, chunks: number): Promise<boolean> {
    if (!sessionId || rev <= 0 || chunks <= 0) return false
    const parts: Uint8Array[] = []
    let totalBytes = 0
    for (let index = 0; index < chunks; index += 1) {
      const chunk = await orca.plugin.request('latex.chunk', { sessionId, rev, index }, { timeoutMs: 30_000 })
      const bytes = fromBase64(chunk.data)
      parts.push(bytes)
      totalBytes += bytes.length
    }
    if (destroyed || rev < buildSync.getLastLoadedPdfRev()) return false
    const joined = new Uint8Array(totalBytes || PDF_CHUNK_BYTES * 0)
    let offset = 0
    for (const part of parts) {
      joined.set(part, offset)
      offset += part.length
    }
    await pdfPane.showLivePdf(joined, rev)
    toolbar.setPageCount?.(pdfPane.getPageHeightsPt().length)
    return true
  }

  function syncHeatmapToSidebar(): void {
    if (!heatmapPinned || !projectData) {
      fileSidebar.setPinnedHeatmap(null)
      return
    }
    fileSidebar.setPinnedHeatmap({
      entries: projectData.outline ?? [],
      activeRel,
      heatmapByKey: outlineHeatmapMap
    })
  }

  async function refreshBudgetAndHeatmap(data: ProjectData): Promise<void> {
    if (!sessionId || destroyed) return
    const outline = data.outline ?? []
    const bodyEnd = data.bodyEndLocation ?? null
    const activeDocLines = view ? view.state.doc.toString().split('\n') : []
    const primaryDocLines = activeRel === primaryRelPath ? activeDocLines : getPrimaryText().split('\n')

    // Also resolve the last non-empty prose line before \bibliography/\appendix so that when
    // \bibliography emits no SyncTeX nodes and falls forward onto a \newpage shipout wrapper,
    // we still get an accurate main-body page measurement.
    let bodyPrevLine: number | null = null
    if (bodyEnd) {
      const bodyFileRel = normRel(bodyEnd.rel ?? bodyEnd.file)
      const bodyFileLines =
        bodyFileRel === normRel(activeRel)
          ? activeDocLines
          : bodyFileRel === normRel(primaryRelPath)
            ? primaryDocLines
            : fileSession.getSecondary(bodyFileRel)?.editorState.doc.toString().split('\n')
      if (bodyFileLines && bodyFileLines.length > 0) {
        for (let ln = Math.min(bodyFileLines.length, bodyEnd.line - 1); ln >= 1; ln -= 1) {
          const stripped = bodyFileLines[ln - 1].replace(/(^|[^\\])%.*$/, '$1').trim()
          if (!stripped) continue
          if (/^\\(?:begin\{document\}|bibliographystyle|newpage|clearpage|cleardoublepage|pagebreak|vfill|smallskip|medskip|bigskip)\b/.test(stripped)) {
            continue
          }
          bodyPrevLine = ln
          break
        }
      }
    }

    const targets: Array<{ file?: string; line: number }> = []
    if (bodyEnd) targets.push({ file: bodyEnd.file, line: bodyEnd.line })
    if (bodyEnd && bodyPrevLine !== null) targets.push({ file: bodyEnd.file, line: bodyPrevLine })
    const outlineOffset = targets.length
    for (const entry of outline) {
      targets.push({ file: entry.rel ?? entry.file, line: entry.line })
    }

    const rev = Math.max(0, buildSync.getLastLoadedPdfRev())
    const hits =
      rev > 0 && pdfPane.hasDocument() && targets.length > 0
        ? await syncForwardBatch(sessionId, rev, targets).catch(() => targets.map(() => null))
        : targets.map(() => null)

    const bodyEndHit = bodyEnd ? hits[0] ?? null : null
    const bodyPrevHit = bodyEnd && bodyPrevLine !== null ? hits[1] ?? null : null
    const outlineHits = hits.slice(outlineOffset)
    const pageHeights = pdfPane.getPageHeightsPt()
    const totalPages = pageHeights.length || null

    // Compute Section Heatmap metadata
    const nextHeatmap = new Map<string, OutlineHeatmapMeta>()
    const openThreads = reviewState.threads.filter((t) => t.status !== 'resolved')
    const openSuggestions = reviewState.suggestions.filter((s) => s.status === 'pending' || s.status === 'drifted')
    const activeOutside = view ? getOutsideEdits(view.state) : []

    for (let i = 0; i < outline.length; i += 1) {
      const entry = outline[i]
      const entryFile = normRel(entry.rel ?? entry.file)
      const nextSameFile = outline.slice(i + 1).find((o) => normRel(o.rel ?? o.file) === entryFile)
      const endLine = nextSameFile ? nextSameFile.line - 1 : Number.MAX_SAFE_INTEGER
      const hit = outlineHits[i]
      let nextHitPage: number | null = null
      for (let j = i + 1; j < outline.length; j += 1) {
        if (outlineHits[j]?.page) {
          nextHitPage = outlineHits[j]!.page
          break
        }
      }
      const inRange = (f: string | undefined, line: number | undefined) => {
        if (!f || !line) return false
        return normRel(f) === entryFile && line >= entry.line && line <= endLine
      }
      const comments =
        openThreads.filter((t) => inRange(t.anchor.file, t.anchor.line)).length +
        openSuggestions.filter((s) => inRange(s.anchor.file, s.anchor.line)).length
      const issues = buildSync.getLastIssues().filter((iss) => inRange(iss.file ?? undefined, iss.line ?? undefined)).length
      let agentEdits = 0
      if (entryFile === normRel(activeRel) && view) {
        for (const oe of activeOutside) {
          if (oe.agent) {
            const l = view.state.doc.lineAt(Math.min(oe.from, view.state.doc.length)).number
            if (l >= entry.line && l <= endLine) agentEdits += 1
          }
        }
      }
      let todos = 0
      const linesForFile =
        entryFile === normRel(activeRel)
          ? activeDocLines
          : entryFile === normRel(primaryRelPath)
            ? primaryDocLines
            : fileSession.getSecondary(entryFile)?.editorState.doc.toString().split('\n')
      if (linesForFile && linesForFile.length > 0) {
        const startIdx = Math.max(0, entry.line - 1)
        const stopIdx = Math.min(linesForFile.length - 1, endLine - 1)
        for (let ln = startIdx; ln <= stopIdx; ln += 1) {
          if (/(?:%\s*(?:TODO|FIXME)\b|\\todo\b)/i.test(linesForFile[ln])) todos += 1
        }
      }
      nextHeatmap.set(outlineHeatmapKey(entry), {
        pageStart: hit?.page ?? null,
        pageEnd: hit?.page ? Math.max(hit.page, nextHitPage ?? hit.page) : null,
        comments,
        issues,
        todos,
        agentEdits
      })
    }
    outlineHeatmapMap = nextHeatmap
    pdfPane.setOutlineHeatmap(nextHeatmap)
    syncHeatmapToSidebar()

    // Compute Venue Budget
    const preambleText = getPrimaryText().slice(0, 6000)
    if (!userSetBlindMode) {
      blindPreflight = !isCameraReadyDocument({
        documentClassOptions: data.documentClassOptions,
        preambleText
      })
      diagnosticsDrawer.setBlindMode(blindPreflight)
    }

    if (venueBudgetAuto) {
      const overrideKey = venueOverrideStorageKey(hostId, workspaceId, projectDir)
      if (overrideKey && loadedBudgetOverrideKey !== overrideKey) {
        loadedBudgetOverrideKey = overrideKey
        try {
          const saved = (await orca.storage.get(overrideKey)) as VenueBudgetOverride | null
          if (saved && typeof saved.limit === 'number' && saved.limit > 0 && (saved.unit === 'pages' || saved.unit === 'words')) {
            venueBudgetOverride = saved
          } else {
            venueBudgetOverride = null
          }
        } catch {
          venueBudgetOverride = null
        }
      }

      const detectedAuto = detectVenueBudget({
        documentClass: data.documentClass,
        documentClassOptions: data.documentClassOptions,
        packages: data.packages,
        preambleText
      })
      const baseAutoConfig =
        (data.venueBudget?.source === 'magic' ? data.venueBudget : null) ??
        detectedAuto ??
        data.venueBudget

      const config = venueBudgetOverride
        ? {
            venue: baseAutoConfig?.venue ?? 'Custom',
            unit: venueBudgetOverride.unit,
            limit: venueBudgetOverride.limit,
            ...(baseAutoConfig?.abstractLimit !== undefined ? { abstractLimit: baseAutoConfig.abstractLimit } : {}),
            ...(baseAutoConfig?.cameraReadyBonus !== undefined ? { cameraReadyBonus: baseAutoConfig.cameraReadyBonus } : {}),
            source: 'magic' as const
          }
        : baseAutoConfig

      if (config) {
        const pickContentY = (hit: typeof bodyEndHit): { page: number; y: number } | null => {
          if (!hit?.page) return null
          const ph = pageHeights[hit.page - 1] ?? pageHeights[0] ?? 792
          const valid = (hit.boxes ?? []).filter(
            (b) => Number.isFinite(b.y) && Number.isFinite(b.h) && b.h < ph * 0.7 && b.w > 14 && !(b.y <= 1 && b.h <= 1)
          )
          if (valid.length === 0) return null
          const maxBottom = Math.max(...valid.map((b) => b.y + Math.max(0, b.h)))
          return maxBottom > 0 ? { page: hit.page, y: maxBottom } : null
        }
        // Prefer the last prose line before \bibliography/\appendix (always real body content),
        // falling back to the \bibliography line itself if it produced non-shipout boxes.
        const resolvedEnd = pickContentY(bodyPrevHit) ?? pickContentY(bodyEndHit)
        const pageHeightPt = resolvedEnd
          ? pageHeights[resolvedEnd.page - 1] ?? pageHeights[0] ?? 792
          : pageHeights[0] ?? 792
        const venueStatus = computeVenueBudgetStatus(config, {
          bodyEndHit: resolvedEnd,
          pageHeightPt,
          totalPages,
          bodyWordCount: data.bodyWordCount ?? data.words,
          abstractWordCount: data.abstractWordCount
        })
        lastVenueStatus = venueStatus
        const cameraReadyNow = isCameraReadyDocument({
          documentClassOptions: data.documentClassOptions,
          preambleText
        })
        const bonus = detectedAuto?.cameraReadyBonus ?? baseAutoConfig?.cameraReadyBonus
        const baseLimit =
          detectedAuto && detectedAuto.source !== 'magic'
            ? detectedAuto.limit - (cameraReadyNow && bonus ? bonus : 0)
            : undefined
        toolbar.setVenueBudget(venueStatus, {
          venueName: baseAutoConfig?.venue ?? config.venue,
          baseLimit,
          cameraReadyBonus: bonus,
          isManualOverride: Boolean(venueBudgetOverride)
        })
      } else {
        lastVenueStatus = null
        toolbar.setVenueBudget(null)
      }
    } else {
      lastVenueStatus = null
      toolbar.setVenueBudget(null)
    }

    const curIssues = buildSync.getLastIssues()
    const lastSnap = buildSync.getLastSnapshot()
    const errorCount = curIssues.filter((i) => i.severity === 'error').length
    const sbStatus = lastSnap?.status ?? 'idle'
    const sbParts: string[] = [
      sbStatus === 'compiling'
        ? 'Lumen: compiling'
        : sbStatus === 'failed'
          ? `Lumen: ${errorCount} err`
          : sbStatus === 'ok'
            ? 'Lumen: OK'
            : 'Lumen'
    ]
    if (lastVenueStatus) sbParts.push(lastVenueStatus.label)
    const sbTone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' =
      errorCount > 0 || sbStatus === 'failed' || lastVenueStatus?.tone === 'danger'
        ? 'danger'
        : lastVenueStatus?.tone === 'warning'
          ? 'warning'
          : sbStatus === 'compiling'
            ? 'accent'
            : sbStatus === 'ok'
              ? 'success'
              : 'neutral'
    void orca.plugin
      .request(
        'statusBar.sync',
        {
          text: sbParts.join(' · '),
          tone: sbTone,
          tooltip: lastVenueStatus?.tooltip ?? lastSnap?.status ?? 'Lumen TeX',
          visible: true
        },
        { timeoutMs: 8_000 }
      )
      .catch(() => undefined)
  }

  async function refreshProjectMetadata(): Promise<void> {
    if (!sessionId) return
    try {
      const data = await orca.plugin.request('latex.project', { sessionId }, { timeoutMs: 25_000 })
      projectData = data
      setProjectMetadata(view, {
        labels: data.labels,
        citations: data.citations,
        files: data.files,
        commands: data.commands,
        activeFile: activeRel,
        rootFile: primaryRelPath
      })
      setResultsBridge(view, data.resultsBridge ?? null)
      pdfPane.setDocumentClass(data.documentClass ?? null)
      pdfPane.setOutline(data.outline, activeRel, outlineHeatmapMap)
      pdfPane.setWordCount(data.words)
      if (focusController.isActive()) focusController.updateWords(data.words)
      if (data.labels) pdfPane.setLabelsForDiff(data.labels)
      await refreshBudgetAndHeatmap(data)
    } catch {
      // Non-fatal
    }
  }

  async function handleBuildSnapshot(snapshot: BuildSnapshot): Promise<void> {
    await buildSync.handleSnapshot(snapshot)
  }

  async function handleInverseSync(point: { page: number; x: number; y: number }): Promise<void> {
    if (!sessionId) return
    try {
      const hit = await orca.plugin.request('latex.syncInverse', { sessionId, ...point }, { timeoutMs: 15_000 })
      if (!hit || !hit.line) {
        pdfPane.showToast('No SyncTeX location found at that point.')
        return
      }
      await jumpToProjectLocation(hit.rel ?? hit.file ?? primaryRelPath, hit.line, false)
    } catch (err) {
      pdfPane.showToast(err instanceof Error ? err.message : 'SyncTeX jump failed.')
    }
  }

  async function syncForward(explicitLine?: number): Promise<void> {
    if (!sessionId) return
    const line =
      typeof explicitLine === 'number' && Number.isFinite(explicitLine)
        ? explicitLine
        : view.state.doc.lineAt(view.state.selection.main.head).number
    try {
      const hit = await orca.plugin.request(
        'latex.syncForward',
        { sessionId, file: activeRel, line },
        { timeoutMs: 15_000 }
      )
      if (!hit) {
        pdfPane.showToast('No SyncTeX target for this line.')
        return
      }
      if (!pdfPane.isVisible()) setPdfPaneVisible(true)
      if (hit.boxes.length > 0) pdfPane.reveal(hit.page, hit.boxes)
      else pdfPane.goToPage(hit.page)
    } catch (err) {
      pdfPane.showToast(err instanceof Error ? err.message : 'Forward SyncTeX failed.')
    }
  }

  // ---- Review v2, Track Changes, Collab & Preflight
  function syncReviewToEditor(): void {
    const activeDocText = view.state.doc.toString()
    const reThreads = reanchorItems(activeDocText, reviewState.threads, activeRel)
    const reSuggestions = reanchorItems(activeDocText, reviewState.suggestions, activeRel)
    const driftedIds = new Set<string>()
    for (const r of [...reThreads, ...reSuggestions]) {
      if (r.inActiveFile && r.drifted) driftedIds.add(r.item.id)
    }
    reviewRail.setActiveFile(activeRel)
    reviewRail.setActiveId(activeReviewId)
    reviewRail.setReviewState(reviewState, driftedIds)
    reviewDrawer.setReviewState(reviewState, driftedIds)
    const trackedCount = view.state.field(trackedField, false)?.list.length ?? 0
    const openCount =
      reviewState.threads.filter((t) => t.status !== 'resolved').length +
      reviewState.suggestions.filter((s) => s.status === 'pending' || s.status === 'drifted').length +
      (trackedCount > 0 && reviewState.suggestions.every((s) => s.source !== 'track') ? trackedCount : 0)
    toolbar.setReviewBadge(openCount)
    setReviewState(view, {
      threads: reviewState.threads,
      suggestions: reviewState.suggestions,
      activeFile: activeRel,
      activeId: activeReviewId
    })
  }

  function syncTrackedInActiveView(suggestions: readonly ReviewSuggestion[], forceReconcile = false): void {
    if (!view) return
    const key = normRel(activeRel)
    const hasExisting = (view.state.field(trackedField, false)?.list.length ?? 0) > 0
    if (forceReconcile || hasExisting || hydratedTrackedFiles.has(key)) {
      reconcileTrackedInView(view, activeRel, suggestions)
    } else {
      hydratedTrackedFiles.add(key)
      hydrateTrackedInView(view, activeRel, suggestions)
    }
  }

  async function loadReviewState(opts: { reconcile?: boolean } = {}): Promise<void> {
    if (!sessionId) return
    try {
      reviewState = await orca.plugin.request('review.load', { sessionId }, { timeoutMs: 15_000 })
      syncTrackedInActiveView(reviewState.suggestions, Boolean(opts.reconcile))
      syncReviewToEditor()
    } catch {
      // Non-fatal
    }
  }

  async function applyReviewOpsClient(ops: ReviewOp[]): Promise<void> {
    if (!sessionId || ops.length === 0) return
    syncReviewToEditor()
    try {
      const res = await orca.plugin.request(
        'review.apply',
        {
          sessionId,
          ops,
          ifRevision: reviewState.meta?.revision
        },
        { timeoutMs: 20_000 }
      )
      reviewState = res.state
      syncReviewToEditor()
      if (projectData) void refreshBudgetAndHeatmap(projectData)
    } catch (err) {
      pdfPane.showToast(err instanceof Error ? err.message : 'Failed to save review changes.')
    }
  }

  function scheduleTrackedSync(): void {
    clearTimeout(trackedPersistTimer)
    trackedPersistTimer = setTimeout(() => {
      void persistActiveTrackedChanges()
    }, 400)
  }

  async function persistActiveTrackedChanges(): Promise<void> {
    if (!sessionId || destroyed) return
    const currentTracked = serializeTracked(view.state, activeRel)
    const existingTracked = reviewState.suggestions.filter(
      (s) => s.source === 'track' && s.status === 'pending' && normRel(s.anchor.file) === normRel(activeRel)
    )
    const currentById = new Map(currentTracked.map((s) => [s.id, s]))
    const existingById = new Map(existingTracked.map((s) => [s.id, s]))
    const ops: ReviewOp[] = []

    for (const s of currentTracked) {
      const prev = existingById.get(s.id)
      if (
        !prev ||
        prev.proposedText !== s.proposedText ||
        prev.anchor.line !== s.anchor.line ||
        prev.anchor.startCol !== s.anchor.startCol ||
        prev.anchor.endCol !== s.anchor.endCol ||
        prev.track?.text !== s.track?.text ||
        Boolean(prev.track?.orphaned) !== Boolean(s.track?.orphaned)
      ) {
        ops.push({ op: 'suggestion.create', suggestion: s })
      }
    }
    for (const prev of existingTracked) {
      if (!currentById.has(prev.id)) {
        ops.push({ op: 'suggestion.delete', suggestionId: prev.id })
      }
    }
    if (ops.length > 0) {
      await applyReviewOpsClient(ops)
    }
  }

  function currentReviewAuthor(): string {
    return reviewAuthorSetting.trim() || 'Author'
  }

  async function addCommentAtSelection(text: string): Promise<void> {
    const docText = view.state.doc.toString()
    const composer = view.state.field(composerField, false)
    const sel = composer ?? pendingComposerAnchor ?? view.state.selection.main
    pendingComposerAnchor = null
    closeComposer(view)
    const anchor = createAnchorFromRange(docText, activeRel, sel.from, sel.to)
    const now = Date.now()
    const thread: ReviewThread = {
      id: `thr-${makeUuid()}`,
      anchor,
      status: 'open',
      source: 'local',
      createdAt: now,
      updatedAt: now,
      messages: [{ id: makeUuid(), author: currentReviewAuthor(), text, createdAt: now }]
    }
    reviewState = { ...reviewState, threads: [thread, ...reviewState.threads] }
    activeReviewId = thread.id
    await applyReviewOpsClient([{ op: 'thread.create', thread }])
  }

  async function addSuggestionAtSelection(proposedText: string, rationale: string): Promise<void> {
    const docText = view.state.doc.toString()
    const composer = view.state.field(composerField, false)
    const sel = composer ?? pendingComposerAnchor ?? view.state.selection.main
    pendingComposerAnchor = null
    closeComposer(view)
    const anchor = createAnchorFromRange(docText, activeRel, sel.from, sel.to)
    const now = Date.now()
    const sug: ReviewSuggestion = {
      id: `sug-${makeUuid()}`,
      anchor,
      proposedText,
      author: currentReviewAuthor(),
      ...(rationale ? { rationale } : {}),
      status: 'pending',
      source: 'local',
      createdAt: now,
      updatedAt: now
    }
    reviewState = { ...reviewState, suggestions: [sug, ...reviewState.suggestions] }
    activeReviewId = sug.id
    await applyReviewOpsClient([{ op: 'suggestion.create', suggestion: sug }])
  }

  async function replyToThread(threadId: string, text: string): Promise<void> {
    const cur = reviewState.threads.find((t) => t.id === threadId)
    const now = Date.now()
    const message: ReviewMessage = { id: makeUuid(), author: currentReviewAuthor(), text, createdAt: now }
    reviewState = {
      ...reviewState,
      threads: reviewState.threads.map((t) =>
        t.id === threadId ? { ...t, updatedAt: now, messages: [...t.messages, message] } : t
      )
    }
    if (cur && (cur.source === 'github' || cur.external?.kind === 'github')) {
      syncReviewToEditor()
      if (sessionId) {
        await orca.plugin.request('gh.reply', { sessionId, threadId, text }, { timeoutMs: 20_000 })
      }
      return
    }
    await applyReviewOpsClient([{ op: 'thread.reply', threadId, message }])
  }

  async function toggleResolveThread(threadId: string): Promise<void> {
    const cur = reviewState.threads.find((t) => t.id === threadId)
    if (!cur) return
    const nextStatus = cur.status === 'resolved' ? 'open' : 'resolved'
    const now = Date.now()
    reviewState = {
      ...reviewState,
      threads: reviewState.threads.map((t) =>
        t.id === threadId ? { ...t, status: nextStatus, updatedAt: now } : t
      )
    }
    if (cur.source === 'github' || cur.external?.kind === 'github') {
      syncReviewToEditor()
      if (sessionId) {
        await orca.plugin.request(
          'gh.setResolved',
          { sessionId, threadId, resolved: nextStatus === 'resolved' },
          { timeoutMs: 20_000 }
        )
      }
      return
    }
    await applyReviewOpsClient([{ op: 'thread.setStatus', threadId, status: nextStatus, at: now }])
  }

  async function deleteThread(threadId: string): Promise<void> {
    reviewState = {
      ...reviewState,
      threads: reviewState.threads.filter((t) => t.id !== threadId)
    }
    if (activeReviewId === threadId) activeReviewId = null
    await applyReviewOpsClient([{ op: 'thread.delete', threadId }])
  }

  async function acceptSuggestion(suggestionId: string): Promise<void> {
    const sug = reviewState.suggestions.find((s) => s.id === suggestionId)
    if (!sug) return
    const targetRel = resolveProjectRel(sug.anchor.file)
    if (targetRel !== activeRel) await switchToFile(targetRel)
    if (view.state.readOnly) {
      pdfPane.showToast(uiText('readOnly'))
      return
    }
    const now = Date.now()
    if (sug.source === 'track') {
      resolveTracked(view, [suggestionId], 'accept')
      reviewState = {
        ...reviewState,
        suggestions: reviewState.suggestions.map((s) =>
          s.id === suggestionId ? { ...s, status: 'accepted', updatedAt: now } : s
        )
      }
      await applyReviewOpsClient([{ op: 'suggestion.setStatus', suggestionId, status: 'accepted', at: now }])
      return
    }
    const res = applySuggestionAccept(view, sug)
    if (!res.ok) {
      reviewState = {
        ...reviewState,
        suggestions: reviewState.suggestions.map((s) =>
          s.id === suggestionId ? { ...s, status: 'drifted', updatedAt: now } : s
        )
      }
      if (sug.source === 'github') {
        syncReviewToEditor()
      } else {
        await applyReviewOpsClient([{ op: 'suggestion.delete', suggestionId }])
      }
      pdfPane.showToast(res.reason ?? uiText('driftedAnchor'))
      return
    }
    reviewState = {
      ...reviewState,
      suggestions: reviewState.suggestions.map((s) =>
        s.id === suggestionId ? { ...s, status: 'accepted', updatedAt: now } : s
      )
    }
    if (sug.source === 'github') {
      syncReviewToEditor()
      return
    }
    await applyReviewOpsClient([{ op: 'suggestion.setStatus', suggestionId, status: 'accepted', at: now }])
  }

  async function rejectSuggestion(suggestionId: string): Promise<void> {
    const sug = reviewState.suggestions.find((s) => s.id === suggestionId)
    if (sug?.source === 'track') {
      const targetRel = resolveProjectRel(sug.anchor.file)
      if (targetRel !== activeRel) await switchToFile(targetRel)
      if (!view.state.readOnly) resolveTracked(view, [suggestionId], 'reject')
    }
    const now = Date.now()
    reviewState = {
      ...reviewState,
      suggestions: reviewState.suggestions.map((s) =>
        s.id === suggestionId ? { ...s, status: 'rejected', updatedAt: now } : s
      )
    }
    if (sug?.source === 'github') {
      syncReviewToEditor()
      return
    }
    await applyReviewOpsClient([{ op: 'suggestion.setStatus', suggestionId, status: 'rejected', at: now }])
  }

  async function deleteSuggestion(suggestionId: string): Promise<void> {
    const sug = reviewState.suggestions.find((s) => s.id === suggestionId)
    if (sug?.source === 'track' && normRel(sug.anchor.file) === normRel(activeRel) && !view.state.readOnly) {
      resolveTracked(view, [suggestionId], 'reject')
    }
    reviewState = {
      ...reviewState,
      suggestions: reviewState.suggestions.filter((s) => s.id !== suggestionId)
    }
    if (activeReviewId === suggestionId) activeReviewId = null
    await applyReviewOpsClient([{ op: 'suggestion.delete', suggestionId }])
  }

  async function resolveTrackIds(ids: readonly string[], action: 'accept' | 'reject'): Promise<void> {
    if (ids.length === 0 || view.state.readOnly) return
    resolveTracked(view, ids, action)
    const now = Date.now()
    const status = action === 'accept' ? 'accepted' : 'rejected'
    const idSet = new Set(ids)
    const ops: ReviewOp[] = []
    for (const id of ids) {
      if (reviewState.suggestions.some((s) => s.id === id)) {
        ops.push({ op: 'suggestion.setStatus', suggestionId: id, status, at: now })
      }
    }
    reviewState = {
      ...reviewState,
      suggestions: reviewState.suggestions.map((s) => (idSet.has(s.id) ? { ...s, status, updatedAt: now } : s))
    }
    if (ops.length > 0) await applyReviewOpsClient(ops)
    else syncReviewToEditor()
  }

  async function focusReviewItemAcrossFiles(item: ReviewThread | ReviewSuggestion): Promise<void> {
    const targetRel = resolveProjectRel(item.anchor.file)
    if (targetRel !== activeRel) await switchToFile(targetRel)
    activeReviewId = item.id
    if (!reviewOpen) {
      reviewOpen = true
      reviewRail.setOpen(true)
      toolbar.setReviewOpen(true)
    }
    syncReviewToEditor()
    focusReviewItem(view, item, (targetView, line) => {
      targetView.dispatch({ effects: [setFocus.of(true), revealLine.of(line)] })
    })
  }

  async function importLatexMarkupFromActiveBuffer(): Promise<void> {
    if (!sessionId) {
      pdfPane.showToast('Open a LaTeX session first.')
      return
    }
    try {
      await pushOverlaysToWorker()
      const res = await orca.plugin.request(
        'review.importMarkup',
        { sessionId, file: activeRel },
        { timeoutMs: 20_000 }
      )
      await loadReviewState()
      pdfPane.showToast(`Imported ${res.added} review item(s) (${res.unchanged} unchanged).`)
    } catch (err) {
      pdfPane.showToast(err instanceof Error ? err.message : 'Failed to import LaTeX review markup.')
    }
  }

  async function exportChangesMarkupAll(): Promise<void> {
    if (!sessionId) return
    try {
      await pushOverlaysToWorker()
      const ids = [
        ...reviewState.threads.filter((t) => t.status !== 'resolved').map((t) => t.id),
        ...reviewState.suggestions.filter((s) => s.status === 'pending').map((s) => s.id)
      ]
      const res = await orca.plugin.request(
        'review.exportMarkup',
        { sessionId, ids, style: 'changes', ensurePackage: true },
        { timeoutMs: 25_000 }
      )
      for (const fileEntry of res.files ?? []) {
        const rel = normRel(fileEntry.rel)
        if (rel === normRel(activeRel)) {
          const cur = view.state.doc.toString()
          if (cur !== fileEntry.text && !view.state.readOnly) {
            view.dispatch({
              changes: { from: 0, to: cur.length, insert: fileEntry.text },
              annotations: [isolateHistory.of('full')],
              userEvent: 'review.exportMarkup'
            })
          }
        } else {
          const sec = fileSession.getSecondary(rel)
          const payload = await uploadLargeText(fileEntry.text)
          const writeRes = await orca.plugin.request(
            'project.writeFile',
            { sessionId, rel, ...payload, baseSha256: sec?.baseSha256 ?? fileEntry.baseSha256 },
            { timeoutMs: 20_000 }
          )
          if (writeRes.ok) {
            fileSession.reconcileExternalFileUpdate(rel, fileEntry.text, writeRes.sha256, { mode: 'replace' })
          }
        }
      }
      pdfPane.showToast(
        `Exported changes markup across ${res.files?.length ?? 0} file(s).`
      )
      await refreshProjectFiles()
    } catch (err) {
      pdfPane.showToast(err instanceof Error ? err.message : 'Failed to export changes-package markup.')
    }
  }

  function applyCollabStatus(status: CollabStatus | null): void {
    collabStatus = status
    collabBadge.setStatus(status)
    reviewDrawer.setCollabStatus(status)
    if (status && collabWizard.isOpen()) collabWizard.update(status)
  }

  async function refreshCollabStatus(): Promise<void> {
    if (!sessionId) return
    try {
      const status = await orca.plugin.request('collab.detect', { sessionId }, { timeoutMs: 20_000 })
      applyCollabStatus(status)
    } catch {
      // Non-fatal
    }
  }

  async function reloadAfterCollabSync(): Promise<void> {
    await refreshProjectFiles()
    await loadReviewState()
    if (!sessionId) return
    // Sync open primary and secondary buffers with disk after a git pull/merge.
    const targets = new Set<string>()
    if (primaryRelPath) targets.add(primaryRelPath)
    if (activeRel) targets.add(activeRel)
    for (const rel of targets) {
      try {
        const readRes = await orca.plugin.request('project.readFile', { sessionId, rel }, { timeoutMs: 15_000 })
        if (rel === primaryRelPath) {
          if (view && activeRel === primaryRelPath && view.state.doc.toString() !== readRes.text) {
            replaceText(view, readRes.text)
            doc.change(readRes.text)
            scheduleOverlaySync(40)
          }
        } else {
          fileSession.reconcileExternalFileUpdate(rel, readRes.text, readRes.sha256, { mode: 'replace' })
        }
      } catch {
        // Non-fatal
      }
    }
    void compileNow()
  }

  async function pullCollabRemote(mode: 'ff-only' | 'merge'): Promise<void> {
    if (!sessionId) return
    try {
      const res = await orca.plugin.request('collab.pull', { sessionId, mode }, { timeoutMs: 30_000 })
      applyCollabStatus(res.status)
      if (!res.ok) {
        if (res.diverged || (res.conflicts && res.conflicts.length > 0) || (res.dirtyOverlap && res.dirtyOverlap.length > 0)) {
          await openMergeModal(res.message)
        } else {
          pdfPane.showToast(res.message ?? 'Pull failed.')
        }
      } else {
        pdfPane.showToast('Pulled remote changes.')
        await reloadAfterCollabSync()
      }
    } catch (err) {
      pdfPane.showToast(err instanceof Error ? err.message : 'Pull failed.')
    }
  }

  async function requestPushPreflight() {
    if (!sessionId) return null
    try {
      await doc.flush().catch(() => undefined)
      return await orca.plugin.request('collab.pushPreflight', { sessionId }, { timeoutMs: 25_000 })
    } catch (err) {
      pdfPane.showToast(err instanceof Error ? err.message : 'Push preflight failed.')
      return null
    }
  }

  async function executeCollabPush(preflightId: string, acknowledgeRisk: boolean): Promise<void> {
    if (!sessionId) return
    try {
      const res = await orca.plugin.request(
        'collab.push',
        { sessionId, preflightId, acknowledgeRisk },
        { timeoutMs: 30_000 }
      )
      applyCollabStatus(res.status)
      pdfPane.showToast(res.ok ? 'Pushed cleanly.' : (res.message ?? 'Push did not complete.'))
    } catch (err) {
      pdfPane.showToast(err instanceof Error ? err.message : 'Push failed.')
    }
  }

  async function commitAndMaybePush(params: {
    paths: string[]
    message: string
    pushAfter: boolean
    acknowledgeRisk: boolean
  }): Promise<{ ok: boolean; needsReviewPreflight?: PushPreflight; message?: string }> {
    if (!sessionId) return { ok: false, message: 'No active session.' }
    const commitRes = await orca.plugin.request(
      'collab.commitFiles',
      { sessionId, paths: params.paths, message: params.message },
      { timeoutMs: 25_000 }
    )
    applyCollabStatus(commitRes.status)
    if (!commitRes.ok) {
      return { ok: false, message: commitRes.message || 'Commit failed.' }
    }
    await refreshProjectFiles()
    if (!params.pushAfter) {
      pdfPane.showToast(`Committed ${params.paths.length} file(s).`)
      return { ok: true }
    }
    const freshPf = await orca.plugin.request('collab.pushPreflight', { sessionId }, { timeoutMs: 25_000 })
    if (freshPf.blocked || (freshPf.risk === 'high' && !params.acknowledgeRisk)) {
      return {
        ok: false,
        needsReviewPreflight: freshPf,
        message: freshPf.blocked || 'High-risk push requires explicit acknowledgement.'
      }
    }
    const pushRes = await orca.plugin.request(
      'collab.push',
      { sessionId, preflightId: freshPf.preflightId, acknowledgeRisk: params.acknowledgeRisk },
      { timeoutMs: 35_000 }
    )
    applyCollabStatus(pushRes.status)
    if (!pushRes.ok) {
      return { ok: false, message: pushRes.message || 'Push did not complete.' }
    }
    pdfPane.showToast('Committed and pushed cleanly.')
    return { ok: true }
  }

  async function runPreflightChecks(blind: boolean): Promise<void> {
    if (!sessionId) return
    try {
      await pushOverlaysToWorker()
      const report = await orca.plugin.request('latex.preflight', { sessionId, blind }, { timeoutMs: 25_000 })
      const pdfInfo = await pdfPane
        .inspectPreflight()
        .catch(() => ({ doubleQuestionHits: [], metadataAuthor: null, metadataCreator: null }))
      const extraWarnings: PreflightItem[] = []
      const extraAnonymity: PreflightItem[] = []
      for (const hit of pdfInfo.doubleQuestionHits) {
        extraWarnings.push({
          id: `pdf-qq-p${hit.page}-${hit.snippet.slice(0, 16)}`,
          category: 'warning',
          rule: 'pdf-double-question',
          message: `Unresolved ?? in rendered PDF on page ${hit.page}`,
          file: null,
          line: null,
          snippet: hit.snippet
        })
      }
      if (blind && (pdfInfo.metadataAuthor || pdfInfo.metadataCreator)) {
        extraAnonymity.push({
          id: 'pdf-meta-anonymity-leak',
          category: 'anonymity',
          rule: 'pdf-metadata-author',
          message: `PDF metadata contains identifying field(s): ${[pdfInfo.metadataAuthor, pdfInfo.metadataCreator].filter(Boolean).join(' / ')}`,
          file: null,
          line: null
        })
      }
      preflightReport = {
        ...report,
        anonymity: [...report.anonymity, ...extraAnonymity],
        warnings: [...report.warnings, ...extraWarnings]
      }
      diagnosticsDrawer.setBlindMode(blind)
      diagnosticsDrawer.setPreflightReport(preflightReport, ignoredPreflightIds)
    } catch (err) {
      pdfPane.showToast(err instanceof Error ? err.message : 'Preflight failed.')
    }
  }

  function openAskAgentForSelection(): void {
    const sel = view.state.selection.main
    const startLine = view.state.doc.lineAt(sel.from).number
    const endLine = view.state.doc.lineAt(sel.to).number
    const selectedText = sel.empty
      ? view.state.doc.lineAt(sel.head).text
      : view.state.sliceDoc(sel.from, sel.to)
    void askAgentModal.open({
      file: activeRel,
      startLine,
      endLine,
      selectedText,
      venue: lastVenueStatus?.config.venue
    })
  }

  async function openAskAgentForIssue(issue: Issue): Promise<void> {
    const targetRel = resolveProjectRel(issue.file ?? activeRel)
    if (targetRel !== activeRel) {
      await switchToFile(targetRel).catch(() => undefined)
    }
    const lineNo = Math.max(1, Math.min(view.state.doc.lines, issue.line ?? 1))
    const lineText = view.state.doc.line(lineNo).text
    await askAgentModal.open({
      file: targetRel,
      startLine: lineNo,
      endLine: lineNo,
      selectedText: lineText,
      initialPrompt: uiText('askAgentFixPrompt', {
        file: targetRel,
        line: String(lineNo),
        message: issue.message
      }),
      venue: lastVenueStatus?.config.venue
    })
  }

  async function pickFromZotero(query?: string, insertCiteCommand = true): Promise<string[]> {
    if (!sessionId || destroyed) return []
    const startSessionId = sessionId
    const startLoc = fileSession.getLocation()
    const startProjectKey = canonicalProjectKey(startLoc.hostId, startLoc.workspaceId, startLoc.projectDir)
    const startActiveRel = fileSession.getActiveRel()
    try {
      const res = await orca.plugin.request(
        'bib.zoteroPick',
        { sessionId, ...(query ? { query } : {}) },
        { timeoutMs: 60_000 }
      )
      const curLoc = fileSession.getLocation()
      if (
        destroyed ||
        sessionId !== startSessionId ||
        canonicalProjectKey(curLoc.hostId, curLoc.workspaceId, curLoc.projectDir) !== startProjectKey
      ) {
        return []
      }
      if (!res.ok) {
        if (!res.canceled) pdfPane.showToast(res.message ?? uiText('zoteroOffline'))
        return []
      }
      if (res.bibFile && typeof res.bibText === 'string' && typeof res.bibSha256 === 'string') {
        fileSession.reconcileExternalFileUpdate(res.bibFile, res.bibText, res.bibSha256)
        if (fileSession.getSecondary(res.bibFile)?.dirty) {
          void pushOverlaysToWorker()
        }
      }
      const keys = res.keys ?? []
      if (
        keys.length > 0 &&
        insertCiteCommand &&
        fileSession.getActiveRel() === startActiveRel &&
        view &&
        !view.state.readOnly
      ) {
        const citeSnippet = `\\citep{${keys.join(',')}}`
        const sel = view.state.selection.main
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: citeSnippet },
          selection: { anchor: sel.from + citeSnippet.length },
          scrollIntoView: true,
          userEvent: 'bib.zoteroInsert'
        })
        view.focus()
      }
      if (keys.length > 0) {
        pdfPane.showToast(
          uiText('zoteroAddedCitations', {
            count: String(keys.length),
            file: res.bibFile ?? 'references.bib'
          })
        )
      }
      void refreshProjectFiles()
      void refreshProjectMetadata()
      return keys
    } catch (err) {
      if (!destroyed && sessionId === startSessionId) {
        pdfPane.showToast(err instanceof Error ? err.message : uiText('zoteroOffline'))
      }
      return []
    }
  }

  async function syncZoteroCollection(): Promise<void> {
    if (!sessionId || destroyed) return
    const startSessionId = sessionId
    const startLoc = fileSession.getLocation()
    const startProjectKey = canonicalProjectKey(startLoc.hostId, startLoc.workspaceId, startLoc.projectDir)
    const startActiveRel = fileSession.getActiveRel()
    void startActiveRel
    try {
      const res = await orca.plugin.request('bib.zoteroSyncCollection', { sessionId }, { timeoutMs: 60_000 })
      const curLoc = fileSession.getLocation()
      if (
        destroyed ||
        sessionId !== startSessionId ||
        canonicalProjectKey(curLoc.hostId, curLoc.workspaceId, curLoc.projectDir) !== startProjectKey
      ) {
        return
      }
      if (!res.ok) {
        pdfPane.showToast(res.message ?? uiText('zoteroOffline'))
        return
      }
      if (res.bibFile && typeof res.bibText === 'string' && typeof res.bibSha256 === 'string') {
        fileSession.reconcileExternalFileUpdate(res.bibFile, res.bibText, res.bibSha256)
        if (fileSession.getSecondary(res.bibFile)?.dirty) {
          void pushOverlaysToWorker()
        }
      }
      pdfPane.showToast(
        uiText('zoteroSyncedCollection', {
          added: String(res.added),
          updated: String(res.updated),
          file: res.bibFile ?? 'references.bib'
        })
      )
      void refreshProjectFiles()
      void refreshProjectMetadata()
    } catch (err) {
      if (!destroyed && sessionId === startSessionId) {
        pdfPane.showToast(err instanceof Error ? err.message : uiText('zoteroOffline'))
      }
    }
  }

  function buildPaletteActions(): PaletteAction[] {
    const actions: PaletteAction[] = [
      {
        id: 'toggle-mode',
        title: preferredTexMode === 'visual' ? 'Switch to Code Mode' : 'Switch to Visual Mode',
        shortcut: formatShortcut('toggle-mode'),
        keywords: ['mode', 'visual', 'code'],
        run: () => toggleEditorMode()
      },
      {
        id: 'toggle-suggesting',
        title: suggestingMode ? 'Switch to Editing Mode' : 'Switch to Suggesting (Track Changes) Mode',
        shortcut: formatShortcut('toggle-suggesting'),
        keywords: ['suggesting', 'track', 'changes'],
        run: () => setSuggestingMode(!suggestingMode)
      },
      {
        id: 'toggle-focus',
        title: focusController.isActive() ? 'Exit Focus Mode' : 'Enter Focus Mode',
        shortcut: formatShortcut('toggle-focus'),
        keywords: ['focus', 'zen'],
        run: () => {
          focusController.toggle()
        }
      },
      {
        id: 'compile',
        title: uiText('compile'),
        shortcut: formatShortcut('compile'),
        keywords: ['build', 'pdf', 'latex'],
        run: () => compileNow()
      },
      {
        id: 'save-file',
        title: uiText('saveBtnLabel'),
        shortcut: formatShortcut('save'),
        keywords: ['save', 'write', 'compile'],
        run: () => saveActiveFile()
      },
      {
        id: 'toggle-pdf',
        title: pdfVisible ? 'Hide PDF Preview' : 'Show PDF Preview',
        shortcut: formatShortcut('toggle-pdf'),
        keywords: ['pdf', 'preview'],
        run: () => setPdfPaneVisible(!pdfVisible)
      },
      {
        id: 'sync-forward',
        title: 'Sync Forward to PDF',
        shortcut: formatShortcut('sync-forward'),
        keywords: ['synctex', 'jump'],
        run: () => syncForward()
      },
      {
        id: 'toggle-files',
        title: filesOpen ? 'Hide Project Files Sidebar' : 'Show Project Files Sidebar',
        keywords: ['files', 'sidebar', 'project'],
        run: () => {
          filesOpen = !filesOpen
          fileSidebar.setOpen(filesOpen)
          toolbar.setFilesOpen(filesOpen)
          if (filesOpen && sessionId) void refreshProjectFiles()
        }
      },
      {
        id: 'toggle-diagnostics',
        title: diagnosticsOpen ? 'Hide Errors & Warnings' : 'Show Errors & Warnings',
        keywords: ['errors', 'warnings', 'diagnostics', 'log'],
        run: () => {
          diagnosticsOpen = !diagnosticsOpen
          diagnosticsDrawer.setOpen(diagnosticsOpen)
          toolbar.setDiagnosticsOpen(diagnosticsOpen)
          if (!diagnosticsOpen) buildSync.dismissErrors()
        }
      },
      {
        id: 'toggle-review',
        title: reviewOpen ? 'Hide Review Rail' : 'Show Review Rail',
        keywords: ['review', 'comments', 'suggestions'],
        run: () => {
          reviewOpen = !reviewOpen
          reviewRail.setOpen(reviewOpen)
          toolbar.setReviewOpen(reviewOpen)
          if (reviewOpen && sessionId) void loadReviewState()
        }
      },
      {
        id: 'toggle-diff',
        title: diffDrawerOpen ? 'Hide Diff & Collaboration Drawer' : 'Open Diff / GitHub PR / Overleaf Drawer',
        keywords: ['diff', 'git', 'github', 'pr', 'overleaf', 'sync'],
        run: () => {
          diffDrawerOpen = !diffDrawerOpen
          reviewDrawer.setOpen(diffDrawerOpen)
          toolbar.setDiffOpen(diffDrawerOpen)
          if (diffDrawerOpen && sessionId) {
            void refreshGitLog()
            void refreshOverleafStatus()
          }
        }
      },
      {
        id: 'add-comment',
        title: 'Add Review Comment',
        shortcut: formatShortcut('add-comment'),
        keywords: ['comment', 'review'],
        run: () => openReviewComposer('comment')
      },
      {
        id: 'add-suggestion',
        title: 'Add Suggested Edit',
        shortcut: formatShortcut('add-suggestion'),
        keywords: ['suggestion', 'review'],
        run: () => openReviewComposer('suggestion')
      },
      {
        id: 'next-review-item',
        title: 'Next Review Comment / Suggestion',
        shortcut: formatShortcut('next-review-item'),
        keywords: ['review', 'next', 'comment', 'suggestion'],
        run: () => {
          stepReviewItem(1)
        }
      },
      {
        id: 'prev-review-item',
        title: 'Previous Review Comment / Suggestion',
        shortcut: formatShortcut('prev-review-item'),
        keywords: ['review', 'previous', 'comment', 'suggestion'],
        run: () => {
          stepReviewItem(-1)
        }
      },
      {
        id: 'ask-agent',
        title: uiText('askAgentTitle'),
        shortcut: formatShortcut('ask-agent'),
        keywords: ['agent', 'ai', 'claude', 'codex', 'gemini'],
        run: () => openAskAgentForSelection()
      },
      {
        id: 'run-preflight',
        title: uiText('preflightTab'),
        keywords: ['preflight', 'anonymity', 'blind', 'submission'],
        run: () => {
          diagnosticsOpen = true
          diagnosticsDrawer.setOpen(true)
          diagnosticsDrawer.setTab('preflight')
          toolbar.setDiagnosticsOpen(true)
          return runPreflightChecks(blindPreflight)
        }
      },
      {
        id: 'collab-wizard',
        title: uiText('collabWizardTitle'),
        keywords: ['collab', 'overleaf', 'github', 'wizard', 'setup'],
        run: () => {
          if (collabStatus) return openCollabWizard(collabStatus)
        }
      },
      {
        id: 'shortcuts-sheet',
        title: uiText('shortcutsSheetTitle'),
        shortcut: formatShortcut('shortcuts-sheet'),
        keywords: ['shortcuts', 'keys', 'hotkeys', 'help'],
        run: () => openShortcutsModal()
      },
      {
        id: 'export-changes',
        title: 'Export changes-package markup',
        keywords: ['export', 'changes', 'overleaf'],
        run: () => exportChangesMarkupAll()
      },
      {
        id: 'import-markup',
        title: 'Import LaTeX review markup',
        keywords: ['import', 'overleaf', 'changes'],
        run: () => importLatexMarkupFromActiveBuffer()
      },
      {
        id: 'next-agent-edit',
        title: 'Next Agent / Outside Edit',
        keywords: ['agent', 'outside', 'lens'],
        run: () => {
          nextOutsideEdit(view)
        }
      }
    ]
    if (zoteroAvailable) {
      actions.push(
        {
          id: 'zotero-pick',
          title: uiText('zoteroPickAndCite'),
          keywords: ['zotero', 'cite', 'bib', 'reference'],
          run: async () => {
            await pickFromZotero(undefined, true)
          }
        },
        {
          id: 'zotero-sync',
          title: uiText('zoteroSyncCollection'),
          keywords: ['zotero', 'sync', 'collection', 'bib'],
          run: () => syncZoteroCollection()
        }
      )
    }
    return actions
  }

  async function refreshGitLog(): Promise<void> {
    if (!sessionId) return
    try {
      const log = await orca.plugin.request('review.gitLog', { sessionId, limit: 30 }, { timeoutMs: 20_000 })
      reviewDrawer.setGitLog(log)
    } catch (err) {
      pdfPane.showToast(err instanceof Error ? err.message : 'Failed to load Git log.')
    }
  }

  async function loadGitDiff(baseRev: string, targetRev: string): Promise<void> {
    if (!sessionId) return
    try {
      if (targetRev === 'OVERLAY') await pushOverlaysToWorker()
      const diff = await orca.plugin.request(
        'review.gitDiff',
        { sessionId, baseRev, targetRev },
        { timeoutMs: 30_000 }
      )
      reviewDrawer.setGitDiff(diff)
    } catch (err) {
      pdfPane.showToast(err instanceof Error ? err.message : 'Failed to load Git diff.')
    }
  }

  async function generateVisualDiffPdf(baseRev: string, targetRev: string): Promise<void> {
    if (!sessionId) return
    const seq = ++activeDiffJobSeq
    reviewDrawer.setVisualDiffStatus({ state: 'running' })
    try {
      if (targetRev === 'OVERLAY') await pushOverlaysToWorker()
      const { jobId } = await orca.plugin.request(
        'review.startLatexDiffPdf',
        { sessionId, baseRev, targetRev },
        { timeoutMs: 30_000 }
      )
      while (!destroyed && seq === activeDiffJobSeq) {
        const poll = await orca.plugin.request('review.pollLatexDiffPdf', { jobId }, { timeoutMs: 35_000 })
        if (destroyed || seq !== activeDiffJobSeq) return
        if (poll.status === 'ready' && poll.chunks && poll.chunks > 0) {
          const parts: Uint8Array[] = []
          let totalBytes = 0
          for (let index = 0; index < poll.chunks; index += 1) {
            const chunk = await orca.plugin.request('review.diffChunk', { jobId, index }, { timeoutMs: 30_000 })
            const bytes = fromBase64(chunk.data)
            parts.push(bytes)
            totalBytes += bytes.length
          }
          const pdfBytes = new Uint8Array(totalBytes)
          let offset = 0
          for (const part of parts) {
            pdfBytes.set(part, offset)
            offset += part.length
          }
          if (!pdfVisible) setPdfPaneVisible(true)
          await pdfPane.showDiffPdf(pdfBytes, {
            baseRev: poll.baseRev ?? baseRev,
            targetRev: poll.targetRev ?? targetRev
          })
          reviewDrawer.setVisualDiffStatus({ state: 'ready' })
          return
        }
        if (poll.status === 'failed') {
          reviewDrawer.setVisualDiffStatus({ state: 'failed', message: poll.message ?? 'Visual PDF diff failed.' })
          return
        }
      }
    } catch (err) {
      if (seq === activeDiffJobSeq) {
        reviewDrawer.setVisualDiffStatus({
          state: 'failed',
          message: err instanceof Error ? err.message : 'Visual PDF diff failed.'
        })
      }
    }
  }

  async function refreshOverleafStatus(): Promise<void> {
    if (!sessionId) return
    try {
      const status = await orca.plugin.request('review.overleafStatus', { sessionId }, { timeoutMs: 25_000 })
      reviewDrawer.setOverleafStatus(status)
    } catch (err) {
      reviewDrawer.setOverleafMessage(err instanceof Error ? err.message : 'Could not check Overleaf status.', true)
    }
  }

  // ---- Orca Host Events & Settings
  const disposables: Array<{ dispose(): void }> = []

  try {
    disposables.push(
      doc.onReplace((nextText) => {
        if (destroyed) return
        setReadOnly(view, doc.readOnly)
        if (activeRel === primaryRelPath) {
          replaceText(view, nextText)
          toolbar.setAgentEditCount(getOutsideEdits(view.state).length)
        } else {
          fileSession.setPrimaryState(applyBackgroundOutsideReplace(fileSession.getPrimaryState(), nextText))
        }
        scheduleOverlaySync(40)
        syncReviewToEditor()
      })
    )
  } catch {
    // Ignore
  }

  try {
    disposables.push(
      orca.on('editor.flush', async () => {
        clearTimeout(docChangeTimer)
        const current = getPrimaryText()
        if (current !== doc.value) doc.change(current)
        await doc.flush()
      })
    )
  } catch {
    // Ignore
  }

  try {
    disposables.push(
      orca.on('theme', () => {
        pdfPane.setResolvedTheme(currentResolvedTheme())
        view.requestMeasure()
      })
    )
  } catch {
    // Ignore
  }

  const themeObserver =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver(() => {
          pdfPane.setResolvedTheme(currentResolvedTheme())
        })
      : null
  themeObserver?.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })

  const applyTypography = (typo: { cssFontFamily?: string; fontSize?: number; lineHeight?: number } | null) => {
    if (!typo) return
    if (typo.cssFontFamily) document.documentElement.style.setProperty('--lt-mono', typo.cssFontFamily)
  }

  try {
    if (orca.host?.has?.('editor.readTypography')) {
      void orca.host
        .call('editor.readTypography')
        .then(applyTypography)
        .catch(() => undefined)
      disposables.push(orca.on('editor.typography.changed', applyTypography))
    }
  } catch {
    // Ignore
  }

  try {
    disposables.push(
      orca.plugin.on('build.changed', (snap) => {
        void handleBuildSnapshot(snap)
      })
    )
    disposables.push(
      orca.plugin.on('review.changed', (payload) => {
        reviewCollab.handleReviewChanged(payload)
      })
    )
    disposables.push(
      orca.plugin.on('collab.changed', (status) => {
        reviewCollab.handleCollabChanged(status)
      })
    )
    disposables.push(
      orca.plugin.on('agent.edited', (payload) => {
        reviewCollab.handleAgentEdited(payload)
      })
    )
    disposables.push(
      orca.plugin.on('results.changed', (payload) => {
        reviewCollab.handleResultsChanged(payload)
      })
    )
  } catch {
    // Ignore
  }

  const readPluginSettings = async () => {
    try {
      const all = await orca.settings.get()
      autoCompileEnabled = all.autoCompile !== false
      reviewAuthorSetting = typeof all.reviewAuthor === 'string' ? all.reviewAuthor : ''
      agentLensEnabled = all.agentEditLens !== false
      layoutDiffFlashEnabled = all.layoutDiffFlash !== false
      venueBudgetAuto = all.venueBudgetAuto !== false
      githubSyncEnabledSetting = all.githubSync !== false
      githubPollSecondsSetting =
        typeof all.githubPollSeconds === 'number' && Number.isFinite(all.githubPollSeconds)
          ? Math.max(15, Math.round(all.githubPollSeconds))
          : 90
      reviewDrawer.setGithubSyncConfig?.({
        enabled: githubSyncEnabledSetting,
        pollSeconds: githubPollSecondsSetting
      })
      setAgentLensEnabled(view, agentLensEnabled)
      pdfPane.setLayoutDiffFlashEnabled(layoutDiffFlashEnabled)
      if (
        all.pdfReaderMode === 'auto' ||
        all.pdfReaderMode === 'paper' ||
        all.pdfReaderMode === 'sepia' ||
        all.pdfReaderMode === 'night' ||
        all.pdfReaderMode === 'smart-dark'
      ) {
        const stored = await orca.storage.get('lt:pdfReaderMode').catch(() => null)
        if (!stored) {
          pdfReaderSetting = all.pdfReaderMode
          pdfPane.setReaderMode(all.pdfReaderMode, { notify: false })
        }
      }
    } catch {
      // Defaults
    }
  }
  await readPluginSettings()

  try {
    disposables.push(
      orca.settings.onDidChange(async ({ key }) => {
        await readPluginSettings()
        if (
          sessionId &&
          autoCompileEnabled &&
          ['engine', 'useLatexmk', 'precompilePreamble', 'outDir', 'shellEscape', 'trustProjectLatexmkrc', 'texBinDir', 'remoteHostMap', 'remoteCompile'].includes(
            key
          )
        ) {
          void compileNow()
        }
      })
    )
  } catch {
    // Ignore
  }

  // Intercept Alt+Shift+V/S/F in capture phase so macOS does not insert special characters ('◊', 'Í', 'Ï')
  const onWindowCaptureKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || isEditableEventTarget(e.target)) return
    if (matchesShortcut(e, getShortcut('toggle-mode'))) {
      if (!isTexFile(activeRel)) return
      e.preventDefault()
      e.stopPropagation()
      toggleEditorMode()
      view.focus()
      return
    }
    if (matchesShortcut(e, getShortcut('toggle-suggesting'))) {
      if (!isTexFile(activeRel)) return
      e.preventDefault()
      e.stopPropagation()
      setSuggestingMode(!suggestingMode)
      return
    }
    if (matchesShortcut(e, getShortcut('toggle-focus'))) {
      e.preventDefault()
      e.stopPropagation()
      focusController.toggle()
    }
  }
  window.addEventListener('keydown', onWindowCaptureKeyDown, { capture: true })

  // Global shortcuts when PDF pane / drawer has focus
  const onWindowKeyDown = (e: KeyboardEvent) => {
    if (e.defaultPrevented || isEditableEventTarget(e.target)) return
    if (matchesShortcut(e, getShortcut('toggle-pdf'))) {
      e.preventDefault()
      setPdfPaneVisible(!pdfVisible)
      return
    }
    if (
      matchesShortcut(e, getShortcut('shortcuts-sheet')) ||
      (!view.hasFocus && !e.metaKey && !e.ctrlKey && !e.altKey && e.key === '?')
    ) {
      e.preventDefault()
      void openShortcutsModal()
      return
    }
    if (matchesShortcut(e, getShortcut('palette')) && !view.hasFocus) {
      e.preventDefault()
      void openPalette()
      return
    }
    if (matchesShortcut(e, getShortcut('compile')) && !view.hasFocus) {
      e.preventDefault()
      void compileNow()
      return
    }
    if (matchesShortcut(e, getShortcut('ask-agent')) && !view.hasFocus) {
      e.preventDefault()
      openAskAgentForSelection()
      return
    }
    if (matchesShortcut(e, getShortcut('save')) && !view.hasFocus && activeRel !== primaryRelPath) {
      e.preventDefault()
      void saveActiveFile()
      return
    }
    if (pdfPane.hasFocus()) {
      if (matchesShortcut(e, getShortcut('find'))) {
        e.preventDefault()
        pdfPane.openFind()
      } else if (matchesShortcut(e, 'Mod-=') || matchesShortcut(e, 'Mod-Shift-=')) {
        e.preventDefault()
        pdfPane.stepZoom(1)
      } else if (matchesShortcut(e, 'Mod--')) {
        e.preventDefault()
        pdfPane.stepZoom(-1)
      } else if (matchesShortcut(e, 'Mod-0')) {
        e.preventDefault()
        pdfPane.setZoom('fit')
      }
    }
  }
  window.addEventListener('keydown', onWindowKeyDown)

  const onVisibilityChange = () => {
    if (!sessionId) return
    void orca.plugin.request('latex.visibility', { sessionId, visible: !document.hidden }).catch(() => undefined)
  }
  document.addEventListener('visibilitychange', onVisibilityChange)

  const cleanup = () => {
    if (destroyed) return
    destroyed = true
    clearTimeout(overlayTimer)
    clearTimeout(trackedPersistTimer)
    clearTimeout(docChangeTimer)
    fileSession.dispose()
    buildSync.dispose()
    reviewCollab.dispose()
    themeObserver?.disconnect()
    window.removeEventListener('keydown', onWindowShiftTrack)
    window.removeEventListener('keyup', onWindowShiftTrack)
    window.removeEventListener('keydown', onWindowCaptureKeyDown, { capture: true })
    window.removeEventListener('keydown', onWindowKeyDown)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    for (const d of disposables) d.dispose()
    if (sessionId) {
      void orca.plugin.request('latex.detach', { sessionId }).catch(() => undefined)
    }
    toolbar.destroy()
    collabBadge.destroy()
    collabWizard.destroy()
    mergeModalInstance?.destroy()
    mergeModalInstance = null
    ignoreModalInstance?.destroy()
    ignoreModalInstance = null
    focusController.destroy()
    palette.destroy()
    shortcutsModalInstance?.destroy()
    askAgentModal.destroy()
    beamerPresenterInstance?.destroy()
    reviewRail.destroy()
    pdfPane.destroy()
    diagnosticsDrawer.destroy()
    fileSidebar.destroy()
    reviewDrawer.destroy()
    view.destroy()
    doc.dispose()
  }
  window.addEventListener('pagehide', cleanup, { once: true })

  // ---- Attach to Worker Session & Start Keepalive/Wait Loop
  async function attachDocument(explicit?: LocateCandidate): Promise<void> {
    const initialText = doc.value
    const payload = await uploadLargeText(initialText)
    const attach = await orca.plugin.request(
      'latex.attach',
      {
        ...payload,
        ...(explicit ? { path: explicit.path, workspaceId: explicit.workspaceId, hostId: explicit.hostId ?? undefined } : {})
      },
      { timeoutMs: 30_000 }
    )

    if (!attach.sessionId) {
      const candidates = attach.candidates ?? []
      if (candidates.length > 0) {
        renderCandidatePicker(candidates, attach.problems ?? [])
      } else {
        pdfPane.setEmpty(
          'Could not locate .tex file in an Orca workspace',
          attach.problems?.[0] ?? 'Open a .tex file inside a registered Orca workspace to compile.'
        )
      }
      return
    }

    sessionId = attach.sessionId
    hostId = attach.hostId ?? null
    hostKey = attach.state?.hostKey ?? (hostId || 'local')
    workspaceId = attach.workspaceId ?? null
    projectDir = attach.projectDir ?? attach.rootDir ?? ''
    primaryRelPath = normRel(attach.rel ?? attach.relToRoot ?? 'main.tex')
    activeRel = primaryRelPath

    fileSession.setLocation({
      sessionId,
      hostId,
      workspaceId,
      projectDir,
      primaryRelPath
    })

    const initialLocation = {
      root: projectDir,
      dir: dirOfRel(primaryRelPath),
      file: baseNameOf(primaryRelPath),
      workspaceId: workspaceId ?? undefined,
      hostId,
      isRemote: Boolean(attach.isRemote)
    }
    pictureStore.setSessionId(sessionId)
    imageStore.setSessionId(sessionId)
    pictureStore.setLocation(initialLocation)
    imageStore.setLocation(initialLocation)
    imageStore.setGraphicsPath(view.state.field(analysisField, false)?.graphicsPaths ?? [])

    if (attach.state?.engine) {
      pdfPane.setDetectedEngineInfo(attach.state.engine)
    }

    fileSidebar.setActiveFile(activeRel)
    setProjectMetadata(view, { activeFile: activeRel, rootFile: primaryRelPath })

    if (attach.state) {
      await handleBuildSnapshot(attach.state)
    }
    if (attach.jump?.line) {
      jumpToLine(view, attach.jump.line, { revealSource: true })
    }

    // Silently check Zotero + Better BibTeX availability
    void orca.plugin
      .request('bib.zoteroStatus', {}, { timeoutMs: 5_000 })
      .then((st) => {
        zoteroAvailable = Boolean(st?.running)
      })
      .catch(() => {
        zoteroAvailable = false
      })

    await refreshProjectFiles()
    await fileSession.restoreSecondaryDrafts()
    await loadReviewState()
    void refreshCollabStatus()
    if (diffDrawerOpen) {
      await refreshGitLog()
      await refreshOverleafStatus()
    }
    if (fileSession.listSecondaries().size > 0) {
      await pushOverlaysToWorker()
    }
    void startWaitLoop()
  }

  function renderCandidatePicker(candidates: LocateCandidate[], problems: string[]): void {
    pdfPane.setEmpty('Multiple matching .tex files found', problems[0] ?? 'Select which workspace file to compile:')
    void ensurePdfPane().then((pane) => {
      if (destroyed) return
      const existing = pane.element.querySelector('.lt-candidate-picker')
      existing?.remove()
      const box = document.createElement('div')
      box.className = 'lt-candidate-picker'
      box.style.cssText = 'display:flex;flex-direction:column;gap:6px;padding:12px;border-bottom:1px solid var(--lt-border);'
      for (const cand of candidates) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'lt-btn lt-btn-sm'
        btn.textContent = cand.label
        btn.addEventListener('click', () => {
          box.remove()
          void attachDocument(cand)
        })
        box.append(btn)
      }
      pane.element.querySelector('.lt-pdf-header')?.after(box)
    })
  }

  async function startWaitLoop(): Promise<void> {
    while (!destroyed && sessionId) {
      try {
        const state = await orca.plugin.request(
          'latex.wait',
          { sessionId, since: buildSync.getLastBuildVersion() },
          { timeoutMs: 35_000 }
        )
        if (destroyed) return
        if (state.jump?.line) {
          jumpToLine(view, state.jump.line, { revealSource: true })
        }
        await handleBuildSnapshot(state)
      } catch (err) {
        if (destroyed) return
        const code = (err as { code?: string })?.code
        if (code === 'invalid_params') {
          // Worker restarted or session lost — re-attach cleanly
          sessionId = null
          await new Promise((r) => setTimeout(r, 800))
          if (!destroyed) await attachDocument()
          return
        }
        await new Promise((r) => setTimeout(r, 1500))
      }
    }
  }

  // Keep reference to setBoundaries / sha256Hex available cleanly
  void setBoundaries
  void sha256Hex

  try {
    await attachDocument()
  } catch (err) {
    pdfPane.setEmpty(uiText('couldNotStart'), err instanceof Error ? err.message : String(err))
  }
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  void boot()
}
