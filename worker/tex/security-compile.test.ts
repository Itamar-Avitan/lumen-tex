import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { LocalTransport } from '../transport/local'
import { buildLatexmkArgs, compileDocument } from './compile'
import { resolveRoot } from './discover'
import {
  buildLatexmkEngineArg,
  createPreambleCache,
  formatJobName,
  quoteCmdArg,
  runProcessWithGroupKill,
  safeTexInputArg
} from './preamble'
import { createSynctexFromBuffer, syncForwardBufferBatch } from './synctex'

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
