// SPDX-License-Identifier: MIT
// Portions derived from wooseungw/rich-tex-editor (MIT, © 2026 Seungwoo Woo); modified for Lumen TeX.

import {
  type Completion,
  type CompletionContext,
  type CompletionResult,
  snippetCompletion
} from '@codemirror/autocomplete'
import { type EditorState, Facet, StateEffect, StateField } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { uiText } from '../i18n/index'
import type { CitationEntry, LabelEntry } from '../protocol'
import { type Analysis, analysisField } from './analysis'
import {
  type CiteHit,
  type LabelHit,
  citeIndex,
  labelIndex,
  matchRangesOnKey,
  normalize,
  searchCitations,
  searchLabels
} from './bib-search'

export interface ProjectFilesMetadata {
  tex: string[]
  images: string[]
  bib: string[]
}

export interface ProjectMetadata {
  labels: LabelEntry[]
  citations: CitationEntry[]
  files: ProjectFilesMetadata
  commands?: Array<{ name: string; args: number; file: string }>
  activeFile?: string | null
  rootFile?: string | null
}

const EMPTY_METADATA: ProjectMetadata = {
  labels: [],
  citations: [],
  files: { tex: [], images: [], bib: [] },
  commands: [],
  activeFile: null,
  rootFile: null
}

export const projectMetadataEffect = StateEffect.define<Partial<ProjectMetadata>>()

export const projectMetadataField = StateField.define<ProjectMetadata>({
  create: () => EMPTY_METADATA,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(projectMetadataEffect)) {
        const next = e.value
        value = {
          labels: next.labels ?? value.labels,
          citations: next.citations ?? value.citations,
          files: next.files ?? value.files,
          commands: next.commands ?? value.commands,
          activeFile: next.activeFile !== undefined ? next.activeFile : value.activeFile,
          rootFile: next.rootFile !== undefined ? next.rootFile : value.rootFile
        }
      }
    }
    return value
  }
})

/** Supplies project-wide labels, citations, and file lists to completions and hover tooltips. */
export function setProjectMetadata(view: EditorView, metadata: Partial<ProjectMetadata>): void {
  view.dispatch({ effects: projectMetadataEffect.of(metadata) })
}

const cmd = (template: string, detail: string, info?: string, boost = 0): Completion =>
  snippetCompletion(template, {
    label: template.replace(/[{[#].*$/s, '').trim(),
    detail,
    info,
    type: 'keyword',
    boost
  })

const plain = (name: string, detail: string, boost = 0): Completion => ({
  label: `\\${name}`,
  detail,
  type: 'constant',
  boost
})

/** Commands offered after a backslash. Snippet fields are `#{...}`. */
const COMMANDS: Completion[] = [
  cmd('\\section{#{title}}', 'section', undefined, 5),
  cmd('\\subsection{#{title}}', 'subsection', undefined, 4),
  cmd('\\subsubsection{#{title}}', 'subsubsection', undefined, 3),
  cmd('\\chapter{#{title}}', 'chapter'),
  cmd('\\part{#{title}}', 'part'),
  cmd('\\paragraph{#{title}}', 'run-in heading'),
  cmd('\\section*{#{title}}', 'unnumbered section'),
  cmd('\\textbf{#{}}', 'bold', undefined, 4),
  cmd('\\textit{#{}}', 'italic', undefined, 4),
  cmd('\\emph{#{}}', 'emphasis', undefined, 4),
  cmd('\\underline{#{}}', 'underline'),
  cmd('\\texttt{#{}}', 'monospace'),
  cmd('\\textsc{#{}}', 'small caps'),
  cmd('\\textsf{#{}}', 'sans serif'),
  cmd('\\textcolor{#{red}}{#{}}', 'coloured text'),
  cmd('\\footnote{#{}}', 'footnote', undefined, 2),
  cmd('\\label{#{key}}', 'label', undefined, 3),
  cmd('\\ref{#{key}}', 'reference', undefined, 3),
  cmd('\\eqref{#{key}}', 'equation reference', undefined, 2),
  cmd('\\cref{#{key}}', 'clever reference'),
  cmd('\\autoref{#{key}}', 'named reference'),
  cmd('\\pageref{#{key}}', 'page reference'),
  cmd('\\cite{#{key}}', 'citation', undefined, 3),
  cmd('\\citep{#{key}}', 'parenthetical citation'),
  cmd('\\citet{#{key}}', 'textual citation'),
  cmd('\\href{#{url}}{#{text}}', 'link'),
  cmd('\\url{#{url}}', 'URL'),
  cmd('\\includegraphics[width=#{\\linewidth}]{#{file}}', 'image'),
  cmd('\\caption{#{}}', 'caption'),
  cmd('\\item #{}', 'list item', undefined, 4),
  cmd('\\usepackage{#{package}}', 'package'),
  cmd('\\usepackage[#{options}]{#{package}}', 'package with options'),
  cmd('\\documentclass{#{article}}', 'document class'),
  cmd('\\title{#{}}', 'title'),
  cmd('\\author{#{}}', 'author'),
  cmd('\\date{#{\\today}}', 'date'),
  cmd('\\newcommand{\\#{name}}{#{definition}}', 'macro'),
  cmd('\\newcommand{\\#{name}}[#{1}]{#{definition}}', 'macro with arguments'),
  cmd('\\DeclareMathOperator{\\#{name}}{#{text}}', 'math operator'),
  cmd('\\input{#{file}}', 'input file'),
  cmd('\\bibliography{#{refs}}', 'BibTeX file'),
  cmd('\\bibliographystyle{#{plain}}', 'BibTeX style'),
  cmd('\\vspace{#{1em}}', 'vertical space'),
  cmd('\\hspace{#{1em}}', 'horizontal space'),
  cmd('\\frac{#{a}}{#{b}}', 'fraction', undefined, 3),
  cmd('\\dfrac{#{a}}{#{b}}', 'display fraction'),
  cmd('\\sqrt{#{x}}', 'square root', undefined, 2),
  cmd('\\sqrt[#{n}]{#{x}}', 'n-th root'),
  cmd('\\sum_{#{i=1}}^{#{n}}', 'sum', undefined, 2),
  cmd('\\prod_{#{i=1}}^{#{n}}', 'product'),
  cmd('\\int_{#{a}}^{#{b}}', 'integral', undefined, 2),
  cmd('\\lim_{#{x \\to 0}}', 'limit'),
  cmd('\\binom{#{n}}{#{k}}', 'binomial'),
  cmd('\\mathbb{#{R}}', 'blackboard bold'),
  cmd('\\mathcal{#{A}}', 'calligraphic'),
  cmd('\\mathbf{#{x}}', 'bold math'),
  cmd('\\mathrm{#{d}}', 'upright math'),
  cmd('\\operatorname{#{name}}', 'operator'),
  cmd('\\text{#{}}', 'text in math'),
  cmd('\\left( #{} \\right)', 'scaled parentheses'),
  cmd('\\hat{#{x}}', 'hat'),
  cmd('\\bar{#{x}}', 'bar'),
  cmd('\\vec{#{x}}', 'vector'),
  cmd('\\overline{#{x}}', 'overline'),
  cmd('\\tilde{#{x}}', 'tilde'),
  ...[
    'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'varepsilon', 'zeta', 'eta', 'theta', 'vartheta',
    'iota', 'kappa', 'lambda', 'mu', 'nu', 'xi', 'pi', 'rho', 'sigma', 'tau', 'upsilon', 'phi',
    'varphi', 'chi', 'psi', 'omega', 'Gamma', 'Delta', 'Theta', 'Lambda', 'Xi', 'Pi', 'Sigma',
    'Upsilon', 'Phi', 'Psi', 'Omega'
  ].map((g) => plain(g, 'Greek letter')),
  ...(
    [
      ['infty', '∞'], ['partial', '∂'], ['nabla', '∇'], ['cdot', '·'], ['cdots', '⋯'], ['ldots', '…'],
      ['times', '×'], ['div', '÷'], ['pm', '±'], ['mp', '∓'], ['leq', '≤'], ['geq', '≥'], ['neq', '≠'],
      ['approx', '≈'], ['equiv', '≡'], ['sim', '∼'], ['propto', '∝'], ['in', '∈'], ['notin', '∉'],
      ['subset', '⊂'], ['subseteq', '⊆'], ['cup', '∪'], ['cap', '∩'], ['emptyset', '∅'],
      ['forall', '∀'], ['exists', '∃'], ['neg', '¬'], ['land', '∧'], ['lor', '∨'], ['to', '→'],
      ['rightarrow', '→'], ['Rightarrow', '⇒'], ['leftarrow', '←'], ['Leftarrow', '⇐'],
      ['leftrightarrow', '↔'], ['iff', '⟺'], ['implies', '⟹'], ['mapsto', '↦'], ['circ', '∘'],
      ['quad', 'space'], ['qquad', 'wide space'], ['noindent', 'no indent'], ['centering', 'center'],
      ['maketitle', 'title block'], ['tableofcontents', 'contents'], ['newpage', 'page break'],
      ['clearpage', 'flush floats'], ['appendix', 'start appendix'], ['today', 'date'], ['LaTeX', 'logo'],
      ['hline', 'table rule'], ['toprule', 'booktabs'], ['midrule', 'booktabs'], ['bottomrule', 'booktabs'],
      ['nonumber', 'no equation number'], ['notag', 'no equation number']
    ] as const
  ).map(([name, detail]) => plain(name, detail))
]

/** Environments offered after `\begin{`; `body` goes between begin and end. */
const ENVIRONMENTS: Array<{ name: string; detail: string; body?: string; args?: string }> = [
  { name: 'equation', detail: 'numbered equation' },
  { name: 'equation*', detail: 'unnumbered equation' },
  { name: 'align', detail: 'aligned equations', body: '#{a} &= #{b} \\\\\n  #{c} &= #{d}' },
  { name: 'align*', detail: 'aligned, unnumbered', body: '#{a} &= #{b} \\\\\n  #{c} &= #{d}' },
  { name: 'gather', detail: 'centred equations' },
  { name: 'multline', detail: 'long equation' },
  { name: 'cases', detail: 'piecewise (in math)', body: '#{a} & \\text{if } #{x} \\\\\n  #{b} & \\text{otherwise}' },
  { name: 'pmatrix', detail: 'matrix (in math)', body: '#{a} & #{b} \\\\\n  #{c} & #{d}' },
  { name: 'bmatrix', detail: 'matrix (in math)', body: '#{a} & #{b} \\\\\n  #{c} & #{d}' },
  { name: 'itemize', detail: 'bulleted list', body: '\\item #{}' },
  { name: 'enumerate', detail: 'numbered list', body: '\\item #{}' },
  { name: 'description', detail: 'description list', body: '\\item[#{term}] #{}' },
  {
    name: 'figure',
    detail: 'figure',
    args: '[#{htbp}]',
    body: '\\centering\n  \\includegraphics[width=0.8\\linewidth]{#{file}}\n  \\caption{#{caption}}\n  \\label{fig:#{key}}'
  },
  {
    name: 'table',
    detail: 'table',
    args: '[#{htbp}]',
    body: '\\centering\n  \\caption{#{caption}}\n  \\label{tab:#{key}}\n  \\begin{tabular}{#{lcr}}\n    \\hline\n    #{a} & #{b} & #{c} \\\\\n    \\hline\n  \\end{tabular}'
  },
  { name: 'tabular', detail: 'table body', args: '{#{lcr}}', body: '#{a} & #{b} & #{c} \\\\' },
  { name: 'abstract', detail: 'abstract' },
  { name: 'quote', detail: 'quotation' },
  { name: 'center', detail: 'centred block' },
  { name: 'verbatim', detail: 'verbatim text' },
  { name: 'lstlisting', detail: 'code listing' },
  { name: 'minted', detail: 'highlighted code', args: '{#{python}}' },
  { name: 'theorem', detail: 'theorem' },
  { name: 'lemma', detail: 'lemma' },
  { name: 'proposition', detail: 'proposition' },
  { name: 'corollary', detail: 'corollary' },
  { name: 'definition', detail: 'definition' },
  { name: 'remark', detail: 'remark' },
  { name: 'example', detail: 'example' },
  { name: 'proof', detail: 'proof' },
  { name: 'thebibliography', detail: 'bibliography', args: '{#{9}}', body: '\\bibitem{#{key}} #{reference}' },
  { name: 'document', detail: 'document body' }
]

export const CITE_COMMANDS =
  'cite|citep|citet|citealp|citealt|citenum|Citep|Citet|parencite|Parencite|textcite|Textcite|autocite|Autocite|footcite|supercite|smartcite|fullcite|citeauthor|Citeauthor|citeyear|citeyearpar|citetitle|citeurl|nocite'
export const REF_COMMANDS =
  'ref|eqref|autoref|Autoref|cref|Cref|pageref|nameref|vref|Vref|subref|cpageref|Cpageref|labelcref|fullref'
export const FILE_COMMANDS = 'input|include|subfile|includegraphics|bibliography|addbibresource'

const CITE_COMMAND_SET = new Set(CITE_COMMANDS.split('|'))
const CITE_PREFIX_RE = new RegExp(`^\\\\(${CITE_COMMANDS})(?:\\*|\\[|$|\\{)`)
const KEY_MATCH_RE = new RegExp(`\\\\(${CITE_COMMANDS}|${REF_COMMANDS})\\*?(\\[[^\\]]*\\])*\\{[^}]*$`)

export interface ZoteroCompletionHost {
  isAvailable: () => boolean
  pickAndCite: (query: string) => Promise<string[] | null>
}

export const zoteroCompletionFacet = Facet.define<ZoteroCompletionHost, ZoteroCompletionHost | null>({
  combine: (values) => values[values.length - 1] ?? null
})

const citedCountsCache = new WeakMap<Analysis, Map<string, number>>()

function getCitedCounts(a: Analysis | undefined): Map<string, number> {
  if (!a) return new Map()
  const cached = citedCountsCache.get(a)
  if (cached) return cached
  const counts = new Map<string, number>()
  for (const c of a.scan.constructs) {
    if (c.kind !== 'ref' || !CITE_COMMAND_SET.has(c.cmd)) continue
    for (const k of c.keys) counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  citedCountsCache.set(a, counts)
  return counts
}

const sublineTextCache = new WeakMap<Completion, string>()

export function renderCiteSubline(
  completion: Completion,
  _state?: EditorState,
  _view?: EditorView
): Node | null {
  if (completion.type !== 'citation' && completion.type !== 'label') return null
  const text = sublineTextCache.get(completion)
  if (!text) return null
  const el = document.createElement('div')
  el.className = 'lt-cite-subline'
  el.textContent = text.length > 90 ? `${text.slice(0, 89)}…` : text
  return el
}

function appendHighlightedTitle(container: HTMLElement, title: string, query: string): void {
  const tokens = normalize(query).split(' ').filter((t) => t.length >= 2)
  if (tokens.length === 0) {
    container.textContent = title
    return
  }
  const lower = title.toLowerCase()
  const ranges: Array<[number, number]> = []
  for (const tok of tokens) {
    let idx = lower.indexOf(tok)
    while (idx >= 0) {
      ranges.push([idx, idx + tok.length])
      idx = lower.indexOf(tok, idx + tok.length)
    }
  }
  if (ranges.length === 0) {
    container.textContent = title
    return
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: Array<[number, number]> = []
  for (const r of ranges) {
    const prev = merged[merged.length - 1]
    if (prev && r[0] <= prev[1]) prev[1] = Math.max(prev[1], r[1])
    else merged.push([r[0], r[1]])
  }
  let cursor = 0
  for (const [s, e] of merged) {
    if (s > cursor) container.append(document.createTextNode(title.slice(cursor, s)))
    const mark = document.createElement('mark')
    mark.textContent = title.slice(s, e)
    container.append(mark)
    cursor = e
  }
  if (cursor < title.length) container.append(document.createTextNode(title.slice(cursor)))
}

function formatAuthorsShort(authorStr: string): string {
  const parts = authorStr
    .split(/\s+and\s+/i)
    .map((s) => s.trim())
    .filter(Boolean)
  if (parts.length === 0) return ''
  const shown = parts.slice(0, 3)
  return parts.length > 3 ? `${shown.join(', ')}, et al.` : shown.join(', ')
}

function buildCiteSubline(hit: CiteHit): string {
  const e = hit.doc.entry
  if (!e) return hit.doc.bibLabel ? `[${hit.doc.bibLabel}]` : ''
  const authors = e.author ? formatAuthorsShort(e.author) : ''
  const parts = [authors || null, e.year || null, e.title || null].filter(Boolean)
  return parts.join(' · ')
}

function buildLabelSubline(hit: LabelHit): string {
  const e = hit.doc.entry
  if (!e) return hit.detail
  const parts = [e.context || null, hit.doc.fileLine || null].filter(Boolean)
  return parts.join(' · ')
}

function renderCitePreview(hit: CiteHit, query: string): HTMLElement {
  const aside = document.createElement('aside')
  aside.className = 'lt-cite-info'
  const e = hit.doc.entry

  const titleEl = document.createElement('div')
  titleEl.className = 'lt-cite-info-title'
  if (e?.title) {
    appendHighlightedTitle(titleEl, e.title, query)
  } else {
    titleEl.textContent = hit.key
  }
  aside.append(titleEl)

  if (e?.author) {
    const authorsEl = document.createElement('div')
    authorsEl.className = 'lt-cite-info-authors'
    authorsEl.textContent = formatAuthorsShort(e.author)
    aside.append(authorsEl)
  }

  const metaEl = document.createElement('div')
  metaEl.className = 'lt-cite-info-meta'
  if (e?.venue) {
    const venueEl = document.createElement('em')
    venueEl.textContent = e.venue
    metaEl.append(venueEl)
  }
  if (e?.year) {
    if (metaEl.childNodes.length > 0) metaEl.append(document.createTextNode(' · '))
    const yr = document.createElement('span')
    yr.textContent = e.year
    metaEl.append(yr)
  }
  if (e?.type) {
    if (metaEl.childNodes.length > 0) metaEl.append(document.createTextNode(' '))
    const badge = document.createElement('span')
    badge.className = 'lt-cite-type-badge'
    badge.textContent = e.type
    metaEl.append(badge)
  }
  if (metaEl.childNodes.length > 0) aside.append(metaEl)

  const footEl = document.createElement('div')
  footEl.className = 'lt-cite-info-foot'
  const keyCode = document.createElement('code')
  keyCode.textContent = hit.key
  footEl.append(keyCode)

  if (e?.file) {
    const loc = document.createElement('span')
    loc.textContent = e.line ? ` · ${e.file}:${e.line}` : ` · ${e.file}`
    footEl.append(loc)
  }
  if (hit.citedCount > 0) {
    const cited = document.createElement('span')
    cited.textContent = ` · ${uiText('citedCount', { n: hit.citedCount })}`
    footEl.append(cited)
  }
  aside.append(footEl)
  return aside
}

function renderLabelPreview(hit: LabelHit): HTMLElement {
  const aside = document.createElement('aside')
  aside.className = 'lt-cite-info'
  const e = hit.doc.entry

  const titleEl = document.createElement('div')
  titleEl.className = 'lt-cite-info-title'
  titleEl.textContent = e?.context || hit.key
  aside.append(titleEl)

  const footEl = document.createElement('div')
  footEl.className = 'lt-cite-info-foot'
  const keyCode = document.createElement('code')
  keyCode.textContent = hit.key
  footEl.append(keyCode)
  if (hit.doc.number) {
    const num = document.createElement('span')
    num.textContent = ` · #${hit.doc.number}`
    footEl.append(num)
  }
  if (hit.doc.fileLine) {
    const loc = document.createElement('span')
    loc.textContent = ` · ${hit.doc.fileLine}`
    footEl.append(loc)
  }
  aside.append(footEl)
  return aside
}

function justOpenedBrace(context: CompletionContext, matchFrom: number): boolean {
  const before = context.state.sliceDoc(matchFrom, context.pos)
  return /[{,]\s*$/.test(before)
}

function collectGroupKeys(state: EditorState, braceStart: number, segmentStart: number, pos: number): Set<string> {
  const keys = new Set<string>()
  const afterClose = state.sliceDoc(pos, Math.min(state.doc.length, pos + 300))
  const closeRel = afterClose.indexOf('}')
  const groupEnd = closeRel >= 0 ? pos + closeRel : pos
  const beforeSeg = state.sliceDoc(braceStart, segmentStart)
  const afterSeg = state.sliceDoc(pos, groupEnd)
  const restAfterWord = afterSeg.replace(/^[^,}\s]*/, '')
  for (const part of `${beforeSeg},${restAfterWord}`.split(',')) {
    const k = part.trim()
    if (k) keys.add(k)
  }
  return keys
}

function environmentCompletions(context: CompletionContext): CompletionResult | null {
  const match = context.matchBefore(/\\(begin|end)\{[a-zA-Z*]*$/)
  if (!match) return null
  const begin = match.text.startsWith('\\begin')
  const from = match.from + match.text.indexOf('{') + 1
  const to = context.state.sliceDoc(context.pos, context.pos + 1) === '}' ? context.pos + 1 : context.pos
  const options = ENVIRONMENTS.map((env) =>
    begin
      ? snippetCompletion(`${env.name}}${env.args ?? ''}\n  ${env.body ?? '#{}'}\n\\end{${env.name}}`, {
          label: env.name,
          detail: env.detail,
          type: 'type'
        })
      : { label: env.name, detail: env.detail, type: 'type', apply: `${env.name}}` }
  )
  return { from, to, options, validFor: /^[a-zA-Z*]*$/ }
}

export function keyCompletions(context: CompletionContext): CompletionResult | null {
  const match = context.matchBefore(KEY_MATCH_RE)
  if (!match) return null
  const cite = CITE_PREFIX_RE.test(match.text)
  const cmdName = /^\\([a-zA-Z]+)/.exec(match.text)?.[1] ?? ''
  const afterBrace = match.text.lastIndexOf('{') + 1
  const afterComma = match.text.lastIndexOf(',') + 1
  const start = match.from + Math.max(afterBrace, afterComma)
  const from = start + (/^\s*/.exec(context.state.sliceDoc(start, context.pos))?.[0].length ?? 0)
  const query = context.state.sliceDoc(from, context.pos)
  const after = /^[^,}\s]*/.exec(context.state.sliceDoc(context.pos, context.pos + 200))?.[0] ?? ''
  const to = context.pos + after.length

  if (!query.trim() && !context.explicit && !justOpenedBrace(context, match.from)) return null

  const a = context.state.field(analysisField, false)
  const meta = context.state.field(projectMetadataField, false) ?? EMPTY_METADATA
  const braceStart = match.from + afterBrace
  const groupKeys = collectGroupKeys(context.state, braceStart, start, context.pos)

  if (cite) {
    const citedCounts = getCitedCounts(a)
    const idx = citeIndex(meta.citations, a)
    const hits = searchCitations(idx, query, groupKeys, citedCounts)
    const options: Completion[] = hits.map((h) => {
      const comp: Completion = {
        label: h.key,
        displayLabel: h.key,
        detail: h.detail,
        info: () => renderCitePreview(h, query),
        type: 'citation',
        apply: h.key
      }
      const sub = buildCiteSubline(h)
      if (sub) sublineTextCache.set(comp, sub)
      return comp
    })
    const zoteroHost = context.state.facet(zoteroCompletionFacet)
    if (zoteroHost?.isAvailable()) {
      const zoteroLabel = uiText('zoteroPickAndCite')
      options.push({
        label: query ? `${query} zotero` : 'zotero',
        displayLabel: zoteroLabel,
        detail: 'Zotero / Better BibTeX',
        type: 'keyword',
        boost: -50,
        apply: (view, _completion, applyFrom, applyTo) => {
          void zoteroHost.pickAndCite(query).then((keys) => {
            if (!keys || keys.length === 0) return
            const inserted = keys.join(',')
            const safeFrom = Math.max(0, Math.min(view.state.doc.length, applyFrom))
            const safeTo = Math.max(safeFrom, Math.min(view.state.doc.length, applyTo))
            view.dispatch({
              changes: { from: safeFrom, to: safeTo, insert: inserted },
              selection: { anchor: safeFrom + inserted.length },
              userEvent: 'bib.zoteroInsert'
            })
            view.focus()
          })
        }
      })
    }
    return {
      from,
      to,
      filter: false,
      options,
      getMatch: (c) => (c.type === 'citation' ? matchRangesOnKey(c.label, query) : [])
    }
  }

  const idx = labelIndex(meta.labels, a)
  const hits = searchLabels(idx, query, cmdName)
  const options: Completion[] = hits.map((h) => {
    const comp: Completion = {
      label: h.key,
      displayLabel: h.key,
      detail: h.detail,
      info: () => renderLabelPreview(h),
      type: 'label',
      apply: h.key
    }
    const sub = buildLabelSubline(h)
    if (sub) sublineTextCache.set(comp, sub)
    return comp
  })
  return {
    from,
    to,
    filter: false,
    options,
    getMatch: (c) => matchRangesOnKey(c.label, query)
  }
}

function fileCompletions(context: CompletionContext): CompletionResult | null {
  const match = context.matchBefore(new RegExp(`\\\\(${FILE_COMMANDS})\\*?(\\[[^\\]]*\\])*\\{[^}]*$`))
  if (!match) return null
  const meta = context.state.field(projectMetadataField, false)
  if (!meta) return null
  const cmdName = /^\\([a-zA-Z]+)/.exec(match.text)?.[1] ?? ''
  const afterBrace = match.text.lastIndexOf('{') + 1
  const afterComma = match.text.lastIndexOf(',') + 1
  const start = match.from + Math.max(afterBrace, afterComma)
  const from = start + (/^\s*/.exec(context.state.sliceDoc(start, context.pos))?.[0].length ?? 0)

  let list: string[]
  let detail: string
  if (cmdName === 'includegraphics') {
    list = meta.files.images
    detail = 'image'
  } else if (cmdName === 'bibliography' || cmdName === 'addbibresource') {
    list = meta.files.bib
    detail = 'BibTeX'
  } else {
    list = meta.files.tex
    detail = 'TeX file'
  }
  if (list.length === 0) return null
  const options: Completion[] = list.map((file) => ({
    label: cmdName === 'bibliography' ? file.replace(/\.bib$/i, '') : file,
    detail,
    type: 'text'
  }))
  return { from, options, validFor: /^[^,}\s]*$/ }
}

function commandCompletions(context: CompletionContext): CompletionResult | null {
  const match = context.matchBefore(/\\[a-zA-Z]*$/)
  if (!match || (match.from === match.to && !context.explicit)) return null
  if (context.state.sliceDoc(match.from - 1, match.from) === '\\') return null
  const a = context.state.field(analysisField, false)
  const macros: Completion[] = a
    ? Object.keys(a.macros).map((name) => ({
        label: name,
        detail: 'your macro',
        type: 'function',
        boost: 1
      }))
    : []
  return { from: match.from, options: [...macros, ...COMMANDS], validFor: /^\\[a-zA-Z]*$/ }
}

export const latexCompletionSources = [environmentCompletions, keyCompletions, fileCompletions, commandCompletions]
