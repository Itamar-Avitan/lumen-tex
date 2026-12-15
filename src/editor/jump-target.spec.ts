import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EditorState } from '@codemirror/state'
import { analysisField } from './analysis'
import { projectMetadataField, setProjectMetadata } from './completions'
import { jumpTargetAt } from './jump-target'

function makeState(doc: string): EditorState {
  return EditorState.create({
    doc,
    extensions: [analysisField, projectMetadataField]
  })
}

test('jumpTargetAt resolves comma-separated refs, local labels, citations, files, macros, and plain text', () => {
  const doc = [
    '\\newcommand{\\R}{\\mathbb{R}}',
    '\\begin{document}',
    'See \\ref{a,b} and \\eqref{eq:x}.',
    'Also \\cite[p.~3]{rivera2020} and \\input{chapters/intro}.',
    'Vector in \\R and plain text here.',
    '\\begin{equation}\\label{eq:x} E = mc^2 \\end{equation}',
    '\\end{document}'
  ].join('\n')

  let state = makeState(doc)
  // Populate project metadata
  const updateTr = state.update({
    effects: [
      // Set metadata via effect directly
      ...[]
    ]
  })
  void updateTr

  // Use a fake view to call setProjectMetadata or dispatch effect directly via projectMetadataEffect
  const fakeView = {
    state,
    dispatch(spec: Parameters<EditorState['update']>[0]) {
      this.state = this.state.update(spec).state
    }
  }
  setProjectMetadata(fakeView as unknown as Parameters<typeof setProjectMetadata>[0], {
    labels: [{ name: 'b', file: 'other.tex', rel: 'other.tex', line: 42, context: 'Figure B' }],
    citations: [
      {
        key: 'rivera2020',
        type: 'article',
        title: 'Cortical Adaptation',
        author: 'Rivera',
        year: '2020',
        venue: 'Journal of Example Science',
        file: 'refs.bib',
        line: 17
      }
    ],
    files: { tex: ['main.tex', 'chapters/intro.tex'], images: ['fig.png'], bib: ['refs.bib'] }
  })
  state = fakeView.state

  // 1. \ref{a,b} with pos on b
  const posOnB = doc.indexOf('a,b') + 2
  assert.deepEqual(jumpTargetAt(state, posOnB), {
    kind: 'label',
    key: 'b',
    rel: 'other.tex',
    line: 42
  })

  // 2. \eqref{eq:x} with local label
  const posOnEq = doc.indexOf('eq:x') + 1
  const eqTarget = jumpTargetAt(state, posOnEq)
  assert.equal(eqTarget?.kind, 'label')
  assert.equal((eqTarget as { localPos?: number }).localPos, doc.indexOf('\\label{eq:x}'))

  // 3. \cite[p.~3]{rivera2020}
  const posOnCite = doc.indexOf('rivera2020') + 3
  assert.deepEqual(jumpTargetAt(state, posOnCite), {
    kind: 'cite',
    key: 'rivera2020',
    rel: 'refs.bib',
    line: 17
  })

  // 4. \input{chapters/intro}
  const posOnInput = doc.indexOf('chapters/intro') + 4
  assert.deepEqual(jumpTargetAt(state, posOnInput), {
    kind: 'file',
    rel: 'chapters/intro.tex',
    command: 'input'
  })

  // 5. \R macro
  const posOnR = doc.indexOf('\\R and') + 1
  const macroTarget = jumpTargetAt(state, posOnR)
  assert.deepEqual(macroTarget, {
    kind: 'macro',
    name: '\\R',
    localPos: 0
  })

  // 6. Plain text gives null
  const posOnPlain = doc.indexOf('plain text') + 2
  assert.equal(jumpTargetAt(state, posOnPlain), null)
})
