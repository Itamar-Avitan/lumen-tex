import assert from 'node:assert/strict'
import { test } from 'node:test'
import { analysisStatsForTest, analyze, resetAnalysisStatsForTest } from './analysis'

test('analyze caches and reuses PreparedMath for unchanged equations while keeping exact output', () => {
  const makeDoc = (midProse: string, extraEq = '') =>
    [
      '\\documentclass{article}',
      '\\begin{document}',
      'Intro with inline $x^2 + y^2$ and repeated $x^2 + y^2$.',
      '\\begin{equation}\\label{eq:first}',
      'a = b + c',
      '\\end{equation}',
      midProse,
      extraEq,
      '\\begin{align}\\label{eq:second}',
      'u &= v + 1 \\\\',
      'w &= z + 2',
      '\\end{align}',
      'Unnumbered display \\[ E = mc^2 \\].',
      '\\end{document}'
    ].join('\n')

  resetAnalysisStatsForTest()
  const doc1 = makeDoc('Some prose paragraph.')
  const a1 = analyze(doc1)
  const s1 = analysisStatsForTest()
  assert.equal(s1.mathCacheMisses, 4, 'first pass prepares 4 distinct math regions (repeated inline hits once)')
  assert.equal(s1.mathCacheHits, 1, 'repeated inline $x^2 + y^2$ reuses unnumbered cache')

  // Edit prose only -> zero math misses, all equations reused from prev Analysis
  resetAnalysisStatsForTest()
  const doc2 = makeDoc('Updated prose paragraph with many extra words and no math changes.')
  const a2 = analyze(doc2, a1)
  const s2 = analysisStatsForTest()
  assert.equal(s2.mathCacheMisses, 0, 'prose-only edit must reuse all PreparedMath entries')
  assert.equal(s2.mathCacheHits, 5)

  const fresh2 = analyze(doc2)
  assert.deepEqual([...a2.labels.entries()], [...fresh2.labels.entries()])
  const a2Prepared = [...a2.math.values()]
  const fresh2Prepared = [...fresh2.math.values()]
  assert.deepEqual(a2Prepared, fresh2Prepared)

  // Insert a new numbered equation before eq:second -> eq:first and inline hit cache, eq:second renumbers to (3),(4)
  resetAnalysisStatsForTest()
  const doc3 = makeDoc('Updated prose.', '\\begin{equation}\\label{eq:inserted}\np = q\n\\end{equation}')
  const a3 = analyze(doc3, a2)
  const s3 = analysisStatsForTest()
  assert.ok(s3.mathCacheHits >= 4, 'eq:first, inline math, and display \\[...\\] must still hit cache')
  assert.ok(s3.mathCacheMisses >= 2, 'newly inserted equation and shifted eq:second re-prepare')

  const fresh3 = analyze(doc3)
  assert.deepEqual([...a3.labels.entries()], [...fresh3.labels.entries()])
  assert.deepEqual([...a3.math.values()], [...fresh3.math.values()])
  assert.equal(a3.labels.get('eq:first')?.number, '1')
  assert.equal(a3.labels.get('eq:inserted')?.number, '2')
  assert.equal(a3.labels.get('eq:second')?.number, '3')
})
