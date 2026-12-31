import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { hostError, mockHost, mountWorker } from 'orca/testing'
import * as workerMain from './main'
import { isReviewSidecarName } from './review/store'
import { parseLog } from './tex/logparse'
import { findRequirements } from './tex/requirements'
import { createTransport, LocalTransport, resolveSshTarget, SshTransport } from './transport/index'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-main-test-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

test('logparse.ts orders errors before warnings before badboxes and resolves file:line and ! errors', () => {
  const log = [
    '(./main.tex',
    'Overfull \\hbox (12.3pt too wide) in paragraph at lines 10--12',
    '(./sections/intro.tex',
    'LaTeX Warning: Reference `sec:missing` on page 1 undefined on input line 7.',
    './sections/intro.tex:14: Undefined control sequence.',
    'l.14 \\badMacro',
    ')',
    '! Emergency stop.',
    'l.22 \\end{document}',
    ')'
  ].join('\n')

  const issues = parseLog(log)
  assert.equal(issues[0].severity, 'error')
  assert.equal(issues[1].severity, 'error')
  assert.equal(issues[2].severity, 'warning')
  assert.equal(issues[3].severity, 'badbox')

  const introErr = issues.find((i) => i.file === 'sections/intro.tex' && i.severity === 'error')
  assert.equal(introErr?.line, 14)
  assert.match(introErr?.message ?? '', /Undefined control sequence/)

  const bangErr = issues.find((i) => i.message === 'Emergency stop.')
  assert.equal(bangErr?.file, 'main.tex')
  assert.equal(bangErr?.line, 22)

  const warn = issues.find((i) => i.severity === 'warning')
  assert.equal(warn?.file, 'sections/intro.tex')
  assert.equal(warn?.line, 7)
})

test('requirements.ts detects missing packages and missing TeX installation', async () => {
  const missingTex = await findRequirements({
    log: '',
    steps: [],
    missingEngine: 'pdflatex',
    tools: { pdflatex: null },
    tex: { kind: 'none' },
    engine: 'pdflatex',
    shellEscape: false,
    system: { os: 'linux', family: 'linux', name: 'Linux', sandbox: null }
  })
  assert.ok(missingTex.some((r) => r.key === 'tex'))

  const missingPkg = await findRequirements({
    log: "! LaTeX Error: File `fancyhdr.sty' not found.",
    steps: [],
    missingEngine: null,
    tools: { pdflatex: '/usr/bin/pdflatex', tlmgr: '/usr/bin/tlmgr' },
    tex: { kind: 'texlive', bin: '/usr/bin', userWritable: true },
    engine: 'pdflatex',
    shellEscape: false,
    system: { os: 'linux', family: 'linux', name: 'Linux', sandbox: null }
  })
  assert.ok(missingPkg.some((r) => r.key === 'package:fancyhdr.sty'))
})

test('LocalTransport.statInputs and isReviewSidecarName exclude .lumen-review.json and path traversal', async () => {
  const ws = path.join(tmp, 'stat-ws')
  await fs.mkdir(ws, { recursive: true })
  await fs.writeFile(path.join(ws, 'main.tex'), 'hello')
  await fs.writeFile(path.join(ws, '.lumen-review.json'), '{"version":1}')
  await fs.writeFile(path.join(ws, '.lumen-review.json.tmp'), '{"version":1}')

  assert.equal(isReviewSidecarName('.lumen-review.json'), true)
  assert.equal(isReviewSidecarName('.lumen-review.json.tmp'), true)

  const transport = new LocalTransport()
  const stats = await transport.statInputs({ id: 'ws', name: 'stat', path: ws, hostId: 'local', branch: null }, [
    'main.tex',
    '.lumen-review.json',
    '.lumen-review.json.tmp',
    '../outside.tex'
  ])
  assert.ok(stats['main.tex'] && stats['main.tex'].size === 5)
  assert.equal(stats['.lumen-review.json'], null)
  assert.equal(stats['.lumen-review.json.tmp'], null)
  assert.equal(stats['../outside.tex'], null)
})

test('worker/main.ts handles latex.attach, latex.update, latex.compile, latex.diagnostics, project.*, review.*, and latex.detach via mountWorker', async () => {
  const ws = path.join(tmp, 'worker-ws')
  await fs.mkdir(ws, { recursive: true })
  const mainTex = [
    '\\documentclass{article}',
    '\\begin{document}',
    'Hello Lumen TeX.',
    '\\end{document}'
  ].join('\n')
  await fs.writeFile(path.join(ws, 'main.tex'), mainTex)
  await fs.writeFile(path.join(ws, 'notes.bib'), '@misc{a, title={A}}\n')

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
    settings: { autoCompile: false, debounceMs: 0, engine: 'pdflatex' },
    results: {
      'workspace.list': { workspaces: [{ id: 'ws-local', name: 'worker-ws', path: ws, hostId: 'local' }] },
      'workspace.readContext': { workspaceId: 'ws-local', displayName: 'worker-ws' }
    }
  })

  const worker = await mountWorker(workerMain, { host })
  try {
    const mainPath = path.join(ws, 'main.tex')
    const attached = (await worker.request('latex.attach', {
      path: mainPath,
      workspaceId: 'ws-local',
      text: mainTex
    })) as { sessionId: string; file: string; rel: string; state: { version: number; status: string } }

    assert.ok(attached.sessionId)
    assert.equal(attached.rel, 'main.tex')

    // Wait for initial build triggered by attach to settle (compiling -> ok/warnings/failed)
    let state = attached.state
    for (let i = 0; i < 10 && (state.status === 'idle' || state.status === 'compiling'); i++) {
      state = (await worker.request('latex.wait', {
        sessionId: attached.sessionId,
        since: state.version
      })) as typeof state
    }
    assert.ok(['ok', 'warnings', 'failed'].includes(state.status))

    // Update unsaved overlay and trigger explicit compile
    await worker.request('latex.update', {
      sessionId: attached.sessionId,
      text: mainTex.replace('Hello Lumen TeX.', 'Updated unsaved text.')
    })
    const compiledSnap = (await worker.request('latex.compile', {
      sessionId: attached.sessionId
    })) as { version: number; status: string }

    let afterCompile = compiledSnap
    for (let i = 0; i < 10 && (afterCompile.status === 'idle' || afterCompile.status === 'compiling'); i++) {
      afterCompile = (await worker.request('latex.wait', {
        sessionId: attached.sessionId,
        since: afterCompile.version
      })) as typeof afterCompile
    }
    assert.ok(['ok', 'warnings', 'failed'].includes(afterCompile.status))

    const diag = (await worker.request('latex.diagnostics', {
      sessionId: attached.sessionId
    })) as { status: string; issues: unknown[]; engine: string }
    assert.equal(diag.engine, 'pdflatex')

    const report = (await worker.request('latex.report', { sessionId: attached.sessionId })) as {
      issues: Array<{ severity: string }>
      errorCount: number
      warningCount: number
    }
    assert.equal(report.errorCount, report.issues.filter((i) => i.severity === 'error').length)
    assert.equal(typeof report.warningCount, 'number')
    assert.ok(Array.isArray(diag.issues))

    // If TeX is installed locally and produced a PDF, verify latex.chunk streams valid PDF bytes
    if (afterCompile.status === 'ok' || afterCompile.status === 'warnings') {
      const fullDiag = afterCompile as unknown as { pdf: { rev: number; chunks: number } | null }
      if (fullDiag.pdf && fullDiag.pdf.chunks > 0) {
        const chunk = (await worker.request('latex.chunk', {
          sessionId: attached.sessionId,
          rev: fullDiag.pdf.rev,
          index: 0
        })) as { data: string }
        const pdfPrefix = Buffer.from(chunk.data, 'base64').subarray(0, 5).toString('utf8')
        assert.equal(pdfPrefix, '%PDF-')
      }
    }

    // project.listFiles / readFile / writeFile / traversal rejection
    const files = (await worker.request('project.listFiles', {
      sessionId: attached.sessionId
    })) as { files: Array<{ rel: string }> }
    assert.ok(files.files.some((f) => f.rel === 'notes.bib'))

    const bib = (await worker.request('project.readFile', {
      sessionId: attached.sessionId,
      rel: 'notes.bib'
    })) as { sha256: string; text: string }
    const savedBib = (await worker.request('project.writeFile', {
      sessionId: attached.sessionId,
      rel: 'notes.bib',
      text: `${bib.text}@misc{b, title={B}}\n`,
      baseSha256: bib.sha256
    })) as { ok: boolean }
    assert.equal(savedBib.ok, true)

    await assert.rejects(() => worker.request('project.readFile', { sessionId: attached.sessionId, rel: '../secret.tex' }))

    // review.load / save / gitLog
    await worker.request('review.save', {
      sessionId: attached.sessionId,
      state: { version: 1, threads: [], suggestions: [] }
    })
    const loadedReview = (await worker.request('review.load', {
      sessionId: attached.sessionId
    })) as { version: number }
    assert.equal(loadedReview.version, 1)
    const glog = (await worker.request('review.gitLog', {
      sessionId: attached.sessionId
    })) as { isGitRepo: boolean }
    assert.equal(glog.isGitRepo, false)

    // tex.tools and picture.render validation
    const toolsInfo = (await worker.request('tex.tools', { sessionId: attached.sessionId })) as {
      found: boolean
      engines: string[]
    }
    assert.equal(typeof toolsInfo.found, 'boolean')
    assert.ok(Array.isArray(toolsInfo.engines))
    await assert.rejects(() =>
      worker.request('picture.render', {
        sessionId: attached.sessionId,
        location: null,
        preamble: { sha256: '0'.repeat(64) },
        snippet: { sha256: '1'.repeat(64) },
        mode: 'invalid-mode' as unknown as 'block',
        graphicsPath: []
      })
    )

    await worker.request('latex.detach', { sessionId: attached.sessionId })
  } finally {
    await worker.deactivate()
  }
})

test('SshTransport remaps overlayDir and workDir paths in TeX logs back to project-relative paths', async () => {
  const ssh = new SshTransport({
    workspace: { id: 'rt-1', name: 'paper', path: '/remote/paper', hostId: 'runtime:env-1', branch: null },
    deps: {
      target: { destination: 'gpu-box', configHost: 'gpu-box', host: 'compute.example', fromSshConfig: true },
      runHelper: (async () => ({
        ok: true,
        produced: false,
        pdfB64: null,
        pdfSize: 0,
        pdfMtime: 0,
        synctexGzB64: null,
        logText: [
          'This is pdfTeX',
          '(/home/u/.cache/lumen-tex/remote-builds/abc/overlay/sections/sec1.tex',
          '/home/u/.cache/lumen-tex/remote-builds/abc/overlay/sections/sec1.tex:12: Undefined control sequence.',
          'l.12 \\nope',
          ')'
        ].join('\n'),
        overlayDir: '/home/u/.cache/lumen-tex/remote-builds/abc/overlay',
        workDir: '/home/u/.cache/lumen-tex/remote-builds/abc/work',
        mainDir: '/remote/paper',
        tools: { pdflatex: '/usr/bin/pdflatex' },
        tex: { kind: 'system', bin: '/usr/bin' }
      })) as unknown as <T = Record<string, unknown>>() => Promise<T>
    }
  })

  const res = await ssh.compileDocument({
    ctx: {
      workspace: { id: 'rt-1', name: 'paper', path: '/remote/paper', hostId: 'runtime:env-1', branch: null },
      root: '/remote/paper/main.tex',
      rootDir: '/remote/paper',
      projectDir: '/remote/paper',
      outDir: '/home/u/.cache/lumen-tex/remote-builds/abc/out',
      overlayDir: '/home/u/.cache/lumen-tex/remote-builds/abc/overlay'
    },
    engine: 'pdflatex',
    useLatexmk: false,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    outSetting: '',
    overlays: new Map([['/remote/paper/sections/sec1.tex', '\\nope\n']])
  })

  assert.equal(res.ok, false)
  const err = res.issues.find((i) => i.severity === 'error')
  assert.equal(err?.file, 'sections/sec1.tex')
  assert.equal(err?.line, 12)
})

test('activate() deletes legacy overleaf_session2 once and does not register review.overleafFetchThreads', async () => {
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
    secrets: { overleaf_session2: 'stale-session-cookie' },
    results: {
      'workspace.list': { workspaces: [], truncated: false }
    }
  })

  const worker = await mountWorker(workerMain, { host })
  try {
    const deletesAfterFirst = host.callsOf('secrets.delete').filter((p) => (p as { key?: string })?.key === 'overleaf_session2')
    assert.equal(deletesAfterFirst.length, 1, 'Legacy overleaf_session2 secret must be deleted on upgrade')
    const setStorage = host.callsOf('storage.set').find((p) => (p as { key?: string })?.key === 'lumen:migrated:drop_ol_cookie_v1') as
      | { value?: unknown }
      | undefined
    assert.equal(setStorage?.value, true)

    await assert.rejects(() => worker.request('review.overleafFetchThreads', {}))
    // review.overleafStatus remains registered (throws invalid_params when no workspace, rather than unhandled method)
    await assert.rejects(() => worker.request('review.overleafStatus', {}), /invalid_params/)
  } finally {
    await worker.deactivate()
  }

  // Second activation sees migration flag in mockHost storage and must not delete secrets again
  const worker2 = await mountWorker(workerMain, { host })
  try {
    const deletesAfterSecond = host.callsOf('secrets.delete').filter((p) => (p as { key?: string })?.key === 'overleaf_session2')
    assert.equal(deletesAfterSecond.length, 1)
  } finally {
    await worker2.deactivate()
  }
})

test('worker/main.ts isolates BuildRecord, BuildSnapshot, and bib writes across dual hosts with identical projectDir strings', async () => {
  const wsA = path.join(tmp, 'iso-ws-a')
  const wsB = path.join(tmp, 'iso-ws-b')
  await fs.mkdir(wsA, { recursive: true })
  await fs.mkdir(wsB, { recursive: true })
  const mainTex = '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n'
  await fs.writeFile(path.join(wsA, 'main.tex'), mainTex)
  await fs.writeFile(path.join(wsB, 'main.tex'), mainTex)
  await fs.writeFile(path.join(wsA, 'refs.bib'), '@article{a2026,title={A},year={2026}}\n')
  await fs.writeFile(path.join(wsB, 'refs.bib'), '@article{b2026,title={B},year={2026}}\n')

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
    settings: { autoCompile: false, debounceMs: 0, engine: 'pdflatex' },
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'ws-a', kind: 'folder', name: 'paper-a', path: wsA, branch: null, hostId: 'local' },
          { id: 'ws-b', kind: 'folder', name: 'paper-b', path: wsB, branch: null, hostId: 'local' }
        ],
        truncated: false
      }
    }
  })

  const worker = await mountWorker(workerMain, { host })
  try {
    const attA = (await worker.request('latex.attach', {
      path: path.join(wsA, 'main.tex'),
      workspaceId: 'ws-a',
      text: mainTex
    })) as { sessionId: string; state: { hostKey?: string; workspaceId?: string | null; root?: string } }
    const attB = (await worker.request('latex.attach', {
      path: path.join(wsB, 'main.tex'),
      workspaceId: 'ws-b',
      text: mainTex
    })) as { sessionId: string; state: { hostKey?: string; workspaceId?: string | null; root?: string } }

    assert.equal(attA.state.hostKey, 'local')
    assert.equal(attA.state.workspaceId, 'ws-a')
    assert.equal(attB.state.hostKey, 'local')
    assert.equal(attB.state.workspaceId, 'ws-b')
    assert.notEqual(attA.state.root, attB.state.root)

    // Overlay update in A must not leak into B project scan / diagnostics
    await worker.request('latex.update', {
      sessionId: attA.sessionId,
      text: mainTex.replace('Hi', '\\label{sec:only-a}\nOnly in A')
    })
    const projA = (await worker.request('latex.project', { sessionId: attA.sessionId })) as {
      labels: Array<{ name: string }>
    }
    const projB = (await worker.request('latex.project', { sessionId: attB.sessionId })) as {
      labels: Array<{ name: string }>
    }
    assert.ok(projA.labels.some((l) => l.name === 'sec:only-a'))
    assert.equal(projB.labels.some((l) => l.name === 'sec:only-a'), false)

    // Bib files stay scoped per workspace
    const bibA = (await worker.request('project.readFile', { sessionId: attA.sessionId, rel: 'refs.bib' })) as { text: string }
    const bibB = (await worker.request('project.readFile', { sessionId: attB.sessionId, rel: 'refs.bib' })) as { text: string }
    assert.match(bibA.text, /a2026/)
    assert.match(bibB.text, /b2026/)

    await worker.request('latex.detach', { sessionId: attA.sessionId })
    await worker.request('latex.detach', { sessionId: attB.sessionId })
  } finally {
    await worker.deactivate()
  }
})

test('onBibMutated updates existing .bib overlay and resolves subdir rootDir without sessionId', async () => {
  const ws = path.join(tmp, 'bib-sub-ws')
  const subDir = path.join(ws, 'paper')
  await fs.mkdir(subDir, { recursive: true })
  const mainTex = [
    '\\documentclass{article}',
    '\\begin{document}',
    'Hello \\cite{orig2025}.',
    '\\bibliography{refs}',
    '\\end{document}',
    ''
  ].join('\n')
  const origBib = '@article{orig2025,\n  title = {Original Entry},\n  author = {Alice},\n  year = {2025}\n}\n'
  const overlaidBib = `${origBib}\n@article{overlay2026,\n  title = {Unsaved Overlay Entry},\n  author = {Bob},\n  year = {2026}\n}\n`
  await fs.writeFile(path.join(subDir, 'main.tex'), mainTex)
  await fs.writeFile(path.join(subDir, 'refs.bib'), origBib)

  const origFetch = globalThis.fetch
  const collectionUrl = 'http://127.0.0.1:23119/collection.bib'
  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = String(input)
    if (u === collectionUrl) {
      return new Response('@article{zotero2026,\n  title = {Synced Zotero Paper},\n  author = {Carol},\n  year = {2026}\n}\n', {
        status: 200,
        headers: { 'Content-Type': 'application/x-bibtex' }
      })
    }
    return new Response('Not Found', { status: 404 })
  }) as typeof fetch

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
    settings: { autoCompile: false, debounceMs: 0, engine: 'pdflatex' },
    results: {
      'workspace.list': {
        workspaces: [{ id: 'ws-sub', kind: 'folder', name: 'bib-sub-ws', path: ws, branch: null, hostId: 'local' }],
        truncated: false
      }
    }
  })

  const worker = await mountWorker(workerMain, { host })
  try {
    const att = (await worker.request('latex.attach', {
      path: path.join(subDir, 'main.tex'),
      workspaceId: 'ws-sub',
      text: mainTex
    })) as { sessionId: string }

    // Create an active unsaved overlay on paper/refs.bib
    await worker.request('latex.update', {
      sessionId: att.sessionId,
      overlays: [{ file: 'paper/refs.bib', text: overlaidBib }]
    })

    // Sync from Zotero WITHOUT sessionId while main.tex lives in paper/ subdirectory
    const syncRes = (await worker.request('bib.zoteroSyncCollection', {
      projectDir: ws,
      workspaceId: 'ws-sub',
      collectionUrl
    })) as { ok: boolean; added: number; bibFile?: string }
    assert.equal(syncRes.ok, true)
    assert.equal(syncRes.added, 1)
    assert.equal(syncRes.bibFile, 'refs.bib')

    // Subdirectory paper/refs.bib (not ws/refs.bib) was updated on disk without clobbering unsaved overlay2026
    const diskSubBib = await fs.readFile(path.join(subDir, 'refs.bib'), 'utf8')
    assert.match(diskSubBib, /zotero2026/)
    assert.equal(diskSubBib.includes('overlay2026'), false)
    await assert.rejects(() => fs.stat(path.join(ws, 'refs.bib')))

    // build.overlays was 3-way merged so project scan sees BOTH unsaved overlay2026 AND zotero2026!
    const proj = (await worker.request('latex.project', { sessionId: att.sessionId })) as {
      citations: Array<{ key: string }>
    }
    assert.ok(proj.citations.some((c) => c.key === 'overlay2026'), 'Expected unsaved overlay2026 preserved in merged overlay')
    assert.ok(proj.citations.some((c) => c.key === 'zotero2026'), 'Expected Zotero entry in merged overlay / scan')

    await worker.request('latex.detach', { sessionId: att.sessionId })
  } finally {
    await worker.deactivate()
    globalThis.fetch = origFetch
  }
})

test('worker/main.ts isolates concurrent latex.attach, overlays, scans, and files across two SSH hosts with identical projectDir', async () => {
  const fakeBin = path.join(tmp, 'dual-ssh-bin')
  const hostADir = path.join(tmp, 'dual-ssh-host-a')
  const hostBDir = path.join(tmp, 'dual-ssh-host-b')
  const fakeHome = path.join(tmp, 'dual-ssh-home')
  await fs.mkdir(fakeBin, { recursive: true })
  await fs.mkdir(hostADir, { recursive: true })
  await fs.mkdir(hostBDir, { recursive: true })
  await fs.mkdir(fakeHome, { recursive: true })

  const texA = '\\documentclass{article}\n\\begin{document}\n\\label{sec:host-a}\nHost A\n\\end{document}\n'
  const texB = '\\documentclass{article}\n\\begin{document}\n\\label{sec:host-b}\nHost B\n\\end{document}\n'
  await fs.writeFile(path.join(hostADir, 'main.tex'), texA)
  await fs.writeFile(path.join(hostBDir, 'main.tex'), texB)

  const helperPath = path.resolve('worker/transport/remote-helper.py')
  const fakeSsh = path.join(fakeBin, 'ssh')
  await fs.writeFile(
    fakeSsh,
    `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const dest = args[args.length - 2];
let stdin = '';
process.stdin.on('data', (c) => { stdin += c.toString('utf8'); });
process.stdin.on('end', () => {
  if (args.includes('-O') && args.includes('exit')) process.exit(0);
  const line1 = stdin.split('\\n')[0].trim();
  const req = JSON.parse(Buffer.from(line1, 'base64').toString('utf8'));
  const mapDir = dest === 'host-a' ? ${JSON.stringify(hostADir)} : ${JSON.stringify(hostBDir)};
  if (typeof req.workspaceRoot === 'string' && req.workspaceRoot.startsWith('/shared/paper')) {
    req.workspaceRoot = mapDir + req.workspaceRoot.slice('/shared/paper'.length);
  }
  const res = spawnSync('python3', ['-B', ${JSON.stringify(helperPath)}], {
    input: JSON.stringify(req),
    encoding: 'utf8',
    env: { ...process.env, HOME: ${JSON.stringify(fakeHome)}, PYTHONDONTWRITEBYTECODE: '1' }
  });
  if (res.status !== 0) {
    process.stderr.write(res.stderr || 'helper error');
    process.exit(res.status || 1);
  }
  process.stdout.write(res.stdout.trim().split(mapDir).join('/shared/paper') + '\\n');
  process.exit(0);
});
`,
    { mode: 0o755 }
  )

  const origPath = process.env.PATH ?? ''
  process.env.PATH = `${fakeBin}${path.delimiter}${origPath}`
  try {
    const host = mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
      settings: {
        autoCompile: false,
        debounceMs: 0,
        remoteCompile: true,
        engine: 'pdflatex',
        remoteHostMap: JSON.stringify({ 'host-a': 'host-a', 'host-b': 'host-b' })
      },
      results: {
        'workspace.list': {
          workspaces: [
            { id: 'ws-ssh-a', kind: 'folder', name: 'paper', path: '/shared/paper', branch: null, hostId: 'ssh:host-a' },
            { id: 'ws-ssh-b', kind: 'folder', name: 'paper', path: '/shared/paper', branch: null, hostId: 'ssh:host-b' }
          ],
          truncated: false
        }
      }
    })

    const worker = await mountWorker(workerMain, { host })
    try {
      const [attA, attB] = (await Promise.all([
        worker.request('latex.attach', {
          path: '/shared/paper/main.tex',
          workspaceId: 'ws-ssh-a',
          text: texA
        }),
        worker.request('latex.attach', {
          path: '/shared/paper/main.tex',
          workspaceId: 'ws-ssh-b',
          text: texB
        })
      ])) as [
        { sessionId: string; state: { hostKey?: string; workspaceId?: string | null } },
        { sessionId: string; state: { hostKey?: string; workspaceId?: string | null } }
      ]
      assert.equal(attA.state.hostKey, 'ssh:host-a')
      assert.equal(attA.state.workspaceId, 'ws-ssh-a')
      assert.equal(attB.state.hostKey, 'ssh:host-b')
      assert.equal(attB.state.workspaceId, 'ws-ssh-b')

      await worker.request('latex.update', {
        sessionId: attA.sessionId,
        text: texA.replace('Host A', '\\label{sec:only-ssh-a}\nHost A edited')
      })
      const [projA, projB] = (await Promise.all([
        worker.request('latex.project', { sessionId: attA.sessionId }),
        worker.request('latex.project', { sessionId: attB.sessionId })
      ])) as [{ labels: Array<{ name: string }> }, { labels: Array<{ name: string }> }]
      assert.ok(projA.labels.some((l) => l.name === 'sec:only-ssh-a'))
      assert.equal(projB.labels.some((l) => l.name === 'sec:only-ssh-a'), false)
      assert.ok(projB.labels.some((l) => l.name === 'sec:host-b'))

      const readA = (await worker.request('project.readFile', {
        projectDir: '/shared/paper',
        workspaceId: 'ws-ssh-a',
        rel: 'main.tex'
      })) as { text: string; sha256: string }
      const readB = (await worker.request('project.readFile', {
        projectDir: '/shared/paper',
        workspaceId: 'ws-ssh-b',
        rel: 'main.tex'
      })) as { text: string; sha256: string }
      assert.ok(readA.text.includes('Host A'))
      assert.ok(readB.text.includes('Host B'))

      const writeCross = (await worker.request('project.writeFile', {
        projectDir: '/shared/paper',
        workspaceId: 'ws-ssh-b',
        rel: 'main.tex',
        text: 'cross-host overwrite',
        baseSha256: readA.sha256
      })) as { ok: boolean; conflict?: boolean }
      assert.equal(writeCross.ok, false)
      assert.equal(writeCross.conflict, true)

      await worker.request('latex.detach', { sessionId: attA.sessionId })
      await worker.request('latex.detach', { sessionId: attB.sessionId })
    } finally {
      await worker.deactivate()
    }
  } finally {
    process.env.PATH = origPath
  }
})

test('activate() does not persist overleaf_session2 migration marker when secrets.delete throws and retries on next mount', async () => {
  const hostFail = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
    secrets: { overleaf_session2: 'stale-session-cookie' },
    results: {
      'workspace.list': { workspaces: [], truncated: false },
      'secrets.delete': () => {
        throw hostError('unavailable', 'keyring locked')
      }
    }
  })

  const worker1 = await mountWorker(workerMain, { host: hostFail })
  try {
    assert.equal(hostFail.callsOf('secrets.delete').length, 1)
    assert.equal(hostFail.data().storage['lumen:migrated:drop_ol_cookie_v1'], undefined)
    assert.equal(
      hostFail.callsOf('storage.set').some((p) => (p as { key?: string })?.key === 'lumen:migrated:drop_ol_cookie_v1'),
      false
    )
  } finally {
    await worker1.deactivate()
  }

  // Next mount with persisted storage from worker1 retries secrets.delete and persists marker once delete succeeds
  const hostOk = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
    storage: hostFail.data().storage as Record<string, boolean>,
    secrets: { overleaf_session2: 'stale-session-cookie' },
    results: {
      'workspace.list': { workspaces: [], truncated: false }
    }
  })
  const worker2 = await mountWorker(workerMain, { host: hostOk })
  try {
    assert.equal(hostOk.callsOf('secrets.delete').length, 1)
    const setStorage = hostOk.callsOf('storage.set').find((p) => (p as { key?: string })?.key === 'lumen:migrated:drop_ol_cookie_v1') as
      | { value?: unknown }
      | undefined
    assert.equal(setStorage?.value, true)
  } finally {
    await worker2.deactivate()
  }

  // Third mount sees persisted marker and does not call secrets.delete again
  const worker3 = await mountWorker(workerMain, { host: hostOk })
  try {
    assert.equal(hostOk.callsOf('secrets.delete').length, 1)
  } finally {
    await worker3.deactivate()
  }
})

test('SshTransport.processCompileResponse normalizes remote cache outDir issues while preserving in-workspace outSetting', async () => {
  const mkTransport = (outDir: string) =>
    new SshTransport({
      workspace: { id: 'rt-out', name: 'paper', path: '/remote/paper', hostId: 'runtime:env-out', branch: null },
      deps: {
        target: { destination: 'gpu-box', configHost: 'gpu-box', host: 'compute.example', fromSshConfig: true },
        runHelper: (async () => ({
          ok: true,
          produced: false,
          pdfB64: null,
          pdfSize: 0,
          pdfMtime: 0,
          synctexGzB64: null,
          logText: [
            'This is pdfTeX',
            `(${outDir}/main.bbl`,
            `${outDir}/main.bbl:5: Undefined control sequence.`,
            'l.5 \\badmacro',
            ')'
          ].join('\n'),
          overlayDir: '/home/u/.cache/lumen-tex/remote-builds/abc/overlay',
          workDir: '/home/u/.cache/lumen-tex/remote-builds/abc/work',
          mainDir: '/remote/paper',
          outDir,
          tools: { pdflatex: '/usr/bin/pdflatex' },
          tex: { kind: 'system', bin: '/usr/bin' }
        })) as unknown as <T = Record<string, unknown>>() => Promise<T>
      }
    })

  const cacheOut = '/home/u/.cache/lumen-tex/remote-builds/abc/out'
  const resCache = await mkTransport(cacheOut).compileDocument({
    ctx: {
      workspace: { id: 'rt-out', name: 'paper', path: '/remote/paper', hostId: 'runtime:env-out', branch: null },
      root: '/remote/paper/main.tex',
      rootDir: '/remote/paper',
      projectDir: '/remote/paper',
      outDir: cacheOut,
      overlayDir: '/home/u/.cache/lumen-tex/remote-builds/abc/overlay'
    },
    engine: 'pdflatex',
    useLatexmk: false,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    outSetting: '',
    overlays: new Map()
  })
  assert.equal(resCache.issues.find((i) => i.severity === 'error')?.file, 'main.bbl')

  const wsOut = '/remote/paper/build'
  const resWs = await mkTransport(wsOut).compileDocument({
    ctx: {
      workspace: { id: 'rt-out', name: 'paper', path: '/remote/paper', hostId: 'runtime:env-out', branch: null },
      root: '/remote/paper/main.tex',
      rootDir: '/remote/paper',
      projectDir: '/remote/paper',
      outDir: wsOut,
      overlayDir: '/home/u/.cache/lumen-tex/remote-builds/abc/overlay'
    },
    engine: 'pdflatex',
    useLatexmk: false,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    outSetting: 'build',
    overlays: new Map()
  })
  assert.equal(resWs.issues.find((i) => i.severity === 'error')?.file, 'build/main.bbl')
})

test('pollRemoteInputs commits initial remoteStats on unchanged polls and drops stats if pollGen changes mid-read', async () => {
  const fakeBin = path.join(tmp, 'poll-ssh-bin')
  const hostDir = path.join(tmp, 'poll-ssh-host')
  const fakeHome = path.join(tmp, 'poll-ssh-home')
  await fs.mkdir(path.join(hostDir, 'sections'), { recursive: true })
  await fs.mkdir(fakeBin, { recursive: true })
  await fs.mkdir(fakeHome, { recursive: true })

  await fs.writeFile(path.join(hostDir, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nBase\n\\end{document}\n')
  await fs.writeFile(path.join(hostDir, 'sections', 'extra.tex'), '% initial extra\n')

  const helperPath = path.resolve('worker/transport/remote-helper.py')
  const sshLog = path.join(tmp, 'poll-ssh-ops.jsonl')
  const modeFile = path.join(tmp, 'poll-ssh-mode.json')
  await fs.writeFile(modeFile, JSON.stringify({ delayReadMainMs: 0 }))

  const fakeSsh = path.join(fakeBin, 'ssh')
  await fs.writeFile(
    fakeSsh,
    `#!/usr/bin/env node
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
if (args.includes('-O') && args.includes('exit')) process.exit(0);
const remoteCmd = args[args.length - 1] || '';
const neededLines = (remoteCmd.match(/readline\\(\\)/g) || []).length || 1;
let stdin = '';
let done = false;
const handle = () => {
  if (done) return;
  const lines = stdin.split('\\n');
  if (lines.length - 1 < neededLines) return;
  done = true;
  const line1 = lines[0].trim();
  const req = JSON.parse(Buffer.from(line1, 'base64').toString('utf8'));
  const mode = JSON.parse(fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8'));
  const origRel = req.rel;
  if (typeof req.workspaceRoot === 'string' && req.workspaceRoot.startsWith('/remote/pollpaper')) {
    req.workspaceRoot = ${JSON.stringify(hostDir)} + req.workspaceRoot.slice('/remote/pollpaper'.length);
  }
  const finish = () => {
    const res = spawnSync('python3', ['-B', ${JSON.stringify(helperPath)}], {
      input: JSON.stringify(req),
      encoding: 'utf8',
      env: { ...process.env, HOME: ${JSON.stringify(fakeHome)}, PYTHONDONTWRITEBYTECODE: '1' }
    });
    if (res.status !== 0) {
      process.stderr.write(res.stderr || 'helper error');
      process.exit(res.status || 1);
    }
    fs.appendFileSync(${JSON.stringify(sshLog)}, JSON.stringify({ op: req.op, rel: origRel, relPaths: req.relPaths }) + '\\n');
    process.stdout.write(res.stdout.trim().split(${JSON.stringify(hostDir)}).join('/remote/pollpaper') + '\\n');
    process.exit(0);
  };
  if (req.op === 'read_tex' && origRel === 'main.tex' && mode.delayReadMainMs > 0) {
    fs.appendFileSync(${JSON.stringify(sshLog)}, JSON.stringify({ op: 'read_tex_started', rel: origRel }) + '\\n');
    setTimeout(finish, mode.delayReadMainMs);
    return;
  }
  finish();
};
process.stdin.on('data', (c) => {
  stdin += c.toString('utf8');
  handle();
});
process.stdin.on('end', () => {
  if (!done && stdin.trim()) {
    stdin += '\\n';
    handle();
  }
});
`,
    { mode: 0o755 }
  )

  const readOps = async () => {
    const raw = await fs.readFile(sshLog, 'utf8').catch(() => '')
    return raw.trim() ? raw.trim().split('\n').map((l) => JSON.parse(l) as { op: string; rel?: string; relPaths?: string[] }) : []
  }
  const waitForOp = async (pred: (ops: Array<{ op: string; rel?: string; relPaths?: string[] }>) => boolean, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs
    let lastOps: Array<{ op: string; rel?: string; relPaths?: string[] }> = []
    while (Date.now() < deadline) {
      lastOps = await readOps()
      if (pred(lastOps)) return lastOps
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error(`Timed out waiting for SSH op; seen=${JSON.stringify(lastOps)}`)
  }

  const origPath = process.env.PATH ?? ''
  const origSetInterval = globalThis.setInterval
  process.env.PATH = `${fakeBin}${path.delimiter}${origPath}`
  // Accelerate REMOTE_SYNC_MS (4000ms) polling interval so pollRemoteInputs runs rapidly in test
  globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    origSetInterval(fn, ms === 4000 ? 60 : ms, ...args)) as typeof setInterval

  try {
    const host = mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
      settings: {
        autoCompile: false,
        debounceMs: 0,
        remoteCompile: true,
        engine: 'pdflatex',
        remoteHostMap: JSON.stringify({ 'poll-box': 'poll-box' })
      },
      results: {
        'workspace.list': {
          workspaces: [{ id: 'ws-poll', kind: 'folder', name: 'pollpaper', path: '/remote/pollpaper', branch: null, hostId: 'ssh:poll-box' }],
          truncated: false
        }
      }
    })

    const worker = await mountWorker(workerMain, { host })
    try {
      const att = (await worker.request('latex.attach', {
        path: '/remote/pollpaper/main.tex',
        workspaceId: 'ws-poll',
        text: '\\documentclass{article}\n\\begin{document}\nBase\n\\end{document}\n'
      })) as { sessionId: string; state: { version: number; status: string } }

      // Wait for initial attach compile attempt to settle
      let st = att.state
      for (let i = 0; i < 10 && (st.status === 'idle' || st.status === 'compiling'); i += 1) {
        st = (await worker.request('latex.wait', { sessionId: att.sessionId, since: st.version })) as typeof st
      }

      // 1. Add overlay for sections/extra.tex so pollRemoteInputs tracks it (unseeded in remoteStats)
      await worker.request('latex.update', {
        sessionId: att.sessionId,
        overlays: [{ file: 'sections/extra.tex', text: '% unsaved overlay\n' }]
      })
      await fs.writeFile(sshLog, '')

      // Wait for Poll 1 (stat_inputs including sections/extra.tex) to commit initial remoteStats
      await waitForOp((ops) => ops.some((o) => o.op === 'stat_inputs' && o.relPaths?.includes('sections/extra.tex')))
      await new Promise((r) => setTimeout(r, 40))

      // Modify sections/extra.tex on host disk -> Poll 2 MUST detect stat change and call read_tex!
      await fs.writeFile(sshLog, '')
      await fs.writeFile(path.join(hostDir, 'sections', 'extra.tex'), '% edited on host disk (longer)\n')
      await waitForOp((ops) => ops.some((o) => o.op === 'read_tex' && o.rel === 'sections/extra.tex'))
      // Let Poll 2 finish committing remoteStats for sections/extra.tex before latex.update bumps pollGen
      await new Promise((r) => setTimeout(r, 60))

      // 2. Keep an active overlay on main.tex so pollRemoteInputs calls read_tex when host disk changes;
      //    when pollGen increments while read_tex is in flight, Poll 3 must NOT commit pendingStats
      await worker.request('latex.update', {
        sessionId: att.sessionId,
        text: '\\documentclass{article}\n\\begin{document}\nUser overlay v1\n\\end{document}\n'
      })
      await fs.writeFile(modeFile, JSON.stringify({ delayReadMainMs: 220 }))
      await fs.writeFile(sshLog, '')
      await fs.writeFile(
        path.join(hostDir, 'main.tex'),
        '\\documentclass{article}\n\\begin{document}\nHost modified v2\n\\end{document}\n'
      )

      await waitForOp((ops) => ops.some((o) => o.op === 'read_tex_started' && o.rel === 'main.tex'))
      // Mutate overlay mid-poll to increment build.pollGen while read_tex is sleeping
      await worker.request('latex.update', {
        sessionId: att.sessionId,
        text: '\\documentclass{article}\n\\begin{document}\nUser edit during poll\n\\end{document}\n'
      })

      // Wait for aborted Poll 3's read_tex to finish, then disable delay so Poll 4 runs immediately
      await waitForOp((ops) => ops.some((o) => o.op === 'read_tex' && o.rel === 'main.tex'))
      await fs.writeFile(modeFile, JSON.stringify({ delayReadMainMs: 0 }))

      // Poll 4 must STILL see main.tex as changed (because Poll 3 did NOT commit remoteStats) and issue a 2nd read_tex!
      await waitForOp((ops) => ops.filter((o) => o.op === 'read_tex' && o.rel === 'main.tex').length >= 2)

      await worker.request('latex.detach', { sessionId: att.sessionId })
    } finally {
      await worker.deactivate()
    }
  } finally {
    globalThis.setInterval = origSetInterval
    process.env.PATH = origPath
  }
})

test('R9 regression: collectActiveProtectedPaths and live worker protect overlapping parent/nested workspaces and workspaceId:null fallbacks', async () => {
  // 1. Direct unit check on the production collector across physical hosts
  const collectedLocal = workerMain.collectActiveProtectedPaths(
    'local',
    [
      { file: '/parent/nested/main.tex', build: { hostKey: 'local', root: '/parent/nested/main.tex' } },
      { file: '/remote/other/main.tex', build: { hostKey: 'ssh:cluster-a', root: '/remote/other/main.tex' } }
    ],
    [{ hostKey: 'local', root: '/parent/other/root.tex', sessions: new Set(['s1']) }]
  )
  assert.ok(collectedLocal.includes('/parent/nested/main.tex'))
  assert.ok(collectedLocal.includes('/parent/other/root.tex'))
  assert.ok(!collectedLocal.includes('/remote/other/main.tex'))

  // 2. End-to-end mounted worker check: frame B opens nested/main.tex under ws-nested,
  //    then frame A (parent workspace) and explicit local projectDir fallback (workspaceId: null)
  //    must both be blocked from moving or deleting nested/ or nested/main.tex!
  const parentWs = path.join(tmp, 'r9-overlap-parent')
  const nestedWs = path.join(parentWs, 'nested')
  await fs.mkdir(nestedWs, { recursive: true })
  const nestedMain = path.join(nestedWs, 'main.tex')
  const docText = '\\documentclass{article}\n\\begin{document}\nNested active doc\n\\end{document}\n'
  await fs.writeFile(nestedMain, docText)

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'ws-parent', kind: 'folder', name: 'parent', path: parentWs, branch: null, hostId: 'local' },
          { id: 'ws-nested', kind: 'folder', name: 'nested', path: nestedWs, branch: null, hostId: 'local' }
        ],
        truncated: false
      }
    }
  })
  const worker = await mountWorker(workerMain, { host })
  try {
    const attached = (await worker.request('latex.attach', {
      path: nestedMain,
      workspaceId: 'ws-nested',
      text: docText
    })) as { sessionId: string | null }
    assert.ok(attached.sessionId)

    // Parent workspace tries to delete or move nested/ folder containing the active nested session
    await assert.rejects(
      () =>
        worker.request('project.deleteEntry', {
          workspaceId: 'ws-parent',
          projectDir: parentWs,
          rel: 'nested',
          recursive: true
        }),
      /not_permitted/
    )
    await assert.rejects(
      () =>
        worker.request('project.moveEntry', {
          workspaceId: 'ws-parent',
          projectDir: parentWs,
          fromRel: 'nested',
          toRel: 'nested_moved'
        }),
      /not_permitted/
    )

    // Explicit local path fallback via unlisted symlink alias (resolves with workspaceId: null,
    // NOT matching ws-parent or ws-nested in workspace.list) must block BOTH move and delete!
    const nestedAlias = path.join(tmp, 'r9-overlap-unlisted-alias')
    await fs.symlink(nestedWs, nestedAlias)
    const listedViaAlias = (await worker.request('project.listFiles', {
      projectDir: nestedAlias
    })) as { projectDir: string; isRemote: boolean; files: Array<{ rel: string }> }
    assert.equal(listedViaAlias.projectDir, nestedAlias)
    assert.equal(listedViaAlias.isRemote, false)
    assert.ok(listedViaAlias.files.some((f) => f.rel === 'main.tex'))

    await assert.rejects(
      () =>
        worker.request('project.moveEntry', {
          projectDir: nestedAlias,
          fromRel: 'main.tex',
          toRel: 'moved_via_null_ws.tex'
        }),
      /not_permitted/
    )
    await assert.rejects(
      () =>
        worker.request('project.deleteEntry', {
          projectDir: nestedAlias,
          rel: 'main.tex'
        }),
      /not_permitted/
    )
    assert.equal(await fs.readFile(nestedMain, 'utf8'), docText)

    await worker.request('latex.detach', { sessionId: attached.sessionId })
  } finally {
    await worker.deactivate()
  }
})

test('Milestone 4: resolveTarget fails closed, tex.installPackage validates package, and bundle export chunks work', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-m4-worker-'))
  const wsA = path.join(tmp, 'ws-a')
  const wsB = path.join(tmp, 'ws-b')
  await fs.mkdir(wsA, { recursive: true })
  await fs.mkdir(wsB, { recursive: true })
  const mainTexA = path.join(wsA, 'main.tex')
  const mainTexB = path.join(wsB, 'main.tex')
  await fs.writeFile(mainTexA, '\\documentclass{article}\n\\begin{document}\nWorkspace A\n\\end{document}\n')
  await fs.writeFile(mainTexB, '\\documentclass{article}\n\\begin{document}\nWorkspace B\n\\end{document}\n')

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'terminal:send', 'storage:own', 'settings:own', 'secrets:own'],
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'ws-a', kind: 'folder', name: 'A', path: wsA, branch: null, hostId: 'local' },
          { id: 'ws-b', kind: 'folder', name: 'B', path: wsB, branch: null, hostId: 'local' }
        ],
        truncated: false
      },
      'terminal.create': { terminalId: 'term-123' }
    }
  })
  const worker = await mountWorker(workerMain, { host })
  try {
    // Unknown workspaceId fails closed with invalid_params (never invalid_location or silent fallback to focused)
    await assert.rejects(
      () => worker.request('review.gitLog', { workspaceId: 'does-not-exist' }),
      (err: Error & { code?: string }) => /invalid_params/i.test(err.code || err.message)
    )
    await assert.rejects(
      () => worker.request('review.overleafStatus', { hostId: 'ssh:unknown-host' }),
      (err: Error & { code?: string }) => /invalid_params/i.test(err.code || err.message)
    )
    await assert.rejects(
      () => worker.request('review.gitDiff', { workspaceId: 'ws-a', projectDir: wsB, baseRev: 'HEAD', targetRev: 'WORKTREE' }),
      (err: Error & { code?: string }) => /invalid_params/i.test(err.code || err.message)
    )

    // tex.installPackage strict validation
    await assert.rejects(
      () => worker.request('tex.installPackage', { workspaceId: 'ws-a', package: 'booktabs; rm -rf /' }),
      (err: Error & { code?: string }) => /invalid_params/i.test(err.code || err.message)
    )
    await assert.rejects(
      () => worker.request('tex.installPackage', { workspaceId: 'ws-a', package: '--help' }),
      (err: Error & { code?: string }) => /invalid_params/i.test(err.code || err.message)
    )

    // Unregistered local path has workspaceId === null -> clean { ok: false } instead of crash
    const unlistedDir = path.join(tmp, 'unlisted')
    await fs.mkdir(unlistedDir, { recursive: true })
    const noWsRes = (await worker.request('tex.installPackage', {
      projectDir: unlistedDir,
      package: 'booktabs'
    })) as { ok: boolean; message?: string }
    assert.equal(noWsRes.ok, false)

    // Valid workspace + safe package -> launches tlmgr install -- booktabs
    const okInstall = (await worker.request('tex.installPackage', {
      workspaceId: 'ws-a',
      package: 'booktabs'
    })) as { ok: boolean; terminalId?: string }
    assert.equal(okInstall.ok, true)
    assert.equal(okInstall.terminalId, 'term-123')
    const terminalCalls = host.callsOf('terminal.create') as Array<{ workspaceId: string; title?: string; command?: string }>
    assert.equal(terminalCalls.length, 1)
    assert.equal(terminalCalls[0].workspaceId, 'ws-a')
    assert.equal(terminalCalls[0].command, 'tlmgr install -- booktabs')

    // project.exportBundleStart + project.exportBundleChunk
    const attached = (await worker.request('latex.attach', {
      path: mainTexA,
      workspaceId: 'ws-a',
      text: await fs.readFile(mainTexA, 'utf8')
    })) as { sessionId: string | null }
    assert.ok(attached.sessionId)
    const expStart = (await worker.request('project.exportBundleStart', {
      sessionId: attached.sessionId,
      workspaceId: 'ws-a',
      stripComments: true
    })) as { ok: boolean; exportId: string; chunks: number; fileCount: number }
    assert.equal(expStart.ok, true)
    assert.ok(expStart.chunks >= 1)
    assert.ok(expStart.fileCount >= 1)
    const chunk0 = (await worker.request('project.exportBundleChunk', {
      exportId: expStart.exportId,
      index: 0
    })) as { data: string }
    const bytes = Buffer.from(chunk0.data, 'base64')
    assert.equal(bytes[0], 0x50) // 'P'
    assert.equal(bytes[1], 0x4b) // 'K'
    await worker.request('latex.detach', { sessionId: attached.sessionId })
  } finally {
    await worker.deactivate()
    await fs.rm(tmp, { recursive: true, force: true })
  }
})

test('Cycle 2 fixes: tex.installPackage surfaces MiKTeX guidance when tex.kind is miktex', async () => {
  const mkTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-miktex-test-'))
  const ws = path.join(mkTmp, 'ws')
  const miktexBin = path.join(mkTmp, 'miktex-bin')
  await fs.mkdir(ws, { recursive: true })
  await fs.mkdir(miktexBin, { recursive: true })
  await fs.writeFile(path.join(miktexBin, 'pdflatex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  await fs.writeFile(path.join(ws, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n')

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'terminal:send', 'storage:own', 'settings:own', 'secrets:own'],
    settings: { texBinDir: miktexBin },
    results: {
      'workspace.list': {
        workspaces: [{ id: 'ws-mk', kind: 'folder', name: 'MK', path: ws, branch: null, hostId: 'local' }],
        truncated: false
      },
      'terminal.create': { terminalId: 'term-mk' }
    }
  })
  const worker = await mountWorker(workerMain, { host })
  try {
    const res = (await worker.request('tex.installPackage', {
      workspaceId: 'ws-mk',
      package: 'booktabs'
    })) as { ok: boolean; message?: string }
    assert.equal(res.ok, false)
    assert.match(res.message ?? '', /MiKTeX/i)
    assert.match(res.message ?? '', /mpm --install=booktabs/)
    assert.equal(host.callsOf('terminal.create').length, 0)
  } finally {
    await worker.deactivate()
    await fs.rm(mkTmp, { recursive: true, force: true })
  }
})

test('Cycle 4 fixes: SSH tex.installPackage probes remote tools (miktex, missing tlmgr, non-writable sudo note)', async () => {
  const sshTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-ssh-pkg-'))
  const fakeBin = path.join(sshTmp, 'bin')
  const modeFile = path.join(sshTmp, 'mode.txt')
  await fs.mkdir(fakeBin, { recursive: true })
  await fs.writeFile(modeFile, 'miktex')

  const sshShim = path.join(fakeBin, 'ssh')
  await fs.writeFile(
    sshShim,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
let stdin = '';
process.stdin.on('data', (c) => { stdin += c.toString('utf8'); });
process.stdin.on('end', () => {
  if (args.includes('-O') && args.includes('exit')) process.exit(0);
  const line1 = stdin.split('\\n')[0].trim();
  const req = JSON.parse(Buffer.from(line1, 'base64').toString('utf8'));
  const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
  if (req.op === 'probe_tools') {
    if (mode === 'miktex') {
      process.stdout.write(JSON.stringify({ ok: true, tools: { pdflatex: 'C:/MiKTeX/pdflatex.exe', tlmgr: null }, tex: { kind: 'miktex' } }) + '\\n');
    } else if (mode === 'no_tlmgr') {
      process.stdout.write(JSON.stringify({ ok: true, tools: { pdflatex: '/usr/bin/pdflatex', tlmgr: null }, tex: { kind: 'system' } }) + '\\n');
    } else {
      process.stdout.write(JSON.stringify({ ok: true, tools: { pdflatex: '/usr/local/texlive/2025/bin/x86_64-linux/pdflatex', tlmgr: '/usr/local/texlive/2025/bin/x86_64-linux/tlmgr' }, tex: { kind: 'texlive', userWritable: false } }) + '\\n');
    }
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
});
`,
    { mode: 0o755 }
  )

  const origPath = process.env.PATH ?? ''
  process.env.PATH = `${fakeBin}${path.delimiter}${origPath}`
  try {
    // 1. MiKTeX on remote host
    const hostMk = mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'terminal:send', 'storage:own', 'settings:own', 'secrets:own'],
      settings: { remoteCompile: true, remoteHostMap: JSON.stringify({ 'pkg-mk': 'pkg-mk' }) },
      results: {
        'workspace.list': { workspaces: [{ id: 'ws-ssh-mk', kind: 'folder', name: 'R', path: '/remote/p', branch: null, hostId: 'ssh:pkg-mk' }], truncated: false },
        'terminal.create': { terminalId: 'term-ssh' }
      }
    })
    const wMk = await mountWorker(workerMain, { host: hostMk })
    try {
      const rMk = (await wMk.request('tex.installPackage', { workspaceId: 'ws-ssh-mk', package: 'booktabs' })) as { ok: boolean; message?: string }
      assert.equal(rMk.ok, false)
      assert.match(rMk.message ?? '', /mpm --install=booktabs/)
      assert.equal(hostMk.callsOf('terminal.create').length, 0)

      // 2. Missing tlmgr on distinct hostKey
      await fs.writeFile(modeFile, 'no_tlmgr')
      const rNo = (await wMk.request('tex.installPackage', { workspaceId: 'ws-ssh-mk', hostId: 'ssh:pkg-mk', package: 'booktabs' })) as { ok: boolean; message?: string }
      assert.equal(rNo.ok, false) // cached for pkg-mk
    } finally {
      await wMk.deactivate()
    }

    // 3. Fresh hostKey with non-writable TeX Live surfaces sudo note + launches terminal
    await fs.writeFile(modeFile, 'readonly_tl')
    const hostRo = mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'terminal:send', 'storage:own', 'settings:own', 'secrets:own'],
      settings: { remoteCompile: true, remoteHostMap: JSON.stringify({ 'pkg-ro': 'pkg-ro' }) },
      results: {
        'workspace.list': { workspaces: [{ id: 'ws-ssh-ro', kind: 'folder', name: 'R', path: '/remote/p', branch: null, hostId: 'ssh:pkg-ro' }], truncated: false },
        'terminal.create': { terminalId: 'term-ssh-ro' }
      }
    })
    const wRo = await mountWorker(workerMain, { host: hostRo })
    try {
      const rRo = (await wRo.request('tex.installPackage', { workspaceId: 'ws-ssh-ro', package: 'booktabs' })) as { ok: boolean; terminalId?: string; message?: string }
      assert.equal(rRo.ok, true)
      assert.equal(rRo.terminalId, 'term-ssh-ro')
      assert.match(rRo.message ?? '', /sudo tlmgr install -- booktabs/)
    } finally {
      await wRo.deactivate()
    }
  } finally {
    process.env.PATH = origPath
    await fs.rm(sshTmp, { recursive: true, force: true })
  }
})

test('opt-in remote SSH: remoteCompile defaults to false, never auto-SSHs on file open, and never reads Orca profile DB', async () => {
  // 1. Manifest defaults remoteCompile to false
  const manifest = JSON.parse(await fs.readFile(path.resolve('orca-plugin.json'), 'utf8')) as {
    contributes: { settings: Array<{ key: string; default: unknown }> }
  }
  const remoteCompileSetting = manifest.contributes.settings.find((s) => s.key === 'remoteCompile')
  assert.ok(remoteCompileSetting, 'remoteCompile setting exists')
  assert.equal(remoteCompileSetting.default, false)

  // 2. ssh-resolve.ts contains zero reads of Orca private profile database/files
  const resolveSrc = await fs.readFile(path.resolve('worker/transport/ssh-resolve.ts'), 'utf8')
  for (const forbidden of ['profile-state.db', 'orca-data.json', 'orca-profile-index.json', 'node:sqlite', 'profile_state_documents']) {
    assert.equal(resolveSrc.includes(forbidden), false, `ssh-resolve.ts must not reference ${forbidden}`)
  }

  // 3. createTransport only constructs SshTransport when remoteCompile === true
  const ws = { id: 'ws-r', kind: 'folder' as const, name: 'paper', path: '/remote/paper', branch: null, hostId: 'ssh:dali-ts' }
  assert.equal(createTransport(ws, {}).kind, 'local')
  assert.equal(createTransport(ws, { remoteCompile: false }).kind, 'local')
  assert.equal(createTransport(ws, { remoteCompile: true }).kind, 'ssh')

  // 4. resolveSshTarget resolves explicit remoteHostMap and ~/.ssh/config alias (including sshId) without reading Orca profile files
  const fromMap = await resolveSshTarget({
    hostId: 'ssh:gpu-box',
    remoteHostMapSetting: JSON.stringify({ 'gpu-box': 'my-gpu-alias' }),
    sshConfigPath: ''
  })
  assert.equal(fromMap.destination, 'my-gpu-alias')
  assert.equal(fromMap.source, 'remoteHostMap')

  const fromConfig = await resolveSshTarget({
    hostId: 'ssh:dali-ts',
    remoteHostMapSetting: '{}',
    sshConfigPath: '/mock/ssh/config',
    readFile: async () => 'Host dali-ts\n  HostName 10.0.0.5\n  User researcher\n'
  })
  assert.equal(fromConfig.destination, 'dali-ts')
  assert.equal(fromConfig.username, 'researcher')
  assert.equal(fromConfig.source, 'sshConfig')

  // 5. locate() never invokes ssh when remoteCompile is unset/false, and never fans out across unfocused unmapped remote workspaces when remoteCompile is true
  const sshTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-ssh-optin-'))
  const fakeBin = path.join(sshTmp, 'bin')
  const sshCallsFile = path.join(sshTmp, 'ssh-calls.log')
  await fs.mkdir(fakeBin, { recursive: true })
  await fs.writeFile(
    path.join(fakeBin, 'ssh'),
    `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(sshCallsFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(JSON.stringify({ exact: [], scored: [] }) + '\\n');
process.exit(0);
`,
    { mode: 0o755 }
  )

  const origPath = process.env.PATH ?? ''
  process.env.PATH = `${fakeBin}${path.delimiter}${origPath}`
  try {
    // 5a. Default (remoteCompile omitted -> false): zero SSH invocations even when focused workspace is remote
    const hostOff = mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
      settings: { autoCompile: false },
      results: {
        'workspace.list': {
          workspaces: [{ id: 'ws-r1', kind: 'folder', name: 'remote-paper', path: '/remote/paper', branch: null, hostId: 'ssh:box-1' }],
          truncated: false
        },
        'workspace.readContext': { workspaceId: 'ws-r1', displayName: 'remote-paper', branch: 'main', terminals: [] }
      }
    })
    const wOff = await mountWorker(workerMain, { host: hostOff })
    try {
      const resOff = (await wOff.request('latex.attach', { text: '\\documentclass{article}\n\\begin{document}Hi\\end{document}\n' })) as {
        sessionId: string | null
        problems: string[]
      }
      assert.equal(resOff.sessionId, null)
      assert.ok(resOff.problems.some((p) => /remoteCompile/i.test(p)))
      const callsExists = await fs.access(sshCallsFile).then(() => true).catch(() => false)
      assert.equal(callsExists, false, 'ssh must never be spawned when remoteCompile is off')
    } finally {
      await wOff.deactivate()
    }

    // 5b. Opt-in (remoteCompile: true): probes ONLY focused remote workspace, never fans out to unfocused unmapped remote workspace
    const hostOn = mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
      settings: {
        autoCompile: false,
        remoteCompile: true,
        remoteHostMap: JSON.stringify({ 'box-1': 'box-1' })
      },
      results: {
        'workspace.list': {
          workspaces: [
            { id: 'ws-r1', kind: 'folder', name: 'focused-paper', path: '/remote/p1', branch: null, hostId: 'ssh:box-1' },
            { id: 'ws-r2', kind: 'folder', name: 'unfocused-paper', path: '/remote/p2', branch: null, hostId: 'ssh:box-unmapped' }
          ],
          truncated: false
        },
        'workspace.readContext': { workspaceId: 'ws-r1', displayName: 'focused-paper', branch: 'main', terminals: [] }
      }
    })
    const wOn = await mountWorker(workerMain, { host: hostOn })
    try {
      await wOn.request('latex.attach', { text: '\\documentclass{article}\n\\begin{document}Hi\\end{document}\n' })
      const rawCalls = await fs.readFile(sshCallsFile, 'utf8').catch(() => '')
      assert.ok(rawCalls.includes('box-1'), 'focused remote workspace should be probed when opted in')
      assert.equal(rawCalls.includes('box-unmapped'), false, 'unfocused unmapped remote workspace must not be auto-SSHed')
    } finally {
      await wOn.deactivate()
    }
  } finally {
    process.env.PATH = origPath
    await fs.rm(sshTmp, { recursive: true, force: true })
  }
})

test('paired-environment focused workspace matching avoids scanning sibling worktrees and tex.locate respects remoteCompile opt-in', async () => {
  // 1. Pure matcher unit checks
  assert.equal(
    workerMain.stripEnvironmentWorkspacePrefix('environment:env-dali:wt-paper::/home/user/paper'),
    'wt-paper::/home/user/paper'
  )
  assert.equal(workerMain.stripEnvironmentWorkspacePrefix('wt-local'), 'wt-local')
  assert.equal(
    workerMain.workspaceIdMatches('environment:env-dali:wt-paper::/home/user/paper', 'wt-paper::/home/user/paper'),
    true
  )
  assert.equal(
    workerMain.workspaceIdMatches('wt-paper::/home/user/paper', 'environment:env-dali:wt-paper::/home/user/paper'),
    true
  )
  assert.equal(workerMain.workspaceIdMatches('environment:env-dali:wt-a', 'wt-b'), false)

  const usable = [
    { id: 'environment:env-dali:wt-code::/home/user/other-repo', kind: 'worktree' as const, name: 'main', path: '/home/user/other-repo', branch: 'main', hostId: 'runtime:env-dali' },
    { id: 'environment:env-dali:wt-paper::/home/user/paper-repo', kind: 'worktree' as const, name: 'main', path: '/home/user/paper-repo', branch: 'main', hostId: 'runtime:env-dali' }
  ]
  // Even though both worktrees have name='main' and branch='main', paired ID stripping matches the exact paper worktree first
  const focused = workerMain.matchFocusedWorkspace(usable, {
    workspaceId: 'wt-paper::/home/user/paper-repo',
    displayName: 'main',
    branch: 'main'
  })
  assert.equal(focused?.path, '/home/user/paper-repo')

  // Embedded ::/path matching works even if the repo prefix differs
  const focusedByEmbeddedPath = workerMain.matchFocusedWorkspace(usable, {
    workspaceId: 'other-id::/home/user/paper-repo',
    displayName: 'main',
    branch: 'main'
  })
  assert.equal(focusedByEmbeddedPath?.path, '/home/user/paper-repo')

  // 2. End-to-end worker check: tex.locate respects remoteCompile: false (zero SSH calls),
  //    and with remoteCompile: true stops after matching the focused paired workspace instead of scanning siblings
  const sshTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-ssh-paired-'))
  const fakeBin = path.join(sshTmp, 'bin')
  const sshCallsFile = path.join(sshTmp, 'ssh-calls.log')
  const sampleTex = '\\documentclass{article}\n\\begin{document}Paired host test\\end{document}\n'
  const { createHash } = await import('node:crypto')
  const sampleSha = createHash('sha256').update(sampleTex).digest('hex')
  await fs.mkdir(fakeBin, { recursive: true })
  await fs.writeFile(
    path.join(fakeBin, 'ssh'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
let req = null;
try {
  const firstLine = stdin.split(/\\r?\\n/)[0].trim();
  req = JSON.parse(Buffer.from(firstLine, 'base64').toString('utf8'));
} catch {}
fs.appendFileSync(${JSON.stringify(sshCallsFile)}, JSON.stringify({ argv: process.argv.slice(2), req }) + '\\n');
if (req && req.op === 'locate' && Array.isArray(req.workspaceRoots) && req.workspaceRoots.includes('/home/user/paper-repo')) {
  process.stdout.write(JSON.stringify({ ok: true, results: [{ exact: [{ file: '/home/user/paper-repo/main.tex' }], scored: [] }] }) + '\\n');
} else {
  process.stdout.write(JSON.stringify({ ok: true, results: [{ exact: [], scored: [] }] }) + '\\n');
}
process.exit(0);
`,
    { mode: 0o755 }
  )

  const origPath = process.env.PATH ?? ''
  process.env.PATH = `${fakeBin}${path.delimiter}${origPath}`
  try {
    // 2a. tex.locate with remoteCompile: false must never spawn SSH
    const hostOff = mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
      settings: { autoCompile: false, remoteCompile: false },
      results: {
        'workspace.list': {
          workspaces: [
            { id: 'environment:env-dali:wt-paper', kind: 'worktree', name: 'main', path: '/home/user/paper-repo', branch: 'main', hostId: 'ssh:dali' }
          ],
          truncated: false
        },
        'workspace.readContext': { workspaceId: 'wt-paper', displayName: 'main', branch: 'main', terminals: [] }
      }
    })
    const wOff = await mountWorker(workerMain, { host: hostOff })
    try {
      const resOff = (await wOff.request('tex.locate', {
        sha256: sampleSha,
        bytes: Buffer.byteLength(sampleTex, 'utf8'),
        text: sampleTex
      })) as { location: unknown }
      assert.equal(resOff.location, null)
      const callsExists = await fs.access(sshCallsFile).then(() => true).catch(() => false)
      assert.equal(callsExists, false, 'tex.locate must never spawn SSH when remoteCompile is false')
    } finally {
      await wOff.deactivate()
    }

    // 2b. tex.locate with remoteCompile: true matches focused paired worktree FIRST and does not probe sibling worktrees
    const hostOn = mockHost({
      capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
      settings: {
        autoCompile: false,
        remoteCompile: true,
        remoteHostMap: JSON.stringify({ dali: 'dali-ts' })
      },
      results: {
        'workspace.list': {
          workspaces: [
            { id: 'environment:env-dali:wt-other-1', kind: 'worktree', name: 'main', path: '/home/user/other-1', branch: 'main', hostId: 'ssh:dali' },
            { id: 'environment:env-dali:wt-other-2', kind: 'worktree', name: 'main', path: '/home/user/other-2', branch: 'main', hostId: 'ssh:dali' },
            { id: 'environment:env-dali:wt-paper', kind: 'worktree', name: 'main', path: '/home/user/paper-repo', branch: 'main', hostId: 'ssh:dali' }
          ],
          truncated: false
        },
        'workspace.readContext': { workspaceId: 'wt-paper', displayName: 'main', branch: 'main', terminals: [] }
      }
    })
    const wOn = await mountWorker(workerMain, { host: hostOn })
    try {
      const resOn = (await wOn.request('tex.locate', {
        sha256: sampleSha,
        bytes: Buffer.byteLength(sampleTex, 'utf8'),
        text: sampleTex
      })) as { location: { root: string; file: string; workspaceId: string } | null }
      assert.equal(resOn.location?.root, '/home/user/paper-repo')
      assert.equal(resOn.location?.file, 'main.tex')
      const logText = await fs.readFile(sshCallsFile, 'utf8')
      assert.equal(
        logText.includes('/home/user/other-1'),
        false,
        `must not scan sibling worktree 1 when focused paired worktree matches; calls=${logText}`
      )
      assert.equal(logText.includes('/home/user/other-2'), false, 'must not scan sibling worktree 2 when focused paired worktree matches')
    } finally {
      await wOn.deactivate()
    }
  } finally {
    process.env.PATH = origPath
    await fs.rm(sshTmp, { recursive: true, force: true })
  }
})

test('Instant Resume: warm lingering build re-attaches immediately without locate scan or duplicate compile', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-warm-resume-'))
  const mainTex = path.join(dir, 'main.tex')
  const initialDoc = '\\documentclass{article}\n\\begin{document}\nWarm resume hello world.\n\\end{document}\n'
  await fs.writeFile(mainTex, initialDoc)

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
    settings: { autoCompile: false },
    results: {
      'workspace.list': {
        workspaces: [{ id: 'ws-warm', kind: 'worktree', name: 'warm', path: dir, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'workspace.readContext': { workspaceId: 'ws-warm', displayName: 'warm', branch: 'main', terminals: [] }
    }
  })

  const worker = await mountWorker(workerMain, { host })
  try {
    // 1. First attach locates the file normally
    const att1 = (await worker.request('latex.attach', { text: initialDoc })) as {
      sessionId: string
      rel: string
      state: { version: number; status: string }
    }
    assert.ok(att1.sessionId)
    assert.equal(att1.rel, 'main.tex')

    // Wait for initial attach build attempt to settle so build.result is populated
    let st = att1.state
    for (let i = 0; i < 10 && (st.status === 'idle' || st.status === 'compiling'); i += 1) {
      st = (await worker.request('latex.wait', { sessionId: att1.sessionId, since: st.version })) as typeof st
    }

    // Also make an unsaved edit via latex.update before detaching (simulates switching Orca tabs mid-edit)
    const unsavedDoc = '\\documentclass{article}\n\\begin{document}\nWarm resume unsaved draft!\n\\end{document}\n'
    await worker.request('latex.update', { sessionId: att1.sessionId, text: unsavedDoc })

    // 2. Detach (simulates Orca unmounting the hidden isolated iframe when switching away)
    await worker.request('latex.detach', { sessionId: att1.sessionId })

    const listCallsBeforeResume = host.callsOf('workspace.list').length
    // 3. Re-attach with the unsaved text -> must hit warm lingering build in memory (0 workspace.list / locate calls!)
    const att2 = (await worker.request('latex.attach', { text: unsavedDoc })) as {
      sessionId: string
      rel: string
      projectDir: string
      state: { version: number }
    }
    assert.ok(att2.sessionId)
    assert.notEqual(att2.sessionId, att1.sessionId)
    assert.equal(att2.rel, 'main.tex')
    assert.equal(att2.projectDir, dir)
    assert.equal(
      host.callsOf('workspace.list').length,
      listCallsBeforeResume,
      'warm re-attach must match lingering build in memory without running locate() / workspace.list'
    )
    await worker.request('latex.detach', { sessionId: att2.sessionId })
  } finally {
    await worker.deactivate()
    await fs.rm(dir, { recursive: true, force: true })
  }
})
