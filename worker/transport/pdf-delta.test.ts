import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { LocalTransport } from './local'
import {
  buildPdfChunkIndex,
  chunkPdfBytes,
  encodePdfDelta,
  injectDraftGraphicx,
  reconstructPdfDelta
} from './pdf-delta'
import { SshTransport } from './ssh'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-pdf-delta-test-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

const HERE = path.dirname(fileURLToPath(import.meta.url))
const HELPER_PATH = path.join(HERE, 'remote-helper.py')

/** Builds a realistic multi-object synthetic PDF with deterministic pseudo-random embedded figure streams. */
function makeSyntheticFigurePdf(page1Text: string, figureCount = 8, figureBytes = 24 * 1024): Buffer {
  const objs: Buffer[] = []
  objs.push(Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'ascii'))
  objs.push(Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'ascii'))
  objs.push(
    Buffer.from(
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n',
      'ascii'
    )
  )
  const pageStream = `BT /F1 12 Tf 72 720 Td (${page1Text}) Tj ET\n`
  objs.push(
    Buffer.from(
      `4 0 obj\n<< /Length ${Buffer.byteLength(pageStream, 'utf8')} >>\nstream\n${pageStream}endstream\nendobj\n`,
      'utf8'
    )
  )
  for (let i = 0; i < figureCount; i += 1) {
    // Deterministic incompressible pseudo-random bytes per figure (simulates embedded PNG/JPEG/vector figure streams)
    const raw = Buffer.allocUnsafe(figureBytes)
    let state = (0x9e3779b9 ^ ((i + 1) * 0x45d9f3b)) >>> 0
    for (let j = 0; j < figureBytes; j += 4) {
      state = (Math.imul(state ^ (state >>> 15), 0x85ebca6b) + 0xc2b2ae35) >>> 0
      raw.writeUInt32LE(state, j)
    }
    const objId = 5 + i
    const header = Buffer.from(
      `${objId} 0 obj\n<< /Type /XObject /Subtype /Image /Length ${raw.length} >>\nstream\n`,
      'ascii'
    )
    const footer = Buffer.from('\nendstream\nendobj\n', 'ascii')
    objs.push(Buffer.concat([header, raw, footer]))
  }
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'ascii')]
  let offset = parts[0].length
  const offsets = [0]
  for (const obj of objs) {
    offsets.push(offset)
    parts.push(obj)
    offset += obj.length
  }
  let trailer = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objs.length; i += 1) {
    trailer += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  trailer += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${offset}\n%%EOF\n`
  parts.push(Buffer.from(trailer, 'ascii'))
  return Buffer.concat(parts)
}

test('chunkPdfBytes + encodePdfDelta + reconstructPdfDelta achieve shift-invariant figure reuse (including >64 KB figures) and exact SHA-256 round-trip', () => {
  // Include large 160 KB embedded figures (> MAX_CHUNK_BYTES = 64 KB) to verify shift-invariance on real high-res figures
  const pdfV1 = makeSyntheticFigurePdf('Synthetic draft page one baseline text.', 8, 160 * 1024)
  // Shifting byte offsets of every embedded figure by changing page 1 stream length
  const pdfV2 = makeSyntheticFigurePdf(
    'Synthetic draft page one edited text with extra words that shift every subsequent PDF object offset by dozens of bytes.',
    8,
    160 * 1024
  )
  const shaV2 = createHash('sha256').update(pdfV2).digest('hex')

  const idxV1 = buildPdfChunkIndex(pdfV1)
  const delta = encodePdfDelta(pdfV2, new Set(idxV1.chunkIds))
  assert.ok(delta, 'Expected compact PDF delta payload')

  const hitCount = delta.recipe.filter((step) => typeof step === 'string').length
  assert.ok(hitCount >= 20, `Expected shift-invariant hits across all >64 KB figure sub-chunks, got ${hitCount}`)
  const wireBytes = Buffer.byteLength(JSON.stringify(delta), 'utf8')
  assert.ok(
    wireBytes < pdfV2.length * 0.02,
    `Expected delta wire payload (${wireBytes} B) to be < 2% of full PDF (${pdfV2.length} B)`
  )

  const rebuilt = reconstructPdfDelta(delta, idxV1.chunks, shaV2)
  assert.ok(rebuilt, 'Expected delta reconstruction to succeed')
  assert.equal(Buffer.compare(rebuilt, pdfV2), 0, 'Reconstructed PDF must match V2 bit-for-bit')
})

test('reconstructPdfDelta rejects tampered SHA-256, missing chunks, invalid ranges, and corrupt zlib', () => {
  const pdfV1 = makeSyntheticFigurePdf('Alpha', 6, 16 * 1024)
  const pdfV2 = makeSyntheticFigurePdf('Alpha Beta Gamma Delta', 6, 16 * 1024)
  const idxV1 = buildPdfChunkIndex(pdfV1)
  const delta = encodePdfDelta(pdfV2, new Set(idxV1.chunkIds))
  assert.ok(delta)

  // 1. Wrong expected SHA-256
  assert.equal(reconstructPdfDelta(delta, idxV1.chunks, '0'.repeat(64)), null)

  // 2. Missing chunk in local cache
  const partialChunks = new Map(idxV1.chunks)
  const firstHit = delta.recipe.find((s): s is string => typeof s === 'string')!
  partialChunks.delete(firstHit)
  assert.equal(reconstructPdfDelta(delta, partialChunks, null), null)

  // 3. Out-of-bounds miss slice
  assert.equal(
    reconstructPdfDelta({ recipe: [[0, 9999999]], missZlibB64: delta.missZlibB64 }, idxV1.chunks, null),
    null
  )

  // 4. Corrupt zlib payload
  assert.equal(reconstructPdfDelta({ recipe: [[0, 4]], missZlibB64: 'not-valid-zlib!!!' }, idxV1.chunks, null), null)
})

test('injectDraftGraphicx preserves exact line numbers, skips comments, and is idempotent', () => {
  const src = [
    '% !TeX program = pdflatex',
    '% \\documentclass{draft-comment-should-be-ignored}',
    '\\documentclass[11pt]{article} % trailing comment',
    '\\usepackage{graphicx}',
    '\\begin{document}',
    'Hello world.',
    '\\end{document}'
  ].join('\n')

  const injected = injectDraftGraphicx(src)
  assert.equal(injected.split('\n').length, src.split('\n').length, 'Line count must not change')
  assert.equal(
    injected.split('\n')[1],
    '% \\documentclass{draft-comment-should-be-ignored}',
    'Commented \\documentclass must not be modified'
  )
  assert.equal(
    injected.split('\n')[2],
    '\\PassOptionsToPackage{draft}{graphicx}\\documentclass[11pt]{article} % trailing comment'
  )
  assert.equal(injectDraftGraphicx(injected), injected, 'injectDraftGraphicx must be idempotent')

  // CRLF preservation
  const crlf = '% header\r\n\\documentclass{article}\r\n\\begin{document}\r\nHi\r\n\\end{document}\r\n'
  const crlfInj = injectDraftGraphicx(crlf)
  assert.equal(crlfInj.split('\r\n').length, crlf.split('\r\n').length)
  assert.ok(crlfInj.includes('\\PassOptionsToPackage{draft}{graphicx}\\documentclass{article}'))
})

test('Python remote-helper.py CDC chunking, delta encoding, and draft injection match TypeScript bit-for-bit', async () => {
  const pdfV1 = makeSyntheticFigurePdf('Remote baseline text', 10, 24 * 1024)
  const pdfV2 = makeSyntheticFigurePdf('Remote edited text shifting object offsets by many bytes!', 10, 24 * 1024)
  const shaV2 = createHash('sha256').update(pdfV2).digest('hex')
  const idxV1 = buildPdfChunkIndex(pdfV1)

  const v1Path = path.join(tmp, 'py-v1.pdf')
  const v2Path = path.join(tmp, 'py-v2.pdf')
  await fs.writeFile(v1Path, pdfV1)
  await fs.writeFile(v2Path, pdfV2)

  const sampleTex = '% \\documentclass{fake}\n\\documentclass[10pt]{article}\n\\begin{document}\nHi\n\\end{document}\n'
  const pyCode = [
    'import importlib.util, json, sys',
    `spec = importlib.util.spec_from_file_location("remote_helper", ${JSON.stringify(HELPER_PATH)})`,
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    `v1 = open(${JSON.stringify(v1Path)}, "rb").read()`,
    `v2 = open(${JSON.stringify(v2Path)}, "rb").read()`,
    'chunks_v1 = [cid for cid, _ in mod._chunk_pdf_bytes(v1)]',
    `known = set(${JSON.stringify(idxV1.chunkIds)})`,
    'delta = mod._encode_pdf_delta(v2, known)',
    `draft = mod._inject_draft_graphicx(${JSON.stringify(sampleTex)})`,
    'print(json.dumps({"chunksV1": chunks_v1, "delta": delta, "draft": draft}))'
  ].join('\n')

  const rawOut = execFileSync('python3', ['-B', '-c', pyCode], { encoding: 'utf8' })
  const parsed = JSON.parse(rawOut) as {
    chunksV1: string[]
    delta: { recipe: Array<string | [number, number]>; missZlibB64: string } | null
    draft: string
  }

  // Exact chunk ID parity between TS and Python
  assert.deepEqual(parsed.chunksV1, chunkPdfBytes(pdfV1).map((c) => c.id))
  assert.ok(parsed.delta, 'Python _encode_pdf_delta should return a delta')

  // TS reconstructs Python's delta bit-for-bit with SHA-256 verification
  const rebuilt = reconstructPdfDelta(parsed.delta, idxV1.chunks, shaV2)
  assert.ok(rebuilt)
  assert.equal(Buffer.compare(rebuilt, pdfV2), 0)

  // Draft injection parity between TS and Python
  assert.equal(parsed.draft, injectDraftGraphicx(sampleTex))
})

test('LocalTransport fastPass bypasses latexmk when .aux exists and draftMode stages zero-line-shift injection', async () => {
  const projDir = path.join(tmp, 'fast-draft-proj')
  const outDir = path.join(tmp, 'fast-draft-out')
  const ovDir = path.join(tmp, 'fast-draft-ov')
  const binDir = path.join(tmp, 'fast-draft-bin')
  await fs.mkdir(projDir, { recursive: true })
  await fs.mkdir(binDir, { recursive: true })

  const invLog = path.join(tmp, 'fast-draft-inv.log')
  const stagedCopy = path.join(tmp, 'fast-draft-staged.tex')

  const makeStub = async (name: string) => {
    const p = path.join(binDir, name)
    await fs.writeFile(
      p,
      [
        '#!/usr/bin/env python3',
        'import os, pathlib, sys',
        `with open(${JSON.stringify(invLog)}, "a", encoding="utf-8") as f:`,
        `    f.write(${JSON.stringify(name)} + " " + " ".join(sys.argv[1:]) + "\\n")`,
        'out_dir = os.getcwd()',
        'for a in sys.argv[1:]:',
        '    if a.startswith("-output-directory="): out_dir = a.split("=", 1)[1]',
        '    elif a.startswith("-outdir="): out_dir = a.split("=", 1)[1]',
        'if os.path.isfile("main.tex"):',
        `    pathlib.Path(${JSON.stringify(stagedCopy)}).write_text(pathlib.Path("main.tex").read_text(encoding="utf-8"), encoding="utf-8")`,
        'op = pathlib.Path(out_dir)',
        'op.mkdir(parents=True, exist_ok=True)',
        'body = pathlib.Path("main.tex").read_text(encoding="utf-8") if os.path.isfile("main.tex") else ""',
        '(op / "main.pdf").write_bytes(("%PDF-1.4\\n% " + body[:120] + "\\n%%EOF\\n").encode("utf-8"))',
        '(op / "main.aux").write_text("\\\\relax\\n", encoding="utf-8")',
        '(op / "main.log").write_text("This is pdfTeX\\nOutput written on main.pdf (1 page).\\n", encoding="utf-8")',
        '(op / "main.fls").write_text("PWD " + os.getcwd() + "\\nINPUT main.tex\\n", encoding="utf-8")'
      ].join('\n'),
      'utf8'
    )
    await fs.chmod(p, 0o755)
    return p
  }

  const stubLatexmk = await makeStub('latexmk')
  const stubPdflatex = await makeStub('pdflatex')

  const mainPath = path.join(projDir, 'main.tex')
  const origTex = '\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\nHello.\n\\end{document}\n'
  await fs.writeFile(mainPath, origTex, 'utf8')

  const tx = new LocalTransport({
    toolInfo: {
      tools: {
        pdflatex: stubPdflatex,
        xelatex: null,
        lualatex: null,
        latexmk: stubLatexmk,
        bibtex: null,
        biber: null,
        kpsewhich: null
      },
      dirs: [binDir],
      tex: { kind: 'texlive' }
    }
  })
  const ctx = { workspace: null, root: mainPath, rootDir: projDir, projectDir: projDir, outDir, overlayDir: ovDir }

  // 1. Cold build with fastPass: true -> no .aux yet, MUST run latexmk
  const r1 = await tx.compileDocument({
    ctx,
    engine: 'pdflatex',
    useLatexmk: true,
    fastPass: true,
    draftMode: false,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map(),
    outSetting: ''
  })
  assert.equal(r1.ok, true)
  let logLines = (await fs.readFile(invLog, 'utf8')).trim().split('\n')
  assert.ok(logLines[logLines.length - 1].startsWith('latexmk '), `Cold build should use latexmk: ${logLines.at(-1)}`)

  // 2. Warm live edit with fastPass: true -> .aux exists, MUST bypass latexmk and call pdflatex directly!
  const r2 = await tx.compileDocument({
    ctx,
    engine: 'pdflatex',
    useLatexmk: true,
    fastPass: true,
    draftMode: false,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map([[mainPath, origTex.replace('Hello.', 'Hello live fast pass.')]]),
    outSetting: ''
  })
  assert.equal(r2.ok, true)
  logLines = (await fs.readFile(invLog, 'utf8')).trim().split('\n')
  assert.ok(logLines[logLines.length - 1].startsWith('pdflatex '), `Warm fastPass should invoke pdflatex directly: ${logLines.at(-1)}`)

  // 3. Toggle draftMode ON (fastPass: false) -> runs latexmk with -g AND injects \PassOptionsToPackage{draft}{graphicx} on line 1
  const r3 = await tx.compileDocument({
    ctx,
    engine: 'pdflatex',
    useLatexmk: true,
    fastPass: false,
    draftMode: true,
    shellEscape: false,
    trustProjectLatexmkrc: false,
    precompilePreamble: false,
    overlays: new Map(),
    outSetting: ''
  })
  assert.equal(r3.ok, true)
  logLines = (await fs.readFile(invLog, 'utf8')).trim().split('\n')
  assert.ok(logLines[logLines.length - 1].startsWith('latexmk ') && logLines[logLines.length - 1].includes(' -g '))
  const stagedTex = await fs.readFile(stagedCopy, 'utf8')
  assert.equal(stagedTex.split('\n').length, origTex.split('\n').length)
  assert.ok(stagedTex.startsWith('\\PassOptionsToPackage{draft}{graphicx}\\documentclass{article}\n'))
})

test('SshTransport uses CDC pdfDelta over remote-helper.py and falls back cleanly on SHA mismatch', async () => {
  const sshHome = path.join(tmp, 'ssh-delta-home')
  const sshBin = path.join(tmp, 'ssh-delta-bin')
  const sshWs = path.join(tmp, 'ssh-delta-ws')
  const sshCtrl = path.join(tmp, 'ssh-delta-ctrl')
  await fs.mkdir(sshHome, { recursive: true })
  await fs.mkdir(sshBin, { recursive: true })
  await fs.mkdir(sshWs, { recursive: true })
  await fs.mkdir(sshCtrl, { recursive: true })

  const mainPath = path.join(sshWs, 'main.tex')
  await fs.writeFile(mainPath, '\\documentclass{article}\n\\begin{document}\nV1\n\\end{document}\n', 'utf8')

  const pdfV1 = makeSyntheticFigurePdf('SSH baseline v1', 10, 24 * 1024)
  const pdfV2 = makeSyntheticFigurePdf('SSH edited v2 shifting every embedded figure object offset', 10, 24 * 1024)
  const pdfV1File = path.join(tmp, 'ssh-v1.pdf')
  const pdfV2File = path.join(tmp, 'ssh-v2.pdf')
  const activePdfPtr = path.join(tmp, 'ssh-active-pdf.txt')
  await fs.writeFile(pdfV1File, pdfV1)
  await fs.writeFile(pdfV2File, pdfV2)
  await fs.writeFile(activePdfPtr, pdfV1File, 'utf8')

  const fakePdflatex = path.join(sshBin, 'pdflatex')
  await fs.writeFile(
    fakePdflatex,
    [
      '#!/usr/bin/env python3',
      'import os, pathlib, sys',
      'out_dir = os.getcwd()',
      'for a in sys.argv[1:]:',
      '    if a.startswith("-output-directory="): out_dir = a.split("=", 1)[1]',
      '    elif a.startswith("-outdir="): out_dir = a.split("=", 1)[1]',
      'op = pathlib.Path(out_dir)',
      'op.mkdir(parents=True, exist_ok=True)',
      `src = pathlib.Path(${JSON.stringify(activePdfPtr)}).read_text(encoding="utf-8").strip()`,
      '(op / "main.pdf").write_bytes(pathlib.Path(src).read_bytes())',
      '(op / "main.aux").write_text("\\\\relax\\n", encoding="utf-8")',
      '(op / "main.log").write_text("This is pdfTeX\\nOutput written on main.pdf (1 page).\\n", encoding="utf-8")',
      '(op / "main.fls").write_text("PWD " + os.getcwd() + "\\nINPUT main.tex\\n", encoding="utf-8")'
    ].join('\n'),
    'utf8'
  )
  await fs.chmod(fakePdflatex, 0o755)

  const fakeSsh = path.join(tmp, 'fake-ssh-delta.py')
  await fs.writeFile(
    fakeSsh,
    [
      '#!/usr/bin/env python3',
      'import shlex, subprocess, sys',
      'args = sys.argv[1:]',
      'if "-O" in args: sys.exit(0)',
      'parts = shlex.split(args[-1])',
      'if len(parts) >= 3 and parts[0] == "python3" and parts[1] == "-c":',
      '    proc = subprocess.run(["python3", "-B", "-c", parts[2]], stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr, shell=False)',
      '    sys.exit(proc.returncode)',
      'sys.exit(2)'
    ].join('\n'),
    'utf8'
  )
  await fs.chmod(fakeSsh, 0o755)

  const helperSrc = await fs.readFile(HELPER_PATH, 'utf8')
  const ws = { id: 'ws-ssh-delta', name: 'ssh-delta', path: sshWs, hostId: 'ssh:delta', branch: null }
  const sshTx = new SshTransport({
    workspace: ws,
    settings: { texBinDir: sshBin },
    deps: {
      target: { id: 'delta-test', destination: 'delta-host', label: 'delta-test', fromSshConfig: true },
      sshBinary: fakeSsh,
      controlDir: sshCtrl,
      helperSrc,
      env: { HOME: sshHome, PATH: `${sshBin}:${process.env.PATH ?? ''}`, PYTHONDONTWRITEBYTECODE: '1' }
    }
  })
  const ctx = { workspace: ws, root: mainPath, rootDir: sshWs, projectDir: sshWs, outDir: '', overlayDir: path.join(tmp, 'ssh-ov') }

  try {
    // 1. First compile populates client-side CDC chunk cache
    const c1 = await sshTx.compileDocument({
      ctx,
      engine: 'pdflatex',
      useLatexmk: false,
      shellEscape: false,
      trustProjectLatexmkrc: false,
      precompilePreamble: false,
      overlays: new Map(),
      outSetting: ''
    })
    assert.equal(c1.ok, true)
    assert.ok(c1.pdfBytes)
    assert.equal(Buffer.compare(c1.pdfBytes, pdfV1), 0)

    // 2. Second compile switches remote output to V2 -> remote-helper.py sends pdfDelta, SshTransport reconstructs V2!
    await fs.writeFile(activePdfPtr, pdfV2File, 'utf8')
    const c2 = await sshTx.compileDocument({
      ctx,
      engine: 'pdflatex',
      useLatexmk: false,
      shellEscape: false,
      trustProjectLatexmkrc: false,
      precompilePreamble: false,
      overlays: new Map([[mainPath, '\\documentclass{article}\n\\begin{document}\nV2\n\\end{document}\n']]),
      outSetting: ''
    })
    assert.equal(c2.ok, true)
    assert.ok(c2.pdfBytes)
    assert.equal(Buffer.compare(c2.pdfBytes, pdfV2), 0, 'SSH delta-transferred PDF must match V2 bit-for-bit')
  } finally {
    sshTx.dispose()
  }
})
