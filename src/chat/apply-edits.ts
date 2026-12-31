// Turns a planned reply into editor transactions: one per file, so one undo takes it back.
import { isolateHistory } from '@codemirror/commands'
import { StateEffect, StateField, type TransactionSpec, type EditorState } from '@codemirror/state'
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view'
import { addTracked, trackBypass, trackedField, type TrackedChange } from '../editor/track-changes'
import type { Change, FileNow } from './edits'

export function fileNow(state: EditorState, editable: boolean): FileNow {
  return {
    text: state.doc.toString(),
    readOnly: state.readOnly || !editable,
    pending: state.field(trackedField, false)?.list ?? []
  }
}

/**
 * `author` set: the changes arrive as that author's pending suggestions, one accept/reject group per
 * run of touching changes. Otherwise they are written as they are, never recorded as the user's own suggestions.
 */
export function editSpec(state: EditorState, changes: readonly Change[], author?: string): TransactionSpec {
  const effects: StateEffect<unknown>[] = []
  let shift = 0
  let group = ''
  let end = -1
  for (const c of changes) {
    const from = c.from + shift
    shift += c.insert.length - (c.to - c.from)
    if (!author) continue
    const now = Date.now()
    // Touching changes resolve together: apart, two deletions share a position and can return swapped.
    if (c.from !== end) group = `grp-${crypto.randomUUID()}`
    end = c.to
    const base = { from, author, groupId: group, createdAt: now, updatedAt: now }
    const add = (rec: Pick<TrackedChange, 'kind' | 'to' | 'text'>) =>
      effects.push(addTracked.of({ ...base, ...rec, id: `trk-${crypto.randomUUID()}` }))
    if (c.to > c.from) add({ kind: 'delete', to: from, text: state.doc.sliceString(c.from, c.to) })
    if (c.insert) add({ kind: 'insert', to: from + c.insert.length, text: '' })
  }
  return {
    changes: changes.map((c) => ({ from: c.from, to: c.to, insert: c.insert.replace(/\n/g, state.lineBreak) })),
    effects,
    annotations: [trackBypass.of(true), isolateHistory.of('full')],
    userEvent: 'input.chat'
  }
}

const flash = StateEffect.define<ReadonlyArray<{ from: number; to: number }>>()
const flashMark = Decoration.mark({ class: 'cm-lt-chat-flash' })

const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let next = tr.docChanged ? value.map(tr.changes) : value
    for (const e of tr.effects) {
      if (e.is(flash)) {
        next = Decoration.set(e.value.filter((r) => r.to > r.from).map((r) => flashMark.range(r.from, r.to)), true)
      }
    }
    return next
  },
  provide: (f) => EditorView.decorations.from(f)
})

/** Briefly marks the changed text and brings the first change into view. */
export function highlight(view: EditorView, ranges: ReadonlyArray<{ from: number; to: number }>): void {
  if (!view.state.field(flashField, false)) view.dispatch({ effects: StateEffect.appendConfig.of(flashField) })
  view.dispatch({ effects: [flash.of(ranges), EditorView.scrollIntoView(ranges[0].from, { y: 'center' })] })
  window.setTimeout(() => view.dom.isConnected && view.dispatch({ effects: flash.of([]) }), 2500)
}
