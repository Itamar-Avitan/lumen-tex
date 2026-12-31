import assert from 'node:assert/strict'
import { test } from 'node:test'
import { logExcerpt, rebuildAgain, shellEscapePossible } from './fix-report'

test('fix mode treats shell escape as possible unless the settings and the log both rule it out', () => {
  const off = { shellEscape: false, trustRc: false }
  const log = 'This is pdfTeX\nentering extended mode\n'
  assert.equal(shellEscapePossible(off, log), false)
  assert.equal(shellEscapePossible({ ...off, shellEscape: true }, log), true)
  assert.equal(shellEscapePossible({ ...off, trustRc: true }, log), true)
  // A latexmkrc can enable it whatever the setting says; only the log shows that.
  assert.equal(shellEscapePossible(off, `${log} restricted \\write18 enabled.\n`), true)
  assert.equal(shellEscapePossible(off, `${log} \\write18 enabled.\n`), true)
  assert.equal(shellEscapePossible(off, `${log} system commands enabled.\n`), true)
  // No log is reported as `noLog`, not as shell escape; the settings still count.
  assert.equal(shellEscapePossible(off, ''), false)
  assert.equal(shellEscapePossible({ ...off, shellEscape: true }, ''), true)
})

test('the log excerpt keeps errors with their context and stays small', () => {
  const log = `${'filler\n'.repeat(5000)}! Undefined control sequence.\nl.7 \\foo\n${'filler\n'.repeat(5000)}`
  const out = logExcerpt(log)
  assert.match(out, /! Undefined control sequence\.\nl\.7 \\foo/)
  assert.ok(out.length <= 10_100)
})

test('a build someone waits for is never dropped by the chain limit', () => {
  assert.equal(rebuildAgain(1, 3, 0, 2), true)
  assert.equal(rebuildAgain(3, 3, 0, 4), false)
  assert.equal(rebuildAgain(3, 3, 5, 4), true)
  assert.equal(rebuildAgain(4, 3, 5, 5), false)
})
