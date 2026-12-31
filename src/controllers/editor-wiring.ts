import { copyLineDown, deleteLine, indentLess, indentMore, moveLineDown, moveLineUp, toggleComment } from '@codemirror/commands'
import type { EditorState, Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { diagnosticsExtension } from '../editor/diagnostics'
import { imageLoader } from '../editor/image-loader'
import { pictureRenderer } from '../editor/picture-spec'
import { insertBlock, insertInlineMath, insertLink, insertList, insertSnippet, jumpToLine, setHeading, toggleFormat } from '../editor/commands'
import type { JumpTarget } from '../editor/jump-target'
import { alignTableColumns, reindentLatexSelection, wrapInEnvironment } from '../editor/latex-edit'
import { createEditor, isTexFile as editorIsTexFile, setMode, setSmartIndent, setSpellcheck, type Mode } from '../editor/setup'
import { uiText } from '../i18n/index'
import { imageName, isImageFile, type ImageStore } from '../images'
import {
  computeCitationInsertion,
  DEFAULT_CITE_FORMAT_SETTINGS,
  describeCiteFormatPreview,
  detectCiteBraceContext,
  type CiteFormatSettings
} from '../latex/cite-format'
import { addBooktabsPackage, detectSmartPaste, wrapImageAsFigure, type SmartPasteMatch } from '../latex/paste-transforms'
import type { CitationEntry, Issue, IssueQuickFix, Loc, TexLocation } from '../protocol'
import type { AgentLensOptions } from '../editor/agent-lens'
import { smartPasteActionLabel, type EditorActionsHost } from '../editor/selection-actions'
import { createCiteModal, type CiteModalController, type CiteResolveOutput, type CrossrefSearchResult } from '../ui/cite-modal'
import { createIcon } from '../ui/icons'
import type { EditAction, FormatAction, ToolbarController } from '../ui/toolbar'

export function buildEditorActionsHost(opts: {
  getActiveView: () => EditorView
  getActiveRel: () => string
  hasPdf: () => boolean
  isTexFile: (rel: string) => boolean
  isSuggesting: () => boolean
  setSuggestingMode: (next: boolean) => void
  openReviewComposer: (mode: 'comment' | 'suggestion') => void
  openCiteModal: (opts?: { initialQuery?: string }) => void
  onSmartConvertSelection?: (view: EditorView, from: number, to: number, text: string) => void | Promise<void>
  getCiteFormatSettings?: () => CiteFormatSettings
  openAskAgentForSelection: () => void
  syncForward: (line?: number) => Promise<void>
  jumpToTarget: (target: JumpTarget) => Promise<void>
  getMenuContainer: () => HTMLElement
  resolveTrackIds: (ids: readonly string[], action: 'accept' | 'reject') => Promise<void>
}): EditorActionsHost {
  return {
    openComposer: (mode) => opts.openReviewComposer(mode),
    onCite: () => {
      const view = opts.getActiveView()
      const sel = view.state.selection.main
      const selected = !sel.empty ? view.state.doc.sliceString(sel.from, sel.to).trim() : ''
      const initialQuery = selected && selected.length <= 120 && !selected.includes('\n') ? selected : undefined
      opts.openCiteModal({ initialQuery })
    },
    onSmartConvertSelection: opts.onSmartConvertSelection,
    getCiteFormatSettings: opts.getCiteFormatSettings,
    onAskAgent: () => opts.openAskAgentForSelection(),
    canJumpToPdf: () => ({ ok: opts.hasPdf(), reason: opts.hasPdf() ? undefined : uiText('noCompiledPdfYet') }),
    syncForward: (line) => opts.syncForward(line),
    jumpToTarget: (target) => opts.jumpToTarget(target),
    isSuggesting: opts.isSuggesting,
    toggleSuggesting: () => opts.setSuggestingMode(!opts.isSuggesting()),
    isTexFile: () => opts.isTexFile(opts.getActiveRel()),
    getMenuContainer: opts.getMenuContainer,
    onAcceptTracked: (ids) => void opts.resolveTrackIds(ids, 'accept'),
    onRejectTracked: (ids) => void opts.resolveTrackIds(ids, 'reject')
  }
}

export function buildAgentLensOptions(onCountChange: (count: number) => void): AgentLensOptions {
  return {
    onChange: (records) => onCountChange(records.length),
    onJumpToTerminal: (terminalId) => {
      if (typeof orca !== 'undefined' && orca.plugin?.request) {
        void orca.plugin.request('agent.focusTerminal', { terminalId }).catch(() => undefined)
      }
    }
  }
}

const INLINE_RPC_TEXT_BYTES = 32 * 1024
const CHUNK_PIPELINE_CONCURRENCY = 4
const encoder = new TextEncoder()

function makeUuid(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export async function uploadLargeText(text: string): Promise<{ text?: string; textId?: string }> {
  const bytes = encoder.encode(text)
  if (bytes.byteLength <= INLINE_RPC_TEXT_BYTES) {
    return { text }
  }
  const textId = makeUuid()
  const count = Math.ceil(text.length / (24 * 1024))
  let nextIdx = 0
  const workers = Array.from({ length: Math.min(CHUNK_PIPELINE_CONCURRENCY, count) }, async () => {
    while (nextIdx < count) {
      const i = nextIdx++
      const part = text.slice(i * 24 * 1024, (i + 1) * 24 * 1024)
      await orca.plugin.request('latex.text', { uploadId: textId, index: i, count, part })
    }
  })
  await Promise.all(workers)
  return { textId }
}

export async function pickFromZoteroAndInsert(opts: {
  sessionId: string
  projectDir: string
  workspaceId: string | null
  hostKey: string
  view: EditorView
  query?: string
  insertCite?: boolean
  citeFormatSettings?: CiteFormatSettings
  showToast: (message: string, variant?: 'info' | 'success' | 'error') => void
}): Promise<string[]> {
  try {
    const res = await orca.plugin.request('bib.zoteroPick', {
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(opts.projectDir ? { projectDir: opts.projectDir } : {}),
      ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
      hostId: opts.hostKey,
      hostKey: opts.hostKey,
      query: opts.query || ''
    })
    const keys = res?.keys ?? []
    if (opts.insertCite !== false && keys.length > 0) {
      const sel = opts.view.state.selection.main
      const { insert } = computeCitationInsertion({
        docText: opts.view.state.doc.toString(),
        from: sel.from,
        to: sel.to,
        keys,
        settings: opts.citeFormatSettings ?? DEFAULT_CITE_FORMAT_SETTINGS,
        source: 'zotero'
      })
      if (insert !== null) {
        opts.view.dispatch({ changes: { from: sel.from, to: sel.to, insert }, userEvent: 'input.cite' })
        opts.view.focus()
      }
    }
    return keys
  } catch {
    opts.showToast(uiText('zoteroOffline'), 'info')
    return []
  }
}

function decodeBase64Bytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64')
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  }
  const bin = atob(b64)
  const len = bin.length
  const out = new Uint8Array(len)
  for (let j = 0; j < len; j += 1) out[j] = bin.charCodeAt(j)
  return out
}

export async function fetchPdfFromWorker(sessionId: string, rev: number, chunks: number): Promise<Uint8Array | null> {
  if (!rev || chunks <= 0 || !sessionId) return null
  const parts: Array<Uint8Array | null> = new Array(chunks).fill(null)
  let nextIdx = 0
  let aborted = false

  const workers = Array.from({ length: Math.min(CHUNK_PIPELINE_CONCURRENCY, chunks) }, async () => {
    while (!aborted) {
      const idx = nextIdx++
      if (idx >= chunks) break
      const chunk = await orca.plugin.request('latex.chunk', { sessionId, rev, index: idx })
      if (!chunk?.data) {
        aborted = true
        return
      }
      parts[idx] = decodeBase64Bytes(chunk.data)
    }
  })
  await Promise.all(workers)
  if (aborted) return null

  let total = 0
  for (const p of parts) {
    if (!p) return null
    total += p.byteLength
  }
  const merged = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    merged.set(p!, off)
    off += p!.byteLength
  }
  return merged
}

export function buildSharedDiagnosticsExtension(opts: {
  getSessionId: () => string
  getBuildRev: () => number
  hasPdf: () => boolean
  imageStore: ImageStore
  renderCrop?: (
    page: number,
    rect: { x: number; y: number; w: number; h: number },
    scale?: number,
    cacheKey?: string
  ) => Promise<HTMLCanvasElement | null>
  getPageHeightsPt?: () => number[]
  onAskAgentForIssue: (issue: Issue) => void
  onQuickFix: (issue: Issue, fix: IssueQuickFix) => void
  onJumpToLocation: (file: string, line: number) => void
}): Extension {
  return diagnosticsExtension({
    getSessionId: () => opts.getSessionId() || null,
    getBuildRev: opts.getBuildRev,
    hasPdf: opts.hasPdf,
    loadImage: (ref, baseFile) => opts.imageStore.load(ref, baseFile),
    renderCrop: opts.renderCrop,
    getPageHeightsPt: opts.getPageHeightsPt,
    onAskAgentForIssue: opts.onAskAgentForIssue,
    onQuickFix: opts.onQuickFix,
    jumpToLocation: opts.onJumpToLocation
  })
}

export function buildSharedEditorExtensions(opts: {
  isPrimary: boolean
  imageStore: ImageStore
  pictureStore: import('../pictures').PictureStore
  onSyncForward: () => void
  onSecondaryActivity: (view: EditorView) => void
  onPlainPaste?: (view: EditorView, from: number, to: number, text: string) => void
  onPlainPasteDismiss?: () => void
  onDropFiles?: (view: EditorView, files: File[], pasted: boolean) => Promise<void>
}): Extension[] {
  return [
    imageLoader.of(opts.imageStore),
    pictureRenderer.of(opts.pictureStore),
    EditorView.domEventHandlers({
      paste(event, view) {
        if (view.state.readOnly) return false
        const clip = event.clipboardData
        if (!clip) return false
        const files = Array.from(clip.files ?? []).filter((f) => isImageFile(f))
        if (files.length > 0 && opts.onDropFiles) {
          event.preventDefault()
          void opts.onDropFiles(view, files, true)
          return true
        }
        // Always let plain text paste run natively as regular paste.
        return false
      },
      drop(event, view) {
        if (view.state.readOnly || !opts.onDropFiles) return false
        const files = Array.from(event.dataTransfer?.files ?? []).filter((f) => isImageFile(f))
        if (files.length === 0) return false
        event.preventDefault()
        void opts.onDropFiles(view, files, false)
        return true
      }
    }),
    EditorView.updateListener.of((update) => {
      if (!opts.isPrimary && (update.selectionSet || update.viewportChanged)) {
        opts.onSecondaryActivity(update.view)
      }
      if (update.docChanged) {
        const pasteTr = update.transactions.find(
          (tr) => tr.isUserEvent('input.paste') && !tr.isUserEvent('input.paste.smart')
        )
        if (pasteTr && !update.state.readOnly && opts.onPlainPaste) {
          let rangeCount = 0
          let pastedFrom = 0
          let pastedTo = 0
          pasteTr.changes.iterChanges((_fromA, _toA, fromB, toB) => {
            if (toB > fromB) {
              rangeCount += 1
              pastedFrom = fromB
              pastedTo = toB
            }
          })
          if (rangeCount === 1 && pastedTo > pastedFrom) {
            opts.onPlainPaste(update.view, pastedFrom, pastedTo, update.state.doc.sliceString(pastedFrom, pastedTo))
          } else {
            opts.onPlainPasteDismiss?.()
          }
        } else {
          opts.onPlainPasteDismiss?.()
        }
      }
    })
  ]
}

export async function openSecondaryEditorState(opts: {
  cleanRel: string
  prevRel?: string
  loc: Loc
  secondaryEditorHostEl: HTMLElement
  secondaryView: EditorView | null
  secondaryStateCache: Map<string, EditorState>
  docKey: string
  editorMode: Mode
  boundariesMode: boolean
  spellcheck: boolean
  readDocSession: (key: string) => { secondaryRel?: string; secondaryCursor?: { anchor: number; head: number }; secondaryScrollTop?: number }
  scheduleOverlaySync: () => void
  diagnosticsExtension?: Extension
  reviewExtensions?: Extension[]
  sharedExtensions: Extension[]
}): Promise<EditorView> {
  let view = opts.secondaryView
  if (view && opts.prevRel && opts.prevRel !== opts.cleanRel) {
    opts.secondaryStateCache.set(opts.prevRel, view.state)
  }
  const cached = opts.secondaryStateCache.get(opts.cleanRel)
  if (!cached) {
    const res = await orca.plugin.request('project.readFile', { ...opts.loc, rel: opts.cleanRel })
    if (view) view.destroy()
    view = createEditor({
      parent: opts.secondaryEditorHostEl,
      text: res?.text ?? '',
      readOnly: false,
      mode: opts.editorMode,
      boundaries: opts.boundariesMode,
      fileName: opts.cleanRel,
      spellcheck: opts.spellcheck,
      onLocalChange: () => opts.scheduleOverlaySync(),
      onUpdate: () => {},
      diagnostics: opts.diagnosticsExtension,
      review: opts.reviewExtensions,
      extensions: opts.sharedExtensions
    })
    opts.secondaryStateCache.set(opts.cleanRel, view.state)
  } else if (!view) {
    view = createEditor({
      parent: opts.secondaryEditorHostEl,
      text: cached.doc.toString(),
      readOnly: false,
      mode: opts.editorMode,
      boundaries: opts.boundariesMode,
      fileName: opts.cleanRel,
      spellcheck: opts.spellcheck,
      onLocalChange: () => opts.scheduleOverlaySync(),
      onUpdate: () => {},
      diagnostics: opts.diagnosticsExtension,
      review: opts.reviewExtensions,
      extensions: opts.sharedExtensions
    })
  } else {
    view.setState(cached)
    setMode(view, opts.editorMode, opts.cleanRel)
  }
  if (opts.docKey) {
    const ds = opts.readDocSession(opts.docKey)
    if (ds.secondaryRel === opts.cleanRel && ds.secondaryCursor) {
      const len = view.state.doc.length
      view.dispatch({
        selection: {
          anchor: Math.min(ds.secondaryCursor.anchor, len),
          head: Math.min(ds.secondaryCursor.head, len)
        }
      })
      if (typeof ds.secondaryScrollTop === 'number') {
        view.scrollDOM.scrollTop = ds.secondaryScrollTop
      }
    }
  }
  void editorIsTexFile
  return view
}

export function extOfRel(rel: string): string {
  const clean = rel.replace(/\\/g, '/')
  const base = clean.slice(clean.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  return dot >= 0 ? base.slice(dot + 1).toLowerCase() : ''
}

function normRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '')
}

function dirOfRel(rel: string): string {
  const n = normRel(rel)
  const idx = n.lastIndexOf('/')
  return idx >= 0 ? n.slice(0, idx) : ''
}

export interface WordStatsResult {
  words: number
  chars: number
  lines: number
}

function countLinesFast(text: string): number {
  if (!text) return 1
  let lines = 1
  let pos = text.indexOf('\n')
  while (pos !== -1) {
    lines += 1
    pos = text.indexOf('\n', pos + 1)
  }
  return lines
}

export function computeWordStats(text: string, isTex: boolean): WordStatsResult {
  const lines = countLinesFast(text)
  const source = isTex ? text.replace(/(^|[^\\])%.*$/gm, '$1') : text
  const chars = source.length
  let words = 0
  let inWord = false
  for (let i = 0; i < source.length; i += 1) {
    const code = source.charCodeAt(i)
    const ws = code === 32 || code === 9 || code === 10 || code === 13 || code === 12
    if (ws) {
      inWord = false
    } else if (!inWord) {
      inWord = true
      words += 1
    }
  }
  return { words, chars, lines }
}

export function buildLatexTableSnippet(rows: number, cols: number): string {
  const r = Math.max(1, Math.min(20, Math.round(rows)))
  const c = Math.max(1, Math.min(12, Math.round(cols)))
  const colSpec = 'l'.repeat(c)
  const headerCells = Array.from({ length: c }, (_, i) => `Col ${i + 1}`).join(' & ')
  const bodyRows = Array.from({ length: Math.max(1, r - 1) }, () =>
    `    ${Array.from({ length: c }, () => '\\dots').join(' & ')} \\\\`
  ).join('\n')
  return [
    '\\begin{table}[htbp]',
    '  \\centering',
    '  \\caption{#{Table caption}}',
    `  \\begin{tabular}{${colSpec}}`,
    '    \\toprule',
    `    ${headerCells} \\\\`,
    '    \\midrule',
    bodyRows,
    '    \\bottomrule',
    '  \\end{tabular}',
    '\\end{table}'
  ].join('\n')
}

export interface EditorWiringDeps {
  getSessionId: () => string
  getLoc?: () => Loc
  getLocation: () => TexLocation | null
  getCitations?: () => readonly CitationEntry[]
  getBibFiles?: () => readonly string[]
  getPackages?: () => readonly string[]
  getCiteFormatSettings?: () => CiteFormatSettings
  pastePillHostEl?: HTMLElement | null
  getActiveRel: () => string
  getActiveView: () => EditorView
  getPrimaryView: () => EditorView
  getSecondaryView: () => EditorView | null
  getToolbar: () => ToolbarController
  getImageStore: () => ImageStore
  isTexFile: (rel: string) => boolean
  jumpToProjectLocation: (fileOrRel: string | null | undefined, line: number, revealSource: boolean) => Promise<void>
  openReviewComposer: (mode: 'comment' | 'suggestion') => void
  onPickCitation: (query?: string, insertCite?: boolean) => Promise<string[]>
  onAfterBibChange?: () => void
  showToast: (message: string, variant?: 'info' | 'success' | 'error') => void
  onSpellcheckChanged?: (enabled: boolean) => void
  initialSmartIndent?: boolean
  onSmartIndentChanged?: (enabled: boolean) => void
  onWordStatsChanged?: (stats: WordStatsResult) => void
}

export interface EditorWiringController {
  isSpellcheckEnabled(): boolean
  setSpellcheckEnabled(enabled: boolean, opts?: { persist?: boolean }): void
  toggleSpellcheck(): void
  isSmartIndentEnabled(): boolean
  setSmartIndentEnabled(enabled: boolean, opts?: { persist?: boolean }): void
  toggleSmartIndent(): void
  updateWordStats(): void
  scheduleWordStatsUpdate(delayMs?: number): void
  insertSymbol(cmd: string): void
  insertTableSize(rows: number, cols: number): void
  runFormatAction(action: FormatAction): void
  runEditAction(action: EditAction): void
  jumpToTarget(target: JumpTarget): Promise<void>
  openCiteModal(opts?: { initialQuery?: string }): void
  refreshCiteEntries(): void
  handlePlainPaste(targetView: EditorView, from: number, to: number, text: string): void
  dismissPastePill(): void
  convertSelectionWithSmartPaste(targetView: EditorView, from: number, to: number, text: string): Promise<boolean>
  handleSmartPasteText(targetView: EditorView, text: string): Promise<boolean>
  handleDroppedImages(files: File[], pasted: boolean): Promise<void>
  insertImageReference(rel: string): Promise<void>
  refreshLocale(): void
  destroy(): void
}

export function createEditorWiringController(deps: EditorWiringDeps): EditorWiringController {
  let spellcheckEnabled = true
  let smartIndentEnabled = deps.initialSmartIndent ?? true
  let citeModal: CiteModalController | null = null
  let zoteroAvailable = false
  let activePastePill: HTMLElement | null = null
  let pastePillTimer: number | null = null
  let wordStatsTimer: number | null = null

  function insertCiteKeyIntoView(view: EditorView, key: string): void {
    const sel = view.state.selection.main
    const { insert } = computeCitationInsertion({
      docText: view.state.doc.toString(),
      from: sel.from,
      to: sel.to,
      keys: key,
      settings: deps.getCiteFormatSettings?.() ?? DEFAULT_CITE_FORMAT_SETTINGS,
      source: 'cite-modal'
    })
    if (insert !== null) {
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert },
        selection: { anchor: sel.from + insert.length },
        userEvent: 'input.cite'
      })
      view.focus()
      updateWordStats()
    }
  }

  async function resolveBibIdentifier(query: string) {
    const loc = deps.getLoc?.() ?? {}
    const sid = deps.getSessionId() || loc.sessionId
    const res = await orca.plugin.request('bib.resolve', {
      ...loc,
      ...(sid ? { sessionId: sid } : {}),
      identifier: query
    })
    if (res?.ok && !res.duplicateOf && typeof res.bibtex === 'string' && res.bibtex.trim()) {
      const persisted = await insertBibtexIntoProject(res.bibtex, { key: res.key }, res.bibFile)
      if (persisted && typeof persisted === 'object') {
        return {
          ...res,
          key: persisted.key,
          duplicateOf: persisted.duplicateOf,
          bibFile: persisted.bibFile ?? res.bibFile
        }
      }
      return res
    }
    if (res?.ok && (res.key || res.duplicateOf)) {
      deps.onAfterBibChange?.()
      if (res.key && !res.duplicateOf && res.bibFile) {
        deps.showToast(uiText('citeAdded', { key: res.key, file: res.bibFile }), 'success')
      }
    }
    return res
  }

  async function insertBibtexIntoProject(
    bibtex: string,
    meta?: Partial<CrossrefSearchResult>,
    targetBibFile?: string
  ): Promise<CiteResolveOutput> {
    const loc = deps.getLoc?.() ?? {}
    const bibFile = targetBibFile || deps.getBibFiles?.()[0] || 'references.bib'
    const headerMatch = bibtex.match(/^\s*@([A-Za-z]+)\s*\{\s*([^,\s]+)\s*,/m)
    const baseKey = (headerMatch?.[2] || meta?.key || `ref${Date.now()}`).trim()
    const extractedTitle = meta?.title?.trim() || bibtex.match(/\btitle\s*=\s*\{([^}]+)\}/i)?.[1]?.trim() || ''
    const cleanTitle = extractedTitle.toLowerCase()
    const existingHit = deps.getCitations?.().find(
      (entry) =>
        entry.key === baseKey ||
        (cleanTitle.length > 8 && (entry.title || '').trim().toLowerCase() === cleanTitle)
    )
    if (existingHit) {
      return { ok: true, duplicateOf: existingHit.key, bibFile, summary: extractedTitle || undefined, entry: existingHit }
    }

    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const hasKeyInText = (text: string, key: string) =>
      new RegExp(`@[A-Za-z]+\\s*\\{\\s*${esc(key)}\\s*,`, 'i').test(text)

    const appendToExisting = async (existing: { text: string; sha256: string }): Promise<CiteResolveOutput> => {
      if (hasKeyInText(existing.text, baseKey) && cleanTitle && existing.text.toLowerCase().includes(cleanTitle)) {
        return { ok: true, duplicateOf: baseKey, bibFile, summary: extractedTitle || undefined }
      }
      let finalKey = baseKey
      let suffix = 2
      while (hasKeyInText(existing.text, finalKey)) {
        finalKey = `${baseKey}_${suffix}`
        suffix += 1
      }
      const entryText =
        finalKey !== baseKey && headerMatch
          ? bibtex.replace(headerMatch[0], `@${headerMatch[1]}{${finalKey},`)
          : bibtex
      const nextText = `${existing.text.trimEnd() ? `${existing.text.trimEnd()}\n\n` : ''}${entryText.trimEnd()}\n`
      await orca.plugin.request('project.writeFile', {
        ...loc,
        rel: bibFile,
        text: nextText,
        baseSha256: existing.sha256
      })
      deps.onAfterBibChange?.()
      deps.showToast(uiText('citeAdded', { key: finalKey, file: bibFile }), 'success')
      return { ok: true, key: finalKey, bibFile, summary: extractedTitle || undefined }
    }

    try {
      const existing = await orca.plugin.request('project.readFile', { ...loc, rel: bibFile })
      return await appendToExisting(existing)
    } catch {
      const entryText = `${bibtex.trimEnd()}\n`
      try {
        await orca.plugin.request('project.createFile', { ...loc, rel: bibFile, text: entryText })
        deps.onAfterBibChange?.()
        deps.showToast(uiText('citeAdded', { key: baseKey, file: bibFile }), 'success')
        return { ok: true, key: baseKey, bibFile, summary: extractedTitle || undefined }
      } catch {
        const existing = await orca.plugin.request('project.readFile', { ...loc, rel: bibFile })
        return await appendToExisting(existing)
      }
    }
  }

  function ensureCiteModal(): CiteModalController {
    if (citeModal) return citeModal
    citeModal = createCiteModal({
      getEntries: () => deps.getCitations?.() ?? [],
      onInsertCitation: (key) => {
        insertCiteKeyIntoView(deps.getActiveView(), key)
      },
      onResolveIdentifier: (query) => resolveBibIdentifier(query),
      onSearchOnline: async (query) => {
        const loc = deps.getLoc?.() ?? {}
        const sid = deps.getSessionId() || loc.sessionId
        const res = await orca.plugin.request('bib.search', {
          ...loc,
          ...(sid ? { sessionId: sid } : {}),
          query
        })
        if (!res?.ok) {
          throw new Error(res?.message || 'Crossref search failed')
        }
        return res.results ?? []
      },
      onInsertBibtex: (bibtex, meta) => insertBibtexIntoProject(bibtex, meta),
      onPickZotero: (query) => deps.onPickCitation(query, true),
      zoteroAvailable
    })
    return citeModal
  }

  function openCiteModal(opts: { initialQuery?: string } = {}): void {
    const modal = ensureCiteModal()
    modal.open({
      entries: deps.getCitations?.() ?? [],
      initialQuery: opts.initialQuery,
      zoteroAvailable
    })
    if (typeof orca !== 'undefined' && orca.plugin?.request) {
      void orca.plugin
        .request('bib.zoteroStatus', null)
        .then((st) => {
          zoteroAvailable = Boolean(st?.running && st?.betterBibTex)
          modal.setZoteroAvailable(zoteroAvailable)
        })
        .catch(() => {
          zoteroAvailable = false
          modal.setZoteroAvailable(false)
        })
    }
  }

  function syncSpellcheckViews(): void {
    setSpellcheck(deps.getPrimaryView(), spellcheckEnabled)
    const sec = deps.getSecondaryView()
    if (sec) setSpellcheck(sec, spellcheckEnabled)
    deps.getToolbar().setSpellcheckEnabled?.(spellcheckEnabled)
  }

  function setSpellcheckEnabled(enabled: boolean, opts: { persist?: boolean } = {}): void {
    spellcheckEnabled = Boolean(enabled)
    syncSpellcheckViews()
    if (opts.persist !== false) {
      deps.onSpellcheckChanged?.(spellcheckEnabled)
    }
  }

  function syncSmartIndentViews(): void {
    setSmartIndent(deps.getPrimaryView(), smartIndentEnabled)
    const sec = deps.getSecondaryView()
    if (sec) setSmartIndent(sec, smartIndentEnabled)
    deps.getToolbar().setSmartIndentEnabled?.(smartIndentEnabled)
  }

  function setSmartIndentEnabled(enabled: boolean, opts: { persist?: boolean } = {}): void {
    smartIndentEnabled = Boolean(enabled)
    syncSmartIndentViews()
    if (opts.persist !== false) {
      deps.onSmartIndentChanged?.(smartIndentEnabled)
    }
  }

  function updateWordStats(): void {
    if (wordStatsTimer !== null) {
      window.clearTimeout(wordStatsTimer)
      wordStatsTimer = null
    }
    const view = deps.getActiveView()
    const rel = deps.getActiveRel()
    const stats = computeWordStats(view.state.doc.toString(), deps.isTexFile(rel))
    deps.getToolbar().setWordStats?.({ words: stats.words, chars: stats.chars })
    deps.onWordStatsChanged?.(stats)
  }

  function scheduleWordStatsUpdate(delayMs = 180): void {
    if (wordStatsTimer !== null) window.clearTimeout(wordStatsTimer)
    wordStatsTimer = window.setTimeout(() => {
      wordStatsTimer = null
      updateWordStats()
    }, delayMs)
  }

  function insertSymbol(cmd: string): void {
    const view = deps.getActiveView()
    insertSnippet(view, cmd)
    view.focus()
  }

  function insertTableSize(rows: number, cols: number): void {
    const view = deps.getActiveView()
    insertBlock(view, buildLatexTableSnippet(rows, cols))
    view.focus()
  }

  function runFormatAction(action: FormatAction): void {
    const view = deps.getActiveView()
    switch (action) {
      case 'bold':
        toggleFormat('textbf')(view)
        break
      case 'italic':
        toggleFormat('textit')(view)
        break
      case 'math':
        insertInlineMath(view)
        break
      case 'section':
        setHeading('section')(view)
        break
      case 'figure':
        insertBlock(
          view,
          '\\begin{figure}[htbp]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{#{figure}}\n  \\caption{#{Caption}}\n  \\label{fig:#{label}}\n\\end{figure}'
        )
        break
      case 'table':
        insertTableSize(3, 3)
        break
      case 'link':
        insertLink(view)
        break
    }
    view.focus()
  }

  function runEditAction(action: EditAction): void {
    const view = deps.getActiveView()
    if (view.state.readOnly) {
      deps.showToast(uiText('readOnly'), 'info')
      return
    }
    switch (action) {
      case 'toggle-comment':
        toggleComment(view)
        break
      case 'indent':
        indentMore(view)
        break
      case 'outdent':
        indentLess(view)
        break
      case 'reindent':
        reindentLatexSelection(view)
        break
      case 'wrap-env':
        wrapInEnvironment(view)
        break
      case 'align-table':
        if (!alignTableColumns(view)) {
          deps.showToast(uiText('alignTableNotInTable'), 'info')
        }
        break
      case 'bullet-list':
        insertList(view, 'itemize')
        break
      case 'numbered-list':
        insertList(view, 'enumerate')
        break
      case 'move-line-up':
        moveLineUp(view)
        break
      case 'move-line-down':
        moveLineDown(view)
        break
      case 'duplicate-line':
        copyLineDown(view)
        break
      case 'delete-line':
        deleteLine(view)
        break
    }
    view.focus()
  }

  async function jumpToTarget(target: JumpTarget): Promise<void> {
    switch (target.kind) {
      case 'label':
        if (target.localPos !== undefined) {
          const view = deps.getActiveView()
          view.dispatch({
            selection: { anchor: target.localPos },
            scrollIntoView: true,
            userEvent: 'select.jump'
          })
          view.focus()
          return
        }
        if (target.rel) {
          await deps.jumpToProjectLocation(target.rel, target.line ?? 1, true)
        }
        return
      case 'macro':
        if (target.localPos !== undefined) {
          const view = deps.getActiveView()
          view.dispatch({
            selection: { anchor: target.localPos },
            scrollIntoView: true,
            userEvent: 'select.jump'
          })
          view.focus()
          return
        }
        if (target.rel) {
          await deps.jumpToProjectLocation(target.rel, 1, true)
        }
        return
      case 'cite':
        if (target.rel) {
          await deps.jumpToProjectLocation(target.rel, target.line ?? 1, true)
        } else if (target.line) {
          jumpToLine(deps.getActiveView(), target.line, { revealSource: true, focus: true })
        }
        return
      case 'file':
        if (target.rel) {
          await deps.jumpToProjectLocation(target.rel, 1, true)
        }
        return
    }
  }

  function dismissPastePill(): void {
    if (pastePillTimer !== null) {
      window.clearTimeout(pastePillTimer)
      pastePillTimer = null
    }
    if (activePastePill) {
      activePastePill.remove()
      activePastePill = null
    }
  }

  async function applySmartConversionToRange(
    targetView: EditorView,
    from: number,
    to: number,
    expectedText: string,
    precomputed?: SmartPasteMatch
  ): Promise<boolean> {
    if (!deps.isTexFile(deps.getActiveRel()) || targetView.state.readOnly) return false
    try {
      const smart = precomputed ?? detectSmartPaste(expectedText, deps.getPackages?.() ?? [])
      if (!smart) return false
      const matchesRange = () =>
        from >= 0 &&
        to <= targetView.state.doc.length &&
        targetView.state.doc.sliceString(from, to) === expectedText

      if (!matchesRange()) return false

      if (smart.kind === 'citation') {
        try {
          const res = await resolveBibIdentifier(smart.identifier.raw)
          const key = (res?.key || res?.duplicateOf || '').trim()
          if (res?.ok !== false && key && targetView.dom.isConnected && matchesRange()) {
            const citeSettings = deps.getCiteFormatSettings?.() ?? DEFAULT_CITE_FORMAT_SETTINGS
            const { insert } = computeCitationInsertion({
              docText: targetView.state.doc.toString(),
              from,
              to,
              keys: key,
              settings: citeSettings,
              source: 'doi-paste'
            })
            if (insert !== null) {
              targetView.dispatch({
                changes: { from, to, insert },
                selection: { anchor: from + insert.length },
                userEvent: 'input.paste.smart'
              })
              targetView.focus()
              updateWordStats()
            } else {
              const targetFile = res?.bibFile || deps.getBibFiles?.()[0] || 'references.bib'
              deps.showToast(uiText('citeAdded', { key, file: targetFile }), 'success')
              targetView.focus()
            }
            return true
          }
        } catch {
          // Leave plain pasted text intact and notify below
        }
        deps.showToast(uiText('citeResolveFailed', { message: smart.identifier.id }), 'info')
        return false
      }

      const insertedText =
        smart.kind === 'table' || smart.kind === 'markdown' ? smart.latex : smart.urlLatex
      const changes: Array<{ from: number; to: number; insert: string }> = []
      if (smart.kind === 'table' && smart.latex.includes('\\toprule')) {
        const withPkg = addBooktabsPackage(targetView.state.doc.toString())
        if (withPkg && withPkg.to <= from) {
          changes.push({ from: withPkg.from, to: withPkg.to, insert: withPkg.insert })
        }
      }
      changes.push({ from, to, insert: insertedText })
      targetView.dispatch({
        changes,
        userEvent: 'input.paste.smart'
      })
      targetView.focus()
      deps.showToast(smartPasteActionLabel(smart.kind), 'info')
      return true
    } catch {
      return false
    }
  }

  function handlePlainPaste(targetView: EditorView, from: number, to: number, text: string): void {
    dismissPastePill()
    if (!deps.isTexFile(deps.getActiveRel()) || targetView.state.readOnly) return
    const host = deps.pastePillHostEl
    if (!host) return
    const smart = detectSmartPaste(text, deps.getPackages?.() ?? [])
    if (!smart) return

    const pill = document.createElement('div')
    pill.className = 'lt-paste-pill'
    pill.setAttribute('role', 'status')
    pill.setAttribute('aria-live', 'polite')

    const label = document.createElement('span')
    label.className = 'lt-paste-pill-label'
    label.textContent = `${uiText('pasteLabel')}:`

    const convertBtn = document.createElement('button')
    convertBtn.type = 'button'
    convertBtn.className = 'lt-btn lt-btn-sm lt-primary-btn lt-paste-convert-btn'
    const citePreview =
      smart.kind === 'citation'
        ? describeCiteFormatPreview(deps.getCiteFormatSettings?.() ?? DEFAULT_CITE_FORMAT_SETTINGS, {
            forDoiPaste: true,
            insideCiteBraces: detectCiteBraceContext(targetView.state.doc.toString(), from, to).inside
          })
        : undefined
    convertBtn.textContent = smartPasteActionLabel(smart.kind, citePreview)
    convertBtn.addEventListener('mousedown', (e) => e.preventDefault())
    convertBtn.addEventListener('click', () => {
      if (convertBtn.disabled) return
      convertBtn.disabled = true
      void applySmartConversionToRange(targetView, from, to, text, smart).finally(() => {
        dismissPastePill()
      })
    })

    const dismissBtn = document.createElement('button')
    dismissBtn.type = 'button'
    dismissBtn.className = 'lt-icon-btn lt-paste-dismiss-btn'
    dismissBtn.title = uiText('closeLabel')
    dismissBtn.setAttribute('aria-label', uiText('closeLabel'))
    dismissBtn.append(createIcon('close'))
    dismissBtn.addEventListener('mousedown', (e) => e.preventDefault())
    dismissBtn.addEventListener('click', () => {
      dismissPastePill()
      targetView.focus()
    })

    const scheduleAutoDismiss = () => {
      if (pastePillTimer !== null) window.clearTimeout(pastePillTimer)
      pastePillTimer = window.setTimeout(() => {
        if (activePastePill === pill) dismissPastePill()
      }, 9000)
    }
    const pauseAutoDismiss = () => {
      if (pastePillTimer !== null) {
        window.clearTimeout(pastePillTimer)
        pastePillTimer = null
      }
    }

    pill.addEventListener('mouseenter', pauseAutoDismiss)
    pill.addEventListener('mouseleave', scheduleAutoDismiss)
    pill.addEventListener('focusin', pauseAutoDismiss)
    pill.addEventListener('focusout', scheduleAutoDismiss)
    pill.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        dismissPastePill()
        targetView.focus()
      }
    })

    pill.append(label, convertBtn, dismissBtn)
    host.append(pill)
    activePastePill = pill
    scheduleAutoDismiss()
  }

  async function convertSelectionWithSmartPaste(
    targetView: EditorView,
    from: number,
    to: number,
    text: string
  ): Promise<boolean> {
    dismissPastePill()
    return applySmartConversionToRange(targetView, from, to, text)
  }

  async function handleSmartPasteText(targetView: EditorView, text: string): Promise<boolean> {
    if (!deps.isTexFile(deps.getActiveRel()) || targetView.state.readOnly) return false
    const sel = targetView.state.selection.main
    targetView.dispatch({
      changes: { from: sel.from, to: sel.to, insert: text },
      selection: { anchor: sel.from + text.length },
      userEvent: 'input.paste.smart'
    })
    return applySmartConversionToRange(targetView, sel.from, sel.from + text.length, text)
  }

  async function insertImageReference(rel: string): Promise<void> {
    const view = deps.getActiveView()
    const cleanRel = normRel(rel)
    const activeDir = dirOfRel(deps.getActiveRel())
    let includeTarget = cleanRel
    if (activeDir && cleanRel.startsWith(activeDir + '/')) {
      includeTarget = cleanRel.slice(activeDir.length + 1)
    }
    const snippet = wrapImageAsFigure(includeTarget)
    insertBlock(view, snippet)
    view.focus()
  }

  async function handleDroppedImages(files: File[], pasted: boolean): Promise<void> {
    const imgs = files.filter((f) => isImageFile(f))
    if (imgs.length === 0) return
    for (const file of imgs) {
      try {
        const name = imageName(file, pasted)
        const savedPath = await deps.getImageStore().save(file, name)
        if (savedPath) {
          deps.getImageStore().reload()
          await insertImageReference(savedPath)
          deps.showToast(uiText('savedFile', { path: savedPath }), 'success')
        }
      } catch (err) {
        deps.showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    }
  }

  return {
    isSpellcheckEnabled: () => spellcheckEnabled,
    setSpellcheckEnabled,
    toggleSpellcheck() {
      setSpellcheckEnabled(!spellcheckEnabled, { persist: true })
      deps.showToast(
        uiText('spellcheckStatus', { state: spellcheckEnabled ? uiText('toggleOn') : uiText('toggleOff') }),
        'info'
      )
    },
    isSmartIndentEnabled: () => smartIndentEnabled,
    setSmartIndentEnabled,
    toggleSmartIndent() {
      setSmartIndentEnabled(!smartIndentEnabled, { persist: true })
      deps.showToast(
        uiText('smartIndentStatus', { state: smartIndentEnabled ? uiText('toggleOn') : uiText('toggleOff') }),
        'info'
      )
    },
    updateWordStats,
    scheduleWordStatsUpdate,
    insertSymbol,
    insertTableSize,
    runFormatAction,
    runEditAction,
    jumpToTarget,
    openCiteModal,
    refreshCiteEntries() {
      citeModal?.setEntries(deps.getCitations?.() ?? [])
    },
    handlePlainPaste,
    dismissPastePill,
    convertSelectionWithSmartPaste,
    handleSmartPasteText,
    handleDroppedImages,
    insertImageReference,
    refreshLocale() {
      citeModal?.refreshLocale()
    },
    destroy() {
      if (wordStatsTimer !== null) {
        window.clearTimeout(wordStatsTimer)
        wordStatsTimer = null
      }
      dismissPastePill()
      citeModal?.destroy()
      citeModal = null
    }
  }
}
