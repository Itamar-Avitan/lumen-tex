// Unified Citation Picker modal for Lumen TeX:
// - Live search across project .bib entries (with or without Zotero)
// - Direct DOI / arXiv / OpenReview URL or ID resolution via onResolveIdentifier
// - Optional Zotero / Better BibTeX picker button with clean offline fallback note
import { uiText } from '../i18n/index'
import type { CitationEntry } from '../protocol'
import { mountDialogFocusTrap } from './dialog-trap'
import { createIcon } from './icons'

export type BibEntry = Pick<CitationEntry, 'key' | 'title' | 'author' | 'year'> & Partial<CitationEntry>

export type CiteResolveOutput =
  | string
  | null
  | undefined
  | void
  | {
      ok?: boolean
      key?: string
      duplicateOf?: string
      summary?: string
      bibFile?: string
      message?: string
      entry?: BibEntry
    }

export interface CrossrefSearchResult {
  doi?: string
  title: string
  authors: string
  year?: string
  venue?: string
  bibtex?: string
  key?: string
}

export interface CiteModalOptions {
  getEntries?: () => readonly BibEntry[]
  onInsertCitation: (key: string, entry?: BibEntry) => Promise<void> | void
  onResolveIdentifier?: (query: string) => Promise<CiteResolveOutput> | CiteResolveOutput
  onSearchOnline?: (query: string) => Promise<CrossrefSearchResult[]>
  onInsertBibtex?: (bibtex: string, meta?: CrossrefSearchResult) => Promise<CiteResolveOutput> | CiteResolveOutput
  onPickZotero?: (query?: string) => Promise<string[] | boolean | void> | string[] | boolean | void
  zoteroAvailable?: boolean
  onClose?: () => void
}

export interface CiteModalOpenOptions {
  entries?: readonly BibEntry[]
  initialQuery?: string
  zoteroAvailable?: boolean
}

export interface CiteModalController {
  open(opts?: CiteModalOpenOptions): void
  setEntries(entries: readonly BibEntry[]): void
  setZoteroAvailable(available: boolean): void
  close(): void
  isOpen(): boolean
  refreshLocale(): void
  destroy(): void
}

const OPENREVIEW_RE = /^https?:\/\/(?:www\.)?openreview\.net\/(?:forum|pdf)\?[^\s#]*?\bid=[A-Za-z0-9_-]{4,64}\b/i
const ARXIV_URL_RE =
  /^https?:\/\/(?:www\.)?arxiv\.org\/(?:abs|pdf|html)\/(?:[A-Za-z-]+\/\d{7}(?:v\d+)?|\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?(?:[?#].*)?$/i
const ARXIV_ID_RE = /^(?:arXiv:\s*)?(?:[A-Za-z-]+\/\d{7}(?:v\d+)?|\d{4}\.\d{4,5}(?:v\d+)?)$/i
const DOI_URL_RE = /^https?:\/\/(?:dx\.)?doi\.org\/10\.\d{4,9}\/[^\s"<>]+$/i
const DOI_ID_RE = /^(?:doi:\s*)?10\.\d{4,9}\/[^\s"<>]+$/i

export function looksLikeCitationIdentifier(raw: string): boolean {
  const text = raw.trim().replace(/^<|>$/g, '').trim()
  if (!text || text.length > 512) return false
  return (
    OPENREVIEW_RE.test(text) ||
    ARXIV_URL_RE.test(text) ||
    ARXIV_ID_RE.test(text) ||
    DOI_URL_RE.test(text) ||
    DOI_ID_RE.test(text)
  )
}

function scoreEntry(entry: BibEntry, tokens: readonly string[]): number {
  if (tokens.length === 0) return 1
  const keyL = (entry.key ?? '').toLowerCase()
  const titleL = (entry.title ?? '').toLowerCase()
  const authorL = (entry.author ?? '').toLowerCase()
  const yearL = (entry.year ?? '').toLowerCase()
  const venueL = (entry.venue ?? '').toLowerCase()
  const haystack = `${keyL} ${authorL} ${yearL} ${titleL} ${venueL}`

  let score = 0
  for (const tok of tokens) {
    if (!haystack.includes(tok)) return -1
    if (keyL === tok) score += 100
    else if (keyL.startsWith(tok)) score += 30
    else if (keyL.includes(tok)) score += 15
    if (authorL.includes(tok)) score += 12
    if (yearL === tok) score += 10
    if (titleL.includes(tok)) score += 8
    if (venueL.includes(tok)) score += 4
  }
  return score
}

const MAX_VISIBLE_CITES = 80

export function createCiteModal(options: CiteModalOptions): CiteModalController {
  const backdrop = document.createElement('div')
  backdrop.className = 'lt-wizard-backdrop lt-modal-backdrop'
  backdrop.hidden = true

  const dialog = document.createElement('div')
  dialog.className = 'lt-wizard-dialog lt-cite-modal'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', uiText('citeModalTitle'))

  const header = document.createElement('div')
  header.className = 'lt-drawer-header'
  const titleEl = document.createElement('span')
  titleEl.className = 'lt-drawer-title'
  const titleText = document.createTextNode(uiText('citeModalTitle'))
  titleEl.append(createIcon('book'), titleText)
  const spacer = document.createElement('span')
  spacer.className = 'lt-spacer'
  const closeBtn = document.createElement('button')
  closeBtn.type = 'button'
  closeBtn.className = 'lt-icon-btn'
  closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: uiText('citeModalTitle') }))
  closeBtn.title = uiText('closeLabel')
  closeBtn.append(createIcon('close'))
  header.append(titleEl, spacer, closeBtn)

  const body = document.createElement('div')
  body.className = 'lt-wizard-body lt-cite-body'

  const searchRow = document.createElement('div')
  searchRow.className = 'lt-cite-search-row'
  const searchInput = document.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'lt-input lt-cite-search-input'
  searchInput.placeholder = uiText('citeSearchPlaceholder')
  searchInput.setAttribute('aria-label', uiText('citeSearchPlaceholder'))
  searchInput.spellcheck = false
  searchInput.autocomplete = 'off'

  const lookupBtn = document.createElement('button')
  lookupBtn.type = 'button'
  lookupBtn.className = 'lt-btn lt-btn-sm lt-primary-btn lt-cite-lookup-btn'
  lookupBtn.textContent = uiText('citeLookupBtn')
  lookupBtn.hidden = !options.onResolveIdentifier

  const crossrefBtn = document.createElement('button')
  crossrefBtn.type = 'button'
  crossrefBtn.className = 'lt-btn lt-btn-sm lt-cite-crossref-btn'
  crossrefBtn.textContent = uiText('citeSearchCrossrefBtn')
  crossrefBtn.hidden = !options.onSearchOnline

  searchRow.append(searchInput, lookupBtn, crossrefBtn)

  const statusLine = document.createElement('div')
  statusLine.className = 'lt-inline-status'
  statusLine.hidden = true

  const listEl = document.createElement('div')
  listEl.className = 'lt-cite-list'
  listEl.setAttribute('role', 'listbox')
  listEl.setAttribute('aria-label', uiText('citeModalTitle'))

  body.append(searchRow, statusLine, listEl)

  const footer = document.createElement('div')
  footer.className = 'lt-merge-footer lt-cite-footer'

  const zoteroWrap = document.createElement('div')
  zoteroWrap.className = 'lt-cite-zotero-wrap'

  const zoteroBtn = document.createElement('button')
  zoteroBtn.type = 'button'
  zoteroBtn.className = 'lt-btn lt-btn-sm lt-cite-zotero-btn'
  zoteroBtn.textContent = uiText('citeZoteroPickBtn')

  const offlineNote = document.createElement('span')
  offlineNote.className = 'lt-muted lt-cite-offline-note'
  offlineNote.textContent = uiText('citeZoteroOfflineNote')

  zoteroWrap.append(zoteroBtn, offlineNote)

  const cancelBtn = document.createElement('button')
  cancelBtn.type = 'button'
  cancelBtn.className = 'lt-btn lt-btn-sm'
  cancelBtn.textContent = uiText('cancel')

  footer.append(zoteroWrap, cancelBtn)
  dialog.append(header, body, footer)
  backdrop.append(dialog)

  let openState = false
  let busy = false
  let entries: BibEntry[] = [...(options.getEntries?.() ?? [])]
  let filtered: BibEntry[] = []
  let onlineResults: CrossrefSearchResult[] = []
  let onlineSearchSeq = 0
  let selectedIndex = 0
  let zoteroAvailable = options.zoteroAvailable ?? Boolean(options.onPickZotero)
  let focusTrap: ReturnType<typeof mountDialogFocusTrap> | null = null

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

  function syncZoteroUi(): void {
    const showBtn = Boolean(options.onPickZotero) && zoteroAvailable
    zoteroBtn.hidden = !showBtn
    offlineNote.hidden = showBtn
  }

  function syncLookupBtnState(): void {
    const q = searchInput.value.trim()
    const isIdentifier = looksLikeCitationIdentifier(q)
    if (options.onResolveIdentifier) {
      lookupBtn.hidden = Boolean(options.onSearchOnline) && !isIdentifier && q.length > 0
      lookupBtn.disabled = busy || !q
    } else {
      lookupBtn.hidden = true
    }
    if (options.onSearchOnline) {
      crossrefBtn.hidden = isIdentifier
      crossrefBtn.disabled = busy || q.length < 3 || isIdentifier
    } else {
      crossrefBtn.hidden = true
    }
    for (const btn of listEl.querySelectorAll<HTMLButtonElement>('.lt-cite-add-btn')) {
      btn.disabled = busy
    }
  }

  function updateSelectionHighlight(): void {
    const rows = listEl.querySelectorAll<HTMLElement>('.lt-cite-item')
    rows.forEach((row, idx) => {
      const active = idx === selectedIndex
      row.classList.toggle('is-selected', active)
      row.setAttribute('aria-selected', String(active))
      if (active) row.scrollIntoView?.({ block: 'nearest' })
    })
  }

  async function insertEntry(entry: BibEntry): Promise<void> {
    if (busy) return
    busy = true
    syncLookupBtnState()
    try {
      await options.onInsertCitation(entry.key, entry)
      busy = false
      close()
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), 'failed')
    } finally {
      busy = false
      syncLookupBtnState()
    }
  }

  function renderList(): void {
    listEl.replaceChildren()
    const query = searchInput.value.trim()
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)

    const scored: Array<{ entry: BibEntry; score: number }> = []
    for (const entry of entries) {
      const s = scoreEntry(entry, tokens)
      if (s >= 0) scored.push({ entry, score: s })
    }
    if (tokens.length > 0) {
      scored.sort((a, b) => b.score - a.score || a.entry.key.localeCompare(b.entry.key))
    }
    filtered = scored.slice(0, MAX_VISIBLE_CITES).map((s) => s.entry)
    if (selectedIndex >= filtered.length) selectedIndex = Math.max(0, filtered.length - 1)

    if (filtered.length === 0 && onlineResults.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'lt-muted lt-cite-empty'
      empty.textContent = uiText('citeNoResults')
      listEl.append(empty)
      return
    }

    filtered.forEach((entry, idx) => {
      const row = document.createElement('div')
      row.className = idx === selectedIndex ? 'lt-cite-item is-selected' : 'lt-cite-item'
      row.setAttribute('role', 'option')
      row.setAttribute('aria-selected', String(idx === selectedIndex))
      row.dataset.key = entry.key

      const main = document.createElement('div')
      main.className = 'lt-cite-item-main'

      const topLine = document.createElement('div')
      topLine.className = 'lt-cite-item-top'
      const keyEl = document.createElement('code')
      keyEl.className = 'lt-cite-key'
      keyEl.textContent = entry.key
      topLine.append(keyEl)

      const metaParts = [entry.author, entry.year, entry.venue].filter(Boolean)
      if (metaParts.length > 0) {
        const metaEl = document.createElement('span')
        metaEl.className = 'lt-muted lt-cite-meta'
        metaEl.textContent = metaParts.join(' · ')
        topLine.append(metaEl)
      }
      main.append(topLine)

      if (entry.title) {
        const titleNode = document.createElement('div')
        titleNode.className = 'lt-cite-title'
        titleNode.textContent = entry.title
        main.append(titleNode)
      }

      const insertBtn = document.createElement('button')
      insertBtn.type = 'button'
      insertBtn.className = 'lt-btn lt-btn-sm lt-cite-insert-btn'
      insertBtn.textContent = uiText('citeInsertBtn')
      insertBtn.title = `\\cite{${entry.key}}`
      insertBtn.setAttribute('aria-label', `${uiText('citeInsertBtn')} \\cite{${entry.key}}`)
      insertBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        void insertEntry(entry)
      })

      row.addEventListener('click', () => {
        selectedIndex = idx
        updateSelectionHighlight()
        void insertEntry(entry)
      })

      row.append(main, insertBtn)
      listEl.append(row)
    })

    if (onlineResults.length > 0) {
      const secHead = document.createElement('div')
      secHead.className = 'lt-cite-section-head lt-muted'
      secHead.textContent = 'Crossref'
      listEl.append(secHead)

      for (const item of onlineResults) {
        const row = document.createElement('div')
        row.className = 'lt-cite-item lt-cite-online-item'
        row.setAttribute('role', 'option')
        row.setAttribute('aria-selected', 'false')

        const main = document.createElement('div')
        main.className = 'lt-cite-item-main'

        const topLine = document.createElement('div')
        topLine.className = 'lt-cite-item-top'
        if (item.doi) {
          const doiEl = document.createElement('code')
          doiEl.className = 'lt-cite-key'
          doiEl.textContent = item.doi
          topLine.append(doiEl)
        } else if (item.key) {
          const keyEl = document.createElement('code')
          keyEl.className = 'lt-cite-key'
          keyEl.textContent = item.key
          topLine.append(keyEl)
        }
        const metaParts = [item.authors, item.year, item.venue].filter(Boolean)
        if (metaParts.length > 0) {
          const metaEl = document.createElement('span')
          metaEl.className = 'lt-muted lt-cite-meta'
          metaEl.textContent = metaParts.join(' · ')
          topLine.append(metaEl)
        }
        if (topLine.childElementCount > 0) main.append(topLine)

        const titleNode = document.createElement('div')
        titleNode.className = 'lt-cite-title'
        titleNode.textContent = item.title
        main.append(titleNode)

        const addBtn = document.createElement('button')
        addBtn.type = 'button'
        addBtn.className = 'lt-btn lt-btn-sm lt-primary-btn lt-cite-add-btn'
        addBtn.textContent = uiText('citeAddAndCiteBtn')
        addBtn.disabled = busy
        addBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          void addAndCiteOnlineResult(item)
        })

        row.addEventListener('click', () => {
          void addAndCiteOnlineResult(item)
        })

        row.append(main, addBtn)
        listEl.append(row)
      }
    }
  }

  async function applyResolveOutput(res: CiteResolveOutput, fallbackLabel: string, fallbackEntry?: Partial<BibEntry>): Promise<boolean> {
    if (typeof res === 'string') {
      const key = res.trim()
      if (key) {
        const existing = entries.find((e) => e.key === key)
        const added: BibEntry = existing ?? {
          key,
          title: fallbackEntry?.title ?? '',
          author: fallbackEntry?.author ?? '',
          year: fallbackEntry?.year ?? '',
          venue: fallbackEntry?.venue
        }
        if (!existing) entries = [added, ...entries]
        await options.onInsertCitation(key, added)
        return true
      }
      setStatus(uiText('citeResolveFailed', { message: fallbackLabel }), 'failed')
      return false
    }
    if (res && typeof res === 'object') {
      const key = (res.key || res.duplicateOf || '').trim()
      if (res.ok !== false && key) {
        const existing = entries.find((e) => e.key === key)
        const added: BibEntry =
          res.entry ??
          existing ?? {
            key,
            title: res.summary ?? fallbackEntry?.title ?? '',
            author: fallbackEntry?.author ?? '',
            year: fallbackEntry?.year ?? '',
            venue: fallbackEntry?.venue
          }
        if (!existing) entries = [added, ...entries]
        await options.onInsertCitation(key, added)
        return true
      }
      setStatus(uiText('citeResolveFailed', { message: res.message || fallbackLabel }), 'failed')
      return false
    }
    setStatus(uiText('citeResolveFailed', { message: fallbackLabel }), 'failed')
    return false
  }

  async function addAndCiteOnlineResult(item: CrossrefSearchResult): Promise<void> {
    if (busy) return
    const fallbackMeta: Partial<BibEntry> = {
      title: item.title,
      author: item.authors,
      year: item.year ?? '',
      venue: item.venue
    }
    if (item.bibtex && options.onInsertBibtex) {
      busy = true
      syncLookupBtnState()
      setStatus(uiText('citeResolving'), 'running')
      try {
        const res = await options.onInsertBibtex(item.bibtex, item)
        if (await applyResolveOutput(res, item.title, fallbackMeta)) {
          busy = false
          close()
        }
      } catch (err) {
        setStatus(uiText('citeResolveFailed', { message: err instanceof Error ? err.message : String(err) }), 'failed')
      } finally {
        busy = false
        syncLookupBtnState()
      }
      return
    }
    if (item.doi && options.onResolveIdentifier) {
      await resolveAndInsert(item.doi, fallbackMeta)
      return
    }
    if (item.bibtex && options.onResolveIdentifier) {
      await resolveAndInsert(item.bibtex, fallbackMeta)
      return
    }
    if (item.key) {
      await insertEntry({
        key: item.key,
        title: item.title,
        author: item.authors,
        year: item.year ?? '',
        venue: item.venue
      })
    }
  }

  async function searchOnline(rawQuery: string): Promise<void> {
    const query = rawQuery.trim()
    if (!options.onSearchOnline || query.length < 3 || looksLikeCitationIdentifier(query) || busy) return
    const seq = ++onlineSearchSeq
    busy = true
    syncLookupBtnState()
    setStatus(uiText('citeSearchingNote'), 'running')
    try {
      const results = await options.onSearchOnline(query)
      if (!openState || seq !== onlineSearchSeq) return
      busy = false
      onlineResults = Array.isArray(results) ? results : []
      setStatus(onlineResults.length === 0 ? uiText('citeNoResults') : null, 'idle')
      renderList()
      syncLookupBtnState()
    } catch (err) {
      if (!openState || seq !== onlineSearchSeq) return
      setStatus(uiText('citeResolveFailed', { message: err instanceof Error ? err.message : String(err) }), 'failed')
    } finally {
      if (seq === onlineSearchSeq) {
        busy = false
        syncLookupBtnState()
      }
    }
  }

  async function resolveAndInsert(rawQuery: string, fallbackMeta?: Partial<BibEntry>): Promise<void> {
    const query = rawQuery.trim()
    if (!query || busy || !options.onResolveIdentifier) return
    busy = true
    syncLookupBtnState()
    zoteroBtn.disabled = true
    setStatus(uiText('citeResolving'), 'running')
    try {
      const res = await options.onResolveIdentifier(query)
      if (await applyResolveOutput(res, query, fallbackMeta)) {
        busy = false
        close()
      }
    } catch (err) {
      setStatus(uiText('citeResolveFailed', { message: err instanceof Error ? err.message : String(err) }), 'failed')
    } finally {
      busy = false
      zoteroBtn.disabled = false
      syncLookupBtnState()
    }
  }

  async function runPickZotero(): Promise<void> {
    if (!options.onPickZotero || busy) return
    busy = true
    zoteroBtn.disabled = true
    syncLookupBtnState()
    try {
      const res = await options.onPickZotero(searchInput.value.trim() || undefined)
      const picked = res === true || (Array.isArray(res) && res.length > 0)
      if (picked) {
        busy = false
        close()
      }
    } catch {
      zoteroAvailable = false
      syncZoteroUi()
      setStatus(uiText('citeZoteroOfflineNote'), 'idle')
    } finally {
      busy = false
      zoteroBtn.disabled = false
      syncLookupBtnState()
    }
  }

  function close(): void {
    if (!openState || busy) return
    openState = false
    backdrop.hidden = true
    focusTrap?.destroy()
    focusTrap = null
    options.onClose?.()
  }

  searchInput.addEventListener('input', () => {
    selectedIndex = 0
    onlineSearchSeq += 1
    onlineResults = []
    setStatus(null)
    syncLookupBtnState()
    renderList()
  })

  searchInput.addEventListener('paste', (e) => {
    if (!options.onResolveIdentifier) return
    const pasted = (e as ClipboardEvent).clipboardData?.getData('text')?.trim() ?? ''
    if (!pasted || !looksLikeCitationIdentifier(pasted)) return
    const current = searchInput.value.trim()
    if (!current || current === pasted) {
      e.preventDefault()
      searchInput.value = pasted
      syncLookupBtnState()
      renderList()
      void resolveAndInsert(pasted)
    }
  })

  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      if (filtered.length > 0) {
        e.preventDefault()
        selectedIndex = (selectedIndex + 1) % filtered.length
        updateSelectionHighlight()
      }
    } else if (e.key === 'ArrowUp') {
      if (filtered.length > 0) {
        e.preventDefault()
        selectedIndex = (selectedIndex - 1 + filtered.length) % filtered.length
        updateSelectionHighlight()
      }
    } else if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      const q = searchInput.value.trim()
      if (options.onResolveIdentifier && looksLikeCitationIdentifier(q) && filtered.length === 0) {
        void resolveAndInsert(q)
      } else if (filtered[selectedIndex]) {
        void insertEntry(filtered[selectedIndex])
      } else if (options.onSearchOnline && q.length >= 3 && !looksLikeCitationIdentifier(q)) {
        void searchOnline(q)
      } else if (options.onResolveIdentifier && q) {
        void resolveAndInsert(q)
      }
    }
  })

  lookupBtn.addEventListener('click', () => {
    void resolveAndInsert(searchInput.value)
  })
  crossrefBtn.addEventListener('click', () => {
    void searchOnline(searchInput.value)
  })
  zoteroBtn.addEventListener('click', () => {
    void runPickZotero()
  })
  closeBtn.addEventListener('click', close)
  cancelBtn.addEventListener('click', close)
  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close()
  })

  function refreshLocale(): void {
    const title = uiText('citeModalTitle')
    dialog.setAttribute('aria-label', title)
    titleText.textContent = title
    closeBtn.setAttribute('aria-label', uiText('closeNamed', { name: title }))
    closeBtn.title = uiText('closeLabel')
    searchInput.placeholder = uiText('citeSearchPlaceholder')
    searchInput.setAttribute('aria-label', uiText('citeSearchPlaceholder'))
    lookupBtn.textContent = uiText('citeLookupBtn')
    crossrefBtn.textContent = uiText('citeSearchCrossrefBtn')
    listEl.setAttribute('aria-label', title)
    zoteroBtn.textContent = uiText('citeZoteroPickBtn')
    offlineNote.textContent = uiText('citeZoteroOfflineNote')
    cancelBtn.textContent = uiText('cancel')
    renderList()
  }

  function open(opts: CiteModalOpenOptions = {}): void {
    if (!backdrop.isConnected) document.body.append(backdrop)
    if (opts.entries) entries = [...opts.entries]
    else if (options.getEntries) entries = [...options.getEntries()]
    if (typeof opts.zoteroAvailable === 'boolean') zoteroAvailable = opts.zoteroAvailable
    openState = true
    busy = false
    selectedIndex = 0
    onlineSearchSeq += 1
    onlineResults = []
    searchInput.value = opts.initialQuery ?? ''
    setStatus(null)
    syncZoteroUi()
    syncLookupBtnState()
    renderList()
    backdrop.hidden = false
    focusTrap?.destroy()
    focusTrap = mountDialogFocusTrap(dialog, {
      initialFocus: searchInput,
      onClose: close
    })
    requestAnimationFrame(() => focusTrap?.focusInitial())
  }

  return {
    open,
    setEntries(nextEntries) {
      entries = [...nextEntries]
      if (openState) renderList()
    },
    setZoteroAvailable(available) {
      zoteroAvailable = available
      syncZoteroUi()
    },
    close,
    isOpen: () => openState,
    refreshLocale,
    destroy() {
      busy = false
      focusTrap?.destroy()
      focusTrap = null
      backdrop.remove()
    }
  }
}
