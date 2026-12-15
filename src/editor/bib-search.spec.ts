import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CompletionContext } from '@codemirror/autocomplete'
import { EditorState } from '@codemirror/state'
import type { CitationEntry, LabelEntry } from '../protocol'
import { analysisField } from './analysis'
import { citeIndex, labelIndex, normalize, searchCitations, searchLabels } from './bib-search'
import { keyCompletions, projectMetadataEffect, projectMetadataField } from './completions'

const SAMPLE_CITATIONS: CitationEntry[] = [
  {
    key: 'rivera2020plasticity',
    type: 'article',
    title: 'Cortical adaptation and recovery under structured stimuli',
    author: 'Rivera, Alex and Chen, Sam',
    year: '2020',
    venue: 'Journal of Example Science',
    file: 'refs.bib',
    line: 12
  },
  {
    key: 'rivera2018vision',
    type: 'inproceedings',
    title: 'Visual recognition hierarchies',
    author: 'Rivera, Alex',
    year: '2018',
    venue: 'NeurIPS',
    file: 'refs.bib',
    line: 40
  },
  {
    key: 'muller2021neural',
    type: 'article',
    title: 'Neural decoding with manifold learning',
    author: 'M{\\"u}ller, Klaus and Smith, Jane',
    year: '2021',
    venue: 'ICML',
    file: 'refs.bib',
    line: 88
  },
  {
    key: 'a',
    type: 'misc',
    title: 'Placeholder entry',
    author: 'Doe, John',
    year: '2019',
    venue: 'arXiv'
  }
]

const SAMPLE_LABELS: LabelEntry[] = [
  {
    name: 'sec:energy',
    file: 'main.tex',
    line: 10,
    context: 'Energy conservation in neural circuits',
    number: '2.1'
  },
  {
    name: 'eq:energy',
    file: 'main.tex',
    line: 25,
    context: 'Total Hamiltonian energy equation',
    number: '4'
  },
  {
    name: 'fig:brain-mri',
    file: 'figures.tex',
    line: 5,
    context: 'MRI scan of cortical recovery',
    number: '1'
  }
]

function makeCompletionState(doc: string): EditorState {
  return EditorState.create({
    doc,
    extensions: [analysisField, projectMetadataField]
  }).update({
    effects: projectMetadataEffect.of({
      citations: SAMPLE_CITATIONS,
      labels: SAMPLE_LABELS
    })
  }).state
}

test('normalize strips TeX accents/braces and Unicode combining marks', () => {
  assert.equal(normalize('M{\\"u}ller'), 'muller')
  assert.equal(normalize('müller'), 'muller')
  assert.equal(normalize("Erd{\\H{o}}s"), 'erdos')
})

test('searchCitations handles multi-token title, author+year, accents, and typos', () => {
  const idx = citeIndex(SAMPLE_CITATIONS)

  // "cortical recovery" -> rivera2020plasticity ranked first
  const brainHits = searchCitations(idx, 'cortical recovery')
  assert.equal(brainHits[0]?.key, 'rivera2020plasticity')

  // "rivera 2020" -> ranks above rivera2018vision
  const yearHits = searchCitations(idx, 'rivera 2020')
  assert.equal(yearHits[0]?.key, 'rivera2020plasticity')
  assert.ok(!yearHits.some((h) => h.key === 'rivera2018vision'))

  // M{\"u}ller matched by both muller and müller
  assert.equal(searchCitations(idx, 'muller')[0]?.key, 'muller2021neural')
  assert.equal(searchCitations(idx, 'müller')[0]?.key, 'muller2021neural')

  // Typo tolerance: recovry finds recovery
  assert.equal(searchCitations(idx, 'recovry')[0]?.key, 'rivera2020plasticity')

  // No match -> empty
  assert.equal(searchCitations(idx, 'xq').length, 0)
})

test('keyCompletions supports spaces, excludes group keys, omits validFor, and returns even getMatch pairs', () => {
  // 1. \cite{a, rivera excludes 'a'
  const doc1 = 'See \\cite{a, rivera}'
  const state1 = makeCompletionState(doc1)
  const pos1 = doc1.indexOf('}')
  const res1 = keyCompletions(new CompletionContext(state1, pos1, false))
  assert.ok(res1 !== null)
  assert.equal(res1.filter, false)
  assert.equal('validFor' in res1, false)
  assert.ok(!res1.options.some((o) => o.label === 'a'))
  assert.equal(res1.options[0]?.label, 'rivera2020plasticity')

  // 2. Apply on \cite{rivera 20|20} replaces whole segment up to '}'
  const doc2 = 'See \\cite{rivera 2020}'
  const state2 = makeCompletionState(doc2)
  const pos2 = doc2.indexOf('20}') + 2
  const res2 = keyCompletions(new CompletionContext(state2, pos2, false))!
  assert.ok(res2 !== null)
  assert.equal(res2.from, doc2.indexOf('rivera'))
  assert.equal(res2.to, doc2.indexOf('}'))
  assert.equal(res2.options[0]?.label, 'rivera2020plasticity')

  // getMatch returns even-length ascending pairs
  const spans = res2.getMatch?.(res2.options[0]!, []) ?? []
  assert.equal(spans.length % 2, 0)
  for (let i = 0; i < spans.length; i += 2) {
    assert.ok(spans[i] < spans[i + 1])
    if (i > 0) assert.ok(spans[i] > spans[i - 1])
  }

  // 3. 'xq' returns options: []
  const doc3 = '\\cite{xq}'
  const res3 = keyCompletions(new CompletionContext(makeCompletionState(doc3), doc3.indexOf('}'), false))
  assert.ok(res3 !== null)
  assert.equal(res3.options.length, 0)

  // 4. \eqref{energy} ranks eq:energy above sec:energy
  const doc4 = '\\eqref{energy}'
  const res4 = keyCompletions(new CompletionContext(makeCompletionState(doc4), doc4.indexOf('}'), false))!
  assert.equal(res4.options[0]?.label, 'eq:energy')

  // 5. \ref{fig mri} finds fig:brain-mri
  const doc5 = '\\ref{fig mri}'
  const res5 = keyCompletions(new CompletionContext(makeCompletionState(doc5), doc5.indexOf('}'), false))!
  assert.equal(res5.options[0]?.label, 'fig:brain-mri')

  void labelIndex
  void searchLabels
})

test('perf: 5,000 synthetic citations, 3-token query < 15 ms median over 50 runs', () => {
  const entries: CitationEntry[] = Array.from({ length: 5000 }, (_, i) => ({
    key: `author${i}y${2000 + (i % 25)}paper`,
    type: 'article',
    title: i === 4321 ? 'Cortical plasticity and memory consolidation study' : `Synthetic study number ${i} on neural dynamics`,
    author: i === 4321 ? 'Rivera, Alex and Chen, Sam' : `Author${i}, First and Coauthor${i}, Second`,
    year: String(2000 + (i % 25)),
    venue: 'Journal of Example Science'
  }))

  const idx = citeIndex(entries)
  // Warm up
  assert.equal(searchCitations(idx, 'rivera memory 2021')[0]?.key, 'author4321y2021paper')

  const times: number[] = []
  for (let r = 0; r < 50; r += 1) {
    const t0 = performance.now()
    const hits = searchCitations(idx, 'rivera memory 2021')
    times.push(performance.now() - t0)
    assert.equal(hits[0]?.key, 'author4321y2021paper')
  }
  times.sort((a, b) => a - b)
  const median = times[Math.floor(times.length / 2)]
  assert.ok(median < 15, `Expected median < 15 ms, got ${median.toFixed(2)} ms`)
})
