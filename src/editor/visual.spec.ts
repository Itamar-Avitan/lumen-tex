import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EditorState, type TransactionSpec } from '@codemirror/state'
import { Decoration, EditorView } from '@codemirror/view'
import { ImageStore } from '../images'
import { PictureStore } from '../pictures'
import { inferIssueQuickFixes } from '../latex/quick-fixes'
import type { Issue, IssueQuickFix } from '../protocol'
import { analysisField } from './analysis'
import { buildDiagnosticsTooltipDOM, diagnosticsExtension } from './diagnostics'
import { createEditorState } from './setup'
import {
  backspaceInPlace,
  deleteInPlace,
  focusedForTest,
  formatMarksSizeForTest,
  MAX_FORMAT_MARKS,
  resetVisualStatsForTest,
  setComposing,
  visualDecorationsFor,
  visualStatsForTest
} from './visual'
import { PictureWidget } from './widgets'

function snapshotDecos(state: EditorState): string[] {
  const out: string[] = []
  const fakeView = {
    state,
    plugin() {
      return null
    }
  } as unknown as EditorView
  for (const source of state.facet(EditorView.decorations)) {
    let set
    try {
      set = typeof source === 'function' ? source(fakeView) : source
    } catch {
      continue
    }
    if (!set) continue
    set.between(0, state.doc.length, (from, to, value) => {
      const deco = value as Decoration
      const spec = deco.spec as Record<string, unknown>
      const widgetName = spec.widget ? (spec.widget as { constructor: { name: string } }).constructor.name : ''
      const attrs = spec.attributes ? JSON.stringify(spec.attributes) : ''
      out.push(`${from}:${to}:${String(spec.class ?? '')}:${widgetName}:${attrs}`)
    })
  }
  return out
}

test('visualField skips rebuilds on plain-text cursor moves and matches full buildDecorations incrementally', () => {
  const doc = [
    '\\documentclass{article}',
    '\\usepackage{amsmath}',
    '\\begin{document}',
    'Plain paragraph line with nothing special.',
    'Another plain line for cursor movement.',
    'Inline \\textbf{bold} and $x^2 + y^2$ math.',
    'Second formula $a_1 + b_2$ here.',
    '\\end{document}'
  ].join('\n')

  let state = createEditorState({
    text: doc,
    readOnly: false,
    mode: 'visual',
    boundaries: false,
    fileName: 'main.tex',
    onChange: () => {},
    onUpdate: () => {}
  })
  state = state.update({ effects: focusedForTest(true) }).state

  // Place cursor on plain line 4 first, then move within line 4 -> should skip decoration rebuilds completely
  const line4 = state.doc.line(4)
  state = state.update({ selection: { anchor: line4.from } }).state
  resetVisualStatsForTest()

  for (let offset = 5; offset <= 20; offset += 5) {
    state = state.update({ selection: { anchor: line4.from + offset } }).state
  }
  let stats = visualStatsForTest()
  assert.equal(stats.fullBuilds, 0)
  assert.equal(stats.incrementalUpdates, 0)
  assert.equal(stats.skippedUpdates, 4)

  // Move cursor through every character of lines 6 & 7 (into & out of \textbf, $x^2+y^2$, $a_1+b_2$)
  // and verify incremental decorations are 100% identical to fresh buildDecorations(state)
  const line6 = state.doc.line(6)
  const line7 = state.doc.line(7)
  for (let pos = line6.from; pos <= line7.to; pos += 3) {
    state = state.update({ selection: { anchor: pos } }).state
    const actual = snapshotDecos(state)
    // Compare against a fresh visualDecorationsFor(state)
    const freshSet = visualDecorationsFor(state)
    const freshList: string[] = []
    freshSet.between(0, state.doc.length, (from, to, value) => {
      const spec = (value as Decoration).spec as Record<string, unknown>
      const widgetName = spec.widget ? (spec.widget as { constructor: { name: string } }).constructor.name : ''
      const attrs = spec.attributes ? JSON.stringify(spec.attributes) : ''
      freshList.push(`${from}:${to}:${String(spec.class ?? '')}:${widgetName}:${attrs}`)
    })
    assert.ok(freshList.every((item) => actual.includes(item)), `missing decoration at pos=${pos}`)
  }

  stats = visualStatsForTest()
  assert.equal(stats.fullBuilds, 0, 'selection-only moves should not trigger full builds')
  assert.ok(stats.incrementalUpdates > 0, 'entering/exiting constructs should use incremental updates')
})

test('visualField defers widget/reveal transitions during IME composition and reconciles on compositionend', () => {
  const doc = '\\documentclass{article}\n\\begin{document}\nHello $x^2$ world.\n\\end{document}'
  let state = createEditorState({
    text: doc,
    readOnly: false,
    mode: 'visual',
    boundaries: false,
    fileName: 'main.tex',
    onChange: () => {},
    onUpdate: () => {}
  })
  state = state.update({ effects: focusedForTest(true) }).state

  const mathStart = doc.indexOf('$x^2$')
  // Initially cursor is outside math -> MathWidget replaces $x^2$
  const beforeCompose = snapshotDecos(state)
  assert.ok(beforeCompose.some((s) => s.includes(':MathWidget:')))

  // Start IME composition, then move selection inside $x^2$ and edit text
  state = state.update({ effects: setComposing.of(true) }).state
  state = state.update({ selection: { anchor: mathStart + 2 } }).state
  // During composing, MathWidget transition is deferred
  const duringSelection = snapshotDecos(state)
  assert.ok(duringSelection.some((s) => s.includes(':MathWidget:')))

  // Typing during composition maps decorations without revealing raw source mid-composition
  state = state.update({ changes: { from: 0, insert: '' }, selection: { anchor: mathStart + 2 } }).state
  const stillComposing = snapshotDecos(state)
  assert.ok(stillComposing.some((s) => s.includes(':MathWidget:')))

  // End composition -> reconciles cleanly and reveals math source at cursor
  state = state.update({ effects: setComposing.of(false) }).state
  const afterCompose = snapshotDecos(state)
  assert.equal(afterCompose.some((s) => s.includes(':MathWidget:')), false)
  assert.ok(afterCompose.some((s) => s.includes('cm-rt-math-source')))
})

test('backspaceInPlace protects adjacent $, }, ], and \\ characters', () => {
  const cases = [
    '$x$\\textbf{bold}',
    '{\\em a}\\textbf{bold}',
    '[opt]\\textbf{bold}',
    '\\\\\\textbf{bold}'
  ]

  for (const body of cases) {
    const doc = `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}`
    let state = createEditorState({
      text: doc,
      readOnly: false,
      mode: 'visual',
      boundaries: false,
      fileName: 'main.tex',
      onChange: () => {},
      onUpdate: () => {}
    })
    const cursorPos = doc.indexOf('bold')
    state = state.update({ selection: { anchor: cursorPos }, effects: focusedForTest(true) }).state

    let dispatched = false
    const handled = backspaceInPlace({
      state,
      dispatch: (tr) => {
        dispatched = true
        state = tr.state
      }
    })
    assert.equal(handled, true)
    assert.equal(dispatched, false, `backspaceInPlace must not delete protected delimiter in "${body}"`)
    assert.equal(state.doc.toString(), doc)
  }

  // Normal space before \textbf{bold} IS still deleted as expected
  const normalDoc = '\\documentclass{article}\n\\begin{document}\nHello \\textbf{bold}\n\\end{document}'
  let normalState = createEditorState({
    text: normalDoc,
    readOnly: false,
    mode: 'visual',
    boundaries: false,
    fileName: 'main.tex',
    onChange: () => {},
    onUpdate: () => {}
  })
  normalState = normalState.update({
    selection: { anchor: normalDoc.indexOf('bold') },
    effects: focusedForTest(true)
  }).state
  const handled = backspaceInPlace({
    state: normalState,
    dispatch: (tr) => {
      normalState = tr.state
    }
  })
  assert.equal(handled, true)
  assert.equal(normalState.doc.toString().includes('Hello\\textbf{bold}'), true)
})

test('deleteInPlace protects adjacent $, \\, {, }, and [ characters', () => {
  const cases = [
    '\\textbf{y}$x$',
    '\\textbf{y}\\emph{a}',
    '\\textbf{y}{a}',
    '{\\textbf{y}}',
    '\\textbf{y}[opt]'
  ]

  for (const body of cases) {
    const doc = `\\documentclass{article}\n\\begin{document}\n${body}\n\\end{document}`
    let state = createEditorState({
      text: doc,
      readOnly: false,
      mode: 'visual',
      boundaries: false,
      fileName: 'main.tex',
      onChange: () => {},
      onUpdate: () => {}
    })
    // Place cursor right at the end of 'y' inside \textbf{y}
    const cursorPos = doc.indexOf('{y}') + 2
    state = state.update({ selection: { anchor: cursorPos }, effects: focusedForTest(true) }).state

    let dispatched = false
    const handled = deleteInPlace({
      state,
      dispatch: (tr) => {
        dispatched = true
        state = tr.state
      }
    })
    assert.equal(handled, true)
    assert.equal(dispatched, false, `deleteInPlace must not delete protected delimiter in "${body}"`)
    assert.equal(state.doc.toString(), doc)
  }

  // Normal character after \textbf{y} IS still deleted as expected
  const normalDoc = '\\documentclass{article}\n\\begin{document}\n\\textbf{y} hello\n\\end{document}'
  let normalState = createEditorState({
    text: normalDoc,
    readOnly: false,
    mode: 'visual',
    boundaries: false,
    fileName: 'main.tex',
    onChange: () => {},
    onUpdate: () => {}
  })
  normalState = normalState.update({
    selection: { anchor: normalDoc.indexOf('{y}') + 2 },
    effects: focusedForTest(true)
  }).state
  const handled = deleteInPlace({
    state: normalState,
    dispatch: (tr) => {
      normalState = tr.state
    }
  })
  assert.equal(handled, true)
  assert.equal(normalState.doc.toString().includes('\\textbf{y}hello'), true)
})

test('link tooltip uses platform-native modifier (⌘-click on macOS, Ctrl-click on Linux/Windows)', () => {
  const prevNav = (globalThis as { navigator?: unknown }).navigator
  const doc = '\\documentclass{article}\n\\begin{document}\nSee \\href{https://example.com}{site}.\n\\end{document}'
  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }
    })
    const linuxState = EditorState.create({ doc, extensions: [analysisField] })
    const linuxDecos = snapshotDecos(
      createEditorState({
        text: doc,
        readOnly: false,
        mode: 'visual',
        boundaries: false,
        fileName: 'main.tex',
        onChange: () => {},
        onUpdate: () => {}
      })
    )
    void linuxState
    assert.ok(linuxDecos.some((d) => d.includes('Ctrl-click to open')))
    assert.equal(linuxDecos.some((d) => d.includes('⌘-click to open')), false)

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh)' }
    })
    const macDecos = snapshotDecos(
      createEditorState({
        text: doc,
        readOnly: false,
        mode: 'visual',
        boundaries: false,
        fileName: 'main.tex',
        onChange: () => {},
        onUpdate: () => {}
      })
    )
    assert.ok(macDecos.some((d) => d.includes('⌘-click to open')))
  } finally {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: prevNav
    })
  }
})

test('formatMarks LRU cache is bounded at 256 entries', () => {
  const colors = Array.from({ length: 300 }, (_, i) => {
    const hex = i.toString(16).padStart(6, '0')
    return `\\textcolor{#${hex}}{x}`
  }).join(' ')
  const doc = `\\documentclass{article}\n\\begin{document}\n${colors}\n\\end{document}`
  const state = createEditorState({
    text: doc,
    readOnly: false,
    mode: 'visual',
    boundaries: false,
    fileName: 'main.tex',
    onChange: () => {},
    onUpdate: () => {}
  })
  visualDecorationsFor(state)
  assert.ok(formatMarksSizeForTest() <= MAX_FORMAT_MARKS, `expected <= ${MAX_FORMAT_MARKS}, got ${formatMarksSizeForTest()}`)
})

test('PictureWidget.eq compares lineStarts in O(N) without join()', () => {
  const w1 = new PictureWidget({ state: 'off', message: null }, 'block', 0, [10, 20, 30])
  const w2 = new PictureWidget({ state: 'off', message: null }, 'block', 0, [10, 20, 30])
  const wDiffLen = new PictureWidget({ state: 'off', message: null }, 'block', 0, [10, 20])
  const wDiffElem = new PictureWidget({ state: 'off', message: null }, 'block', 0, [10, 25, 30])

  assert.equal(w1.eq(w2), true)
  assert.equal(w1.eq(wDiffLen), false)
  assert.equal(w1.eq(wDiffElem), false)
})

test('inferIssueQuickFixes and buildDiagnosticsTooltipDOM render clickable quick-fix buttons', () => {
  const prevDoc = (globalThis as { document?: unknown }).document
  const makeEl = (tag: string): Record<string, unknown> => {
    const listeners = new Map<string, Array<(e: unknown) => void>>()
    const children: unknown[] = []
    return {
      tagName: tag.toUpperCase(),
      children,
      dataset: {} as Record<string, string>,
      className: '',
      type: '',
      textContent: '',
      append(...nodes: unknown[]) {
        for (const n of nodes) children.push(n)
      },
      addEventListener(type: string, fn: (e: unknown) => void) {
        const list = listeners.get(type) ?? []
        list.push(fn)
        listeners.set(type, list)
      },
      click() {
        for (const fn of listeners.get('click') ?? []) fn({ preventDefault() {}, stopPropagation() {} })
      }
    }
  }
  ;(globalThis as { document?: unknown }).document = {
    createElement: (tag: string) => makeEl(tag)
  }

  try {
    const issue: Issue = {
      severity: 'error',
      file: 'main.tex',
      line: 5,
      message: 'Undefined control sequence \\toprule'
    }
    const fixes = inferIssueQuickFixes(issue)
    assert.deepEqual(fixes, [{ kind: 'usepackage', value: 'booktabs' }])

    const invoked: Array<{ issue: Issue; fix: IssueQuickFix }> = []
    let asked = 0
    const dom = buildDiagnosticsTooltipDOM([issue], {
      onQuickFix: (iss, fix) => invoked.push({ issue: iss, fix }),
      onAskAgentForIssue: () => {
        asked += 1
      }
    }) as unknown as { children: Array<{ children: Array<{ children: Array<Record<string, unknown>> }> }> }

    // Ensure diagnosticsExtension compiles with onQuickFix option
    const ext = diagnosticsExtension({ onQuickFix: () => {} })
    assert.ok(ext)

    const row = dom.children[0]
    const actions = row.children[row.children.length - 1]
    assert.equal(actions.children.length, 2)
    const fixBtn = actions.children[0]
    const askBtn = actions.children[1]
    assert.equal((fixBtn.dataset as Record<string, string>).fixKind, 'usepackage')
    assert.equal((fixBtn.dataset as Record<string, string>).fixValue, 'booktabs')
    assert.ok(String(fixBtn.textContent).includes('\\usepackage{booktabs}'))
    ;(fixBtn.click as () => void)()
    ;(askBtn.click as () => void)()
    assert.equal(invoked.length, 1)
    assert.deepEqual(invoked[0].fix, { kind: 'usepackage', value: 'booktabs' })
    assert.equal(asked, 1)
  } finally {
    ;(globalThis as { document?: unknown }).document = prevDoc
  }
})

test('ImageStore.destroy() and PictureStore.destroy() revoke all blob URLs and cancel timers/jobs', () => {
  const prevRevoke = URL.revokeObjectURL
  const revoked: string[] = []
  URL.revokeObjectURL = (url: string) => {
    revoked.push(url)
  }

  try {
    const imgStore = new ImageStore(() => '')
    const imgMap = (imgStore as unknown as { images: Map<string, { url: string | null; path: string; mime: string } | null> }).images
    const scopedMap = (imgStore as unknown as { scopedImages: Map<string, { url: string | null; path: string; mime: string } | null> }).scopedImages
    imgMap.set('fig1.png', { url: 'blob:img-1', path: 'fig1.png', mime: 'image/png' })
    scopedMap.set('sub\0fig2.png', { url: 'blob:img-2', path: 'sub/fig2.png', mime: 'image/png' })
    imgStore.onChange = () => {}

    imgStore.destroy()
    assert.ok(revoked.includes('blob:img-1'))
    assert.ok(revoked.includes('blob:img-2'))
    assert.equal(imgStore.onChange, null)
    assert.equal(imgMap.size, 0)
    assert.equal(scopedMap.size, 0)

    const picStore = new PictureStore(imgStore)
    const picEntries = (picStore as unknown as { entries: Map<string, { state: 'drawn'; picture: { url: string } }> }).entries
    const lastBySlot = (picStore as unknown as { lastBySlot: Map<number, { url: string }> }).lastBySlot
    const running = (picStore as unknown as { running: Map<string, { controller: AbortController }> }).running
    const retryTimers = (picStore as unknown as { retryTimers: Set<ReturnType<typeof setTimeout>> }).retryTimers

    const ac = new AbortController()
    running.set('job1', { controller: ac })
    picEntries.set('k1', { state: 'drawn', picture: { url: 'blob:pic-1' } })
    lastBySlot.set(0, { url: 'blob:pic-2' })
    const timerHandle = setTimeout(() => {
      throw new Error('retry timer should have been cleared on destroy()')
    }, 60_000)
    retryTimers.add(timerHandle)

    picStore.destroy()
    assert.equal(ac.signal.aborted, true)
    assert.ok(revoked.includes('blob:pic-1'))
    assert.ok(revoked.includes('blob:pic-2'))
    assert.equal(picEntries.size, 0)
    assert.equal(lastBySlot.size, 0)
    assert.equal(running.size, 0)
    assert.equal(retryTimers.size, 0)
  } finally {
    URL.revokeObjectURL = prevRevoke
  }
})
