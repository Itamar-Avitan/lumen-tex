// Collapsible pdf.js viewer pane with lazy page rendering, selectable textLayer, in-PDF search,
// zoom/page controls, SyncTeX forward reveal & inverse double-click, Stale PDF dimming, Visual Diff banner,
// Reader Modes (Auto/Paper/Sepia/Night/Smart-Dark), PDF Peek cropping, Preflight PDF inspection,
// Layout Diff Flash, Section Heatmap outline, Beamer slide strip, LRU canvas eviction, and First-Run Welcome Card.
import type * as PdfJsType from 'pdfjs-dist'
import { uiPlural, uiText } from '../i18n/index'
import { diffLines } from '../merge'
import type { LabelEntry, OutlineEntry } from '../protocol'
import { formatShortcut } from '../shortcuts'
import { createIcon } from './icons'
import { getPortalRoot, notifyFloatingPopupOpened, positionAnchoredPopup, unregisterFloatingPopup } from './portal'

let pdfjsPromise: Promise<typeof PdfJsType> | null = null

async function getPdfJs(): Promise<typeof PdfJsType> {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const base = import.meta.url.includes('/chunks/')
        ? new URL('../vendor/pdfjs/', import.meta.url)
        : new URL('./vendor/pdfjs/', import.meta.url)
      const modUrl = new URL('pdf.min.mjs', base).href
      const workerUrl = new URL('pdf.worker.min.mjs', base).href
      const mod = (await import(modUrl)) as typeof PdfJsType
      mod.GlobalWorkerOptions.workerSrc = workerUrl
      return mod
    })()
  }
  return pdfjsPromise
}

const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4]
const PAGE_GAP = 10
const MAX_HITS = 5000
const MAX_CROP_CACHE = 40
const MAX_CROP_CACHE_PIXELS = 8_388_608
const MAX_CANVAS_PIXELS = 4_194_304 // ~16 MB RGBA ceiling per rendered page canvas
const PAGE_KEEP_RADIUS = 2 // keep visible +/- 2 pages rendered
const MAX_BEAMER_THUMBS = 24
const WELCOME_DISMISSED_KEY = 'lumen-tex:welcome-dismissed'
const SMART_DARK_COLORS = { background: '#181a1f', foreground: '#e6edf3' }

export type PdfReaderMode = 'auto' | 'paper' | 'sepia' | 'night' | 'smart-dark'
export type EffectivePdfReaderMode = 'paper' | 'sepia' | 'night' | 'smart-dark'
export type PdfLayoutMode = 'single' | 'two-up'
export type PdfZoomMode = 'fit-width' | 'fit-page' | 'custom'

const READER_MODE_ORDER: readonly PdfReaderMode[] = ['auto', 'paper', 'sepia', 'night', 'smart-dark']

export interface OutlineHeatmapMeta {
  pageStart?: number | null
  pageEnd?: number | null
  comments?: number
  issues?: number
  todos?: number
  agentEdits?: number
}

export interface PreflightPdfResult {
  doubleQuestionHits: Array<{ page: number; snippet: string }>
  metadataAuthor: string | null
  metadataCreator: string | null
}

export interface FloatMoveSummary {
  name: string
  fromPage: string
  toPage: string
}

export interface PdfPlace {
  index: number
  fraction: number
  left: number
  zoom: 'fit' | number
}

export interface PdfPaneOptions {
  onInverseSync?: (point: { page: number; x: number; y: number }) => void
  onOpenDiagnostics?: () => void
  onReturnToLivePdf?: () => void
  onDownload?: (bytes: Uint8Array, isDiff: boolean) => void
  onOpenExternalUrl?: (url: string) => void
  onOutlineJump?: (entry: OutlineEntry) => void
  onChange?: () => void
  initialReaderMode?: PdfReaderMode
  initialResolvedTheme?: 'light' | 'dark'
  onReaderModeChange?: (mode: PdfReaderMode) => void
  onPinOutline?: () => void
  onPresentBeamer?: (page: number) => void
  onFloatMoved?: (moves: FloatMoveSummary[]) => void
  layoutDiffFlashEnabled?: boolean
  onWelcomeCompile?: () => void
  onWelcomeToggleMode?: () => void
  onWelcomeAskAgent?: () => void
  onPauseAutoCompile?: () => void
  onConfigureSshCompile?: () => void
  onEnableRemoteCompile?: () => Promise<void> | void
  initialLayoutMode?: PdfLayoutMode
  initialZoomMode?: PdfZoomMode
  suppressWelcome?: boolean
  onLayoutModeChange?: (mode: PdfLayoutMode) => void
}

export interface PdfPaneController {
  element: HTMLElement
  showLivePdf(bytes: Uint8Array, rev?: number): Promise<void>
  showDiffPdf(bytes: Uint8Array, info: { baseRev: string; targetRev: string }): Promise<void>
  clearDiffBanner(): void
  isShowingDiff(): boolean
  setStale(stale: boolean, errorCount?: number): void
  setVisible(visible: boolean): void
  isVisible(): boolean
  setEmpty(title: string, subtitle?: string): void
  setSuppressWelcome?(suppress: boolean): void
  setRemoteCompileDisabled?(disabled: boolean, detail?: string): void
  setDetectedEngineInfo(info: string): void
  setToolsFound?(found: boolean): void
  showToast(
    message: string,
    variant?: 'info' | 'success' | 'error',
    opts?: { actionLabel?: string; onAction?: () => void }
  ): void
  reveal(pageNumber: number, boxes: Array<{ x: number; y: number; w: number; h: number }>): void
  setOutline(
    entries: OutlineEntry[],
    activeRel?: string,
    heatmapByKey?: ReadonlyMap<string, OutlineHeatmapMeta> | Record<string, OutlineHeatmapMeta>
  ): void
  setOutlineHeatmap(
    heatmapByKey: ReadonlyMap<string, OutlineHeatmapMeta> | Record<string, OutlineHeatmapMeta>
  ): void
  setWordCount(words: number): void
  setReaderMode(mode: PdfReaderMode, opts?: { notify?: boolean }): void
  getReaderMode(): PdfReaderMode
  setLayoutMode?(mode: PdfLayoutMode, opts?: { notify?: boolean }): void
  getLayoutMode?(): PdfLayoutMode
  setZoomMode?(mode: PdfZoomMode): void
  getZoomMode?(): PdfZoomMode
  setResolvedTheme(theme: 'light' | 'dark'): void
  setLayoutDiffFlashEnabled(enabled: boolean): void
  setLabelsForDiff(labels: readonly LabelEntry[]): FloatMoveSummary[]
  setDocumentClass(documentClass: string | null): void
  renderCrop(
    page: number,
    rect: { x: number; y: number; w: number; h: number },
    scale?: number,
    cacheKey?: string
  ): Promise<HTMLCanvasElement | null>
  getPageHeightsPt(): number[]
  getBuildRev(): number
  inspectPreflight(): Promise<PreflightPdfResult>
  openFind(): void
  closeFind(): void
  setZoom(zoom: 'fit' | 'fit-page' | number): void
  stepZoom(direction: 1 | -1): void
  resetView(): void
  goToPage(pageNumber: number): void
  getPlace(): PdfPlace | null
  setPlace(place: PdfPlace | null): void
  hasDocument(): boolean
  hasFocus(): boolean
  getBytes(): Uint8Array | null
  refreshLocale?(): void
  destroy(): void
}

interface PageRecord {
  index: number
  el: HTMLDivElement
  pdfPage: PdfJsType.PDFPageProxy | null
  pagePromise: Promise<PdfJsType.PDFPageProxy | null> | null
  baseWidth: number
  baseHeight: number
  canvas: HTMLCanvasElement | null
  textLayer: HTMLDivElement | null
  scale: number
  rendered: number
  renderedSmartDark: boolean
  task: PdfJsType.RenderTask | null
}

interface FindTextEntry {
  text: string
  from: Array<[number, number] | null>
  items: Array<{ str?: string; hasEOL?: boolean; transform: number[]; width: number; height?: number }>
  viewport: PdfJsType.PageViewport
}

export function outlineHeatmapKey(entry: Pick<OutlineEntry, 'file' | 'rel' | 'line' | 'title'>): string {
  return `${entry.rel ?? entry.file}:${entry.line}:${entry.title}`
}

function readerModeLabel(mode: PdfReaderMode): string {
  switch (mode) {
    case 'auto':
      return uiText('pdfModeAuto')
    case 'paper':
      return uiText('pdfModePaper')
    case 'sepia':
      return uiText('pdfModeSepia')
    case 'night':
      return uiText('pdfModeNight')
    case 'smart-dark':
      return uiText('pdfModeSmartDark')
  }
}

function cloneCanvas(source: HTMLCanvasElement): HTMLCanvasElement {
  const copy = document.createElement('canvas')
  copy.width = source.width
  copy.height = source.height
  copy.style.width = source.style.width
  copy.style.height = source.style.height
  const ctx = copy.getContext('2d')
  if (ctx) ctx.drawImage(source, 0, 0)
  return copy
}

function normalizeHeatmapMap(
  input?: ReadonlyMap<string, OutlineHeatmapMeta> | Record<string, OutlineHeatmapMeta>
): Map<string, OutlineHeatmapMeta> {
  if (!input) return new Map()
  if (input instanceof Map) return new Map(input)
  return new Map(Object.entries(input))
}

async function extractTextLines(pdfPage: PdfJsType.PDFPageProxy): Promise<string[]> {
  let items: Array<{ str?: string; hasEOL?: boolean; transform?: number[] }> = []
  try {
    const content = await pdfPage.getTextContent()
    items = content.items as typeof items
  } catch {
    return []
  }
  const lines: string[] = []
  let current = ''
  let lastY: number | null = null
  for (const item of items) {
    const str = typeof item.str === 'string' ? item.str : ''
    const y = Array.isArray(item.transform) && typeof item.transform[5] === 'number' ? item.transform[5] : null
    if (lastY !== null && y !== null && Math.abs(y - lastY) > 4 && current.trim()) {
      lines.push(current.replace(/\s+/g, ' ').trim())
      current = ''
    }
    if (str) {
      if (current && !current.endsWith(' ') && !str.startsWith(' ')) current += ' '
      current += str
    }
    if (y !== null) lastY = y
    if (item.hasEOL && current.trim()) {
      lines.push(current.replace(/\s+/g, ' ').trim())
      current = ''
    }
  }
  if (current.trim()) lines.push(current.replace(/\s+/g, ' ').trim())
  return lines
}

function pulseChangedTextLayer(page: PageRecord, changedLineTexts: ReadonlySet<string>): void {
  if (!page.textLayer || changedLineTexts.size === 0) return
  const spans = page.textLayer.querySelectorAll<HTMLElement>('span')
  const matched: HTMLElement[] = []
  const targets = [...changedLineTexts].filter((t) => t.length >= 2)
  for (const span of spans) {
    const txt = (span.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (!txt) continue
    if (changedLineTexts.has(txt) || targets.some((line) => line.includes(txt) || txt.includes(line))) {
      span.classList.add('lt-layout-flash')
      matched.push(span)
    }
  }
  if (matched.length > 0) {
    setTimeout(() => {
      for (const el of matched) el.classList.remove('lt-layout-flash')
    }, 1500)
  }
}

function readWelcomeDismissed(): boolean {
  try {
    return localStorage.getItem(WELCOME_DISMISSED_KEY) === '1'
  } catch {
    return false
  }
}

function writeWelcomeDismissed(val: boolean): void {
  try {
    if (val) localStorage.setItem(WELCOME_DISMISSED_KEY, '1')
    else localStorage.removeItem(WELCOME_DISMISSED_KEY)
  } catch {
    // Ignore
  }
}

export function createPdfPane(options: PdfPaneOptions = {}): PdfPaneController {
  const root = document.createElement('section')
  root.className = 'lt-pdf-pane'
  root.setAttribute('aria-label', uiText('pdfPane'))

  // ---- Header controls
  const header = document.createElement('div')
  header.className = 'lt-pdf-header'

  const pageBox = document.createElement('span')
  pageBox.className = 'lt-pdf-page-box'
  pageBox.hidden = true
  const pageInput = document.createElement('input')
  pageInput.type = 'text'
  pageInput.inputMode = 'numeric'
  pageInput.className = 'lt-pdf-page-input'
  pageInput.setAttribute('aria-label', uiText('pdfPageNumberAria'))
  pageInput.title = uiText('pdfPageNumberTitle')
  const pageCount = document.createElement('span')
  pageCount.className = 'lt-pdf-page-count'
  pageBox.append(pageInput, pageCount)

  const zoomOutBtn = document.createElement('button')
  zoomOutBtn.type = 'button'
  zoomOutBtn.className = 'lt-icon-btn'
  zoomOutBtn.title = uiText('pdfZoomOut')
  zoomOutBtn.setAttribute('aria-label', uiText('pdfZoomOut'))
  zoomOutBtn.append(createIcon('zoomOut'))

  const zoomLabelBtn = document.createElement('button')
  zoomLabelBtn.type = 'button'
  zoomLabelBtn.className = 'lt-btn lt-zoom-btn'
  zoomLabelBtn.title = uiText('pdfZoomFitWidth')
  zoomLabelBtn.textContent = uiText('pdfZoomFitWidth')

  const zoomInBtn = document.createElement('button')
  zoomInBtn.type = 'button'
  zoomInBtn.className = 'lt-icon-btn'
  zoomInBtn.title = uiText('pdfZoomIn')
  zoomInBtn.setAttribute('aria-label', uiText('pdfZoomIn'))
  zoomInBtn.append(createIcon('zoomIn'))

  const fitPageBtn = document.createElement('button')
  fitPageBtn.type = 'button'
  fitPageBtn.className = 'lt-icon-btn lt-pdf-secondary'
  fitPageBtn.title = uiText('pdfFitPage')
  fitPageBtn.setAttribute('aria-label', uiText('pdfFitPage'))
  fitPageBtn.setAttribute('aria-pressed', 'false')
  fitPageBtn.append(createIcon('fitPage'))

  const twoUpBtn = document.createElement('button')
  twoUpBtn.type = 'button'
  twoUpBtn.className = 'lt-icon-btn lt-pdf-secondary'
  twoUpBtn.title = uiText('pdfTwoUp')
  twoUpBtn.setAttribute('aria-label', uiText('pdfTwoUp'))
  twoUpBtn.setAttribute('aria-pressed', 'false')
  twoUpBtn.append(createIcon('columns2'))

  const homeBtn = document.createElement('button')
  homeBtn.type = 'button'
  homeBtn.className = 'lt-icon-btn lt-pdf-home-btn lt-pdf-secondary'
  homeBtn.title = uiText('pdfResetView')
  homeBtn.setAttribute('aria-label', uiText('pdfResetView'))
  homeBtn.append(createIcon('home'))

  const spacer = document.createElement('span')
  spacer.className = 'lt-spacer'

  const wordsSpan = document.createElement('span')
  wordsSpan.className = 'lt-muted lt-words'
  wordsSpan.hidden = true

  const presentBtn = document.createElement('button')
  presentBtn.type = 'button'
  presentBtn.className = 'lt-btn lt-btn-sm lt-beamer-present-btn lt-pdf-secondary'
  presentBtn.hidden = true
  presentBtn.title = `${uiText('beamerPresent')} (P)`
  const presentText = document.createTextNode(uiText('beamerPresent'))
  presentBtn.append(createIcon('slides'), presentText)

  const readerModeBtn = document.createElement('button')
  readerModeBtn.type = 'button'
  readerModeBtn.className = 'lt-btn lt-btn-sm lt-pdf-mode-btn lt-pdf-secondary'
  const readerModeLabelEl = document.createElement('span')
  readerModeBtn.append(createIcon('sunMoon'), readerModeLabelEl)

  const outlineBtn = document.createElement('button')
  outlineBtn.type = 'button'
  outlineBtn.className = 'lt-icon-btn lt-pdf-secondary'
  outlineBtn.title = uiText('pdfOutlineTitle')
  outlineBtn.setAttribute('aria-label', uiText('pdfOutlineAria'))
  outlineBtn.setAttribute('aria-expanded', 'false')
  outlineBtn.append(createIcon('section'))

  const findBtn = document.createElement('button')
  findBtn.type = 'button'
  findBtn.className = 'lt-icon-btn lt-pdf-secondary'
  findBtn.title = uiText('pdfSearch')
  findBtn.setAttribute('aria-label', uiText('pdfSearch'))
  findBtn.setAttribute('aria-expanded', 'false')
  findBtn.append(createIcon('search'))

  const downloadBtn = document.createElement('button')
  downloadBtn.type = 'button'
  downloadBtn.className = 'lt-icon-btn lt-pdf-secondary'
  downloadBtn.title = uiText('pdfSaveAsTitle')
  downloadBtn.setAttribute('aria-label', uiText('pdfSaveAsAria'))
  downloadBtn.disabled = true
  downloadBtn.append(createIcon('download'))

  const pdfMoreBtn = document.createElement('button')
  pdfMoreBtn.type = 'button'
  pdfMoreBtn.className = 'lt-icon-btn lt-pdf-more-btn'
  pdfMoreBtn.title = uiText('moreActions')
  pdfMoreBtn.setAttribute('aria-label', uiText('moreActions'))
  pdfMoreBtn.setAttribute('aria-haspopup', 'menu')
  pdfMoreBtn.setAttribute('aria-expanded', 'false')
  pdfMoreBtn.append(createIcon('more'))

  const pdfOverflowMenu = document.createElement('div')
  pdfOverflowMenu.className = 'lt-pdf-overflow-menu lt-insert-menu lt-portal-popup'
  pdfOverflowMenu.setAttribute('role', 'menu')
  pdfOverflowMenu.hidden = true

  header.append(
    pageBox,
    zoomOutBtn,
    zoomLabelBtn,
    zoomInBtn,
    fitPageBtn,
    twoUpBtn,
    homeBtn,
    spacer,
    wordsSpan,
    presentBtn,
    readerModeBtn,
    outlineBtn,
    findBtn,
    downloadBtn,
    pdfMoreBtn
  )

  // ---- Outline popover
  const outlinePopover = document.createElement('div')
  outlinePopover.className = 'lt-popover lt-outline-popover'
  outlinePopover.setAttribute('role', 'menu')
  outlinePopover.hidden = true

  // ---- Stale PDF banner
  const staleBanner = document.createElement('div')
  staleBanner.className = 'lt-pdf-banner lt-pdf-banner-stale'
  staleBanner.setAttribute('role', 'status')
  staleBanner.hidden = true
  const staleText = document.createElement('span')
  staleText.className = 'lt-pdf-banner-text'
  staleText.textContent = uiText('stalePdfBanner')
  const staleErrorsBtn = document.createElement('button')
  staleErrorsBtn.type = 'button'
  staleErrorsBtn.className = 'lt-btn lt-btn-sm'
  staleErrorsBtn.textContent = uiText('openErrorsDrawer')
  staleErrorsBtn.addEventListener('click', () => options.onOpenDiagnostics?.())
  staleBanner.append(createIcon('errors'), staleText, staleErrorsBtn)

  // ---- Visual Diff banner
  const diffBanner = document.createElement('div')
  diffBanner.className = 'lt-pdf-banner lt-pdf-banner-diff'
  diffBanner.setAttribute('role', 'status')
  diffBanner.hidden = true
  const diffText = document.createElement('span')
  diffText.className = 'lt-pdf-banner-text'
  const returnLiveBtn = document.createElement('button')
  returnLiveBtn.type = 'button'
  returnLiveBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
  returnLiveBtn.textContent = uiText('returnToLivePdf')
  returnLiveBtn.addEventListener('click', () => {
    clearDiffBanner()
    options.onReturnToLivePdf?.()
  })
  diffBanner.append(createIcon('diff'), diffText, returnLiveBtn)

  // ---- Find bar
  const findBar = document.createElement('div')
  findBar.className = 'lt-findbar'
  findBar.setAttribute('role', 'search')
  findBar.hidden = true
  const findInput = document.createElement('input')
  findInput.type = 'search'
  findInput.placeholder = `${uiText('pdfSearch')}…`
  findInput.setAttribute('aria-label', uiText('pdfSearch'))
  findInput.spellcheck = false
  findInput.autocomplete = 'off'
  const findCount = document.createElement('span')
  findCount.className = 'lt-muted lt-find-count'
  findCount.setAttribute('aria-live', 'polite')
  const findPrev = document.createElement('button')
  findPrev.type = 'button'
  findPrev.className = 'lt-icon-btn'
  findPrev.title = uiText('pdfPrevMatchTitle')
  findPrev.setAttribute('aria-label', uiText('pdfPrevMatchAria'))
  findPrev.append(createIcon('chevronUp'))
  const findNext = document.createElement('button')
  findNext.type = 'button'
  findNext.className = 'lt-icon-btn'
  findNext.title = uiText('pdfNextMatchTitle')
  findNext.setAttribute('aria-label', uiText('pdfNextMatchAria'))
  findNext.append(createIcon('chevronDown'))
  const findClose = document.createElement('button')
  findClose.type = 'button'
  findClose.className = 'lt-icon-btn'
  findClose.title = uiText('pdfCloseFindTitle')
  findClose.setAttribute('aria-label', uiText('pdfCloseFindAria'))
  findClose.append(createIcon('close'))
  findBar.append(findInput, findCount, findPrev, findNext, findClose)

  // ---- Beamer horizontal slide strip
  const beamerStrip = document.createElement('div')
  beamerStrip.className = 'lt-beamer-strip'
  beamerStrip.setAttribute('role', 'listbox')
  beamerStrip.setAttribute('aria-label', uiText('pdfSlidesStrip'))
  beamerStrip.hidden = true

  // ---- Scroller + Empty state + First-Run Welcome Card
  const scroller = document.createElement('div')
  scroller.className = 'lt-pdf-viewer viewer'
  scroller.tabIndex = 0

  const emptyEl = document.createElement('div')
  emptyEl.className = 'lt-empty'
  const emptyTitle = document.createElement('p')
  emptyTitle.className = 'lt-empty-title'
  emptyTitle.textContent = uiText('compiling')
  const emptySub = document.createElement('p')
  emptySub.className = 'lt-muted lt-empty-sub'

  let welcomeDismissed = readWelcomeDismissed()
  let welcomeSuppressed = Boolean(options.suppressWelcome)
  let detectedEngineInfo = ''

  const welcomeCard = document.createElement('div')
  welcomeCard.className = 'lt-welcome-card'
  welcomeCard.setAttribute('role', 'region')
  welcomeCard.setAttribute('aria-label', uiText('welcomeTitle'))
  welcomeCard.hidden = welcomeDismissed || welcomeSuppressed

  const welcomeHead = document.createElement('div')
  welcomeHead.className = 'lt-welcome-head'
  const welcomeTitleEl = document.createElement('strong')
  welcomeTitleEl.textContent = uiText('welcomeTitle')
  const welcomeDismissBtn = document.createElement('button')
  welcomeDismissBtn.type = 'button'
  welcomeDismissBtn.className = 'lt-icon-btn'
  welcomeDismissBtn.title = uiText('welcomeDismiss')
  welcomeDismissBtn.setAttribute('aria-label', uiText('welcomeDismiss'))
  welcomeDismissBtn.append(createIcon('close'))
  welcomeDismissBtn.addEventListener('click', () => {
    welcomeDismissed = true
    welcomeCard.hidden = true
    writeWelcomeDismissed(true)
    if (typeof orca !== 'undefined') {
      void orca.storage?.set('lt:welcomeDismissed', true).catch(() => undefined)
    }
  })
  welcomeHead.append(welcomeTitleEl, welcomeDismissBtn)

  const welcomeEngineEl = document.createElement('div')
  welcomeEngineEl.className = 'lt-welcome-engine lt-muted'
  welcomeEngineEl.hidden = true

  const welcomeCompileBtn = document.createElement('button')
  welcomeCompileBtn.type = 'button'
  welcomeCompileBtn.className = 'lt-btn lt-primary-btn lt-welcome-compile'
  const welcomeCompileLabel = document.createTextNode(uiText('welcomeCompileCta', { keys: formatShortcut('compile') }))
  welcomeCompileBtn.append(createIcon('play'), welcomeCompileLabel)
  welcomeCompileBtn.addEventListener('click', () => options.onWelcomeCompile?.())

  // Zero-TeX onboarding CTAs (shown when toolsFound === false)
  const zeroTexCtas = document.createElement('div')
  zeroTexCtas.className = 'lt-welcome-zero-tex'
  zeroTexCtas.hidden = true
  const pauseAutoBtn = document.createElement('button')
  pauseAutoBtn.type = 'button'
  pauseAutoBtn.className = 'lt-btn lt-btn-sm'
  pauseAutoBtn.textContent = uiText('pauseAutoCompile')
  pauseAutoBtn.addEventListener('click', () => {
    options.onPauseAutoCompile?.()
    showToast(uiText('autoCompilePausedToast'))
  })
  const configSshBtn = document.createElement('button')
  configSshBtn.type = 'button'
  configSshBtn.className = 'lt-btn lt-btn-sm'
  configSshBtn.textContent = uiText('configureSshCompile')
  configSshBtn.addEventListener('click', () => options.onConfigureSshCompile?.())
  zeroTexCtas.append(pauseAutoBtn, configSshBtn)

  const welcomeTips = document.createElement('div')
  welcomeTips.className = 'lt-welcome-tips'

  const tipModeBtn = document.createElement('button')
  tipModeBtn.type = 'button'
  tipModeBtn.className = 'lt-btn lt-btn-sm lt-welcome-tip'
  tipModeBtn.textContent = uiText('welcomeTipToggleMode', { keys: formatShortcut('toggle-mode') })
  tipModeBtn.addEventListener('click', () => options.onWelcomeToggleMode?.())

  const tipSyncBtn = document.createElement('button')
  tipSyncBtn.type = 'button'
  tipSyncBtn.className = 'lt-btn lt-btn-sm lt-welcome-tip'
  tipSyncBtn.textContent = uiText('welcomeTipSyncTex')
  tipSyncBtn.addEventListener('click', () => showToast(uiText('pdfSyncToSource')))

  const tipAgentBtn = document.createElement('button')
  tipAgentBtn.type = 'button'
  tipAgentBtn.className = 'lt-btn lt-btn-sm lt-welcome-tip'
  tipAgentBtn.textContent = uiText('welcomeTipReviewAgent')
  tipAgentBtn.addEventListener('click', () => options.onWelcomeAskAgent?.())

  welcomeTips.append(tipModeBtn, tipSyncBtn, tipAgentBtn)
  welcomeCard.append(welcomeHead, welcomeEngineEl, welcomeCompileBtn, zeroTexCtas, welcomeTips)

  // Opt-in Remote SSH card (shown when a remote workspace is opened while remoteCompile is off)
  const remoteDisabledCard = document.createElement('div')
  remoteDisabledCard.className = 'lt-remote-optin-card'
  remoteDisabledCard.setAttribute('role', 'region')
  remoteDisabledCard.setAttribute('aria-label', uiText('sshSetupTitle'))
  remoteDisabledCard.hidden = true

  const remoteHead = document.createElement('div')
  remoteHead.className = 'lt-welcome-head'
  const remoteTitleWrap = document.createElement('span')
  remoteTitleWrap.className = 'lt-remote-optin-title'
  const remoteTitleText = document.createTextNode(uiText('sshSetupTitle'))
  remoteTitleWrap.append(createIcon('wrench'), remoteTitleText)
  remoteHead.append(remoteTitleWrap)

  const remoteBodyEl = document.createElement('p')
  remoteBodyEl.className = 'lt-remote-optin-body lt-muted'
  remoteBodyEl.textContent = uiText('sshSetupIntro')

  const remoteActions = document.createElement('div')
  remoteActions.className = 'lt-remote-optin-actions'

  const remoteEnableBtn = document.createElement('button')
  remoteEnableBtn.type = 'button'
  remoteEnableBtn.className = 'lt-btn lt-primary-btn lt-remote-enable-btn'
  remoteEnableBtn.textContent = uiText('sshSetupEnableBtn')
  remoteEnableBtn.addEventListener('click', () => {
    if (remoteEnableBtn.disabled) return
    remoteEnableBtn.disabled = true
    Promise.resolve(options.onEnableRemoteCompile?.()).finally(() => {
      remoteEnableBtn.disabled = false
    })
  })

  const remoteConfigBtn = document.createElement('button')
  remoteConfigBtn.type = 'button'
  remoteConfigBtn.className = 'lt-btn lt-btn-sm lt-remote-config-btn'
  remoteConfigBtn.textContent = uiText('configureSshCompile')
  remoteConfigBtn.addEventListener('click', () => options.onConfigureSshCompile?.())

  remoteActions.append(remoteEnableBtn, remoteConfigBtn)
  remoteDisabledCard.append(remoteHead, remoteBodyEl, remoteActions)

  emptyEl.append(emptyTitle, emptySub, welcomeCard, remoteDisabledCard)
  scroller.append(emptyEl)

  if (typeof orca !== 'undefined' && orca.storage) {
    void orca.storage
      .get('lt:welcomeDismissed')
      .then((val) => {
        if (val === true) {
          welcomeDismissed = true
          welcomeCard.hidden = true
        }
      })
      .catch(() => undefined)
  }

  root.append(header, outlinePopover, staleBanner, diffBanner, findBar, beamerStrip, scroller)

  // ---- State
  const view: {
    pdf: PdfJsType.PDFDocumentProxy | null
    loadingTask: PdfJsType.PDFDocumentLoadingTask | null
    pages: PageRecord[]
    visibleIndices: Set<number>
    zoom: 'fit' | number
    zoomMode: PdfZoomMode
    layoutMode: PdfLayoutMode
    observer: IntersectionObserver | null
    stripObserver: IntersectionObserver | null
    generation: number
    buildRev: number
    liveBuildRev: number
    autoRevSeq: number
    place: { index: number; fraction: number; left: number } | null
    bytes: Uint8Array | null
    liveBytes: Uint8Array | null
    showingDiff: boolean
    visible: boolean
    outline: OutlineEntry[]
    activeRel: string
    heatmap: Map<string, OutlineHeatmapMeta>
    readerMode: PdfReaderMode
    resolvedTheme: 'light' | 'dark'
    layoutDiffFlashEnabled: boolean
    prevPageLines: Map<number, string[]>
    pendingFlashTexts: Map<number, Set<string>>
    prevLabelPages: Map<string, string>
    documentClass: string | null
    lastWords: number
  } = {
    pdf: null,
    loadingTask: null,
    pages: [],
    visibleIndices: new Set(),
    zoom: options.initialZoomMode === 'fit-page' ? 'fit' : 'fit',
    zoomMode: options.initialZoomMode ?? 'fit-width',
    layoutMode: options.initialLayoutMode ?? 'single',
    observer: null,
    stripObserver: null,
    generation: 0,
    buildRev: 0,
    liveBuildRev: 0,
    autoRevSeq: 0,
    place: null,
    bytes: null,
    liveBytes: null,
    showingDiff: false,
    visible: true,
    outline: [],
    activeRel: '',
    heatmap: new Map(),
    readerMode: options.initialReaderMode ?? 'auto',
    resolvedTheme: options.initialResolvedTheme ?? 'light',
    layoutDiffFlashEnabled: options.layoutDiffFlashEnabled ?? true,
    prevPageLines: new Map(),
    pendingFlashTexts: new Map(),
    prevLabelPages: new Map(),
    documentClass: null,
    lastWords: 0
  }

  const cropCache = new Map<string, HTMLCanvasElement>()
  let cropCachePixels = 0

  function clearCropCache() {
    for (const canvas of cropCache.values()) {
      canvas.width = 0
      canvas.height = 0
    }
    cropCache.clear()
    cropCachePixels = 0
  }

  const find: {
    query: string
    hits: Array<{ page: number; boxes: Array<{ x: number; y: number; w: number; h: number }> }>
    index: number
    texts: FindTextEntry[] | null
    generation: number
  } = {
    query: '',
    hits: [],
    index: -1,
    texts: null,
    generation: 0
  }

  function effectiveReaderMode(): EffectivePdfReaderMode {
    if (view.readerMode === 'auto') {
      return view.resolvedTheme === 'dark' ? 'smart-dark' : 'paper'
    }
    return view.readerMode
  }

  function applyReaderModeUi() {
    const eff = effectiveReaderMode()
    const label = readerModeLabel(view.readerMode)
    readerModeLabelEl.textContent = label
    readerModeBtn.title = uiText('pdfReaderModeToggle', { mode: label })
    readerModeBtn.setAttribute('aria-label', uiText('pdfReaderModeToggle', { mode: label }))
    root.dataset.readerMode = eff
    scroller.dataset.readerMode = eff
    for (const cls of ['lt-pdf-mode-paper', 'lt-pdf-mode-sepia', 'lt-pdf-mode-night', 'lt-pdf-mode-smart-dark']) {
      scroller.classList.toggle(cls, cls === `lt-pdf-mode-${eff}`)
    }
  }

  function rerenderForReaderModeChange() {
    const smartDark = effectiveReaderMode() === 'smart-dark'
    let needsRerender = false
    for (const page of view.pages) {
      if (page.rendered > 0 && page.renderedSmartDark !== smartDark) {
        page.rendered = 0
        needsRerender = true
      }
    }
    clearCropCache()
    if (needsRerender && view.pdf && view.pages.length > 0) {
      observePages(view.pdf, view.generation)
    }
  }

  function setReaderMode(mode: PdfReaderMode, opts: { notify?: boolean } = {}) {
    view.readerMode = mode
    applyReaderModeUi()
    rerenderForReaderModeChange()
    if (opts.notify) options.onReaderModeChange?.(mode)
  }

  applyReaderModeUi()

  readerModeBtn.addEventListener('click', () => {
    const idx = READER_MODE_ORDER.indexOf(view.readerMode)
    const next = READER_MODE_ORDER[(idx + 1) % READER_MODE_ORDER.length]
    setReaderMode(next, { notify: true })
  })

  function clampScroll() {
    const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    const maxLeft = Math.max(0, scroller.scrollWidth - scroller.clientWidth)
    scroller.scrollTop = Math.max(0, Math.min(maxTop, scroller.scrollTop))
    scroller.scrollLeft = Math.max(0, Math.min(maxLeft, scroller.scrollLeft))
  }

  function readAnchor() {
    const top = scroller.scrollTop
    for (let i = 0; i < view.pages.length; i += 1) {
      const page = view.pages[i]
      const start = page.el.offsetTop - PAGE_GAP / 2
      const end = page.el.offsetTop + page.el.offsetHeight + PAGE_GAP / 2
      if (top < end) {
        const denom = Math.max(1, end - start)
        return { index: i, fraction: Math.max(0, (top - start) / denom), left: scroller.scrollLeft }
      }
    }
    return { index: 0, fraction: 0, left: 0 }
  }

  function restoreAnchor(anchor: { index: number; fraction: number; left: number }, centerXFrac?: number) {
    const page = view.pages[Math.min(anchor.index, Math.max(0, view.pages.length - 1))]
    if (!page) return
    scroller.scrollTop = page.el.offsetTop - PAGE_GAP / 2 + anchor.fraction * (page.el.offsetHeight + PAGE_GAP)
    if (typeof centerXFrac === 'number' && scroller.scrollWidth > scroller.clientWidth) {
      scroller.scrollLeft = centerXFrac * scroller.scrollWidth - scroller.clientWidth / 2
    } else {
      scroller.scrollLeft = anchor.left
    }
    clampScroll()
  }

  function scaleFor(baseWidth: number, baseHeight = 792): number {
    if (view.zoomMode === 'custom' && typeof view.zoom === 'number') {
      return view.zoom
    }
    const horizontalGap = view.layoutMode === 'two-up' ? 36 : 24
    const availW = Math.max(
      120,
      view.layoutMode === 'two-up' ? (scroller.clientWidth - horizontalGap) / 2 : scroller.clientWidth - horizontalGap
    )
    const widthScale = availW / Math.max(1, baseWidth)
    if (view.zoomMode === 'fit-page') {
      const availH = Math.max(120, scroller.clientHeight - 24)
      const heightScale = availH / Math.max(1, baseHeight)
      return Math.min(widthScale, heightScale)
    }
    return widthScale
  }

  function currentScale(): number {
    return view.pages[0]?.scale ?? 1
  }

  function syncModeButtons() {
    fitPageBtn.classList.toggle('is-pressed', view.zoomMode === 'fit-page')
    fitPageBtn.setAttribute('aria-pressed', String(view.zoomMode === 'fit-page'))
    twoUpBtn.classList.toggle('is-pressed', view.layoutMode === 'two-up')
    twoUpBtn.setAttribute('aria-pressed', String(view.layoutMode === 'two-up'))
    const pagesEl = scroller.querySelector('.pages')
    if (pagesEl) {
      pagesEl.classList.toggle('lt-pdf-two-up', view.layoutMode === 'two-up')
    }
  }

  function updateBeamerActiveThumb(activeIndex: number) {
    if (beamerStrip.hidden) return
    const thumbs = beamerStrip.querySelectorAll<HTMLElement>('.lt-beamer-thumb')
    thumbs.forEach((thumb, idx) => {
      const active = idx === activeIndex
      thumb.classList.toggle('is-active', active)
      thumb.setAttribute('aria-selected', String(active))
    })
  }

  function updateLabels() {
    const pct = Math.round(currentScale() * 100)
    zoomLabelBtn.textContent =
      view.zoomMode === 'fit-page'
        ? uiText('pdfFitPage')
        : view.zoomMode === 'fit-width'
          ? uiText('pdfZoomFitWidth')
          : `${pct}%`
    zoomLabelBtn.title = `${uiText('pdfZoomFitWidth')} (${pct}%)`
    syncModeButtons()
    if (view.pages.length > 0) {
      const anchor = readAnchor()
      pageBox.hidden = false
      pageCount.textContent = `/ ${view.pages.length}`
      pageInput.style.width = `${String(view.pages.length).length + 1.2}ch`
      if (document.activeElement !== pageInput) pageInput.value = String(anchor.index + 1)
      updateBeamerActiveThumb(anchor.index)
    }
  }

  async function ensurePdfPage(
    doc: PdfJsType.PDFDocumentProxy,
    page: PageRecord,
    generation: number
  ): Promise<PdfJsType.PDFPageProxy | null> {
    if (page.pdfPage) return page.pdfPage
    if (!page.pagePromise) {
      page.pagePromise = doc
        .getPage(page.index + 1)
        .then((proxy) => {
          page.pagePromise = null
          if (generation !== view.generation) return null
          page.pdfPage = proxy
          const vp1 = proxy.getViewport({ scale: 1 })
          if (vp1.width !== page.baseWidth || vp1.height !== page.baseHeight) {
            const prevH = page.el.offsetHeight
            const prevTop = page.el.offsetTop
            page.baseWidth = vp1.width
            page.baseHeight = vp1.height
            page.scale = scaleFor(vp1.width, vp1.height)
            const vp = proxy.getViewport({ scale: page.scale })
            const nextW = Math.floor(vp.width)
            const nextH = Math.floor(vp.height)
            page.el.style.width = `${nextW}px`
            page.el.style.height = `${nextH}px`
            page.el.style.setProperty('--scale-factor', String(page.scale))
            if (view.layoutMode === 'single' && prevH > 0 && nextH !== prevH && prevTop + prevH <= scroller.scrollTop + 4) {
              scroller.scrollTop += nextH - prevH
              clampScroll()
            }
          }
          return proxy
        })
        .catch(() => {
          page.pagePromise = null
          return null
        })
    }
    return page.pagePromise
  }

  function evictPageCanvas(page: PageRecord) {
    page.task?.cancel()
    page.task = null
    if (page.canvas) {
      page.canvas.width = 0
      page.canvas.height = 0
      page.canvas.remove()
      page.canvas = null
    }
    if (page.textLayer) {
      page.textLayer.remove()
      page.textLayer = null
    }
    if (page.pdfPage) {
      try {
        page.pdfPage.cleanup()
      } catch {
        // Ignore pdf.js page cleanup errors
      }
    }
    page.rendered = 0
  }

  function evictDistantPages() {
    if (view.pages.length === 0) return
    let minKeep = 0
    let maxKeep = view.pages.length - 1
    if (view.visibleIndices.size > 0) {
      let lo = Infinity
      let hi = -Infinity
      for (const idx of view.visibleIndices) {
        if (idx < lo) lo = idx
        if (idx > hi) hi = idx
      }
      minKeep = Math.max(0, lo - PAGE_KEEP_RADIUS)
      maxKeep = Math.min(view.pages.length - 1, hi + PAGE_KEEP_RADIUS)
    } else {
      const cur = readAnchor().index
      minKeep = Math.max(0, cur - PAGE_KEEP_RADIUS)
      maxKeep = Math.min(view.pages.length - 1, cur + PAGE_KEEP_RADIUS)
    }
    for (const page of view.pages) {
      if (page.index < minKeep || page.index > maxKeep) {
        evictPageCanvas(page)
      }
    }
  }

  async function addTextLayer(page: PageRecord, viewport: PdfJsType.PageViewport, generation: number) {
    if (!page.pdfPage) return
    const pdfjs = await getPdfJs()
    if (generation !== view.generation || page.rendered !== viewport.scale) return
    const layer = document.createElement('div')
    layer.className = 'textLayer'
    const textLayer = new pdfjs.TextLayer({
      textContentSource: page.pdfPage.streamTextContent(),
      container: layer,
      viewport
    })
    try {
      await textLayer.render()
    } catch {
      return
    }
    if (generation !== view.generation || page.rendered !== viewport.scale) return
    const end = document.createElement('div')
    end.className = 'endOfContent'
    layer.append(end)
    page.textLayer?.remove()
    page.textLayer = layer
    page.canvas?.after(layer)

    const idx = page.index
    const pending = view.pendingFlashTexts.get(idx)
    if (pending && pending.size > 0) {
      view.pendingFlashTexts.delete(idx)
      pulseChangedTextLayer(page, pending)
    }
  }

  async function goToDestination(dest: string | unknown[]) {
    const doc = view.pdf
    if (!doc) return
    const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest
    if (!Array.isArray(explicit) || explicit.length === 0) return
    const index =
      typeof explicit[0] === 'number'
        ? explicit[0]
        : await doc.getPageIndex(explicit[0] as Parameters<PdfJsType.PDFDocumentProxy['getPageIndex']>[0])
    const page = view.pages[index]
    if (!page) return
    let offset = 0
    if ((explicit[1] as { name?: string } | undefined)?.name === 'XYZ' && typeof explicit[3] === 'number') {
      const proxy = await ensurePdfPage(doc, page, view.generation)
      if (proxy) {
        const viewport = proxy.getViewport({ scale: page.scale })
        offset = Math.max(0, viewport.convertToViewportPoint(0, explicit[3])[1] - 20)
      }
    }
    scroller.scrollTop = page.el.offsetTop + offset
    clampScroll()
  }

  async function addLinks(page: PageRecord, generation: number) {
    if (!page.pdfPage) return
    page.el.querySelectorAll('a.link').forEach((link) => link.remove())
    let annotations: Array<{ subtype?: string; dest?: string | unknown[]; url?: string; rect: number[] }> = []
    try {
      annotations = (await page.pdfPage.getAnnotations({ intent: 'display' })) as typeof annotations
    } catch {
      return
    }
    if (generation !== view.generation || !page.pdfPage) return
    const viewport = page.pdfPage.getViewport({ scale: page.scale })
    for (const ann of annotations) {
      if (ann.subtype !== 'Link' || (!ann.dest && !ann.url)) continue
      const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(ann.rect)
      const link = document.createElement('a')
      link.className = 'link'
      Object.assign(link.style, {
        left: `${Math.min(x1, x2)}px`,
        top: `${Math.min(y1, y2)}px`,
        width: `${Math.abs(x2 - x1)}px`,
        height: `${Math.abs(y2 - y1)}px`
      })
      link.href = '#'
      link.title = ann.url ?? 'Go to reference'
      link.addEventListener('click', (e) => {
        e.preventDefault()
        if (ann.url) {
          let safeUrl: string | null = null
          try {
            const parsed = new URL(ann.url)
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'mailto:') {
              safeUrl = parsed.href
            }
          } catch {
            safeUrl = null
          }
          if (safeUrl) {
            if (options.onOpenExternalUrl) options.onOpenExternalUrl(safeUrl)
            else void orca?.shell?.openExternal(safeUrl).catch(() => undefined)
          }
        } else if (ann.dest) {
          void goToDestination(ann.dest)
        }
      })
      page.el.append(link)
    }
  }

  async function renderPage(doc: PdfJsType.PDFDocumentProxy, page: PageRecord, generation: number) {
    const smartDark = effectiveReaderMode() === 'smart-dark'
    if (page.rendered === page.scale && page.renderedSmartDark === smartDark) return
    if (generation !== view.generation) return
    const proxy = await ensurePdfPage(doc, page, generation)
    if (!proxy || generation !== view.generation) return

    page.task?.cancel()
    const targetScale = page.scale
    const viewport = proxy.getViewport({ scale: targetScale })
    const rawRatio = window.devicePixelRatio || 1
    const rawPixels = viewport.width * rawRatio * viewport.height * rawRatio
    const ratio =
      rawPixels > MAX_CANVAS_PIXELS
        ? Math.max(0.5, Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, viewport.width * viewport.height)))
        : rawRatio

    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.floor(viewport.width * ratio))
    canvas.height = Math.max(1, Math.floor(viewport.height * ratio))
    const ctx = canvas.getContext('2d', { alpha: false })
    if (!ctx) return
    const task = proxy.render({
      canvasContext: ctx,
      viewport,
      transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined,
      ...(smartDark ? { pageColors: SMART_DARK_COLORS } : {})
    })
    page.task = task
    try {
      await task.promise
    } catch (error) {
      canvas.width = 0
      canvas.height = 0
      if ((error as { name?: string })?.name !== 'RenderingCancelledException') {
        console.warn(`page render failed: ${(error as Error).message}`)
      }
      return
    }
    if (generation !== view.generation || page.scale !== targetScale) {
      page.task = null
      canvas.width = 0
      canvas.height = 0
      return
    }
    page.task = null
    page.rendered = targetScale
    page.renderedSmartDark = smartDark
    if (page.canvas) {
      page.canvas.width = 0
      page.canvas.height = 0
      page.canvas.remove()
    }
    page.canvas = canvas
    page.el.prepend(canvas)
    void addTextLayer(page, viewport, generation)
    void addLinks(page, generation)
  }

  function observePages(doc: PdfJsType.PDFDocumentProxy, generation: number) {
    view.observer?.disconnect()
    view.visibleIndices.clear()
    view.observer = new IntersectionObserver(
      (entries) => {
        if (generation !== view.generation) return
        for (const entry of entries) {
          const idx = Number((entry.target as HTMLElement).dataset.index)
          const page = view.pages[idx]
          if (!page) continue
          if (entry.isIntersecting) {
            view.visibleIndices.add(idx)
            void renderPage(doc, page, generation)
          } else {
            view.visibleIndices.delete(idx)
          }
        }
        evictDistantPages()
      },
      { root: scroller, rootMargin: '600px 0px' }
    )
    for (const page of view.pages) view.observer.observe(page.el)
  }

  const beamerThumbLru = new Map<number, { btn: HTMLButtonElement; canvas: HTMLCanvasElement }>()

  function clearBeamerThumbLru() {
    for (const entry of beamerThumbLru.values()) {
      entry.canvas.width = 0
      entry.canvas.height = 0
      entry.canvas.remove()
      entry.btn.dataset.rendered = ''
    }
    beamerThumbLru.clear()
  }

  function rebuildBeamerStrip() {
    view.stripObserver?.disconnect()
    clearBeamerThumbLru()
    beamerStrip.replaceChildren()
    const active = view.documentClass === 'beamer' && view.pages.length > 0 && !view.showingDiff
    beamerStrip.hidden = !active
    presentBtn.hidden = !(view.documentClass === 'beamer' && view.pages.length > 0)
    if (!active || !view.pdf) return

    const doc = view.pdf
    const gen = view.generation
    const thumbButtons: HTMLButtonElement[] = []

    view.pages.forEach((page, idx) => {
      const targetHeight = 64
      const thumbScale = Math.max(0.08, Math.min(0.35, targetHeight / Math.max(1, page.baseHeight)))
      const thumbW = Math.max(36, Math.round(page.baseWidth * thumbScale))
      const thumbH = Math.max(24, Math.round(page.baseHeight * thumbScale))

      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'lt-beamer-thumb'
      btn.dataset.index = String(idx)
      btn.setAttribute('role', 'option')
      btn.setAttribute('aria-label', `Slide ${idx + 1}`)
      btn.style.width = `${thumbW + 8}px`

      const box = document.createElement('div')
      box.className = 'lt-beamer-thumb-box'
      box.style.width = `${thumbW}px`
      box.style.height = `${thumbH}px`

      const num = document.createElement('span')
      num.className = 'lt-beamer-thumb-num'
      num.textContent = String(idx + 1)

      btn.append(box, num)
      btn.addEventListener('click', () => {
        goToPage(idx + 1)
        options.onInverseSync?.({
          page: idx + 1,
          x: page.baseWidth / 2,
          y: page.baseHeight / 2
        })
      })
      beamerStrip.append(btn)
      thumbButtons.push(btn)
    })

    const renderThumb = async (idx: number, btn: HTMLButtonElement) => {
      if (gen !== view.generation) return
      const existing = beamerThumbLru.get(idx)
      if (existing && btn.dataset.rendered === '1') {
        beamerThumbLru.delete(idx)
        beamerThumbLru.set(idx, existing)
        return
      }
      if (btn.dataset.rendered === '1') return
      const page = view.pages[idx]
      if (!page) return
      const proxy = await ensurePdfPage(doc, page, gen)
      if (!proxy || gen !== view.generation) return
      btn.dataset.rendered = '1'
      const box = btn.querySelector<HTMLElement>('.lt-beamer-thumb-box')
      if (!box) return
      const vp1 = proxy.getViewport({ scale: 1 })
      const thumbScale = Math.max(0.08, Math.min(0.35, 64 / Math.max(1, vp1.height)))
      const ratio = Math.min(window.devicePixelRatio || 1, 2)
      const viewport = proxy.getViewport({ scale: thumbScale })
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.floor(viewport.width * ratio))
      canvas.height = Math.max(1, Math.floor(viewport.height * ratio))
      const ctx = canvas.getContext('2d', { alpha: false })
      if (!ctx) return
      try {
        await proxy.render({
          canvasContext: ctx,
          viewport,
          transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined
        }).promise
      } catch {
        btn.dataset.rendered = ''
        canvas.width = 0
        canvas.height = 0
        return
      }
      if (gen !== view.generation) {
        btn.dataset.rendered = ''
        canvas.width = 0
        canvas.height = 0
        return
      }
      box.replaceChildren(canvas)
      beamerThumbLru.delete(idx)
      beamerThumbLru.set(idx, { btn, canvas })
      while (beamerThumbLru.size > MAX_BEAMER_THUMBS) {
        const oldest = beamerThumbLru.entries().next().value as
          | [number, { btn: HTMLButtonElement; canvas: HTMLCanvasElement }]
          | undefined
        if (!oldest) break
        const [oldIdx, oldEntry] = oldest
        beamerThumbLru.delete(oldIdx)
        oldEntry.canvas.width = 0
        oldEntry.canvas.height = 0
        oldEntry.canvas.remove()
        oldEntry.btn.dataset.rendered = ''
      }
    }

    view.stripObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const btn = entry.target as HTMLButtonElement
          const idx = Number(btn.dataset.index)
          void renderThumb(idx, btn)
        }
      },
      { root: beamerStrip, rootMargin: '120px' }
    )
    for (const btn of thumbButtons) view.stripObserver.observe(btn)
    updateBeamerActiveThumb(readAnchor().index)
  }

  function isReducedMotion(): boolean {
    try {
      return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
    } catch {
      return false
    }
  }

  async function runLayoutDiffFlash(
    doc: PdfJsType.PDFDocumentProxy,
    pages: PageRecord[],
    generation: number,
    hadPrevious: boolean
  ) {
    const nextLines = new Map<number, string[]>()
    const topScroll = scroller.scrollTop
    const bottomScroll = topScroll + Math.max(400, scroller.clientHeight)

    const visibleIndices: number[] = []
    for (let i = 0; i < pages.length; i += 1) {
      const p = pages[i]
      const pTop = p.el.offsetTop
      const pBottom = pTop + p.el.offsetHeight
      if (pBottom >= topScroll - 200 && pTop <= bottomScroll + 200) {
        visibleIndices.push(i)
      }
    }
    if (visibleIndices.length === 0 && pages.length > 0) visibleIndices.push(0)

    const flashOn = hadPrevious && view.layoutDiffFlashEnabled && !isReducedMotion() && !view.showingDiff

    for (const idx of visibleIndices) {
      if (generation !== view.generation) return
      const page = pages[idx]
      const proxy = await ensurePdfPage(doc, page, generation)
      if (!proxy || generation !== view.generation) return
      const lines = await extractTextLines(proxy)
      if (generation !== view.generation) return
      nextLines.set(idx, lines)

      if (flashOn) {
        const prev = view.prevPageLines.get(idx) ?? []
        if (prev.length > 0 || lines.length > 0) {
          const hunks = diffLines(prev, lines)
          if (hunks.length > 0) {
            const changedTexts = new Set<string>()
            for (const h of hunks) {
              for (let k = h.bStart; k < h.bEnd; k += 1) {
                if (lines[k]) changedTexts.add(lines[k])
              }
            }
            if (changedTexts.size > 0) {
              if (page.textLayer) pulseChangedTextLayer(page, changedTexts)
              else view.pendingFlashTexts.set(idx, changedTexts)
            }
          }
        }
      }
    }

    if (generation === view.generation && !view.showingDiff) {
      for (const [idx, lines] of nextLines) {
        view.prevPageLines.set(idx, lines)
      }
      for (const key of [...view.prevPageLines.keys()]) {
        if (key >= pages.length) view.prevPageLines.delete(key)
      }
    }
  }

  function rescale() {
    if (!view.pages.length || !view.pdf) return updateLabels()
    const anchor = readAnchor()
    const centerXFrac =
      scroller.scrollWidth > scroller.clientWidth
        ? (scroller.scrollLeft + scroller.clientWidth / 2) / scroller.scrollWidth
        : 0.5
    for (const page of view.pages) {
      const scale = scaleFor(page.baseWidth, page.baseHeight)
      if (page.scale !== scale) {
        page.task?.cancel()
        page.task = null
      }
      page.scale = scale
      page.el.style.width = `${Math.floor(page.baseWidth * scale)}px`
      page.el.style.height = `${Math.floor(page.baseHeight * scale)}px`
      page.el.style.setProperty('--scale-factor', String(scale))
    }
    syncModeButtons()
    restoreAnchor(anchor, centerXFrac)
    observePages(view.pdf, view.generation)
    updateLabels()
  }

  async function renderBytes(bytes: Uint8Array, rev?: number) {
    cancelPendingLayoutDiffFlash()
    clearWheelZoomPreview()
    const generation = ++view.generation
    const hadPreviousLive = !view.showingDiff && view.prevPageLines.size > 0
    if (!view.showingDiff) {
      view.buildRev = typeof rev === 'number' ? rev : ++view.autoRevSeq
      view.liveBuildRev = view.buildRev
    }
    find.texts = null
    clearCropCache()
    view.pendingFlashTexts.clear()

    if (view.loadingTask) {
      void view.loadingTask.destroy().catch(() => undefined)
      view.loadingTask = null
    }

    const copy = bytes.slice()
    const anchor = view.pages.length ? readAnchor() : (view.place ?? { index: 0, fraction: 0, left: 0 })
    const pdfjs = await getPdfJs()
    if (generation !== view.generation) return

    const loadingTask = pdfjs.getDocument({
      data: bytes.slice(),
      isEvalSupported: false,
      enableXfa: false
    })
    view.loadingTask = loadingTask

    let doc: PdfJsType.PDFDocumentProxy
    try {
      doc = await loadingTask.promise
    } catch (err) {
      if (view.loadingTask === loadingTask) view.loadingTask = null
      if (generation !== view.generation) return
      throw err
    }
    if (view.loadingTask === loadingTask) view.loadingTask = null
    if (generation !== view.generation) {
      void doc.destroy()
      return
    }

    // Progressive page loading: fetch page 1 for base dimensions, then construct lightweight stubs
    const firstPage = await doc.getPage(1)
    if (generation !== view.generation) {
      void doc.destroy()
      return
    }
    const defaultVp1 = firstPage.getViewport({ scale: 1 })
    const scale = scaleFor(defaultVp1.width, defaultVp1.height)
    const container = document.createElement('div')
    container.className = view.layoutMode === 'two-up' ? 'pages lt-pdf-two-up' : 'pages'

    const pages: PageRecord[] = Array.from({ length: doc.numPages }, (_, i) => {
      const pdfPage = i === 0 ? firstPage : null
      const vp1 = pdfPage ? pdfPage.getViewport({ scale: 1 }) : defaultVp1
      const el = document.createElement('div')
      el.className = 'page lt-page'
      el.dataset.index = String(i)
      el.style.width = `${Math.floor(vp1.width * scale)}px`
      el.style.height = `${Math.floor(vp1.height * scale)}px`
      el.style.setProperty('--scale-factor', String(scale))
      container.append(el)
      return {
        index: i,
        el,
        pdfPage,
        pagePromise: null,
        baseWidth: vp1.width,
        baseHeight: vp1.height,
        canvas: null,
        textLayer: null,
        scale,
        rendered: 0,
        renderedSmartDark: false,
        task: null
      }
    })

    // Pre-render the visible anchor pages off-DOM so the .pages swap has zero white flicker
    const first = Math.min(anchor.index, Math.max(0, pages.length - 1))
    await Promise.all(pages.slice(first, first + 2).map((page) => renderPage(doc, page, generation)))
    if (generation !== view.generation) {
      for (const p of pages) evictPageCanvas(p)
      void doc.destroy()
      return
    }

    view.observer?.disconnect()
    for (const page of view.pages) evictPageCanvas(page)
    const previous = view.pdf
    const oldPages = scroller.querySelector('.pages')
    if (oldPages) oldPages.replaceWith(container)
    else scroller.append(container)

    view.pdf = doc
    view.pages = pages
    view.bytes = copy
    emptyEl.hidden = true
    downloadBtn.disabled = false
    restoreAnchor(anchor)
    view.place = null
    observePages(doc, generation)
    updateLabels()
    rebuildBeamerStrip()
    if (previous) void previous.destroy()
    find.texts = null
    if (find.query) void runFind(find.query, { keepPlace: true })
    scheduleLayoutDiffFlash(doc, pages, generation, hadPreviousLive)
    options.onChange?.()
  }

  // ---- Find in PDF
  async function pageTexts(): Promise<FindTextEntry[]> {
    if (find.texts) return find.texts
    const doc = view.pdf
    if (!doc) return []
    const texts: FindTextEntry[] = []
    for (const page of view.pages) {
      let items: FindTextEntry['items'] = []
      let viewport = page.pdfPage?.getViewport({ scale: 1 })
      try {
        const proxy = await ensurePdfPage(doc, page, view.generation)
        if (proxy) {
          viewport = proxy.getViewport({ scale: 1 })
          const content = await proxy.getTextContent()
          items = content.items as FindTextEntry['items']
        }
      } catch {
        // Ignore unreadable page text
      }
      let text = ''
      const from: Array<[number, number] | null> = []
      const add = (char: string, where: [number, number] | null) => {
        if (/\s/.test(char)) {
          if (text.endsWith(' ') || text === '') return
          char = ' '
        }
        text += char
        from.push(where)
      }
      items.forEach((item, i) => {
        if (typeof item.str !== 'string') return
        for (let k = 0; k < item.str.length; k += 1) add(item.str[k], [i, k])
        if (item.hasEOL) add(' ', null)
      })
      if (viewport) texts.push({ text: text.toLowerCase(), from, items, viewport })
    }
    find.texts = texts
    return texts
  }

  function boxesFor(entry: FindTextEntry, start: number, end: number) {
    const runs = new Map<number, [number, number]>()
    for (let c = start; c < end; c += 1) {
      const where = entry.from[c]
      if (!where) continue
      const run = runs.get(where[0])
      if (run) run[1] = where[1]
      else runs.set(where[0], [where[1], where[1]])
    }
    const boxes: Array<{ x: number; y: number; w: number; h: number }> = []
    for (const [i, [first, last]] of runs) {
      const item = entry.items[i]
      const [, , c, d, e, f] = item.transform
      const size = Math.hypot(c, d) || item.height || 10
      const perChar = item.str?.length ? item.width / item.str.length : 0
      const x = e + perChar * first
      const [x1, y1, x2, y2] = entry.viewport.convertToViewportRectangle([
        x,
        f - size * 0.25,
        x + perChar * (last - first + 1),
        f + size * 0.85
      ])
      boxes.push({ x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) })
    }
    return boxes
  }

  function clearHitMarks() {
    scroller.querySelectorAll('.find-hit').forEach((m) => m.remove())
  }

  function drawHitMarks() {
    clearHitMarks()
    find.hits.forEach((hit, i) => {
      const page = view.pages[hit.page]
      if (!page) return
      for (const box of hit.boxes) {
        const mark = document.createElement('div')
        mark.className = i === find.index ? 'find-hit current' : 'find-hit'
        Object.assign(mark.style, {
          left: `calc(var(--scale-factor) * ${box.x.toFixed(2)}px)`,
          top: `calc(var(--scale-factor) * ${box.y.toFixed(2)}px)`,
          width: `calc(var(--scale-factor) * ${box.w.toFixed(2)}px)`,
          height: `calc(var(--scale-factor) * ${box.h.toFixed(2)}px)`
        })
        page.el.append(mark)
      }
    })
  }

  function scrollToHit() {
    const hit = find.hits[find.index]
    const page = hit && view.pages[hit.page]
    if (!page || !hit.boxes.length) return
    const top = Math.min(...hit.boxes.map((b) => b.y)) * page.scale
    const left = Math.min(...hit.boxes.map((b) => b.x)) * page.scale
    scroller.scrollTop = Math.max(0, page.el.offsetTop + top - scroller.clientHeight / 3)
    if (left < scroller.scrollLeft || left > scroller.scrollLeft + scroller.clientWidth - 40) {
      scroller.scrollLeft = Math.max(0, left - 40)
    }
    clampScroll()
    updateLabels()
  }

  function reportFind() {
    const query = find.query.trim()
    if (!query) findCount.textContent = ''
    else if (!find.hits.length) findCount.textContent = uiText('pdfNoMatches')
    else findCount.textContent = `${find.index + 1} / ${find.hits.length.toLocaleString()}${find.hits.length >= MAX_HITS ? '+' : ''}`
    findInput.classList.toggle('none', Boolean(query) && !find.hits.length)
    findPrev.disabled = findNext.disabled = find.hits.length < 2
  }

  async function runFind(query: string, { keepPlace = false } = {}) {
    const generation = ++find.generation
    const previous = keepPlace ? find.hits[find.index] : null
    find.query = query
    find.hits = []
    find.index = -1
    clearHitMarks()
    const needle = query.replace(/\s+/g, ' ').trim().toLowerCase()
    if (!needle || !view.pages.length) {
      reportFind()
      return
    }
    const texts = await pageTexts()
    if (generation !== find.generation) return
    texts.forEach((entry, pageIndex) => {
      let at = entry.text.indexOf(needle)
      while (at !== -1 && find.hits.length < MAX_HITS) {
        find.hits.push({ page: pageIndex, boxes: boxesFor(entry, at, at + needle.length) })
        at = entry.text.indexOf(needle, at + needle.length)
      }
    })
    if (find.hits.length) {
      const anchor = readAnchor()
      const wanted = previous ? previous.page : anchor.index
      const idx = find.hits.findIndex((h) => h.page >= wanted)
      find.index = idx === -1 ? 0 : idx
    }
    drawHitMarks()
    if (!keepPlace) scrollToHit()
    reportFind()
  }

  function stepFind(direction: 1 | -1) {
    if (!find.hits.length) return
    find.index = (find.index + direction + find.hits.length) % find.hits.length
    drawHitMarks()
    scrollToHit()
    reportFind()
  }

  function openFind() {
    findBar.hidden = false
    findBtn.setAttribute('aria-expanded', 'true')
    const sel = window.getSelection()
    const selected = sel?.toString().trim()
    if (selected && selected.length < 200 && sel?.anchorNode && scroller.contains(sel.anchorNode)) {
      findInput.value = selected
    }
    findInput.focus()
    findInput.select()
    if (findInput.value) void runFind(findInput.value)
  }

  function closeFind() {
    findBar.hidden = true
    findBtn.setAttribute('aria-expanded', 'false')
    void runFind('')
    find.texts = null
    scroller.focus()
  }

  let findTimer = 0
  findInput.addEventListener('input', () => {
    clearTimeout(findTimer)
    findTimer = window.setTimeout(() => void runFind(findInput.value), 180)
  })
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      clearTimeout(findTimer)
      if (find.query !== findInput.value) void runFind(findInput.value)
      else stepFind(e.shiftKey ? -1 : 1)
    } else if (e.key === 'Escape') {
      e.preventDefault()
      closeFind()
    }
  })
  findBtn.addEventListener('click', () => (findBar.hidden ? openFind() : closeFind()))
  findPrev.addEventListener('click', () => stepFind(-1))
  findNext.addEventListener('click', () => stepFind(1))
  findClose.addEventListener('click', closeFind)

  // ---- Section Heatmap Outline popover
  function renderOutline() {
    outlinePopover.textContent = ''
    if (options.onPinOutline) {
      const popHeader = document.createElement('div')
      popHeader.className = 'lt-outline-popover-head'
      const popTitle = document.createElement('span')
      popTitle.className = 'lt-outline-popover-title'
      popTitle.textContent = uiText('pdfSectionHeatmap')
      const pinBtn = document.createElement('button')
      pinBtn.type = 'button'
      pinBtn.className = 'lt-btn lt-btn-sm'
      pinBtn.textContent = uiText('outlinePinSidebar')
      pinBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        outlinePopover.hidden = true
        outlineBtn.setAttribute('aria-expanded', 'false')
        options.onPinOutline?.()
      })
      popHeader.append(popTitle, pinBtn)
      outlinePopover.append(popHeader)
    }

    if (!view.outline.length) {
      const note = document.createElement('div')
      note.className = 'empty-note'
      note.textContent = uiText('noSectionsFound')
      outlinePopover.append(note)
      return
    }
    const top = Math.min(...view.outline.map((item) => item.level))
    const maxWords = Math.max(1, ...view.outline.map((item) => item.words ?? 0))

    for (const item of view.outline) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'item lt-heatmap-item'
      btn.setAttribute('role', 'menuitem')
      btn.style.paddingLeft = `${10 + (item.level - top) * 14}px`
      if (item.level === top) btn.style.fontWeight = '600'

      const rowTop = document.createElement('div')
      rowTop.className = 'lt-heatmap-row-top'

      const titleSpan = document.createElement('span')
      titleSpan.className = 'lt-heatmap-title'
      titleSpan.textContent = item.title
      rowTop.append(titleSpan)

      if (item.rel && item.rel !== view.activeRel) {
        const where = document.createElement('span')
        where.className = 'where'
        where.textContent = item.rel
        rowTop.append(where)
      }

      const meta = view.heatmap.get(outlineHeatmapKey(item))
      const badges = document.createElement('span')
      badges.className = 'lt-heatmap-badges'

      if (meta?.pageStart) {
        const pageBadge = document.createElement('span')
        pageBadge.className = 'lt-heatmap-badge lt-heatmap-pages'
        pageBadge.textContent =
          meta.pageEnd && meta.pageEnd > meta.pageStart
            ? uiText('outlinePageSpan', { start: meta.pageStart, end: meta.pageEnd })
            : uiText('outlinePageSingle', { page: meta.pageStart })
        badges.append(pageBadge)
      }

      if (typeof item.words === 'number' && item.words > 0) {
        const mins = Math.max(1, Math.round(item.words / 200))
        const stats = document.createElement('span')
        stats.className = 'lt-heatmap-badge lt-heatmap-words'
        stats.textContent = `${item.words.toLocaleString()}w · ${uiText('outlineReadingTime', { m: mins })}`
        badges.append(stats)
      }

      if (meta?.comments) {
        const b = document.createElement('span')
        b.className = 'lt-heatmap-badge is-comment'
        b.textContent = `💬 ${meta.comments}`
        badges.append(b)
      }
      if (meta?.issues) {
        const b = document.createElement('span')
        b.className = 'lt-heatmap-badge is-issue'
        b.textContent = `⚠ ${meta.issues}`
        badges.append(b)
      }
      if (meta?.todos) {
        const b = document.createElement('span')
        b.className = 'lt-heatmap-badge is-todo'
        b.textContent = `TODO ${meta.todos}`
        badges.append(b)
      }
      if (meta?.agentEdits) {
        const b = document.createElement('span')
        b.className = 'lt-heatmap-badge is-agent'
        b.append(createIcon('agent', 'lt-icon lt-icon-xs'), document.createTextNode(String(meta.agentEdits)))
        badges.append(b)
      }

      if (badges.childElementCount > 0) rowTop.append(badges)
      btn.append(rowTop)

      if (typeof item.words === 'number' && item.words > 0) {
        const barTrack = document.createElement('div')
        barTrack.className = 'lt-heatmap-bar-track'
        const barFill = document.createElement('div')
        barFill.className = 'lt-heatmap-bar-fill'
        barFill.style.width = `${Math.max(4, Math.round((item.words / maxWords) * 100))}%`
        barTrack.append(barFill)
        btn.append(barTrack)
      }

      btn.title = `${item.rel ?? item.file}, ${uiText('diagnosticsLocLine', { n: item.line })}`
      btn.addEventListener('click', () => {
        outlinePopover.hidden = true
        outlineBtn.setAttribute('aria-expanded', 'false')
        options.onOutlineJump?.(item)
      })
      outlinePopover.append(btn)
    }
  }

  let layoutDiffTimer: number | null = null
  let layoutDiffIdleId: number | null = null

  function cancelPendingLayoutDiffFlash(): void {
    if (layoutDiffTimer !== null) {
      clearTimeout(layoutDiffTimer)
      layoutDiffTimer = null
    }
    if (layoutDiffIdleId !== null) {
      const cic = (window as unknown as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback
      if (typeof cic === 'function') cic(layoutDiffIdleId)
      layoutDiffIdleId = null
    }
  }

  function scheduleLayoutDiffFlash(
    doc: PdfJsType.PDFDocumentProxy,
    pages: PageRecord[],
    generation: number,
    hadPrevious: boolean
  ): void {
    cancelPendingLayoutDiffFlash()
    const run = () => {
      layoutDiffTimer = null
      layoutDiffIdleId = null
      if (generation !== view.generation) return
      void runLayoutDiffFlash(doc, pages, generation, hadPrevious)
    }
    const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number })
      .requestIdleCallback
    if (typeof ric === 'function') {
      layoutDiffIdleId = ric(run, { timeout: 250 })
    } else {
      layoutDiffTimer = window.setTimeout(run, 0)
    }
  }

  const outlinePopupToken = {}
  const overflowPopupToken = {}

  function closeOutlinePopover(restoreFocus = false) {
    if (outlinePopover.hidden) return
    outlinePopover.hidden = true
    outlineBtn.setAttribute('aria-expanded', 'false')
    unregisterFloatingPopup(outlinePopupToken)
    if (restoreFocus) {
      const target = outlineBtn.offsetParent ? outlineBtn : pdfMoreBtn
      target.focus({ preventScroll: true })
    }
  }

  function openOutlinePopover() {
    notifyFloatingPopupOpened(outlinePopupToken, () => closeOutlinePopover(false))
    outlinePopover.hidden = false
    outlineBtn.setAttribute('aria-expanded', 'true')
    renderOutline()
    outlinePopover.querySelector<HTMLElement>('.lt-heatmap-item')?.focus()
  }

  outlineBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (outlinePopover.hidden) openOutlinePopover()
    else closeOutlinePopover(false)
  })

  outlinePopover.addEventListener('keydown', (e) => {
    const items = Array.from(outlinePopover.querySelectorAll<HTMLElement>('.lt-heatmap-item'))
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      closeOutlinePopover(true)
      return
    }
    if (items.length === 0) return
    const curIdx = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      const next = items[(curIdx + 1) % items.length]
      next.focus({ preventScroll: true })
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      const prev = items[(curIdx - 1 + items.length) % items.length]
      prev.focus({ preventScroll: true })
    } else if (e.key === 'Home') {
      e.preventDefault()
      items[0].focus({ preventScroll: true })
    } else if (e.key === 'End') {
      e.preventDefault()
      items[items.length - 1].focus({ preventScroll: true })
    }
  })

  const closePdfOverflowMenu = () => {
    if (pdfOverflowMenu.hidden) return
    pdfOverflowMenu.hidden = true
    pdfMoreBtn.setAttribute('aria-expanded', 'false')
    unregisterFloatingPopup(overflowPopupToken)
  }

  const openPdfOverflowMenu = () => {
    notifyFloatingPopupOpened(overflowPopupToken, closePdfOverflowMenu)
    pdfOverflowMenu.replaceChildren()
    const addOverflowAction = (
      icon: Parameters<typeof createIcon>[0],
      label: string,
      opts: { pressed?: boolean; disabled?: boolean; onClick: () => void }
    ) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `lt-insert-item${opts.pressed ? ' is-pressed' : ''}`
      btn.setAttribute('role', 'menuitem')
      btn.disabled = Boolean(opts.disabled)
      btn.append(createIcon(icon), document.createTextNode(label))
      btn.addEventListener('click', () => {
        closePdfOverflowMenu()
        opts.onClick()
      })
      pdfOverflowMenu.append(btn)
    }

    addOverflowAction('fitPage', uiText('pdfFitPage'), {
      pressed: view.zoomMode === 'fit-page',
      onClick: () => setZoomMode(view.zoomMode === 'fit-page' ? 'fit-width' : 'fit-page')
    })
    addOverflowAction('columns2', uiText('pdfTwoUp'), {
      pressed: view.layoutMode === 'two-up',
      onClick: () => setLayoutMode(view.layoutMode === 'two-up' ? 'single' : 'two-up', { notify: true })
    })
    addOverflowAction('sunMoon', uiText('pdfReaderModeToggle', { mode: readerModeLabel(view.readerMode) }), {
      onClick: () => readerModeBtn.click()
    })
    addOverflowAction('section', uiText('pdfOutlineTitle'), {
      onClick: () => openOutlinePopover()
    })
    addOverflowAction('search', uiText('pdfSearch'), {
      onClick: () => (findBar.hidden ? openFind() : closeFind())
    })
    if (view.documentClass === 'beamer' && view.pages.length > 0) {
      addOverflowAction('slides', uiText('beamerPresent'), {
        onClick: () => options.onPresentBeamer?.(readAnchor().index + 1)
      })
    }
    addOverflowAction('download', uiText('pdfSaveAsTitle'), {
      disabled: !view.bytes,
      onClick: () => {
        if (view.bytes) options.onDownload?.(view.bytes.slice(), view.showingDiff)
      }
    })
    addOverflowAction('home', uiText('pdfResetViewLabel'), {
      onClick: () => resetView()
    })

    const portal = getPortalRoot(root)
    if (pdfOverflowMenu.parentElement !== portal) portal.append(pdfOverflowMenu)
    pdfOverflowMenu.hidden = false
    pdfMoreBtn.setAttribute('aria-expanded', 'true')
    positionAnchoredPopup(pdfOverflowMenu, pdfMoreBtn, { align: 'right', gap: 4, margin: 8 })
  }

  pdfMoreBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (pdfOverflowMenu.hidden) openPdfOverflowMenu()
    else closePdfOverflowMenu()
  })

  const onDocClick = (e: MouseEvent) => {
    const t = e.target as Node | null
    if (!outlinePopover.hidden && t && !outlinePopover.contains(t) && !outlineBtn.contains(t)) {
      closeOutlinePopover(false)
    }
    if (!pdfOverflowMenu.hidden && t && !pdfOverflowMenu.contains(t) && !pdfMoreBtn.contains(t)) {
      closePdfOverflowMenu()
    }
  }
  const onDocKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (!outlinePopover.hidden) {
        e.preventDefault()
        closeOutlinePopover(true)
      } else if (!pdfOverflowMenu.hidden) {
        e.preventDefault()
        closePdfOverflowMenu()
        pdfMoreBtn.focus({ preventScroll: true })
      }
    }
  }
  document.addEventListener('click', onDocClick)
  document.addEventListener('keydown', onDocKeyDown)

  // ---- Page input & Zoom & Home/Reset & Download & Present
  pageInput.addEventListener('beforeinput', (e) => {
    if (e.data && /\D/.test(e.data)) e.preventDefault()
  })
  pageInput.addEventListener('input', () => {
    const digits = pageInput.value.replace(/\D/g, '')
    if (digits !== pageInput.value) pageInput.value = digits
  })
  const commitPage = () => {
    const val = Number(pageInput.value)
    if (pageInput.value && val >= 1) goToPage(val)
    pageInput.value = String(readAnchor().index + 1)
  }
  pageInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      commitPage()
      pageInput.blur()
    } else if (e.key === 'Escape') {
      pageInput.value = String(readAnchor().index + 1)
      pageInput.blur()
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      goToPage(readAnchor().index + 1 + (e.key === 'ArrowUp' ? -1 : 1))
      pageInput.value = String(readAnchor().index + 1)
    }
  })
  pageInput.addEventListener('focus', () => pageInput.select())
  pageInput.addEventListener('blur', commitPage)

  let pendingWheelZoom: number | null = null
  let wheelZoomTimer = 0

  function clearWheelZoomPreview(): void {
    if (wheelZoomTimer) {
      clearTimeout(wheelZoomTimer)
      wheelZoomTimer = 0
    }
    pendingWheelZoom = null
    const pagesEl = scroller.querySelector<HTMLElement>('.pages')
    if (pagesEl) {
      pagesEl.style.transform = ''
      pagesEl.style.transformOrigin = ''
    }
  }

  function setZoomMode(mode: PdfZoomMode) {
    clearWheelZoomPreview()
    view.zoomMode = mode
    if (mode !== 'custom') view.zoom = 'fit'
    else if (typeof view.zoom !== 'number') view.zoom = currentScale()
    rescale()
  }

  function setLayoutMode(mode: PdfLayoutMode, opts: { notify?: boolean } = {}) {
    clearWheelZoomPreview()
    if (view.layoutMode === mode) return
    view.layoutMode = mode
    rescale()
    if (opts.notify) options.onLayoutModeChange?.(mode)
  }

  function setZoom(zoom: 'fit' | 'fit-page' | number) {
    clearWheelZoomPreview()
    if (zoom === 'fit-page') {
      setZoomMode('fit-page')
      return
    }
    if (typeof zoom === 'number') {
      view.zoom = Number.isFinite(zoom) ? Math.min(4.0, Math.max(0.25, zoom)) : 1
      view.zoomMode = 'custom'
    } else {
      view.zoom = 'fit'
      view.zoomMode = 'fit-width'
    }
    rescale()
  }
  function nextZoomStep(scale: number, direction: 1 | -1): number {
    return direction > 0
      ? (ZOOM_STEPS.find((s) => s > scale + 0.01) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1])
      : ([...ZOOM_STEPS].reverse().find((s) => s < scale - 0.01) ?? ZOOM_STEPS[0])
  }
  function stepZoom(direction: 1 | -1) {
    setZoom(nextZoomStep(currentScale(), direction))
  }
  function resetView() {
    setZoom('fit')
    scroller.scrollLeft = Math.max(0, (scroller.scrollWidth - scroller.clientWidth) / 2)
    clampScroll()
    updateLabels()
  }
  function goToPage(pageNumber: number) {
    if (!view.pages.length) return
    const idx = Math.min(Math.max(1, Math.round(pageNumber)), view.pages.length) - 1
    const page = view.pages[idx]
    scroller.scrollTop = page.el.offsetTop - PAGE_GAP
    clampScroll()
    updateLabels()
  }

  zoomOutBtn.addEventListener('click', () => stepZoom(-1))
  zoomInBtn.addEventListener('click', () => stepZoom(1))
  zoomLabelBtn.addEventListener('click', () => setZoom('fit'))
  fitPageBtn.addEventListener('click', () => setZoomMode(view.zoomMode === 'fit-page' ? 'fit-width' : 'fit-page'))
  twoUpBtn.addEventListener('click', () => setLayoutMode(view.layoutMode === 'two-up' ? 'single' : 'two-up', { notify: true }))
  homeBtn.addEventListener('click', resetView)
  downloadBtn.addEventListener('click', () => {
    if (view.bytes) options.onDownload?.(view.bytes.slice(), view.showingDiff)
  })
  presentBtn.addEventListener('click', () => {
    if (view.pages.length === 0) return
    options.onPresentBeamer?.(readAnchor().index + 1)
  })

  root.addEventListener('keydown', (e) => {
    if (view.documentClass !== 'beamer' || view.pages.length === 0) return
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
    const target = e.target as HTMLElement | null
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
    if (e.key === 'p' || e.key === 'P') {
      e.preventDefault()
      options.onPresentBeamer?.(readAnchor().index + 1)
    }
  })

  // ---- SyncTeX double-click inverse jump
  scroller.addEventListener('dblclick', (e) => {
    const pageEl = (e.target as HTMLElement | null)?.closest?.('.page') as HTMLElement | null
    if (!pageEl || !options.onInverseSync) return
    const idx = Number(pageEl.dataset.index)
    const page = view.pages[idx]
    if (!page) return
    const rect = pageEl.getBoundingClientRect()
    e.preventDefault()
    window.getSelection()?.removeAllRanges()
    options.onInverseSync({
      page: idx + 1,
      x: (e.clientX - rect.left) / page.scale,
      y: (e.clientY - rect.top) / page.scale
    })
  })

  scroller.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return
      e.preventDefault()
      const base = pendingWheelZoom ?? currentScale()
      const next = nextZoomStep(base, e.deltaY < 0 ? 1 : -1)
      pendingWheelZoom = next
      const baseScale = currentScale()
      const pagesEl = scroller.querySelector<HTMLElement>('.pages')
      if (pagesEl && baseScale > 0) {
        pagesEl.style.transformOrigin = 'top center'
        pagesEl.style.transform = `scale(${(next / baseScale).toFixed(4)})`
      }
      const pct = Math.round(next * 100)
      zoomLabelBtn.textContent = `${pct}%`
      zoomLabelBtn.title = `${uiText('pdfZoomFitWidth')} (${pct}%)`
      clearTimeout(wheelZoomTimer)
      wheelZoomTimer = window.setTimeout(() => {
        const target = pendingWheelZoom
        wheelZoomTimer = 0
        if (target !== null) setZoom(target)
      }, 95)
    },
    { passive: false }
  )
  let scrollRaf = 0
  let placeSaveTimer: number | null = null
  const schedulePlaceNotify = () => {
    if (!options.onChange || !view.pages.length) return
    if (placeSaveTimer !== null) window.clearTimeout(placeSaveTimer)
    placeSaveTimer = window.setTimeout(() => {
      placeSaveTimer = null
      options.onChange?.()
    }, 250)
  }
  scroller.addEventListener(
    'scroll',
    () => {
      schedulePlaceNotify()
      if (scrollRaf) return
      scrollRaf = requestAnimationFrame(() => {
        scrollRaf = 0
        updateLabels()
      })
    },
    { passive: true }
  )
  scroller.addEventListener('pointerdown', (e) => {
    const layer = (e.target as HTMLElement | null)?.closest?.('.textLayer')
    if (layer && e.button === 0) layer.classList.add('selecting')
  })
  const onDocPointerUp = () => {
    scroller.querySelectorAll('.textLayer.selecting').forEach((layer) => layer.classList.remove('selecting'))
  }
  document.addEventListener('pointerup', onDocPointerUp)

  let resizeTimer = 0
  const resizeObserver = new ResizeObserver(() => {
    if (view.zoom !== 'fit') {
      clampScroll()
      return
    }
    clearTimeout(resizeTimer)
    resizeTimer = window.setTimeout(rescale, 120)
  })
  resizeObserver.observe(scroller)

  function clearDiffBanner() {
    diffBanner.hidden = true
    view.showingDiff = false
  }

  function showToast(
    message: string,
    variant: 'info' | 'success' | 'error' = 'info',
    opts?: { actionLabel?: string; onAction?: () => void }
  ) {
    root.querySelector('.lt-toast')?.remove()
    const note = document.createElement('div')
    note.className = `lt-toast lt-toast-${variant}`
    note.setAttribute('role', variant === 'error' ? 'alert' : 'status')
    const msgSpan = document.createElement('span')
    msgSpan.textContent = message
    note.append(msgSpan)
    if (opts?.actionLabel && opts?.onAction) {
      const actionBtn = document.createElement('button')
      actionBtn.type = 'button'
      actionBtn.className = 'lt-btn lt-btn-sm lt-toast-action'
      actionBtn.textContent = opts.actionLabel
      actionBtn.addEventListener('click', () => {
        note.remove()
        opts.onAction?.()
      })
      note.append(actionBtn)
    }
    root.append(note)
    setTimeout(() => note.remove(), opts?.actionLabel ? 6500 : 3500)
  }

  return {
    element: root,

    async showLivePdf(bytes, rev) {
      view.liveBytes = bytes.slice()
      if (typeof rev === 'number') {
        view.liveBuildRev = rev
      } else if (view.showingDiff) {
        view.liveBuildRev = ++view.autoRevSeq
      }
      if (view.showingDiff) return
      await renderBytes(bytes, rev)
    },

    async showDiffPdf(bytes, info) {
      view.showingDiff = true
      diffText.textContent = uiText('visualDiffBanner', { base: info.baseRev, target: info.targetRev })
      diffBanner.hidden = false
      scroller.classList.remove('lt-pdf-stale')
      await renderBytes(bytes, view.liveBuildRev)
    },

    clearDiffBanner() {
      clearDiffBanner()
      view.buildRev = view.liveBuildRev
      if (view.liveBytes) void renderBytes(view.liveBytes, view.liveBuildRev)
    },

    isShowingDiff() {
      return view.showingDiff
    },

    setStale(stale, errorCount) {
      if (view.showingDiff) {
        staleBanner.hidden = true
        scroller.classList.remove('lt-pdf-stale')
        return
      }
      const active = stale && view.pdf !== null
      scroller.classList.toggle('lt-pdf-stale', active)
      staleBanner.hidden = !active
      if (active) {
        staleText.textContent =
          typeof errorCount === 'number' && errorCount > 0
            ? `${uiText('stalePdfBanner')} (${uiPlural('errorsCount', errorCount)})`
            : uiText('stalePdfBanner')
      }
    },

    setVisible(visible) {
      view.visible = visible
      root.hidden = !visible
    },

    isVisible() {
      return view.visible
    },

    setEmpty(title, subtitle = '') {
      if (view.pdf) return
      emptyEl.hidden = false
      emptyTitle.textContent = title
      emptySub.textContent = subtitle
      remoteDisabledCard.hidden = true
      welcomeCard.hidden = (welcomeDismissed || welcomeSuppressed) && zeroTexCtas.hidden
    },

    setSuppressWelcome(suppress) {
      welcomeSuppressed = Boolean(suppress)
      if (!view.pdf && remoteDisabledCard.hidden) {
        welcomeCard.hidden = (welcomeDismissed || welcomeSuppressed) && zeroTexCtas.hidden
      }
    },

    setRemoteCompileDisabled(disabled, detail = '') {
      if (disabled) {
        if (view.pdf) return
        emptyEl.hidden = false
        emptyTitle.textContent = uiText('remoteSshLabel')
        emptySub.textContent = detail
        welcomeCard.hidden = true
        remoteDisabledCard.hidden = false
      } else {
        remoteDisabledCard.hidden = true
        if (!view.pdf) {
          welcomeCard.hidden = welcomeDismissed && zeroTexCtas.hidden
        }
      }
    },

    setDetectedEngineInfo(info) {
      detectedEngineInfo = info
      if (detectedEngineInfo) {
        welcomeEngineEl.hidden = false
        welcomeEngineEl.textContent = uiText('welcomeDetectedEngine', { engine: detectedEngineInfo })
      } else {
        welcomeEngineEl.hidden = true
        welcomeEngineEl.textContent = ''
      }
    },

    setToolsFound(found) {
      zeroTexCtas.hidden = found
      if (!found && !view.pdf) {
        emptyEl.hidden = false
        welcomeCard.hidden = false
      }
    },

    showToast,

    reveal(pageNumber, boxes) {
      const page = view.pages[pageNumber - 1]
      if (!page || !boxes.length) return
      page.el.querySelectorAll('.sync-mark').forEach((m) => m.remove())
      const marks = boxes.map((box) => {
        const mark = document.createElement('div')
        mark.className = 'sync-mark'
        Object.assign(mark.style, {
          left: `${box.x * page.scale - 2}px`,
          top: `${box.y * page.scale - 2}px`,
          width: `${box.w * page.scale + 4}px`,
          height: `${box.h * page.scale + 4}px`
        })
        page.el.append(mark)
        return mark
      })
      const top = Math.min(...boxes.map((b) => b.y)) * page.scale
      scroller.scrollTo({
        top: Math.max(0, page.el.offsetTop + top - scroller.clientHeight / 3),
        behavior: isReducedMotion() ? 'auto' : 'smooth'
      })
      const left = Math.min(...boxes.map((b) => b.x)) * page.scale
      if (left < scroller.scrollLeft || left > scroller.scrollLeft + scroller.clientWidth - 40) {
        scroller.scrollLeft = Math.max(0, left - 40)
      }
      clampScroll()
      setTimeout(() => marks.forEach((m) => m.classList.add('fade')), 1200)
      setTimeout(() => marks.forEach((m) => m.remove()), 2600)
    },

    setOutline(entries, activeRel = '', heatmapByKey) {
      view.outline = entries
      view.activeRel = activeRel
      if (heatmapByKey !== undefined) {
        view.heatmap = normalizeHeatmapMap(heatmapByKey)
      }
      if (!outlinePopover.hidden) renderOutline()
    },

    setOutlineHeatmap(heatmapByKey) {
      view.heatmap = normalizeHeatmapMap(heatmapByKey)
      if (!outlinePopover.hidden) renderOutline()
    },

    setWordCount(words) {
      view.lastWords = typeof words === 'number' && Number.isFinite(words) && words > 0 ? words : 0
      wordsSpan.hidden = view.lastWords <= 0
      wordsSpan.textContent = view.lastWords > 0 ? uiPlural('words', view.lastWords) : ''
    },

    setReaderMode(mode, opts) {
      setReaderMode(mode, opts)
    },

    getReaderMode() {
      return view.readerMode
    },

    setLayoutMode(mode, opts) {
      setLayoutMode(mode, opts)
    },

    getLayoutMode() {
      return view.layoutMode
    },

    setZoomMode,

    getZoomMode() {
      return view.zoomMode
    },

    setResolvedTheme(theme) {
      if (view.resolvedTheme === theme) return
      view.resolvedTheme = theme
      applyReaderModeUi()
      rerenderForReaderModeChange()
    },

    setLayoutDiffFlashEnabled(enabled) {
      view.layoutDiffFlashEnabled = enabled
    },

    setLabelsForDiff(labels) {
      const nextMap = new Map<string, string>()
      for (const lbl of labels) {
        if (lbl.page) nextMap.set(lbl.name, lbl.page)
      }
      const moves: FloatMoveSummary[] = []
      if (view.prevLabelPages.size > 0) {
        for (const [name, toPage] of nextMap) {
          const fromPage = view.prevLabelPages.get(name)
          if (fromPage && fromPage !== toPage) {
            moves.push({ name, fromPage, toPage })
          }
        }
      }
      view.prevLabelPages = nextMap
      if (moves.length > 0) options.onFloatMoved?.(moves)
      return moves
    },

    setDocumentClass(documentClass) {
      if (view.documentClass === documentClass) return
      view.documentClass = documentClass
      rebuildBeamerStrip()
    },

    async renderCrop(page, rect, scale = 2, cacheKey) {
      const doc = view.pdf
      if (!doc || page < 1 || page > doc.numPages) return null
      const fullKey = `${view.buildRev}:${cacheKey ?? `${page}:${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.w)},${Math.round(rect.h)}:${scale}`}`
      const cached = cropCache.get(fullKey)
      if (cached) {
        cropCache.delete(fullKey)
        cropCache.set(fullKey, cached)
        return cloneCanvas(cached)
      }
      let pdfPage: PdfJsType.PDFPageProxy
      try {
        pdfPage = view.pages[page - 1]?.pdfPage ?? (await doc.getPage(page))
      } catch {
        return null
      }
      const vp1 = pdfPage.getViewport({ scale: 1 })
      const x = Math.max(0, Math.min(vp1.width - 1, rect.x))
      const y = Math.max(0, Math.min(vp1.height - 1, rect.y))
      const w = Math.max(8, Math.min(vp1.width - x, rect.w))
      const h = Math.max(8, Math.min(vp1.height - y, rect.h))
      const renderScale = Math.max(0.5, Math.min(3, scale))
      const ratio = Math.min(window.devicePixelRatio || 1, 2)
      const totalScale = renderScale * ratio

      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(w * totalScale))
      canvas.height = Math.max(1, Math.round(h * totalScale))
      canvas.style.width = `${Math.max(1, Math.round(w * renderScale))}px`
      canvas.style.height = `${Math.max(1, Math.round(h * renderScale))}px`
      const ctx = canvas.getContext('2d', { alpha: false })
      if (!ctx) return null

      const viewport = pdfPage.getViewport({
        scale: totalScale,
        offsetX: -x * totalScale,
        offsetY: -y * totalScale
      })
      const smartDark = effectiveReaderMode() === 'smart-dark'
      try {
        await pdfPage.render({
          canvasContext: ctx,
          viewport,
          ...(smartDark ? { pageColors: SMART_DARK_COLORS } : {})
        }).promise
      } catch {
        canvas.width = 0
        canvas.height = 0
        return null
      }
      if (doc !== view.pdf) {
        canvas.width = 0
        canvas.height = 0
        return null
      }

      const result = cloneCanvas(canvas)
      const existing = cropCache.get(fullKey)
      if (existing) {
        cropCache.delete(fullKey)
        cropCachePixels = Math.max(0, cropCachePixels - existing.width * existing.height)
        existing.width = 0
        existing.height = 0
      }
      cropCache.set(fullKey, canvas)
      cropCachePixels += canvas.width * canvas.height
      while (cropCache.size > MAX_CROP_CACHE || cropCachePixels > MAX_CROP_CACHE_PIXELS) {
        const oldest = cropCache.entries().next().value as [string, HTMLCanvasElement] | undefined
        if (!oldest) break
        const [oldKey, oldCanvas] = oldest
        cropCache.delete(oldKey)
        cropCachePixels = Math.max(0, cropCachePixels - oldCanvas.width * oldCanvas.height)
        oldCanvas.width = 0
        oldCanvas.height = 0
      }
      return result
    },

    getPageHeightsPt() {
      return view.pages.map((p) => p.baseHeight)
    },

    getBuildRev() {
      return view.buildRev
    },

    async inspectPreflight() {
      const doc = view.pdf
      if (!doc) return { doubleQuestionHits: [], metadataAuthor: null, metadataCreator: null }

      let metadataAuthor: string | null = null
      let metadataCreator: string | null = null
      try {
        const meta = await doc.getMetadata()
        const info = (meta?.info ?? {}) as Record<string, unknown>
        if (typeof info.Author === 'string' && info.Author.trim()) {
          metadataAuthor = info.Author.trim()
        }
        if (typeof info.Creator === 'string' && info.Creator.trim()) {
          metadataCreator = info.Creator.trim()
        }
      } catch {
        // Ignore unreadable metadata
      }

      const doubleQuestionHits: Array<{ page: number; snippet: string }> = []
      const numPages = doc.numPages
      for (let pageNum = 1; pageNum <= numPages && doubleQuestionHits.length < 50; pageNum += 1) {
        try {
          const pdfPage = view.pages[pageNum - 1]?.pdfPage ?? (await doc.getPage(pageNum))
          const content = await pdfPage.getTextContent()
          const text = (content.items as Array<{ str?: string }>)
            .map((it) => (typeof it.str === 'string' ? it.str : ''))
            .join(' ')
            .replace(/\s+/g, ' ')
          const re = /\?\?/g
          let m: RegExpExecArray | null
          while ((m = re.exec(text)) !== null && doubleQuestionHits.length < 50) {
            const start = Math.max(0, m.index - 24)
            const end = Math.min(text.length, m.index + 26)
            const snippet = text.slice(start, end).trim()
            doubleQuestionHits.push({ page: pageNum, snippet })
          }
        } catch {
          // Ignore unreadable page
        }
      }

      return { doubleQuestionHits, metadataAuthor, metadataCreator }
    },

    openFind,
    closeFind,
    setZoom,
    stepZoom,
    resetView,
    goToPage,

    getPlace() {
      return view.pages.length ? { ...readAnchor(), zoom: view.zoom } : null
    },

    setPlace(place) {
      if (!place || !Number.isInteger(place.index)) return
      if (place.zoom === 'fit') {
        view.zoom = 'fit'
      } else if (typeof place.zoom === 'number' && Number.isFinite(place.zoom) && place.zoom > 0) {
        view.zoom = Math.min(4.0, Math.max(0.25, place.zoom))
      }
      const anchor = { index: place.index, fraction: Number(place.fraction) || 0, left: Number(place.left) || 0 }
      if (view.pages.length) {
        rescale()
        restoreAnchor(anchor)
        updateLabels()
      } else {
        view.place = anchor
      }
    },

    hasDocument() {
      return view.pdf !== null
    },

    hasFocus() {
      return root.contains(document.activeElement)
    },

    getBytes() {
      return view.bytes ? view.bytes.slice() : null
    },

    refreshLocale() {
      root.setAttribute('aria-label', uiText('pdfPane'))
      pageInput.setAttribute('aria-label', uiText('pdfPageNumberAria'))
      pageInput.title = uiText('pdfPageNumberTitle')
      zoomOutBtn.title = uiText('pdfZoomOut')
      zoomOutBtn.setAttribute('aria-label', uiText('pdfZoomOut'))
      zoomInBtn.title = uiText('pdfZoomIn')
      zoomInBtn.setAttribute('aria-label', uiText('pdfZoomIn'))
      fitPageBtn.title = uiText('pdfFitPage')
      fitPageBtn.setAttribute('aria-label', uiText('pdfFitPage'))
      twoUpBtn.title = uiText('pdfTwoUp')
      twoUpBtn.setAttribute('aria-label', uiText('pdfTwoUp'))
      homeBtn.title = uiText('pdfResetView')
      homeBtn.setAttribute('aria-label', uiText('pdfResetView'))
      presentBtn.title = `${uiText('beamerPresent')} (P)`
      presentText.textContent = uiText('beamerPresent')
      outlineBtn.title = uiText('pdfOutlineTitle')
      outlineBtn.setAttribute('aria-label', uiText('pdfOutlineAria'))
      findBtn.title = uiText('pdfSearch')
      findBtn.setAttribute('aria-label', uiText('pdfSearch'))
      downloadBtn.title = uiText('pdfSaveAsTitle')
      downloadBtn.setAttribute('aria-label', uiText('pdfSaveAsAria'))
      pdfMoreBtn.title = uiText('moreActions')
      pdfMoreBtn.setAttribute('aria-label', uiText('moreActions'))
      staleText.textContent = uiText('stalePdfBanner')
      staleErrorsBtn.textContent = uiText('openErrorsDrawer')
      returnLiveBtn.textContent = uiText('returnToLivePdf')
      findInput.placeholder = `${uiText('pdfSearch')}…`
      findInput.setAttribute('aria-label', uiText('pdfSearch'))
      findPrev.title = uiText('pdfPrevMatchTitle')
      findPrev.setAttribute('aria-label', uiText('pdfPrevMatchAria'))
      findNext.title = uiText('pdfNextMatchTitle')
      findNext.setAttribute('aria-label', uiText('pdfNextMatchAria'))
      findClose.title = uiText('pdfCloseFindTitle')
      findClose.setAttribute('aria-label', uiText('pdfCloseFindAria'))
      beamerStrip.setAttribute('aria-label', uiText('pdfSlidesStrip'))
      welcomeCard.setAttribute('aria-label', uiText('welcomeTitle'))
      welcomeTitleEl.textContent = uiText('welcomeTitle')
      welcomeDismissBtn.title = uiText('welcomeDismiss')
      welcomeDismissBtn.setAttribute('aria-label', uiText('welcomeDismiss'))
      welcomeCompileLabel.textContent = uiText('welcomeCompileCta', { keys: formatShortcut('compile') })
      pauseAutoBtn.textContent = uiText('pauseAutoCompile')
      configSshBtn.textContent = uiText('configureSshCompile')
      tipModeBtn.textContent = uiText('welcomeTipToggleMode', { keys: formatShortcut('toggle-mode') })
      tipSyncBtn.textContent = uiText('welcomeTipSyncTex')
      tipAgentBtn.textContent = uiText('welcomeTipReviewAgent')
      remoteDisabledCard.setAttribute('aria-label', uiText('sshSetupTitle'))
      remoteTitleText.textContent = uiText('sshSetupTitle')
      remoteBodyEl.textContent = uiText('sshSetupIntro')
      remoteEnableBtn.textContent = uiText('sshSetupEnableBtn')
      remoteConfigBtn.textContent = uiText('configureSshCompile')
      if (view.lastWords > 0) wordsSpan.textContent = uiPlural('words', view.lastWords)
      applyReaderModeUi()
      updateLabels()
      reportFind()
    },

    destroy() {
      cancelPendingLayoutDiffFlash()
      clearWheelZoomPreview()
      unregisterFloatingPopup(outlinePopupToken)
      unregisterFloatingPopup(overflowPopupToken)
      clearTimeout(findTimer)
      clearTimeout(resizeTimer)
      if (placeSaveTimer !== null) {
        window.clearTimeout(placeSaveTimer)
        placeSaveTimer = null
      }
      if (scrollRaf) {
        cancelAnimationFrame(scrollRaf)
        scrollRaf = 0
      }
      resizeObserver.disconnect()
      view.observer?.disconnect()
      view.stripObserver?.disconnect()
      clearBeamerThumbLru()
      find.texts = null
      if (view.loadingTask) {
        void view.loadingTask.destroy().catch(() => undefined)
        view.loadingTask = null
      }
      for (const page of view.pages) evictPageCanvas(page)
      clearCropCache()
      void view.pdf?.destroy()
      document.removeEventListener('click', onDocClick)
      document.removeEventListener('keydown', onDocKeyDown)
      document.removeEventListener('pointerup', onDocPointerUp)
      pdfOverflowMenu.remove()
      root.remove()
    }
  }
}
