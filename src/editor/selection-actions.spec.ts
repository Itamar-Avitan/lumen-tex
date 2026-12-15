import assert from 'node:assert/strict'
import { test } from 'node:test'
import { autocompletion, closeCompletion, completionStatus, startCompletion } from '@codemirror/autocomplete'
import { EditorState, Transaction, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { pillField, selectionActionsExtension, setPillGate } from './selection-actions'

test('pillField respects empty selection, focus, pointerDown, dismissed, completion, and head side', () => {
  let state = EditorState.create({
    doc: 'Hello world from Lumen TeX.',
    extensions: [
      autocompletion({ override: [() => ({ from: 0, options: [{ label: 'alpha' }] })] }),
      selectionActionsExtension()
    ]
  })

  // Empty selection + unfocused -> null
  assert.equal(state.field(pillField).tip, null)

  // Focus + non-empty forward selection -> non-null, above: false (head === to)
  state = state.update({
    selection: { anchor: 0, head: 5 },
    effects: setPillGate.of({ focused: true })
  }).state
  let tip = state.field(pillField).tip
  assert.ok(tip !== null)
  assert.equal(tip.above, false)
  assert.equal(tip.pos, 5)

  // Backward selection -> above: true (head === from)
  state = state.update({
    selection: { anchor: 11, head: 6 }
  }).state
  tip = state.field(pillField).tip
  assert.ok(tip !== null)
  assert.equal(tip.above, true)
  assert.equal(tip.pos, 6)

  // pointerDown -> null
  state = state.update({ effects: setPillGate.of({ pointerDown: true }) }).state
  assert.equal(state.field(pillField).tip, null)

  // pointerDown false -> back
  state = state.update({ effects: setPillGate.of({ pointerDown: false }) }).state
  assert.ok(state.field(pillField).tip !== null)

  // dismissed -> null, new selection clears dismissed
  state = state.update({ effects: setPillGate.of({ dismissed: true }) }).state
  assert.equal(state.field(pillField).tip, null)
  state = state.update({ selection: { anchor: 0, head: 5 } }).state
  assert.ok(state.field(pillField).tip !== null)

  // Active completion -> completionStatus !== null -> pill suppressed
  const headlessObj: { state: EditorState; dispatch: (...specs: (Transaction | TransactionSpec)[]) => void } = {
    state,
    dispatch(...specs: (Transaction | TransactionSpec)[]) {
      const tr =
        specs.length === 1 && specs[0] instanceof Transaction
          ? specs[0]
          : this.state.update(...(specs as TransactionSpec[]))
      this.state = tr.state
    }
  }
  const headless = headlessObj as unknown as EditorView
  assert.equal(startCompletion(headless), true)
  assert.notEqual(completionStatus(headless.state), null)
  assert.equal(headless.state.field(pillField).tip, null)
  assert.equal(closeCompletion(headless), true)
  assert.equal(completionStatus(headless.state), null)
  assert.ok(headless.state.field(pillField).tip !== null)
  state = headless.state

  // Empty selection -> null
  state = state.update({ selection: { anchor: 3, head: 3 } }).state
  assert.equal(state.field(pillField).tip, null)

  // Composing -> null
  state = state.update({
    selection: { anchor: 0, head: 5 },
    effects: setPillGate.of({ composing: true })
  }).state
  assert.equal(state.field(pillField).tip, null)
})
