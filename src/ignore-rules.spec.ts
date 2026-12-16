import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildDefaultCommitMessage,
  matchIgnorePatterns,
  parseIgnoreFile,
  serializeIgnoreFile
} from './ignore-rules'

test('parseIgnoreFile and serializeIgnoreFile round-trip presets, custom rules, and comments cleanly', () => {
  const initial = '# Project custom header\nnotes.md\n'
  const written = serializeIgnoreFile(initial, ['latex-build', 'lumen-review'], ['notes.md', 'drafts/'])
  assert.ok(written.includes('# Project custom header'))
  assert.ok(written.includes('*.aux'))
  assert.ok(written.includes('.lumen-review/'))
  assert.ok(written.includes('notes.md'))
  assert.ok(written.includes('drafts/'))

  const parsed = parseIgnoreFile(written)
  assert.deepEqual(parsed.enabledPresetIds, ['latex-build', 'lumen-review'])
  assert.deepEqual(parsed.customPatterns, ['notes.md', 'drafts/'])

  // Removing a preset drops its rules while keeping custom rules intact
  const updated = serializeIgnoreFile(written, ['lumen-review'], ['notes.md', 'drafts/'])
  const reparsed = parseIgnoreFile(updated)
  assert.deepEqual(reparsed.enabledPresetIds, ['lumen-review'])
  assert.deepEqual(reparsed.customPatterns, ['notes.md', 'drafts/'])
  assert.ok(!updated.includes('*.aux'))
})

test('matchIgnorePatterns handles directories, globs, anchored paths, and negation', () => {
  const rules = [
    '# comment',
    '.lumen-review/',
    '*.aux',
    'scripts/',
    '/notes.md',
    'figures/*.tmp',
    '!figures/keep.tmp'
  ]
  assert.equal(matchIgnorePatterns('.lumen-review/manifest.json', rules), true)
  assert.equal(matchIgnorePatterns('.lumen-review/threads/t1.json', rules), true)
  assert.equal(matchIgnorePatterns('main.aux', rules), true)
  assert.equal(matchIgnorePatterns('sections/ch1.aux', rules), true)
  assert.equal(matchIgnorePatterns('scripts/plot.py', rules), true)
  assert.equal(matchIgnorePatterns('notes.md', rules), true)
  assert.equal(matchIgnorePatterns('sub/notes.md', rules), false)
  assert.equal(matchIgnorePatterns('figures/a.tmp', rules), true)
  assert.equal(matchIgnorePatterns('figures/keep.tmp', rules), false)
  assert.equal(matchIgnorePatterns('main.tex', rules), false)
  assert.equal(matchIgnorePatterns('references.bib', rules), false)
})

test('buildDefaultCommitMessage summarizes 0, 1, 2, and many files cleanly', () => {
  assert.equal(buildDefaultCommitMessage([]), 'Update project files')
  assert.equal(buildDefaultCommitMessage(['references.bib']), 'Update references.bib')
  assert.equal(buildDefaultCommitMessage(['main.tex', 'references.bib']), 'Update main.tex and references.bib')
  assert.equal(buildDefaultCommitMessage(['a.tex', 'b.bib', 'c.sty']), 'Update a.tex and 2 other files')
})
