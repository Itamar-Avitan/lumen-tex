import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'

const helperPath = path.resolve('worker/transport/remote-helper.py')
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-py-helper-test-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

function runHelper<T = Record<string, unknown>>(req: Record<string, unknown>, env?: NodeJS.ProcessEnv): T {
  const proc = spawnSync('python3', ['-B', helperPath], {
    input: JSON.stringify(req),
    encoding: 'utf8',
    env: { ...(env ?? process.env), PYTHONDONTWRITEBYTECODE: '1' }
  })
  assert.equal(proc.status, 0, proc.stderr)
  return JSON.parse(proc.stdout.trim()) as T
}

function runHelperWithStdinWatch(
  req: Record<string, unknown>,
  {
    env,
    closeStdinAfterMs
  }: { env?: NodeJS.ProcessEnv; closeStdinAfterMs?: number } = {}
): Promise<{ status: number | null; stdout: string; stderr: string; elapsedMs: number }> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    const pyCode = [
      'import sys',
      `p = ${JSON.stringify(helperPath)}`,
      'src = open(p, "rb").read()',
      `req = ${JSON.stringify(req)}`,
      'exec(compile(src, p, "exec"), {"__name__": "__main__", "REQ": req, "STDIN_WATCH": True})'
    ].join('\n')
    const child = spawn('python3', ['-B', '-c', pyCode], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...(env ?? process.env), PYTHONDONTWRITEBYTECODE: '1' }
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    let closeTimer: ReturnType<typeof setTimeout> | undefined
    if (closeStdinAfterMs !== undefined) {
      closeTimer = setTimeout(() => {
        try {
          child.stdin.end()
        } catch {
          // ignore
        }
      }, closeStdinAfterMs)
    }
    child.on('error', (err) => {
      if (closeTimer) clearTimeout(closeTimer)
      reject(err)
    })
    child.on('close', (status) => {
      if (closeTimer) clearTimeout(closeTimer)
      try {
        child.stdin.end()
      } catch {
        // ignore
      }
      resolve({ status, stdout, stderr, elapsedMs: Date.now() - t0 })
    })
  })
}

test('remote-helper.py collab_probe handles non-repo, Overleaf embedded creds (redacted), detached HEAD, linked worktree, and gitUserName', async () => {
  const nonRepo = path.join(tmp, 'non-repo')
  await fs.mkdir(nonRepo, { recursive: true })
  const p0 = runHelper<{ ok: boolean; isGitRepo: boolean }>({ op: 'collab_probe', workspaceRoot: nonRepo })
  assert.equal(p0.ok, true)
  assert.equal(p0.isGitRepo, false)

  const repo = path.join(tmp, 'probe-repo')
  await fs.mkdir(repo, { recursive: true })
  execFileSync('git', ['init', repo], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'alice@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Alice Example'])
  execFileSync('git', ['-C', repo, 'remote', 'add', 'overleaf', 'https://git:secret_ol_tok@git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1'])
  await fs.writeFile(path.join(repo, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n')
  execFileSync('git', ['-C', repo, 'add', 'main.tex'])
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'])

  const p1 = runHelper<{
    ok: boolean
    isGitRepo: boolean
    gitUserName: string | null
    remotes: Array<{ name: string; fetchUrl: string; hadEmbeddedCredential?: boolean }>
  }>({ op: 'collab_probe', workspaceRoot: repo })
  assert.equal(p1.ok, true)
  assert.equal(p1.isGitRepo, true)
  assert.equal(p1.gitUserName, 'Alice Example')
  assert.equal(p1.remotes[0].hadEmbeddedCredential, true)
  assert.ok(!p1.remotes[0].fetchUrl.includes('secret_ol_tok'))

  // Detached HEAD
  execFileSync('git', ['-C', repo, 'checkout', '--detach', 'HEAD'], { stdio: 'ignore' })
  const pDetached = runHelper<{ ok: boolean; branch: string | null; head: string | null }>({
    op: 'collab_probe',
    workspaceRoot: repo
  })
  assert.equal(pDetached.branch, null)
  assert.ok(pDetached.head && pDetached.head.length === 40)

  // Linked worktree
  const wt = path.join(tmp, 'probe-wt')
  execFileSync('git', ['-C', repo, 'worktree', 'add', wt, '-b', 'wt-probe'])
  const pWt = runHelper<{ ok: boolean; branch: string | null }>({ op: 'collab_probe', workspaceRoot: wt })
  assert.equal(pWt.branch, 'wt-probe')
})

test('remote-helper.py review_tree_read / write / migrate / stat_inputs / git_info_exclude / git_commit_paths enforce security & atomicity', async () => {
  const repo = path.join(tmp, 'rev-repo')
  await fs.mkdir(repo, { recursive: true })
  execFileSync('git', ['init', repo], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Alice'])
  await fs.writeFile(path.join(repo, 'main.tex'), 'hi\n')
  execFileSync('git', ['-C', repo, 'add', 'main.tex'])
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'])

  // Path traversal & invalid rel rejected by review_tree_write
  for (const badRel of ['../evil.json', '.git/config', '.lumen-review/threads/../x.json', '.lumen-review/other/x.json', '.lumen-review/threads/bad$id.json']) {
    const r = runHelper<{ ok: boolean; error?: string }>({
      op: 'review_tree_write',
      workspaceRoot: repo,
      writes: [{ rel: badRel, text: '{}' }],
      deletes: []
    })
    assert.equal(r.ok, false, `Expected rejection for ${badRel}`)
  }

  // Symlink escape rejected
  const outside = path.join(tmp, 'outside-dir')
  await fs.mkdir(outside, { recursive: true })
  await fs.writeFile(path.join(outside, 'secret.json'), '{"secret":true}')
  await fs.mkdir(path.join(repo, '.lumen-review', 'threads'), { recursive: true })
  await fs.symlink(path.join(outside, 'secret.json'), path.join(repo, '.lumen-review', 'threads', 't_sym.json'))
  const readWithSym = runHelper<{ ok: boolean; files: Array<{ rel: string }> }>({
    op: 'review_tree_read',
    workspaceRoot: repo
  })
  assert.ok(!readWithSym.files.some((f) => f.rel.includes('t_sym.json')))
  await fs.unlink(path.join(repo, '.lumen-review', 'threads', 't_sym.json'))

  // stat_inputs with reviewDigest & agentSuggestions
  const st1 = runHelper<{ ok: boolean; reviewDigest: string; agentSuggestions: unknown[] }>({
    op: 'stat_inputs',
    workspaceRoot: repo,
    relPaths: ['main.tex', '.lumen-review/manifest.json'],
    reviewDigest: true,
    agentSuggestions: true
  })
  assert.equal(st1.ok, true)
  assert.equal(st1.agentSuggestions.length, 0)

  // Valid write + expect conflict check
  const w1 = runHelper<{ ok: boolean; conflicts: string[] }>({
    op: 'review_tree_write',
    workspaceRoot: repo,
    writes: [
      { rel: '.lumen-review/manifest.json', text: '{"schema":2}\n' },
      { rel: '.lumen-review/threads/t_1.json', text: '{"schema":2,"kind":"thread","id":"t_1"}\n' }
    ],
    deletes: []
  })
  assert.equal(w1.ok, true)
  assert.deepEqual(w1.conflicts, [])

  const wConflict = runHelper<{ ok: boolean; conflicts: string[] }>({
    op: 'review_tree_write',
    workspaceRoot: repo,
    writes: [{ rel: '.lumen-review/threads/t_1.json', text: '{"changed":true}\n' }],
    deletes: [],
    expect: { '.lumen-review/threads/t_1.json': '0'.repeat(64) }
  })
  assert.deepEqual(wConflict.conflicts, ['.lumen-review/threads/t_1.json'])

  const st2 = runHelper<{ ok: boolean; reviewDigest: string }>({
    op: 'stat_inputs',
    workspaceRoot: repo,
    relPaths: [],
    reviewDigest: true
  })
  assert.notEqual(st2.reviewDigest, st1.reviewDigest)

  // read_file must still refuse .lumen-review/*
  const rfBlocked = runHelper<{ ok: boolean; error?: string }>({
    op: 'read_file',
    workspaceRoot: repo,
    rel: '.lumen-review/threads/t_1.json'
  })
  assert.equal(rfBlocked.ok, false)

  // git_info_exclude & git_commit_paths
  const exclAdd = runHelper<{ ok: boolean; path: string }>({
    op: 'git_info_exclude',
    workspaceRoot: repo,
    action: 'add'
  })
  assert.equal(exclAdd.ok, true)
  assert.equal(execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '')

  runHelper({ op: 'git_info_exclude', workspaceRoot: repo, action: 'remove' })
  await fs.writeFile(path.join(repo, 'unrelated.tex'), 'staged\n')
  execFileSync('git', ['-C', repo, 'add', 'unrelated.tex'])
  const cm = runHelper<{ ok: boolean; commit?: string }>({
    op: 'git_commit_paths',
    workspaceRoot: repo,
    message: 'review: 1 comment update (Lumen TeX)'
  })
  assert.equal(cm.ok, true)
  assert.ok(cm.commit)
  assert.equal(execFileSync('git', ['-C', repo, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).trim(), 'unrelated.tex')
})

test('remote-helper.py agent_suggestions_read/consume, gh_exec allowlist, git_sync, git_diff_stat, git_show_file, and scan_project §3.2 fields', async () => {
  const repo = path.join(tmp, 'scan-repo')
  await fs.mkdir(path.join(repo, '.lumen', 'agent-suggestions'), { recursive: true })
  execFileSync('git', ['init', repo], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Alice'])

  const mainTex = [
    '% !LUMEN budget = 8pages',
    '\\documentclass[10pt]{beamer}',
    '\\author{Alice Smith \\and Bob Jones}',
    '\\begin{document}',
    '\\begin{abstract}',
    'Short abstract here.',
    '\\end{abstract}',
    '\\section{Intro}',
    '\\begin{frame}',
    'Hello world.',
    '\\note{Remember to mention the bound.}',
    '\\end{frame}',
    '\\thanks{Supported by NSF.}',
    '\\bibliography{refs}',
    '\\end{document}'
  ].join('\n')
  await fs.writeFile(path.join(repo, 'main.tex'), mainTex)
  await fs.writeFile(path.join(repo, '.lumen', 'agent-suggestions', 'req1.json'), JSON.stringify([{ file: 'main.tex', line: 10, original: 'Hello', proposed: 'Hi', rationale: 'Tighter' }]))
  execFileSync('git', ['-C', repo, 'add', 'main.tex'])
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'])

  const scan = runHelper<{
    ok: boolean
    project: {
      documentClass: string | null
      documentClassOptions: string[]
      venueBudget: { unit: string; limit: number; source: string } | null
      bodyWordCount: number
      abstractWordCount: number
      bodyEndLocation: { line: number; rel: string } | null
      beamerNotes: Array<{ slide: number; text: string }>
      authorNames: string[]
      hasThanks: boolean
      outline: Array<{ title: string; words?: number; endLine?: number }>
    }
  }>({ op: 'scan_project', workspaceRoot: repo, mainTexRel: 'main.tex' })
  assert.equal(scan.ok, true)
  assert.equal(scan.project.documentClass, 'beamer')
  assert.deepEqual(scan.project.documentClassOptions, ['10pt'])
  assert.equal(scan.project.venueBudget?.limit, 8)
  assert.equal(scan.project.venueBudget?.source, 'magic')
  assert.ok(scan.project.abstractWordCount >= 3)
  assert.ok(scan.project.bodyWordCount >= 2)
  assert.equal(scan.project.bodyEndLocation?.line, 14)
  assert.equal(scan.project.beamerNotes.length, 1)
  assert.equal(scan.project.beamerNotes[0].slide, 1)
  assert.deepEqual(scan.project.authorNames, ['Alice Smith', 'Bob Jones'])
  assert.equal(scan.project.hasThanks, true)
  assert.ok(typeof scan.project.outline[0].words === 'number')
  assert.ok(typeof scan.project.outline[0].endLine === 'number')

  // agent_suggestions_read & consume
  const agStat = runHelper<{ ok: boolean; agentSuggestions: Array<{ name: string }> }>({
    op: 'stat_inputs',
    workspaceRoot: repo,
    relPaths: [],
    agentSuggestions: true
  })
  assert.equal(agStat.agentSuggestions.length, 1)
  const agRead = runHelper<{ ok: boolean; files: Array<{ name: string; text: string }> }>({
    op: 'agent_suggestions_read',
    workspaceRoot: repo
  })
  assert.equal(agRead.files.length, 1)
  assert.equal(agRead.files[0].name, 'req1.json')

  const agBad = runHelper<{ ok: boolean }>({
    op: 'agent_suggestions_read',
    workspaceRoot: repo,
    name: '../main.tex'
  })
  assert.equal(agBad.ok, false)

  const agConsume = runHelper<{ ok: boolean; consumed: string[] }>({
    op: 'agent_suggestions_consume',
    workspaceRoot: repo,
    names: ['req1.json'],
    mode: 'archive'
  })
  assert.deepEqual(agConsume.consumed, ['req1.json'])

  // gh_exec allowlist rejection
  const ghBad = runHelper<{ ok: boolean; error?: string }>({
    op: 'gh_exec',
    workspaceRoot: repo,
    action: 'api',
    hostname: 'github.com',
    method: 'GET',
    endpoint: 'repos/acme/paper/git/refs'
  })
  assert.equal(ghBad.ok, false)

  // git_show_file & git_diff_stat
  const showRes = runHelper<{ ok: boolean; found: boolean; text: string }>({
    op: 'git_show_file',
    workspaceRoot: repo,
    rev: 'HEAD',
    rel: 'main.tex'
  })
  assert.equal(showRes.found, true)
  assert.ok(showRes.text.includes('beamer'))

  const showBad = runHelper<{ ok: boolean }>({
    op: 'git_show_file',
    workspaceRoot: repo,
    rev: 'HEAD',
    rel: '../etc/passwd'
  })
  assert.equal(showBad.ok, false)

  const ds = runHelper<{ ok: boolean; numstat: unknown[] }>({
    op: 'git_diff_stat',
    workspaceRoot: repo,
    base: 'HEAD',
    target: 'WORKTREE',
    unified0: true
  })
  assert.equal(ds.ok, true)

  // git_sync invalid remote/branch rejected
  const syncBad = runHelper<{ ok: boolean }>({
    op: 'git_sync',
    workspaceRoot: repo,
    action: 'fetch',
    remote: '-evil',
    branch: 'main'
  })
  assert.equal(syncBad.ok, false)
})

test('remote-helper.py STDIN_WATCH=True exits cleanly with pipe held open and aborts when stdin closes', async () => {
  const ws = path.join(tmp, 'stdin-watch-ws')
  const binDir = path.join(tmp, 'stdin-watch-bin')
  const fakeHome = path.join(tmp, 'stdin-watch-home')
  await fs.mkdir(ws, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })
  await fs.mkdir(fakeHome, { recursive: true })

  // 1. Repeated runs with stdin held open (simulating keepStdinOpen=true) must exit 0 with valid JSON & empty stderr
  for (let i = 0; i < 5; i += 1) {
    const res = await runHelperWithStdinWatch(
      { op: 'ping', extraTexBinDir: binDir },
      { env: { ...process.env, HOME: fakeHome } }
    )
    assert.equal(res.status, 0, `Run ${i} stderr: ${res.stderr}`)
    assert.equal(res.stderr.trim(), '')
    const parsed = JSON.parse(res.stdout.trim()) as { ok: boolean }
    assert.equal(parsed.ok, true)
  }

  // 2. Closing stdin while compile child is running triggers _ABORT_EVENT and terminates promptly
  const slowPdf = path.join(binDir, 'pdflatex')
  await fs.writeFile(slowPdf, '#!/bin/sh\nsleep 20\n', { mode: 0o755 })
  await fs.writeFile(path.join(ws, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n')

  const aborted = await runHelperWithStdinWatch(
    {
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: false,
      precompilePreamble: false,
      extraTexBinDir: binDir
    },
    { env: { ...process.env, HOME: fakeHome }, closeStdinAfterMs: 120 }
  )
  assert.ok(aborted.elapsedMs < 5000, `Expected prompt abort on stdin EOF, took ${aborted.elapsedMs}ms`)
})

test('remote-helper.py direct-mode BibTeX refreshes .bbl on .bib edit and prepare_preamble tracks \\input{macros.tex}', async () => {
  const ws = path.join(tmp, 'direct-bib-preamble-ws')
  const binDir = path.join(tmp, 'direct-bib-preamble-bin')
  const fakeHome = path.join(tmp, 'direct-bib-preamble-home')
  await fs.mkdir(ws, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })
  await fs.mkdir(fakeHome, { recursive: true })

  const bibLog = path.join(tmp, 'remote-bibtex-calls.log')
  const fakeKpsewhich = path.join(binDir, 'kpsewhich')
  await fs.writeFile(fakeKpsewhich, '#!/bin/sh\necho /usr/share/texmf/mylatexformat.ltx\n', { mode: 0o755 })

  const fakePdflatex = path.join(binDir, 'pdflatex')
  await fs.writeFile(
    fakePdflatex,
    [
      '#!/bin/sh',
      'job=""',
      'out="."',
      'ini=0',
      'for a in "$@"; do',
      '  case "$a" in',
      '    -ini) ini=1 ;;',
      '    -jobname=*) job="${a#-jobname=}" ;;',
      '    -output-directory=*) out="${a#-output-directory=}" ;;',
      '  esac',
      'done',
      'if [ "$ini" = "1" ]; then',
      '  echo "fmt" > "${out}/${job}.fmt"',
      '  exit 0',
      'fi',
      `cat <<'EOF' > "\${out}/main.aux"`,
      '\\relax',
      '\\citation{k1}',
      '\\bibdata{refs}',
      '\\bibstyle{plain}',
      'EOF',
      'echo "Output written on main.pdf." > "${out}/main.log"',
      'printf "%%PDF-1.4\\n1\\n" > "${out}/main.pdf"',
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  const fakeBibtex = path.join(binDir, 'bibtex')
  await fs.writeFile(
    fakeBibtex,
    [
      '#!/bin/sh',
      `echo "run" >> ${JSON.stringify(bibLog)}`,
      `cat ${JSON.stringify(path.join(ws, 'refs.bib'))} > main.bbl`,
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  await fs.writeFile(path.join(ws, 'macros.tex'), '\\newcommand{\\foo}{v1}\n')
  await fs.writeFile(path.join(ws, 'refs.bib'), '@article{k1, title={Initial}}\n')
  await fs.writeFile(path.join(ws, 'plain.bst'), '% local plain bst fixture\n')
  await fs.writeFile(
    path.join(ws, 'main.tex'),
    '\\documentclass{article}\n\\input{macros.tex}\n\\begin{document}\n\\cite{k1}\n\\bibliography{refs}\n\\end{document}\n'
  )

  const env = { ...process.env, HOME: fakeHome }
  const c1 = runHelper<{
    ok: boolean
    produced: boolean
    usedPreamble: boolean
    preambleFresh: boolean
    preambleKey: string | null
    outDir: string
    steps: Array<{ tool: string; code: number }>
  }>(
    {
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: false,
      precompilePreamble: true,
      extraTexBinDir: binDir
    },
    env
  )
  assert.equal(c1.ok, true)
  assert.equal(c1.produced, true)
  assert.equal(c1.usedPreamble, true)
  assert.equal(c1.preambleFresh, true)
  assert.ok(c1.preambleKey)
  assert.equal(c1.steps.filter((s) => s.tool === 'bibtex').length, 1)
  assert.match(await fs.readFile(path.join(c1.outDir, 'main.bbl'), 'utf8'), /Initial/)

  // Unchanged second compile reuses both preamble format & bibtex fingerprint
  const c2 = runHelper<typeof c1>(
    {
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: false,
      precompilePreamble: true,
      extraTexBinDir: binDir
    },
    env
  )
  assert.equal(c2.preambleKey, c1.preambleKey)
  assert.equal(c2.preambleFresh, false)
  assert.equal(c2.steps.filter((s) => s.tool === 'bibtex').length, 0)

  // Editing refs.bib refreshes .bbl; editing macros.tex invalidates preambleKey
  await fs.writeFile(path.join(ws, 'refs.bib'), '@article{k1, title={UpdatedBib}}\n')
  await fs.writeFile(path.join(ws, 'macros.tex'), '\\newcommand{\\foo}{v2}\n')
  const c3 = runHelper<typeof c1>(
    {
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: false,
      precompilePreamble: true,
      extraTexBinDir: binDir
    },
    env
  )
  assert.notEqual(c3.preambleKey, c1.preambleKey)
  assert.equal(c3.preambleFresh, true)
  assert.equal(c3.steps.filter((s) => s.tool === 'bibtex').length, 1)
  assert.match(await fs.readFile(path.join(c3.outDir, 'main.bbl'), 'utf8'), /UpdatedBib/)
})

test('remote-helper.py reports pdfUnchanged=true on no-op latexmk compile and produced=false on failed compile', async () => {
  const ws = path.join(tmp, 'remote-noop-ws')
  const binDir = path.join(tmp, 'remote-noop-bin')
  const fakeHome = path.join(tmp, 'remote-noop-home')
  await fs.mkdir(ws, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })
  await fs.mkdir(fakeHome, { recursive: true })

  const failFlag = path.join(tmp, 'remote-latexmk-fail.flag')
  const fakePdflatex = path.join(binDir, 'pdflatex')
  await fs.writeFile(fakePdflatex, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

  const fakeLatexmk = path.join(binDir, 'latexmk')
  await fs.writeFile(
    fakeLatexmk,
    [
      '#!/bin/sh',
      'out="."',
      'for a in "$@"; do',
      '  case "$a" in',
      '    -outdir=*) out="${a#-outdir=}" ;;',
      '  esac',
      'done',
      `if [ -f ${JSON.stringify(failFlag)} ]; then`,
      '  printf "./main.tex:2: Undefined control sequence.\\nl.2 \\\\bad\\n" > "${out}/main.log"',
      '  exit 1',
      'fi',
      'if [ -f "${out}/main.pdf" ]; then',
      '  echo "Latexmk: All targets are up-to-date" > "${out}/main.log"',
      '  exit 0',
      'fi',
      'printf "%%PDF-1.4\\nhello\\n" > "${out}/main.pdf"',
      'echo "Output written on main.pdf." > "${out}/main.log"',
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  await fs.writeFile(path.join(ws, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n')
  const env = { ...process.env, HOME: fakeHome }

  const r1 = runHelper<{
    ok: boolean
    produced: boolean
    newlyProduced: boolean
    pdfUnchanged: boolean
    pdfSha256: string | null
    pdfB64: string | null
  }>(
    {
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: true,
      precompilePreamble: false,
      extraTexBinDir: binDir
    },
    env
  )
  assert.equal(r1.ok, true)
  assert.equal(r1.produced, true)
  assert.equal(r1.newlyProduced, true)
  assert.equal(r1.pdfUnchanged, false)
  assert.ok(r1.pdfSha256)
  assert.ok(r1.pdfB64)

  // Second unchanged compile with knownPdfSha256 skips pdfB64 and sets pdfUnchanged=true, produced=true
  const r2 = runHelper<typeof r1>(
    {
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: true,
      precompilePreamble: false,
      knownPdfSha256: r1.pdfSha256,
      extraTexBinDir: binDir
    },
    env
  )
  assert.equal(r2.ok, true)
  assert.equal(r2.produced, true)
  assert.equal(r2.newlyProduced, false)
  assert.equal(r2.pdfUnchanged, true)
  assert.equal(r2.pdfB64, null)

  // Failed second compile with stale PDF on disk must report produced=false
  await fs.writeFile(failFlag, '1')
  const r3 = runHelper<typeof r1>(
    {
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: true,
      precompilePreamble: false,
      knownPdfSha256: r1.pdfSha256,
      extraTexBinDir: binDir
    },
    env
  )
  assert.equal(r3.produced, false)
  assert.equal(r3.newlyProduced, false)
})

test('remote-helper.py _compute_bib_fingerprint covers recursive \\@input child .aux and .bst edits', async () => {
  const dir = path.join(tmp, 'bib-fp-dir')
  const outDir = path.join(dir, 'out')
  const subOut = path.join(outDir, 'sections')
  await fs.mkdir(subOut, { recursive: true })
  const fakeTool = path.join(dir, 'bibtex')
  await fs.writeFile(fakeTool, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

  await fs.writeFile(path.join(dir, 'refs.bib'), '@article{a, title={A}}\n')
  await fs.writeFile(path.join(dir, 'mybst.bst'), '% style v1\n')
  await fs.writeFile(path.join(outDir, 'main.aux'), '\\relax\n\\@input{sections/ch1.aux}\n')
  await fs.writeFile(
    path.join(subOut, 'ch1.aux'),
    '\\bibdata{refs}\n\\citation{a}\n\\bibstyle{mybst}\n'
  )

  const evalFp = (extraSetupPy = ''): string | null => {
    const py = [
      'import json',
      `p = ${JSON.stringify(helperPath)}`,
      'ns = {"__name__": "helper_mod"}',
      'exec(compile(open(p, "rb").read(), p, "exec"), ns)',
      extraSetupPy,
      `fp = ns["_compute_bib_fingerprint"]("bibtex", [${JSON.stringify(dir)}], ${JSON.stringify(outDir)}, "main", "", ${JSON.stringify(fakeTool)})`,
      'print(json.dumps(fp))'
    ].join('\n')
    const proc = spawnSync('python3', ['-B', '-c', py], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
    })
    assert.equal(proc.status, 0, proc.stderr)
    return JSON.parse(proc.stdout.trim()) as string | null
  }

  const fp1 = evalFp()
  assert.ok(typeof fp1 === 'string' && fp1.length === 64)

  // Child .aux citation change changes fingerprint
  await fs.writeFile(
    path.join(subOut, 'ch1.aux'),
    '\\bibdata{refs}\n\\citation{a}\n\\citation{b}\n\\bibstyle{mybst}\n'
  )
  const fp2 = evalFp()
  assert.notEqual(fp2, fp1)

  // .bst style file edit changes fingerprint
  await fs.writeFile(path.join(dir, 'mybst.bst'), '% style v2\n')
  const fp3 = evalFp()
  assert.notEqual(fp3, fp2)

  // Unsafe child aux path falls back to None
  await fs.writeFile(path.join(outDir, 'main.aux'), '\\relax\n\\@input{../escape.aux}\n')
  const fpUnsafe = evalFp()
  assert.equal(fpUnsafe, null)
})

test('remote-helper.py compile.lock serializes shared outDir+mainBase and review_tree_write serializes concurrent writes', async () => {
  const ws = path.join(tmp, 'lock-ws')
  const binDir = path.join(tmp, 'lock-bin')
  const fakeHome = path.join(tmp, 'lock-home')
  await fs.mkdir(ws, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })
  await fs.mkdir(fakeHome, { recursive: true })

  const traceLog = path.join(tmp, 'compile-lock-trace.log')
  const fakePdflatex = path.join(binDir, 'pdflatex')
  await fs.writeFile(
    fakePdflatex,
    [
      '#!/bin/sh',
      `echo "ENTER $$" >> ${JSON.stringify(traceLog)}`,
      'sleep 0.25',
      `echo "EXIT $$" >> ${JSON.stringify(traceLog)}`,
      'out="."',
      'for a in "$@"; do',
      '  case "$a" in',
      '    -output-directory=*) out="${a#-output-directory=}" ;;',
      '  esac',
      'done',
      'echo "Output written on main.pdf." > "${out}/main.log"',
      'printf "%%PDF-1.4\\n1\\n" > "${out}/main.pdf"',
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  await fs.writeFile(path.join(ws, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nA\n\\end{document}\n')
  await fs.writeFile(path.join(ws, 'main.ltx'), '\\documentclass{article}\n\\begin{document}\nB\n\\end{document}\n')

  const spawnHelperAsync = (req: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const child = spawn('python3', ['-B', helperPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, HOME: fakeHome, PYTHONDONTWRITEBYTECODE: '1' }
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (c: Buffer) => {
        stdout += c.toString('utf8')
      })
      child.stderr.on('data', (c: Buffer) => {
        stderr += c.toString('utf8')
      })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error(`exit ${code}: ${stderr}`))
        resolve(JSON.parse(stdout.trim()) as Record<string, unknown>)
      })
      child.stdin.end(JSON.stringify(req))
    })

  const [compA, compB] = await Promise.all([
    spawnHelperAsync({
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      outDirRel: 'shared-out',
      engine: 'pdflatex',
      useLatexmk: false,
      precompilePreamble: false,
      extraTexBinDir: binDir
    }),
    spawnHelperAsync({
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.ltx',
      outDirRel: 'shared-out',
      engine: 'pdflatex',
      useLatexmk: false,
      precompilePreamble: false,
      extraTexBinDir: binDir
    })
  ])
  assert.equal(compA.ok, true)
  assert.equal(compB.ok, true)

  const traceLines = (await fs.readFile(traceLog, 'utf8')).trim().split('\n')
  assert.equal(traceLines.length, 4)
  assert.ok(traceLines[0].startsWith('ENTER '))
  assert.ok(traceLines[1].startsWith('EXIT '))
  assert.ok(traceLines[2].startsWith('ENTER '))
  assert.ok(traceLines[3].startsWith('EXIT '))

  // review_tree_write cross-process lock: seed t_race.json, launch two concurrent expect writes -> 1 wins, 1 conflicts
  const seed = runHelper<{ ok: boolean }>({
    op: 'review_tree_write',
    workspaceRoot: ws,
    writes: [{ rel: '.lumen-review/threads/t_race.json', text: '{"schema":2,"v":0}\n' }],
    deletes: []
  }, { ...process.env, HOME: fakeHome })
  assert.equal(seed.ok, true)

  const readBefore = runHelper<{ files: Array<{ rel: string; sha256: string }> }>({
    op: 'review_tree_read',
    workspaceRoot: ws
  }, { ...process.env, HOME: fakeHome })
  const initialSha = readBefore.files.find((f) => f.rel === '.lumen-review/threads/t_race.json')!.sha256

  const [wA, wB] = await Promise.all([
    spawnHelperAsync({
      op: 'review_tree_write',
      workspaceRoot: ws,
      writes: [{ rel: '.lumen-review/threads/t_race.json', text: '{"schema":2,"v":1}\n' }],
      deletes: [],
      expect: { '.lumen-review/threads/t_race.json': initialSha }
    }),
    spawnHelperAsync({
      op: 'review_tree_write',
      workspaceRoot: ws,
      writes: [{ rel: '.lumen-review/threads/t_race.json', text: '{"schema":2,"v":2}\n' }],
      deletes: [],
      expect: { '.lumen-review/threads/t_race.json': initialSha }
    })
  ])
  const okCount = [wA, wB].filter((w) => w.ok === true && (w.conflicts as string[]).length === 0).length
  const conflictCount = [wA, wB].filter((w) => (w.conflicts as string[]).includes('.lumen-review/threads/t_race.json')).length
  assert.equal(okCount, 1)
  assert.equal(conflictCount, 1)
})

test('remote-helper.py Round 3 regressions: preamble latexmk -g, stale-viewer pdfUnchanged, dual staging+output lock, child-aux bibdata, and unresolved bib/bst', async () => {
  const ws = path.join(tmp, 'r3-remote-ws')
  const binDir = path.join(tmp, 'r3-remote-bin')
  const fakeHome = path.join(tmp, 'r3-remote-home')
  await fs.mkdir(ws, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })
  await fs.mkdir(fakeHome, { recursive: true })

  // 1. Remote latexmk + precompilePreamble: editing macros.tex forces -g and rebuilds PDF; stale knownPdfSha256 returns pdfUnchanged=false + pdfB64
  const fakeKpse = path.join(binDir, 'kpsewhich')
  await fs.writeFile(fakeKpse, '#!/bin/sh\necho /usr/share/texmf/mylatexformat.ltx\n', { mode: 0o755 })
  const fakePdflatex = path.join(binDir, 'pdflatex')
  await fs.writeFile(
    fakePdflatex,
    [
      '#!/bin/sh',
      'job=""; out="."',
      'for a in "$@"; do',
      '  case "$a" in',
      '    -jobname=*) job="${a#-jobname=}" ;;',
      '    -output-directory=*) out="${a#-output-directory=}" ;;',
      '  esac',
      'done',
      'echo "fmt" > "${out}/${job}.fmt"',
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )
  const fakeLatexmk = path.join(binDir, 'latexmk')
  await fs.writeFile(
    fakeLatexmk,
    [
      '#!/bin/sh',
      'out="."; has_g=0',
      'for a in "$@"; do',
      '  case "$a" in',
      '    -outdir=*) out="${a#-outdir=}" ;;',
      '    -g) has_g=1 ;;',
      '  esac',
      'done',
      'if [ "$has_g" = "1" ] || [ ! -f "${out}/main.pdf" ]; then',
      '  printf "%%PDF-1.4\\n%s\\n" "$(cat macros.tex)" > "${out}/main.pdf"',
      '  echo "Output written on main.pdf." > "${out}/main.log"',
      'else',
      '  echo "Latexmk: All targets are up-to-date" > "${out}/main.log"',
      'fi',
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  await fs.writeFile(path.join(ws, 'macros.tex'), 'RVONE\n')
  await fs.writeFile(
    path.join(ws, 'main.tex'),
    '\\documentclass{article}\n\\input{macros}\n\\begin{document}\nHi\n\\end{document}\n'
  )
  const env = { ...process.env, HOME: fakeHome }

  const r1 = runHelper<{
    ok: boolean
    produced: boolean
    pdfUnchanged: boolean
    pdfSha256: string | null
    pdfB64: string | null
    preambleKey: string | null
  }>(
    {
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: true,
      precompilePreamble: true,
      extraTexBinDir: binDir
    },
    env
  )
  assert.equal(r1.ok, true)
  assert.equal(r1.produced, true)
  assert.equal(r1.pdfUnchanged, false)
  assert.ok(r1.pdfB64)
  assert.match(Buffer.from(r1.pdfB64!, 'base64').toString('utf8'), /RVONE/)

  // Stale viewer (wrong knownPdfSha256) on no-op reuse MUST return pdfUnchanged=false AND ship pdfB64
  const rStale = runHelper<typeof r1>(
    {
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: true,
      precompilePreamble: true,
      knownPdfSha256: 'a'.repeat(64),
      extraTexBinDir: binDir
    },
    env
  )
  assert.equal(rStale.produced, true)
  assert.equal(rStale.pdfUnchanged, false)
  assert.ok(rStale.pdfB64)
  assert.equal(rStale.pdfSha256, r1.pdfSha256)

  // Missing knownPdfSha256 (fresh viewer) on no-op reuse MUST ALSO return pdfUnchanged=false AND ship pdfB64
  const rNullKnown = runHelper<typeof r1>(
    {
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: true,
      precompilePreamble: true,
      extraTexBinDir: binDir
    },
    env
  )
  assert.equal(rNullKnown.produced, true)
  assert.equal(rNullKnown.pdfUnchanged, false)
  assert.ok(rNullKnown.pdfB64)

  // Matching knownPdfSha256 on no-op reuse skips transfer and sets pdfUnchanged=true
  const rSame = runHelper<typeof r1>(
    {
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: true,
      precompilePreamble: true,
      knownPdfSha256: r1.pdfSha256,
      extraTexBinDir: binDir
    },
    env
  )
  assert.equal(rSame.produced, true)
  assert.equal(rSame.pdfUnchanged, true)
  assert.equal(rSame.pdfB64, null)

  // Edit macros.tex -> new preamble formatName -> compile_meta_key changes -> latexmk runs with -g -> PDF updates to RVTWO
  await fs.writeFile(path.join(ws, 'macros.tex'), 'RVTWO\n')
  const r2 = runHelper<typeof r1>(
    {
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: true,
      precompilePreamble: true,
      knownPdfSha256: r1.pdfSha256,
      extraTexBinDir: binDir
    },
    env
  )
  assert.equal(r2.produced, true)
  assert.equal(r2.pdfUnchanged, false)
  assert.notEqual(r2.preambleKey, r1.preambleKey)
  assert.match(Buffer.from(r2.pdfB64!, 'base64').toString('utf8'), /RVTWO/)

  // 2. Dual lock: same main.tex compiling concurrently into TWO different outDirRels with differing overlays serializes cleanly
  const dualBin = path.join(tmp, 'r3-dual-bin')
  await fs.mkdir(dualBin, { recursive: true })
  const dualTrace = path.join(tmp, 'r3-dual-trace.log')
  const dualPdf = path.join(dualBin, 'pdflatex')
  await fs.writeFile(
    dualPdf,
    [
      '#!/bin/sh',
      `echo "ENTER $$" >> ${JSON.stringify(dualTrace)}`,
      'out="."',
      'for a in "$@"; do',
      '  case "$a" in',
      '    -output-directory=*) out="${a#-output-directory=}" ;;',
      '  esac',
      'done',
      'sleep 0.2',
      'body=$(cat main.tex)',
      'printf "%%PDF-1.4\\n%s\\n" "$body" > "${out}/main.pdf"',
      'echo "Output written on main.pdf." > "${out}/main.log"',
      `echo "EXIT $$" >> ${JSON.stringify(dualTrace)}`,
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  const spawnHelperAsync = (req: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const child = spawn('python3', ['-B', helperPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, HOME: fakeHome, PYTHONDONTWRITEBYTECODE: '1' }
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (c: Buffer) => {
        stdout += c.toString('utf8')
      })
      child.stderr.on('data', (c: Buffer) => {
        stderr += c.toString('utf8')
      })
      child.on('error', reject)
      child.on('close', (code) => {
        if (code !== 0) return reject(new Error(`exit ${code}: ${stderr}`))
        resolve(JSON.parse(stdout.trim()) as Record<string, unknown>)
      })
      child.stdin.end(JSON.stringify(req))
    })

  const [dA, dB] = await Promise.all([
    spawnHelperAsync({
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      outDirRel: 'out-a',
      engine: 'pdflatex',
      useLatexmk: false,
      precompilePreamble: false,
      extraTexBinDir: dualBin,
      overlays: [{ rel: 'main.tex', contentB64: Buffer.from('OVERLAY_ALPHA', 'utf8').toString('base64') }]
    }),
    spawnHelperAsync({
      op: 'compile',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      outDirRel: 'out-b',
      engine: 'pdflatex',
      useLatexmk: false,
      precompilePreamble: false,
      extraTexBinDir: dualBin,
      overlays: [{ rel: 'main.tex', contentB64: Buffer.from('OVERLAY_BETA', 'utf8').toString('base64') }]
    })
  ])
  assert.equal(dA.ok, true)
  assert.equal(dB.ok, true)
  assert.match(Buffer.from(String(dA.pdfB64), 'base64').toString('utf8'), /OVERLAY_ALPHA/)
  assert.match(Buffer.from(String(dB.pdfB64), 'base64').toString('utf8'), /OVERLAY_BETA/)
  const dualLines = (await fs.readFile(dualTrace, 'utf8')).trim().split('\n')
  assert.equal(dualLines.length, 4)
  assert.ok(dualLines[0].startsWith('ENTER '))
  assert.ok(dualLines[1].startsWith('EXIT '))
  assert.ok(dualLines[2].startsWith('ENTER '))
  assert.ok(dualLines[3].startsWith('EXIT '))

  // 3. Remote child-aux \bibdata dispatch + unresolved required .bib/.bst returns None (conservatively reruns bibtex)
  const childWs = path.join(tmp, 'r3-child-bib-ws')
  const childBin = path.join(tmp, 'r3-child-bib-bin')
  await fs.mkdir(path.join(childWs, 'sections'), { recursive: true })
  await fs.mkdir(childBin, { recursive: true })
  await fs.writeFile(path.join(childWs, 'main.tex'), '\\documentclass{article}\\begin{document}\\include{sections/ch1}\\end{document}\n')
  await fs.writeFile(path.join(childWs, 'sections', 'ch1.tex'), 'Hi \\cite{c1}\n')
  await fs.writeFile(path.join(childWs, 'refs.bib'), '@article{c1, title={ChildBib}}\n')

  const childPdf = path.join(childBin, 'pdflatex')
  await fs.writeFile(
    childPdf,
    [
      '#!/bin/sh',
      'out="."',
      'for a in "$@"; do',
      '  case "$a" in',
      '    -output-directory=*) out="${a#-output-directory=}" ;;',
      '  esac',
      'done',
      'mkdir -p "${out}/sections"',
      'printf "%s\\n" "\\relax" "\\@input{sections/ch1.aux}" > "${out}/main.aux"',
      'printf "%s\\n" "\\bibdata{refs}" "\\citation{c1}" "\\bibstyle{external_missing_bst}" > "${out}/sections/ch1.aux"',
      'echo "Output written on main.pdf." > "${out}/main.log"',
      'printf "%%PDF-1.4\\n1\\n" > "${out}/main.pdf"',
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )
  const childBib = path.join(childBin, 'bibtex')
  await fs.writeFile(childBib, '#!/bin/sh\necho "child-bbl" > main.bbl\nexit 0\n', { mode: 0o755 })

  const cb1 = runHelper<{ ok: boolean; steps: Array<{ tool: string; code: number }> }>(
    {
      op: 'compile',
      workspaceRoot: childWs,
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: false,
      precompilePreamble: false,
      extraTexBinDir: childBin
    },
    env
  )
  // Unresolved external_missing_bst must conservatively rerun bibtex on second compile too
  const cb2 = runHelper<typeof cb1>(
    {
      op: 'compile',
      workspaceRoot: childWs,
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: false,
      precompilePreamble: false,
      extraTexBinDir: childBin
    },
    env
  )
  assert.equal(cb1.steps.filter((s) => s.tool === 'bibtex').length, 1)
  assert.equal(cb2.steps.filter((s) => s.tool === 'bibtex').length, 1)
})

test('remote-helper.py Round 4 regression: Biber fingerprint discovers outDir/.biber.conf, ~/Library/biber/biber.conf, kpsewhich biber.conf, and fails closed without kpsewhich', async () => {
  const dir = path.join(tmp, 'r4-remote-biber-dir')
  const outDir = path.join(dir, 'out')
  const fakeHome = path.join(tmp, 'r4-remote-biber-home')
  const texmfDir = path.join(tmp, 'r4-remote-biber-texmf')
  await fs.mkdir(outDir, { recursive: true })
  await fs.mkdir(path.join(fakeHome, 'Library', 'biber'), { recursive: true })
  await fs.mkdir(texmfDir, { recursive: true })

  const fakeBiber = path.join(dir, 'biber')
  await fs.writeFile(fakeBiber, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const fakeKpse = path.join(dir, 'kpsewhich')
  await fs.writeFile(
    fakeKpse,
    [
      '#!/bin/sh',
      'name=""',
      'for a in "$@"; do name="$a"; done',
      `cand=${JSON.stringify(texmfDir)}/"$name"`,
      'if [ -f "$cand" ]; then echo "$cand"; exit 0; fi',
      'exit 1'
    ].join('\n'),
    { mode: 0o755 }
  )
  await fs.writeFile(path.join(dir, 'refs.bib'), '@article{b1, title={B}}\n')
  await fs.writeFile(path.join(dir, 'mystyle.bbx'), '% bbx\n')
  await fs.writeFile(
    path.join(outDir, 'main.bcf'),
    '<bcf:controlfile><bcf:bibstyle>mystyle</bcf:bibstyle><bcf:datasource type="file">refs.bib</bcf:datasource></bcf:controlfile>'
  )

  const evalBiberFp = (kpse: string | null): string | null => {
    const py = [
      'import json, os',
      `p = ${JSON.stringify(helperPath)}`,
      'ns = {"__name__": "helper_mod"}',
      'exec(compile(open(p, "rb").read(), p, "exec"), ns)',
      `env = dict(os.environ); env["HOME"] = ${JSON.stringify(fakeHome)}`,
      `fp = ns["_compute_bib_fingerprint"]("biber", [${JSON.stringify(dir)}], ${JSON.stringify(outDir)}, "main", "", ${JSON.stringify(fakeBiber)}, kpsewhich_cmd=${kpse === null ? 'None' : JSON.stringify(kpse)}, env=env, cwd_dir=${JSON.stringify(dir)})`,
      'print(json.dumps(fp))'
    ].join('\n')
    const proc = spawnSync('python3', ['-B', '-c', py], {
      encoding: 'utf8',
      env: { ...process.env, HOME: fakeHome, PYTHONDONTWRITEBYTECODE: '1' }
    })
    assert.equal(proc.status, 0, proc.stderr)
    return JSON.parse(proc.stdout.trim()) as string | null
  }

  // Without kpsewhich -> None (fail closed)
  assert.equal(evalBiberFp(null), null)

  // With kpsewhich -> valid deterministic fingerprint
  const fp0 = evalBiberFp(fakeKpse)
  assert.ok(typeof fp0 === 'string' && fp0.length === 64)
  assert.equal(evalBiberFp(fakeKpse), fp0)

  // Editing ~/Library/biber/biber.conf changes fingerprint
  await fs.writeFile(path.join(fakeHome, 'Library', 'biber', 'biber.conf'), '<config>mac1</config>\n')
  const fpMac1 = evalBiberFp(fakeKpse)
  assert.ok(fpMac1 && fpMac1 !== fp0)
  await fs.writeFile(path.join(fakeHome, 'Library', 'biber', 'biber.conf'), '<config>mac2</config>\n')
  const fpMac2 = evalBiberFp(fakeKpse)
  assert.ok(fpMac2 && fpMac2 !== fpMac1)

  // Editing outDir/.biber.conf changes fingerprint
  await fs.writeFile(path.join(outDir, '.biber.conf'), '<config>out1</config>\n')
  const fpOut = evalBiberFp(fakeKpse)
  assert.ok(fpOut && fpOut !== fpMac2)

  // Editing kpsewhich-resolved biber.conf changes fingerprint
  await fs.writeFile(path.join(texmfDir, 'biber.conf'), '<config>texmf1</config>\n')
  const fpKpse1 = evalBiberFp(fakeKpse)
  assert.ok(fpKpse1 && fpKpse1 !== fpOut)
  await fs.writeFile(path.join(texmfDir, 'biber.conf'), '<config>texmf2</config>\n')
  const fpKpse2 = evalBiberFp(fakeKpse)
  assert.ok(fpKpse2 && fpKpse2 !== fpKpse1)

  // latexmk_rc_args emits -norc unconditionally when trust_project_rc=False (even with no on-disk latexmkrc)
  const rcCheckPy = [
    'import json',
    `p = ${JSON.stringify(helperPath)}`,
    'ns = {"__name__": "helper_mod"}',
    'exec(compile(open(p, "rb").read(), p, "exec"), ns)',
    `print(json.dumps({"untrusted": ns["latexmk_rc_args"](${JSON.stringify(dir)}, False), "trusted": ns["latexmk_rc_args"](${JSON.stringify(dir)}, True)}))`
  ].join('\n')
  const rcProc = spawnSync('python3', ['-B', '-c', rcCheckPy], {
    encoding: 'utf8',
    env: { ...process.env, HOME: fakeHome, PYTHONDONTWRITEBYTECODE: '1' }
  })
  assert.equal(rcProc.status, 0, rcProc.stderr)
  const rcOut = JSON.parse(rcProc.stdout.trim()) as { untrusted: string[]; trusted: string[] }
  assert.equal(rcOut.untrusted[0], '-norc')
  assert.deepEqual(rcOut.trusted, [])
})

test('remote-helper.py list_files dirs + create_folder/create_file/move_entry/delete_entry enforce security invariants', async () => {
  const ws = path.join(tmp, 'remote-explorer-ws')
  const outside = path.join(tmp, 'remote-explorer-outside')
  await fs.mkdir(path.join(ws, '.git'), { recursive: true })
  await fs.mkdir(path.join(ws, '.lumen-review'), { recursive: true })
  await fs.mkdir(path.join(ws, 'empty_folder'), { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  const outsideFile = path.join(outside, 'keep.txt')
  await fs.writeFile(outsideFile, 'remote keep')
  await fs.writeFile(path.join(ws, 'main.tex'), '\\documentclass{article}\n')
  await fs.symlink(path.join(ws, '.git'), path.join(ws, 'git_alias'))
  await fs.symlink(outside, path.join(ws, 'outside_dir_link'))
  await fs.symlink(outsideFile, path.join(ws, 'outside_file_link'))

  const listed = runHelper<{ ok: boolean; files: Array<{ rel: string }>; dirs: string[] }>({
    op: 'list_files',
    workspaceRoot: ws
  })
  assert.equal(listed.ok, true)
  assert.ok(listed.dirs.includes('empty_folder'))
  assert.ok(!listed.dirs.includes('git_alias'))
  assert.ok(!listed.dirs.includes('outside_dir_link'))

  const mkDir = runHelper<{ ok: boolean; rel?: string }>({
    op: 'create_folder',
    workspaceRoot: ws,
    rel: 'chapters/part1'
  })
  assert.equal(mkDir.ok, true)
  assert.equal(mkDir.rel, 'chapters/part1')

  const mkFile = runHelper<{ ok: boolean; rel?: string; error?: string }>({
    op: 'create_file',
    workspaceRoot: ws,
    rel: 'chapters/part1/sec.tex',
    text: '\\section{One}\n'
  })
  assert.equal(mkFile.ok, true)

  const dupFile = runHelper<{ ok: boolean; error?: string }>({
    op: 'create_file',
    workspaceRoot: ws,
    rel: 'chapters/part1/sec.tex',
    text: 'clobber'
  })
  assert.equal(dupFile.ok, false)
  assert.equal(dupFile.error, 'already_exists')

  // Symlinked ancestor into .git must be rejected without creating folders
  const badGitDir = runHelper<{ ok: boolean; error?: string }>({
    op: 'create_folder',
    workspaceRoot: ws,
    rel: 'git_alias/injected'
  })
  assert.equal(badGitDir.ok, false)
  assert.equal(badGitDir.error, 'path_traversal_rejected')
  assert.equal(await fs.lstat(path.join(ws, '.git', 'injected')).catch(() => null), null)

  // Move file + reject self-move (direct and via symlink alias) + reject moving symlinks + reject no-clobber
  const mv = runHelper<{ ok: boolean; kind?: string }>({
    op: 'move_entry',
    workspaceRoot: ws,
    fromRel: 'chapters/part1/sec.tex',
    toRel: 'chapters/sec.tex'
  })
  assert.equal(mv.ok, true)
  assert.equal(mv.kind, 'file')

  await fs.symlink(path.join(ws, 'chapters'), path.join(ws, 'chap_alias'))
  const badAliasSelf = runHelper<{ ok: boolean; error?: string }>({
    op: 'move_entry',
    workspaceRoot: ws,
    fromRel: 'chapters',
    toRel: 'chap_alias/sub'
  })
  assert.equal(badAliasSelf.ok, false)
  assert.equal(badAliasSelf.error, 'invalid_move_target')

  const badLinkMove = runHelper<{ ok: boolean; error?: string }>({
    op: 'move_entry',
    workspaceRoot: ws,
    fromRel: 'chap_alias',
    toRel: 'moved_alias'
  })
  assert.equal(badLinkMove.ok, false)
  assert.equal(badLinkMove.error, 'path_traversal_rejected')

  const badClobber = runHelper<{ ok: boolean; error?: string }>({
    op: 'move_entry',
    workspaceRoot: ws,
    fromRel: 'chapters/sec.tex',
    toRel: 'main.tex'
  })
  assert.equal(badClobber.ok, false)
  assert.equal(badClobber.error, 'already_exists')

  // Delete non-empty dir fails unless recursive, symlink unlink preserves external file, .git rejected
  const delNonEmpty = runHelper<{ ok: boolean; error?: string }>({
    op: 'delete_entry',
    workspaceRoot: ws,
    rel: 'chapters',
    recursive: false
  })
  assert.equal(delNonEmpty.ok, false)
  assert.equal(delNonEmpty.error, 'dir_not_empty')

  const delLink = runHelper<{ ok: boolean }>({
    op: 'delete_entry',
    workspaceRoot: ws,
    rel: 'outside_file_link',
    recursive: true
  })
  assert.equal(delLink.ok, true)
  assert.equal(await fs.readFile(outsideFile, 'utf8'), 'remote keep')

  const delGit = runHelper<{ ok: boolean; error?: string }>({
    op: 'delete_entry',
    workspaceRoot: ws,
    rel: '.git',
    recursive: true
  })
  assert.equal(delGit.ok, false)
  assert.equal(delGit.error, 'path_traversal_rejected')

  const delRec = runHelper<{ ok: boolean; kind?: string }>({
    op: 'delete_entry',
    workspaceRoot: ws,
    rel: 'chapters',
    recursive: true
  })
  assert.equal(delRec.ok, true)
  assert.equal(delRec.kind, 'dir')
  assert.equal(await fs.lstat(path.join(ws, 'chapters')).catch(() => null), null)

  // R8 regressions: atomic no-clobber against empty dir, case-only rename, and canonical active-root protection
  await fs.mkdir(path.join(ws, 'dir_a'), { recursive: true })
  await fs.mkdir(path.join(ws, 'dir_empty_dst'), { recursive: true })
  await fs.writeFile(path.join(ws, 'dir_a', 'inside.tex'), 'ok\n')
  const clobberEmptyDir = runHelper<{ ok: boolean; error?: string }>({
    op: 'move_entry',
    workspaceRoot: ws,
    fromRel: 'dir_a',
    toRel: 'dir_empty_dst'
  })
  assert.equal(clobberEmptyDir.ok, false)
  assert.equal(clobberEmptyDir.error, 'already_exists')
  assert.equal(await fs.readFile(path.join(ws, 'dir_a', 'inside.tex'), 'utf8'), 'ok\n')

  await fs.writeFile(path.join(ws, 'RemoteCase.tex'), 'case-body\n')
  const caseMv = runHelper<{ ok: boolean; toRel?: string }>({
    op: 'move_entry',
    workspaceRoot: ws,
    fromRel: 'RemoteCase.tex',
    toRel: 'remotecase.tex'
  })
  assert.equal(caseMv.ok, true)
  assert.equal(await fs.readFile(path.join(ws, 'remotecase.tex'), 'utf8'), 'case-body\n')
  const remoteEntries = await fs.readdir(ws)
  assert.ok(remoteEntries.includes('remotecase.tex'))
  assert.ok(!remoteEntries.includes('RemoteCase.tex'))

  await fs.mkdir(path.join(ws, 'active_dir'), { recursive: true })
  await fs.writeFile(path.join(ws, 'active_dir', 'root.tex'), '\\documentclass{article}\n')
  await fs.symlink(path.join(ws, 'active_dir'), path.join(ws, 'active_alias'))
  const protMoveAlias = runHelper<{ ok: boolean; error?: string }>({
    op: 'move_entry',
    workspaceRoot: ws,
    fromRel: 'active_alias/root.tex',
    toRel: 'moved_root.tex',
    protectedRels: ['active_dir/root.tex']
  })
  assert.equal(protMoveAlias.ok, false)
  assert.equal(protMoveAlias.error, 'active_document_protected')

  const protDelParent = runHelper<{ ok: boolean; error?: string }>({
    op: 'delete_entry',
    workspaceRoot: ws,
    rel: 'active_dir',
    recursive: true,
    protectedRels: ['active_dir/root.tex']
  })
  assert.equal(protDelParent.ok, false)
  assert.equal(protDelParent.error, 'active_document_protected')
  assert.equal(await fs.readFile(path.join(ws, 'active_dir', 'root.tex'), 'utf8'), '\\documentclass{article}\n')

  // Direct test of atomic _move_no_clobber_posix against competing file and competing empty dir
  await fs.writeFile(path.join(ws, 'atomic_src.tex'), 'src')
  await fs.writeFile(path.join(ws, 'atomic_dst.tex'), 'winner')
  const atomicPy = [
    'import json',
    `p = ${JSON.stringify(helperPath)}`,
    'ns = {"__name__": "helper_mod"}',
    'exec(compile(open(p, "rb").read(), p, "exec"), ns)',
    `r_file = ns["_move_no_clobber_posix"](${JSON.stringify(path.join(ws, 'atomic_src.tex'))}, ${JSON.stringify(path.join(ws, 'atomic_dst.tex'))}, False)`,
    `r_dir = ns["_move_no_clobber_posix"](${JSON.stringify(path.join(ws, 'dir_a'))}, ${JSON.stringify(path.join(ws, 'dir_empty_dst'))}, True)`,
    'print(json.dumps({"file": r_file, "dir": r_dir}))'
  ].join('\n')
  const atomicProc = spawnSync('python3', ['-B', '-c', atomicPy], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
  })
  assert.equal(atomicProc.status, 0, atomicProc.stderr)
  const atomicRes = JSON.parse(atomicProc.stdout.trim()) as { file: string | null; dir: string | null }
  assert.equal(atomicRes.file, 'already_exists')
  assert.equal(atomicRes.dir, 'already_exists')
  assert.equal(await fs.readFile(path.join(ws, 'atomic_dst.tex'), 'utf8'), 'winner')

  // Directory move fails closed when native kernel no-replace syscall is unavailable (never creates empty dir / replaces children)
  const unsupportedDst = path.join(ws, 'unsupported_dir_dst')
  const failClosedPy = [
    'import json',
    `p = ${JSON.stringify(helperPath)}`,
    'ns = {"__name__": "helper_mod"}',
    'exec(compile(open(p, "rb").read(), p, "exec"), ns)',
    'ns["_try_native_atomic_move_noreplace"] = lambda a, b: None',
    `res = ns["_move_no_clobber_posix"](${JSON.stringify(path.join(ws, 'dir_a'))}, ${JSON.stringify(unsupportedDst)}, True)`,
    'print(json.dumps({"res": res}))'
  ].join('\n')
  const failClosedProc = spawnSync('python3', ['-B', '-c', failClosedPy], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
  })
  assert.equal(failClosedProc.status, 0, failClosedProc.stderr)
  assert.equal((JSON.parse(failClosedProc.stdout.trim()) as { res: string }).res, 'atomic_move_unsupported')
  assert.equal(await fs.lstat(unsupportedDst).catch(() => null), null)
  assert.equal(await fs.readFile(path.join(ws, 'dir_a', 'inside.tex'), 'utf8'), 'ok\n')
})

test('Milestone 4: remote-helper.py parity for engine, root, scan, security, review CAS, and git_remote_set', async () => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-m4-helper-'))
  try {
    await fs.mkdir(path.join(ws, 'chapters'), { recursive: true })
    await fs.writeFile(
      path.join(ws, 'main.tex'),
      [
        '% !TeX program = pdflatex-dev',
        '\\documentclass[final]{iclr2025_conference}',
        '\\usepackage{luaotfload}',
        '\\author{Alice Smith\\thanks{Equal contribution\\footnote{Note}}\\And Bob Jones\\AND alice smith}',
        '\\begin{document}',
        '\\section{Intro}',
        'Hello world.',
        '\\acks{We thank reviewers.}',
        '\\end{document}'
      ].join('\n')
    )
    await fs.writeFile(path.join(ws, 'chapters', 'ch1.tex'), '% !TeX root = "../main"\n\\section{Ch1}\n')
    await fs.writeFile(path.join(ws, '.env'), 'SECRET=123\n')
    await fs.writeFile(path.join(ws, 'nul.tex'), Buffer.from([0x61, 0x00, 0x62]))

    // op_resolve_root strips quotes and falls back to .tex
    const rootRes = runHelper<{ ok: boolean; rootRel: string; realWs?: string }>({
      op: 'resolve_root',
      workspaceRoot: ws,
      fileRel: 'chapters/ch1.tex'
    })
    assert.equal(rootRes.ok, true)
    assert.equal(rootRes.rootRel, 'main.tex')

    // luaotfload routes to lualatex (not xelatex), while -dev magic normalizes engine
    const engRes = runHelper<{ ok: boolean; engine: string }>({
      op: 'choose_engine',
      workspaceRoot: ws,
      rootRel: 'main.tex',
      setting: 'auto'
    })
    assert.equal(engRes.engine, 'pdflatex')

    await fs.writeFile(
      path.join(ws, 'lua_only.tex'),
      '\\documentclass{article}\n\\usepackage{luaotfload}\n\\begin{document}Hi\\end{document}\n'
    )
    const luaEngRes = runHelper<{ ok: boolean; engine: string }>({
      op: 'choose_engine',
      workspaceRoot: ws,
      rootRel: 'lua_only.tex',
      setting: 'auto'
    })
    assert.equal(luaEngRes.engine, 'lualatex')

    // op_read_tex NUL guard
    const nulRead = runHelper<{ ok: boolean; error?: string }>({
      op: 'read_tex',
      workspaceRoot: ws,
      rel: 'nul.tex'
    })
    assert.equal(nulRead.ok, false)
    assert.equal(nulRead.error, 'binary_file_rejected')

    // op_stat_inputs sensitive filter
    const statRes = runHelper<{ ok: boolean; stats: Record<string, unknown> }>({
      op: 'stat_inputs',
      workspaceRoot: ws,
      relPaths: ['main.tex', '.env']
    })
    assert.equal(statRes.ok, true)
    assert.ok(statRes.stats['main.tex'])
    assert.equal(statRes.stats['.env'], null)

    // op_write_binary protected path guard
    const binGuard = runHelper<{ ok: boolean; error?: string }>({
      op: 'write_binary',
      workspaceRoot: ws,
      relDir: '.git',
      stem: 'hack',
      ext: 'png',
      dataB64: Buffer.from('png').toString('base64')
    })
    assert.equal(binGuard.ok, false)
    assert.equal(binGuard.error, 'path_traversal_rejected')

    // op_scan_project unified venues, \And/\AND, multiline nested brace, case-insensitive dedup, \acks
    const scanRes = runHelper<{
      ok: boolean
      project: { authorNames: string[]; hasThanks: boolean; venueBudget?: { venue: string } | null }
    }>({
      op: 'scan_project',
      workspaceRoot: ws,
      mainTexRel: 'main.tex',
      outDirRel: 'out'
    })
    assert.equal(scanRes.ok, true)
    assert.equal(scanRes.project.hasThanks, true)
    assert.equal(scanRes.project.venueBudget?.venue, 'ICLR')
    assert.deepEqual(scanRes.project.authorNames, ['Alice Smith', 'Bob Jones'])

    // Allowlist SVG sanitizer & validate_remote_name & atomic CAS review_tree_write check via Python
    const pyCode = [
      'import json',
      `p = ${JSON.stringify(helperPath)}`,
      'ns = {"__name__": "test_mod"}',
      'exec(compile(open(p, "rb").read(), p, "exec"), ns)',
      'dirty = \'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><script>alert(1)</script><foreignObject><b>x</b></foreignObject><path d="M0 0" onclick="evil()"/></svg>\'',
      'clean = ns["sanitize_svg_basic"](dirty)',
      'assert "<script" not in clean and "foreignObject" not in clean and "onclick" not in clean and "<path" in clean, clean',
      'for bad in (".", "..", "-origin"):',
      '  try:',
      '    ns["validate_remote_name"](bad)',
      '    raise AssertionError(f"Expected ValueError for {bad}")',
      '  except ValueError:',
      '    pass',
      'print("OK")'
    ].join('\n')
    const pyCheck = spawnSync('python3', ['-B', '-c', pyCode], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
    })
    assert.equal(pyCheck.status, 0, pyCheck.stderr)
    assert.equal(pyCheck.stdout.trim(), 'OK')

    // Atomic review_tree_write pre-CAS leaves disk clean on conflict
    const casFail = runHelper<{ ok: boolean; conflicts: string[] }>({
      op: 'review_tree_write',
      workspaceRoot: ws,
      writes: [
        { rel: '.lumen-review/threads/t1.json', text: '{"schema":2}' },
        { rel: '.lumen-review/threads/t2.json', text: '{"schema":2}' }
      ],
      expect: { '.lumen-review/threads/t2.json': 'deadbeef' }
    })
    assert.equal(casFail.ok, false)
    assert.deepEqual(casFail.conflicts, ['.lumen-review/threads/t2.json'])
    assert.equal(await fs.lstat(path.join(ws, '.lumen-review/threads/t1.json')).catch(() => null), null)
  } finally {
    await fs.rm(ws, { recursive: true, force: true })
  }
})

test('Cycle 2 fixes: remote-helper.py read_out_bbl, rawBytes .pdf/.eps/.tiff, parity checks, subfolder preamble overlay, and atomic preamble fallback baseline', async () => {
  const ws = path.join(tmp, 'cycle2-helper-ws')
  const binDir = path.join(tmp, 'cycle2-helper-bin')
  const fakeHome = path.join(tmp, 'cycle2-helper-home')
  const outside = path.join(tmp, 'cycle2-outside')
  await fs.mkdir(path.join(ws, 'paper'), { recursive: true })
  await fs.mkdir(path.join(ws, 'shared'), { recursive: true })
  await fs.mkdir(path.join(ws, 'figs'), { recursive: true })
  await fs.mkdir(path.join(ws, 'build'), { recursive: true })
  await fs.mkdir(binDir, { recursive: true })
  await fs.mkdir(fakeHome, { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  execFileSync('git', ['init', ws], { stdio: 'ignore' })

  const env = { ...process.env, HOME: fakeHome }

  // 1. op_read_binary rawBytes=true for .pdf, .eps, .tiff while preserving rawBytes=false behavior for .pdf
  const pdfFixture = Buffer.from('%PDF-1.4\n%figure\n')
  const epsFixture = Buffer.from('%!PS-Adobe-3.0 EPSF-3.0\n%%EOF\n')
  const tiffFixture = Buffer.from([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00])
  await fs.writeFile(path.join(ws, 'figs', 'vec.pdf'), pdfFixture)
  await fs.writeFile(path.join(ws, 'figs', 'plot.eps'), epsFixture)
  await fs.writeFile(path.join(ws, 'figs', 'scan.tiff'), tiffFixture)

  const pdfPreviewOff = runHelper<{ ok: boolean; found: boolean; data: string }>({
    op: 'read_binary',
    workspaceRoot: ws,
    texDirRel: '',
    ref: 'figs/vec.pdf',
    drawPdf: false
  }, env)
  assert.equal(pdfPreviewOff.found, true)
  assert.equal(pdfPreviewOff.data, '')

  const pdfRaw = runHelper<{ ok: boolean; found: boolean; mime: string; data: string; next: number | null }>({
    op: 'read_binary',
    workspaceRoot: ws,
    texDirRel: '',
    ref: 'figs/vec.pdf',
    drawPdf: false,
    rawBytes: true
  }, env)
  assert.equal(pdfRaw.found, true)
  assert.equal(pdfRaw.mime, 'application/pdf')
  assert.equal(Buffer.compare(Buffer.from(pdfRaw.data, 'base64'), pdfFixture), 0)

  const epsRaw = runHelper<{ ok: boolean; found: boolean; mime: string; data: string }>({
    op: 'read_binary',
    workspaceRoot: ws,
    texDirRel: '',
    ref: 'figs/plot.eps',
    drawPdf: false,
    rawBytes: true
  }, env)
  assert.equal(epsRaw.found, true)
  assert.equal(epsRaw.mime, 'application/postscript')
  assert.equal(Buffer.compare(Buffer.from(epsRaw.data, 'base64'), epsFixture), 0)

  const tiffRaw = runHelper<{ ok: boolean; found: boolean; mime: string; data: string }>({
    op: 'read_binary',
    workspaceRoot: ws,
    texDirRel: '',
    ref: 'figs/scan.tiff',
    drawPdf: false,
    rawBytes: true
  }, env)
  assert.equal(tiffRaw.found, true)
  assert.equal(tiffRaw.mime, 'image/tiff')
  assert.equal(Buffer.compare(Buffer.from(tiffRaw.data, 'base64'), tiffFixture), 0)

  // 2. op_write_binary blocks PROTECTED_MUTABLE_SEGMENTS (.git, .orca, .lumen, .lumen-review)
  for (const dir of ['.git', '.orca', '.lumen', '.lumen-review', 'sub/.lumen']) {
    const wb = runHelper<{ ok: boolean; error?: string }>({
      op: 'write_binary',
      workspaceRoot: ws,
      relDir: dir,
      stem: 'x',
      ext: 'png',
      dataB64: Buffer.from('png').toString('base64')
    }, env)
    assert.equal(wb.ok, false)
    assert.equal(wb.error, 'path_traversal_rejected')
  }

  // 3. Parity checks: validate_remote_name, validate_gh_endpoint (~()'!*), and op_git_remote_set
  const parityPy = [
    `p = ${JSON.stringify(helperPath)}`,
    'ns = {"__name__": "parity_mod"}',
    'exec(compile(open(p, "rb").read(), p, "exec"), ns)',
    'for bad in ("", ".", "..", "a..b", ".hidden", "foo.lock", "-origin"):',
    '  try:',
    '    ns["validate_remote_name"](bad)',
    '    raise AssertionError(f"Expected ValueError for {bad!r}")',
    '  except ValueError:',
    '    pass',
    'ep = "repos/acme/paper/contents/figs/a~b(1)\'!*-.tex?ref=" + ("a" * 40)',
    'assert ns["validate_gh_endpoint"](ep) == ep',
    'print("PARITY_OK")'
  ].join('\n')
  const parityProc = spawnSync('python3', ['-B', '-c', parityPy], { encoding: 'utf8' })
  assert.equal(parityProc.status, 0, parityProc.stderr)
  assert.equal(parityProc.stdout.trim(), 'PARITY_OK')

  const badRemoteBareHttps = runHelper<{ ok: boolean; error?: string }>({
    op: 'git_remote_set',
    workspaceRoot: ws,
    remote: 'origin',
    urlOrId: 'https://'
  }, env)
  assert.equal(badRemoteBareHttps.ok, false)

  const olSet = runHelper<{ ok: boolean; remoteUrl?: string }>({
    op: 'git_remote_set',
    workspaceRoot: ws,
    remote: 'overleaf',
    urlOrId: 'https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1.git'
  }, env)
  assert.equal(olSet.ok, true)
  assert.equal(olSet.remoteUrl, 'https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1')

  // 4. op_compile subfolder root (\input{../shared/macros.tex}) overlay + op_read_out_bbl + atomic preamble fallback baseline
  await fs.writeFile(path.join(ws, 'shared', 'macros.tex'), '\\newcommand{\\myMacro}{OK_DISK}\n')
  await fs.writeFile(
    path.join(ws, 'paper', 'main.tex'),
    '\\documentclass{article}\n\\input{../shared/macros.tex}\n\\begin{document}\n\\myMacro\n\\end{document}\n'
  )
  await fs.writeFile(path.join(ws, 'build', 'main.bbl'), '\\begin{thebibliography}{1}\\bibitem{b1} Custom.\\end{thebibliography}\n')
  await fs.writeFile(path.join(outside, 'secret.bbl'), 'SECRET_BBL')

  const fakeKpse = path.join(binDir, 'kpsewhich')
  await fs.writeFile(fakeKpse, '#!/bin/sh\necho /usr/share/texmf/mylatexformat.ltx\n', { mode: 0o755 })
  const fakePdf = path.join(binDir, 'pdflatex')
  await fs.writeFile(
    fakePdf,
    [
      '#!/bin/sh',
      'ini=0; has_fmt=0; fmt=""; job=""; out="."; base="main"',
      'for a in "$@"; do',
      '  case "$a" in',
      '    -ini) ini=1 ;;',
      '    -fmt=*) has_fmt=1; fmt="${a#-fmt=}" ;;',
      '    -jobname=*) job="${a#-jobname=}" ;;',
      '    -output-directory=*) out="${a#-output-directory=}" ;;',
      '    *.tex) base="${a%.tex}"; base="${base##*/}" ;;',
      '  esac',
      'done',
      'if [ "$ini" = "1" ]; then',
      '  if grep -q "BROKEN_SHARED_MACRO" ../shared/macros.tex 2>/dev/null; then',
      '    echo "FMT_BROKEN" > "${out}/${job}.fmt"',
      '  else',
      '    echo "FMT_OK" > "${out}/${job}.fmt"',
      '  fi',
      '  exit 0',
      'fi',
      'if [ "$has_fmt" = "1" ] && grep -q "FMT_BROKEN" "${out}/${fmt}.fmt" 2>/dev/null; then',
      '  printf "./${base}.tex:2: Undefined control sequence.\\nl.2 \\\\brokenSharedMacro\\n" > "${out}/${base}.log"',
      '  printf "%%PDF-1.4\\nBROKEN_FMT_PDF\\n" > "${out}/${base}.pdf"',
      '  exit 1',
      'fi',
      'if [ "$has_fmt" = "0" ] && grep -q "BROKEN_SHARED_MACRO" ../shared/macros.tex 2>/dev/null; then',
      '  printf "./${base}.tex:2: Undefined control sequence.\\nl.2 \\\\brokenSharedMacro\\n" > "${out}/${base}.log"',
      '  exit 1',
      'fi',
      'if grep -q "FORCE_FMT_FAIL_PLAIN_OK" ../shared/macros.tex 2>/dev/null && [ "$has_fmt" = "1" ]; then',
      '  printf "./${base}.tex:1: Format mismatch error.\\nl.1 \\\\fmtbad\\n" > "${out}/${base}.log"',
      '  printf "%%PDF-1.4\\nFAILED_FMT_OUTPUT\\n" > "${out}/${base}.pdf"',
      '  exit 1',
      'fi',
      'printf "%%PDF-1.4\\nCLEAN_PDF\\n" > "${out}/${base}.pdf"',
      'echo "Output written on ${base}.pdf." > "${out}/${base}.log"',
      'echo "\\\\begin{thebibliography}{1}CacheBBL\\\\end{thebibliography}" > "${out}/${base}.bbl"',
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  // Initial compile with disk macros.tex -> creates cache .bbl and .fmt
  const compDisk = runHelper<{
    ok: boolean
    produced: boolean
    usedPreamble: boolean
    preambleKey: string
    outDir: string
  }>({
    op: 'compile',
    workspaceRoot: ws,
    mainTexRel: 'paper/main.tex',
    hostKey: 'ssh:box1',
    engine: 'pdflatex',
    useLatexmk: false,
    precompilePreamble: true,
    extraTexBinDir: binDir
  }, env)
  assert.equal(compDisk.ok, true)
  assert.equal(compDisk.usedPreamble, true)

  // op_read_out_bbl reads cache .bbl for default outDirRel=''
  const bblDefault = runHelper<{ ok: boolean; found: boolean; text?: string; mtimeMs?: number }>({
    op: 'read_out_bbl',
    workspaceRoot: ws,
    mainTexRel: 'paper/main.tex',
    hostKey: 'ssh:box1',
    outDirRel: ''
  }, env)
  assert.equal(bblDefault.ok, true)
  assert.equal(bblDefault.found, true)
  assert.match(bblDefault.text ?? '', /CacheBBL/)
  assert.ok(typeof bblDefault.mtimeMs === 'number')

  // op_read_out_bbl reads custom outDirRel='../build'
  const bblCustom = runHelper<{ ok: boolean; found: boolean; text?: string }>({
    op: 'read_out_bbl',
    workspaceRoot: ws,
    mainTexRel: 'paper/main.tex',
    hostKey: 'ssh:box1',
    outDirRel: '../build'
  }, env)
  assert.equal(bblCustom.found, true)
  assert.match(bblCustom.text ?? '', /Custom/)

  // op_read_out_bbl rejects escaping outDirRel='../../cycle2-outside'
  const bblEscape = runHelper<{ ok: boolean; error?: string }>({
    op: 'read_out_bbl',
    workspaceRoot: ws,
    mainTexRel: 'paper/main.tex',
    hostKey: 'ssh:box1',
    outDirRel: '../../cycle2-outside'
  }, env)
  assert.equal(bblEscape.ok, false)

  // Overlay on shared/macros.tex updates preambleKey and runs pdflatex -ini in staged workDir
  const compOv = runHelper<{
    ok: boolean
    produced: boolean
    usedPreamble: boolean
    preambleKey: string
    logText: string
  }>({
    op: 'compile',
    workspaceRoot: ws,
    mainTexRel: 'paper/main.tex',
    hostKey: 'ssh:box1',
    engine: 'pdflatex',
    useLatexmk: false,
    precompilePreamble: true,
    extraTexBinDir: binDir,
    overlays: [
      { rel: 'shared/macros.tex', contentB64: Buffer.from('\\newcommand{\\myMacro}{\\BROKEN_SHARED_MACRO}\n').toString('base64') }
    ]
  }, env)
  assert.notEqual(compOv.preambleKey, compDisk.preambleKey)
  assert.match(compOv.logText, /Undefined control sequence/)

  // Step 3 (3-step multi-edit regression): updating shared/macros.tex overlay again to valid definition MUST compute a new preambleKey (never reuse stale .fmt) and succeed
  const compFixed = runHelper<{
    ok: boolean
    produced: boolean
    usedPreamble: boolean
    preambleFresh: boolean
    preambleKey: string
    pdfB64: string | null
  }>({
    op: 'compile',
    workspaceRoot: ws,
    mainTexRel: 'paper/main.tex',
    hostKey: 'ssh:box1',
    engine: 'pdflatex',
    useLatexmk: false,
    precompilePreamble: true,
    extraTexBinDir: binDir,
    overlays: [
      { rel: 'shared/macros.tex', contentB64: Buffer.from('\\newcommand{\\myMacro}{FIXED_OVERLAY_V3}\n').toString('base64') }
    ]
  }, env)
  assert.equal(compFixed.ok, true)
  assert.equal(compFixed.usedPreamble, true)
  assert.equal(compFixed.preambleFresh, true)
  assert.notEqual(compFixed.preambleKey, compOv.preambleKey)
  assert.notEqual(compFixed.preambleKey, compDisk.preambleKey)
  assert.match(Buffer.from(compFixed.pdfB64 ?? '', 'base64').toString('utf8'), /CLEAN_PDF/)

  // probe_tools and git_init ops work directly
  const probed = runHelper<{ ok: boolean; tools: Record<string, string | null>; tex: { kind: string } }>({
    op: 'probe_tools',
    workspaceRoot: ws,
    extraTexBinDir: binDir
  }, env)
  assert.equal(probed.ok, true)
  assert.equal(probed.tools.pdflatex, fakePdf)

  const nonGit = path.join(tmp, 'cycle2-non-git')
  await fs.mkdir(nonGit, { recursive: true })
  const gi1 = runHelper<{ ok: boolean }>({ op: 'git_init', workspaceRoot: nonGit }, env)
  assert.equal(gi1.ok, true)
  const gi2 = runHelper<{ ok: boolean }>({ op: 'git_init', workspaceRoot: nonGit }, env)
  assert.equal(gi2.ok, true)

  // Atomic preamble fallback inside _op_compile_locked preserves single pre-build PDF baseline
  const fbMain = path.join(ws, 'paper', 'fallback.tex')
  await fs.writeFile(fbMain, '\\documentclass{article}\n\\input{../shared/macros.tex}\n\\begin{document}\nHi\n\\end{document}\n')
  const compFb = runHelper<{
    ok: boolean
    produced: boolean
    newlyProduced: boolean
    usedPreamble: boolean
    preambleFallbackEvaluated: boolean
    pdfB64: string | null
  }>({
    op: 'compile',
    workspaceRoot: ws,
    mainTexRel: 'paper/fallback.tex',
    hostKey: 'ssh:box1',
    engine: 'pdflatex',
    useLatexmk: false,
    precompilePreamble: true,
    extraTexBinDir: binDir,
    overlays: [
      { rel: 'shared/macros.tex', contentB64: Buffer.from('\\newcommand{\\myMacro}{FORCE_FMT_FAIL_PLAIN_OK}\n').toString('base64') }
    ]
  }, env)
  assert.equal(compFb.ok, true)
  assert.equal(compFb.usedPreamble, false)
  assert.equal(compFb.newlyProduced, true)
  assert.equal(compFb.produced, true)
  assert.equal(compFb.preambleFallbackEvaluated, true)
  assert.match(Buffer.from(compFb.pdfB64 ?? '', 'base64').toString('utf8'), /CLEAN_PDF/)
})
