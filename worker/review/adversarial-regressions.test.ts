import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { collectAgentSuggestions } from '../agent/suggestions'
import { LocalTransport, type CompileTransport } from '../transport/index'
import { DiffJobManager } from './git-diff'
import { exportLatexReviewMarkup, parseLatexReviewMarkup } from './markup'
import { migrateV1ToV2 } from './migrate'

const helperPath = path.resolve('worker/transport/remote-helper.py')
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-adv-reg-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

function runHelper<T = Record<string, unknown>>(req: Record<string, unknown>): T {
  const proc = spawnSync('python3', ['-B', helperPath], {
    input: JSON.stringify(req),
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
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

test('Milestone 1 Security: git-latexdiff passes -no-shell-escape in --latexopt and sandbox env vars (openout_any=p, openin_any=p, shell_escape=f)', async () => {
  const repo = path.join(tmp, 'gld-sec-repo')
  const binDir = path.join(tmp, 'gld-sec-bin')
  const captureJson = path.join(tmp, 'gld-sec-capture.json')
  await fs.mkdir(repo, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })

  execFileSync('git', ['init', repo], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Alice'])
  await fs.writeFile(path.join(repo, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nv1\n\\end{document}\n')
  execFileSync('git', ['-C', repo, 'add', 'main.tex'])
  execFileSync('git', ['-C', repo, 'commit', '-m', 'v1'])
  await fs.writeFile(path.join(repo, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nv2\n\\end{document}\n')
  execFileSync('git', ['-C', repo, 'commit', '-am', 'v2'])

  const fakeGld = path.join(binDir, 'git-latexdiff')
  await fs.writeFile(
    fakeGld,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(captureJson)}, JSON.stringify({
  args,
  env: {
    openout_any: process.env.openout_any,
    openin_any: process.env.openin_any,
    shell_escape: process.env.shell_escape
  }
}));
const oIdx = args.indexOf('-o');
if (oIdx !== -1 && args[oIdx + 1]) {
  fs.writeFileSync(args[oIdx + 1], '%PDF-1.4\\n%mock-diff\\n');
}
`,
    { mode: 0o755 }
  )

  const mgr = new DiffJobManager()
  const { jobId } = mgr.start({
    projectDir: repo,
    mainFile: path.join(repo, 'main.tex'),
    engine: 'pdflatex',
    transport: new LocalTransport(),
    baseRev: 'HEAD~1',
    targetRev: 'HEAD',
    overlays: new Map(),
    extraTexBinDir: binDir
  })

  let status: { status: string; message?: string } = { status: 'running' }
  for (let i = 0; i < 20 && status.status === 'running'; i += 1) {
    status = await mgr.poll(jobId)
  }
  assert.equal(status.status, 'ready', status.message)

  const captured = JSON.parse(await fs.readFile(captureJson, 'utf8')) as {
    args: string[]
    env: Record<string, string>
  }
  const optIdx = captured.args.indexOf('--latexopt')
  assert.notEqual(optIdx, -1)
  assert.match(captured.args[optIdx + 1] ?? '', /-no-shell-escape/)
  assert.equal(captured.env.openout_any, 'p')
  assert.equal(captured.env.openin_any, 'p')
  assert.equal(captured.env.shell_escape, 'f')
})
