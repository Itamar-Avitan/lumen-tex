// Collapsible Project Files explorer for Lumen TeX:
// - Dual view modes: "Categories" (TeX/Bib/Styles/Figures/Other + optional Custom Groups) and "Folders" (full nested tree)
// - Real file & folder operations (New File, New Folder, Rename/Move via inline bar or Drag-and-Drop, Delete) locally & over SSH
// - Hide / Unhide files and entire folders (e.g. venue template/instruction folders) under a collapsible "Hidden (N)" drawer
// - Active & dirty indicators, explicit Save button, image regenerated badges, inline image preview, and pinned Section Heatmap.
import { uiText } from '../i18n/index'
import type {
  CustomFileGroup,
  FileCategory,
  FileTreeViewMode,
  OutlineEntry,
  ProjectFileEntry,
  ProjectTreePrefs
} from '../protocol'
import { formatShortcut } from '../shortcuts'
import {
  baseNameOf,
  buildCategorizedView,
  buildFolderTree,
  computeDropMoveTarget,
  isPathHidden,
  normalizeTreeRel,
  parentFolderOf,
  type FolderTreeNode,
  type HiddenRuleSummary
} from './file-tree-model'
import { createIcon, type UiIconName } from './icons'
import type { OutlineHeatmapMeta } from './pdf-pane'

function outlineHeatmapKey(entry: Pick<OutlineEntry, 'file' | 'rel' | 'line' | 'title'>): string {
  return `${entry.rel ?? entry.file}:${entry.line}:${entry.title}`
}

export interface PinnedHeatmapData {
  entries: OutlineEntry[]
  activeRel?: string
  heatmapByKey?: ReadonlyMap<string, OutlineHeatmapMeta> | Record<string, OutlineHeatmapMeta>
}

export interface FileSidebarOptions {
  onSelectFile: (file: ProjectFileEntry) => void
  onSaveActiveFile: () => void
  onRefresh?: () => void
  onInsertIncludeGraphics?: (file: ProjectFileEntry) => void
  onOpenInOrcaTab?: (file: ProjectFileEntry) => void
  onLoadImagePreview?: (file: ProjectFileEntry) => Promise<string | null>
  onSelectOutlineEntry?: (entry: OutlineEntry) => void
  onUnpinHeatmap?: () => void
  onClose?: () => void
  onCreateFile?: (rel: string) => Promise<void> | void
  onCreateFolder?: (rel: string) => Promise<void> | void
  onMoveEntry?: (fromRel: string, toRel: string) => Promise<void> | void
  onDeleteEntry?: (rel: string, recursive: boolean) => Promise<void> | void
  onUpdateTreePrefs?: (prefs: ProjectTreePrefs) => Promise<void> | void
}

export type SidebarTab = 'files' | 'outline'

export interface FileSidebarController {
  element: HTMLElement
  setOpen(open: boolean): void
  isOpen(): boolean
  setActiveTab?(tab: SidebarTab): void
  getActiveTab?(): SidebarTab
  setOutline?(
    entries: OutlineEntry[],
    currentLine?: number,
    onJump?: (entry: OutlineEntry) => void,
    opts?: {
      activeRel?: string
      heatmapByKey?: ReadonlyMap<string, OutlineHeatmapMeta> | Record<string, OutlineHeatmapMeta>
    }
  ): void
  setFiles(files: ProjectFileEntry[], opts?: { dirs?: string[]; projectDir?: string; isRemote?: boolean }): void
  setTreePrefs(prefs: ProjectTreePrefs): void
  setActiveFile(rel: string | null): void
  setDirtyFiles(dirtyRels: ReadonlySet<string>): void
  setSaveEnabled(enabled: boolean): void
  setPinnedHeatmap(data: PinnedHeatmapData | null): void
  setImageRegenerated(mtimes: ReadonlyMap<string, number> | Record<string, number>): void
  refreshLocale?(): void
  destroy(): void
}

const GROUP_ORDER: Array<{ key: FileCategory; label: () => string }> = [
  { key: 'tex', label: () => uiText('fileCategoryTex') },
  { key: 'bib', label: () => uiText('fileCategoryBib') },
  { key: 'style', label: () => uiText('fileCategoryStyle') },
  { key: 'image', label: () => uiText('fileCategoryImage') },
  { key: 'other', label: () => uiText('fileCategoryOther') }
]

const DRAG_MIME = 'text/x-lumen-rel'

const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatRegenAge(ts: number, now = Date.now()): string {
  const sec = Math.max(0, Math.floor((now - ts) / 1000))
  if (sec < 30) return uiText('ageJustNow')
  if (sec < 60) return uiText('ageSecondsAgo', { n: sec })
  const min = Math.floor(sec / 60)
  if (min < 60) return uiText('ageMinutesAgo', { n: min })
  const hr = Math.floor(min / 60)
  if (hr < 24) return uiText('ageHoursAgo', { n: hr })
  return uiText('ageDaysAgo', { n: Math.floor(hr / 24) })
}

function normalizeHeatmapMap(
  input?: ReadonlyMap<string, OutlineHeatmapMeta> | Record<string, OutlineHeatmapMeta>
): Map<string, OutlineHeatmapMeta> {
  if (!input) return new Map()
  if (input instanceof Map) return new Map(input)
  return new Map(Object.entries(input))
}

interface SidebarMenuAction {
  label: string
  icon?: UiIconName
  danger?: boolean
  dividerBefore?: boolean
  onSelect: () => void
}

export function createFileSidebar(options: FileSidebarOptions): FileSidebarController {
  const root = document.createElement('aside')
  root.className = 'lt-file-sidebar'
  root.setAttribute('aria-label', uiText('projectFilesAria'))
  root.hidden = true

  // ---- Header
  const header = document.createElement('div')
  header.className = 'lt-sidebar-header'
  const title = document.createElement('span')
  title.className = 'lt-sidebar-title'
  title.textContent = uiText('projectFiles')

  const saveBtn = document.createElement('button')
  saveBtn.type = 'button'
  saveBtn.className = 'lt-btn lt-btn-sm'
  saveBtn.title = uiText('saveFile', { keys: formatShortcut('save') })
  saveBtn.disabled = true
  const saveBtnText = document.createTextNode(uiText('saveBtnLabel'))
  saveBtn.append(createIcon('save'), saveBtnText)
  saveBtn.addEventListener('click', () => options.onSaveActiveFile())

  const refreshBtn = document.createElement('button')
  refreshBtn.type = 'button'
  refreshBtn.className = 'lt-icon-btn'
  refreshBtn.title = uiText('refreshFilesTitle')
  refreshBtn.setAttribute('aria-label', uiText('refreshFiles'))
  refreshBtn.append(createIcon('refresh'))
  refreshBtn.addEventListener('click', () => options.onRefresh?.())

  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'lt-icon-btn'
  closeBtn.title = uiText('hideProjectFiles')
  closeBtn.setAttribute('aria-label', uiText('closeProjectFiles'))
  closeBtn.append(createIcon('close'))
  closeBtn.addEventListener('click', () => {
    setOpen(false)
    options.onClose?.()
  })

  header.append(title, saveBtn, refreshBtn, closeBtn)

  // ---- Primary Sidebar Tabs: Files | Outline
  const primaryTabBar = document.createElement('div')
  primaryTabBar.className = 'lt-sidebar-primary-tabs'
  primaryTabBar.setAttribute('role', 'tablist')
  primaryTabBar.setAttribute('aria-label', uiText('projectFilesAria'))

  const filesTabBtn = document.createElement('button')
  filesTabBtn.type = 'button'
  filesTabBtn.className = 'lt-sidebar-primary-tab is-active'
  filesTabBtn.setAttribute('role', 'tab')
  filesTabBtn.setAttribute('aria-selected', 'true')
  const filesTabLabel = document.createTextNode(uiText('filesTab'))
  filesTabBtn.append(createIcon('files', 'lt-icon lt-icon-xs'), filesTabLabel)

  const outlineTabBtn = document.createElement('button')
  outlineTabBtn.type = 'button'
  outlineTabBtn.className = 'lt-sidebar-primary-tab'
  outlineTabBtn.setAttribute('role', 'tab')
  outlineTabBtn.setAttribute('aria-selected', 'false')
  const outlineTabLabel = document.createTextNode(uiText('outlineTab'))
  outlineTabBtn.append(createIcon('outline', 'lt-icon lt-icon-xs'), outlineTabLabel)

  primaryTabBar.append(filesTabBtn, outlineTabBtn)

  const filesPane = document.createElement('div')
  filesPane.className = 'lt-sidebar-pane'
  filesPane.setAttribute('role', 'tabpanel')

  const outlinePane = document.createElement('div')
  outlinePane.className = 'lt-sidebar-pane lt-sidebar-outline-pane'
  outlinePane.setAttribute('role', 'tabpanel')
  outlinePane.hidden = true

  // ---- View Mode & Quick Create Bar
  const modeBar = document.createElement('div')
  modeBar.className = 'lt-sidebar-modebar'

  const modeSeg = document.createElement('div')
  modeSeg.className = 'lt-sidebar-seg'
  modeSeg.setAttribute('role', 'tablist')
  modeSeg.setAttribute('aria-label', uiText('sidebarViewModeAria'))

  const catModeBtn = document.createElement('button')
  catModeBtn.type = 'button'
  catModeBtn.className = 'lt-sidebar-seg-btn is-active'
  catModeBtn.setAttribute('role', 'tab')
  catModeBtn.setAttribute('aria-selected', 'true')
  catModeBtn.textContent = uiText('sidebarCategoriesTab')
  catModeBtn.title = uiText('sidebarCategoriesTitle')

  const folderModeBtn = document.createElement('button')
  folderModeBtn.type = 'button'
  folderModeBtn.className = 'lt-sidebar-seg-btn'
  folderModeBtn.setAttribute('role', 'tab')
  folderModeBtn.setAttribute('aria-selected', 'false')
  folderModeBtn.textContent = uiText('sidebarFoldersTab')
  folderModeBtn.title = uiText('sidebarFoldersTitle')

  modeSeg.append(catModeBtn, folderModeBtn)

  const actionBtns = document.createElement('div')
  actionBtns.className = 'lt-sidebar-actions'

  const newFileBtn = document.createElement('button')
  newFileBtn.type = 'button'
  newFileBtn.className = 'lt-icon-btn'
  newFileBtn.title = uiText('sidebarNewFile')
  newFileBtn.setAttribute('aria-label', uiText('sidebarNewFile'))
  newFileBtn.append(createIcon('filePlus'))

  const newFolderBtn = document.createElement('button')
  newFolderBtn.type = 'button'
  newFolderBtn.className = 'lt-icon-btn'
  newFolderBtn.title = uiText('sidebarNewFolder')
  newFolderBtn.setAttribute('aria-label', uiText('sidebarNewFolder'))
  newFolderBtn.append(createIcon('folderPlus'))

  const newGroupBtn = document.createElement('button')
  newGroupBtn.type = 'button'
  newGroupBtn.className = 'lt-icon-btn'
  newGroupBtn.title = 'New custom category'
  newGroupBtn.setAttribute('aria-label', 'New custom category')
  newGroupBtn.append(createIcon('tag'))

  actionBtns.append(newFileBtn, newFolderBtn, newGroupBtn)
  modeBar.append(modeSeg, actionBtns)

  // ---- Inline Prompt / Confirm Bar (sandbox-safe replacement for window.prompt / confirm)
  const promptBar = document.createElement('div')
  promptBar.className = 'lt-sidebar-prompt'
  promptBar.hidden = true

  // ---- Pinned Section Heatmap container
  const heatmapContainer = document.createElement('div')
  heatmapContainer.className = 'lt-sidebar-heatmap'
  heatmapContainer.hidden = true

  // ---- Filter input
  const filterRow = document.createElement('div')
  filterRow.className = 'lt-sidebar-filter'
  const filterInput = document.createElement('input')
  filterInput.type = 'search'
  filterInput.placeholder = uiText('filterFilesPlaceholder')
  filterInput.setAttribute('aria-label', uiText('filterFilesAria'))
  filterInput.spellcheck = false
  filterRow.append(filterInput)

  // ---- Tree container
  const listEl = document.createElement('div')
  listEl.className = 'lt-sidebar-list'

  // ---- Image Preview Popover
  const imagePopover = document.createElement('div')
  imagePopover.className = 'lt-image-popover'
  imagePopover.hidden = true

  // ---- Floating context menu
  const menuEl = document.createElement('div')
  menuEl.className = 'lt-sidebar-menu'
  menuEl.setAttribute('role', 'menu')
  menuEl.hidden = true

  filesPane.append(modeBar, promptBar, heatmapContainer, filterRow, listEl)
  root.append(header, primaryTabBar, filesPane, outlinePane, imagePopover, menuEl)

  let open = false
  let activeTab: SidebarTab = 'files'
  let isRemoteProject = false
  let outlineEntries: OutlineEntry[] = []
  let outlineCurrentLine = 0
  let outlineActiveRel = ''
  let outlineHeatmap: Map<string, OutlineHeatmapMeta> = new Map()
  let outlineOnJump: ((entry: OutlineEntry) => void) | undefined
  let files: ProjectFileEntry[] = []
  let dirs: string[] = []
  let activeRel: string | null = null
  let dirtyRels = new Set<string>()
  let prefs: ProjectTreePrefs = { viewMode: 'categories', hiddenPaths: [], customGroups: [] }
  const collapsedCategories = new Set<string>()
  const collapsedFolders = new Set<string>()
  const expandedHiddenRules = new Set<string>()
  let hiddenSectionExpanded = false
  let previewGeneration = 0
  let currentProjectDir = ''
  const prevImageMtimes = new Map<string, number>()
  const regeneratedImages = new Map<string, number>()
  let pinnedHeatmap: PinnedHeatmapData | null = null
  let heatmapCollapsed = false
  let draggingRel: string | null = null

  function closeMenu() {
    menuEl.hidden = true
    menuEl.replaceChildren()
  }

  function closePrompt() {
    promptBar.hidden = true
    promptBar.replaceChildren()
  }

  const onGlobalPointerDown = (e: PointerEvent) => {
    if (!menuEl.hidden && !menuEl.contains(e.target as Node)) {
      closeMenu()
    }
  }
  const onGlobalKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (!menuEl.hidden) {
        closeMenu()
        e.stopPropagation()
      } else if (!promptBar.hidden) {
        closePrompt()
        e.stopPropagation()
      }
    }
  }
  document.addEventListener('pointerdown', onGlobalPointerDown)
  document.addEventListener('keydown', onGlobalKeyDown)
  listEl.addEventListener('scroll', closeMenu, { passive: true })

  function syncModeButtons() {
    const isFolders = prefs.viewMode === 'folders'
    catModeBtn.classList.toggle('is-active', !isFolders)
    catModeBtn.setAttribute('aria-selected', String(!isFolders))
    folderModeBtn.classList.toggle('is-active', isFolders)
    folderModeBtn.setAttribute('aria-selected', String(isFolders))
    newGroupBtn.hidden = isFolders
  }

  function updatePrefs(next: Partial<ProjectTreePrefs>) {
    prefs = {
      viewMode: next.viewMode ?? prefs.viewMode,
      hiddenPaths: next.hiddenPaths ?? prefs.hiddenPaths,
      customGroups: next.customGroups ?? prefs.customGroups
    }
    syncModeButtons()
    renderList()
    void Promise.resolve(options.onUpdateTreePrefs?.(prefs)).catch(() => undefined)
  }

  function toggleHiddenPath(rel: string) {
    const clean = normalizeTreeRel(rel)
    if (!clean) return
    const exists = prefs.hiddenPaths.includes(clean)
    const nextHidden = exists
      ? prefs.hiddenPaths.filter((p) => p !== clean)
      : [...prefs.hiddenPaths.filter((p) => p !== clean && !p.startsWith(`${clean}/`)), clean].sort()
    updatePrefs({ hiddenPaths: nextHidden })
  }

  function assignPathToGroup(rel: string, groupId: string | null) {
    const clean = normalizeTreeRel(rel)
    if (!clean) return
    const nextGroups = prefs.customGroups.map((g) => {
      const without = g.paths.filter((p) => p !== clean)
      if (g.id === groupId) {
        return { ...g, paths: [...without, clean].sort() }
      }
      return { ...g, paths: without }
    })
    updatePrefs({ customGroups: nextGroups })
  }

  function createCustomGroup(name: string, initialPath?: string) {
    const cleanName = name.trim().slice(0, 60)
    if (!cleanName) return
    const id = `grp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    const initialClean = initialPath ? normalizeTreeRel(initialPath) : ''
    const nextGroups: CustomFileGroup[] = [
      ...prefs.customGroups.map((g) =>
        initialClean ? { ...g, paths: g.paths.filter((p) => p !== initialClean) } : g
      ),
      { id, name: cleanName, paths: initialClean ? [initialClean] : [] }
    ]
    updatePrefs({ customGroups: nextGroups })
  }

  function renameCustomGroup(groupId: string, nextName: string) {
    const clean = nextName.trim().slice(0, 60)
    if (!clean) return
    updatePrefs({
      customGroups: prefs.customGroups.map((g) => (g.id === groupId ? { ...g, name: clean } : g))
    })
  }

  function deleteCustomGroup(groupId: string) {
    updatePrefs({
      customGroups: prefs.customGroups.filter((g) => g.id !== groupId)
    })
  }

  function showInlineInput(opts: {
    label: string
    placeholder?: string
    initialValue?: string
    selectStem?: boolean
    submitLabel?: string
    onSubmit: (value: string) => Promise<void> | void
  }) {
    closeMenu()
    promptBar.replaceChildren()
    promptBar.hidden = false

    const lbl = document.createElement('div')
    lbl.className = 'lt-sidebar-prompt-label'
    lbl.textContent = opts.label

    const form = document.createElement('form')
    form.className = 'lt-sidebar-prompt-form'

    const input = document.createElement('input')
    input.type = 'text'
    input.className = 'lt-sidebar-prompt-input'
    input.value = opts.initialValue ?? ''
    input.placeholder = opts.placeholder ?? ''
    input.spellcheck = false

    const errEl = document.createElement('div')
    errEl.className = 'lt-sidebar-prompt-error'
    errEl.hidden = true

    const btnRow = document.createElement('div')
    btnRow.className = 'lt-sidebar-prompt-btns'

    const okBtn = document.createElement('button')
    okBtn.type = 'submit'
    okBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
    okBtn.textContent = opts.submitLabel ?? uiText('sidebarCreateBtn')

    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'lt-btn lt-btn-sm'
    cancelBtn.textContent = uiText('sidebarCancelBtn')
    cancelBtn.addEventListener('click', closePrompt)

    btnRow.append(okBtn, cancelBtn)
    form.append(input, errEl, btnRow)
    promptBar.append(lbl, form)

    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      const val = input.value.trim()
      if (!val) {
        errEl.textContent = uiText('sidebarEnterNamePrompt')
        errEl.hidden = false
        return
      }
      okBtn.disabled = true
      errEl.hidden = true
      try {
        await opts.onSubmit(val)
        closePrompt()
      } catch (err) {
        okBtn.disabled = false
        errEl.textContent = err instanceof Error ? err.message : uiText('sidebarOpFailed')
        errEl.hidden = false
      }
    })

    requestAnimationFrame(() => {
      input.focus()
      if (opts.selectStem && input.value) {
        const slash = input.value.lastIndexOf('/')
        const dot = input.value.lastIndexOf('.')
        const start = slash >= 0 ? slash + 1 : 0
        const end = dot > start ? dot : input.value.length
        input.setSelectionRange(start, end)
      } else {
        input.select()
      }
    })
  }

  function showInlineConfirm(opts: {
    message: string
    confirmLabel: string
    danger?: boolean
    onConfirm: () => Promise<void> | void
  }) {
    closeMenu()
    promptBar.replaceChildren()
    promptBar.hidden = false

    const lbl = document.createElement('div')
    lbl.className = 'lt-sidebar-prompt-label'
    lbl.textContent = opts.message

    const errEl = document.createElement('div')
    errEl.className = 'lt-sidebar-prompt-error'
    errEl.hidden = true

    const btnRow = document.createElement('div')
    btnRow.className = 'lt-sidebar-prompt-btns'

    const okBtn = document.createElement('button')
    okBtn.type = 'button'
    okBtn.className = `lt-btn lt-btn-sm ${opts.danger ? 'lt-danger-btn' : 'lt-primary-btn'}`
    okBtn.textContent = opts.confirmLabel

    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'lt-btn lt-btn-sm'
    cancelBtn.textContent = uiText('sidebarCancelBtn')
    cancelBtn.addEventListener('click', closePrompt)

    okBtn.addEventListener('click', async () => {
      okBtn.disabled = true
      errEl.hidden = true
      try {
        await opts.onConfirm()
        closePrompt()
      } catch (err) {
        okBtn.disabled = false
        errEl.textContent = err instanceof Error ? err.message : uiText('sidebarOpFailed')
        errEl.hidden = false
      }
    })

    btnRow.append(okBtn, cancelBtn)
    promptBar.append(lbl, errEl, btnRow)
    requestAnimationFrame(() => okBtn.focus())
  }

  function openContextMenu(x: number, y: number, actions: SidebarMenuAction[]) {
    menuEl.replaceChildren()
    if (actions.length === 0) {
      closeMenu()
      return
    }
    for (const act of actions) {
      if (act.dividerBefore) {
        const sep = document.createElement('div')
        sep.className = 'lt-sidebar-menu-sep'
        menuEl.append(sep)
      }
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `lt-sidebar-menu-item${act.danger ? ' is-danger' : ''}`
      btn.setAttribute('role', 'menuitem')
      if (act.icon) btn.append(createIcon(act.icon, 'lt-icon lt-icon-sm'))
      const span = document.createElement('span')
      span.textContent = act.label
      btn.append(span)
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        closeMenu()
        act.onSelect()
      })
      menuEl.append(btn)
    }

    menuEl.hidden = false
    const mw = menuEl.offsetWidth || 190
    const mh = menuEl.offsetHeight || 200
    const left = Math.max(8, Math.min(x, window.innerWidth - mw - 8))
    const top = Math.max(8, Math.min(y, window.innerHeight - mh - 8))
    menuEl.style.left = `${left}px`
    menuEl.style.top = `${top}px`
  }

  function promptNewFile(prefixFolder = '') {
    if (!options.onCreateFile) return
    const prefix = normalizeTreeRel(prefixFolder)
    showInlineInput({
      label: prefix ? `${uiText('sidebarNewFile')} (${prefix}/)` : uiText('sidebarNewFile'),
      placeholder: 'sections/intro.tex',
      initialValue: prefix ? `${prefix}/` : '',
      submitLabel: uiText('sidebarCreateBtn'),
      onSubmit: async (raw) => {
        const clean = normalizeTreeRel(raw)
        if (!clean) throw new Error(uiText('sidebarEnterNamePrompt'))
        await options.onCreateFile?.(clean)
      }
    })
  }

  function promptNewFolder(prefixFolder = '') {
    if (!options.onCreateFolder) return
    const prefix = normalizeTreeRel(prefixFolder)
    showInlineInput({
      label: prefix ? `${uiText('sidebarNewFolder')} (${prefix}/)` : uiText('sidebarNewFolder'),
      placeholder: 'sections',
      initialValue: prefix ? `${prefix}/` : '',
      submitLabel: uiText('sidebarCreateBtn'),
      onSubmit: async (raw) => {
        const clean = normalizeTreeRel(raw)
        if (!clean) throw new Error(uiText('sidebarEnterNamePrompt'))
        await options.onCreateFolder?.(clean)
      }
    })
  }

  function promptRenameOrMove(rel: string, kind: 'file' | 'dir') {
    if (!options.onMoveEntry) return
    const cleanFrom = normalizeTreeRel(rel)
    showInlineInput({
      label: kind === 'dir' ? `Rename / move folder` : `Rename / move file`,
      initialValue: cleanFrom,
      selectStem: kind === 'file',
      submitLabel: 'Move',
      onSubmit: async (raw) => {
        const cleanTo = normalizeTreeRel(raw)
        if (!cleanTo || cleanTo === cleanFrom) return
        await options.onMoveEntry?.(cleanFrom, cleanTo)
      }
    })
  }

  function promptDelete(rel: string, kind: 'file' | 'dir') {
    if (!options.onDeleteEntry) return
    const clean = normalizeTreeRel(rel)
    showInlineConfirm({
      message:
        kind === 'dir'
          ? `Delete folder "${clean}" and all files inside it?`
          : `Delete file "${clean}"?`,
      confirmLabel: 'Delete',
      danger: true,
      onConfirm: async () => {
        await options.onDeleteEntry?.(clean, kind === 'dir')
      }
    })
  }

  function promptNewCustomGroup(initialPath?: string) {
    showInlineInput({
      label: initialPath ? `New category for "${baseNameOf(initialPath)}"` : 'New custom category',
      placeholder: 'Supplement, Venue Docs, Experiments…',
      submitLabel: 'Add',
      onSubmit: (name) => {
        createCustomGroup(name, initialPath)
      }
    })
  }

  function buildFileMenuActions(item: ProjectFileEntry): SidebarMenuAction[] {
    const actions: SidebarMenuAction[] = []
    actions.push({
      label: item.category === 'image' ? 'Preview image' : 'Open file',
      icon: item.category === 'image' ? 'eye' : 'files',
      onSelect: () => {
        if (item.category === 'image') void openImagePopover(item)
        else {
          closeImagePopover()
          options.onSelectFile(item)
        }
      }
    })
    if (options.onOpenInOrcaTab) {
      actions.push({
        label: uiText('openInOrcaTab'),
        icon: 'external',
        onSelect: () => options.onOpenInOrcaTab?.(item)
      })
    }
    if (options.onMoveEntry) {
      actions.push({
        label: 'Rename / Move…',
        icon: 'suggest',
        dividerBefore: true,
        onSelect: () => promptRenameOrMove(item.rel, 'file')
      })
    }
    const hiddenNow = isPathHidden(item.rel, prefs.hiddenPaths)
    const exactHidden = prefs.hiddenPaths.includes(item.rel)
    actions.push({
      label: exactHidden ? 'Unhide file' : 'Hide file',
      icon: exactHidden ? 'eye' : 'eyeOff',
      onSelect: () => toggleHiddenPath(item.rel)
    })
    const parentDir = parentFolderOf(item.rel)
    if (parentDir && !hiddenNow) {
      actions.push({
        label: `Hide folder "${baseNameOf(parentDir)}"`,
        icon: 'eyeOff',
        onSelect: () => toggleHiddenPath(parentDir)
      })
    }

    // Custom categories assignment
    const currentGroup = prefs.customGroups.find((g) => g.paths.includes(item.rel))
    if (currentGroup) {
      actions.push({
        label: `Remove from "${currentGroup.name}"`,
        icon: 'tag',
        dividerBefore: true,
        onSelect: () => assignPathToGroup(item.rel, null)
      })
    }
    for (const grp of prefs.customGroups) {
      if (grp.id === currentGroup?.id) continue
      actions.push({
        label: `Move to "${grp.name}"`,
        icon: 'tag',
        dividerBefore: !currentGroup && grp === prefs.customGroups[0],
        onSelect: () => assignPathToGroup(item.rel, grp.id)
      })
    }
    actions.push({
      label: 'New custom category…',
      icon: 'plus',
      dividerBefore: prefs.customGroups.length === 0,
      onSelect: () => promptNewCustomGroup(item.rel)
    })

    if (options.onDeleteEntry) {
      actions.push({
        label: 'Delete file…',
        icon: 'trash',
        danger: true,
        dividerBefore: true,
        onSelect: () => promptDelete(item.rel, 'file')
      })
    }
    return actions
  }

  function buildFolderMenuActions(folderRel: string): SidebarMenuAction[] {
    const clean = normalizeTreeRel(folderRel)
    const actions: SidebarMenuAction[] = []
    if (options.onCreateFile) {
      actions.push({
        label: 'New file here…',
        icon: 'filePlus',
        onSelect: () => promptNewFile(clean)
      })
    }
    if (options.onCreateFolder) {
      actions.push({
        label: 'New subfolder…',
        icon: 'folderPlus',
        onSelect: () => promptNewFolder(clean)
      })
    }
    if (options.onMoveEntry) {
      actions.push({
        label: 'Rename / Move…',
        icon: 'suggest',
        dividerBefore: actions.length > 0,
        onSelect: () => promptRenameOrMove(clean, 'dir')
      })
    }
    const exactHidden = prefs.hiddenPaths.includes(clean)
    actions.push({
      label: exactHidden ? 'Unhide folder' : 'Hide folder',
      icon: exactHidden ? 'eye' : 'eyeOff',
      onSelect: () => toggleHiddenPath(clean)
    })

    const currentGroup = prefs.customGroups.find((g) => g.paths.includes(clean))
    if (currentGroup) {
      actions.push({
        label: `Remove from "${currentGroup.name}"`,
        icon: 'tag',
        dividerBefore: true,
        onSelect: () => assignPathToGroup(clean, null)
      })
    }
    for (const grp of prefs.customGroups) {
      if (grp.id === currentGroup?.id) continue
      actions.push({
        label: `Assign folder to "${grp.name}"`,
        icon: 'tag',
        dividerBefore: !currentGroup && grp === prefs.customGroups[0],
        onSelect: () => assignPathToGroup(clean, grp.id)
      })
    }
    actions.push({
      label: 'New custom category…',
      icon: 'plus',
      dividerBefore: prefs.customGroups.length === 0,
      onSelect: () => promptNewCustomGroup(clean)
    })

    if (options.onDeleteEntry) {
      actions.push({
        label: 'Delete folder…',
        icon: 'trash',
        danger: true,
        dividerBefore: true,
        onSelect: () => promptDelete(clean, 'dir')
      })
    }
    return actions
  }

  catModeBtn.addEventListener('click', () => {
    if (prefs.viewMode !== 'categories') updatePrefs({ viewMode: 'categories' })
  })
  folderModeBtn.addEventListener('click', () => {
    if (prefs.viewMode !== 'folders') updatePrefs({ viewMode: 'folders' })
  })
  newFileBtn.addEventListener('click', () => promptNewFile(''))
  newFolderBtn.addEventListener('click', () => promptNewFolder(''))
  newGroupBtn.addEventListener('click', () => promptNewCustomGroup())

  function setOpen(next: boolean) {
    open = next
    root.hidden = !next
    if (!next) {
      imagePopover.hidden = true
      closeMenu()
      closePrompt()
    }
  }

  function setActiveTab(nextTab: SidebarTab) {
    activeTab = nextTab
    const isOutline = nextTab === 'outline'
    filesTabBtn.classList.toggle('is-active', !isOutline)
    filesTabBtn.setAttribute('aria-selected', String(!isOutline))
    outlineTabBtn.classList.toggle('is-active', isOutline)
    outlineTabBtn.setAttribute('aria-selected', String(isOutline))
    filesPane.hidden = isOutline
    outlinePane.hidden = !isOutline
    if (isOutline) {
      renderOutlineTab()
    }
  }

  filesTabBtn.addEventListener('click', () => setActiveTab('files'))
  outlineTabBtn.addEventListener('click', () => setActiveTab('outline'))

  function renderOutlineTab() {
    outlinePane.replaceChildren()
    const head = document.createElement('div')
    head.className = 'lt-sidebar-outline-head'
    const headLabel = document.createElement('span')
    headLabel.className = 'lt-sidebar-heatmap-head'
    headLabel.textContent = uiText('sectionHeatmapCount', { n: outlineEntries.length })
    head.append(headLabel)
    outlinePane.append(head)

    const list = document.createElement('div')
    list.className = 'lt-sidebar-outline-list'
    if (outlineEntries.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'lt-muted lt-empty-note'
      empty.textContent = uiText('noSectionsFound')
      list.append(empty)
      outlinePane.append(list)
      return
    }

    const top = Math.min(...outlineEntries.map((e) => e.level))
    const maxWords = Math.max(1, ...outlineEntries.map((e) => e.words ?? 0))

    // Determine active section index based on currentLine & activeRel
    let activeIdx = -1
    if (outlineCurrentLine > 0) {
      for (let i = 0; i < outlineEntries.length; i += 1) {
        const entry = outlineEntries[i]
        const entryRel = entry.rel ?? entry.file
        if (outlineActiveRel && entryRel && entryRel !== outlineActiveRel && activeRel && entryRel !== activeRel) {
          continue
        }
        if (entry.line <= outlineCurrentLine) {
          activeIdx = i
        }
      }
    }

    outlineEntries.forEach((item, idx) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `lt-heatmap-item lt-sidebar-heatmap-item${idx === activeIdx ? ' is-current' : ''}`
      btn.style.paddingLeft = `${8 + (item.level - top) * 10}px`
      if (item.level === top) btn.style.fontWeight = '600'

      const rowTop = document.createElement('div')
      rowTop.className = 'lt-heatmap-row-top'
      const titleSpan = document.createElement('span')
      titleSpan.className = 'lt-heatmap-title'
      titleSpan.textContent = item.title
      rowTop.append(titleSpan)

      const meta = outlineHeatmap.get(outlineHeatmapKey(item))
      const badges = document.createElement('span')
      badges.className = 'lt-heatmap-badges'
      if (meta?.pageStart) {
        const pb = document.createElement('span')
        pb.className = 'lt-heatmap-badge lt-heatmap-pages'
        pb.textContent =
          meta.pageEnd && meta.pageEnd > meta.pageStart
            ? uiText('outlinePageSpan', { start: meta.pageStart, end: meta.pageEnd })
            : uiText('outlinePageSingle', { page: meta.pageStart })
        badges.append(pb)
      }
      if (typeof item.words === 'number' && item.words > 0) {
        const mins = Math.max(1, Math.round(item.words / 200))
        const wb = document.createElement('span')
        wb.className = 'lt-heatmap-badge lt-heatmap-words'
        wb.textContent = `${item.words.toLocaleString()}w · ${uiText('outlineReadingTime', { m: mins })}`
        badges.append(wb)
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
        const track = document.createElement('div')
        track.className = 'lt-heatmap-bar-track'
        const fill = document.createElement('div')
        fill.className = 'lt-heatmap-bar-fill'
        fill.style.width = `${Math.max(4, Math.round((item.words / maxWords) * 100))}%`
        track.append(fill)
        btn.append(track)
      }

      btn.title = `${item.rel ?? item.file}, ${uiText('diagnosticsLocLine', { n: item.line })}`
      btn.addEventListener('click', () => {
        if (outlineOnJump) outlineOnJump(item)
        else options.onSelectOutlineEntry?.(item)
      })
      list.append(btn)
    })

    outlinePane.append(list)
  }

  function closeImagePopover() {
    imagePopover.hidden = true
    imagePopover.replaceChildren()
  }

  function renderPinnedHeatmap() {
    heatmapContainer.replaceChildren()
    if (!pinnedHeatmap) {
      heatmapContainer.hidden = true
      return
    }
    heatmapContainer.hidden = false

    const hmHeader = document.createElement('div')
    hmHeader.className = 'lt-sidebar-heatmap-head lt-row-between'

    const collapseBtn = document.createElement('button')
    collapseBtn.type = 'button'
    collapseBtn.className = 'lt-file-group-header'
    collapseBtn.setAttribute('aria-expanded', String(!heatmapCollapsed))
    collapseBtn.append(
      createIcon(heatmapCollapsed ? 'chevronRight' : 'chevronDown'),
      document.createTextNode(uiText('sectionHeatmapCount', { n: pinnedHeatmap.entries.length }))
    )
    collapseBtn.addEventListener('click', () => {
      heatmapCollapsed = !heatmapCollapsed
      renderPinnedHeatmap()
    })

    const unpinBtn = document.createElement('button')
    unpinBtn.type = 'button'
    unpinBtn.className = 'lt-btn lt-btn-sm'
    unpinBtn.textContent = uiText('outlineUnpinSidebar')
    unpinBtn.addEventListener('click', () => {
      pinnedHeatmap = null
      renderPinnedHeatmap()
      options.onUnpinHeatmap?.()
    })

    hmHeader.append(collapseBtn, unpinBtn)
    heatmapContainer.append(hmHeader)

    if (heatmapCollapsed) return

    const hmList = document.createElement('div')
    hmList.className = 'lt-sidebar-heatmap-list'

    if (pinnedHeatmap.entries.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'lt-muted lt-empty-note'
      empty.textContent = uiText('noSectionsFound')
      hmList.append(empty)
      heatmapContainer.append(hmList)
      return
    }

    const top = Math.min(...pinnedHeatmap.entries.map((e) => e.level))
    const maxWords = Math.max(1, ...pinnedHeatmap.entries.map((e) => e.words ?? 0))
    const map = normalizeHeatmapMap(pinnedHeatmap.heatmapByKey)

    for (const item of pinnedHeatmap.entries) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'lt-heatmap-item lt-sidebar-heatmap-item'
      btn.style.paddingLeft = `${8 + (item.level - top) * 10}px`
      if (item.level === top) btn.style.fontWeight = '600'

      const rowTop = document.createElement('div')
      rowTop.className = 'lt-heatmap-row-top'
      const titleSpan = document.createElement('span')
      titleSpan.className = 'lt-heatmap-title'
      titleSpan.textContent = item.title
      rowTop.append(titleSpan)

      const meta = map.get(outlineHeatmapKey(item))
      const badges = document.createElement('span')
      badges.className = 'lt-heatmap-badges'
      if (meta?.pageStart) {
        const pb = document.createElement('span')
        pb.className = 'lt-heatmap-badge lt-heatmap-pages'
        pb.textContent =
          meta.pageEnd && meta.pageEnd > meta.pageStart
            ? uiText('outlinePageSpan', { start: meta.pageStart, end: meta.pageEnd })
            : uiText('outlinePageSingle', { page: meta.pageStart })
        badges.append(pb)
      }
      if (typeof item.words === 'number' && item.words > 0) {
        const mins = Math.max(1, Math.round(item.words / 200))
        const wb = document.createElement('span')
        wb.className = 'lt-heatmap-badge lt-heatmap-words'
        wb.textContent = `${item.words.toLocaleString()}w · ${uiText('outlineReadingTime', { m: mins })}`
        badges.append(wb)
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
        const track = document.createElement('div')
        track.className = 'lt-heatmap-bar-track'
        const fill = document.createElement('div')
        fill.className = 'lt-heatmap-bar-fill'
        fill.style.width = `${Math.max(4, Math.round((item.words / maxWords) * 100))}%`
        track.append(fill)
        btn.append(track)
      }

      btn.title = `${item.rel ?? item.file}, ${uiText('diagnosticsLocLine', { n: item.line })}`
      btn.addEventListener('click', () => options.onSelectOutlineEntry?.(item))
      hmList.append(btn)
    }

    heatmapContainer.append(hmList)
  }

  async function openImagePopover(entry: ProjectFileEntry) {
    const gen = ++previewGeneration
    imagePopover.replaceChildren()
    imagePopover.hidden = false

    const popHead = document.createElement('div')
    popHead.className = 'lt-image-popover-head'
    const nameEl = document.createElement('span')
    nameEl.className = 'lt-image-popover-name'
    nameEl.textContent = entry.rel
    const closePop = document.createElement('button')
    closePop.type = 'button'
    closePop.className = 'lt-icon-btn'
    closePop.setAttribute('aria-label', uiText('closeImagePreview'))
    closePop.append(createIcon('close'))
    closePop.addEventListener('click', closeImagePopover)
    popHead.append(nameEl, closePop)

    const regenTs = regeneratedImages.get(entry.rel)
    if (regenTs) {
      const regenEl = document.createElement('div')
      regenEl.className = 'lt-muted lt-image-regen-meta'
      regenEl.textContent = uiText('imageRegenerated', { time: formatRegenAge(regenTs) })
      imagePopover.append(popHead, regenEl)
    } else {
      imagePopover.append(popHead)
    }

    const previewBox = document.createElement('div')
    previewBox.className = 'lt-image-popover-preview'
    previewBox.textContent = uiText('loadingPreview')

    const actions = document.createElement('div')
    actions.className = 'lt-image-popover-actions'

    if (options.onInsertIncludeGraphics) {
      const insertBtn = document.createElement('button')
      insertBtn.type = 'button'
      insertBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
      insertBtn.append(createIcon('plus'), document.createTextNode(uiText('insertIncludeGraphics')))
      insertBtn.addEventListener('click', () => {
        options.onInsertIncludeGraphics?.(entry)
        closeImagePopover()
      })
      actions.append(insertBtn)
    }

    if (options.onOpenInOrcaTab) {
      const openTabBtn = document.createElement('button')
      openTabBtn.type = 'button'
      openTabBtn.className = 'lt-btn lt-btn-sm'
      openTabBtn.append(createIcon('external'), document.createTextNode(uiText('openInOrcaTab')))
      openTabBtn.addEventListener('click', () => options.onOpenInOrcaTab?.(entry))
      actions.append(openTabBtn)
    }

    imagePopover.append(previewBox, actions)

    if (options.onLoadImagePreview) {
      try {
        const src = await options.onLoadImagePreview(entry)
        if (gen !== previewGeneration) return
        previewBox.replaceChildren()
        if (src) {
          const img = document.createElement('img')
          img.src = src
          img.alt = entry.name
          previewBox.append(img)
        } else {
          previewBox.textContent = uiText('previewUnavailable', { size: formatSize(entry.size) })
        }
      } catch {
        if (gen !== previewGeneration) return
        previewBox.textContent = uiText('couldNotLoadPreview', { size: formatSize(entry.size) })
      }
    } else {
      previewBox.textContent = `${entry.name} (${formatSize(entry.size)})`
    }
  }

  function renderFileRow(
    item: ProjectFileEntry,
    opts: { indentPx?: number; showFolderHint?: boolean; isHiddenMatch?: boolean; draggable?: boolean } = {}
  ): HTMLElement {
    const isActive = activeRel === item.rel
    const isDirty = dirtyRels.has(item.rel)

    const row = document.createElement('div')
    row.className = 'lt-file-row'
    if (isActive) row.classList.add('is-active')
    if (isDirty) row.classList.add('is-dirty')
    if (opts.isHiddenMatch) row.classList.add('is-hidden-entry')
    row.dataset.rel = item.rel

    if (opts.draggable && options.onMoveEntry) {
      row.draggable = true
      row.addEventListener('dragstart', (e) => {
        draggingRel = item.rel
        row.classList.add('is-dragging')
        e.dataTransfer?.setData(DRAG_MIME, item.rel)
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
      })
      row.addEventListener('dragend', () => {
        draggingRel = null
        row.classList.remove('is-dragging')
        listEl.querySelectorAll('.is-drop-target').forEach((el) => el.classList.remove('is-drop-target'))
      })
    }

    row.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      openContextMenu(e.clientX, e.clientY, buildFileMenuActions(item))
    })

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'lt-file-btn'
    if (typeof opts.indentPx === 'number') {
      btn.style.paddingLeft = `${opts.indentPx}px`
    }
    btn.title = `${item.rel} (${formatSize(item.size)})`

    const labelWrap = document.createElement('span')
    labelWrap.className = 'lt-file-rel'
    if (opts.showFolderHint) {
      const parent = parentFolderOf(item.rel)
      if (parent) {
        const dirSpan = document.createElement('span')
        dirSpan.className = 'lt-file-dir-hint'
        dirSpan.textContent = `${parent}/`
        labelWrap.append(dirSpan)
      }
      labelWrap.append(document.createTextNode(item.name))
    } else {
      labelWrap.textContent = item.name
    }
    btn.append(labelWrap)

    if (opts.isHiddenMatch) {
      const tag = document.createElement('span')
      tag.className = 'lt-file-hidden-pill'
      tag.textContent = uiText('hiddenTagLabel')
      btn.append(tag)
    }

    if (item.category === 'image') {
      const regenTs = regeneratedImages.get(item.rel)
      if (regenTs) {
        const badge = document.createElement('span')
        badge.className = 'lt-image-regen-badge'
        badge.textContent = formatRegenAge(regenTs)
        badge.title = uiText('imageRegenerated', { time: formatRegenAge(regenTs) })
        btn.append(badge)
      }
    }
    if (isDirty) {
      const dot = document.createElement('span')
      dot.className = 'lt-dirty-dot'
      dot.title = uiText('unsavedEdits')
      dot.textContent = '●'
      btn.append(dot)
    }

    btn.addEventListener('click', () => {
      if (item.category === 'image') {
        void openImagePopover(item)
      } else {
        closeImagePopover()
        options.onSelectFile(item)
      }
    })

    row.append(btn)

    const rowActions = document.createElement('div')
    rowActions.className = 'lt-file-row-actions'

    if (options.onOpenInOrcaTab) {
      const tabBtn = document.createElement('button')
      tabBtn.type = 'button'
      tabBtn.className = 'lt-icon-btn lt-file-open-tab'
      tabBtn.title = uiText('openNamedInOrcaTab', { name: item.name })
      tabBtn.setAttribute('aria-label', uiText('openNamedInOrcaTab', { name: item.name }))
      tabBtn.append(createIcon('external'))
      tabBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        options.onOpenInOrcaTab?.(item)
      })
      rowActions.append(tabBtn)
    }

    const moreBtn = document.createElement('button')
    moreBtn.type = 'button'
    moreBtn.className = 'lt-icon-btn lt-file-open-tab'
    moreBtn.title = `${uiText('moreActions')}: ${item.name}`
    moreBtn.setAttribute('aria-label', `${uiText('moreActions')}: ${item.name}`)
    moreBtn.append(createIcon('more'))
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      const rect = moreBtn.getBoundingClientRect()
      openContextMenu(rect.left, rect.bottom + 4, buildFileMenuActions(item))
    })
    rowActions.append(moreBtn)

    row.append(rowActions)
    return row
  }

  function attachDropHandlers(targetEl: HTMLElement, targetFolderRel: string) {
    if (!options.onMoveEntry) return
    targetEl.addEventListener('dragover', (e) => {
      const from = draggingRel || e.dataTransfer?.getData(DRAG_MIME) || ''
      if (!from) return
      const check = computeDropMoveTarget(from, targetFolderRel)
      if (!check.ok) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
      targetEl.classList.add('is-drop-target')
    })
    targetEl.addEventListener('dragleave', (e) => {
      if (!targetEl.contains(e.relatedTarget as Node)) {
        targetEl.classList.remove('is-drop-target')
      }
    })
    targetEl.addEventListener('drop', (e) => {
      e.preventDefault()
      e.stopPropagation()
      targetEl.classList.remove('is-drop-target')
      const from = draggingRel || e.dataTransfer?.getData(DRAG_MIME) || ''
      draggingRel = null
      if (!from) return
      const check = computeDropMoveTarget(from, targetFolderRel)
      if (!check.ok) return
      void Promise.resolve(options.onMoveEntry?.(from, check.toRel)).catch(() => undefined)
    })
  }

  function renderFolderNode(node: FolderTreeNode, depth: number, query: string): HTMLElement {
    const wrap = document.createElement('div')
    wrap.className = 'lt-folder-branch'

    const isCollapsed = collapsedFolders.has(node.rel) && !query

    const row = document.createElement('div')
    row.className = 'lt-file-row lt-folder-row'
    row.dataset.folderRel = node.rel

    if (options.onMoveEntry) {
      row.draggable = true
      row.addEventListener('dragstart', (e) => {
        draggingRel = node.rel
        row.classList.add('is-dragging')
        e.dataTransfer?.setData(DRAG_MIME, node.rel)
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
      })
      row.addEventListener('dragend', () => {
        draggingRel = null
        row.classList.remove('is-dragging')
        listEl.querySelectorAll('.is-drop-target').forEach((el) => el.classList.remove('is-drop-target'))
      })
      attachDropHandlers(row, node.rel)
    }

    row.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      e.stopPropagation()
      openContextMenu(e.clientX, e.clientY, buildFolderMenuActions(node.rel))
    })

    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'lt-file-btn lt-folder-btn'
    btn.style.paddingLeft = `${8 + depth * 12}px`
    btn.setAttribute('aria-expanded', String(!isCollapsed))
    btn.title = node.rel
    btn.append(
      createIcon(isCollapsed ? 'chevronRight' : 'chevronDown', 'lt-icon lt-icon-xs'),
      createIcon(isCollapsed ? 'folder' : 'folderOpen', 'lt-icon lt-icon-sm lt-folder-icon')
    )
    const nameSpan = document.createElement('span')
    nameSpan.className = 'lt-file-rel lt-folder-name'
    nameSpan.textContent = node.name
    const countSpan = document.createElement('span')
    countSpan.className = 'lt-folder-count'
    countSpan.textContent = String(node.fileCount)
    btn.append(nameSpan, countSpan)

    btn.addEventListener('click', () => {
      if (collapsedFolders.has(node.rel)) collapsedFolders.delete(node.rel)
      else collapsedFolders.add(node.rel)
      renderList()
    })

    const rowActions = document.createElement('div')
    rowActions.className = 'lt-file-row-actions'

    const hideBtn = document.createElement('button')
    hideBtn.type = 'button'
    hideBtn.className = 'lt-icon-btn lt-file-open-tab'
    hideBtn.title = `Hide folder "${node.name}"`
    hideBtn.setAttribute('aria-label', `Hide folder ${node.name}`)
    hideBtn.append(createIcon('eyeOff'))
    hideBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      toggleHiddenPath(node.rel)
    })

    const moreBtn = document.createElement('button')
    moreBtn.type = 'button'
    moreBtn.className = 'lt-icon-btn lt-file-open-tab'
    moreBtn.title = `${uiText('moreActions')}: ${node.name}`
    moreBtn.setAttribute('aria-label', `${uiText('moreActions')}: ${node.name}`)
    moreBtn.append(createIcon('more'))
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      const rect = moreBtn.getBoundingClientRect()
      openContextMenu(rect.left, rect.bottom + 4, buildFolderMenuActions(node.rel))
    })

    rowActions.append(hideBtn, moreBtn)
    row.append(btn, rowActions)
    wrap.append(row)

    if (!isCollapsed) {
      const childrenEl = document.createElement('div')
      childrenEl.className = 'lt-folder-children'
      for (const childDir of node.folders) {
        childrenEl.append(renderFolderNode(childDir, depth + 1, query))
      }
      for (const f of node.files) {
        childrenEl.append(renderFileRow(f, { indentPx: 22 + (depth + 1) * 12, draggable: true }))
      }
      if (node.folders.length === 0 && node.files.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'lt-muted lt-folder-empty'
        empty.style.paddingLeft = `${24 + (depth + 1) * 12}px`
        empty.textContent = uiText('emptyFolderLabel')
        childrenEl.append(empty)
      }
      wrap.append(childrenEl)
    }

    return wrap
  }

  function renderHiddenDrawer(hiddenRules: HiddenRuleSummary[], hiddenMatchFiles: ProjectFileEntry[], query: string) {
    if (query) {
      if (hiddenMatchFiles.length === 0) return
      const section = document.createElement('div')
      section.className = 'lt-file-group lt-hidden-group'
      const head = document.createElement('div')
      head.className = 'lt-file-group-header lt-hidden-group-static'
      head.append(createIcon('eyeOff', 'lt-icon lt-icon-xs'), document.createTextNode(`Hidden matches (${hiddenMatchFiles.length})`))
      section.append(head)
      const ul = document.createElement('div')
      ul.className = 'lt-file-items'
      for (const f of hiddenMatchFiles) {
        ul.append(renderFileRow(f, { indentPx: 18, showFolderHint: true, isHiddenMatch: true }))
      }
      section.append(ul)
      listEl.append(section)
      return
    }

    if (hiddenRules.length === 0) return
    const section = document.createElement('div')
    section.className = 'lt-file-group lt-hidden-group'

    const head = document.createElement('button')
    head.type = 'button'
    head.className = 'lt-file-group-header'
    head.setAttribute('aria-expanded', String(hiddenSectionExpanded))
    head.append(
      createIcon(hiddenSectionExpanded ? 'chevronDown' : 'chevronRight'),
      createIcon('eyeOff', 'lt-icon lt-icon-xs'),
      document.createTextNode(`Hidden (${hiddenRules.length})`)
    )
    head.addEventListener('click', () => {
      hiddenSectionExpanded = !hiddenSectionExpanded
      renderList()
    })
    section.append(head)

    if (hiddenSectionExpanded) {
      const ul = document.createElement('div')
      ul.className = 'lt-file-items'
      for (const rule of hiddenRules) {
        const row = document.createElement('div')
        row.className = 'lt-file-row lt-hidden-rule-row'
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'lt-file-btn'
        btn.title = `${rule.path} (${rule.kind === 'dir' ? `${rule.files.length} files hidden` : 'hidden file'})`
        if (rule.kind === 'dir') {
          const isOpen = expandedHiddenRules.has(rule.path)
          btn.append(
            createIcon(isOpen ? 'chevronDown' : 'chevronRight', 'lt-icon lt-icon-xs'),
            createIcon('folder', 'lt-icon lt-icon-sm lt-folder-icon')
          )
          const label = document.createElement('span')
          label.className = 'lt-file-rel'
          label.textContent = `${rule.path}/`
          const count = document.createElement('span')
          count.className = 'lt-folder-count'
          count.textContent = String(rule.files.length)
          btn.append(label, count)
          btn.addEventListener('click', () => {
            if (expandedHiddenRules.has(rule.path)) expandedHiddenRules.delete(rule.path)
            else expandedHiddenRules.add(rule.path)
            renderList()
          })
        } else {
          const label = document.createElement('span')
          label.className = 'lt-file-rel'
          label.textContent = rule.path
          btn.append(label)
          const fileObj = rule.files[0]
          if (fileObj) {
            btn.addEventListener('click', () => {
              if (fileObj.category === 'image') void openImagePopover(fileObj)
              else options.onSelectFile(fileObj)
            })
          }
        }

        const unhideBtn = document.createElement('button')
        unhideBtn.type = 'button'
        unhideBtn.className = 'lt-btn lt-btn-xs lt-unhide-btn'
        unhideBtn.title = `Unhide ${rule.path}`
        unhideBtn.append(createIcon('eye', 'lt-icon lt-icon-xs'), document.createTextNode('Unhide'))
        unhideBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          toggleHiddenPath(rule.path)
        })

        row.append(btn, unhideBtn)
        ul.append(row)

        if (rule.kind === 'dir' && expandedHiddenRules.has(rule.path)) {
          for (const nested of rule.files) {
            ul.append(renderFileRow(nested, { indentPx: 30, isHiddenMatch: true }))
          }
        }
      }
      section.append(ul)
    }

    listEl.append(section)
  }

  function renderList() {
    listEl.replaceChildren()
    syncModeButtons()
    const query = filterInput.value.trim()

    if (files.length === 0 && dirs.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'lt-muted lt-empty-note'
      empty.textContent = uiText('noFilesLoaded')
      listEl.append(empty)
      return
    }

    if (prefs.viewMode === 'folders') {
      const { root: treeRoot, hiddenRules, hiddenMatchFiles } = buildFolderTree(files, dirs, prefs.hiddenPaths, query)
      const hasVisible = treeRoot.folders.length > 0 || treeRoot.files.length > 0

      if (!hasVisible && hiddenMatchFiles.length === 0 && hiddenRules.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'lt-muted lt-empty-note'
        empty.textContent = query ? uiText('noFilesMatchFilter') : uiText('noFilesLoaded')
        listEl.append(empty)
        return
      }

      const rootDrop = document.createElement('div')
      rootDrop.className = 'lt-folder-tree-root'
      attachDropHandlers(rootDrop, '')

      for (const folder of treeRoot.folders) {
        rootDrop.append(renderFolderNode(folder, 0, query))
      }
      for (const file of treeRoot.files) {
        rootDrop.append(renderFileRow(file, { indentPx: 18, draggable: true }))
      }
      if (!hasVisible && !query && hiddenRules.length > 0) {
        const note = document.createElement('div')
        note.className = 'lt-muted lt-empty-note'
        note.textContent = uiText('allFilesHiddenNote')
        rootDrop.append(note)
      }
      listEl.append(rootDrop)
      renderHiddenDrawer(hiddenRules, hiddenMatchFiles, query)
      return
    }

    // Categories mode (Custom Groups + Built-in Categories + Hidden drawer)
    const part = buildCategorizedView(files, dirs, prefs.customGroups, prefs.hiddenPaths, query)
    let renderedAny = false

    // 1. User-defined Custom Groups
    for (const { group, files: groupFiles } of part.customGroups) {
      renderedAny = true
      const groupKey = `custom:${group.id}`
      const isCollapsed = collapsedCategories.has(groupKey) && !query
      const section = document.createElement('div')
      section.className = 'lt-file-group lt-custom-file-group'

      const headRow = document.createElement('div')
      headRow.className = 'lt-file-group-headrow'

      const groupHeader = document.createElement('button')
      groupHeader.type = 'button'
      groupHeader.className = 'lt-file-group-header'
      groupHeader.setAttribute('aria-expanded', String(!isCollapsed))
      groupHeader.append(
        createIcon(isCollapsed ? 'chevronRight' : 'chevronDown'),
        createIcon('tag', 'lt-icon lt-icon-xs'),
        document.createTextNode(`${group.name} (${groupFiles.length})`)
      )
      groupHeader.addEventListener('click', () => {
        if (collapsedCategories.has(groupKey)) collapsedCategories.delete(groupKey)
        else collapsedCategories.add(groupKey)
        renderList()
      })

      const grpMore = document.createElement('button')
      grpMore.type = 'button'
      grpMore.className = 'lt-icon-btn lt-file-open-tab'
      grpMore.title = `Manage category "${group.name}"`
      grpMore.setAttribute('aria-label', `Manage category ${group.name}`)
      grpMore.append(createIcon('more'))
      grpMore.addEventListener('click', (e) => {
        e.stopPropagation()
        const rect = grpMore.getBoundingClientRect()
        openContextMenu(rect.left, rect.bottom + 4, [
          {
            label: 'Rename category…',
            icon: 'suggest',
            onSelect: () =>
              showInlineInput({
                label: 'Rename custom category',
                initialValue: group.name,
                submitLabel: 'Rename',
                onSubmit: (nextName) => renameCustomGroup(group.id, nextName)
              })
          },
          {
            label: 'Delete category',
            icon: 'trash',
            danger: true,
            onSelect: () => deleteCustomGroup(group.id)
          }
        ])
      })

      headRow.append(groupHeader, grpMore)
      section.append(headRow)

      if (!isCollapsed) {
        const ul = document.createElement('div')
        ul.className = 'lt-file-items'
        if (groupFiles.length === 0) {
          const hint = document.createElement('div')
          hint.className = 'lt-muted lt-folder-empty'
          hint.style.paddingLeft = '20px'
          hint.textContent = uiText('customGroupAssignHint')
          ul.append(hint)
        } else {
          for (const item of groupFiles) {
            ul.append(renderFileRow(item, { indentPx: 18, showFolderHint: true }))
          }
        }
        section.append(ul)
      }
      listEl.append(section)
    }

    // 2. Built-in Categories
    for (const group of GROUP_ORDER) {
      const items = part.categories[group.key]
      if (items.length === 0) continue
      renderedAny = true

      const section = document.createElement('div')
      section.className = 'lt-file-group'
      const isCollapsed = collapsedCategories.has(group.key) && !query

      const groupHeader = document.createElement('button')
      groupHeader.type = 'button'
      groupHeader.className = 'lt-file-group-header'
      groupHeader.setAttribute('aria-expanded', String(!isCollapsed))
      groupHeader.append(
        createIcon(isCollapsed ? 'chevronRight' : 'chevronDown'),
        document.createTextNode(`${group.label()} (${items.length})`)
      )
      groupHeader.addEventListener('click', () => {
        if (collapsedCategories.has(group.key)) collapsedCategories.delete(group.key)
        else collapsedCategories.add(group.key)
        renderList()
      })
      section.append(groupHeader)

      if (!isCollapsed) {
        const ul = document.createElement('div')
        ul.className = 'lt-file-items'
        for (const item of items) {
          ul.append(renderFileRow(item, { indentPx: 18, showFolderHint: true }))
        }
        section.append(ul)
      }
      listEl.append(section)
    }

    if (!renderedAny && part.hiddenMatchFiles.length === 0 && part.hiddenRules.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'lt-muted lt-empty-note'
      empty.textContent = query ? uiText('noFilesMatchFilter') : uiText('noFilesLoaded')
      listEl.append(empty)
      return
    }

    renderHiddenDrawer(part.hiddenRules, part.hiddenMatchFiles, query)
  }

  filterInput.addEventListener('input', renderList)

  return {
    element: root,
    setOpen,
    isOpen: () => open,
    setActiveTab,
    getActiveTab: () => activeTab,

    setOutline(entries, currentLine = 0, onJump, opts = {}) {
      outlineEntries = entries
      outlineCurrentLine = currentLine
      if (onJump !== undefined) outlineOnJump = onJump
      if (opts.activeRel !== undefined) outlineActiveRel = opts.activeRel
      if (opts.heatmapByKey !== undefined) outlineHeatmap = normalizeHeatmapMap(opts.heatmapByKey)
      renderOutlineTab()
    },

    setFiles(nextFiles, opts = {}) {
      const nextDir = opts.projectDir ?? currentProjectDir
      if (nextDir !== currentProjectDir) {
        currentProjectDir = nextDir
        prevImageMtimes.clear()
        regeneratedImages.clear()
      }
      for (const f of nextFiles) {
        if (f.category === 'image' && f.mtimeMs > 0) {
          const prev = prevImageMtimes.get(f.rel)
          if (prev !== undefined && f.mtimeMs > prev) {
            regeneratedImages.set(f.rel, f.mtimeMs)
          }
          prevImageMtimes.set(f.rel, f.mtimeMs)
        }
      }
      files = nextFiles
      dirs = opts.dirs ?? []
      isRemoteProject = Boolean(opts.isRemote)
      if (isRemoteProject) {
        title.textContent = uiText('remoteFiles')
        title.title = opts.projectDir ?? ''
      } else {
        title.textContent = uiText('projectFiles')
        title.title = opts.projectDir ?? ''
      }
      renderList()
    },

    setTreePrefs(nextPrefs) {
      if (!nextPrefs || typeof nextPrefs !== 'object') return
      prefs = {
        viewMode: nextPrefs.viewMode === 'folders' ? 'folders' : 'categories',
        hiddenPaths: Array.isArray(nextPrefs.hiddenPaths) ? [...nextPrefs.hiddenPaths] : [],
        customGroups: Array.isArray(nextPrefs.customGroups)
          ? nextPrefs.customGroups.map((g) => ({ ...g, paths: Array.isArray(g.paths) ? [...g.paths] : [] }))
          : []
      }
      syncModeButtons()
      renderList()
    },

    setActiveFile(rel) {
      activeRel = rel
      renderList()
    },

    setDirtyFiles(nextDirty) {
      dirtyRels = new Set(nextDirty)
      saveBtn.disabled = !activeRel || !dirtyRels.has(activeRel)
      renderList()
    },

    setSaveEnabled(enabled) {
      saveBtn.disabled = !enabled
    },

    setPinnedHeatmap(data) {
      pinnedHeatmap = data
      if (data) {
        outlineEntries = data.entries
        if (data.activeRel !== undefined) outlineActiveRel = data.activeRel
        if (data.heatmapByKey !== undefined) outlineHeatmap = normalizeHeatmapMap(data.heatmapByKey)
        renderOutlineTab()
      }
      renderPinnedHeatmap()
    },

    setImageRegenerated(mtimes) {
      const entries = mtimes instanceof Map ? mtimes.entries() : Object.entries(mtimes)
      for (const [rel, ts] of entries) {
        if (ts > 0) {
          regeneratedImages.set(rel, ts)
          prevImageMtimes.set(rel, ts)
        }
      }
      renderList()
    },

    refreshLocale() {
      root.setAttribute('aria-label', uiText('projectFilesAria'))
      primaryTabBar.setAttribute('aria-label', uiText('projectFilesAria'))
      title.textContent = isRemoteProject ? uiText('remoteFiles') : uiText('projectFiles')
      saveBtn.title = uiText('saveFile', { keys: formatShortcut('save') })
      saveBtnText.textContent = uiText('saveBtnLabel')
      refreshBtn.title = uiText('refreshFilesTitle')
      refreshBtn.setAttribute('aria-label', uiText('refreshFiles'))
      closeBtn.title = uiText('hideProjectFiles')
      closeBtn.setAttribute('aria-label', uiText('closeProjectFiles'))
      filesTabLabel.textContent = uiText('filesTab')
      outlineTabLabel.textContent = uiText('outlineTab')
      modeSeg.setAttribute('aria-label', uiText('sidebarViewModeAria'))
      catModeBtn.textContent = uiText('sidebarCategoriesTab')
      catModeBtn.title = uiText('sidebarCategoriesTitle')
      folderModeBtn.textContent = uiText('sidebarFoldersTab')
      folderModeBtn.title = uiText('sidebarFoldersTitle')
      newFileBtn.title = uiText('sidebarNewFile')
      newFileBtn.setAttribute('aria-label', uiText('sidebarNewFile'))
      newFolderBtn.title = uiText('sidebarNewFolder')
      newFolderBtn.setAttribute('aria-label', uiText('sidebarNewFolder'))
      filterInput.placeholder = uiText('filterFilesPlaceholder')
      filterInput.setAttribute('aria-label', uiText('filterFilesAria'))
      renderPinnedHeatmap()
      renderOutlineTab()
      renderList()
    },

    destroy() {
      document.removeEventListener('pointerdown', onGlobalPointerDown)
      document.removeEventListener('keydown', onGlobalKeyDown)
      root.remove()
    }
  }
}
