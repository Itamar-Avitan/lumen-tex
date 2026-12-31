import assert from 'node:assert/strict'
import { test } from 'node:test'
import { history, insertNewline, redo, undo } from '@codemirror/commands'
import { EditorSelection, EditorState, type Extension, Transaction, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { analysisField } from './analysis'
import { crlfLineBreaks, fromOutside } from './setup'
import {
  hydrateTracked,
  historyDelta,
  hydrateTrackedInView,
  reconcileTrackedInView,
  resolveTracked,
  setSuggesting,
  suggesting,
  suggestingCompartment,
  toSuggestions,
  trackAuthor,
  trackBypass,
  trackChangesExtensions,
  trackedField
} from './track-changes'
import { backspaceInPlace, visualMode } from './visual'

function createHeadlessView(doc: string, extra: Extension[] = [], isSuggesting = true, author = 'A'): EditorView {
  const state = EditorState.create({
    doc,
    extensions: [
      history(),
      trackChangesExtensions,
      suggesting.of(isSuggesting),
      trackAuthor.of(author),
      ...extra
    ]
  })
  const view = {
    state,
    dom: { isConnected: false },
    plugin() {
      return null
    },
    focus() {},
    dispatch(...specs: (Transaction | TransactionSpec)[]) {
      const tr =
        specs.length === 1 && specs[0] instanceof Transaction
          ? specs[0]
          : this.state.update(...(specs as TransactionSpec[]))
      this.state = tr.state
    }
  }
  return view as unknown as EditorView
}

test('U1: five adjacent single-character inserts give one insert record with sliceDoc === hello', () => {
  const view = createHeadlessView('start  end')
  let pos = 6
  for (const ch of 'hello') {
    view.dispatch({ changes: { from: pos, insert: ch }, userEvent: 'input.type' })
    pos += 1
  }
  const recs = view.state.field(trackedField).list
  assert.equal(recs.length, 1)
  assert.equal(recs[0].kind, 'insert')
  assert.equal(view.state.sliceDoc(recs[0].from, recs[0].to), 'hello')
})

test('U2: three Backspaces give one delete record abc in reading order; three forward Deletes behave the same', () => {
  const viewBack = createHeadlessView('xxabcyy')
  // Backspace 'c' (4..5), 'b' (3..4), 'a' (2..3)
  viewBack.dispatch({ changes: { from: 4, to: 5 }, userEvent: 'delete.backward' })
  viewBack.dispatch({ changes: { from: 3, to: 4 }, userEvent: 'delete.backward' })
  viewBack.dispatch({ changes: { from: 2, to: 3 }, userEvent: 'delete.backward' })
  const backRecs = viewBack.state.field(trackedField).list
  assert.equal(backRecs.length, 1)
  assert.equal(backRecs[0].kind, 'delete')
  assert.equal(backRecs[0].text, 'abc')
  assert.equal(backRecs[0].from, 2)

  const viewFwd = createHeadlessView('xxabcyy')
  viewFwd.dispatch({ changes: { from: 2, to: 3 }, userEvent: 'delete.forward' })
  viewFwd.dispatch({ changes: { from: 2, to: 3 }, userEvent: 'delete.forward' })
  viewFwd.dispatch({ changes: { from: 2, to: 3 }, userEvent: 'delete.forward' })
  const fwdRecs = viewFwd.state.field(trackedField).list
  assert.equal(fwdRecs.length, 1)
  assert.equal(fwdRecs[0].kind, 'delete')
  assert.equal(fwdRecs[0].text, 'abc')
  assert.equal(fwdRecs[0].from, 2)
})

test('U3: select + type gives a delete and an insert with the same groupId and delete point === insert.from', () => {
  const view = createHeadlessView('Hello old world.')
  const from = 'Hello '.length
  const to = from + 'old'.length
  view.dispatch({ changes: { from, to, insert: 'new' }, userEvent: 'input.type' })
  const recs = view.state.field(trackedField).list
  assert.equal(recs.length, 2)
  const del = recs.find((r) => r.kind === 'delete')!
  const ins = recs.find((r) => r.kind === 'insert')!
  assert.equal(del.groupId, ins.groupId)
  assert.equal(del.from, ins.from)
  assert.equal(del.text, 'old')
  assert.equal(view.state.sliceDoc(ins.from, ins.to), 'new')
})

test('U4: deleting inside own insert shrinks it; deleting all of it removes the record', () => {
  const view = createHeadlessView('prefix suffix')
  view.dispatch({ changes: { from: 7, insert: 'hello ' }, userEvent: 'input.type' })
  assert.equal(view.state.field(trackedField).list.length, 1)

  // Delete 'll' inside 'hello '
  view.dispatch({ changes: { from: 9, to: 11 }, userEvent: 'delete.backward' })
  let recs = view.state.field(trackedField).list
  assert.equal(recs.length, 1)
  assert.equal(recs[0].kind, 'insert')
  assert.equal(view.state.sliceDoc(recs[0].from, recs[0].to), 'heo ')

  // Delete remaining 'heo '
  view.dispatch({ changes: { from: recs[0].from, to: recs[0].to }, userEvent: 'delete.backward' })
  recs = view.state.field(trackedField).list
  assert.equal(recs.length, 0)
})

test('U5: accepting an insert leaves doc unchanged and removes record; undo brings record back; redo removes again', () => {
  const view = createHeadlessView('A  B')
  view.dispatch({ changes: { from: 2, insert: 'mid' }, userEvent: 'input.type' })
  const id = view.state.field(trackedField).list[0].id
  assert.equal(resolveTracked(view, [id], 'accept'), true)
  assert.equal(view.state.doc.toString(), 'A mid B')
  assert.equal(view.state.field(trackedField).list.length, 0)

  assert.equal(undo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }), true)
  assert.equal(view.state.doc.toString(), 'A mid B')
  assert.equal(view.state.field(trackedField).list.length, 1)
  assert.equal(view.state.field(trackedField).list[0].id, id)

  assert.equal(redo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }), true)
  assert.equal(view.state.field(trackedField).list.length, 0)
})

test('U6: rejecting an insert removes text and record in one transaction; one undo restores both', () => {
  const view = createHeadlessView('A  B')
  view.dispatch({ changes: { from: 2, insert: 'mid' }, userEvent: 'input.type' })
  const id = view.state.field(trackedField).list[0].id
  assert.equal(resolveTracked(view, [id], 'reject'), true)
  assert.equal(view.state.doc.toString(), 'A  B')
  assert.equal(view.state.field(trackedField).list.length, 0)

  assert.equal(undo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }), true)
  assert.equal(view.state.doc.toString(), 'A mid B')
  assert.equal(view.state.field(trackedField).list.length, 1)
})

test('U7: typing abc in one history group, then one undo leaves zero records and original doc; redo gives abc', () => {
  const view = createHeadlessView('start ')
  let pos = 6
  for (const ch of 'abc') {
    view.dispatch({ changes: { from: pos, insert: ch }, userEvent: 'input.type' })
    pos += 1
  }
  assert.equal(view.state.doc.toString(), 'start abc')
  assert.equal(view.state.field(trackedField).list.length, 1)

  assert.equal(undo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }), true)
  assert.equal(view.state.doc.toString(), 'start ')
  assert.equal(view.state.field(trackedField).list.length, 0)

  assert.equal(redo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }), true)
  assert.equal(view.state.doc.toString(), 'start abc')
  const recs = view.state.field(trackedField).list
  assert.equal(recs.length, 1)
  assert.equal(view.state.sliceDoc(recs[0].from, recs[0].to), 'abc')
})

test('U8: rejecting a delete restores text; rejecting a replacement group restores original exactly', () => {
  const original = 'The quick brown fox.'
  const view = createHeadlessView(original)
  // Delete 'quick '
  view.dispatch({ changes: { from: 4, to: 10 }, userEvent: 'delete.backward' })
  const delId = view.state.field(trackedField).list[0].id
  assert.equal(resolveTracked(view, [delId], 'reject'), true)
  assert.equal(view.state.doc.toString(), original)

  // Replace 'brown' with 'red'
  view.dispatch({ changes: { from: 10, to: 15, insert: 'red' }, userEvent: 'input.type' })
  const repId = view.state.field(trackedField).list[0].id
  assert.equal(resolveTracked(view, [repId], 'reject'), true)
  assert.equal(view.state.doc.toString(), original)
  assert.equal(view.state.field(trackedField).list.length, 0)
})

test('U9: fromOutside maps unrelated records, re-anchors surviving line replace, and marks destroyed context orphaned', () => {
  const doc = 'Header line\nMiddle target line with insertion.\nFooter line\n'
  const view = createHeadlessView(doc)
  const insPos = doc.indexOf('insertion')
  view.dispatch({ changes: { from: insPos, to: insPos + 9, insert: 'revision' }, userEvent: 'input.type' })
  assert.equal(view.state.field(trackedField).list.length, 2)

  // 1. Unrelated fromOutside edit at line 1
  view.dispatch({
    changes: { from: 0, to: 11, insert: 'Updated Header' },
    annotations: [fromOutside.of(true)]
  })
  assert.ok(view.state.field(trackedField).list.every((r) => !r.orphaned))

  // 2. fromOutside line replace touching the record's line where text survives
  const line2 = view.state.doc.line(2)
  view.dispatch({
    changes: { from: line2.from, to: line2.to, insert: '  Middle target line with revision.' },
    annotations: [fromOutside.of(true)]
  })
  const reanchored = view.state.field(trackedField).list
  assert.ok(reanchored.every((r) => !r.orphaned))

  // 3. fromOutside destroys context -> orphaned & reject returns false
  const line2Again = view.state.doc.line(2)
  view.dispatch({
    changes: { from: line2Again.from, to: line2Again.to, insert: 'Completely unrelated content.' },
    annotations: [fromOutside.of(true)]
  })
  const orphaned = view.state.field(trackedField).list
  assert.ok(orphaned.some((r) => r.orphaned))
  assert.equal(resolveTracked(view, [orphaned[0].id], 'reject'), false)
})

test('U10: Editing mode creates no records, does not extend edge, and explicitly removes deleted record (undo restores)', () => {
  const compView = EditorState.create({
    doc: 'Hello  world',
    extensions: [history(), trackChangesExtensions, suggestingCompartment.of([suggesting.of(true), trackAuthor.of('A')])]
  })
  const vObj: { state: EditorState; dispatch: (...specs: (Transaction | TransactionSpec)[]) => void } = {
    state: compView,
    dispatch(...specs: (Transaction | TransactionSpec)[]) {
      const tr =
        specs.length === 1 && specs[0] instanceof Transaction
          ? specs[0]
          : this.state.update(...(specs as TransactionSpec[]))
      this.state = tr.state
    }
  }
  const v = vObj as unknown as EditorView

  v.dispatch({ changes: { from: 6, insert: 'foo' }, userEvent: 'input.type' })
  assert.equal(v.state.field(trackedField).list.length, 1)

  // Switch to Editing mode: typing does not create records or extend 'foo'
  setSuggesting(v, false, 'A')
  v.dispatch({ changes: { from: 0, insert: 'X' }, userEvent: 'input.type' })
  assert.equal(v.state.field(trackedField).list.length, 1)

  const beforeEdge = v.state.field(trackedField).list[0]
  v.dispatch({ changes: { from: beforeEdge.to, insert: '!' }, userEvent: 'input.type' })
  const afterEdge = v.state.field(trackedField).list
  assert.equal(afterEdge.length, 1)
  assert.equal(v.state.sliceDoc(afterEdge[0].from, afterEdge[0].to), 'foo')

  // Deleting 'foo' in Editing mode removes the record explicitly, and undo restores it
  v.dispatch({ changes: { from: afterEdge[0].from, to: afterEdge[0].to }, userEvent: 'delete.backward' })
  assert.equal(v.state.field(trackedField).list.length, 0)
  assert.equal(undo({ state: v.state, dispatch: (tr) => v.dispatch(tr) }), true)
  assert.equal(v.state.field(trackedField).list.length, 1)
  assert.equal(v.state.sliceDoc(v.state.field(trackedField).list[0].from, v.state.field(trackedField).list[0].to), 'foo')
})

test('U11: multi-cursor typing (3 ranges) gives 3 records sharing one groupId', () => {
  const view = createHeadlessView('a  b  c  ')
  view.dispatch({
    changes: [
      { from: 1, insert: '1' },
      { from: 4, insert: '2' },
      { from: 7, insert: '3' }
    ],
    selection: EditorSelection.create([
      EditorSelection.cursor(2),
      EditorSelection.cursor(6),
      EditorSelection.cursor(10)
    ]),
    userEvent: 'input.type'
  })
  const recs = view.state.field(trackedField).list
  assert.equal(recs.length, 3)
  assert.equal(new Set(recs.map((r) => r.groupId)).size, 1)
})

test('U12: with crlfLineBreaks and Enter, insert covers \\r\\n and reject restores bytes exactly', () => {
  const original = 'Line one\r\nLine two'
  const view = createHeadlessView(original, [crlfLineBreaks])
  view.dispatch({ selection: { anchor: 4 } })
  assert.equal(insertNewline({ state: view.state, dispatch: (tr) => view.dispatch(tr) }), true)
  const recs = view.state.field(trackedField).list
  assert.equal(recs.length, 1)
  assert.equal(view.state.sliceDoc(recs[0].from, recs[0].to), '\r\n')
  assert.equal(resolveTracked(view, [recs[0].id], 'reject'), true)
  assert.equal(view.state.sliceDoc(), original)
})

test('U13: Visual mode backspaceInPlace on heading groups both deletes and reject restores heading', () => {
  const doc = '\\begin{document}\n\\section{Intro}\nBody.\n\\end{document}'
  const view = createHeadlessView(doc, [analysisField, visualMode()])
  const cursor = doc.indexOf('Intro')
  view.dispatch({ selection: { anchor: cursor } })
  assert.equal(backspaceInPlace({ state: view.state, dispatch: (tr) => view.dispatch(tr) }), true)
  const recs = view.state.field(trackedField).list
  assert.equal(recs.length, 2)
  assert.equal(recs[0].groupId, recs[1].groupId)
  assert.equal(resolveTracked(view, [recs[0].id], 'reject'), true)
  assert.equal(view.state.doc.toString(), doc)
})

test('U14: persistence round-trip (toSuggestions -> hydrateTracked) gives identical ranges and texts', () => {
  const doc = 'Alpha beta gamma delta.'
  const view = createHeadlessView(doc)
  view.dispatch({ changes: { from: 6, to: 10, insert: 'BETA' }, userEvent: 'input.type' })
  const originalRecs = view.state.field(trackedField).list
  const serialized = toSuggestions(originalRecs, view.state.doc.toString(), 'main.tex')
  const hydrated = hydrateTracked(view.state.doc.toString(), 'main.tex', serialized)

  assert.equal(hydrated.length, originalRecs.length)
  for (let i = 0; i < originalRecs.length; i += 1) {
    assert.equal(hydrated[i].id, originalRecs[i].id)
    assert.equal(hydrated[i].kind, originalRecs[i].kind)
    assert.equal(hydrated[i].from, originalRecs[i].from)
    assert.equal(hydrated[i].to, originalRecs[i].to)
    assert.equal(hydrated[i].text, originalRecs[i].text)
    assert.equal(hydrated[i].groupId, originalRecs[i].groupId)
  }
})

test('U15: trackBypass transaction never creates records', () => {
  const view = createHeadlessView('Hello world')
  view.dispatch({
    changes: { from: 5, insert: ' brave' },
    annotations: [trackBypass.of(true)]
  })
  assert.equal(view.state.field(trackedField).list.length, 0)
})

function createCompartmentSuggestingView(doc: string, author: string): EditorView {
  const state = EditorState.create({
    doc,
    extensions: [history(), trackChangesExtensions, suggestingCompartment.of([suggesting.of(true), trackAuthor.of(author)])]
  })
  const view = {
    state,
    dom: { isConnected: false },
    plugin() {
      return null
    },
    focus() {},
    dispatch(...specs: (Transaction | TransactionSpec)[]) {
      const tr =
        specs.length === 1 && specs[0] instanceof Transaction
          ? specs[0]
          : this.state.update(...(specs as TransactionSpec[]))
      this.state = tr.state
    }
  }
  return view as unknown as EditorView
}

test('regression: multi-author adjacent inserts never merge, and undo/redo survives accept + fromOutside + typing', () => {
  const view = createCompartmentSuggestingView('start  end', 'Alice')
  view.dispatch({ changes: { from: 6, insert: 'hello' }, userEvent: 'input.type' })
  setSuggesting(view, true, 'Bob')
  view.dispatch({ changes: { from: 11, insert: 'world' }, userEvent: 'input.type' })
  const recs = view.state.field(trackedField).list
  assert.equal(recs.length, 2)
  assert.equal(recs[0].author, 'Alice')
  assert.equal(recs[1].author, 'Bob')
  assert.equal(view.state.sliceDoc(recs[0].from, recs[0].to), 'hello')
  assert.equal(view.state.sliceDoc(recs[1].from, recs[1].to), 'world')

  // Accept Alice, outside insert shifts offsets, then undo/redo
  assert.equal(resolveTracked(view, [recs[0].id], 'accept'), true)
  view.dispatch({
    changes: { from: 0, insert: 'PRE ' },
    annotations: [fromOutside.of(true), Transaction.addToHistory.of(false)]
  })
  assert.equal(undo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }), true)
  const restored = view.state.field(trackedField).list
  assert.equal(restored.length, 2)
  const aliceRestored = restored.find((r) => r.author === 'Alice')!
  const bobKept = restored.find((r) => r.author === 'Bob')!
  assert.equal(view.state.sliceDoc(aliceRestored.from, aliceRestored.to), 'hello')
  assert.equal(view.state.sliceDoc(bobKept.from, bobKept.to), 'world')
  assert.equal(redo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }), true)
  assert.equal(view.state.field(trackedField).list.length, 1)
})

test('regression: rejecting adjacent multi-author deletes at the same position preserves original text order', () => {
  const original = 'xxabcdefyy'
  const view = createCompartmentSuggestingView(original, 'Alice')
  view.dispatch({ changes: { from: 5, to: 8 }, userEvent: 'delete.backward' })
  setSuggesting(view, true, 'Bob')
  view.dispatch({ changes: { from: 2, to: 5 }, userEvent: 'delete.backward' })
  const recs = view.state.field(trackedField).list
  assert.equal(recs.length, 2)
  assert.equal(resolveTracked(view, recs.map((r) => r.id), 'reject'), true)
  assert.equal(view.state.doc.toString(), original)
})

test('regression: hydrateTrackedInView only fills empty field and reconcileTrackedInView syncs by id', () => {
  const doc = 'Alpha beta gamma.'
  const view = createCompartmentSuggestingView(doc, 'Alice')
  view.dispatch({ changes: { from: 6, to: 10, insert: 'BETA' }, userEvent: 'input.type' })
  const initialCount = view.state.field(trackedField).list.length
  assert.equal(initialCount, 2)

  // hydrateTrackedInView must NOT clobber non-empty trackedField
  hydrateTrackedInView(view, 'main.tex', [])
  assert.equal(view.state.field(trackedField).list.length, 2)

  // reconcileTrackedInView adds missing remote records and removes remotely deleted ones
  const currentSugs = toSuggestions(view.state.field(trackedField).list, view.state.doc.toString(), 'main.tex')
  const keptOnly = [currentSugs[0]]
  // A mark that never reached the saved state is not "removed remotely": it stays.
  reconcileTrackedInView(view, 'main.tex', keptOnly, new Set())
  assert.equal(view.state.field(trackedField).list.length, 2)
  const saved = new Set(currentSugs.map((s) => s.id))
  reconcileTrackedInView(view, 'main.tex', keptOnly, saved)
  assert.equal(view.state.field(trackedField).list.length, 1)
  assert.equal(view.state.field(trackedField).list[0].id, currentSugs[0].id)

  reconcileTrackedInView(view, 'main.tex', currentSugs, saved)
  assert.equal(view.state.field(trackedField).list.length, 2)
})

test('regression (B4): outside insertion at collapsed delete anchor preserves assoc: 1 on outsideMap', () => {
  const initial = 'Alpha BETA gamma.'
  const view = createCompartmentSuggestingView(initial, 'Alice')
  // Delete "BETA" (positions 6..10 -> collapsed delete anchor at 6)
  view.dispatch({ changes: { from: 6, to: 10 }, userEvent: 'delete.forward' })
  assert.equal(view.state.doc.toString(), 'Alpha  gamma.')

  // Apply outside insertion right at the collapsed delete anchor (from: 6, to: 6)
  view.dispatch({
    changes: { from: 6, to: 6, insert: 'INSERTED' },
    annotations: [fromOutside.of(true), Transaction.addToHistory.of(false)]
  })
  const recs = view.state.field(trackedField).list
  assert.equal(recs.length, 1)
  assert.equal(recs[0].kind, 'delete')
  assert.equal(recs[0].from, 14)
  assert.equal(recs[0].to, 14)

  // Rejecting the delete puts "BETA" AFTER the outside insertion (consistent with assoc: 1)
  assert.equal(resolveTracked(view, [recs[0].id], 'reject'), true)
  assert.equal(view.state.doc.toString(), 'Alpha INSERTEDBETA gamma.')
})

test('regression: batch resolveTracked reject skips orphaned records instead of aborting the batch', () => {
  const view = createCompartmentSuggestingView('one two three', 'Alice')
  view.dispatch({ changes: { from: 4, to: 7, insert: 'TWO' }, userEvent: 'input.type' })
  // Simulate an orphaned/stale record stored alongside valid tracked records
  reconcileTrackedInView(view, 'main.tex', [
    ...toSuggestions(view.state.field(trackedField).list, view.state.doc.toString(), 'main.tex'),
    {
      id: 'orphan-1',
      anchor: {
        file: 'main.tex',
        line: 99,
        startCol: 0,
        endCol: 0,
        anchorText: '',
        beforeText: 'missing',
        afterText: 'missing',
        originalText: ''
      },
      proposedText: 'ghost',
      author: 'Alice',
      status: 'pending',
      source: 'track',
      createdAt: 1,
      updatedAt: 1,
      track: { kind: 'delete', text: 'ghost', groupId: 'orphan-group-1', orphaned: true }
    }
  ], new Set())

  const all = view.state.field(trackedField).list
  const orphan = all.find((r) => r.id === 'orphan-1')
  assert.equal(orphan?.orphaned, true)

  // Rejecting ALL IDs (including orphan) must succeed for the valid ones instead of aborting!
  assert.equal(resolveTracked(view, all.map((r) => r.id), 'reject'), true)
  assert.equal(view.state.doc.toString(), 'one two three')
})

test('historyDelta names the marks an undo took away and a redo brought back', () => {
  const view = createHeadlessView('start  end')
  const seen: Transaction[] = []
  const dispatch = view.dispatch.bind(view)
  view.dispatch = ((spec: Transaction | TransactionSpec) => {
    const tr = spec instanceof Transaction ? spec : view.state.update(spec)
    seen.push(tr)
    dispatch(tr)
  }) as EditorView['dispatch']
  view.dispatch({ changes: { from: 6, insert: 'hi' }, userEvent: 'input.type' })
  const [id] = view.state.field(trackedField).list.map((r) => r.id)
  assert.equal(historyDelta(seen), null, 'typing is not history')
  undo(view)
  assert.deepEqual(historyDelta(seen.slice(-1)), { removed: [id], added: [] })
  redo(view)
  assert.deepEqual(historyDelta(seen.slice(-1)), { removed: [], added: [id] })
})
