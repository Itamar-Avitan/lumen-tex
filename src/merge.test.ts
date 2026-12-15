import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CONFLICT_END, CONFLICT_MINE, CONFLICT_OUTSIDE, diffLines, mergeText } from './merge'

test('diffLines finds minimal hunks and round-trips edits', () => {
  const base = ['a', 'b', 'c', 'd']
  const next = ['a', 'x', 'c', 'd', 'e']
  const hunks = diffLines(base, next)
  assert.deepEqual(hunks, [
    { aStart: 1, aEnd: 2, bStart: 1, bEnd: 2 },
    { aStart: 4, aEnd: 4, bStart: 4, bEnd: 5 }
  ])
})

test('mergeText merges non-overlapping user and external agent edits cleanly', () => {
  const base = ['\\section{Intro}', 'Line one.', 'Line two.', 'Line three.', '\\end{document}'].join('\n')
  const outside = ['\\section{Intro}', 'Line one (agent updated).', 'Line two.', 'Line three.', '\\end{document}'].join('\n')
  const mine = ['\\section{Intro}', 'Line one.', 'Line two.', 'Line three (user edited).', '\\end{document}'].join('\n')

  const merged = mergeText(base, outside, mine)
  assert.equal(
    merged,
    ['\\section{Intro}', 'Line one (agent updated).', 'Line two.', 'Line three (user edited).', '\\end{document}'].join('\n')
  )
  assert.ok(!merged.includes(CONFLICT_OUTSIDE))
})

test('mergeText turns same-line conflicts into valid TeX % comment markers', () => {
  const base = ['alpha', 'shared line', 'omega'].join('\n')
  const outside = ['alpha', 'agent wrote this', 'omega'].join('\n')
  const mine = ['alpha', 'user wrote this', 'omega'].join('\n')

  const merged = mergeText(base, outside, mine)
  assert.equal(
    merged,
    ['alpha', CONFLICT_OUTSIDE, 'agent wrote this', CONFLICT_MINE, 'user wrote this', CONFLICT_END, 'omega'].join('\n')
  )
  for (const marker of [CONFLICT_OUTSIDE, CONFLICT_MINE, CONFLICT_END]) {
    assert.ok(marker.startsWith('%'), `Conflict marker must be a TeX comment: ${marker}`)
  }
})

test('mergeText resolves identical edits on both sides without conflict', () => {
  const base = 'one\ntwo\nthree'
  const both = 'one\nTWO\nthree'
  assert.equal(mergeText(base, both, both), both)
})
