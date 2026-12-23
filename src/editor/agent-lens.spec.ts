import assert from 'node:assert/strict'
import { test } from 'node:test'
import { history, undo, undoDepth } from '@codemirror/commands'
import { EditorState, type Extension, type TransactionSpec } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { CONFLICT_END, CONFLICT_MINE, CONFLICT_OUTSIDE } from '../merge'
import {
  agentLensExtension,
  applyAgentAttribution,
  findConflictBlocks,
  getOutsideEdits,
  keepAllOutsideEdits,
  keepOutsideEdit,
  MAX_OUTSIDE_EDITS_PER_FILE,
  nextOutsideEdit,
  outsideEditMeta,
  recordPendingAgentEdit,
  resolveConflictBlock,
  revertOutsideEdit
} from './agent-lens'
import { activeParagraphLines, focusModeExtension, isFocusMode, setFocusMode } from './focus'
import { fromOutside, replaceText } from './setup'
import { clearSyncForwardCache, syncForwardBatch } from './sync-batch'

function createHeadlessView(doc: string, extraExtensions: Extension[] = []): EditorView {
  const state = EditorState.create({
    doc,
    extensions: [history(), agentLensExtension(), focusModeExtension(), ...extraExtensions]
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

test('outsideEditsField captures fromOutside changes, attributes agent within 3s, and maps across user edits', () => {
  const doc = 'Line 1\nOriginal sentence here.\nLine 3'
  const view = createHeadlessView(doc)

  recordPendingAgentEdit({
    projectDir: '/paper',
    file: '/paper/main.tex',
    rel: 'main.tex',
    agent: 'claude',
    terminalId: 'term-1',
    at: Date.now()
  })

  replaceText(view, 'Line 1\nTightened sentence.\nLine 3')

  const edits = getOutsideEdits(view.state)
  assert.equal(edits.length, 1)
  assert.equal(edits[0].agent, 'claude')
  assert.equal(edits[0].terminalId, 'term-1')
  assert.equal(edits[0].oldText, 'Original sentence here.\n')
  assert.equal(edits[0].newText, 'Tightened sentence.\n')

  // User inserts text before the edit -> range maps forward cleanly
  view.dispatch({
    changes: { from: 0, to: 0, insert: '% comment\n' },
    userEvent: 'input.type'
  })
  const mapped = getOutsideEdits(view.state)
  assert.equal(mapped.length, 1)
  assert.equal(view.state.doc.sliceString(mapped[0].from, mapped[0].to), 'Tightened sentence.\n')
  assert.equal(nextOutsideEdit(view)?.id, mapped[0].id)
})

test('outsideEditsField falls back to unattributed on stale/missing hook and supports retroactive attribution', () => {
  const view = createHeadlessView('Alpha\nBeta\nGamma')
  const now = Date.now()
  // Stale event (> 3000ms ago) should not match
  recordPendingAgentEdit({
    projectDir: '/paper',
    file: '/paper/main.tex',
    rel: 'main.tex',
    agent: 'old-agent',
    at: now - 5000
  })
  replaceText(view, 'Alpha\nBeta2\nGamma')

  let edits = getOutsideEdits(view.state)
  assert.equal(edits.length, 1)
  assert.equal(edits[0].agent, null)

  // Retroactive attribution arriving shortly after
  const applied = applyAgentAttribution(view, {
    agent: 'codex',
    terminalId: 'term-2',
    at: Date.now()
  })
  assert.equal(applied, true)
  edits = getOutsideEdits(view.state)
  assert.equal(edits[0].agent, 'codex')
  assert.equal(edits[0].terminalId, 'term-2')
})

test('revertOutsideEdit dispatches a single normal undoable transaction and keepOutsideEdit drops record', () => {
  const view = createHeadlessView('First\nSecond\nThird')
  replaceText(view, 'First\nAgent replacement\nThird')

  const [edit] = getOutsideEdits(view.state)
  assert.ok(edit)
  assert.equal(undoDepth(view.state), 0) // fromOutside did not enter undo history

  // Revert must be a normal undoable transaction
  assert.equal(revertOutsideEdit(view, edit.id), true)
  assert.equal(view.state.doc.toString(), 'First\nSecond\nThird')
  assert.equal(getOutsideEdits(view.state).length, 0)
  assert.equal(undoDepth(view.state), 1)

  // Undo restores the agent's edit
  assert.equal(undo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }), true)
  assert.equal(view.state.doc.toString(), 'First\nAgent replacement\nThird')

  // Add two more outside edits, keep one and keepAll
  view.dispatch({
    changes: { from: 0, to: 5, insert: 'Uno' },
    annotations: [fromOutside.of(true), outsideEditMeta.of({ agent: 'gemini', at: Date.now() })]
  })
  view.dispatch({
    changes: { from: view.state.doc.length - 5, to: view.state.doc.length, insert: 'Tres' },
    annotations: [fromOutside.of(true), outsideEditMeta.of({ agent: 'gemini', at: Date.now() })]
  })
  const two = getOutsideEdits(view.state)
  assert.equal(two.length, 2)
  assert.equal(keepOutsideEdit(view, two[0].id), true)
  assert.equal(getOutsideEdits(view.state).length, 1)
  assert.equal(keepAllOutsideEdits(view), true)
  assert.equal(getOutsideEdits(view.state).length, 0)
})

test('outsideEditsField caps records at MAX_OUTSIDE_EDITS_PER_FILE (50)', () => {
  const lines = Array.from({ length: 65 }, (_, i) => `line ${i}`).join('\n')
  const view = createHeadlessView(lines)

  for (let i = 0; i < 60; i += 1) {
    const ln = view.state.doc.line(i + 1)
    view.dispatch({
      changes: { from: ln.from, to: ln.to, insert: `edited ${i}` },
      annotations: [fromOutside.of(true), outsideEditMeta.of({ agent: 'claude', at: Date.now() })]
    })
  }
  assert.equal(getOutsideEdits(view.state).length, MAX_OUTSIDE_EDITS_PER_FILE)
})

test('findConflictBlocks and resolveConflictBlock handle Keep outside / Keep mine / Keep both cleanly', () => {
  const docWithConflict = [
    'Before conflict',
    CONFLICT_OUTSIDE,
    'Outside line A',
    'Outside line B',
    CONFLICT_MINE,
    'Mine line 1',
    CONFLICT_END,
    'After conflict'
  ].join('\n')

  const blocks = findConflictBlocks(docWithConflict)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].line, 2)
  assert.equal(blocks[0].outsideText, 'Outside line A\nOutside line B')
  assert.equal(blocks[0].mineText, 'Mine line 1')

  // Keep outside
  const v1 = createHeadlessView(docWithConflict)
  assert.equal(resolveConflictBlock(v1, findConflictBlocks(v1.state.doc.toString())[0], 'outside'), true)
  assert.equal(v1.state.doc.toString(), 'Before conflict\nOutside line A\nOutside line B\nAfter conflict')
  assert.equal(findConflictBlocks(v1.state.doc.toString()).length, 0)
  // Undoable
  assert.equal(undo({ state: v1.state, dispatch: (tr) => v1.dispatch(tr) }), true)
  assert.equal(v1.state.doc.toString(), docWithConflict)

  // Keep mine
  const v2 = createHeadlessView(docWithConflict)
  assert.equal(resolveConflictBlock(v2, findConflictBlocks(v2.state.doc.toString())[0], 'mine'), true)
  assert.equal(v2.state.doc.toString(), 'Before conflict\nMine line 1\nAfter conflict')

  // Keep both
  const v3 = createHeadlessView(docWithConflict)
  assert.equal(resolveConflictBlock(v3, findConflictBlocks(v3.state.doc.toString())[0], 'both'), true)
  assert.equal(
    v3.state.doc.toString(),
    'Before conflict\nOutside line A\nOutside line B\nMine line 1\nAfter conflict'
  )

  // Empty outside side removes conflict cleanly without orphan blank line
  const emptyOutsideDoc = ['Top', CONFLICT_OUTSIDE, CONFLICT_MINE, 'Kept mine', CONFLICT_END, 'Bottom'].join('\n')
  const v4 = createHeadlessView(emptyOutsideDoc)
  assert.equal(resolveConflictBlock(v4, findConflictBlocks(v4.state.doc.toString())[0], 'outside'), true)
  assert.equal(v4.state.doc.toString(), 'Top\nBottom')
})

test('syncForwardBatch caches hits per rev, deduplicates targets, and skips RPC on cache hit', async () => {
  clearSyncForwardCache()
  let calls = 0
  const requester = async (_sessionId: string, targets: Array<{ file?: string; line: number }>) => {
    calls += 1
    return {
      hits: targets.map((t) => ({ page: 1, line: t.line, boxes: [{ x: 10, y: t.line * 12, w: 100, h: 10 }] }))
    }
  }

  const first = await syncForwardBatch(
    'sess-1',
    1,
    [
      { file: 'main.tex', line: 10 },
      { file: 'main.tex', line: 20 },
      { file: 'main.tex', line: 10 }
    ],
    requester
  )
  assert.equal(calls, 1)
  assert.equal(first.length, 3)
  assert.equal(first[0]?.line, 10)
  assert.equal(first[2]?.line, 10)

  const second = await syncForwardBatch(
    'sess-1',
    1,
    [
      { file: './main.tex', line: 10 },
      { file: 'main.tex', line: 30 }
    ],
    requester
  )
  assert.equal(calls, 2)
  assert.equal(second[0]?.line, 10)
  assert.equal(second[1]?.line, 30)

  // Different rev misses cache
  await syncForwardBatch('sess-1', 2, [{ file: 'main.tex', line: 10 }], requester)
  assert.equal(calls, 3)
})

test('focusModeExtension tracks focus state and computes active paragraph line bounds', () => {
  const doc = ['Para 1 line 1', 'Para 1 line 2', '', 'Para 2 line 1', 'Para 2 line 2', '', 'Para 3'].join('\n')
  const view = createHeadlessView(doc)
  assert.equal(isFocusMode(view.state), false)
  setFocusMode(view, true)
  assert.equal(isFocusMode(view.state), true)

  const para2Offset = doc.indexOf('Para 2 line 2')
  assert.deepEqual(activeParagraphLines(view.state, para2Offset), { start: 4, end: 5 })
  assert.deepEqual(activeParagraphLines(view.state, 0), { start: 1, end: 2 })
})

test('replaceText({ skipLens: true }) skips initial-load highlight while real subsequent outside edits still track', () => {
  const view = createHeadlessView('')
  replaceText(view, '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n', { skipLens: true })
  assert.equal(getOutsideEdits(view.state).length, 0)

  // A real external edit afterwards MUST still be recorded by Agent Edit Lens
  replaceText(view, '\\documentclass{article}\n\\begin{document}\nHello updated.\n\\end{document}\n')
  const edits = getOutsideEdits(view.state)
  assert.equal(edits.length, 1)
  assert.equal(edits[0].oldText.trim(), 'Hello.')
  assert.equal(edits[0].newText.trim(), 'Hello updated.')
})
