import {
  Compartment,
  type EditorState,
  type Extension,
  Facet,
  type Range,
  RangeSetBuilder,
  StateEffect,
  StateField
} from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  EditorView,
  gutter,
  GutterMarker,
  hoverTooltip,
  WidgetType
} from '@codemirror/view'
import { uiText } from '../i18n/index'
import type { MacroMap } from '../latex/macros'
import { inferIssueQuickFixes } from '../latex/quick-fixes'
import type { Issue, IssueQuickFix, LiveResultsData } from '../protocol'
import { analysisField } from './analysis'
import { projectMetadataField } from './completions'
import type { LoadedImage } from './image-loader'
import { renderMath } from './math-render'
import { syncForwardBatch, type SyncForwardBatchRequester } from './sync-batch'

export const setDiagnosticsEffect = StateEffect.define<{
  issues: Issue[]
  activeFile?: string | null
}>()

/**
 * Quiet mode: hides every error/warning marker inside the writing area (line shading, underlines,
 * gutter dots, hover tooltips). Issues still reach the Issues badge, status pill, and Errors drawer.
 */
export const quietDiagnosticsFacet = Facet.define<boolean, boolean>({
  combine: (values) => values.some(Boolean)
})
export const quietDiagnosticsCompartment = new Compartment()

export function setQuietDiagnostics(view: EditorView, quiet: boolean): void {
  view.dispatch({ effects: quietDiagnosticsCompartment.reconfigure(quietDiagnosticsFacet.of(quiet)) })
}

export const setActiveDiagnosticsFileEffect = StateEffect.define<string | null>()
export const setResultsBridgeEffect = StateEffect.define<LiveResultsData | null>()

export interface DiagnosticsExtensionOptions {
  getSessionId?: () => string | null
  getBuildRev?: () => number
  hasPdf?: () => boolean
  renderCrop?: (
    page: number,
    rect: { x: number; y: number; w: number; h: number },
    scale?: number,
    cacheKey?: string
  ) => Promise<HTMLCanvasElement | null>
  getPageHeightsPt?: () => number[]
  syncForwardRequester?: SyncForwardBatchRequester
  openExternal?: (url: string) => void
  loadImage?: (ref: string, baseFile?: string) => Promise<LoadedImage | null>
  jumpToLocation?: (file: string, line: number) => void
  onAskAgentForIssue?: (issue: Issue) => void
  onQuickFix?: (issue: Issue, fix: IssueQuickFix) => void
}

export const diagnosticsHostFacet = Facet.define<DiagnosticsExtensionOptions, DiagnosticsExtensionOptions>({
  combine: (values) => values[values.length - 1] ?? {}
})

export function setDiagnostics(view: EditorView, issues: Issue[], activeFile?: string | null): void {
  view.dispatch({ effects: setDiagnosticsEffect.of({ issues, activeFile }) })
}

export function setActiveDiagnosticsFile(view: EditorView, activeFile: string | null): void {
  view.dispatch({ effects: setActiveDiagnosticsFileEffect.of(activeFile) })
}

export function setResultsBridge(view: EditorView, data: LiveResultsData | null): void {
  if (view.state.field(resultsBridgeField, false) === undefined) return
  view.dispatch({ effects: setResultsBridgeEffect.of(data) })
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
}

function issueMatchesFile(issue: Issue, activeFile: string | null, rootFile: string | null): boolean {
  if (!activeFile) return true
  const normActive = normalizePath(activeFile)
  if (!issue.file) {
    if (!rootFile) return true
    return normalizePath(rootFile) === normActive
  }
  const normIssue = normalizePath(issue.file)
  if (normIssue === normActive) return true
  if (normIssue.endsWith(`/${normActive}`) || normActive.endsWith(`/${normIssue}`)) return true
  return false
}

const SEVERITY_RANK: Record<Issue['severity'], number> = {
  error: 0,
  warning: 1,
  badbox: 2
}

interface DiagnosticsState {
  issues: Issue[]
  activeFile: string | null | undefined
  byLine: Map<number, Issue[]>
  worstByLine: Map<number, Issue['severity']>
  decorations: DecorationSet
}

const errorLineDeco = Decoration.line({ class: 'cm-lt-error-line cm-error-line' })
const warningLineDeco = Decoration.line({ class: 'cm-lt-warning-line' })
const badboxLineDeco = Decoration.line({ class: 'cm-lt-badbox-line' })
const errorUnderlineDeco = Decoration.mark({ class: 'cm-lt-diag-underline cm-lt-diag-error-underline' })
const warningUnderlineDeco = Decoration.mark({ class: 'cm-lt-diag-underline cm-lt-diag-warning-underline' })

function buildDiagnostics(
  state: EditorState,
  issues: Issue[],
  explicitActiveFile: string | null | undefined
): DiagnosticsState {
  const meta = state.field(projectMetadataField, false)
  const activeFile = explicitActiveFile !== undefined ? explicitActiveFile : (meta?.activeFile ?? null)
  const rootFile = meta?.rootFile ?? null
  const byLine = new Map<number, Issue[]>()
  const worstByLine = new Map<number, Issue['severity']>()
  const doc = state.doc

  for (const issue of issues) {
    if (issue.line === null || issue.line < 1 || issue.line > doc.lines) continue
    if (!issueMatchesFile(issue, activeFile, rootFile)) continue
    const list = byLine.get(issue.line)
    if (list) list.push(issue)
    else byLine.set(issue.line, [issue])
    const prevWorst = worstByLine.get(issue.line)
    if (!prevWorst || SEVERITY_RANK[issue.severity] < SEVERITY_RANK[prevWorst]) {
      worstByLine.set(issue.line, issue.severity)
    }
  }

  const ranges: Range<Decoration>[] = []
  const sortedLines = [...worstByLine.keys()].sort((a, b) => a - b)
  for (const lineNo of sortedLines) {
    const severity = worstByLine.get(lineNo)!
    const ln = doc.line(lineNo)
    if (severity === 'error') ranges.push(errorLineDeco.range(ln.from))
    else if (severity === 'warning') ranges.push(warningLineDeco.range(ln.from))
    else ranges.push(badboxLineDeco.range(ln.from))

    if (ln.length > 0 && severity !== 'badbox') {
      const lead = /^\s*/.exec(ln.text)?.[0].length ?? 0
      const start = ln.from + lead
      if (start < ln.to) {
        ranges.push((severity === 'error' ? errorUnderlineDeco : warningUnderlineDeco).range(start, ln.to))
      }
    }
  }

  return {
    issues,
    activeFile: explicitActiveFile,
    byLine,
    worstByLine,
    decorations: Decoration.set(ranges, true)
  }
}

export const diagnosticsField = StateField.define<DiagnosticsState>({
  create: (state) => buildDiagnostics(state, [], undefined),
  update(value, tr) {
    let issues = value.issues
    let activeFile = value.activeFile
    let dirty = false
    for (const e of tr.effects) {
      if (e.is(setDiagnosticsEffect)) {
        issues = e.value.issues
        if (e.value.activeFile !== undefined) activeFile = e.value.activeFile
        dirty = true
      } else if (e.is(setActiveDiagnosticsFileEffect)) {
        activeFile = e.value
        dirty = true
      }
    }
    const prevMetaActive = tr.startState.field(projectMetadataField, false)?.activeFile
    const nextMetaActive = tr.state.field(projectMetadataField, false)?.activeFile
    if (prevMetaActive !== nextMetaActive && activeFile === undefined) dirty = true
    if (dirty) return buildDiagnostics(tr.state, issues, activeFile)
    if (!tr.docChanged) return value
    if (value.byLine.size === 0) return value
    // Check if document line count changed; if only single-line edits, map decorations without full rebuild
    if (tr.startState.doc.lines === tr.state.doc.lines) {
      return { ...value, decorations: value.decorations.map(tr.changes) }
    }
    return buildDiagnostics(tr.state, issues, activeFile)
  },
  provide: (field) =>
    EditorView.decorations.compute([field, quietDiagnosticsFacet], (state) =>
      state.facet(quietDiagnosticsFacet) ? Decoration.none : state.field(field).decorations
    )
})

class DiagMarker extends GutterMarker {
  constructor(
    readonly severity: Issue['severity'],
    readonly title: string
  ) {
    super()
  }
  override eq(other: DiagMarker): boolean {
    return other.severity === this.severity && other.title === this.title
  }
  override toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = `cm-lt-diag-gutter-marker ${
      this.severity === 'error'
        ? 'cm-lt-diag-error'
        : this.severity === 'warning'
          ? 'cm-lt-diag-warning'
          : 'cm-lt-diag-badbox'
    }`
    el.textContent = this.severity === 'error' ? '●' : '▲'
    el.title = this.title
    el.setAttribute('aria-label', this.title)
    return el
  }
}

const diagGutter = gutter({
  class: 'cm-lt-diag-gutter',
  lineMarker(view, line) {
    if (view.state.facet(quietDiagnosticsFacet)) return null
    const diag = view.state.field(diagnosticsField, false)
    if (!diag || diag.byLine.size === 0) return null
    const lineNo = view.state.doc.lineAt(line.from).number
    const list = diag.byLine.get(lineNo)
    const worst = diag.worstByLine.get(lineNo)
    if (!list || !worst) return null
    const title = list.map((i) => i.message).join('\n')
    return new DiagMarker(worst, title)
  },
  lineMarkerChange(update) {
    return (
      update.state.field(diagnosticsField, false) !== update.startState.field(diagnosticsField, false) ||
      update.state.facet(quietDiagnosticsFacet) !== update.startState.facet(quietDiagnosticsFacet)
    )
  }
})

export function quickFixLabel(fix: IssueQuickFix): string {
  if (fix.label) return fix.label
  switch (fix.kind) {
    case 'usepackage':
      return uiText('quickFixAddPkg', { pkg: fix.value })
    case 'shell-escape':
      return uiText('quickFixEnableShellEscape')
    case 'cite-resolve':
      return uiText('quickFixResolveCite', { key: fix.value })
    case 'tlmgr':
      return uiText('quickFixRunTlmgr', { pkg: fix.value })
  }
}

export function buildDiagnosticsTooltipDOM(
  list: readonly Issue[],
  host: DiagnosticsExtensionOptions
): HTMLElement {
  const dom = document.createElement('div')
  dom.className = 'cm-lt-diag-tooltip cm-latex-hover'
  for (const issue of list) {
    const row = document.createElement('div')
    row.className = `cm-lt-diag-tooltip-row cm-lt-diag-${issue.severity}`
    const badge = document.createElement('span')
    badge.className = 'cm-lt-diag-badge'
    badge.textContent = issue.severity === 'error' ? '●' : '▲'
    const text = document.createElement('span')
    text.className = 'cm-lt-diag-msg'
    text.textContent = issue.message
    row.append(badge, text)
    if (issue.requirement) {
      const req = document.createElement('span')
      req.className = 'cm-lt-diag-req'
      req.textContent = ` [${issue.requirement}]`
      row.append(req)
    }
    const fixes = inferIssueQuickFixes(issue)
    if ((fixes.length > 0 && host.onQuickFix) || host.onAskAgentForIssue) {
      const actions = document.createElement('div')
      actions.className = 'cm-lt-diag-actions'
      if (host.onQuickFix) {
        for (const fix of fixes) {
          const fixBtn = document.createElement('button')
          fixBtn.type = 'button'
          fixBtn.className = 'lt-btn lt-btn-sm cm-lt-diag-fix-btn'
          fixBtn.dataset.fixKind = fix.kind
          fixBtn.dataset.fixValue = fix.value
          fixBtn.textContent = quickFixLabel(fix)
          fixBtn.addEventListener('click', (e) => {
            e.preventDefault()
            e.stopPropagation()
            host.onQuickFix?.(issue, fix)
          })
          actions.append(fixBtn)
        }
      }
      if (host.onAskAgentForIssue) {
        const askBtn = document.createElement('button')
        askBtn.type = 'button'
        askBtn.className = 'lt-btn lt-btn-sm cm-lt-diag-ask-btn'
        askBtn.textContent = uiText('askAgentToFix')
        askBtn.addEventListener('click', (e) => {
          e.preventDefault()
          e.stopPropagation()
          host.onAskAgentForIssue?.(issue)
        })
        actions.append(askBtn)
      }
      row.append(actions)
    }
    dom.append(row)
  }
  return dom
}

const diagHoverTooltip = hoverTooltip(
  (view, pos) => {
    if (view.state.facet(quietDiagnosticsFacet)) return null
    const diag = view.state.field(diagnosticsField, false)
    if (!diag || diag.byLine.size === 0) return null
    const ln = view.state.doc.lineAt(pos)
    const list = diag.byLine.get(ln.number)
    if (!list || list.length === 0) return null
    return {
      pos: ln.from,
      end: ln.to,
      above: true,
      create: () => {
        const host = view.state.facet(diagnosticsHostFacet)
        return { dom: buildDiagnosticsTooltipDOM(list, host) }
      }
    }
  },
  { hoverTime: 220 }
)

const CITE_CMDS = new Set([
  'cite', 'citep', 'citet', 'citealp', 'citeauthor', 'citeyear',
  'parencite', 'textcite', 'autocite', 'footcite', 'nocite'
])
const REF_CMDS = new Set(['ref', 'eqref', 'autoref', 'Autoref', 'cref', 'Cref', 'pageref', 'nameref'])

function resolveExternalPaperUrl(entry: { doi?: string; arxiv?: string; url?: string }): string | null {
  if (entry.doi) {
    const clean = entry.doi.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').trim()
    if (clean) return `https://doi.org/${encodeURIComponent(clean).replace(/%2F/gi, '/')}`
  }
  if (entry.arxiv) {
    const clean = entry.arxiv.replace(/^arXiv:/i, '').trim()
    if (clean) return `https://arxiv.org/abs/${encodeURIComponent(clean)}`
  }
  if (entry.url && /^https?:\/\//i.test(entry.url.trim())) {
    return entry.url.trim()
  }
  return null
}

function expandPeekRect(
  boxes: ReadonlyArray<{ x: number; y: number; w: number; h: number }>,
  cmd: string,
  key: string,
  pageHeightPt: number,
  hasFullEnvSpan = false
): { x: number; y: number; w: number; h: number } {
  const minX = Math.min(...boxes.map((b) => b.x))
  const minY = Math.min(...boxes.map((b) => b.y))
  const maxX = Math.max(...boxes.map((b) => b.x + b.w))
  const maxY = Math.max(...boxes.map((b) => b.y + b.h))

  const isEq = cmd === 'eqref' || /^eq[:_]/i.test(key)
  const isFloat = /^(fig|tab|alg|lst)[:_]/i.test(key)
  const padX = isEq ? 36 : hasFullEnvSpan ? 24 : 48
  const padTop = hasFullEnvSpan ? 18 : isEq ? 16 : isFloat ? 190 : 40
  const padBottom = hasFullEnvSpan ? 18 : isEq ? 16 : isFloat ? 32 : 48

  const x = Math.max(0, minX - padX)
  const y = Math.max(0, minY - padTop)
  const w = Math.max(120, maxX - minX + padX * 2)
  const maxH = Math.max(80, pageHeightPt - y)
  const h = Math.min(maxH, Math.max(44, maxY - minY + padTop + padBottom))
  return { x, y, w, h }
}

function cleanPlainCaptionSegment(raw: string): string {
  return raw
    .replace(/\\\\(?:\[[^\]]*\])?/g, ' ')
    .replace(/\\(?:textbf|textit|emph|texttt|textrm|textsf|textsc)\{([^{}]*)\}/g, '$1')
    .replace(/\\(?:label|centering|medskip|smallskip|bigskip|newline)\b(?:\{[^{}]*\})?/g, '')
    .replace(/\\([%&#_{}$])/g, '$1')
    .replace(/~/g, '\u00a0')
    .replace(/\s+/g, ' ')
}

/**
 * Renders a LaTeX float caption into a DOM fragment, converting `$...$` and `\(...\)`
 * inline math with KaTeX (`trust: false`) while escaping/cleaning plain text segments.
 */
export function renderCaptionWithKatex(
  caption: string,
  macros: MacroMap = {},
  macrosKey = '{}'
): DocumentFragment {
  const frag = document.createDocumentFragment()
  const clean = caption.trim()
  if (!clean) return frag

  // Tokenize unescaped $...$ and \(...\) math spans
  const mathRe = /(?<!\\)\$([^$]+?)(?<!\\)\$|\\\((.+?)\\\)/gs
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = mathRe.exec(clean)) !== null) {
    if (match.index > cursor) {
      const text = cleanPlainCaptionSegment(clean.slice(cursor, match.index))
      if (text) frag.append(document.createTextNode(text))
    }
    const formula = (match[1] ?? match[2] ?? '').trim()
    if (formula) {
      const span = document.createElement('span')
      span.className = 'cm-lt-caption-math'
      span.innerHTML = renderMath(formula, false, macros, macrosKey).html
      frag.append(span)
    }
    cursor = match.index + match[0].length
  }
  if (cursor < clean.length) {
    const tail = cleanPlainCaptionSegment(clean.slice(cursor))
    if (tail) frag.append(document.createTextNode(tail))
  }
  return frag
}

function sampleSpanLines(startLine: number, endLine: number, maxSamples = 24): number[] {
  const lo = Math.max(1, Math.min(startLine, endLine))
  const hi = Math.max(lo, Math.max(startLine, endLine))
  const total = hi - lo + 1
  if (total <= maxSamples) {
    return Array.from({ length: total }, (_, i) => lo + i)
  }
  const out = new Set<number>([lo, hi])
  for (let i = 1; i < maxSamples - 1; i += 1) {
    out.add(Math.round(lo + (i * (hi - lo)) / (maxSamples - 1)))
  }
  return [...out].sort((a, b) => a - b)
}

const refCiteHoverTooltip = hoverTooltip(
  (view, pos) => {
    const a = view.state.field(analysisField, false)
    if (!a) return null
    const meta = view.state.field(projectMetadataField, false)
    const host = view.state.facet(diagnosticsHostFacet)
    for (const c of a.scan.constructs) {
      if (c.from > pos) break
      if (c.kind !== 'ref' || c.to < pos || c.keys.length === 0) continue
      const isCite = CITE_CMDS.has(c.cmd)
      const isRef = REF_CMDS.has(c.cmd)
      if (!isCite && !isRef) continue
      return {
        pos: c.from,
        end: c.to,
        above: true,
        create: () => {
          const dom = document.createElement('div')
          dom.className = 'cm-lt-hover-tooltip cm-latex-hover'
          let disposed = false

          for (const key of c.keys) {
            const item = document.createElement('div')
            item.className = 'cm-lt-hover-entry'
            if (isCite) {
              const projCite = meta?.citations.find((entry) => entry.key === key)
              const localCite = a.citations.get(key)
              if (projCite) {
                const head = document.createElement('div')
                head.className = 'cm-lt-hover-title'
                head.textContent = `${projCite.number ? `[${projCite.number}] ` : ''}${projCite.title || key}`
                const sub = document.createElement('div')
                sub.className = 'cm-lt-hover-meta'
                sub.textContent = [projCite.author, projCite.year, projCite.venue].filter(Boolean).join(' · ') || key
                item.append(head, sub)

                if (projCite.abstract) {
                  const abs = document.createElement('div')
                  abs.className = 'cm-lt-hover-abstract'
                  abs.textContent =
                    projCite.abstract.length > 260 ? `${projCite.abstract.slice(0, 259)}…` : projCite.abstract
                  item.append(abs)
                }

                const extUrl = resolveExternalPaperUrl(projCite)
                if (extUrl) {
                  const actions = document.createElement('div')
                  actions.className = 'cm-lt-hover-actions'
                  const openBtn = document.createElement('button')
                  openBtn.type = 'button'
                  openBtn.className = 'lt-btn lt-btn-sm'
                  openBtn.textContent = uiText('openDoiOrArxiv')
                  openBtn.addEventListener('click', (e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    if (host.openExternal) host.openExternal(extUrl)
                    else if (typeof orca !== 'undefined') void orca.shell?.openExternal(extUrl).catch(() => undefined)
                  })
                  actions.append(openBtn)
                  item.append(actions)
                }
              } else if (localCite) {
                const head = document.createElement('div')
                head.className = 'cm-lt-hover-title'
                head.textContent = `[${localCite}] ${key}`
                item.append(head)
              } else {
                item.classList.add('cm-lt-undefined-key', 'cm-undefined-key')
                item.textContent = uiText('undefinedCitation', { key })
              }
            } else {
              const projLabel = meta?.labels.find((entry) => entry.name === key)
              const localLabel = a.labels.get(key)
              if (projLabel) {
                const loc = projLabel.rel ?? projLabel.file
                const titleText = `${projLabel.number ? `#${projLabel.number} · ` : ''}${key}${loc ? ` (${loc}:${projLabel.line})` : ''}`
                if (host.jumpToLocation && loc) {
                  const headBtn = document.createElement('button')
                  headBtn.type = 'button'
                  headBtn.className = 'cm-lt-hover-title cm-lt-hover-jump'
                  headBtn.textContent = titleText
                  headBtn.title = uiText('diagnosticsJumpTo', { target: `${loc}:${projLabel.line}` })
                  headBtn.addEventListener('click', (e) => {
                    e.preventDefault()
                    e.stopPropagation()
                    host.jumpToLocation?.(loc, projLabel.line)
                  })
                  item.append(headBtn)
                } else {
                  const head = document.createElement('div')
                  head.className = 'cm-lt-hover-title'
                  head.textContent = titleText
                  item.append(head)
                }

                if (projLabel.caption) {
                  const cap = document.createElement('div')
                  cap.className = 'cm-lt-hover-caption'
                  cap.append(renderCaptionWithKatex(projLabel.caption, a.macros, a.macrosKey))
                  item.append(cap)
                } else if (projLabel.context) {
                  const ctx = document.createElement('div')
                  ctx.className = 'cm-lt-hover-meta'
                  ctx.textContent = projLabel.context
                  item.append(ctx)
                }

                const sessionId = host.getSessionId?.()
                const graphics = projLabel.graphics ?? []
                const canRenderPdfCrop = Boolean(sessionId && host.hasPdf?.() && host.renderCrop)
                const canTryGraphic = Boolean(graphics.length > 0 && host.loadImage)

                if (canTryGraphic || canRenderPdfCrop) {
                  const peekBox = document.createElement('div')
                  peekBox.className = 'cm-lt-pdf-peek'
                  peekBox.textContent = uiText('pdfPeekLoading')
                  if (host.jumpToLocation && loc) {
                    peekBox.classList.add('is-clickable')
                    peekBox.title = uiText('diagnosticsJumpTo', { target: `${loc}:${projLabel.line}` })
                    peekBox.addEventListener('click', (e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      host.jumpToLocation?.(loc, projLabel.line)
                    })
                  }
                  item.append(peekBox)

                  const rev = host.getBuildRev?.() ?? 0
                  const targetFile = projLabel.rel ?? projLabel.file
                  const targetLine = projLabel.line
                  void (async () => {
                    try {
                      if (canTryGraphic && host.loadImage) {
                        const loaded = await host.loadImage(graphics[0], targetFile).catch(() => null)
                        if (disposed) return
                        if (loaded && loaded.url) {
                          const img = document.createElement('img')
                          img.className = 'lt-pdf-peek-img'
                          img.src = loaded.url
                          img.alt = projLabel.caption || key
                          peekBox.replaceChildren(img)
                          return
                        }
                      }

                      if (!canRenderPdfCrop || !sessionId) {
                        peekBox.remove()
                        return
                      }

                      const hasEnvSpan =
                        typeof projLabel.envStartLine === 'number' &&
                        typeof projLabel.envEndLine === 'number' &&
                        projLabel.envEndLine >= projLabel.envStartLine
                      const probeLines = hasEnvSpan
                        ? sampleSpanLines(projLabel.envStartLine!, projLabel.envEndLine!)
                        : targetLine > 2
                          ? [targetLine, targetLine - 1, targetLine - 2]
                          : targetLine > 1
                            ? [targetLine, targetLine - 1]
                            : [targetLine]

                      const hits = await syncForwardBatch(
                        sessionId,
                        rev,
                        probeLines.map((line) => ({ file: targetFile, line })),
                        host.syncForwardRequester
                      )
                      if (disposed) return
                      const nonEmpty = hits.filter((h): h is NonNullable<typeof h> => Boolean(h && h.boxes.length > 0))
                      if (nonEmpty.length === 0) {
                        peekBox.remove()
                        return
                      }
                      const atOrBefore = nonEmpty
                        .filter((h) => h.line <= targetLine)
                        .sort((a, b) => Math.abs(targetLine - a.line) - Math.abs(targetLine - b.line))
                      const anchorHit =
                        atOrBefore[0] ??
                        nonEmpty.sort((a, b) => Math.abs(a.line - targetLine) - Math.abs(b.line - targetLine))[0]
                      if (!anchorHit) {
                        peekBox.remove()
                        return
                      }

                      const pageBoxes = hasEnvSpan
                        ? nonEmpty
                            .filter((h) => h.page === anchorHit.page)
                            .flatMap((h) => h.boxes)
                        : anchorHit.boxes
                      const boxes = pageBoxes.length > 0 ? pageBoxes : anchorHit.boxes
                      const heights = host.getPageHeightsPt?.() ?? []
                      const pageH = heights[anchorHit.page - 1] ?? 792
                      const rect = expandPeekRect(boxes, c.cmd, key, pageH, hasEnvSpan)
                      const canvas = await host.renderCrop!(anchorHit.page, rect, 2, `peek:${key}`)
                      if (disposed) return
                      if (!canvas) {
                        peekBox.remove()
                        return
                      }
                      canvas.className = 'lt-pdf-peek-canvas'
                      peekBox.replaceChildren(canvas)
                    } catch {
                      if (!disposed) peekBox.remove()
                    }
                  })()
                }
              } else if (localLabel) {
                const head = document.createElement('div')
                head.className = 'cm-lt-hover-title'
                head.textContent = `${localLabel.kind} ${localLabel.number}`.trim() + ` (${key})`
                item.append(head)
              } else {
                item.classList.add('cm-lt-undefined-key', 'cm-undefined-key')
                item.textContent = uiText('undefinedLabel', { key })
              }
            }
            dom.append(item)
          }
          return {
            dom,
            destroy() {
              disposed = true
            }
          }
        }
      }
    }
    return null
  },
  { hoverTime: 250 }
)

// ------------------------------------------------------------------ Live Results Bridge (#14)

export const resultsBridgeField = StateField.define<LiveResultsData | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setResultsBridgeEffect)) return e.value
    }
    return value
  }
})

interface ResMatch {
  key: string
  from: number
  to: number
}

const RES_MACRO_RE = /\\res\s*\{([^{}\s]+)\}/g

function findResOccurrences(state: EditorState): ResMatch[] {
  const doc = state.doc
  const out: ResMatch[] = []
  for (let ln = 1; ln <= doc.lines; ln += 1) {
    const line = doc.line(ln)
    const text = line.text
    if (/^\s*%/.test(text)) continue
    RES_MACRO_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = RES_MACRO_RE.exec(text)) !== null) {
      // Skip if preceded by unescaped % comment on same line
      const prefix = text.slice(0, m.index)
      if (/(?:^|[^\\])%/.test(prefix)) break
      out.push({
        key: m[1],
        from: line.from + m.index,
        to: line.from + m.index + m[0].length
      })
    }
  }
  return out
}

class StaleResultsBadgeWidget extends WidgetType {
  constructor(readonly message: string) {
    super()
  }
  override eq(other: WidgetType): boolean {
    return other instanceof StaleResultsBadgeWidget && other.message === this.message
  }
  override toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-lt-res-stale-badge'
    span.textContent = '⚠'
    span.title = this.message
    span.setAttribute('aria-label', this.message)
    return span
  }
}

function isVisualModeState(state: EditorState): boolean {
  const attrs = state.facet(EditorView.editorAttributes) as Array<{ class?: string }>
  return attrs.some((a) => String(a?.class ?? '').split(/\s+/).includes('cm-rt-visual'))
}

function buildResultsVisualDecos(state: EditorState): DecorationSet {
  const data = state.field(resultsBridgeField, false)
  if (!data || !isVisualModeState(state)) return Decoration.none

  const entryMap = new Map(data.entries.map((e) => [e.key, e.value]))
  const matches = findResOccurrences(state)
  if (matches.length === 0) return Decoration.none

  const builder = new RangeSetBuilder<Decoration>()
  for (const m of matches) {
    const missing = !entryMap.has(m.key)
    if (!data.stale && !missing) continue
    const msg = missing ? uiText('resultsMissing', { key: m.key }) : uiText('resultsStale')
    builder.add(m.from, m.to, Decoration.mark({ class: 'cm-lt-res-stale' }))
    builder.add(m.to, m.to, Decoration.widget({ widget: new StaleResultsBadgeWidget(msg), side: 1 }))
  }
  return builder.finish()
}

export const resultsVisualDecosField = StateField.define<DecorationSet>({
  create: (state) => buildResultsVisualDecos(state),
  update(value, tr) {
    const bridgeChanged = tr.effects.some((e) => e.is(setResultsBridgeEffect))
    const visualBefore = isVisualModeState(tr.startState)
    const visualAfter = isVisualModeState(tr.state)
    const data = tr.state.field(resultsBridgeField, false)
    if (!data || !visualAfter) {
      return value === Decoration.none ? value : Decoration.none
    }
    if (!tr.docChanged && !tr.reconfigured && !bridgeChanged && visualBefore === visualAfter) return value
    if (tr.docChanged && !tr.reconfigured && !bridgeChanged && visualBefore === visualAfter) {
      // Only rebuild if a changed line mentions \res or already has a stale decoration
      let mayAffectRes = false
      tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
        if (mayAffectRes) return
        if (value !== Decoration.none) {
          value.between(Math.max(0, fromA - 1), toA + 1, () => {
            mayAffectRes = true
            return false
          })
        }
        if (mayAffectRes) return
        const sLine = tr.state.doc.lineAt(Math.max(0, Math.min(tr.state.doc.length, fromB))).number
        const eLine = tr.state.doc.lineAt(Math.max(0, Math.min(tr.state.doc.length, toB))).number
        for (let ln = sLine; ln <= eLine; ln += 1) {
          if (tr.state.doc.line(ln).text.includes('\\res')) {
            mayAffectRes = true
            return
          }
        }
      })
      if (!mayAffectRes) return value.map(tr.changes)
    }
    return buildResultsVisualDecos(tr.state)
  },
  provide: (field) => EditorView.decorations.from(field)
})

function formatRelativeAge(ts: number, now = Date.now()): string {
  const sec = Math.max(0, Math.floor((now - ts) / 1000))
  if (sec < 30) return uiText('ageJustNow')
  if (sec < 60) return uiText('ageSecondsAgo', { n: sec })
  const min = Math.floor(sec / 60)
  if (min < 60) return uiText('ageMinutesAgo', { n: min })
  const hr = Math.floor(min / 60)
  return uiText('ageHoursAgo', { n: hr })
}

const resultsHoverTooltip = hoverTooltip(
  (view, pos) => {
    const data = view.state.field(resultsBridgeField, false)
    if (!data) return null
    const line = view.state.doc.lineAt(pos)
    RES_MACRO_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = RES_MACRO_RE.exec(line.text)) !== null) {
      const from = line.from + m.index
      const to = from + m[0].length
      if (pos < from || pos > to) continue
      const key = m[1]
      const hit = data.entries.find((e) => e.key === key)
      return {
        pos: from,
        end: to,
        above: true,
        create: () => {
          const dom = document.createElement('div')
          dom.className = 'cm-lt-hover-tooltip cm-latex-hover cm-lt-res-tooltip'

          const head = document.createElement('div')
          head.className = 'cm-lt-hover-title'
          head.textContent = hit ? `${key} = ${hit.value}` : uiText('resultsMissing', { key })
          dom.append(head)

          const meta = document.createElement('div')
          meta.className = 'cm-lt-hover-meta'
          meta.textContent = `${uiText('resultsSource', { file: data.sourceFile })} · ${formatRelativeAge(data.updatedAt)}`
          dom.append(meta)

          if (data.stale || !hit) {
            const warn = document.createElement('div')
            warn.className = 'cm-lt-res-warn'
            warn.textContent = `⚠ ${!hit ? uiText('resultsMissing', { key }) : uiText('resultsStale')}`
            dom.append(warn)
          }

          return { dom }
        }
      }
    }
    return null
  },
  { hoverTime: 220 }
)

export function diagnosticsExtension(options: DiagnosticsExtensionOptions = {}): Extension {
  return [
    diagnosticsHostFacet.of(options),
    diagnosticsField,
    resultsBridgeField,
    diagGutter,
    diagHoverTooltip,
    refCiteHoverTooltip,
    resultsVisualDecosField,
    resultsHoverTooltip
  ]
}
