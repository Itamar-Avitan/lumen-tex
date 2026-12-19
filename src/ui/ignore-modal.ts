// Clean Ignore Manager dialog: Shared (.gitignore), Local only (.git/info/exclude), and Overleaf only (.overleafignore).
import { uiText } from '../i18n/index'
import { IGNORE_PRESETS, type IgnoreScope } from '../ignore-rules'
import type { CollabStatus, IgnoreManagerState } from '../protocol'
import { mountDialogFocusTrap } from './dialog-trap'
import { createIcon } from './icons'

export interface IgnoreModalOptions {
  onLoadState: () => Promise<IgnoreManagerState>
  onSaveScope: (params: {
    scope: IgnoreScope
    enabledPresetIds: string[]
    customPatterns: string[]
  }) => Promise<{ ok: boolean; message?: string; state: IgnoreManagerState; status: CollabStatus }>
  onUntrackPaths: (paths: string[]) => Promise<{
    ok: boolean
    message?: string
    state: IgnoreManagerState
    status: CollabStatus
  }>
  onDone?: () => Promise<void> | void
}

export interface IgnoreModalController {
  open(opts?: { initialScope?: IgnoreScope; addPattern?: string }): Promise<void>
  close(): void
  isOpen(): boolean
  refreshLocale?(): void
  destroy(): void
}

const SCOPE_META: Record<
  IgnoreScope,
  { tabLabel: string; fileName: string; description: string }
> = {
  gitignore: {
    tabLabel: 'Shared (.gitignore)',
    fileName: '.gitignore',
    description: 'Ignored everywhere — local Git, GitHub, and Overleaf. Committed in .gitignore so collaborators share the same clean rules.'
  },
  local: {
    tabLabel: 'Local only',
    fileName: '.git/info/exclude',
    description: 'Ignored only on this machine. Never modifies .gitignore or creates commits.'
  },
  overleaf: {
    tabLabel: 'Overleaf only',
    fileName: '.overleafignore',
    description:
      'Stays tracked on GitHub / origin, but is automatically stripped out whenever you push to Overleaf — and kept safe when pulling Overleaf edits back.'
  }
}

export function createIgnoreModal(options: IgnoreModalOptions): IgnoreModalController {
  const backdrop = document.createElement('div')
  backdrop.className = 'lt-wizard-backdrop'
  backdrop.hidden = true

  const dialog = document.createElement('div')
  dialog.className = 'lt-wizard-dialog lt-ignore-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', uiText('ignoreModalTitle'))

  const header = document.createElement('div')
  header.className = 'lt-drawer-header'
  const titleEl = document.createElement('span')
  titleEl.className = 'lt-drawer-title'
  titleEl.textContent = uiText('ignoreModalTitle')
  const spacer = document.createElement('span')
  spacer.className = 'lt-spacer'
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'lt-icon-btn'
  closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: uiText('ignoreModalTitle') }))
  closeBtn.title = uiText('closeLabel')
  closeBtn.append(createIcon('close'))
  closeBtn.addEventListener('click', () => close())
  header.append(titleEl, spacer, closeBtn)

  const statusLine = document.createElement('div')
  statusLine.className = 'lt-inline-status'
  statusLine.hidden = true

  const body = document.createElement('div')
  body.className = 'lt-wizard-body lt-ignore-body'

  const footer = document.createElement('div')
  footer.className = 'lt-merge-footer'

  dialog.append(header, statusLine, body, footer)
  backdrop.append(dialog)

  let openState = false
  let busy = false
  let state: IgnoreManagerState | null = null
  let activeScope: IgnoreScope = 'gitignore'
  let searchQuery = ''
  let focusTrap: ReturnType<typeof mountDialogFocusTrap> | null = null
  const draftPresets: Record<IgnoreScope, Set<string>> = {
    gitignore: new Set(),
    local: new Set(),
    overleaf: new Set()
  }
  const draftCustom: Record<IgnoreScope, string[]> = {
    gitignore: [],
    local: [],
    overleaf: []
  }
  const dirtyScopes = new Set<IgnoreScope>()

  function setStatus(text: string | null, tone: 'idle' | 'running' | 'ready' | 'failed' = 'idle'): void {
    if (!text) {
      statusLine.hidden = true
      statusLine.textContent = ''
      return
    }
    statusLine.hidden = false
    statusLine.className = `lt-inline-status is-${tone}`
    statusLine.textContent = text
  }

  function hydrateDraftsFromState(st: IgnoreManagerState, onlyClean = false): void {
    for (const sc of ['gitignore', 'local', 'overleaf'] as IgnoreScope[]) {
      if (onlyClean && dirtyScopes.has(sc)) continue
      draftPresets[sc] = new Set(st.scopes[sc].enabledPresetIds)
      draftCustom[sc] = [...st.scopes[sc].customPatterns]
      dirtyScopes.delete(sc)
    }
  }

  function hasCustomRule(scope: IgnoreScope, rule: string): boolean {
    const norm = rule.replace(/^\/+/, '')
    return draftCustom[scope].some((r) => r.replace(/^\/+/, '') === norm)
  }

  function toggleCustomRule(scope: IgnoreScope, rule: string): void {
    const norm = rule.replace(/^\/+/, '')
    const idx = draftCustom[scope].findIndex((r) => r.replace(/^\/+/, '') === norm)
    if (idx >= 0) {
      draftCustom[scope].splice(idx, 1)
    } else {
      draftCustom[scope].push(rule)
    }
    dirtyScopes.add(scope)
  }

  function render(): void {
    body.replaceChildren()
    footer.replaceChildren()

    if (!state) {
      const loading = document.createElement('div')
      loading.className = 'lt-muted'
      loading.textContent = uiText('ignoreLoading')
      body.append(loading)
      return
    }

    if (!state.isGitRepo) {
      const msg = document.createElement('div')
      msg.className = 'lt-merge-callout'
      msg.textContent = uiText('ignoreInitGitPrompt')
      body.append(msg)
      const okBtn = document.createElement('button')
      okBtn.type = 'button'
      okBtn.className = 'lt-btn lt-btn-sm'
      okBtn.textContent = uiText('closeLabel')
      okBtn.addEventListener('click', () => close())
      footer.append(okBtn)
      return
    }

    // Scope selector tabs
    const tabs = document.createElement('div')
    tabs.className = 'lt-ignore-tabs'
    for (const sc of ['gitignore', 'local', 'overleaf'] as IgnoreScope[]) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = activeScope === sc ? 'lt-seg-btn is-active' : 'lt-seg-btn'
      const count = draftPresets[sc].size + draftCustom[sc].length
      btn.textContent = count > 0 ? `${SCOPE_META[sc].tabLabel} (${count})` : SCOPE_META[sc].tabLabel
      btn.addEventListener('click', () => {
        activeScope = sc
        render()
      })
      tabs.append(btn)
    }
    body.append(tabs)

    const meta = SCOPE_META[activeScope]
    const desc = document.createElement('div')
    desc.className = 'lt-ignore-scope-desc lt-muted'
    desc.textContent = `${meta.fileName} — ${meta.description}`
    body.append(desc)

    const scopeState = state.scopes[activeScope]

    // Tracked files callout
    if (activeScope !== 'overleaf' && scopeState.stillTrackedFiles.length > 0) {
      const warn = document.createElement('div')
      warn.className = 'lt-merge-callout is-warn'
      const wTitle = document.createElement('div')
      wTitle.className = 'lt-merge-callout-title'
      wTitle.textContent = `${scopeState.stillTrackedFiles.length} ignored file(s) are still tracked in Git`
      const wDesc = document.createElement('div')
      wDesc.className = 'lt-merge-callout-desc'
      const previewList = scopeState.stillTrackedFiles.slice(0, 6).join(', ')
      wDesc.textContent = `${previewList}${scopeState.stillTrackedFiles.length > 6 ? `, +${scopeState.stillTrackedFiles.length - 6} more` : ''}. Git keeps pushing already-committed files until you stop tracking them (files stay on disk).`
      const untrackBtn = document.createElement('button')
      untrackBtn.type = 'button'
      untrackBtn.className = 'lt-btn lt-btn-sm'
      untrackBtn.textContent = uiText('ignoreUntrackBtn')
      untrackBtn.disabled = busy
      untrackBtn.addEventListener('click', () => void handleUntrack(scopeState.stillTrackedFiles))
      warn.append(wTitle, wDesc, untrackBtn)
      body.append(warn)
    } else if (activeScope === 'overleaf' && scopeState.excludedTrackedFiles.length > 0) {
      const info = document.createElement('div')
      info.className = 'lt-merge-callout'
      const previewList = scopeState.excludedTrackedFiles.slice(0, 6).join(', ')
      info.textContent = `${scopeState.excludedTrackedFiles.length} tracked file(s) will stay on GitHub and be excluded from Overleaf pushes: ${previewList}${scopeState.excludedTrackedFiles.length > 6 ? `, +${scopeState.excludedTrackedFiles.length - 6} more` : ''}.`
      body.append(info)
    }

    // 1. Classic Presets
    const presetHdr = document.createElement('div')
    presetHdr.className = 'lt-collab-sec-title'
    presetHdr.textContent = uiText('ignorePresetsHeading')
    body.append(presetHdr)

    const presetGrid = document.createElement('div')
    presetGrid.className = 'lt-ignore-preset-grid'
    for (const preset of IGNORE_PRESETS) {
      const card = document.createElement('label')
      const checked = draftPresets[activeScope].has(preset.id)
      card.className = checked ? 'lt-ignore-preset-card is-checked' : 'lt-ignore-preset-card'

      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = checked
      cb.disabled = busy
      cb.addEventListener('change', () => {
        if (cb.checked) draftPresets[activeScope].add(preset.id)
        else draftPresets[activeScope].delete(preset.id)
        dirtyScopes.add(activeScope)
        render()
      })

      const textCol = document.createElement('div')
      textCol.className = 'lt-ignore-preset-text'
      const topRow = document.createElement('div')
      topRow.className = 'lt-ignore-preset-top'
      const nameEl = document.createElement('span')
      nameEl.className = 'lt-ignore-preset-name'
      nameEl.textContent = preset.label
      topRow.append(nameEl)
      if (preset.recommendedFor.includes(activeScope)) {
        const rec = document.createElement('span')
        rec.className = 'lt-badge lt-badge-accent'
        rec.textContent = uiText('ignoreRecommended')
        topRow.append(rec)
      }
      const descEl = document.createElement('div')
      descEl.className = 'lt-muted lt-ignore-preset-desc'
      descEl.textContent = preset.description
      textCol.append(topRow, descEl)
      card.append(cb, textCol)
      presetGrid.append(card)
    }
    body.append(presetGrid)

    // 2. Specific files & folders picker
    const pickerHdrRow = document.createElement('div')
    pickerHdrRow.className = 'lt-row-between'
    const pickerHdr = document.createElement('div')
    pickerHdr.className = 'lt-collab-sec-title'
    pickerHdr.textContent = uiText('ignorePickerHeading')
    const filterInput = document.createElement('input')
    filterInput.type = 'text'
    filterInput.className = 'lt-input lt-ignore-filter'
    filterInput.placeholder = uiText('filterFilesPlaceholder')
    filterInput.value = searchQuery
    filterInput.addEventListener('input', () => {
      searchQuery = filterInput.value
      renderFileList()
    })
    pickerHdrRow.append(pickerHdr, filterInput)
    body.append(pickerHdrRow)

    const fileListEl = document.createElement('div')
    fileListEl.className = 'lt-ignore-file-list'

    const renderFileList = () => {
      fileListEl.replaceChildren()
      if (!state) return
      const q = searchQuery.trim().toLowerCase()
      const filtered = state.entries
        .filter((e) => !q || e.path.toLowerCase().includes(q))
        .slice(0, 80)

      if (filtered.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'lt-muted lt-ignore-empty'
        empty.textContent = q ? uiText('noFilesMatchFilter') : uiText('noProjectFiles')
        fileListEl.append(empty)
        return
      }

      for (const entry of filtered) {
        const row = document.createElement('label')
        const selected = hasCustomRule(activeScope, entry.path)
        row.className = selected ? 'lt-ignore-file-row is-checked' : 'lt-ignore-file-row'
        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.checked = selected
        cb.disabled = busy
        cb.addEventListener('change', () => {
          toggleCustomRule(activeScope, entry.path)
          render()
        })
        const pSpan = document.createElement('span')
        pSpan.className = 'lt-ignore-file-path'
        pSpan.textContent = entry.path

        const tags = document.createElement('span')
        tags.className = 'lt-ignore-file-tags'
        if (entry.isDir) {
          const b = document.createElement('span')
          b.className = 'lt-badge'
          b.textContent = uiText('ignoreBadgeFolder')
          tags.append(b)
        }
        if (entry.uncommitted) {
          const b = document.createElement('span')
          b.className = 'lt-badge lt-badge-warning'
          b.textContent = uiText('ignoreBadgeModified')
          tags.append(b)
        } else if (entry.tracked) {
          const b = document.createElement('span')
          b.className = 'lt-badge lt-badge-muted'
          b.textContent = uiText('ignoreBadgeTracked')
          tags.append(b)
        }

        row.append(cb, pSpan, tags)
        fileListEl.append(row)
      }
    }
    renderFileList()
    body.append(fileListEl)

    // 3. Custom patterns
    const customHdr = document.createElement('div')
    customHdr.className = 'lt-collab-sec-title'
    customHdr.textContent = `Custom rules in ${meta.fileName}`
    body.append(customHdr)

    const chipWrap = document.createElement('div')
    chipWrap.className = 'lt-ignore-chips'
    if (draftCustom[activeScope].length === 0) {
      const empty = document.createElement('span')
      empty.className = 'lt-muted'
      empty.style.fontSize = '12px'
      empty.textContent = uiText('ignoreNoCustomRules')
      chipWrap.append(empty)
    } else {
      for (const rule of draftCustom[activeScope]) {
        const chip = document.createElement('span')
        chip.className = 'lt-ignore-chip'
        const lbl = document.createElement('span')
        lbl.textContent = rule
        const rm = document.createElement('button')
        rm.type = 'button'
        rm.className = 'lt-ignore-chip-rm'
        rm.setAttribute('aria-label', `Remove ${rule}`)
        rm.textContent = '×'
        rm.disabled = busy
        rm.addEventListener('click', () => {
          toggleCustomRule(activeScope, rule)
          render()
        })
        chip.append(lbl, rm)
        chipWrap.append(chip)
      }
    }
    body.append(chipWrap)

    const addRow = document.createElement('div')
    addRow.className = 'lt-row-gap'
    const customInput = document.createElement('input')
    customInput.type = 'text'
    customInput.className = 'lt-input'
    customInput.placeholder = uiText('ignoreCustomPlaceholder')
    const addBtn = document.createElement('button')
    addBtn.type = 'button'
    addBtn.className = 'lt-btn lt-btn-sm'
    addBtn.textContent = uiText('ignoreAddBtn')
    const commitAdd = () => {
      const val = customInput.value.trim()
      if (!val || val.startsWith('#')) return
      if (!hasCustomRule(activeScope, val)) {
        draftCustom[activeScope].push(val)
        dirtyScopes.add(activeScope)
      }
      customInput.value = ''
      render()
    }
    addBtn.addEventListener('click', commitAdd)
    customInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        commitAdd()
      }
    })
    addRow.append(customInput, addBtn)
    body.append(addRow)

    // Footer
    const cancelBtn = document.createElement('button')
    cancelBtn.type = 'button'
    cancelBtn.className = 'lt-btn lt-btn-sm'
    cancelBtn.textContent = uiText('closeLabel')
    cancelBtn.disabled = busy
    cancelBtn.addEventListener('click', () => close())

    const dirtyNote = document.createElement('span')
    dirtyNote.className = 'lt-muted lt-merge-progress'
    dirtyNote.textContent = dirtyScopes.has(activeScope)
      ? `Unsaved changes to ${meta.fileName}`
      : `${meta.fileName} is saved`

    const saveBtn = document.createElement('button')
    saveBtn.type = 'button'
    saveBtn.className = 'lt-btn lt-btn-sm lt-primary-btn'
    saveBtn.textContent = `Save ${meta.fileName}`
    saveBtn.disabled = busy || !dirtyScopes.has(activeScope)
    saveBtn.addEventListener('click', () => void handleSave())

    footer.append(cancelBtn, dirtyNote, saveBtn)
  }

  async function handleSave(): Promise<void> {
    if (busy || !state) return
    busy = true
    const scopeToSave = activeScope
    setStatus(`Saving ${SCOPE_META[scopeToSave].fileName}…`, 'running')
    render()
    try {
      const res = await options.onSaveScope({
        scope: scopeToSave,
        enabledPresetIds: [...draftPresets[scopeToSave]],
        customPatterns: [...draftCustom[scopeToSave]]
      })
      state = res.state
      dirtyScopes.delete(scopeToSave)
      hydrateDraftsFromState(res.state, true)
      if (res.ok) {
        setStatus(`Saved ${SCOPE_META[scopeToSave].fileName}.`, 'ready')
        await options.onDone?.()
      } else {
        setStatus(res.message || 'Failed to save ignore rules.', 'failed')
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Failed to save ignore rules.', 'failed')
    } finally {
      busy = false
      if (openState) render()
    }
  }

  async function handleUntrack(paths: string[]): Promise<void> {
    if (busy || paths.length === 0) return
    busy = true
    setStatus(`Untracking ${paths.length} file(s) from Git…`, 'running')
    render()
    try {
      const res = await options.onUntrackPaths(paths)
      state = res.state
      hydrateDraftsFromState(res.state, true)
      if (res.ok) {
        setStatus(
          `Untracked ${paths.length} file(s) from Git (kept on disk). Commit this change before pushing so the remote removes them too.`,
          'ready'
        )
        await options.onDone?.()
      } else {
        setStatus(res.message || 'Failed to untrack files.', 'failed')
      }
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Failed to untrack files.', 'failed')
    } finally {
      busy = false
      if (openState) render()
    }
  }

  async function open(opts?: { initialScope?: IgnoreScope; addPattern?: string }): Promise<void> {
    if (!backdrop.isConnected) document.body.append(backdrop)
    openState = true
    busy = false
    searchQuery = ''
    dirtyScopes.clear()
    activeScope = opts?.initialScope ?? 'gitignore'
    backdrop.hidden = false
    setStatus(null)
    state = null
    render()
    focusTrap?.destroy()
    focusTrap = mountDialogFocusTrap(dialog, {
      onClose: () => {
        if (!busy) close()
      }
    })
    requestAnimationFrame(() => focusTrap?.focusInitial())

    try {
      const loaded = await options.onLoadState()
      if (!openState) return
      state = loaded
      hydrateDraftsFromState(loaded)
      if (opts?.addPattern) {
        if (!hasCustomRule(activeScope, opts.addPattern)) {
          draftCustom[activeScope].push(opts.addPattern)
          dirtyScopes.add(activeScope)
        }
        setStatus(`Added "${opts.addPattern}" to ${SCOPE_META[activeScope].fileName} — click Save to apply.`, 'idle')
      }
      render()
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Failed to load ignore rules.', 'failed')
    }
  }

  function close(): void {
    if (!openState) return
    openState = false
    backdrop.hidden = true
    focusTrap?.destroy()
    focusTrap = null
  }

  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop && !busy) close()
  })

  return {
    open,
    close,
    isOpen: () => openState,
    refreshLocale() {
      const iTitle = uiText('ignoreModalTitle')
      dialog.setAttribute('aria-label', iTitle)
      titleEl.textContent = iTitle
      closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: iTitle }))
      closeBtn.title = uiText('closeLabel')
      if (openState) render()
    },
    destroy() {
      focusTrap?.destroy()
      focusTrap = null
      backdrop.remove()
    }
  }
}
