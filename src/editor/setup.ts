import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from '@codemirror/commands'
import { bracketMatching, codeFolding, foldGutter, foldKeymap, HighlightStyle, indentUnit, StreamLanguage, syntaxHighlighting } from '@codemirror/language'
import { stex } from '@codemirror/legacy-modes/mode/stex'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { Annotation, Compartment, EditorState, type Extension, RangeSetBuilder, Text, Transaction } from '@codemirror/state'
import {
  Decoration,
  type DecorationSet,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
  rectangularSelection,
  ViewPlugin,
  type ViewUpdate
} from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { getShortcut } from '../shortcuts'
import { uiText } from '../i18n/index'
import { agentLensExtension, skipOutsideLens, type AgentLensOptions } from './agent-lens'
import { analysisField } from './analysis'
import { chipExtension } from './chip'
import { flashLineExtension, insertDisplayMath, insertInlineMath, insertLink, toggleFormat } from './commands'
import { latexCompletionSources, projectMetadataField, renderCiteSubline } from './completions'
import { diagnosticsExtension, quietDiagnosticsCompartment, quietDiagnosticsFacet, setQuietDiagnostics } from './diagnostics'
import { focusModeExtension } from './focus'
import { latexFoldService } from './folding'
import { latexEditKeyBindings, latexSmartEditBaseExtensions, setSmartIndent } from './latex-edit'
import { crlfOf, outsideChanges } from './outside'
import { railGeometryExtension, type RailSink, railSinkFacet } from './rail-layout'
import { type EditorActionsHost, selectionActionsExtension } from './selection-actions'
import {
  setSuggesting,
  suggesting,
  suggestingCompartment,
  trackAuthor,
  trackChangesExtensions
} from './track-changes'
import { boundaryMarkers, focusTracking, visualMode } from './visual'

export type Mode = 'visual' | 'code'

/** Marks changes that came from outside (Orca's document or disk merge), so they are not sent back. */
export const fromOutside = Annotation.define<boolean>()

const latex = StreamLanguage.define(stex)

const highlight = HighlightStyle.define([
  { tag: tags.keyword, class: 'tok-command' },
  { tag: tags.tagName, class: 'tok-env' },
  { tag: tags.comment, class: 'tok-comment' },
  { tag: tags.bracket, class: 'tok-bracket' },
  { tag: tags.atom, class: 'tok-atom' },
  { tag: tags.number, class: 'tok-number' },
  { tag: tags.special(tags.variableName), class: 'tok-math' },
  { tag: tags.invalid, class: 'tok-error' }
])

const formattingKeymap = keymap.of([
  { key: getShortcut('bold').cmKey, run: toggleFormat('textbf') },
  { key: getShortcut('italic').cmKey, run: toggleFormat('textit') },
  { key: getShortcut('underline').cmKey, run: toggleFormat('underline'), preventDefault: true },
  { key: getShortcut('emph').cmKey, run: toggleFormat('emph') },
  { key: getShortcut('insert-inline-math').cmKey, run: insertInlineMath },
  { key: getShortcut('insert-display-math').cmKey, run: insertDisplayMath },
  { key: getShortcut('insert-link').cmKey, run: insertLink }
])

export const modeCompartment = new Compartment()
export const boundariesCompartment = new Compartment()
export const editableCompartment = new Compartment()
export const spellcheckCompartment = new Compartment()
export const diagnosticsCompartment = new Compartment()
export const reviewCompartment = new Compartment()

export function isTexFile(fileNameOrRel?: string | null): boolean {
  if (!fileNameOrRel) return true
  return /\.(?:tex|ltx|latex)$/i.test(fileNameOrRel)
}

export function effectiveMode(preferred: Mode, fileNameOrRel?: string | null): Mode {
  if (fileNameOrRel && !isTexFile(fileNameOrRel)) return 'code'
  return preferred
}

function modeExtensions(mode: Mode): Extension {
  return mode === 'visual'
    ? visualMode()
    : [lineNumbers(), highlightActiveLineGutter(), EditorView.editorAttributes.of({ class: 'cm-rt-source' })]
}

function editableExtensions(readOnly: boolean): Extension {
  return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)]
}

function spellcheckExtension(on: boolean): Extension {
  return on
    ? [EditorView.contentAttributes.of({ spellcheck: 'true' }), codeSpellcheckPlugin]
    : EditorView.contentAttributes.of({ spellcheck: 'false' })
}

const codeNoSpellcheckMark = Decoration.mark({ attributes: { spellcheck: 'false' } })

const NON_PROSE_BRACED_CMDS = new Set([
  'begin',
  'end',
  'cite',
  'citep',
  'citet',
  'citealp',
  'citeauthor',
  'citeyear',
  'parencite',
  'textcite',
  'autocite',
  'footcite',
  'nocite',
  'ref',
  'eqref',
  'pageref',
  'autoref',
  'Autoref',
  'cref',
  'Cref',
  'nameref',
  'label',
  'input',
  'include',
  'includegraphics',
  'usepackage',
  'RequirePackage',
  'documentclass',
  'url',
  'bibliography',
  'bibliographystyle',
  'graphicspath'
])

function isCodeModeState(state: EditorState): boolean {
  const attrs = state.facet(EditorView.editorAttributes) as Array<{ class?: string }>
  return attrs.some((a) => String(a?.class ?? '').split(/\s+/).includes('cm-rt-source'))
}

function isSpellcheckEnabled(state: EditorState): boolean {
  const attrs = state.facet(EditorView.contentAttributes) as Array<Record<string, unknown>>
  return attrs.some((a) => a?.spellcheck === 'true')
}

function scanNonProseSpans(
  slice: string,
  baseOffset: number,
  skipZones: ReadonlyArray<[number, number]>,
  out: Array<[number, number]>
): void {
  let zoneIdx = 0
  let i = 0
  while (i < slice.length) {
    while (zoneIdx < skipZones.length && skipZones[zoneIdx][1] <= i) zoneIdx++
    if (zoneIdx < skipZones.length && i >= skipZones[zoneIdx][0] && i < skipZones[zoneIdx][1]) {
      i = skipZones[zoneIdx][1]
      continue
    }

    const ch = slice[i]
    if (ch === '%') {
      const nl = slice.indexOf('\n', i)
      const end = nl < 0 ? slice.length : nl
      if (end > i) out.push([baseOffset + i, baseOffset + end])
      i = end
      continue
    }

    if (ch === '\\') {
      if (i + 1 >= slice.length) {
        i++
        continue
      }
      const next = slice[i + 1]
      if (next === '(') {
        let j = i + 2
        let closed = -1
        while (j < slice.length) {
          if (slice[j] === '\n' && /^\s*\n/.test(slice.slice(j + 1))) break
          if (slice[j] === '\\' && j + 1 < slice.length) {
            if (slice[j + 1] === ')') {
              closed = j + 2
              break
            }
            j += 2
            continue
          }
          j++
        }
        const end = closed > 0 ? closed : i + 2
        out.push([baseOffset + i, baseOffset + end])
        i = end
        continue
      }
      if (next === '[') {
        let j = i + 2
        let closed = -1
        while (j < slice.length) {
          if (slice[j] === '\\' && j + 1 < slice.length) {
            if (slice[j + 1] === ']') {
              closed = j + 2
              break
            }
            j += 2
            continue
          }
          j++
        }
        const end = closed > 0 ? closed : i + 2
        out.push([baseOffset + i, baseOffset + end])
        i = end
        continue
      }

      const cmdMatch = /^[A-Za-z@]+\*?/.exec(slice.slice(i + 1))
      if (!cmdMatch) {
        i += 2
        continue
      }
      const cmd = cmdMatch[0]
      const cmdEnd = i + 1 + cmd.length
      if (cmd === 'verb' || cmd === 'verb*') {
        let k = cmdEnd
        while (k < slice.length && (slice[k] === ' ' || slice[k] === '\t')) k++
        if (k < slice.length && slice[k] !== '\n') {
          const delim = slice[k]
          const close = slice.indexOf(delim, k + 1)
          const nl = slice.indexOf('\n', k + 1)
          if (close > k && (nl < 0 || close < nl)) {
            out.push([baseOffset + i, baseOffset + close + 1])
            i = close + 1
            continue
          }
        }
        out.push([baseOffset + i, baseOffset + cmdEnd])
        i = cmdEnd
        continue
      }

      if (NON_PROSE_BRACED_CMDS.has(cmd)) {
        let k = cmdEnd
        while (k < slice.length && (slice[k] === ' ' || slice[k] === '\t')) k++
        while (k < slice.length && slice[k] === '[') {
          let b = k + 1
          let bClosed = -1
          while (b < slice.length && slice[b] !== '\n') {
            if (slice[b] === '\\' && b + 1 < slice.length) {
              b += 2
              continue
            }
            if (slice[b] === ']') {
              bClosed = b + 1
              break
            }
            b++
          }
          if (bClosed < 0) break
          k = bClosed
          while (k < slice.length && (slice[k] === ' ' || slice[k] === '\t')) k++
        }
        if (k < slice.length && slice[k] === '{') {
          let depth = 1
          let b = k + 1
          let closed = -1
          while (b < slice.length) {
            if (slice[b] === '\n' && /^\s*\n/.test(slice.slice(b + 1))) break
            if (slice[b] === '\\' && b + 1 < slice.length) {
              b += 2
              continue
            }
            if (slice[b] === '{') depth++
            else if (slice[b] === '}') {
              depth--
              if (depth === 0) {
                closed = b + 1
                break
              }
            }
            b++
          }
          if (closed > 0) {
            out.push([baseOffset + i, baseOffset + closed])
            i = closed
            continue
          }
        }
      }

      out.push([baseOffset + i, baseOffset + cmdEnd])
      i = cmdEnd
      continue
    }

    if (ch === '$') {
      if (slice[i + 1] === '$') {
        let j = i + 2
        let closed = -1
        while (j < slice.length) {
          if (slice[j] === '\\' && j + 1 < slice.length) {
            j += 2
            continue
          }
          if (slice[j] === '$' && slice[j + 1] === '$') {
            closed = j + 2
            break
          }
          j++
        }
        const end = closed > 0 ? closed : i + 2
        out.push([baseOffset + i, baseOffset + end])
        i = end
        continue
      }
      let j = i + 1
      let closed = -1
      while (j < slice.length) {
        if (slice[j] === '\n' && /^\s*\n/.test(slice.slice(j + 1))) break
        if (slice[j] === '\\' && j + 1 < slice.length) {
          j += 2
          continue
        }
        if (slice[j] === '$' && slice[j + 1] !== '$') {
          closed = j + 1
          break
        }
        j++
      }
      if (closed > 0) {
        out.push([baseOffset + i, baseOffset + closed])
        i = closed
        continue
      }
      i++
      continue
    }

    i++
  }
}

export function buildCodeSpellcheckDecorations(
  state: EditorState,
  visibleRanges?: readonly { from: number; to: number }[]
): DecorationSet {
  if (!isCodeModeState(state) || !isSpellcheckEnabled(state)) return Decoration.none
  const doc = state.doc
  if (doc.length === 0) return Decoration.none

  const rawRanges = visibleRanges && visibleRanges.length > 0 ? visibleRanges : [{ from: 0, to: doc.length }]
  const lineRanges: Array<[number, number]> = []
  for (const r of rawRanges) {
    const from = doc.lineAt(Math.max(0, Math.min(doc.length, r.from))).from
    const to = doc.lineAt(Math.max(0, Math.min(doc.length, r.to))).to
    if (to <= from) continue
    const prev = lineRanges[lineRanges.length - 1]
    if (prev && from <= prev[1]) {
      prev[1] = Math.max(prev[1], to)
    } else {
      lineRanges.push([from, to])
    }
  }
  if (lineRanges.length === 0) return Decoration.none

  const constructs = state.field(analysisField, false)?.scan.constructs ?? []
  const spans: Array<[number, number]> = []

  for (const [scanFrom, scanTo] of lineRanges) {
    const skipZones: Array<[number, number]> = []
    for (const c of constructs) {
      if (c.from >= scanTo) break
      if (c.to <= scanFrom) continue
      if (c.kind === 'math' || c.kind === 'verbatim') {
        const clampedFrom = Math.max(scanFrom, c.from)
        const clampedTo = Math.min(scanTo, c.to)
        if (clampedTo > clampedFrom) {
          spans.push([clampedFrom, clampedTo])
          skipZones.push([clampedFrom - scanFrom, clampedTo - scanFrom])
        }
      }
    }
    const slice = doc.sliceString(scanFrom, scanTo)
    scanNonProseSpans(slice, scanFrom, skipZones, spans)
  }

  if (spans.length === 0) return Decoration.none
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1])

  const builder = new RangeSetBuilder<Decoration>()
  let curFrom = spans[0][0]
  let curTo = spans[0][1]
  for (let idx = 1; idx < spans.length; idx++) {
    const [nextFrom, nextTo] = spans[idx]
    if (nextFrom <= curTo) {
      if (nextTo > curTo) curTo = nextTo
    } else {
      builder.add(curFrom, curTo, codeNoSpellcheckMark)
      curFrom = nextFrom
      curTo = nextTo
    }
  }
  builder.add(curFrom, curTo, codeNoSpellcheckMark)
  return builder.finish()
}

const codeSpellcheckPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = buildCodeSpellcheckDecorations(view.state, view.visibleRanges)
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        update.transactions.some((tr) => tr.reconfigured)
      ) {
        this.decorations = buildCodeSpellcheckDecorations(update.state, update.view.visibleRanges)
      }
    }
  },
  {
    decorations: (v) => v.decorations
  }
)

export interface EditorOptions {
  parent: HTMLElement
  text: string
  readOnly: boolean
  mode: Mode
  /** Show where environments begin and end in the visual mode. */
  boundaries: boolean
  /** Optional relative path / filename so non-.tex files (.bib, .sty, .cls, .bst) force Code rendering. */
  fileName?: string | null
  /** Initial Suggesting mode state (default false). */
  suggesting?: boolean
  /** Initial prose spellcheck state (default true). */
  spellcheck?: boolean
  /** Initial Smart LaTeX Auto-Indent + Auto-\item state (default true). */
  smartIndent?: boolean
  /** Hide error/warning markers inside the writing area (Issues badge + drawer still list them). */
  quietDiagnostics?: boolean
  /** Author name for tracked changes (default 'Author'). */
  trackAuthor?: string
  /** Optional Agent Edit Lens callbacks. */
  agentLens?: AgentLensOptions
  /** Optional Selection Pill & Context Menu host callbacks. */
  editorActions?: EditorActionsHost
  /** Optional Review Rail geometry sink. */
  railSink?: RailSink | null
  /** Called with the whole text after each local change (eager `sliceDoc` — prefer `onLocalChange` for large docs). */
  onChange?: (text: string) => void
  /** Called on each local document change without eagerly serializing the full document buffer. */
  onLocalChange?: (view: EditorView) => void
  /** Called after any update that may change what the toolbar shows. */
  onUpdate: (view: EditorView, docChanged?: boolean) => void
  /** More extensions, such as image loading, picture rendering, save keymaps, drop handling. */
  extensions?: Extension
  /** Diagnostics extension override (defaults to `diagnosticsExtension()`). */
  diagnostics?: Extension
  /** Review comments & suggestions extension. */
  review?: Extension
}

function initialCursor(text: string): number {
  const at = text.search(/^[^%\n]*\\begin\s*\{document\}/m)
  if (at < 0) return 0
  const eol = text.indexOf('\n', at)
  return eol < 0 ? text.length : eol
}

export const crlfLineBreaks: Extension = EditorState.lineSeparator.of('\r\n')

export function openingOf(text: string): { doc: Text; crlf: boolean; cursor: number } {
  const doc = Text.of(text.split(/\r\n?|\n/))
  return { doc, crlf: crlfOf(text) !== null, cursor: initialCursor(doc.toString()) }
}

/** Creates an EditorState with all Lumen TeX compartments (for primary or secondary file sessions). */
export function createEditorState(options: Omit<EditorOptions, 'parent'>): EditorState {
  const { doc, crlf, cursor } = openingOf(options.text)
  const initialMode = effectiveMode(options.mode, options.fileName)
  const initialSuggesting = Boolean(options.suggesting)
  const initialAuthor = options.trackAuthor || 'Author'

  return EditorState.create({
    doc,
    selection: { anchor: cursor },
    extensions: [
      crlf ? crlfLineBreaks : [],
      options.extensions ?? [],
      analysisField,
      projectMetadataField,
      focusTracking,
      flashLineExtension,
      history(),
      trackChangesExtensions,
      suggestingCompartment.of([
        suggesting.of(initialSuggesting),
        trackAuthor.of(initialAuthor),
        initialSuggesting ? EditorView.editorAttributes.of({ class: 'lt-suggesting' }) : []
      ]),
      chipExtension(),
      agentLensExtension(options.agentLens),
      focusModeExtension(),
      selectionActionsExtension(options.editorActions),
      options.railSink ? railSinkFacet.of(options.railSink) : [],
      railGeometryExtension(),
      drawSelection(),
      dropCursor(),
      rectangularSelection(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      bracketMatching(),
      closeBrackets(),
      indentUnit.of('  '),
      EditorState.tabSize.of(2),
      EditorState.allowMultipleSelections.of(true),
      latex,
      codeFolding(),
      latexFoldService,
      foldGutter({
        foldingChanged: (update) => update.docChanged || update.transactions.some((tr) => tr.reconfigured)
      }),
      EditorState.languageData.of(() => [{ closeBrackets: { brackets: ['(', '[', '{'] } }]),
      syntaxHighlighting(highlight),
      autocompletion({
        override: latexCompletionSources,
        icons: false,
        activateOnTypingDelay: 60,
        addToOptions: [{ position: 85, render: renderCiteSubline }],
        optionClass: (c) => (c.type === 'citation' ? 'lt-cite-option' : '')
      }),
      search({ top: true }),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ autocapitalize: 'off', 'aria-label': uiText('editorLabel') }),
      spellcheckCompartment.of(spellcheckExtension(options.spellcheck ?? true)),
      placeholder(uiText('placeholder')),
      formattingKeymap,
      ...latexSmartEditBaseExtensions(options.smartIndent ?? true),
      keymap.of([
        ...foldKeymap,
        ...closeBracketsKeymap,
        ...completionKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...latexEditKeyBindings,
        ...defaultKeymap,
        indentWithTab
      ]),
      modeCompartment.of(modeExtensions(initialMode)),
      boundariesCompartment.of(boundaryMarkers.of(options.boundaries)),
      editableCompartment.of(editableExtensions(options.readOnly)),
      diagnosticsCompartment.of(options.diagnostics ?? diagnosticsExtension()),
      quietDiagnosticsCompartment.of(quietDiagnosticsFacet.of(Boolean(options.quietDiagnostics))),
      reviewCompartment.of(options.review ?? []),
      EditorView.updateListener.of((update) => {
        const local = update.docChanged && !update.transactions.some((tr) => tr.annotation(fromOutside))
        if (local) {
          if (options.onLocalChange) options.onLocalChange(update.view)
          else options.onChange?.(update.state.sliceDoc())
        }
        if (update.docChanged || update.selectionSet || update.focusChanged) {
          options.onUpdate(update.view, update.docChanged)
        }
      })
    ]
  })
}

export function createEditor(options: EditorOptions): EditorView {
  return new EditorView({
    parent: options.parent,
    state: createEditorState(options)
  })
}

/**
 * Toggles Code ↔ Visual mode by reconfiguring ONLY `modeCompartment`.
 * Never recreates `view.state`, preserving cursor selection, scroll position, and undo/redo history.
 * Non-.tex files (`.bib`, `.sty`, `.cls`, `.bst`) force Code rendering without altering user preference.
 */
export function setMode(view: EditorView, mode: Mode, fileNameOrRel?: string | null): void {
  const target = effectiveMode(mode, fileNameOrRel)
  view.dispatch({ effects: modeCompartment.reconfigure(modeExtensions(target)) })
}

export function setBoundaries(view: EditorView, on: boolean): void {
  view.dispatch({ effects: boundariesCompartment.reconfigure(boundaryMarkers.of(on)) })
}

export function setReadOnly(view: EditorView, readOnly: boolean): void {
  view.dispatch({ effects: editableCompartment.reconfigure(editableExtensions(readOnly)) })
}

export function setSpellcheck(view: EditorView, on: boolean): void {
  view.dispatch({ effects: spellcheckCompartment.reconfigure(spellcheckExtension(on)) })
}

export function setDiagnosticsExtension(view: EditorView, ext: Extension): void {
  view.dispatch({ effects: diagnosticsCompartment.reconfigure(ext) })
}

export function setReviewExtension(view: EditorView, ext: Extension): void {
  view.dispatch({ effects: reviewCompartment.reconfigure(ext) })
}

/**
 * Applies an outside version of the file, one change per run of changed lines, so the cursor,
 * the scroll position and undo history stay with the text that did not change.
 */
export function replaceText(view: EditorView, text: string, opts?: { skipLens?: boolean }): void {
  const { state } = view
  const changes = outsideChanges(state.doc.toString(), text.replace(/\r\n/g, '\n')).map((c) => ({
    ...c,
    insert: state.lineBreak === '\n' ? c.insert : c.insert.replace(/\n/g, state.lineBreak)
  }))
  if (changes.length === 0) return
  view.dispatch({
    changes,
    annotations: [
      fromOutside.of(true),
      Transaction.addToHistory.of(false),
      ...(opts?.skipLens ? [skipOutsideLens.of(true)] : [])
    ],
    userEvent: 'outside'
  })
}

export { redo, setQuietDiagnostics, setSmartIndent, setSuggesting, suggestingCompartment, undo }
