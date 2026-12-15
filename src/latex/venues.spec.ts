import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computeVenueBudgetStatus, detectVenueBudget, parseMagicBudget, VENUE_LIMITS } from './venues'

test('VENUE_LIMITS includes major ML, NLP, Vision, and Science venues', () => {
  const ids = new Set(VENUE_LIMITS.map((v) => v.id))
  for (const expected of ['icml2026', 'neurips_2025', 'iclr2026_conference', 'cvpr', 'acl', 'nature', 'revtex']) {
    assert.ok(ids.has(expected), `missing venue ${expected}`)
  }
})

test('parseMagicBudget parses page and word overrides', () => {
  assert.deepEqual(parseMagicBudget('% !LUMEN budget = 9pages\n\\documentclass{article}'), {
    venue: 'Custom',
    unit: 'pages',
    limit: 9,
    source: 'magic'
  })
  assert.deepEqual(parseMagicBudget('% !LUMEN budget = 4,500 words'), {
    venue: 'Custom',
    unit: 'words',
    limit: 4500,
    source: 'magic'
  })
  assert.deepEqual(parseMagicBudget('% !lumen budget = 8 pp | 4500 words'), {
    venue: 'Custom',
    unit: 'pages',
    limit: 8,
    source: 'magic'
  })
  assert.equal(parseMagicBudget('% !TEX program = xelatex'), null)
})

test('detectVenueBudget respects precedence and camera-ready bonuses', () => {
  const neurips = detectVenueBudget({
    documentClass: 'article',
    packages: ['amsmath', 'neurips_2025']
  })
  assert.equal(neurips?.venue, 'NeurIPS 2025')
  assert.equal(neurips?.limit, 9)
  assert.equal(neurips?.source, 'package')

  const icmlCameraReady = detectVenueBudget({
    documentClass: 'article',
    packages: ['icml2026'],
    preambleText: '\\usepackage[accepted]{icml2026}'
  })
  assert.equal(icmlCameraReady?.venue, 'ICML 2026')
  assert.equal(icmlCameraReady?.limit, 9) // 8 + 1 camera-ready bonus

  const magicOverride = detectVenueBudget({
    documentClass: 'revtex4-2',
    packages: ['neurips_2025'],
    preambleText: '% !LUMEN budget = 10pages\n\\usepackage{neurips_2025}'
  })
  assert.equal(magicOverride?.source, 'magic')
  assert.equal(magicOverride?.limit, 10)

  const revtex = detectVenueBudget({ documentClass: 'revtex4-2', packages: [] })
  assert.equal(revtex?.unit, 'words')
  assert.equal(revtex?.source, 'class')
})

test('computeVenueBudgetStatus computes fractional pages, word counts, tones, and abstract limit', () => {
  const icml = detectVenueBudget({ packages: ['icml2026'] })!

  // Page 8, y = 475.2 pt on 792 pt page => 7.6 / 8 pp => 95% => warning
  const warn = computeVenueBudgetStatus(icml, {
    bodyEndHit: { page: 8, y: 475.2 },
    pageHeightPt: 792
  })!
  assert.equal(warn.used, 7.6)
  assert.equal(warn.tone, 'warning')
  assert.equal(warn.label, '7.6 / 8 pp')

  // Page 6, y = 396 pt => 5.5 / 8 pp => ok
  const ok = computeVenueBudgetStatus(icml, {
    bodyEndHit: { page: 6, y: 396 },
    pageHeightPt: 792
  })!
  assert.equal(ok.used, 5.5)
  assert.equal(ok.tone, 'ok')

  // Page 9, y = 100 pt => 8.1 / 8 pp => danger
  const over = computeVenueBudgetStatus(icml, {
    bodyEndHit: { page: 9, y: 100 },
    pageHeightPt: 792
  })!
  assert.equal(over.used, 8.1)
  assert.equal(over.tone, 'danger')

  const nature = detectVenueBudget({ documentClass: 'nature' })!
  const wordStatus = computeVenueBudgetStatus(nature, {
    bodyWordCount: 2410,
    abstractWordCount: 165
  })!
  assert.equal(wordStatus.used, 2410)
  assert.equal(wordStatus.tone, 'ok')
  assert.equal(wordStatus.label, '2,410 / 3,000 w')
  assert.equal(wordStatus.abstractOver, true)
})
