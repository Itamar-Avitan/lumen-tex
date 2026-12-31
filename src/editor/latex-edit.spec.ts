import assert from 'node:assert/strict'
import { test } from 'node:test'
import { indentUnit } from '@codemirror/language'
import { EditorSelection, EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import {
  alignTableColumns,
  computeLatexLineIndent,
  findEnclosingAlignableRange,
  latexSmartEditExtensions,
  plainIndentedNewline,
  reindentLatexSelection,
  setSmartIndent,
  smartIndentEnabled,
  smartLatexEnter,
  stripLatexLineComment,
  wrapInEnvironment
} from './latex-edit'

function makeState(doc: string, selection?: { anchor: number; head?: number }, smart = true): EditorState {
  return EditorState.create({
    doc,
    selection: selection ? { anchor: selection.anchor, head: selection.head ?? selection.anchor } : { anchor: 0 },
    extensions: [indentUnit.of('  '), EditorState.tabSize.of(2), EditorState.allowMultipleSelections.of(true), ...latexSmartEditExtensions(smart)]
  })
}

function makeFakeView(initial: EditorState): { view: EditorView; getState: () => EditorState } {
  let state = initial
  const view = {
    get state() {
      return state
    },
    dispatch(spec: Parameters<EditorState['update']>[0]) {
      state = state.update(spec).state
    },
    focus() {}
  } as unknown as EditorView
  return { view, getState: () => state }
}

test('stripLatexLineComment respects escaped percent signs', () => {
  assert.equal(stripLatexLineComment('92\\% accuracy % comment here'), '92\\% accuracy ')
  assert.equal(stripLatexLineComment('% full line comment'), '')
  assert.equal(stripLatexLineComment('plain text'), 'plain text')
})

test('computeLatexLineIndent indents inside environments, keeps document flat, and dedents \\end{...}', () => {
  const doc = [
    '\\begin{document}',
    '\\begin{equation}',
    'x = 1',
    '\\end{equation}',
    '\\end{document}'
  ].join('\n')
  const st = makeState(doc)
  assert.equal(computeLatexLineIndent(st.doc, 2, 2, 2), 0, 'body of document stays at col 0')
  assert.equal(computeLatexLineIndent(st.doc, 3, 2, 2), 2, 'body of equation indents by 2')
  assert.equal(computeLatexLineIndent(st.doc, 4, 2, 2), 0, '\\end{equation} aligns with \\begin{equation}')
  assert.equal(computeLatexLineIndent(st.doc, 5, 2, 2), 0, '\\end{document} stays at col 0')
})

test('smartLatexEnter inserts \\item inside itemize/enumerate/description and clears empty \\item on double Enter', () => {
  // 1. After \begin{itemize}
  const s1 = makeState('\\begin{itemize}\n\\end{itemize}', { anchor: '\\begin{itemize}'.length })
  let next1 = s1
  assert.equal(smartLatexEnter({ state: s1, dispatch: (tr) => { next1 = tr.state } }), true)
  assert.equal(next1.doc.toString(), '\\begin{itemize}\n  \\item \n\\end{itemize}')
  assert.equal(next1.selection.main.head, '\\begin{itemize}\n  \\item '.length)

  // 2. Pressing Enter on a non-empty \item line inserts another aligned \item
  const doc2 = '\\begin{enumerate}\n  \\item First point\n\\end{enumerate}'
  const pos2 = doc2.indexOf('First point') + 'First point'.length
  const s2 = makeState(doc2, { anchor: pos2 })
  let next2 = s2
  smartLatexEnter({ state: s2, dispatch: (tr) => { next2 = tr.state } })
  assert.equal(next2.doc.toString(), '\\begin{enumerate}\n  \\item First point\n  \\item \n\\end{enumerate}')

  // 3. Double-Enter on an empty \item clears the empty \item prefix cleanly
  const s3 = next2
  let next3 = s3
  smartLatexEnter({ state: s3, dispatch: (tr) => { next3 = tr.state } })
  assert.equal(next3.doc.toString(), '\\begin{enumerate}\n  \\item First point\n  \n\\end{enumerate}')

  // 4. Inside description, inserts \item[] with cursor placed between [ and ]
  const doc4 = '\\begin{description}\n\\end{description}'
  const s4 = makeState(doc4, { anchor: '\\begin{description}'.length })
  let next4 = s4
  smartLatexEnter({ state: s4, dispatch: (tr) => { next4 = tr.state } })
  assert.equal(next4.doc.toString(), '\\begin{description}\n  \\item[] \n\\end{description}')
  assert.equal(next4.doc.sliceString(next4.selection.main.head - 1, next4.selection.main.head + 1), '[]')
})

test('smartLatexEnter splits \\begin{env}|\\end{env} on same line and respects smartIndent OFF toggle', () => {
  const doc = '\\begin{align}\\end{align}'
  const s1 = makeState(doc, { anchor: '\\begin{align}'.length }, true)
  let next1 = s1
  smartLatexEnter({ state: s1, dispatch: (tr) => { next1 = tr.state } })
  assert.equal(next1.doc.toString(), '\\begin{align}\n  \n\\end{align}')

  // With smartIndent OFF, Enter inserts a plain newline without auto-indent or \item
  const docOff = '\\begin{itemize}\n  \\item Hello\n\\end{itemize}'
  const posOff = docOff.indexOf('Hello') + 5
  const sOff = makeState(docOff, { anchor: posOff }, false)
  assert.equal(sOff.facet(smartIndentEnabled), false)
  let nextOff = sOff
  smartLatexEnter({ state: sOff, dispatch: (tr) => { nextOff = tr.state } })
  assert.equal(nextOff.doc.toString(), '\\begin{itemize}\n  \\item Hello\n\n\\end{itemize}')

  // Shift-Enter (plainIndentedNewline) keeps indent without adding \item
  const sShift = makeState(docOff, { anchor: posOff }, true)
  let nextShift = sShift
  plainIndentedNewline({ state: sShift, dispatch: (tr) => { nextShift = tr.state } })
  assert.equal(nextShift.doc.toString(), '\\begin{itemize}\n  \\item Hello\n  \n\\end{itemize}')
})

test('setSmartIndent dynamically reconfigures smartIndentCompartment without recreating state', () => {
  const { view, getState } = makeFakeView(makeState('hello', { anchor: 3 }, true))
  assert.equal(getState().facet(smartIndentEnabled), true)
  setSmartIndent(view, false)
  assert.equal(getState().facet(smartIndentEnabled), false)
  assert.equal(getState().selection.main.head, 3)
  setSmartIndent(view, true)
  assert.equal(getState().facet(smartIndentEnabled), true)
})

test('reindentLatexSelection formats nested environments and leaves verbatim interiors untouched', () => {
  const messy = [
    '\\begin{figure}',
    '\\centering',
    '\\begin{itemize}',
    '\\item One',
    '\\item Two',
    '\\end{itemize}',
    '\\begin{verbatim}',
    '    keep  exact  spaces',
    '\\end{verbatim}',
    '\\end{figure}'
  ].join('\n')
  const st = makeState(messy, { anchor: 0, head: messy.length }, false)
  let next = st
  assert.equal(reindentLatexSelection({ state: st, dispatch: (tr) => { next = tr.state } }), true)
  assert.equal(
    next.doc.toString(),
    [
      '\\begin{figure}',
      '  \\centering',
      '  \\begin{itemize}',
      '    \\item One',
      '    \\item Two',
      '  \\end{itemize}',
      '  \\begin{verbatim}',
      '    keep  exact  spaces',
      '  \\end{verbatim}',
      '\\end{figure}'
    ].join('\n')
  )
})

test('wrapInEnvironment wraps selected lines and selects both begin/end names with multi-cursor', () => {
  const doc = '  line A\n  line B'
  const { view, getState } = makeFakeView(makeState(doc, { anchor: 0, head: doc.length }))
  assert.equal(wrapInEnvironment(view, 'env'), true)
  const st = getState()
  assert.equal(st.doc.toString(), '  \\begin{env}\n    line A\n    line B\n  \\end{env}')
  assert.equal(st.selection.ranges.length, 2)
  assert.equal(st.doc.sliceString(st.selection.ranges[0].from, st.selection.ranges[0].to), 'env')
  assert.equal(st.doc.sliceString(st.selection.ranges[1].from, st.selection.ranges[1].to), 'env')

  // Typing replaces both placeholders simultaneously
  const typed = st.update(st.replaceSelection('theorem')).state
  assert.equal(typed.doc.toString(), '  \\begin{theorem}\n    line A\n    line B\n  \\end{theorem}')
})

test('alignTableColumns aligns tabular columns while preserving \\&, booktabs rules, and \\multicolumn', () => {
  const doc = [
    '\\begin{tabular}{lll}',
    '  \\toprule',
    '  Model & Acc (\\%) & Notes \\\\',
    '  \\midrule',
    '  ResNet-50 & 76.1 & Fast \\& simple \\\\ % baseline',
    '  ViT-Large-Patch14 & 85.4 & Strong \\\\',
    '  \\multicolumn{3}{c}{Summary row} \\\\',
    '  \\bottomrule',
    '\\end{tabular}'
  ].join('\n')
  const pos = doc.indexOf('ResNet-50')
  const { view, getState } = makeFakeView(makeState(doc, { anchor: pos }))
  const range = findEnclosingAlignableRange(getState().doc, pos)
  assert.equal(range?.envName, 'tabular')
  assert.equal(alignTableColumns(view), true)
  assert.equal(
    getState().doc.toString(),
    [
      '\\begin{tabular}{lll}',
      '  \\toprule',
      '  Model             & Acc (\\%) & Notes          \\\\',
      '  \\midrule',
      '  ResNet-50         & 76.1     & Fast \\& simple \\\\ % baseline',
      '  ViT-Large-Patch14 & 85.4     & Strong         \\\\',
      '  \\multicolumn{3}{c}{Summary row} \\\\',
      '  \\bottomrule',
      '\\end{tabular}'
    ].join('\n')
  )
})
