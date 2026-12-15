// Collapsible project file sidebar for Lumen TeX:
// groups .tex, .bib, Styles/Classes, Figures/Images, and Other files,
// shows active & dirty indicators, explicit Save button, image regenerated mtime badges,
// inline image preview popover with "Insert \includegraphics" and "Open in Orca Tab",
// and a collapsible/pinnable Section Heatmap container.
import { uiText } from '../i18n/index'
import type { FileCategory, OutlineEntry, ProjectFileEntry } from '../protocol'
import { formatShortcut } from '../shortcuts'
import { createIcon } from './icons'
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
}

export interface FileSidebarController {
  element: HTMLElement
  setOpen(open: boolean): void
  isOpen(): boolean
  setFiles(files: ProjectFileEntry[], opts?: { projectDir?: string; isRemote?: boolean }): void
  setActiveFile(rel: string | null): void
  setDirtyFiles(dirtyRels: ReadonlySet<string>): void
  setSaveEnabled(enabled: boolean): void
  setPinnedHeatmap(data: PinnedHeatmapData | null): void
  setImageRegenerated(mtimes: ReadonlyMap<string, number> | Record<string, number>): void
  destroy(): void
}

const GROUP_ORDER: Array<{ key: FileCategory; label: () => string }> = [
  { key: 'tex', label: () => uiText('fileCategoryTex') },
  { key: 'bib', label: () => uiText('fileCategoryBib') },
  { key: 'style', label: () => uiText('fileCategoryStyle') },
  { key: 'image', label: () => uiText('fileCategoryImage') },
  { key: 'other', label: () => uiText('fileCategoryOther') }
]

const formatSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatRegenAge(ts: number, now = Date.now()): string {
  const sec = Math.max(0, Math.floor((now - ts) / 1000))
  if (sec < 30) return 'just now'
  if (sec < 60) return `${sec}s ago`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}h ago`
  return `${Math.floor(hr / 24)}d ago`
}

function normalizeHeatmapMap(
  input?: ReadonlyMap<string, OutlineHeatmapMeta> | Record<string, OutlineHeatmapMeta>
): Map<string, OutlineHeatmapMeta> {
  if (!input) return new Map()
  if (input instanceof Map) return new Map(input)
  return new Map(Object.entries(input))
}

export function createFileSidebar(options: FileSidebarOptions): FileSidebarController {
  const root = document.createElement('aside')
  root.className = 'lt-file-sidebar'
  root.setAttribute('aria-label', 'Project files')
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
  saveBtn.append(createIcon('save'), document.createTextNode(uiText('saveBtnLabel')))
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

  root.append(header, heatmapContainer, filterRow, listEl, imagePopover)

  let open = false
  let files: ProjectFileEntry[] = []
  let activeRel: string | null = null
  let dirtyRels = new Set<string>()
  const collapsedGroups = new Set<FileCategory>()
  let previewGeneration = 0
  let currentProjectDir = ''
  const prevImageMtimes = new Map<string, number>()
  const regeneratedImages = new Map<string, number>()
  let pinnedHeatmap: PinnedHeatmapData | null = null
  let heatmapCollapsed = false

  function setOpen(next: boolean) {
    open = next
    root.hidden = !next
    if (!next) imagePopover.hidden = true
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

      btn.title = `${item.rel ?? item.file}, line ${item.line}`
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
      popHead.after(regenEl)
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

  function renderList() {
    listEl.replaceChildren()
    const query = filterInput.value.trim().toLowerCase()
    const filtered = query
      ? files.filter((f) => f.rel.toLowerCase().includes(query) || f.name.toLowerCase().includes(query))
      : files

    if (filtered.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'lt-muted lt-empty-note'
      empty.textContent = files.length === 0 ? uiText('noFilesLoaded') : uiText('noFilesMatchFilter')
      listEl.append(empty)
      return
    }

    for (const group of GROUP_ORDER) {
      const items = filtered.filter((f) => f.category === group.key)
      if (items.length === 0) continue

      const section = document.createElement('div')
      section.className = 'lt-file-group'
      const isCollapsed = collapsedGroups.has(group.key) && !query

      const groupHeader = document.createElement('button')
      groupHeader.type = 'button'
      groupHeader.className = 'lt-file-group-header'
      groupHeader.setAttribute('aria-expanded', String(!isCollapsed))
      groupHeader.append(
        createIcon(isCollapsed ? 'chevronRight' : 'chevronDown'),
        document.createTextNode(`${group.label()} (${items.length})`)
      )
      groupHeader.addEventListener('click', () => {
        if (collapsedGroups.has(group.key)) collapsedGroups.delete(group.key)
        else collapsedGroups.add(group.key)
        renderList()
      })
      section.append(groupHeader)

      if (!isCollapsed) {
        const ul = document.createElement('div')
        ul.className = 'lt-file-items'
        for (const item of items) {
          const isActive = activeRel === item.rel
          const isDirty = dirtyRels.has(item.rel)

          const row = document.createElement('div')
          row.className = 'lt-file-row'
          if (isActive) row.classList.add('is-active')
          if (isDirty) row.classList.add('is-dirty')

          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = 'lt-file-btn'
          btn.title = `${item.rel} (${formatSize(item.size)})`

          const nameSpan = document.createElement('span')
          nameSpan.className = 'lt-file-rel'
          nameSpan.textContent = item.rel

          btn.append(nameSpan)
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
            row.append(tabBtn)
          }

          ul.append(row)
        }
        section.append(ul)
      }
      listEl.append(section)
    }
  }

  filterInput.addEventListener('input', renderList)

  return {
    element: root,
    setOpen,
    isOpen: () => open,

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
      if (opts.isRemote) {
        title.textContent = uiText('remoteFiles')
        title.title = opts.projectDir ?? ''
      } else {
        title.textContent = uiText('projectFiles')
        title.title = opts.projectDir ?? ''
      }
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

    destroy() {
      root.remove()
    }
  }
}
