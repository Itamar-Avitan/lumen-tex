import assert from 'node:assert/strict'
import { test } from 'node:test'
import { redoDepth, undoDepth } from '@codemirror/commands'
import { foldable } from '@codemirror/language'
import type { EditorState, TransactionSpec } from '@codemirror/state'
import { Decoration, EditorView } from '@codemirror/view'
import { getOutsideEdits, outsideEditsField } from './agent-lens'
import { chipField, showChipEffect } from './chip'
import { jumpToLine } from './commands'
import { setResultsBridge } from './diagnostics'
import { focusModeField, setFocusMode } from './focus'
import { createAnchorFromRange, reviewAnchorsField, reviewExtension, setReviewState } from './review'
import {
  buildCodeSpellcheckDecorations,
  createEditorState,
  effectiveMode,
  modeCompartment,
  redo,
  replaceText,
  setMode,
  setSpellcheck,
  setSuggesting,
  spellcheckCompartment,
  suggestingCompartment,
  undo
} from './setup'
import { suggesting, trackedField } from './track-changes'
import { focusField, revealLineField } from './visual'

function createHeadlessView(state: EditorState): EditorView & { focused: boolean } {
  const view = {
    state,
    focused: false,
    dom: { isConnected: false },
    plugin() {
      return null
    },
    focus() {
      this.focused = true
    },
    dispatch(...specs: TransactionSpec[]) {
      const tr = this.state.update(...specs)
      this.state = tr.state
    }
  }
  return view as unknown as EditorView & { focused: boolean }
}

function collectDecorations(state: EditorState): Array<{ from: number; to: number; spec: Record<string, unknown> }> {
  const out: Array<{ from: number; to: number; spec: Record<string, unknown> }> = []
  const fakeView = createHeadlessView(state)
  for (const source of state.facet(EditorView.decorations)) {
    let set
    try {
      set = typeof source === 'function' ? source(fakeView) : source
    } catch {
      continue
    }
    if (!set) continue
    set.between(0, state.doc.length, (from, to, value) => {
      out.push({ from, to, spec: (value as Decoration).spec as Record<string, unknown> })
    })
  }
  return out
}

const SAMPLE_TEX = [
  '\\documentclass{article}',
  '\\usepackage{amsmath}',
  '\\begin{document}',
  'Hello \\textbf{bold} and $x^2 + y^2$.',
  'Plain line five.',
  '\\end{document}'
].join('\n')

test('Code <-> Visual toggle reconfigures only modeCompartment and preserves selection and undo/redo history', () => {
  const state = createEditorState({
    text: SAMPLE_TEX,
    readOnly: false,
    mode: 'visual',
    boundaries: true,
    fileName: 'main.tex',
    onChange: () => {},
    onUpdate: () => {}
  })
  const view = createHeadlessView(state)

  // Make an edit at line 5
  const line5 = view.state.doc.line(5)
  view.dispatch({
    changes: { from: line5.to, insert: ' Edited.' },
    selection: { anchor: line5.to + 2, head: line5.to + 7 },
    userEvent: 'input.type'
  })
  const docBeforeToggle = view.state.doc.toString()
  const selBeforeToggle = view.state.selection.main
  assert.ok(undoDepth(view.state) >= 1)
  assert.ok(modeCompartment.get(view.state))

  // Toggle Visual -> Code -> Visual
  setMode(view, 'code', 'main.tex')
  assert.equal(view.state.doc.toString(), docBeforeToggle)
  assert.equal(view.state.selection.main.anchor, selBeforeToggle.anchor)
  assert.equal(view.state.selection.main.head, selBeforeToggle.head)
  assert.ok(undoDepth(view.state) >= 1)

  setMode(view, 'visual', 'main.tex')
  assert.equal(view.state.doc.toString(), docBeforeToggle)
  assert.equal(view.state.selection.main.anchor, selBeforeToggle.anchor)
  assert.equal(view.state.selection.main.head, selBeforeToggle.head)

  // Undo & Redo still work seamlessly after toggling
  assert.equal(undo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }), true)
  assert.equal(view.state.doc.toString(), SAMPLE_TEX)
  assert.ok(redoDepth(view.state) >= 1)
  assert.equal(redo({ state: view.state, dispatch: (tr) => view.dispatch(tr) }), true)
  assert.equal(view.state.doc.toString(), docBeforeToggle)
})

test('effectiveMode and setMode force Code rendering on non-.tex files without mutating .tex preference', () => {
  const preferred: 'visual' | 'code' = 'visual'
  assert.equal(effectiveMode(preferred, 'main.tex'), 'visual')
  assert.equal(effectiveMode(preferred, 'chapter.ltx'), 'visual')
  assert.equal(effectiveMode(preferred, 'refs.bib'), 'code')
  assert.equal(effectiveMode(preferred, 'icml2027.sty'), 'code')
  assert.equal(effectiveMode(preferred, 'article.cls'), 'code')
  assert.equal(effectiveMode(preferred, 'plain.bst'), 'code')

  const bibState = createEditorState({
    text: '@article{knuth1984,\n  title={TeX}\n}\n',
    readOnly: false,
    mode: 'visual',
    boundaries: false,
    fileName: 'refs.bib',
    onChange: () => {},
    onUpdate: () => {}
  })
  const view = createHeadlessView(bibState)
  // Visual preamble/format decorations must not be active for refs.bib
  const decosBefore = collectDecorations(view.state)
  assert.ok(!decosBefore.some((d) => String(d.spec.class ?? '').includes('cm-rt-')))

  setMode(view, 'visual', 'refs.bib')
  const decosAfter = collectDecorations(view.state)
  assert.ok(!decosAfter.some((d) => String(d.spec.class ?? '').includes('cm-rt-')))
  const attrs = view.state.facet(EditorView.editorAttributes) as Array<{ class?: string }>
  assert.ok(attrs.some((a) => String(a?.class ?? '').includes('cm-rt-source')))
  assert.equal(effectiveMode(preferred, 'main.tex'), 'visual')
})

test('jumpToLine with revealSource exposes raw source on folded preamble, inline math, and \\textbf, and clears when moving off line', () => {
  const state = createEditorState({
    text: SAMPLE_TEX,
    readOnly: false,
    mode: 'visual',
    boundaries: false,
    fileName: 'main.tex',
    onChange: () => {},
    onUpdate: () => {}
  })
  const view = createHeadlessView(state)

  // Initially unfocused: preamble (lines 1-2) is replaced by PreambleWidget, math/textbf on line 4 are rendered/hidden
  assert.equal(view.state.field(focusField), false)
  assert.equal(view.state.field(revealLineField), null)
  const initialDecos = collectDecorations(view.state)
  assert.ok(initialDecos.some((d) => d.from === 0 && Boolean(d.spec.widget)), 'Preamble should be folded initially')

  // Jump to line 1 (folded preamble) with revealSource: true
  jumpToLine(view, 1, { revealSource: true })
  assert.equal(view.focused, true)
  assert.equal(view.state.field(focusField), true)
  assert.equal(view.state.field(revealLineField), 1)
  const preambleRevealed = collectDecorations(view.state)
  assert.ok(!preambleRevealed.some((d) => d.from === 0 && Boolean(d.spec.widget)), 'Preamble widget should unfold when line 1 revealed')
  assert.ok(preambleRevealed.some((d) => String(d.spec.class ?? '').includes('cm-rt-preamble')))

  // Jump to line 4 (`Hello \textbf{bold} and $x^2 + y^2$.`) with revealSource: true
  jumpToLine(view, 4, { revealSource: true })
  assert.equal(view.state.field(revealLineField), 4)
  const line4Decos = collectDecorations(view.state)
  // Math source is exposed (cm-rt-math-source) and no MathWidget replacement remains on line 4
  const line4 = view.state.doc.line(4)
  const line4Widgets = line4Decos.filter((d) => d.from >= line4.from && d.to <= line4.to && Boolean(d.spec.widget))
  assert.equal(line4Widgets.length, 0, 'Math widget should reveal raw source on line 4')
  assert.ok(line4Decos.some((d) => d.from >= line4.from && d.to <= line4.to && String(d.spec.class ?? '').includes('cm-rt-math-source')))
  // \textbf{...} markup should NOT be hidden with replace({}) when line 4 is revealed
  const textbfStart = line4.text.indexOf('\\textbf{') + line4.from
  assert.ok(!line4Decos.some((d) => d.from === textbfStart && d.to === textbfStart + '\\textbf{'.length && Object.keys(d.spec).length === 0))

  // Moving selection off line 4 clears revealLineField
  const line5 = view.state.doc.line(5)
  view.dispatch({ selection: { anchor: line5.from } })
  assert.equal(view.state.field(revealLineField), null)
})

test('I1: Code <-> Visual toggle preserves trackedField, outsideEditsField, reviewAnchorsField, suggestingCompartment, focusModeField, and chipField', () => {
  let changeEvents = 0
  const state = createEditorState({
    text: SAMPLE_TEX,
    readOnly: false,
    mode: 'visual',
    boundaries: false,
    fileName: 'main.tex',
    review: reviewExtension(),
    onChange: () => {
      changeEvents += 1
    },
    onUpdate: () => {}
  })
  const view = createHeadlessView(state)

  // Default suggestingCompartment is false
  assert.ok(suggestingCompartment.get(view.state) !== undefined)
  assert.equal(view.state.facet(suggesting), false)

  // Enable Suggesting mode and type tracked text
  setSuggesting(view, true, 'Ada')
  assert.equal(view.state.facet(suggesting), true)

  const line5 = view.state.doc.line(5)
  view.dispatch({
    changes: { from: line5.to, insert: ' Tracked.' },
    userEvent: 'input.type'
  })
  const trackedBefore = view.state.field(trackedField)
  assert.equal(trackedBefore.list.length, 1)
  assert.equal(trackedBefore.list[0].author, 'Ada')

  // Seed a review thread in reviewAnchorsField
  const docStr = view.state.doc.toString()
  const anchor = createAnchorFromRange(docStr, 'main.tex', line5.from, line5.from + 5)
  setReviewState(view, {
    activeFile: 'main.tex',
    threads: [
      {
        id: 'thr-1',
        anchor,
        status: 'open',
        source: 'local',
        createdAt: 1000,
        updatedAt: 1000,
        messages: [{ id: 'm1', author: 'Ada', text: 'Note', createdAt: 1000 }]
      }
    ],
    suggestions: []
  })
  const anchorsBefore = view.state.field(reviewAnchorsField)
  assert.equal(anchorsBefore.list.length, 1)

  // Apply an outside change via replaceText (I2: must go to outsideEditsField, not trackedField, not onChange)
  const changesBeforeOutside = changeEvents
  const updatedDoc = docStr.replace('Hello', 'Greetings')
  replaceText(view, updatedDoc)
  assert.equal(changeEvents, changesBeforeOutside)
  const outsideBefore = getOutsideEdits(view.state)
  assert.equal(outsideBefore.length, 1)
  assert.equal(view.state.field(trackedField).list.length, 1)

  // Enable focus mode & chip
  setFocusMode(view, true)
  assert.equal(view.state.field(focusModeField), true)
  view.dispatch({
    effects: showChipEffect.of({
      pos: 0,
      label: 'Test chip',
      primaryText: 'Apply',
      dismissOnDocChange: false,
      onPrimary: () => {}
    })
  })
  assert.ok(view.state.field(chipField) !== null)

  // Toggle Visual -> Code -> Visual
  setMode(view, 'code', 'main.tex')
  assert.equal(view.state.facet(suggesting), true)
  assert.equal(view.state.field(trackedField).list.length, 1)
  assert.equal(view.state.field(trackedField).list[0].id, trackedBefore.list[0].id)
  assert.equal(getOutsideEdits(view.state).length, 1)
  assert.equal(getOutsideEdits(view.state)[0].id, outsideBefore[0].id)
  assert.equal(view.state.field(reviewAnchorsField).list.length, 1)
  assert.equal(view.state.field(reviewAnchorsField).byId.get('thr-1')?.id, 'thr-1')
  assert.equal(view.state.field(focusModeField), true)
  assert.ok(view.state.field(chipField) !== null)

  setMode(view, 'visual', 'main.tex')
  assert.equal(view.state.facet(suggesting), true)
  assert.equal(view.state.field(trackedField).list.length, 1)
  assert.equal(getOutsideEdits(view.state).length, 1)
  assert.equal(view.state.field(reviewAnchorsField).list.length, 1)
  assert.equal(view.state.field(focusModeField), true)
  assert.ok(view.state.field(chipField) !== null)
})

test('Live Results Bridge marks stale/missing \\res{} in Visual mode only', () => {
  const texWithRes = [
    '\\documentclass{article}',
    '\\begin{document}',
    'Acc is \\res{cifar.acc} and missing is \\res{unknown.key}.',
    '\\end{document}'
  ].join('\n')

  const state = createEditorState({
    text: texWithRes,
    readOnly: false,
    mode: 'visual',
    boundaries: false,
    fileName: 'main.tex',
    onChange: () => {},
    onUpdate: () => {}
  })
  const view = createHeadlessView(state)

  setResultsBridge(view, {
    sourceFile: 'results/metrics.json',
    updatedAt: Date.now() - 60_000,
    stale: false,
    entries: [{ key: 'cifar.acc', value: '93.4' }]
  })

  // Missing key gets stale decoration in Visual mode, valid key does not when stale=false
  const visualDecos = collectDecorations(view.state)
  const staleMarks = visualDecos.filter((d) => String(d.spec.class ?? '').includes('cm-lt-res-stale'))
  assert.equal(staleMarks.length, 1)

  // When stale=true, both occurrences are marked in Visual mode
  setResultsBridge(view, {
    sourceFile: 'results/metrics.json',
    updatedAt: Date.now() - 60_000,
    stale: true,
    entries: [{ key: 'cifar.acc', value: '93.4' }]
  })
  const staleAll = collectDecorations(view.state).filter((d) => String(d.spec.class ?? '').includes('cm-lt-res-stale'))
  assert.equal(staleAll.length, 2)

  // Switching to Code mode removes Visual-mode stale decorations cleanly
  setMode(view, 'code', 'main.tex')
  const codeDecos = collectDecorations(view.state).filter((d) => String(d.spec.class ?? '').includes('cm-lt-res-stale'))
  assert.equal(codeDecos.length, 0)
})

test('latexFoldService folds \\part..\\subsubsection and \\begin{env}..\\end{env} while skipping Visual preamble', () => {
  const doc = [
    '\\documentclass{article}',
    '\\begin{custompreamble}',
    '\\usepackage{amsmath}',
    '\\end{custompreamble}',
    '\\begin{document}',
    '\\section{Intro}',
    'Intro text.',
    '\\subsection{Details}',
    '\\begin{figure}[htbp]',
    '  \\centering',
    '  \\begin{itemize}',
    '    \\item Nested',
    '  \\end{itemize}',
    '\\end{figure}',
    '\\section{Conclusion}',
    'Done.',
    '\\end{document}'
  ].join('\n')

  const state = createEditorState({
    text: doc,
    readOnly: false,
    mode: 'visual',
    boundaries: false,
    fileName: 'main.tex',
    onChange: () => {},
    onUpdate: () => {}
  })
  const view = createHeadlessView(state)

  // In Visual mode, preamble region (lines 1-4) is skipped so it does not overlap PreambleWidget
  const preambleLine2 = view.state.doc.line(2)
  assert.equal(foldable(view.state, preambleLine2.from, preambleLine2.to), null)

  // Section Intro (line 6) folds up to line 14 (before \section{Conclusion})
  const secIntro = view.state.doc.line(6)
  const secFold = foldable(view.state, secIntro.from, secIntro.to)
  assert.deepEqual(secFold, { from: secIntro.to, to: view.state.doc.line(14).to })

  // Subsection Details (line 8) folds lines 9-14
  const subSec = view.state.doc.line(8)
  assert.deepEqual(foldable(view.state, subSec.from, subSec.to), {
    from: subSec.to,
    to: view.state.doc.line(14).to
  })

  // \begin{figure} (line 9) folds lines 10-13 (inside figure, before \end{figure})
  const figLine = view.state.doc.line(9)
  assert.deepEqual(foldable(view.state, figLine.from, figLine.to), {
    from: figLine.to,
    to: view.state.doc.line(13).to
  })

  // Nested \begin{itemize} (line 11) folds line 12
  const itemLine = view.state.doc.line(11)
  assert.deepEqual(foldable(view.state, itemLine.from, itemLine.to), {
    from: itemLine.to,
    to: view.state.doc.line(12).to
  })

  // Section Conclusion (line 15) stops before \end{document} (line 17)
  const secConc = view.state.doc.line(15)
  assert.deepEqual(foldable(view.state, secConc.from, secConc.to), {
    from: secConc.to,
    to: view.state.doc.line(16).to
  })

  // In Code mode, PreambleWidget is inactive so \begin{custompreamble} on line 2 IS foldable
  setMode(view, 'code', 'main.tex')
  const codeLine2 = view.state.doc.line(2)
  assert.deepEqual(foldable(view.state, codeLine2.from, codeLine2.to), {
    from: codeLine2.to,
    to: view.state.doc.line(3).to
  })
})

test('spellcheckCompartment defaults to true, toggles via setSpellcheck, and keeps math/code spellcheck="false"', () => {
  const state = createEditorState({
    text: '\\documentclass{article}\n\\begin{document}\nHello $x^2$ and \\verb|code|.\n\\end{document}',
    readOnly: false,
    mode: 'visual',
    boundaries: false,
    fileName: 'main.tex',
    onChange: () => {},
    onUpdate: () => {}
  })
  const view = createHeadlessView(state)

  assert.ok(spellcheckCompartment.get(view.state) !== undefined)
  const attrsDefault = view.state.facet(EditorView.contentAttributes) as Array<Record<string, string>>
  assert.equal(attrsDefault.some((a) => a.spellcheck === 'true'), true)

  setSpellcheck(view, false)
  const attrsOff = view.state.facet(EditorView.contentAttributes) as Array<Record<string, string>>
  assert.equal(attrsOff.some((a) => a.spellcheck === 'false'), true)

  setSpellcheck(view, true)
  const attrsOn = view.state.facet(EditorView.contentAttributes) as Array<Record<string, string>>
  assert.equal(attrsOn.some((a) => a.spellcheck === 'true'), true)

  // Reveal line 3 so mathSource and markup/monoMark decorations appear and verify spellcheck="false"
  jumpToLine(view, 3, { revealSource: true })
  const decos = collectDecorations(view.state)
  const mathDeco = decos.find((d) => String(d.spec.class ?? '').includes('cm-rt-math-source'))
  assert.ok(mathDeco)
  assert.equal((mathDeco.spec.attributes as Record<string, string> | undefined)?.spellcheck, 'false')
  const monoDeco = decos.find((d) => String(d.spec.class ?? '').includes('cm-rt-mono'))
  assert.ok(monoDeco)
  assert.equal((monoDeco.spec.attributes as Record<string, string> | undefined)?.spellcheck, 'false')
})

test('latexFoldService terminates cleanly on unclosed \\begin{env}, nested unclosed \\begin, and multiple \\begin on the same line', () => {
  const doc = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\begin{itemize}',
    '  \\item Unclosed item',
    '\\begin{figure}',
    '  \\begin{itemize}',
    '    \\item Nested unclosed inside closed figure',
    '\\end{figure}',
    '\\begin{unclosed}\\begin{center}',
    '  Centered line',
    '\\end{center}',
    '\\begin{outer}\\begin{inner}',
    '  Inner line',
    '\\end{inner}',
    '\\end{outer}',
    '\\end{document}'
  ].join('\n')

  const state = createEditorState({
    text: doc,
    readOnly: false,
    mode: 'code',
    boundaries: false,
    fileName: 'main.tex',
    onChange: () => {},
    onUpdate: () => {}
  })

  // Unclosed \begin{itemize} on line 3 returns null without hanging
  const unclosedLine = state.doc.line(3)
  assert.equal(foldable(state, unclosedLine.from, unclosedLine.to), null)

  // Nested unclosed \begin{itemize} on line 6 returns null; enclosing \begin{figure} on line 5 folds cleanly
  const figLine = state.doc.line(5)
  assert.deepEqual(foldable(state, figLine.from, figLine.to), {
    from: figLine.to,
    to: state.doc.line(7).to
  })
  const nestedUnclosed = state.doc.line(6)
  assert.equal(foldable(state, nestedUnclosed.from, nestedUnclosed.to), null)

  // Multiple \begin on same line where first is unclosed and second is closed -> folds second cleanly
  const multiUnclosedFirst = state.doc.line(9)
  assert.deepEqual(foldable(state, multiUnclosedFirst.from, multiUnclosedFirst.to), {
    from: multiUnclosedFirst.to,
    to: state.doc.line(10).to
  })

  // Multiple \begin on same line where outer is closed -> folds outer cleanly
  const multiClosedOuter = state.doc.line(12)
  assert.deepEqual(foldable(state, multiClosedOuter.from, multiClosedOuter.to), {
    from: multiClosedOuter.to,
    to: state.doc.line(14).to
  })
})

test('Code-mode spellcheck marks LaTeX commands, math, refs/cites/labels, envs, and % comments as spellcheck="false" while keeping prose spellchecked', () => {
  const doc = [
    '\\documentclass{article}',
    '\\begin{document}',
    'Hello \\textbf{bold} world $x^2 + \\alpha$ and $$y^2$$ end.',
    'Inline \\(a + b\\) and display \\[c + d\\] cost \\$5 and 50\\% okay.',
    'See \\cite[p.~5]{knuth84}, \\ref{sec:intro}, \\eqref{eq:1}, \\label{fig:1}.',
    '% TODO check spelling in comment',
    '\\end{document}'
  ].join('\n')

  const state = createEditorState({
    text: doc,
    readOnly: false,
    mode: 'code',
    boundaries: false,
    fileName: 'main.tex',
    spellcheck: true,
    onChange: () => {},
    onUpdate: () => {}
  })
  const view = createHeadlessView(state)

  const collectCodeSpellcheck = (st: EditorState) => {
    const out: Array<{ from: number; to: number; text: string; spellcheck: unknown }> = []
    const set = buildCodeSpellcheckDecorations(st)
    set.between(0, st.doc.length, (from, to, value) => {
      out.push({
        from,
        to,
        text: st.doc.sliceString(from, to),
        spellcheck: ((value as Decoration).spec.attributes as Record<string, unknown> | undefined)?.spellcheck
      })
    })
    return out
  }

  const spans = collectCodeSpellcheck(view.state)
  assert.ok(spans.length > 0)
  assert.ok(spans.every((s) => s.spellcheck === 'false'))

  const covers = (snippet: string) => {
    const idx = doc.indexOf(snippet)
    assert.ok(idx >= 0, `missing snippet ${snippet}`)
    const end = idx + snippet.length
    assert.ok(
      spans.some((s) => s.from <= idx && s.to >= end),
      `expected "${snippet}" to be covered by spellcheck="false"`
    )
  }
  const leavesProse = (snippet: string) => {
    const idx = doc.indexOf(snippet)
    assert.ok(idx >= 0, `missing prose snippet ${snippet}`)
    const end = idx + snippet.length
    assert.equal(
      spans.some((s) => s.from < end && s.to > idx),
      false,
      `expected prose "${snippet}" NOT to have spellcheck="false"`
    )
  }

  covers('\\documentclass{article}')
  covers('\\begin{document}')
  covers('\\textbf')
  covers('$x^2 + \\alpha$')
  covers('$$y^2$$')
  covers('\\(a + b\\)')
  covers('\\[c + d\\]')
  covers('\\cite[p.~5]{knuth84}')
  covers('\\ref{sec:intro}')
  covers('\\eqref{eq:1}')
  covers('\\label{fig:1}')
  covers('% TODO check spelling in comment')
  covers('\\end{document}')

  leavesProse('Hello')
  leavesProse('bold')
  leavesProse('world')
  leavesProse('cost ')
  leavesProse('okay.')

  // Disabling spellcheck clears Code-mode decorations
  setSpellcheck(view, false)
  assert.equal(collectCodeSpellcheck(view.state).length, 0)

  // Re-enabling restores them, and switching to Visual mode disables Code-mode plugin decorations
  setSpellcheck(view, true)
  assert.ok(collectCodeSpellcheck(view.state).length > 0)
  setMode(view, 'visual', 'main.tex')
  assert.equal(collectCodeSpellcheck(view.state).length, 0)
})
