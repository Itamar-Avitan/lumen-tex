import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { collectAgentSuggestions } from '../agent/suggestions'
import { LocalTransport, type CompileTransport } from '../transport/index'
import { exportLatexReviewMarkup, parseLatexReviewMarkup } from './markup'
import { migrateV1ToV2 } from './migrate'

const helperPath = path.resolve('worker/transport/remote-helper.py')
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-adv-reg-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

function runHelper<T = Record<string, unknown>>(req: Record<string, unknown>): T {
  const proc = spawnSync('python3', [helperPath], {
    input: JSON.stringify(req),
    encoding: 'utf8'
  })
  assert.equal(proc.status, 0, proc.stderr)
  return JSON.parse(proc.stdout.trim()) as T
}

test('Bug #1: review_migrate and migrateV1ToV2 must reject symlinked .lumen-review.json pointing outside workspaceRoot', async () => {
  const wsPy = path.join(tmp, 'mig-sym-py')
  const wsTs = path.join(tmp, 'mig-sym-ts')
  const outside = path.join(tmp, 'mig-outside')
  await fs.mkdir(wsPy, { recursive: true })
  await fs.mkdir(wsTs, { recursive: true })
  await fs.mkdir(outside, { recursive: true })

  const secretLegacy = JSON.stringify({
    version: 1,
    threads: [
      {
        id: 't_outside',
        anchor: { file: 'main.tex', line: 1, startCol: 0, endCol: 1, anchorText: 'x', beforeText: '', afterText: '', originalText: 'x' },
        status: 'open',
        source: 'local',
        createdAt: 1,
        updatedAt: 1,
        messages: [{ id: 'm1', author: 'A', text: 'Leaked from outside', createdAt: 1 }]
      }
    ],
    suggestions: []
  })
  await fs.writeFile(path.join(outside, 'secret-legacy.json'), secretLegacy)
  await fs.symlink(path.join(outside, 'secret-legacy.json'), path.join(wsPy, '.lumen-review.json'))
  await fs.symlink(path.join(outside, 'secret-legacy.json'), path.join(wsTs, '.lumen-review.json'))

  const pyRes = runHelper<{ ok: boolean; from?: string }>({
    op: 'review_migrate',
    workspaceRoot: wsPy,
    dryRun: true
  })
  assert.ok(pyRes.ok === false || pyRes.from === 'none', 'remote-helper.py review_migrate must not read symlinked .lumen-review.json outside workspace')

  const tsRes = await migrateV1ToV2({
    projectDir: wsTs,
    transport: new LocalTransport(),
    dryRun: true
  })
  assert.equal(tsRes.from, 'none', 'migrateV1ToV2 must not read symlinked .lumen-review.json outside workspace')
})

test('Bug #2: markup.ts CRLF lines before verbatim must not leak % REVIEW comments inside verbatim', () => {
  const headerLines = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`)
  const crlfDoc = [
    ...headerLines,
    '\\begin{verbatim}',
    '% REVIEW[Fake]: inside verbatim after CRLF lines',
    '\\end{verbatim}'
  ].join('\r\n')
  const parsed = parseLatexReviewMarkup(crlfDoc, 'main.tex')
  assert.equal(parsed.threads.length, 0, 'CRLF offset drift must not leak % REVIEW inside verbatim')
})

test('Bug #3: markup.ts \\\\iffalse (LaTeX line break followed by text) must not suppress subsequent markup', () => {
  const doc = ['First line\\\\iffalse', '\\added{valid-after-linebreak}'].join('\n')
  const parsed = parseLatexReviewMarkup(doc, 'main.tex')
  assert.equal(parsed.suggestions.length, 1, '\\\\iffalse must not be treated as \\iffalse')
})

test('Bug #4: markup.ts exportLatexReviewMarkup must protect two-optional-arg citations (\\citep[see][p.~1]{key})', () => {
  const doc = '\\documentclass{article}\n\\begin{document}\nSee \\citep[see][p.~1]{smith2020}.\n\\end{document}\n'
  const exp = exportLatexReviewMarkup({
    files: [{ rel: 'main.tex', text: doc, sha256: 'sha1' }],
    threads: [
      {
        id: 't_natbib',
        anchor: { file: 'main.tex', line: 3, startCol: 22, endCol: 31, anchorText: 'smith2020', beforeText: '', afterText: '', originalText: 'smith2020' },
        status: 'open',
        source: 'local',
        createdAt: 1,
        updatedAt: 1,
        messages: [{ id: 'm1', author: 'A', text: 'Check cite', createdAt: 1 }]
      }
    ],
    suggestions: [],
    ids: ['t_natbib'],
    style: 'changes'
  })
  assert.equal(exp.files.length, 0)
  assert.deepEqual(exp.skipped, [{ id: 't_natbib', reason: 'reference_or_citation' }])
})

test('Bug #5: collectAgentSuggestions over SSH transport must consume files via remote-helper.py agent_suggestions_consume', async () => {
  const ws = path.join(tmp, 'ssh-agent-consume')
  const sdir = path.join(ws, '.lumen', 'agent-suggestions')
  await fs.mkdir(sdir, { recursive: true })
  await fs.writeFile(
    path.join(sdir, 'req1.json'),
    JSON.stringify([{ file: 'main.tex', line: 1, original: 'foo', proposed: 'bar' }])
  )

  const pySshTransport = {
    kind: 'ssh',
    async execHelper(op: string, payload: Record<string, unknown>) {
      return runHelper({ op, ...payload })
    }
  } as unknown as CompileTransport

  const first = await collectAgentSuggestions({ projectDir: ws, transport: pySshTransport })
  assert.equal(first.suggestions.length, 1)
  const second = await collectAgentSuggestions({ projectDir: ws, transport: pySshTransport })
  assert.equal(second.suggestions.length, 0, 'Consumed SSH suggestion file must not be re-imported on second poll')
})
