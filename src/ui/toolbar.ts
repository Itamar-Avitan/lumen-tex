// Unified 2-tier Studio Toolbar for Lumen TeX:
// Row 1 (.lt-toolbar): Left: Visual | Code, Editing | Suggesting, CollabBadge, Host badge
//                      Right: Agent Edits, Venue Budget, Save, Status, PDF, Compile, ⋯ Overflow
// Row 2 (.lt-editor-bar, aligned flush with .lt-pdf-header):
//                      Left: Files, Issues, Review | Center (Visual): B, I, Σ, Ω, + | Right: Word stats, Cite, Ask Agent
import { uiPlural, uiText } from '../i18n/index'
import { LATEX_SYMBOLS, type SymbolCategory } from '../latex/symbols'
import type { VenueBudgetStatus } from '../latex/venues'
import type { BuildSnapshot, BuildStatus } from '../protocol'
import { formatShortcut } from '../shortcuts'
import { createIcon, type UiIconName } from './icons'
import { getPortalRoot, notifyFloatingPopupOpened, positionAnchoredPopup, unregisterFloatingPopup } from './portal'

export type EditorMode = 'visual' | 'code'
export type FormatAction = 'bold' | 'italic' | 'math' | 'section' | 'link' | 'figure' | 'table'
export type EditAction =
  | 'toggle-comment'
  | 'indent'
  | 'outdent'
  | 'reindent'
  | 'wrap-env'
  | 'align-table'
  | 'bullet-list'
  | 'numbered-list'
  | 'move-line-up'
  | 'move-line-down'
  | 'duplicate-line'
  | 'delete-line'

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

export interface WordStats {
  words: number
  chars: number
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
  onEditorZoomStep?: (direction: 1 | -1) => void
  onEditorZoomReset?: () => void
  onRunPreflight?: () => void
  onCycleAgentEdits?: () => void
  onBudgetOverride?: (override: VenueBudgetOverride | null) => void
  onInsertBudgetComment?: (override: VenueBudgetOverride) => void
  onCite?: () => void
  onAskAgent?: () => void
  onToggleSpellcheck?: (enabled: boolean) => void
  onToggleSmartIndent?: (enabled: boolean) => void
  onToggleQuietDiagnostics?: (quiet: boolean) => void
  onEditAction?: (action: EditAction) => void
  onToggleDraftMode?: (enabled: boolean) => void
  onExportBundle?: () => void
  onNewFromTemplate?: () => void
  onInsertSymbol?: (cmd: string) => void
  onInsertTableSize?: (rows: number, cols: number) => void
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
  setEditorZoom?(scale: number): void
  setSpellcheckEnabled?(enabled: boolean): void
  setSmartIndentEnabled?(enabled: boolean): void
  setQuietDiagnostics?(quiet: boolean): void
  setDraftMode?(enabled: boolean): void
  setReviewBadge(count: number): void
  /** @deprecated Alias for `setReviewBadge`. */
  setReviewCount(count: number): void
  setVenueBudget(status: VenueBudgetStatus | null, meta?: VenueBudgetMeta): void
  setAgentEditCount(count: number): void
  setDirty(dirty: boolean, fileName?: string): void
  setPageCount?(pages: number): void
  setWordStats?(stats: WordStats | null): void
  setBuildState(snapshot: BuildSnapshot | null): void
  setCustomStatus(status: BuildStatus, label: string, title?: string): void
  setCompileEnabled(enabled: boolean): void
  refreshLocale?(): void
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

const SYMBOL_CATEGORIES: Array<{ id: 'all' | SymbolCategory; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'greek', label: 'αβγ' },
  { id: 'operators', label: '∑∫' },
  { id: 'relations', label: '≤≈' },
  { id: 'arrows', label: '→⇒' },
  { id: 'logic', label: '∀∃' },
  { id: 'sets', label: '∈∪' },
  { id: 'delimiters', label: '⟨⟩' },
  { id: 'accents', label: 'x̂' },
  { id: 'misc', label: '∞' },
  { id: 'text', label: '§†' }
]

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
  const codeText = document.createTextNode(uiText('code'))
  codeBtn.append(createIcon('code'), codeText)

  const visualBtn = document.createElement('button')
  visualBtn.type = 'button'
  visualBtn.className = 'lt-seg-btn is-active'
  visualBtn.dataset.mode = 'visual'
  const visualText = document.createTextNode(uiText('visual'))
  visualBtn.append(createIcon('eye'), visualText)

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
  const editingText = document.createElement('span')
  editingText.className = 'lt-seg-label'
  editingText.textContent = uiText('editingMode')
  editingRadio.append(createIcon('suggest'), editingText)

  const suggestingRadio = document.createElement('button')
  suggestingRadio.type = 'button'
  suggestingRadio.className = 'lt-seg-btn'
  suggestingRadio.setAttribute('role', 'radio')
  suggestingRadio.setAttribute('aria-checked', 'false')
  const suggestingText = document.createElement('span')
  suggestingText.className = 'lt-seg-label'
  suggestingText.textContent = uiText('suggestingMode')
  suggestingRadio.append(createIcon('suggesting'), suggestingText)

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

  // ---- Zone 2 (Center / editorBar): Visual-mode formatting + Symbol & Table helpers + More formatting
  const editorBar = document.createElement('div')
  editorBar.className = 'lt-editor-bar lt-toolbar-center'
  editorBar.setAttribute('role', 'toolbar')
  editorBar.setAttribute('aria-label', uiText('editorControlsAriaLabel'))

  const formatGroup = document.createElement('div')
  formatGroup.className = 'lt-toolbar-group lt-format-group'
  formatGroup.setAttribute('role', 'group')
  formatGroup.setAttribute('aria-label', uiText('latexFormattingAriaLabel'))

  const inlineFmtDefs: Array<{
    action: FormatAction
    icon: UiIconName
    title: () => string
    label: () => string
  }> = [
    { action: 'bold', icon: 'bold', title: () => uiText('bold', { keys: formatShortcut('bold') }), label: () => uiText('bold', { keys: '' }).replace(/\s*\(\)\s*$/, '') },
    { action: 'italic', icon: 'italic', title: () => uiText('italic', { keys: formatShortcut('italic') }), label: () => uiText('italic', { keys: '' }).replace(/\s*\(\)\s*$/, '') },
    { action: 'math', icon: 'math', title: () => uiText('inlineMath', { keys: formatShortcut('insert-inline-math') }), label: () => uiText('inlineMath', { keys: '' }).replace(/\s*\(\)\s*$/, '') }
  ]

  const insertMenuDefs: Array<{
    action: FormatAction
    icon: UiIconName
    label: () => string
    title: () => string
  }> = [
    { action: 'section', icon: 'section', label: () => uiText('styleSection'), title: () => uiText('insertSectionTitle') },
    { action: 'link', icon: 'link', label: () => uiText('link', { keys: '' }).replace(/\s*\(\)\s*$/, ''), title: () => uiText('insertLinkTitle', { keys: formatShortcut('insert-link') }) },
    { action: 'figure', icon: 'image', label: () => uiText('insertFigure'), title: () => uiText('insertFigureTitle') },
    { action: 'table', icon: 'table', label: () => uiText('insertTable'), title: () => uiText('insertTableTitle') }
  ]

  const fmtButtons: HTMLButtonElement[] = []
  const inlineFmtBtns: Array<{ btn: HTMLButtonElement; def: (typeof inlineFmtDefs)[number] }> = []
  for (const def of inlineFmtDefs) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'lt-icon-btn lt-fmt-primary-btn'
    btn.append(createIcon(def.icon))
    btn.addEventListener('click', () => options.onFormat(def.action))
    formatGroup.append(btn)
    fmtButtons.push(btn)
    inlineFmtBtns.push({ btn, def })
  }

  // Symbol helper trigger
  const symbolBtn = document.createElement('button')
  symbolBtn.type = 'button'
  symbolBtn.className = 'lt-icon-btn lt-fmt-primary-btn lt-symbol-btn'
  symbolBtn.setAttribute('aria-haspopup', 'dialog')
  symbolBtn.setAttribute('aria-expanded', 'false')
  symbolBtn.append(createIcon('sigma'))
  fmtButtons.push(symbolBtn)

  // Insert (+) menu trigger
  const insertWrap = document.createElement('div')
  insertWrap.className = 'lt-insert-wrap'
  const insertBtn = document.createElement('button')
  insertBtn.type = 'button'
  insertBtn.className = 'lt-icon-btn lt-insert-btn lt-fmt-primary-btn'
  insertBtn.setAttribute('aria-haspopup', 'menu')
  insertBtn.setAttribute('aria-expanded', 'false')
  insertBtn.append(createIcon('plus'))
  fmtButtons.push(insertBtn)
  insertWrap.append(insertBtn)

  // Compact More formatting trigger (visible on narrow widths via CSS)
  const fmtOverflowBtn = document.createElement('button')
  fmtOverflowBtn.type = 'button'
  fmtOverflowBtn.className = 'lt-btn lt-btn-sm lt-fmt-overflow-btn'
  fmtOverflowBtn.setAttribute('aria-haspopup', 'menu')
  fmtOverflowBtn.setAttribute('aria-expanded', 'false')
  const fmtOverflowLabel = document.createElement('span')
  fmtOverflowBtn.append(createIcon('more'), fmtOverflowLabel)
  fmtButtons.push(fmtOverflowBtn)

  formatGroup.append(symbolBtn, insertWrap, fmtOverflowBtn)

  // ---- Universal Edit Tools cluster (visible in BOTH Visual and Code modes):
  //      % Toggle Comment, Smart Auto-Indent ON/OFF toggle, and Edit & Format ▾ menu
  const edbarEditSep = document.createElement('span')
  edbarEditSep.className = 'lt-bar-sep lt-edbar-edit-sep'
  edbarEditSep.setAttribute('aria-hidden', 'true')

  const editToolsGroup = document.createElement('div')
  editToolsGroup.className = 'lt-toolbar-group lt-edit-tools-group'
  editToolsGroup.setAttribute('role', 'group')
  editToolsGroup.setAttribute('aria-label', uiText('editToolsAriaLabel'))

  const commentBtn = document.createElement('button')
  commentBtn.type = 'button'
  commentBtn.className = 'lt-icon-btn lt-edit-primary-btn lt-comment-toggle-btn'
  commentBtn.append(createIcon('percent'))
  commentBtn.addEventListener('mousedown', (e) => e.preventDefault())
  commentBtn.addEventListener('click', () => options.onEditAction?.('toggle-comment'))

  const smartIndentBtn = document.createElement('button')
  smartIndentBtn.type = 'button'
  smartIndentBtn.className = 'lt-icon-btn lt-toggle-btn lt-edit-primary-btn lt-smart-indent-btn is-pressed'
  smartIndentBtn.setAttribute('aria-pressed', 'true')
  smartIndentBtn.append(createIcon('autoIndent'))
  smartIndentBtn.addEventListener('mousedown', (e) => e.preventDefault())

  const editMenuWrap = document.createElement('div')
  editMenuWrap.className = 'lt-insert-wrap lt-edit-menu-wrap'
  const editMenuBtn = document.createElement('button')
  editMenuBtn.type = 'button'
  editMenuBtn.className = 'lt-icon-btn lt-edit-menu-btn'
  editMenuBtn.setAttribute('aria-haspopup', 'menu')
  editMenuBtn.setAttribute('aria-expanded', 'false')
  editMenuBtn.append(createIcon('braces'), createIcon('chevronDown', 'lt-icon lt-edit-caret'))
  editMenuBtn.addEventListener('mousedown', (e) => e.preventDefault())
  editMenuWrap.append(editMenuBtn)

  editToolsGroup.append(commentBtn, smartIndentBtn, editMenuWrap)

  const edbarPanels = document.createElement('div')
  edbarPanels.className = 'lt-toolbar-group lt-edbar-panels'

  const edbarFmtSep = document.createElement('span')
  edbarFmtSep.className = 'lt-bar-sep lt-edbar-fmt-sep'
  edbarFmtSep.setAttribute('aria-hidden', 'true')

  const edbarSpacer = document.createElement('span')
  edbarSpacer.className = 'lt-spacer'
  edbarSpacer.setAttribute('aria-hidden', 'true')

  const edbarActions = document.createElement('div')
  edbarActions.className = 'lt-toolbar-group lt-edbar-actions'

  // ---- Portaled Floating Menus & Popovers
  const insertMenu = document.createElement('div')
  insertMenu.className = 'lt-insert-menu lt-portal-popup'
  insertMenu.setAttribute('role', 'menu')
  insertMenu.hidden = true

  const fmtOverflowMenu = document.createElement('div')
  fmtOverflowMenu.className = 'lt-fmt-overflow-menu lt-insert-menu lt-portal-popup'
  fmtOverflowMenu.setAttribute('role', 'menu')
  fmtOverflowMenu.hidden = true

  const editToolsMenu = document.createElement('div')
  editToolsMenu.className = 'lt-edit-tools-menu lt-insert-menu lt-portal-popup'
  editToolsMenu.setAttribute('role', 'menu')
  editToolsMenu.hidden = true

  const symbolPopover = document.createElement('div')
  symbolPopover.className = 'lt-symbol-popover lt-portal-popup'
  symbolPopover.setAttribute('role', 'dialog')
  symbolPopover.hidden = true

  const tablePopover = document.createElement('div')
  tablePopover.className = 'lt-table-popover lt-portal-popup'
  tablePopover.setAttribute('role', 'dialog')
  tablePopover.hidden = true

  const overflowMenu = document.createElement('div')
  overflowMenu.className = 'lt-overflow-menu lt-portal-popup'
  overflowMenu.setAttribute('role', 'menu')
  overflowMenu.hidden = true

  const budgetPopover = document.createElement('div')
  budgetPopover.className = 'lt-budget-popover lt-venue-popover lt-portal-popup'
  budgetPopover.setAttribute('role', 'dialog')
  budgetPopover.hidden = true

  // ---- Helper: Portal state management & toolbar z-index elevation
  let activePopup: { el: HTMLElement; close: () => void } | null = null
  const toolbarPopupToken = {}

  function syncToolbarMenuElevation(): void {
    const anyOpen =
      !insertMenu.hidden ||
      !fmtOverflowMenu.hidden ||
      !editToolsMenu.hidden ||
      !symbolPopover.hidden ||
      !tablePopover.hidden ||
      !overflowMenu.hidden ||
      !budgetPopover.hidden
    root.classList.toggle('has-open-menu', anyOpen)
    if (!anyOpen) unregisterFloatingPopup(toolbarPopupToken)
  }

  function closeAllPopups(except?: HTMLElement): void {
    if (insertMenu !== except && !insertMenu.hidden) {
      insertMenu.hidden = true
      insertBtn.setAttribute('aria-expanded', 'false')
    }
    if (fmtOverflowMenu !== except && !fmtOverflowMenu.hidden) {
      fmtOverflowMenu.hidden = true
      fmtOverflowBtn.setAttribute('aria-expanded', 'false')
    }
    if (editToolsMenu !== except && !editToolsMenu.hidden) {
      editToolsMenu.hidden = true
      editMenuBtn.setAttribute('aria-expanded', 'false')
    }
    if (symbolPopover !== except && !symbolPopover.hidden) {
      symbolPopover.hidden = true
      symbolBtn.setAttribute('aria-expanded', 'false')
    }
    if (tablePopover !== except && !tablePopover.hidden) {
      tablePopover.hidden = true
    }
    if (overflowMenu !== except && !overflowMenu.hidden) {
      overflowMenu.hidden = true
      moreBtn.setAttribute('aria-expanded', 'false')
    }
    if (budgetPopover !== except && !budgetPopover.hidden) {
      budgetPopover.hidden = true
    }
    if (!except) activePopup = null
    syncToolbarMenuElevation()
  }

  function openAnchoredPopup(
    popup: HTMLElement,
    anchor: HTMLElement,
    closeFn: () => void,
    align: 'left' | 'right' = 'right'
  ): void {
    closeAllPopups(popup)
    notifyFloatingPopupOpened(toolbarPopupToken, () => closeAllPopups())
    const portal = getPortalRoot(root)
    if (popup.parentElement !== portal) {
      portal.append(popup)
    }
    popup.hidden = false
    positionAnchoredPopup(popup, anchor, { align, gap: 4, margin: 8 })
    activePopup = { el: popup, close: closeFn }
    syncToolbarMenuElevation()
  }

  // ---- Build Insert Menu items (including Table Helper & Insert Symbol)
  const closeInsertMenu = () => {
    if (insertMenu.hidden) return
    insertMenu.hidden = true
    insertBtn.setAttribute('aria-expanded', 'false')
    if (activePopup?.el === insertMenu) activePopup = null
    syncToolbarMenuElevation()
  }

  const insertItemRefs: Array<{ btn: HTMLButtonElement; labelEl: Text; def: (typeof insertMenuDefs)[number] }> = []
  for (const def of insertMenuDefs) {
    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'lt-insert-item'
    item.setAttribute('role', 'menuitem')
    const lblNode = document.createTextNode(def.label())
    item.append(createIcon(def.icon), lblNode)
    item.addEventListener('click', () => {
      closeInsertMenu()
      options.onFormat(def.action)
    })
    insertMenu.append(item)
    insertItemRefs.push({ btn: item, labelEl: lblNode, def })
  }

  const insertTableGridItem = document.createElement('button')
  insertTableGridItem.type = 'button'
  insertTableGridItem.className = 'lt-insert-item'
  insertTableGridItem.setAttribute('role', 'menuitem')
  const insertTableGridLbl = document.createTextNode(uiText('tableWizardLabel'))
  insertTableGridItem.append(createIcon('table'), insertTableGridLbl)
  insertTableGridItem.addEventListener('click', () => {
    const anchor = insertBtn.offsetParent ? insertBtn : fmtOverflowBtn
    closeInsertMenu()
    openTablePopover(anchor)
  })
  insertMenu.append(insertTableGridItem)

  const insertSymbolItem = document.createElement('button')
  insertSymbolItem.type = 'button'
  insertSymbolItem.className = 'lt-insert-item'
  insertSymbolItem.setAttribute('role', 'menuitem')
  const insertSymbolLbl = document.createTextNode(uiText('insertSymbol'))
  insertSymbolItem.append(createIcon('sigma'), insertSymbolLbl)
  insertSymbolItem.addEventListener('click', () => {
    const anchor = symbolBtn.offsetParent ? symbolBtn : fmtOverflowBtn
    closeInsertMenu()
    openSymbolPopover(anchor)
  })
  insertMenu.append(insertSymbolItem)

  const insertBulletListItem = document.createElement('button')
  insertBulletListItem.type = 'button'
  insertBulletListItem.className = 'lt-insert-item'
  insertBulletListItem.setAttribute('role', 'menuitem')
  const insertBulletListLbl = document.createTextNode(uiText('insertBulletList'))
  insertBulletListItem.append(createIcon('listBullet'), insertBulletListLbl)
  insertBulletListItem.addEventListener('click', () => {
    closeInsertMenu()
    options.onEditAction?.('bullet-list')
  })
  insertMenu.append(insertBulletListItem)

  const insertNumberedListItem = document.createElement('button')
  insertNumberedListItem.type = 'button'
  insertNumberedListItem.className = 'lt-insert-item'
  insertNumberedListItem.setAttribute('role', 'menuitem')
  const insertNumberedListLbl = document.createTextNode(uiText('insertNumberedList'))
  insertNumberedListItem.append(createIcon('listOrdered'), insertNumberedListLbl)
  insertNumberedListItem.addEventListener('click', () => {
    closeInsertMenu()
    options.onEditAction?.('numbered-list')
  })
  insertMenu.append(insertNumberedListItem)

  const insertWrapEnvItem = document.createElement('button')
  insertWrapEnvItem.type = 'button'
  insertWrapEnvItem.className = 'lt-insert-item lt-overflow-item'
  insertWrapEnvItem.setAttribute('role', 'menuitem')
  const insertWrapEnvMain = document.createElement('span')
  insertWrapEnvMain.className = 'lt-overflow-item-main'
  const insertWrapEnvLbl = document.createElement('span')
  insertWrapEnvLbl.className = 'lt-overflow-item-label'
  insertWrapEnvLbl.textContent = uiText('editWrapEnvironment')
  insertWrapEnvMain.append(createIcon('braces'), insertWrapEnvLbl)
  const insertWrapEnvSc = document.createElement('span')
  insertWrapEnvSc.className = 'lt-overflow-item-shortcut lt-muted'
  insertWrapEnvSc.textContent = formatShortcut('wrap-environment')
  insertWrapEnvItem.append(insertWrapEnvMain, insertWrapEnvSc)
  insertWrapEnvItem.addEventListener('click', () => {
    closeInsertMenu()
    options.onEditAction?.('wrap-env')
  })
  insertMenu.append(insertWrapEnvItem)

  insertBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (insertBtn.disabled) return
    if (insertMenu.hidden) {
      insertBtn.setAttribute('aria-expanded', 'true')
      openAnchoredPopup(insertMenu, insertBtn, closeInsertMenu, 'right')
    } else {
      closeInsertMenu()
    }
  })

  // ---- Build More Formatting overflow menu
  const closeFmtOverflowMenu = () => {
    if (fmtOverflowMenu.hidden) return
    fmtOverflowMenu.hidden = true
    fmtOverflowBtn.setAttribute('aria-expanded', 'false')
    if (activePopup?.el === fmtOverflowMenu) activePopup = null
    syncToolbarMenuElevation()
  }

  function rebuildFmtOverflowMenu(): void {
    fmtOverflowMenu.replaceChildren()
    for (const def of inlineFmtDefs) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'lt-insert-item'
      btn.setAttribute('role', 'menuitem')
      btn.title = def.title()
      btn.append(createIcon(def.icon), document.createTextNode(def.label()))
      btn.addEventListener('click', () => {
        closeFmtOverflowMenu()
        options.onFormat(def.action)
      })
      fmtOverflowMenu.append(btn)
    }
    const symItem = document.createElement('button')
    symItem.type = 'button'
    symItem.className = 'lt-insert-item'
    symItem.setAttribute('role', 'menuitem')
    symItem.append(createIcon('sigma'), document.createTextNode(uiText('insertSymbol')))
    symItem.addEventListener('click', () => {
      closeFmtOverflowMenu()
      openSymbolPopover(fmtOverflowBtn)
    })
    fmtOverflowMenu.append(symItem)

    for (const def of insertMenuDefs) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'lt-insert-item'
      btn.setAttribute('role', 'menuitem')
      btn.title = def.title()
      btn.append(createIcon(def.icon), document.createTextNode(def.label()))
      btn.addEventListener('click', () => {
        closeFmtOverflowMenu()
        options.onFormat(def.action)
      })
      fmtOverflowMenu.append(btn)
    }

    const tblGridItem = document.createElement('button')
    tblGridItem.type = 'button'
    tblGridItem.className = 'lt-insert-item'
    tblGridItem.setAttribute('role', 'menuitem')
    tblGridItem.append(createIcon('table'), document.createTextNode(uiText('tableWizardLabel')))
    tblGridItem.addEventListener('click', () => {
      closeFmtOverflowMenu()
      openTablePopover(fmtOverflowBtn)
    })
    fmtOverflowMenu.append(tblGridItem)
  }

  fmtOverflowBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (fmtOverflowBtn.disabled) return
    if (fmtOverflowMenu.hidden) {
      rebuildFmtOverflowMenu()
      fmtOverflowBtn.setAttribute('aria-expanded', 'true')
      openAnchoredPopup(fmtOverflowMenu, fmtOverflowBtn, closeFmtOverflowMenu, 'left')
    } else {
      closeFmtOverflowMenu()
    }
  })

  // ---- Build Symbol Popover
  let activeSymbolCat: 'all' | SymbolCategory = 'all'
  let symbolQuery = ''

  const symbolHead = document.createElement('div')
  symbolHead.className = 'lt-symbol-pop-head'
  const symbolSearch = document.createElement('input')
  symbolSearch.type = 'search'
  symbolSearch.className = 'lt-input lt-symbol-search'
  symbolSearch.spellcheck = false
  symbolHead.append(symbolSearch)

  const symbolCats = document.createElement('div')
  symbolCats.className = 'lt-symbol-cats'
  const symbolGrid = document.createElement('div')
  symbolGrid.className = 'lt-symbol-grid'
  symbolPopover.append(symbolHead, symbolCats, symbolGrid)

  const closeSymbolPopover = () => {
    if (symbolPopover.hidden) return
    symbolPopover.hidden = true
    symbolBtn.setAttribute('aria-expanded', 'false')
    if (activePopup?.el === symbolPopover) activePopup = null
    syncToolbarMenuElevation()
  }

  function renderSymbolPopover(): void {
    symbolCats.replaceChildren()
    for (const cat of SYMBOL_CATEGORIES) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `lt-seg-btn lt-symbol-cat-btn${activeSymbolCat === cat.id ? ' is-active' : ''}`
      btn.textContent = cat.label
      btn.title = cat.id
      btn.addEventListener('click', () => {
        activeSymbolCat = cat.id
        renderSymbolPopover()
      })
      symbolCats.append(btn)
    }

    symbolGrid.replaceChildren()
    const q = symbolQuery.trim().toLowerCase()
    const matches = LATEX_SYMBOLS.filter((sym) => {
      if (activeSymbolCat !== 'all' && sym.category !== activeSymbolCat) return false
      if (!q) return true
      return (
        sym.cmd.toLowerCase().includes(q) ||
        sym.unicode.toLowerCase().includes(q) ||
        sym.keywords.some((kw) => kw.includes(q))
      )
    }).slice(0, 72)

    if (matches.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'lt-muted lt-empty-note'
      empty.textContent = uiText('paletteNoResults')
      symbolGrid.append(empty)
      return
    }

    for (const sym of matches) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'lt-symbol-cell'
      btn.textContent = sym.unicode
      btn.title = `${sym.cmd}${sym.package ? ` (${sym.package})` : ''}`
      btn.setAttribute('aria-label', `${sym.cmd} ${sym.unicode}`)
      btn.addEventListener('click', () => {
        closeSymbolPopover()
        if (options.onInsertSymbol) options.onInsertSymbol(sym.cmd)
        else options.onFormat('math')
      })
      symbolGrid.append(btn)
    }
  }

  symbolSearch.addEventListener('input', () => {
    symbolQuery = symbolSearch.value
    renderSymbolPopover()
  })

  function openSymbolPopover(anchor: HTMLElement): void {
    symbolQuery = ''
    symbolSearch.value = ''
    renderSymbolPopover()
    symbolBtn.setAttribute('aria-expanded', 'true')
    openAnchoredPopup(symbolPopover, anchor, closeSymbolPopover, 'left')
    requestAnimationFrame(() => symbolSearch.focus())
  }

  symbolBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (symbolBtn.disabled) return
    if (symbolPopover.hidden) openSymbolPopover(symbolBtn)
    else closeSymbolPopover()
  })

  // ---- Build Interactive Table Size Grid Popover (up to 8x8)
  const TABLE_MAX_ROWS = 8
  const TABLE_MAX_COLS = 8
  let hoverRows = 3
  let hoverCols = 3

  const tableReadout = document.createElement('div')
  tableReadout.className = 'lt-table-pop-readout'
  const tableGrid = document.createElement('div')
  tableGrid.className = 'lt-table-grid'
  tableGrid.style.gridTemplateColumns = `repeat(${TABLE_MAX_COLS}, 18px)`
  tablePopover.append(tableReadout, tableGrid)

  const closeTablePopover = () => {
    if (tablePopover.hidden) return
    tablePopover.hidden = true
    if (activePopup?.el === tablePopover) activePopup = null
    syncToolbarMenuElevation()
  }

  const tableCells: HTMLButtonElement[] = []
  function updateTableGridHighlight(): void {
    tableReadout.textContent = uiText('tableWizard', { rows: hoverRows, cols: hoverCols })
    for (const cell of tableCells) {
      const r = Number(cell.dataset.row)
      const c = Number(cell.dataset.col)
      cell.classList.toggle('is-highlighted', r <= hoverRows && c <= hoverCols)
    }
  }

  for (let r = 1; r <= TABLE_MAX_ROWS; r += 1) {
    for (let c = 1; c <= TABLE_MAX_COLS; c += 1) {
      const cell = document.createElement('button')
      cell.type = 'button'
      cell.className = 'lt-table-grid-cell'
      cell.dataset.row = String(r)
      cell.dataset.col = String(c)
      cell.setAttribute('aria-label', uiText('tableWizard', { rows: r, cols: c }))
      cell.addEventListener('mouseenter', () => {
        hoverRows = r
        hoverCols = c
        updateTableGridHighlight()
      })
      cell.addEventListener('focus', () => {
        hoverRows = r
        hoverCols = c
        updateTableGridHighlight()
      })
      cell.addEventListener('click', () => {
        closeTablePopover()
        if (options.onInsertTableSize) options.onInsertTableSize(r, c)
        else options.onFormat('table')
      })
      tableCells.push(cell)
      tableGrid.append(cell)
    }
  }

  function openTablePopover(anchor: HTMLElement): void {
    hoverRows = 3
    hoverCols = 3
    updateTableGridHighlight()
    openAnchoredPopup(tablePopover, anchor, closeTablePopover, 'right')
    requestAnimationFrame(() => tableCells[0]?.focus())
  }

  // ---- Editor Sub-Bar controls: Files, Issues, Review, Cite, Ask Agent, Word/Char stats
  // ---- Top Studio Bar Right Zone: Agent Edits, Venue Budget, Save, Status, PDF, Compile, ⋯
  const rightZone = document.createElement('div')
  rightZone.className = 'lt-toolbar-zone lt-toolbar-right'

  // Surfaced in Editor Sub-Bar: Files
  const filesBtn = document.createElement('button')
  filesBtn.type = 'button'
  filesBtn.className = 'lt-btn lt-toggle-btn lt-files-btn'
  filesBtn.setAttribute('aria-pressed', 'false')
  const filesBtnLabel = document.createElement('span')
  filesBtnLabel.className = 'lt-btn-label'
  filesBtnLabel.textContent = uiText('filesBtnLabel')
  filesBtn.append(createIcon('files'), filesBtnLabel)
  filesBtn.addEventListener('click', () => options.onToggleFiles())

  // Surfaced in Editor Sub-Bar: Errors / Issues
  const errorsBtn = document.createElement('button')
  errorsBtn.type = 'button'
  errorsBtn.className = 'lt-btn lt-toggle-btn lt-errors-btn'
  errorsBtn.setAttribute('aria-pressed', 'false')
  const errorsLabel = document.createElement('span')
  errorsLabel.className = 'lt-btn-label'
  const errorsCountBadge = document.createElement('span')
  errorsCountBadge.className = 'lt-pill-count'
  errorsCountBadge.hidden = true
  errorsBtn.append(createIcon('errors'), errorsLabel, errorsCountBadge)
  errorsBtn.addEventListener('click', () => options.onToggleDiagnostics())

  // Quiet mode: hide error/warning markers inside the writing area (Issues badge + drawer still list them)
  const quietBtn = document.createElement('button')
  quietBtn.type = 'button'
  quietBtn.className = 'lt-icon-btn lt-toggle-btn lt-quiet-btn'
  quietBtn.setAttribute('aria-pressed', 'false')
  quietBtn.append(createIcon('eyeOff'))
  quietBtn.addEventListener('mousedown', (e) => e.preventDefault())
  quietBtn.addEventListener('click', () => {
    quietDiagnosticsOn = !quietDiagnosticsOn
    syncQuietUi()
    options.onToggleQuietDiagnostics?.(quietDiagnosticsOn)
  })

  // Surfaced in Editor Sub-Bar: Review (ALWAYS visible — never hidden when count === 0)
  const reviewBtn = document.createElement('button')
  reviewBtn.type = 'button'
  reviewBtn.className = 'lt-btn lt-toggle-btn lt-review-btn'
  reviewBtn.setAttribute('aria-pressed', 'false')
  const reviewLabel = document.createElement('span')
  reviewLabel.className = 'lt-btn-label'
  const reviewCount = document.createElement('span')
  reviewCount.className = 'lt-pill-count'
  reviewCount.hidden = true
  reviewBtn.append(createIcon('rail'), reviewLabel, reviewCount)
  reviewBtn.addEventListener('click', () => options.onToggleReview())

  // Surfaced in Editor Sub-Bar: Cite
  const citeBtn = document.createElement('button')
  citeBtn.type = 'button'
  citeBtn.className = 'lt-btn lt-cite-btn'
  const citeLabel = document.createElement('span')
  citeLabel.className = 'lt-btn-label'
  citeBtn.append(createIcon('book'), citeLabel)
  citeBtn.addEventListener('click', () => {
    if (options.onCite) options.onCite()
    else options.onOpenPalette?.()
  })

  // Surfaced in Editor Sub-Bar: Ask Agent
  const askAgentBtn = document.createElement('button')
  askAgentBtn.type = 'button'
  askAgentBtn.className = 'lt-btn lt-ask-agent-btn'
  const askAgentLabel = document.createElement('span')
  askAgentLabel.className = 'lt-btn-label'
  askAgentBtn.append(createIcon('agent'), askAgentLabel)
  askAgentBtn.addEventListener('click', () => options.onAskAgent?.())

  // Persistent Word/Char Stats pill (visible even when PDF pane is hidden)
  const wordStatsPill = document.createElement('span')
  wordStatsPill.className = 'lt-word-stats-pill lt-muted'
  wordStatsPill.hidden = true

  // Contextual: Agent Edit Lens chip (revealed when pending edits > 0)
  const agentEditsBtn = document.createElement('button')
  agentEditsBtn.type = 'button'
  agentEditsBtn.className = 'lt-btn lt-btn-sm lt-agent-edits-chip'
  agentEditsBtn.hidden = true
  const agentEditsLabel = document.createElement('span')
  agentEditsLabel.className = 'lt-btn-label'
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
  venueLabel.className = 'lt-venue-label lt-budget-label'
  venueGaugeBtn.append(ringSvg, venueLabel)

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
  const budgetUnit = document.createElement('select')
  budgetUnit.className = 'lt-select lt-budget-unit'
  const optPages = document.createElement('option')
  optPages.value = 'pages'
  const optWords = document.createElement('option')
  optWords.value = 'words'
  budgetUnit.append(optPages, optWords)
  const budgetApplyBtn = document.createElement('button')
  budgetApplyBtn.type = 'submit'
  budgetApplyBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
  budgetForm.append(budgetInput, budgetUnit, budgetApplyBtn)

  const budgetFooter = document.createElement('div')
  budgetFooter.className = 'lt-budget-pop-footer'
  const budgetSaveTexBtn = document.createElement('button')
  budgetSaveTexBtn.type = 'button'
  budgetSaveTexBtn.className = 'lt-btn lt-btn-sm'
  const budgetResetBtn = document.createElement('button')
  budgetResetBtn.type = 'button'
  budgetResetBtn.className = 'lt-btn lt-btn-sm'
  budgetFooter.append(budgetSaveTexBtn, budgetResetBtn)

  budgetPopover.append(budgetHead, budgetPresets, budgetForm, budgetFooter)
  venueWrap.append(venueGaugeBtn)

  let lastBudgetStatus: VenueBudgetStatus | null = null
  let lastBudgetMeta: VenueBudgetMeta = {}

  const closeBudgetPopover = () => {
    if (budgetPopover.hidden) return
    budgetPopover.hidden = true
    if (activePopup?.el === budgetPopover) activePopup = null
    syncToolbarMenuElevation()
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
    openAnchoredPopup(budgetPopover, venueGaugeBtn, closeBudgetPopover, 'right')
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

  // Contextual: Save button (shown when active secondary file is dirty)
  const saveBtn = document.createElement('button')
  saveBtn.type = 'button'
  saveBtn.className = 'lt-btn lt-save-btn'
  saveBtn.hidden = true
  const saveBtnText = document.createElement('span')
  saveBtnText.className = 'lt-btn-label'
  saveBtnText.textContent = uiText('saveBtnLabel')
  saveBtn.append(createIcon('save'), saveBtnText)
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
  pdfBtn.className = 'lt-btn lt-toggle-btn lt-pdf-btn is-pressed'
  pdfBtn.setAttribute('aria-pressed', 'true')
  const pdfBtnText = document.createElement('span')
  pdfBtnText.className = 'lt-btn-label'
  pdfBtnText.textContent = uiText('pdfBtnLabel')
  pdfBtn.append(createIcon('pdf'), pdfBtnText)
  pdfBtn.addEventListener('click', () => options.onTogglePdf())

  // Compile button with rolling-median shimmer
  const compileBtn = document.createElement('button')
  compileBtn.type = 'button'
  compileBtn.className = 'lt-btn lt-primary-btn lt-compile-btn'
  const compileShimmer = document.createElement('span')
  compileShimmer.className = 'lt-compile-shimmer'
  compileShimmer.setAttribute('aria-hidden', 'true')
  const compileLabel = document.createElement('span')
  compileLabel.textContent = uiText('compile')
  compileBtn.append(compileShimmer, createIcon('play'), compileLabel)
  compileBtn.addEventListener('click', () => options.onCompile())

  // Overflow (⋯) menu holding Files, Errors, Review, Diff, Preflight, Spellcheck, Templates, Export Bundle, Focus, Palette, Shortcuts
  const overflowWrap = document.createElement('div')
  overflowWrap.className = 'lt-overflow-wrap'
  const moreBtn = document.createElement('button')
  moreBtn.type = 'button'
  moreBtn.className = 'lt-icon-btn lt-more-btn'
  moreBtn.setAttribute('aria-haspopup', 'menu')
  moreBtn.setAttribute('aria-expanded', 'false')
  moreBtn.append(createIcon('more'))

  const closeOverflowMenu = () => {
    if (overflowMenu.hidden) return
    overflowMenu.hidden = true
    moreBtn.setAttribute('aria-expanded', 'false')
    if (activePopup?.el === overflowMenu) activePopup = null
    syncToolbarMenuElevation()
  }

  let spellcheckEnabled = true
  let smartIndentEnabled = true
  let quietDiagnosticsOn = false
  let draftModeEnabled = false
  let lastErrorCount = 0

  // ---- Build Edit & Format dropdown menu (all clickable with visible shortcuts)
  const closeEditToolsMenu = () => {
    if (editToolsMenu.hidden) return
    editToolsMenu.hidden = true
    editMenuBtn.setAttribute('aria-expanded', 'false')
    if (activePopup?.el === editToolsMenu) activePopup = null
    syncToolbarMenuElevation()
  }

  function rebuildEditToolsMenu(): void {
    editToolsMenu.replaceChildren()
    type EditMenuEntry =
      | { sep: true }
      | {
          id: string
          icon: UiIconName
          label: string
          shortcut?: string
          checked?: boolean
          onClick: () => void
        }
    const entries: EditMenuEntry[] = [
      {
        id: 'toggle-comment',
        icon: 'percent',
        label: uiText('editToggleComment'),
        shortcut: formatShortcut('toggle-comment'),
        onClick: () => options.onEditAction?.('toggle-comment')
      },
      {
        id: 'indent',
        icon: 'indentIncrease',
        label: uiText('editIndentLines'),
        shortcut: formatShortcut('indent-more'),
        onClick: () => options.onEditAction?.('indent')
      },
      {
        id: 'outdent',
        icon: 'indentDecrease',
        label: uiText('editOutdentLines'),
        shortcut: formatShortcut('indent-less'),
        onClick: () => options.onEditAction?.('outdent')
      },
      {
        id: 'reindent',
        icon: 'autoIndent',
        label: uiText('editReindent'),
        shortcut: formatShortcut('reindent-selection'),
        onClick: () => options.onEditAction?.('reindent')
      },
      { sep: true },
      {
        id: 'wrap-env',
        icon: 'braces',
        label: uiText('editWrapEnvironment'),
        shortcut: formatShortcut('wrap-environment'),
        onClick: () => options.onEditAction?.('wrap-env')
      },
      {
        id: 'align-table',
        icon: 'alignColumns',
        label: uiText('editAlignTable'),
        shortcut: formatShortcut('align-table'),
        onClick: () => options.onEditAction?.('align-table')
      },
      {
        id: 'bullet-list',
        icon: 'listBullet',
        label: uiText('insertBulletList'),
        onClick: () => options.onEditAction?.('bullet-list')
      },
      {
        id: 'numbered-list',
        icon: 'listOrdered',
        label: uiText('insertNumberedList'),
        onClick: () => options.onEditAction?.('numbered-list')
      },
      { sep: true },
      {
        id: 'move-line-up',
        icon: 'arrowUp',
        label: uiText('editMoveLineUp'),
        shortcut: formatShortcut('move-line-up'),
        onClick: () => options.onEditAction?.('move-line-up')
      },
      {
        id: 'move-line-down',
        icon: 'arrowDown',
        label: uiText('editMoveLineDown'),
        shortcut: formatShortcut('move-line-down'),
        onClick: () => options.onEditAction?.('move-line-down')
      },
      {
        id: 'duplicate-line',
        icon: 'copy',
        label: uiText('editDuplicateLine'),
        shortcut: formatShortcut('copy-line-down'),
        onClick: () => options.onEditAction?.('duplicate-line')
      },
      {
        id: 'delete-line',
        icon: 'trash',
        label: uiText('editDeleteLine'),
        shortcut: formatShortcut('delete-line'),
        onClick: () => options.onEditAction?.('delete-line')
      },
      { sep: true },
      {
        id: 'smart-indent',
        icon: 'autoIndent',
        label: uiText('smartIndentToggle'),
        checked: smartIndentEnabled,
        onClick: () => {
          smartIndentEnabled = !smartIndentEnabled
          syncSmartIndentUi()
          options.onToggleSmartIndent?.(smartIndentEnabled)
        }
      }
    ]

    for (const entry of entries) {
      if ('sep' in entry) {
        const sep = document.createElement('div')
        sep.className = 'lt-menu-sep'
        sep.setAttribute('role', 'separator')
        editToolsMenu.append(sep)
        continue
      }
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `lt-insert-item lt-overflow-item${entry.checked ? ' is-pressed' : ''}`
      btn.dataset.editAction = entry.id
      btn.setAttribute('role', entry.checked !== undefined ? 'menuitemcheckbox' : 'menuitem')
      if (entry.checked !== undefined) btn.setAttribute('aria-checked', String(entry.checked))
      const main = document.createElement('span')
      main.className = 'lt-overflow-item-main'
      const lbl = document.createElement('span')
      lbl.className = 'lt-overflow-item-label'
      lbl.textContent = entry.label
      main.append(createIcon(entry.icon), lbl)
      btn.append(main)
      if (entry.shortcut) {
        const sc = document.createElement('span')
        sc.className = 'lt-overflow-item-shortcut lt-muted'
        sc.textContent = entry.shortcut
        btn.append(sc)
      } else if (entry.checked !== undefined) {
        const st = document.createElement('span')
        st.className = 'lt-overflow-item-shortcut lt-muted'
        st.textContent = entry.checked ? uiText('toggleOn') : uiText('toggleOff')
        btn.append(st)
      }
      btn.addEventListener('click', () => {
        closeEditToolsMenu()
        entry.onClick()
      })
      editToolsMenu.append(btn)
    }
  }

  smartIndentBtn.addEventListener('click', () => {
    smartIndentEnabled = !smartIndentEnabled
    syncSmartIndentUi()
    options.onToggleSmartIndent?.(smartIndentEnabled)
  })

  editMenuBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (editToolsMenu.hidden) {
      rebuildEditToolsMenu()
      editMenuBtn.setAttribute('aria-expanded', 'true')
      openAnchoredPopup(editToolsMenu, editMenuBtn, closeEditToolsMenu, 'left')
    } else {
      closeEditToolsMenu()
    }
  })

  // Contextual clickable Draft Mode badge (visible only while Draft mode is active)
  const draftModeChip = document.createElement('button')
  draftModeChip.type = 'button'
  draftModeChip.className = 'lt-btn lt-btn-sm lt-draft-mode-chip'
  draftModeChip.hidden = true
  draftModeChip.textContent = uiText('draftModeBadge')
  draftModeChip.title = uiText('draftModeBadgeTitle')
  draftModeChip.addEventListener('click', () => {
    draftModeEnabled = false
    syncDraftModeUi()
    options.onToggleDraftMode?.(false)
  })

  const mkOverflowItem = (
    id: string,
    icon: UiIconName,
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
  const ovErrors = mkOverflowItem('errors', 'errors', uiText('errorsCountBadge', { n: 0 }), undefined, () =>
    options.onToggleDiagnostics()
  )
  const ovReview = mkOverflowItem('review', 'rail', uiText('review'), undefined, () => options.onToggleReview())
  const ovDiff = mkOverflowItem('diff', 'diff', uiText('diffAndSync'), undefined, () => options.onToggleDiff?.())
  const ovPreflight = mkOverflowItem('preflight', 'preflight', uiText('preflightRun'), undefined, () =>
    options.onRunPreflight?.()
  )
  const ovSpellcheck = mkOverflowItem('spellcheck', 'spellcheck', uiText('spellcheckToggle'), undefined, () => {
    spellcheckEnabled = !spellcheckEnabled
    syncSpellcheckUi()
    options.onToggleSpellcheck?.(spellcheckEnabled)
  })
  ovSpellcheck.setAttribute('role', 'menuitemcheckbox')
  ovSpellcheck.setAttribute('aria-checked', 'true')
  ovSpellcheck.classList.add('is-pressed')

  const ovSmartIndent = mkOverflowItem('smart-indent', 'autoIndent', uiText('smartIndentToggle'), undefined, () => {
    smartIndentEnabled = !smartIndentEnabled
    syncSmartIndentUi()
    options.onToggleSmartIndent?.(smartIndentEnabled)
  })
  ovSmartIndent.setAttribute('role', 'menuitemcheckbox')
  ovSmartIndent.setAttribute('aria-checked', 'true')
  ovSmartIndent.classList.add('is-pressed')

  const ovQuiet = mkOverflowItem('quiet-diagnostics', 'eyeOff', uiText('quietDiagnosticsToggle'), undefined, () => {
    quietDiagnosticsOn = !quietDiagnosticsOn
    syncQuietUi()
    options.onToggleQuietDiagnostics?.(quietDiagnosticsOn)
  })
  ovQuiet.setAttribute('role', 'menuitemcheckbox')
  ovQuiet.setAttribute('aria-checked', 'false')

  const ovDraftMode = mkOverflowItem('draft-mode', 'play', uiText('draftModeToggle'), undefined, () => {
    draftModeEnabled = !draftModeEnabled
    syncDraftModeUi()
    options.onToggleDraftMode?.(draftModeEnabled)
  })
  ovDraftMode.setAttribute('role', 'menuitemcheckbox')
  ovDraftMode.setAttribute('aria-checked', 'false')

  const ovTemplate = mkOverflowItem('template', 'template', uiText('newFromTemplate'), undefined, () =>
    options.onNewFromTemplate?.()
  )
  const ovExportBundle = mkOverflowItem('export-bundle', 'archive', uiText('exportBundle'), undefined, () =>
    options.onExportBundle?.()
  )
  const ovFocus = mkOverflowItem(
    'focus',
    'focus',
    uiText('focusMode', { keys: '' }).replace(/\s*\(\)\s*$/, ''),
    formatShortcut('toggle-focus'),
    () => options.onToggleFocus?.()
  )

  let editorZoomScale = 1
  const ovZoomRow = document.createElement('div')
  ovZoomRow.className = 'lt-overflow-zoom-row'
  ovZoomRow.dataset.overflowId = 'editor-zoom'
  const ovZoomMain = document.createElement('span')
  ovZoomMain.className = 'lt-overflow-item-main'
  const ovZoomLabel = document.createElement('span')
  ovZoomLabel.className = 'lt-overflow-item-label'
  ovZoomLabel.textContent = uiText('editorTextSize')
  ovZoomMain.append(createIcon('zoomIn'), ovZoomLabel)
  const ovZoomControls = document.createElement('span')
  ovZoomControls.className = 'lt-overflow-zoom-controls'
  const ovZoomOutBtn = document.createElement('button')
  ovZoomOutBtn.type = 'button'
  ovZoomOutBtn.className = 'lt-btn lt-btn-sm lt-overflow-zoom-btn'
  ovZoomOutBtn.textContent = '−'
  ovZoomOutBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    options.onEditorZoomStep?.(-1)
  })
  const ovZoomResetBtn = document.createElement('button')
  ovZoomResetBtn.type = 'button'
  ovZoomResetBtn.className = 'lt-btn lt-btn-sm lt-overflow-zoom-pct'
  ovZoomResetBtn.textContent = '100%'
  ovZoomResetBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    options.onEditorZoomReset?.()
  })
  const ovZoomInBtn = document.createElement('button')
  ovZoomInBtn.type = 'button'
  ovZoomInBtn.className = 'lt-btn lt-btn-sm lt-overflow-zoom-btn'
  ovZoomInBtn.textContent = '+'
  ovZoomInBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    options.onEditorZoomStep?.(1)
  })
  ovZoomControls.append(ovZoomOutBtn, ovZoomResetBtn, ovZoomInBtn)
  ovZoomRow.append(ovZoomMain, ovZoomControls)
  overflowMenu.append(ovZoomRow)

  const syncEditorZoomUi = () => {
    const pct = Math.round(editorZoomScale * 100)
    ovZoomResetBtn.textContent = `${pct}%`
    ovZoomResetBtn.disabled = pct === 100
    ovZoomOutBtn.disabled = editorZoomScale <= 0.501
    ovZoomInBtn.disabled = editorZoomScale >= 2.499
    ovZoomOutBtn.title = uiText('editorZoomOut')
    ovZoomOutBtn.setAttribute('aria-label', uiText('editorZoomOut'))
    ovZoomResetBtn.title = uiText('editorZoomReset')
    ovZoomResetBtn.setAttribute('aria-label', `${uiText('editorZoomReset')} (${pct}%)`)
    ovZoomInBtn.title = uiText('editorZoomIn')
    ovZoomInBtn.setAttribute('aria-label', uiText('editorZoomIn'))
  }
  syncEditorZoomUi()

  const ovPalette = mkOverflowItem('palette', 'palette', uiText('paletteAriaLabel'), formatShortcut('palette'), () =>
    options.onOpenPalette?.()
  )
  const ovShortcuts = mkOverflowItem(
    'shortcuts',
    'keyboard',
    uiText('shortcutsSheetTitle'),
    formatShortcut('shortcuts-sheet'),
    () => options.onOpenShortcuts?.()
  )

  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    if (overflowMenu.hidden) {
      moreBtn.setAttribute('aria-expanded', 'true')
      openAnchoredPopup(overflowMenu, moreBtn, closeOverflowMenu, 'right')
    } else {
      closeOverflowMenu()
    }
  })

  overflowWrap.append(moreBtn)

  const onDocPointerDown = (e: Event) => {
    const t = e.target as Node | null
    if (!t) return
    if (insertMenu.contains(t) || insertBtn.contains(t)) return
    if (fmtOverflowMenu.contains(t) || fmtOverflowBtn.contains(t)) return
    if (editToolsMenu.contains(t) || editMenuBtn.contains(t)) return
    if (symbolPopover.contains(t) || symbolBtn.contains(t)) return
    if (tablePopover.contains(t)) return
    if (budgetPopover.contains(t) || venueGaugeBtn.contains(t)) return
    if (overflowMenu.contains(t) || moreBtn.contains(t)) return
    closeAllPopups()
  }
  const onDocKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && activePopup) {
      e.preventDefault()
      closeAllPopups()
    }
  }
  const onWindowScrollOrResize = () => {
    if (!activePopup) return
    if (activePopup.el === insertMenu) positionAnchoredPopup(insertMenu, insertBtn, { align: 'right', gap: 4 })
    else if (activePopup.el === fmtOverflowMenu) positionAnchoredPopup(fmtOverflowMenu, fmtOverflowBtn, { align: 'left', gap: 4 })
    else if (activePopup.el === editToolsMenu) positionAnchoredPopup(editToolsMenu, editMenuBtn, { align: 'left', gap: 4 })
    else if (activePopup.el === symbolPopover) positionAnchoredPopup(symbolPopover, symbolBtn.offsetParent ? symbolBtn : fmtOverflowBtn, { align: 'left', gap: 4 })
    else if (activePopup.el === tablePopover) positionAnchoredPopup(tablePopover, insertBtn.offsetParent ? insertBtn : fmtOverflowBtn, { align: 'right', gap: 4 })
    else if (activePopup.el === budgetPopover) positionAnchoredPopup(budgetPopover, venueGaugeBtn, { align: 'right', gap: 6 })
    else if (activePopup.el === overflowMenu) positionAnchoredPopup(overflowMenu, moreBtn, { align: 'right', gap: 4 })
  }
  document.addEventListener('pointerdown', onDocPointerDown)
  document.addEventListener('keydown', onDocKeyDown)
  window.addEventListener('resize', onWindowScrollOrResize)
  window.addEventListener('scroll', onWindowScrollOrResize, true)

  edbarPanels.append(filesBtn, errorsBtn, quietBtn, reviewBtn)
  edbarActions.append(wordStatsPill, citeBtn, askAgentBtn)
  editorBar.append(edbarPanels, edbarFmtSep, formatGroup, edbarEditSep, editToolsGroup, edbarSpacer, edbarActions)

  rightZone.append(
    agentEditsBtn,
    draftModeChip,
    venueWrap,
    saveBtn,
    statusPill,
    pdfBtn,
    compileBtn,
    overflowWrap
  )
  root.append(leftZone, editorBar, rightZone)

  const recentDurations: number[] = []
  let lastRecordedRev = -1
  let lastPageCount = 0
  let lastSnapshot: BuildSnapshot | null = null
  let lastWordStats: WordStats | null = null
  let lastDirty = false
  let lastDirtyFile: string | undefined
  let isVisualMode = true

  function syncSpellcheckUi(): void {
    ovSpellcheck.classList.toggle('is-pressed', spellcheckEnabled)
    ovSpellcheck.setAttribute('aria-checked', String(spellcheckEnabled))
    const stateStr = spellcheckEnabled ? uiText('toggleOn') : uiText('toggleOff')
    ovSpellcheck.title = uiText('spellcheckStatus', { state: stateStr })
  }

  function syncQuietUi(): void {
    quietBtn.classList.toggle('is-pressed', quietDiagnosticsOn)
    quietBtn.setAttribute('aria-pressed', String(quietDiagnosticsOn))
    ovQuiet.classList.toggle('is-pressed', quietDiagnosticsOn)
    ovQuiet.setAttribute('aria-checked', String(quietDiagnosticsOn))
    const stateStr = quietDiagnosticsOn ? uiText('toggleOn') : uiText('toggleOff')
    const tip = uiText('quietDiagnosticsStatus', { state: stateStr })
    quietBtn.title = tip
    quietBtn.setAttribute('aria-label', tip)
    ovQuiet.title = tip
  }

  function syncSmartIndentUi(): void {
    smartIndentBtn.classList.toggle('is-pressed', smartIndentEnabled)
    smartIndentBtn.setAttribute('aria-pressed', String(smartIndentEnabled))
    ovSmartIndent.classList.toggle('is-pressed', smartIndentEnabled)
    ovSmartIndent.setAttribute('aria-checked', String(smartIndentEnabled))
    const stateStr = smartIndentEnabled ? uiText('toggleOn') : uiText('toggleOff')
    const tip = uiText('smartIndentStatus', { state: stateStr })
    smartIndentBtn.title = tip
    smartIndentBtn.setAttribute('aria-label', tip)
    ovSmartIndent.title = tip
  }

  function syncDraftModeUi(): void {
    ovDraftMode.classList.toggle('is-pressed', draftModeEnabled)
    ovDraftMode.setAttribute('aria-checked', String(draftModeEnabled))
    draftModeChip.hidden = !draftModeEnabled
    draftModeChip.textContent = uiText('draftModeBadge')
    draftModeChip.title = uiText('draftModeBadgeTitle')
  }

  function applyLocaleStrings(): void {
    root.setAttribute('aria-label', uiText('toolbarAriaLabel'))
    modeGroup.setAttribute('aria-label', uiText('editorModeAriaLabel'))
    codeBtn.title = uiText('codeModeTitle', { keys: formatShortcut('toggle-mode') })
    codeText.textContent = uiText('code')
    visualBtn.title = uiText('visualTitle')
    visualText.textContent = uiText('visual')

    editModeGroup.setAttribute('aria-label', uiText('suggestingMode'))
    editingRadio.title = uiText('editingMode')
    editingRadio.setAttribute('aria-label', uiText('editingMode'))
    editingText.textContent = uiText('editingMode')
    suggestingRadio.title = uiText('suggestingModeToggle', { keys: formatShortcut('toggle-suggesting') })
    suggestingRadio.setAttribute('aria-label', uiText('suggestingMode'))
    suggestingText.textContent = uiText('suggestingMode')

    editorBar.setAttribute('aria-label', uiText('editorControlsAriaLabel'))
    formatGroup.setAttribute('aria-label', uiText('latexFormattingAriaLabel'))
    for (const { btn, def } of inlineFmtBtns) {
      const t = def.title()
      btn.title = t
      btn.setAttribute('aria-label', t)
    }
    symbolBtn.title = uiText('insertSymbol')
    symbolBtn.setAttribute('aria-label', uiText('insertSymbol'))
    symbolSearch.placeholder = uiText('filterFilesPlaceholder')
    symbolSearch.setAttribute('aria-label', uiText('insertSymbol'))

    insertBtn.title = uiText('insertBlockTitle')
    insertBtn.setAttribute('aria-label', uiText('insertBlockAriaLabel'))
    for (const ref of insertItemRefs) {
      ref.btn.title = ref.def.title()
      ref.labelEl.textContent = ref.def.label()
    }
    insertTableGridLbl.textContent = uiText('tableWizardLabel')
    insertSymbolLbl.textContent = uiText('insertSymbol')
    insertBulletListLbl.textContent = uiText('insertBulletList')
    insertNumberedListLbl.textContent = uiText('insertNumberedList')
    insertWrapEnvLbl.textContent = uiText('editWrapEnvironment')
    insertWrapEnvSc.textContent = formatShortcut('wrap-environment')

    editToolsGroup.setAttribute('aria-label', uiText('editToolsAriaLabel'))
    const commentTip = `${uiText('editToggleComment')} (${formatShortcut('toggle-comment')})`
    commentBtn.title = commentTip
    commentBtn.setAttribute('aria-label', commentTip)
    editMenuBtn.title = uiText('editToolsMenuTitle')
    editMenuBtn.setAttribute('aria-label', uiText('editToolsMenuTitle'))

    fmtOverflowLabel.textContent = uiText('moreFormat')
    fmtOverflowBtn.title = uiText('moreFormat')
    fmtOverflowBtn.setAttribute('aria-label', uiText('moreFormat'))

    filesBtnLabel.textContent = uiText('filesBtnLabel')
    filesBtn.title = uiText('toggleFiles')
    filesBtn.setAttribute('aria-label', uiText('toggleFiles'))
    errorsLabel.textContent = uiText('buildIssuesTab')
    errorsBtn.title = uiText('toggleErrorsDrawer')
    errorsBtn.setAttribute('aria-label', uiText('toggleErrorsDrawer'))
    reviewLabel.textContent = uiText('review')
    reviewBtn.title = uiText('toggleReviewRail')
    reviewBtn.setAttribute('aria-label', uiText('toggleReviewRail'))
    citeLabel.textContent = uiText('cite')
    citeBtn.title = uiText('paletteCiteAnything')
    citeBtn.setAttribute('aria-label', uiText('paletteCiteAnything'))
    askAgentLabel.textContent = uiText('askAgent')
    askAgentBtn.title = `${uiText('askAgent')} (${formatShortcut('ask-agent')})`
    askAgentBtn.setAttribute('aria-label', uiText('askAgent'))

    agentEditsBtn.title = uiText('agentEditsTooltip')
    agentEditsBtn.setAttribute('aria-label', uiText('agentEditsTooltip'))
    budgetPopover.setAttribute('aria-label', uiText('budgetEditAriaLabel'))
    budgetInput.setAttribute('aria-label', uiText('budgetLimitAriaLabel'))
    budgetUnit.setAttribute('aria-label', uiText('budgetUnitAriaLabel'))
    optPages.textContent = uiText('budgetPages')
    optWords.textContent = uiText('budgetWords')
    budgetApplyBtn.textContent = uiText('budgetApply')
    budgetSaveTexBtn.textContent = uiText('budgetSaveInTex')
    budgetSaveTexBtn.title = uiText('budgetSaveInTexTitle')
    budgetResetBtn.textContent = uiText('budgetResetAuto')

    saveBtnText.textContent = uiText('saveBtnLabel')
    saveBtn.setAttribute('aria-label', uiText('saveBtnLabel'))
    setDirty(lastDirty, lastDirtyFile)

    pdfBtnText.textContent = uiText('pdfBtnLabel')
    pdfBtn.title = uiText('togglePdf', { keys: formatShortcut('toggle-pdf') })
    pdfBtn.setAttribute('aria-label', uiText('pdfBtnLabel'))
    compileBtn.title = uiText('compileLatexTitle', { keys: formatShortcut('compile') })

    moreBtn.title = uiText('toolbarMoreTitle')
    moreBtn.setAttribute('aria-label', uiText('toolbarMore'))

    const setOvLabel = (btn: HTMLButtonElement, text: string) => {
      const el = btn.querySelector('.lt-overflow-item-label')
      if (el) el.textContent = text
    }
    setOvLabel(ovFiles, uiText('projectFiles'))
    setOvLabel(ovErrors, uiText('errorsCountBadge', { n: lastErrorCount }))
    setOvLabel(ovReview, uiText('review'))
    setOvLabel(ovDiff, uiText('diffAndSync'))
    setOvLabel(ovPreflight, uiText('preflightRun'))
    setOvLabel(ovSpellcheck, uiText('spellcheckToggle'))
    setOvLabel(ovSmartIndent, uiText('smartIndentToggle'))
    setOvLabel(ovQuiet, uiText('quietDiagnosticsToggle'))
    setOvLabel(ovDraftMode, uiText('draftModeToggle'))
    setOvLabel(ovTemplate, uiText('newFromTemplate'))
    setOvLabel(ovExportBundle, uiText('exportBundle'))
    setOvLabel(ovFocus, uiText('focusMode', { keys: '' }).replace(/\s*\(\)\s*$/, ''))
    ovZoomLabel.textContent = uiText('editorTextSize')
    syncEditorZoomUi()
    setOvLabel(ovPalette, uiText('paletteAriaLabel'))
    setOvLabel(ovShortcuts, uiText('shortcutsSheetTitle'))

    syncSpellcheckUi()
    syncSmartIndentUi()
    syncQuietUi()
    syncDraftModeUi()
    renderWordStats(lastWordStats)
    renderBuildStatus(lastSnapshot)
  }

  function renderWordStats(stats: WordStats | null): void {
    lastWordStats = stats
    if (!stats || (stats.words <= 0 && stats.chars <= 0)) {
      wordStatsPill.hidden = true
      wordStatsPill.textContent = ''
      return
    }
    wordStatsPill.hidden = false
    wordStatsPill.textContent = uiText('wordStatsSummary', {
      words: stats.words.toLocaleString(),
      chars: stats.chars.toLocaleString()
    })
    wordStatsPill.title = `${uiPlural('words', stats.words)} · ${uiPlural('charsCount', stats.chars)}`
  }

  function setReviewBadge(count: number) {
    reviewCount.hidden = count <= 0
    reviewCount.textContent = String(count)
  }

  function setDirty(dirty: boolean, fileName?: string) {
    lastDirty = dirty
    lastDirtyFile = fileName
    saveBtn.hidden = !dirty
    const keys = formatShortcut('save')
    saveBtn.title = fileName ? uiText('saveFileNamed', { file: fileName, keys }) : uiText('saveFile', { keys })
  }

  function renderBuildStatus(snapshot: BuildSnapshot | null): void {
    lastSnapshot = snapshot
    if (!snapshot) {
      lastErrorCount = 0
      errorsCountBadge.hidden = true
      errorsBtn.classList.remove('has-errors', 'has-warnings')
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
    lastErrorCount = errors
    ovErrors.querySelector('.lt-overflow-item-label')!.textContent = uiText('errorsCountBadge', { n: errors })

    const badgeTotal = errors > 0 ? errors : warnings
    errorsCountBadge.hidden = badgeTotal <= 0
    errorsCountBadge.textContent = String(badgeTotal)
    errorsBtn.classList.toggle('has-errors', errors > 0)
    errorsBtn.classList.toggle('has-warnings', errors === 0 && warnings > 0)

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
    // Avoid showing duplicate "Compiling..." right beside the active purple Compile button
    statusPill.hidden = status === 'compiling'
  }

  applyLocaleStrings()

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
      isVisualMode = mode === 'visual' && !disabled
      visualBtn.disabled = disabled
      visualBtn.classList.toggle('is-active', isVisualMode)
      codeBtn.classList.toggle('is-active', mode === 'code' || disabled)
      visualBtn.title = disabled ? opts.reason || uiText('visualModeOnlyTex') : uiText('visualTitle')
      for (const btn of fmtButtons) btn.disabled = !isVisualMode
      if (!isVisualMode) {
        closeInsertMenu()
        closeFmtOverflowMenu()
        closeSymbolPopover()
        closeTablePopover()
      }
      // Formatting tools belong to Visual mode; keep Editor Sub-Bar visible in Code mode
      // so Files, Issues, Review, Cite, Ask Agent, and the PDF-header seam stay aligned.
      formatGroup.hidden = !isVisualMode
      edbarFmtSep.hidden = !isVisualMode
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
      filesBtn.classList.toggle('is-pressed', open)
      filesBtn.setAttribute('aria-pressed', String(open))
      ovFiles.classList.toggle('is-pressed', open)
    },

    setPdfOpen(open) {
      pdfBtn.classList.toggle('is-pressed', open)
      pdfBtn.setAttribute('aria-pressed', String(open))
    },

    setDiagnosticsOpen(open) {
      errorsBtn.classList.toggle('is-pressed', open)
      errorsBtn.setAttribute('aria-pressed', String(open))
      ovErrors.classList.toggle('is-pressed', open)
    },

    setReviewOpen(open) {
      reviewBtn.classList.toggle('is-pressed', open)
      reviewBtn.setAttribute('aria-pressed', String(open))
      ovReview.classList.toggle('is-pressed', open)
    },

    setDiffOpen(open) {
      ovDiff.classList.toggle('is-pressed', open)
    },

    setFocusOpen(open) {
      ovFocus.classList.toggle('is-pressed', open)
    },

    setEditorZoom(scale) {
      editorZoomScale = Number.isFinite(scale) && scale > 0 ? scale : 1
      syncEditorZoomUi()
    },

    setSpellcheckEnabled(enabled) {
      spellcheckEnabled = enabled
      syncSpellcheckUi()
    },

    setSmartIndentEnabled(enabled) {
      smartIndentEnabled = Boolean(enabled)
      syncSmartIndentUi()
    },

    setQuietDiagnostics(quiet) {
      quietDiagnosticsOn = Boolean(quiet)
      syncQuietUi()
    },

    setDraftMode(enabled) {
      draftModeEnabled = Boolean(enabled)
      syncDraftModeUi()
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

    setDirty,

    setPageCount(pages) {
      if (pages === lastPageCount) return
      lastPageCount = pages
      if (lastSnapshot?.status !== 'compiling') {
        renderBuildStatus(lastSnapshot)
      }
    },

    setWordStats: renderWordStats,

    setCustomStatus,
    setBuildState: renderBuildStatus,

    setCompileEnabled(enabled) {
      compileBtn.disabled = !enabled
    },

    refreshLocale() {
      applyLocaleStrings()
    },

    destroy() {
      unregisterFloatingPopup(toolbarPopupToken)
      document.removeEventListener('pointerdown', onDocPointerDown)
      document.removeEventListener('keydown', onDocKeyDown)
      window.removeEventListener('resize', onWindowScrollOrResize)
      window.removeEventListener('scroll', onWindowScrollOrResize, true)
      insertMenu.remove()
      fmtOverflowMenu.remove()
      editToolsMenu.remove()
      symbolPopover.remove()
      tablePopover.remove()
      budgetPopover.remove()
      overflowMenu.remove()
      editorBar.remove()
      root.remove()
    }
  }
}
