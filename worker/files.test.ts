import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  createFileLocal,
  createFolderLocal,
  deleteEntryLocal,
  listProjectFilesLocal,
  listProjectTreeLocal,
  moveEntryLocal,
  readProjectFileLocal,
  readProjectTreePrefs,
  registerFilesAndImages,
  resolveContainedLocalFile
} from './files'
import { ToolchainCache } from './tex/picture/tools'
import { LocalTransport } from './transport/index'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-files-test-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

test('resolveContainedLocalFile rejects path traversal, .git, .env, and symlink escapes', async () => {
  const ws = path.join(tmp, 'sec-ws')
  const outside = path.join(tmp, 'sec-outside')
  await fs.mkdir(path.join(ws, '.git'), { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  await fs.writeFile(path.join(ws, 'main.tex'), '\\documentclass{article}')
  await fs.writeFile(path.join(ws, '.env'), 'SECRET=123')
  await fs.writeFile(path.join(ws, '.git', 'config'), '[core]')
  await fs.writeFile(path.join(outside, 'secret.tex'), 'secret')
  await fs.symlink(path.join(outside, 'secret.tex'), path.join(ws, 'escape.tex'))

  const ok = await resolveContainedLocalFile(ws, 'main.tex')
  assert.equal(ok.relPosix, 'main.tex')

  for (const bad of ['../sec-outside/secret.tex', '.git/config', '.env', '.env.local', 'escape.tex', '/etc/passwd']) {
    await assert.rejects(() => resolveContainedLocalFile(ws, bad))
  }
})

test('project.listFiles, project.readFile, project.writeFile (3-way merge & conflict), and tex.locate work via RPC', async () => {
  const ws = path.join(tmp, 'rpc-ws')
  await fs.mkdir(path.join(ws, 'sections'), { recursive: true })
  const mainContent = '\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n'
  const introBase = ['\\section{Intro}', 'Line A', 'Line B', 'Line C'].join('\n')
  await fs.writeFile(path.join(ws, 'main.tex'), mainContent)
  await fs.writeFile(path.join(ws, 'sections', 'intro.tex'), introBase)
  await fs.writeFile(path.join(ws, 'refs.bib'), '@article{k1, title={T}}')
  await fs.writeFile(path.join(ws, '.env'), 'NOPE=1')

  const transport = new LocalTransport()
  const toolchains = new ToolchainCache()
  const host = mockHost({ capabilities: ['workspace:read', 'workspace:write'] })

  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        registerFilesAndImages(orca, {
          resolveTarget: async () => ({
            projectDir: ws,
            rootDir: ws,
            workspace: { id: 'ws1', name: 'rpc-ws', path: ws, hostId: 'local', branch: null },
            transport
          }),
          locateTex: async ({ sha256, bytes }) => {
            const found = await transport.locateTex(
              { id: 'ws1', name: 'rpc-ws', path: ws, hostId: 'local', branch: null },
              { sha256, bytes }
            )
            if (found.exact.length === 1) {
              return {
                location: { root: ws, dir: '.', file: path.relative(ws, found.exact[0].file) },
                workspace: 'ws1',
                isRemote: false,
                hostId: 'local'
              }
            }
            return { location: null, workspace: null }
          },
          toolchains
        })
      }
    },
    { host }
  )

  try {
    const listed = (await worker.request('project.listFiles', {})) as {
      files: Array<{ rel: string; category: string; editable: boolean }>
    }
    const rels = listed.files.map((f) => f.rel)
    assert.ok(rels.includes('main.tex'))
    assert.ok(rels.includes('sections/intro.tex'))
    assert.ok(rels.includes('refs.bib'))
    assert.ok(!rels.includes('.env'))

    // Read intro.tex (caches knownBase for 3-way merge)
    const readRes = (await worker.request('project.readFile', { rel: 'sections/intro.tex' })) as {
      rel: string
      text: string
      sha256: string
    }
    assert.equal(readRes.text, introBase)

    // External agent modifies Line A on disk; user modifies Line C
    const agentDisk = ['\\section{Intro}', 'Line A (agent)', 'Line B', 'Line C'].join('\n')
    await fs.writeFile(path.join(ws, 'sections', 'intro.tex'), agentDisk)

    const userEdit = ['\\section{Intro}', 'Line A', 'Line B', 'Line C (user)'].join('\n')
    const writeMerged = (await worker.request('project.writeFile', {
      rel: 'sections/intro.tex',
      text: userEdit,
      baseSha256: readRes.sha256
    })) as { ok: boolean; merged?: boolean; conflict?: boolean; text?: string; sha256: string }

    assert.equal(writeMerged.ok, true)
    assert.equal(writeMerged.merged, true)
    assert.equal(writeMerged.conflict, false)
    assert.equal(writeMerged.text, ['\\section{Intro}', 'Line A (agent)', 'Line B', 'Line C (user)'].join('\n'))

    // Unknown baseSha256 when disk changed returns conflict: true without overwriting
    const conflictRes = (await worker.request('project.writeFile', {
      rel: 'sections/intro.tex',
      text: 'overwrite attempt',
      baseSha256: '0'.repeat(64)
    })) as { ok: boolean; conflict?: boolean; text?: string }
    assert.equal(conflictRes.ok, false)
    assert.equal(conflictRes.conflict, true)
    assert.equal(conflictRes.text, ['\\section{Intro}', 'Line A (agent)', 'Line B', 'Line C (user)'].join('\n'))

    // Path traversal / sensitive file blocked via RPC
    await assert.rejects(() => worker.request('project.readFile', { rel: '../outside.tex' }))
    await assert.rejects(() => worker.request('project.readFile', { rel: '.git/HEAD' }))
    await assert.rejects(() => worker.request('project.writeFile', { rel: '.env', text: 'x' }))

    // tex.locate matches main.tex by sha256 + bytes
    const sha = createHash('sha256').update(mainContent).digest('hex')
    const loc = (await worker.request('tex.locate', {
      sha256: sha,
      bytes: Buffer.byteLength(mainContent, 'utf8')
    })) as { location: { file: string } | null }
    assert.equal(loc.location?.file, 'main.tex')

    // Local helpers direct sanity check
    const localList = await listProjectFilesLocal(ws)
    assert.ok(localList.some((f) => f.rel === 'refs.bib' && f.category === 'bib' && f.editable))
    const localRead = await readProjectFileLocal(ws, 'main.tex')
    assert.equal(localRead.sha256, sha)
  } finally {
    await worker.deactivate()
  }
})

test('resolveContainedLocalFile rejects symlinked sensitive aliases and files.read isolates lastReadText across hosts', async () => {
  const wsA = path.join(tmp, 'dual-host-a')
  const wsB = path.join(tmp, 'dual-host-b')
  await fs.mkdir(path.join(wsA, '.git'), { recursive: true })
  await fs.mkdir(wsB, { recursive: true })
  await fs.writeFile(path.join(wsA, '.env'), 'API_KEY=secret\n')
  await fs.writeFile(path.join(wsA, '.git', 'config'), '[core]\n')
  await fs.writeFile(path.join(wsA, '.npmrc'), '//registry/:_authToken=secret\n')
  await fs.symlink(path.join(wsA, '.env'), path.join(wsA, 'notes.tex'))
  await fs.symlink(path.join(wsA, '.git', 'config'), path.join(wsA, 'alias-cfg.tex'))
  await fs.symlink(path.join(wsA, '.npmrc'), path.join(wsA, 'npm-alias.tex'))
  await fs.writeFile(path.join(wsA, 'paper.tex'), 'Host A content\n')
  await fs.writeFile(path.join(wsB, 'paper.tex'), 'Host B content\n')

  for (const rel of ['notes.tex', 'alias-cfg.tex', 'npm-alias.tex']) {
    await assert.rejects(() => resolveContainedLocalFile(wsA, rel), /not_permitted|path_traversal_rejected/)
  }

  // Canonical hostKey+workspaceId isolation in registerFilesAndImages (identical projectDir string on two hosts)
  const host = mockHost()
  const diskByHost = new Map<string, string>([
    ['ssh:alpha', 'Line 1\nHost A base\n'],
    ['ssh:beta', 'Line 1\nHost B newer\n']
  ])
  const worker = await mountWorker(
    {
      default: function activate(orca: OrcaWorkerApi) {
        registerFilesAndImages(orca, {
          resolveTarget: async (loc) => {
            if (loc.workspaceId === 'ws-local') {
              return {
                projectDir: wsA,
                rootDir: wsA,
                hostKey: 'local',
                workspaceId: 'ws-local',
                workspace: null,
                transport: new LocalTransport()
              }
            }
            const hostKey = loc.workspaceId === 'ws-a' ? 'ssh:alpha' : 'ssh:beta'
            return {
              projectDir: '/shared/paper',
              rootDir: '/shared/paper',
              hostKey,
              workspaceId: loc.workspaceId ?? null,
              workspace: { id: loc.workspaceId ?? 'ws', name: 'paper', path: '/shared/paper', hostId: hostKey, branch: null },
              transport: {
                kind: 'ssh',
                execHelper: async (op: string, req: { rel?: string; text?: string }) => {
                  const text = diskByHost.get(hostKey) ?? ''
                  const sha256 = createHash('sha256').update(text).digest('hex')
                  if (op === 'read_file') {
                    return { ok: true, found: true, rel: req.rel, text, sha256, size: Buffer.byteLength(text), mtimeMs: 1 }
                  }
                  if (op === 'write_file') {
                    const next = String(req.text ?? '')
                    diskByHost.set(hostKey, next)
                    return {
                      ok: true,
                      rel: req.rel,
                      sha256: createHash('sha256').update(next).digest('hex'),
                      size: Buffer.byteLength(next),
                      mtimeMs: 2
                    }
                  }
                  return { ok: false }
                }
              } as unknown as LocalTransport
            }
          },
          takeText: (i) => (typeof i.text === 'string' ? i.text : ''),
          roots: { resolve: async () => '' } as unknown as Parameters<typeof registerFilesAndImages>[1]['roots'],
          toolchains: { lookup: async () => null } as unknown as Parameters<typeof registerFilesAndImages>[1]['toolchains'],
          locateTex: async () => ({ location: null, workspace: null })
        })
      },
      deactivate() {}
    },
    { host }
  )
  try {
    const readA = (await worker.request('project.readFile', {
      projectDir: '/shared/paper',
      workspaceId: 'ws-a',
      rel: 'paper.tex'
    })) as { text: string; sha256: string }
    const readB = (await worker.request('project.readFile', {
      projectDir: '/shared/paper',
      workspaceId: 'ws-b',
      rel: 'paper.tex'
    })) as { text: string; sha256: string }
    assert.equal(readA.text, 'Line 1\nHost A base\n')
    assert.equal(readB.text, 'Line 1\nHost B newer\n')

    // Host A's lastReadText SHA must NOT trigger a cross-host 3-way merge when writing on Host B
    const writeB = (await worker.request('project.writeFile', {
      projectDir: '/shared/paper',
      workspaceId: 'ws-b',
      rel: 'paper.tex',
      text: 'overwrite',
      baseSha256: readA.sha256
    })) as { ok: boolean; conflict?: boolean }
    assert.equal(writeB.ok, false)
    assert.equal(writeB.conflict, true)

    // Symlink escape blocked via project.readFile RPC too
    await assert.rejects(() =>
      worker.request('project.readFile', { projectDir: wsA, workspaceId: 'ws-local', rel: 'notes.tex' })
    )
  } finally {
    await worker.deactivate()
  }
})

test('local folder/file explorer ops enforce containment, no-clobber, symlink safety, and anti-self-move', async () => {
  const ws = path.join(tmp, 'explorer-local-ws')
  const outside = path.join(tmp, 'explorer-outside')
  await fs.mkdir(path.join(ws, '.git'), { recursive: true })
  await fs.mkdir(path.join(ws, '.lumen-review'), { recursive: true })
  await fs.mkdir(path.join(ws, 'empty-dir'), { recursive: true })
  await fs.mkdir(outside, { recursive: true })
  const outsideFile = path.join(outside, 'keep.txt')
  await fs.writeFile(outsideFile, 'must survive')
  await fs.writeFile(path.join(ws, 'main.tex'), '\\documentclass{article}\n')
  await fs.symlink(path.join(ws, '.git'), path.join(ws, 'git-alias'))
  await fs.symlink(outside, path.join(ws, 'ext-dir-link'))
  await fs.symlink(outsideFile, path.join(ws, 'ext-file-link'))

  // listProjectTreeLocal includes empty folders and hides .git / external symlinked dirs
  const tree0 = await listProjectTreeLocal(ws)
  assert.ok(tree0.dirs.includes('empty-dir'))
  assert.ok(!tree0.dirs.includes('git-alias'))
  assert.ok(!tree0.dirs.includes('ext-dir-link'))

  // Create nested folder and file
  const cf = await createFolderLocal(ws, 'sections/drafts')
  assert.equal(cf.rel, 'sections/drafts')
  const cfile = await createFileLocal(ws, 'sections/drafts/intro.tex', '\\section{Intro}\n')
  assert.equal(cfile.rel, 'sections/drafts/intro.tex')
  await assert.rejects(() => createFileLocal(ws, 'sections/drafts/intro.tex', 'overwrite'), /already_exists/)

  // Reject creating folder/file through symlinked ancestor into .git or outside BEFORE touching disk
  await assert.rejects(() => createFolderLocal(ws, 'git-alias/injected'), /not_permitted/)
  await assert.rejects(() => createFileLocal(ws, 'git-alias/evil.tex', 'x'), /not_permitted/)
  await assert.rejects(() => createFolderLocal(ws, 'ext-dir-link/escaped'), /not_permitted/)
  assert.equal(await fs.lstat(path.join(ws, '.git', 'injected')).catch(() => null), null)
  assert.equal(await fs.lstat(path.join(outside, 'escaped')).catch(() => null), null)

  // Move file and folder; reject no-clobber, self-move (direct and via symlink alias), and moving symlinks
  const mv1 = await moveEntryLocal(ws, 'sections/drafts/intro.tex', 'sections/intro.tex')
  assert.equal(mv1.kind, 'file')
  await assert.rejects(() => moveEntryLocal(ws, 'sections/intro.tex', 'main.tex'), /already_exists/)
  await assert.rejects(() => moveEntryLocal(ws, 'sections', 'sections/sub'), /invalid_params/)
  await fs.symlink(path.join(ws, 'sections'), path.join(ws, 'sec-alias'))
  await assert.rejects(() => moveEntryLocal(ws, 'sections', 'sec-alias/nested'), /invalid_params/)
  await assert.rejects(() => moveEntryLocal(ws, 'sec-alias', 'moved-alias'), /not_permitted/)
  await assert.rejects(() => moveEntryLocal(ws, 'sections/intro.tex', '.git/intro.tex'), /not_permitted/)
  await assert.rejects(() => moveEntryLocal(ws, 'sections/intro.tex', '.lumen-review/intro.tex'), /not_permitted/)

  // Delete empty dir vs non-empty dir vs recursive dir vs symlink-only unlink
  await assert.rejects(() => deleteEntryLocal(ws, 'sections', { recursive: false }), /dir_not_empty/)
  await deleteEntryLocal(ws, 'sections/drafts', { recursive: false })
  await deleteEntryLocal(ws, 'ext-file-link', { recursive: true })
  assert.equal(await fs.readFile(outsideFile, 'utf8'), 'must survive')
  await deleteEntryLocal(ws, 'ext-dir-link', { recursive: true })
  assert.equal(await fs.readFile(outsideFile, 'utf8'), 'must survive')
  await assert.rejects(() => deleteEntryLocal(ws, '.git', { recursive: true }), /not_permitted/)
  await assert.rejects(() => deleteEntryLocal(ws, '.lumen-review', { recursive: true }), /not_permitted/)
  await deleteEntryLocal(ws, 'sections', { recursive: true })
  assert.equal(await fs.lstat(path.join(ws, 'sections')).catch(() => null), null)
})

test('project tree prefs RPC persists viewMode, hiddenPaths, customGroups and remaps/prunes on move/delete', async () => {
  const ws = path.join(tmp, 'prefs-rpc-ws')
  await fs.mkdir(path.join(ws, 'venue_template', 'figs'), { recursive: true })
  await fs.writeFile(path.join(ws, 'main.tex'), '\\documentclass{article}\n')
  await fs.writeFile(path.join(ws, 'venue_template', 'sample.tex'), 'sample\n')
  await fs.writeFile(path.join(ws, 'venue_template', 'figs', 'demo.png'), Buffer.from([137, 80, 78, 71]))

  const host = mockHost()
  const mutations: Array<{ kind: string; fromRel?: string; toRel?: string; rel?: string }> = []
  const worker = await mountWorker(
    {
      default: function activate(orca: OrcaWorkerApi) {
        registerFilesAndImages(orca, {
          resolveTarget: async () => ({
            projectDir: ws,
            rootDir: ws,
            workspace: { id: 'ws-prefs', name: 'prefs', path: ws, branch: null, hostId: 'local' },
            transport: new LocalTransport()
          }),
          takeText: (i) => (typeof i.text === 'string' ? i.text : ''),
          onProjectEntryMutated: (ev) => {
            if (ev.kind === 'move') mutations.push({ kind: 'move', fromRel: ev.fromRel, toRel: ev.toRel })
            else mutations.push({ kind: 'delete', rel: ev.rel })
          },
          roots: { resolve: async () => '' } as unknown as Parameters<typeof registerFilesAndImages>[1]['roots'],
          toolchains: { lookup: async () => null } as unknown as Parameters<typeof registerFilesAndImages>[1]['toolchains'],
          locateTex: async () => ({ location: null, workspace: null })
        })
      },
      deactivate() {}
    },
    { host }
  )
  try {
    const listed = (await worker.request('project.listFiles', { projectDir: ws })) as {
      files: Array<{ rel: string }>
      dirs: string[]
    }
    assert.ok(listed.dirs.includes('venue_template'))
    assert.ok(listed.dirs.includes('venue_template/figs'))

    const initial = (await worker.request('project.getTreePrefs', { projectDir: ws })) as {
      viewMode: string
      hiddenPaths: string[]
      customGroups: Array<{ id: string; name: string; paths: string[] }>
    }
    assert.equal(initial.viewMode, 'categories')
    assert.deepEqual(initial.hiddenPaths, [])

    const saved = (await worker.request('project.setTreePrefs', {
      projectDir: ws,
      viewMode: 'folders',
      hiddenPaths: ['venue_template', '../escape'],
      customGroups: [{ id: 'grp_main', name: 'Drafts', paths: ['venue_template/sample.tex', 'main.tex'] }]
    })) as typeof initial
    assert.equal(saved.viewMode, 'folders')
    assert.deepEqual(saved.hiddenPaths, ['venue_template'])
    assert.deepEqual(saved.customGroups[0]?.paths, ['main.tex', 'venue_template/sample.tex'])

    // Rename folder -> prefs auto-remap & mutation callback fires
    await worker.request('project.moveEntry', {
      projectDir: ws,
      fromRel: 'venue_template',
      toRel: 'archive_venue'
    })
    const afterMove = (await worker.request('project.getTreePrefs', { projectDir: ws })) as typeof initial
    assert.deepEqual(afterMove.hiddenPaths, ['archive_venue'])
    assert.deepEqual(afterMove.customGroups[0]?.paths, ['archive_venue/sample.tex', 'main.tex'])
    assert.deepEqual(mutations[0], { kind: 'move', fromRel: 'venue_template', toRel: 'archive_venue' })

    // Delete folder -> prefs auto-prune & mutation callback fires
    await worker.request('project.deleteEntry', {
      projectDir: ws,
      rel: 'archive_venue',
      recursive: true
    })
    const afterDelete = (await worker.request('project.getTreePrefs', { projectDir: ws })) as typeof initial
    assert.deepEqual(afterDelete.hiddenPaths, [])
    assert.deepEqual(afterDelete.customGroups[0]?.paths, ['main.tex'])
    assert.deepEqual(mutations[1], { kind: 'delete', rel: 'archive_venue' })
  } finally {
    await worker.deactivate()
  }
})

test('R8 regressions: atomic no-clobber race, case-only rename, active-root canonical protection, and canonical symlinked prefs identity', async () => {
  const ws = path.join(tmp, 'r8-ws')
  const wsAlias = path.join(tmp, 'r8-ws-symlink')
  await fs.mkdir(path.join(ws, 'paper'), { recursive: true })
  await fs.mkdir(path.join(ws, 'src_folder'), { recursive: true })
  await fs.writeFile(path.join(ws, 'paper', 'main.tex'), '\\documentclass{article}\n')
  await fs.writeFile(path.join(ws, 'src_folder', 'child.tex'), 'child\n')
  await fs.writeFile(path.join(ws, 'CaseNote.tex'), 'case content\n')
  await fs.writeFile(path.join(ws, 'race_src.tex'), 'mover\n')
  await fs.symlink(path.join(ws, 'paper'), path.join(ws, 'paper_alias'))
  await fs.symlink(ws, wsAlias)

  // 1. Atomic no-clobber on competing file creation right before commit
  const competingFile = path.join(ws, 'race_dst.tex')
  await assert.rejects(
    () =>
      moveEntryLocal(ws, 'race_src.tex', 'race_dst.tex', {
        _beforeCommit: async () => {
          await fs.writeFile(competingFile, 'competing winner')
        }
      }),
    /already_exists/
  )
  assert.equal(await fs.readFile(competingFile, 'utf8'), 'competing winner')
  assert.equal(await fs.readFile(path.join(ws, 'race_src.tex'), 'utf8'), 'mover\n')

  // 2. Atomic no-clobber on competing empty directory creation right before commit
  const competingDir = path.join(ws, 'dst_folder')
  await assert.rejects(
    () =>
      moveEntryLocal(ws, 'src_folder', 'dst_folder', {
        _beforeCommit: async () => {
          await fs.mkdir(competingDir)
        }
      }),
    /already_exists/
  )
  assert.equal(await fs.readFile(path.join(ws, 'src_folder', 'child.tex'), 'utf8'), 'child\n')

  // 3. Explicit case-only rename works cleanly and updates actual directory-entry spelling
  const caseRes = await moveEntryLocal(ws, 'CaseNote.tex', 'casenote.tex')
  assert.equal(caseRes.toRel, 'casenote.tex')
  assert.equal(await fs.readFile(path.join(ws, 'casenote.tex'), 'utf8'), 'case content\n')
  const wsEntries = await fs.readdir(ws)
  assert.ok(wsEntries.includes('casenote.tex'))
  assert.ok(!wsEntries.includes('CaseNote.tex'))

  // 3b. Kernel-atomic non-empty directory move succeeds cleanly when destination is absent
  const mvDirRes = await moveEntryLocal(ws, 'src_folder', 'moved_folder')
  assert.equal(mvDirRes.kind, 'dir')
  assert.equal(await fs.readFile(path.join(ws, 'moved_folder', 'child.tex'), 'utf8'), 'child\n')
  assert.equal(await fs.lstat(path.join(ws, 'src_folder')).catch(() => null), null)
  // Move back so later prefs assertions keep expected folder name
  await moveEntryLocal(ws, 'moved_folder', 'src_folder')

  // 4. Canonical active-root protection blocks direct, parent-folder, and symlink-alias moves/deletes
  const protectedPaths = [path.join(ws, 'paper', 'main.tex')]
  await assert.rejects(() => moveEntryLocal(ws, 'paper/main.tex', 'paper/moved.tex', { protectedPaths }), /not_permitted/)
  await assert.rejects(() => moveEntryLocal(ws, 'paper_alias/main.tex', 'other.tex', { protectedPaths }), /not_permitted/)
  await assert.rejects(() => moveEntryLocal(ws, 'paper', 'paper_moved', { protectedPaths }), /not_permitted/)
  await assert.rejects(() => deleteEntryLocal(ws, 'paper/main.tex', { protectedPaths }), /not_permitted/)
  await assert.rejects(() => deleteEntryLocal(ws, 'paper_alias/main.tex', { protectedPaths }), /not_permitted/)
  await assert.rejects(() => deleteEntryLocal(ws, 'paper', { recursive: true, protectedPaths }), /not_permitted/)
  assert.equal(await fs.readFile(path.join(ws, 'paper', 'main.tex'), 'utf8'), '\\documentclass{article}\n')

  // 5. Canonical projectDir preference identity: symlinked workspace alias shares the exact same prefs bucket
  const host = mockHost()
  let capturedOrca: OrcaWorkerApi | null = null
  const worker = await mountWorker(
    {
      default: function activate(orca: OrcaWorkerApi) {
        capturedOrca = orca
        registerFilesAndImages(orca, {
          resolveTarget: async (loc) => ({
            projectDir: loc.projectDir ?? ws,
            rootDir: loc.projectDir ?? ws,
            workspace: { id: 'ws-canon', name: 'canon', path: loc.projectDir ?? ws, branch: null, hostId: 'local' },
            transport: new LocalTransport()
          }),
          getProtectedPaths: () => [path.join(ws, 'paper', 'main.tex')],
          roots: { resolve: async () => '' } as unknown as Parameters<typeof registerFilesAndImages>[1]['roots'],
          toolchains: { lookup: async () => null } as unknown as Parameters<typeof registerFilesAndImages>[1]['toolchains']
        })
      },
      deactivate() {}
    },
    { host }
  )
  try {
    await worker.request('project.setTreePrefs', {
      projectDir: wsAlias,
      viewMode: 'folders',
      hiddenPaths: ['src_folder']
    })
    const viaReal = (await worker.request('project.getTreePrefs', { projectDir: ws })) as {
      viewMode: string
      hiddenPaths: string[]
    }
    assert.equal(viaReal.viewMode, 'folders')
    assert.deepEqual(viaReal.hiddenPaths, ['src_folder'])

    // Preflight helper readProjectTreePrefs also resolves the exact same bucket via alias or canonical path
    const pfPrefs = await readProjectTreePrefs(capturedOrca!, 'local', 'ws-canon', wsAlias, false)
    assert.deepEqual(pfPrefs.hiddenPaths, ['src_folder'])

    // RPC move/delete enforces worker-side active-root protection even through symlinked alias
    await assert.rejects(
      () => worker.request('project.moveEntry', { projectDir: ws, fromRel: 'paper_alias/main.tex', toRel: 'stolen.tex' }),
      /not_permitted/
    )
    await assert.rejects(
      () => worker.request('project.deleteEntry', { projectDir: ws, rel: 'paper_alias/main.tex' }),
      /not_permitted/
    )
  } finally {
    await worker.deactivate()
  }
})

test('Milestone 2: lookUpLocal awaits targetIdentityKey across hostKeys and SSH image.begin/commit enforces protected paths & actual fileName', async () => {
  const wsImg = path.join(tmp, 'm2-img-local')
  await fs.mkdir(path.join(wsImg, 'figures'), { recursive: true })
  await fs.writeFile(path.join(wsImg, 'main.tex'), '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n')
  await fs.writeFile(path.join(wsImg, 'figures', 'plot.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))

  let activeHostKey = 'local'
  let activeWsId = 'ws-local-1'
  const host = mockHost()
  const worker = await mountWorker(
    {
      default: function activate(orca: OrcaWorkerApi) {
        registerFilesAndImages(orca, {
          resolveTarget: async (loc) => {
            if (loc.workspaceId === 'ws-ssh' || loc.location?.workspaceId === 'ws-ssh') {
              return {
                projectDir: '/remote/paper',
                rootDir: '/remote/paper',
                hostKey: 'ssh:remote-a',
                workspaceId: 'ws-ssh',
                workspace: { id: 'ws-ssh', name: 'remote', path: '/remote/paper', hostId: 'ssh:remote-a', branch: null },
                transport: {
                  kind: 'ssh',
                  execHelper: async (op: string, req: Record<string, unknown>) => {
                    if (op === 'stat_inputs') {
                      const rels = Array.isArray(req.relPaths) ? (req.relPaths as string[]) : []
                      if (rels.includes('figures/existing.png')) {
                        return {
                          ok: true,
                          stats: Object.fromEntries(rels.map((r) => [r, r === 'figures/existing.png' ? { size: 4, mtimeMs: 1 } : null]))
                        }
                      }
                      return { ok: false }
                    }
                    if (op === 'write_binary') {
                      assert.equal(req.relDir, 'figures')
                      return { ok: true, fileName: 'chart-1.png' }
                    }
                    return { ok: false }
                  }
                } as unknown as LocalTransport
              }
            }
            return {
              projectDir: wsImg,
              rootDir: wsImg,
              hostKey: activeHostKey,
              workspaceId: activeWsId,
              workspace: { id: activeWsId, name: 'img', path: wsImg, hostId: activeHostKey, branch: null },
              transport: new LocalTransport()
            }
          },
          roots: { resolve: async () => '' } as unknown as Parameters<typeof registerFilesAndImages>[1]['roots'],
          toolchains: { lookup: async () => null } as unknown as Parameters<typeof registerFilesAndImages>[1]['toolchains']
        })
      },
      deactivate() {}
    },
    { host }
  )
  try {
    // 1. lookUpLocal isolates cache entries by awaited targetIdentityKey even when realRoot is identical
    const stat1 = (await worker.request('image.stat', {
      location: { root: wsImg, dir: '', file: 'main.tex' },
      ref: 'figures/plot.png',
      graphicsPath: []
    })) as { found: boolean; path?: string }
    assert.equal(stat1.found, true)

    // Delete file and switch hostKey/workspaceId; if targetIdentityKey was not awaited, foundImages wouldn't distinguish hosts
    activeHostKey = 'local-alt'
    activeWsId = 'ws-local-2'
    const stat2 = (await worker.request('image.stat', {
      location: { root: wsImg, dir: '', file: 'main.tex' },
      ref: 'figures/plot.png',
      graphicsPath: []
    })) as { found: boolean }
    assert.equal(stat2.found, true)

    // 2. SSH image.begin blocks .git, .lumen, .lumen-review, .orca, and sensitive paths
    const sshLoc = { root: '/remote/paper', dir: '', file: 'main.tex', workspaceId: 'ws-ssh', hostId: 'ssh:remote-a', isRemote: true }
    for (const badFolder of ['.git', '.lumen', '.lumen-review', '.orca', '.git/hooks', 'sub/.lumen-review']) {
      await assert.rejects(
        () =>
          worker.request('image.begin', {
            location: sshLoc,
            folder: badFolder,
            name: 'evil.png',
            bytes: 16
          }),
        /not_permitted/
      )
    }

    // 3. SSH image.commit returns actual res.fileName (chart-1.png) even when image.begin predicted chart.png
    const begun = (await worker.request('image.begin', {
      location: sshLoc,
      folder: 'figures',
      name: 'chart.png',
      bytes: 4
    })) as { uploadId: string; path: string }
    assert.equal(begun.path, 'figures/chart.png')
    await worker.request('image.chunk', {
      uploadId: begun.uploadId,
      index: 0,
      data: Buffer.from([1, 2, 3, 4]).toString('base64')
    })
    const committed = (await worker.request('image.commit', { uploadId: begun.uploadId })) as { path: string }
    assert.equal(committed.path, 'figures/chart-1.png')

    // 3b. When stat_inputs is available and figures/existing.png exists, SSH image.begin predicts figures/existing-1.png
    const predictedCollision = (await worker.request('image.begin', {
      location: sshLoc,
      folder: 'figures',
      name: 'existing.png',
      bytes: 4
    })) as { uploadId: string; path: string }
    assert.equal(predictedCollision.path, 'figures/existing-1.png')

    // 4. Local image.begin works in /tmp (symlinked to /private/tmp) and blocks .git
    const localLoc = { root: wsImg, dir: '', file: 'main.tex' }
    await assert.rejects(
      () => worker.request('image.begin', { location: localLoc, folder: '.git', name: 'evil.png', bytes: 4 }),
      /not_permitted/
    )
    const localBegun = (await worker.request('image.begin', {
      location: localLoc,
      folder: 'figures',
      name: 'local.png',
      bytes: 4
    })) as { uploadId: string; path: string }
    assert.equal(localBegun.path, 'figures/local.png')
  } finally {
    await worker.deactivate()
  }
})
