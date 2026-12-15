// CodeMirror 6 Review extension: anchored comments, suggested edits, drift-resilient mapped anchors,
// visual-mode-safe gutter/line/range decorations, hover linking, inline composer anchor, and
// single-transaction undoable suggestion accept.
import { isolateHistory } from '@codemirror/commands'
import { type EditorState, type Extension, Prec, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, GutterMarker, gutter, keymap } from '@codemirror/view'
import type { ReviewSuggestion, ReviewThread } from '../protocol'
import { getShortcut } from '../shortcuts'
import {
  type ComposerState,
  DRAFT_ANCHOR_ID,
  type ReanchoredItem,
  type ResolvedAnchor,
  type ReviewAnchorsSnapshot,
  type ReviewExtensionState,
  composerField,
  createAnchorFromRange,
  markDriftEffect,
  normFile,
  reanchorItems,
  reviewAnchorsField,
  reviewDataField,
  reviewDriftPlugin,
  setComposer,
  setReviewStateEffect
} from './review-anchors'

export type {
  ComposerState,
  ReanchoredItem,
  ResolvedAnchor,
  ReviewAnchorsSnapshot,
  ReviewExtensionState
}
export {
  DRAFT_ANCHOR_ID,
  composerField,
  createAnchorFromRange,
  markDriftEffect,
  reanchorItems,
  reviewAnchorsField,
  reviewDataField,
  setComposer,
  setReviewStateEffect
}

export interface ReviewExtensionOptions {
  onRevealLine?: (view: EditorView, line: number) => void
  onSelectItem?: (id: string, kind: 'thread' | 'suggestion') => void
  onHoverItem?: (id: string | null) => void
}

export const setReviewHover = StateEffect.define<string | null>()

export const reviewHoverField = StateField.define<string | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setReviewHover)) return e.value
    }
    return value
  }
})

export function setReviewHoverId(view: EditorView, id: string | null): void {
  view.dispatch({ effects: setReviewHover.of(id) })
}

export function openComposer(view: EditorView, mode: 'comment' | 'suggestion'): void {
  const sel = view.state.selection.main
  const initialText = mode === 'suggestion' ? view.state.sliceDoc(sel.from, sel.to) : undefined
  view.dispatch({
    effects: setComposer.of({
      from: sel.from,
      to: sel.to,
      mode,
      ...(initialText !== undefined ? { initialText } : {})
    })
  })
}

export function closeComposer(view: EditorView): void {
  view.dispatch({ effects: setComposer.of(null) })
}

export function applySuggestionAccept(
  view: EditorView,
  suggestion: ReviewSuggestion
): { ok: boolean; reason?: string } {
  if (suggestion.status === 'drifted') {
    return { ok: false, reason: 'Suggestion anchor is marked drifted; review manually before applying.' }
  }
  const docText = view.state.doc.toString()
  const [resolved] = reanchorItems(docText, [suggestion], suggestion.anchor.file)
  if (!resolved || resolved.drifted || resolved.from === null || resolved.to === null) {
    return {
      ok: false,
      reason: resolved?.ambiguous
        ? 'Multiple matching locations found in file; cannot safely auto-apply suggestion.'
        : 'Original text could not be located in the current document.'
    }
  }
  const expected = suggestion.anchor.originalText || suggestion.anchor.anchorText
  const actual = view.state.doc.sliceString(resolved.from, resolved.to)
  if (expected && actual !== expected) {
    return { ok: false, reason: 'Document text at anchor no longer matches original text.' }
  }
  view.dispatch({
    changes: { from: resolved.from, to: resolved.to, insert: suggestion.proposedText },
    selection: { anchor: resolved.from + suggestion.proposedText.length },
    scrollIntoView: true,
    annotations: [isolateHistory.of('full')],
    userEvent: 'review.accept'
  })
  return { ok: true }
}

export function focusReviewItem(
  view: EditorView,
  item: ReviewThread | ReviewSuggestion,
  onRevealLine?: (view: EditorView, line: number) => void
): { line: number; drifted: boolean } {
  const anchors = view.state.field(reviewAnchorsField, false)
  const hit = anchors?.byId.get(item.id)
  let line: number
  let from: number
  let to: number
  let drifted: boolean

  if (hit && hit.inActiveFile) {
    line = Math.max(1, Math.min(view.state.doc.lines, hit.line))
    from = Math.max(0, Math.min(view.state.doc.length, hit.from))
    to = Math.max(from, Math.min(view.state.doc.length, hit.to))
    drifted = hit.drifted
  } else {
    const docText = view.state.doc.toString()
    const [resolved] = reanchorItems(docText, [item], item.anchor.file)
    line = Math.max(1, Math.min(view.state.doc.lines, resolved?.resolvedLine ?? item.anchor.line))
    const lineInfo = view.state.doc.line(line)
    from = resolved?.from ?? lineInfo.from
    to = resolved?.to ?? from
    drifted = Boolean(resolved?.drifted)
  }

  view.dispatch({
    selection: { anchor: from, head: to },
    effects: EditorView.scrollIntoView(from, { y: 'center' })
  })
  view.focus()
  onRevealLine?.(view, line)
  return { line, drifted }
}

class ReviewGutterMarker extends GutterMarker {
  constructor(
    readonly kind: 'thread' | 'suggestion' | 'drifted',
    readonly count: number,
    readonly title: string
  ) {
    super()
  }

  override toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = `cm-lt-review-marker cm-lt-review-marker-${this.kind}`
    el.title = this.title
    el.textContent = this.kind === 'suggestion' ? '±' : this.kind === 'drifted' ? '?' : '●'
    if (this.count > 1) el.dataset.count = String(this.count)
    return el
  }

  override eq(other: GutterMarker): boolean {
    return (
      other instanceof ReviewGutterMarker &&
      other.kind === this.kind &&
      other.count === this.count &&
      other.title === this.title
    )
  }
}

function buildReviewDecorations(state: EditorState): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>()
  const data = state.field(reviewDataField, false)
  const anchors = state.field(reviewAnchorsField, false)
  if (!data || !data.activeFile || !anchors) return builder.finish()

  const hoverId = state.field(reviewHoverField, false)
  const doc = state.doc
  const threadById = new Map(data.threads.map((t) => [t.id, t]))
  const sugById = new Map(data.suggestions.map((s) => [s.id, s]))

  const lineInfo = new Map<number, { hasSuggestion: boolean; hasDrifted: boolean; active: boolean }>()
  const rangeMarks: Array<{ from: number; to: number; cls: string; id: string }> = []

  for (const anchor of anchors.list) {
    if (!anchor.inActiveFile) continue
    if (anchor.kind === 'draft') {
      if (anchor.to > anchor.from) {
        rangeMarks.push({ from: anchor.from, to: anchor.to, cls: 'cm-lt-review-draft', id: anchor.id })
      }
      continue
    }

    let isSuggestion = false
    if (anchor.kind === 'thread') {
      const t = threadById.get(anchor.id)
      if (!t || t.status === 'resolved') continue
    } else if (anchor.kind === 'suggestion') {
      const s = sugById.get(anchor.id)
      if (!s || s.status !== 'pending') continue
      isSuggestion = true
    } else {
      continue
    }

    const isActive = Boolean(data.activeId && data.activeId === anchor.id)
    const isHovered = Boolean(hoverId && hoverId === anchor.id)
    const line = Math.max(1, Math.min(doc.lines, anchor.line))
    const prev = lineInfo.get(line) ?? { hasSuggestion: false, hasDrifted: false, active: false }
    if (isSuggestion) prev.hasSuggestion = true
    if (anchor.drifted) prev.hasDrifted = true
    if (isActive) prev.active = true
    lineInfo.set(line, prev)

    if (!anchor.drifted && anchor.to > anchor.from) {
      const cls = [
        isSuggestion ? 'cm-lt-review-suggestion' : 'cm-lt-review-thread',
        isActive ? 'cm-lt-review-active' : '',
        isHovered ? 'cm-lt-review-hover' : ''
      ]
        .filter(Boolean)
        .join(' ')
      rangeMarks.push({ from: anchor.from, to: anchor.to, cls, id: anchor.id })
    }
  }

  const entries: Array<{ from: number; to: number; deco: Decoration }> = []
  for (const [line, info] of lineInfo) {
    const start = doc.line(line).from
    const cls = [
      'cm-lt-review-line',
      info.hasSuggestion ? 'cm-lt-review-line-suggestion' : '',
      info.hasDrifted ? 'cm-lt-review-drifted' : '',
      info.active ? 'cm-lt-review-line-active' : ''
    ]
      .filter(Boolean)
      .join(' ')
    entries.push({ from: start, to: start, deco: Decoration.line({ class: cls }) })
  }
  for (const mark of rangeMarks) {
    entries.push({
      from: mark.from,
      to: mark.to,
      deco: Decoration.mark({
        class: mark.cls,
        attributes: mark.id === DRAFT_ANCHOR_ID ? undefined : { 'data-review-id': mark.id }
      })
    })
  }
  entries.sort((a, b) => a.from - b.from || a.to - b.to)
  for (const entry of entries) {
    builder.add(entry.from, entry.to, entry.deco)
  }
  return builder.finish()
}

const reviewDecoField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(decos, tr) {
    const anchorsChanged = tr.state.field(reviewAnchorsField, false) !== tr.startState.field(reviewAnchorsField, false)
    const dataChanged = tr.state.field(reviewDataField, false) !== tr.startState.field(reviewDataField, false)
    const hoverChanged = tr.state.field(reviewHoverField, false) !== tr.startState.field(reviewHoverField, false)
    const composerChanged = tr.state.field(composerField, false) !== tr.startState.field(composerField, false)
    if (!anchorsChanged && !dataChanged && !hoverChanged && !composerChanged && !tr.docChanged) {
      return decos
    }
    return buildReviewDecorations(tr.state)
  },
  provide: (field) => EditorView.decorations.from(field)
})

export function setReviewState(view: EditorView, state: ReviewExtensionState): void {
  view.dispatch({ effects: setReviewStateEffect.of(state) })
}

function stepReviewItem(
  view: EditorView,
  direction: 1 | -1,
  options: ReviewExtensionOptions
): boolean {
  const data = view.state.field(reviewDataField, false)
  const anchors = view.state.field(reviewAnchorsField, false)
  if (!data || !data.activeFile || !anchors) return false

  const activeItems = new Map<string, { item: ReviewThread | ReviewSuggestion; kind: 'thread' | 'suggestion' }>()
  for (const t of data.threads) {
    if (t.status !== 'resolved') activeItems.set(t.id, { item: t, kind: 'thread' })
  }
  for (const s of data.suggestions) {
    if (s.source !== 'track' && (s.status === 'pending' || s.status === 'drifted')) {
      activeItems.set(s.id, { item: s, kind: 'suggestion' })
    }
  }

  const ordered = anchors.list
    .filter((a) => a.inActiveFile && activeItems.has(a.id))
    .sort((a, b) => a.from - b.from || a.id.localeCompare(b.id))
  if (ordered.length === 0) return false

  let idx = data.activeId ? ordered.findIndex((a) => a.id === data.activeId) : -1
  if (idx === -1) {
    const head = view.state.selection.main.head
    if (direction > 0) {
      idx = ordered.findIndex((a) => a.from >= head)
      if (idx === -1) idx = 0
    } else {
      for (let i = ordered.length - 1; i >= 0; i -= 1) {
        if (ordered[i].from < head) {
          idx = i
          break
        }
      }
      if (idx === -1) idx = ordered.length - 1
    }
  } else {
    idx = (idx + direction + ordered.length) % ordered.length
  }

  const target = ordered[idx]
  const entry = activeItems.get(target.id)
  if (!entry) return false
  options.onSelectItem?.(target.id, entry.kind)
  focusReviewItem(view, entry.item, options.onRevealLine)
  return true
}

export function nextReviewItem(view: EditorView, options: ReviewExtensionOptions = {}): boolean {
  return stepReviewItem(view, 1, options)
}

export function prevReviewItem(view: EditorView, options: ReviewExtensionOptions = {}): boolean {
  return stepReviewItem(view, -1, options)
}

export function reviewExtension(options: ReviewExtensionOptions = {}): Extension {
  const reviewGutter = gutter({
    class: 'cm-lt-review-gutter',
    markers(view) {
      const data = view.state.field(reviewDataField, false)
      const anchors = view.state.field(reviewAnchorsField, false)
      const builder = new RangeSetBuilder<GutterMarker>()
      if (!data || !data.activeFile || !anchors) return builder.finish()

      const threadById = new Map(data.threads.map((t) => [t.id, t]))
      const sugById = new Map(data.suggestions.map((s) => [s.id, s]))

      const byLine = new Map<number, { kinds: Set<'thread' | 'suggestion' | 'drifted'>; count: number; titles: string[] }>()
      for (const anchor of anchors.list) {
        if (!anchor.inActiveFile) continue
        let summary = ''
        let kind: 'thread' | 'suggestion' = 'thread'
        if (anchor.kind === 'thread') {
          const t = threadById.get(anchor.id)
          if (!t || t.status === 'resolved') continue
          summary = `Comment (${t.messages[0]?.author ?? 'Reviewer'}): ${(t.messages[0]?.text ?? '').slice(0, 50)}`
        } else if (anchor.kind === 'suggestion') {
          const s = sugById.get(anchor.id)
          if (!s || s.status !== 'pending') continue
          kind = 'suggestion'
          summary = `Suggestion (${s.author}): "${s.proposedText.slice(0, 40)}"`
        } else {
          continue
        }

        const line = Math.max(1, Math.min(view.state.doc.lines, anchor.line))
        const bucket = byLine.get(line) ?? { kinds: new Set(), count: 0, titles: [] }
        bucket.count += 1
        if (anchor.drifted) bucket.kinds.add('drifted')
        else bucket.kinds.add(kind)
        bucket.titles.push(summary)
        byLine.set(line, bucket)
      }

      const sortedLines = [...byLine.keys()].sort((a, b) => a - b)
      for (const line of sortedLines) {
        const info = byLine.get(line)!
        const kind = info.kinds.has('drifted')
          ? 'drifted'
          : info.kinds.has('suggestion')
            ? 'suggestion'
            : 'thread'
        const pos = view.state.doc.line(line).from
        builder.add(pos, pos, new ReviewGutterMarker(kind, info.count, info.titles.join('\n')))
      }
      return builder.finish()
    },
    domEventHandlers: {
      mousedown(view, lineBlock) {
        const data = view.state.field(reviewDataField, false)
        const anchors = view.state.field(reviewAnchorsField, false)
        if (!data || !anchors) return false
        const line = view.state.doc.lineAt(lineBlock.from).number
        const threadIds = new Set(data.threads.map((t) => t.id))
        const sugIds = new Set(data.suggestions.filter((s) => s.source !== 'track').map((s) => s.id))
        const hit = anchors.list.find(
          (a) => a.inActiveFile && a.line === line && (a.kind === 'suggestion' ? sugIds.has(a.id) : a.kind === 'thread' && threadIds.has(a.id))
        )
        if (hit) {
          options.onSelectItem?.(hit.id, hit.kind === 'suggestion' ? 'suggestion' : 'thread')
          options.onRevealLine?.(view, line)
          return true
        }
        return false
      }
    }
  })

  const selectionReveal = EditorView.updateListener.of((update) => {
    if (!update.selectionSet || !options.onRevealLine) return
    const data = update.state.field(reviewDataField, false)
    const anchors = update.state.field(reviewAnchorsField, false)
    if (!data || !data.activeFile || !anchors) return
    const headLine = update.state.doc.lineAt(update.state.selection.main.head).number
    const pendingSugIds = new Set(
      data.suggestions.filter((s) => s.source !== 'track' && s.status === 'pending').map((s) => s.id)
    )
    const hasSuggestionOnLine = anchors.list.some(
      (a) => a.inActiveFile && a.kind === 'suggestion' && pendingSugIds.has(a.id) && a.line === headLine
    )
    if (hasSuggestionOnLine) {
      options.onRevealLine(update.view, headLine)
    }
  })

  const hoverHandlers = EditorView.domEventHandlers({
    mouseover(event, view) {
      const target = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-review-id]') : null
      const id = target?.dataset.reviewId ?? null
      const current = view.state.field(reviewHoverField, false) ?? null
      if (id !== current) {
        view.dispatch({ effects: setReviewHover.of(id) })
        options.onHoverItem?.(id)
      }
      return false
    },
    mouseleave(_event, view) {
      const current = view.state.field(reviewHoverField, false) ?? null
      if (current !== null) {
        view.dispatch({ effects: setReviewHover.of(null) })
        options.onHoverItem?.(null)
      }
      return false
    }
  })

  const reviewNavKeymap = Prec.high(
    keymap.of([
      {
        key: getShortcut('next-review-item').cmKey,
        run: (view) => nextReviewItem(view, options)
      },
      {
        key: getShortcut('prev-review-item').cmKey,
        run: (view) => prevReviewItem(view, options)
      }
    ])
  )

  return [
    reviewDataField,
    composerField,
    reviewHoverField,
    reviewAnchorsField,
    reviewDecoField,
    reviewDriftPlugin,
    reviewGutter,
    selectionReveal,
    hoverHandlers,
    reviewNavKeymap
  ]
}

export function normActiveFile(file: string): string {
  return normFile(file)
}
