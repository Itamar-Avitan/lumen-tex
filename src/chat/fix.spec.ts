import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { BuildReport, Issue } from '../protocol'
import { parseEdits, planEdits } from './edits'
import { errorCount, runFixLoop, warningCount, type FixIO } from './fix'

const report = (errors: number, extra: Partial<BuildReport> = {}, warnings = 0): BuildReport => ({
  done: true,
  root: '/p/main.tex',
  produced: errors === 0,
  issues: [
    ...Array.from({ length: errors }, (): Issue => ({ severity: 'error', file: 'main.tex', line: 1, message: 'e' })),
    ...Array.from({ length: warnings }, (): Issue => ({ severity: 'warning', file: null, line: null, message: 'w' }))
  ],
  requirements: [],
  engine: 'pdflatex',
  engineSetting: 'auto',
  latexmk: true,
  logExcerpt: '',
  shellEscape: false,
  commandsAllowed: false,
  noLog: false,
  ...extra
})

/** Runs the loop over a list of build results, counting what it did. */
async function run(builds: Array<BuildReport | null>, over: Partial<FixIO> = {}) {
  const did = { build: 0, ask: 0, apply: 0 }
  const reason = await runFixLoop({
    alive: () => true,
    build: async () => builds[did.build++] ?? null,
    ask: async () => (did.ask++, 'edits'),
    shellEscape: async () => false,
    apply: async () => (did.apply++, true),
    ...over
  })
  return { reason, ...did }
}

test('fix loop: stops when fixed, and after three rounds at most', async () => {
  assert.deepEqual(await run([report(2), report(0)]), { reason: 'fixed', build: 2, ask: 1, apply: 1 })
  assert.deepEqual(await run([report(5), report(4), report(3), report(2), report(1)]), { reason: 'rounds', build: 4, ask: 3, apply: 3 })
  assert.equal((await run([report(0)])).reason, 'clean')
})

test('fix loop: stops when a round does not reduce the errors', async () => {
  assert.deepEqual(await run([report(2), report(2)]), { reason: 'noProgress', build: 2, ask: 1, apply: 1 })
  assert.equal((await run([report(1), report(3)])).reason, 'noProgress')
  // Warnings only: they are the measure, and a new error is never progress.
  assert.equal((await run([report(0, {}, 2), report(0)])).reason, 'fixed')
  assert.equal((await run([report(0, {}, 2), report(1)])).reason, 'noProgress')
})

test('fix loop: refused edits, no edits and a failed reply end it', async () => {
  assert.deepEqual(await run([report(1)], { apply: async () => false }), { reason: 'refused', build: 1, ask: 1, apply: 0 })
  assert.equal((await run([report(1)], { ask: async () => 'none' })).reason, 'noEdits')
  assert.equal((await run([report(1)], { ask: async () => 'failed' })).reason, 'failed')
  assert.equal((await run([null])).reason, 'noBuild')
})

test('fix loop: Stop ends it during the reply and during a compile, applying nothing more', async () => {
  let alive = true
  const during = await run([report(1)], { alive: () => alive, ask: async () => ((alive = false), 'edits') })
  assert.deepEqual([during.reason, during.apply], ['stopped', 0])
  alive = true
  let builds = 0
  const compiling = await run([], {
    alive: () => alive,
    build: async () => (builds++ ? ((alive = false), null) : report(2))
  })
  assert.deepEqual([compiling.reason, compiling.apply], ['stopped', 1])
})

test('fix loop: nothing is applied or recompiled while shell escape is possible', async () => {
  assert.deepEqual(await run([report(1, { shellEscape: true })]), { reason: 'shellEscape', build: 1, ask: 0, apply: 0 })
  // Turned on while the model was writing.
  assert.deepEqual(await run([report(1)], { shellEscape: async () => true }), { reason: 'shellEscape', build: 1, ask: 1, apply: 0 })
  // Seen in the log of the recompile: no further round.
  assert.deepEqual(await run([report(3), report(2, { shellEscape: true })]), { reason: 'shellEscape', build: 2, ask: 1, apply: 1 })
  // Even a clean recompile is not "fixed" when it could run commands.
  assert.equal((await run([report(1), report(0, { shellEscape: true })])).reason, 'shellEscape')
})

test('fix loop: a build without a log is reported as that, and nothing more is applied', async () => {
  assert.deepEqual(await run([report(1, { noLog: true })]), { reason: 'noLog', build: 1, ask: 0, apply: 0 })
  assert.deepEqual(await run([report(3), report(1, { noLog: true })]), { reason: 'noLog', build: 2, ask: 1, apply: 1 })
})

test('fix mode refuses edits that add file-writing or command-running TeX', () => {
  const sent = new Map([['main.tex', 'hello\n']])
  const now = () => ({ text: 'hello\n', readOnly: false, pending: [] })
  for (const bad of ['\\write18{rm -rf .}', '\\immediate\\write\\f{x}', '\\newwrite\\f\\openout\\f=main.tex', '\\begin{filecontents}{x}', '\\directlua{os.exit()}', '\\input{|"ls"}', '\\input|ls']) {
    const reply = parseEdits(`<<<<<<< SEARCH main.tex\nhello\n=======\n${bad}\n>>>>>>> REPLACE`)
    const plan = planEdits(reply, sent, now, true)
    assert.equal(plan.ok ? '' : plan.refusal.reason, 'risky', bad)
    assert.equal(planEdits(reply, sent, now).ok, true)
  }
})

test('totals from the worker count past the 100 issues it sends', () => {
  const long = report(100, { errorCount: 120, warningCount: 7 })
  assert.deepEqual([errorCount(long), warningCount(long)], [120, 7])
})
