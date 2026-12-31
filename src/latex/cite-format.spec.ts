import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  computeCitationInsertion,
  DEFAULT_CITE_FORMAT_SETTINGS,
  describeCiteFormatPreview,
  detectCiteBraceContext,
  formatCitationWithSettings,
  formatCustomCiteWrapper,
  normalizeCiteFormatSettings
} from './cite-format'

test('detectCiteBraceContext recognizes \\citep, \\citet, \\parencite with optional args and multiple keys', () => {
  const doc1 = 'As shown in \\citep{10.1038/s41593-018-0210-5}.'
  const from1 = doc1.indexOf('10.1038')
  const to1 = doc1.indexOf('}')
  assert.deepEqual(detectCiteBraceContext(doc1, from1, to1), {
    inside: true,
    needsLeadingComma: false,
    command: 'citep'
  })

  // Multiple keys inside \citep{allen2022, <DOI>}
  const doc2 = 'See \\citep[e.g.][p. 4]{allen2022, 10.1038/s41593}.'
  const from2 = doc2.indexOf('10.1038')
  const to2 = doc2.indexOf('}.')
  assert.deepEqual(detectCiteBraceContext(doc2, from2, to2), {
    inside: true,
    needsLeadingComma: false,
    command: 'citep'
  })

  // Cursor immediately after an existing key with no comma -> needsLeadingComma: true
  const doc3 = 'See \\citet{allen2022}.'
  const pos3 = doc3.indexOf('}')
  assert.deepEqual(detectCiteBraceContext(doc3, pos3, pos3), {
    inside: true,
    needsLeadingComma: true,
    command: 'citet'
  })

  // Plain prose outside braces -> inside: false
  const doc4 = 'See 10.1038/s41593-018-0210-5 for details.'
  assert.equal(detectCiteBraceContext(doc4, 4, 29).inside, false)

  // Inside \textbf{...} is NOT a citation command -> inside: false
  const doc5 = '\\textbf{10.1038/s41593-018-0210-5}'
  assert.equal(detectCiteBraceContext(doc5, 8, 33).inside, false)
})

test('computeCitationInsertion never double-wraps inside \\citep{} and respects all DOI paste & cite format settings', () => {
  const inCitep = 'As shown in \\citep{10.1038/s41593-018-0210-5}.'
  const from = inCitep.indexOf('10.1038')
  const to = inCitep.indexOf('}')

  // Inside \citep{<DOI>} with default \cite{key} setting -> inserts bare key (NO \cite{} inside \citep{}!)
  assert.deepEqual(
    computeCitationInsertion({
      docText: inCitep,
      from,
      to,
      keys: 'kriegeskorte2018cognitive',
      settings: DEFAULT_CITE_FORMAT_SETTINGS,
      source: 'doi-paste'
    }),
    { insert: 'kriegeskorte2018cognitive', insideCite: true }
  )

  // Outside \citep{} with citeFormat = 'citep' -> wraps in \citep{...}
  const plain = 'See 10.1038/s41593-018-0210-5.'
  assert.deepEqual(
    computeCitationInsertion({
      docText: plain,
      from: 4,
      to: 29,
      keys: 'kriegeskorte2018cognitive',
      settings: { citeFormat: 'citep', citeCustomWrapper: '', doiPasteBehavior: 'wrap' },
      source: 'doi-paste'
    }),
    { insert: '\\citep{kriegeskorte2018cognitive}', insideCite: false }
  )

  // doiPasteBehavior = 'key-only' -> replaces DOI with bare key even outside \cite{}
  assert.deepEqual(
    computeCitationInsertion({
      docText: plain,
      from: 4,
      to: 29,
      keys: 'kriegeskorte2018cognitive',
      settings: { citeFormat: 'citep', citeCustomWrapper: '', doiPasteBehavior: 'key-only' },
      source: 'doi-paste'
    }),
    { insert: 'kriegeskorte2018cognitive', insideCite: false }
  )

  // doiPasteBehavior = 'bib-only' -> returns insert: null (adds to .bib without overwriting text)
  assert.deepEqual(
    computeCitationInsertion({
      docText: plain,
      from: 4,
      to: 29,
      keys: 'kriegeskorte2018cognitive',
      settings: { citeFormat: 'citep', citeCustomWrapper: '', doiPasteBehavior: 'bib-only' },
      source: 'doi-paste'
    }),
    { insert: null, insideCite: false }
  )

  // Cite modal inside \citep{allen2022|} inserts ", kriegeskorte2018cognitive"
  const existing = '\\citep{allen2022}'
  const pos = existing.indexOf('}')
  assert.deepEqual(
    computeCitationInsertion({
      docText: existing,
      from: pos,
      to: pos,
      keys: 'kriegeskorte2018cognitive',
      settings: { citeFormat: 'citep', citeCustomWrapper: '', doiPasteBehavior: 'wrap' },
      source: 'cite-modal'
    }),
    { insert: ', kriegeskorte2018cognitive', insideCite: true }
  )
})

test('formatCustomCiteWrapper supports {{key}}, {key} inside LaTeX cmd, bare command names, and generic templates', () => {
  assert.equal(formatCustomCiteWrapper('\\citep{{key}}', 'k2018'), '\\citep{k2018}')
  assert.equal(formatCustomCiteWrapper('\\citep{key}', 'k2018'), '\\citep{k2018}')
  assert.equal(formatCustomCiteWrapper('\\parencite[see][]{key}', 'k2018'), '\\parencite[see][]{k2018}')
  assert.equal(formatCustomCiteWrapper('\\mycite', 'k2018'), '\\mycite{k2018}')
  assert.equal(formatCustomCiteWrapper('mycite', 'k2018'), '\\mycite{k2018}')
  assert.equal(formatCustomCiteWrapper('[@{key}]', 'k2018'), '[@k2018]')
  assert.equal(formatCustomCiteWrapper('{key}', 'k2018'), 'k2018')

  assert.equal(
    formatCitationWithSettings(['a2020', 'b2021'], { citeFormat: 'parencite', citeCustomWrapper: '' }),
    '\\parencite{a2020, b2021}'
  )
  assert.equal(
    formatCitationWithSettings('a2020', { citeFormat: 'custom', citeCustomWrapper: '\\textcite{key}' }),
    '\\textcite{a2020}'
  )
  assert.equal(
    describeCiteFormatPreview({ citeFormat: 'citep', citeCustomWrapper: '', doiPasteBehavior: 'wrap' }, { forDoiPaste: true, insideCiteBraces: true }),
    'key'
  )
  assert.equal(
    describeCiteFormatPreview({ citeFormat: 'citep', citeCustomWrapper: '', doiPasteBehavior: 'wrap' }, { forDoiPaste: true, insideCiteBraces: false }),
    '\\citep{…}'
  )
  assert.equal(
    describeCiteFormatPreview({ citeFormat: 'citep', citeCustomWrapper: '', doiPasteBehavior: 'bib-only' }, { forDoiPaste: true, insideCiteBraces: false }),
    '.bib'
  )
  assert.deepEqual(normalizeCiteFormatSettings({ citeFormat: 'invalid' }), DEFAULT_CITE_FORMAT_SETTINGS)
})
