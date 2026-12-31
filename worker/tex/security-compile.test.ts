import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { mockHost, mountWorker } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { registerPictures } from '../pictures'
import { LocalTransport } from '../transport/local'
import { buildLatexmkArgs, compileDocument } from './compile'
import { chooseEngine, resolveRoot } from './discover'
import { compilePicture } from './picture/compile'
import { PdfDrawings } from './picture/pdf'
import { RootFinder } from './picture/root'
import { ToolchainCache } from './picture/tools'
import {
  buildLatexmkEngineArg,
  createPreambleCache,
  formatJobName,
  quoteCmdArg,
  runProcessWithGroupKill,
  safeTexInputArg
} from './preamble'
import { createSynctex, createSynctexFromBuffer, inverseOnParsed, parseSynctex, syncForwardBufferBatch } from './synctex'
import { detectTools } from './tools'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-sec-compile-test-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

test('opaque format cache IDs, safeTexInputArg, quoteCmdArg, and buildLatexmkArgs guard metacharacters and leading hyphens', () => {
  const jobA = formatJobName('0123456789abcdef')
  assert.equal(jobA, 'ltxfmt-0123456789abcdef')
  assert.throws(() => formatJobName('$(id)'))
  assert.throws(() => formatJobName('main'))

  assert.equal(safeTexInputArg('-evil.tex'), './-evil.tex')
  assert.equal(safeTexInputArg('$(id).tex'), '$(id).tex')

  const quotedPosix = quoteCmdArg("/opt/tex/a'b/$(id)/pdflatex", 'darwin')
  assert.equal(quotedPosix.startsWith("'") && quotedPosix.endsWith("'"), true)
  const quotedWin = quoteCmdArg('C:\\TeX Live\\pdflatex.exe', 'win32')
  assert.equal(quotedWin.startsWith('"') && quotedWin.endsWith('"'), true)

  const engineArg = buildLatexmkEngineArg('pdflatex', '/opt/tex/$(id)/pdflatex', jobA, false, 'darwin')
  assert.match(engineArg, /^-pdflatex='\/opt\/tex\/\$\(id\)\/pdflatex' -fmt=ltxfmt-[0-9a-f]{16} -no-shell-escape %O %S$/)
  assert.throws(() => buildLatexmkEngineArg('pdflatex', '/usr/bin/pdflatex', 'ltxfmt-$(id)', false, 'darwin'))

  const normalArgs = buildLatexmkArgs({
    engine: 'pdflatex',
    engineCommand: '/opt/tex/$(id)/pdflatex',
    dir: '/tmp/paper',
    outDir: '/tmp/out',
    file: '-evil.tex',
    shellEscape: false,
    format: { name: jobA },
    platform: 'darwin'
  })
  assert.equal(normalArgs.includes('-g'), false)
  assert.equal(normalArgs.includes('--'), false)
  assert.ok(normalArgs.includes(engineArg))
  assert.equal(normalArgs[normalArgs.length - 1], './-evil.tex')

  const forcedArgs = buildLatexmkArgs({
    engine: 'pdflatex',
    engineCommand: '/usr/bin/pdflatex',
    dir: '/tmp/paper',
    outDir: '/tmp/out',
    file: 'main.tex',
    shellEscape: true,
    format: { name: jobA },
    forceRebuild: true,
    platform: 'darwin'
  })
  assert.equal(forcedArgs.includes('-g'), true)
  assert.ok(forcedArgs.some((a) => a.includes('-shell-escape')))
})

test('createPreambleCache tracks transitive local deps, enforces shellEscape flag, and rebuilds if .fmt is removed or empty', async () => {
  const projDir = path.join(tmp, 'fmt-proj')
  const cacheDir = path.join(tmp, 'fmt-cache')
  const binDir = path.join(tmp, 'fmt-bin')
  await fs.mkdir(projDir, { recursive: true })
  await fs.mkdir(cacheDir, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })

  const argsLog = path.join(tmp, 'fmt-args.log')
  const fakeKpsewhich = path.join(binDir, 'kpsewhich')
  await fs.writeFile(fakeKpsewhich, '#!/bin/sh\necho /usr/share/texmf/mylatexformat.ltx\n', 'utf8')
  await fs.chmod(fakeKpsewhich, 0o755)

  const fakePdflatex = path.join(binDir, 'pdflatex')
  await fs.writeFile(
    fakePdflatex,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$@" >> ${JSON.stringify(argsLog)}`,
      'job=""',
      'out=""',
      'for a in "$@"; do',
      '  case "$a" in',
      '    -jobname=*) job="${a#-jobname=}" ;;',
      '    -output-directory=*) out="${a#-output-directory=}" ;;',
      '  esac',
      'done',
      'echo "fake fmt bytes" > "${out}/${job}.fmt"',
      'exit 0'
    ].join('\n'),
    'utf8'
  )
  await fs.chmod(fakePdflatex, 0o755)

  await fs.writeFile(path.join(projDir, 'macros.tex'), '\\newcommand{\\foo}{A}\n')
  await fs.writeFile(path.join(projDir, 'localpkg.sty'), '\\ProvidesPackage{localpkg}\n')
  const mainFile = path.join(projDir, '$(id).tex')
  const preambleText = [
    '\\documentclass{article}',
    '\\usepackage{localpkg}',
    '\\input{macros}',
    '\\begin{document}',
    'Hello',
    '\\end{document}'
  ].join('\n')
  await fs.writeFile(mainFile, preambleText)

  const cache = createPreambleCache()
  const first = await cache.prepare({
    root: mainFile,
    engine: 'pdflatex',
    tools: { pdflatex: fakePdflatex, kpsewhich: fakeKpsewhich },
    env: process.env,
    dir: projDir,
    outDir: cacheDir,
    text: preambleText,
    shellEscape: false
  })
  assert.ok(first)
  assert.match(first.name, /^ltxfmt-[0-9a-f]{16}$/)
  assert.equal(first.name.includes('$('), false)
  assert.equal(first.name.includes('fmt-proj'), false)

  const recordedFirst = (await fs.readFile(argsLog, 'utf8')).trim().split('\n')
  assert.ok(recordedFirst.includes('-no-shell-escape'))
  assert.ok(recordedFirst.includes('--'))

  // Corrupt cached .fmt to 0 bytes -> memory cache hit MUST detect empty file and rebuild!
  const fmtPath = path.join(first.dir, `${first.name}.fmt`)
  await fs.writeFile(fmtPath, '')
  const rebuilt = await cache.prepare({
    root: mainFile,
    engine: 'pdflatex',
    tools: { pdflatex: fakePdflatex, kpsewhich: fakeKpsewhich },
    env: process.env,
    dir: projDir,
    outDir: cacheDir,
    text: preambleText,
    shellEscape: false
  })
  assert.equal(rebuilt?.name, first.name)
  const rebuiltSt = await fs.stat(fmtPath)
  assert.ok(rebuiltSt.size > 0)

  // Updating transitive local dependency changes opaque jobname
  await fs.writeFile(path.join(projDir, 'localpkg.sty'), '\\ProvidesPackage{localpkg}\\def\\bar{2}\n')
  const afterDepChange = await cache.prepare({
    root: mainFile,
    engine: 'pdflatex',
    tools: { pdflatex: fakePdflatex, kpsewhich: fakeKpsewhich },
    env: process.env,
    dir: projDir,
    outDir: cacheDir,
    text: preambleText,
    shellEscape: false
  })
  assert.ok(afterDepChange)
  assert.notEqual(afterDepChange.name, first.name)

  // shellEscape flip changes opaque jobname too
  const withShell = await cache.prepare({
    root: mainFile,
    engine: 'pdflatex',
    tools: { pdflatex: fakePdflatex, kpsewhich: fakeKpsewhich },
    env: process.env,
    dir: projDir,
    outDir: cacheDir,
    text: preambleText,
    shellEscape: true
  })
  assert.ok(withShell)
  assert.notEqual(withShell.name, afterDepChange.name)
})

test('compileDocument honors pre-aborted AbortSignal and aborts active TeX child process cleanly', async () => {
  const projDir = path.join(tmp, 'abort-proj')
  const cacheDir = path.join(tmp, 'abort-cache')
  const binDir = path.join(tmp, 'abort-bin')
  await fs.mkdir(projDir, { recursive: true })
  await fs.mkdir(cacheDir, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })

  const slowBin = path.join(binDir, 'pdflatex')
  await fs.writeFile(slowBin, '#!/bin/sh\nsleep 30\n')
  await fs.chmod(slowBin, 0o755)
  const mainFile = path.join(projDir, 'main.tex')
  await fs.writeFile(mainFile, '\\documentclass{article}\\begin{document}Hi\\end{document}\n')

  const preAborted = new AbortController()
  preAborted.abort()
  const preRes = await compileDocument({
    root: mainFile,
    engine: 'pdflatex',
    tools: { pdflatex: slowBin },
    tex: { kind: 'system', bin: binDir },
    searchDirs: [projDir],
    useLatexmk: false,
    outDir: cacheDir,
    shellEscape: false,
    signal: preAborted.signal
  })
  assert.equal(preRes.ok, false)
  assert.equal(preRes.produced, false)

  const controller = new AbortController()
  setTimeout(() => controller.abort(), 120)
  const t0 = Date.now()
  const abortRes = await compileDocument({
    root: mainFile,
    engine: 'pdflatex',
    tools: { pdflatex: slowBin },
    tex: { kind: 'system', bin: binDir },
    searchDirs: [projDir],
    useLatexmk: false,
    outDir: cacheDir,
    shellEscape: false,
    signal: controller.signal
  })
  assert.equal(abortRes.ok, false)
  assert.ok(Date.now() - t0 < 4000, 'Aborted process should terminate promptly via process group kill')
})

test('resolveRoot rejects % !TEX root and symlink escapes outside stopAt', async () => {
  const outer = path.join(tmp, 'outer-root')
  const ws = path.join(outer, 'paper')
  await fs.mkdir(path.join(ws, 'sections'), { recursive: true })
  await fs.writeFile(path.join(outer, 'outside-main.tex'), '\\documentclass{article}\\begin{document}\\end{document}\n')
  await fs.writeFile(
    path.join(ws, 'sections', 'sec1.tex'),
    '% !TEX root = ../../outside-main.tex\n\\section{One}\n'
  )
  await fs.symlink(path.join(outer, 'outside-main.tex'), path.join(ws, 'linked-main.tex'))
  await fs.writeFile(
    path.join(ws, 'sections', 'sec2.tex'),
    '% !TEX root = ../linked-main.tex\n\\section{Two}\n'
  )

  const sec1 = path.join(ws, 'sections', 'sec1.tex')
  const resolvedEscape = await resolveRoot(sec1, ws)
  assert.equal(resolvedEscape, sec1)

  const sec2 = path.join(ws, 'sections', 'sec2.tex')
  const resolvedSymlinkEscape = await resolveRoot(sec2, ws)
  assert.equal(resolvedSymlinkEscape, sec2)
})

test('syncForwardBufferBatch enforces 64 MiB gunzipSync cap against gzip bombs', () => {
  const validPrefix = [
    'SyncTeX Version:1',
    'Input:1:/proj/main.tex',
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '{1',
    'h1,1:6578176,6578176:13156352,657817,131563',
    '}',
    ''
  ].join('\n')
  const pad = Buffer.alloc(65 * 1024 * 1024, 32)
  const oversized = Buffer.concat([Buffer.from(validPrefix, 'utf8'), pad, Buffer.from('\nPostamble:\nCount:1\n', 'utf8')])
  const gz = gzipSync(oversized)
  const hits = syncForwardBufferBatch(gz, '/proj', [{ file: 'main.tex', line: 1 }])
  assert.deepEqual(hits, [null], 'Over-64 MiB compressed synctex payload must be rejected cleanly')
})

test('compileDocument returns ok=true, produced=true, pdfUnchanged=true on no-op latexmk compile and produced=false when failed', async () => {
  const projDir = path.join(tmp, 'noop-proj')
  const outDir = path.join(tmp, 'noop-out')
  const binDir = path.join(tmp, 'noop-bin')
  await fs.mkdir(projDir, { recursive: true })
  await fs.mkdir(outDir, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })

  const failFlag = path.join(tmp, 'local-latexmk-fail.flag')
  const fakePdflatex = path.join(binDir, 'pdflatex')
  await fs.writeFile(fakePdflatex, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const fakeLatexmk = path.join(binDir, 'latexmk')
  await fs.writeFile(
    fakeLatexmk,
    [
      '#!/bin/sh',
      `if [ -f ${JSON.stringify(failFlag)} ]; then`,
      `  printf "./main.tex:3: Undefined control sequence.\\nl.3 \\\\bad\\n" > ${JSON.stringify(path.join(outDir, 'main.log'))}`,
      '  exit 1',
      'fi',
      `if [ -f ${JSON.stringify(path.join(outDir, 'main.pdf'))} ]; then`,
      `  echo "Latexmk: All targets are up-to-date" > ${JSON.stringify(path.join(outDir, 'main.log'))}`,
      '  exit 0',
      'fi',
      `printf "%%PDF-1.4\\nv1\\n" > ${JSON.stringify(path.join(outDir, 'main.pdf'))}`,
      `echo "Output written on main.pdf." > ${JSON.stringify(path.join(outDir, 'main.log'))}`,
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  const mainFile = path.join(projDir, 'main.tex')
  await fs.writeFile(mainFile, '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n')
  const tools = { pdflatex: fakePdflatex, latexmk: fakeLatexmk }

  const first = await compileDocument({
    root: mainFile,
    engine: 'pdflatex',
    tools,
    tex: { kind: 'system', bin: binDir },
    searchDirs: [projDir],
    useLatexmk: true,
    outDir,
    shellEscape: false
  })
  assert.equal(first.ok, true)
  assert.equal(first.produced, true)
  assert.equal(first.pdfUnchanged, false)

  const second = await compileDocument({
    root: mainFile,
    engine: 'pdflatex',
    tools,
    tex: { kind: 'system', bin: binDir },
    searchDirs: [projDir],
    useLatexmk: true,
    outDir,
    shellEscape: false
  })
  assert.equal(second.ok, true)
  assert.equal(second.produced, true)
  assert.equal(second.pdfUnchanged, true)

  // Failed compile with stale PDF on disk MUST report ok=false and produced=false
  await fs.writeFile(failFlag, '1')
  const failed = await compileDocument({
    root: mainFile,
    engine: 'pdflatex',
    tools,
    tex: { kind: 'system', bin: binDir },
    searchDirs: [projDir],
    useLatexmk: true,
    outDir,
    shellEscape: false
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.produced, false)
})

test('compileDocument manual BibTeX/Biber fingerprint covers recursive \\@input, .bst/.bbx edits, tool identity, and conservative fallback', async () => {
  const projDir = path.join(tmp, 'bibfp-proj')
  const outDir = path.join(tmp, 'bibfp-out')
  const binDir = path.join(tmp, 'bibfp-bin')
  await fs.mkdir(path.join(outDir, 'sections'), { recursive: true })
  await fs.mkdir(projDir, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })

  const citeFile = path.join(tmp, 'bibfp-cite.txt')
  await fs.writeFile(citeFile, 'c1')
  const missingChildFlag = path.join(tmp, 'bibfp-missing-child.flag')

  const fakePdflatex = path.join(binDir, 'pdflatex')
  await fs.writeFile(
    fakePdflatex,
    [
      '#!/bin/sh',
      `cite=$(cat ${JSON.stringify(citeFile)})`,
      `if [ -f ${JSON.stringify(missingChildFlag)} ]; then`,
      `  printf '%s\\n' '\\relax' '\\bibdata{refs}' '\\@input{sections/missing.aux}' > ${JSON.stringify(path.join(outDir, 'main.aux'))}`,
      'else',
      `  printf '%s\\n' '\\relax' '\\@input{sections/ch1.aux}' > ${JSON.stringify(path.join(outDir, 'main.aux'))}`,
      `  printf '%s\\n' '\\bibdata{refs}' "\\citation{$cite}" '\\bibstyle{mybst}' > ${JSON.stringify(path.join(outDir, 'sections', 'ch1.aux'))}`,
      'fi',
      `echo "Output written on main.pdf." > ${JSON.stringify(path.join(outDir, 'main.log'))}`,
      `printf "%%PDF-1.4\\n1\\n" > ${JSON.stringify(path.join(outDir, 'main.pdf'))}`,
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  const bibScript = '#!/bin/sh\necho "bbl" > main.bbl\nexit 0\n'
  const fakeBibtexA = path.join(binDir, 'bibtex')
  const fakeBibtexB = path.join(binDir, 'bibtex-alt')
  await fs.writeFile(fakeBibtexA, bibScript, { mode: 0o755 })
  await fs.writeFile(fakeBibtexB, bibScript, { mode: 0o755 })

  const mainFile = path.join(projDir, 'main.tex')
  await fs.writeFile(mainFile, '\\documentclass{article}\n\\begin{document}\n\\cite{c1}\n\\end{document}\n')
  await fs.writeFile(path.join(projDir, 'refs.bib'), '@article{c1, title={One}}\n')
  await fs.writeFile(path.join(projDir, 'mybst.bst'), '% bst v1\n')

  const runManual = (bibtexCmd: string) =>
    compileDocument({
      root: mainFile,
      engine: 'pdflatex',
      tools: { pdflatex: fakePdflatex, bibtex: bibtexCmd },
      tex: { kind: 'system', bin: binDir },
      searchDirs: [projDir],
      useLatexmk: false,
      outDir,
      shellEscape: false
    })

  // 1. Initial run executes bibtex
  const r1 = await runManual(fakeBibtexA)
  assert.equal(r1.steps.filter((s) => s.tool === 'bibtex').length, 1)

  // 2. Unchanged run skips bibtex
  const r2 = await runManual(fakeBibtexA)
  assert.equal(r2.steps.filter((s) => s.tool === 'bibtex').length, 0)

  // 3. Child .aux citation change triggers bibtex rerun
  await fs.writeFile(citeFile, 'c1,c2')
  const r3 = await runManual(fakeBibtexA)
  assert.equal(r3.steps.filter((s) => s.tool === 'bibtex').length, 1)

  // 4. .bst style edit triggers bibtex rerun
  await fs.writeFile(path.join(projDir, 'mybst.bst'), '% bst v2\n')
  const r4 = await runManual(fakeBibtexA)
  assert.equal(r4.steps.filter((s) => s.tool === 'bibtex').length, 1)

  // 5. Tool identity change triggers bibtex rerun
  const r5 = await runManual(fakeBibtexB)
  assert.equal(r5.steps.filter((s) => s.tool === 'bibtex').length, 1)

  // 6. Uncertain (missing child .aux) falls back conservatively and reruns bibtex every time
  await fs.writeFile(missingChildFlag, '1')
  const r6 = await runManual(fakeBibtexB)
  assert.equal(r6.steps.filter((s) => s.tool === 'bibtex').length, 1)
  const r7 = await runManual(fakeBibtexB)
  assert.equal(r7.steps.filter((s) => s.tool === 'bibtex').length, 1)

  // 7. Biber fingerprint tracks .bbx style edits and falls back conservatively on remote datasource
  const biberOut = path.join(tmp, 'biberfp-out')
  await fs.mkdir(biberOut, { recursive: true })
  const fakeBiber = path.join(binDir, 'biber')
  await fs.writeFile(fakeBiber, '#!/bin/sh\necho "bbl" > main.bbl\nexit 0\n', { mode: 0o755 })
  const bcfPath = path.join(biberOut, 'main.bcf')
  await fs.writeFile(
    bcfPath,
    '<bcf:controlfile><bcf:bibstyle>mystyle</bcf:bibstyle><bcf:datasource type="file">refs.bib</bcf:datasource></bcf:controlfile>'
  )
  await fs.writeFile(path.join(projDir, 'mystyle.bbx'), '% bbx v1\n')
  const fakePdfForBiber = path.join(binDir, 'pdflatex-biber')
  await fs.writeFile(
    fakePdfForBiber,
    [
      '#!/bin/sh',
      `echo "Output written on main.pdf." > ${JSON.stringify(path.join(biberOut, 'main.log'))}`,
      `printf "%%PDF-1.4\\n1\\n" > ${JSON.stringify(path.join(biberOut, 'main.pdf'))}`,
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )
  const fakeKpseBiber = path.join(binDir, 'kpsewhich-biber')
  await fs.writeFile(fakeKpseBiber, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  const runBiber = (kpse: string | null = fakeKpseBiber) =>
    compileDocument({
      root: mainFile,
      engine: 'pdflatex',
      tools: { pdflatex: fakePdfForBiber, biber: fakeBiber, kpsewhich: kpse },
      tex: { kind: 'system', bin: binDir },
      searchDirs: [projDir],
      useLatexmk: false,
      outDir: biberOut,
      shellEscape: false
    })

  // Without kpsewhich, Biber conservatively reruns (cannot rule out texmf biber.conf/biblatex.cfg)
  assert.equal((await runBiber(null)).steps.filter((s) => s.tool === 'biber').length, 1)
  assert.equal((await runBiber(null)).steps.filter((s) => s.tool === 'biber').length, 1)
  // With kpsewhich returning exit 1 (not found), caches when unchanged and invalidates on .bbx edit
  assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 1)
  assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 0)
  await fs.writeFile(path.join(projDir, 'mystyle.bbx'), '% bbx v2\n')
  assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 1)
  await fs.writeFile(
    bcfPath,
    '<bcf:controlfile><bcf:datasource type="remote">https://example.org/a.bib</bcf:datasource></bcf:controlfile>'
  )
  assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 1)
  assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 1)
})

test('compileDocument normalizes cache outDir diagnostic paths while preserving in-workspace outDir paths', async () => {
  const projDir = path.join(tmp, 'diag-norm-proj')
  const cacheOut = path.join(tmp, 'Library', 'Caches', 'lumen-tex', 'abc', 'out')
  const wsOut = path.join(projDir, 'build')
  const binDir = path.join(tmp, 'diag-norm-bin')
  await fs.mkdir(projDir, { recursive: true })
  await fs.mkdir(cacheOut, { recursive: true })
  await fs.mkdir(wsOut, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })

  const mainFile = path.join(projDir, 'main.tex')
  await fs.writeFile(mainFile, '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n')

  const makePdfTool = (name: string, targetOut: string) => {
    const p = path.join(binDir, name)
    const logBody = [
      'This is pdfTeX',
      `(${path.join(targetOut, 'main.bbl')}`,
      `${path.join(targetOut, 'main.bbl')}:5: Undefined control sequence.`,
      'l.5 \\badmacro',
      ')'
    ].join('\n')
    return fs
      .writeFile(
        p,
        `#!/bin/sh\ncat <<'EOF' > ${JSON.stringify(path.join(targetOut, 'main.log'))}\n${logBody}\nEOF\nexit 1\n`,
        { mode: 0o755 }
      )
      .then(() => p)
  }

  const binCache = await makePdfTool('pdflatex-cache', cacheOut)
  const resCache = await compileDocument({
    root: mainFile,
    engine: 'pdflatex',
    tools: { pdflatex: binCache },
    tex: { kind: 'system', bin: binDir },
    searchDirs: [projDir],
    useLatexmk: false,
    outDir: cacheOut,
    shellEscape: false
  })
  const errCache = resCache.issues.find((i) => i.severity === 'error')
  assert.equal(errCache?.file, 'main.bbl')

  const binWs = await makePdfTool('pdflatex-ws', wsOut)
  const resWs = await compileDocument({
    root: mainFile,
    engine: 'pdflatex',
    tools: { pdflatex: binWs },
    tex: { kind: 'system', bin: binDir },
    searchDirs: [projDir],
    useLatexmk: false,
    outDir: wsOut,
    shellEscape: false
  })
  const errWs = resWs.issues.find((i) => i.severity === 'error')
  assert.equal(errWs?.file, 'build/main.bbl')
})

test('runProcessWithGroupKill handles win32 taskkill ENOENT asynchronously without unhandled error', async () => {
  const binDir = path.join(tmp, 'win32-kill-bin')
  await fs.mkdir(binDir, { recursive: true })
  const sleeper = path.join(binDir, 'sleeper.sh')
  await fs.writeFile(sleeper, '#!/bin/sh\nexec sleep 10\n', { mode: 0o755 })

  const origDesc = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
  try {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 80)
    const res = await runProcessWithGroupKill(sleeper, [], {
      cwd: binDir,
      env: process.env,
      signal: controller.signal,
      timeoutMs: 5000
    })
    assert.equal(res.aborted, true)
    // Allow microtask/event-loop turn for taskkill ENOENT error event to fire safely
    await new Promise((r) => setTimeout(r, 40))
  } finally {
    Object.defineProperty(process, 'platform', origDesc)
  }
})

test('compileDocument Round 3 regressions: preamble formatName forces latexmk -g, knownPdfSha256 detects stale viewer PDF, and unresolved required bib/bst conservatively reruns', async () => {
  // 1. Preamble \input dep change changes format.name -> metaKey changes -> latexmk gets -g
  const preDir = path.join(tmp, 'r3-pre-proj')
  const preOut = path.join(tmp, 'r3-pre-out')
  const preBin = path.join(tmp, 'r3-pre-bin')
  await fs.mkdir(preDir, { recursive: true })
  await fs.mkdir(preOut, { recursive: true })
  await fs.mkdir(preBin, { recursive: true })

  const lmkArgsLog = path.join(tmp, 'r3-lmk-args.log')
  const fakeKpse = path.join(preBin, 'kpsewhich')
  await fs.writeFile(fakeKpse, '#!/bin/sh\necho /usr/share/texmf/mylatexformat.ltx\n', { mode: 0o755 })
  const fakePdf = path.join(preBin, 'pdflatex')
  await fs.writeFile(
    fakePdf,
    [
      '#!/bin/sh',
      'job=""; out=""',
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
  const fakeLmk = path.join(preBin, 'latexmk')
  await fs.writeFile(
    fakeLmk,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${JSON.stringify(lmkArgsLog)}`,
      'has_g=0',
      'for a in "$@"; do [ "$a" = "-g" ] && has_g=1; done',
      `pdf=${JSON.stringify(path.join(preOut, 'main.pdf'))}`,
      `log=${JSON.stringify(path.join(preOut, 'main.log'))}`,
      `macros=${JSON.stringify(path.join(preDir, 'macros.tex'))}`,
      'if [ "$has_g" = "1" ] || [ ! -f "$pdf" ]; then',
      '  printf "%%PDF-1.4\\n%s\\n" "$(cat "$macros")" > "$pdf"',
      '  echo "Output written on main.pdf." > "$log"',
      'else',
      '  echo "Latexmk: All targets are up-to-date" > "$log"',
      'fi',
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  const preMain = path.join(preDir, 'main.tex')
  await fs.writeFile(path.join(preDir, 'macros.tex'), 'VONE\n')
  await fs.writeFile(
    preMain,
    '\\documentclass{article}\n\\input{macros}\n\\begin{document}\nHi\n\\end{document}\n'
  )
  const cache = createPreambleCache()
  const preTools = { pdflatex: fakePdf, latexmk: fakeLmk, kpsewhich: fakeKpse }

  const p1 = await compileDocument({
    root: preMain,
    engine: 'pdflatex',
    tools: preTools,
    tex: { kind: 'system', bin: preBin },
    searchDirs: [preDir],
    useLatexmk: true,
    outDir: preOut,
    shellEscape: false,
    preambleCache: cache
  })
  assert.equal(p1.ok, true)
  assert.match(p1.pdfBytes?.toString('utf8') ?? '', /VONE/)

  // Unchanged compile -> no -g, pdfUnchanged=true when knownPdfSha256 matches
  const p2 = await compileDocument({
    root: preMain,
    engine: 'pdflatex',
    tools: preTools,
    tex: { kind: 'system', bin: preBin },
    searchDirs: [preDir],
    useLatexmk: true,
    outDir: preOut,
    shellEscape: false,
    knownPdfSha256: p1.pdfSha256,
    preambleCache: cache
  })
  assert.equal(p2.ok, true)
  assert.equal(p2.produced, true)
  assert.equal(p2.pdfUnchanged, true)

  // Stale viewer holding PDF A (different sha) while disk has PDF B (no-op reuse) -> pdfUnchanged MUST be false!
  const pStale = await compileDocument({
    root: preMain,
    engine: 'pdflatex',
    tools: preTools,
    tex: { kind: 'system', bin: preBin },
    searchDirs: [preDir],
    useLatexmk: true,
    outDir: preOut,
    shellEscape: false,
    knownPdfSha256: '0'.repeat(64),
    preambleCache: cache
  })
  assert.equal(pStale.ok, true)
  assert.equal(pStale.produced, true)
  assert.equal(pStale.pdfUnchanged, false)
  assert.equal(pStale.pdfSha256, p1.pdfSha256)
  assert.match(pStale.pdfBytes?.toString('utf8') ?? '', /VONE/)

  // Null knownPdfSha256 (fresh viewer with existing disk PDF) -> pdfUnchanged MUST be false!
  const pNullKnown = await compileDocument({
    root: preMain,
    engine: 'pdflatex',
    tools: preTools,
    tex: { kind: 'system', bin: preBin },
    searchDirs: [preDir],
    useLatexmk: true,
    outDir: preOut,
    shellEscape: false,
    knownPdfSha256: null,
    preambleCache: cache
  })
  assert.equal(pNullKnown.ok, true)
  assert.equal(pNullKnown.produced, true)
  assert.equal(pNullKnown.pdfUnchanged, false)

  // Edit macros.tex -> preamble format.name changes -> metaKey changes -> latexmk receives -g -> PDF updates to VTWO!
  await fs.writeFile(path.join(preDir, 'macros.tex'), 'VTWO\n')
  const p3 = await compileDocument({
    root: preMain,
    engine: 'pdflatex',
    tools: preTools,
    tex: { kind: 'system', bin: preBin },
    searchDirs: [preDir],
    useLatexmk: true,
    outDir: preOut,
    shellEscape: false,
    knownPdfSha256: p1.pdfSha256,
    preambleCache: cache
  })
  assert.equal(p3.ok, true)
  assert.equal(p3.produced, true)
  assert.equal(p3.pdfUnchanged, false)
  assert.match(p3.pdfBytes?.toString('utf8') ?? '', /VTWO/)
  const lmkCalls = (await fs.readFile(lmkArgsLog, 'utf8')).trim().split('\n')
  assert.equal(lmkCalls[lmkCalls.length - 1].includes(' -g '), true)

  // 2. Unresolved required .bst/.bib outside project MUST NOT be cached as 'missing' (conservatively reruns bibtex)
  const unresDir = path.join(tmp, 'r3-unres-proj')
  const unresOut = path.join(tmp, 'r3-unres-out')
  const extTexmf = path.join(tmp, 'r3-ext-texmf')
  await fs.mkdir(unresDir, { recursive: true })
  await fs.mkdir(unresOut, { recursive: true })
  await fs.mkdir(extTexmf, { recursive: true })

  const unresPdf = path.join(preBin, 'pdflatex-unres')
  await fs.writeFile(
    unresPdf,
    [
      '#!/bin/sh',
      `printf '%s\\n' '\\relax' '\\bibdata{sharedrefs}' '\\citation{x1}' '\\bibstyle{extstyle}' > ${JSON.stringify(path.join(unresOut, 'main.aux'))}`,
      `echo "Output written on main.pdf." > ${JSON.stringify(path.join(unresOut, 'main.log'))}`,
      `printf "%%PDF-1.4\\n1\\n" > ${JSON.stringify(path.join(unresOut, 'main.pdf'))}`,
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )
  const unresBib = path.join(preBin, 'bibtex-unres')
  await fs.writeFile(unresBib, '#!/bin/sh\necho "bbl" > main.bbl\nexit 0\n', { mode: 0o755 })
  const unresMain = path.join(unresDir, 'main.tex')
  await fs.writeFile(unresMain, '\\documentclass{article}\\begin{document}\\cite{x1}\\end{document}\n')

  // Without kpsewhich (cannot resolve sharedrefs.bib or extstyle.bst) -> MUST rerun bibtex every time
  const u1 = await compileDocument({
    root: unresMain,
    engine: 'pdflatex',
    tools: { pdflatex: unresPdf, bibtex: unresBib },
    tex: { kind: 'system', bin: preBin },
    searchDirs: [unresDir],
    useLatexmk: false,
    outDir: unresOut,
    shellEscape: false
  })
  const u2 = await compileDocument({
    root: unresMain,
    engine: 'pdflatex',
    tools: { pdflatex: unresPdf, bibtex: unresBib },
    tex: { kind: 'system', bin: preBin },
    searchDirs: [unresDir],
    useLatexmk: false,
    outDir: unresOut,
    shellEscape: false
  })
  assert.equal(u1.steps.filter((s) => s.tool === 'bibtex').length, 1)
  assert.equal(u2.steps.filter((s) => s.tool === 'bibtex').length, 1)

  // With kpsewhich resolving shared external .bib and .bst -> caches when unchanged, invalidates when external .bib changes!
  await fs.writeFile(path.join(extTexmf, 'sharedrefs.bib'), '@article{x1, title={ExtV1}}\n')
  await fs.writeFile(path.join(extTexmf, 'extstyle.bst'), '% ext bst v1\n')
  const smartKpse = path.join(preBin, 'kpsewhich-smart')
  await fs.writeFile(
    smartKpse,
    [
      '#!/bin/sh',
      'name=""',
      'for a in "$@"; do name="$a"; done',
      `cand=${JSON.stringify(extTexmf)}/"$name"`,
      'if [ -f "$cand" ]; then echo "$cand"; exit 0; fi',
      'exit 1'
    ].join('\n'),
    { mode: 0o755 }
  )
  const k1 = await compileDocument({
    root: unresMain,
    engine: 'pdflatex',
    tools: { pdflatex: unresPdf, bibtex: unresBib, kpsewhich: smartKpse },
    tex: { kind: 'system', bin: preBin },
    searchDirs: [unresDir],
    useLatexmk: false,
    outDir: unresOut,
    shellEscape: false
  })
  const k2 = await compileDocument({
    root: unresMain,
    engine: 'pdflatex',
    tools: { pdflatex: unresPdf, bibtex: unresBib, kpsewhich: smartKpse },
    tex: { kind: 'system', bin: preBin },
    searchDirs: [unresDir],
    useLatexmk: false,
    outDir: unresOut,
    shellEscape: false
  })
  assert.equal(k1.steps.filter((s) => s.tool === 'bibtex').length, 1)
  assert.equal(k2.steps.filter((s) => s.tool === 'bibtex').length, 0)

  // Editing the shared external .bib in texmf MUST invalidate the fingerprint and rerun bibtex!
  await fs.writeFile(path.join(extTexmf, 'sharedrefs.bib'), '@article{x1, title={ExtV2}}\n')
  const k3 = await compileDocument({
    root: unresMain,
    engine: 'pdflatex',
    tools: { pdflatex: unresPdf, bibtex: unresBib, kpsewhich: smartKpse },
    tex: { kind: 'system', bin: preBin },
    searchDirs: [unresDir],
    useLatexmk: false,
    outDir: unresOut,
    shellEscape: false
  })
  assert.equal(k3.steps.filter((s) => s.tool === 'bibtex').length, 1)
})

test('compileDocument Round 4 regressions: effective Biber config discovery (outDir/.biber.conf, ~/Library/biber/biber.conf, kpsewhich) and L4-1 local overlayFiles metaKey', async () => {
  // 1. Effective Biber config edits outside searchRoots MUST invalidate manual Biber cache
  const projDir = path.join(tmp, 'r4-biber-proj')
  const outDir = path.join(tmp, 'r4-biber-out')
  const binDir = path.join(tmp, 'r4-biber-bin')
  const fakeHome = path.join(tmp, 'r4-biber-home')
  const kpseConfDir = path.join(tmp, 'r4-biber-texmf')
  await fs.mkdir(projDir, { recursive: true })
  await fs.mkdir(outDir, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })
  await fs.mkdir(path.join(fakeHome, 'Library', 'biber'), { recursive: true })
  await fs.mkdir(kpseConfDir, { recursive: true })

  const mainFile = path.join(projDir, 'main.tex')
  await fs.writeFile(mainFile, '\\documentclass{article}\\begin{document}\\cite{b1}\\end{document}\n')
  await fs.writeFile(path.join(projDir, 'refs.bib'), '@article{b1, title={BiberPaper}}\n')
  await fs.writeFile(path.join(projDir, 'mystyle.bbx'), '% bbx\n')
  await fs.writeFile(
    path.join(outDir, 'main.bcf'),
    '<bcf:controlfile><bcf:bibstyle>mystyle</bcf:bibstyle><bcf:datasource type="file">refs.bib</bcf:datasource></bcf:controlfile>'
  )

  const fakePdf = path.join(binDir, 'pdflatex')
  await fs.writeFile(
    fakePdf,
    [
      '#!/bin/sh',
      `echo "Output written on main.pdf." > ${JSON.stringify(path.join(outDir, 'main.log'))}`,
      `printf "%%PDF-1.4\\n1\\n" > ${JSON.stringify(path.join(outDir, 'main.pdf'))}`,
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )
  const fakeBiber = path.join(binDir, 'biber')
  await fs.writeFile(fakeBiber, '#!/bin/sh\necho "bbl" > main.bbl\nexit 0\n', { mode: 0o755 })
  const fakeKpse = path.join(binDir, 'kpsewhich')
  await fs.writeFile(
    fakeKpse,
    [
      '#!/bin/sh',
      'name=""',
      'for a in "$@"; do name="$a"; done',
      `cand=${JSON.stringify(kpseConfDir)}/"$name"`,
      'if [ -f "$cand" ]; then echo "$cand"; exit 0; fi',
      'exit 1'
    ].join('\n'),
    { mode: 0o755 }
  )

  const origHome = process.env.HOME
  process.env.HOME = fakeHome
  try {
    const runBiber = () =>
      compileDocument({
        root: mainFile,
        engine: 'pdflatex',
        tools: { pdflatex: fakePdf, biber: fakeBiber, kpsewhich: fakeKpse },
        tex: { kind: 'system', bin: binDir },
        searchDirs: [projDir],
        useLatexmk: false,
        outDir,
        shellEscape: false
      })

    assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 1)
    assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 0)

    // (a) macOS ~/Library/biber/biber.conf edit invalidates cache
    await fs.writeFile(path.join(fakeHome, 'Library', 'biber', 'biber.conf'), '<config><!-- v1 --></config>\n')
    assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 1)
    assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 0)
    await fs.writeFile(path.join(fakeHome, 'Library', 'biber', 'biber.conf'), '<config><!-- v2 --></config>\n')
    assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 1)

    // (b) Working-directory (outDir) .biber.conf edit invalidates cache
    await fs.writeFile(path.join(outDir, '.biber.conf'), '<config><!-- cwd v1 --></config>\n')
    assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 1)
    assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 0)

    // (c) kpsewhich-resolved biber.conf edit invalidates cache
    await fs.writeFile(path.join(kpseConfDir, 'biber.conf'), '<config><!-- texmf v1 --></config>\n')
    assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 1)
    assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 0)
    await fs.writeFile(path.join(kpseConfDir, 'biber.conf'), '<config><!-- texmf v2 --></config>\n')
    assert.equal((await runBiber()).steps.filter((s) => s.tool === 'biber').length, 1)
  } finally {
    if (origHome === undefined) delete process.env.HOME
    else process.env.HOME = origHome
  }

  // 2. L4-1: Local latexmk mode forces -g whenever overlayFiles path set changes (non-main \input / .bib overlay appears or disappears)
  const ovProj = path.join(tmp, 'r4-ov-proj')
  const ovOut = path.join(tmp, 'r4-ov-out')
  const ovDir = path.join(tmp, 'r4-ov-dir')
  await fs.mkdir(ovProj, { recursive: true })
  await fs.mkdir(ovOut, { recursive: true })
  await fs.mkdir(ovDir, { recursive: true })

  const ovMain = path.join(ovProj, 'main.tex')
  await fs.writeFile(ovMain, '\\documentclass{article}\\begin{document}\\input{ch1}\\end{document}\n')
  await fs.writeFile(path.join(ovProj, 'ch1.tex'), 'DISKONE\n')

  const ovLmkLog = path.join(tmp, 'r4-ov-lmk.log')
  const ovLmk = path.join(binDir, 'latexmk-ov')
  await fs.writeFile(
    ovLmk,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${JSON.stringify(ovLmkLog)}`,
      'has_g=0',
      'for a in "$@"; do [ "$a" = "-g" ] && has_g=1; done',
      `ovch=${JSON.stringify(path.join(ovDir, 'ch1.tex'))}`,
      `dkch=${JSON.stringify(path.join(ovProj, 'ch1.tex'))}`,
      `pdf=${JSON.stringify(path.join(ovOut, 'main.pdf'))}`,
      `log=${JSON.stringify(path.join(ovOut, 'main.log'))}`,
      'if [ "$has_g" = "1" ] || [ ! -f "$pdf" ]; then',
      '  if [ -f "$ovch" ]; then body=$(cat "$ovch"); else body=$(cat "$dkch"); fi',
      '  printf "%%PDF-1.4\\n%s\\n" "$body" > "$pdf"',
      '  echo "Output written on main.pdf." > "$log"',
      'else',
      '  echo "Latexmk: All targets are up-to-date" > "$log"',
      'fi',
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  const runOv = (overlayFiles?: string[]) =>
    compileDocument({
      root: ovMain,
      engine: 'pdflatex',
      tools: { pdflatex: fakePdf, latexmk: ovLmk },
      tex: { kind: 'system', bin: binDir },
      searchDirs: [ovProj],
      useLatexmk: true,
      outDir: ovOut,
      overlayDir: ovDir,
      overlayFiles,
      shellEscape: false
    })

  // Step 1: disk baseline
  const s1 = await runOv([])
  assert.match(s1.pdfBytes?.toString('utf8') ?? '', /DISKONE/)

  // Step 2: ch1.tex overlay appears -> overlayFiles changes -> latexmk receives -g -> renders OVONE!
  await fs.writeFile(path.join(ovDir, 'ch1.tex'), 'OVONE\n')
  const s2 = await runOv(['ch1.tex'])
  assert.match(s2.pdfBytes?.toString('utf8') ?? '', /OVONE/)

  // Step 3: ch1.tex overlay removed -> overlayFiles returns to [] -> latexmk receives -g -> renders DISKONE!
  await fs.rm(path.join(ovDir, 'ch1.tex'))
  const s3 = await runOv([])
  assert.match(s3.pdfBytes?.toString('utf8') ?? '', /DISKONE/)

  // Step 4: ch1.tex overlay appears again (with overlayFiles omitted, auto-scanned from overlayDir) -> renders OVTHREE!
  await fs.writeFile(path.join(ovDir, 'ch1.tex'), 'OVTHREE\n')
  const s4 = await runOv(undefined)
  assert.match(s4.pdfBytes?.toString('utf8') ?? '', /OVTHREE/)

  const lmkLines = (await fs.readFile(ovLmkLog, 'utf8')).trim().split('\n')
  assert.equal(lmkLines.length, 4)
  assert.equal(lmkLines[1].includes(' -g '), true)
  assert.equal(lmkLines[2].includes(' -g '), true)
  assert.equal(lmkLines[3].includes(' -g '), true)

  // 3. LocalTransport stages symlinked workDir when overlays exist so cwd reads overlaid ch1.tex AND refs.bib (L4-1)
  const ltProj = path.join(tmp, 'r4-lt-proj')
  const ltOut = path.join(tmp, 'r4-lt-out')
  const ltOv = path.join(tmp, 'r4-lt-ov')
  await fs.mkdir(ltProj, { recursive: true })
  await fs.writeFile(path.join(ltProj, 'main.tex'), '\\documentclass{article}\\begin{document}\\input{ch1}\\end{document}\n')
  await fs.writeFile(path.join(ltProj, 'ch1.tex'), 'LT_DISK_CH1\n')
  await fs.writeFile(path.join(ltProj, 'refs.bib'), 'LT_DISK_BIB\n')

  const ltLmk = path.join(binDir, 'latexmk-lt')
  await fs.writeFile(
    ltLmk,
    [
      '#!/bin/sh',
      'out="."',
      'for a in "$@"; do case "$a" in -outdir=*) out="${a#-outdir=}" ;; esac; done',
      'printf "%%PDF-1.4\\n%s|%s\\n" "$(cat ch1.tex)" "$(cat refs.bib)" > "${out}/main.pdf"',
      'echo "Output written on main.pdf." > "${out}/main.log"',
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )
  const lt = new LocalTransport({
    toolInfo: {
      tools: { pdflatex: fakePdf, latexmk: ltLmk },
      tex: { kind: 'system', bin: binDir },
      dirs: [binDir]
    }
  })
  const ltCtx = {
    workspace: null,
    root: path.join(ltProj, 'main.tex'),
    rootDir: ltProj,
    projectDir: ltProj,
    outDir: ltOut,
    overlayDir: ltOv
  }
  const l1 = await lt.compileDocument({
    ctx: ltCtx,
    engine: 'pdflatex',
    useLatexmk: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map(),
    outSetting: ''
  })
  assert.match(l1.pdfBytes?.toString('utf8') ?? '', /LT_DISK_CH1\|LT_DISK_BIB/)

  const l2 = await lt.compileDocument({
    ctx: ltCtx,
    engine: 'pdflatex',
    useLatexmk: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map([
      [path.join(ltProj, 'ch1.tex'), 'LT_OV_CH1\n'],
      [path.join(ltProj, 'refs.bib'), 'LT_OV_BIB\n']
    ]),
    outSetting: ''
  })
  assert.match(l2.pdfBytes?.toString('utf8') ?? '', /LT_OV_CH1\|LT_OV_BIB/)
  // Original project files on disk must stay untouched!
  assert.equal(await fs.readFile(path.join(ltProj, 'refs.bib'), 'utf8'), 'LT_DISK_BIB\n')

  const l3 = await lt.compileDocument({
    ctx: ltCtx,
    engine: 'pdflatex',
    useLatexmk: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map(),
    outSetting: ''
  })
  assert.match(l3.pdfBytes?.toString('utf8') ?? '', /LT_DISK_CH1\|LT_DISK_BIB/)
})

test('Round 5 regressions: unconditional -norc guards overlay-only latexmkrc, symlink failure uses copy fallback or fails explicitly, and workDir diagnostics/SyncTeX normalize to rootDir', async () => {
  const binDir = path.join(tmp, 'r5-bin')
  const projDir = path.join(tmp, 'r5-proj')
  const outDir = path.join(tmp, 'r5-out')
  const ovDir = path.join(tmp, 'r5-ov')
  await fs.mkdir(binDir, { recursive: true })
  await fs.mkdir(path.join(projDir, 'sub'), { recursive: true })

  await fs.writeFile(path.join(projDir, 'main.tex'), '\\documentclass{article}\\begin{document}\\input{ch1}\\end{document}\n')
  await fs.writeFile(path.join(projDir, 'ch1.tex'), 'R5_DISK_CH1\n')
  await fs.writeFile(path.join(projDir, 'refs.bib'), 'R5_DISK_BIB\n')
  await fs.writeFile(path.join(projDir, 'extra.tex'), 'R5_EXTRA\n')
  await fs.writeFile(path.join(projDir, 'sub', 'note.txt'), 'R5_SUB_NOTE\n')

  const fakePdf = path.join(binDir, 'pdflatex')
  await fs.writeFile(fakePdf, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

  const argsLog = path.join(tmp, 'r5-lmk-args.log')
  const fakeLmk = path.join(binDir, 'latexmk')
  await fs.writeFile(
    fakeLmk,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${JSON.stringify(argsLog)}`,
      'out="."',
      'for a in "$@"; do case "$a" in -outdir=*) out="${a#-outdir=}" ;; esac; done',
      'printf "%%PDF-1.4\\n%s|%s|%s|%s\\n" "$(cat ch1.tex)" "$(cat refs.bib)" "$(cat extra.tex)" "$(cat sub/note.txt)" > "${out}/main.pdf"',
      'echo "Output written on main.pdf." > "${out}/main.log"',
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  // 1. Overlay-only .latexmkrc (absent on disk) MUST still receive -norc when trustProjectLatexmkrc=false
  const rcArgsNoDisk = buildLatexmkArgs({
    engine: 'pdflatex',
    engineCommand: fakePdf,
    dir: projDir,
    outDir,
    file: 'main.tex',
    shellEscape: false,
    trustProjectLatexmkrc: false
  })
  assert.equal(rcArgsNoDisk.includes('-norc'), true)
  const rcArgsTrusted = buildLatexmkArgs({
    engine: 'pdflatex',
    engineCommand: fakePdf,
    dir: projDir,
    outDir,
    file: 'main.tex',
    shellEscape: false,
    trustProjectLatexmkrc: true
  })
  assert.equal(rcArgsTrusted.includes('-norc'), false)

  const ctx = {
    workspace: null,
    root: path.join(projDir, 'main.tex'),
    rootDir: projDir,
    projectDir: projDir,
    outDir,
    overlayDir: ovDir
  }
  const toolInfo = {
    tools: { pdflatex: fakePdf, latexmk: fakeLmk },
    tex: { kind: 'system' as const, bin: binDir },
    dirs: [binDir]
  }
  const ltNormal = new LocalTransport({ toolInfo })
  const rOverlayRc = await ltNormal.compileDocument({
    ctx,
    engine: 'pdflatex',
    useLatexmk: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map([[path.join(projDir, '.latexmkrc'), '$pdflatex = "echo should_not_run";\n']]),
    outSetting: ''
  })
  assert.equal(rOverlayRc.ok, true)
  const recordedRcArgs = (await fs.readFile(argsLog, 'utf8')).trim().split('\n')
  assert.equal(recordedRcArgs[recordedRcArgs.length - 1].split(/\s+/).includes('-norc'), true)

  // 2. Symlink failure (EPERM) falls back to copy-based staging and preserves overlay + untouched file semantics
  const epermSymlink = async () => {
    const err = new Error('operation not permitted') as NodeJS.ErrnoException
    err.code = 'EPERM'
    throw err
  }
  const ltCopyFallback = new LocalTransport({ toolInfo, symlinkFn: epermSymlink })
  const rCopy = await ltCopyFallback.compileDocument({
    ctx: { ...ctx, overlayDir: path.join(tmp, 'r5-ov-copy'), outDir: path.join(tmp, 'r5-out-copy') },
    engine: 'pdflatex',
    useLatexmk: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map([
      [path.join(projDir, 'ch1.tex'), 'R5_OV_CH1\n'],
      [path.join(projDir, 'refs.bib'), 'R5_OV_BIB\n']
    ]),
    outSetting: ''
  })
  assert.equal(rCopy.ok, true)
  assert.equal(rCopy.produced, true)
  assert.match(rCopy.pdfBytes?.toString('utf8') ?? '', /R5_OV_CH1\|R5_OV_BIB\|R5_EXTRA\|R5_SUB_NOTE/)
  assert.equal(await fs.readFile(path.join(projDir, 'refs.bib'), 'utf8'), 'R5_DISK_BIB\n')

  // 3. When symlink fails AND copy fallback cannot satisfy safety budget, compile MUST fail explicitly (never silently read stale disk files)
  const ltStageFail = new LocalTransport({ toolInfo, symlinkFn: epermSymlink, maxWorkCopyFiles: 0 })
  const rFail = await ltStageFail.compileDocument({
    ctx: { ...ctx, overlayDir: path.join(tmp, 'r5-ov-fail'), outDir: path.join(tmp, 'r5-out-fail') },
    engine: 'pdflatex',
    useLatexmk: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map([[path.join(projDir, 'ch1.tex'), 'R5_OV_CH1\n']]),
    outSetting: ''
  })
  assert.equal(rFail.ok, false)
  assert.equal(rFail.produced, false)
  assert.ok(rFail.issues.some((i) => i.severity === 'error' && /stage unsaved edits/i.test(i.message)))

  // 4. workDir diagnostic path normalization and SyncTeX mapInputs normalize staged workDir back to rootDir
  const workDir = path.join(tmp, 'r5-work-norm')
  const diagOut = path.join(tmp, 'r5-diag-out')
  await fs.mkdir(workDir, { recursive: true })
  await fs.mkdir(diagOut, { recursive: true })
  await fs.writeFile(path.join(workDir, 'main.tex'), '\\documentclass{article}\\begin{document}Hi\\end{document}\n')
  const errPdf = path.join(binDir, 'pdflatex-work-err')
  const errLog = [
    'This is pdfTeX',
    `(${path.join(workDir, 'ch1.tex')}`,
    `${path.join(workDir, 'ch1.tex')}:9: Undefined control sequence.`,
    'l.9 \\badcmd',
    ')'
  ].join('\n')
  await fs.writeFile(
    errPdf,
    `#!/bin/sh\ncat <<'EOF' > ${JSON.stringify(path.join(diagOut, 'main.log'))}\n${errLog}\nEOF\nexit 1\n`,
    { mode: 0o755 }
  )
  const rDiag = await compileDocument({
    root: path.join(projDir, 'main.tex'),
    engine: 'pdflatex',
    tools: { pdflatex: errPdf },
    tex: { kind: 'system', bin: binDir },
    searchDirs: [projDir],
    useLatexmk: false,
    outDir: diagOut,
    workDir,
    shellEscape: false
  })
  assert.equal(rDiag.issues.find((i) => i.severity === 'error')?.file, 'ch1.tex')

  const stRaw = [
    'SyncTeX Version:1',
    `Input:1:${path.join(workDir, 'ch1.tex')}`,
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '{1',
    'h1,9:6578176,6578176:13156352,657817,131563',
    '}',
    'Postamble:',
    'Count:1',
    ''
  ].join('\n')
  const stBuf = gzipSync(Buffer.from(stRaw, 'utf8'))
  const stAcc = createSynctexFromBuffer({ buffer: stBuf, rootDir: projDir, workDir, posix: false })
  const fwd = await stAcc.forward(path.join(projDir, 'ch1.tex'), 9)
  assert.equal(fwd?.page, 1)
  const inv = await stAcc.inverse(1, 120, 100)
  assert.equal(inv?.file, path.join(projDir, 'ch1.tex'))

  // 5. Canonical symlink containment & excluded-directory alias checks during copy fallback (Round 6)
  const symProj = path.join(tmp, 'r6-sym-proj')
  const symOutside = path.join(tmp, 'r6-outside')
  const symOutInside = path.join(symProj, 'build')
  const symOv = path.join(tmp, 'r6-sym-ov')
  await fs.mkdir(path.join(symProj, '.git'), { recursive: true })
  await fs.mkdir(symOutInside, { recursive: true })
  await fs.mkdir(symOutside, { recursive: true })
  await fs.writeFile(path.join(symProj, 'main.tex'), '\\documentclass{article}\\begin{document}\\input{ch1}\\end{document}\n')
  await fs.writeFile(path.join(symProj, 'ch1.tex'), 'R6_DISK_CH1\n')
  await fs.writeFile(path.join(symProj, 'refs.bib'), 'R6_DISK_BIB\n')
  await fs.writeFile(path.join(symProj, 'extra.tex'), 'R6_EXTRA\n')
  await fs.mkdir(path.join(symProj, 'sub'), { recursive: true })
  await fs.writeFile(path.join(symProj, 'sub', 'note.txt'), 'R6_NOTE\n')
  await fs.writeFile(path.join(symProj, '.git', 'secret-obj'), 'SHOULD_NOT_COPY\n')
  await fs.writeFile(path.join(symOutInside, 'artifact.bin'), 'SHOULD_NOT_COPY_OUT\n')
  await fs.writeFile(path.join(symOutside, 'external.tex'), 'OUTSIDE_DATA\n')
  await fs.symlink(path.join(symProj, '.git'), path.join(symProj, 'git-mirror'))
  await fs.symlink(symOutInside, path.join(symProj, 'out-alias'))
  await fs.symlink(symProj, path.join(symProj, 'self-loop'))

  // (a) Internal aliases to .git, in-project outDir, and self-loop MUST be skipped cleanly under EPERM copy fallback
  const rAlias = await ltCopyFallback.compileDocument({
    ctx: {
      workspace: null,
      root: path.join(symProj, 'main.tex'),
      rootDir: symProj,
      projectDir: symProj,
      outDir: symOutInside,
      overlayDir: symOv
    },
    engine: 'pdflatex',
    useLatexmk: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map([[path.join(symProj, 'ch1.tex'), 'R6_OV_CH1\n']]),
    outSetting: ''
  })
  assert.equal(rAlias.ok, true)
  assert.match(rAlias.pdfBytes?.toString('utf8') ?? '', /R6_OV_CH1\|R6_DISK_BIB\|R6_EXTRA\|R6_NOTE/)
  const aliasWorkDir = `${path.resolve(symOv)}-work`
  await assert.rejects(() => fs.stat(path.join(aliasWorkDir, 'git-mirror')))
  await assert.rejects(() => fs.stat(path.join(aliasWorkDir, 'out-alias')))
  await assert.rejects(() => fs.stat(path.join(aliasWorkDir, 'self-loop')))

  // (b) External directory symlink used as an overlay ancestor MUST be rejected explicitly (never read or copy external siblings)
  await fs.symlink(symOutside, path.join(symProj, 'linked-ext'))
  const rExtAnc = await ltCopyFallback.compileDocument({
    ctx: {
      workspace: null,
      root: path.join(symProj, 'main.tex'),
      rootDir: symProj,
      projectDir: symProj,
      outDir: symOutInside,
      overlayDir: path.join(tmp, 'r6-sym-ov-ext')
    },
    engine: 'pdflatex',
    useLatexmk: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map([[path.join(symProj, 'linked-ext', 'ch1.tex'), 'R6_EXT_OV\n']]),
    outSetting: ''
  })
  assert.equal(rExtAnc.ok, false)
  assert.equal(rExtAnc.produced, false)
  assert.ok(rExtAnc.issues.some((i) => i.severity === 'error' && /external or broken symlink directory/i.test(i.message)))
})

test('Milestone 2: preamble baseline preservation, biber/bibtex error propagation, and secondary .aux scan', async () => {
  const binDir = path.join(tmp, 'm2-comp-bin')
  await fs.mkdir(binDir, { recursive: true })

  // 1. Preamble format fallback preserves pre-build PDF baseline and returns result when plainErrors >= errors
  const fbProj = path.join(tmp, 'm2-fb-proj')
  const fbOut = path.join(tmp, 'm2-fb-out')
  await fs.mkdir(fbProj, { recursive: true })
  await fs.mkdir(fbOut, { recursive: true })
  const fbMain = path.join(fbProj, 'main.tex')
  await fs.writeFile(fbMain, '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n')
  const prePdf = Buffer.from('%PDF-1.4\nPRE_BUILD\n')
  await fs.writeFile(path.join(fbOut, 'main.pdf'), prePdf)
  const preSha = createHash('sha256').update(prePdf).digest('hex')

  const fakeKpse = path.join(binDir, 'kpsewhich-m2')
  await fs.writeFile(fakeKpse, '#!/bin/sh\necho /usr/share/texmf/mylatexformat.ltx\n', { mode: 0o755 })
  const fbPdfBin = path.join(binDir, 'pdflatex-fb')
  await fs.writeFile(
    fbPdfBin,
    [
      '#!/bin/sh',
      'is_ini=0; has_fmt=0; job=""; out=""',
      'for a in "$@"; do',
      '  case "$a" in',
      '    -ini) is_ini=1 ;;',
      '    -fmt=*) has_fmt=1 ;;',
      '    -jobname=*) job="${a#-jobname=}" ;;',
      '    -output-directory=*) out="${a#-output-directory=}" ;;',
      '  esac',
      'done',
      'if [ "$is_ini" = "1" ]; then echo "fmt" > "${out}/${job}.fmt"; exit 0; fi',
      `log=${JSON.stringify(path.join(fbOut, 'main.log'))}`,
      `pdf=${JSON.stringify(path.join(fbOut, 'main.pdf'))}`,
      'if [ "$has_fmt" = "1" ]; then',
      // Format run emits a broken partial PDF and 1 error
      '  printf "%%PDF-1.4\\nBROKEN_FMT\\n" > "$pdf"',
      '  printf "./main.tex:3: Format error.\\nl.3 \\\\bad\\n" > "$log"',
      '  exit 1',
      'fi',
      // Plain fallback succeeds and restores exact pre-build PDF bytes -> pdfUnchanged MUST be true against pre-build baseline!
      'printf "%%PDF-1.4\\nPRE_BUILD\\n" > "$pdf"',
      'echo "Output written on main.pdf." > "$log"',
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )
  const fbRes = await compileDocument({
    root: fbMain,
    engine: 'pdflatex',
    tools: { pdflatex: fbPdfBin, kpsewhich: fakeKpse },
    tex: { kind: 'system', bin: binDir },
    searchDirs: [fbProj],
    useLatexmk: false,
    outDir: fbOut,
    shellEscape: false,
    knownPdfSha256: preSha,
    preambleCache: createPreambleCache()
  })
  assert.equal(fbRes.ok, true)
  assert.equal(fbRes.usedPreamble, false)
  assert.equal(fbRes.pdfUnchanged, true, 'Fallback plain compile must compare against pre-build baseline, not failed format PDF')

  // When plainErrors >= errors, compileDocument must return original format result
  const bothFailProj = path.join(tmp, 'm2-bothfail-proj')
  const bothFailOut = path.join(tmp, 'm2-bothfail-out')
  await fs.mkdir(bothFailProj, { recursive: true })
  await fs.mkdir(bothFailOut, { recursive: true })
  const bothFailMain = path.join(bothFailProj, 'main.tex')
  await fs.writeFile(bothFailMain, '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n')
  const bothFailBin = path.join(binDir, 'pdflatex-bothfail')
  await fs.writeFile(
    bothFailBin,
    [
      '#!/bin/sh',
      'is_ini=0; has_fmt=0; job=""; out=""',
      'for a in "$@"; do',
      '  case "$a" in',
      '    -ini) is_ini=1 ;;',
      '    -fmt=*) has_fmt=1 ;;',
      '    -jobname=*) job="${a#-jobname=}" ;;',
      '    -output-directory=*) out="${a#-output-directory=}" ;;',
      '  esac',
      'done',
      'if [ "$is_ini" = "1" ]; then echo "fmt" > "${out}/${job}.fmt"; exit 0; fi',
      `log=${JSON.stringify(path.join(bothFailOut, 'main.log'))}`,
      'if [ "$has_fmt" = "1" ]; then',
      '  printf "./main.tex:3: One err.\\nl.3 \\\\a\\n" > "$log"',
      '  exit 1',
      'fi',
      'printf "./main.tex:3: One err.\\n./main.tex:4: Two err.\\n" > "$log"',
      'exit 1'
    ].join('\n'),
    { mode: 0o755 }
  )
  const bfRes = await compileDocument({
    root: bothFailMain,
    engine: 'pdflatex',
    tools: { pdflatex: bothFailBin, kpsewhich: fakeKpse },
    tex: { kind: 'system', bin: binDir },
    searchDirs: [bothFailProj],
    useLatexmk: false,
    outDir: bothFailOut,
    shellEscape: false,
    preambleCache: createPreambleCache()
  })
  assert.equal(bfRes.ok, false)
  assert.equal(bfRes.usedPreamble, true)

  // 2. biber non-zero exit fails build with severity: 'error' in both direct and latexmk modes
  const bibProj = path.join(tmp, 'm2-biber-proj')
  const bibOut = path.join(tmp, 'm2-biber-out')
  await fs.mkdir(bibProj, { recursive: true })
  await fs.mkdir(bibOut, { recursive: true })
  const bibMain = path.join(bibProj, 'main.tex')
  await fs.writeFile(bibMain, '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n')
  await fs.writeFile(path.join(bibOut, 'main.bcf'), '<bcf:controlfile></bcf:controlfile>')

  const okPdf = path.join(binDir, 'pdflatex-biber-err')
  await fs.writeFile(
    okPdf,
    [
      '#!/bin/sh',
      `echo "Output written on main.pdf." > ${JSON.stringify(path.join(bibOut, 'main.log'))}`,
      `printf "%%PDF-1.4\\n1\\n" > ${JSON.stringify(path.join(bibOut, 'main.pdf'))}`,
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )
  const failBiber = path.join(binDir, 'biber-fail')
  await fs.writeFile(
    failBiber,
    '#!/bin/sh\necho "biber: extracting arm64 binary with lipo failed (wstatus=256)" >&2\nexit 255\n',
    { mode: 0o755 }
  )
  const directBiberRes = await compileDocument({
    root: bibMain,
    engine: 'pdflatex',
    tools: { pdflatex: okPdf, biber: failBiber },
    tex: { kind: 'system', bin: binDir },
    searchDirs: [bibProj],
    useLatexmk: false,
    outDir: bibOut,
    shellEscape: false
  })
  assert.equal(directBiberRes.ok, false)
  assert.ok(directBiberRes.issues.some((i) => i.severity === 'error' && /biber failed/i.test(i.message) && /lipo failed/i.test(i.message)))

  const failLmk = path.join(binDir, 'latexmk-biber-fail')
  await fs.writeFile(
    failLmk,
    [
      '#!/bin/sh',
      `echo "Output written on main.pdf." > ${JSON.stringify(path.join(bibOut, 'main.log'))}`,
      `printf "%%PDF-1.4\\n1\\n" > ${JSON.stringify(path.join(bibOut, 'main.pdf'))}`,
      'echo "biber: extracting arm64 binary with lipo failed" >&2',
      'echo "Collected error summary (may duplicate other messages):"',
      'echo "  biber out/main: Could not open biber log file"',
      'exit 12'
    ].join('\n'),
    { mode: 0o755 }
  )
  const lmkBiberRes = await compileDocument({
    root: bibMain,
    engine: 'pdflatex',
    tools: { pdflatex: okPdf, latexmk: failLmk },
    tex: { kind: 'system', bin: binDir },
    searchDirs: [bibProj],
    useLatexmk: true,
    outDir: bibOut,
    shellEscape: false
  })
  assert.equal(lmkBiberRes.ok, false)
  assert.ok(lmkBiberRes.issues.some((i) => i.severity === 'error' && /biber/i.test(i.message)))

  // 3. Secondary .aux scan for bibunits (bu1.aux, bu2.aux) in non-latexmk mode
  const buProj = path.join(tmp, 'm2-bu-proj')
  const buOut = path.join(tmp, 'm2-bu-out')
  await fs.mkdir(buProj, { recursive: true })
  await fs.mkdir(buOut, { recursive: true })
  const buMain = path.join(buProj, 'main.tex')
  await fs.writeFile(buMain, '\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n')
  await fs.writeFile(path.join(buProj, 'refs.bib'), '@article{k1, title={One}}\n')
  const buCallsLog = path.join(tmp, 'm2-bu-calls.log')
  const buPdf = path.join(binDir, 'pdflatex-bu')
  await fs.writeFile(
    buPdf,
    [
      '#!/bin/sh',
      `printf '%s\\n' '\\relax' > ${JSON.stringify(path.join(buOut, 'main.aux'))}`,
      `printf '%s\\n' '\\bibdata{refs}' '\\citation{k1}' '\\bibstyle{plain}' > ${JSON.stringify(path.join(buOut, 'bu1.aux'))}`,
      `printf '%s\\n' '\\bibdata{refs}' '\\citation{k1}' '\\bibstyle{plain}' > ${JSON.stringify(path.join(buOut, 'bu2.aux'))}`,
      `echo "Output written on main.pdf." > ${JSON.stringify(path.join(buOut, 'main.log'))}`,
      `printf "%%PDF-1.4\\n1\\n" > ${JSON.stringify(path.join(buOut, 'main.pdf'))}`,
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )
  const buBib = path.join(binDir, 'bibtex-bu')
  await fs.writeFile(
    buBib,
    `#!/bin/sh\necho "$1" >> ${JSON.stringify(buCallsLog)}\necho "bbl" > "$1.bbl"\nexit 0\n`,
    { mode: 0o755 }
  )
  const buRes = await compileDocument({
    root: buMain,
    engine: 'pdflatex',
    tools: { pdflatex: buPdf, bibtex: buBib },
    tex: { kind: 'system', bin: binDir },
    searchDirs: [buProj],
    useLatexmk: false,
    outDir: buOut,
    shellEscape: false
  })
  assert.equal(buRes.ok, true)
  const calledTargets = (await fs.readFile(buCallsLog, 'utf8')).trim().split('\n').sort()
  assert.deepEqual(calledTargets, ['bu1', 'bu2'])
})

test('Milestone 2: discover.ts (luaotfload/directlua, hyphenated magic program, % !TEX root quotes/.tex/lexical preservation) & local.ts subfolder hierarchy', async () => {
  const discDir = path.join(tmp, 'm2-discover')
  await fs.mkdir(path.join(discDir, 'sections'), { recursive: true })

  // 1. Engine detection: luaotfload, luacode, \directlua -> lualatex; hyphenated -dev magic programs
  const luaPkgFile = path.join(discDir, 'lua1.tex')
  await fs.writeFile(luaPkgFile, '\\documentclass{article}\n\\usepackage{luaotfload}\n\\begin{document}Hi\\end{document}\n')
  assert.equal(await chooseEngine(luaPkgFile, 'auto'), 'lualatex')

  const directLuaFile = path.join(discDir, 'lua2.tex')
  await fs.writeFile(directLuaFile, '\\documentclass{article}\n\\begin{document}\\directlua{tex.print(1)}\\end{document}\n')
  assert.equal(await chooseEngine(directLuaFile, 'auto'), 'lualatex')

  const xeDevFile = path.join(discDir, 'xedev.tex')
  await fs.writeFile(xeDevFile, '% !TEX program = xelatex-dev\n\\documentclass{article}\n\\begin{document}Hi\\end{document}\n')
  assert.equal(await chooseEngine(xeDevFile, 'auto'), 'xelatex')

  const luaDevFile = path.join(discDir, 'luadev.tex')
  await fs.writeFile(luaDevFile, '% !TEX TS-program = lualatex-dev\n\\documentclass{article}\n\\begin{document}Hi\\end{document}\n')
  assert.equal(await chooseEngine(luaDevFile, 'auto'), 'lualatex')

  // 2. % !TEX root quote stripping + .tex fallback + symlinked workspace lexical path preservation
  const realRootWs = path.join(tmp, 'm2-real-ws')
  const symAliasWs = path.join(tmp, 'm2-symlink-ws')
  await fs.mkdir(path.join(realRootWs, 'sections'), { recursive: true })
  await fs.writeFile(path.join(realRootWs, 'main.tex'), '\\documentclass{article}\n\\begin{document}\\input{sections/sub}\\end{document}\n')
  await fs.writeFile(path.join(realRootWs, 'sections', 'sub.tex'), '% !TEX root = "../main"\n\\section{Sub}\n')
  await fs.symlink(realRootWs, symAliasWs)

  const viaAlias = path.join(symAliasWs, 'sections', 'sub.tex')
  // Standalone (stopAt undefined): MUST return lexical candidate under symAliasWs, NOT realRootWs
  assert.equal(await resolveRoot(viaAlias), path.join(symAliasWs, 'main.tex'))
  // With matching stopAt = symAliasWs: ALSO preserves lexical candidate
  assert.equal(await resolveRoot(viaAlias, symAliasWs), path.join(symAliasWs, 'main.tex'))

  // 3. LocalTransport subfolder root preserves projectDir hierarchy in workDir so \input{../shared/...} resolves live overlays
  //    AND syncOverlayDir handles symlinked rootDir via realpath fallback
  const subRepo = path.join(tmp, 'm2-subrepo')
  const subPaper = path.join(subRepo, 'paper')
  const subShared = path.join(subRepo, 'shared')
  const subOut = path.join(tmp, 'm2-subrepo-out')
  const subOv = path.join(tmp, 'm2-subrepo-ov')
  await fs.mkdir(subPaper, { recursive: true })
  await fs.mkdir(subShared, { recursive: true })
  await fs.writeFile(path.join(subPaper, 'main.tex'), '\\documentclass{article}\n\\begin{document}\\input{../shared/macros}\\end{document}\n')
  await fs.writeFile(path.join(subShared, 'macros.tex'), 'DISK_SHARED\n')

  const subBin = path.join(tmp, 'm2-subrepo-bin')
  await fs.mkdir(subBin, { recursive: true })
  const fakePdf = path.join(subBin, 'pdflatex')
  await fs.writeFile(fakePdf, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const fakeLmk = path.join(subBin, 'latexmk')
  await fs.writeFile(
    fakeLmk,
    [
      '#!/bin/sh',
      'out="."',
      'for a in "$@"; do case "$a" in -outdir=*) out="${a#-outdir=}" ;; esac; done',
      'printf "%%PDF-1.4\\n%s\\n" "$(cat ../shared/macros.tex)" > "${out}/main.pdf"',
      'echo "Output written on main.pdf." > "${out}/main.log"',
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  const ltSub = new LocalTransport({
    toolInfo: { tools: { pdflatex: fakePdf, latexmk: fakeLmk }, tex: { kind: 'system', bin: subBin }, dirs: [subBin] }
  })
  // Edit ONLY shared/macros.tex (even via symlinked path!) while rootDir is subRepo/paper
  const symSharedAlias = path.join(tmp, 'm2-sym-subrepo')
  await fs.symlink(subRepo, symSharedAlias)
  const subRes = await ltSub.compileDocument({
    ctx: {
      workspace: null,
      root: path.join(subPaper, 'main.tex'),
      rootDir: subPaper,
      projectDir: subRepo,
      outDir: subOut,
      overlayDir: subOv
    },
    engine: 'pdflatex',
    useLatexmk: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map([[path.join(symSharedAlias, 'shared', 'macros.tex'), 'LIVE_SHARED_OVERLAY\n']]),
    outSetting: ''
  })
  assert.equal(subRes.ok, true)
  assert.match(subRes.pdfBytes?.toString('utf8') ?? '', /LIVE_SHARED_OVERLAY/)
})

test('Milestone 2: Kpathsea-unsafe colon in texInputs, single-column SyncTeX tie-breaking, PdfDrawings failure eviction, and remote SVG sanitizeSvg', async () => {
  // 1. Colon (:) in project dir path works in compileDocument & compilePicture via workDir/temp symlink alias
  const colonDir = path.join(tmp, 'proj:with:colon')
  const colonOut = path.join(tmp, 'colon-out')
  const colonBin = path.join(tmp, 'colon-bin')
  await fs.mkdir(colonDir, { recursive: true })
  await fs.mkdir(colonOut, { recursive: true })
  await fs.mkdir(colonBin, { recursive: true })
  await fs.writeFile(path.join(colonDir, 'main.tex'), '\\documentclass{article}\n\\begin{document}Hi\\end{document}\n')
  const envLog = path.join(tmp, 'colon-texinputs.txt')
  const colonPdf = path.join(colonBin, 'pdflatex')
  await fs.writeFile(
    colonPdf,
    [
      '#!/bin/sh',
      `printf '%s' "$TEXINPUTS" > ${JSON.stringify(envLog)}`,
      `echo "Output written on main.pdf." > ${JSON.stringify(path.join(colonOut, 'main.log'))}`,
      `printf "%%PDF-1.4\\n1\\n" > ${JSON.stringify(path.join(colonOut, 'main.pdf'))}`,
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )
  const colonRes = await compileDocument({
    root: path.join(colonDir, 'main.tex'),
    engine: 'pdflatex',
    tools: { pdflatex: colonPdf },
    tex: { kind: 'system', bin: colonBin },
    searchDirs: [colonDir],
    useLatexmk: false,
    outDir: colonOut,
    shellEscape: false
  })
  assert.equal(colonRes.ok, true)
  const usedTexInputs = await fs.readFile(envLog, 'utf8')
  assert.equal(usedTexInputs.includes('proj:with:colon'), false, 'Raw colon directory must be aliased out of TEXINPUTS')
  assert.ok(usedTexInputs.includes('.lumen-texinputs') || usedTexInputs.includes('lumen-texinputs-'))

  // compilePicture also handles ':' in texInputs without crashing or stripping it
  const picBin = path.join(tmp, 'pic-colon-bin')
  await fs.mkdir(picBin, { recursive: true })
  const picTexInputsLog = path.join(tmp, 'pic-texinputs.txt')
  const picLatex = path.join(picBin, 'latex')
  await fs.writeFile(
    picLatex,
    `#!/bin/sh\nprintf '%s' "$TEXINPUTS" > ${JSON.stringify(picTexInputsLog)}\nexit 1\n`,
    { mode: 0o755 }
  )
  const picDvisvgm = path.join(picBin, 'dvisvgm')
  await fs.writeFile(picDvisvgm, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  await compilePicture({
    preamble: '\\documentclass{article}',
    snippet: '\\begin{tikzpicture}\\end{tikzpicture}',
    mode: 'block',
    engine: { engine: 'pdflatex', reason: 'default' },
    texInputs: [colonDir],
    tools: { distribution: 'TeX Live 2025', postscript: true, bin: { latex: picLatex, dvisvgm: picDvisvgm } }
  })
  const picTexInputs = await fs.readFile(picTexInputsLog, 'utf8')
  assert.ok(picTexInputs.includes('.lumen-in-0'), 'compilePicture must symlink-alias colon dir into TEXINPUTS')

  // 2. Single-column SyncTeX inverse tie-breaking prefers inner x/g node from child \input over outer wide wrapper
  const PT = 65781.76
  const sp = (v: number) => Math.round(v * PT)
  const stData = parseSynctex(
    [
      'SyncTeX Version:1',
      'Input:1:/proj/main.tex',
      'Input:2:/proj/sections/ch1.tex',
      'Output:pdf',
      'Magnification:1000',
      'Unit:1',
      'X Offset:0',
      'Y Offset:0',
      'Content:',
      '{1',
      // Outer full-width line hbox attributed to main.tex:6 (\end{document})
      `(1,6:${sp(72)},${sp(150)}:${sp(400)},${sp(8)},${sp(2)}`,
      // Inner x nodes from sections/ch1.tex:2 on the same line
      `x2,2:${sp(180)},${sp(150)}`,
      `x2,2:${sp(260)},${sp(150)}`,
      `x2,2:${sp(320)},${sp(150)}`,
      ')',
      '}',
      'Postamble:',
      'Count:4',
      ''
    ].join('\n')
  )
  stData.files = new Map([
    [1, '/proj/main.tex'],
    [2, '/proj/sections/ch1.tex']
  ])
  const invHit = inverseOnParsed(stData, 1, 250, 148)
  assert.equal(invHit?.file, '/proj/sections/ch1.tex')
  assert.equal(invHit?.line, 2)

  // 3. PdfDrawings.drawn evicts null / rejected entries so transient failures do not poison the cache
  let calls = 0
  const pdfDraw = new PdfDrawings(async () => ({
    distribution: 'TeX Live',
    postscript: true,
    bin: {}
  }))
  // When no converter is available, returns null and evicts entry from drawn map
  const nullRes = await pdfDraw.svg('/tmp/missing.pdf', { size: 100, mtimeMs: 1 })
  assert.equal(nullRes, null)
  assert.equal((pdfDraw as unknown as { drawn: Map<string, unknown> }).drawn.size, 0)

  // Rejected promise is also evicted from drawn map
  const failDraw = new PdfDrawings(async () => {
    calls += 1
    if (calls === 1) throw new Error('transient tool probe failure')
    return { distribution: 'TeX Live', postscript: true, bin: {} }
  })
  await assert.rejects(() => failDraw.svg('/tmp/retry.pdf', { size: 100, mtimeMs: 2 }), /transient/)
  assert.equal((failDraw as unknown as { drawn: Map<string, unknown> }).drawn.size, 0)
  const retryRes = await failDraw.svg('/tmp/retry.pdf', { size: 100, mtimeMs: 2 })
  assert.equal(retryRes, null)
  assert.equal(calls, 2)

  // 4. Remote SSH picture.render enforces sanitizeSvg() and rejects script-only payloads without caching
  const host = mockHost()
  let remoteSvgToReturn = '<svg viewBox="0 0 10 10" onload="alert(1)"><script>evil()</script><circle cx="5" cy="5" r="4"/></svg>'
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        registerPictures(orca, {
          resolveTarget: async () => ({
            projectDir: '/remote/proj',
            rootDir: '/remote/proj',
            hostKey: 'ssh:box',
            workspaceId: 'ws-pic',
            workspace: { id: 'ws-pic', name: 'pic', path: '/remote/proj', hostId: 'ssh:box', branch: null },
            transport: {
              kind: 'ssh',
              execHelper: async (op: string) => {
                if (op === 'render_picture') {
                  return {
                    status: 'drawn',
                    key: 'remote-k',
                    svg: remoteSvgToReturn,
                    svgFull: remoteSvgToReturn,
                    length: remoteSvgToReturn.length,
                    width: 10,
                    height: 10,
                    depth: 0,
                    fontSize: 10,
                    label: 'pdflatex',
                    notes: [],
                    wantsLua: false
                  }
                }
                return { status: 'failed' }
              }
            } as unknown as LocalTransport
          }),
          roots: new RootFinder(),
          toolchains: new ToolchainCache()
        })
      },
      deactivate() {}
    },
    { host }
  )
  try {
    const shaHex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')
    const preamble = '\\documentclass{article}'
    const snippet1 = '\\tikz\\draw (0,0) circle (1);'
    const res1 = (await worker.request('picture.render', {
      location: { root: '/remote/proj', dir: '', file: 'main.tex', workspaceId: 'ws-pic', hostId: 'ssh:box', isRemote: true },
      preamble: { sha256: shaHex(preamble), text: preamble },
      snippet: { sha256: shaHex(snippet1), text: snippet1 },
      mode: 'block',
      graphicsPath: [],
      force: true
    })) as { status: string; svg?: string }
    assert.equal(res1.status, 'drawn')
    assert.equal(res1.svg?.includes('<script'), false)
    assert.equal(res1.svg?.includes('onload'), false)
    assert.ok(res1.svg?.includes('<circle'))

    // Script-only / non-SVG payload must fail cleanly instead of caching/returning unsafe markup
    remoteSvgToReturn = '<script>alert(1)</script>'
    const snippet2 = '\\tikz\\draw (0,0) -- (1,1);'
    const res2 = (await worker.request('picture.render', {
      location: { root: '/remote/proj', dir: '', file: 'main.tex', workspaceId: 'ws-pic', hostId: 'ssh:box', isRemote: true },
      preamble: { sha256: shaHex(preamble), text: preamble },
      snippet: { sha256: shaHex(snippet2), text: snippet2 },
      mode: 'block',
      graphicsPath: [],
      force: true
    })) as { status: string }
    assert.equal(res2.status, 'failed')
  } finally {
    await worker.deactivate()
  }
})

test('Cycle 2 fixes: precompilePreamble=true resolves ../shared overlays and SyncTeX inverse ignores outlier k kerns', async () => {
  // 1. Subfolder root (paper/main.tex with \input{../shared/macros.tex}) + unsaved overlay on shared/macros.tex under precompilePreamble: true
  const subRepo = path.join(tmp, 'c2-subrepo')
  const subPaper = path.join(subRepo, 'paper')
  const subShared = path.join(subRepo, 'shared')
  const subOut = path.join(tmp, 'c2-subrepo-out')
  const subOv = path.join(tmp, 'c2-subrepo-ov')
  const subBin = path.join(tmp, 'c2-subrepo-bin')
  await fs.mkdir(subPaper, { recursive: true })
  await fs.mkdir(subShared, { recursive: true })
  await fs.mkdir(subOut, { recursive: true })
  await fs.mkdir(subBin, { recursive: true })

  await fs.writeFile(path.join(subShared, 'macros.tex'), '\\newcommand{\\myMacro}{DISK_OK}\n')
  await fs.writeFile(
    path.join(subPaper, 'main.tex'),
    '\\documentclass{article}\n\\input{../shared/macros.tex}\n\\begin{document}\n\\myMacro\n\\end{document}\n'
  )

  const fakeKpse = path.join(subBin, 'kpsewhich')
  await fs.writeFile(fakeKpse, '#!/bin/sh\necho /usr/share/texmf/mylatexformat.ltx\n', { mode: 0o755 })
  const fakePdf = path.join(subBin, 'pdflatex')
  await fs.writeFile(
    fakePdf,
    [
      '#!/bin/sh',
      'ini=0; has_fmt=0; fmt=""; job=""; out="."',
      'for a in "$@"; do',
      '  case "$a" in',
      '    -ini) ini=1 ;;',
      '    -fmt=*) has_fmt=1; fmt="${a#-fmt=}" ;;',
      '    -jobname=*) job="${a#-jobname=}" ;;',
      '    -output-directory=*) out="${a#-output-directory=}" ;;',
      '  esac',
      'done',
      'if [ "$ini" = "1" ]; then',
      '  if grep -q "BROKEN_OVERLAY" ../shared/macros.tex 2>/dev/null; then',
      '    echo "FMT_BROKEN" > "${out}/${job}.fmt"',
      '  else',
      '    echo "FMT_OK" > "${out}/${job}.fmt"',
      '  fi',
      '  exit 0',
      'fi',
      'if [ "$has_fmt" = "1" ] && grep -q "FMT_BROKEN" "${out}/${fmt}.fmt" 2>/dev/null; then',
      '  printf "./main.tex:4: Undefined control sequence.\\nl.4 \\\\brokenSharedMacro\\n" > "${out}/main.log"',
      '  exit 1',
      'fi',
      'if [ "$has_fmt" = "0" ] && grep -q "BROKEN_OVERLAY" ../shared/macros.tex 2>/dev/null; then',
      '  printf "./main.tex:4: Undefined control sequence.\\nl.4 \\\\brokenSharedMacro\\n" > "${out}/main.log"',
      '  exit 1',
      'fi',
      'printf "%%PDF-1.4\\n%s\\n" "$(cat ../shared/macros.tex)" > "${out}/main.pdf"',
      'echo "Output written on main.pdf." > "${out}/main.log"',
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  const lt = new LocalTransport({
    toolInfo: { tools: { pdflatex: fakePdf, kpsewhich: fakeKpse }, tex: { kind: 'system', bin: subBin }, dirs: [subBin] }
  })

  // First compile with disk macros.tex -> ok, caches .fmt
  const resDisk = await lt.compileDocument({
    ctx: {
      workspace: null,
      root: path.join(subPaper, 'main.tex'),
      rootDir: subPaper,
      projectDir: subRepo,
      outDir: subOut,
      overlayDir: subOv
    },
    engine: 'pdflatex',
    useLatexmk: false,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: true,
    overlays: new Map(),
    outSetting: ''
  })
  assert.equal(resDisk.ok, true)
  assert.equal(resDisk.usedPreamble, true)

  // Second compile with unsaved overlay on shared/macros.tex -> invalidates key and compiles live overlay via pdflatex -ini in workDir/paper
  const resOv = await lt.compileDocument({
    ctx: {
      workspace: null,
      root: path.join(subPaper, 'main.tex'),
      rootDir: subPaper,
      projectDir: subRepo,
      outDir: subOut,
      overlayDir: subOv
    },
    engine: 'pdflatex',
    useLatexmk: false,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: true,
    overlays: new Map([[path.join(subShared, 'macros.tex'), '\\newcommand{\\myMacro}{\\BROKEN_OVERLAY}\n']]),
    outSetting: ''
  })
  assert.equal(resOv.ok, false)
  assert.ok(resOv.issues.some((i) => i.severity === 'error' && /Undefined control sequence/.test(i.message)))

  // Step 3 (3-step multi-edit regression): updating shared/macros.tex overlay again to valid definition MUST invalidate stale .fmt and succeed
  const resFixed = await lt.compileDocument({
    ctx: {
      workspace: null,
      root: path.join(subPaper, 'main.tex'),
      rootDir: subPaper,
      projectDir: subRepo,
      outDir: subOut,
      overlayDir: subOv
    },
    engine: 'pdflatex',
    useLatexmk: false,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: true,
    overlays: new Map([[path.join(subShared, 'macros.tex'), '\\newcommand{\\myMacro}{FIXED_OVERLAY_V3}\n']]),
    outSetting: ''
  })
  assert.equal(resFixed.ok, true)
  assert.equal(resFixed.usedPreamble, true)
  assert.match(resFixed.pdfBytes?.toString('utf8') ?? '', /FIXED_OVERLAY_V3/)

  // 2. Single-column SyncTeX inverse ignores outlier wide `k` kern (x + w = 727.1bp) when computing wideThreshold
  const PT = 65781.76
  const sp = (v: number) => Math.round(v * PT)
  const stData = parseSynctex(
    [
      'SyncTeX Version:1',
      'Input:1:/proj/main.tex',
      'Input:2:/proj/sections/ch1.tex',
      'Output:pdf',
      'Magnification:1000',
      'Unit:1',
      'X Offset:0',
      'Y Offset:0',
      'Content:',
      '{1',
      // Wide `k` kern on section heading line: x + w = 727.1bp (must NOT inflate maxPageX!)
      `k1,1:${sp(200)},${sp(110)}:${sp(527.1)},0,0`,
      // Outer text-column line hbox (w = 343.7bp) attributed to main.tex:6 (\end{document})
      `(1,6:${sp(134)},${sp(180)}:${sp(343.7)},${sp(8)},${sp(2)}`,
      // Inner x nodes from sections/ch1.tex:2
      `x2,2:${sp(180)},${sp(180)}`,
      `x2,2:${sp(240)},${sp(180)}`,
      ')',
      '}',
      'Postamble:',
      'Count:4',
      ''
    ].join('\n')
  )
  stData.files = new Map([
    [1, '/proj/main.tex'],
    [2, '/proj/sections/ch1.tex']
  ])
  const invHit = inverseOnParsed(stData, 1, 190, 178)
  assert.equal(invHit?.file, '/proj/sections/ch1.tex')
  assert.equal(invHit?.line, 2)

  // 3. Real pdflatex probe (when installed): sections/ch1.tex (no trailing blank line) + paper/main.tex \input{../shared/macros.tex}
  const realTools = await detectTools()
  if (realTools.tools.pdflatex && realTools.tools.kpsewhich) {
    // 3a. Real SyncTeX probe: \section + \input{sections/ch1.tex} (no trailing blank line)
    const stProj = path.join(tmp, 'c2-real-synctex')
    const stOut = path.join(tmp, 'c2-real-synctex-out')
    await fs.mkdir(path.join(stProj, 'sections'), { recursive: true })
    await fs.mkdir(stOut, { recursive: true })
    await fs.writeFile(path.join(stProj, 'sections', 'ch1.tex'), 'First chapter line.\nSecond chapter target line.')
    await fs.writeFile(
      path.join(stProj, 'main.tex'),
      [
        '\\documentclass{article}',
        '\\begin{document}',
        '\\section{Intro}',
        '\\input{sections/ch1.tex}',
        'Closing line in main.',
        '\\end{document}'
      ].join('\n')
    )
    const realCompile = await compileDocument({
      root: path.join(stProj, 'main.tex'),
      engine: 'pdflatex',
      tools: realTools.tools,
      tex: realTools.tex,
      searchDirs: realTools.dirs,
      useLatexmk: false,
      outDir: stOut,
      shellEscape: false,
      preambleCache: createPreambleCache()
    })
    assert.equal(realCompile.ok, true)
    const synctex = createSynctex({
      synctexPath: path.join(stOut, 'main.synctex.gz'),
      rootDir: stProj
    })
    const fwd = await synctex.forward(path.join(stProj, 'sections', 'ch1.tex'), 2)
    assert.ok(fwd && fwd.boxes.length > 0, 'Expected forward SyncTeX hit on sections/ch1.tex:2')
    const box = fwd.boxes[0]
    const inv = await synctex.inverse(fwd.page, box.x + 10, box.y + box.h / 2)
    assert.equal(inv?.file, path.join(stProj, 'sections', 'ch1.tex'))
    assert.equal(inv?.line, 2)

    // 3b. Real pdflatex + precompilePreamble: true with subfolder root and shared/macros.tex overlay
    const realSub = path.join(tmp, 'c2-real-sub')
    const realSubPaper = path.join(realSub, 'paper')
    const realSubShared = path.join(realSub, 'shared')
    const realSubOut = path.join(tmp, 'c2-real-sub-out')
    const realSubOv = path.join(tmp, 'c2-real-sub-ov')
    await fs.mkdir(realSubPaper, { recursive: true })
    await fs.mkdir(realSubShared, { recursive: true })
    await fs.mkdir(realSubOut, { recursive: true })
    await fs.writeFile(path.join(realSubShared, 'macros.tex'), '\\newcommand{\\myMacro}{Hello}\n')
    await fs.writeFile(
      path.join(realSubPaper, 'main.tex'),
      '\\documentclass{article}\n\\input{../shared/macros.tex}\n\\begin{document}\n\\myMacro\n\\end{document}\n'
    )
    const realLt = new LocalTransport({ toolInfo: realTools })
    const rDisk = await realLt.compileDocument({
      ctx: {
        workspace: null,
        root: path.join(realSubPaper, 'main.tex'),
        rootDir: realSubPaper,
        projectDir: realSub,
        outDir: realSubOut,
        overlayDir: realSubOv
      },
      engine: 'pdflatex',
      useLatexmk: false,
      shellEscape: false,
      trustProjectLatexmkrc: false,
      precompilePreamble: true,
      overlays: new Map(),
      outSetting: ''
    })
    assert.equal(rDisk.ok, true)

    const rOvBroken = await realLt.compileDocument({
      ctx: {
        workspace: null,
        root: path.join(realSubPaper, 'main.tex'),
        rootDir: realSubPaper,
        projectDir: realSub,
        outDir: realSubOut,
        overlayDir: realSubOv
      },
      engine: 'pdflatex',
      useLatexmk: false,
      shellEscape: false,
      trustProjectLatexmkrc: false,
      precompilePreamble: true,
      overlays: new Map([[path.join(realSubShared, 'macros.tex'), '\\newcommand{\\myMacro}{\\brokenSharedMacro}\n']]),
      outSetting: ''
    })
    assert.equal(rOvBroken.ok, false)
    assert.ok(rOvBroken.issues.some((i) => i.severity === 'error' && /Undefined control sequence/i.test(i.message)))
  }
})

test('R2 L3: unsaved -> content-identical save skips latexmk -g, while reverting overlay to older disk mtime invalidates and reflects disk', async () => {
  const l3Bin = path.join(tmp, 'l3-bin')
  const l3Proj = path.join(tmp, 'l3-proj')
  const l3Out = path.join(tmp, 'l3-out')
  const l3Ov = path.join(tmp, 'l3-ov')
  await fs.mkdir(l3Bin, { recursive: true })
  await fs.mkdir(l3Proj, { recursive: true })
  await fs.mkdir(l3Out, { recursive: true })

  const mainPath = path.join(l3Proj, 'main.tex')
  const ch1Path = path.join(l3Proj, 'ch1.tex')
  await fs.writeFile(mainPath, '\\documentclass{article}\\begin{document}\\input{ch1}\\end{document}\n')
  await fs.writeFile(ch1Path, 'DISK_ORIG\n')
  const olderDate = new Date(1_700_000_050_000)
  await fs.utimes(ch1Path, olderDate, olderDate)

  const fakePdf = path.join(l3Bin, 'pdflatex')
  await fs.writeFile(fakePdf, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

  const argsLog = path.join(tmp, 'l3-lmk-args.log')
  const fakeLmk = path.join(l3Bin, 'latexmk')
  await fs.writeFile(
    fakeLmk,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${JSON.stringify(argsLog)}`,
      'out="."',
      'for a in "$@"; do case "$a" in -outdir=*) out="${a#-outdir=}" ;; esac; done',
      'printf "%%PDF-1.4\\n%s\\n" "$(cat ch1.tex)" > "${out}/main.pdf"',
      'echo "Output written on main.pdf." > "${out}/main.log"',
      `printf 'PWD %s\\nINPUT %s/ch1.tex\\n' "$PWD" "$PWD" > "\${out}/main.fls"`,
      `printf '# Fdb version 4\\n["pdflatex"] 1700000100 "main.tex" "%s/main.pdf" "main" 1700000100 0\\n  "%s/ch1.tex" 1700000100 10 000 ""\\n' "$out" "$PWD" > "\${out}/main.fdb_latexmk"`,
      'exit 0'
    ].join('\n'),
    { mode: 0o755 }
  )

  const lt = new LocalTransport({
    toolInfo: {
      tools: { pdflatex: fakePdf, latexmk: fakeLmk },
      tex: { kind: 'system', bin: l3Bin },
      dirs: [l3Bin]
    }
  })
  const ctx = {
    workspace: null,
    root: mainPath,
    rootDir: l3Proj,
    projectDir: l3Proj,
    outDir: l3Out,
    overlayDir: l3Ov
  }

  // 1. Initial disk compile
  const r0 = await lt.compileDocument({
    ctx,
    engine: 'pdflatex',
    useLatexmk: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map(),
    outSetting: ''
  })
  assert.equal(r0.ok, true)
  assert.match(r0.pdfBytes?.toString('utf8') ?? '', /DISK_ORIG/)

  // 2. Unsaved edit -> compile -> content-identical save -> MUST NOT pass -g and MUST normalize .fdb_latexmk/.fls!
  const editedContent = 'UNSAVED_SAVED_SAME\n'
  const r1 = await lt.compileDocument({
    ctx,
    engine: 'pdflatex',
    useLatexmk: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map([[ch1Path, editedContent]]),
    outSetting: ''
  })
  assert.equal(r1.ok, true)
  assert.match(r1.pdfBytes?.toString('utf8') ?? '', /UNSAVED_SAVED_SAME/)

  // Save exact same bytes to disk and clear overlays
  await fs.writeFile(ch1Path, editedContent)
  const r2 = await lt.compileDocument({
    ctx,
    engine: 'pdflatex',
    useLatexmk: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map(),
    outSetting: ''
  })
  assert.equal(r2.ok, true)
  const linesAfterSave = (await fs.readFile(argsLog, 'utf8')).trim().split('\n')
  const saveArgs = linesAfterSave[linesAfterSave.length - 1]
  assert.equal(saveArgs.includes(' -g '), false, `Content-identical save must NOT pass -g: ${saveArgs}`)

  // 3. Unsaved edit at newer mtime -> revert/discard overlay back to older disk mtime -> MUST trigger -g and reflect reverted content!
  await fs.utimes(ch1Path, olderDate, olderDate)
  await fs.writeFile(ch1Path, 'DISK_OLDER_REVERT_TARGET\n')
  await fs.utimes(ch1Path, olderDate, olderDate)

  const r3 = await lt.compileDocument({
    ctx,
    engine: 'pdflatex',
    useLatexmk: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map([[ch1Path, 'TEMP_UNSAVED_TO_DISCARD\n']]),
    outSetting: ''
  })
  assert.equal(r3.ok, true)
  assert.match(r3.pdfBytes?.toString('utf8') ?? '', /TEMP_UNSAVED_TO_DISCARD/)

  // Discard overlay: disk file still has older mtime (t=1700000050) and DISK_OLDER_REVERT_TARGET
  const r4 = await lt.compileDocument({
    ctx,
    engine: 'pdflatex',
    useLatexmk: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map(),
    outSetting: ''
  })
  assert.equal(r4.ok, true)
  assert.match(r4.pdfBytes?.toString('utf8') ?? '', /DISK_OLDER_REVERT_TARGET/)
  const linesAfterRevert = (await fs.readFile(argsLog, 'utf8')).trim().split('\n')
  const revertArgs = linesAfterRevert[linesAfterRevert.length - 1]
  assert.equal(revertArgs.includes(' -g '), true, `Overlay revert to older disk mtime must pass -g: ${revertArgs}`)

  // 4. Also verify real latexmk (when installed) skips re-running pdflatex on unsaved -> content-identical save and reflects revert
  const realTools = await detectTools()
  if (realTools.tools.pdflatex && realTools.tools.latexmk) {
    const rtProj = path.join(tmp, 'l3-real-proj')
    const rtOut = path.join(tmp, 'l3-real-out')
    const rtOv = path.join(tmp, 'l3-real-ov')
    await fs.mkdir(rtProj, { recursive: true })
    await fs.writeFile(path.join(rtProj, 'main.tex'), '\\documentclass{article}\\begin{document}\\input{ch1}\\end{document}\n')
    const rtCh1 = path.join(rtProj, 'ch1.tex')
    await fs.writeFile(rtCh1, 'REAL DISK V1\n')
    await fs.utimes(rtCh1, olderDate, olderDate)

    const rtLt = new LocalTransport({ toolInfo: realTools })
    const rtCtx = { workspace: null, root: path.join(rtProj, 'main.tex'), rootDir: rtProj, projectDir: rtProj, outDir: rtOut, overlayDir: rtOv }

    const rr1 = await rtLt.compileDocument({
      ctx: rtCtx,
      engine: 'pdflatex',
      useLatexmk: true,
      shellEscape: false,
      trustProjectLatexmkrc: false,
      precompilePreamble: false,
      overlays: new Map([[rtCh1, 'REAL UNSAVED V2\n']]),
      outSetting: ''
    })
    assert.equal(rr1.ok, true)

    await fs.writeFile(rtCh1, 'REAL UNSAVED V2\n')
    const rr2 = await rtLt.compileDocument({
      ctx: rtCtx,
      engine: 'pdflatex',
      useLatexmk: true,
      shellEscape: false,
      trustProjectLatexmkrc: false,
      precompilePreamble: false,
      overlays: new Map(),
      outSetting: ''
    })
    assert.equal(rr2.ok, true)
    assert.equal(rr2.pdfUnchanged, true, 'Real latexmk content-identical save must reuse up-to-date PDF without -g')

    // Now revert disk to older mtime and ensure PDF updates!
    await fs.writeFile(rtCh1, 'REAL REVERTED V3\n')
    await fs.utimes(rtCh1, olderDate, olderDate)
    const rr3 = await rtLt.compileDocument({
      ctx: rtCtx,
      engine: 'pdflatex',
      useLatexmk: true,
      shellEscape: false,
      trustProjectLatexmkrc: false,
      precompilePreamble: false,
      overlays: new Map(),
      outSetting: ''
    })
    assert.equal(rr3.ok, true)
    assert.equal(rr3.pdfUnchanged, false)
  }
})

const OFF_ARG = /^-(pdflatex|xelatex|lualatex)=.* -no-shell-escape %O %S$/

test('with shell escape off the engine command is always passed, so a latexmkrc cannot turn it back on', () => {
  const args = (engine: 'pdflatex' | 'xelatex' | 'lualatex', shellEscape: boolean, trustProjectLatexmkrc = false) =>
    buildLatexmkArgs({ engine, engineCommand: `/tex/${engine}`, dir: '/p', outDir: '/o', file: 'main.tex', shellEscape, trustProjectLatexmkrc })
  for (const engine of ['pdflatex', 'xelatex', 'lualatex'] as const) {
    assert.equal(args(engine, false).filter((a) => OFF_ARG.test(a)).length, 1, engine)
    assert.equal(args(engine, true).some((a) => a.startsWith(`-${engine}=`)), false)
    assert.equal(args(engine, false, true).some((a) => a.startsWith(`-${engine}=`)), false)
  }
})

test('the SSH helper passes the engine command too', { skip: process.platform === 'win32' }, async () => {
  const bin = path.join(tmp, 'fake-bin')
  const ws = path.join(tmp, 'fake-ws')
  const argv = path.join(tmp, 'argv.txt')
  await fs.mkdir(bin, { recursive: true })
  await fs.mkdir(ws, { recursive: true })
  await fs.writeFile(path.join(ws, 'main.tex'), '\\documentclass{article}\n\\begin{document}x\\end{document}\n')
  for (const name of ['latexmk', 'pdflatex', 'xelatex', 'lualatex']) {
    const script = name === 'latexmk' ? `#!/bin/sh\nprintf '%s\\n' "$@" > '${argv}'\n` : '#!/bin/sh\nexit 1\n'
    await fs.writeFile(path.join(bin, name), script, { mode: 0o755 })
  }
  const helper = path.join(process.cwd(), 'worker', 'transport', 'remote-helper.py')
  for (const engine of ['pdflatex', 'xelatex', 'lualatex']) {
    for (const shellEscape of [false, true]) {
      const request = { op: 'compile', workspaceRoot: ws, mainTexRel: 'main.tex', engine, shellEscape, extraTexBinDir: bin, precompilePreamble: false, forceRebuild: true }
      const run = spawnSync('python3', ['-B', helper], { input: JSON.stringify(request), env: { ...process.env, HOME: path.join(tmp, 'fake-home') }, encoding: 'utf8' })
      assert.equal(JSON.parse(run.stdout).ok, true, run.stderr)
      const passed = (await fs.readFile(argv, 'utf8')).split('\n').filter((a) => OFF_ARG.test(a))
      assert.equal(passed.length, shellEscape ? 0 : 1, `${engine} ${shellEscape}`)
    }
  }
})
