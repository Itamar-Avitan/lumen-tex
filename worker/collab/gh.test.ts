import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { CollabStatus, GhOutboxEntry, ReviewThread } from '../../src/protocol'
import { LocalTransport } from '../transport/index'
import { LocalCollabBackend } from './backend'
import { invalidateGhAuthCache, validateGhEndpoint } from './gh/cli'
import {
  buildSuggestionBody,
  ghThreadToReviewItems,
  narrowSuggestionSpan,
  parseSuggestionBlocks,
  selectPublishFidelity
} from './gh/convert'
import { buildCommentableLines, buildLineMapFromDiffU0 } from './gh/linemap'
import { enqueueOutboxItem, flushOutbox, publishItemsToPr, readOutbox, writeOutbox } from './gh/outbox'
import { registerCollabHandlers } from './register'
import { registerReviewHandlers } from '../review/register'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-gh-test-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

test('gh/cli.ts endpoint allowlist rejects crafted paths and option injection', () => {
  assert.equal(validateGhEndpoint('graphql'), 'graphql')
  assert.equal(validateGhEndpoint('user'), 'user')
  assert.equal(validateGhEndpoint('repos/acme/paper/pulls/42'), 'repos/acme/paper/pulls/42')
  assert.equal(validateGhEndpoint(`repos/acme/paper/contents/main.tex?ref=${'a'.repeat(40)}`), `repos/acme/paper/contents/main.tex?ref=${'a'.repeat(40)}`)

  for (const bad of [
    '../etc/passwd',
    '-XDELETE',
    'repos/acme/paper/../../secret',
    'repos/-bad/paper/pulls',
    'repos/acme/paper/git/refs',
    'repos/acme/paper/contents/main.tex?ref=HEAD',
    'user\nX-Evil: 1'
  ]) {
    assert.throws(() => validateGhEndpoint(bad), `Expected rejection for ${bad}`)
  }
})

test('gh/linemap.ts maps lines monotonically across -U0 hunks and builds commentable line sets', () => {
  const diff = [
    'diff --git a/main.tex b/main.tex',
    '--- a/main.tex',
    '+++ b/main.tex',
    '@@ -3,0 +4,2 @@',
    '+inserted 1',
    '+inserted 2',
    '@@ -8,2 +10,1 @@',
    '-old 8',
    '-old 9',
    '+new 10'
  ].join('\n')

  const lm = buildLineMapFromDiffU0(diff)
  assert.equal(lm.mapOldToNew(1), 1)
  assert.equal(lm.mapOldToNew(3), 3)
  assert.equal(lm.mapOldToNew(4), 6)
  assert.equal(lm.mapOldToNew(7), 9)
  assert.equal(lm.mapOldToNew(8), null)
  assert.equal(lm.mapOldToNew(9), null)
  assert.equal(lm.mapOldToNew(10), 11)

  assert.equal(lm.mapNewToOld(10), null)
  assert.equal(lm.mapNewToOld(11), 10)

  // Monotonicity check over lines 1..50
  let prev = 0
  for (let l = 1; l <= 50; l += 1) {
    const mapped = lm.mapOldToNew(l)
    if (mapped !== null) {
      assert.ok(mapped > prev, `Expected ${mapped} > ${prev} at old line ${l}`)
      prev = mapped
    }
  }

  const patch = [
    '@@ -10,3 +10,4 @@',
    ' context 10',
    '-deleted 11',
    '+added 11',
    '+added 12',
    ' context 13'
  ].join('\n')
  const commentable = buildCommentableLines(patch)
  assert.deepEqual([...commentable].sort((a, b) => a - b), [10, 11, 12, 13])
})

test('gh/convert.ts parses suggestion fences (3/4 backticks, CRLF), narrows columns, builds replacements, and selects fidelity', () => {
  const body = [
    'Please tighten phrasing.',
    '',
    '````suggestion',
    'We propose a ```clean``` bound.',
    '````',
    '',
    '<!-- lumen-tex:item=t_local_1 op=op_123 -->'
  ].join('\r\n')

  const parsed = parseSuggestionBlocks(body)
  assert.equal(parsed.blocks.length, 1)
  assert.equal(parsed.blocks[0].proposedText, 'We propose a ```clean``` bound.')
  assert.ok(parsed.rationale.includes('Please tighten phrasing.'))

  const narrowed = narrowSuggestionSpan(
    ['We propose a very messy and long bound here.'],
    'We propose a clean bound here.'
  )
  assert.equal(narrowed.originalText, 'very messy and long')
  assert.equal(narrowed.proposedText, 'clean')

  const rebuilt = buildSuggestionBody(
    'Tighten',
    ['We propose a very messy and long bound here.'],
    narrowed.startCol,
    narrowed.endCol,
    'clean',
    '<!-- lumen-tex:item=s1 op=op1 -->'
  )
  assert.ok(rebuilt.includes('```suggestion\nWe propose a clean bound here.\n```'))

  const rebuiltWithTicks = buildSuggestionBody(
    '',
    ['Use foo here.'],
    4,
    7,
    '```bar```',
    ''
  )
  assert.ok(rebuiltWithTicks.includes('````suggestion\nUse ```bar``` here.\n````'))

  const commentableByFile = new Map([['main.tex', new Set([10, 11, 12])]])
  const filesInPr = new Set(['main.tex', 'other.tex'])
  assert.equal(selectPublishFidelity('main.tex', 10, 11, commentableByFile, filesInPr), 'line')
  assert.equal(selectPublishFidelity('main.tex', 20, 20, commentableByFile, filesInPr), 'file')
  assert.equal(selectPublishFidelity('other.tex', 1, 1, commentableByFile, filesInPr), 'file')
  assert.equal(selectPublishFidelity('missing.tex', 1, 1, commentableByFile, filesInPr), 'conversation')

  const nodeRes = ghThreadToReviewItems(
    {
      id: 'PRRT_1',
      isResolved: false,
      isOutdated: false,
      path: 'paper/main.tex',
      diffSide: 'RIGHT',
      subjectType: 'LINE',
      line: 2,
      startLine: 2,
      originalLine: 2,
      originalStartLine: 2,
      comments: {
        nodes: [
          {
            id: 'PRRC_1',
            databaseId: 901,
            body: 'Clarify:\n```suggestion\nWe prove a tight bound.\n```',
            createdAt: '2026-12-14T10:00:00Z',
            updatedAt: '2026-12-14T10:00:00Z',
            url: 'https://github.com/acme/paper/pull/42#discussion_r901',
            author: { login: 'alice' },
            commit: { oid: 'a'.repeat(40) },
            originalCommit: { oid: 'a'.repeat(40) }
          }
        ]
      }
    },
    {
      host: 'github.com',
      owner: 'acme',
      repo: 'paper',
      prNumber: 42,
      projectRelToTop: 'paper',
      viewerLogin: 'alice',
      blobTextAtOid: 'Intro\nWe prove a bound.\nEnd',
      lineMap: buildLineMapFromDiffU0('@@ -1,0 +1,1 @@\n+New header\n'),
      workingText: 'New header\nIntro\nWe prove a bound.\nEnd'
    }
  )
  assert.equal(nodeRes.thread.anchor.file, 'main.tex')
  assert.equal(nodeRes.thread.anchor.line, 3)
  assert.equal(nodeRes.thread.external?.mapping, 'exact')
  assert.equal(nodeRes.thread.messages[0].author, 'you')
  assert.equal(nodeRes.suggestions.length, 1)
  assert.equal(nodeRes.suggestions[0].anchor.anchorText, '')
  assert.equal(nodeRes.suggestions[0].proposedText, 'tight ')
})

test('Fake gh suite: GraphQL pull, 304 ETag skip, batched review publish + 422 downgrade, idempotent outbox, and offline cache', async () => {
  const repoDir = path.join(tmp, 'gh-repo')
  const stateDir = path.join(tmp, 'gh-fake-state')
  await fs.mkdir(repoDir, { recursive: true })
  await fs.mkdir(stateDir, { recursive: true })

  execFileSync('git', ['init', repoDir], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'me@example.com'])
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Me'])
  execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', 'https://github.com/acme/paper.git'])
  await fs.writeFile(path.join(repoDir, 'main.tex'), 'Line 1\nLine 2\nLine 3\nLine 4\n')
  execFileSync('git', ['-C', repoDir, 'add', 'main.tex'])
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'base'])
  const headOid = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const branch = execFileSync('git', ['-C', repoDir, 'branch', '--show-current'], { encoding: 'utf8' }).trim()

  const logFile = path.join(stateDir, 'calls.jsonl')
  const modeFile = path.join(stateDir, 'mode.json')
  await fs.writeFile(modeFile, JSON.stringify({ etag: '"e1"', updatedAt: '2026-12-14T10:00:00Z', pr304: false, force422Once: true, timeoutReplyOnce: false }))

  const fakeGhPath = path.join(stateDir, 'fake-gh')
  const fakeGhScript = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const stdinData = fs.readFileSync(0, 'utf8');
const mode = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdinData }) + '\\n');

if (args[0] === 'auth' && args[1] === 'status') {
  console.log('Logged in to github.com as alice');
  process.exit(0);
}

// Assert security invariants: never auth token, never -F with non-integer
for (let i = 0; i < args.length; i++) {
  if (args[i] === 'token' || args[i] === '--show-token') process.exit(2);
  if (args[i] === '-F') {
    const kv = args[i + 1] || '';
    const v = kv.split('=')[1];
    if (!/^\\d+$/.test(v)) process.exit(3);
  }
}

const endpoint = args[args.length - 1];
const hasIfNoneMatch = args.some((a) => a.startsWith('If-None-Match:'));

function reply(status, bodyObj, extraHeaders = {}) {
  const hdrs = ['HTTP/1.1 ' + status + ' OK', 'x-ratelimit-remaining: 4990', 'x-ratelimit-reset: ' + Math.floor(Date.now() / 1000 + 3600)];
  for (const [k, v] of Object.entries(extraHeaders)) hdrs.push(k + ': ' + v);
  process.stdout.write(hdrs.join('\\r\\n') + '\\r\\n\\r\\n' + (bodyObj === null ? '' : JSON.stringify(bodyObj)));
  process.exit(status >= 400 ? 1 : 0);
}

if (endpoint === 'user') {
  reply(200, { login: 'alice' });
}
if (endpoint.startsWith('repos/acme/paper/pulls?')) {
  reply(200, [{ number: 42, html_url: 'https://github.com/acme/paper/pull/42', title: 'Draft Review', state: 'open', draft: true, head: { sha: ${JSON.stringify(headOid)}, ref: ${JSON.stringify(branch)} }, base: { ref: 'main' } }]);
}
if (endpoint === 'repos/acme/paper/pulls/42') {
  if (hasIfNoneMatch && mode.pr304) {
    reply(304, null, { etag: mode.etag });
  }
  reply(200, { number: 42, html_url: 'https://github.com/acme/paper/pull/42', title: 'Draft Review', state: 'open', draft: true, updated_at: mode.updatedAt, head: { sha: ${JSON.stringify(headOid)} }, base: { ref: 'main' } }, { etag: mode.etag });
}
if (endpoint.startsWith('repos/acme/paper/pulls/42/files')) {
  reply(200, [{ filename: 'main.tex', patch: '@@ -1,4 +1,4 @@\\n Line 1\\n+Line 2\\n Line 3\\n Line 4' }]);
}
if (endpoint === 'repos/acme/paper/pulls/42/reviews') {
  const payload = JSON.parse(stdinData);
  if (mode.force422Once && payload.comments && payload.comments.some((c) => c.line)) {
    mode.force422Once = false;
    fs.writeFileSync(${JSON.stringify(modeFile)}, JSON.stringify(mode));
    reply(422, { message: 'line must be part of the diff' });
  }
  reply(200, { id: 500, html_url: 'https://github.com/acme/paper/pull/42#pullrequestreview-500' });
}
if (endpoint.includes('/replies')) {
  const payload = JSON.parse(stdinData);
  mode.lastReplyBody = payload.body;
  if (mode.timeoutReplyOnce) {
    mode.timeoutReplyOnce = false;
    mode.recordedReplyBody = payload.body;
    fs.writeFileSync(${JSON.stringify(modeFile)}, JSON.stringify(mode));
    // Simulate server succeeded before network error!
    reply(502, { message: 'timeout after server write' });
  }
  mode.recordedReplyBody = payload.body;
  fs.writeFileSync(${JSON.stringify(modeFile)}, JSON.stringify(mode));
  reply(201, { id: 999 });
}
if (endpoint === 'graphql') {
  const comments = [{
    id: 'C1',
    databaseId: 777,
    body: 'Check Line 2',
    createdAt: '2026-12-14T10:00:00Z',
    updatedAt: '2026-12-14T10:00:00Z',
    url: 'https://github.com/acme/paper/pull/42#discussion_r777',
    author: { login: 'reviewer' },
    commit: { oid: ${JSON.stringify(headOid)} },
    originalCommit: { oid: ${JSON.stringify(headOid)} }
  }];
  if (mode.recordedReplyBody) {
    comments.push({
      id: 'C2',
      databaseId: 778,
      body: mode.recordedReplyBody,
      createdAt: '2026-12-14T10:01:00Z',
      updatedAt: '2026-12-14T10:01:00Z',
      url: 'https://github.com/acme/paper/pull/42#discussion_r778',
      author: { login: 'alice' },
      commit: { oid: ${JSON.stringify(headOid)} },
      originalCommit: { oid: ${JSON.stringify(headOid)} }
    });
  }
  reply(200, {
    data: {
      repository: {
        pullRequest: {
          headRefOid: ${JSON.stringify(headOid)},
          baseRefOid: ${JSON.stringify(headOid)},
          updatedAt: mode.updatedAt,
          state: 'OPEN',
          isDraft: true,
          url: 'https://github.com/acme/paper/pull/42',
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{
              id: 'PRRT_777',
              isResolved: false,
              isOutdated: false,
              path: 'main.tex',
              diffSide: 'RIGHT',
              subjectType: 'LINE',
              line: 2,
              startLine: 2,
              originalLine: 2,
              originalStartLine: 2,
              comments: { nodes: comments }
            }]
          }
        }
      }
    }
  });
}
reply(404, { message: 'unknown endpoint: ' + endpoint });
`
  await fs.writeFile(fakeGhPath, fakeGhScript, { mode: 0o755 })
  invalidateGhAuthCache()

  const transport = new LocalTransport()
  const host = mockHost({
    capabilities: ['storage:own', 'settings:own', 'secrets:own'],
    settings: { ghPath: fakeGhPath }
  })
  let capturedOrca!: OrcaWorkerApi
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        capturedOrca = orca
        const resolveTarget = async () => ({ projectDir: repoDir, rootDir: repoDir, workspace: null, transport })
        registerCollabHandlers(orca, { resolveTarget })
        registerReviewHandlers(orca, { resolveTarget })
      }
    },
    { host }
  )

  try {
    // 1. Auto-detect PR #42
    const status = (await worker.request('collab.detect', { refresh: true })) as CollabStatus
    assert.equal(status.effective, 'shared')
    assert.equal(status.provider, 'github')
    assert.equal(status.github?.pr?.number, 42)
    assert.equal(status.github?.login, 'alice')

    // 2. Sync threads (runs GraphQL)
    const sync1 = (await worker.request('gh.sync', {})) as { ok: boolean; changed: boolean; stale: boolean }
    assert.equal(sync1.ok, true)
    assert.equal(sync1.changed, true)
    assert.equal(sync1.stale, false)

    // 3. Subsequent poll returns 304 -> zero GraphQL calls
    const modeNow = JSON.parse(await fs.readFile(modeFile, 'utf8'))
    modeNow.pr304 = true
    await fs.writeFile(modeFile, JSON.stringify(modeNow))
    const callsBefore304 = (await fs.readFile(logFile, 'utf8')).trim().split('\n').length
    const sync304 = (await worker.request('gh.sync', {})) as { ok: boolean; changed: boolean }
    assert.equal(sync304.ok, true)
    assert.equal(sync304.changed, false)
    const callsAfter304 = (await fs.readFile(logFile, 'utf8')).trim().split('\n').slice(callsBefore304)
    assert.ok(!callsAfter304.some((line) => line.includes('"graphql"')))

    // 4. Publish native thread in review mode -> 422 triggers automatic file-level downgrade once
    const backend = new LocalCollabBackend(repoDir)
    const nativeThread: ReviewThread = {
      id: 't_native_1',
      anchor: { file: 'main.tex', line: 2, startCol: 0, endCol: 6, anchorText: 'Line 2', beforeText: '', afterText: '', originalText: 'Line 2' },
      status: 'open',
      source: 'local',
      createdAt: 100,
      updatedAt: 100,
      messages: [{ id: 'm_n1', author: 'Alice', text: 'Note on line 2', createdAt: 100 }]
    }
    await backend.writeReviewTree({
      writes: [
        { rel: '.lumen-review/manifest.json', text: JSON.stringify({ schema: 2, createdBy: 'test' }) },
        {
          rel: '.lumen-review/threads/t_native_1.json',
          text: JSON.stringify({
            schema: 2,
            kind: 'thread',
            id: 't_native_1',
            anchor: nativeThread.anchor,
            source: 'local',
            status: { value: 'open', at: 100, by: 'Alice' },
            root: nativeThread.messages[0],
            createdAt: 100,
            deleted: null,
            home: null
          })
        }
      ],
      deletes: []
    })

    const pub = (await worker.request('gh.publish', { itemIds: ['t_native_1'], mode: 'review', allowDowngrade: true })) as {
      results: Array<{ itemId: string; fidelity: string }>
    }
    assert.equal(pub.results[0].fidelity, 'file')

    // 5. Outbox idempotency: reply fails with 502 after server recorded it -> retry finds op=<opId> and does NOT repost!
    const m2 = JSON.parse(await fs.readFile(modeFile, 'utf8'))
    m2.timeoutReplyOnce = true
    await fs.writeFile(modeFile, JSON.stringify(m2))

    const replyRes = (await worker.request('gh.reply', { threadId: 'gh-PRRT_777', text: 'Idempotent reply' })) as { queued: boolean; opId: string }
    assert.equal(replyRes.queued, true)
    const ob1 = (await worker.request('gh.outbox', {})) as { entries: GhOutboxEntry[] }
    assert.equal(ob1.entries.length, 1)
    assert.equal(ob1.entries[0].opId, replyRes.opId)

    const callsBeforeRetry = (await fs.readFile(logFile, 'utf8')).trim().split('\n').length
    // Reset nextAttemptAt so flushOutbox runs immediately
    const storedOb = await readOutbox(capturedOrca, 'github.com', 'acme', 'paper', 42)
    storedOb[0].nextAttemptAt = 0
    await writeOutbox(capturedOrca, 'github.com', 'acme', 'paper', 42, storedOb)
    await flushOutbox({
      orca: capturedOrca,
      backend,
      host: 'github.com',
      owner: 'acme',
      repo: 'paper',
      prNumber: 42,
      headOid,
      projectRelToTop: '',
      viewerLogin: 'alice',
      runner: 'local',
      ghPath: fakeGhPath
    })
    const callsDuringRetry = (await fs.readFile(logFile, 'utf8')).trim().split('\n').slice(callsBeforeRetry)
    assert.ok(!callsDuringRetry.some((ln) => ln.includes('/replies')), 'Retry must NOT re-post reply when op=<opId> is already present')
    const obAfter = (await worker.request('gh.outbox', {})) as { entries: GhOutboxEntry[] }
    assert.equal(obAfter.entries.length, 0)

    // 6. review.apply on a cached GitHub thread routes to outbox (never writes .lumen-review/replies/gh-*) AND preserves gh.cache overlay
    const applyGh = (await worker.request('review.apply', {
      ops: [
        {
          op: 'thread.reply',
          threadId: 'gh-PRRT_777',
          message: { id: 'r_via_apply', author: 'Alice', text: 'Reply via review.apply', createdAt: Date.now() }
        }
      ]
    })) as { state: { threads: ReviewThread[] }; queued: Array<{ index: number; opId: string }> }
    assert.equal(applyGh.queued.length, 1)
    assert.ok(applyGh.state.threads.some((t) => t.id === 'gh-PRRT_777'))
    const ghReplyDirExists = await fs
      .stat(path.join(repoDir, '.lumen-review', 'replies', 'gh-PRRT_777'))
      .then(() => true, () => false)
    assert.equal(ghReplyDirExists, false, 'Must never write orphan .lumen-review/replies/gh-* files to disk')
  } finally {
    await worker.deactivate()
  }
})

test('Outbox regressions: unconditional idempotency (attempts=0), mutex, enqueue-during-flush, commit re-batching, and persisted 429 pausedUntil', async () => {
  const repoDir = path.join(tmp, 'gh-outbox-reg-repo')
  const stateDir = path.join(tmp, 'gh-outbox-reg-state')
  await fs.mkdir(repoDir, { recursive: true })
  await fs.mkdir(stateDir, { recursive: true })

  execFileSync('git', ['init', repoDir], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Alice'])
  execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', 'https://github.com/acme/paper.git'])
  await fs.writeFile(path.join(repoDir, 'main.tex'), 'Line 1\nLine 2\nLine 3\n')
  execFileSync('git', ['-C', repoDir, 'add', 'main.tex'])
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'base'])
  const headOid = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

  const logFile = path.join(stateDir, 'calls.jsonl')
  const modeFile = path.join(stateDir, 'mode.json')
  await fs.writeFile(modeFile, JSON.stringify({ alreadyPostedOpId: 'op_attempts0_dup', rateLimitOnce: false, slowReplyMs: 0 }))

  const fakeGhPath = path.join(stateDir, 'fake-gh-outbox')
  const fakeGhScript = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const stdinData = fs.readFileSync(0, 'utf8');
const mode = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdinData }) + '\\n');
if (args[0] === 'auth' && args[1] === 'status') { console.log('Logged in to github.com as alice'); process.exit(0); }
const endpoint = args[args.length - 1];
function reply(status, bodyObj, extraHeaders = {}) {
  const hdrs = ['HTTP/1.1 ' + status + ' OK', 'x-ratelimit-remaining: 4990', 'x-ratelimit-reset: ' + Math.floor(Date.now() / 1000 + 3600)];
  for (const [k, v] of Object.entries(extraHeaders)) hdrs.push(k + ': ' + v);
  process.stdout.write(hdrs.join('\\r\\n') + '\\r\\n\\r\\n' + (bodyObj === null ? '' : JSON.stringify(bodyObj)));
  process.exit(status >= 400 ? 1 : 0);
}
if (endpoint === 'user') reply(200, { login: 'alice' });
if (endpoint === 'repos/acme/paper/pulls/99') {
  reply(200, { number: 99, updated_at: '2026-12-15T00:00:00Z', head: { sha: ${JSON.stringify(headOid)} } }, { etag: '"e99"' });
}
if (endpoint === 'repos/acme/paper/pulls/99/reviews') {
  if (mode.rateLimitOnce) {
    mode.rateLimitOnce = false;
    fs.writeFileSync(${JSON.stringify(modeFile)}, JSON.stringify(mode));
    reply(429, { message: 'rate limited' }, { 'retry-after': '120' });
  }
  reply(200, { id: 700, html_url: 'https://github.com/acme/paper/pull/99#pullrequestreview-700' });
}
if (endpoint.includes('/replies')) {
  if (mode.slowReplyMs > 0) {
    setTimeout(() => reply(201, { id: 800 }), mode.slowReplyMs);
    return;
  }
  reply(201, { id: 800 });
}
if (endpoint === 'graphql') {
  const comments = mode.alreadyPostedOpId
    ? [{
        id: 'C_dup',
        databaseId: 501,
        body: 'Already on server\\n\\n<!-- lumen-tex:item=t1 op=' + mode.alreadyPostedOpId + ' -->',
        createdAt: '2026-12-15T00:00:00Z',
        updatedAt: '2026-12-15T00:00:00Z',
        url: 'https://github.com/acme/paper/pull/99#discussion_r501',
        author: { login: 'alice' },
        commit: { oid: ${JSON.stringify(headOid)} },
        originalCommit: { oid: ${JSON.stringify(headOid)} }
      }]
    : [];
  reply(200, {
    data: {
      repository: {
        pullRequest: {
          headRefOid: ${JSON.stringify(headOid)},
          baseRefOid: ${JSON.stringify(headOid)},
          updatedAt: '2026-12-15T00:00:00Z',
          state: 'OPEN',
          isDraft: true,
          url: 'https://github.com/acme/paper/pull/99',
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: comments.length ? [{
              id: 'PRRT_99',
              isResolved: false,
              isOutdated: false,
              path: 'main.tex',
              diffSide: 'RIGHT',
              subjectType: 'LINE',
              line: 1,
              startLine: 1,
              originalLine: 1,
              originalStartLine: 1,
              comments: { nodes: comments }
            }] : []
          }
        }
      }
    }
  });
}
reply(404, { message: 'unknown: ' + endpoint });
`
  await fs.writeFile(fakeGhPath, fakeGhScript, { mode: 0o755 })
  invalidateGhAuthCache()

  const host = mockHost({ capabilities: ['storage:own', 'settings:own', 'secrets:own'] })
  let capturedOrca!: OrcaWorkerApi
  const worker = await mountWorker(
    {
      default(orca) {
        capturedOrca = orca
      }
    },
    { host }
  )
  const backend = new LocalCollabBackend(repoDir)
  const flushArgs = {
    orca: capturedOrca,
    backend,
    host: 'github.com',
    owner: 'acme',
    repo: 'paper',
    prNumber: 99,
    headOid,
    projectRelToTop: '',
    viewerLogin: 'alice',
    runner: 'local' as const,
    ghPath: fakeGhPath
  }

  try {
    // 1. Unconditional idempotency check even when attempts === 0
    await enqueueOutboxItem(capturedOrca, 'github.com', 'acme', 'paper', 99, {
      opId: 'op_attempts0_dup',
      kind: 'reply',
      state: 'pending',
      itemId: 'gh-PRRT_99',
      summary: 'Reply with attempts=0',
      payload: { rootCommentId: 501, text: 'Already on server' }
    })
    const res1 = await flushOutbox(flushArgs)
    assert.equal(res1.flushed, 1)
    assert.equal(res1.entries.length, 0)
    const calls1 = (await fs.readFile(logFile, 'utf8')).trim().split('\n')
    assert.ok(!calls1.some((c) => c.includes('/replies')), 'attempts=0 opId present on server must NOT re-post')

    // 2. Re-batching N pending publish items by commitId into 1 review POST
    await fs.writeFile(modeFile, JSON.stringify({ alreadyPostedOpId: '', rateLimitOnce: false, slowReplyMs: 0 }))
    await fs.writeFile(logFile, '')
    for (let i = 1; i <= 5; i += 1) {
      await enqueueOutboxItem(capturedOrca, 'github.com', 'acme', 'paper', 99, {
        opId: `op_batch_${i}`,
        kind: 'publish',
        state: 'pending',
        itemId: `t_b_${i}`,
        summary: `Publish ${i}`,
        payload: {
          headOid,
          comment: {
            itemId: `t_b_${i}`,
            opId: `op_batch_${i}`,
            fidelity: 'line',
            repoPath: 'main.tex',
            startLine: 1,
            endLine: 1,
            body: `Comment ${i}\n\n<!-- lumen-tex:item=t_b_${i} op=op_batch_${i} -->`,
            quotedExcerpt: 'Line 1'
          }
        }
      })
    }
    const resBatch = await flushOutbox(flushArgs)
    assert.equal(resBatch.flushed, 5)
    assert.equal(resBatch.entries.length, 0)
    const reviewPosts = (await fs.readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { args: string[]; stdinData: string })
      .filter((c) => c.args[c.args.length - 1].endsWith('/reviews'))
    assert.equal(reviewPosts.length, 1, '5 pending publish items sharing commitId must re-batch into 1 review POST')
    assert.equal(JSON.parse(reviewPosts[0].stdinData).comments.length, 5)

    // 3. Concurrent flushes + enqueue-during-flush mutex
    await fs.writeFile(modeFile, JSON.stringify({ alreadyPostedOpId: '', rateLimitOnce: false, slowReplyMs: 60 }))
    await fs.writeFile(logFile, '')
    await enqueueOutboxItem(capturedOrca, 'github.com', 'acme', 'paper', 99, {
      opId: 'op_conc_1',
      kind: 'reply',
      state: 'pending',
      itemId: 'gh-PRRT_99',
      summary: 'Concurrent reply',
      payload: { rootCommentId: 501, text: 'Concurrent test' }
    })
    const fA = flushOutbox(flushArgs)
    const fB = flushOutbox(flushArgs)
    const fC = flushOutbox(flushArgs)
    const enqDuring = enqueueOutboxItem(capturedOrca, 'github.com', 'acme', 'paper', 99, {
      opId: 'op_late_during_flush',
      kind: 'reply',
      state: 'pending',
      itemId: 'gh-PRRT_99',
      summary: 'Late enqueue',
      payload: { rootCommentId: 501, text: 'Late entry' }
    })
    await Promise.all([fA, fB, fC, enqDuring])
    const replyCalls = (await fs.readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .filter((l) => l.includes('/replies'))
    assert.equal(replyCalls.length, 1, '3 concurrent flushes must send op_conc_1 exactly once')
    const afterConc = await readOutbox(capturedOrca, 'github.com', 'acme', 'paper', 99)
    assert.equal(afterConc.length, 1)
    assert.equal(afterConc[0].opId, 'op_late_during_flush', 'Item enqueued during flush must NOT be lost')

    // Clear late item
    await writeOutbox(capturedOrca, 'github.com', 'acme', 'paper', 99, [])

    // 4. Persisted 429 pausedUntil blocks subsequent flushOutbox calls with 0 network requests
    await fs.writeFile(modeFile, JSON.stringify({ alreadyPostedOpId: '', rateLimitOnce: true, slowReplyMs: 0 }))
    await enqueueOutboxItem(capturedOrca, 'github.com', 'acme', 'paper', 99, {
      opId: 'op_429_1',
      kind: 'publish',
      state: 'pending',
      itemId: 't_429',
      summary: 'Rate limited item',
      payload: {
        headOid,
        comment: {
          itemId: 't_429',
          opId: 'op_429_1',
          fidelity: 'line',
          repoPath: 'main.tex',
          startLine: 1,
          endLine: 1,
          body: '429 test',
          quotedExcerpt: 'Line 1'
        }
      }
    })
    const res429 = await flushOutbox(flushArgs)
    assert.equal(res429.flushed, 0)
    assert.equal(res429.entries.length, 1)

    await fs.writeFile(logFile, '')
    const resPaused = await flushOutbox(flushArgs)
    assert.equal(resPaused.flushed, 0)
    const callsDuringPause = (await fs.readFile(logFile, 'utf8')).trim()
    assert.equal(callsDuringPause, '', 'Subsequent flush during persisted 429 pause window must fire 0 gh calls')
  } finally {
    await worker.deactivate()
  }
})

test('gh/convert.ts: resolved thread suggestion status & unterminated suggestion fence fallback', () => {
  // 1. Unterminated suggestion fence surfaced as plain comment
  const unterminated = parseSuggestionBlocks('Consider changing this:\n```suggestion\nNew proposed line')
  assert.equal(unterminated.blocks.length, 0)
  assert.ok(unterminated.rationale.includes('Consider changing this:'))
  assert.ok(unterminated.rationale.includes('New proposed line'))

  // 2. Resolved thread whose suggestion was NOT applied in workingText must NOT be marked accepted
  const resolvedUnapplied = ghThreadToReviewItems(
    {
      id: 'PRRT_res_unapplied',
      isResolved: true,
      isOutdated: false,
      path: 'main.tex',
      diffSide: 'RIGHT',
      subjectType: 'LINE',
      line: 1,
      startLine: 1,
      originalLine: 1,
      originalStartLine: 1,
      comments: {
        nodes: [
          {
            id: 'PRRC_r1',
            databaseId: 1001,
            body: '```suggestion\nBetter wording.\n```',
            createdAt: '2026-12-15T00:00:00Z',
            updatedAt: '2026-12-15T00:00:00Z',
            url: 'https://github.com/acme/paper/pull/1#discussion_r1001',
            author: { login: 'reviewer' },
            commit: { oid: 'a'.repeat(40) },
            originalCommit: { oid: 'a'.repeat(40) }
          }
        ]
      }
    },
    {
      host: 'github.com',
      owner: 'acme',
      repo: 'paper',
      prNumber: 1,
      projectRelToTop: '',
      viewerLogin: 'alice',
      blobTextAtOid: 'Original wording.',
      lineMap: null,
      workingText: 'Original wording.'
    }
  )
  assert.equal(resolvedUnapplied.suggestions[0].status, 'rejected')

  // 3. Resolved thread whose suggestion WAS applied in workingText is marked accepted
  const resolvedApplied = ghThreadToReviewItems(
    {
      id: 'PRRT_res_applied',
      isResolved: true,
      isOutdated: false,
      path: 'main.tex',
      diffSide: 'RIGHT',
      subjectType: 'LINE',
      line: 1,
      startLine: 1,
      originalLine: 1,
      originalStartLine: 1,
      comments: {
        nodes: [
          {
            id: 'PRRC_r2',
            databaseId: 1002,
            body: '```suggestion\nBetter wording.\n```',
            createdAt: '2026-12-15T00:00:00Z',
            updatedAt: '2026-12-15T00:00:00Z',
            url: 'https://github.com/acme/paper/pull/1#discussion_r1002',
            author: { login: 'reviewer' },
            commit: { oid: 'a'.repeat(40) },
            originalCommit: { oid: 'a'.repeat(40) }
          }
        ]
      }
    },
    {
      host: 'github.com',
      owner: 'acme',
      repo: 'paper',
      prNumber: 1,
      projectRelToTop: '',
      viewerLogin: 'alice',
      blobTextAtOid: 'Original wording.',
      lineMap: null,
      workingText: 'Better wording.'
    }
  )
  assert.equal(resolvedApplied.suggestions[0].status, 'accepted')
})

test('Outbox N6 & fail-closed regressions: GraphQL/REST 502 backoff, paginated issue comments, and paginated thread comments (>50)', async () => {
  const repoDir = path.join(tmp, 'gh-n6-repo')
  const stateDir = path.join(tmp, 'gh-n6-state')
  await fs.mkdir(repoDir, { recursive: true })
  await fs.mkdir(stateDir, { recursive: true })

  execFileSync('git', ['init', repoDir], { stdio: 'ignore' })
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Alice'])
  execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', 'https://github.com/acme/paper.git'])
  await fs.writeFile(path.join(repoDir, 'main.tex'), 'Line 1\nLine 2\n')
  execFileSync('git', ['-C', repoDir, 'add', 'main.tex'])
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'base'])
  const headOid = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

  const logFile = path.join(stateDir, 'calls.jsonl')
  const modeFile = path.join(stateDir, 'mode.json')
  const setMode = (m: Record<string, unknown>) => fs.writeFile(modeFile, JSON.stringify(m))
  await setMode({ restStatus: 200, gqlStatus: 200, issueCommentsStatus: 200, page2GqlStatus: 200, includeIssueOp: true, includeThreadPage2Op: true })

  const fakeGhPath = path.join(stateDir, 'fake-gh-n6')
  const fakeGhScript = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const stdinData = fs.readFileSync(0, 'utf8');
const mode = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdinData }) + '\\n');
if (args[0] === 'auth' && args[1] === 'status') { console.log('Logged in to github.com as alice'); process.exit(0); }
const endpoint = args[args.length - 1];
function reply(status, bodyObj) {
  const hdrs = ['HTTP/1.1 ' + status + ' OK', 'x-ratelimit-remaining: 4990', 'x-ratelimit-reset: ' + Math.floor(Date.now() / 1000 + 3600)];
  process.stdout.write(hdrs.join('\\r\\n') + '\\r\\n\\r\\n' + (bodyObj === null ? '' : JSON.stringify(bodyObj)));
  process.exit(status >= 400 ? 1 : 0);
}
if (endpoint === 'user') reply(200, { login: 'alice' });
if (endpoint === 'repos/acme/paper/pulls/101') {
  if (mode.restStatus >= 400) reply(mode.restStatus, { message: 'upstream rest error' });
  reply(200, { number: 101, updated_at: '2026-12-15T00:00:00Z', head: { sha: ${JSON.stringify(headOid)} } });
}
if (endpoint.startsWith('repos/acme/paper/issues/101/comments')) {
  const isPost = args.includes('POST');
  if (isPost) reply(201, { id: 9001 });
  if (mode.issueCommentsStatus >= 400) reply(mode.issueCommentsStatus, { message: 'issue comments 502' });
  const pageMatch = /[?&]page=(\\d+)/.exec(endpoint);
  const page = pageMatch ? Number(pageMatch[1]) : 1;
  if (page === 1) {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: 'Other comment ' + i }));
    reply(200, page1);
  }
  const page2 = mode.includeIssueOp
    ? [{ id: 101, body: 'Conversation note\\n\\n<!-- lumen-tex:item=t_conv op=op_issue_dup -->' }]
    : [{ id: 101, body: 'Unrelated page 2 comment' }];
  reply(200, page2);
}
if (endpoint.includes('/replies')) {
  reply(201, { id: 888 });
}
if (endpoint === 'graphql') {
  const isThreadCommentsPage = args.some((a) => a.startsWith('threadId='));
  if (isThreadCommentsPage) {
    if (mode.page2GqlStatus >= 400) reply(mode.page2GqlStatus, { message: 'page2 gql error' });
    const nodes = mode.includeThreadPage2Op
      ? [{
          id: 'C_51',
          databaseId: 551,
          body: 'Page 2 reply\\n\\n<!-- lumen-tex:item=gh-PRRT_101 op=op_thread_p2 -->',
          createdAt: '2026-12-15T00:01:00Z',
          updatedAt: '2026-12-15T00:01:00Z',
          url: 'https://github.com/acme/paper/pull/101#discussion_r551',
          author: { login: 'alice' },
          commit: { oid: ${JSON.stringify(headOid)} },
          originalCommit: { oid: ${JSON.stringify(headOid)} }
        }]
      : [];
    reply(200, { data: { node: { comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } });
  }
  if (mode.gqlStatus >= 400) reply(mode.gqlStatus, { message: 'gql 502' });
  const page1Comments = Array.from({ length: 50 }, (_, i) => ({
    id: 'C_' + i,
    databaseId: 500 + i,
    body: 'Comment ' + i,
    createdAt: '2026-12-15T00:00:00Z',
    updatedAt: '2026-12-15T00:00:00Z',
    url: 'https://github.com/acme/paper/pull/101#discussion_r' + (500 + i),
    author: { login: 'reviewer' },
    commit: { oid: ${JSON.stringify(headOid)} },
    originalCommit: { oid: ${JSON.stringify(headOid)} }
  }));
  reply(200, {
    data: {
      repository: {
        pullRequest: {
          headRefOid: ${JSON.stringify(headOid)},
          baseRefOid: ${JSON.stringify(headOid)},
          updatedAt: '2026-12-15T00:00:00Z',
          state: 'OPEN',
          isDraft: true,
          url: 'https://github.com/acme/paper/pull/101',
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{
              id: 'PRRT_101',
              isResolved: false,
              isOutdated: false,
              path: 'main.tex',
              diffSide: 'RIGHT',
              subjectType: 'LINE',
              line: 1,
              startLine: 1,
              originalLine: 1,
              originalStartLine: 1,
              comments: {
                pageInfo: { hasNextPage: true, endCursor: 'cursor_p1' },
                nodes: page1Comments
              }
            }]
          }
        }
      }
    }
  });
}
reply(404, { message: 'unknown: ' + endpoint });
`
  await fs.writeFile(fakeGhPath, fakeGhScript, { mode: 0o755 })
  invalidateGhAuthCache()

  const host = mockHost({ capabilities: ['storage:own', 'settings:own', 'secrets:own'] })
  let capturedOrca!: OrcaWorkerApi
  const worker = await mountWorker(
    {
      default(orca) {
        capturedOrca = orca
      }
    },
    { host }
  )
  const backend = new LocalCollabBackend(repoDir)
  const flushArgs = {
    orca: capturedOrca,
    backend,
    host: 'github.com',
    owner: 'acme',
    repo: 'paper',
    prNumber: 101,
    headOid,
    projectRelToTop: '',
    viewerLogin: 'alice',
    runner: 'local' as const,
    ghPath: fakeGhPath
  }

  const readCalls = async () => {
    const raw = await fs.readFile(logFile, 'utf8').catch(() => '')
    return raw.trim() ? raw.trim().split('\n').map((l) => JSON.parse(l) as { args: string[]; stdinData: string }) : []
  }

  try {
    // 1. Fail-closed when syncPrThreads returns ok=false (502 on GraphQL and 502 on REST): 0 POSTs, stays pending with backoff
    await enqueueOutboxItem(capturedOrca, 'github.com', 'acme', 'paper', 101, {
      opId: 'op_fail_closed_reply',
      kind: 'reply',
      state: 'pending',
      itemId: 'gh-PRRT_101',
      summary: 'Fail-closed reply',
      payload: { rootCommentId: 500, text: 'Should wait on 502' }
    })

    for (const failMode of [
      { restStatus: 200, gqlStatus: 502, issueCommentsStatus: 200, page2GqlStatus: 200 },
      { restStatus: 502, gqlStatus: 200, issueCommentsStatus: 200, page2GqlStatus: 200 }
    ]) {
      const ob = await readOutbox(capturedOrca, 'github.com', 'acme', 'paper', 101)
      ob[0].nextAttemptAt = 0
      await writeOutbox(capturedOrca, 'github.com', 'acme', 'paper', 101, ob)
      await fs.writeFile(logFile, '')
      await setMode(failMode)

      const tBefore = Date.now()
      const res = await flushOutbox(flushArgs)
      assert.equal(res.flushed, 0)
      assert.equal(res.entries.length, 1)
      assert.equal(res.entries[0].state, 'pending')
      assert.equal(res.entries[0].attempts, 0)
      assert.ok(res.entries[0].lastError)
      const storedAfterFail = await readOutbox(capturedOrca, 'github.com', 'acme', 'paper', 101)
      assert.ok(storedAfterFail[0].nextAttemptAt >= tBefore + 1000, 'Expected backoff nextAttemptAt')
      const calls = await readCalls()
      assert.equal(calls.some((c) => c.args[c.args.length - 1].includes('/replies')), false)
    }

    // 2. Paginated thread comments (>50 comments across 2 GraphQL pages): finds opId on comment 51 without re-posting;
    //    and fails closed if page 2 query fails
    await writeOutbox(capturedOrca, 'github.com', 'acme', 'paper', 101, [])
    await enqueueOutboxItem(capturedOrca, 'github.com', 'acme', 'paper', 101, {
      opId: 'op_thread_p2',
      kind: 'reply',
      state: 'pending',
      itemId: 'gh-PRRT_101',
      summary: 'Page 2 thread reply',
      payload: { rootCommentId: 500, text: 'Page 2 reply' }
    })
    await fs.writeFile(logFile, '')
    await setMode({ restStatus: 200, gqlStatus: 200, issueCommentsStatus: 200, page2GqlStatus: 502, includeThreadPage2Op: true })
    const p2FailRes = await flushOutbox(flushArgs)
    assert.equal(p2FailRes.flushed, 0)
    assert.equal(p2FailRes.entries[0].state, 'pending')
    assert.equal((await readCalls()).some((c) => c.args[c.args.length - 1].includes('/replies')), false)

    const obP2 = await readOutbox(capturedOrca, 'github.com', 'acme', 'paper', 101)
    obP2[0].nextAttemptAt = 0
    await writeOutbox(capturedOrca, 'github.com', 'acme', 'paper', 101, obP2)
    await fs.writeFile(logFile, '')
    await setMode({ restStatus: 200, gqlStatus: 200, issueCommentsStatus: 200, page2GqlStatus: 200, includeThreadPage2Op: true })
    const p2OkRes = await flushOutbox(flushArgs)
    assert.equal(p2OkRes.flushed, 1)
    assert.equal(p2OkRes.entries.length, 0)
    assert.equal((await readCalls()).some((c) => c.args[c.args.length - 1].includes('/replies')), false)

    // 3. Conversation-level issue-comment publish: fails closed if issues/{n}/comments fails;
    //    deduplicates when opId appears on page 2 of issues/{n}/comments
    await enqueueOutboxItem(capturedOrca, 'github.com', 'acme', 'paper', 101, {
      opId: 'op_issue_dup',
      kind: 'publish',
      state: 'pending',
      itemId: 't_conv',
      summary: 'Conversation publish',
      payload: {
        headOid,
        comment: {
          itemId: 't_conv',
          opId: 'op_issue_dup',
          fidelity: 'conversation',
          repoPath: 'missing.tex',
          startLine: 1,
          endLine: 1,
          body: 'Conversation note\n\n<!-- lumen-tex:item=t_conv op=op_issue_dup -->',
          quotedExcerpt: ''
        }
      }
    })
    await fs.writeFile(logFile, '')
    await setMode({ restStatus: 200, gqlStatus: 200, issueCommentsStatus: 502, page2GqlStatus: 200, includeIssueOp: true, includeThreadPage2Op: true })
    const icFailRes = await flushOutbox(flushArgs)
    assert.equal(icFailRes.flushed, 0)
    assert.equal(icFailRes.entries[0].state, 'pending')
    assert.equal((await readCalls()).some((c) => c.args.includes('POST') && c.args[c.args.length - 1].includes('/issues/101/comments')), false)

    const obIc = await readOutbox(capturedOrca, 'github.com', 'acme', 'paper', 101)
    obIc[0].nextAttemptAt = 0
    await writeOutbox(capturedOrca, 'github.com', 'acme', 'paper', 101, obIc)
    await fs.writeFile(logFile, '')
    await setMode({ restStatus: 200, gqlStatus: 200, issueCommentsStatus: 200, page2GqlStatus: 200, includeIssueOp: true, includeThreadPage2Op: true })
    const icDupRes = await flushOutbox(flushArgs)
    assert.equal(icDupRes.flushed, 1)
    assert.equal(icDupRes.entries.length, 0)
    const icCalls = await readCalls()
    assert.ok(
      icCalls.some((c) => c.args[c.args.length - 1].includes('issues/101/comments?per_page=100&page=2')),
      `Expected page=2 call, got: ${JSON.stringify(icCalls.map((c) => c.args[c.args.length - 1]))}`
    )
    assert.equal(icCalls.some((c) => c.args.includes('POST') && c.args[c.args.length - 1].includes('/issues/101/comments')), false)
  } finally {
    await worker.deactivate()
  }
})

test('Outbox Round 3 regressions: pagination exhaustion fails closed and needs-push retry preserves opId (0 duplicates)', async () => {
  const repoDir = path.join(tmp, 'gh-r3-repo')
  const stateDir = path.join(tmp, 'gh-r3-state')
  await fs.mkdir(repoDir, { recursive: true })
  await fs.mkdir(stateDir, { recursive: true })

  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never'
  }
  const git = (args: string[]) => execFileSync('git', ['-c', 'credential.helper=', ...args], { env: gitEnv, encoding: 'utf8' })
  git(['init', repoDir])
  git(['-C', repoDir, 'config', 'user.email', 'a@example.com'])
  git(['-C', repoDir, 'config', 'user.name', 'Alice'])
  git(['-C', repoDir, 'remote', 'add', 'origin', 'https://github.com/acme/paper.git'])
  await fs.writeFile(path.join(repoDir, 'main.tex'), 'Line 1\nLine 2\n')
  git(['-C', repoDir, 'add', 'main.tex'])
  git(['-C', repoDir, 'commit', '-m', 'base'])
  const headOid1 = git(['-C', repoDir, 'rev-parse', 'HEAD']).trim()

  const logFile = path.join(stateDir, 'calls.jsonl')
  const modeFile = path.join(stateDir, 'mode.json')
  const postedFile = path.join(stateDir, 'posted.json')
  const setMode = (m: Record<string, unknown>) => fs.writeFile(modeFile, JSON.stringify(m))
  await fs.writeFile(postedFile, JSON.stringify({ reviews: [], issues: [] }))

  const fakeGhPath = path.join(stateDir, 'fake-gh-r3')
  const fakeGhScript = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const stdinData = fs.readFileSync(0, 'utf8');
const mode = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8'));
const posted = JSON.parse(fs.readFileSync(${JSON.stringify(postedFile)}, 'utf8'));
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdinData }) + '\\n');
if (args[0] === 'auth' && args[1] === 'status') { console.log('Logged in to github.com as alice'); process.exit(0); }
const endpoint = args[args.length - 1];
const isPost = args.includes('POST');
function reply(status, bodyObj) {
  const hdrs = ['HTTP/1.1 ' + status + ' OK', 'x-ratelimit-remaining: 4990', 'x-ratelimit-reset: ' + Math.floor(Date.now() / 1000 + 3600)];
  process.stdout.write(hdrs.join('\\r\\n') + '\\r\\n\\r\\n' + (bodyObj === null ? '' : JSON.stringify(bodyObj)));
  process.exit(status >= 400 ? 1 : 0);
}
if (endpoint === 'user') reply(200, { login: 'alice' });
if (endpoint === 'repos/acme/paper/pulls/102') {
  reply(200, { number: 102, updated_at: '2026-12-15T00:00:00Z', head: { sha: mode.headOid } });
}
if (endpoint.startsWith('repos/acme/paper/pulls/102/files')) {
  reply(200, [{ filename: 'main.tex', patch: '@@ -1,2 +1,3 @@\\n Line 1\\n Line 2\\n+Line 3' }]);
}
if (endpoint === 'repos/acme/paper/pulls/102/reviews' && isPost) {
  const payload = JSON.parse(stdinData || '{}');
  for (const c of payload.comments || []) {
    posted.reviews.push({ path: c.path, line: c.line || 1, body: c.body });
  }
  fs.writeFileSync(${JSON.stringify(postedFile)}, JSON.stringify(posted));
  if (mode.ambiguousPost502) reply(502, { message: 'upstream gateway timeout' });
  reply(200, { id: 9001, html_url: 'https://github.com/acme/paper/pull/102#pullrequestreview-9001' });
}
if (endpoint.startsWith('repos/acme/paper/issues/102/comments') && !isPost) {
  if (mode.exhaustIssuePages) {
    reply(200, Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: 'unrelated ' + i })));
  }
  reply(200, posted.issues);
}
if (endpoint === 'repos/acme/paper/issues/102/comments' && isPost) {
  const payload = JSON.parse(stdinData || '{}');
  posted.issues.push({ id: 700 + posted.issues.length, body: payload.body });
  fs.writeFileSync(${JSON.stringify(postedFile)}, JSON.stringify(posted));
  if (mode.ambiguousPost502) reply(502, { message: 'upstream gateway timeout' });
  reply(200, { id: 700, html_url: 'https://github.com/acme/paper/pull/102#issuecomment-700' });
}
if (endpoint === 'graphql') {
  const reviewNodes = posted.reviews.map((r, i) => ({
    id: 'PRRT_R_' + i,
    isResolved: false,
    isOutdated: false,
    path: r.path,
    diffSide: 'RIGHT',
    subjectType: 'LINE',
    line: r.line,
    startLine: r.line,
    originalLine: r.line,
    originalStartLine: r.line,
    comments: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [{
        id: 'C_R_' + i,
        databaseId: 800 + i,
        body: r.body,
        createdAt: '2026-12-15T00:00:00Z',
        updatedAt: '2026-12-15T00:00:00Z',
        url: 'https://github.com/acme/paper/pull/102#discussion_r' + (800 + i),
        author: { login: 'alice' },
        commit: { oid: mode.headOid },
        originalCommit: { oid: mode.headOid }
      }]
    }
  }));
  reply(200, {
    data: {
      repository: {
        pullRequest: {
          headRefOid: mode.headOid,
          baseRefOid: ${JSON.stringify(headOid1)},
          updatedAt: '2026-12-15T00:00:00Z',
          state: 'OPEN',
          isDraft: true,
          url: 'https://github.com/acme/paper/pull/102',
          reviewThreads: {
            pageInfo: mode.exhaustThreadPages
              ? { hasNextPage: true, endCursor: null }
              : { hasNextPage: false, endCursor: null },
            nodes: reviewNodes
          }
        }
      }
    }
  });
}
reply(404, { message: 'unknown: ' + endpoint });
`
  await fs.writeFile(fakeGhPath, fakeGhScript, { mode: 0o755 })
  invalidateGhAuthCache()

  const host = mockHost({ capabilities: ['storage:own', 'settings:own', 'secrets:own'] })
  let capturedOrca!: OrcaWorkerApi
  const worker = await mountWorker(
    {
      default(orca) {
        capturedOrca = orca
      }
    },
    { host }
  )
  const backend = new LocalCollabBackend(repoDir)

  try {
    // 1. Exhausted GraphQL thread pagination (hasNextPage=true with missing cursor) -> fails closed with 0 POSTs
    await setMode({ headOid: headOid1, exhaustThreadPages: true, exhaustIssuePages: false, ambiguousPost502: false })
    await enqueueOutboxItem(capturedOrca, 'github.com', 'acme', 'paper', 102, {
      opId: 'op_exhaust_gql_1',
      kind: 'reply',
      state: 'pending',
      itemId: 'gh-PRRT_1',
      summary: 'Exhausted GQL reply',
      payload: { rootCommentId: 1, text: 'Wait when incomplete' }
    })
    const exGql = await flushOutbox({
      orca: capturedOrca,
      backend,
      host: 'github.com',
      owner: 'acme',
      repo: 'paper',
      prNumber: 102,
      headOid: headOid1,
      projectRelToTop: '',
      viewerLogin: 'alice',
      runner: 'local',
      ghPath: fakeGhPath
    })
    assert.equal(exGql.flushed, 0)
    assert.equal(exGql.entries[0].state, 'pending')
    assert.match(exGql.entries[0].lastError ?? '', /pagination limit/i)

    // 2. Exhausted REST issue-comment pagination (20 full 100-item pages) -> fails closed with 0 POSTs
    await writeOutbox(capturedOrca, 'github.com', 'acme', 'paper', 102, [])
    await setMode({ headOid: headOid1, exhaustThreadPages: false, exhaustIssuePages: true, ambiguousPost502: false })
    await enqueueOutboxItem(capturedOrca, 'github.com', 'acme', 'paper', 102, {
      opId: 'op_exhaust_ic_1',
      kind: 'publish',
      state: 'pending',
      itemId: 't_ic_ex',
      summary: 'Exhausted issue comments',
      payload: {
        headOid: headOid1,
        comment: {
          itemId: 't_ic_ex',
          opId: 'op_exhaust_ic_1',
          fidelity: 'conversation',
          repoPath: 'other.tex',
          startLine: 1,
          endLine: 1,
          body: 'Note\n\n<!-- lumen-tex:item=t_ic_ex op=op_exhaust_ic_1 -->',
          quotedExcerpt: ''
        }
      }
    })
    const exIc = await flushOutbox({
      orca: capturedOrca,
      backend,
      host: 'github.com',
      owner: 'acme',
      repo: 'paper',
      prNumber: 102,
      headOid: headOid1,
      projectRelToTop: '',
      viewerLogin: 'alice',
      runner: 'local',
      ghPath: fakeGhPath
    })
    assert.equal(exIc.flushed, 0)
    assert.equal(exIc.entries[0].state, 'pending')
    assert.match(exIc.entries[0].lastError ?? '', /pagination limit/i)
    assert.equal(JSON.parse(await fs.readFile(postedFile, 'utf8')).issues.length, 0)

    // 3. R3-1: needs-push raw item preserves opId across ambiguous 502 + Retry (0 duplicates!)
    await writeOutbox(capturedOrca, 'github.com', 'acme', 'paper', 102, [])
    await fs.writeFile(path.join(repoDir, 'main.tex'), 'Line 1\nLine 2\nLine 3\n')
    await setMode({ headOid: headOid1, exhaustThreadPages: false, exhaustIssuePages: false, ambiguousPost502: true })
    const nowMs = Date.now()
    const rawThread: ReviewThread = {
      id: 't_needspush_1',
      status: 'open',
      source: 'local',
      createdAt: nowMs,
      updatedAt: nowMs,
      anchor: {
        file: 'main.tex',
        line: 3,
        startCol: 0,
        endCol: 6,
        anchorText: 'Line 3',
        beforeText: 'Line 2\n',
        afterText: '\n',
        originalText: 'Line 3'
      },
      messages: [{ id: 'm1', author: 'alice', createdAt: nowMs, text: 'Check line 3' }]
    }
    const pubNeedPush = await publishItemsToPr({
      orca: capturedOrca,
      backend,
      host: 'github.com',
      owner: 'acme',
      repo: 'paper',
      prNumber: 102,
      headOid: headOid1,
      projectRelToTop: '',
      items: [{ kind: 'thread', thread: rawThread }],
      mode: 'review',
      runner: 'local',
      ghPath: fakeGhPath
    })
    assert.equal(pubNeedPush.results[0].fidelity, 'queued-needs-push')

    // User commits & pushes -> new headOid2
    git(['-C', repoDir, 'add', 'main.tex'])
    git(['-C', repoDir, 'commit', '-m', 'add line 3'])
    const headOid2 = git(['-C', repoDir, 'rev-parse', 'HEAD']).trim()
    await setMode({ headOid: headOid2, exhaustThreadPages: false, exhaustIssuePages: false, ambiguousPost502: true })

    // First flush commits review on GitHub with entry.opId, then gets ambiguous 502
    const flush1 = await flushOutbox({
      orca: capturedOrca,
      backend,
      host: 'github.com',
      owner: 'acme',
      repo: 'paper',
      prNumber: 102,
      headOid: headOid2,
      projectRelToTop: '',
      viewerLogin: 'alice',
      runner: 'local',
      ghPath: fakeGhPath
    })
    assert.equal(flush1.flushed, 0)
    assert.equal(flush1.entries.length, 1)
    assert.equal(JSON.parse(await fs.readFile(postedFile, 'utf8')).reviews.length, 1)

    // Simulate manual Retry button (reset state='pending', nextAttemptAt=0) and flush again -> MUST reconcile via preserved opId with 0 duplicates!
    const obRetry = await readOutbox(capturedOrca, 'github.com', 'acme', 'paper', 102)
    obRetry[0].state = 'pending'
    obRetry[0].nextAttemptAt = 0
    await writeOutbox(capturedOrca, 'github.com', 'acme', 'paper', 102, obRetry)
    await setMode({ headOid: headOid2, exhaustThreadPages: false, exhaustIssuePages: false, ambiguousPost502: false })

    const flush2 = await flushOutbox({
      orca: capturedOrca,
      backend,
      host: 'github.com',
      owner: 'acme',
      repo: 'paper',
      prNumber: 102,
      headOid: headOid2,
      projectRelToTop: '',
      viewerLogin: 'alice',
      runner: 'local',
      ghPath: fakeGhPath
    })
    assert.equal(flush2.flushed, 1)
    assert.equal(flush2.entries.length, 0)
    assert.equal(JSON.parse(await fs.readFile(postedFile, 'utf8')).reviews.length, 1, 'Expected 0 duplicate PR comments after Retry!')
  } finally {
    await worker.deactivate()
  }
})

test('Milestone 1 GH regressions: RFC-3986 path chars in GH_ENDPOINT_RES, enqueueOnFailure on 422-retry/individual/conversation, and multi-line suggestion spans', async () => {
  // 1. RFC-3986 path chars ~, (, ), ', *, ! allowed in contents endpoint
  const oid = 'b'.repeat(40)
  for (const okPath of [
    `repos/acme/paper/contents/docs/~draft(v1)'s*note!1.tex?ref=${oid}`,
    `repos/acme/paper/contents/fig%20(1).pdf?ref=${oid}`
  ]) {
    assert.equal(validateGhEndpoint(okPath), okPath)
  }
  assert.throws(() => validateGhEndpoint(`repos/acme/paper/contents/../secret.tex?ref=${oid}`))

  // 2. publishItemsToPr honors enqueueOnFailure on 422-retry, individual, and conversation failures + multi-line suggestion spans
  const repoDir = path.join(tmp, 'gh-m1-repo')
  await fs.mkdir(repoDir, { recursive: true })
  const git = (args: string[]) => execFileSync('git', args, { encoding: 'utf8' })
  git(['init', repoDir])
  git(['-C', repoDir, 'config', 'user.email', 'a@example.com'])
  git(['-C', repoDir, 'config', 'user.name', 'Alice'])
  await fs.writeFile(path.join(repoDir, 'main.tex'), 'Line 1\nLine 2\nLine 3\nLine 4\n')
  git(['-C', repoDir, 'add', 'main.tex'])
  git(['-C', repoDir, 'commit', '-m', 'init'])
  const headOid = git(['-C', repoDir, 'rev-parse', 'HEAD']).trim()

  const host = mockHost({ capabilities: ['storage:own', 'settings:own'] })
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
    const patch = '@@ -1,4 +1,4 @@\n Line 1\n+Line 2\n Line 3\n'
    const postedPayloads: Array<{ endpoint: string; body: Record<string, unknown> }> = []
    let failMode: '422-retry' | 'individual' | 'conversation' | 'ok' = '422-retry'

    const mockBackend = {
      kind: 'ssh' as const,
      projectDir: repoDir,
      probe: async () => {
        throw new Error('unused')
      },
      gitSync: async () => ({ ok: true, code: 0 }),
      gitDiffStat: async () => ({ numstat: [], eol: [], hunks: [] }),
      gitShowFile: async ({ rel }: { rel: string }) => ({
        found: rel === 'main.tex',
        text: 'Line 1\nLine 2\nLine 3\nLine 4\n',
        sha256: 'x'
      }),
      gitFetchCommit: async () => ({ ok: true }),
      gitInfoExclude: async () => ({ ok: true }),
      gitCommitPaths: async () => ({ ok: true }),
      readReviewTree: async () => ({ legacy: null, manifest: null, files: [], digest: '0:0:0' }),
      writeReviewTree: async () => ({ ok: true, mtimeMs: 0, conflicts: [] }),
      migrateReview: async () => ({ dryRun: false, from: 'none' as const, threads: 0, replies: 0, suggestions: 0, backup: null }),
      ghExec: async (params: { endpoint?: string; method?: string; bodyJson?: string }) => {
        const ep = params.endpoint ?? ''
        if (ep.includes('/files')) {
          return {
            ok: true,
            status: 200,
            headers: {},
            body: JSON.stringify([{ filename: 'main.tex', patch }])
          }
        }
        const parsedBody = params.bodyJson ? (JSON.parse(params.bodyJson) as Record<string, unknown>) : {}
        postedPayloads.push({ endpoint: ep, body: parsedBody })
        if (failMode === '422-retry') {
          if (Array.isArray(parsedBody.comments) && (parsedBody.comments[0] as { line?: number })?.line) {
            return { ok: false, status: 422, headers: {}, body: '{"message":"Unprocessable"}' }
          }
          return { ok: false, status: 500, headers: {}, body: '{"message":"Retry failed"}' }
        }
        if (failMode === 'individual' || failMode === 'conversation') {
          return { ok: false, status: 502, headers: {}, body: '{"message":"Upstream error"}' }
        }
        return { ok: true, status: 201, headers: {}, body: JSON.stringify({ html_url: 'https://github.com/x', id: 1 }) }
      }
    }

    const lineThread: ReviewThread = {
      id: 't_line',
      anchor: { file: 'main.tex', line: 2, startCol: 0, endCol: 6, anchorText: 'Line 2', beforeText: '', afterText: '', originalText: 'Line 2' },
      status: 'open',
      source: 'local',
      createdAt: 1,
      updatedAt: 1,
      messages: [{ id: 'm1', author: 'a', text: 'Note', createdAt: 1 }]
    }
    const convoThread: ReviewThread = {
      id: 't_convo',
      anchor: { file: 'outside.tex', line: 1, startCol: 0, endCol: 3, anchorText: 'abc', beforeText: '', afterText: '', originalText: 'abc' },
      status: 'open',
      source: 'local',
      createdAt: 1,
      updatedAt: 1,
      messages: [{ id: 'm2', author: 'a', text: 'Convo note', createdAt: 1 }]
    }

    // A) 422 retry failure enqueues into outbox
    failMode = '422-retry'
    const res422 = await publishItemsToPr({
      orca: capturedOrca,
      backend: mockBackend,
      host: 'github.com',
      owner: 'acme',
      repo: 'paper',
      prNumber: 201,
      headOid,
      projectRelToTop: '',
      items: [{ kind: 'thread', thread: lineThread, opId: 'op_retry422_1' }],
      mode: 'review',
      allowDowngrade: true,
      runner: 'remote'
    })
    assert.equal(res422.results[0].fidelity, 'failed')
    let ob = await readOutbox(capturedOrca, 'github.com', 'acme', 'paper', 201)
    assert.equal(ob.length, 1)
    assert.equal(ob[0].opId, 'op_retry422_1')
    assert.equal(ob[0].downgraded, true)

    // B) mode === 'individual' failure + conversation failure enqueue into outbox
    failMode = 'individual'
    const resInd = await publishItemsToPr({
      orca: capturedOrca,
      backend: mockBackend,
      host: 'github.com',
      owner: 'acme',
      repo: 'paper',
      prNumber: 202,
      headOid,
      projectRelToTop: '',
      items: [
        { kind: 'thread', thread: lineThread, opId: 'op_ind_12345' },
        { kind: 'thread', thread: convoThread, opId: 'op_convo_123' }
      ],
      mode: 'individual',
      runner: 'remote'
    })
    assert.equal(resInd.results.length, 2)
    assert.ok(resInd.results.every((r) => r.fidelity === 'failed'))
    ob = await readOutbox(capturedOrca, 'github.com', 'acme', 'paper', 202)
    assert.deepEqual(
      ob.map((e) => e.opId),
      ['op_ind_12345', 'op_convo_123']
    )

    // C) enqueueOnFailure: false does NOT enqueue
    await publishItemsToPr({
      orca: capturedOrca,
      backend: mockBackend,
      host: 'github.com',
      owner: 'acme',
      repo: 'paper',
      prNumber: 203,
      headOid,
      projectRelToTop: '',
      items: [
        { kind: 'thread', thread: lineThread, opId: 'op_noq_12345' },
        { kind: 'thread', thread: convoThread, opId: 'op_noq_67890' }
      ],
      mode: 'individual',
      runner: 'remote',
      enqueueOnFailure: false
    })
    assert.equal((await readOutbox(capturedOrca, 'github.com', 'acme', 'paper', 203)).length, 0)

    // D) Multi-line suggestion span [startLine..endLine]:
    // Patch only covers lines 1..3 (NOT line 4). Suggestion spanning lines 3..4 MUST downgrade to 'file'.
    // Suggestion spanning lines 2..3 MUST publish as 'line' with start_line=2, line=3, and 2-line baseSlice!
    failMode = 'ok'
    postedPayloads.length = 0
    const resSpan = await publishItemsToPr({
      orca: capturedOrca,
      backend: mockBackend,
      host: 'github.com',
      owner: 'acme',
      repo: 'paper',
      prNumber: 204,
      headOid,
      projectRelToTop: '',
      items: [
        {
          kind: 'suggestion',
          opId: 'op_span_ok12',
          suggestion: {
            id: 's_span_ok',
            anchor: {
              file: 'main.tex',
              line: 2,
              startCol: 0,
              endCol: 6,
              anchorText: 'Line 2\nLine 3',
              beforeText: '',
              afterText: '',
              originalText: 'Line 2\nLine 3'
            },
            proposedText: 'New 2\nNew 3',
            author: 'Alice',
            status: 'pending',
            source: 'local',
            createdAt: 1,
            updatedAt: 1
          }
        },
        {
          kind: 'suggestion',
          opId: 'op_span_part',
          suggestion: {
            id: 's_span_partial',
            anchor: {
              file: 'main.tex',
              line: 3,
              startCol: 0,
              endCol: 6,
              anchorText: 'Line 3\nLine 4',
              beforeText: '',
              afterText: '',
              originalText: 'Line 3\nLine 4'
            },
            proposedText: 'New 3\nNew 4',
            author: 'Alice',
            status: 'pending',
            source: 'local',
            createdAt: 1,
            updatedAt: 1
          }
        }
      ],
      mode: 'review',
      allowDowngrade: true,
      runner: 'remote'
    })
    assert.equal(resSpan.results[0].fidelity, 'line')
    assert.equal(resSpan.results[1].fidelity, 'file', 'Multi-line suggestion partially outside diff must downgrade to file')
    const revPost = postedPayloads.find((p) => p.endpoint.endsWith('/reviews'))
    const postedComments = (revPost?.body.comments ?? []) as Array<{
      start_line?: number
      line?: number
      subject_type?: string
      body: string
    }>
    assert.equal(postedComments[0].start_line, 2)
    assert.equal(postedComments[0].line, 3)
    assert.match(postedComments[0].body, /```suggestion\nNew 2\nNew 3\n```/)
    assert.equal(postedComments[1].subject_type, 'file')
  } finally {
    await worker.deactivate()
  }
})
