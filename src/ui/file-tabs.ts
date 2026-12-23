// SPDX-License-Identifier: MIT
// In-house multi-file tab strip for Lumen TeX (primary pinned tab + closable secondary tabs + quick-open '+').
import { uiText } from '../i18n/index'
import type { ProjectFileEntry } from '../protocol'
import { createIcon } from './icons'
import {
  getPortalRoot,
  notifyFloatingPopupOpened,
  positionAnchoredPopup,
  unregisterFloatingPopup
} from './portal'

export interface FileTabsOptions {
  onSelectTab: (rel: string) => void | Promise<void>
  onCloseTab: (rel: string, opts: { saveFirst: boolean; nextActiveRel?: string }) => void | Promise<void>
  onOpenInOrcaTab?: (rel: string) => void | Promise<void>
  onTabsChanged?: (openTabs: string[]) => void
}

export interface FileTabsController {
  element: HTMLElement
  setPrimaryRel(rel: string): void
  setActiveTab(rel: string): void
  ensureTab(rel: string): void
  setOpenTabs(rels: readonly string[]): void
  getOpenTabs(): string[]
  setDirtyFiles(dirtyRels: ReadonlySet<string>): void
  setProjectFiles(files: readonly ProjectFileEntry[]): void
  handleEntryMoved(fromRel: string, toRel: string): void
  handleEntryDeleted(deletedRel: string): void
  closeTab(rel: string, opts?: { forceDiscard?: boolean }): Promise<void>
  refreshLocale(): void
  destroy(): void
}

function normRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
}

function baseNameOf(rel: string): string {
  const n = normRel(rel)
  const i = n.lastIndexOf('/')
  return i >= 0 ? n.slice(i + 1) : n
}

function categoryClassFor(rel: string): string {
  const lower = rel.toLowerCase()
  if (/\.(?:tex|ltx|latex)$/.test(lower)) return 'is-tex'
  if (/\.(?:bib|bst|bbx|cbx)$/.test(lower)) return 'is-bib'
  if (/\.(?:sty|cls|def|clo|cfg)$/.test(lower)) return 'is-style'
  return 'is-other'
}

/** Disambiguates tab labels when multiple open tabs share the same basename. */
export function computeTabDisplayLabels(tabs: readonly string[]): Map<string, string> {
  const byBase = new Map<string, string[]>()
  for (const rel of tabs) {
    const base = baseNameOf(rel)
    const list = byBase.get(base)
    if (list) list.push(rel)
    else byBase.set(base, [rel])
  }
  const labels = new Map<string, string>()
  for (const rel of tabs) {
    const base = baseNameOf(rel)
    const group = byBase.get(base) ?? [rel]
    if (group.length <= 1) {
      labels.set(rel, base)
      continue
    }
    const segs = rel.split('/')
    let label = rel
    for (let depth = 2; depth <= segs.length; depth += 1) {
      const candidate = segs.slice(-depth).join('/')
      const collisions = group.filter((other) => other === rel || other.endsWith(`/${candidate}`) || other === candidate)
      if (collisions.length === 1) {
        label = candidate
        break
      }
    }
    labels.set(rel, label)
  }
  return labels
}

export function createFileTabs(options: FileTabsOptions): FileTabsController {
  const root = document.createElement('div')
  root.className = 'lt-file-tabs'
  root.hidden = true

  const listEl = document.createElement('div')
  listEl.className = 'lt-file-tabs-list'
  listEl.setAttribute('role', 'tablist')
  listEl.setAttribute('aria-label', uiText('fileTabsLabel'))

  const addBtn = document.createElement('button')
  addBtn.type = 'button'
  addBtn.className = 'lt-icon-btn lt-file-tabs-add'
  addBtn.title = uiText('openFileInTab')
  addBtn.setAttribute('aria-label', uiText('openFileInTab'))
  addBtn.setAttribute('aria-haspopup', 'menu')
  addBtn.setAttribute('aria-expanded', 'false')
  addBtn.append(createIcon('plus', 'lt-icon lt-icon-sm'))

  root.append(listEl, addBtn)

  let primaryRel = ''
  let activeRel = ''
  let openTabs: string[] = []
  let dirtyRels = new Set<string>()
  let projectFiles: ProjectFileEntry[] = []
  let destroyed = false

  // Shared single floating popup (quick-open picker, dirty-close confirm, or tab context menu)
  const popupToken = {}
  let activePopupEl: HTMLElement | null = null
  let activePopupAnchor: HTMLElement | null = null

  function closePopup(): void {
    if (!activePopupEl) return
    activePopupEl.remove()
    activePopupEl = null
    if (activePopupAnchor === addBtn) {
      addBtn.setAttribute('aria-expanded', 'false')
    }
    activePopupAnchor = null
    unregisterFloatingPopup(popupToken)
    document.removeEventListener('pointerdown', onOutsidePointerDown, true)
    document.removeEventListener('keydown', onPopupKeyDown, true)
  }

  function onOutsidePointerDown(e: PointerEvent): void {
    const target = e.target as Node | null
    if (!target) return
    if (activePopupEl?.contains(target)) return
    if (activePopupAnchor && activePopupAnchor === addBtn && addBtn.contains(target)) return
    closePopup()
  }

  function onPopupKeyDown(e: KeyboardEvent): void {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      const anchor = activePopupAnchor
      closePopup()
      anchor?.focus?.()
    }
  }

  function mountPopup(popup: HTMLElement, anchor: HTMLElement, align: 'left' | 'right' = 'left'): void {
    closePopup()
    notifyFloatingPopupOpened(popupToken, closePopup)
    activePopupEl = popup
    activePopupAnchor = anchor
    getPortalRoot(anchor).append(popup)
    positionAnchoredPopup(popup, anchor, { align, gap: 4 })
    document.addEventListener('pointerdown', onOutsidePointerDown, true)
    document.addEventListener('keydown', onPopupKeyDown, true)
  }

  function nextTabAfterClosing(rel: string): string {
    const idx = openTabs.indexOf(rel)
    if (idx < 0) return primaryRel
    const right = openTabs[idx + 1]
    if (right) return right
    const left = openTabs[idx - 1]
    if (left) return left
    return primaryRel
  }

  function emitTabsChanged(): void {
    options.onTabsChanged?.([...openTabs])
  }

  function updateVisibility(): void {
    const editableCount = projectFiles.filter((f) => f.editable).length
    const shouldShow = openTabs.length > 1 || (openTabs.length === 1 && editableCount > 1)
    root.hidden = !shouldShow
  }

  function normalizeOpenTabs(rawTabs: readonly string[]): string[] {
    const out: string[] = []
    const seen = new Set<string>()
    if (primaryRel) {
      out.push(primaryRel)
      seen.add(primaryRel)
    }
    for (const r of rawTabs) {
      const clean = normRel(r)
      if (!clean || seen.has(clean)) continue
      seen.add(clean)
      out.push(clean)
    }
    return out
  }

  async function performClose(rel: string, saveFirst: boolean): Promise<void> {
    const clean = normRel(rel)
    if (!clean || clean === primaryRel) return
    const nextActiveRel = activeRel === clean ? nextTabAfterClosing(clean) : undefined
    await options.onCloseTab(clean, { saveFirst, nextActiveRel })
    if (destroyed) return
    // If saveFirst failed (tab remained dirty), keep the tab open so no work is lost
    if (saveFirst && dirtyRels.has(clean)) return
    const idx = openTabs.indexOf(clean)
    if (idx >= 0) {
      openTabs.splice(idx, 1)
      emitTabsChanged()
      render()
    }
  }

  function openDirtyCloseConfirm(rel: string, anchor: HTMLElement): void {
    const popup = document.createElement('div')
    popup.className = 'lt-file-tabs-popover lt-file-tabs-confirm'
    popup.setAttribute('role', 'dialog')
    popup.setAttribute('aria-label', uiText('closeTab'))

    const msg = document.createElement('div')
    msg.className = 'lt-file-tabs-confirm-msg'
    msg.textContent = uiText('unsavedTabPrompt', { file: baseNameOf(rel) })

    const actions = document.createElement('div')
    actions.className = 'lt-file-tabs-confirm-actions'

    const saveBtn = document.createElement('button')
    saveBtn.type = 'button'
    saveBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
    saveBtn.textContent = uiText('saveAndClose')
    saveBtn.addEventListener('click', () => {
      closePopup()
      void performClose(rel, true)
    })

    const discardBtn = document.createElement('button')
    discardBtn.type = 'button'
    discardBtn.className = 'lt-btn lt-btn-sm lt-danger-btn'
    discardBtn.textContent = uiText('discardChanges')
    discardBtn.addEventListener('click', () => {
      closePopup()
      void performClose(rel, false)
    })

    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'lt-btn lt-btn-sm'
    cancelBtn.textContent = uiText('cancel')
    cancelBtn.addEventListener('click', () => closePopup())

    actions.append(cancelBtn, discardBtn, saveBtn)
    popup.append(msg, actions)
    mountPopup(popup, anchor, 'left')
    saveBtn.focus()
  }

  async function requestClose(rel: string, anchor?: HTMLElement, opts?: { forceDiscard?: boolean }): Promise<void> {
    const clean = normRel(rel)
    if (!clean || clean === primaryRel) return
    if (!opts?.forceDiscard && dirtyRels.has(clean)) {
      const targetAnchor = anchor ?? (listEl.querySelector(`.lt-file-tab[data-rel="${CSS.escape(clean)}"]`) as HTMLElement | null) ?? addBtn
      openDirtyCloseConfirm(clean, targetAnchor)
      return
    }
    await performClose(clean, false)
  }

  function openTabContextMenu(rel: string, anchor: HTMLElement): void {
    const clean = normRel(rel)
    const isPrimary = clean === primaryRel
    const otherSecondaries = openTabs.filter((t) => t !== primaryRel && t !== clean)
    const menu = document.createElement('div')
    menu.className = 'lt-file-tabs-popover lt-file-tabs-menu'
    menu.setAttribute('role', 'menu')

    const addItem = (label: string, onClick: () => void, danger = false) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = danger ? 'lt-file-tabs-menu-item is-danger' : 'lt-file-tabs-menu-item'
      btn.setAttribute('role', 'menuitem')
      btn.textContent = label
      btn.addEventListener('click', () => {
        closePopup()
        onClick()
      })
      menu.append(btn)
    }

    if (!isPrimary) {
      addItem(uiText('closeTab'), () => {
        void requestClose(clean, anchor)
      })
    }
    if (otherSecondaries.length > 0) {
      addItem(uiText('closeOtherTabs'), () => {
        void (async () => {
          for (const other of otherSecondaries) {
            if (dirtyRels.has(other)) continue
            await performClose(other, false)
          }
          // If any dirty other tab remains, focus prompt on the first one
          const firstDirty = otherSecondaries.find((o) => openTabs.includes(o) && dirtyRels.has(o))
          if (firstDirty) {
            void requestClose(firstDirty)
          }
        })()
      })
    }
    if (!isPrimary && options.onOpenInOrcaTab) {
      addItem(uiText('openInOrcaTab'), () => {
        void options.onOpenInOrcaTab?.(clean)
      })
    }
    if (menu.childElementCount === 0) return
    mountPopup(menu, anchor, 'left')
  }

  function openQuickOpenPopover(): void {
    if (activePopupEl && activePopupAnchor === addBtn) {
      closePopup()
      return
    }
    const editable = projectFiles.filter((f) => f.editable)
    const popup = document.createElement('div')
    popup.className = 'lt-file-tabs-popover lt-file-tabs-picker'
    popup.setAttribute('role', 'menu')
    popup.setAttribute('aria-label', uiText('openFileInTab'))

    const listWrap = document.createElement('div')
    listWrap.className = 'lt-file-tabs-picker-list'

    const openSet = new Set(openTabs)
    let filterQuery = ''
    let filterInput: HTMLInputElement | null = null

    const renderPickerRows = () => {
      listWrap.textContent = ''
      const q = filterQuery.trim().toLowerCase()
      const matches = editable.filter((f) => !q || f.rel.toLowerCase().includes(q) || f.name.toLowerCase().includes(q))
      if (matches.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'lt-file-tabs-picker-empty lt-muted'
        empty.textContent = uiText('noOtherProjectFiles')
        listWrap.append(empty)
        return
      }
      // Show unopened files first, then already-open tabs
      matches.sort((a, b) => Number(openSet.has(normRel(a.rel))) - Number(openSet.has(normRel(b.rel))))
      for (const f of matches) {
        const rel = normRel(f.rel)
        const isOpen = openSet.has(rel)
        const row = document.createElement('button')
        row.type = 'button'
        row.className = 'lt-file-tabs-picker-item'
        row.setAttribute('role', 'menuitem')
        row.title = rel

        const dot = document.createElement('span')
        dot.className = `lt-file-tab-kind ${categoryClassFor(rel)}`
        dot.setAttribute('aria-hidden', 'true')

        const nameEl = document.createElement('span')
        nameEl.className = 'lt-file-tabs-picker-path'
        nameEl.textContent = rel

        row.append(dot, nameEl)
        if (isOpen) {
          const badge = document.createElement('span')
          badge.className = 'lt-file-tabs-picker-badge'
          badge.textContent = uiText('tabAlreadyOpen')
          row.append(badge)
        }
        row.addEventListener('click', () => {
          closePopup()
          void options.onSelectTab(rel)
        })
        listWrap.append(row)
      }
    }

    if (editable.length >= 6) {
      filterInput = document.createElement('input')
      filterInput.type = 'search'
      filterInput.className = 'lt-input lt-file-tabs-picker-search'
      filterInput.placeholder = uiText('openFileInTab')
      filterInput.addEventListener('input', () => {
        filterQuery = filterInput!.value
        renderPickerRows()
      })
      filterInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          const first = listWrap.querySelector<HTMLButtonElement>('.lt-file-tabs-picker-item')
          first?.click()
        }
      })
      popup.append(filterInput)
    }

    renderPickerRows()
    popup.append(listWrap)
    addBtn.setAttribute('aria-expanded', 'true')
    mountPopup(popup, addBtn, 'right')
    if (filterInput) filterInput.focus()
    else listWrap.querySelector<HTMLButtonElement>('.lt-file-tabs-picker-item')?.focus()
  }

  addBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    openQuickOpenPopover()
  })

  listEl.addEventListener(
    'wheel',
    (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && listEl.scrollWidth > listEl.clientWidth) {
        listEl.scrollLeft += e.deltaY
        e.preventDefault()
      }
    },
    { passive: false }
  )

  function render(): void {
    updateVisibility()
    listEl.textContent = ''
    if (openTabs.length === 0) return
    const labels = computeTabDisplayLabels(openTabs)

    for (let i = 0; i < openTabs.length; i += 1) {
      const rel = openTabs[i]
      const isPrimary = rel === primaryRel
      const isActive = rel === activeRel
      const isDirty = !isPrimary && dirtyRels.has(rel)

      const tab = document.createElement('div')
      tab.className = [
        'lt-file-tab',
        categoryClassFor(rel),
        isPrimary ? 'is-primary' : '',
        isActive ? 'is-active' : '',
        isDirty ? 'is-dirty' : ''
      ]
        .filter(Boolean)
        .join(' ')
      tab.setAttribute('role', 'tab')
      tab.setAttribute('aria-selected', isActive ? 'true' : 'false')
      tab.tabIndex = isActive ? 0 : -1
      tab.dataset.rel = rel
      tab.title = isDirty ? `${rel} — ${uiText('unsavedChanges')}` : rel

      const kindDot = document.createElement('span')
      kindDot.className = `lt-file-tab-kind ${categoryClassFor(rel)}`
      kindDot.setAttribute('aria-hidden', 'true')

      const labelEl = document.createElement('span')
      labelEl.className = 'lt-file-tab-label'
      labelEl.textContent = labels.get(rel) ?? baseNameOf(rel)

      tab.append(kindDot, labelEl)

      if (isDirty) {
        const dirtyDot = document.createElement('span')
        dirtyDot.className = 'lt-file-tab-dirty'
        dirtyDot.title = uiText('unsavedChanges')
        dirtyDot.setAttribute('aria-label', uiText('unsavedChanges'))
        dirtyDot.textContent = '●'
        tab.append(dirtyDot)
      }

      if (!isPrimary) {
        const closeBtn = document.createElement('button')
        closeBtn.type = 'button'
        closeBtn.className = 'lt-file-tab-close'
        closeBtn.tabIndex = -1
        closeBtn.title = uiText('closeTab')
        closeBtn.setAttribute('aria-label', `${uiText('closeTab')}: ${baseNameOf(rel)}`)
        closeBtn.append(createIcon('close', 'lt-icon lt-icon-xs'))
        closeBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          void requestClose(rel, tab)
        })
        tab.append(closeBtn)
      }

      tab.addEventListener('click', () => {
        if (rel !== activeRel) void options.onSelectTab(rel)
      })
      tab.addEventListener('auxclick', (e) => {
        if (e.button === 1 && !isPrimary) {
          e.preventDefault()
          void requestClose(rel, tab)
        }
      })
      tab.addEventListener('contextmenu', (e) => {
        e.preventDefault()
        openTabContextMenu(rel, tab)
      })
      tab.addEventListener('keydown', (e) => {
        const tabEls = Array.from(listEl.querySelectorAll<HTMLElement>('.lt-file-tab'))
        const idx = tabEls.indexOf(tab)
        if (idx < 0) return
        if (e.key === 'ArrowRight') {
          e.preventDefault()
          tabEls[(idx + 1) % tabEls.length]?.focus()
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault()
          tabEls[(idx - 1 + tabEls.length) % tabEls.length]?.focus()
        } else if (e.key === 'Home') {
          e.preventDefault()
          tabEls[0]?.focus()
        } else if (e.key === 'End') {
          e.preventDefault()
          tabEls[tabEls.length - 1]?.focus()
        } else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          if (rel !== activeRel) void options.onSelectTab(rel)
        } else if ((e.key === 'Delete' || e.key === 'Backspace') && !isPrimary) {
          e.preventDefault()
          void requestClose(rel, tab)
        }
      })

      listEl.append(tab)
      if (isActive) {
        tab.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
      }
    }
  }

  return {
    element: root,
    setPrimaryRel(rel) {
      const clean = normRel(rel)
      if (!clean) return
      primaryRel = clean
      if (!activeRel) activeRel = clean
      openTabs = normalizeOpenTabs(openTabs)
      render()
    },
    setActiveTab(rel) {
      const clean = normRel(rel)
      if (!clean) return
      activeRel = clean
      const had = openTabs.includes(clean)
      if (!had) {
        openTabs = normalizeOpenTabs([...openTabs, clean])
        emitTabsChanged()
      }
      render()
    },
    ensureTab(rel) {
      const clean = normRel(rel)
      if (!clean || openTabs.includes(clean)) return
      openTabs = normalizeOpenTabs([...openTabs, clean])
      emitTabsChanged()
      render()
    },
    setOpenTabs(rels) {
      openTabs = normalizeOpenTabs(rels)
      if (activeRel && !openTabs.includes(activeRel)) {
        openTabs.push(activeRel)
      }
      render()
    },
    getOpenTabs() {
      return [...openTabs]
    },
    setDirtyFiles(nextDirty) {
      dirtyRels = new Set(Array.from(nextDirty, normRel))
      // Ensure any dirty secondary file is visible as a tab so unsaved work is never hidden
      let added = false
      for (const rel of dirtyRels) {
        if (rel && rel !== primaryRel && !openTabs.includes(rel)) {
          openTabs.push(rel)
          added = true
        }
      }
      if (added) emitTabsChanged()
      render()
    },
    setProjectFiles(files) {
      projectFiles = [...files]
      updateVisibility()
    },
    handleEntryMoved(fromRel, toRel) {
      const cleanFrom = normRel(fromRel)
      const cleanTo = normRel(toRel)
      if (!cleanFrom || !cleanTo || cleanFrom === cleanTo) return
      const remap = (p: string) =>
        p === cleanFrom ? cleanTo : p.startsWith(`${cleanFrom}/`) ? `${cleanTo}${p.slice(cleanFrom.length)}` : p
      let changed = false
      openTabs = normalizeOpenTabs(
        openTabs.map((t) => {
          const next = remap(t)
          if (next !== t) changed = true
          return next
        })
      )
      const nextActive = remap(activeRel)
      if (nextActive !== activeRel) {
        activeRel = nextActive
        changed = true
      }
      if (changed) {
        emitTabsChanged()
        render()
      }
    },
    handleEntryDeleted(deletedRel) {
      const clean = normRel(deletedRel)
      if (!clean) return
      const matches = (p: string) => p === clean || p.startsWith(`${clean}/`)
      const prevLen = openTabs.length
      openTabs = openTabs.filter((t) => t === primaryRel || !matches(t))
      if (matches(activeRel) && activeRel !== primaryRel) {
        activeRel = primaryRel
      }
      if (openTabs.length !== prevLen) {
        emitTabsChanged()
        render()
      }
    },
    async closeTab(rel, opts) {
      await requestClose(rel, undefined, opts)
    },
    refreshLocale() {
      listEl.setAttribute('aria-label', uiText('fileTabsLabel'))
      addBtn.title = uiText('openFileInTab')
      addBtn.setAttribute('aria-label', uiText('openFileInTab'))
      render()
    },
    destroy() {
      destroyed = true
      closePopup()
      root.remove()
    }
  }
}
