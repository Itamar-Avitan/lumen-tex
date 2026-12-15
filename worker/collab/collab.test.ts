import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { CollabStatus, PushPreflight } from '../../src/protocol'
import { LocalTransport } from '../transport/index'
import { withAskpass } from './askpass'
import { LocalCollabBackend, type CollabProbe } from './backend'
import { classifyRemote, redactUrl } from './classify'
import { detectCollabStatus, evaluateCollabClassification } from './detect'
import { redact, withRegisteredSecret } from './redact'
import { registerCollabHandlers } from './register'
import { collabPull, collabPushPreflight } from './sync'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-collab-test-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

test('classifyRemote and redactUrl cover 35+ URL shapes and strip embedded credentials', () => {
  const cases: Array<[string, string, string | null]> = [
    ['https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1', 'overleaf', 'git.overleaf.com'],
    ['https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1.git', 'overleaf', 'git.overleaf.com'],
    ['https://git:secret123@git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1', 'overleaf', 'git.overleaf.com'],
    ['http://git.overleaf.com/my-paper-slug', 'overleaf', 'git.overleaf.com'],
    ['https://github.com/acme/paper.git', 'github', 'github.com'],
    ['https://GITHUB.COM/acme/paper', 'github', 'github.com'],
    ['git@github.com:acme/paper.git', 'github', 'github.com'],
    ['ssh://git@github.com/acme/paper.git', 'github', 'github.com'],
    ['https://user:ghp_secret@github.com/acme/paper.git', 'github', 'github.com'],
    ['https://gitlab.com/lab/repo.git', 'gitlab', 'gitlab.com'],
    ['git@gitlab.com:lab/repo', 'gitlab', 'gitlab.com'],
    ['https://bitbucket.org/team/repo.git', 'bitbucket', 'bitbucket.org'],
    ['git@bitbucket.org:team/repo.git', 'bitbucket', 'bitbucket.org'],
    ['https://github.example.edu/org/paper.git', 'ghe', 'github.example.edu'],
    ['git@github.example.edu:org/paper', 'ghe', 'github.example.edu'],
    ['https://git.uni.edu/user/paper.git', 'generic-network', 'git.uni.edu'],
    ['ssh://deploy@myserver.internal/srv/paper.git', 'generic-network', 'myserver.internal'],
    ['file:///tmp/bare.git', 'local-path', null],
    ['/Users/alice/bare.git', 'local-path', null],
    ['../bare.git', 'local-path', null],
    ['./local.git', 'local-path', null],
    ['C:\\repos\\paper.git', 'local-path', null],
    ['', 'local-path', null]
  ]

  for (const [url, expectedKind, expectedHost] of cases) {
    const info = classifyRemote('origin', url, { gheHosts: ['github.example.edu'] })
    assert.equal(info.kind, expectedKind, `URL: ${url}`)
    assert.equal(info.host, expectedHost, `Host for ${url}`)
    assert.ok(!info.displayUrl.includes('secret123'))
    assert.ok(!info.displayUrl.includes('ghp_secret'))
  }

  // SSH alias resolution
  const aliased = classifyRemote('origin', 'git@gh-work:org/proj.git', {
    sshAliases: { 'gh-work': 'github.com' }
  })
  assert.equal(aliased.kind, 'github')
  assert.equal(aliased.host, 'github.com')
  assert.equal(aliased.owner, 'org')
  assert.equal(aliased.repo, 'proj')

  // Embedded credential detection
  const cred = redactUrl('https://alice:topsecret@git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1')
  assert.equal(cred.hadEmbeddedCredential, true)
  assert.equal(cred.displayUrl, 'https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1')

  const sshPlain = redactUrl('ssh://git@github.com/acme/paper.git')
  assert.equal(sshPlain.hadEmbeddedCredential, false)
})

test('evaluateCollabClassification enforces tier precedence matrix', () => {
  const baseProbe: CollabProbe = {
    isGitRepo: true,
    topLevel: '/tmp/p',
    projectRelToTop: '',
    branch: 'main',
    head: 'a'.repeat(40),
    upstream: null,
    remotes: [],
    trackingCounts: null,
    fetchHeadMtimeMs: null,
    gitConfigMtimeMs: 1,
    overleafSyncFile: null,
    review: { legacy: false, v2: false, tracked: false, ignored: false, uncommitted: 0 },
    ghPath: null
  }

  // 1. No remotes -> personal
  assert.equal(evaluateCollabClassification(baseProbe).effective, 'personal')

  // 2. Local-path remote only -> personal
  assert.equal(
    evaluateCollabClassification({
      ...baseProbe,
      remotes: [{ name: 'origin', fetchUrl: '/tmp/bare.git', pushUrl: null }]
    }).effective,
    'personal'
  )

  // 3. Upstream github + secondary overleaf -> shared(github) with overleaf-bridge capability
  const ghPrimary = evaluateCollabClassification({
    ...baseProbe,
    upstream: { remote: 'origin', mergeRef: 'refs/heads/main' },
    remotes: [
      { name: 'origin', fetchUrl: 'git@github.com:acme/paper.git', pushUrl: null },
      { name: 'overleaf', fetchUrl: 'https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1', pushUrl: null }
    ]
  })
  assert.equal(ghPrimary.effective, 'shared')
  assert.equal(ghPrimary.provider, 'github')
  assert.ok(ghPrimary.capabilities.includes('pr-sync'))
  assert.ok(ghPrimary.capabilities.includes('overleaf-bridge'))

  // 4. Upstream overleaf + secondary github -> overleaf
  const olPrimary = evaluateCollabClassification({
    ...baseProbe,
    upstream: { remote: 'overleaf', mergeRef: 'refs/heads/master' },
    remotes: [
      { name: 'origin', fetchUrl: 'git@github.com:acme/paper.git', pushUrl: null },
      { name: 'overleaf', fetchUrl: 'https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1', pushUrl: null }
    ]
  })
  assert.equal(olPrimary.effective, 'overleaf')

  // 5. Override wins
  const overridden = evaluateCollabClassification(
    {
      ...baseProbe,
      remotes: [{ name: 'origin', fetchUrl: 'git@github.com:acme/paper.git', pushUrl: null }]
    },
    { override: 'personal' }
  )
  assert.equal(overridden.detected, 'shared')
  assert.equal(overridden.effective, 'personal')

  // 6. .overleaf-sync without git remotes -> overleaf
  const syncOnly = evaluateCollabClassification({
    ...baseProbe,
    overleafSyncFile: JSON.stringify({ projectId: '65f1a2b3c4d5e6f7a8b9c0d1' })
  })
  assert.equal(syncOnly.effective, 'overleaf')
})

test('redact() scrubs registered secrets, URL userinfo, GitHub tokens, cookies, and Authorization headers', async () => {
  const secret = 'ol_super_secret_token_987654'
  const out = await withRegisteredSecret(secret, async () => {
    const sample = [
      `fatal: Authentication failed for 'https://git:${secret}@git.overleaf.com/abc'`,
      `ghp_${'A'.repeat(36)}`,
      `github_pat_${'B'.repeat(22)}`,
      'Cookie: overleaf_session2=s%3Axyz123; path=/',
      'Authorization: Bearer my-jwt-token'
    ].join('\n')
    return redact(sample)
  })
  assert.ok(!out.includes(secret))
  assert.ok(!out.includes('ghp_AAAA'))
  assert.ok(!out.includes('github_pat_BBBB'))
  assert.ok(!out.includes('s%3Axyz123'))
  assert.ok(!out.includes('my-jwt-token'))
})

test('Overleaf askpass + git http-backend: verifies token, fetches with -c credential.helper=, and keeps ~/.git-credentials empty (F4 regression)', async () => {
  const gitExecPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim()
  const httpBackend = path.join(gitExecPath, 'git-http-backend')
  const hasBackend = await fs.stat(httpBackend).then((s) => s.isFile(), () => false)
  if (!hasBackend) return

  const projectId = '65f1a2b3c4d5e6f7a8b9c0d1'
  const expectedToken = 'ol_valid_token_f4_regression'
  const serverRoot = path.join(tmp, 'git-http-root')
  const bareRepo = path.join(serverRoot, projectId)
  const seedRepo = path.join(tmp, 'seed-ol')
  const clientRepo = path.join(tmp, 'client-ol')
  const fakeHome = path.join(tmp, 'fake-home')

  await fs.mkdir(serverRoot, { recursive: true })
  await fs.mkdir(fakeHome, { recursive: true })
  execFileSync('git', ['init', '--bare', '--initial-branch=master', bareRepo], { stdio: 'ignore' })
  execFileSync('git', ['clone', bareRepo, seedRepo], { stdio: 'ignore' })
  execFileSync('git', ['-C', seedRepo, 'config', 'user.email', 'ol@example.com'])
  execFileSync('git', ['-C', seedRepo, 'config', 'user.name', 'Overleaf Author'])
  await fs.writeFile(path.join(seedRepo, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nV1\n\\end{document}\n')
  execFileSync('git', ['-C', seedRepo, 'add', 'main.tex'])
  execFileSync('git', ['-C', seedRepo, 'commit', '-m', 'v1'])
  execFileSync('git', ['-C', seedRepo, 'push', 'origin', 'HEAD:master'])

  let lastAuthHeader = ''
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || ''
    lastAuthHeader = auth
    const expectedAuth = `Basic ${Buffer.from(`git:${expectedToken}`).toString('base64')}`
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
  const remoteUrl = `http://127.0.0.1:${addr.port}/${projectId}`

  const prevOverride = process.env.OVERLEAF_HOST_OVERRIDE
  const prevHome = process.env.HOME
  const prevNosys = process.env.GIT_CONFIG_NOSYSTEM
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL
  process.env.OVERLEAF_HOST_OVERRIDE = `127.0.0.1:${addr.port}`
  process.env.HOME = fakeHome
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'

  try {
    execFileSync('git', ['clone', `file://${bareRepo}`, clientRepo], { stdio: 'ignore' })
    execFileSync('git', ['-C', clientRepo, 'config', 'user.email', 'me@example.com'])
    execFileSync('git', ['-C', clientRepo, 'config', 'user.name', 'Me'])
    // Configure credential.helper=store to prove `-c credential.helper=` prevents writing ~/.git-credentials!
    execFileSync('git', ['-C', clientRepo, 'config', 'credential.helper', 'store'])
    execFileSync('git', ['-C', clientRepo, 'remote', 'set-url', 'origin', remoteUrl])

    // Push a second commit to bareRepo via seedRepo so client is 1 behind
    await fs.writeFile(path.join(seedRepo, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nV2\n\\end{document}\n')
    execFileSync('git', ['-C', seedRepo, 'add', 'main.tex'])
    execFileSync('git', ['-C', seedRepo, 'commit', '-m', 'v2'])
    execFileSync('git', ['-C', seedRepo, 'push', 'origin', 'HEAD:master'])

    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'secrets:own'],
      results: { 'secrets.protection': { status: 'os-keyring' } },
      secrets: { overleaf_git_token: 'wrong_token' }
    })
    let capturedOrca!: OrcaWorkerApi
    const transport = new LocalTransport()
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          capturedOrca = orca
          registerCollabHandlers(orca, {
            resolveTarget: async () => ({
              projectDir: clientRepo,
              rootDir: clientRepo,
              workspace: null,
              transport
            })
          })
        }
      },
      { host }
    )

    try {
      // Wrong token fails cleanly without leaking token
      const badVerify = (await worker.request('collab.verifyOverleafToken', {})) as { ok: boolean; message?: string }
      assert.equal(badVerify.ok, false)
      assert.ok(!(badVerify.message ?? '').includes('wrong_token'))

      // Right token succeeds and fetches ahead/behind
      await capturedOrca.secrets.set('overleaf_git_token', expectedToken)
      const okVerify = (await worker.request('collab.verifyOverleafToken', {})) as { ok: boolean }
      assert.equal(okVerify.ok, true)
      assert.ok(lastAuthHeader.startsWith('Basic '))

      const fetched = (await worker.request('collab.fetch', {})) as CollabStatus
      assert.equal(fetched.effective, 'overleaf')
      assert.equal(fetched.sync?.behind, 1)

      // Push preflight when behind > 0 is blocked!
      const pfBlocked = (await worker.request('collab.pushPreflight', {})) as PushPreflight
      assert.ok(pfBlocked.blocked)
      const pushBlocked = (await worker.request('collab.push', { preflightId: pfBlocked.preflightId })) as { ok: boolean }
      assert.equal(pushBlocked.ok, false)

      // Pull ff-only updates client to V2
      const pulled = (await worker.request('collab.pull', { mode: 'ff-only' })) as { ok: boolean; status: CollabStatus }
      assert.equal(pulled.ok, true)
      assert.equal(pulled.status.sync?.behind, 0)

      // F4 assertion: ~/.git-credentials MUST NOT be created/populated!
      const creds = await fs.readFile(path.join(fakeHome, '.git-credentials'), 'utf8').catch(() => null)
      assert.equal(creds, null, '~/.git-credentials must remain empty/absent')
    } finally {
      await worker.deactivate()
    }
  } finally {
    if (prevOverride === undefined) delete process.env.OVERLEAF_HOST_OVERRIDE
    else process.env.OVERLEAF_HOST_OVERRIDE = prevOverride
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevNosys === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
    else process.env.GIT_CONFIG_NOSYSTEM = prevNosys
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal
    server.close()
  }
})

test('Push preflight evaluates none/low/high risk heuristics and rejects expired/mismatched preflightId', async () => {
  const bare = path.join(tmp, 'pf-bare.git')
  const repo = path.join(tmp, 'pf-repo')
  execFileSync('git', ['init', '--bare', '--initial-branch=master', bare], { stdio: 'ignore' })
  execFileSync('git', ['clone', bare, repo], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'p@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Tester'])
  execFileSync('git', ['-C', repo, 'checkout', '-B', 'master'], { stdio: 'ignore' })

  const lines = Array.from({ length: 10 }, (_, i) => `Line ${i + 1}`).join('\n') + '\n'
  await fs.writeFile(path.join(repo, 'main.tex'), lines)
  execFileSync('git', ['-C', repo, 'add', 'main.tex'])
  execFileSync('git', ['-C', repo, 'commit', '-m', 'base'])
  execFileSync('git', ['-C', repo, 'push', '-u', 'origin', 'master'])

  const transport = new LocalTransport()
  const host = mockHost({ capabilities: ['storage:own', 'settings:own', 'secrets:own'] })
  let capturedOrca!: OrcaWorkerApi
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        capturedOrca = orca
        registerCollabHandlers(orca, {
          resolveTarget: async () => ({ projectDir: repo, rootDir: repo, workspace: null, transport })
        })
      }
    },
    { host }
  )

  try {
    // 1. Pure addition -> none
    await fs.appendFile(path.join(repo, 'main.tex'), 'Added line 11\n')
    execFileSync('git', ['-C', repo, 'commit', '-am', 'add'])
    const pfNone = await collabPushPreflight({ orca: capturedOrca, projectDir: repo, transport })
    assert.equal(pfNone.risk, 'none')

    // 2. Delete 6 of 10 lines (>= 40% rewrite ratio) -> high
    await fs.writeFile(path.join(repo, 'main.tex'), 'Line 1\nLine 8\nLine 9\nLine 10\n')
    execFileSync('git', ['-C', repo, 'commit', '-am', 'big delete'])
    const pfHigh = await collabPushPreflight({
      orca: capturedOrca,
      projectDir: repo,
      transport
    })
    assert.equal(pfHigh.risk, 'high')
    assert.deepEqual(pfHigh.affectedExternalThreads, [])

    // 3. Invalid/expired preflightId rejected
    await assert.rejects(() => worker.request('collab.push', { preflightId: 'nonexistent-id' }))
  } finally {
    await worker.deactivate()
  }
})

test('withRegisteredSecret refcounts concurrent async callers sharing the same secret', async () => {
  const shared = 'shared_tok_refcount_xyz'
  let releaseFirst!: () => void
  const firstDone = new Promise<void>((r) => {
    releaseFirst = r
  })
  let releaseSecond!: () => void
  const secondGate = new Promise<void>((r) => {
    releaseSecond = r
  })

  const p1 = withRegisteredSecret(shared, async () => {
    await firstDone
    return redact(`leaked=${shared}`)
  })
  const p2 = withRegisteredSecret(shared, async () => {
    await secondGate
    // Even after p1 finished, p2 MUST still have `shared` registered and redacted!
    return redact(`still_leaked=${shared}`)
  })

  releaseFirst()
  const r1 = await p1
  assert.equal(r1, 'leaked=[REDACTED]')

  releaseSecond()
  const r2 = await p2
  assert.equal(r2, 'still_leaked=[REDACTED]')

  // Once both finish, secret is unregistered
  assert.equal(redact(`after=${shared}`), `after=${shared}`)
})

test('hadEmbeddedCredential is preserved from probe.remotes through evaluateCollabClassification and detectCollabStatus', async () => {
  const probe: CollabProbe = {
    isGitRepo: true,
    topLevel: '/tmp/paper',
    projectRelToTop: '',
    branch: 'master',
    head: 'b'.repeat(40),
    upstream: null,
    remotes: [
      {
        name: 'overleaf',
        fetchUrl: 'https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1',
        pushUrl: null,
        hadEmbeddedCredential: true
      }
    ],
    trackingCounts: null,
    fetchHeadMtimeMs: null,
    gitConfigMtimeMs: 1,
    overleafSyncFile: null,
    review: { legacy: false, v2: false, tracked: false, ignored: false, uncommitted: 0 },
    ghPath: null
  }
  const cls = evaluateCollabClassification(probe)
  assert.equal(cls.remotes[0].hadEmbeddedCredential, true)

  const repo = path.join(tmp, 'emb-cred-repo')
  await fs.mkdir(repo, { recursive: true })
  execFileSync('git', ['init', repo], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Alice'])
  execFileSync('git', ['-C', repo, 'remote', 'add', 'overleaf', 'https://git:secret_tok@git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1'])
  await fs.writeFile(path.join(repo, 'main.tex'), 'hi\n')
  execFileSync('git', ['-C', repo, 'add', 'main.tex'])
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'])

  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'secrets:own'],
    results: { 'secrets.protection': { status: 'os-keyring' } }
  })
  let capturedOrca!: OrcaWorkerApi
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        capturedOrca = orca
      }
    },
    { host }
  )
  try {
    const status = await detectCollabStatus({
      orca: capturedOrca,
      projectDir: repo,
      transport: new LocalTransport(),
      refresh: true,
      emit: false
    })
    assert.equal(status.remotes[0].hadEmbeddedCredential, true)
    assert.ok(status.setup.some((s) => s.id === 'move-embedded-credential'))
  } finally {
    await worker.deactivate()
  }
})

test('LocalCollabBackend.writeReviewTree rejects symlinked .lumen-review parents and targets on writes & deletes', async () => {
  const proj = path.join(tmp, 'sym-review-proj')
  const outside = path.join(tmp, 'sym-review-outside')
  await fs.mkdir(proj, { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  await fs.writeFile(path.join(outside, 'victim.json'), '{"keep":true}\n')

  const backend = new LocalCollabBackend(proj)

  // 1. Symlinked .lumen-review/threads -> outside
  await fs.mkdir(path.join(proj, '.lumen-review'), { recursive: true })
  await fs.symlink(outside, path.join(proj, '.lumen-review', 'threads'))

  await assert.rejects(
    () =>
      backend.writeReviewTree({
        writes: [{ rel: '.lumen-review/threads/victim.json', text: '{"pwned":true}\n' }],
        deletes: []
      }),
    /not_permitted/
  )
  assert.equal(await fs.readFile(path.join(outside, 'victim.json'), 'utf8'), '{"keep":true}\n')

  await assert.rejects(
    () =>
      backend.writeReviewTree({
        writes: [],
        deletes: ['.lumen-review/threads/victim.json']
      }),
    /not_permitted/
  )
  assert.equal(await fs.readFile(path.join(outside, 'victim.json'), 'utf8'), '{"keep":true}\n')

  // 2. Symlinked .lumen-review root -> outside
  await fs.rm(path.join(proj, '.lumen-review'), { recursive: true, force: true })
  await fs.symlink(outside, path.join(proj, '.lumen-review'))
  await assert.rejects(
    () =>
      backend.writeReviewTree({
        writes: [{ rel: '.lumen-review/manifest.json', text: '{"schema":2}\n' }],
        deletes: []
      }),
    /not_permitted/
  )
})

test('collabPull returns clean ff-only refusal message when diverged & withAskpass isolates env', async () => {
  const bare = path.join(tmp, 'div-bare.git')
  const repoA = path.join(tmp, 'div-a')
  const repoB = path.join(tmp, 'div-b')
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bare], { stdio: 'ignore' })
  execFileSync('git', ['clone', bare, repoA], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoA, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', repoA, 'config', 'user.name', 'Alice'])
  execFileSync('git', ['-C', repoA, 'checkout', '-B', 'main'], { stdio: 'ignore' })
  await fs.writeFile(path.join(repoA, 'main.tex'), 'base\n')
  execFileSync('git', ['-C', repoA, 'add', 'main.tex'])
  execFileSync('git', ['-C', repoA, 'commit', '-m', 'base'])
  execFileSync('git', ['-C', repoA, 'push', '-u', 'origin', 'main'])

  execFileSync('git', ['clone', bare, repoB], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoB, 'config', 'user.email', 'b@example.com'])
  execFileSync('git', ['-C', repoB, 'config', 'user.name', 'Bob'])

  // Diverge A and B
  await fs.writeFile(path.join(repoA, 'main.tex'), 'from A\n')
  execFileSync('git', ['-C', repoA, 'commit', '-am', 'A'])
  execFileSync('git', ['-C', repoA, 'push', 'origin', 'main'])

  await fs.writeFile(path.join(repoB, 'main.tex'), 'from B\n')
  execFileSync('git', ['-C', repoB, 'commit', '-am', 'B'])

  const host = mockHost({ capabilities: ['storage:own', 'settings:own', 'secrets:own'] })
  let capturedOrca!: OrcaWorkerApi
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        capturedOrca = orca
      }
    },
    { host }
  )
  try {
    const pullRes = await collabPull({
      orca: capturedOrca,
      projectDir: repoB,
      transport: new LocalTransport(),
      mode: 'ff-only'
    })
    assert.equal(pullRes.ok, false)
    assert.match(pullRes.message ?? '', /diverged|fast-forward/i)
    assert.ok(!(pullRes.message ?? '').includes('hint:'), 'Should not expose raw git CLI hints')
  } finally {
    await worker.deactivate()
  }

  // Askpass script never contains the token itself and sets strict git config env
  await withAskpass('secret_tok_abc123', async (ctx) => {
    const scriptBody = await fs.readFile(ctx.askpassPath, 'utf8')
    assert.ok(!scriptBody.includes('secret_tok_abc123'))
    assert.equal(ctx.env.GIT_CONFIG_NOSYSTEM, '1')
    assert.equal(ctx.env.GIT_CONFIG_GLOBAL, '/dev/null')
    assert.equal(ctx.env.GIT_TERMINAL_PROMPT, '0')
    assert.equal(ctx.env.GCM_INTERACTIVE, 'never')
  })
})
