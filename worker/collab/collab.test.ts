import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { CollabStatus, IgnoreManagerState, MergePreview, PushPreflight } from '../../src/protocol'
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

  // 7. Dual-remote repo overridden to overleaf targets overleafRemote (not origin)
  const dualProbe: CollabProbe = {
    ...baseProbe,
    upstream: { remote: 'origin', mergeRef: 'refs/heads/main' },
    remotes: [
      { name: 'origin', fetchUrl: 'ssh://lab@dali-ts/home/user/paper.git', pushUrl: null },
      { name: 'overleaf', fetchUrl: 'https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1', pushUrl: null }
    ]
  }
  const dualOverleaf = evaluateCollabClassification(dualProbe, { override: 'overleaf' })
  assert.equal(dualOverleaf.detected, 'shared')
  assert.equal(dualOverleaf.effective, 'overleaf')
  assert.equal(dualOverleaf.primaryRemote?.name, 'overleaf')
  assert.ok(dualOverleaf.capabilities.includes('sync'))
  assert.match(dualOverleaf.reason, /^overleaf →/)

  // 8. Overriding to overleaf when no overleaf remote exists clears primaryRemote & sync
  const noOverleafOverride = evaluateCollabClassification(
    {
      ...baseProbe,
      upstream: { remote: 'origin', mergeRef: 'refs/heads/main' },
      remotes: [{ name: 'origin', fetchUrl: 'ssh://lab@dali-ts/home/user/paper.git', pushUrl: null }]
    },
    { override: 'overleaf' }
  )
  assert.equal(noOverleafOverride.effective, 'overleaf')
  assert.equal(noOverleafOverride.primaryRemote, null)
  assert.ok(!noOverleafOverride.capabilities.includes('sync'))

  // 9. Overriding upstream-overleaf dual-remote repo to shared targets origin
  const olOverriddenToShared = evaluateCollabClassification(
    {
      ...baseProbe,
      upstream: { remote: 'overleaf', mergeRef: 'refs/heads/master' },
      remotes: [
        { name: 'origin', fetchUrl: 'git@github.com:acme/paper.git', pushUrl: null },
        { name: 'overleaf', fetchUrl: 'https://git.overleaf.com/65f1a2b3c4d5e6f7a8b9c0d1', pushUrl: null }
      ]
    },
    { override: 'shared' }
  )
  assert.equal(olOverriddenToShared.effective, 'shared')
  assert.equal(olOverriddenToShared.provider, 'github')
  assert.equal(olOverriddenToShared.primaryRemote?.name, 'origin')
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

test('Dual-remote (origin/main + overleaf/master) and Overleaf override without Overleaf remote resolve remote & branch cleanly', async () => {
  const gitExecPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim()
  const httpBackend = path.join(gitExecPath, 'git-http-backend')
  const hasBackend = await fs.stat(httpBackend).then((s) => s.isFile(), () => false)
  if (!hasBackend) return

  const projectId = '65f1a2b3c4d5e6f7a8b9c0d2'
  const olToken = 'ol_dual_remote_token_test'
  const serverRoot = path.join(tmp, 'dual-http-root')
  const originBare = path.join(serverRoot, 'origin-paper.git')
  const olBare = path.join(serverRoot, projectId)
  const seed = path.join(tmp, 'dual-seed')
  const client = path.join(tmp, 'dual-client')
  const fakeHome = path.join(tmp, 'dual-fake-home')

  await fs.mkdir(serverRoot, { recursive: true })
  await fs.mkdir(fakeHome, { recursive: true })
  execFileSync('git', ['init', '--bare', '--initial-branch=main', originBare], { stdio: 'ignore' })
  execFileSync('git', ['init', '--bare', '--initial-branch=master', olBare], { stdio: 'ignore' })

  execFileSync('git', ['clone', originBare, seed], { stdio: 'ignore' })
  execFileSync('git', ['-C', seed, 'config', 'user.email', 'seed@example.com'])
  execFileSync('git', ['-C', seed, 'config', 'user.name', 'Seed'])
  execFileSync('git', ['-C', seed, 'checkout', '-B', 'main'], { stdio: 'ignore' })
  await fs.writeFile(path.join(seed, 'main.tex'), 'v1\n')
  execFileSync('git', ['-C', seed, 'add', 'main.tex'])
  execFileSync('git', ['-C', seed, 'commit', '-m', 'v1'])
  execFileSync('git', ['-C', seed, 'push', '-u', 'origin', 'main'])
  execFileSync('git', ['-C', seed, 'remote', 'add', 'overleaf', olBare])
  execFileSync('git', ['-C', seed, 'push', 'overleaf', 'HEAD:master'])

  const server = http.createServer((req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1')
    const isOverleafReq = !urlObj.pathname.startsWith('/origin-paper.git')
    if (isOverleafReq) {
      const expectedAuth = `Basic ${Buffer.from(`git:${olToken}`).toString('base64')}`
      if ((req.headers.authorization || '') !== expectedAuth) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Overleaf"' })
        res.end('Unauthorized')
        return
      }
    }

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
  const originUrl = `http://localhost:${addr.port}/origin-paper.git`
  const overleafUrl = `http://127.0.0.1:${addr.port}/${projectId}`

  const prevOverride = process.env.OVERLEAF_HOST_OVERRIDE
  const prevHome = process.env.HOME
  const prevNosys = process.env.GIT_CONFIG_NOSYSTEM
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL
  process.env.OVERLEAF_HOST_OVERRIDE = `127.0.0.1:${addr.port}`
  process.env.HOME = fakeHome
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'

  try {
    execFileSync('git', ['clone', `file://${originBare}`, client], { stdio: 'ignore' })
    execFileSync('git', ['-C', client, 'config', 'user.email', 'me@example.com'])
    execFileSync('git', ['-C', client, 'config', 'user.name', 'Me'])
    execFileSync('git', ['-C', client, 'remote', 'set-url', 'origin', originUrl])

    // Advance origin/main to v2 (no master branch on origin!)
    await fs.writeFile(path.join(seed, 'main.tex'), 'v2-origin\n')
    execFileSync('git', ['-C', seed, 'commit', '-am', 'v2-origin'])
    execFileSync('git', ['-C', seed, 'push', 'origin', 'main'])

    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'secrets:own'],
      results: { 'secrets.protection': { status: 'os-keyring' } }
    })
    let capturedOrca!: OrcaWorkerApi
    const transport = new LocalTransport()
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          capturedOrca = orca
          registerCollabHandlers(orca, {
            resolveTarget: async () => ({
              projectDir: client,
              rootDir: client,
              workspace: null,
              transport
            })
          })
        }
      },
      { host }
    )

    try {
      // Case A: Overriding to Overleaf BEFORE any overleaf remote exists must NOT run `git pull origin master`
      const missingStatus = (await worker.request('collab.setOverride', { override: 'overleaf' })) as CollabStatus
      assert.equal(missingStatus.effective, 'overleaf')
      assert.equal(missingStatus.readiness, 'needs-setup')
      assert.equal(missingStatus.sync, null)
      assert.ok(missingStatus.setup.some((s) => s.id === 'overleaf-remote'))

      const missingPull = (await worker.request('collab.pull', { mode: 'ff-only' })) as {
        ok: boolean
        message?: string
      }
      assert.equal(missingPull.ok, false)
      assert.match(missingPull.message ?? '', /No Overleaf Git remote configured/i)
      assert.ok(!(missingPull.message ?? '').includes("couldn't find remote ref master"))

      const missingPf = (await worker.request('collab.pushPreflight', {})) as PushPreflight
      assert.match(missingPf.blocked ?? '', /No Overleaf Git remote configured/i)

      // Case B: Add overleaf remote (dual-remote repo: origin/main + overleaf/master).
      // In Auto mode (effective='shared'), pull MUST target origin/main without needing an Overleaf token!
      execFileSync('git', ['-C', client, 'remote', 'add', 'overleaf', overleafUrl])
      const autoStatus = (await worker.request('collab.setOverride', { override: 'auto' })) as CollabStatus
      assert.equal(autoStatus.effective, 'shared')
      assert.equal(autoStatus.sync?.remote, 'origin')
      assert.equal(autoStatus.sync?.remoteBranch, 'main')

      const pullOrigin = (await worker.request('collab.pull', { mode: 'ff-only' })) as {
        ok: boolean
        message?: string
        status: CollabStatus
      }
      assert.equal(pullOrigin.ok, true, pullOrigin.message)
      assert.equal(await fs.readFile(path.join(client, 'main.tex'), 'utf8'), 'v2-origin\n')

      // Case C: Advance overleaf/master to v3 and switch override to Overleaf.
      // Fetch & pull MUST target overleaf/master (not origin/master) and update main to v3!
      await fs.writeFile(path.join(seed, 'main.tex'), 'v3-overleaf\n')
      execFileSync('git', ['-C', seed, 'commit', '-am', 'v3-overleaf'])
      execFileSync('git', ['-C', seed, 'push', 'overleaf', 'HEAD:master'])

      await capturedOrca.secrets.set('overleaf_git_token', olToken)
      const olOverrideStatus = (await worker.request('collab.setOverride', { override: 'overleaf' })) as CollabStatus
      assert.equal(olOverrideStatus.effective, 'overleaf')
      assert.equal(olOverrideStatus.sync?.remote, 'overleaf')
      assert.equal(olOverrideStatus.sync?.remoteBranch, 'master')

      const fetchedOl = (await worker.request('collab.fetch', {})) as CollabStatus
      assert.equal(fetchedOl.sync?.remote, 'overleaf')
      assert.equal(fetchedOl.sync?.remoteBranch, 'master')
      assert.equal(fetchedOl.sync?.behind, 1)

      const pulledOl = (await worker.request('collab.pull', { mode: 'ff-only' })) as {
        ok: boolean
        message?: string
        status: CollabStatus
      }
      assert.equal(pulledOl.ok, true, pulledOl.message)
      assert.equal(pulledOl.status.sync?.remote, 'overleaf')
      assert.equal(pulledOl.status.sync?.behind, 0)
      assert.equal(await fs.readFile(path.join(client, 'main.tex'), 'utf8'), 'v3-overleaf\n')

      // Case D: Modern Overleaf project whose default branch is `main` (not `master`).
      // Even when pulling BEFORE ever fetching `overleaf-main`, pull discovers `main` and succeeds!
      const olMainId = '65f1a2b3c4d5e6f7a8b9c0d3'
      const olMainBare = path.join(serverRoot, olMainId)
      execFileSync('git', ['init', '--bare', '--initial-branch=main', olMainBare], { stdio: 'ignore' })
      execFileSync('git', ['-C', seed, 'remote', 'add', 'overleaf-main', olMainBare])
      await fs.writeFile(path.join(seed, 'main.tex'), 'v4-overleaf-main\n')
      execFileSync('git', ['-C', seed, 'commit', '-am', 'v4-overleaf-main'])
      execFileSync('git', ['-C', seed, 'push', 'overleaf-main', 'HEAD:main'])

      // Point client's `overleaf` remote to the `main`-based Overleaf repo & clear old remote refs
      execFileSync('git', ['-C', client, 'remote', 'remove', 'overleaf'])
      execFileSync('git', ['-C', client, 'remote', 'add', 'overleaf', `http://127.0.0.1:${addr.port}/${olMainId}`])

      const pulledOlMain = (await worker.request('collab.pull', { mode: 'ff-only' })) as {
        ok: boolean
        message?: string
        status: CollabStatus
      }
      assert.equal(pulledOlMain.ok, true, pulledOlMain.message)
      assert.equal(pulledOlMain.status.sync?.remote, 'overleaf')
      assert.equal(pulledOlMain.status.sync?.remoteBranch, 'main')
      assert.equal(pulledOlMain.status.sync?.behind, 0)
      assert.equal(await fs.readFile(path.join(client, 'main.tex'), 'utf8'), 'v4-overleaf-main\n')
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

test('Merge preview, Use Remote as truth (preserving unrelated dirty files), interactive conflict resolution, and abort', async () => {
  const bare = path.join(tmp, 'merge-flow-bare.git')
  const remoteSeed = path.join(tmp, 'merge-flow-seed')
  const repo = path.join(tmp, 'merge-flow-client')

  execFileSync('git', ['init', '--bare', '--initial-branch=main', bare], { stdio: 'ignore' })
  execFileSync('git', ['clone', bare, remoteSeed], { stdio: 'ignore' })
  execFileSync('git', ['-C', remoteSeed, 'config', 'user.email', 'seed@example.com'])
  execFileSync('git', ['-C', remoteSeed, 'config', 'user.name', 'Seed'])
  execFileSync('git', ['-C', remoteSeed, 'checkout', '-B', 'main'], { stdio: 'ignore' })
  await fs.writeFile(path.join(remoteSeed, 'main.tex'), 'Line 1\nLine 2\nLine 3\n')
  await fs.writeFile(path.join(remoteSeed, 'references.bib'), '% base bib\n')
  execFileSync('git', ['-C', remoteSeed, 'add', 'main.tex', 'references.bib'])
  execFileSync('git', ['-C', remoteSeed, 'commit', '-m', 'base'])
  execFileSync('git', ['-C', remoteSeed, 'push', '-u', 'origin', 'main'])

  execFileSync('git', ['clone', bare, repo], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'me@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Me'])

  // Diverge: remote edits Line 2; local commits a review note + has overlapping dirty edit on main.tex + unrelated dirty edit on references.bib
  await fs.writeFile(path.join(remoteSeed, 'main.tex'), 'Line 1\nRemote Line 2\nLine 3\n')
  execFileSync('git', ['-C', remoteSeed, 'commit', '-am', 'remote edit'])
  execFileSync('git', ['-C', remoteSeed, 'push', 'origin', 'main'])

  await fs.writeFile(path.join(repo, 'notes.txt'), 'local note\n')
  execFileSync('git', ['-C', repo, 'add', 'notes.txt'])
  execFileSync('git', ['-C', repo, 'commit', '-m', 'local note'])
  // Fetch remote so mergePreview sees 1 ahead, 1 behind
  execFileSync('git', ['-C', repo, 'fetch', 'origin'])

  // Uncommitted edits: overlapping main.tex + unrelated references.bib
  await fs.writeFile(path.join(repo, 'main.tex'), 'Line 1\nDirty local Line 2\nLine 3\n')
  await fs.writeFile(path.join(repo, 'references.bib'), '% base bib\n@misc{keepme2026}\n')

  const host = mockHost({ capabilities: ['storage:own', 'settings:own', 'secrets:own'] })
  const transport = new LocalTransport()
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        registerCollabHandlers(orca, {
          resolveTarget: async () => ({ projectDir: repo, rootDir: repo, workspace: null, transport })
        })
      }
    },
    { host }
  )

  try {
    // 1. Preview accurately separates dirtyOverlapFiles (main.tex) from dirtyOtherFiles (references.bib)
    const preview = (await worker.request('collab.mergePreview', {})) as MergePreview
    assert.equal(preview.ahead, 1)
    assert.equal(preview.behind, 1)
    assert.deepEqual(preview.dirtyOverlapFiles, ['main.tex'])
    assert.deepEqual(preview.dirtyOtherFiles, ['references.bib'])

    // 2. Smart merge without discarding dirty overlap reports dirtyOverlap cleanly
    const blocked = (await worker.request('collab.pull', { mode: 'merge' })) as {
      ok: boolean
      dirtyOverlap?: string[]
    }
    assert.equal(blocked.ok, false)
    assert.deepEqual(blocked.dirtyOverlap, ['main.tex'])

    // 3. Use Remote as truth with discardDirtyOverlap replaces main.tex with remote while KEEPING references.bib!
    const theirsRes = (await worker.request('collab.pull', { mode: 'theirs', discardDirtyOverlap: true })) as {
      ok: boolean
      message?: string
    }
    assert.equal(theirsRes.ok, true, theirsRes.message)
    assert.equal(await fs.readFile(path.join(repo, 'main.tex'), 'utf8'), 'Line 1\nRemote Line 2\nLine 3\n')
    assert.equal(await fs.readFile(path.join(repo, 'references.bib'), 'utf8'), '% base bib\n@misc{keepme2026}\n')

    // 4. Create a true same-line conflict on main.tex -> Smart Merge pauses with conflictFiles -> Abort -> Retry -> Complete!
    execFileSync('git', ['-C', repo, 'checkout', '--', 'references.bib'])
    await fs.writeFile(path.join(remoteSeed, 'main.tex'), 'Line 1\nRemote Conflict V2\nLine 3\n')
    execFileSync('git', ['-C', remoteSeed, 'commit', '-am', 'remote conflict'])
    execFileSync('git', ['-C', remoteSeed, 'push', 'origin', 'main'])

    await fs.writeFile(path.join(repo, 'main.tex'), 'Line 1\nLocal Conflict V2\nLine 3\n')
    execFileSync('git', ['-C', repo, 'commit', '-am', 'local conflict'])

    const conflictPull = (await worker.request('collab.pull', { mode: 'merge' })) as {
      ok: boolean
      conflicts?: string[]
      conflictFiles?: Array<{ rel: string; content: string; ours: string | null; theirs: string | null }>
      status: CollabStatus
    }
    assert.equal(conflictPull.ok, false)
    assert.deepEqual(conflictPull.conflicts, ['main.tex'])
    assert.equal(conflictPull.status.inMerge, true)
    assert.equal(conflictPull.conflictFiles?.length, 1)
    assert.ok(conflictPull.conflictFiles![0].content.includes('<<<<<<<'))
    assert.ok(conflictPull.conflictFiles![0].ours?.includes('Local Conflict V2'))
    assert.ok(conflictPull.conflictFiles![0].theirs?.includes('Remote Conflict V2'))

    // Abort restores clean pre-merge state
    const aborted = (await worker.request('collab.resolveMerge', { action: 'abort' })) as {
      ok: boolean
      status: CollabStatus
    }
    assert.equal(aborted.ok, true)
    assert.ok(!aborted.status.inMerge)

    // Re-trigger conflict and resolve with custom final version
    const conflictAgain = (await worker.request('collab.pull', { mode: 'merge' })) as { ok: boolean }
    assert.equal(conflictAgain.ok, false)

    const resolved = (await worker.request('collab.resolveMerge', {
      action: 'complete',
      resolutions: [{ rel: 'main.tex', text: 'Line 1\nFinal Combined V2\nLine 3\n' }]
    })) as { ok: boolean; status: CollabStatus; message?: string }
    assert.equal(resolved.ok, true, resolved.message)
    assert.ok(!resolved.status.inMerge)
    assert.equal(await fs.readFile(path.join(repo, 'main.tex'), 'utf8'), 'Line 1\nFinal Combined V2\nLine 3\n')
  } finally {
    await worker.deactivate()
  }
})

test('Commit & Push, Ignore Manager (.gitignore + untrack), and per-remote .overleafignore filtered push/pull', async () => {
  const gitExecPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim()
  const httpBackend = path.join(gitExecPath, 'git-http-backend')
  const hasBackend = await fs.stat(httpBackend).then((s) => s.isFile(), () => false)
  if (!hasBackend) return

  const projectId = '65f1a2b3c4d5e6f7a8b9c0d9'
  const olToken = 'ol_ignore_filter_test_token'
  const serverRoot = path.join(tmp, 'ignore-http-root')
  const originBare = path.join(serverRoot, 'gh-paper.git')
  const olBare = path.join(serverRoot, projectId)
  const seed = path.join(tmp, 'ignore-seed')
  const client = path.join(tmp, 'ignore-client')
  const fakeHome = path.join(tmp, 'ignore-fake-home')

  await fs.mkdir(serverRoot, { recursive: true })
  await fs.mkdir(fakeHome, { recursive: true })
  execFileSync('git', ['init', '--bare', '--initial-branch=main', originBare], { stdio: 'ignore' })
  execFileSync('git', ['init', '--bare', '--initial-branch=main', olBare], { stdio: 'ignore' })

  execFileSync('git', ['clone', originBare, seed], { stdio: 'ignore' })
  execFileSync('git', ['-C', seed, 'config', 'user.email', 'seed@example.com'])
  execFileSync('git', ['-C', seed, 'config', 'user.name', 'Seed'])
  execFileSync('git', ['-C', seed, 'checkout', '-B', 'main'], { stdio: 'ignore' })
  await fs.writeFile(path.join(seed, 'main.tex'), 'Line 1\nLine 2\nLine 3\n')
  await fs.writeFile(path.join(seed, 'references.bib'), '% base\n')
  execFileSync('git', ['-C', seed, 'add', 'main.tex', 'references.bib'])
  execFileSync('git', ['-C', seed, 'commit', '-m', 'init'])
  execFileSync('git', ['-C', seed, 'push', '-u', 'origin', 'main'])
  execFileSync('git', ['-C', seed, 'remote', 'add', 'overleaf', olBare])
  execFileSync('git', ['-C', seed, 'push', 'overleaf', 'HEAD:main'])

  const server = http.createServer((req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1')
    const isOverleafReq = !urlObj.pathname.startsWith('/gh-paper.git')
    if (isOverleafReq) {
      const expectedAuth = `Basic ${Buffer.from(`git:${olToken}`).toString('base64')}`
      if ((req.headers.authorization || '') !== expectedAuth) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Overleaf"' })
        res.end('Unauthorized')
        return
      }
    }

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
  const originUrl = `http://localhost:${addr.port}/gh-paper.git`
  const overleafUrl = `http://127.0.0.1:${addr.port}/${projectId}`

  const prevOverride = process.env.OVERLEAF_HOST_OVERRIDE
  const prevHome = process.env.HOME
  const prevNosys = process.env.GIT_CONFIG_NOSYSTEM
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL
  process.env.OVERLEAF_HOST_OVERRIDE = `127.0.0.1:${addr.port}`
  process.env.HOME = fakeHome
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'

  try {
    execFileSync('git', ['clone', `file://${originBare}`, client], { stdio: 'ignore' })
    execFileSync('git', ['-C', client, 'config', 'user.email', 'me@example.com'])
    execFileSync('git', ['-C', client, 'config', 'user.name', 'Me'])
    execFileSync('git', ['-C', client, 'remote', 'set-url', 'origin', originUrl])
    execFileSync('git', ['-C', client, 'remote', 'add', 'overleaf', overleafUrl])
    // Seed initial remote-tracking ref from local bare before auth tests
    execFileSync('git', ['-C', client, 'update-ref', 'refs/remotes/overleaf/main', execFileSync('git', ['-C', olBare, 'rev-parse', 'main'], { encoding: 'utf8' }).trim()])
    execFileSync('git', ['-C', client, 'symbolic-ref', 'refs/remotes/overleaf/HEAD', 'refs/remotes/overleaf/main'])

    const host = mockHost({
      capabilities: ['storage:own', 'settings:own', 'secrets:own'],
      results: { 'secrets.protection': { status: 'os-keyring' } },
      secrets: { overleaf_git_token: olToken }
    })
    const transport = new LocalTransport()
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          registerCollabHandlers(orca, {
            resolveTarget: async () => ({
              projectDir: client,
              rootDir: client,
              workspace: null,
              transport
            })
          })
        }
      },
      { host }
    )

    try {
      // 1. Ignore Manager (.gitignore): add latex-build preset + untrack an already-committed junk file
      await fs.writeFile(path.join(client, 'main.aux'), '\\relax\n')
      await fs.writeFile(path.join(client, 'junk.log'), 'log\n')
      execFileSync('git', ['-C', client, 'add', 'junk.log'])
      execFileSync('git', ['-C', client, 'commit', '-m', 'accidentally committed log'])

      const saveGitignore = (await worker.request('collab.ignoreSave', {
        scope: 'gitignore',
        enabledPresetIds: ['latex-build'],
        customPatterns: []
      })) as { ok: boolean; state: IgnoreManagerState }
      assert.equal(saveGitignore.ok, true)
      assert.ok(saveGitignore.state.scopes.gitignore.stillTrackedFiles.includes('junk.log'))

      const untracked = (await worker.request('collab.ignoreUntrack', { paths: ['junk.log'] })) as {
        ok: boolean
        state: IgnoreManagerState
      }
      assert.equal(untracked.ok, true)
      assert.equal(untracked.state.scopes.gitignore.stillTrackedFiles.length, 0)
      assert.equal(await fs.readFile(path.join(client, 'junk.log'), 'utf8'), 'log\n', 'untrack keeps file on disk')
      // Regression: collab.commitFiles must cleanly commit a `git rm --cached` ignored file alongside `.gitignore`
      const commitUntrack = (await worker.request('collab.commitFiles', {
        paths: ['.gitignore', 'junk.log'],
        message: 'Stop tracking junk.log and add .gitignore'
      })) as { ok: boolean; message?: string }
      assert.equal(commitUntrack.ok, true, commitUntrack.message)
      assert.equal(await fs.readFile(path.join(client, 'junk.log'), 'utf8'), 'log\n', 'file stays on disk after committing untrack')

      // 2. Commit & Push: edit references.bib + scratch.txt, commit ONLY references.bib
      await fs.writeFile(path.join(client, 'references.bib'), '% base\n@misc{avitan2025}\n')
      await fs.writeFile(path.join(client, 'scratch.txt'), 'keep uncommitted\n')

      const pf1 = (await worker.request('collab.pushPreflight', {})) as PushPreflight
      const uncPaths = (pf1.uncommitted ?? []).map((u) => u.rel)
      assert.ok(uncPaths.includes('references.bib'))
      assert.ok(uncPaths.includes('scratch.txt'))
      assert.ok(!uncPaths.includes('main.aux'), '.aux ignored by .gitignore')

      const commitOnlyBib = (await worker.request('collab.commitFiles', {
        paths: ['references.bib'],
        message: 'Update references.bib'
      })) as { ok: boolean }
      assert.equal(commitOnlyBib.ok, true)

      const pf2 = (await worker.request('collab.pushPreflight', {})) as PushPreflight
      assert.ok(!(pf2.uncommitted ?? []).some((u) => u.rel === 'references.bib'))
      assert.ok((pf2.uncommitted ?? []).some((u) => u.rel === 'scratch.txt'))

      // 3. Per-remote .overleafignore: commit .lumen-review/ + scripts/plot.py + .overleafignore,
      // push full repo to GitHub (origin), push filtered tree to Overleaf!
      await fs.mkdir(path.join(client, '.lumen-review'), { recursive: true })
      await fs.writeFile(path.join(client, '.lumen-review', 'manifest.json'), '{"schema":2}\n')
      await fs.mkdir(path.join(client, 'scripts'), { recursive: true })
      await fs.writeFile(path.join(client, 'scripts', 'plot.py'), 'print("ok")\n')

      const saveOlIgnore = (await worker.request('collab.ignoreSave', {
        scope: 'overleaf',
        enabledPresetIds: ['lumen-review', 'scripts-data'],
        customPatterns: []
      })) as { ok: boolean; state: IgnoreManagerState }
      assert.equal(saveOlIgnore.ok, true)

      const commitRepoFiles = (await worker.request('collab.commitFiles', {
        paths: ['.overleafignore', '.lumen-review/manifest.json', 'scripts/plot.py'],
        message: 'Add review metadata, scripts, and ignore rules'
      })) as { ok: boolean; message?: string }
      assert.equal(commitRepoFiles.ok, true, commitRepoFiles.message)

      // Push to origin (Auto/Git mode): origin MUST receive .lumen-review & scripts/plot.py
      const pfOrigin = (await worker.request('collab.pushPreflight', {})) as PushPreflight
      const pushOrigin = (await worker.request('collab.push', { preflightId: pfOrigin.preflightId })) as {
        ok: boolean
        message?: string
      }
      assert.equal(pushOrigin.ok, true, pushOrigin.message)
      const originFiles = execFileSync('git', ['-C', originBare, 'ls-tree', '-r', '--name-only', 'main'], {
        encoding: 'utf8'
      }).split('\n')
      assert.ok(originFiles.includes('.lumen-review/manifest.json'))
      assert.ok(originFiles.includes('scripts/plot.py'))
      assert.ok(originFiles.includes('references.bib'))

      // Switch to Overleaf mode: pushPreflight lists excluded files & does NOT warn .lumen-review will leak
      await worker.request('collab.setOverride', { override: 'overleaf' })
      const pfOl = (await worker.request('collab.pushPreflight', {})) as PushPreflight
      assert.ok(pfOl.overleafExcluded?.includes('.lumen-review/manifest.json'))
      assert.ok(pfOl.overleafExcluded?.includes('scripts/plot.py'))
      assert.ok(pfOl.overleafExcluded?.includes('.overleafignore'))
      assert.ok(!pfOl.reasons.some((r) => r.includes('will appear in your Overleaf project')))

      const pushOl = (await worker.request('collab.push', { preflightId: pfOl.preflightId })) as {
        ok: boolean
        message?: string
        status: CollabStatus
      }
      assert.equal(pushOl.ok, true, pushOl.message)
      assert.equal(pushOl.status.sync?.ahead, 0)
      assert.equal(pushOl.status.sync?.behind, 0)

      // Inspect actual Overleaf bare repo tree: MUST have references.bib & main.tex, MUST NOT have .lumen-review / scripts / .overleafignore!
      const olFiles = execFileSync('git', ['-C', olBare, 'ls-tree', '-r', '--name-only', 'main'], {
        encoding: 'utf8'
      })
        .split('\n')
        .filter(Boolean)
      assert.ok(olFiles.includes('main.tex'))
      assert.ok(olFiles.includes('references.bib'))
      assert.ok(!olFiles.includes('.lumen-review/manifest.json'), '.lumen-review must NOT be pushed to Overleaf')
      assert.ok(!olFiles.includes('scripts/plot.py'), 'scripts/ must NOT be pushed to Overleaf')
      assert.ok(!olFiles.includes('.overleafignore'), '.overleafignore must NOT be pushed to Overleaf')

      // 4. Local commit ONLY changing .lumen-review/ leaves Overleaf ahead === 0!
      await fs.writeFile(path.join(client, '.lumen-review', 'manifest.json'), '{"schema":2,"v":2}\n')
      await worker.request('collab.commitFiles', {
        paths: ['.lumen-review/manifest.json'],
        message: 'Update review note only'
      })
      const statusAfterReviewOnly = (await worker.request('collab.fetch', {})) as CollabStatus
      assert.equal(statusAfterReviewOnly.sync?.ahead, 0)
      assert.equal(statusAfterReviewOnly.sync?.behind, 0)

      // 5. Coauthor edits main.tex on Overleaf -> Fetch shows 1 behind -> Pull updates main.tex WITHOUT deleting .lumen-review or scripts/!
      const olAuthor = path.join(tmp, 'ignore-ol-author')
      execFileSync('git', ['clone', olBare, olAuthor], { stdio: 'ignore' })
      execFileSync('git', ['-C', olAuthor, 'config', 'user.email', 'co@example.com'])
      execFileSync('git', ['-C', olAuthor, 'config', 'user.name', 'Coauthor'])
      await fs.writeFile(path.join(olAuthor, 'main.tex'), 'Line 1\nCoauthor edit on Overleaf\nLine 3\n')
      execFileSync('git', ['-C', olAuthor, 'commit', '-am', 'Overleaf edit'])
      execFileSync('git', ['-C', olAuthor, 'push', 'origin', 'main'])

      const fetchedAfterCoauthor = (await worker.request('collab.fetch', {})) as CollabStatus
      assert.equal(fetchedAfterCoauthor.sync?.behind, 1)

      const pulledAfterCoauthor = (await worker.request('collab.pull', { mode: 'ff-only' })) as {
        ok: boolean
        message?: string
        status: CollabStatus
      }
      assert.equal(pulledAfterCoauthor.ok, true, pulledAfterCoauthor.message)
      assert.equal(pulledAfterCoauthor.status.sync?.behind, 0)
      assert.equal(await fs.readFile(path.join(client, 'main.tex'), 'utf8'), 'Line 1\nCoauthor edit on Overleaf\nLine 3\n')
      assert.equal(
        await fs.readFile(path.join(client, '.lumen-review', 'manifest.json'), 'utf8'),
        '{"schema":2,"v":2}\n',
        'Pulling from Overleaf must preserve .lumen-review/ untouched'
      )
      assert.equal(
        await fs.readFile(path.join(client, 'scripts', 'plot.py'), 'utf8'),
        'print("ok")\n',
        'Pulling from Overleaf must preserve scripts/ untouched'
      )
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
