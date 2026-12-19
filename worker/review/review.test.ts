import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import type { ReviewState, ReviewSuggestion, ReviewThread } from '../../src/protocol'
import { LocalCollabBackend, withLocalReviewWriteLock, type CollabBackend } from '../collab/backend'
import { LocalTransport, type CompileTransport } from '../transport/index'
import { DiffJobManager, gitDiff, gitLog, parseUnifiedDiff, validateGitRev } from './git-diff'
import { healConflictedRecord, healConflictedRecordWithGitFallback, parseConflictMarkers } from './heal'
import { exportLatexReviewMarkup, parseLatexReviewMarkup } from './markup'
import { migrateV1ToV2 } from './migrate'
import {
  overleafStatus,
  validateOverleafProjectId
} from './overleaf'
import { registerReviewHandlers } from './register'
import {
  REVIEW_FILENAME,
  REVIEW_TMP_FILENAME,
  REVIEW_V2_DIRNAME,
  isReviewSidecarName,
  isReviewSidecarPath,
  loadReviewState,
  normalizeReviewState,
  saveReviewState
} from './store'
import { applyReviewOps, loadReviewTreeDetailed, serializeRecordV2 } from './store-v2'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-review-test-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

test('store.ts loads, normalizes, and atomically saves Storage v2 (.lumen-review/) with sidecar path checks', async () => {
  const proj = path.join(tmp, 'store-proj')
  await fs.mkdir(proj, { recursive: true })
  const transport = new LocalTransport()

  assert.equal(isReviewSidecarName('.lumen-review.json'), true)
  assert.equal(isReviewSidecarName('.lumen-review.json.tmp'), true)
  assert.equal(isReviewSidecarName('main.tex'), false)
  assert.equal(isReviewSidecarPath('.lumen-review/threads/t1.json'), true)
  assert.equal(isReviewSidecarPath('.lumen-review.tmp-abc/manifest.json'), true)
  assert.equal(isReviewSidecarPath('.lumen/agent-suggestions/req1.json'), true)
  assert.equal(isReviewSidecarPath('sections/intro.tex'), false)

  const initial = await loadReviewState({ projectDir: proj, transport })
  assert.equal(initial.version, 1)
  assert.deepEqual(initial.threads, [])
  assert.deepEqual(initial.suggestions, [])
  assert.equal(initial.meta?.layout, 'none')

  const state: ReviewState = {
    version: 1,
    threads: [
      {
        id: 't1',
        anchor: {
          file: 'main.tex',
          line: 4,
          startCol: 0,
          endCol: 5,
          anchorText: 'Hello',
          beforeText: '',
          afterText: ' world',
          originalText: 'Hello',
          baseCommit: 'a'.repeat(40)
        },
        status: 'open',
        source: 'local',
        createdAt: 100,
        updatedAt: 100,
        messages: [{ id: 'm1', author: 'Alice', text: 'Clarify', createdAt: 100 }]
      }
    ],
    suggestions: [
      {
        id: 's1',
        anchor: {
          file: 'main.tex',
          line: 5,
          startCol: 0,
          endCol: 3,
          anchorText: 'old',
          beforeText: '',
          afterText: '',
          originalText: 'old'
        },
        proposedText: 'new',
        author: 'Alice',
        status: 'pending',
        source: 'track',
        track: { kind: 'insert', text: 'new', groupId: 'g1' },
        agent: { kind: 'orca-agent', label: 'codex' },
        threadId: 't1',
        createdAt: 100,
        updatedAt: 100
      }
    ]
  }

  const saved = await saveReviewState({ projectDir: proj, transport, state })
  assert.equal(saved.ok, true)
  const entries = await fs.readdir(proj)
  assert.ok(entries.includes(REVIEW_V2_DIRNAME))
  assert.ok(!entries.includes(REVIEW_FILENAME))
  assert.ok(!entries.includes(REVIEW_TMP_FILENAME))

  const loaded = await loadReviewState({ projectDir: proj, transport })
  assert.equal(loaded.version, 1)
  assert.equal(loaded.meta?.layout, 'v2')
  assert.equal(loaded.threads.length, 1)
  assert.equal(loaded.threads[0].anchor.baseCommit, 'a'.repeat(40))
  assert.equal(loaded.suggestions.length, 1)
  assert.equal(loaded.suggestions[0].source, 'track')
  assert.deepEqual(loaded.suggestions[0].track, { kind: 'insert', text: 'new', groupId: 'g1' })
  assert.deepEqual(loaded.suggestions[0].agent, { kind: 'orca-agent', label: 'codex' })
  assert.equal(loaded.suggestions[0].threadId, 't1')

  // F9: Unknown future source values are preserved and marked readOnly: true
  const normUnknown = normalizeReviewState({
    threads: [
      {
        id: 't_future',
        anchor: { file: 'main.tex', line: 1, startCol: 0, endCol: 1, anchorText: 'x', beforeText: '', afterText: '', originalText: 'x' },
        status: 'open',
        source: 'future-collab-v3',
        createdAt: 1,
        updatedAt: 1,
        messages: []
      }
    ],
    suggestions: [
      {
        id: 's_future',
        anchor: { file: 'main.tex', line: 1, startCol: 0, endCol: 1, anchorText: 'x', beforeText: '', afterText: '', originalText: 'x' },
        proposedText: 'y',
        author: 'Bot',
        status: 'pending',
        source: 'future-sugg-v3',
        createdAt: 1,
        updatedAt: 1
      }
    ]
  })
  assert.equal(normUnknown.threads[0].source, 'future-collab-v3' as unknown as ReviewThread['source'])
  assert.equal(normUnknown.threads[0].readOnly, true)
  assert.equal(normUnknown.suggestions[0].source, 'future-sugg-v3' as unknown as ReviewSuggestion['source'])
  assert.equal(normUnknown.suggestions[0].readOnly, true)
  assert.equal(normalizeReviewState(null).version, 1)

  // F9: applyReviewOps treats unknown source on disk as readOnly even without "readOnly": true on disk
  await fs.writeFile(
    path.join(proj, '.lumen-review', 'threads', 't_unknown_disk.json'),
    JSON.stringify({
      schema: 2,
      kind: 'thread',
      id: 't_unknown_disk',
      anchor: { file: 'main.tex', line: 1, startCol: 0, endCol: 1, anchorText: 'x', beforeText: '', afterText: '', originalText: 'x' },
      source: 'future-v9',
      status: { value: 'open', at: 1, by: 'Bot' },
      root: { id: 'r_u1', author: 'Bot', text: 'Future', createdAt: 1 },
      createdAt: 1,
      deleted: null,
      home: null
    })
  )
  const mutUnknown = await applyReviewOps({
    projectDir: proj,
    transport,
    ops: [{ op: 'thread.setStatus', threadId: 't_unknown_disk', status: 'resolved', at: 999 }]
  })
  assert.equal(mutUnknown.conflicts.some((c) => c.id === 't_unknown_disk' && c.reason === 'read_only'), true)
})

test('migrate.ts performs dryRun, atomic v1->v2 migration, and dual-read when legacy is updated post-migration', async () => {
  const proj = path.join(tmp, 'migrate-proj')
  await fs.mkdir(proj, { recursive: true })
  const transport = new LocalTransport()

  const v1: ReviewState = {
    version: 1,
    threads: [
      {
        id: 'bad/id:1',
        anchor: { file: 'main.tex', line: 2, startCol: 0, endCol: 4, anchorText: 'Text', beforeText: '', afterText: '', originalText: 'Text' },
        status: 'open',
        source: 'local',
        createdAt: 1000,
        updatedAt: 2000,
        messages: [
          { id: 'm1', author: 'Alice', text: 'Root', createdAt: 1000 },
          { id: 'm2', author: 'Bob', text: 'Reply 1', createdAt: 2000 }
        ]
      }
    ],
    suggestions: [
      {
        id: 's_legacy',
        anchor: { file: 'main.tex', line: 3, startCol: 0, endCol: 2, anchorText: 'ab', beforeText: '', afterText: '', originalText: 'ab' },
        proposedText: 'cd',
        author: 'Alice',
        status: 'pending',
        source: 'local',
        createdAt: 1000,
        updatedAt: 1000
      }
    ]
  }
  await fs.writeFile(path.join(proj, REVIEW_FILENAME), JSON.stringify(v1, null, 2))

  const dry = await migrateV1ToV2({ projectDir: proj, transport, dryRun: true })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.from, 'legacy')
  assert.equal(dry.threads, 1)
  assert.equal(dry.replies, 1)
  assert.equal(dry.suggestions, 1)

  const live = await migrateV1ToV2({ projectDir: proj, transport, dryRun: false })
  assert.equal(live.dryRun, false)
  assert.equal(live.from, 'legacy')
  assert.ok(live.backup?.startsWith('.lumen-review.json.migrated-'))

  const loaded = await loadReviewState({ projectDir: proj, transport })
  assert.equal(loaded.meta?.layout, 'v2')
  assert.equal(loaded.threads.length, 1)
  assert.equal(loaded.threads[0].messages.length, 2)
  assert.match(loaded.threads[0].id, /^l_[0-9a-f]{24}$/)

  // Dual-read: old Lumen build writes .lumen-review.json with an additional thread
  const v1Updated: ReviewState = {
    ...v1,
    threads: [
      ...v1.threads,
      {
        id: 't_from_old_build',
        anchor: { file: 'main.tex', line: 9, startCol: 0, endCol: 1, anchorText: 'Z', beforeText: '', afterText: '', originalText: 'Z' },
        status: 'open',
        source: 'local',
        createdAt: 3000,
        updatedAt: 3000,
        messages: [{ id: 'm3', author: 'OldClient', text: 'From old Lumen', createdAt: 3000 }]
      }
    ]
  }
  await fs.writeFile(path.join(proj, REVIEW_FILENAME), JSON.stringify(v1Updated, null, 2))
  const mixed = await loadReviewState({ projectDir: proj, transport })
  assert.equal(mixed.meta?.layout, 'mixed')
  assert.equal(mixed.threads.length, 2)
  assert.ok(mixed.threads.some((t) => t.id === 't_from_old_build'))
})

test('heal.ts resolves plain & diff3 conflict markers semantically and flags unparsable conflicts readOnly', async () => {
  const oursRec = {
    schema: 2,
    kind: 'thread',
    id: 't_race',
    anchor: { file: 'main.tex', line: 10, startCol: 0, endCol: 3, anchorText: 'foo', beforeText: '', afterText: '', originalText: 'foo' },
    source: 'local',
    status: { value: 'open', at: 1000, by: 'Alice' },
    root: { id: 'r1', author: 'Alice', text: 'Check', createdAt: 1000 },
    createdAt: 1000,
    deleted: null,
    home: null
  }
  const theirsRec = {
    ...oursRec,
    anchor: { ...oursRec.anchor, line: 15 },
    status: { value: 'resolved', at: 2000, by: 'Bob' }
  }

  const oursLines = serializeRecordV2(oursRec).split('\n')
  const theirsLines = serializeRecordV2(theirsRec).split('\n')
  const diff3Text = [
    '<<<<<<< HEAD',
    ...oursLines,
    '||||||| base',
    '{}',
    '=======',
    ...theirsLines,
    '>>>>>>> branch-b'
  ].join('\n')

  assert.ok(parseConflictMarkers(diff3Text))
  const healed = healConflictedRecord(diff3Text)
  assert.equal(healed.ok, true)
  if (healed.ok) {
    assert.deepEqual((healed.record.status as { value: string }).value, 'resolved')
    assert.equal((healed.record.anchor as { line: number }).line, 15)
  }

  const broken = '<<<<<<< HEAD\n{"bad":\n=======\n{"bad": 2}\n>>>>>>> b'
  const failedHeal = healConflictedRecord(broken)
  assert.equal(failedHeal.ok, false)
  if (!failedHeal.ok) {
    assert.equal(failedHeal.conflicted, true)
  }
})

test('review.save baseIds compat shim preserves concurrent additions (F1 regression)', async () => {
  const proj = path.join(tmp, 'compat-proj')
  await fs.mkdir(proj, { recursive: true })
  const transport = new LocalTransport()

  const t1: ReviewThread = {
    id: 't_one',
    anchor: { file: 'main.tex', line: 1, startCol: 0, endCol: 1, anchorText: 'A', beforeText: '', afterText: '', originalText: 'A' },
    status: 'open',
    source: 'local',
    createdAt: 100,
    updatedAt: 100,
    messages: [{ id: 'r_one', author: 'A', text: 'One', createdAt: 100 }]
  }
  const t2: ReviewThread = {
    id: 't_two',
    anchor: { file: 'main.tex', line: 2, startCol: 0, endCol: 1, anchorText: 'B', beforeText: '', afterText: '', originalText: 'B' },
    status: 'open',
    source: 'local',
    createdAt: 200,
    updatedAt: 200,
    messages: [{ id: 'r_two', author: 'B', text: 'Two', createdAt: 200 }]
  }

  await applyReviewOps({
    projectDir: proj,
    transport,
    ops: [
      { op: 'thread.create', thread: t1 },
      { op: 'thread.create', thread: t2 }
    ]
  })

  // Frame only knew about t_one (baseIds: ['t_one']), deletes t_one; concurrent t_two MUST survive!
  await saveReviewState({
    projectDir: proj,
    transport,
    state: { version: 1, threads: [], suggestions: [] },
    baseIds: ['t_one']
  })

  const afterSave = await loadReviewState({ projectDir: proj, transport })
  assert.deepEqual(
    afterSave.threads.map((t) => t.id),
    ['t_two']
  )
})

test('git-diff.ts validates git revs, parses unified diffs, handles non-git repos, and runs DiffJobManager lifecycle', async () => {
  assert.equal(validateGitRev('HEAD~1'), 'HEAD~1')
  assert.equal(validateGitRev('WORKTREE'), 'WORKTREE')
  assert.equal(validateGitRev('OVERLAY'), 'OVERLAY')
  for (const bad of ['-flag', 'HEAD;rm -rf', 'a b', 'HEAD && id', '../etc', 'rev\0']) {
    assert.throws(() => validateGitRev(bad))
  }

  const parsed = parseUnifiedDiff(
    [
      'diff --git a/main.tex b/main.tex',
      '--- a/main.tex',
      '+++ b/main.tex',
      '@@ -1,2 +1,2 @@',
      '-old line',
      '+new line',
      ' context'
    ].join('\n')
  )
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].file, 'main.tex')
  assert.equal(parsed[0].hunks[0].lines.length, 3)

  const nonGit = path.join(tmp, 'non-git')
  await fs.mkdir(nonGit, { recursive: true })
  const transport = new LocalTransport()
  assert.equal((await gitLog({ projectDir: nonGit, transport })).isGitRepo, false)
  assert.equal((await gitDiff({ projectDir: nonGit, transport, baseRev: 'HEAD', targetRev: 'WORKTREE' })).isGitRepo, false)

  const gitRepoRaw = path.join(tmp, 'git-repo')
  await fs.mkdir(gitRepoRaw, { recursive: true })
  const gitRepo = await fs.realpath(gitRepoRaw)
  const runGit = (args: string[]) => {
    const r = spawnSync('git', ['-C', gitRepo, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
  }
  runGit(['init'])
  runGit(['config', 'user.email', 'test@example.com'])
  runGit(['config', 'user.name', 'Test User'])
  await fs.writeFile(path.join(gitRepo, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nFirst\n\\end{document}\n')
  runGit(['add', 'main.tex'])
  runGit(['commit', '-m', 'Initial commit'])

  const log = await gitLog({ projectDir: gitRepo, transport })
  assert.equal(log.isGitRepo, true)
  assert.equal(log.commits.length, 1)
  assert.equal(log.commits[0].subject, 'Initial commit')

  const overlays = new Map([[path.join(gitRepo, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nFirst edited\n\\end{document}\n']])
  const diff = await gitDiff({ projectDir: gitRepo, transport, baseRev: 'HEAD', targetRev: 'OVERLAY', overlays })
  assert.equal(diff.isGitRepo, true)
  assert.equal(diff.files.length, 1)
  assert.ok(diff.files[0].hunks[0].lines.includes('+First edited'))

  const pdfBytes = Buffer.from('%PDF-1.4\n%diff-mock\n', 'utf8')
  const sshMock = {
    kind: 'ssh',
    execHelper: async (op: string) => {
      assert.equal(op, 'git_latexdiff')
      return { ok: true, pdfB64: pdfBytes.toString('base64') }
    }
  } as unknown as CompileTransport

  const mgr = new DiffJobManager()
  const { jobId } = mgr.start({
    projectDir: '/remote/paper',
    mainFile: '/remote/paper/main.tex',
    engine: 'pdflatex',
    transport: sshMock,
    baseRev: 'HEAD~1',
    targetRev: 'WORKTREE',
    overlays: new Map()
  })
  const polled = await mgr.poll(jobId)
  assert.equal(polled.status, 'ready')
  assert.equal(polled.chunks, 1)
  assert.equal(polled.pdfSize, pdfBytes.length)
  const chunk = mgr.chunk(jobId, 0)
  assert.deepEqual(Buffer.from(chunk.data, 'base64'), pdfBytes)
})

test('overleaf.ts and markup.ts: F5 1-arg \\comment, stable content-addressed IDs, skips, export round-trip, and official Git Bridge status', async () => {
  assert.equal(validateOverleafProjectId('65f1a2b3c4d5e6f7a8b9c0d1'), '65f1a2b3c4d5e6f7a8b9c0d1')
  assert.equal(validateOverleafProjectId('../evil'), null)
  assert.equal(validateOverleafProjectId('x'), null)

  const tex = [
    '\\section{Intro}',
    'We \\added[id=Alice]{newly} propose \\deleted{old} and \\replaced[id=Bob]{better}{worse} text.',
    '\\comment[id=Carol]{Clarify assumption}{kept body text}.',
    '% \\added[id=Ignored]{inside comment}',
    '\\begin{verbatim}',
    '\\deleted{inside verbatim}',
    '\\end{verbatim}',
    '\\iffalse',
    '\\added{inside iffalse}',
    '\\fi',
    '% REVIEW[Dave]: Check equation 2.'
  ].join('\n')
  const parsed = parseLatexReviewMarkup(tex, 'main.tex')
  assert.equal(parsed.suggestions.length, 3)
  assert.equal(parsed.suggestions[0].author, 'Alice')
  assert.equal(parsed.suggestions[0].proposedText, 'newly')
  assert.equal(parsed.suggestions[1].proposedText, '')
  assert.equal(parsed.suggestions[2].author, 'Bob')
  assert.equal(parsed.suggestions[2].proposedText, 'better')
  assert.equal(parsed.threads.length, 2)
  assert.equal(parsed.threads[0].messages[0].author, 'Carol')
  assert.equal(parsed.threads[0].messages[0].text, 'Clarify assumption')
  assert.equal(parsed.threads[1].messages[0].author, 'Dave')
  assert.equal(parsed.threads[1].messages[0].text, 'Check equation 2.')
  assert.match(parsed.suggestions[0].id, /^x_[0-9a-f]{20}$/)

  // Content-addressed IDs stay identical when lines are inserted above
  const shifted = `% extra line\n% another line\n${tex}`
  const parsedShifted = parseLatexReviewMarkup(shifted, 'main.tex')
  assert.equal(parsedShifted.suggestions[0].id, parsed.suggestions[0].id)
  assert.equal(parsedShifted.threads[0].id, parsed.threads[0].id)

  // Export -> import round-trip & safety guards
  const docText = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\section{Title}',
    'The quick brown fox jumps over the lazy dog.',
    'Inline math $x + y = z$.',
    '\\end{document}'
  ].join('\n')
  const exp = exportLatexReviewMarkup({
    files: [{ rel: 'main.tex', text: docText, sha256: 'abc' }],
    threads: [
      {
        id: 't_math',
        anchor: { file: 'main.tex', line: 5, startCol: 13, endCol: 18, anchorText: 'x + y', beforeText: '', afterText: '', originalText: 'x + y' },
        status: 'open',
        source: 'local',
        createdAt: 1,
        updatedAt: 1,
        messages: [{ id: 'm_m', author: 'Alice', text: 'math', createdAt: 1 }]
      }
    ],
    suggestions: [
      {
        id: 's_ok',
        anchor: { file: 'main.tex', line: 4, startCol: 4, endCol: 9, anchorText: 'quick', beforeText: 'The ', afterText: ' brown', originalText: 'quick' },
        proposedText: 'swift',
        author: 'Alice Example',
        status: 'pending',
        source: 'local',
        createdAt: 1,
        updatedAt: 1
      }
    ],
    ids: ['t_math', 's_ok'],
    style: 'changes',
    ensurePackage: true
  })
  assert.equal(exp.skipped.length, 1)
  assert.equal(exp.skipped[0].id, 't_math')
  assert.equal(exp.skipped[0].reason, 'math_mode')
  assert.equal(exp.files.length, 1)
  assert.ok(exp.files[0].text.includes('\\usepackage{changes}'))
  assert.ok(exp.files[0].text.includes('\\definechangesauthor[name={Alice Example}]{AE}'))
  assert.ok(exp.files[0].text.includes('\\replaced[id=AE]{swift}{quick}'))
  const reimported = parseLatexReviewMarkup(exp.files[0].text, 'main.tex')
  assert.equal(reimported.suggestions.length, 1)
  assert.equal(reimported.suggestions[0].proposedText, 'swift')

  // Keyring graceful degradation for official Overleaf Git Bridge status
  const proj = path.join(tmp, 'ol-proj')
  await fs.mkdir(proj, { recursive: true })
  await fs.writeFile(path.join(proj, '.overleaf-sync'), JSON.stringify({ projectId: '65f1a2b3c4d5e6f7a8b9c0d1' }))
  const transport = new LocalTransport()

  let capturedOrca!: OrcaWorkerApi
  const host = mockHost({
    capabilities: ['secrets:own'],
    results: { 'secrets.protection': { status: 'unavailable' } }
  })
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        capturedOrca = orca
      }
    },
    { host }
  )
  try {
    const stUnavailable = await overleafStatus({ orca: capturedOrca, projectDir: proj, transport })
    assert.equal(stUnavailable.configured, true)
    assert.equal(stUnavailable.projectId, '65f1a2b3c4d5e6f7a8b9c0d1')
    assert.equal(stUnavailable.protection, 'unavailable')
    assert.equal(stUnavailable.hasToken, false)

    host.respond('secrets.protection', { status: 'os-keyring' })
    const stNoToken = await overleafStatus({ orca: capturedOrca, projectDir: proj, transport })
    assert.equal(stNoToken.protection, 'os-keyring')
    assert.equal(stNoToken.hasToken, false)
    assert.match(stNoToken.message ?? '', /token/i)
  } finally {
    await worker.deactivate()
  }
})

test('Integration: two clones merge Storage v2 with zero conflicts + heal on status race + worktree concurrency + exclude/commit', async () => {
  const bare = path.join(tmp, 'bare.git')
  const cloneA = path.join(tmp, 'clone-a')
  const cloneB = path.join(tmp, 'clone-b')
  const transport = new LocalTransport()

  execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' })
  execFileSync('git', ['clone', bare, cloneA], { stdio: 'ignore' })
  execFileSync('git', ['-C', cloneA, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', cloneA, 'config', 'user.name', 'Alice'])
  await fs.writeFile(path.join(cloneA, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}\n')

  const threadX: ReviewThread = {
    id: 't_shared_x',
    anchor: { file: 'main.tex', line: 3, startCol: 0, endCol: 5, anchorText: 'Hello', beforeText: '', afterText: '', originalText: 'Hello' },
    status: 'open',
    source: 'local',
    createdAt: 1000,
    updatedAt: 1000,
    messages: [{ id: 'r_root_x', author: 'Alice', text: 'Shared thread X', createdAt: 1000 }]
  }
  await applyReviewOps({ projectDir: cloneA, transport, ops: [{ op: 'thread.create', thread: threadX }], author: 'Alice' })
  execFileSync('git', ['-C', cloneA, 'add', '-A'])
  execFileSync('git', ['-C', cloneA, 'commit', '-m', 'init'])
  execFileSync('git', ['-C', cloneA, 'push', 'origin', 'HEAD'])

  execFileSync('git', ['clone', bare, cloneB], { stdio: 'ignore' })
  execFileSync('git', ['-C', cloneB, 'config', 'user.email', 'b@example.com'])
  execFileSync('git', ['-C', cloneB, 'config', 'user.name', 'Bob'])

  // A adds 3 threads + reply on X
  const opsA = [
    { op: 'thread.create' as const, thread: { ...threadX, id: 't_a1' } },
    { op: 'thread.create' as const, thread: { ...threadX, id: 't_a2' } },
    { op: 'thread.create' as const, thread: { ...threadX, id: 't_a3' } },
    { op: 'thread.reply' as const, threadId: 't_shared_x', message: { id: 'r_a', author: 'Alice', text: 'Reply A', createdAt: 2000 } }
  ]
  await applyReviewOps({ projectDir: cloneA, transport, ops: opsA, author: 'Alice' })
  execFileSync('git', ['-C', cloneA, 'add', '.lumen-review'])
  execFileSync('git', ['-C', cloneA, 'commit', '-m', 'A reviews'])
  execFileSync('git', ['-C', cloneA, 'push', 'origin', 'HEAD'])

  // B adds 2 threads + reply on X
  const opsB = [
    { op: 'thread.create' as const, thread: { ...threadX, id: 't_b1' } },
    { op: 'thread.create' as const, thread: { ...threadX, id: 't_b2' } },
    { op: 'thread.reply' as const, threadId: 't_shared_x', message: { id: 'r_b', author: 'Bob', text: 'Reply B', createdAt: 2100 } }
  ]
  await applyReviewOps({ projectDir: cloneB, transport, ops: opsB, author: 'Bob' })
  execFileSync('git', ['-C', cloneB, 'add', '.lumen-review'])
  execFileSync('git', ['-C', cloneB, 'commit', '-m', 'B reviews'])

  // Pull/merge -> zero conflicts!
  execFileSync('git', ['-C', cloneB, 'pull', '--no-rebase', '--no-edit', 'origin'])
  const merged = await loadReviewState({ projectDir: cloneB, transport })
  assert.equal(merged.threads.length, 6) // X + 3 from A + 2 from B
  const mergedX = merged.threads.find((t) => t.id === 't_shared_x')!
  assert.equal(mergedX.messages.length, 3)

  // Now A resolves X at t=5000 while B resolves X at t=4000 (or sets open at t=4000) -> conflict -> heal on load!
  execFileSync('git', ['-C', cloneA, 'pull', '--no-rebase', '--no-edit', 'origin'])
  await applyReviewOps({ projectDir: cloneA, transport, ops: [{ op: 'thread.setStatus', threadId: 't_shared_x', status: 'resolved', at: 5000 }], author: 'Alice' })
  execFileSync('git', ['-C', cloneA, 'add', '.lumen-review'])
  execFileSync('git', ['-C', cloneA, 'commit', '-m', 'A resolves X'])
  execFileSync('git', ['-C', cloneA, 'push', 'origin', 'HEAD'])

  await applyReviewOps({
    projectDir: cloneB,
    transport,
    ops: [{ op: 'thread.setStatus', threadId: 't_shared_x', status: 'open', at: 4000 }],
    author: 'Bob'
  })
  execFileSync('git', ['-C', cloneB, 'add', '.lumen-review'])
  execFileSync('git', ['-C', cloneB, 'commit', '-m', 'B reanchors X'])
  const mergeRes = spawnSync('git', ['-C', cloneB, 'pull', '--no-rebase', '--no-edit', 'origin'], { encoding: 'utf8' })
  assert.notEqual(mergeRes.status, 0) // Expect conflict in threads/t_shared_x.json

  let healedFiles: string[] = []
  const healedState = await loadReviewState({
    projectDir: cloneB,
    transport,
    onHealed: (paths) => {
      healedFiles = paths
    }
  })
  assert.ok(healedFiles.includes('.lumen-review/threads/t_shared_x.json'))
  assert.equal(healedState.threads.find((t) => t.id === 't_shared_x')?.status, 'resolved')

  // Finish merge on cloneB and test worktree concurrency + review.setSharing / review.commit
  execFileSync('git', ['-C', cloneB, 'add', '.lumen-review'])
  execFileSync('git', ['-C', cloneB, 'commit', '--no-edit'])

  const wt1 = path.join(tmp, 'wt1')
  execFileSync('git', ['-C', cloneA, 'worktree', 'add', wt1, '-b', 'wt-branch-1'])
  const host = mockHost({ capabilities: ['storage:own', 'settings:own', 'notifications:show'] })
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        registerReviewHandlers(orca, {
          resolveTarget: async (loc) => ({
            projectDir: loc.projectDir || wt1,
            rootDir: loc.projectDir || wt1,
            workspace: null,
            transport
          })
        })
      }
    },
    { host }
  )
  try {
    // Private sharing writes to linked worktree's common git info/exclude
    const priv = (await worker.request('review.setSharing', { projectDir: wt1, sharing: 'private' })) as { sharing: string }
    assert.equal(priv.sharing, 'private')
    const stClean = execFileSync('git', ['-C', wt1, 'status', '--porcelain'], { encoding: 'utf8' })
    assert.equal(stClean.trim(), '')

    // Switch back to shared, stage an unrelated file, and verify review.commit --only leaves it staged
    await worker.request('review.setSharing', { projectDir: wt1, sharing: 'shared' })
    await fs.writeFile(path.join(wt1, 'other.tex'), '% staged unrelated\n')
    execFileSync('git', ['-C', wt1, 'add', 'other.tex'])
    await worker.request('review.apply', {
      projectDir: wt1,
      ops: [{ op: 'thread.create', thread: { ...threadX, id: 't_wt1' } }]
    })
    const committed = (await worker.request('review.commit', { projectDir: wt1, message: 'review: add wt1 note' })) as { ok: boolean }
    assert.equal(committed.ok, true)
    const stagedAfter = execFileSync('git', ['-C', wt1, 'diff', '--cached', '--name-only'], { encoding: 'utf8' }).trim()
    assert.equal(stagedAfter, 'other.tex')
  } finally {
    await worker.deactivate()
  }
})

test('applyReviewOps populates expect hashes, protects creates, and returns ok: false on backend CAS conflict', async () => {
  const proj = path.join(tmp, 'cas-proj')
  await fs.mkdir(proj, { recursive: true })
  const transport = new LocalTransport()
  const realBackend = new LocalCollabBackend(proj)

  // 1. Create thread -> expect includes create-protection '' for manifest & thread
  let capturedExpect: Record<string, string> | undefined
  const spyBackend: CollabBackend = {
    kind: 'local',
    projectDir: proj,
    probe: () => realBackend.probe(),
    gitSync: (p) => realBackend.gitSync(p),
    gitDiffStat: (p) => realBackend.gitDiffStat(p),
    gitShowFile: (p) => realBackend.gitShowFile(p),
    gitFetchCommit: (p) => realBackend.gitFetchCommit(p),
    gitInfoExclude: (a) => realBackend.gitInfoExclude(a),
    gitCommitPaths: (m) => realBackend.gitCommitPaths(m),
    readReviewTree: (o) => realBackend.readReviewTree(o),
    migrateReview: (d) => realBackend.migrateReview(d),
    writeReviewTree: async (params) => {
      capturedExpect = params.expect
      return realBackend.writeReviewTree(params)
    }
  }

  const created = await applyReviewOps({
    projectDir: proj,
    transport,
    backend: spyBackend,
    ops: [
      {
        op: 'thread.create',
        thread: {
          id: 't_cas',
          anchor: { file: 'main.tex', line: 1, startCol: 0, endCol: 1, anchorText: 'A', beforeText: '', afterText: '', originalText: 'A' },
          status: 'open',
          source: 'local',
          createdAt: 100,
          updatedAt: 100,
          messages: [{ id: 'r_cas', author: 'Alice', text: 'CAS', createdAt: 100 }]
        }
      }
    ],
    author: 'Alice'
  })
  assert.equal(created.ok, true)
  assert.equal(created.applied, 1)
  assert.equal(capturedExpect?.['.lumen-review/manifest.json'], '')
  assert.equal(capturedExpect?.['.lumen-review/threads/t_cas.json'], '')

  // 2. Duplicate thread.create on existing active thread is rejected
  const dupCreate = await applyReviewOps({
    projectDir: proj,
    transport,
    backend: spyBackend,
    ops: [
      {
        op: 'thread.create',
        thread: {
          id: 't_cas',
          anchor: { file: 'main.tex', line: 1, startCol: 0, endCol: 1, anchorText: 'A', beforeText: '', afterText: '', originalText: 'A' },
          status: 'open',
          source: 'local',
          createdAt: 200,
          updatedAt: 200,
          messages: [{ id: 'r_cas2', author: 'Bob', text: 'Dup', createdAt: 200 }]
        }
      }
    ],
    author: 'Bob'
  })
  assert.equal(dupCreate.applied, 0)
  assert.equal(dupCreate.conflicts[0]?.reason, 'already_exists')

  // 3. Simulate external race modifying threads/t_cas.json between load and write -> backend CAS rejects with ok: false!
  const racingBackend: CollabBackend = {
    ...spyBackend,
    writeReviewTree: async (params) => {
      assert.ok(params.expect?.['.lumen-review/threads/t_cas.json'], 'Must send loaded sha256 in expect')
      await fs.writeFile(
        path.join(proj, '.lumen-review', 'threads', 't_cas.json'),
        JSON.stringify({
          schema: 2,
          kind: 'thread',
          id: 't_cas',
          anchor: { file: 'main.tex', line: 1, startCol: 0, endCol: 1, anchorText: 'A', beforeText: '', afterText: '', originalText: 'A' },
          source: 'local',
          status: { value: 'resolved', at: 500, by: 'External' },
          root: { id: 'r_cas', author: 'Alice', text: 'CAS', createdAt: 100 },
          createdAt: 100,
          deleted: null,
          home: null
        }) + '\n'
      )
      return realBackend.writeReviewTree(params)
    }
  }
  const casFail = await applyReviewOps({
    projectDir: proj,
    transport,
    backend: racingBackend,
    ops: [{ op: 'thread.setStatus', threadId: 't_cas', status: 'resolved', at: 600 }],
    author: 'Bob'
  })
  assert.equal(casFail.ok, false)
  assert.equal(casFail.applied, 0)
  assert.deepEqual(casFail.backendConflicts, ['.lumen-review/threads/t_cas.json'])
})

test('heal.ts resolves nested 3-actor conflict markers recursively & falls back to git history', async () => {
  const baseRec = {
    schema: 2,
    kind: 'thread',
    id: 't_nested',
    anchor: { file: 'main.tex', line: 10, startCol: 0, endCol: 3, anchorText: 'foo', beforeText: '', afterText: '', originalText: 'foo' },
    source: 'local',
    status: { value: 'open', at: 1000, by: 'Alice' },
    root: { id: 'r1', author: 'Alice', text: 'Check', createdAt: 1000 },
    createdAt: 1000,
    deleted: null,
    home: null
  }
  const actor2Rec = { ...baseRec, status: { value: 'resolved', at: 5000, by: 'Bob' } }
  const actor3Rec = { ...baseRec, status: { value: 'open', at: 4000, by: 'Carol' } }

  // Actor 2 committed a conflicted file against base, then Actor 3 merged against Actor 2 -> nested markers!
  const nestedText = [
    '<<<<<<< HEAD',
    serializeRecordV2(actor3Rec).trimEnd(),
    '||||||| base',
    serializeRecordV2(baseRec).trimEnd(),
    '=======',
    '<<<<<<< HEAD',
    serializeRecordV2(actor2Rec).trimEnd(),
    '=======',
    serializeRecordV2(baseRec).trimEnd(),
    '>>>>>>> origin/main',
    '>>>>>>> actor2'
  ].join('\n')

  const healed = healConflictedRecord(nestedText)
  assert.equal(healed.ok, true, 'Recursive parser must heal nested 3-actor conflict markers')
  if (healed.ok) {
    assert.deepEqual((healed.record.status as { value: string; at: number }).value, 'resolved')
    assert.equal((healed.record.status as { at: number }).at, 5000)
  }

  // Git-history fallback when markers are hopelessly corrupted
  const repo = path.join(tmp, 'heal-git-fallback')
  await fs.mkdir(path.join(repo, '.lumen-review', 'threads'), { recursive: true })
  execFileSync('git', ['init', repo], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Alice'])
  const rel = '.lumen-review/threads/t_nested.json'
  await fs.writeFile(path.join(repo, rel), serializeRecordV2(actor2Rec))
  execFileSync('git', ['-C', repo, 'add', rel])
  execFileSync('git', ['-C', repo, 'commit', '-m', 'save valid thread'])

  const corrupt = '<<<<<<< HEAD\n{not valid json\n=======\nalso broken'
  const fb = await healConflictedRecordWithGitFallback({ rawText: corrupt, projectDir: repo, rel })
  assert.equal(fb.ok, true)
  if (fb.ok) {
    assert.equal(fb.viaGitHistory, true)
    assert.equal((fb.record.status as { value: string }).value, 'resolved')
  }

  // 4-way nested conflict markers (depth 3) + partial-line nested conflict converge without bricking
  const actor4Rec = {
    ...baseRec,
    status: { value: 'resolved', at: 8000, by: 'Dave' },
    home: { kind: 'github', host: 'github.com', owner: 'acme', repo: 'paper', pr: 7 }
  }
  const fourWayText = [
    '<<<<<<< HEAD',
    serializeRecordV2(actor4Rec).trimEnd(),
    '||||||| base4',
    serializeRecordV2(baseRec).trimEnd(),
    '=======',
    '<<<<<<< branch3',
    serializeRecordV2(actor3Rec).trimEnd(),
    '=======',
    '<<<<<<< branch2',
    serializeRecordV2(actor2Rec).trimEnd(),
    '||||||| base2',
    serializeRecordV2(baseRec).trimEnd(),
    '=======',
    serializeRecordV2(baseRec).trimEnd(),
    '>>>>>>> origin/main',
    '>>>>>>> actor2',
    '>>>>>>> actor3'
  ].join('\n')
  const healed4 = healConflictedRecord(fourWayText)
  assert.equal(healed4.ok, true, 'Recursive parser must heal 4-way depth-3 nested conflict markers')
  if (healed4.ok) {
    assert.equal((healed4.record.status as { value: string }).value, 'resolved')
    assert.equal((healed4.record.status as { at: number }).at, 8000)
    assert.equal((healed4.record.home as { pr: number }).pr, 7)
  }
})

test('markup.ts escapes all LaTeX specials in changes export, preserves multi-line % REVIEW, and masks \\verb', () => {
  // 1. \verb and \verb* must not be parsed as review markup
  const verbDoc = [
    'Use \\verb|\\added[id=Fake]{ignored}| and \\verb*|\\comment{ignored}| here.',
    'Also \\verb|% REVIEW[Fake]: ignored| on this line.',
    'Real \\added[id=Alice]{kept} change.'
  ].join('\n')
  const parsedVerb = parseLatexReviewMarkup(verbDoc, 'main.tex')
  assert.equal(parsedVerb.suggestions.length, 1)
  assert.equal(parsedVerb.suggestions[0].proposedText, 'kept')
  assert.equal(parsedVerb.threads.length, 0)

  // 2. Special characters & newlines in changes export round-trip cleanly without breaking LaTeX
  const specials = '100% #3 } $5 a & b snake_case ~ ^ \\ {x}\nline 2'
  const doc = '\\documentclass{article}\n\\begin{document}\nHello world here.\n\\end{document}\n'
  const expChanges = exportLatexReviewMarkup({
    files: [{ rel: 'main.tex', text: doc, sha256: 'sha1' }],
    threads: [
      {
        id: 't_sp',
        anchor: { file: 'main.tex', line: 3, startCol: 0, endCol: 5, anchorText: 'Hello', beforeText: '', afterText: ' world', originalText: 'Hello' },
        status: 'open',
        source: 'local',
        createdAt: 1,
        updatedAt: 1,
        messages: [{ id: 'm_sp', author: 'Alice & Co_1', text: specials, createdAt: 1 }]
      }
    ],
    suggestions: [
      {
        id: 's_sp',
        anchor: { file: 'main.tex', line: 3, startCol: 6, endCol: 11, anchorText: 'world', beforeText: 'Hello ', afterText: ' here.', originalText: 'world' },
        proposedText: 'universe',
        rationale: 'Use 100% & #1',
        author: 'Bob_#2',
        status: 'pending',
        source: 'local',
        createdAt: 1,
        updatedAt: 1
      }
    ],
    ids: ['t_sp', 's_sp'],
    style: 'changes',
    ensurePackage: true
  })
  assert.equal(expChanges.files.length, 1)
  const exportedTex = expChanges.files[0].text
  assert.ok(exportedTex.includes('100\\%'))
  assert.ok(exportedTex.includes('\\#3'))
  assert.ok(exportedTex.includes('\\$5'))
  assert.ok(exportedTex.includes('\\&'))
  assert.ok(exportedTex.includes('snake\\_case'))
  assert.ok(exportedTex.includes('\\textasciitilde{}'))
  assert.ok(exportedTex.includes('\\textasciicircum{}'))
  assert.ok(exportedTex.includes('\\textbackslash{}'))
  assert.ok(exportedTex.includes('Alice \\& Co\\_1'))

  const reimportedChanges = parseLatexReviewMarkup(exportedTex, 'main.tex')
  assert.equal(reimportedChanges.threads.length, 1)
  assert.equal(reimportedChanges.threads[0].messages[0].text, specials)
  assert.equal(reimportedChanges.suggestions.length, 1)
  assert.equal(reimportedChanges.suggestions[0].rationale, 'Use 100% & #1')

  // 3. Multi-line % REVIEW export -> import preserves newlines
  const expReview = exportLatexReviewMarkup({
    files: [{ rel: 'main.tex', text: doc, sha256: 'sha1' }],
    threads: [
      {
        id: 't_ml',
        anchor: { file: 'main.tex', line: 3, startCol: 0, endCol: 5, anchorText: 'Hello', beforeText: '', afterText: ' world', originalText: 'Hello' },
        status: 'open',
        source: 'local',
        createdAt: 1,
        updatedAt: 1,
        messages: [{ id: 'm_ml', author: 'Alice', text: 'First line\nSecond line', createdAt: 1 }]
      }
    ],
    suggestions: [],
    ids: ['t_ml'],
    style: 'review-comment'
  })
  const reimportedReview = parseLatexReviewMarkup(expReview.files[0].text, 'main.tex')
  assert.equal(reimportedReview.threads.length, 1)
  assert.equal(reimportedReview.threads[0].messages[0].text, 'First line\nSecond line')
})

test('loadReviewTreeDetailed passes expect hashes for healed writes, skips onHealed & reloads fresh disk state on CAS conflict', async () => {
  const proj = path.join(tmp, 'heal-cas-proj')
  await fs.mkdir(path.join(proj, '.lumen-review', 'threads'), { recursive: true })
  const transport = new LocalTransport()
  const realBackend = new LocalCollabBackend(proj)

  const ours = {
    schema: 2,
    kind: 'thread',
    id: 't_hcas',
    anchor: { file: 'main.tex', line: 1, startCol: 0, endCol: 1, anchorText: 'A', beforeText: '', afterText: '', originalText: 'A' },
    source: 'local',
    status: { value: 'open', at: 1000, by: 'Alice' },
    root: { id: 'r1', author: 'Alice', text: 'Check', createdAt: 1000 },
    createdAt: 1000,
    deleted: null,
    home: null
  }
  const theirs = { ...ours, status: { value: 'resolved', at: 2000, by: 'Bob' } }
  const conflictText = ['<<<<<<< HEAD', serializeRecordV2(ours).trimEnd(), '=======', serializeRecordV2(theirs).trimEnd(), '>>>>>>> branch'].join('\n') + '\n'
  const conflictSha = createHash('sha256').update(conflictText, 'utf8').digest('hex')
  const rel = '.lumen-review/threads/t_hcas.json'
  await fs.writeFile(path.join(proj, rel), conflictText)

  const externalWinner = { ...ours, status: { value: 'open', at: 9999, by: 'ExternalWinner' } }
  const externalWinnerText = serializeRecordV2(externalWinner)
  const externalWinnerSha = createHash('sha256').update(externalWinnerText, 'utf8').digest('hex')

  // 1. Concurrent writer wins before healed write lands -> expect catches it, onHealed is NOT called, disk is NOT clobbered, fresh disk state returned
  let capturedExpect: Record<string, string> | undefined
  let onHealedCalls = 0
  const racingBackend: CollabBackend = {
    kind: 'local',
    projectDir: proj,
    probe: () => realBackend.probe(),
    gitSync: (p) => realBackend.gitSync(p),
    gitDiffStat: (p) => realBackend.gitDiffStat(p),
    gitShowFile: (p) => realBackend.gitShowFile(p),
    gitFetchCommit: (p) => realBackend.gitFetchCommit(p),
    gitInfoExclude: (a) => realBackend.gitInfoExclude(a),
    gitCommitPaths: (m) => realBackend.gitCommitPaths(m),
    readReviewTree: (o) => realBackend.readReviewTree(o),
    migrateReview: (d) => realBackend.migrateReview(d),
    writeReviewTree: async (params) => {
      capturedExpect = params.expect
      // External writer updates disk right before healed write executes
      await fs.writeFile(path.join(proj, rel), externalWinnerText)
      return realBackend.writeReviewTree(params)
    }
  }

  const resConflict = await loadReviewTreeDetailed({
    projectDir: proj,
    transport,
    backend: racingBackend,
    onHealed: () => {
      onHealedCalls += 1
    }
  })
  assert.equal(capturedExpect?.[rel], conflictSha)
  assert.equal(onHealedCalls, 0, 'onHealed must NOT fire when healed write loses CAS')
  assert.deepEqual(resConflict.healedPaths, [])
  assert.equal(resConflict.state.threads.find((t) => t.id === 't_hcas')?.status, 'open')
  assert.equal(resConflict.state.meta?.itemRevs?.['t_hcas'], externalWinnerSha)
  assert.equal(await fs.readFile(path.join(proj, rel), 'utf8'), externalWinnerText)

  // 2. Write failure/throw also skips onHealed and returns fresh disk state
  await fs.writeFile(path.join(proj, rel), conflictText)
  const throwingBackend: CollabBackend = {
    ...racingBackend,
    writeReviewTree: async () => {
      await fs.writeFile(path.join(proj, rel), externalWinnerText)
      throw new Error('transient I/O error')
    }
  }
  const resThrow = await loadReviewTreeDetailed({
    projectDir: proj,
    transport,
    backend: throwingBackend,
    onHealed: () => {
      onHealedCalls += 1
    }
  })
  assert.equal(onHealedCalls, 0)
  assert.deepEqual(resThrow.healedPaths, [])
  assert.equal(resThrow.state.meta?.itemRevs?.['t_hcas'], externalWinnerSha)
})

test('LocalCollabBackend.writeReviewTree cross-process/concurrent lock serializes overlapping writes', async () => {
  const proj = path.join(tmp, 'review-lock-proj')
  await fs.mkdir(proj, { recursive: true })
  const realRoot = await fs.realpath(proj)
  const backend = new LocalCollabBackend(proj)

  // 1. Overlapping async critical sections via withLocalReviewWriteLock must never overlap
  const events: string[] = []
  await Promise.all(
    [1, 2, 3].map((id) =>
      withLocalReviewWriteLock(realRoot, async () => {
        events.push(`enter-${id}`)
        await new Promise((r) => setTimeout(r, 35))
        events.push(`exit-${id}`)
      })
    )
  )
  assert.equal(events.length, 6)
  for (let i = 0; i < events.length; i += 2) {
    const id = events[i].replace('enter-', '')
    assert.equal(events[i + 1], `exit-${id}`)
  }

  // 2. Real cross-process lock: child node process holds the lock file for 200ms with its live PID;
  //    writeReviewTree must wait (not reclaim live PID lock or fail) and succeed right after release
  const lockDir = path.join(os.tmpdir(), 'lumen-review-locks')
  await fs.mkdir(lockDir, { recursive: true })
  const lockPath = path.join(lockDir, `${createHash('sha256').update(realRoot, 'utf8').digest('hex')}.lock`)
  const readyFlag = path.join(tmp, 'child-lock-ready.flag')
  const childCode = `
    const fs = require('node:fs');
    const h = fs.openSync(${JSON.stringify(lockPath)}, 'wx', 0o600);
    fs.writeFileSync(h, JSON.stringify({ pid: process.pid, at: Date.now() }));
    fs.closeSync(h);
    fs.writeFileSync(${JSON.stringify(readyFlag)}, '1');
    setTimeout(() => {
      try { fs.unlinkSync(${JSON.stringify(lockPath)}); } catch {}
      process.exit(0);
    }, 220);
  `
  const child = spawn(process.execPath, ['-e', childCode], { stdio: 'ignore' })
  let childExited = false
  const childClosed = new Promise<void>((resolve) => {
    child.on('close', () => {
      childExited = true
      resolve()
    })
    child.on('error', () => {
      childExited = true
      resolve()
    })
  })
  const readyDeadline = Date.now() + 3000
  while (!childExited && Date.now() < readyDeadline && !(await fs.stat(readyFlag).then(() => true, () => false))) {
    await new Promise((r) => setTimeout(r, 10))
  }
  const t0 = Date.now()
  const wRes = await backend.writeReviewTree({
    writes: [{ rel: '.lumen-review/manifest.json', text: '{"schema":2}\n' }],
    deletes: []
  })
  const elapsed = Date.now() - t0
  await childClosed
  assert.equal(wRes.ok, true)
  assert.ok(elapsed >= 150, `Expected writeReviewTree to wait for cross-process lock release (${elapsed}ms)`)
})

test('healConflictedRecord bounds work on many conflict blocks and viaGitHistory records conflictRecovery evidence', async () => {
  // 1. 12 independent conflict blocks (2^12 = 4096 states) + trailing unclosed marker forcing healInnermostIteratively
  //    must terminate fast via MAX_HEAL_STEPS (256) budget
  const blocks = Array.from({ length: 12 }, (_, i) =>
    `<<<<<<< HEAD\n"k${i}": 1,\n=======\n"k${i}": 2,\n>>>>>>> b`
  ).join('\n')
  const manyText = `{\n${blocks}\n<<<<<<< stray\n"end": true\n}\n`
  const t0 = Date.now()
  const bounded = healConflictedRecord(manyText)
  const elapsed = Date.now() - t0
  assert.equal(bounded.ok, false)
  assert.ok(elapsed < 500, `Expected bounded heal work in <500ms, took ${elapsed}ms`)

  // 2. viaGitHistory fallback via loadReviewTreeDetailed persists conflictRecovery.mode='git-history'
  const repo = path.join(tmp, 'heal-evidence-repo')
  await fs.mkdir(path.join(repo, '.lumen-review', 'threads'), { recursive: true })
  execFileSync('git', ['init', repo], { stdio: 'ignore' })
  execFileSync('git', ['-C', repo, 'config', 'user.email', 'a@example.com'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Alice'])
  const rel = '.lumen-review/threads/t_evid.json'
  const validRec = {
    schema: 2,
    kind: 'thread',
    id: 't_evid',
    anchor: { file: 'main.tex', line: 1, startCol: 0, endCol: 1, anchorText: 'A', beforeText: '', afterText: '', originalText: 'A' },
    source: 'local',
    status: { value: 'open', at: 1000, by: 'Alice' },
    root: { id: 'r1', author: 'Alice', text: 'Check', createdAt: 1000 },
    createdAt: 1000,
    deleted: null,
    home: null
  }
  await fs.writeFile(path.join(repo, rel), serializeRecordV2(validRec))
  execFileSync('git', ['-C', repo, 'add', rel])
  execFileSync('git', ['-C', repo, 'commit', '-m', 'commit valid'])

  const corruptText = '<<<<<<< HEAD\n{broken json\n=======\nstill broken\n>>>>>>> b\n'
  await fs.writeFile(path.join(repo, rel), corruptText)

  const healedPaths: string[] = []
  const loaded = await loadReviewTreeDetailed({
    projectDir: repo,
    transport: new LocalTransport(),
    onHealed: (p) => healedPaths.push(...p)
  })
  assert.deepEqual(healedPaths, [rel])
  const savedOnDisk = JSON.parse(await fs.readFile(path.join(repo, rel), 'utf8')) as {
    conflictRecovery?: { mode: string; rawText: string }
  }
  assert.equal(savedOnDisk.conflictRecovery?.mode, 'git-history')
  assert.equal(savedOnDisk.conflictRecovery?.rawText, corruptText)
  assert.equal(loaded.state.threads.find((t) => t.id === 't_evid')?.id, 't_evid')
})

test('Milestone 1 Review: empty stale lock recovery via mtimeMs, atomic pre-validated CAS in writeReviewTree, and invalid_params error codes', async () => {
  // 1. withLocalReviewWriteLock reclaims empty (0-byte) stale lock file via st.mtimeMs
  const lockTargetRaw = path.join(tmp, 'empty-lock-proj')
  await fs.mkdir(lockTargetRaw, { recursive: true })
  const lockTarget = await fs.realpath(lockTargetRaw)
  const lockDir = path.join(os.tmpdir(), 'lumen-review-locks')
  await fs.mkdir(lockDir, { recursive: true })
  const lockHash = createHash('sha256').update(lockTarget).digest('hex')
  const lockPath = path.join(lockDir, `${lockHash}.lock`)
  await fs.writeFile(lockPath, '', 'utf8')
  const staleDate = new Date(Date.now() - 60_000)
  await fs.utimes(lockPath, staleDate, staleDate)

  const ran = await withLocalReviewWriteLock(lockTarget, async () => 'acquired')
  assert.equal(ran, 'acquired')

  // 2. writeReviewTree pre-validates ALL expect hashes (writes & deletes) before mutating any file on disk
  const casProj = path.join(tmp, 'atomic-cas-proj')
  await fs.mkdir(casProj, { recursive: true })
  const backend = new LocalCollabBackend(casProj)
  const seedWrite = await backend.writeReviewTree({
    writes: [
      { rel: '.lumen-review/manifest.json', text: '{"schema":2}\n' },
      { rel: '.lumen-review/threads/t_a.json', text: '{"id":"t_a","v":1}\n' },
      { rel: '.lumen-review/threads/t_b.json', text: '{"id":"t_b","v":1}\n' },
      { rel: '.lumen-review/threads/t_del.json', text: '{"id":"t_del","v":1}\n' }
    ],
    deletes: []
  })
  assert.equal(seedWrite.ok, true)
  const shaA = createHash('sha256').update('{"id":"t_a","v":1}\n').digest('hex')

  // Batch where t_a has valid expect, t_b has wrong expect, and t_del is in deletes -> MUST NOT mutate t_a or delete t_del
  const casFail1 = await backend.writeReviewTree({
    writes: [
      { rel: '.lumen-review/threads/t_a.json', text: '{"id":"t_a","v":2}\n' },
      { rel: '.lumen-review/threads/t_b.json', text: '{"id":"t_b","v":2}\n' }
    ],
    deletes: ['.lumen-review/threads/t_del.json'],
    expect: {
      '.lumen-review/threads/t_a.json': shaA,
      '.lumen-review/threads/t_b.json': 'f'.repeat(64)
    }
  })
  assert.equal(casFail1.ok, false)
  assert.deepEqual(casFail1.conflicts, ['.lumen-review/threads/t_b.json'])
  assert.equal(
    await fs.readFile(path.join(casProj, '.lumen-review/threads/t_a.json'), 'utf8'),
    '{"id":"t_a","v":1}\n',
    't_a must NOT be partially mutated before t_b CAS failure'
  )
  assert.equal(
    await fs.readFile(path.join(casProj, '.lumen-review/threads/t_del.json'), 'utf8'),
    '{"id":"t_del","v":1}\n',
    't_del must NOT be deleted when a write fails CAS'
  )

  // Batch where write t_a is valid, delete t_del has wrong expect -> MUST NOT mutate t_a or delete t_del
  const casFail2 = await backend.writeReviewTree({
    writes: [{ rel: '.lumen-review/threads/t_a.json', text: '{"id":"t_a","v":2}\n' }],
    deletes: ['.lumen-review/threads/t_del.json'],
    expect: {
      '.lumen-review/threads/t_a.json': shaA,
      '.lumen-review/threads/t_del.json': '0'.repeat(64)
    }
  })
  assert.equal(casFail2.ok, false)
  assert.deepEqual(casFail2.conflicts, ['.lumen-review/threads/t_del.json'])
  assert.equal(
    await fs.readFile(path.join(casProj, '.lumen-review/threads/t_a.json'), 'utf8'),
    '{"id":"t_a","v":1}\n'
  )

  // 3. invalid_params (not invalid_location) on missing target / projectDir
  await assert.rejects(
    () => applyReviewOps({ projectDir: '', transport: new LocalTransport(), ops: [] }),
    /invalid_params/
  )
  await assert.rejects(
    () => saveReviewState({ projectDir: '', transport: new LocalTransport(), state: { version: 1, threads: [], suggestions: [] } }),
    /invalid_params/
  )
  const host = mockHost({ capabilities: ['storage:own', 'settings:own'] })
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        registerReviewHandlers(orca, { resolveTarget: async () => null })
      }
    },
    { host }
  )
  try {
    await assert.rejects(() => worker.request('review.load', {}), /invalid_params/)
  } finally {
    await worker.deactivate()
  }
})
