import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { gzipSync } from 'node:zlib'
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
import { syncForwardBufferBatch } from './synctex'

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
  const runBiber = () =>
    compileDocument({
      root: mainFile,
      engine: 'pdflatex',
      tools: { pdflatex: fakePdfForBiber, biber: fakeBiber },
      tex: { kind: 'system', bin: binDir },
      searchDirs: [projDir],
      useLatexmk: false,
      outDir: biberOut,
      shellEscape: false
    })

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
