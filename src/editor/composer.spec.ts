import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EditorState } from '@codemirror/state'
import { DRAFT_ANCHOR_ID, composerField, reviewAnchorsField, reviewDataField, setComposer } from './review-anchors'
import { fromOutside } from './setup'

test('composerField maps through fromOutside line replaces and collapses to a point when deleted', () => {
  const doc = 'Line 1 intro\nSelected target text here.\nLine 3 outro\n'
  const from = doc.indexOf('target text')
  const to = from + 'target text'.length

  let state = EditorState.create({
    doc,
    extensions: [reviewDataField, composerField, reviewAnchorsField]
  })

  state = state.update({
    effects: setComposer.of({ from, to, mode: 'comment' })
  }).state

  assert.deepEqual(state.field(composerField), { from, to, mode: 'comment' })
  let draft = state.field(reviewAnchorsField).byId.get(DRAFT_ANCHOR_ID)!
  assert.equal(draft.from, from)
  assert.equal(draft.to, to)

  // Outside edit prepends lines above selection -> composer maps accurately
  state = state.update({
    changes: { from: 0, insert: '% agent note\n% second line\n' },
    annotations: [fromOutside.of(true)]
  }).state

  const mapped = state.field(composerField)!
  assert.equal(state.doc.sliceString(mapped.from, mapped.to), 'target text')
  draft = state.field(reviewAnchorsField).byId.get(DRAFT_ANCHOR_ID)!
  assert.equal(draft.from, mapped.from)
  assert.equal(draft.to, mapped.to)
  assert.equal(draft.line, 4)

  // Outside edit deletes the line containing the selection -> composer collapses to a point
  const line4 = state.doc.line(4)
  state = state.update({
    changes: { from: line4.from, to: line4.to, insert: 'Completely rewritten line.' },
    annotations: [fromOutside.of(true)]
  }).state

  const collapsed = state.field(composerField)!
  assert.equal(collapsed.from, collapsed.to)
  assert.equal(collapsed.mode, 'comment')
  draft = state.field(reviewAnchorsField).byId.get(DRAFT_ANCHOR_ID)!
  assert.equal(draft.from, draft.to)

  // Clearing composer removes draft anchor
  state = state.update({ effects: setComposer.of(null) }).state
  assert.equal(state.field(composerField), null)
  assert.equal(state.field(reviewAnchorsField).byId.get(DRAFT_ANCHOR_ID), undefined)
})
