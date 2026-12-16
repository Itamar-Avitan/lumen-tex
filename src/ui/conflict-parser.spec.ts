import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assembleResolvedContent,
  countConflictHunks,
  parseGitConflicts,
  type HunkChoice
} from './conflict-parser'

test('parseGitConflicts parses multiple 2-way hunks and assembleResolvedContent supports ours/theirs/both/custom', () => {
  const sample = [
    '\\section{Intro}',
    '<<<<<<< HEAD',
    'Local sentence A.',
    '=======',
    'Remote sentence A.',
    '>>>>>>> overleaf/main',
    'Shared middle line.',
    '<<<<<<< HEAD',
    'Local line B.',
    '=======',
    'Remote line B.',
    '>>>>>>> overleaf/main',
    '\\end{document}'
  ].join('\n')

  const segs = parseGitConflicts(sample)
  assert.equal(countConflictHunks(segs), 2)

  // Unresolved returns null
  assert.equal(assembleResolvedContent(segs, new Map<number, HunkChoice>([[0, 'theirs']])), null)

  // Mix theirs + both
  const mixed = assembleResolvedContent(
    segs,
    new Map<number, HunkChoice>([
      [0, 'theirs'],
      [1, 'both']
    ])
  )
  assert.equal(
    mixed,
    [
      '\\section{Intro}',
      'Remote sentence A.',
      'Shared middle line.',
      'Local line B.',
      'Remote line B.',
      '\\end{document}'
    ].join('\n')
  )

  // Custom edit + empty side
  const custom = assembleResolvedContent(
    segs,
    new Map<number, HunkChoice>([
      [0, { custom: 'Combined final sentence.' }],
      [1, 'ours']
    ])
  )
  assert.equal(
    custom,
    ['\\section{Intro}', 'Combined final sentence.', 'Shared middle line.', 'Local line B.', '\\end{document}'].join('\n')
  )
})

test('parseGitConflicts supports diff3 base sections, CRLF endings, and preserves unterminated markers', () => {
  const diff3 = [
    'header',
    '<<<<<<< HEAD',
    'mine',
    '||||||| base',
    'ancestor',
    '=======',
    'theirs',
    '>>>>>>> overleaf/main',
    'footer'
  ].join('\r\n')

  const segs = parseGitConflicts(diff3)
  assert.equal(countConflictHunks(segs), 1)
  const hunk = segs.find((s) => s.kind === 'conflict')
  assert.ok(hunk && hunk.kind === 'conflict')
  assert.equal(hunk.base, 'ancestor')
  assert.equal(hunk.ours, 'mine')
  assert.equal(hunk.theirs, 'theirs')
  assert.equal(
    assembleResolvedContent(segs, new Map<number, HunkChoice>([[0, 'theirs']]), '\r\n'),
    'header\r\ntheirs\r\nfooter'
  )

  const unterminated = 'line1\n<<<<<<< HEAD\nstill text\nline2'
  const uSegs = parseGitConflicts(unterminated)
  assert.equal(countConflictHunks(uSegs), 0)
  assert.equal(assembleResolvedContent(uSegs, new Map()), unterminated)
})
