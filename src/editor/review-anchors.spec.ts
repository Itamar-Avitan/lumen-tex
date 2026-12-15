import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EditorState } from '@codemirror/state'
import type { ReviewThread } from '../protocol'
import {
  computeDriftUpdates,
  createAnchorFromRange,
  markDriftEffect,
  reviewAnchorsField,
  reviewDataField,
  setReviewStateEffect
} from './review-anchors'
import { fromOutside } from './setup'

function makeThread(id: string, docText: string, from: number, to: number, file = 'main.tex'): ReviewThread {
  return {
    id,
    anchor: createAnchorFromRange(docText, file, from, to),
    status: 'open',
    source: 'local',
    createdAt: 1000,
    updatedAt: 1000,
    messages: [{ id: `m-${id}`, author: 'Ada', text: 'Check this', createdAt: 1000 }]
  }
}

test('reviewAnchorsField maps ranges through inserts above and inside without doc scan', () => {
  const doc = '\\section{Intro}\nHello target phrase world.\nDone.\n'
  const idx = doc.indexOf('target phrase')
  const thr = makeThread('t1', doc, idx, idx + 'target phrase'.length)

  let state = EditorState.create({
    doc,
    extensions: [reviewDataField, reviewAnchorsField]
  })
  state = state.update({
    effects: setReviewStateEffect.of({ threads: [thr], suggestions: [], activeFile: 'main.tex' })
  }).state

  let a = state.field(reviewAnchorsField).byId.get('t1')!
  assert.equal(a.from, idx)
  assert.equal(a.to, idx + 'target phrase'.length)
  assert.equal(a.drifted, false)

  // Insert above
  state = state.update({ changes: { from: 0, insert: '% preamble\n' } }).state
  a = state.field(reviewAnchorsField).byId.get('t1')!
  assert.equal(state.doc.sliceString(a.from, a.to), 'target phrase')
  assert.equal(a.line, 3)

  // Insert inside
  state = state.update({ changes: { from: a.from + 6, insert: 'ed' } }).state
  a = state.field(reviewAnchorsField).byId.get('t1')!
  assert.equal(state.doc.sliceString(a.from, a.to), 'targeted phrase')

  // Interior drift check marks drifted = true
  const driftUpdates = computeDriftUpdates(state)
  assert.deepEqual(driftUpdates, [{ id: 't1', drifted: true }])
  state = state.update({ effects: markDriftEffect.of(driftUpdates) }).state
  assert.equal(state.field(reviewAnchorsField).byId.get('t1')!.drifted, true)

  // Subsequent edit preserves range mapping so reverting interior edit clears drift
  state = state.update({ changes: { from: 0, insert: '% top\n' } }).state
  const mappedDrifted = state.field(reviewAnchorsField).byId.get('t1')!
  assert.equal(state.doc.sliceString(mappedDrifted.from, mappedDrifted.to), 'targeted phrase')
  const edIdx = state.doc.sliceString(mappedDrifted.from, mappedDrifted.to).indexOf('ed')
  state = state.update({ changes: { from: mappedDrifted.from + edIdx, to: mappedDrifted.from + edIdx + 2 } }).state
  const recoveredUpdates = computeDriftUpdates(state)
  assert.deepEqual(recoveredUpdates, [{ id: 't1', drifted: false }])
  state = state.update({ effects: markDriftEffect.of(recoveredUpdates) }).state
  assert.equal(state.field(reviewAnchorsField).byId.get('t1')!.drifted, false)
})

test('reviewAnchorsField runs full re-search after fromOutside line replace', () => {
  const doc = 'Line one\nAlpha beta gamma\nLine three\n'
  const idx = doc.indexOf('beta')
  const thr = makeThread('t-out', doc, idx, idx + 4)

  let state = EditorState.create({
    doc,
    extensions: [reviewDataField, reviewAnchorsField]
  })
  state = state.update({
    effects: setReviewStateEffect.of({ threads: [thr], suggestions: [], activeFile: 'main.tex' })
  }).state

  // Simulate an outside rewrite replacing lines 1-3 while shifting target down by 2 lines
  const nextDoc = '% added 1\n% added 2\nLine one\nAlpha beta gamma\nLine three\n'
  state = state.update({
    changes: { from: 0, to: state.doc.length, insert: nextDoc },
    annotations: [fromOutside.of(true)]
  }).state

  const a = state.field(reviewAnchorsField).byId.get('t-out')!
  assert.equal(a.drifted, false)
  assert.equal(nextDoc.slice(a.from, a.to), 'beta')
  assert.equal(a.line, 4)
})

test('point anchor with beforeText crossing newline resolves cleanly on outside write', () => {
  const doc = 'First line ending here\nSecond line starting with uniqueToken.\n'
  const point = doc.indexOf('Second line') + 5 // crosses '\n' in 32-char beforeText
  const thr = makeThread('t-pt', doc, point, point)
  assert.ok(thr.anchor.beforeText.includes('\n'))

  let state = EditorState.create({
    doc,
    extensions: [reviewDataField, reviewAnchorsField]
  })
  state = state.update({
    effects: setReviewStateEffect.of({ threads: [thr], suggestions: [], activeFile: 'main.tex' })
  }).state

  const shifted = '% header\n% header 2\n' + doc
  state = state.update({
    changes: { from: 0, to: state.doc.length, insert: shifted },
    annotations: [fromOutside.of(true)]
  }).state

  const a = state.field(reviewAnchorsField).byId.get('t-pt')!
  assert.equal(a.drifted, false)
  assert.equal(a.from, a.to)
  assert.equal(a.from, shifted.indexOf('Second line') + 5)
})

test('perf guard: 10k-line doc, 200 anchors, 100 keystrokes < 50 ms total', () => {
  const lines = Array.from({ length: 10_000 }, (_, i) => `Line ${i + 1}: some sample LaTeX paragraph text.`)
  const doc = lines.join('\n')
  const threads: ReviewThread[] = []
  let searchPos = 0
  for (let i = 0; i < 200; i += 1) {
    const lineStart = doc.indexOf(`Line ${i * 45 + 1}:`, searchPos)
    searchPos = lineStart + 1
    threads.push(makeThread(`p-${i}`, doc, lineStart + 10, lineStart + 20))
  }

  let state = EditorState.create({
    doc,
    extensions: [reviewDataField, reviewAnchorsField]
  })
  state = state.update({
    effects: setReviewStateEffect.of({ threads, suggestions: [], activeFile: 'main.tex' })
  }).state

  // Warm up JIT once
  state = state.update({ changes: { from: 0, insert: 'a' } }).state

  const t0 = performance.now()
  for (let k = 0; k < 100; k += 1) {
    state = state.update({ changes: { from: k, insert: 'x' } }).state
  }
  const elapsed = performance.now() - t0
  assert.ok(elapsed < 50, `Expected < 50 ms for 100 keystrokes over 200 anchors in 10k lines, got ${elapsed.toFixed(2)} ms`)
})
