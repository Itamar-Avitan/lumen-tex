// Live "Suggesting" mode (apply-and-track changes) using CM6 transactionExtender + invertedEffects.
import { isolateHistory, invertedEffects } from '@codemirror/commands'
import {
  Annotation,
  type ChangeDesc,
  type ChangeSpec,
  Compartment,
  EditorState,
  type Extension,
  Facet,
  StateEffect,
  StateField,
  type Text,
  Transaction
} from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView, WidgetType } from '@codemirror/view'
import type { ReviewSuggestion } from '../protocol'
import {
  createAnchorFromRange,
  normFile,
  resolveAnchorInText,
  computeLineStarts
} from './review-anchors'
import { fromOutside } from './setup'

export interface TrackedChange {
  id: string
  kind: 'insert' | 'delete'
  from: number
  to: number
  text: string
  author: string
  groupId: string
  createdAt: number
  updatedAt: number
  orphaned?: boolean
  order?: number
}

export const trackAuthor = Facet.define<string, string>({
  combine: (v) => v[v.length - 1] ?? 'Author'
})

export const suggesting = Facet.define<boolean, boolean>({
  combine: (v) => v.some(Boolean)
})

export const trackBypass = Annotation.define<boolean>()

export const suggestingCompartment = new Compartment()

let seqCounter = 0
let deleteOrderSeq = 0
function newId(prefix: string): string {
  seqCounter += 1
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}-${globalThis.crypto.randomUUID()}`
  }
  return `${prefix}-${Date.now().toString(36)}-${seqCounter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

function djb2Hue(author: string): number {
  let hash = 5381
  for (let i = 0; i < author.length; i += 1) {
    hash = ((hash << 5) + hash + author.charCodeAt(i)) | 0
  }
  return (Math.abs(hash) % 12) * 30
}

function mapRecord(rec: TrackedChange, m: ChangeDesc, deleteAssoc: -1 | 1 = -1): TrackedChange {
  if (rec.kind === 'delete') {
    const pos = m.mapPos(rec.from, deleteAssoc)
    return pos === rec.from && pos === rec.to ? rec : { ...rec, from: pos, to: pos }
  }
  const from = m.mapPos(rec.from, 1)
  const to = Math.max(from, m.mapPos(rec.to, -1))
  return from === rec.from && to === rec.to ? rec : { ...rec, from, to }
}

export const addTracked = StateEffect.define<TrackedChange>({ map: mapRecord })
export const restoreTracked = StateEffect.define<{ id: string; rec: TrackedChange | null }>({
  map: (v, m) => ({ id: v.id, rec: v.rec ? mapRecord(v.rec, m) : null })
})
export const removeTracked = StateEffect.define<string>()

class DeletedTextWidget extends WidgetType {
  constructor(readonly rec: TrackedChange) {
    super()
  }

  override eq(other: WidgetType): boolean {
    return (
      other instanceof DeletedTextWidget &&
      other.rec.id === this.rec.id &&
      other.rec.text === this.rec.text &&
      Boolean(other.rec.orphaned) === Boolean(this.rec.orphaned)
    )
  }

  override toDOM(): HTMLElement {
    const el = document.createElement('del')
    el.className = 'cm-lt-track-del'
    if (this.rec.orphaned) el.classList.add('cm-lt-track-orphaned')
    el.dataset.trackId = this.rec.id
    el.dataset.trackGroup = this.rec.groupId
    el.style.setProperty('--lt-author-hue', String(djb2Hue(this.rec.author)))
    const fullDisplay = this.rec.text.replace(/\r?\n/g, '↵')
    el.title = `${this.rec.author}: − ${this.rec.text}`
    el.textContent =
      fullDisplay.length > 160 ? `${fullDisplay.slice(0, 160)}…(+${fullDisplay.length - 160})` : fullDisplay
    return el
  }

  override ignoreEvent(): boolean {
    return false
  }
}

function buildTrackDecorations(list: readonly TrackedChange[], docLength: number): DecorationSet {
  const entries: Array<{ from: number; to: number; side: number; order: number; deco: Decoration }> = []
  for (const rec of list) {
    const from = Math.max(0, Math.min(docLength, rec.from))
    const to = Math.max(from, Math.min(docLength, rec.to))
    const hue = String(djb2Hue(rec.author))
    if (rec.kind === 'insert') {
      if (to > from) {
        entries.push({
          from,
          to,
          side: 0,
          order: 0,
          deco: Decoration.mark({
            class: rec.orphaned ? 'cm-lt-track-ins cm-lt-track-orphaned' : 'cm-lt-track-ins',
            attributes: {
              'data-track-id': rec.id,
              'data-track-group': rec.groupId,
              style: `--lt-author-hue: ${hue}`
            }
          })
        })
      }
    } else {
      entries.push({
        from,
        to: from,
        side: -1,
        order: rec.order ?? rec.createdAt,
        deco: Decoration.widget({
          widget: new DeletedTextWidget(rec),
          side: -1
        })
      })
    }
  }
  entries.sort((a, b) => a.from - b.from || a.side - b.side || a.order - b.order || a.to - b.to)
  return Decoration.set(entries.map((e) => e.deco.range(e.from, e.to)))
}

function outsideMap(list: readonly TrackedChange[], tr: Transaction): TrackedChange[] {
  let startText: string | null = null
  let nextText: string | null = null
  let nextStarts: number[] | null = null

  return list.map((rec) => {
    const touches = tr.changes.touchesRange(rec.from, rec.to)
    if (!touches) return mapRecord(rec, tr.changes, 1)

    if (rec.kind === 'delete' && rec.from === rec.to) {
      let pureInsertAtPoint = false
      tr.changes.iterChanges((fromA, toA) => {
        if (fromA === toA && fromA === rec.from) pureInsertAtPoint = true
      })
      if (pureInsertAtPoint) {
        return mapRecord(rec, tr.changes, 1)
      }
    }

    if (startText === null) {
      startText = tr.startState.doc.toString()
      nextText = tr.state.doc.toString()
      nextStarts = computeLineStarts(nextText)
    }

    const anchor = createAnchorFromRange(startText, '', rec.from, rec.to)
    const res = resolveAnchorInText(nextText!, nextStarts!, anchor)
    if (!res.drifted && res.from !== null && res.to !== null) {
      const resolvedTo = rec.kind === 'delete' ? res.from : res.to
      return { ...rec, from: res.from, to: resolvedTo, orphaned: false }
    }
    const mapped = mapRecord(rec, tr.changes, 1)
    return { ...mapped, orphaned: true }
  })
}

export const trackedField = StateField.define<{ list: readonly TrackedChange[]; decos: DecorationSet }>({
  create: () => ({ list: [], decos: Decoration.none }),
  update(value, tr) {
    const isOutside = Boolean(tr.annotation(fromOutside))
    let list: TrackedChange[] = isOutside && tr.docChanged
      ? outsideMap(value.list, tr)
      : tr.docChanged
        ? value.list.map((r) => mapRecord(r, tr.changes))
        : [...value.list]

    let touchedList = isOutside && tr.docChanged
    for (const e of tr.effects) {
      if (e.is(addTracked)) {
        const idx = list.findIndex((r) => r.id === e.value.id)
        if (idx >= 0) list[idx] = e.value
        else list.push(e.value)
        touchedList = true
      } else if (e.is(restoreTracked)) {
        const idx = list.findIndex((r) => r.id === e.value.id)
        if (e.value.rec === null) {
          if (idx >= 0) {
            list.splice(idx, 1)
            touchedList = true
          }
        } else {
          if (idx >= 0) list[idx] = e.value.rec
          else list.push(e.value.rec)
          touchedList = true
        }
      } else if (e.is(removeTracked)) {
        const next = list.filter((r) => r.id !== e.value)
        if (next.length !== list.length) {
          list = next
          touchedList = true
        }
      }
    }

    // Drop any zero-length non-orphaned inserts that collapsed to empty
    if (touchedList) {
      list = list.filter((r) => r.kind === 'delete' || r.to > r.from || Boolean(r.orphaned))
    }

    if (!touchedList && !tr.docChanged) return value
    const decos = touchedList ? buildTrackDecorations(list, tr.state.doc.length) : value.decos.map(tr.changes)
    return { list, decos }
  },
  provide: (f) => EditorView.decorations.from(f, (v) => v.decos)
})

function coveredByDeletion(rec: TrackedChange, changes: ChangeDesc): boolean {
  if (rec.kind !== 'insert' || rec.from >= rec.to) return false
  const newFrom = changes.mapPos(rec.from, 1)
  const newTo = changes.mapPos(rec.to, -1)
  return newFrom >= newTo
}

function subtractInsertRanges(
  doc: Text,
  fromA: number,
  toA: number,
  records: readonly TrackedChange[]
): { baseline: string; subtracted: Array<{ from: number; to: number }> } {
  if (fromA >= toA) return { baseline: '', subtracted: [] }
  const intervals: Array<{ from: number; to: number }> = []
  for (const r of records) {
    if (r.kind !== 'insert' || r.to <= fromA || r.from >= toA) continue
    intervals.push({ from: Math.max(fromA, r.from), to: Math.min(toA, r.to) })
  }
  if (intervals.length === 0) {
    return { baseline: doc.sliceString(fromA, toA), subtracted: [] }
  }
  intervals.sort((a, b) => a.from - b.from || a.to - b.to)
  const merged: Array<{ from: number; to: number }> = []
  for (const iv of intervals) {
    const prev = merged[merged.length - 1]
    if (prev && iv.from <= prev.to) prev.to = Math.max(prev.to, iv.to)
    else merged.push({ ...iv })
  }
  let out = ''
  let cursor = fromA
  for (const iv of merged) {
    if (iv.from > cursor) out += doc.sliceString(cursor, iv.from)
    cursor = iv.to
  }
  if (cursor < toA) out += doc.sliceString(cursor, toA)
  return { baseline: out, subtracted: merged }
}

function baselineOffsetForPoint(fromA: number, point: number, subtracted: ReadonlyArray<{ from: number; to: number }>): number {
  let removedBefore = 0
  for (const iv of subtracted) {
    if (iv.to <= point) removedBefore += iv.to - iv.from
    else if (iv.from < point) removedBefore += point - iv.from
  }
  return Math.max(0, point - fromA - removedBefore)
}

function spliceDeleted(
  baseline: string,
  fromA: number,
  prevs: readonly TrackedChange[],
  subtracted: ReadonlyArray<{ from: number; to: number }>
): string {
  const sorted = [...prevs].sort((a, b) => a.from - b.from)
  let out = ''
  let cursor = 0
  for (const prev of sorted) {
    const off = Math.min(baseline.length, baselineOffsetForPoint(fromA, prev.from, subtracted))
    if (off > cursor) out += baseline.slice(cursor, off)
    out += prev.text
    cursor = off
  }
  if (cursor < baseline.length) out += baseline.slice(cursor)
  return out
}

export const trackRecorder = EditorState.transactionExtender.of((tr) => {
  if (!tr.docChanged || tr.annotation(fromOutside) || tr.annotation(trackBypass)) return null
  if (tr.isUserEvent('undo') || tr.isUserEvent('redo')) return null
  const trackedState = tr.startState.field(trackedField, false)
  if (!trackedState) return null

  const start = trackedState.list
  const effects: StateEffect<unknown>[] = []
  const removedIds = new Set<string>()
  const on = tr.startState.facet(suggesting) && !tr.startState.readOnly
  const author = tr.startState.facet(trackAuthor)
  const txGroupId = newId('grp')
  const now = Date.now()

  // (a) Maintenance — always (even in Editing mode): records whose range the change fully removes
  //     are removed EXPLICITLY so invertedEffects can restore them on undo.
  for (const rec of start) {
    if (rec.kind === 'insert' && coveredByDeletion(rec, tr.changes)) {
      effects.push(removeTracked.of(rec.id))
      removedIds.add(rec.id)
    }
  }
  if (!on) return effects.length ? { effects } : null

  // (b) Recording — Suggesting mode only.
  tr.changes.iterChanges((fromA, toA, fromB, toB, inserted) => {
    // 1. Deleted baseline text = [fromA, toA) minus any pending insert ranges.
    const { baseline, subtracted } = subtractInsertRanges(tr.startState.doc, fromA, toA, start)
    if (baseline) {
      const prevs = start.filter(
        (r) => r.kind === 'delete' && r.author === author && r.from >= fromA && r.from <= toA && !removedIds.has(r.id)
      )
      if (prevs.length > 0) {
        const primary = prevs[0]
        const combinedText = spliceDeleted(baseline, fromA, prevs, subtracted)
        effects.push(
          restoreTracked.of({
            id: primary.id,
            rec: { ...primary, from: fromB, to: fromB, text: combinedText, updatedAt: now }
          })
        )
        for (let i = 1; i < prevs.length; i += 1) {
          effects.push(removeTracked.of(prevs[i].id))
          removedIds.add(prevs[i].id)
        }
      } else {
        const leftDeletes = start.filter(
          (r) => r.kind === 'delete' && r.author !== author && !removedIds.has(r.id) && r.from === fromA
        )
        const rightDeletes = start.filter(
          (r) =>
            r.kind === 'delete' &&
            r.author !== author &&
            !removedIds.has(r.id) &&
            r.from > fromA &&
            r.from <= toA
        )
        const leftMax = leftDeletes.reduce((m, r) => Math.max(m, r.order ?? 0), -Infinity)
        let order: number
        if (rightDeletes.length > 0) {
          const rightMin = rightDeletes.reduce((m, r) => Math.min(m, r.order ?? 0), Infinity)
          if (leftMax === -Infinity) {
            order = rightMin - 1
          } else if (leftMax < rightMin) {
            order = (leftMax + rightMin) / 2
          } else {
            order = leftMax + 1
            const bump = order - rightMin + 1
            for (const r of rightDeletes) {
              if ((r.order ?? 0) <= order) {
                effects.push(
                  restoreTracked.of({
                    id: r.id,
                    rec: { ...r, from: fromB, to: fromB, order: (r.order ?? 0) + bump }
                  })
                )
              }
            }
          }
        } else {
          order = leftMax === -Infinity ? ++deleteOrderSeq : Math.max(++deleteOrderSeq, leftMax + 1)
        }
        effects.push(
          addTracked.of({
            id: newId('trk'),
            kind: 'delete',
            from: fromB,
            to: fromB,
            text: baseline,
            author,
            groupId: txGroupId,
            createdAt: now,
            updatedAt: now,
            order
          })
        )
      }
    }

    // 2. Inserted text -> extend an adjacent/overlapping own insert, or create one.
    if (inserted.length) {
      const inside = start.some(
        (r) => r.kind === 'insert' && r.author === author && !removedIds.has(r.id) && r.from < fromA && toA < r.to
      )
      if (inside) return

      const adj = !baseline
        ? start.find(
            (r) =>
              r.kind === 'insert' &&
              r.author === author &&
              !removedIds.has(r.id) &&
              (r.to === fromA || r.from === toA || (r.from <= toA && fromA <= r.to))
          )
        : start.find(
            (r) =>
              r.kind === 'insert' &&
              r.author === author &&
              !removedIds.has(r.id) &&
              r.from <= toA &&
              fromA <= r.to &&
              !(r.to === fromA || r.from === toA)
          )

      if (adj) {
        effects.push(
          restoreTracked.of({
            id: adj.id,
            rec: {
              ...adj,
              from: Math.min(tr.changes.mapPos(adj.from, -1), fromB),
              to: Math.max(tr.changes.mapPos(adj.to, 1), toB),
              updatedAt: now
            }
          })
        )
      } else {
        effects.push(
          addTracked.of({
            id: newId('trk'),
            kind: 'insert',
            from: fromB,
            to: toB,
            text: '',
            author,
            groupId: txGroupId,
            createdAt: now,
            updatedAt: now
          })
        )
      }
    }
  })

  return effects.length ? { effects } : null
})

export const trackHistory = invertedEffects.of((tr) => {
  const trackedState = tr.startState.field(trackedField, false)
  if (!trackedState) return []
  const before = trackedState.list
  const out: StateEffect<unknown>[] = []
  for (const e of tr.effects) {
    if (e.is(addTracked)) {
      out.push(restoreTracked.of({ id: e.value.id, rec: null }))
    } else if (e.is(removeTracked) || e.is(restoreTracked)) {
      const id = e.is(removeTracked) ? e.value : e.value.id
      out.push(restoreTracked.of({ id, rec: before.find((r) => r.id === id) ?? null }))
    }
  }
  return out
})

/** The marks an undo or redo took away or brought back, so Review can follow them. */
export function historyDelta(transactions: readonly Transaction[]): { removed: string[]; added: string[] } | null {
  const removed: string[] = []
  const added: string[] = []
  for (const tr of transactions) {
    if (!tr.isUserEvent('undo') && !tr.isUserEvent('redo')) continue
    const before = new Set(tr.startState.field(trackedField, false)?.list.map((r) => r.id))
    const after = new Set(tr.state.field(trackedField, false)?.list.map((r) => r.id))
    removed.push(...[...before].filter((id) => !after.has(id)))
    added.push(...[...after].filter((id) => !before.has(id)))
  }
  return removed.length || added.length ? { removed, added } : null
}

export const trackTheme = EditorView.baseTheme({
  '.cm-lt-track-ins': {
    backgroundColor: 'var(--lt-track-ins-bg, rgba(26, 127, 55, 0.16))',
    boxShadow: 'inset 0 -1.5px 0 var(--lt-track-ins-line, rgba(26, 127, 55, 0.7))'
  },
  '.cm-lt-track-del': {
    color: 'var(--lt-track-del-fg, #a81521)',
    textDecoration: 'line-through',
    textDecorationThickness: '1.5px',
    opacity: '1'
  }
})

export const trackChangesExtensions: Extension = [trackedField, trackRecorder, trackHistory, trackTheme]

export function setSuggesting(view: EditorView, on: boolean, author: string): void {
  view.dispatch({
    effects: suggestingCompartment.reconfigure([
      suggesting.of(on),
      trackAuthor.of(author || 'Author'),
      on ? EditorView.editorAttributes.of({ class: 'lt-suggesting' }) : []
    ])
  })
}

function expandGroups(
  list: readonly TrackedChange[],
  ids: readonly string[],
  verdict: 'accept' | 'reject'
): TrackedChange[] {
  const selectedIds = new Set(ids)
  const groupIds = new Set<string>()
  for (const r of list) {
    if (selectedIds.has(r.id)) groupIds.add(r.groupId)
  }
  if (verdict === 'reject') {
    let added = true
    while (added) {
      added = false
      const rejectedInserts = list.filter((r) => r.kind === 'insert' && (selectedIds.has(r.id) || groupIds.has(r.groupId)))
      for (const outer of rejectedInserts) {
        for (const inner of list) {
          if (inner.from >= outer.from && inner.to <= outer.to && !groupIds.has(inner.groupId)) {
            groupIds.add(inner.groupId)
            added = true
          }
        }
      }
    }
  }
  return list.filter((r) => selectedIds.has(r.id) || groupIds.has(r.groupId))
}

export function resolveTracked(view: EditorView, ids: readonly string[], verdict: 'accept' | 'reject'): boolean {
  const trackedState = view.state.field(trackedField, false)
  if (!trackedState || view.state.readOnly) return false
  const recs = expandGroups(trackedState.list, ids, verdict)
  const resolvable = verdict === 'reject' ? recs.filter((r) => !r.orphaned) : recs
  if (resolvable.length === 0) return false

  const changes: ChangeSpec[] = []
  if (verdict === 'reject') {
    const ordered = [...resolvable].sort((a, b) => {
      if (a.from !== b.from) return a.from - b.from
      if (a.kind !== b.kind) return a.kind === 'delete' ? -1 : 1
      return (a.order ?? a.createdAt) - (b.order ?? b.createdAt)
    })
    for (const r of ordered) {
      if (r.kind === 'insert') changes.push({ from: r.from, to: r.to })
      else changes.push({ from: r.from, insert: r.text })
    }
  }

  view.dispatch({
    changes,
    effects: resolvable.map((r) => removeTracked.of(r.id)),
    annotations: [trackBypass.of(true), isolateHistory.of('full')],
    userEvent: verdict === 'accept' ? 'review.accept' : 'review.reject'
  })
  return true
}

export function toSuggestions(
  records: readonly TrackedChange[],
  docText: string,
  file: string
): ReviewSuggestion[] {
  const cleanFile = normFile(file)
  return records.map((rec) => {
    if (rec.kind === 'insert') {
      const from = Math.max(0, Math.min(docText.length, rec.from))
      const to = Math.max(from, Math.min(docText.length, rec.to))
      return {
        id: rec.id,
        anchor: createAnchorFromRange(docText, cleanFile, from, to),
        proposedText: docText.slice(from, to),
        author: rec.author,
        status: 'pending',
        source: 'track',
        track: {
          kind: 'insert',
          text: '',
          groupId: rec.groupId,
          ...(rec.orphaned ? { orphaned: true } : {})
        },
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt
      }
    }
    const pos = Math.max(0, Math.min(docText.length, rec.from))
    return {
      id: rec.id,
      anchor: createAnchorFromRange(docText, cleanFile, pos, pos),
      proposedText: '',
      author: rec.author,
      status: 'pending',
      source: 'track',
      track: {
        kind: 'delete',
        text: rec.text,
        groupId: rec.groupId,
        ...(rec.orphaned ? { orphaned: true } : {})
      },
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt
    }
  })
}

export function serializeTracked(state: EditorState, file: string): ReviewSuggestion[] {
  const trackedState = state.field(trackedField, false)
  if (!trackedState) return []
  return toSuggestions(trackedState.list, state.doc.toString(), file)
}

export function hydrateTracked(
  docText: string,
  file: string,
  suggestions: readonly ReviewSuggestion[]
): TrackedChange[] {
  const cleanFile = normFile(file)
  const starts = computeLineStarts(docText)
  const out: TrackedChange[] = []

  for (const s of suggestions) {
    if (s.source !== 'track' || !s.track || s.status !== 'pending') continue
    if (normFile(s.anchor.file) !== cleanFile) continue
    const res = resolveAnchorInText(docText, starts, s.anchor)
    if (!res.drifted && res.from !== null && res.to !== null) {
      out.push({
        id: s.id,
        kind: s.track.kind,
        from: res.from,
        to: s.track.kind === 'delete' ? res.from : res.to,
        text: s.track.text,
        author: s.author,
        groupId: s.track.groupId,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        ...(s.track.orphaned ? { orphaned: true } : {})
      })
    } else {
      const lineIdx = Math.max(0, Math.min(starts.length - 1, (s.anchor.line || 1) - 1))
      const fallbackPos = Math.min(docText.length, starts[lineIdx] + Math.max(0, s.anchor.startCol))
      out.push({
        id: s.id,
        kind: s.track.kind,
        from: fallbackPos,
        to: fallbackPos,
        text: s.track.text,
        author: s.author,
        groupId: s.track.groupId,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        orphaned: true
      })
    }
  }
  return out
}

export function hydrateTrackedInView(
  view: EditorView,
  file: string,
  suggestions: readonly ReviewSuggestion[]
): void {
  const existing = view.state.field(trackedField, false)
  if (!existing || existing.list.length > 0) return
  const records = hydrateTracked(view.state.doc.toString(), file, suggestions)
  if (records.length === 0) return
  view.dispatch({
    effects: records.map((rec) => restoreTracked.of({ id: rec.id, rec })),
    annotations: [trackBypass.of(true), Transaction.addToHistory.of(false)]
  })
}

export function reconcileTrackedInView(
  view: EditorView,
  file: string,
  suggestions: readonly ReviewSuggestion[],
  saved: ReadonlySet<string>
): void {
  const existing = view.state.field(trackedField, false)
  if (!existing) return
  const cleanFile = normFile(file)
  const remoteForFile = suggestions.filter(
    (s) => s.source === 'track' && Boolean(s.track) && s.status === 'pending' && normFile(s.anchor.file) === cleanFile
  )
  const remoteIds = new Set(remoteForFile.map((s) => s.id))
  const currentIds = new Set(existing.list.map((r) => r.id))

  const missing = remoteForFile.filter((s) => !currentIds.has(s.id))
  const toAdd = missing.length > 0 ? hydrateTracked(view.state.doc.toString(), file, missing) : []
  const toRemove = existing.list.filter((r) => !remoteIds.has(r.id) && saved.has(r.id)).map((r) => r.id)

  if (toAdd.length === 0 && toRemove.length === 0) return
  view.dispatch({
    effects: [
      ...toAdd.map((rec) => restoreTracked.of({ id: rec.id, rec })),
      ...toRemove.map((id) => removeTracked.of(id))
    ],
    annotations: [trackBypass.of(true), Transaction.addToHistory.of(false)]
  })
}
