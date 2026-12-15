import { type EditorState, type Extension, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import { uiText } from '../i18n/index'
import type { BuildStatus } from '../protocol'

export const setFocusModeEffect = StateEffect.define<boolean>()

export const focusModeField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setFocusModeEffect)) return e.value
    }
    return value
  }
})

export function isFocusMode(state: EditorState): boolean {
  return state.field(focusModeField, false) ?? false
}

export function setFocusMode(view: EditorView, active: boolean): void {
  if (view.state.field(focusModeField, false) === undefined) return
  view.dispatch({ effects: setFocusModeEffect.of(active) })
}

const dimLineDeco = Decoration.line({ class: 'cm-lt-focus-dim' })

/** Computes inclusive 1-based line range [start, end] of the blank-line-delimited paragraph at `pos`. */
export function activeParagraphLines(state: EditorState, pos: number): { start: number; end: number } {
  const doc = state.doc
  const headLine = doc.lineAt(Math.max(0, Math.min(doc.length, pos))).number
  if (doc.line(headLine).text.trim() === '') {
    return { start: headLine, end: headLine }
  }
  let start = headLine
  while (start > 1 && doc.line(start - 1).text.trim() !== '') {
    start -= 1
  }
  let end = headLine
  while (end < doc.lines && doc.line(end + 1).text.trim() !== '') {
    end += 1
  }
  return { start, end }
}

function buildDimDecorations(view: EditorView): DecorationSet {
  const { state } = view
  if (!isFocusMode(state)) return Decoration.none
  const { start, end } = activeParagraphLines(state, state.selection.main.head)
  const builder = new RangeSetBuilder<Decoration>()
  const seen = new Set<number>()
  for (const range of view.visibleRanges) {
    let lineNo = state.doc.lineAt(range.from).number
    const endLine = state.doc.lineAt(range.to).number
    while (lineNo <= endLine) {
      if ((lineNo < start || lineNo > end) && !seen.has(lineNo)) {
        seen.add(lineNo)
        builder.add(state.doc.line(lineNo).from, state.doc.line(lineNo).from, dimLineDeco)
      }
      lineNo += 1
    }
  }
  return builder.finish()
}

function centerCursorTypewriter(view: EditorView): void {
  if (!isFocusMode(view.state)) return
  if (!view.dom?.isConnected || !view.scrollDOM) return
  const head = view.state.selection.main.head
  try {
    const coords = view.coordsAtPos(head)
    if (!coords) return
    const scroller = view.scrollDOM
    const rect = scroller.getBoundingClientRect()
    if (rect.height <= 0) return
    const targetY = rect.top + rect.height * 0.4
    const delta = coords.top - targetY
    if (Math.abs(delta) > 6) {
      scroller.scrollTop += delta
    }
  } catch {
    // Ignore layout queries on detached or hidden views.
  }
}

const focusViewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    constructor(view: EditorView) {
      this.decorations = buildDimDecorations(view)
    }
    update(update: ViewUpdate) {
      const wasActive = isFocusMode(update.startState)
      const nowActive = isFocusMode(update.state)
      if (!nowActive) {
        this.decorations = Decoration.none
        return
      }
      if (
        wasActive !== nowActive ||
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged
      ) {
        this.decorations = buildDimDecorations(update.view)
      }
      if (nowActive && (update.selectionSet || update.docChanged || !wasActive)) {
        requestAnimationFrame(() => centerCursorTypewriter(update.view))
      }
    }
  },
  {
    decorations: (v) => v.decorations
  }
)

const focusScrollMargins = EditorView.scrollMargins.of((view) => {
  if (!isFocusMode(view.state)) return null
  const h = view.scrollDOM?.clientHeight || 400
  const pad = Math.round(h * 0.4)
  return { top: pad, bottom: pad }
})

const focusEditorAttrs = EditorView.editorAttributes.compute([focusModeField], (state) => ({
  class: isFocusMode(state) ? 'cm-lt-focus-active' : ''
}))

export function focusModeExtension(): Extension {
  return [focusModeField, focusViewPlugin, focusScrollMargins, focusEditorAttrs]
}

export interface FocusControllerOptions {
  appRoot: HTMLElement
  getWordCount: () => number
  onToggle?: (active: boolean) => void
  onExit?: () => void
}

export interface FocusController {
  element: HTMLElement
  toggle(force?: boolean): boolean
  isActive(): boolean
  updateWords(currentWords: number): void
  setBuildStatus(status: BuildStatus, label?: string): void
  destroy(): void
}

export function createFocusController(options: FocusControllerOptions): FocusController {
  let active = false
  let baselineWords = 0

  const pill = document.createElement('div')
  pill.className = 'lt-focus-pill'
  pill.setAttribute('role', 'status')
  pill.hidden = true

  const dot = document.createElement('span')
  dot.className = 'lt-focus-dot is-idle'
  dot.setAttribute('aria-hidden', 'true')

  const wordsEl = document.createElement('span')
  wordsEl.className = 'lt-focus-words'
  wordsEl.textContent = uiText('focusWordsDelta', { n: 0 })

  const exitBtn = document.createElement('button')
  exitBtn.type = 'button'
  exitBtn.className = 'lt-btn lt-btn-sm lt-focus-exit'
  exitBtn.textContent = uiText('focusExit')
  exitBtn.addEventListener('click', () => {
    toggle(false)
    options.onExit?.()
  })

  pill.append(dot, wordsEl, exitBtn)
  options.appRoot.append(pill)

  function updateWords(currentWords: number): void {
    const delta = currentWords - baselineWords
    wordsEl.textContent =
      delta >= 0
        ? uiText('focusWordsDelta', { n: delta })
        : uiText('focusWordsDeltaNeg', { n: delta })
  }

  function setBuildStatus(status: BuildStatus, label?: string): void {
    dot.className = `lt-focus-dot is-${status}`
    if (label) dot.title = label
  }

  function toggle(force?: boolean): boolean {
    const next = force !== undefined ? force : !active
    if (next === active) return active
    active = next
    options.appRoot.classList.toggle('lt-focus', active)
    pill.hidden = !active
    if (active) {
      baselineWords = options.getWordCount()
      updateWords(baselineWords)
    }
    options.onToggle?.(active)
    return active
  }

  return {
    element: pill,
    toggle,
    isActive: () => active,
    updateWords,
    setBuildStatus,
    destroy() {
      options.appRoot.classList.remove('lt-focus')
      pill.remove()
    }
  }
}
