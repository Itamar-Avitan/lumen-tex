import type { EditorView } from '@codemirror/view'
import type { PluginPanelEvents } from 'orca'
import { checkAndRefreshLocale, onLocaleChange, uiText } from '../i18n/index'
import { normalizeCiteFormatSettings, type CiteFormatSettings } from '../latex/cite-format'
import { computeVenueBudgetStatus, detectVenueBudget, type VenueBudgetStatus } from '../latex/venues'
import type { BeamerPresenterController } from '../ui/beamer-presenter'
import {
  stripUndefinedDeep,
  type BuildSnapshot,
  type CollabStatus,
  type Issue,
  type Loc,
  type OutlineEntry,
  type ProjectData,
  type ProjectFileEntry,
  type ReviewState
} from '../protocol'
import {
  createPdfPane,
  type OutlineHeatmapMeta,
  type PdfLayoutMode,
  type PdfPaneController,
  type PdfPlace,
  type PdfReaderMode,
  type PdfZoomMode
} from '../ui/pdf-pane'
import { createToolbar, type EditAction, type EditorMode, type ToolbarController, type VenueBudgetOverride } from '../ui/toolbar'
import { createFileSidebar, type FileSidebarController } from '../ui/file-sidebar'

export type Mode = 'split' | 'editor' | 'pdf'

const MODE_PREF_KEY = 'lumen-tex:mode'
const EDITOR_MODE_PREF_KEY = 'lumen-tex:editor-mode'
const SMART_INDENT_PREF_KEY = 'lumen-tex:smart-indent'
const EDITOR_ZOOM_PREF_KEY = 'lumen-tex:editor-zoom'
const PDF_VISIBLE_PREF_KEY = 'lumen-tex:pdf-visible'
const SPLIT_RATIO_PREF_KEY = 'lumen-tex:split-ratio'
const SESSION_PREFIX = 'lumen-tex:session:'
const DOC_SESSION_PREFIX = 'lumen-tex:doc:'

export interface PersistedProjectSession {
  activeRel?: string
  openTabs?: string[]
  editorMode?: EditorMode
  sidebarOpen?: boolean
  sidebarTab?: 'files' | 'outline'
  chatOpen?: boolean
  chatHeight?: number
  reviewOpen?: boolean
  pdfVisible?: boolean
  splitRatio?: number
  spellcheck?: boolean
  smartIndent?: boolean
  quietDiagnostics?: boolean
  primaryCursor?: { anchor: number; head: number }
  primaryScrollTop?: number
  hasBuiltPdf?: boolean
  pdfZoom?: PdfZoomMode
  pdfPage?: number
  pdfPlace?: PdfPlace
  readerMode?: PdfReaderMode
  layoutMode?: PdfLayoutMode
  updatedAt?: number
}

export interface PersistedDocSession {
  secondaryRel?: string
  secondaryCursor?: { anchor: number; head: number }
  secondaryScrollTop?: number
}

export function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key)
    if (raw === 'true') return true
    if (raw === 'false') return false
    return fallback
  } catch {
    return fallback
  }
}

export function writeBoolPref(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? 'true' : 'false')
  } catch {
    // Ignore storage unavailability
  }
}

export function readEditorModePref(): EditorMode {
  try {
    const raw = localStorage.getItem(EDITOR_MODE_PREF_KEY)
    return raw === 'code' || raw === 'visual' ? raw : 'visual'
  } catch {
    return 'visual'
  }
}

export function writeEditorModePref(mode: EditorMode): void {
  try {
    localStorage.setItem(EDITOR_MODE_PREF_KEY, mode)
  } catch {
    // Ignore storage unavailability
  }
}

export function readSmartIndentPref(): boolean {
  return readBoolPref(SMART_INDENT_PREF_KEY, true)
}

export function writeSmartIndentPref(enabled: boolean): void {
  writeBoolPref(SMART_INDENT_PREF_KEY, enabled)
}

export const EDITOR_ZOOM_STEPS = [0.65, 0.75, 0.85, 0.9, 1, 1.1, 1.25, 1.4, 1.6, 1.8, 2, 2.25, 2.5] as const
export const MIN_EDITOR_ZOOM = 0.5
export const MAX_EDITOR_ZOOM = 2.5

export function clampEditorZoom(scale: unknown): number {
  const n = Number(scale)
  if (!Number.isFinite(n) || n <= 0) return 1
  return Math.round(Math.max(MIN_EDITOR_ZOOM, Math.min(MAX_EDITOR_ZOOM, n)) * 100) / 100
}

export function stepEditorZoom(current: number, direction: 1 | -1): number {
  const cur = clampEditorZoom(current)
  if (direction > 0) {
    return EDITOR_ZOOM_STEPS.find((s) => s > cur + 0.01) ?? EDITOR_ZOOM_STEPS[EDITOR_ZOOM_STEPS.length - 1]
  }
  return [...EDITOR_ZOOM_STEPS].reverse().find((s) => s < cur - 0.01) ?? EDITOR_ZOOM_STEPS[0]
}

export function readEditorZoomPref(): number {
  try {
    const raw = localStorage.getItem(EDITOR_ZOOM_PREF_KEY)
    if (raw === null) return 1
    return clampEditorZoom(raw)
  } catch {
    return 1
  }
}

export function writeEditorZoomPref(scale: number): void {
  const clamped = clampEditorZoom(scale)
  try {
    localStorage.setItem(EDITOR_ZOOM_PREF_KEY, String(clamped))
  } catch {
    // Ignore storage unavailability
  }
  try {
    if (typeof orca !== 'undefined' && orca.storage?.set) {
      void orca.storage.set(EDITOR_ZOOM_PREF_KEY, clamped).catch(() => undefined)
    }
  } catch {
    // Ignore storage unavailability
  }
}

export async function hydrateEditorZoomFromStorage(): Promise<number> {
  try {
    const localRaw = localStorage.getItem(EDITOR_ZOOM_PREF_KEY)
    if (localRaw !== null) return clampEditorZoom(localRaw)
  } catch {
    // Ignore
  }
  try {
    if (typeof orca !== 'undefined' && orca.storage?.get) {
      const remote = await orca.storage.get(EDITOR_ZOOM_PREF_KEY)
      if (remote !== null && remote !== undefined) {
        const clamped = clampEditorZoom(remote)
        try {
          localStorage.setItem(EDITOR_ZOOM_PREF_KEY, String(clamped))
        } catch {
          // Ignore
        }
        return clamped
      }
    }
  } catch {
    // Ignore
  }
  return 1
}

export async function readEditorZoomFromHostStorage(): Promise<number | null> {
  try {
    if (typeof orca !== 'undefined' && orca.storage?.get) {
      const remote = await orca.storage.get(EDITOR_ZOOM_PREF_KEY)
      if (remote !== null && remote !== undefined) {
        const clamped = clampEditorZoom(remote)
        try {
          localStorage.setItem(EDITOR_ZOOM_PREF_KEY, String(clamped))
        } catch {
          // Ignore
        }
        return clamped
      }
    }
  } catch {
    // Ignore
  }
  return null
}

export function applyEditorZoom(scale: number): number {
  const clamped = clampEditorZoom(scale)
  if (typeof document !== 'undefined') {
    const rootStyle = document.documentElement.style
    if (clamped === 1) {
      rootStyle.removeProperty('--lt-editor-scale')
    } else {
      rootStyle.setProperty('--lt-editor-scale', String(clamped))
    }
  }
  return clamped
}

export function bindEditorWheelZoom(opts: {
  targetEl: HTMLElement
  onStep: (direction: 1 | -1) => void
  threshold?: number
}): () => void {
  const threshold = opts.threshold ?? 18
  let accumDelta = 0
  let lastWheelAt = 0

  const onWheel = (raw: Event) => {
    const e = raw as WheelEvent
    if (!e.ctrlKey && !e.metaKey) return
    e.preventDefault()
    const dy = Number(e.deltaY)
    if (!Number.isFinite(dy) || dy === 0) return
    const now = Date.now()
    if (now - lastWheelAt > 250) accumDelta = 0
    lastWheelAt = now
    accumDelta += dy
    if (Math.abs(accumDelta) >= threshold) {
      const dir: 1 | -1 = accumDelta < 0 ? 1 : -1
      accumDelta = 0
      opts.onStep(dir)
    }
  }

  opts.targetEl.addEventListener('wheel', onWheel, { passive: false })
  return () => {
    opts.targetEl.removeEventListener('wheel', onWheel)
  }
}

export function readModePref(): Mode {
  try {
    const raw = localStorage.getItem(MODE_PREF_KEY)
    return raw === 'editor' || raw === 'pdf' || raw === 'split' ? raw : 'split'
  } catch {
    return 'split'
  }
}

export function writeModePref(mode: Mode): void {
  try {
    localStorage.setItem(MODE_PREF_KEY, mode)
  } catch {
    // Ignore
  }
}

export function readSplitRatio(): number {
  try {
    const raw = Number(localStorage.getItem(SPLIT_RATIO_PREF_KEY))
    if (Number.isFinite(raw) && raw >= 0.2 && raw <= 0.8) return raw
  } catch {
    // Ignore
  }
  return 0.5
}

export function writeSplitRatio(ratio: number): void {
  try {
    localStorage.setItem(SPLIT_RATIO_PREF_KEY, String(ratio))
  } catch {
    // Ignore
  }
}

export function readPdfVisiblePref(): boolean {
  return readBoolPref(PDF_VISIBLE_PREF_KEY, true)
}

export function writePdfVisiblePref(visible: boolean): void {
  writeBoolPref(PDF_VISIBLE_PREF_KEY, visible)
}

export function createOrcaFileSessionStorage() {
  const memoryStorage = new Map<string, unknown>()
  return {
    get: async (k: string) =>
      typeof orca !== 'undefined' && orca.storage?.get ? orca.storage.get(k) : memoryStorage.get(k),
    set: async (k: string, v: unknown) => {
      if (typeof orca !== 'undefined' && orca.storage?.set) {
        await orca.storage.set(k, v as Parameters<typeof orca.storage.set>[1])
      } else {
        memoryStorage.set(k, v)
      }
    },
    delete: async (k: string) => {
      if (typeof orca !== 'undefined' && orca.storage?.delete) await orca.storage.delete(k)
      else memoryStorage.delete(k)
    },
    keys: async () =>
      typeof orca !== 'undefined' && orca.storage?.keys ? orca.storage.keys() : [...memoryStorage.keys()]
  }
}

export function readProjectSession(projectKey: string): PersistedProjectSession {
  if (!projectKey) return {}
  try {
    const raw = localStorage.getItem(`${SESSION_PREFIX}${projectKey}`)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as PersistedProjectSession) : {}
  } catch {
    return {}
  }
}

export function writeProjectSession(projectKey: string, patch: Partial<PersistedProjectSession>): void {
  if (!projectKey) return
  try {
    const current = readProjectSession(projectKey)
    const next = { ...current, ...patch, updatedAt: Date.now() }
    localStorage.setItem(`${SESSION_PREFIX}${projectKey}`, JSON.stringify(next))
    if (typeof orca !== 'undefined' && orca.storage?.set) {
      void orca.storage
        .set(`${SESSION_PREFIX}${projectKey}`, next as unknown as Parameters<typeof orca.storage.set>[1])
        .catch(() => undefined)
    }
  } catch {
    // Ignore storage unavailability
  }
}

export async function hydrateProjectSessionFromStorage(projectKey: string): Promise<PersistedProjectSession> {
  const local = readProjectSession(projectKey)
  if (!projectKey) return local
  try {
    if (typeof orca !== 'undefined' && orca.storage?.get) {
      const remote = await orca.storage.get(`${SESSION_PREFIX}${projectKey}`)
      if (remote && typeof remote === 'object') {
        const rem = remote as PersistedProjectSession
        const localTs = typeof local.updatedAt === 'number' ? local.updatedAt : 0
        const remTs = typeof rem.updatedAt === 'number' ? rem.updatedAt : 0
        const merged: PersistedProjectSession =
          Object.keys(local).length === 0
            ? rem
            : remTs >= localTs
              ? { ...local, ...rem }
              : { ...rem, ...local }
        try {
          localStorage.setItem(`${SESSION_PREFIX}${projectKey}`, JSON.stringify(merged))
        } catch {
          // Ignore
        }
        return merged
      }
    }
  } catch {
    // Ignore
  }
  return local
}

export function readDocSession(docKey: string): PersistedDocSession {
  if (!docKey) return {}
  try {
    const raw = localStorage.getItem(`${DOC_SESSION_PREFIX}${docKey}`)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as PersistedDocSession) : {}
  } catch {
    return {}
  }
}

export function writeDocSession(docKey: string, patch: Partial<PersistedDocSession>): void {
  if (!docKey) return
  try {
    const current = readDocSession(docKey)
    const next = { ...current, ...patch }
    localStorage.setItem(`${DOC_SESSION_PREFIX}${docKey}`, JSON.stringify(next))
    if (typeof orca !== 'undefined' && orca.storage?.set) {
      void orca.storage.set(`${DOC_SESSION_PREFIX}${docKey}`, next).catch(() => undefined)
    }
  } catch {
    // Ignore
  }
}

export function applyTypography(settings: {
  fontSize?: unknown
  lineHeight?: unknown
  fontFamily?: unknown
}): void {
  if (typeof document === 'undefined') return
  const rootStyle = document.documentElement.style
  const rawSize = Number(settings.fontSize)
  let resolvedSize: number | null = null
  if (Number.isFinite(rawSize) && rawSize > 0) {
    // Match Orca's computeEditorFontSize range (8px–32px) so editor zoom never clips early.
    resolvedSize = Math.max(8, Math.min(32, rawSize))
    rootStyle.setProperty('--lt-font-size', `${resolvedSize}px`)
  } else {
    rootStyle.removeProperty('--lt-font-size')
  }
  const rawLh = Number(settings.lineHeight)
  if (Number.isFinite(rawLh) && rawLh > 0) {
    // Orca reports editor lineHeight in pixels (>= 8, or 0 for auto); convert pixel values to a
    // unitless ratio against fontSize so Visual headings and --lt-editor-scale scale proportionally.
    if (rawLh >= 8) {
      if (resolvedSize !== null) {
        const ratio = Math.round(Math.max(1.1, Math.min(2.4, rawLh / resolvedSize)) * 1000) / 1000
        rootStyle.setProperty('--lt-line-height', String(ratio))
      } else {
        rootStyle.setProperty('--lt-line-height', `${Math.max(12, Math.min(72, rawLh))}px`)
      }
    } else {
      const clampedLh = Math.max(1.1, Math.min(2.4, rawLh))
      rootStyle.setProperty('--lt-line-height', String(clampedLh))
    }
  } else {
    rootStyle.removeProperty('--lt-line-height')
  }
  const fontFamily = typeof settings.fontFamily === 'string' ? settings.fontFamily.trim() : ''
  if (fontFamily) {
    rootStyle.setProperty('--lt-mono', fontFamily)
  } else {
    rootStyle.removeProperty('--lt-mono')
  }
}

export function applyColorTheme(
  scheme: 'light' | 'dark',
  targets: {
    primaryView: EditorView
    secondaryView: EditorView | null
    pdfPane: PdfPaneController | null
    onApplied?: (scheme: 'light' | 'dark') => void
  }
): void {
  document.documentElement.classList.remove('light', 'dark')
  document.documentElement.classList.add(scheme)
  targets.pdfPane?.setResolvedTheme(scheme)
  targets.onApplied?.(scheme)
}

export interface SplitLayoutDeps {
  appEl: HTMLElement
  workbenchEl: HTMLElement
  editorPaneEl: HTMLElement
  pdfSlotEl: HTMLElement
  dividerEl: HTMLElement
  getPdfPane: () => PdfPaneController | null
  onPdfVisibleChanged?: (visible: boolean) => void
  onSplitRatioChanged?: (ratio: number) => void
  onModeChanged?: (mode: Mode) => void
  onFocusModeChanged?: (active: boolean) => void
}

export interface SplitLayoutController {
  getMode(): Mode
  isPdfVisible(): boolean
  getSplitRatio(): number
  setSplitRatio(ratio: number, opts?: { persist?: boolean }): void
  setPreferredMode(mode: Mode): void
  setPdfPaneVisible(visible: boolean, opts?: { persist?: boolean }): void
  toggleEditorMode(): void
  applySplitLayout(): void
  setFocusModeVisual(active: boolean): void
  destroy(): void
}

export function outlineHeatmapKey(entry: Pick<OutlineEntry, 'file' | 'rel' | 'line' | 'title'>): string {
  const fileKey = (entry.rel || entry.file || '').replace(/\\/g, '/').replace(/^\/+/, '')
  return `${fileKey}:${entry.line}:${entry.title}`
}

export function buildOutlineHeatmap(
  outline: readonly OutlineEntry[],
  issues: readonly Issue[],
  reviewState: ReviewState
): Map<string, OutlineHeatmapMeta> {
  const map = new Map<string, OutlineHeatmapMeta>()
  const norm = (p: string | null | undefined) => (p || '').replace(/\\/g, '/').replace(/^\/+/, '')
  for (let i = 0; i < outline.length; i += 1) {
    const entry = outline[i]
    const entryFile = norm(entry.rel || entry.file)
    const nextEntry = outline[i + 1]
    const endLine =
      nextEntry && norm(nextEntry.rel || nextEntry.file) === entryFile
        ? nextEntry.line - 1
        : Number.MAX_SAFE_INTEGER
    const issueCount = issues.filter(
      (iss) => norm(iss.file) === entryFile && (iss.line ?? 0) >= entry.line && (iss.line ?? 0) <= endLine
    ).length
    const commentCount =
      reviewState.threads.filter(
        (t) =>
          t.status === 'open' &&
          norm(t.anchor.file) === entryFile &&
          t.anchor.line >= entry.line &&
          t.anchor.line <= endLine
      ).length +
      reviewState.suggestions.filter(
        (s) =>
          s.status === 'pending' &&
          norm(s.anchor.file) === entryFile &&
          s.anchor.line >= entry.line &&
          s.anchor.line <= endLine
      ).length
    if (issueCount > 0 || commentCount > 0) {
      map.set(outlineHeatmapKey(entry), { issues: issueCount, comments: commentCount })
    }
  }
  return map
}

export function updateProjectMetricsAndOutline(opts: {
  data: ProjectData
  activeDocText: string
  activeLine: number
  activeRel: string
  venueOverride: VenueBudgetOverride | null
  issues: readonly Issue[]
  reviewState: ReviewState
  toolbar: ToolbarController
  fileSidebar: FileSidebarController
  pdfPane: PdfPaneController | null
  totalPages?: number | null
  pageHeightPt?: number | null
  bodyEndHit?: { page: number; y: number } | null
  onJumpToOutline: (entry: OutlineEntry) => void
}): void {
  const baseCfg =
    opts.data.venueBudget ??
    detectVenueBudget({
      documentClass: opts.data.documentClass ?? null,
      documentClassOptions: opts.data.documentClassOptions ?? [],
      packages: opts.data.packages ?? [],
      preambleText: opts.activeDocText
    })
  const detected =
    opts.venueOverride && opts.venueOverride.limit > 0
      ? {
          venue: opts.venueOverride.modeLabel || baseCfg?.venue || 'Custom',
          unit: opts.venueOverride.unit,
          limit: opts.venueOverride.limit,
          source: 'magic' as const
        }
      : baseCfg
  const heights = opts.pdfPane?.getPageHeightsPt() ?? []
  const totalPages = opts.totalPages ?? (heights.length > 0 ? heights.length : null)
  const hitPageIdx = opts.bodyEndHit ? Math.max(0, opts.bodyEndHit.page - 1) : 0
  const pageHeightPt = opts.pageHeightPt ?? heights[hitPageIdx] ?? heights[0] ?? null
  if (heights.length > 0) {
    opts.toolbar.setPageCount?.(heights.length)
  }
  const status: VenueBudgetStatus | null = detected
    ? computeVenueBudgetStatus(detected, {
        bodyWordCount: opts.data.bodyWordCount ?? opts.data.words ?? 0,
        abstractWordCount: opts.data.abstractWordCount,
        totalPages,
        pageHeightPt,
        bodyEndHit: opts.bodyEndHit ?? null
      })
    : null
  opts.toolbar.setVenueBudget(status)

  const outline = opts.data.outline ?? []
  const heatmap = buildOutlineHeatmap(outline, opts.issues, opts.reviewState)
  opts.fileSidebar.setOutline?.(outline, opts.activeLine, opts.onJumpToOutline, {
    activeRel: opts.activeRel,
    heatmapByKey: heatmap
  })
  if (opts.pdfPane && outline.length > 0) {
    opts.pdfPane.setOutline(outline, opts.activeRel, heatmap)
  }
}

export interface ManagedPdfPaneDeps {
  pdfSlotEl: HTMLElement
  getProjectKey: () => string
  getResolvedTheme: () => 'light' | 'dark'
  getToolsFound: () => boolean
  isPdfVisible: () => boolean
  onInverseSync: (pt: { page: number; x: number; y: number }) => void
  onOpenDiagnostics: () => void
  onReturnToLivePdf: () => void
  onDownload: (bytes: Uint8Array) => void
  onOutlineJump: (entry: OutlineEntry) => void
  onPresentBeamer: () => void
  onWelcomeCompile: () => void
  onWelcomeToggleMode: () => void
  onWelcomeAskAgent: () => void
  onPauseAutoCompile: () => void
  onConfigureSshCompile: () => void
  onEnableRemoteCompile?: () => Promise<void> | void
}

export interface ManagedSidebarDeps {
  sidebarSlotEl: HTMLElement
  getLoc: () => Loc
  getProjectKey: () => string
  onSelectFile: (rel: string) => void
  onSaveActiveFile: () => void
  onInsertImage: (rel: string) => void
  onOpenInOrcaTab: (rel: string) => void
  onJumpToOutline: (entry: OutlineEntry) => void
  onRefresh: () => void
  onFilesUpdated: () => Promise<void>
  onSwitchToFile: (rel: string) => Promise<void>
  onEntryMoved?: (fromRel: string, toRel: string) => void
  onEntryDeleted?: (rel: string) => void
  onOpenChanged?: (open: boolean) => void
}

export function mountManagedFileSidebar(deps: ManagedSidebarDeps): FileSidebarController {
  const sidebar = createFileSidebar({
    onSelectFile: (file: ProjectFileEntry) => deps.onSelectFile(file.rel),
    onSaveActiveFile: deps.onSaveActiveFile,
    onInsertIncludeGraphics: (file) => deps.onInsertImage(file.rel),
    onOpenInOrcaTab: (file) => deps.onOpenInOrcaTab(file.rel),
    onSelectOutlineEntry: deps.onJumpToOutline,
    onRefresh: deps.onRefresh,
    onCreateFile: async (rel) => {
      await orca.plugin.request('project.createFile', { ...deps.getLoc(), rel, text: '' })
      await deps.onFilesUpdated()
      await deps.onSwitchToFile(rel)
    },
    onCreateFolder: async (rel) => {
      await orca.plugin.request('project.createFolder', { ...deps.getLoc(), rel })
      await deps.onFilesUpdated()
    },
    onMoveEntry: async (fromRel, toRel) => {
      await orca.plugin.request('project.moveEntry', { ...deps.getLoc(), fromRel, toRel })
      deps.onEntryMoved?.(fromRel, toRel)
      await deps.onFilesUpdated()
    },
    onDeleteEntry: async (rel, recursive) => {
      await orca.plugin.request('project.deleteEntry', { ...deps.getLoc(), rel, recursive })
      deps.onEntryDeleted?.(rel)
      await deps.onFilesUpdated()
    },
    onUpdateTreePrefs: async (prefs) => {
      await orca.plugin.request('project.setTreePrefs', stripUndefinedDeep({ ...deps.getLoc(), ...prefs }))
    },
    onClose: () => {
      sidebar.setOpen(false)
      deps.onOpenChanged?.(false)
      const pk = deps.getProjectKey()
      if (pk) writeProjectSession(pk, { sidebarOpen: false })
    }
  })
  deps.sidebarSlotEl.replaceChildren(sidebar.element)
  return sidebar
}

export interface ManagedToolbarDeps {
  getEditorMode: () => EditorMode
  setEditorMode: (mode: EditorMode) => void
  setModeOnViews: (mode: EditorMode) => void
  setSuggestingMode: (next: boolean) => void
  setSpellcheckEnabled: (enabled: boolean) => void
  setSmartIndentEnabled?: (enabled: boolean) => void
  setQuietDiagnostics?: (quiet: boolean) => void
  runEditAction?: (action: EditAction) => void
  setDraftMode?: (enabled: boolean) => void
  togglePdf: () => void
  toggleFiles: () => void
  toggleReview: () => void
  toggleDiff: () => void
  toggleDiagnostics: () => void
  compileNow: () => void
  openPalette: () => void
  openShortcuts: () => void
  runFormat: (action: Parameters<typeof createToolbar>[0]['onFormat'] extends (a: infer A) => void ? A : never) => void
  insertSymbol: (cmd: string) => void
  insertTableSize: (rows: number, cols: number) => void
  saveActiveFile: () => void
  onCite: () => void
  onAskAgent: () => void
  onNewFromTemplate: () => void
  onExportBundle: () => void
  onToggleFocus: () => void
  onEditorZoomStep?: (direction: 1 | -1) => void
  onEditorZoomReset?: () => void
  onRunPreflight: () => void
  onCycleAgentEdits?: () => void
  onBudgetOverride: (ov: VenueBudgetOverride | null) => void
  getPrimaryText: () => string
  replacePrimaryBudgetComment: (nextText: string) => void
  setVenueOverride: (ov: VenueBudgetOverride | null) => void
  showToast: (msg: string, variant?: 'info' | 'success' | 'error') => void
  collabElement: HTMLElement
}

export function mountManagedToolbar(deps: ManagedToolbarDeps): ToolbarController {
  const tb = createToolbar({
    onModeChange: (mode) => {
      deps.setEditorMode(mode)
      deps.setModeOnViews(mode)
      tb.setMode(mode)
    },
    onSuggestingChange: deps.setSuggestingMode,
    onToggleSpellcheck: deps.setSpellcheckEnabled,
    onToggleSmartIndent: deps.setSmartIndentEnabled,
    onToggleQuietDiagnostics: deps.setQuietDiagnostics,
    onEditAction: deps.runEditAction,
    onToggleDraftMode: deps.setDraftMode,
    onTogglePdf: deps.togglePdf,
    onToggleFiles: deps.toggleFiles,
    onToggleReview: deps.toggleReview,
    onToggleDiff: deps.toggleDiff,
    onToggleDiagnostics: deps.toggleDiagnostics,
    onCompile: deps.compileNow,
    onOpenPalette: deps.openPalette,
    onOpenShortcuts: deps.openShortcuts,
    onFormat: deps.runFormat,
    onInsertSymbol: deps.insertSymbol,
    onInsertTableSize: deps.insertTableSize,
    onSave: deps.saveActiveFile,
    onCite: deps.onCite,
    onAskAgent: deps.onAskAgent,
    onNewFromTemplate: deps.onNewFromTemplate,
    onExportBundle: deps.onExportBundle,
    onToggleFocus: deps.onToggleFocus,
    onEditorZoomStep: deps.onEditorZoomStep,
    onEditorZoomReset: deps.onEditorZoomReset,
    onRunPreflight: deps.onRunPreflight,
    onCycleAgentEdits: deps.onCycleAgentEdits,
    onBudgetOverride: deps.onBudgetOverride,
    onInsertBudgetComment: (ov) => {
      const tag = `% !LUMEN budget = ${ov.limit} ${ov.unit}`
      const cur = deps.getPrimaryText()
      const next = /^\s*%\s*!\s*LUMEN\s+budget\s*=/m.test(cur)
        ? cur.replace(/^\s*%\s*!\s*LUMEN\s+budget\s*=.*$/m, tag)
        : `${tag}\n${cur}`
      deps.replacePrimaryBudgetComment(next)
      deps.setVenueOverride(ov)
      deps.showToast(uiText('budgetSaveInTex'), 'success')
    }
  })
  tb.setCollabElement(deps.collabElement)
  return tb
}

export function createWorkbenchDom() {
  const shellEl = document.createElement('div')
  shellEl.className = 'lt-app'
  const workbenchEl = document.createElement('div')
  workbenchEl.className = 'lt-workspace'
  const mainSplitEl = document.createElement('div')
  mainSplitEl.className = 'lt-main-split'
  const sidebarSlotEl = document.createElement('div')
  sidebarSlotEl.style.display = 'contents'
  const editorPaneEl = document.createElement('div')
  editorPaneEl.className = 'lt-editor-col'
  const secondaryBannerEl = document.createElement('div')
  secondaryBannerEl.className = 'lt-secondary-banner'
  secondaryBannerEl.hidden = true
  const editorHostEl = document.createElement('div')
  editorHostEl.className = 'lt-editor-host'
  const secondaryEditorHostEl = document.createElement('div')
  secondaryEditorHostEl.style.cssText = 'display:none;flex:1 1 0%;min-width:0;min-height:0;overflow:hidden;'
  secondaryEditorHostEl.hidden = true
  const primaryEditorHostEl = document.createElement('div')
  primaryEditorHostEl.style.cssText = 'display:flex;flex:1 1 0%;min-width:0;min-height:0;overflow:hidden;'
  const dividerEl = document.createElement('div')
  dividerEl.className = 'lt-split-divider'
  dividerEl.tabIndex = 0
  dividerEl.setAttribute('role', 'separator')
  dividerEl.setAttribute('aria-orientation', 'vertical')
  dividerEl.setAttribute('aria-label', uiText('resizePreview'))
  dividerEl.setAttribute('aria-valuemin', '22')
  dividerEl.setAttribute('aria-valuemax', '78')
  dividerEl.setAttribute('aria-valuenow', '50')
  const pdfSlotEl = document.createElement('div')
  pdfSlotEl.style.display = 'contents'
  const railSlotEl = document.createElement('div')
  railSlotEl.style.display = 'contents'
  const drawerSlotEl = document.createElement('div')
  drawerSlotEl.style.display = 'contents'
  const toastHostEl = document.createElement('div')
  toastHostEl.className = 'lt-toast-host'

  editorHostEl.append(primaryEditorHostEl, secondaryEditorHostEl, railSlotEl)
  editorPaneEl.append(secondaryBannerEl, editorHostEl)
  mainSplitEl.append(editorPaneEl, dividerEl, pdfSlotEl)
  workbenchEl.append(sidebarSlotEl, mainSplitEl, drawerSlotEl)
  return {
    shellEl,
    workbenchEl,
    mainSplitEl,
    sidebarSlotEl,
    editorPaneEl,
    editorHostEl,
    secondaryBannerEl,
    secondaryEditorHostEl,
    primaryEditorHostEl,
    dividerEl,
    pdfSlotEl,
    railSlotEl,
    drawerSlotEl,
    toastHostEl
  }
}

export function mountManagedPdfPane(deps: ManagedPdfPaneDeps): PdfPaneController {
  const projectKey = deps.getProjectKey()
  const savedSess = readProjectSession(projectKey)
  const pane = createPdfPane({
    initialReaderMode: savedSess.readerMode,
    initialLayoutMode: savedSess.layoutMode,
    initialZoomMode: savedSess.pdfZoom,
    suppressWelcome: Boolean(savedSess.hasBuiltPdf),
    initialResolvedTheme: deps.getResolvedTheme(),
    onInverseSync: deps.onInverseSync,
    onOpenDiagnostics: deps.onOpenDiagnostics,
    onReturnToLivePdf: deps.onReturnToLivePdf,
    onDownload: (bytes) => deps.onDownload(bytes),
    onOutlineJump: deps.onOutlineJump,
    onReaderModeChange: (mode) => {
      const pk = deps.getProjectKey()
      if (pk) writeProjectSession(pk, { readerMode: mode })
    },
    onLayoutModeChange: (mode) => {
      const pk = deps.getProjectKey()
      if (pk) writeProjectSession(pk, { layoutMode: mode })
    },
    onChange: () => {
      const pk = deps.getProjectKey()
      if (!pk) return
      const zm = pane.getZoomMode?.()
      const place = pane.getPlace()
      writeProjectSession(pk, {
        ...(zm !== undefined ? { pdfZoom: zm } : {}),
        ...(place ? { pdfPage: place.index + 1, pdfPlace: place } : {})
      })
    },
    onPresentBeamer: deps.onPresentBeamer,
    onWelcomeCompile: deps.onWelcomeCompile,
    onWelcomeToggleMode: deps.onWelcomeToggleMode,
    onWelcomeAskAgent: deps.onWelcomeAskAgent,
    onPauseAutoCompile: deps.onPauseAutoCompile,
    onConfigureSshCompile: deps.onConfigureSshCompile,
    onEnableRemoteCompile: deps.onEnableRemoteCompile
  })
  deps.pdfSlotEl.replaceChildren(pane.element)
  pane.setToolsFound?.(deps.getToolsFound())
  pane.setVisible(deps.isPdfVisible())
  void uiText
  return pane
}

export async function openBeamerPresenterWithPane(opts: {
  pane: PdfPaneController
  notes: ProjectData['beamerNotes']
  existing: BeamerPresenterController | null
}): Promise<BeamerPresenterController | null> {
  const totalSlides = opts.pane.getPageHeightsPt().length
  if (totalSlides <= 0) return opts.existing
  const presenter = opts.existing ?? (await import('../ui/beamer-presenter')).createBeamerPresenter()
  presenter.open({
    totalSlides,
    startSlide: (opts.pane.getPlace()?.index ?? 0) + 1,
    notes: opts.notes ?? [],
    renderSlide: async (slide, canvas, maxW, maxH) => {
      const crop = await opts.pane.renderCrop(slide, { x: 0, y: 0, w: maxW, h: maxH })
      if (crop) canvas.getContext('2d')?.drawImage(crop, 0, 0, canvas.width, canvas.height)
    }
  })
  return presenter
}

export function applyPersistedUiState(opts: {
  persisted: PersistedProjectSession
  fileSidebar: FileSidebarController
  pane: PdfPaneController
  setSpellcheck: (on: boolean) => void
  setSmartIndent?: (on: boolean) => void
  setQuietDiagnostics?: (on: boolean) => void
  setEditorMode?: (mode: EditorMode) => void
  setPdfVisible?: (visible: boolean) => void
  setSplitRatio?: (ratio: number) => void
  setReviewOpen?: (open: boolean) => void
}): void {
  if (typeof opts.persisted.sidebarOpen === 'boolean') opts.fileSidebar.setOpen(opts.persisted.sidebarOpen)
  if (opts.persisted.sidebarTab) opts.fileSidebar.setActiveTab?.(opts.persisted.sidebarTab)
  if (typeof opts.persisted.spellcheck === 'boolean') opts.setSpellcheck(opts.persisted.spellcheck)
  if (typeof opts.persisted.smartIndent === 'boolean') opts.setSmartIndent?.(opts.persisted.smartIndent)
  if (typeof opts.persisted.quietDiagnostics === 'boolean') opts.setQuietDiagnostics?.(opts.persisted.quietDiagnostics)
  if (opts.persisted.editorMode === 'visual' || opts.persisted.editorMode === 'code') {
    opts.setEditorMode?.(opts.persisted.editorMode)
  }
  if (typeof opts.persisted.splitRatio === 'number' && Number.isFinite(opts.persisted.splitRatio)) {
    opts.setSplitRatio?.(opts.persisted.splitRatio)
  }
  if (typeof opts.persisted.pdfVisible === 'boolean') {
    opts.setPdfVisible?.(opts.persisted.pdfVisible)
  }
  if (typeof opts.persisted.reviewOpen === 'boolean') {
    opts.setReviewOpen?.(opts.persisted.reviewOpen)
  }
  if (opts.persisted.readerMode) opts.pane.setReaderMode(opts.persisted.readerMode)
  if (opts.persisted.layoutMode) opts.pane.setLayoutMode?.(opts.persisted.layoutMode)
  if (opts.persisted.pdfZoom !== undefined) opts.pane.setZoomMode?.(opts.persisted.pdfZoom)
  if (opts.persisted.hasBuiltPdf) opts.pane.setSuppressWelcome?.(true)
  if (opts.persisted.pdfPlace) {
    opts.pane.setPlace(opts.persisted.pdfPlace)
  } else if (typeof opts.persisted.pdfPage === 'number' && opts.persisted.pdfPage > 1) {
    opts.pane.setPlace({ index: Math.max(0, Math.round(opts.persisted.pdfPage) - 1), fraction: 0, left: 0, zoom: 'fit' })
  }
}

export function bindHostLifecycleListeners(opts: {
  onTheme: (scheme: 'light' | 'dark') => void
  onSettingsChanged: (key?: string) => void
  onTypographyChanged?: () => void
  onEditorZoomStorageChanged?: () => void
  onFlush?: () => Promise<void> | void
  onBuildChanged?: (snapshot: BuildSnapshot) => void
  onReviewChanged: (ev: PluginPanelEvents['review.changed']) => void
  onCollabChanged?: (status: CollabStatus) => void
  onAgentEdited?: (ev: PluginPanelEvents['agent.edited']) => void
  onResultsChanged?: (ev: PluginPanelEvents['results.changed']) => void
  onVisibilityChange?: (visible: boolean) => void
  onWindowFocusOrVisible?: () => void
  onLocaleRefreshed: () => void
}): () => void {
  const disposables: Array<{ dispose(): void }> = []
  if (typeof orca !== 'undefined') {
    if (typeof orca.on === 'function') {
      disposables.push(
        orca.on('theme', (ev) => {
          const scheme = typeof ev === 'string' ? ev : ev?.colorScheme
          if (scheme === 'light' || scheme === 'dark') opts.onTheme(scheme)
        }),
        orca.on('editor.typography.changed', (typo) => {
          if (typo) {
            applyTypography({
              fontSize: typo.fontSize,
              lineHeight: typo.lineHeight,
              fontFamily: typo.cssFontFamily || typo.fontFamily
            })
            opts.onTypographyChanged?.()
          }
        })
      )
      if (opts.onFlush) {
        const flushFn = opts.onFlush
        disposables.push(orca.on('editor.flush', () => flushFn()))
      }
    }
    if (typeof orca.settings?.onDidChange === 'function') {
      disposables.push(orca.settings.onDidChange((ev) => opts.onSettingsChanged(ev?.key)))
    }
    if (opts.onEditorZoomStorageChanged && typeof orca.storage?.onDidChange === 'function') {
      const zoomChanged = opts.onEditorZoomStorageChanged
      disposables.push(
        orca.storage.onDidChange((ev) => {
          if (ev?.key === EDITOR_ZOOM_PREF_KEY) zoomChanged()
        })
      )
    }
    if (typeof orca.plugin?.on === 'function') {
      if (opts.onBuildChanged) {
        const fn = opts.onBuildChanged
        disposables.push(orca.plugin.on('build.changed', (snap) => fn(snap)))
      }
      disposables.push(
        orca.plugin.on('review.changed', (ev) => opts.onReviewChanged(ev))
      )
      if (opts.onCollabChanged) {
        const fn = opts.onCollabChanged
        disposables.push(orca.plugin.on('collab.changed', (st) => fn(st)))
      }
      if (opts.onAgentEdited) {
        const fn = opts.onAgentEdited
        disposables.push(orca.plugin.on('agent.edited', (ev) => fn(ev)))
      }
      if (opts.onResultsChanged) {
        const fn = opts.onResultsChanged
        disposables.push(orca.plugin.on('results.changed', (ev) => fn(ev)))
      }
    }
  }
  const localeUnsub = onLocaleChange(() => opts.onLocaleRefreshed())
  const onFocus = () => {
    if (document.visibilityState !== 'hidden') {
      checkAndRefreshLocale()
      opts.onWindowFocusOrVisible?.()
    }
  }
  const onVisibilityChange = () => {
    const visible = document.visibilityState !== 'hidden'
    if (visible) checkAndRefreshLocale()
    opts.onVisibilityChange?.(visible)
    if (visible) opts.onWindowFocusOrVisible?.()
  }
  window.addEventListener('focus', onFocus)
  document.addEventListener('visibilitychange', onVisibilityChange)
  return () => {
    for (const d of disposables) {
      try {
        d.dispose()
      } catch {
        // Ignore disposal error on shutdown
      }
    }
    localeUnsub()
    window.removeEventListener('focus', onFocus)
    document.removeEventListener('visibilitychange', onVisibilityChange)
  }
}

export interface HostSyncedSettings {
  spellcheck: boolean
  reviewAuthor: string
  agentEditLens: boolean
  layoutDiffFlash: boolean
  draftMode: boolean
  autoOpenErrorsDrawer: boolean
  citeFormatSettings: CiteFormatSettings
}

export async function syncHostTypographyAndSpellcheck(
  onSpellcheck: (enabled: boolean) => void,
  onSettings?: (settings: HostSyncedSettings) => void,
  onTypographyChanged?: () => void
): Promise<void> {
  if (typeof orca === 'undefined') return
  try {
    if (orca.host?.has?.('editor.readTypography')) {
      const typo = await orca.host.call('editor.readTypography').catch(() => null)
      if (typo) {
        applyTypography({
          fontSize: typo.fontSize,
          lineHeight: typo.lineHeight,
          fontFamily: typo.cssFontFamily || typo.fontFamily
        })
        onTypographyChanged?.()
      }
    }
    const allSettings = (await orca.settings?.get?.().catch(() => null)) as Record<string, unknown> | null
    const spellcheck = allSettings && typeof allSettings.spellcheck === 'boolean' ? allSettings.spellcheck : true
    const reviewAuthor =
      allSettings && typeof allSettings.reviewAuthor === 'string' && allSettings.reviewAuthor.trim()
        ? allSettings.reviewAuthor.trim()
        : 'Author'
    const agentEditLens = allSettings && typeof allSettings.agentEditLens === 'boolean' ? allSettings.agentEditLens : true
    const layoutDiffFlash =
      allSettings && typeof allSettings.layoutDiffFlash === 'boolean' ? allSettings.layoutDiffFlash : true
    const draftMode = allSettings && typeof allSettings.draftMode === 'boolean' ? allSettings.draftMode : false
    const autoOpenErrorsDrawer =
      allSettings && typeof allSettings.autoOpenErrorsDrawer === 'boolean' ? allSettings.autoOpenErrorsDrawer : false
    const citeFormatSettings = normalizeCiteFormatSettings(allSettings)
    onSpellcheck(spellcheck)
    onSettings?.({
      spellcheck,
      reviewAuthor,
      agentEditLens,
      layoutDiffFlash,
      draftMode,
      autoOpenErrorsDrawer,
      citeFormatSettings
    })
  } catch {
    // Ignore settings errors in harnesses
  }
}

export function createSplitLayoutController(deps: SplitLayoutDeps): SplitLayoutController {
  let preferredMode: Mode = readModePref()
  let pdfVisible = readPdfVisiblePref()
  let splitRatio = readSplitRatio()
  let focusActive = false

  if (deps.dividerEl.tabIndex < 0) deps.dividerEl.tabIndex = 0
  if (!deps.dividerEl.hasAttribute('aria-label')) {
    deps.dividerEl.setAttribute('aria-label', uiText('resizePreview'))
  }
  deps.dividerEl.setAttribute('aria-valuemin', '22')
  deps.dividerEl.setAttribute('aria-valuemax', '78')

  function applySplitLayout(): void {
    const showPdf = pdfVisible && (preferredMode === 'split' || preferredMode === 'pdf')
    const showEditor = preferredMode !== 'pdf' || !pdfVisible

    deps.editorPaneEl.hidden = !showEditor
    deps.pdfSlotEl.hidden = !showPdf
    deps.dividerEl.hidden = !(showEditor && showPdf)

    const pdfPane = deps.getPdfPane()
    pdfPane?.setVisible(showPdf)

    const availW = deps.workbenchEl.clientWidth || 0
    const availH = deps.workbenchEl.clientHeight || 0
    const narrow = window.innerWidth < 760 || (availW > 0 && availW < 430)
    deps.workbenchEl.classList.toggle('is-narrow', narrow)
    deps.workbenchEl.classList.toggle('is-pdf-hidden', !showPdf)
    deps.workbenchEl.classList.toggle('is-editor-only', showEditor && !showPdf)
    deps.workbenchEl.classList.toggle('is-pdf-only', showPdf && !showEditor)
    deps.dividerEl.setAttribute('aria-orientation', narrow ? 'horizontal' : 'vertical')

    let effectiveRatio = splitRatio
    if (showEditor && showPdf) {
      if (!narrow && availW > 0) {
        const minRatio = Math.max(0.22, 140 / availW)
        const maxRatio = Math.min(0.78, Math.max(minRatio, (availW - 165) / availW))
        effectiveRatio = Math.max(minRatio, Math.min(maxRatio, splitRatio))
      } else if (narrow && availH > 0) {
        const minRatio = Math.max(0.22, 100 / availH)
        const maxRatio = Math.min(0.78, Math.max(minRatio, (availH - 105) / availH))
        effectiveRatio = Math.max(minRatio, Math.min(maxRatio, splitRatio))
      }
    }
    deps.dividerEl.setAttribute('aria-valuenow', String(Math.round(effectiveRatio * 100)))

    if (showEditor && showPdf) {
      const pct = Math.round(effectiveRatio * 1000) / 10
      deps.editorPaneEl.style.flex = `0 0 ${pct}%`
      if (pdfPane) pdfPane.element.style.flex = '1 1 0%'
    } else {
      deps.editorPaneEl.style.flex = ''
      if (pdfPane) pdfPane.element.style.flex = showPdf ? '1 1 0%' : ''
    }
  }

  let dragging = false
  let pointerId = -1

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || deps.dividerEl.hidden) return
    dragging = true
    pointerId = e.pointerId
    try {
      deps.dividerEl.setPointerCapture(pointerId)
    } catch {
      // Ignore in synthetic test environments
    }
    deps.dividerEl.classList.add('is-dragging')
    document.body.classList.add('lt-resizing')
    e.preventDefault()
  }

  const onPointerMove = (e: PointerEvent) => {
    if (!dragging) return
    const rect = deps.workbenchEl.getBoundingClientRect()
    const isNarrow = deps.workbenchEl.classList.contains('is-narrow')
    if (isNarrow) {
      if (rect.height <= 0) return
      const next = Math.max(0.22, Math.min(0.78, (e.clientY - rect.top) / rect.height))
      splitRatio = next
      writeSplitRatio(next)
      applySplitLayout()
      return
    }
    if (rect.width <= 0) return
    const next = Math.max(0.22, Math.min(0.78, (e.clientX - rect.left) / rect.width))
    splitRatio = next
    writeSplitRatio(next)
    applySplitLayout()
  }

  const stopDrag = () => {
    if (!dragging) return
    if (dragging) {
      deps.onSplitRatioChanged?.(splitRatio)
    }
    dragging = false
    if (pointerId >= 0) {
      try {
        deps.dividerEl.releasePointerCapture(pointerId)
      } catch {
        // Ignore
      }
      pointerId = -1
    }
    deps.dividerEl.classList.remove('is-dragging')
    document.body.classList.remove('lt-resizing')
  }

  const onDividerKeyDown = (e: KeyboardEvent) => {
    if (deps.dividerEl.hidden) return
    const step = e.shiftKey ? 0.08 : 0.02
    let next: number | null = null
    if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      next = Math.max(0.22, splitRatio - step)
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      next = Math.min(0.78, splitRatio + step)
    } else if (e.key === 'Home') {
      next = 0.22
    } else if (e.key === 'End') {
      next = 0.78
    }
    if (next !== null) {
      e.preventDefault()
      splitRatio = next
      writeSplitRatio(next)
      applySplitLayout()
      deps.onSplitRatioChanged?.(next)
    }
  }

  const onDividerDblClick = () => {
    if (deps.dividerEl.hidden) return
    splitRatio = 0.5
    writeSplitRatio(0.5)
    applySplitLayout()
    deps.onSplitRatioChanged?.(0.5)
  }

  const onResize = () => applySplitLayout()

  let workspaceObserver: ResizeObserver | null = null
  let lastObservedWorkspaceW = -1
  if (typeof ResizeObserver !== 'undefined' && deps.workbenchEl.parentElement) {
    workspaceObserver = new ResizeObserver(() => {
      const curW = deps.workbenchEl.clientWidth
      if (curW !== lastObservedWorkspaceW) {
        lastObservedWorkspaceW = curW
        applySplitLayout()
      }
    })
    workspaceObserver.observe(deps.workbenchEl)
  }

  deps.dividerEl.addEventListener('pointerdown', onPointerDown)
  deps.dividerEl.addEventListener('keydown', onDividerKeyDown)
  deps.dividerEl.addEventListener('dblclick', onDividerDblClick)
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', stopDrag)
  window.addEventListener('pointercancel', stopDrag)
  window.addEventListener('blur', stopDrag)
  window.addEventListener('resize', onResize)

  applySplitLayout()

  return {
    getMode: () => preferredMode,
    isPdfVisible: () => pdfVisible,
    getSplitRatio: () => splitRatio,
    setSplitRatio(ratio: number, opts?: { persist?: boolean }) {
      const clamped = Math.max(0.22, Math.min(0.78, ratio))
      splitRatio = clamped
      if (opts?.persist !== false) {
        writeSplitRatio(clamped)
        deps.onSplitRatioChanged?.(clamped)
      }
      applySplitLayout()
    },
    setPreferredMode(mode: Mode) {
      preferredMode = mode
      writeModePref(mode)
      if ((mode === 'split' || mode === 'pdf') && !pdfVisible) {
        pdfVisible = true
        writePdfVisiblePref(true)
        deps.onPdfVisibleChanged?.(true)
      }
      applySplitLayout()
      deps.onModeChanged?.(mode)
    },
    setPdfPaneVisible(visible: boolean, opts?: { persist?: boolean }) {
      pdfVisible = visible
      if (opts?.persist !== false) writePdfVisiblePref(visible)
      if (visible && preferredMode === 'editor') {
        preferredMode = 'split'
        if (opts?.persist !== false) writeModePref('split')
      }
      applySplitLayout()
      if (opts?.persist !== false) deps.onPdfVisibleChanged?.(visible)
    },
    toggleEditorMode() {
      if (!pdfVisible || preferredMode === 'editor') {
        preferredMode = 'split'
        pdfVisible = true
        writeModePref('split')
        writePdfVisiblePref(true)
      } else {
        preferredMode = 'editor'
        writeModePref('editor')
      }
      applySplitLayout()
      deps.onModeChanged?.(preferredMode)
      deps.onPdfVisibleChanged?.(pdfVisible)
    },
    applySplitLayout,
    setFocusModeVisual(active: boolean) {
      focusActive = active
      deps.appEl.classList.toggle('lt-focus', focusActive)
      deps.onFocusModeChanged?.(focusActive)
    },
    destroy() {
      stopDrag()
      workspaceObserver?.disconnect()
      workspaceObserver = null
      deps.dividerEl.removeEventListener('pointerdown', onPointerDown)
      deps.dividerEl.removeEventListener('keydown', onDividerKeyDown)
      deps.dividerEl.removeEventListener('dblclick', onDividerDblClick)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', stopDrag)
      window.removeEventListener('pointercancel', stopDrag)
      window.removeEventListener('blur', stopDrag)
      window.removeEventListener('resize', onResize)
    }
  }
}
