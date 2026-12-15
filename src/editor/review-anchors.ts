// Mapped review anchor state & drift checking (Slice S0).
// Replaces per-keystroke O(doc) re-anchoring with O(items) ChangeSet mapping,
// running full text resolution only on setReviewState or fromOutside writes,
// plus a 300ms debounced idle interior drift check.
import {
  type ChangeDesc,
  type EditorState,
  type Extension,
  StateEffect,
  StateField,
  Transaction
} from '@codemirror/state'
import { EditorView, ViewPlugin, type ViewUpdate } from '@codemirror/view'
import type { ReviewAnchor, ReviewSuggestion, ReviewThread } from '../protocol'
import { fromOutside } from './setup'

export interface ReviewExtensionState {
  threads: ReviewThread[]
  suggestions: ReviewSuggestion[]
  activeFile: string
  activeId?: string | null
}

export interface ReanchoredItem<T extends ReviewThread | ReviewSuggestion> {
  item: T
  inActiveFile: boolean
  from: number | null
  to: number | null
  resolvedLine: number
  drifted: boolean
  ambiguous: boolean
}

export interface ComposerState {
  from: number
  to: number
  mode: 'comment' | 'suggestion'
  initialText?: string
}

export interface ResolvedAnchor {
  id: string
  kind: 'thread' | 'suggestion' | 'track-insert' | 'track-delete' | 'draft'
  from: number
  to: number
  line: number
  drifted: boolean
  ambiguous: boolean
  inActiveFile: boolean
  expectedText: string
  isRange: boolean
}

export interface ReviewAnchorsSnapshot {
  list: readonly ResolvedAnchor[]
  byId: ReadonlyMap<string, ResolvedAnchor>
}

export const setReviewStateEffect = StateEffect.define<ReviewExtensionState>()
export const setComposer = StateEffect.define<ComposerState | null>()
export const markDriftEffect = StateEffect.define<ReadonlyArray<{ id: string; drifted: boolean }>>()

export const reviewDataField = StateField.define<ReviewExtensionState>({
  create() {
    return { threads: [], suggestions: [], activeFile: '', activeId: null }
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setReviewStateEffect)) return effect.value
    }
    return value
  }
})

export const composerField = StateField.define<ComposerState | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) {
      if (e.is(setComposer)) return e.value
    }
    if (!value || !tr.docChanged) return value
    const newFrom = tr.changes.mapPos(value.from, 1)
    const newTo = tr.changes.mapPos(value.to, -1)
    if (newTo < newFrom) {
      const collapsed = Math.max(0, Math.min(tr.state.doc.length, newTo))
      return { ...value, from: collapsed, to: collapsed }
    }
    return { ...value, from: newFrom, to: newTo }
  }
})

export const normFile = (file: string): string => file.replace(/\\/g, '/').replace(/^\.\//, '')

export function computeLineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

export function lineNumberAtOffset(starts: number[], offset: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (starts[mid] <= offset) lo = mid + 1
    else hi = mid - 1
  }
  return Math.max(1, hi + 1)
}

export function lineBounds(text: string, starts: number[], line: number): { start: number; end: number } {
  const idx = Math.max(0, Math.min(starts.length - 1, line - 1))
  const start = starts[idx]
  const next = idx + 1 < starts.length ? starts[idx + 1] - 1 : text.length
  const end = next > start && text.charCodeAt(next - 1) === 13 ? next - 1 : next
  return { start, end }
}

function findAllOccurrences(haystack: string, needle: string, minOffset: number, maxOffset: number): number[] {
  if (!needle) return []
  const out: number[] = []
  let pos = Math.max(0, minOffset)
  const limit = Math.min(haystack.length, maxOffset)
  while (pos <= limit - needle.length) {
    const found = haystack.indexOf(needle, pos)
    if (found === -1 || found + needle.length > limit) break
    out.push(found)
    pos = found + 1
    if (out.length >= 200) break
  }
  return out
}

function matchesContext(text: string, pos: number, len: number, anchor: ReviewAnchor): { before: boolean; after: boolean } {
  const beforeOk = !anchor.beforeText || text.slice(Math.max(0, pos - anchor.beforeText.length), pos) === anchor.beforeText
  const afterOk = !anchor.afterText || text.slice(pos + len, pos + len + anchor.afterText.length) === anchor.afterText
  return { before: beforeOk, after: afterOk }
}

export function resolveAnchorInText(
  docText: string,
  starts: number[],
  anchor: ReviewAnchor
): { from: number | null; to: number | null; line: number; drifted: boolean; ambiguous: boolean } {
  const totalLines = starts.length
  const targetLine = Math.max(1, Math.min(totalLines, anchor.line || 1))
  const { start: lineStart, end: lineEnd } = lineBounds(docText, starts, targetLine)

  const isPointAnchor = !anchor.originalText && (anchor.startCol === anchor.endCol || !anchor.anchorText)
  const expected = isPointAnchor ? '' : anchor.originalText || anchor.anchorText

  // 0. Point-anchor fast path: search for exact `beforeText + afterText` first (handles cross-newline context).
  if (isPointAnchor) {
    const exactFrom = Math.min(lineEnd, lineStart + Math.max(0, anchor.startCol))
    const combo = anchor.beforeText + anchor.afterText
    if (combo) {
      const hits = findAllOccurrences(docText, combo, 0, docText.length)
      if (hits.length === 1) {
        const at = hits[0] + anchor.beforeText.length
        return { from: at, to: at, line: lineNumberAtOffset(starts, at), drifted: false, ambiguous: false }
      }
      if (hits.length > 1) {
        // Disambiguate by exact stored position first, then within +/- 50 lines.
        if (
          exactFrom >= anchor.beforeText.length &&
          exactFrom + anchor.afterText.length <= docText.length &&
          docText.slice(exactFrom - anchor.beforeText.length, exactFrom + anchor.afterText.length) === combo
        ) {
          return { from: exactFrom, to: exactFrom, line: targetLine, drifted: false, ambiguous: false }
        }
        const winStart = lineBounds(docText, starts, Math.max(1, targetLine - 50)).start
        const winEnd = lineBounds(docText, starts, Math.min(totalLines, targetLine + 50)).end
        const near = hits.filter((h) => h + anchor.beforeText.length >= winStart && h + anchor.beforeText.length <= winEnd)
        if (near.length === 1) {
          const at = near[0] + anchor.beforeText.length
          return { from: at, to: at, line: lineNumberAtOffset(starts, at), drifted: false, ambiguous: false }
        }
        return { from: null, to: null, line: targetLine, drifted: true, ambiguous: true }
      }
    }

    // Fallback for point anchors when before+after did not match together
    const lineSlice = docText.slice(lineStart, lineEnd)
    if (anchor.beforeText && lineSlice.includes(anchor.beforeText)) {
      return { from: exactFrom, to: exactFrom, line: targetLine, drifted: false, ambiguous: false }
    }
    if (anchor.afterText && lineSlice.includes(anchor.afterText)) {
      const idx = lineSlice.indexOf(anchor.afterText)
      const at = lineStart + idx
      return { from: at, to: at, line: targetLine, drifted: false, ambiguous: false }
    }
    if (!anchor.beforeText && !anchor.afterText && anchor.line >= 1 && anchor.line <= totalLines) {
      return { from: exactFrom, to: exactFrom, line: targetLine, drifted: false, ambiguous: false }
    }
    for (const [probe, isBefore] of [
      [anchor.beforeText, true],
      [anchor.afterText, false]
    ] as const) {
      if (!probe) continue
      const hits = findAllOccurrences(docText, probe, 0, docText.length)
      if (hits.length === 1) {
        const at = isBefore ? hits[0] + probe.length : hits[0]
        return { from: at, to: at, line: lineNumberAtOffset(starts, at), drifted: false, ambiguous: false }
      }
      if (hits.length > 1) {
        return { from: null, to: null, line: targetLine, drifted: true, ambiguous: true }
      }
    }
    return { from: null, to: null, line: targetLine, drifted: true, ambiguous: false }
  }

  // 1. Exact check at stored (line, startCol, endCol)
  const exactFrom = Math.min(lineEnd, lineStart + Math.max(0, anchor.startCol))
  const exactTo = Math.min(docText.length, lineStart + Math.max(anchor.startCol, anchor.endCol))
  if (docText.slice(exactFrom, exactTo) === expected) {
    return { from: exactFrom, to: exactTo, line: targetLine, drifted: false, ambiguous: false }
  }
  if (exactFrom + expected.length <= docText.length && docText.slice(exactFrom, exactFrom + expected.length) === expected) {
    return { from: exactFrom, to: exactFrom + expected.length, line: targetLine, drifted: false, ambiguous: false }
  }

  // 2. Search within +/- 50 lines
  const winStartLine = Math.max(1, targetLine - 50)
  const winEndLine = Math.min(totalLines, targetLine + 50)
  const winStart = lineBounds(docText, starts, winStartLine).start
  const winEnd = lineBounds(docText, starts, winEndLine).end
  const nearHits = findAllOccurrences(docText, expected, winStart, winEnd)

  if (nearHits.length > 0) {
    const strict = nearHits.filter((pos) => {
      const ctx = matchesContext(docText, pos, expected.length, anchor)
      return ctx.before && ctx.after
    })
    if (strict.length === 1) {
      const pos = strict[0]
      return { from: pos, to: pos + expected.length, line: lineNumberAtOffset(starts, pos), drifted: false, ambiguous: false }
    }
    if (strict.length > 1) {
      return { from: null, to: null, line: targetLine, drifted: true, ambiguous: true }
    }

    const partial = nearHits.filter((pos) => {
      const ctx = matchesContext(docText, pos, expected.length, anchor)
      return (anchor.beforeText && ctx.before) || (anchor.afterText && ctx.after)
    })
    if (partial.length === 1) {
      const pos = partial[0]
      return { from: pos, to: pos + expected.length, line: lineNumberAtOffset(starts, pos), drifted: false, ambiguous: false }
    }
    if (partial.length > 1) {
      return { from: null, to: null, line: targetLine, drifted: true, ambiguous: true }
    }

    if (nearHits.length === 1 && !anchor.beforeText && !anchor.afterText) {
      const pos = nearHits[0]
      return { from: pos, to: pos + expected.length, line: lineNumberAtOffset(starts, pos), drifted: false, ambiguous: false }
    }
    if (nearHits.length === 1 && expected.length >= 6) {
      const pos = nearHits[0]
      return { from: pos, to: pos + expected.length, line: lineNumberAtOffset(starts, pos), drifted: false, ambiguous: false }
    }
    if (nearHits.length > 1) {
      return { from: null, to: null, line: targetLine, drifted: true, ambiguous: true }
    }
  }

  // 3. Full-file search using (originalText, beforeText, afterText), bounded on very large documents
  const fullStart =
    docText.length > FULL_FILE_SEARCH_MAX_CHARS ? lineBounds(docText, starts, Math.max(1, targetLine - 500)).start : 0
  const fullEnd =
    docText.length > FULL_FILE_SEARCH_MAX_CHARS
      ? lineBounds(docText, starts, Math.min(totalLines, targetLine + 500)).end
      : docText.length
  const fullHits = findAllOccurrences(docText, expected, fullStart, fullEnd)
  if (fullHits.length > 0) {
    const strict = fullHits.filter((pos) => {
      const ctx = matchesContext(docText, pos, expected.length, anchor)
      return ctx.before && ctx.after
    })
    if (strict.length === 1) {
      const pos = strict[0]
      return { from: pos, to: pos + expected.length, line: lineNumberAtOffset(starts, pos), drifted: false, ambiguous: false }
    }
    if (strict.length > 1) {
      return { from: null, to: null, line: targetLine, drifted: true, ambiguous: true }
    }

    const partial = fullHits.filter((pos) => {
      const ctx = matchesContext(docText, pos, expected.length, anchor)
      return (anchor.beforeText && ctx.before) || (anchor.afterText && ctx.after)
    })
    if (partial.length === 1) {
      const pos = partial[0]
      return { from: pos, to: pos + expected.length, line: lineNumberAtOffset(starts, pos), drifted: false, ambiguous: false }
    }
    if (fullHits.length === 1 && !anchor.beforeText && !anchor.afterText) {
      const pos = fullHits[0]
      return { from: pos, to: pos + expected.length, line: lineNumberAtOffset(starts, pos), drifted: false, ambiguous: false }
    }
    return { from: null, to: null, line: targetLine, drifted: true, ambiguous: fullHits.length > 1 }
  }

  return { from: null, to: null, line: targetLine, drifted: true, ambiguous: false }
}

export function reanchorItems<T extends ReviewThread | ReviewSuggestion>(
  docText: string,
  items: readonly T[],
  activeFile?: string
): Array<ReanchoredItem<T>> {
  const starts = computeLineStarts(docText)
  const normActive = activeFile ? normFile(activeFile) : null
  return items.map((item) => {
    const itemFile = normFile(item.anchor.file)
    if (normActive && itemFile !== normActive) {
      return {
        item,
        inActiveFile: false,
        from: null,
        to: null,
        resolvedLine: item.anchor.line,
        drifted: item.status === 'drifted',
        ambiguous: false
      }
    }
    const res = resolveAnchorInText(docText, starts, item.anchor)
    return {
      item,
      inActiveFile: true,
      from: res.from,
      to: res.to,
      resolvedLine: res.line,
      drifted: res.drifted,
      ambiguous: res.ambiguous
    }
  })
}

export function createAnchorFromRange(docText: string, file: string, from: number, to: number): ReviewAnchor {
  const clampedFrom = Math.max(0, Math.min(docText.length, from))
  const clampedTo = Math.max(clampedFrom, Math.min(docText.length, to))
  const starts = computeLineStarts(docText)
  const line = lineNumberAtOffset(starts, clampedFrom)
  const { start: lineStart, end: lineEnd } = lineBounds(docText, starts, line)
  const selected = docText.slice(clampedFrom, clampedTo)
  const lineSlice = docText.slice(lineStart, lineEnd)
  return {
    file: normFile(file),
    line,
    startCol: clampedFrom - lineStart,
    endCol: clampedTo - lineStart,
    anchorText: selected || lineSlice.slice(0, 80),
    beforeText: docText.slice(Math.max(0, clampedFrom - 32), clampedFrom),
    afterText: docText.slice(clampedTo, Math.min(docText.length, clampedTo + 32)),
    originalText: selected
  }
}

const EMPTY_ANCHORS: ReviewAnchorsSnapshot = { list: [], byId: new Map() }

export const DRAFT_ANCHOR_ID = '__lt_composer_draft__'

function buildSnapshot(list: readonly ResolvedAnchor[]): ReviewAnchorsSnapshot {
  const byId = new Map<string, ResolvedAnchor>()
  for (const a of list) byId.set(a.id, a)
  return { list, byId }
}

const FULL_FILE_SEARCH_MAX_CHARS = 250_000

function resolveAll(state: EditorState, data: ReviewExtensionState, composer: ComposerState | null): ReviewAnchorsSnapshot {
  const nonTrackCount = data.suggestions.reduce((n, s) => (s.source === 'track' ? n : n + 1), 0)
  if (data.threads.length === 0 && nonTrackCount === 0 && !composer) {
    return EMPTY_ANCHORS
  }
  const list: ResolvedAnchor[] = []
  const doc = state.doc
  const docText = doc.toString()
  const starts = computeLineStarts(docText)
  const normActive = data.activeFile ? normFile(data.activeFile) : null

  const resolveItem = (item: ReviewThread | ReviewSuggestion, kind: 'thread' | 'suggestion') => {
    const itemFile = normFile(item.anchor.file)
    const inActiveFile = !normActive || itemFile === normActive
    const expectedText = item.anchor.originalText || ''
    const isRange = expectedText.length > 0
    if (!inActiveFile) {
      const line = Math.max(1, item.anchor.line || 1)
      list.push({
        id: item.id,
        kind,
        from: 0,
        to: 0,
        line,
        drifted: item.status === 'drifted',
        ambiguous: false,
        inActiveFile: false,
        expectedText,
        isRange
      })
      return
    }
    const res = resolveAnchorInText(docText, starts, item.anchor)
    const clampedLine = Math.max(1, Math.min(doc.lines, res.line || item.anchor.line || 1))
    const lineFrom = doc.line(clampedLine).from
    const from = res.from ?? lineFrom
    const to = res.to ?? from
    list.push({
      id: item.id,
      kind,
      from,
      to,
      line: clampedLine,
      drifted: res.drifted || item.status === 'drifted',
      ambiguous: res.ambiguous,
      inActiveFile: true,
      expectedText,
      isRange
    })
  }

  for (const t of data.threads) resolveItem(t, 'thread')
  for (const s of data.suggestions) {
    if (s.source === 'track') continue
    resolveItem(s, 'suggestion')
  }

  if (composer) {
    const from = Math.max(0, Math.min(doc.length, composer.from))
    const to = Math.max(from, Math.min(doc.length, composer.to))
    list.push({
      id: DRAFT_ANCHOR_ID,
      kind: 'draft',
      from,
      to,
      line: doc.lineAt(from).number,
      drifted: false,
      ambiguous: false,
      inActiveFile: true,
      expectedText: '',
      isRange: false
    })
  }

  return buildSnapshot(list)
}

function mapAll(prev: ReviewAnchorsSnapshot, state: EditorState, changes: ChangeDesc): ReviewAnchorsSnapshot {
  if (prev.list.length === 0) return prev
  const doc = state.doc
  const list: ResolvedAnchor[] = new Array(prev.list.length)
  for (let i = 0; i < prev.list.length; i += 1) {
    const a = prev.list[i]
    if (!a.inActiveFile) {
      list[i] = a
      continue
    }
    if (a.drifted && a.kind !== 'draft' && (!a.isRange || a.ambiguous || a.to <= a.from)) {
      const line = Math.max(1, Math.min(doc.lines, a.line))
      const pos = doc.line(line).from
      list[i] = pos === a.from && pos === a.to ? a : { ...a, from: pos, to: pos, line }
      continue
    }
    let from = changes.mapPos(a.from, 1)
    let to = a.isRange || a.kind === 'draft' ? changes.mapPos(a.to, -1) : from
    if (to < from) {
      if (a.kind === 'draft') {
        from = Math.max(0, Math.min(doc.length, to))
        to = from
      } else {
        to = from
      }
    }
    const line = doc.lineAt(Math.max(0, Math.min(doc.length, from))).number
    list[i] = { ...a, from, to, line }
  }
  return buildSnapshot(list)
}

export const reviewAnchorsField = StateField.define<ReviewAnchorsSnapshot>({
  create: () => EMPTY_ANCHORS,
  update(value, tr) {
    let dataEffect: ReviewExtensionState | undefined
    let composerEffect: ComposerState | null | undefined
    let driftUpdates: ReadonlyArray<{ id: string; drifted: boolean }> | undefined

    for (const e of tr.effects) {
      if (e.is(setReviewStateEffect)) dataEffect = e.value
      else if (e.is(setComposer)) composerEffect = e.value
      else if (e.is(markDriftEffect)) driftUpdates = e.value
    }

    if (dataEffect !== undefined) {
      const composer = composerEffect !== undefined ? composerEffect : (tr.state.field(composerField, false) ?? null)
      return resolveAll(tr.state, dataEffect, composer)
    }

    if (tr.annotation(fromOutside)) {
      if (!tr.docChanged) return value
      const data = tr.state.field(reviewDataField, false) ?? { threads: [], suggestions: [], activeFile: '' }
      const composer = composerEffect !== undefined ? composerEffect : (tr.state.field(composerField, false) ?? null)
      const nonTrackCount = data.suggestions.reduce((n, s) => (s.source === 'track' ? n : n + 1), 0)
      if (data.threads.length === 0 && nonTrackCount === 0 && !composer) return EMPTY_ANCHORS
      if (value.list.length === 0) return resolveAll(tr.state, data, composer)
      // Only re-resolve if at least one active-file anchor was touched by the outside change
      const anyTouched = value.list.some((a) => a.inActiveFile && a.kind !== 'draft' && tr.changes.touchesRange(a.from, a.to))
      if (anyTouched) {
        return resolveAll(tr.state, data, composer)
      }
      // Otherwise fall through to O(items) ChangeSet mapping
    }

    let next = tr.docChanged ? mapAll(value, tr.state, tr.changes) : value

    if (composerEffect !== undefined) {
      const filtered = next.list.filter((a) => a.id !== DRAFT_ANCHOR_ID)
      if (composerEffect) {
        const doc = tr.state.doc
        const from = Math.max(0, Math.min(doc.length, composerEffect.from))
        const to = Math.max(from, Math.min(doc.length, composerEffect.to))
        filtered.push({
          id: DRAFT_ANCHOR_ID,
          kind: 'draft',
          from,
          to,
          line: doc.lineAt(from).number,
          drifted: false,
          ambiguous: false,
          inActiveFile: true,
          expectedText: '',
          isRange: false
        })
      }
      next = buildSnapshot(filtered)
    }

    if (driftUpdates && driftUpdates.length > 0) {
      const patch = new Map(driftUpdates.map((d) => [d.id, d.drifted]))
      let changed = false
      const updated = next.list.map((a) => {
        const nextDrift = patch.get(a.id)
        if (nextDrift === undefined || nextDrift === a.drifted) return a
        changed = true
        return { ...a, drifted: nextDrift }
      })
      if (changed) next = buildSnapshot(updated)
    }

    return next
  }
})

/** Computes interior drift updates for all mapped range anchors whose sliceDoc !== expectedText. */
export function computeDriftUpdates(state: EditorState): Array<{ id: string; drifted: boolean }> {
  const anchors = state.field(reviewAnchorsField, false)
  if (!anchors || anchors.list.length === 0) return []
  const data = state.field(reviewDataField, false)
  const baseStatusDrifted = new Set<string>()
  if (data) {
    for (const t of data.threads) if (t.status === 'drifted') baseStatusDrifted.add(t.id)
    for (const s of data.suggestions) if (s.status === 'drifted') baseStatusDrifted.add(s.id)
  }
  const updates: Array<{ id: string; drifted: boolean }> = []
  for (const a of anchors.list) {
    if (!a.inActiveFile || !a.isRange || !a.expectedText || a.ambiguous) continue
    if (baseStatusDrifted.has(a.id)) continue
    const slice = state.doc.sliceString(a.from, a.to)
    const shouldDrift = slice !== a.expectedText
    if (shouldDrift !== a.drifted) {
      updates.push({ id: a.id, drifted: shouldDrift })
    }
  }
  return updates
}

export const reviewDriftPlugin: Extension = ViewPlugin.fromClass(
  class {
    private timer: ReturnType<typeof setTimeout> | undefined

    constructor(private readonly view: EditorView) {}

    update(update: ViewUpdate): void {
      if (!update.docChanged) return
      const isReset = update.transactions.some(
        (tr) => tr.annotation(fromOutside) || tr.effects.some((e) => e.is(setReviewStateEffect))
      )
      if (isReset) {
        clearTimeout(this.timer)
        return
      }
      clearTimeout(this.timer)
      this.timer = setTimeout(() => {
        this.timer = undefined
        const updates = computeDriftUpdates(this.view.state)
        if (updates.length > 0) {
          this.view.dispatch({
            effects: markDriftEffect.of(updates),
            annotations: Transaction.addToHistory.of(false)
          })
        }
      }, 300)
    }

    destroy(): void {
      clearTimeout(this.timer)
    }
  }
)
