import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { inflateRawSync } from 'node:zlib'
import { PDF_CHUNK_BYTES } from '../src/protocol'
import {
  clearBundleExports,
  crc32,
  exportProjectBundle,
  readBundleExportChunk,
  sanitizeZipEntryName,
  stripCommentsForParsing,
  stripLatexComments
} from './bundle-export'
import { LocalTransport, type CompileTransport } from './transport/index'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-bundle-export-test-'))
after(() => {
  clearBundleExports()
  return fs.rm(tmp, { recursive: true, force: true })
})

/** Minimal independent ZIP reader to verify Central Directory, EOCD, CRC32, and inflated contents. */
function readZipEntries(zipBuf: Buffer): Map<string, Buffer> {
  let eocdOffset = -1
  for (let i = zipBuf.length - 22; i >= 0; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP End of Central Directory signature missing')
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10)
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16)
  const entries = new Map<string, Buffer>()
  let ptr = cdOffset

  for (let n = 0; n < totalEntries; n += 1) {
    assert.equal(zipBuf.readUInt32LE(ptr), 0x02014b50, 'Central Directory header signature')
    const method = zipBuf.readUInt16LE(ptr + 10)
    const expectedCrc = zipBuf.readUInt32LE(ptr + 16)
    const compSize = zipBuf.readUInt32LE(ptr + 20)
    const uncompSize = zipBuf.readUInt32LE(ptr + 24)
    const nameLen = zipBuf.readUInt16LE(ptr + 28)
    const extraLen = zipBuf.readUInt16LE(ptr + 30)
    const commentLen = zipBuf.readUInt16LE(ptr + 32)
    const localOffset = zipBuf.readUInt32LE(ptr + 42)
    const name = zipBuf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8')
    ptr += 46 + nameLen + extraLen + commentLen

    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50, 'Local header signature')
    const lNameLen = zipBuf.readUInt16LE(localOffset + 26)
    const lExtraLen = zipBuf.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + lNameLen + lExtraLen
    const compSlice = zipBuf.subarray(dataStart, dataStart + compSize)
    const raw = method === 8 ? inflateRawSync(compSlice) : compSlice
    assert.equal(raw.length, uncompSize)
    assert.equal(crc32(raw), expectedCrc)
    entries.set(name, raw)
  }
  return entries
}

test('sanitizeZipEntryName blocks absolute paths, traversal, protected dirs, and sensitive files', () => {
  assert.equal(sanitizeZipEntryName('sections/intro.tex'), 'sections/intro.tex')
  assert.equal(sanitizeZipEntryName('figs\\plot.png'), 'figs/plot.png')
  assert.equal(sanitizeZipEntryName('/etc/passwd'), null)
  assert.equal(sanitizeZipEntryName('C:\\secret.tex'), null)
  assert.equal(sanitizeZipEntryName('../outside.tex'), null)
  assert.equal(sanitizeZipEntryName('a/../b.tex'), null)
  assert.equal(sanitizeZipEntryName('.git/config'), null)
  assert.equal(sanitizeZipEntryName('.lumen-review/threads/t1.json'), null)
  assert.equal(sanitizeZipEntryName('.lumen/agent-suggestions/1.json'), null)
  assert.equal(sanitizeZipEntryName('.orca/state.json'), null)
  assert.equal(sanitizeZipEntryName('.env.local'), null)
})

test('stripLatexComments preserves magic comments, \\%, \\url, \\href, \\verb, and verbatim-like environments without extra blank lines', () => {
  const input = [
    '% !TEX program = xelatex',
    '% !LUMEN budget = 8pages',
    '% Top-level comment that should disappear',
    'Value is 100\\% accurate. % inline comment',
    '% comment between lines in same paragraph',
    'See \\url{https://example.com/a%20b} and \\href{https://example.com/x%20y}{click \\% here}. % trailing',
    'Code \\verb|100% raw % ok| here.',
    '\\begin{verbatim}',
    '% keep verbatim comment',
    '\\end{verbatim}',
    '\\begin{minted}{python}',
    'x = 5 % 2  # % keep minted',
    '\\end{minted}',
    '\\begin{lstlisting}',
    '% keep lstlisting',
    '\\end{lstlisting}',
    '\\begin{comment}',
    '% keep comment env',
    '\\end{comment}',
    'Line break \\\\% after linebreak',
    'End.'
  ].join('\n')

  const stripped = stripLatexComments(input)
  assert.ok(stripped.includes('% !TEX program = xelatex'))
  assert.ok(stripped.includes('% !LUMEN budget = 8pages'))
  assert.equal(stripped.includes('Top-level comment'), false)
  assert.equal(stripped.includes('inline comment'), false)
  assert.equal(stripped.includes('comment between lines'), false)
  assert.ok(stripped.includes('Value is 100\\% accurate.\nSee \\url{https://example.com/a%20b}'))
  assert.ok(stripped.includes('\\href{https://example.com/x%20y}{click \\% here}.'))
  assert.ok(stripped.includes('\\verb|100% raw % ok|'))
  assert.ok(stripped.includes('% keep verbatim comment'))
  assert.ok(stripped.includes('x = 5 % 2  # % keep minted'))
  assert.ok(stripped.includes('% keep lstlisting'))
  assert.ok(stripped.includes('% keep comment env'))
  assert.ok(stripped.includes('Line break \\\\\nEnd.'))
  // Suppresses extra blank line from inline/whole-line comments
  assert.equal(stripped.includes('\n\n'), false)
  const trimmed = stripCommentsForParsing('a \\\\% \\input{secret}\nb \\\\\\% \\input{kept}\nc \\\\\\\\% \\input{drop2}')
  assert.equal(trimmed.includes('secret'), false)
  assert.equal(trimmed.includes('kept'), true)
  assert.equal(trimmed.includes('drop2'), false)
})

test('exportProjectBundle builds clean local submission ZIP excluding .git/.lumen-review/unused figs/escaped symlinks and includes .bbl', async () => {
  const proj = path.join(tmp, 'local-bundle')
  const cacheRoot = path.join(tmp, 'local-cache-root')
  const outDir = path.join(cacheRoot, 'build-1', 'out')
  const outside = path.join(tmp, 'outside-secret')
  await fs.mkdir(path.join(proj, 'sections'), { recursive: true })
  await fs.mkdir(path.join(proj, 'figs'), { recursive: true })
  await fs.mkdir(path.join(proj, '.git'), { recursive: true })
  await fs.mkdir(path.join(proj, '.lumen-review'), { recursive: true })
  await fs.mkdir(outDir, { recursive: true })
  await fs.mkdir(outside, { recursive: true })

  await fs.writeFile(path.join(outside, 'secret.tex'), 'OUTSIDE_SECRET')
  await fs.writeFile(path.join(outside, 'secret.bbl'), 'OUTSIDE_BBL_SECRET')
  await fs.symlink(path.join(outside, 'secret.tex'), path.join(proj, 'sections', 'escaped.tex'))
  await fs.symlink(path.join(outside, 'secret.bbl'), path.join(proj, 'main.bbl'))
  await fs.writeFile(path.join(proj, '.env'), 'SECRET=1\n')
  await fs.writeFile(path.join(proj, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  await fs.writeFile(path.join(proj, '.lumen-review', 'meta.json'), '{}')
  await fs.writeFile(path.join(proj, 'venue.sty'), '\\ProvidesPackage{venue}\n')
  await fs.writeFile(path.join(proj, 'mybst.bst'), '% bst\n')
  await fs.writeFile(path.join(proj, 'refs.bib'), '@article{k1, title={Paper}}\n')
  await fs.writeFile(path.join(proj, 'figs', 'used.png'), Buffer.from([137, 80, 78, 71, 1, 2, 3]))
  await fs.writeFile(path.join(proj, 'figs', 'unused.png'), Buffer.from([137, 80, 78, 71, 9, 9, 9]))
  await fs.writeFile(path.join(proj, 'orphan.tex'), '% not included\n')
  await fs.writeFile(path.join(proj, 'sections', 'intro.tex'), '\\section{Intro}\n\\includegraphics{used} % drop me\n')
  await fs.writeFile(
    path.join(proj, 'main.tex'),
    [
      '% !TEX program = pdflatex',
      '\\documentclass{article}',
      '\\usepackage{venue}',
      '\\graphicspath{{figs/}}',
      '\\bibliographystyle{mybst}',
      '\\begin{document}',
      '\\input{sections/intro}',
      '\\input{sections/escaped}',
      '\\bibliography{refs}',
      '\\end{document}'
    ].join('\n')
  )
  await fs.writeFile(path.join(outDir, 'main.bbl'), '\\begin{thebibliography}{1}\\bibitem{k1} Paper.\\end{thebibliography}\n')

  const transport = new LocalTransport()
  const res = await exportProjectBundle({
    projectDir: proj,
    rootFile: path.join(proj, 'main.tex'),
    outDir,
    cacheRoot,
    transport,
    stripComments: true,
    excludeUnused: true,
    includeBbl: true
  })

  assert.equal(res.ok, true)
  assert.equal(res.filename, 'main-submission.zip')
  assert.equal(res.includedBbl, true)
  assert.deepEqual(res.omittedUnused, ['figs/unused.png'])
  assert.ok(res.strippedFiles >= 1)

  const chunkBufs: Buffer[] = []
  for (let i = 0; i < res.chunks; i += 1) {
    const chunk = readBundleExportChunk(res.exportId, i)
    assert.equal(chunk.index, i)
    assert.equal(chunk.total, res.chunks)
    chunkBufs.push(Buffer.from(chunk.data, 'base64'))
  }
  const entries = readZipEntries(Buffer.concat(chunkBufs))
  assert.ok(entries.has('main.tex'))
  assert.ok(entries.has('sections/intro.tex'))
  assert.ok(entries.has('venue.sty'))
  assert.ok(entries.has('mybst.bst'))
  assert.ok(entries.has('refs.bib'))
  assert.ok(entries.has('figs/used.png'))
  assert.ok(entries.has('main.bbl'))
  assert.equal(entries.has('figs/unused.png'), false)
  assert.equal(entries.has('sections/escaped.tex'), false)
  assert.equal(entries.has('orphan.tex'), false)
  assert.equal(entries.has('.env'), false)
  assert.equal(entries.has('.git/HEAD'), false)
  assert.equal(entries.has('.lumen-review/meta.json'), false)
  assert.equal(entries.get('sections/intro.tex')!.toString('utf8').includes('drop me'), false)

  // excludeUnused: false includes figs/unused.png
  const resAll = await exportProjectBundle({
    projectDir: proj,
    rootFile: path.join(proj, 'main.tex'),
    outDir,
    transport,
    stripComments: false,
    excludeUnused: false,
    includeBbl: false
  })
  assert.equal(resAll.ok, true)
  assert.equal(resAll.includedBbl, false)
  assert.deepEqual(resAll.omittedUnused, [])
  const entriesAll = readZipEntries(Buffer.from(readBundleExportChunk(resAll.exportId, 0).data, 'base64'))
  assert.ok(entriesAll.has('figs/unused.png'))
  assert.equal(entriesAll.has('main.bbl'), false)

  // Out-of-workspace outDir outside CACHE_ROOT + symlinked workspace main.bbl -> /outside/secret.bbl MUST NOT include .bbl
  const rogueOutDir = path.join(tmp, 'rogue-out-dir')
  await fs.mkdir(rogueOutDir, { recursive: true })
  await fs.writeFile(path.join(rogueOutDir, 'main.bbl'), 'ROGUE_OUT_BBL')
  const resBlockedBbl = await exportProjectBundle({
    projectDir: proj,
    rootFile: path.join(proj, 'main.tex'),
    outDir: rogueOutDir,
    cacheRoot,
    transport,
    includeBbl: true
  })
  assert.equal(resBlockedBbl.ok, true)
  assert.equal(resBlockedBbl.includedBbl, false)
})

test('exportProjectBundle supports mocked SSH remote files + read_out_bbl, chunking, 60 MiB cap, and cache eviction', async () => {
  clearBundleExports()
  const remoteFiles: Record<string, string> = {
    'paper/main.tex': [
      '\\documentclass{article}',
      '\\graphicspath{{../shared/figs/}}',
      '\\begin{document}',
      '\\input{../shared/macros}',
      '\\includegraphics{diagram}',
      '\\end{document}'
    ].join('\n'),
    'shared/macros.tex': '\\newcommand{\\x}{1}\n'
  }
  const pngBytes = Buffer.from([137, 80, 78, 71, 4, 5, 6, 7])
  const sshTransport: CompileTransport = {
    kind: 'ssh',
    execHelper: async (op: string, payload: Record<string, unknown>) => {
      if (op === 'list_files') {
        return {
          files: [
            { rel: 'paper/main.tex', name: 'main.tex', category: 'tex', size: 100, mtimeMs: 1, editable: true },
            { rel: 'shared/macros.tex', name: 'macros.tex', category: 'tex', size: 20, mtimeMs: 1, editable: true },
            { rel: 'shared/figs/diagram.png', name: 'diagram.png', category: 'image', size: pngBytes.length, mtimeMs: 1, editable: false },
            { rel: 'shared/figs/spare.png', name: 'spare.png', category: 'image', size: 4, mtimeMs: 1, editable: false }
          ]
        }
      }
      if (op === 'read_file') {
        const rel = String(payload.rel)
        if (rel in remoteFiles) return { ok: true, text: remoteFiles[rel], mtimeMs: 10 }
        return { ok: false }
      }
      if (op === 'read_binary') {
        assert.equal(payload.rawBytes, true)
        if (payload.ref === 'shared/figs/diagram.png') {
          return {
            ok: true,
            found: true,
            size: pngBytes.length,
            mtimeMs: 10,
            data: pngBytes.toString('base64'),
            next: null
          }
        }
        return { ok: true, found: false }
      }
      if (op === 'read_out_bbl') {
        assert.equal(payload.mainTexRel, 'paper/main.tex')
        assert.equal(payload.outDirRel, '')
        assert.equal(payload.hostKey, 'ssh')
        assert.equal(payload.bblName, 'main.bbl')
        return { ok: true, found: true, text: '\\begin{thebibliography}{1}\\end{thebibliography}\n', mtimeMs: 12 }
      }
      return { ok: false }
    }
  } as unknown as CompileTransport

  const sshRes = await exportProjectBundle({
    projectDir: '/remote/repo',
    rootFile: '/remote/repo/paper/main.tex',
    outDir: '/remote/.cache/out',
    transport: sshTransport
  })
  assert.equal(sshRes.ok, true)
  assert.equal(sshRes.includedBbl, true)
  assert.deepEqual(sshRes.omittedUnused, ['shared/figs/spare.png'])
  const sshEntries = readZipEntries(Buffer.from(readBundleExportChunk(sshRes.exportId, 0).data, 'base64'))
  assert.ok(sshEntries.has('paper/main.tex'))
  assert.ok(sshEntries.has('paper/main.bbl'))
  assert.ok(sshEntries.has('shared/macros.tex'))
  assert.ok(sshEntries.has('shared/figs/diagram.png'))
  assert.equal(sshEntries.has('shared/figs/spare.png'), false)

  // Multi-chunk transfer (> PDF_CHUNK_BYTES) and 60 MiB cap
  const chunkProj = path.join(tmp, 'chunk-proj')
  await fs.mkdir(chunkProj, { recursive: true })
  // Create incompressible random buffer > PDF_CHUNK_BYTES (600 KiB)
  const bigAsset = randomBytes(PDF_CHUNK_BYTES + 120 * 1024)
  await fs.writeFile(path.join(chunkProj, 'big.png'), bigAsset)
  await fs.writeFile(
    path.join(chunkProj, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\n\\includegraphics{big.png}\n\\end{document}\n'
  )

  const multiRes = await exportProjectBundle({
    projectDir: chunkProj,
    rootFile: path.join(chunkProj, 'main.tex'),
    outDir: path.join(tmp, 'chunk-out'),
    transport: new LocalTransport()
  })
  assert.equal(multiRes.ok, true)
  assert.ok(multiRes.chunks >= 2)
  const parts: Buffer[] = []
  for (let i = 0; i < multiRes.chunks; i += 1) {
    const c = readBundleExportChunk(multiRes.exportId, i)
    assert.ok(Buffer.from(c.data, 'base64').length <= PDF_CHUNK_BYTES)
    parts.push(Buffer.from(c.data, 'base64'))
  }
  const unpacked = readZipEntries(Buffer.concat(parts))
  assert.equal(Buffer.compare(unpacked.get('big.png')!, bigAsset), 0)

  // Bounded cache (max 5): exporting 5 more evicts the first one
  const ids = [multiRes.exportId]
  for (let k = 0; k < 5; k += 1) {
    const r = await exportProjectBundle({
      projectDir: chunkProj,
      rootFile: path.join(chunkProj, 'main.tex'),
      outDir: path.join(tmp, 'chunk-out'),
      transport: new LocalTransport()
    })
    ids.push(r.exportId)
  }
  assert.throws(() => readBundleExportChunk(ids[0], 0), /unknown or expired/)
  assert.doesNotThrow(() => readBundleExportChunk(ids[ids.length - 1], 0))

  // > 60 MiB cap fails cleanly
  const hugeProj = path.join(tmp, 'huge-proj')
  await fs.mkdir(hugeProj, { recursive: true })
  const hugeBuf = randomBytes(61 * 1024 * 1024)
  await fs.writeFile(path.join(hugeProj, 'huge.png'), hugeBuf)
  await fs.writeFile(
    path.join(hugeProj, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\n\\includegraphics{huge.png}\n\\end{document}\n'
  )
  const hugeRes = await exportProjectBundle({
    projectDir: hugeProj,
    rootFile: path.join(hugeProj, 'main.tex'),
    outDir: path.join(tmp, 'huge-out'),
    transport: new LocalTransport()
  })
  assert.equal(hugeRes.ok, false)
  assert.match(hugeRes.message ?? '', /60 MiB/)

  // .bbl size is accounted against MAX_BUNDLE_BYTES in cumulativeBytes
  const bblCapProj = path.join(tmp, 'bbl-cap-proj')
  await fs.mkdir(bblCapProj, { recursive: true })
  await fs.writeFile(path.join(bblCapProj, 'near.png'), randomBytes(59 * 1024 * 1024 + 700 * 1024))
  await fs.writeFile(
    path.join(bblCapProj, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\n\\includegraphics{near.png}\n\\end{document}\n'
  )
  await fs.writeFile(path.join(bblCapProj, 'main.bbl'), Buffer.alloc(600 * 1024, 65))
  const bblCapRes = await exportProjectBundle({
    projectDir: bblCapProj,
    rootFile: path.join(bblCapProj, 'main.tex'),
    outDir: path.join(bblCapProj, 'out'),
    transport: new LocalTransport(),
    includeBbl: true
  })
  assert.equal(bblCapRes.ok, true)
  assert.equal(bblCapRes.includedBbl, false)
  assert.ok(bblCapRes.warnings.some((w) => /60 MiB/.test(w)))
})

test('exportProjectBundle integrates unmocked with remote-helper.py for read_out_bbl and rawBytes .pdf/.eps figures', async () => {
  const helperPath = path.resolve('worker/transport/remote-helper.py')
  const ws = path.join(tmp, 'real-ssh-bundle-ws')
  const fakeHome = path.join(tmp, 'real-ssh-bundle-home')
  await fs.mkdir(path.join(ws, 'paper'), { recursive: true })
  await fs.mkdir(path.join(ws, 'shared'), { recursive: true })
  await fs.mkdir(path.join(ws, 'figs'), { recursive: true })
  await fs.mkdir(path.join(ws, 'build'), { recursive: true })
  await fs.mkdir(fakeHome, { recursive: true })

  const vecPdf = Buffer.from('%PDF-1.4\n%vector-figure\n')
  const plotEps = Buffer.from('%!PS-Adobe-3.0 EPSF-3.0\n%%EOF\n')
  await fs.writeFile(path.join(ws, 'figs', 'vec.pdf'), vecPdf)
  await fs.writeFile(path.join(ws, 'figs', 'plot.eps'), plotEps)
  await fs.writeFile(path.join(ws, 'figs', 'unused.png'), Buffer.from([137, 80, 78, 71, 1, 2]))
  await fs.writeFile(path.join(ws, 'shared', 'macros.tex'), '\\newcommand{\\x}{1}\n')
  await fs.writeFile(path.join(ws, 'build', 'main.bbl'), '\\begin{thebibliography}{1}\\bibitem{k1} Real SSH BBL.\\end{thebibliography}\n')
  await fs.writeFile(
    path.join(ws, 'paper', 'main.tex'),
    [
      '\\documentclass{article}',
      '\\graphicspath{{../figs/}}',
      '\\begin{document}',
      '\\input{../shared/macros}',
      '\\includegraphics{vec.pdf}',
      '\\includegraphics{plot.eps}',
      '\\end{document}'
    ].join('\n')
  )

  const realSshTransport: CompileTransport = {
    kind: 'ssh',
    execHelper: async <T = unknown>(op: string, payload: Record<string, unknown>): Promise<T> => {
      const proc = spawnSync('python3', ['-B', helperPath], {
        input: JSON.stringify({ op, ...payload }),
        encoding: 'utf8',
        env: { ...process.env, HOME: fakeHome, PYTHONDONTWRITEBYTECODE: '1' }
      })
      assert.equal(proc.status, 0, proc.stderr)
      return JSON.parse(proc.stdout.trim()) as T
    }
  } as unknown as CompileTransport

  const res = await exportProjectBundle({
    projectDir: ws,
    rootFile: path.join(ws, 'paper', 'main.tex'),
    outDir: path.join(ws, 'build'),
    outSetting: '../build',
    hostKey: 'ssh:real-box',
    transport: realSshTransport,
    includeBbl: true,
    excludeUnused: true
  })

  assert.equal(res.ok, true)
  assert.equal(res.includedBbl, true)
  assert.deepEqual(res.omittedUnused, ['figs/unused.png'])
  const entries = readZipEntries(Buffer.from(readBundleExportChunk(res.exportId, 0).data, 'base64'))
  assert.ok(entries.has('paper/main.tex'))
  assert.ok(entries.has('paper/main.bbl'))
  assert.match(entries.get('paper/main.bbl')!.toString('utf8'), /Real SSH BBL/)
  assert.ok(entries.has('shared/macros.tex'))
  assert.equal(Buffer.compare(entries.get('figs/vec.pdf')!, vecPdf), 0)
  assert.equal(Buffer.compare(entries.get('figs/plot.eps')!, plotEps), 0)
  assert.equal(entries.has('figs/unused.png'), false)
  // Avoid unused import warning if execFileSync not needed
  assert.equal(typeof execFileSync, 'function')
})
