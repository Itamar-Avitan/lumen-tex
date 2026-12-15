import assert from 'node:assert/strict'
import { test } from 'node:test'
import { history, undo } from '@codemirror/commands'
import { EditorState, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import type { ReviewSuggestion, ReviewThread } from '../protocol'
import {
  applySuggestionAccept,
  closeComposer,
  composerField,
  createAnchorFromRange,
  nextReviewItem,
  openComposer,
  prevReviewItem,
  reanchorItems,
  reviewAnchorsField,
  reviewExtension,
  reviewHoverField,
  setReviewHoverId,
  setReviewState
} from './review'

function createHeadlessView(doc: string): EditorView {
  const state = EditorState.create({
    doc,
    extensions: [history(), reviewExtension()]
  })
  const view = {
    state,
    dom: { isConnected: false },
    plugin() {
      return null
    },
    focus() {},
    dispatch(...specs: TransactionSpec[]) {
      const tr = this.state.update(...specs)
      this.state = tr.state
    }
  }
  return view as unknown as EditorView
}

function makeSuggestion(docText: string, target: string, proposedText: string, file = 'main.tex'): ReviewSuggestion {
  const idx = docText.indexOf(target)
  assert.ok(idx >= 0, `target not found: ${target}`)
  return {
    id: 'sug-1',
    anchor: createAnchorFromRange(docText, file, idx, idx + target.length),
    proposedText,
    author: 'Reviewer',
    status: 'pending',
    source: 'local',
    createdAt: 1000,
    updatedAt: 1000
  }
}

test('reanchorItems handles exact match, shifted +/-50-line match, ambiguous match, and missing match', () => {
  const baseDoc = [
    '\\section{Intro}',
    'First paragraph with alpha beta gamma.',
    'Second paragraph with unique phrase here.',
    'Third paragraph.'
  ].join('\n')

  const sug = makeSuggestion(baseDoc, 'unique phrase', 'clearer phrase')
  const thread: ReviewThread = {
    id: 'thr-1',
    anchor: createAnchorFromRange(baseDoc, 'main.tex', baseDoc.indexOf('alpha beta'), baseDoc.indexOf('alpha beta') + 10),
    status: 'open',
    source: 'local',
    createdAt: 1000,
    updatedAt: 1000,
    messages: [{ id: 'm1', author: 'A', text: 'Check phrasing', createdAt: 1000 }]
  }

  // 1. Exact match
  const exact = reanchorItems(baseDoc, [sug, thread], 'main.tex')
  assert.equal(exact[0].drifted, false)
  assert.equal(exact[0].ambiguous, false)
  assert.equal(exact[0].resolvedLine, 3)

  // 2. Shifted by 12 lines inside +/- 50 window
  const padding = Array.from({ length: 12 }, (_, i) => `% inserted ${i}`).join('\n')
  const shiftedDoc = `${padding}\n${baseDoc}`
  const shifted = reanchorItems(shiftedDoc, [sug], 'main.tex')
  assert.equal(shifted[0].drifted, false)
  assert.equal(shifted[0].ambiguous, false)
  assert.equal(shifted[0].resolvedLine, 15)
  assert.equal(shiftedDoc.slice(shifted[0].from!, shifted[0].to!), 'unique phrase')

  // 3. Ambiguous match (shifted off original line + two occurrences with identical surrounding context) -> blocked as drifted & ambiguous
  const ambiguousDoc = [
    '\\section{Intro}',
    'Inserted line pushing target off original line.',
    'First paragraph with alpha beta gamma.',
    'Second paragraph with unique phrase here.',
    'Third paragraph.',
    'First paragraph with alpha beta gamma.',
    'Second paragraph with unique phrase here.',
    'Third paragraph.'
  ].join('\n')
  const ambiguous = reanchorItems(ambiguousDoc, [sug], 'main.tex')
  assert.equal(ambiguous[0].drifted, true)
  assert.equal(ambiguous[0].ambiguous, true)
  assert.equal(ambiguous[0].from, null)

  // 4. Missing text -> drifted, not ambiguous
  const missingDoc = '\\section{Intro}\nCompletely rewritten text.\n'
  const missing = reanchorItems(missingDoc, [sug], 'main.tex')
  assert.equal(missing[0].drifted, true)
  assert.equal(missing[0].ambiguous, false)
  assert.equal(missing[0].from, null)
})

test('applySuggestionAccept applies in a single undoable transaction and blocks drifted/ambiguous suggestions', () => {
  const baseDoc = [
    '\\section{Methods}',
    'We evaluate the model using synthetic data.',
    'End of section.'
  ].join('\n')
  const sug = makeSuggestion(baseDoc, 'synthetic data', 'simulated benchmarks')

  // Shifted doc still re-anchors cleanly and applies + undoes
  const shiftedDoc = `% header comment\n% second comment\n${baseDoc}`
  const view = createHeadlessView(shiftedDoc)
  setReviewState(view, { threads: [], suggestions: [sug], activeFile: 'main.tex', activeId: sug.id })

  const applied = applySuggestionAccept(view, sug)
  assert.equal(applied.ok, true)
  assert.ok(view.state.doc.toString().includes('We evaluate the model using simulated benchmarks.'))

  // Single undo restores original text
  assert.equal(undo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }), true)
  assert.equal(view.state.doc.toString(), shiftedDoc)

  // Ambiguous doc (shifted off original line 2, with two identical candidates) refuses silent auto-apply
  const ambigDoc = [
    '\\section{Methods}',
    'Extra introductory sentence.',
    'We evaluate the model using synthetic data.',
    'We evaluate the model using synthetic data.'
  ].join('\n')
  const ambigView = createHeadlessView(ambigDoc)
  const blocked = applySuggestionAccept(ambigView, sug)
  assert.equal(blocked.ok, false)
  assert.match(blocked.reason ?? '', /Multiple matching locations/)
  assert.equal(ambigView.state.doc.toString(), ambigDoc)

  // Pre-marked drifted suggestion is also blocked
  const driftedBlocked = applySuggestionAccept(view, { ...sug, status: 'drifted' })
  assert.equal(driftedBlocked.ok, false)
  assert.match(driftedBlocked.reason ?? '', /drifted/)
})

test('reviewExtension maintains reviewAnchorsField, composerField, reviewHoverField, and next/prev navigation', () => {
  const doc = 'Alpha one.\nBeta two.\nGamma three.\n'
  const t1: ReviewThread = {
    id: 'thr-1',
    anchor: createAnchorFromRange(doc, 'main.tex', doc.indexOf('Alpha'), doc.indexOf('Alpha') + 5),
    status: 'open',
    source: 'local',
    createdAt: 1000,
    updatedAt: 1000,
    messages: [{ id: 'm1', author: 'A', text: 'One', createdAt: 1000 }]
  }
  const t2: ReviewThread = {
    id: 'thr-2',
    anchor: createAnchorFromRange(doc, 'main.tex', doc.indexOf('Gamma'), doc.indexOf('Gamma') + 5),
    status: 'open',
    source: 'local',
    createdAt: 1000,
    updatedAt: 1000,
    messages: [{ id: 'm2', author: 'B', text: 'Two', createdAt: 1000 }]
  }

  const selected: string[] = []
  const state = EditorState.create({
    doc,
    extensions: [
      history(),
      reviewExtension({
        onSelectItem: (id) => selected.push(id)
      })
    ]
  })
  const viewObj: { state: EditorState; dom: { isConnected: boolean }; plugin: () => null; focus: () => void; dispatch: (...specs: TransactionSpec[]) => void } = {
    state,
    dom: { isConnected: false },
    plugin() {
      return null
    },
    focus() {},
    dispatch(...specs: TransactionSpec[]) {
      const tr = this.state.update(...specs)
      this.state = tr.state
    }
  }
  const view = viewObj as unknown as EditorView

  setReviewState(view, { threads: [t1, t2], suggestions: [], activeFile: 'main.tex', activeId: null })
  assert.equal(view.state.field(reviewAnchorsField).list.length, 2)

  setReviewHoverId(view, 'thr-2')
  assert.equal(view.state.field(reviewHoverField), 'thr-2')

  view.dispatch({ selection: { anchor: doc.indexOf('Beta'), head: doc.indexOf('Beta') + 4 } })
  openComposer(view, 'comment')
  assert.equal(view.state.field(composerField)?.mode, 'comment')
  assert.equal(view.state.field(reviewAnchorsField).list.length, 3)
  closeComposer(view)
  assert.equal(view.state.field(composerField), null)

  view.dispatch({ selection: { anchor: 0 } })
  assert.equal(nextReviewItem(view, {
    onSelectItem: (id) => {
      selected.push(id)
      setReviewState(view, { threads: [t1, t2], suggestions: [], activeFile: 'main.tex', activeId: id })
    }
  }), true)
  assert.equal(selected[0], 'thr-1')
  assert.equal(prevReviewItem(view, {
    onSelectItem: (id) => {
      selected.push(id)
      setReviewState(view, { threads: [t1, t2], suggestions: [], activeFile: 'main.tex', activeId: id })
    }
  }), true)
  assert.equal(selected[1], 'thr-2')
})
