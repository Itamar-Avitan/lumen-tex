import type { EditorView } from '@codemirror/view'
import katex from 'katex'
import { insertBlock, insertSnippet } from '../editor/commands'
import { uiText } from '../i18n/index'
import { LATEX_SYMBOLS, type LatexSymbol } from '../latex/symbols'
import type { CitationEntry, LabelEntry, OutlineEntry, ProjectData } from '../protocol'
import { mountDialogFocusTrap } from './dialog-trap'
import { createIcon } from './icons'

export interface PaletteAction {
  id: string
  title: string
  detail?: string
  shortcut?: string
  keywords?: string[]
  run: () => void | Promise<void>
}

export interface PaletteCommandSnippet {
  label: string
  template: string
  detail: string
  isBlock?: boolean
}

const DEFAULT_COMMANDS: PaletteCommandSnippet[] = [
  { label: '\\section', template: '\\section{#{title}}', detail: 'section' },
  { label: '\\subsection', template: '\\subsection{#{title}}', detail: 'subsection' },
  { label: '\\subsubsection', template: '\\subsubsection{#{title}}', detail: 'subsubsection' },
  { label: '\\textbf', template: '\\textbf{#{}}', detail: 'bold text' },
  { label: '\\textit', template: '\\textit{#{}}', detail: 'italic text' },
  { label: '\\emph', template: '\\emph{#{}}', detail: 'emphasis' },
  { label: '\\texttt', template: '\\texttt{#{}}', detail: 'monospace' },
  { label: '\\footnote', template: '\\footnote{#{}}', detail: 'footnote' },
  { label: '\\label', template: '\\label{#{key}}', detail: 'label' },
  { label: '\\ref', template: '\\ref{#{key}}', detail: 'cross-reference' },
  { label: '\\eqref', template: '\\eqref{#{key}}', detail: 'equation reference' },
  { label: '\\cref', template: '\\cref{#{key}}', detail: 'clever reference' },
  { label: '\\cite', template: '\\cite{#{key}}', detail: 'citation' },
  { label: '\\citep', template: '\\citep{#{key}}', detail: 'parenthetical citation' },
  { label: '\\citet', template: '\\citet{#{key}}', detail: 'textual citation' },
  { label: '\\href', template: '\\href{#{url}}{#{text}}', detail: 'hyperlink' },
  { label: '\\url', template: '\\url{#{url}}', detail: 'URL' },
  { label: '\\includegraphics', template: '\\includegraphics[width=#{0.8\\linewidth}]{#{file}}', detail: 'image' },
  {
    label: '\\begin{equation}',
    template: '\\begin{equation}\n  #{}\n\\end{equation}',
    detail: 'numbered equation',
    isBlock: true
  },
  {
    label: '\\begin{align}',
    template: '\\begin{align}\n  #{a} &= #{b}\n\\end{align}',
    detail: 'aligned equations',
    isBlock: true
  },
  {
    label: '\\begin{figure}',
    template:
      '\\begin{figure}[htbp]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{#{file}}\n  \\caption{#{caption}}\n  \\label{fig:#{key}}\n\\end{figure}',
    detail: 'figure environment',
    isBlock: true
  },
  {
    label: '\\begin{table}',
    template:
      '\\begin{table}[htbp]\n  \\centering\n  \\caption{#{caption}}\n  \\label{tab:#{key}}\n  \\begin{tabular}{#{lcr}}\n    \\toprule\n    #{a} & #{b} & #{c} \\\\\n    \\midrule\n    1 & 2 & 3 \\\\\n    \\bottomrule\n  \\end{tabular}\n\\end{table}',
    detail: 'booktabs table',
    isBlock: true
  },
  {
    label: '\\begin{itemize}',
    template: '\\begin{itemize}\n  \\item #{}\n\\end{itemize}',
    detail: 'bulleted list',
    isBlock: true
  },
  {
    label: '\\begin{enumerate}',
    template: '\\begin{enumerate}\n  \\item #{}\n\\end{enumerate}',
    detail: 'numbered list',
    isBlock: true
  },
  {
    label: '\\begin{theorem}',
    template: '\\begin{theorem}\n  #{}\n\\end{theorem}',
    detail: 'theorem',
    isBlock: true
  },
  {
    label: '\\begin{proof}',
    template: '\\begin{proof}\n  #{}\n\\end{proof}',
    detail: 'proof',
    isBlock: true
  }
]

type PaletteGroup = 'actions' | 'symbols' | 'commands' | 'labels' | 'citations' | 'outline' | 'files'

interface PaletteItem {
  id: string
  group: PaletteGroup
  title: string
  subtitle?: string
  badge?: string
  searchText: string
  symbol?: LatexSymbol
  onSelect: (shiftKey: boolean) => void | Promise<void>
}

export interface PaletteOptions {
  getView: () => EditorView | null
  getProjectData: () => ProjectData | null
  getActions: () => PaletteAction[]
  onJumpToFileLine: (file: string, line: number) => void | Promise<void>
  onOpenFile: (rel: string) => void | Promise<void>
  onOpenShortcuts?: () => void
  commands?: PaletteCommandSnippet[]
}

export interface PaletteController {
  open(initialQuery?: string): void
  close(): void
  isOpen(): boolean
  refreshLocale?(): void
  destroy(): void
}

function fuzzyScoreToken(token: string, haystack: string): number {
  if (!token) return 1
  const lower = haystack.toLowerCase()
  const idx = lower.indexOf(token)
  if (idx !== -1) {
    let bonus = 100 - Math.min(idx, 60)
    if (idx === 0 || /[\s\\{:/_-]/.test(lower[idx - 1] ?? '')) bonus += 35
    if (lower === token) bonus += 60
    return bonus
  }
  let ti = 0
  let score = 0
  let consecutive = 0
  for (let hi = 0; hi < lower.length && ti < token.length; hi += 1) {
    if (lower[hi] === token[ti]) {
      ti += 1
      consecutive += 1
      score += 4 + consecutive * 3
      if (hi === 0 || /[\s\\{:/_-]/.test(lower[hi - 1] ?? '')) score += 6
    } else {
      consecutive = 0
    }
  }
  return ti === token.length ? score : -1
}

export function scorePaletteQuery(query: string, itemText: string): number {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return 1
  let total = 0
  for (const tok of tokens) {
    const s = fuzzyScoreToken(tok, itemText)
    if (s < 0) return -1
    total += s
  }
  return total
}

function cleanSymbolKatexPreview(cmd: string): string {
  return cmd.replace(/#\{([^}]*)\}/g, (_m, inner: string) => (inner ? `{${inner}}` : '{x}')).replace(/#\{\}/g, '{x}')
}

function renderSymbolGlyph(el: HTMLElement, sym: LatexSymbol): void {
  if (!sym.mathMode) {
    el.textContent = sym.unicode
    return
  }
  try {
    const tex = cleanSymbolKatexPreview(sym.cmd)
    el.innerHTML = katex.renderToString(tex, {
      displayMode: false,
      throwOnError: true,
      strict: 'ignore',
      trust: false,
      output: 'htmlAndMathml'
    })
  } catch {
    el.textContent = sym.unicode
  }
}

const MAX_RENDERED_RESULTS = 60

export function createPalette(options: PaletteOptions): PaletteController {
  const backdrop = document.createElement('div')
  backdrop.className = 'lt-palette-backdrop'
  backdrop.hidden = true

  const dialog = document.createElement('div')
  dialog.className = 'lt-palette-dialog'
  dialog.setAttribute('role', 'dialog')
  dialog.setAttribute('aria-modal', 'true')
  dialog.setAttribute('aria-label', uiText('paletteAriaLabel'))

  const inputRow = document.createElement('div')
  inputRow.className = 'lt-palette-input-row'
  const searchIcon = createIcon('search', 'lt-icon lt-palette-search-icon')
  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'lt-palette-input'
  input.placeholder = uiText('palettePlaceholder')
  input.setAttribute('aria-autocomplete', 'list')
  input.setAttribute('aria-controls', 'lt-palette-list')
  inputRow.append(searchIcon, input)

  const listEl = document.createElement('div')
  listEl.id = 'lt-palette-list'
  listEl.className = 'lt-palette-list'
  listEl.setAttribute('role', 'listbox')

  const footer = document.createElement('div')
  footer.className = 'lt-palette-footer lt-muted'
  footer.textContent = '↑↓ navigate · Enter insert/jump · ? shortcuts · Esc close'

  dialog.append(inputRow, listEl, footer)
  backdrop.append(dialog)

  let openState = false
  let allItems: PaletteItem[] = []
  let filtered: PaletteItem[] = []
  let selectedIndex = 0
  let focusTrap: ReturnType<typeof mountDialogFocusTrap> | null = null

  function groupLabel(group: PaletteGroup): string {
    switch (group) {
      case 'actions':
        return uiText('paletteGroupActions')
      case 'symbols':
        return uiText('paletteGroupSymbols')
      case 'commands':
        return uiText('paletteGroupCommands')
      case 'labels':
        return uiText('paletteGroupLabels')
      case 'citations':
        return uiText('paletteGroupCitations')
      case 'outline':
        return uiText('paletteGroupOutline')
      case 'files':
        return uiText('paletteGroupFiles')
    }
  }

  function insertIntoEditor(template: string, isBlock = false): void {
    const view = options.getView()
    if (!view) return
    if (isBlock) insertBlock(view, template)
    else insertSnippet(view, template)
  }

  function buildItems(): PaletteItem[] {
    const items: PaletteItem[] = []

    for (const act of options.getActions()) {
      items.push({
        id: `act:${act.id}`,
        group: 'actions',
        title: act.title,
        subtitle: act.detail,
        badge: act.shortcut ?? groupLabel('actions'),
        searchText: [act.title, act.detail ?? '', ...(act.keywords ?? [])].join(' '),
        onSelect: () => act.run()
      })
    }

    const proj = options.getProjectData()
    if (proj) {
      for (const entry of proj.outline) {
        const file = entry.rel ?? entry.file
        items.push({
          id: `sec:${file}:${entry.line}:${entry.title}`,
          group: 'outline',
          title: entry.title,
          subtitle: `${file}:${entry.line}`,
          badge: entry.kind,
          searchText: `${entry.title} ${entry.kind} ${file}`,
          onSelect: () => options.onJumpToFileLine(file, entry.line)
        })
      }

      for (const lbl of proj.labels as LabelEntry[]) {
        const file = lbl.rel ?? lbl.file
        items.push({
          id: `lbl:${lbl.name}:${file}:${lbl.line}`,
          group: 'labels',
          title: lbl.name,
          subtitle: [lbl.number ? `#${lbl.number}` : null, `${file}:${lbl.line}`, lbl.context || null]
            .filter(Boolean)
            .join(' · '),
          badge: 'Enter: jump · Shift+Enter: \\ref',
          searchText: `${lbl.name} ${lbl.context} ${file}`,
          onSelect: (shiftKey) => {
            if (shiftKey) {
              insertIntoEditor(`\\ref{${lbl.name}}`)
            } else {
              return options.onJumpToFileLine(file, lbl.line)
            }
          }
        })
      }

      for (const cite of proj.citations as CitationEntry[]) {
        items.push({
          id: `cite:${cite.key}`,
          group: 'citations',
          title: cite.key,
          subtitle: [cite.author, cite.year, cite.title].filter(Boolean).join(' · '),
          badge: cite.file && cite.line ? 'Enter: \\citep · Shift+Enter: .bib' : '\\citep',
          searchText: `${cite.key} ${cite.author} ${cite.year} ${cite.title} ${cite.venue}`,
          onSelect: (shiftKey) => {
            if (shiftKey && cite.file && cite.line) {
              return options.onJumpToFileLine(cite.file, cite.line)
            }
            insertIntoEditor(`\\citep{${cite.key}}`)
          }
        })
      }

      const seenFiles = new Set<string>()
      for (const f of [...proj.files.tex, ...proj.files.bib, ...proj.files.images]) {
        if (seenFiles.has(f)) continue
        seenFiles.add(f)
        items.push({
          id: `file:${f}`,
          group: 'files',
          title: f,
          badge: groupLabel('files'),
          searchText: f,
          onSelect: () => options.onOpenFile(f)
        })
      }
    }

    for (const cmd of options.commands ?? DEFAULT_COMMANDS) {
      items.push({
        id: `cmd:${cmd.label}`,
        group: 'commands',
        title: cmd.label,
        subtitle: cmd.detail,
        badge: groupLabel('commands'),
        searchText: `${cmd.label} ${cmd.detail}`,
        onSelect: () => insertIntoEditor(cmd.template, cmd.isBlock)
      })
    }

    for (const sym of LATEX_SYMBOLS) {
      items.push({
        id: `sym:${sym.cmd}:${sym.category}`,
        group: 'symbols',
        title: sym.cmd,
        subtitle: `${sym.category}${sym.package ? ` (${sym.package})` : ''}`,
        badge: sym.unicode,
        symbol: sym,
        searchText: `${sym.cmd} ${sym.unicode} ${sym.category} ${sym.keywords.join(' ')}`,
        onSelect: () => insertIntoEditor(sym.cmd)
      })
    }

    return items
  }

  function renderList(): void {
    listEl.textContent = ''
    if (filtered.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'lt-palette-empty lt-muted'
      empty.textContent = uiText('paletteNoResults')
      listEl.append(empty)
      return
    }

    const fragment = document.createDocumentFragment()
    filtered.forEach((item, idx) => {
      const row = document.createElement('button')
      row.type = 'button'
      row.className = idx === selectedIndex ? 'lt-palette-item is-selected' : 'lt-palette-item'
      row.setAttribute('role', 'option')
      row.setAttribute('aria-selected', idx === selectedIndex ? 'true' : 'false')
      row.dataset.index = String(idx)

      if (item.symbol) {
        const glyph = document.createElement('span')
        glyph.className = 'lt-palette-glyph'
        renderSymbolGlyph(glyph, item.symbol)
        row.append(glyph)
      }

      const main = document.createElement('div')
      main.className = 'lt-palette-item-main'
      const titleEl = document.createElement('div')
      titleEl.className = 'lt-palette-item-title'
      titleEl.textContent = item.title
      main.append(titleEl)

      if (item.subtitle) {
        const subEl = document.createElement('div')
        subEl.className = 'lt-palette-item-sub lt-muted'
        subEl.textContent = item.subtitle
        main.append(subEl)
      }

      row.append(main)

      if (item.badge) {
        const badgeEl = document.createElement('span')
        badgeEl.className = 'lt-palette-item-badge lt-muted'
        badgeEl.textContent = item.badge
        row.append(badgeEl)
      }

      row.addEventListener('mouseenter', () => {
        if (selectedIndex === idx) return
        selectedIndex = idx
        updateSelectionHighlight()
      })
      row.addEventListener('click', (e) => {
        executeItem(idx, e.shiftKey)
      })

      fragment.append(row)
    })
    listEl.append(fragment)
  }

  function updateSelectionHighlight(): void {
    const rows = listEl.querySelectorAll<HTMLElement>('.lt-palette-item')
    rows.forEach((el, idx) => {
      const active = idx === selectedIndex
      el.classList.toggle('is-selected', active)
      el.setAttribute('aria-selected', active ? 'true' : 'false')
      if (active) el.scrollIntoView({ block: 'nearest' })
    })
  }

  function applyFilter(query: string): void {
    const trimmed = query.trim()
    if (!trimmed) {
      // Show actions, outline, commands, labels, citations first before long symbol list
      const priority: Record<PaletteGroup, number> = {
        actions: 0,
        outline: 1,
        commands: 2,
        labels: 3,
        citations: 4,
        files: 5,
        symbols: 6
      }
      filtered = [...allItems]
        .sort((a, b) => priority[a.group] - priority[b.group])
        .slice(0, MAX_RENDERED_RESULTS)
    } else {
      const scored: Array<{ item: PaletteItem; score: number }> = []
      for (const item of allItems) {
        const s = scorePaletteQuery(trimmed, item.searchText)
        if (s >= 0) scored.push({ item, score: s })
      }
      scored.sort((a, b) => b.score - a.score)
      filtered = scored.slice(0, MAX_RENDERED_RESULTS).map((s) => s.item)
    }
    selectedIndex = 0
    renderList()
  }

  function executeItem(index: number, shiftKey = false): void {
    const item = filtered[index]
    if (!item) return
    close()
    void Promise.resolve(item.onSelect(shiftKey)).catch(() => undefined)
  }

  function open(initialQuery = ''): void {
    if (!backdrop.isConnected) {
      document.body.append(backdrop)
    }
    const prevActive = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null
    allItems = buildItems()
    openState = true
    backdrop.hidden = false
    input.value = initialQuery
    applyFilter(initialQuery)
    focusTrap?.destroy()
    focusTrap = mountDialogFocusTrap(dialog, {
      initialFocus: input,
      restoreFocusTo: prevActive,
      onClose: close
    })
    requestAnimationFrame(() => {
      focusTrap?.focusInitial()
      input.select()
    })
  }

  function close(): void {
    if (!openState) return
    openState = false
    backdrop.hidden = true
    focusTrap?.destroy()
    focusTrap = null
    if (!document.activeElement || document.activeElement === document.body) {
      options.getView()?.focus()
    }
  }

  input.addEventListener('input', () => applyFilter(input.value))
  input.addEventListener('keydown', (e) => {
    if (e.key === '?' && !input.value.trim() && options.onOpenShortcuts) {
      e.preventDefault()
      close()
      options.onOpenShortcuts()
      return
    }
    if (e.key === 'Escape') {
      e.preventDefault()
      close()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (filtered.length > 0) {
        selectedIndex = (selectedIndex + 1) % filtered.length
        updateSelectionHighlight()
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (filtered.length > 0) {
        selectedIndex = (selectedIndex - 1 + filtered.length) % filtered.length
        updateSelectionHighlight()
      }
    } else if (e.key === 'Enter') {
      e.preventDefault()
      executeItem(selectedIndex, e.shiftKey)
    }
  })

  backdrop.addEventListener('mousedown', (e) => {
    if (e.target === backdrop) close()
  })

  return {
    open,
    close,
    isOpen: () => openState,
    refreshLocale() {
      dialog.setAttribute('aria-label', uiText('paletteAriaLabel'))
      input.placeholder = uiText('palettePlaceholder')
      if (openState) {
        allItems = buildItems()
        applyFilter(input.value)
      }
    },
    destroy() {
      close()
      backdrop.remove()
    }
  }
}
