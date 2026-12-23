import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import * as workerMain from './main'
import { gitDiff } from './review/git-diff'
import { LocalTransport, SshTransport } from './transport/index'
import { ensureControlPathClean, HELPER_CACHE_MISS_CODE, isOwnedControlSocketPath, resolveControlPath, runSshHelper } from './transport/ssh-connection'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-gate2-reg-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

async function waitForSettled(
  worker: Awaited<ReturnType<typeof mountWorker>>,
  sessionId: string,
  initial: { version: number; status: string },
  forceWaitNext = false
) {
  let state = initial as {
    version: number
    status: string
    rev: number
    pdfSize: number
    chunks: number
    result?: { ok: boolean; produced: boolean; issues: Array<{ severity: string; file: string | null; line: number | null; message: string }> } | null
  }
  if (forceWaitNext) {
    state = (await worker.request('latex.wait', { sessionId, since: state.version })) as typeof state
  }
  for (let i = 0; i < 30 && (state.status === 'idle' || state.status === 'compiling'); i++) {
    state = (await worker.request('latex.wait', { sessionId, since: state.version })) as typeof state
  }
  return state
}

test('Regression #1: LaTeX syntax error keeps status=failed and preserves last valid PDF rev even if nonstopmode emits a partial PDF', async () => {
  const ws = path.join(tmp, 'stale-pdf-ws')
  await fs.mkdir(ws, { recursive: true })
  const cleanTex = [
    '\\documentclass{article}',
    '\\begin{document}',
    'Valid initial content.',
    '\\end{document}'
  ].join('\n')
  const mainFile = path.join(ws, 'main.tex')
  await fs.writeFile(mainFile, cleanTex, 'utf8')

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
    settings: { autoCompile: true, debounceMs: 50, engine: 'pdflatex', useLatexmk: false },
    results: {
      'workspace.list': { workspaces: [{ id: 'ws-stale', name: 'stale-pdf-ws', path: ws, hostId: 'local' }] },
      'workspace.readContext': { workspaceId: 'ws-stale', displayName: 'stale-pdf-ws' }
    }
  })

  const worker = await mountWorker(workerMain, { host })
  try {
    const tools = (await worker.request('tex.tools', {})) as { found: boolean; engines: string[] }
    if (!tools.found || !tools.engines.includes('pdflatex')) {
      return // Skip only if local pdflatex is unavailable in this environment
    }

    const att = (await worker.request('latex.attach', {
      path: mainFile,
      workspaceId: 'ws-stale',
      text: cleanTex
    })) as { sessionId: string; state: { version: number; status: string } }

    const validBuild = await waitForSettled(worker, att.sessionId, att.state)
    assert.equal(validBuild.status, 'ok')
    assert.ok(validBuild.rev >= 1 && validBuild.pdfSize > 0)
    const validChunk = (await worker.request('latex.chunk', {
      sessionId: att.sessionId,
      rev: validBuild.rev,
      index: 0
    })) as { data: string }

    // Inject an undefined control sequence; pdflatex -interaction=nonstopmode still produces a PDF,
    // but the build has an error and MUST report status === 'failed' while preserving the last valid PDF.
    const brokenTex = cleanTex.replace('Valid initial content.', '\\undefinedcontrolseqxyz')
    await worker.request('latex.update', { sessionId: att.sessionId, text: brokenTex })
    const errBuild = await waitForSettled(worker, att.sessionId, validBuild, true)

    const diag = (await worker.request('latex.diagnostics', { sessionId: att.sessionId })) as {
      status: string
      issues: Array<{ severity: string; file: string | null; line: number | null; message: string }>
    }
    assert.ok(diag.issues.some((i) => i.severity === 'error' && i.line === 3))
    assert.equal(errBuild.status, 'failed')
    assert.equal(errBuild.rev, validBuild.rev, 'Broken build must preserve last valid PDF rev for stale preview')

    const preservedChunk = (await worker.request('latex.chunk', {
      sessionId: att.sessionId,
      rev: validBuild.rev,
      index: 0
    })) as { data: string }
    assert.equal(preservedChunk.data, validChunk.data)

    await worker.request('latex.detach', { sessionId: att.sessionId })
  } finally {
    await worker.deactivate()
  }
})

test('Regression #2: gitDiff HEAD->OVERLAY resolves overlays when workspace path traverses a symlink (e.g. /tmp -> /private/tmp)', async () => {
  const realRepo = await fs.realpath(tmp)
  const repoDir = path.join(realRepo, 'git-symlink-repo')
  const symlinkDir = path.join(realRepo, 'git-symlink-alias')
  await fs.mkdir(repoDir, { recursive: true })
  await fs.writeFile(path.join(repoDir, 'main.tex'), 'Line 1\nLine 2\n', 'utf8')
  execFileSync('git', ['-C', repoDir, 'init'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'add', 'main.tex'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' })
  await fs.symlink(repoDir, symlinkDir)

  // Worker builds store overlay keys using the workspace path as opened (the symlink path)
  const overlayFile = path.join(symlinkDir, 'main.tex')
  const res = await gitDiff({
    projectDir: symlinkDir,
    transport: new LocalTransport(),
    baseRev: 'HEAD',
    targetRev: 'OVERLAY',
    file: 'main.tex',
    overlays: new Map([[overlayFile, 'Line 1\nLine 2 edited\n']])
  })

  assert.equal(res.isGitRepo, true)
  assert.equal(res.files.length, 1, 'Expected overlay diff even when projectDir/absFile use symlinked path')
  assert.equal(res.files[0].file, 'main.tex')
  assert.ok(res.files[0].hunks.length >= 1)
})

test('Regression #3: remote-helper.py validate_git_rev rejects ".." path traversal payloads in git_diff and git_latexdiff', async () => {
  const repoDir = path.join(tmp, 'remote-helper-git-sec')
  await fs.mkdir(repoDir, { recursive: true })
  await fs.writeFile(path.join(repoDir, 'main.tex'), '\\documentclass{article}\\begin{document}Hi\\end{document}\n')
  execFileSync('git', ['-C', repoDir, 'init'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'add', 'main.tex'], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' })

  const helperPath = path.resolve('worker/transport/remote-helper.py')
  const diffProc = spawnSync('python3', ['-B', helperPath], {
    input: JSON.stringify({
      op: 'git_diff',
      workspaceRoot: repoDir,
      baseRev: '../etc/passwd',
      targetRev: 'WORKTREE'
    }),
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
  })
  assert.equal(diffProc.status, 0)
  const diffOut = JSON.parse(diffProc.stdout.trim()) as { ok: boolean; error?: string }
  assert.equal(diffOut.ok, false, 'remote-helper.py git_diff must reject "../etc/passwd" as git rev')

  const latexdiffProc = spawnSync('python3', ['-B', helperPath], {
    input: JSON.stringify({
      op: 'git_latexdiff',
      workspaceRoot: repoDir,
      mainTexRel: 'main.tex',
      baseRev: '../etc/passwd',
      targetRev: 'WORKTREE'
    }),
    encoding: 'utf8',
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
  })
  assert.equal(latexdiffProc.status, 0)
  const latexdiffOut = JSON.parse(latexdiffProc.stdout.trim()) as { ok: boolean; error?: string }
  assert.equal(latexdiffOut.ok, false, 'remote-helper.py git_latexdiff must reject "../etc/passwd" as git rev')
})

test('remote-helper.py blocks symlinked .env aliases on read_file/write_file and handles op_review_tree_write CAS accounting & ok:false', async () => {
  const ws = path.join(tmp, 'helper-sec-cas')
  await fs.mkdir(path.join(ws, '.git'), { recursive: true })
  await fs.writeFile(path.join(ws, '.env'), 'SECRET=topsecret\n')
  await fs.writeFile(path.join(ws, '.git', 'config'), '[core]\n')
  await fs.symlink(path.join(ws, '.env'), path.join(ws, 'alias.tex'))
  await fs.symlink(path.join(ws, '.git', 'config'), path.join(ws, 'git-alias.tex'))

  const helperPath = path.resolve('worker/transport/remote-helper.py')
  const runHelper = (req: Record<string, unknown>) => {
    const proc = spawnSync('python3', ['-B', helperPath], {
      input: JSON.stringify(req),
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
    })
    assert.equal(proc.status, 0, `stderr=${proc.stderr}`)
    return JSON.parse(proc.stdout.trim()) as Record<string, unknown>
  }

  for (const rel of ['alias.tex', 'git-alias.tex']) {
    const readRes = runHelper({ op: 'read_file', workspaceRoot: ws, rel })
    assert.equal(readRes.ok, false)
    assert.equal(readRes.error, 'path_traversal_rejected')

    const writeRes = runHelper({ op: 'write_file', workspaceRoot: ws, rel, text: 'pwned' })
    assert.equal(writeRes.ok, false)
    assert.equal(writeRes.error, 'path_traversal_rejected')
  }

  // Review tree projected accounting & CAS ok:false check
  const initWrite = runHelper({
    op: 'review_tree_write',
    workspaceRoot: ws,
    writes: [
      { rel: '.lumen-review/threads/t1.json', text: JSON.stringify({ id: 't1', n: 1 }) },
      { rel: '.lumen-review/threads/t2.json', text: JSON.stringify({ id: 't2', n: 2 }) }
    ],
    deletes: [],
    expect: {
      '.lumen-review/threads/t1.json': '',
      '.lumen-review/threads/t2.json': ''
    }
  })
  assert.equal(initWrite.ok, true)

  const staleSha = '0'.repeat(64)
  const conflictWrite = runHelper({
    op: 'review_tree_write',
    workspaceRoot: ws,
    writes: [{ rel: '.lumen-review/threads/t1.json', text: JSON.stringify({ id: 't1', n: 9 }) }],
    deletes: [],
    expect: { '.lumen-review/threads/t1.json': staleSha }
  })
  assert.equal(conflictWrite.ok, false, 'op_review_tree_write must return ok:false when CAS conflicts occur')
  assert.ok(Array.isArray(conflictWrite.conflicts) && conflictWrite.conflicts.length === 1)

  // Replacing existing files with matching CAS sha succeeds cleanly without double-counting projected bytes
  const t1Sha = createHash('sha256').update(JSON.stringify({ id: 't1', n: 1 })).digest('hex')
  const overwriteOk = runHelper({
    op: 'review_tree_write',
    workspaceRoot: ws,
    writes: [{ rel: '.lumen-review/threads/t1.json', text: JSON.stringify({ id: 't1', n: 3 }) }],
    deletes: ['.lumen-review/threads/t2.json'],
    expect: { '.lumen-review/threads/t1.json': t1Sha }
  })
  assert.equal(overwriteOk.ok, true)
})

test('remote-helper.py op_compile materializes .bib overlays without mutating symlinked subdirs, respects knownPdfSha256 & hostKey buildHash, and op_scan_project extracts float metadata', async () => {
  const ws = path.join(tmp, 'helper-compile-bib')
  const fakeHome = path.join(tmp, 'helper-fake-home')
  const fakeBin = path.join(tmp, 'helper-fake-bin')
  await fs.mkdir(path.join(ws, 'bib'), { recursive: true })
  await fs.mkdir(fakeHome, { recursive: true })
  await fs.mkdir(fakeBin, { recursive: true })

  const diskMain = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\begin{figure}[t]',
    '  \\includegraphics{figs/a.png}',
    '  \\caption{Diagram with $x^2$.}',
    '  \\label{fig:x2}',
    '\\end{figure}',
    '\\bibliography{bib/refs}',
    '\\end{document}',
    ''
  ].join('\n')
  const diskRefs = '@article{diskOnly,title={Disk},year={2025}}\n'
  const diskStatic = '@article{staticKeep,title={Static},year={2025}}\n'
  await fs.writeFile(path.join(ws, 'main.tex'), diskMain)
  await fs.writeFile(path.join(ws, 'bib', 'refs.bib'), diskRefs)
  await fs.writeFile(path.join(ws, 'bib', 'static.bib'), diskStatic)

  // Fake pdflatex writes a deterministic PDF and checks that bib/refs.bib has overlaid content while bib/static.bib is accessible
  const observedBibFile = path.join(tmp, 'observed-bib.txt')
  const fakePdfBytes = '%PDF-1.4\n%fake lumen pdf\n'
  const fakePdflatex = path.join(fakeBin, 'pdflatex')
  await fs.writeFile(
    fakePdflatex,
    [
      '#!/bin/sh',
      `cat bib/refs.bib > ${JSON.stringify(observedBibFile)}`,
      'out=""',
      'for a in "$@"; do',
      '  case "$a" in -output-directory=*) out="${a#-output-directory=}" ;; esac',
      'done',
      `printf '%s' ${JSON.stringify(fakePdfBytes)} > "\${out}/main.pdf"`,
      'echo "This is pdfTeX"',
      'exit 0'
    ].join('\n'),
    'utf8'
  )
  await fs.chmod(fakePdflatex, 0o755)

  const helperPath = path.resolve('worker/transport/remote-helper.py')
  const overlayBib = '@article{overlaidEntry,title={Overlaid},year={2026}}\n'
  const env = { ...process.env, HOME: fakeHome, PATH: `${fakeBin}:${process.env.PATH ?? ''}` }

  const compileProc = spawnSync('python3', ['-B', helperPath], {
    input: JSON.stringify({
      op: 'compile',
      workspaceRoot: ws,
      hostKey: 'ssh:host-alpha',
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: false,
      shellEscape: false,
      trustProjectLatexmkrc: false,
      precompilePreamble: false,
      extraTexBinDir: fakeBin,
      overlays: [{ rel: 'bib/refs.bib', contentB64: Buffer.from(overlayBib, 'utf8').toString('base64') }]
    }),
    encoding: 'utf8',
    env
  })
  assert.equal(compileProc.status, 0, compileProc.stderr)
  const compileOut = JSON.parse(compileProc.stdout.trim()) as {
    ok: boolean
    produced: boolean
    pdfB64?: string
    pdfSha256?: string
    pdfUnchanged?: boolean
    buildHash?: string
  }
  assert.equal(compileOut.ok, true)
  assert.equal(compileOut.produced, true)
  assert.ok(compileOut.pdfB64)
  assert.equal(await fs.readFile(observedBibFile, 'utf8'), overlayBib, 'work_dir must materialize overlaid bib/refs.bib')
  assert.equal(await fs.readFile(path.join(ws, 'bib', 'refs.bib'), 'utf8'), diskRefs, 'workspace disk bib/refs.bib must stay untouched')

  // Host key participates in remote buildHash
  const realMain = await fs.realpath(path.join(ws, 'main.tex'))
  const expectedBuildHash = createHash('sha256').update(`ssh:host-alpha\0${realMain}`).digest('hex').slice(0, 16)
  assert.equal(compileOut.buildHash, expectedBuildHash)

  // Passing matching knownPdfSha256 skips base64 PDF transfer cleanly
  const compileProc2 = spawnSync('python3', ['-B', helperPath], {
    input: JSON.stringify({
      op: 'compile',
      workspaceRoot: ws,
      hostKey: 'ssh:host-alpha',
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: false,
      shellEscape: false,
      trustProjectLatexmkrc: false,
      precompilePreamble: false,
      extraTexBinDir: fakeBin,
      knownPdfSha256: compileOut.pdfSha256,
      overlays: [{ rel: 'bib/refs.bib', contentB64: Buffer.from(overlayBib, 'utf8').toString('base64') }]
    }),
    encoding: 'utf8',
    env
  })
  assert.equal(compileProc2.status, 0, compileProc2.stderr)
  const compileOut2 = JSON.parse(compileProc2.stdout.trim()) as {
    ok: boolean
    produced: boolean
    pdfB64?: string | null
    pdfUnchanged?: boolean
  }
  assert.equal(compileOut2.produced, true)
  assert.equal(compileOut2.pdfUnchanged, true)
  assert.equal(compileOut2.pdfB64, null)

  // op_scan_project Figure Peek metadata parity
  const scanProc = spawnSync('python3', ['-B', helperPath], {
    input: JSON.stringify({ op: 'scan_project', workspaceRoot: ws, mainTexRel: 'main.tex' }),
    encoding: 'utf8',
    env
  })
  assert.equal(scanProc.status, 0, scanProc.stderr)
  const scanOut = JSON.parse(scanProc.stdout.trim()) as {
    ok: boolean
    project: {
      labels: Array<{ name: string; env?: string; envStartLine?: number; envEndLine?: number; caption?: string; graphics?: string[] }>
    }
  }
  const fig = scanOut.project.labels.find((l) => l.name === 'fig:x2')
  assert.equal(fig?.env, 'figure')
  assert.equal(fig?.envStartLine, 3)
  assert.equal(fig?.envEndLine, 7)
  assert.equal(fig?.caption, 'Diagram with $x^2$.')
  assert.deepEqual(fig?.graphics, ['figs/a.png'])
})

test('runSshHelper caches helper with exit 42 fallback, auto-heals non-socket ControlPath, redacts secrets, and retries ONLY idempotent ops', async () => {
  const controlDir = path.join(tmp, 'ssh-ctrl')
  await fs.mkdir(controlDir, { recursive: true })
  const ctrlPath = resolveControlPath({ controlDir })!
  // Pre-create a corrupted regular file at non-expanded controlPath when testing fixed path
  const fixedCtrl = path.join(controlDir, 'ltx-fixed.sock')
  await fs.writeFile(fixedCtrl, 'not a socket')

  const binDir = path.join(tmp, 'ssh-fake-bin')
  await fs.mkdir(binDir, { recursive: true })
  const logFile = path.join(tmp, 'ssh-invocations.log')
  const modeFile = path.join(tmp, 'ssh-mode.txt')
  await fs.writeFile(modeFile, 'miss_then_hit')

  // Fake ssh binary checks argv/stdin and simulates cache miss -> upload -> cached hit, and transient failure
  const fakeSsh = path.join(binDir, 'ssh')
  await fs.writeFile(
    fakeSsh,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const args = process.argv.slice(2);
const cmd = args[args.length - 1] || '';
let stdin = '';
process.stdin.on('data', (c) => { stdin += c.toString('utf8'); });
process.stdin.on('end', () => {
  const countLine = args.join(' ') + '\\n';
  fs.appendFileSync(${JSON.stringify(logFile)}, countLine);
  const count = fs.readFileSync(${JSON.stringify(logFile)}, 'utf8').trim().split('\\n').length;
  if (mode === 'miss_then_hit') {
    if (cmd.includes('sys.exit(${HELPER_CACHE_MISS_CODE})') && count === 1) {
      process.exit(${HELPER_CACHE_MISS_CODE});
    }
    process.stdout.write(JSON.stringify({ ok: true, count, uploaded: stdin.includes('\\n') }) + '\\n');
    process.exit(0);
  }
  if (mode === 'transient_fail') {
    process.stderr.write('Connection reset by peer Authorization: Bearer supersecret-token\\n');
    process.exit(255);
  }
  if (mode === 'mux_fail') {
    if (args.includes('-O') && args.includes('exit')) {
      process.exit(0);
    }
    process.stderr.write('mux_client_hello_exchange: unexpected end of file\\n');
    process.exit(255);
  }
  process.exit(0);
});
`,
    'utf8'
  )
  await fs.chmod(fakeSsh, 0o755)

  const target = { destination: `test-host-${process.pid}`, host: '127.0.0.1' }
  const first = await runSshHelper<{ ok: boolean; count: number; uploaded: boolean }>(target, 'ping', {}, {
    sshBinary: fakeSsh,
    controlDir,
    idempotent: true
  })
  assert.equal(first.ok, true)
  assert.equal(first.count, 2, 'Cache miss (42) should trigger upload attempt (count=2)')
  assert.equal(first.uploaded, true)
  assert.ok(ctrlPath)

  // Non-socket file at ControlPath is unlinked cleanly; arbitrary stderr paths outside owned ControlDir are rejected
  await ensureControlPathClean(fixedCtrl)
  await assert.rejects(() => fs.stat(fixedCtrl))
  assert.equal(isOwnedControlSocketPath('/etc/passwd', ctrlPath), false)
  assert.equal(isOwnedControlSocketPath(path.join(controlDir, 'ltx-501-otherdir/evil'), ctrlPath), false)

  // Non-idempotent op on transient SSH error MUST NOT retry
  await fs.writeFile(logFile, '')
  await fs.writeFile(modeFile, 'transient_fail')
  await assert.rejects(
    () =>
      runSshHelper(target, 'write_file', {}, {
        sshBinary: fakeSsh,
        controlDir,
        idempotent: false
      }),
    (err: Error) => {
      assert.equal(err.message.includes('supersecret-token'), false, 'SSH error must pass through redact()')
      return true
    }
  )
  const mutCalls = (await fs.readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean)
  assert.equal(mutCalls.length, 1, 'Mutating op must not retry on transient SSH disconnect')

  // Idempotent op on transient SSH error MUST retry once
  await fs.writeFile(logFile, '')
  await assert.rejects(() =>
    runSshHelper(target, 'ping', {}, {
      sshBinary: fakeSsh,
      controlDir,
      idempotent: true
    })
  )
  const idempCalls = (await fs.readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean)
  assert.equal(idempCalls.length, 2, 'Idempotent op must retry once on transient SSH disconnect')

  // Non-idempotent op on MUX_ERROR_RE runs cleanup (-O exit) but MUST NOT retry the helper command
  await fs.writeFile(logFile, '')
  await fs.writeFile(modeFile, 'mux_fail')
  await assert.rejects(() =>
    runSshHelper(target, 'write_file', {}, {
      sshBinary: fakeSsh,
      controlDir,
      idempotent: false
    })
  )
  const muxMutLines = (await fs.readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean)
  assert.equal(muxMutLines.filter((l) => !l.includes('-O exit')).length, 1, 'Mutating op must not retry on MUX_ERROR_RE')
  assert.equal(muxMutLines.filter((l) => l.includes('-O exit')).length, 1, 'Stale control socket cleanup must still run')

  // Idempotent op on MUX_ERROR_RE cleans socket and retries once
  await fs.writeFile(logFile, '')
  await assert.rejects(() =>
    runSshHelper(target, 'ping', {}, {
      sshBinary: fakeSsh,
      controlDir,
      idempotent: true
    })
  )
  const muxIdempLines = (await fs.readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean)
  assert.equal(muxIdempLines.filter((l) => !l.includes('-O exit')).length, 2, 'Idempotent op must retry once on MUX_ERROR_RE')
})

test('remote-helper.py STDIN_WATCH EOF kills active op_compile child and grandchild via killpg, and compile.lock prevents concurrent PDF cross-contamination', async () => {
  const helperPath = path.resolve('worker/transport/remote-helper.py')
  const fakeHome = path.join(tmp, 'stdin-watch-home')
  const fakeBin = path.join(tmp, 'stdin-watch-bin')
  const wsKill = path.join(tmp, 'stdin-watch-ws')
  await fs.mkdir(fakeHome, { recursive: true })
  await fs.mkdir(fakeBin, { recursive: true })
  await fs.mkdir(wsKill, { recursive: true })

  await fs.writeFile(path.join(wsKill, 'main.tex'), '\\documentclass{article}\\begin{document}Hi\\end{document}\n')
  const pidFile = path.join(tmp, 'stdin-watch-pids.txt')
  const slowPdf = path.join(fakeBin, 'pdflatex')
  await fs.writeFile(
    slowPdf,
    [
      '#!/bin/sh',
      'sleep 60 &',
      'GPID=$!',
      `echo "$$ $GPID" > ${JSON.stringify(pidFile)}`,
      'wait'
    ].join('\n'),
    'utf8'
  )
  await fs.chmod(slowPdf, 0o755)

  const env = { ...process.env, HOME: fakeHome, PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}` }
  const reqB64 = Buffer.from(
    JSON.stringify({
      op: 'compile',
      workspaceRoot: wsKill,
      hostKey: 'ssh:kill-probe',
      mainTexRel: 'main.tex',
      engine: 'pdflatex',
      useLatexmk: false,
      precompilePreamble: false,
      extraTexBinDir: fakeBin
    }),
    'utf8'
  ).toString('base64')
  const boot =
    'import sys,base64,json;' +
    'req=json.loads(base64.b64decode(sys.stdin.readline().strip()));' +
    `src=open(${JSON.stringify(helperPath)},'rb').read();` +
    "exec(compile(src,'remote-helper.py','exec'),{'__name__':'__main__','REQ':req,'STDIN_WATCH':True})"

  const child = spawn('python3', ['-B', '-c', boot], { env: { ...env, PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stdin.write(`${reqB64}\n`)

  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const exists = await fs.stat(pidFile).then(() => true, () => false)
    if (exists) break
    await new Promise((r) => setTimeout(r, 40))
  }
  const pids = (await fs.readFile(pidFile, 'utf8')).trim().split(/\s+/).map(Number)
  assert.equal(pids.length, 2)

  const t0 = Date.now()
  child.stdin.end()
  await new Promise<void>((resolve) => child.on('close', () => resolve()))
  assert.ok(Date.now() - t0 < 4000, 'STDIN_WATCH EOF must terminate helper and child process group promptly')
  await new Promise((r) => setTimeout(r, 80))
  for (const pid of pids) {
    assert.throws(() => process.kill(pid, 0), 'Child and grandchild must be dead after stdin EOF killpg')
  }

  // Concurrent op_compile on the same project serializes via compile.lock with zero PDF cross-contamination
  const wsConc = path.join(tmp, 'conc-compile-ws')
  const concBin = path.join(tmp, 'conc-compile-bin')
  await fs.mkdir(wsConc, { recursive: true })
  await fs.mkdir(concBin, { recursive: true })
  await fs.writeFile(path.join(wsConc, 'main.tex'), '\\documentclass{article}\\begin{document}DISK\\end{document}\n')
  const taggedPdf = path.join(concBin, 'pdflatex')
  await fs.writeFile(
    taggedPdf,
    [
      '#!/bin/sh',
      'out=""',
      'for a in "$@"; do case "$a" in -output-directory=*) out="${a#-output-directory=}" ;; esac; done',
      'content=$(cat main.tex)',
      'sleep 0.25',
      'printf \'%%PDF-1.4\\n%s\\n\' "$content" > "${out}/main.pdf"',
      'echo "This is pdfTeX"',
      'exit 0'
    ].join('\n'),
    'utf8'
  )
  await fs.chmod(taggedPdf, 0o755)

  const concEnv = { ...process.env, HOME: fakeHome, PATH: `${concBin}${path.delimiter}${process.env.PATH ?? ''}` }
  const runAsyncCompile = (tag: string) =>
    new Promise<string>((resolve, reject) => {
      const proc = spawn('python3', ['-B', helperPath], { env: { ...concEnv, PYTHONDONTWRITEBYTECODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      proc.stdout.on('data', (c) => { stdout += c.toString('utf8') })
      proc.stderr.on('data', (c) => { stderr += c.toString('utf8') })
      proc.stdin.end(
        JSON.stringify({
          op: 'compile',
          workspaceRoot: wsConc,
          hostKey: 'ssh:conc-lock',
          mainTexRel: 'main.tex',
          engine: 'pdflatex',
          useLatexmk: false,
          precompilePreamble: false,
          extraTexBinDir: concBin,
          overlays: [{ rel: 'main.tex', contentB64: Buffer.from(`BUILD_TAG=${tag}\n`, 'utf8').toString('base64') }]
        })
      )
      proc.on('close', (code) => {
        if (code !== 0) return reject(new Error(stderr || `exit ${code}`))
        const parsed = JSON.parse(stdout.trim()) as { ok: boolean; produced: boolean; pdfB64?: string }
        if (!parsed.ok || !parsed.produced || !parsed.pdfB64) return reject(new Error(`compile failed: ${stdout}`))
        resolve(Buffer.from(parsed.pdfB64, 'base64').toString('utf8'))
      })
    })

  const [pdfAlpha, pdfBeta] = await Promise.all([runAsyncCompile('ALPHA'), runAsyncCompile('BETA')])
  assert.ok(pdfAlpha.includes('BUILD_TAG=ALPHA') && !pdfAlpha.includes('BUILD_TAG=BETA'))
  assert.ok(pdfBeta.includes('BUILD_TAG=BETA') && !pdfBeta.includes('BUILD_TAG=ALPHA'))
})

test('SshTransport persists failed preamble state via op_invalidate_preamble and prepare_preamble skips broken .fmt on subsequent compiles', async () => {
  const ws = path.join(tmp, 'remote-preamble-fail')
  const outDir = path.join(ws, 'out')
  await fs.mkdir(outDir, { recursive: true })
  await fs.writeFile(path.join(ws, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n')

  const calls: Array<{ op: string; req: Record<string, unknown> }> = []
  const preambleKey = 'abcdef0123456789'
  const ssh = new SshTransport({
    workspace: { id: 'rt-pf', name: 'paper', path: ws, hostId: 'ssh:test-pf', branch: null },
    deps: {
      target: { destination: 'gpu-box', configHost: 'gpu-box', host: 'compute.example', fromSshConfig: true },
      runHelper: (async <T = Record<string, unknown>>(
        _target: unknown,
        _helperSrc: string,
        req: Record<string, unknown>
      ): Promise<T> => {
        const op = String(req.op ?? '')
        calls.push({ op, req })
        if (op === 'compile' && !req.disablePreamble) {
          return {
            ok: true,
            produced: false,
            logText: './main.tex:5: Undefined control sequence.\nl.5 \\broken\n',
            usedPreamble: true,
            preambleFresh: true,
            preambleKey,
            outDir,
            overlayDir: path.join(ws, 'overlay'),
            mainDir: ws,
            tools: { pdflatex: '/usr/bin/pdflatex' },
            tex: { kind: 'system', bin: '/usr/bin' }
          } as unknown as T
        }
        if (op === 'compile' && req.disablePreamble) {
          return {
            ok: true,
            produced: true,
            pdfB64: Buffer.from('%PDF-1.4\n', 'utf8').toString('base64'),
            logText: 'This is pdfTeX\nOutput written on main.pdf (1 page).\n',
            usedPreamble: false,
            preambleFresh: false,
            outDir,
            overlayDir: path.join(ws, 'overlay'),
            mainDir: ws,
            tools: { pdflatex: '/usr/bin/pdflatex' },
            tex: { kind: 'system', bin: '/usr/bin' }
          } as unknown as T
        }
        if (op === 'invalidate_preamble') {
          const proc = spawnSync('python3', ['-B', path.resolve('worker/transport/remote-helper.py')], {
            input: JSON.stringify({ op: 'invalidate_preamble', ...req }),
            encoding: 'utf8',
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
          })
          return JSON.parse(proc.stdout.trim()) as T
        }
        return { ok: true } as unknown as T
      }) as unknown as <T = Record<string, unknown>>() => Promise<T>
    }
  })

  const res = await ssh.compileDocument({
    ctx: {
      workspace: { id: 'rt-pf', name: 'paper', path: ws, hostId: 'ssh:test-pf', branch: null },
      root: path.join(ws, 'main.tex'),
      rootDir: ws,
      projectDir: ws,
      outDir,
      overlayDir: path.join(ws, 'overlay')
    },
    engine: 'pdflatex',
    useLatexmk: false,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: true,
    outSetting: 'out',
    overlays: new Map()
  })
  assert.equal(res.ok, true)
  const invCall = calls.find((c) => c.op === 'invalidate_preamble')
  assert.ok(invCall, 'Expected invalidate_preamble op when disablePreamble reduced errors')
  const metaJson = JSON.parse(await fs.readFile(path.join(outDir, `ltxfmt-${preambleKey}.fmt.meta.json`), 'utf8')) as {
    key: string
    state: string
  }
  assert.equal(metaJson.key, preambleKey)
  assert.equal(metaJson.state, 'failed')

  // Verify prepare_preamble respects state="failed" inside remote-helper.py and returns None (does not re-dump or use broken .fmt)
  const fakeFmt = path.join(outDir, `ltxfmt-${preambleKey}.fmt`)
  await fs.writeFile(fakeFmt, 'broken fmt bytes')
  const pyCheck = spawnSync(
    'python3',
    [
      '-c',
      [
        'import json, sys',
        `with open(${JSON.stringify(path.resolve('worker/transport/remote-helper.py'))}) as f: src = f.read()`,
        'ns = {"__name__": "test_mod"}',
        'exec(compile(src, "remote-helper.py", "exec"), ns)',
        'import hashlib',
        'key = ns["prepare_preamble"] if False else None',
        'h = hashlib.sha256()',
        'h.update(b"pdflatex\\x00\\\\documentclass{article}\\n\\x00shell0\\x00/usr/bin/pdflatex\\x00/ws\\x00" + sys.argv[1].encode("utf-8") + b"\\x00")',
        'k = h.hexdigest()[:16]',
        `open(sys.argv[1] + f"/ltxfmt-{k}.fmt.meta.json", "w").write(json.dumps({"key": k, "state": "failed"}))`,
        `open(sys.argv[1] + f"/ltxfmt-{k}.fmt", "wb").write(b"stale")`,
        'res = ns["prepare_preamble"]("main.tex", "/ws", "/ws", sys.argv[1], None, "pdflatex", {"pdflatex": "/usr/bin/pdflatex", "kpsewhich": "/usr/bin/kpsewhich"}, {"TEXINPUTS": "/ws"}, "\\\\documentclass{article}\\n\\\\begin{document}\\nHi\\n\\\\end{document}\\n", shell_escape=False)',
        'print("NONE" if res is None else "USED")'
      ].join('\n'),
      outDir
    ],
    { encoding: 'utf8' }
  )
  assert.equal(pyCheck.status, 0, pyCheck.stderr)
  assert.equal(pyCheck.stdout.trim(), 'NONE')
})

test('R2 L9 & L5: SshTransport persistent fast-op session reuses 1 process, isolates aborted compile, and falls back on overlay_cache_miss', async () => {
  const sshHome = path.join(tmp, 'l9-ssh-home')
  const sshBin = path.join(tmp, 'l9-ssh-bin')
  const sshWs = path.join(tmp, 'l9-ssh-ws')
  const sshCtrl = path.join(tmp, 'l9-ssh-ctrl')
  await fs.mkdir(sshHome, { recursive: true })
  await fs.mkdir(sshBin, { recursive: true })
  await fs.mkdir(sshWs, { recursive: true })
  await fs.mkdir(sshCtrl, { recursive: true })

  await fs.writeFile(path.join(sshWs, 'main.tex'), '\\documentclass{article}\n\\begin{document}\n\\input{sec1}\n\\end{document}\n')
  await fs.writeFile(path.join(sshWs, 'sec1.tex'), 'Initial section 1\n')
  await fs.writeFile(path.join(sshWs, 'refs.bib'), '@article{k2026, title={Cached Bib}, author={Ada}, year={2026}}\n')
  execFileSync('git', ['init', '-b', 'main', sshWs], { stdio: 'ignore' })
  execFileSync('git', ['-C', sshWs, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', sshWs, 'config', 'user.name', 'Alice'])
  execFileSync('git', ['-C', sshWs, 'add', '.'])
  execFileSync('git', ['-C', sshWs, 'commit', '-m', 'init'])

  // Slow pdflatex to test compile abort isolation
  const slowPdf = path.join(sshBin, 'pdflatex')
  await fs.writeFile(slowPdf, '#!/bin/sh\nsleep 15\n', { mode: 0o755 })

  const spawnLog = path.join(tmp, 'l9-ssh-spawns.log')
  const fakeSsh = path.join(sshBin, 'ssh')
  await fs.writeFile(
    fakeSsh,
    [
      '#!/usr/bin/env python3',
      'import os, shlex, subprocess, sys',
      'args = sys.argv[1:]',
      'if "-O" in args:',
      '    sys.exit(0)',
      `with open(${JSON.stringify(spawnLog)}, "a") as f: f.write("spawn\\n")`,
      'cmd = args[-1]',
      'parts = shlex.split(cmd)',
      'proc = subprocess.run(["python3", "-B", "-c", parts[2]], stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr, shell=False)',
      'sys.exit(proc.returncode)'
    ].join('\n'),
    'utf8'
  )
  await fs.chmod(fakeSsh, 0o755)

  const wsEntry = { id: 'ws-l9', name: 'l9', path: sshWs, branch: 'main', hostId: 'ssh:l9-box' }
  const ssh = new SshTransport({
    workspace: wsEntry,
    settings: { texBinDir: sshBin },
    deps: {
      target: { id: 'l9-box', destination: 'l9-box', label: 'l9-box', fromSshConfig: true },
      sshBinary: fakeSsh,
      controlDir: sshCtrl,
      env: { HOME: sshHome, PATH: `${sshBin}:${process.env.PATH ?? ''}`, PYTHONDONTWRITEBYTECODE: '1' }
    }
  })

  try {
    // Warm helper upload via ping
    const ping1 = await ssh.detectTools(sshBin)
    assert.ok(ping1.tools.git)

    await fs.writeFile(spawnLog, '')
    // 5 fast ops + scanProject + git_count_lines_batch MUST share ONE persistent python3 process (1 spawn total!)
    for (let i = 0; i < 5; i += 1) {
      const st = await ssh.statInputs(wsEntry, ['main.tex', 'sec1.tex'])
      assert.ok(st['main.tex'])
    }
    const batchRead = await ssh.readFiles(wsEntry, ['main.tex', 'sec1.tex'])
    assert.ok(batchRead['main.tex']?.includes('documentclass'))
    const lineCounts = await ssh.execHelper<{ ok: boolean; counts: Record<string, number> }>('git_count_lines_batch', {
      workspaceRoot: sshWs,
      rev: 'HEAD',
      rels: ['main.tex', 'sec1.tex']
    })
    assert.equal(lineCounts.counts['main.tex'], 5)

    const spawnsAfterFast = (await fs.readFile(spawnLog, 'utf8')).trim().split('\n').filter(Boolean).length
    assert.equal(spawnsAfterFast, 1, `Expected 1 persistent SSH spawn for 7 fast ops, got ${spawnsAfterFast}`)

    // Channel isolation: aborting an in-flight compile (one-shot) MUST NOT disturb the persistent fast-op channel!
    const ac = new AbortController()
    const compilePromise = ssh.compileDocument({
      ctx: { workspace: wsEntry, root: path.join(sshWs, 'main.tex'), rootDir: sshWs, projectDir: sshWs, outDir: '', overlayDir: '' },
      engine: 'pdflatex',
      useLatexmk: false,
      shellEscape: false,
      trustProjectLatexmkrc: false,
      precompilePreamble: false,
      overlays: new Map(),
      outSetting: '',
      signal: ac.signal
    })
    setTimeout(() => ac.abort(), 80)
    await assert.rejects(() => compilePromise, /aborted|AbortError/i)

    // Fast op immediately after compile abort still reuses the SAME persistent session (only +1 spawn for the aborted compile!)
    const stAfterAbort = await ssh.statInputs(wsEntry, ['sec1.tex'])
    assert.ok(stAfterAbort['sec1.tex'])
    const spawnsAfterAbort = (await fs.readFile(spawnLog, 'utf8')).trim().split('\n').filter(Boolean).length
    assert.equal(spawnsAfterAbort, 2)

    // L5: scanProject reuses cached overlays after compile & recovers cleanly on overlay_cache_miss!
    // Write a fast fake pdflatex
    await fs.writeFile(
      slowPdf,
      [
        '#!/usr/bin/env python3',
        'import os, pathlib, sys',
        'out_dir = os.getcwd()',
        'for a in sys.argv[1:]:',
        '    if a.startswith("-output-directory="): out_dir = a.split("=", 1)[1]',
        'p = pathlib.Path(out_dir); p.mkdir(parents=True, exist_ok=True)',
        '(p / "main.pdf").write_bytes(b"%PDF-1.4\\n%ok\\n")',
        '(p / "main.log").write_text("Output written on main.pdf.\\n")',
        '(p / "main.fls").write_text("PWD " + os.getcwd() + "\\nINPUT main.tex\\n")'
      ].join('\n'),
      { mode: 0o755 }
    )
    const overlays = new Map([[path.join(sshWs, 'sec1.tex'), '\\section{Cached Overlay}\nHello\n']])
    const compRes = await ssh.compileDocument({
      ctx: { workspace: wsEntry, root: path.join(sshWs, 'main.tex'), rootDir: sshWs, projectDir: sshWs, outDir: '', overlayDir: '' },
      engine: 'pdflatex',
      useLatexmk: false,
      shellEscape: false,
      trustProjectLatexmkrc: false,
      precompilePreamble: false,
      outSetting: '',
      overlays
    })
    assert.equal(compRes.ok, true)

    // Delete remote-builds overlay cache on disk to force overlay_cache_miss -> scanProject must transparently retry with full payload!
    await fs.rm(path.join(sshHome, '.cache', 'lumen-tex', 'remote-builds'), { recursive: true, force: true })
    const proj = await ssh.scanProject({
      root: path.join(sshWs, 'main.tex'),
      rootDir: sshWs,
      outDir: '',
      workspace: wsEntry,
      overlays
    })
    assert.ok(proj.outline.some((o) => o.title === 'Cached Overlay'))
  } finally {
    ssh.dispose()
  }
})
