// Unified single-window 3-zone toolbar for Lumen TeX:
// Left: Visual | Code, Editing | Suggesting, CollabBadge, Host badge
// Center: LaTeX formatting (visible in Visual mode only)
// Right: Contextual Agent Edits / Venue Budget / Review / Save, Heartbeat status pill, PDF toggle, Compile, and ⋯ Overflow menu
import { uiPlural, uiText } from '../i18n/index'
import type { VenueBudgetStatus } from '../latex/venues'
import type { BuildSnapshot, BuildStatus } from '../protocol'
import { formatShortcut } from '../shortcuts'
import { createIcon } from './icons'

export type EditorMode = 'visual' | 'code'
export type FormatAction = 'bold' | 'italic' | 'math' | 'section' | 'link' | 'figure' | 'table'

export interface VenueBudgetOverride {
  limit: number
  unit: 'pages' | 'words'
  modeLabel?: string
}

export interface VenueBudgetMeta {
  venueName?: string
  baseLimit?: number
  cameraReadyBonus?: number
  isManualOverride?: boolean
}

export interface ToolbarOptions {
  onModeChange: (mode: EditorMode) => void
  onFormat: (action: FormatAction) => void
  onToggleFiles: () => void
  onTogglePdf: () => void
  onToggleDiagnostics: () => void
  onToggleReview: () => void
  onCompile: () => void
  onSave?: () => void
  onToggleDiff?: () => void
  onSuggestingChange?: (suggesting: boolean) => void
  onOpenPalette?: () => void
  onOpenShortcuts?: () => void
  onToggleFocus?: () => void
  onRunPreflight?: () => void
  onCycleAgentEdits?: () => void
  onBudgetOverride?: (override: VenueBudgetOverride | null) => void
  onInsertBudgetComment?: (override: VenueBudgetOverride) => void
}

export interface ToolbarController {
  element: HTMLElement
  editorBar: HTMLElement
  collabSlot: HTMLElement
  setCollabElement(el: HTMLElement | null): void
  setMode(mode: EditorMode, options?: { disabled?: boolean; reason?: string }): void
  setSuggesting(on: boolean, options?: { disabled?: boolean; reason?: string }): void
  setFilesOpen(open: boolean): void
  setPdfOpen(open: boolean): void
  setDiagnosticsOpen(open: boolean): void
  setReviewOpen(open: boolean): void
  setDiffOpen(open: boolean): void
  setFocusOpen(open: boolean): void
  setReviewBadge(count: number): void
  /** @deprecated Alias for `setReviewBadge`. */
  setReviewCount(count: number): void
  setVenueBudget(status: VenueBudgetStatus | null, meta?: VenueBudgetMeta): void
  setAgentEditCount(count: number): void
  setDirty(dirty: boolean, fileName?: string): void
  setPageCount?(pages: number): void
  setBuildState(snapshot: BuildSnapshot | null): void
  setCustomStatus(status: BuildStatus, label: string, title?: string): void
  setCompileEnabled(enabled: boolean): void
  destroy(): void
}

const SVG_NS = 'http://www.w3.org/2000/svg'
const formatMs = (ms: number) =>
  typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0
    ? '0 ms'
    : ms < 1000
      ? `${Math.round(ms)} ms`
      : `${(ms / 1000).toFixed(1)} s`

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 2000
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2)
}

export function createToolbar(options: ToolbarOptions): ToolbarController {
  const root = document.createElement('header')
  root.className = 'lt-toolbar'
  root.setAttribute('role', 'toolbar')
  root.setAttribute('aria-label', uiText('toolbarAriaLabel'))

  // ---- Zone 1 (Left): Mode + Suggesting + Collab + Host
  const leftZone = document.createElement('div')
  leftZone.className = 'lt-toolbar-zone lt-toolbar-left'

  const modeGroup = document.createElement('div')
  modeGroup.className = 'lt-segmented'
  modeGroup.setAttribute('role', 'group')
  modeGroup.setAttribute('aria-label', uiText('editorModeAriaLabel'))

  const codeBtn = document.createElement('button')
  codeBtn.type = 'button'
  codeBtn.className = 'lt-seg-btn'
  codeBtn.dataset.mode = 'code'
  codeBtn.title = uiText('codeModeTitle', { keys: formatShortcut('toggle-mode') })
  codeBtn.append(createIcon('code'), document.createTextNode(uiText('code')))

  const visualBtn = document.createElement('button')
  visualBtn.type = 'button'
  visualBtn.className = 'lt-seg-btn is-active'
  visualBtn.dataset.mode = 'visual'
  visualBtn.title = uiText('visualTitle')
  visualBtn.append(createIcon('eye'), document.createTextNode(uiText('visual')))

  codeBtn.addEventListener('click', () => options.onModeChange('code'))
  visualBtn.addEventListener('click', () => options.onModeChange('visual'))
  modeGroup.append(visualBtn, codeBtn)

  const editModeGroup = document.createElement('div')
  editModeGroup.className = 'lt-segmented lt-suggesting-switch'
  editModeGroup.setAttribute('role', 'radiogroup')
  editModeGroup.setAttribute('aria-label', uiText('suggestingMode'))

  const editingRadio = document.createElement('button')
  editingRadio.type = 'button'
  editingRadio.className = 'lt-seg-btn is-active'
  editingRadio.setAttribute('role', 'radio')
  editingRadio.setAttribute('aria-checked', 'true')
  editingRadio.title = uiText('editingMode')
  editingRadio.append(createIcon('suggest'), document.createTextNode(uiText('editingMode')))

  const suggestingRadio = document.createElement('button')
  suggestingRadio.type = 'button'
  suggestingRadio.className = 'lt-seg-btn'
  suggestingRadio.setAttribute('role', 'radio')
  suggestingRadio.setAttribute('aria-checked', 'false')
  suggestingRadio.title = uiText('suggestingModeToggle', { keys: formatShortcut('toggle-suggesting') })
  suggestingRadio.append(createIcon('suggesting'), document.createTextNode(uiText('suggestingMode')))

  editingRadio.addEventListener('click', () => {
    if (!editingRadio.disabled) options.onSuggestingChange?.(false)
  })
  suggestingRadio.addEventListener('click', () => {
    if (!suggestingRadio.disabled) options.onSuggestingChange?.(true)
  })
  editModeGroup.append(editingRadio, suggestingRadio)

  const collabSlot = document.createElement('div')
  collabSlot.className = 'lt-toolbar-collab-slot'

  const hostBadge = document.createElement('span')
  hostBadge.className = 'lt-host-badge'
  hostBadge.hidden = true

  leftZone.append(modeGroup, editModeGroup, collabSlot, hostBadge)

  // ---- Zone 2 (Center / editorBar): Visual-only formatting + Quick palette
  const editorBar = document.createElement('div')
  editorBar.className = 'lt-editor-bar lt-toolbar-center'
  editorBar.setAttribute('role', 'toolbar')
  editorBar.setAttribute('aria-label', uiText('editorControlsAriaLabel'))

  const formatGroup = document.createElement('div')
  formatGroup.className = 'lt-toolbar-group lt-format-group'
  formatGroup.setAttribute('role', 'group')
  formatGroup.setAttribute('aria-label', uiText('latexFormattingAriaLabel'))

  const inlineFmtDefs: Array<{ action: FormatAction; icon: Parameters<typeof createIcon>[0]; title: string }> = [
    { action: 'bold', icon: 'bold', title: uiText('bold', { keys: formatShortcut('bold') }) },
    { action: 'italic', icon: 'italic', title: uiText('italic', { keys: formatShortcut('italic') }) },
    { action: 'math', icon: 'math', title: uiText('inlineMath', { keys: formatShortcut('insert-inline-math') }) }
  ]

  const insertMenuDefs: Array<{ action: FormatAction; icon: Parameters<typeof createIcon>[0]; label: string; title: string }> = [
    { action: 'section', icon: 'section', label: uiText('styleSection'), title: uiText('insertSectionTitle') },
    { action: 'link', icon: 'link', label: uiText('link', { keys: '' }).replace(/\s*\(\)\s*$/, ''), title: uiText('insertLinkTitle', { keys: formatShortcut('insert-link') }) },
    { action: 'figure', icon: 'image', label: uiText('insertFigure'), title: uiText('insertFigureTitle') },
    { action: 'table', icon: 'table', label: uiText('insertTable'), title: uiText('insertTableTitle') }
  ]

  const fmtButtons: HTMLButtonElement[] = []
  for (const def of inlineFmtDefs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'lt-icon-btn'
    btn.title = def.title
    btn.setAttribute('aria-label', def.title)
    btn.append(createIcon(def.icon))
    btn.addEventListener('click', () => options.onFormat(def.action))
    formatGroup.append(btn)
    fmtButtons.push(btn)
  }

  const insertWrap = document.createElement('div')
  insertWrap.className = 'lt-insert-wrap'
  const insertBtn = document.createElement('button')
  insertBtn.type = 'button'
  insertBtn.className = 'lt-icon-btn lt-insert-btn'
  insertBtn.title = uiText('insertBlockTitle')
  insertBtn.setAttribute('aria-label', uiText('insertBlockAriaLabel'))
  insertBtn.setAttribute('aria-haspopup', 'menu')
  insertBtn.setAttribute('aria-expanded', 'false')
  insertBtn.append(createIcon('plus'))
  fmtButtons.push(insertBtn)

  const insertMenu = document.createElement('div')
  insertMenu.className = 'lt-insert-menu'
  insertMenu.setAttribute('role', 'menu')
  insertMenu.hidden = true

  const closeInsertMenu = () => {
    if (insertMenu.hidden) return
    insertMenu.hidden = true
    insertBtn.setAttribute('aria-expanded', 'false')
  }

  for (const def of insertMenuDefs) {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'lt-insert-item'
    item.setAttribute('role', 'menuitem')
    item.title = def.title
    item.append(createIcon(def.icon), document.createTextNode(def.label))
    item.addEventListener('click', () => {
      closeInsertMenu()
      options.onFormat(def.action)
    })
    insertMenu.append(item)
  }

  insertBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (insertBtn.disabled) return
    const nextOpen = insertMenu.hidden
    insertMenu.hidden = !nextOpen
    insertBtn.setAttribute('aria-expanded', String(nextOpen))
  })

  insertWrap.append(insertBtn, insertMenu)
  formatGroup.append(insertWrap)
  editorBar.append(formatGroup)

  // ---- Zone 3 (Right): Contextual items + Heartbeat Status + PDF + Compile + Overflow (⋯)
  const rightZone = document.createElement('div')
  rightZone.className = 'lt-toolbar-zone lt-toolbar-right'

  // Contextual: Agent Edit Lens chip (revealed when pending edits > 0)
  const agentEditsBtn = document.createElement('button')
  agentEditsBtn.type = 'button'
  agentEditsBtn.className = 'lt-btn lt-btn-sm lt-agent-edits-chip'
  agentEditsBtn.hidden = true
  agentEditsBtn.title = uiText('agentEditsTooltip')
  const agentEditsLabel = document.createElement('span')
  agentEditsBtn.append(createIcon('agent'), agentEditsLabel)
  agentEditsBtn.addEventListener('click', () => options.onCycleAgentEdits?.())

  // Contextual: Venue Budget Gauge SVG progress ring + right-click quick-edit popover
  const venueWrap = document.createElement('div')
  venueWrap.className = 'lt-budget-wrap'
  venueWrap.hidden = true

  const venueGaugeBtn = document.createElement('button')
  venueGaugeBtn.type = 'button'
  venueGaugeBtn.className = 'lt-btn lt-btn-sm lt-venue-gauge'
  venueGaugeBtn.dataset.tone = 'ok'

  const RING_RADIUS = 7
  const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS
  const ringSvg = document.createElementNS(SVG_NS, 'svg')
  ringSvg.setAttribute('viewBox', '0 0 18 18')
  ringSvg.setAttribute('aria-hidden', 'true')
  ringSvg.setAttribute('class', 'lt-venue-ring')

  const ringTrack = document.createElementNS(SVG_NS, 'circle')
  ringTrack.setAttribute('cx', '9')
  ringTrack.setAttribute('cy', '9')
  ringTrack.setAttribute('r', String(RING_RADIUS))
  ringTrack.setAttribute('class', 'lt-venue-ring-track')

  const ringFill = document.createElementNS(SVG_NS, 'circle')
  ringFill.setAttribute('cx', '9')
  ringFill.setAttribute('cy', '9')
  ringFill.setAttribute('r', String(RING_RADIUS))
  ringFill.setAttribute('class', 'lt-venue-ring-fill')
  ringFill.setAttribute('stroke-dasharray', RING_CIRCUMFERENCE.toFixed(2))
  ringFill.setAttribute('stroke-dashoffset', RING_CIRCUMFERENCE.toFixed(2))
  ringFill.setAttribute('transform', 'rotate(-90 9 9)')

  ringSvg.append(ringTrack, ringFill)
  const venueLabel = document.createElement('span')
  venueLabel.className = 'lt-venue-label'
  venueGaugeBtn.append(ringSvg, venueLabel)

  const budgetPopover = document.createElement('div')
  budgetPopover.className = 'lt-budget-popover'
  budgetPopover.setAttribute('role', 'dialog')
  budgetPopover.setAttribute('aria-label', uiText('budgetEditAriaLabel'))
  budgetPopover.hidden = true

  const budgetHead = document.createElement('div')
  budgetHead.className = 'lt-budget-pop-head'
  const budgetTitle = document.createElement('span')
  budgetTitle.className = 'lt-budget-pop-title'
  const budgetBadge = document.createElement('span')
  budgetBadge.className = 'lt-budget-pop-badge'
  budgetHead.append(budgetTitle, budgetBadge)

  const budgetPresets = document.createElement('div')
  budgetPresets.className = 'lt-budget-presets'

  const budgetForm = document.createElement('form')
  budgetForm.className = 'lt-budget-form'
  const budgetInput = document.createElement('input')
  budgetInput.type = 'number'
  budgetInput.className = 'lt-input lt-budget-input'
  budgetInput.min = '1'
  budgetInput.step = 'any'
  budgetInput.setAttribute('aria-label', uiText('budgetLimitAriaLabel'))
  const budgetUnit = document.createElement('select')
  budgetUnit.className = 'lt-select lt-budget-unit'
  budgetUnit.setAttribute('aria-label', uiText('budgetUnitAriaLabel'))
  const optPages = document.createElement('option')
  optPages.value = 'pages'
  optPages.textContent = uiText('budgetPages')
  const optWords = document.createElement('option')
  optWords.value = 'words'
  optWords.textContent = uiText('budgetWords')
  budgetUnit.append(optPages, optWords)
  const budgetApplyBtn = document.createElement('button')
  budgetApplyBtn.type = 'submit'
  budgetApplyBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
  budgetApplyBtn.textContent = uiText('budgetApply')
  budgetForm.append(budgetInput, budgetUnit, budgetApplyBtn)

  const budgetFooter = document.createElement('div')
  budgetFooter.className = 'lt-budget-pop-footer'
  const budgetSaveTexBtn = document.createElement('button')
  budgetSaveTexBtn.type = 'button'
  budgetSaveTexBtn.className = 'lt-btn lt-btn-sm'
  budgetSaveTexBtn.textContent = uiText('budgetSaveInTex')
  budgetSaveTexBtn.title = uiText('budgetSaveInTexTitle')
  const budgetResetBtn = document.createElement('button')
  budgetResetBtn.type = 'button'
  budgetResetBtn.className = 'lt-btn lt-btn-sm'
  budgetResetBtn.textContent = uiText('budgetResetAuto')
  budgetFooter.append(budgetSaveTexBtn, budgetResetBtn)

  budgetPopover.append(budgetHead, budgetPresets, budgetForm, budgetFooter)
  venueWrap.append(venueGaugeBtn, budgetPopover)

  let lastBudgetStatus: VenueBudgetStatus | null = null
  let lastBudgetMeta: VenueBudgetMeta = {}

  const closeBudgetPopover = () => {
    budgetPopover.hidden = true
  }

  const readBudgetFormOverride = (): VenueBudgetOverride | null => {
    const val = Number(budgetInput.value)
    if (!Number.isFinite(val) || val <= 0) return null
    const unit = budgetUnit.value === 'words' ? 'words' : 'pages'
    return { limit: unit === 'words' ? Math.round(val) : Math.round(val * 10) / 10, unit }
  }

  const openBudgetPopover = () => {
    if (!lastBudgetStatus) return
    const venueName = lastBudgetMeta.venueName || lastBudgetStatus.config.venue || 'Venue Budget'
    budgetTitle.textContent = venueName
    budgetBadge.textContent = lastBudgetMeta.isManualOverride
      ? uiText('budgetCustom')
      : lastBudgetStatus.config.source === 'magic'
        ? '% !LUMEN'
        : uiText('budgetAuto')

    budgetInput.value = String(lastBudgetStatus.limit)
    budgetUnit.value = lastBudgetStatus.config.unit

    budgetPresets.replaceChildren()
    const base = lastBudgetMeta.baseLimit
    const bonus = lastBudgetMeta.cameraReadyBonus ?? lastBudgetStatus.config.cameraReadyBonus
    if (lastBudgetStatus.config.unit === 'pages' && base && bonus && bonus > 0) {
      budgetPresets.hidden = false
      const reviewBtnPreset = document.createElement('button')
      reviewBtnPreset.type = 'button'
      reviewBtnPreset.className = `lt-btn lt-btn-sm${lastBudgetStatus.limit === base ? ' is-pressed' : ''}`
      reviewBtnPreset.textContent = uiText('budgetReviewPreset', { limit: base })
      reviewBtnPreset.addEventListener('click', () => {
        options.onBudgetOverride?.({ limit: base, unit: 'pages', modeLabel: 'Review' })
        closeBudgetPopover()
      })
      const crLimit = base + bonus
      const crBtnPreset = document.createElement('button')
      crBtnPreset.type = 'button'
      crBtnPreset.className = `lt-btn lt-btn-sm${lastBudgetStatus.limit === crLimit ? ' is-pressed' : ''}`
      crBtnPreset.textContent = uiText('budgetCameraReadyPreset', { limit: crLimit })
      crBtnPreset.addEventListener('click', () => {
        options.onBudgetOverride?.({ limit: crLimit, unit: 'pages', modeLabel: 'Camera-ready' })
        closeBudgetPopover()
      })
      budgetPresets.append(reviewBtnPreset, crBtnPreset)
    } else {
      budgetPresets.hidden = true
    }

    budgetResetBtn.hidden = !lastBudgetMeta.isManualOverride
    budgetPopover.hidden = false
    budgetInput.focus()
    budgetInput.select()
  }

  budgetForm.addEventListener('submit', (e) => {
    e.preventDefault()
    const next = readBudgetFormOverride()
    if (!next) return
    options.onBudgetOverride?.(next)
    closeBudgetPopover()
  })

  budgetSaveTexBtn.addEventListener('click', () => {
    const next = readBudgetFormOverride()
    if (!next) return
    options.onInsertBudgetComment?.(next)
    closeBudgetPopover()
  })

  budgetResetBtn.addEventListener('click', () => {
    options.onBudgetOverride?.(null)
    closeBudgetPopover()
  })

  venueGaugeBtn.addEventListener('click', () => {
    closeBudgetPopover()
    options.onRunPreflight?.()
  })
  venueGaugeBtn.addEventListener('contextmenu', (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (budgetPopover.hidden) openBudgetPopover()
    else closeBudgetPopover()
  })

  // Contextual: Review button (revealed when comments/suggestions exist or rail open)
  const reviewBtn = document.createElement('button')
  reviewBtn.type = 'button'
  reviewBtn.className = 'lt-btn lt-toggle-btn lt-review-btn'
  reviewBtn.title = uiText('toggleReviewRail')
  reviewBtn.setAttribute('aria-pressed', 'false')
  reviewBtn.hidden = true
  const reviewLabel = document.createElement('span')
  reviewLabel.textContent = uiText('review')
  const reviewCount = document.createElement('span')
  reviewCount.className = 'lt-pill-count'
  reviewCount.hidden = true
  reviewBtn.append(createIcon('rail'), reviewLabel, reviewCount)
  reviewBtn.addEventListener('click', () => options.onToggleReview())

  // Contextual: Save button (shown when active secondary file is dirty)
  const saveBtn = document.createElement('button')
  saveBtn.type = 'button'
  saveBtn.className = 'lt-btn lt-save-btn'
  saveBtn.title = uiText('saveFile', { keys: formatShortcut('save') })
  saveBtn.hidden = true
  saveBtn.append(createIcon('save'), document.createTextNode(uiText('saveBtnLabel')))
  saveBtn.addEventListener('click', () => options.onSave?.())

  // Heartbeat status pill (clickable when errors/warnings exist to open Diagnostics drawer)
  const statusPill = document.createElement('button')
  statusPill.type = 'button'
  statusPill.className = 'lt-status-pill is-idle'
  statusPill.setAttribute('role', 'status')
  const statusDot = document.createElement('span')
  statusDot.className = 'lt-status-dot'
  const statusText = document.createElement('span')
  statusText.className = 'lt-status-text'
  statusText.textContent = uiText('buildIdle')
  statusPill.append(statusDot, statusText)
  statusPill.addEventListener('click', () => options.onToggleDiagnostics())

  // PDF toggle
  const pdfBtn = document.createElement('button')
  pdfBtn.type = 'button'
  pdfBtn.className = 'lt-btn lt-toggle-btn is-pressed'
  pdfBtn.title = uiText('togglePdf', { keys: formatShortcut('toggle-pdf') })
  pdfBtn.setAttribute('aria-pressed', 'true')
  pdfBtn.append(createIcon('pdf'), document.createTextNode(uiText('pdfBtnLabel')))
  pdfBtn.addEventListener('click', () => options.onTogglePdf())

  // Compile button with rolling-median shimmer
  const compileBtn = document.createElement('button')
  compileBtn.type = 'button'
  compileBtn.className = 'lt-btn lt-primary-btn lt-compile-btn'
  compileBtn.title = uiText('compileLatexTitle', { keys: formatShortcut('compile') })
  const compileShimmer = document.createElement('span')
  compileShimmer.className = 'lt-compile-shimmer'
  compileShimmer.setAttribute('aria-hidden', 'true')
  const compileLabel = document.createElement('span')
  compileLabel.textContent = uiText('compile')
  compileBtn.append(compileShimmer, createIcon('play'), compileLabel)
  compileBtn.addEventListener('click', () => options.onCompile())

  // Overflow (⋯) menu holding Files, Errors, Review, Diff, Preflight, Focus, Palette, Shortcuts
  const overflowWrap = document.createElement('div')
  overflowWrap.className = 'lt-overflow-wrap'
  const moreBtn = document.createElement('button')
  moreBtn.type = 'button'
  moreBtn.className = 'lt-icon-btn lt-more-btn'
  moreBtn.title = uiText('toolbarMoreTitle')
  moreBtn.setAttribute('aria-label', uiText('toolbarMore'))
  moreBtn.setAttribute('aria-haspopup', 'menu')
  moreBtn.setAttribute('aria-expanded', 'false')
  moreBtn.append(createIcon('more'))

  const overflowMenu = document.createElement('div')
  overflowMenu.className = 'lt-overflow-menu'
  overflowMenu.setAttribute('role', 'menu')
  overflowMenu.hidden = true

  const closeOverflowMenu = () => {
    if (overflowMenu.hidden) return
    overflowMenu.hidden = true
    moreBtn.setAttribute('aria-expanded', 'false')
  }

  const mkOverflowItem = (
    id: string,
    icon: Parameters<typeof createIcon>[0],
    label: string,
    shortcutKey: string | undefined,
    onClick: () => void
  ): HTMLButtonElement => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'lt-insert-item lt-overflow-item'
    btn.dataset.overflowId = id
    btn.setAttribute('role', 'menuitem')
    const main = document.createElement('span')
    main.className = 'lt-overflow-item-main'
    const lbl = document.createElement('span')
    lbl.className = 'lt-overflow-item-label'
    lbl.textContent = label
    main.append(createIcon(icon), lbl)
    btn.append(main)
    if (shortcutKey) {
      const sc = document.createElement('span')
      sc.className = 'lt-overflow-item-shortcut lt-muted'
      sc.textContent = shortcutKey
      btn.append(sc)
    }
    btn.addEventListener('click', () => {
      closeOverflowMenu()
      onClick()
    })
    overflowMenu.append(btn)
    return btn
  }

  const ovFiles = mkOverflowItem('files', 'files', uiText('projectFiles'), undefined, () => options.onToggleFiles())
  const ovErrors = mkOverflowItem('errors', 'errors', uiText('errorsAndWarnings'), undefined, () =>
    options.onToggleDiagnostics()
  )
  const ovReview = mkOverflowItem('review', 'rail', uiText('review'), undefined, () => options.onToggleReview())
  const ovDiff = mkOverflowItem('diff', 'diff', uiText('diffAndSync'), undefined, () => options.onToggleDiff?.())
  mkOverflowItem('preflight', 'preflight', uiText('preflightRun'), undefined, () => options.onRunPreflight?.())
  const ovFocus = mkOverflowItem(
    'focus',
    'focus',
    uiText('focusMode', { keys: '' }).replace(/\s*\(\)\s*$/, ''),
    formatShortcut('toggle-focus'),
    () => options.onToggleFocus?.()
  )
  mkOverflowItem('palette', 'palette', uiText('paletteAriaLabel'), formatShortcut('palette'), () =>
    options.onOpenPalette?.()
  )
  mkOverflowItem('shortcuts', 'keyboard', uiText('shortcutsSheetTitle'), formatShortcut('shortcuts-sheet'), () =>
    options.onOpenShortcuts?.()
  )

  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    const nextOpen = overflowMenu.hidden
    overflowMenu.hidden = !nextOpen
    moreBtn.setAttribute('aria-expanded', String(nextOpen))
  })

  overflowWrap.append(moreBtn, overflowMenu)

  const onDocPointerDown = (e: Event) => {
    if (!insertWrap.contains(e.target as Node)) closeInsertMenu()
    if (!venueWrap.contains(e.target as Node)) closeBudgetPopover()
    if (!overflowWrap.contains(e.target as Node)) closeOverflowMenu()
  }
  const onDocKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      closeInsertMenu()
      closeBudgetPopover()
      closeOverflowMenu()
    }
  }
  document.addEventListener('pointerdown', onDocPointerDown)
  document.addEventListener('keydown', onDocKeyDown)

  rightZone.append(agentEditsBtn, venueWrap, reviewBtn, saveBtn, statusPill, pdfBtn, compileBtn, overflowWrap)
  root.append(leftZone, editorBar, rightZone)

  const recentDurations: number[] = []
  let lastRecordedRev = -1
  let lastPageCount = 0
  let lastSnapshot: BuildSnapshot | null = null
  let reviewBadgeCount = 0
  let reviewOpenState = false

  function syncReviewBtnVisibility(): void {
    reviewBtn.hidden = reviewBadgeCount <= 0 && !reviewOpenState
  }

  function setReviewBadge(count: number) {
    reviewBadgeCount = count
    reviewCount.hidden = count <= 0
    reviewCount.textContent = String(count)
    syncReviewBtnVisibility()
  }

  function renderBuildStatus(snapshot: BuildSnapshot | null): void {
    lastSnapshot = snapshot
    if (!snapshot) {
      hostBadge.hidden = true
      compileBtn.classList.remove('is-compiling')
      compileLabel.textContent = uiText('compile')
      const idleText = lastPageCount > 0 ? `${lastPageCount} pp` : uiText('buildIdle')
      setCustomStatus('idle', idleText, '')
      ovErrors.querySelector('.lt-overflow-item-label')!.textContent = uiText('errorsCountBadge', { n: 0 })
      return
    }

    if (snapshot.isRemote) {
      hostBadge.hidden = false
      hostBadge.textContent = snapshot.hostLabel ? uiText('sshHostLabel', { host: snapshot.hostLabel }) : uiText('remoteSshLabel')
      hostBadge.title = uiText('compilingRemoteHost', { root: snapshot.root })
    } else {
      hostBadge.hidden = true
    }

    const issues = snapshot.result?.issues ?? []
    const errors = issues.filter((i) => i.severity === 'error').length
    const warnings = issues.filter((i) => i.severity === 'warning').length
    ovErrors.querySelector('.lt-overflow-item-label')!.textContent = uiText('errorsCountBadge', { n: errors })

    const engineDesc = `${snapshot.result?.usedLatexmk ? `latexmk + ${snapshot.engine}` : snapshot.engine}${snapshot.result?.usedPreamble ? ' (cached preamble)' : ''}`

    if (snapshot.status === 'compiling') {
      const medianMs = computeMedian(recentDurations)
      compileBtn.classList.add('is-compiling')
      compileBtn.style.setProperty('--lt-compile-eta-ms', `${Math.max(400, medianMs)}ms`)
      compileLabel.textContent = uiText('compiling')
      setCustomStatus('compiling', uiText('compiling'), `${snapshot.root}\n${engineDesc}`)
      return
    }

    compileBtn.classList.remove('is-compiling')
    compileLabel.textContent = uiText('compile')

    if (!snapshot.result) {
      const idleText = lastPageCount > 0 ? `${lastPageCount} pp` : uiText('buildIdle')
      setCustomStatus('idle', idleText, snapshot.root)
      return
    }

    if (snapshot.result.durationMs > 0 && snapshot.rev !== lastRecordedRev) {
      lastRecordedRev = snapshot.rev
      recentDurations.push(snapshot.result.durationMs)
      if (recentDurations.length > 7) recentDurations.shift()
    }

    const dur = formatMs(snapshot.result.durationMs)
    const pagesSuffix = lastPageCount > 0 ? ` · ${lastPageCount} pp` : ''
    let label =
      snapshot.status === 'ok'
        ? `${dur}${pagesSuffix}`
        : snapshot.status === 'warnings'
          ? `${dur} · ${warnings}w${pagesSuffix}`
          : errors > 0
            ? uiText('compileFailedCount', { n: errors })
            : uiText('buildFailed')
    if (snapshot.upload?.state === 'synced') label += ` · ${uiText('uploadSynced')}`
    else if (snapshot.upload?.state === 'syncing') label += ` · ${uiText('uploadSyncing')}`

    const title = `${snapshot.root}\n${engineDesc}, ${dur}\nOutput: ${snapshot.outDir}${
      snapshot.upload?.message ? `\nSync: ${snapshot.upload.message}` : ''
    }`
    setCustomStatus(snapshot.status, label, title)
  }

  function setCustomStatus(status: BuildStatus, label: string, title = '') {
    statusPill.className = `lt-status-pill is-${status}`
    statusText.textContent = label
    statusPill.title = title
  }

  return {
    element: root,
    editorBar,
    collabSlot,

    setCollabElement(el) {
      collabSlot.replaceChildren()
      if (el) collabSlot.append(el)
    },

    setMode(mode, opts = {}) {
      const disabled = Boolean(opts.disabled)
      const isVisual = mode === 'visual' && !disabled
      visualBtn.disabled = disabled
      visualBtn.classList.toggle('is-active', isVisual)
      codeBtn.classList.toggle('is-active', mode === 'code' || disabled)
      visualBtn.title = disabled ? opts.reason || uiText('visualModeOnlyTex') : uiText('visualTitle')
      for (const btn of fmtButtons) btn.disabled = !isVisual
      // Center formatting bar is visible in Visual mode only
      editorBar.hidden = !isVisual
    },

    setSuggesting(on, opts = {}) {
      const disabled = Boolean(opts.disabled)
      editingRadio.disabled = disabled
      suggestingRadio.disabled = disabled
      editingRadio.classList.toggle('is-active', !on)
      suggestingRadio.classList.toggle('is-active', on)
      editingRadio.setAttribute('aria-checked', String(!on))
      suggestingRadio.setAttribute('aria-checked', String(on))
      const tip = disabled
        ? opts.reason || uiText('readOnly')
        : uiText('suggestingModeToggle', { keys: formatShortcut('toggle-suggesting') })
      suggestingRadio.title = tip
      editingRadio.title = disabled ? opts.reason || uiText('readOnly') : uiText('editingMode')
    },

    setFilesOpen(open) {
      ovFiles.classList.toggle('is-pressed', open)
    },

    setPdfOpen(open) {
      pdfBtn.classList.toggle('is-pressed', open)
      pdfBtn.setAttribute('aria-pressed', String(open))
    },

    setDiagnosticsOpen(open) {
      ovErrors.classList.toggle('is-pressed', open)
    },

    setReviewOpen(open) {
      reviewOpenState = open
      reviewBtn.classList.toggle('is-pressed', open)
      reviewBtn.setAttribute('aria-pressed', String(open))
      ovReview.classList.toggle('is-pressed', open)
      syncReviewBtnVisibility()
    },

    setDiffOpen(open) {
      ovDiff.classList.toggle('is-pressed', open)
    },

    setFocusOpen(open) {
      ovFocus.classList.toggle('is-pressed', open)
    },

    setReviewBadge,
    setReviewCount: setReviewBadge,

    setVenueBudget(status, meta = {}) {
      lastBudgetStatus = status
      lastBudgetMeta = meta
      if (!status) {
        venueWrap.hidden = true
        closeBudgetPopover()
        return
      }
      venueWrap.hidden = false
      venueGaugeBtn.dataset.tone = status.tone
      venueLabel.textContent = status.label
      const clamped = Math.max(0, Math.min(1, status.ratio))
      const offset = RING_CIRCUMFERENCE * (1 - clamped)
      ringFill.setAttribute('stroke-dashoffset', offset.toFixed(2))
      const abstractInfo =
        status.abstractUsed !== undefined && status.abstractLimit !== undefined
          ? `\n${uiText('budgetAbstractInfo', { used: status.abstractUsed, limit: status.abstractLimit })}`
          : ''
      venueGaugeBtn.title = `${status.tooltip}${abstractInfo}\n${uiText('budgetClickHint')}`
    },

    setAgentEditCount(count) {
      if (count <= 0) {
        agentEditsBtn.hidden = true
        return
      }
      agentEditsBtn.hidden = false
      agentEditsLabel.textContent = uiPlural('agentEditsChip', count)
    },

    setDirty(dirty, fileName) {
      saveBtn.hidden = !dirty
      const keys = formatShortcut('save')
      saveBtn.title = fileName ? uiText('saveFileNamed', { file: fileName, keys }) : uiText('saveFile', { keys })
    },

    setPageCount(pages) {
      if (pages === lastPageCount) return
      lastPageCount = pages
      if (lastSnapshot?.status !== 'compiling') {
        renderBuildStatus(lastSnapshot)
      }
    },

    setCustomStatus,
    setBuildState: renderBuildStatus,

    setCompileEnabled(enabled) {
      compileBtn.disabled = !enabled
    },

    destroy() {
      document.removeEventListener('pointerdown', onDocPointerDown)
      document.removeEventListener('keydown', onDocKeyDown)
      editorBar.remove()
      root.remove()
    }
  }
}
