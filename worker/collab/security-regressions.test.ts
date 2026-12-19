import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { gitDiff } from '../review/git-diff'
import { exportLatexReviewMarkup, parseLatexReviewMarkup } from '../review/markup'
import { LocalTransport } from '../transport/index'
import { LocalCollabBackend } from './backend'
import { runGh } from './gh/cli'
import { registerCollabHandlers } from './register'
import { collabFetch, collabPull } from './sync'

const helperPath = path.resolve('worker/transport/remote-helper.py')
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-sec-reg-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

function runHelperAsync(
  req: Record<string, unknown>,
  env?: NodeJS.ProcessEnv
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-B', helperPath], {
      env: { ...(env ?? process.env), PYTHONDONTWRITEBYTECODE: '1' }
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d) => (stdout += d.toString('utf8')))
    child.stderr?.on('data', (d) => (stderr += d.toString('utf8')))
    child.on('error', reject)
    child.on('close', (code) => resolve({ status: code ?? -1, stdout, stderr }))
    child.stdin?.end(JSON.stringify(req))
  })
}

function runHelperSync<T = Record<string, unknown>>(req: Record<string, unknown>, env?: NodeJS.ProcessEnv): T {
  const proc = spawnSync('python3', ['-B', helperPath], {
    input: JSON.stringify(req),
    encoding: 'utf8',
    env: { ...(env ?? process.env), PYTHONDONTWRITEBYTECODE: '1' }
  })
  assert.equal(proc.status, 0, proc.stderr)
  return JSON.parse(proc.stdout.trim()) as T
}

test('Security Probe 1b: remote-helper.py git_sync passes -c credential.helper= and keeps ~/.git-credentials empty', async () => {
  const gitExecPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim()
  const httpBackend = path.join(gitExecPath, 'git-http-backend')
  const hasBackend = await fs.stat(httpBackend).then((s) => s.isFile(), () => false)
  if (!hasBackend) return

  const token = 'ol_py_probe_secret_12345'
  const serverRoot = path.join(tmp, 'py-http-root')
  const bareRepo = path.join(serverRoot, 'paper.git')
  const seedRepo = path.join(tmp, 'py-seed')
  const clientRepo = path.join(tmp, 'py-client')
  const fakeHome = path.join(tmp, 'py-home')
  await fs.mkdir(serverRoot, { recursive: true })
  await fs.mkdir(fakeHome, { recursive: true })

  execFileSync('git', ['init', '--bare', '--initial-branch=master', bareRepo], { stdio: 'ignore' })
  execFileSync('git', ['clone', bareRepo, seedRepo], { stdio: 'ignore' })
  execFileSync('git', ['-C', seedRepo, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', seedRepo, 'config', 'user.name', 'Alice'])
  await fs.writeFile(path.join(seedRepo, 'main.tex'), 'v1\n')
  execFileSync('git', ['-C', seedRepo, 'add', 'main.tex'])
  execFileSync('git', ['-C', seedRepo, 'commit', '-m', 'v1'])
  execFileSync('git', ['-C', seedRepo, 'push', 'origin', 'HEAD:master'])

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || ''
    const expectedAuth = `Basic ${Buffer.from(`git:${token}`).toString('base64')}`
    if (auth !== expectedAuth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Overleaf"' })
      res.end('Unauthorized')
      return
    }
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1')
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const child = spawn(httpBackend, [], {
        env: {
          ...process.env,
          GIT_PROJECT_ROOT: serverRoot,
          GIT_HTTP_EXPORT_ALL: '1',
          PATH_INFO: urlObj.pathname,
          QUERY_STRING: urlObj.searchParams.toString(),
          REQUEST_METHOD: req.method || 'GET',
          CONTENT_TYPE: req.headers['content-type'] || '',
          CONTENT_LENGTH: String(Buffer.concat(chunks).length),
          REMOTE_USER: 'git'
        }
      })
      if (chunks.length > 0) child.stdin.end(Buffer.concat(chunks))
      else child.stdin.end()
      const outBufs: Buffer[] = []
      child.stdout.on('data', (d: Buffer) => outBufs.push(d))
      child.on('close', () => {
        const full = Buffer.concat(outBufs)
        const sepIdx = full.indexOf('\r\n\r\n')
        const sepLen = sepIdx !== -1 ? 4 : 2
        const hdrEnd = sepIdx !== -1 ? sepIdx : full.indexOf('\n\n')
        const hdrText = hdrEnd !== -1 ? full.slice(0, hdrEnd).toString('utf8') : ''
        const body = hdrEnd !== -1 ? full.slice(hdrEnd + sepLen) : full
        let status = 200
        const headers: Record<string, string> = {}
        for (const line of hdrText.split(/\r?\n/)) {
          const idx = line.indexOf(':')
          if (idx > 0) {
            const k = line.slice(0, idx).trim()
            const v = line.slice(idx + 1).trim()
            if (k.toLowerCase() === 'status') status = Number.parseInt(v, 10) || 200
            else headers[k] = v
          }
        }
        res.writeHead(status, headers)
        res.end(body)
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as { port: number }
  try {
    execFileSync('git', ['clone', `file://${bareRepo}`, clientRepo], { stdio: 'ignore' })
    execFileSync('git', ['-C', clientRepo, 'config', 'credential.helper', 'store'])
    execFileSync('git', ['-C', clientRepo, 'remote', 'set-url', 'origin', `http://127.0.0.1:${addr.port}/paper.git`])

    const proc = await runHelperAsync(
      {
        op: 'git_sync',
        workspaceRoot: clientRepo,
        action: 'fetch',
        remote: 'origin',
        branch: 'master',
        targetBranch: 'master',
        credential: { kind: 'askpass-token', token }
      },
      { ...process.env, HOME: fakeHome }
    )
    assert.equal(proc.status, 0, proc.stderr)
    const out = JSON.parse(proc.stdout.trim()) as { ok: boolean }
    assert.equal(out.ok, true)
    const creds = await fs.readFile(path.join(fakeHome, '.git-credentials'), 'utf8').catch(() => null)
    assert.equal(creds, null, 'remote-helper.py must pass -c credential.helper= so ~/.git-credentials is never written')
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})

test('Security Probe 2b: remote-helper.py gh_exec passes -f (never -F) for string fields and redacts stderr/body', async () => {
  const fakeBin = path.join(tmp, 'py-fake-gh-bin')
  await fs.mkdir(fakeBin, { recursive: true })
  const fakeGh = path.join(fakeBin, 'gh')
  const leakedToken = `ghp_${'Z'.repeat(36)}`
  await fs.writeFile(
    fakeGh,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === '-F') {
    const kv = args[i + 1] || '';
    if (!/^\\w+=\\d+$/.test(kv)) {
      process.stderr.write('Non-integer passed with -F: ' + kv);
      process.exit(3);
    }
  }
}
process.stderr.write('token leak test ${leakedToken}');
process.stdout.write('HTTP/1.1 200 OK\\r\\n\\r\\n' + JSON.stringify({ ok: true, args }));
`,
    { mode: 0o755 }
  )

  const ws = path.join(tmp, 'py-gh-ws')
  await fs.mkdir(ws, { recursive: true })
  const out = runHelperSync<{ ok: boolean; body: string; stderr: string }>(
    {
      op: 'gh_exec',
      workspaceRoot: ws,
      action: 'api',
      hostname: 'github.com',
      method: 'POST',
      endpoint: 'graphql',
      fields: { query: 'query { viewer { login } }' },
      intFields: { number: 42 }
    },
    { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}` }
  )
  assert.equal(out.ok, true)
  const bodyObj = JSON.parse(out.body) as { args: string[] }
  const fIdx = bodyObj.args.indexOf('-f')
  assert.notEqual(fIdx, -1, 'Expected -f for string field')
  assert.equal(bodyObj.args[fIdx + 1], 'query=query { viewer { login } }')
  assert.ok(!out.stderr.includes(leakedToken), 'gh_exec stderr must be redacted')
})

test('Security Probe 3: gitDiffStat, gitDiff, and remote-helper.py git_diff_stat include -- before file pathspecs', async () => {
  const repo = path.join(tmp, 'dash-file-repo')
  await fs.mkdir(repo, { recursive: true })
  execFileSync('git', ['init', repo], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Alice'])
  await fs.writeFile(path.join(repo, '-evil.tex'), 'line 1\n')
  execFileSync('git', ['-C', repo, 'add', '--', '-evil.tex'])
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'])
  await fs.writeFile(path.join(repo, '-evil.tex'), 'line 1\nline 2\n')

  const backend = new LocalCollabBackend(repo)
  const ds = await backend.gitDiffStat({ base: 'HEAD', target: 'WORKTREE', file: '-evil.tex' })
  assert.equal(ds.numstat.length, 1)
  assert.equal(ds.numstat[0].rel, '-evil.tex')

  const gd = await gitDiff({ projectDir: repo, transport: new LocalTransport(), baseRev: 'HEAD', targetRev: 'WORKTREE', file: '-evil.tex' })
  assert.equal(gd.files.length, 1)
  assert.equal(gd.files[0].file, '-evil.tex')

  const pyOut = runHelperSync<{ ok: boolean; numstat: Array<{ rel: string }> }>({
    op: 'git_diff_stat',
    workspaceRoot: repo,
    base: 'HEAD',
    target: 'WORKTREE',
    file: '-evil.tex'
  })
  assert.equal(pyOut.ok, true)
  assert.equal(pyOut.numstat.length, 1)
  assert.equal(pyOut.numstat[0].rel, '-evil.tex')
})

test('Security Probe 4b: LocalCollabBackend.writeReviewTree enforces strict REVIEW_WRITE_REL_RE', async () => {
  const repo = path.join(tmp, 'local-write-re')
  await fs.mkdir(repo, { recursive: true })
  const backend = new LocalCollabBackend(repo)
  for (const badRel of ['.lumen-review/other/x.json', '.lumen-review/threads/bad$id.json', '.lumen-review/threads/../x.json']) {
    await assert.rejects(
      () => backend.writeReviewTree({ writes: [{ rel: badRel, text: '{}' }], deletes: [] }),
      `Expected LocalCollabBackend.writeReviewTree to reject ${badRel}`
    )
  }
})

test('Security Probe 5: redact() scrubs secrets from error paths in backend.ts, sync.ts, register.ts, and gh/cli.ts', async () => {
  const repo = path.join(tmp, 'redact-err-repo')
  await fs.mkdir(repo, { recursive: true })
  execFileSync('git', ['init', repo], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Alice'])
  await fs.writeFile(path.join(repo, 'main.tex'), 'hi\n')
  execFileSync('git', ['-C', repo, 'add', 'main.tex'])
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'])

  const olSecret = 'ol_secret_stderr_998877'
  const bare = path.join(tmp, 'redact-bare.git')
  execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' })
  const leakUploadPack = path.join(tmp, 'leak-uploadpack.sh')
  await fs.writeFile(
    leakUploadPack,
    `#!/bin/sh
echo "fatal: auth failed for https://git:${olSecret}@git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1" >&2
exit 1
`,
    { mode: 0o755 }
  )
  execFileSync('git', ['-C', repo, 'remote', 'add', 'overleaf', `file://${bare}`])
  execFileSync('git', ['-C', repo, 'config', 'remote.overleaf.uploadpack', leakUploadPack])

  const backend = new LocalCollabBackend(repo)
  const lsRes = await backend.gitSync({
    action: 'ls_remote',
    remote: 'overleaf',
    branch: 'master',
    credential: { kind: 'askpass-token', token: olSecret }
  })
  assert.equal(lsRes.ok, false)
  assert.ok(!(lsRes.stderr ?? '').includes(olSecret), 'backend.gitSync stderr must redact token/userinfo')

  const leakyTransport = {
    kind: 'ssh',
    async execHelper(op: string) {
      if (op === 'collab_probe') {
        return {
          ok: true,
          isGitRepo: true,
          topLevel: '/remote/paper',
          projectRelToTop: '',
          branch: 'master',
          head: 'a'.repeat(40),
          upstream: null,
          remotes: [{ name: 'overleaf', fetchUrl: 'https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1', pushUrl: null }],
          trackingCounts: null,
          fetchHeadMtimeMs: null,
          gitConfigMtimeMs: 1,
          overleafSyncFile: null,
          review: { legacy: false, v2: false, tracked: false, ignored: false, uncommitted: 0 },
          ghPath: null
        }
      }
      if (op === 'git_sync') {
        return { ok: false, code: 128, stderr: `fatal: unable to access https://git:${olSecret}@git.overleaf.com/proj` }
      }
      return { ok: true, ahead: 0, behind: 0, numstat: [], eol: [], hunks: [] }
    }
  } as unknown as import('../transport/index').CompileTransport

  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'secrets:own'],
    secrets: { overleaf_git_token: olSecret }
  })
  let capturedOrca!: OrcaWorkerApi
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        capturedOrca = orca
        registerCollabHandlers(orca, {
          resolveTarget: async () => ({
            projectDir: '/remote/paper',
            rootDir: '/remote/paper',
            workspace: null,
            transport: leakyTransport
          })
        })
      }
    },
    { host }
  )
  try {
    const fetchRes = await collabFetch({ orca: capturedOrca, projectDir: '/remote/paper', transport: leakyTransport })
    assert.ok(!(fetchRes.message ?? '').includes(olSecret), 'collabFetch message must redact secret')
    const pullRes = await collabPull({ orca: capturedOrca, projectDir: '/remote/paper', transport: leakyTransport, mode: 'ff-only' })
    assert.ok(!(pullRes.message ?? '').includes(olSecret), 'collabPull message must redact secret')
    const verifyRes = (await worker.request('collab.verifyOverleafToken', {})) as { ok: boolean; message?: string }
    assert.equal(verifyRes.ok, false)
    assert.ok(!(verifyRes.message ?? '').includes(olSecret), 'verifyOverleafToken message must redact secret')
  } finally {
    await worker.deactivate()
  }

  const errGh = path.join(tmp, 'err-gh')
  const ghTok = `ghp_${'Q'.repeat(36)}`
  await fs.writeFile(
    errGh,
    `#!/usr/bin/env node
process.stderr.write('Authorization: Bearer ${ghTok}\\n');
process.exit(1);
`,
    { mode: 0o755 }
  )
  const ghRes = await runGh('user', { host: 'github.com', runner: 'local', ghPath: errGh })
  assert.equal(ghRes.ok, false)
  assert.ok(!(ghRes.error ?? '').includes(ghTok), 'runGh error must redact GitHub token')
})

test('Adversarial remote-helper.py probes: symlink escapes, NUL/oversized commit msgs, -x injection, malformed agent JSON', async () => {
  const ws = path.join(tmp, 'adv-py-ws')
  const outside = path.join(tmp, 'adv-py-outside')
  await fs.mkdir(ws, { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  await fs.writeFile(path.join(outside, 'secret.json'), '{"secret":true}\n')
  execFileSync('git', ['init', ws], { stdio: 'ignore' })
  execFileSync('git', ['-C', ws, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', ws, 'config', 'user.name', 'Alice'])
  await fs.writeFile(path.join(ws, 'main.tex'), '\\documentclass{article}\\begin{document}Hi\\end{document}\n')
  execFileSync('git', ['-C', ws, 'add', 'main.tex'])
  execFileSync('git', ['-C', ws, 'commit', '-m', 'init'])

  // Symlinked directory & root escape in .lumen-review/
  await fs.mkdir(path.join(ws, '.lumen-review'), { recursive: true })
  await fs.symlink(outside, path.join(ws, '.lumen-review', 'threads'))
  const readSymDir = runHelperSync<{ ok: boolean; files: unknown[] }>({ op: 'review_tree_read', workspaceRoot: ws })
  assert.equal(readSymDir.ok, true)
  assert.equal(readSymDir.files.length, 0)
  const writeSymDir = runHelperSync<{ ok: boolean }>({
    op: 'review_tree_write',
    workspaceRoot: ws,
    writes: [{ rel: '.lumen-review/threads/t_esc.json', text: '{}' }],
    deletes: []
  })
  assert.equal(writeSymDir.ok, false)
  assert.equal(await fs.stat(path.join(outside, 't_esc.json')).then(() => true, () => false), false)
  await fs.unlink(path.join(ws, '.lumen-review', 'threads'))
  await fs.rmdir(path.join(ws, '.lumen-review'))

  // NUL / >200 char / blank commit messages rejected by git_commit_paths
  await fs.mkdir(path.join(ws, '.lumen-review'), { recursive: true })
  await fs.writeFile(path.join(ws, '.lumen-review', 'manifest.json'), '{"schema":2}\n')
  for (const badMsg of ['ok\0bad', 'a'.repeat(201), '   \t\n']) {
    const cm = runHelperSync<{ ok: boolean; error?: string }>({
      op: 'git_commit_paths',
      workspaceRoot: ws,
      message: badMsg
    })
    assert.equal(cm.ok, false)
  }

  // Option injection -x rejected in gh_exec, git_sync, git_diff_stat
  for (const req of [
    { op: 'gh_exec', workspaceRoot: ws, action: 'api', hostname: '-x', endpoint: 'user' },
    { op: 'gh_exec', workspaceRoot: ws, action: 'api', hostname: 'github.com', endpoint: '-x' },
    { op: 'gh_exec', workspaceRoot: ws, action: 'api', hostname: 'github.com', method: '-x', endpoint: 'user' },
    { op: 'git_sync', workspaceRoot: ws, action: 'fetch', remote: '-x', branch: 'main' },
    { op: 'git_sync', workspaceRoot: ws, action: 'fetch', remote: 'origin', branch: '-x' },
    { op: 'git_diff_stat', workspaceRoot: ws, base: '-x', target: 'HEAD' },
    { op: 'git_diff_stat', workspaceRoot: ws, base: 'HEAD', target: '-x' }
  ]) {
    const res = runHelperSync<{ ok: boolean }>(req)
    assert.equal(res.ok, false)
  }

  // Malformed JSON in agent_suggestions_read returns raw text safely without crashing, and skips symlinks
  const sdir = path.join(ws, '.lumen', 'agent-suggestions')
  await fs.mkdir(sdir, { recursive: true })
  await fs.writeFile(path.join(sdir, 'broken.json'), '{not valid json')
  await fs.symlink(path.join(outside, 'secret.json'), path.join(sdir, 'sym.json'))
  const agRead = runHelperSync<{ ok: boolean; files: Array<{ name: string; text: string }> }>({
    op: 'agent_suggestions_read',
    workspaceRoot: ws
  })
  assert.equal(agRead.ok, true)
  assert.deepEqual(
    agRead.files.map((f) => f.name),
    ['broken.json']
  )
})

test('Adversarial markup.ts probes: nested braces, \\iffalse, verbatim blocks, and \\section{Title} export guard', () => {
  const nestedDoc = [
    '\\section{Title}',
    'Text \\comment[id=a]{foo {bar} baz} more \\comment[id=b, comment={outer {inner}}]{alpha {beta {gamma}}}.',
    '\\iffalse \\added{fake} \\fi',
    '\\iffalse \\iftrue \\added{nested-false} \\fi \\deleted{still-false} \\fi',
    '\\begin{verbatim}',
    '\\added{inside-verbatim}',
    '% REVIEW[Fake]: inside verbatim',
    '\\end{verbatim}',
    '\\begin{verbatim*}',
    '\\deleted{inside-verbatim-star}',
    '\\end{verbatim*}',
    '\\begin{lstlisting}[language=TeX]',
    '\\replaced{x}{y}',
    '\\end{lstlisting}'
  ].join('\n')
  const parsed = parseLatexReviewMarkup(nestedDoc, 'main.tex')
  assert.equal(parsed.threads.length, 2)
  assert.equal(parsed.threads[0].messages[0].text, 'foo {bar} baz')
  assert.equal(parsed.threads[1].messages[0].text, 'alpha {beta {gamma}}')
  assert.equal(parsed.suggestions.length, 0)

  const secDoc = '\\documentclass{article}\n\\begin{document}\n\\section{Title}\n\\subsection[Short]{Nested {Title}}\n\\end{document}\n'
  const exp = exportLatexReviewMarkup({
    files: [{ rel: 'main.tex', text: secDoc, sha256: 'sha1' }],
    threads: [
      {
        id: 't_sec',
        anchor: { file: 'main.tex', line: 3, startCol: 9, endCol: 14, anchorText: 'Title', beforeText: '\\section{', afterText: '}', originalText: 'Title' },
        status: 'open',
        source: 'local',
        createdAt: 1,
        updatedAt: 1,
        messages: [{ id: 'm1', author: 'A', text: 'Rename section', createdAt: 1 }]
      }
    ],
    suggestions: [
      {
        id: 's_sec',
        anchor: { file: 'main.tex', line: 4, startCol: 26, endCol: 33, anchorText: '{Title}', beforeText: 'Nested ', afterText: '}', originalText: '{Title}' },
        proposedText: '{Heading}',
        author: 'A',
        status: 'pending',
        source: 'local',
        createdAt: 1,
        updatedAt: 1
      }
    ],
    ids: ['t_sec', 's_sec'],
    style: 'changes'
  })
  assert.equal(exp.files.length, 0)
  assert.deepEqual(exp.skipped, [
    { id: 's_sec', reason: 'section_title' },
    { id: 't_sec', reason: 'section_title' }
  ])
})

test('Milestone 1 Security: gitIgnoreWrite local rejects symlinks & writes atomically, gitResolveMerge rejects symlinked ancestors, collab.addRemote blocks injection', async () => {
  const repo = path.join(tmp, 'sec-m1-repo')
  const outside = path.join(tmp, 'sec-m1-outside')
  await fs.mkdir(repo, { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  await fs.writeFile(path.join(outside, 'target.txt'), 'untouched\n')
  execFileSync('git', ['init', repo], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Alice'])
  await fs.writeFile(path.join(repo, 'main.tex'), 'hi\n')
  execFileSync('git', ['-C', repo, 'add', 'main.tex'])
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'])

  // 1. gitIgnoreWrite local refuses symlinked .git/info/exclude
  const infoDir = path.join(repo, '.git', 'info')
  await fs.mkdir(infoDir, { recursive: true })
  const exclPath = path.join(infoDir, 'exclude')
  await fs.rm(exclPath, { force: true }).catch(() => {})
  await fs.symlink(path.join(outside, 'target.txt'), exclPath)
  const backend = new LocalCollabBackend(repo)
  const ignRes = await backend.gitIgnoreWrite({ scope: 'local', text: '*.aux\n' })
  assert.equal(ignRes.ok, false)
  assert.equal(await fs.readFile(path.join(outside, 'target.txt'), 'utf8'), 'untouched\n')

  // 2. gitResolveMerge refuses symlinked ancestor directory
  await fs.symlink(outside, path.join(repo, 'symdir'))
  await assert.rejects(
    () =>
      backend.gitResolveMerge({
        action: 'complete',
        resolutions: [{ rel: 'symdir/sub/pwn.tex', text: 'evil' }]
      }),
    /not_permitted/
  )
  assert.equal(await fs.stat(path.join(outside, 'sub', 'pwn.tex')).then(() => true, () => false), false)

  // 3. collab.addRemote rejects -- option injection and userinfo @
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'secrets:own'],
    results: { 'secrets.protection': { status: 'os-keyring' } }
  })
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        registerCollabHandlers(orca, {
          resolveTarget: async () => ({
            projectDir: repo,
            rootDir: repo,
            workspace: null,
            transport: new LocalTransport()
          })
        })
      }
    },
    { host }
  )
  try {
    await assert.rejects(
      () => worker.request('collab.addRemote', { name: '--upload-pack=evil', urlOrId: 'https://github.com/a/b.git' }),
      /invalid_params/
    )
    await assert.rejects(
      () => worker.request('collab.addRemote', { name: 'origin', urlOrId: 'https://user:tok@github.com/a/b.git' }),
      /invalid_params/
    )
    await assert.rejects(
      () => worker.request('collab.addRemote', { name: 'origin', urlOrId: 'ext::sh -c id' }),
      /invalid_params/
    )
  } finally {
    await worker.deactivate()
  }
})
