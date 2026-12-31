import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import type { Issue } from '../protocol'
import {
  diagnosticsField,
  quietDiagnosticsCompartment,
  quietDiagnosticsFacet,
  setDiagnosticsEffect
} from './diagnostics'
import { createEditorState } from './setup'

function diagnosticDecorationCount(state: EditorState): number {
  let count = 0
  const fakeView = { state, plugin: () => null } as unknown as EditorView
  for (const source of state.facet(EditorView.decorations)) {
    let set
    try {
      set = typeof source === 'function' ? source(fakeView) : source
    } catch {
      continue
    }
    if (!set) continue
    for (const cur = set.iter(); cur.value; cur.next()) {
      const cls = String((cur.value.spec as { class?: string }).class ?? '')
      if (/cm-lt-(error-line|warning-line|badbox-line|diag-underline)/.test(cls)) count += 1
    }
  }
  return count
}

const issues = [
  { severity: 'error', file: null, line: 2, message: 'Undefined control sequence' },
  { severity: 'warning', file: null, line: 3, message: 'natbib: Citation `x` undefined' }
] as unknown as Issue[]

test('quiet diagnostics hides in-editor error markers but keeps the issues in state', () => {
  let state = createEditorState({
    text: 'line one\nline two\nline three\n',
    readOnly: false,
    mode: 'code',
    boundaries: false,
    onUpdate: () => {}
  })
  state = state.update({ effects: setDiagnosticsEffect.of({ issues }) }).state
  assert.ok(diagnosticDecorationCount(state) > 0, 'markers render by default')

  state = state.update({ effects: quietDiagnosticsCompartment.reconfigure(quietDiagnosticsFacet.of(true)) }).state
  assert.equal(state.facet(quietDiagnosticsFacet), true)
  assert.equal(diagnosticDecorationCount(state), 0, 'quiet mode paints nothing in the writing area')
  assert.equal(state.field(diagnosticsField).issues.length, 2, 'issues stay available for the Issues drawer and badge')

  state = state.update({ effects: quietDiagnosticsCompartment.reconfigure(quietDiagnosticsFacet.of(false)) }).state
  assert.ok(diagnosticDecorationCount(state) > 0, 'turning quiet mode off restores markers')
})

test('createEditorState starts quiet when quietDiagnostics is true and still receives new issues silently', () => {
  let state = createEditorState({
    text: 'a\nb\nc\n',
    readOnly: false,
    mode: 'code',
    boundaries: false,
    quietDiagnostics: true,
    onUpdate: () => {}
  })
  state = state.update({ effects: setDiagnosticsEffect.of({ issues }) }).state
  assert.equal(diagnosticDecorationCount(state), 0)
  assert.equal(state.field(diagnosticsField).issues.length, 2)
})
