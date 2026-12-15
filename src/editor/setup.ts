import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete'
import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from '@codemirror/commands'
import { bracketMatching, HighlightStyle, indentUnit, StreamLanguage, syntaxHighlighting } from '@codemirror/language'
import { stex } from '@codemirror/legacy-modes/mode/stex'
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search'
import { Annotation, Compartment, EditorState, type Extension, Text, Transaction } from '@codemirror/state'
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
  rectangularSelection
} from '@codemirror/view'
import { tags } from '@lezer/highlight'
import { getShortcut } from '../shortcuts'
import { uiText } from '../i18n/index'
import { agentLensExtension, type AgentLensOptions } from './agent-lens'
import { analysisField } from './analysis'
import { chipExtension } from './chip'
import { flashLineExtension, insertDisplayMath, insertInlineMath, insertLink, toggleFormat } from './commands'
import { latexCompletionSources, projectMetadataField, renderCiteSubline } from './completions'
import { diagnosticsExtension } from './diagnostics'
import { focusModeExtension } from './focus'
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

export const crlfLineBreaks: Extension = [
  EditorState.lineSeparator.of('\r\n'),
  EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged) return tr
    const breaks: { from: number; to: number; insert: string }[] = []
    tr.changes.iterChanges((_fromA, _toA, fromB, _toB, inserted) => {
      let pos = fromB
      for (let lines = inserted.iterLines(); !lines.next().done; ) {
        for (const m of lines.value.matchAll(/[\r\n]/g)) breaks.push({ from: pos + m.index, to: pos + m.index + 1, insert: '\r\n' })
        pos += lines.value.length + 1
      }
    })
    return breaks.length === 0 ? tr : [tr, { changes: breaks, sequential: true }]
  })
]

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
      EditorView.contentAttributes.of({ spellcheck: 'false', autocapitalize: 'off', 'aria-label': uiText('editorLabel') }),
      placeholder(uiText('placeholder')),
      formattingKeymap,
      keymap.of([
        ...closeBracketsKeymap,
        ...completionKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...defaultKeymap,
        indentWithTab
      ]),
      modeCompartment.of(modeExtensions(initialMode)),
      boundariesCompartment.of(boundaryMarkers.of(options.boundaries)),
      editableCompartment.of(editableExtensions(options.readOnly)),
      diagnosticsCompartment.of(options.diagnostics ?? diagnosticsExtension()),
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
export function replaceText(view: EditorView, text: string): void {
  const { state } = view
  const changes = outsideChanges(state.doc.toString(), text.replace(/\r\n/g, '\n')).map((c) => ({
    ...c,
    insert: state.lineBreak === '\n' ? c.insert : c.insert.replace(/\n/g, state.lineBreak)
  }))
  if (changes.length === 0) return
  view.dispatch({
    changes,
    annotations: [fromOutside.of(true), Transaction.addToHistory.of(false)],
    userEvent: 'outside'
  })
}

export { redo, setSuggesting, suggestingCompartment, undo }
