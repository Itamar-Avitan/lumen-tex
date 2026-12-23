#!/usr/bin/env node
// Reproducible Performance Benchmark Suite for Lumen TeX.
// Uses strictly synthetic fixtures in os.tmpdir() (cleaned up on exit) and zero user files/hosts.
import { build as esbuild } from 'esbuild'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(import.meta.url), '../..')

function parseArgs(argv) {
  let trials = 5
  let withBrowser = true
  let liveSsh = ''
  let jsonOut = false
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--trials' && argv[i + 1]) {
      trials = Math.max(5, Number.parseInt(argv[++i], 10) || 5)
    } else if (a === '--no-browser') {
      withBrowser = false
    } else if (a === '--with-browser') {
      withBrowser = true
    } else if (a === '--live-ssh' && argv[i + 1]) {
      liveSsh = argv[++i]
    } else if (a === '--json') {
      jsonOut = true
    }
  }
  return { trials, withBrowser, liveSsh, jsonOut }
}

function quantile(sorted, p) {
  if (sorted.length === 0) return 0
  if (sorted.length === 1) return sorted[0]
  const idx = p * (sorted.length - 1)
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  if (lo === hi) return sorted[lo]
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo)
}

function summarize(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const sum = sorted.reduce((acc, v) => acc + v, 0)
  return {
    n: sorted.length,
    min: Number(sorted[0].toFixed(3)),
    p50: Number(quantile(sorted, 0.5).toFixed(3)),
    p95: Number(quantile(sorted, 0.95).toFixed(3)),
    max: Number(sorted[sorted.length - 1].toFixed(3)),
    mean: Number((sum / Math.max(1, sorted.length)).toFixed(3))
  }
}

async function bench(name, trials, fn, { warmup = 1, unit = 'ms' } = {}) {
  for (let w = 0; w < warmup; w += 1) {
    await fn(-1 - w)
  }
  const samples = []
  for (let i = 0; i < trials; i += 1) {
    const t0 = performance.now()
    await fn(i)
    samples.push(performance.now() - t0)
  }
  return { name, unit, ...summarize(samples) }
}

// ---- Synthetic Fixture Generators ----

function buildSyntheticTex(targetLines, numEqs, numMacros = 8) {
  const lines = [
    '\\documentclass[11pt]{article}',
    '\\usepackage{amsmath,amssymb,booktabs}',
    '\\title{Synthetic Benchmark Manuscript}',
    '\\author{Bench Author}'
  ]
  for (let m = 0; m < numMacros; m += 1) {
    lines.push(`\\newcommand{\\vec${String.fromCharCode(65 + (m % 26))}${m}}[1]{\\mathbf{#1}_{${m}}}`)
  }
  lines.push('\\begin{document}', '\\maketitle')
  let eqIdx = 0
  let secIdx = 0
  const eqInterval = Math.max(4, Math.floor((targetLines - lines.length - 10) / Math.max(1, numEqs)))
  while (lines.length < targetLines - 2) {
    const cur = lines.length
    if (cur % 60 === 0) {
      secIdx += 1
      lines.push(`\\section{Synthetic Section ${secIdx}}`)
    }
    if (eqIdx < numEqs && cur % eqInterval === 0) {
      eqIdx += 1
      lines.push(
        `\\begin{equation}\\label{eq:syn_${eqIdx}}`,
        `\\mathcal{L}_{${eqIdx}}(\\theta) = \\sum_{i=1}^{N} \\| y_i - f_{\\theta}(x_i) \\|_2^2 + \\lambda_{${eqIdx}} \\operatorname{tr}(\\theta^\\top \\Sigma \\theta).`,
        '\\end{equation}'
      )
      continue
    }
    lines.push(
      `Synthetic body line ${cur}: Consider $x_{${cur % 17}} \\in \\mathbb{R}^{d}$ under bounded regularization and equation \\eqref{eq:syn_${Math.max(1, eqIdx)}} across trials.`
    )
  }
  lines.push('\\end{document}')
  return lines.join('\n')
}

function buildSyntheticSynctex(pages = 40, inputsCount = 12) {
  const lines = [
    'SyncTeX Version:1',
    'Output:pdf',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Magnification:1000',
    'Content:'
  ]
  for (let t = 1; t <= inputsCount; t += 1) {
    lines.push(`Input:${t}:/tmp/bench/sec${t}.tex`)
  }
  const SP = 65781.76
  for (let p = 1; p <= pages; p += 1) {
    lines.push(`{${p}`)
    lines.push(`(1,1:0,0:0,0,0`)
    // 8 wide wrapper boxes per page
    for (let w = 0; w < 8; w += 1) {
      const y = Math.round((80 + w * 78) * SP)
      lines.push(`(${((p + w) % inputsCount) + 1},${w * 12 + 5}:${Math.round(50 * SP)},${y}:${Math.round(460 * SP)},${Math.round(14 * SP)},${Math.round(3 * SP)}`)
    }
    // 232 two-column text boxes per page (~9,600 records across 40 pages)
    for (let r = 0; r < 232; r += 1) {
      const tag = ((p * 7 + r) % inputsCount) + 1
      const col = r % 2
      const row = Math.floor(r / 2)
      const x = Math.round((col === 0 ? 55 + (r % 5) * 18 : 300 + (r % 5) * 18) * SP)
      const y = Math.round((70 + (row % 55) * 12) * SP)
      const w = Math.round((70 + (r % 7) * 14) * SP)
      const h = Math.round(9 * SP)
      const d = Math.round(2.5 * SP)
      const line = 10 + (p - 1) * 40 + row
      lines.push(`h${tag},${line}:${x},${y}:${w},${h},${d}`)
    }
    lines.push(`}`)
  }
  return lines.join('\n') + '\n'
}

function buildSyntheticBib(count) {
  const entries = []
  for (let i = 1; i <= count; i += 1) {
    entries.push(
      `@article{bench_author_${i}_2024,\n` +
        `  title = {Structured Feature Recovery Part ${i}: M{\\"o}bius Analysis},\n` +
        `  author = {Bench Author${i} and Second Coauthor${i}},\n` +
        `  journal = {Journal of Synthetic Benchmarks},\n` +
        `  year = {${2015 + (i % 12)}},\n` +
        `  doi = {10.1000/bench.${i}},\n` +
        `  abstract = {Synthetic abstract number ${i} evaluating convergence and stability.}\n` +
        `}`
    )
  }
  return entries.join('\n\n') + '\n'
}

function buildSyntheticPdfBytes(numPages = 12, targetMinBytes = 0) {
  const objs = []
  const pageIds = []
  // Obj 1: Catalog, Obj 2: Pages, Obj 3: Font
  objs.push('') // 1 placeholder
  objs.push('') // 2 placeholder
  objs.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n')
  let nextId = 4
  const padComment = targetMinBytes > 0 ? '% ' + 'A'.repeat(Math.max(0, Math.floor(targetMinBytes / Math.max(1, numPages)))) + '\n' : ''
  for (let p = 1; p <= numPages; p += 1) {
    const pageId = nextId++
    const contentId = nextId++
    pageIds.push(pageId)
    const lines = [`BT /F1 12 Tf 72 720 Td (Lumen TeX Synthetic Benchmark Page ${p}) Tj`]
    for (let l = 1; l <= 18; l += 1) {
      lines.push(`0 -24 Td (Synthetic paragraph line ${l} on page ${p} with sample tokens alpha beta gamma.) Tj`)
    }
    lines.push('ET\n')
    const stream = padComment + lines.join('\n')
    objs.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${contentId} 0 R /Resources << /Font << /F1 3 0 R >> >> >>\nendobj\n`
    )
    objs.push(
      `${contentId} 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}endstream\nendobj\n`
    )
  }
  objs[0] = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'
  objs[1] = `2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${numPages} >>\nendobj\n`

  let pdf = '%PDF-1.4\n'
  const offsets = [0]
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'))
    pdf += obj
  }
  const xrefOffset = Buffer.byteLength(pdf, 'utf8')
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objs.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(pdf, 'utf8')
}

async function createMultiFileProject(dir, fileCount, bibCount) {
  await mkdir(join(dir, 'sections'), { recursive: true })
  const includes = []
  for (let i = 1; i < fileCount; i += 1) {
    const rel = `sections/sec${i}.tex`
    includes.push(`\\input{sections/sec${i}}`)
    const secLines = [`\\section{Section ${i}}`]
    for (let l = 1; l <= 400; l += 1) {
      secLines.push(`Section ${i} line ${l}: Synthetic derivation with $a_{${l}} + b_{${i}} = c$ and \\cite{bench_author_${((i * 17 + l) % Math.max(1, bibCount)) + 1}_2024}.`)
    }
    await writeFile(join(dir, rel), secLines.join('\n') + '\n', 'utf8')
  }
  const mainTex = [
    '\\documentclass[11pt]{article}',
    '\\usepackage{amsmath}',
    '\\title{Synthetic Multi-File Benchmark}',
    '\\author{Bench Author}',
    '\\begin{document}',
    '\\begin{abstract}',
    'Synthetic benchmark abstract evaluating multi-file project scanning.',
    '\\end{abstract}',
    ...includes,
    '\\bibliography{refs}',
    '\\end{document}'
  ].join('\n') + '\n'
  await writeFile(join(dir, 'main.tex'), mainTex, 'utf8')
  await writeFile(join(dir, 'refs.bib'), buildSyntheticBib(bibCount), 'utf8')
  return join(dir, 'main.tex')
}

// ---- Bundle Repo TS Modules Into Temp Dir ----

async function loadBenchModules(bundleDir) {
  const entryTs = `
export { EditorState } from '@codemirror/state'
export { analyze, analysisField } from ${JSON.stringify(join(ROOT, 'src/editor/analysis.ts'))}
export { parseSynctex, forwardOnParsed, inverseOnParsed } from ${JSON.stringify(join(ROOT, 'worker/tex/synctex.ts'))}
export { scanProject } from ${JSON.stringify(join(ROOT, 'worker/tex/project.ts'))}
export { LocalTransport } from ${JSON.stringify(join(ROOT, 'worker/transport/local.ts'))}
export { SshTransport } from ${JSON.stringify(join(ROOT, 'worker/transport/ssh.ts'))}
export { buildPdfChunkIndex, encodePdfDelta, reconstructPdfDelta } from ${JSON.stringify(join(ROOT, 'worker/transport/pdf-delta.ts'))}
export { LocalCollabBackend } from ${JSON.stringify(join(ROOT, 'worker/collab/backend.ts'))}
`
  const outfile = join(bundleDir, 'bench-bundle.mjs')
  await esbuild({
    stdin: { contents: entryTs, resolveDir: ROOT, loader: 'ts' },
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    external: ['node:*', 'node:sqlite'],
    logLevel: 'warning'
  })
  return import(outfile)
}

// ---- Playwright Browser Responsiveness Bench ----

function findChromiumExecutable() {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  }
  const cacheDir = join(homedir(), 'Library/Caches/ms-playwright')
  if (existsSync(cacheDir)) {
    const entries = readdirSync(cacheDir).sort().reverse()
    for (const entry of entries) {
      if (entry.startsWith('chromium_headless_shell-')) {
        const candidate = join(cacheDir, entry, 'chrome-headless-shell-mac-arm64/chrome-headless-shell')
        if (existsSync(candidate)) return candidate
      }
      if (entry.startsWith('chromium-')) {
        const candidate = join(
          cacheDir,
          entry,
          'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
        )
        if (existsSync(candidate)) return candidate
      }
    }
  }
  return ''
}

function runBrowserBench(trials) {
  const editorDir = join(ROOT, 'editor')
  if (!existsSync(join(editorDir, 'app.js'))) {
    return { skipped: true, reason: 'editor/app.js not built' }
  }
  const execPath = findChromiumExecutable()
  if (!execPath) {
    return { skipped: true, reason: 'Chromium not found in ~/Library/Caches/ms-playwright' }
  }
  const pyProbe = spawnSync('python3', ['-c', 'import playwright'], { stdio: 'ignore', shell: false })
  if (pyProbe.status !== 0) {
    return { skipped: true, reason: 'Python playwright package not installed' }
  }

  const sampleTex = buildSyntheticTex(1500, 60, 10)
  const samplePdfB64 = buildSyntheticPdfBytes(12).toString('base64')
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Lumen TeX Perf Bench</title>
<base href="/">
<link rel="stylesheet" href="vendor/katex/katex.min.css">
<link rel="stylesheet" href="editor.css">
<link rel="stylesheet" href="preview.css">
</head>
<body>
<div id="app"></div>
<script>
(() => {
  let docValue = ${JSON.stringify(sampleTex)};
  const pdfBase64 = ${JSON.stringify(samplePdfB64)};
  const docSession = {
    get value() { return docValue; },
    readOnly: false,
    change(next) { docValue = next; },
    async flush() {},
    onReplace() { return { dispose() {} }; },
    dispose() {}
  };
  window.orca = {
    document: { session() { return docSession; } },
    settings: {
      async get() { return { autoCompile: false, reviewAuthor: 'Bench', pdfReaderMode: 'paper', agentEditLens: false, layoutDiffFlash: true, venueBudgetAuto: true }; },
      onDidChange() { return { dispose() {} }; }
    },
    storage: { async get() { return null; }, async set() {}, async delete() {}, async keys() { return []; } },
    secrets: { async get() { return null; }, async set() {}, async delete() {} },
    host: { has() { return false; }, async call() { return null; } },
    shell: { async openExternal() {} },
    files: { async saveAs() {} },
    on() { return { dispose() {} }; },
    plugin: {
      on() { return { dispose() {} }; },
      async request(name) {
        switch (name) {
          case 'tex.tools': return { found: true, distribution: 'TeX Live', engines: ['pdflatex'], converter: null, postscript: false, message: null };
          case 'latex.attach': return { sessionId: 'bench-1', projectDir: '/tmp/bench', rel: 'main.tex', workspaceId: 'ws-bench', isRemote: false, state: { status: 'idle', version: 1, rev: 0, chunks: 0, engine: 'pdflatex', isRemote: false } };
          case 'latex.compile': return { status: 'ready', version: 2, rev: 1, chunks: 1, engine: 'pdflatex', isRemote: false, durationMs: 40, result: { produced: true, issues: [] } };
          case 'latex.chunk': return { data: pdfBase64 };
          case 'latex.project': return { rootDir: '/tmp/bench', mainFile: 'main.tex', documentClass: 'article', documentClassOptions: ['11pt'], packages: ['amsmath'], bodyWordCount: 4000, abstractWordCount: 80, outline: [], labels: [], citations: [], files: { tex: ['main.tex'], bib: [], images: [] } };
          case 'project.listFiles': return { projectDir: '/tmp/bench', isRemote: false, dirs: [], files: [{ rel: 'main.tex', name: 'main.tex', editable: true, category: 'tex', size: docValue.length, mtimeMs: 1700000000000 }] };
          case 'project.getTreePrefs': return { viewMode: 'categories', hiddenPaths: [], customGroups: [] };
          case 'review.load': return { version: 1, threads: [], suggestions: [] };
          case 'collab.detect': return { projectDir: '/tmp/bench', isGitRepo: false, effective: 'personal', detected: 'personal', override: 'auto', provider: 'none', readiness: 'ready', capabilities: [], remotes: [], review: { layout: 'v2', sharing: 'private', tracked: false, uncommitted: 0 }, outbox: { pending: 0, needsPush: 0, failed: 0 }, setup: [] };
          case 'latex.wait': return new Promise(() => {});
          case 'latex.syncForwardBatch': return { hits: [] };
          default: return {};
        }
      }
    }
  };
})();
</script>
<script type="module" src="app.js"></script>
</body>
</html>`

  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.woff2': 'font/woff2',
    '.svg': 'image/svg+xml',
    '.png': 'image/png'
  }

  return new Promise((resolvePromise) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0]
      if (urlPath === '/' || urlPath === '/bench.html') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(html)
        return
      }
      const rel = urlPath.replace(/^\/+/, '')
      const target = resolve(editorDir, rel)
      if (!target.startsWith(editorDir) || !existsSync(target)) {
        res.writeHead(404)
        res.end('Not found')
        return
      }
      res.writeHead(200, { 'Content-Type': MIME[extname(target)] || 'application/octet-stream' })
      res.end(readFileSync(target))
    })

    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const url = `http://127.0.0.1:${addr.port}/bench.html`
      const py = String.raw`
import json, sys, time
from playwright.sync_api import sync_playwright

url, exec_path, trials = sys.argv[1], sys.argv[2], int(sys.argv[3])

def quantile(s, p):
    if not s: return 0.0
    if len(s) == 1: return s[0]
    idx = p * (len(s) - 1)
    lo, hi = int(idx), min(len(s) - 1, int(idx) + 1)
    return s[lo] + (s[hi] - s[lo]) * (idx - lo)

def summ(vals):
    s = sorted(vals)
    return {
        "n": len(s),
        "min": round(s[0], 3),
        "p50": round(quantile(s, 0.5), 3),
        "p95": round(quantile(s, 0.95), 3),
        "max": round(s[-1], 3),
        "mean": round(sum(s) / len(s), 3),
    }

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=exec_path)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_selector(".cm-editor .cm-content", timeout=15000)
    page.wait_for_timeout(600)

    # Trigger PDF compile so 12-page PDF is rendered
    compile_btn = page.locator(".lt-welcome-compile")
    if compile_btn.count() > 0:
        compile_btn.first.click()
    else:
        page.click(".lt-toolbar button[title*='Recompile'], .lt-compile-btn")
    page.wait_for_selector(".lt-pdf-viewer .page canvas", timeout=15000)
    page.wait_for_timeout(400)

    # Focus a body line in Visual mode
    page.evaluate("""() => {
      const lines = Array.from(document.querySelectorAll('.cm-line'));
      const target = lines.find(el => (el.textContent || '').includes('Synthetic body line')) || lines[10];
      target.scrollIntoView({ block: 'center' });
    }""")
    page.wait_for_timeout(150)
    box = page.locator(".cm-line", has_text="Synthetic body line").first.bounding_box()
    page.mouse.click(box["x"] + 24, box["y"] + box["height"] / 2)
    page.wait_for_timeout(150)

    # 1. Rapid typing 20 chars in Visual mode
    typing_ms = []
    for i in range(trials + 1):
        t0 = time.perf_counter()
        page.keyboard.type("abcdefghijklmnopqrst")
        page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
        dt = (time.perf_counter() - t0) * 1000.0
        if i > 0:
            typing_ms.append(dt)

    # 2. Code <-> Visual mode toggle
    toggle_ms = []
    for i in range(trials + 1):
        t0 = time.perf_counter()
        page.click(".lt-seg-btn[data-mode='code']")
        page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
        page.click(".lt-seg-btn[data-mode='visual']")
        page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
        dt = (time.perf_counter() - t0) * 1000.0
        if i > 0:
            toggle_ms.append(dt)

    # 3. PDF ctrlKey+wheel zoom burst (12 ticks)
    zoom_ms = []
    zoom_canvases = []
    for i in range(trials + 1):
        direction = -120 if (i % 2 == 0) else 120
        page.evaluate("""() => {
          window.__benchCanvasObs && window.__benchCanvasObs.disconnect();
          window.__benchCanvasMutations = 0;
          const viewer = document.querySelector('.lt-pdf-viewer');
          window.__benchCanvasObs = new MutationObserver((muts) => {
            for (const m of muts) {
              for (const n of m.addedNodes) {
                if (n.nodeName === 'CANVAS' || (n.querySelectorAll && n.querySelectorAll('canvas').length)) {
                  window.__benchCanvasMutations += 1;
                }
              }
            }
          });
          window.__benchCanvasObs.observe(viewer, { childList: true, subtree: true });
        }""")
        t0 = time.perf_counter()
        page.evaluate(f"""() => new Promise((resolve) => {{
          const viewer = document.querySelector('.lt-pdf-viewer');
          let k = 0;
          function tick() {{
            viewer.dispatchEvent(new WheelEvent('wheel', {{
              deltaY: {direction},
              ctrlKey: true,
              bubbles: true,
              cancelable: true
            }}));
            k += 1;
            if (k < 12) setTimeout(tick, 12);
            else setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(resolve)), 180);
          }}
          tick();
        }})""")
        dt = (time.perf_counter() - t0) * 1000.0
        muts = page.evaluate("() => window.__benchCanvasMutations || 0")
        if i > 0:
            zoom_ms.append(dt)
            zoom_canvases.append(muts)

    browser.close()
    print(json.dumps({
        "skipped": False,
        "typing_20chars_visual_ms": summ(typing_ms),
        "mode_toggle_roundtrip_ms": summ(toggle_ms),
        "pdf_zoom_burst_12ticks_ms": summ(zoom_ms),
        "pdf_zoom_burst_canvas_churn_avg": round(sum(zoom_canvases) / max(1, len(zoom_canvases)), 2)
    }))
`
      const proc = spawn('python3', ['-c', py, url, execPath, String(trials)], {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let out = ''
      let err = ''
      proc.stdout.on('data', (c) => { out += c.toString('utf8') })
      proc.stderr.on('data', (c) => { err += c.toString('utf8') })
      proc.on('close', (code) => {
        server.close()
        if (code !== 0) {
          resolvePromise({ skipped: true, reason: `Browser bench failed (exit ${code}): ${err.trim().slice(-300)}` })
          return
        }
        try {
          resolvePromise(JSON.parse(out.trim()))
        } catch (e) {
          resolvePromise({ skipped: true, reason: `Invalid browser bench JSON: ${String(e)}` })
        }
      })
    })
  })
}

// ---- Main Benchmark Runner ----

const args = parseArgs(process.argv)
const tmpRoot = await mkdtemp(join(tmpdir(), 'lumen-bench-'))

try {
  const bundleDir = join(tmpRoot, 'bundle')
  await mkdir(bundleDir, { recursive: true })
  const mod = await loadBenchModules(bundleDir)
  const results = []

  // 1. Editor Math / Analysis
  const editorTiers = [
    { label: 'small_150L_5eq', tex: buildSyntheticTex(150, 5, 2) },
    { label: 'medium_1500L_60eq', tex: buildSyntheticTex(1500, 60, 10) },
    { label: 'large_5000L_250eq', tex: buildSyntheticTex(5000, 250, 20) }
  ]
  for (const tier of editorTiers) {
    results.push(
      await bench(`editor.analyze.${tier.label}`, args.trials, () => {
        mod.analyze(tier.tex)
      })
    )
    const insertPos = Math.max(0, tier.tex.indexOf('Synthetic body line'))
    results.push(
      await bench(`editor.cm6_edit_10chars.${tier.label}`, args.trials, () => {
        let state = mod.EditorState.create({ doc: tier.tex, extensions: [mod.analysisField] })
        for (let k = 0; k < 10; k += 1) {
          state = state.update({ changes: { from: insertPos + k, insert: 'a' } }).state
        }
      })
    )
  }

  // 2. SyncTeX (40-page dense fixture)
  const synctexText = buildSyntheticSynctex(40, 12)
  results.push(
    await bench('synctex.parse_40p', args.trials, () => {
      const parsed = mod.parseSynctex(synctexText)
      parsed.files = new Map(parsed.inputs)
    })
  )
  const parsedSynctex = mod.parseSynctex(synctexText)
  parsedSynctex.files = new Map(parsedSynctex.inputs)
  // Prime forward index so forward_20x isolates lookup cost (and also test cold parse+1st lookup above)
  mod.forwardOnParsed(parsedSynctex, '/tmp/bench/sec3.tex', 50, true)
  results.push(
    await bench('synctex.forward_20x_40p', args.trials, () => {
      for (let i = 0; i < 20; i += 1) {
        mod.forwardOnParsed(parsedSynctex, `/tmp/bench/sec${(i % 12) + 1}.tex`, 20 + i * 75, true)
      }
    })
  )
  results.push(
    await bench('synctex.inverse_20x_40p', args.trials, () => {
      for (let i = 0; i < 20; i += 1) {
        mod.inverseOnParsed(parsedSynctex, (i * 2) % 40 + 1, 140 + (i % 3) * 120, 200 + (i % 5) * 90)
      }
    })
  )

  // 3. Project Scan & Bib Parse
  const projMedDir = join(tmpRoot, 'proj-med')
  const projLargeDir = join(tmpRoot, 'proj-large')
  const medMain = await createMultiFileProject(projMedDir, 6, 150)
  const largeMain = await createMultiFileProject(projLargeDir, 12, 1000)

  results.push(
    await bench('project.scan_medium_6tex_150bib', args.trials, async () => {
      await mod.scanProject({ root: medMain, rootDir: projMedDir, overlays: new Map() })
    })
  )
  results.push(
    await bench('project.scan_large_12tex_1000bib', args.trials, async () => {
      await mod.scanProject({ root: largeMain, rootDir: projLargeDir, overlays: new Map() })
    })
  )

  // 4. Local Compile Incremental vs Saved/Unsaved & Staging Overhead
  const localTx = new mod.LocalTransport()
  const detected = await localTx.detectTools()
  const hasRealTex = Boolean(detected.tools?.pdflatex && detected.tools?.latexmk)

  // 4a. Pure staging overhead (buildWorkDir + syncOverlayDir + scanTex + inputsDigest) using fast stub engine
  const stageProjDir = join(tmpRoot, 'stage-proj')
  await createMultiFileProject(stageProjDir, 10, 20)
  for (let i = 0; i < 25; i += 1) {
    await writeFile(join(stageProjDir, `extra_${i}.tex`), `% support file ${i}\n`, 'utf8')
  }
  const fastBinDir = join(tmpRoot, 'fast-bin')
  await mkdir(fastBinDir, { recursive: true })
  const fastPdfBytes = buildSyntheticPdfBytes(2)
  const fastPdflatex = join(fastBinDir, 'pdflatex')
  await writeFile(
    fastPdflatex,
    [
      '#!/usr/bin/env python3',
      'import os, sys, pathlib',
      'out_dir = os.getcwd()',
      'for a in sys.argv[1:]:',
      '    if a.startswith("-output-directory="): out_dir = a.split("=", 1)[1]',
      'p = pathlib.Path(out_dir)',
      'p.mkdir(parents=True, exist_ok=True)',
      `(p / "main.pdf").write_bytes(${JSON.stringify(fastPdfBytes.toString('base64'))} and __import__('base64').b64decode(${JSON.stringify(fastPdfBytes.toString('base64'))}))`,
      '(p / "main.log").write_text("This is pdfTeX\\nOutput written on main.pdf (2 pages).\\n")',
      '(p / "main.fls").write_text("PWD " + os.getcwd() + "\\nINPUT main.tex\\n")',
      'print("Output written on main.pdf")'
    ].join('\n'),
    'utf8'
  )
  await chmod(fastPdflatex, 0o755)
  const stageTx = new mod.LocalTransport({
    toolInfo: {
      tools: { pdflatex: fastPdflatex, xelatex: null, lualatex: null, latexmk: null, bibtex: null, biber: null, kpsewhich: null },
      dirs: [fastBinDir],
      tex: { kind: 'texlive', year: 2025 }
    }
  })
  const stageOverlays = new Map([[join(stageProjDir, 'sections/sec1.tex'), '\\section{Sec 1}\nEdited overlay content.\n']])
  const stageOutDir = join(tmpRoot, 'stage-out')
  const stageCtx = {
    root: join(stageProjDir, 'main.tex'),
    rootDir: stageProjDir,
    projectDir: stageProjDir,
    outDir: stageOutDir,
    overlayDir: join(tmpRoot, 'stage-overlay')
  }
  results.push(
    await bench('local.staging_buildWorkDir_35files_1overlay', args.trials, async (idx) => {
      stageOverlays.set(join(stageProjDir, 'sections/sec1.tex'), `\\section{Sec 1}\nEdited overlay ${idx}.\n`)
      await stageTx.compileDocument({
        ctx: stageCtx,
        engine: 'pdflatex',
        useLatexmk: false,
        precompilePreamble: false,
        overlays: stageOverlays
      })
    })
  )

  // 4b. Real latexmk/pdflatex compile transitions (initial, unsaved edit, fastPass live edit, unsaved->identical save, saved edit)
  if (hasRealTex) {
    const texInitialSamples = []
    const texUnsavedSamples = []
    const texFastPassSamples = []
    const texSaveTransitionSamples = []
    const texSavedIncSamples = []

    for (let t = 0; t < args.trials + 1; t += 1) {
      const ws = join(tmpRoot, `tex-trial-${t}`)
      const outDir = join(tmpRoot, `tex-out-${t}`)
      const ovDir = join(tmpRoot, `tex-ov-${t}`)
      await mkdir(join(ws, 'sections'), { recursive: true })
      const mainSrc = [
        '\\documentclass[11pt]{article}',
        '\\usepackage{amsmath}',
        '\\begin{document}',
        '\\input{sections/intro}',
        '\\input{sections/method}',
        '\\end{document}'
      ].join('\n') + '\n'
      const introSrc = '\\section{Introduction}\nSynthetic introduction paragraph with $x^2 + y^2 = z^2$.\n'
      const methodBase = '\\section{Method}\nSynthetic method baseline paragraph.\n'
      await writeFile(join(ws, 'main.tex'), mainSrc, 'utf8')
      await writeFile(join(ws, 'sections/intro.tex'), introSrc, 'utf8')
      await writeFile(join(ws, 'sections/method.tex'), methodBase, 'utf8')
      for (let extra = 0; extra < 12; extra += 1) {
        await writeFile(join(ws, `sections/aux_${extra}.tex`), `% unused helper ${extra}\n`, 'utf8')
      }

      const tx = new mod.LocalTransport({ toolInfo: detected })
      const ctx = { root: join(ws, 'main.tex'), rootDir: ws, projectDir: ws, outDir, overlayDir: ovDir }

      // 1. Initial cold build
      const t0 = performance.now()
      const r0 = await tx.compileDocument({ ctx, engine: 'pdflatex', useLatexmk: true, precompilePreamble: true, overlays: new Map() })
      const dt0 = performance.now() - t0
      if (!r0.ok) throw new Error(`Real latexmk initial build failed: ${r0.logTail}`)

      // 2. Unsaved incremental edit via latexmk (1 line in sections/method.tex overlay)
      const methodEdited = `\\section{Method}\nSynthetic method unsaved edit trial ${t}.\n`
      const ov = new Map([[join(ws, 'sections/method.tex'), methodEdited]])
      const t1 = performance.now()
      const r1 = await tx.compileDocument({ ctx, engine: 'pdflatex', useLatexmk: true, precompilePreamble: true, overlays: ov })
      const dt1 = performance.now() - t1
      if (!r1.ok) throw new Error(`Real latexmk unsaved build failed: ${r1.logTail}`)

      // 2b. Unsaved live edit via fastPass direct engine bypass (skips latexmk Perl startup)
      const methodFast = `\\section{Method}\nSynthetic method fastPass live edit trial ${t}.\n`
      const ovFast = new Map([[join(ws, 'sections/method.tex'), methodFast]])
      const t1f = performance.now()
      const r1f = await tx.compileDocument({
        ctx,
        engine: 'pdflatex',
        useLatexmk: true,
        fastPass: true,
        precompilePreamble: true,
        overlays: ovFast
      })
      const dt1f = performance.now() - t1f
      if (!r1f.ok) throw new Error(`Real fastPass live build failed: ${r1f.logTail}`)

      // 3. Unsaved -> content-identical Save transition (write identical bytes to disk, clear overlays)
      await writeFile(join(ws, 'sections/method.tex'), methodFast, 'utf8')
      const t2 = performance.now()
      const r2 = await tx.compileDocument({ ctx, engine: 'pdflatex', useLatexmk: true, precompilePreamble: true, overlays: new Map() })
      const dt2 = performance.now() - t2
      if (!r2.ok) throw new Error(`Real latexmk save-transition build failed: ${r2.logTail}`)

      // 4. Saved incremental edit (modify disk directly with empty overlays)
      await writeFile(join(ws, 'sections/method.tex'), `\\section{Method}\nSynthetic method saved edit trial ${t}.\n`, 'utf8')
      const t3 = performance.now()
      const r3 = await tx.compileDocument({ ctx, engine: 'pdflatex', useLatexmk: true, precompilePreamble: true, overlays: new Map() })
      const dt3 = performance.now() - t3
      if (!r3.ok) throw new Error(`Real latexmk saved-incremental build failed: ${r3.logTail}`)

      if (t > 0) {
        texInitialSamples.push(dt0)
        texUnsavedSamples.push(dt1)
        texFastPassSamples.push(dt1f)
        texSaveTransitionSamples.push(dt2)
        texSavedIncSamples.push(dt3)
      }
      await rm(ws, { recursive: true, force: true })
      await rm(outDir, { recursive: true, force: true })
      await rm(ovDir, { recursive: true, force: true })
    }
    results.push({ name: 'local.latexmk_initial_cold', unit: 'ms', ...summarize(texInitialSamples) })
    results.push({ name: 'local.latexmk_unsaved_edit', unit: 'ms', ...summarize(texUnsavedSamples) })
    results.push({ name: 'local.fast_direct_live_edit', unit: 'ms', ...summarize(texFastPassSamples) })
    results.push({ name: 'local.latexmk_unsaved_to_saved_transition', unit: 'ms', ...summarize(texSaveTransitionSamples) })
    results.push({ name: 'local.latexmk_saved_incremental_edit', unit: 'ms', ...summarize(texSavedIncSamples) })
  }

  // 5. Local Collab Probe (sandboxed git repo)
  const bareRepo = join(tmpRoot, 'collab-bare.git')
  const gitWs = join(tmpRoot, 'collab-ws')
  await mkdir(bareRepo, { recursive: true })
  await mkdir(join(gitWs, '.lumen-review/threads'), { recursive: true })
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Bench User',
    GIT_AUTHOR_EMAIL: 'bench@example.invalid',
    GIT_COMMITTER_NAME: 'Bench User',
    GIT_COMMITTER_EMAIL: 'bench@example.invalid'
  }
  execFileSync('git', ['init', '--bare', bareRepo], { env: gitEnv, stdio: 'ignore' })
  execFileSync('git', ['init', '-b', 'main', gitWs], { env: gitEnv, stdio: 'ignore' })
  await writeFile(join(gitWs, 'main.tex'), buildSyntheticTex(200, 5), 'utf8')
  await writeFile(join(gitWs, '.lumen-review/manifest.json'), JSON.stringify({ version: 2 }), 'utf8')
  for (let i = 0; i < 5; i += 1) {
    await writeFile(join(gitWs, `.lumen-review/threads/t_${i}.json`), JSON.stringify({ id: `t_${i}`, messages: [] }), 'utf8')
  }
  execFileSync('git', ['-C', gitWs, 'add', '.'], { env: gitEnv, stdio: 'ignore' })
  execFileSync('git', ['-C', gitWs, 'commit', '-m', 'init'], { env: gitEnv, stdio: 'ignore' })
  execFileSync('git', ['-C', gitWs, 'remote', 'add', 'origin', bareRepo], { env: gitEnv, stdio: 'ignore' })
  execFileSync('git', ['-C', gitWs, 'push', '-u', 'origin', 'main'], { env: gitEnv, stdio: 'ignore' })
  for (let c = 1; c <= 8; c += 1) {
    await writeFile(join(gitWs, `sec_${c}.tex`), `% commit ${c}\n`, 'utf8')
    execFileSync('git', ['-C', gitWs, 'add', `sec_${c}.tex`], { env: gitEnv, stdio: 'ignore' })
    execFileSync('git', ['-C', gitWs, 'commit', '-m', `commit ${c}`], { env: gitEnv, stdio: 'ignore' })
  }
  const prevNoSys = process.env.GIT_CONFIG_NOSYSTEM
  const prevGlobal = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  process.env.GIT_CONFIG_GLOBAL = '/dev/null'
  try {
    const backend = new mod.LocalCollabBackend(gitWs)
    results.push(
      await bench('collab.local_probe', args.trials, async () => {
        await backend.probe()
      })
    )
  } finally {
    if (prevNoSys === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
    else process.env.GIT_CONFIG_NOSYSTEM = prevNoSys
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal
  }

  // 6. Sandboxed SSH Remote Transport (real remote-helper.py + fake ssh shim with 0ms and 25ms RTT)
  const sshHome = join(tmpRoot, 'ssh-home')
  const sshBinDir = join(tmpRoot, 'ssh-remote-bin')
  const sshWsDir = join(tmpRoot, 'ssh-ws')
  const sshCtrlDir = join(tmpRoot, 'ssh-ctrl')
  await mkdir(sshHome, { recursive: true })
  await mkdir(sshBinDir, { recursive: true })
  await mkdir(sshCtrlDir, { recursive: true })
  const sshMain = await createMultiFileProject(sshWsDir, 6, 150)

  const fakeRemotePdf150 = buildSyntheticPdfBytes(8, 150 * 1024)
  const fakeRemotePdf500 = buildSyntheticPdfBytes(16, 500 * 1024)
  const fakeSynctexText = buildSyntheticSynctex(8, 6)

  const makeFakeRemoteTex = async (binPath, pdfBuf) => {
    await writeFile(
      binPath,
      [
        '#!/usr/bin/env python3',
        'import base64, gzip, os, pathlib, sys',
        'out_dir = os.getcwd()',
        'for a in sys.argv[1:]:',
        '    if a.startswith("-output-directory="): out_dir = a.split("=", 1)[1]',
        '    elif a.startswith("-outdir="): out_dir = a.split("=", 1)[1]',
        'p = pathlib.Path(out_dir)',
        'p.mkdir(parents=True, exist_ok=True)',
        `pdf_bytes = base64.b64decode(${JSON.stringify(pdfBuf.toString('base64'))})`,
        '(p / "main.pdf").write_bytes(pdf_bytes)',
        `st_bytes = gzip.compress(${JSON.stringify(fakeSynctexText)}.encode("utf-8"))`,
        '(p / "main.synctex.gz").write_bytes(st_bytes)',
        '(p / "main.log").write_text("This is pdfTeX\\nOutput written on main.pdf.\\n")',
        '(p / "main.fls").write_text("PWD " + os.getcwd() + "\\nINPUT main.tex\\n")',
        'print("Output written on main.pdf")'
      ].join('\n'),
      'utf8'
    )
    await chmod(binPath, 0o755)
  }

  await makeFakeRemoteTex(join(sshBinDir, 'pdflatex'), fakeRemotePdf150)
  await makeFakeRemoteTex(join(sshBinDir, 'latexmk'), fakeRemotePdf150)

  const fakeSshPath = join(tmpRoot, 'fake-ssh.py')
  await writeFile(
    fakeSshPath,
    [
      '#!/usr/bin/env python3',
      'import os, shlex, subprocess, sys, time',
      'args = sys.argv[1:]',
      'if "-O" in args:',
      '    sys.exit(0)',
      'rtt_ms = float(os.environ.get("SIM_SSH_RTT_MS", "0") or "0")',
      'if rtt_ms > 0:',
      '    time.sleep(rtt_ms / 1000.0)',
      'remote_cmd = args[-1]',
      'parts = shlex.split(remote_cmd)',
      'if len(parts) >= 3 and parts[0] == "python3" and parts[1] == "-c":',
      '    proc = subprocess.run(["python3", "-B", "-c", parts[2]], stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr, shell=False)',
      '    sys.exit(proc.returncode)',
      'sys.stderr.write("Unsupported fake ssh command\\n")',
      'sys.exit(2)'
    ].join('\n'),
    'utf8'
  )
  await chmod(fakeSshPath, 0o755)

  const helperSrc = readFileSync(join(ROOT, 'worker/transport/remote-helper.py'), 'utf8')
  const sshRelPaths = ['main.tex', 'sections/sec1.tex', 'sections/sec2.tex', 'sections/sec3.tex', 'sections/sec4.tex', 'sections/sec5.tex', 'refs.bib']
  const sshWsEntry = { id: 'ws-ssh-bench', name: 'ssh-bench', path: sshWsDir, hostId: 'ssh:bench' }

  for (const rttMs of [0, 25]) {
    const sshTx = new mod.SshTransport({
      workspace: sshWsEntry,
      settings: { texBinDir: sshBinDir },
      deps: {
        target: { id: `bench-${rttMs}`, destination: `bench-host-${rttMs}`, label: `bench-${rttMs}`, fromSshConfig: true },
        sshBinary: fakeSshPath,
        controlDir: sshCtrlDir,
        helperSrc,
        env: {
          HOME: sshHome,
          PATH: `${sshBinDir}:${process.env.PATH ?? ''}`,
          PYTHONDONTWRITEBYTECODE: '1',
          SIM_SSH_RTT_MS: String(rttMs)
        }
      }
    })
    const sshCtx = {
      root: sshMain,
      rootDir: sshWsDir,
      projectDir: sshWsDir,
      outDir: '',
      overlayDir: join(tmpRoot, `ssh-ov-${rttMs}`),
      workspace: sshWsEntry
    }
    try {
      // Warm cache upload first
      await sshTx.detectTools(sshBinDir)

      results.push(
        await bench(`ssh_${rttMs}ms.stat_inputs_x10`, args.trials, async () => {
          for (let i = 0; i < 10; i += 1) {
            await sshTx.statInputsWithReview(sshWsEntry, sshRelPaths, { reviewDigest: true, agentSuggestions: true })
          }
        })
      )
      results.push(
        await bench(`ssh_${rttMs}ms.read_6_tex_seq`, args.trials, async () => {
          for (const rel of sshRelPaths.slice(0, 6)) {
            await sshTx.statAndReadTex(sshWsEntry, join(sshWsDir, rel))
          }
        })
      )
      const sshOverlays = new Map([
        [join(sshWsDir, 'sections/sec1.tex'), '\\section{Section 1}\nEdited overlay content.\n'],
        [join(sshWsDir, 'sections/sec2.tex'), '\\section{Section 2}\nSecond overlay content.\n']
      ])
      results.push(
        await bench(`ssh_${rttMs}ms.compile_150kb_plus_scan`, args.trials, async (idx) => {
          sshOverlays.set(join(sshWsDir, 'sections/sec1.tex'), `\\section{Section 1}\nEdited overlay ${idx}.\n`)
          await sshTx.compileDocument({
            ctx: sshCtx,
            engine: 'pdflatex',
            useLatexmk: false,
            precompilePreamble: false,
            overlays: sshOverlays
          })
          await sshTx.scanProject({
            root: sshMain,
            rootDir: sshWsDir,
            outDir: '',
            workspace: sshWsEntry,
            overlays: sshOverlays
          })
        })
      )
      await makeFakeRemoteTex(join(sshBinDir, 'pdflatex'), fakeRemotePdf500)
      results.push(
        await bench(`ssh_${rttMs}ms.compile_pdf500kb`, args.trials, async (idx) => {
          sshOverlays.set(join(sshWsDir, 'sections/sec1.tex'), `\\section{Section 1}\nLarge PDF trial ${idx}.\n`)
          await sshTx.compileDocument({
            ctx: sshCtx,
            engine: 'pdflatex',
            useLatexmk: false,
            precompilePreamble: false,
            overlays: sshOverlays
          })
        })
      )
      await makeFakeRemoteTex(join(sshBinDir, 'pdflatex'), fakeRemotePdf150)
    } finally {
      sshTx.dispose()
    }
  }

  // 6b. PDF-aware CDC delta transfer benchmark (2 MB synthetic multi-figure PDF with 1 text page edited)
  const makeMultiFigurePdf = (pageNote, figCount = 32, figSize = 64 * 1024) => {
    const objs = [
      Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'ascii'),
      Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n', 'ascii'),
      Buffer.from('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n', 'ascii')
    ]
    const st = `BT /F1 12 Tf 72 720 Td (${pageNote}) Tj ET\n`
    objs.push(Buffer.from(`4 0 obj\n<< /Length ${Buffer.byteLength(st, 'utf8')} >>\nstream\n${st}endstream\nendobj\n`, 'utf8'))
    for (let i = 0; i < figCount; i += 1) {
      const raw = Buffer.allocUnsafe(figSize)
      let s = (0x9e3779b9 ^ ((i + 1) * 0x45d9f3b)) >>> 0
      for (let j = 0; j < figSize; j += 4) {
        s = (Math.imul(s ^ (s >>> 15), 0x85ebca6b) + 0xc2b2ae35) >>> 0
        raw.writeUInt32LE(s, j)
      }
      objs.push(
        Buffer.concat([
          Buffer.from(`${5 + i} 0 obj\n<< /Type /XObject /Subtype /Image /Length ${raw.length} >>\nstream\n`, 'ascii'),
          raw,
          Buffer.from('\nendstream\nendobj\n', 'ascii')
        ])
      )
    }
    const parts = [Buffer.from('%PDF-1.4\n', 'ascii')]
    let off = parts[0].length
    const offs = [0]
    for (const o of objs) {
      offs.push(off)
      parts.push(o)
      off += o.length
    }
    let tr = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
    for (let i = 1; i <= objs.length; i += 1) tr += `${String(offs[i]).padStart(10, '0')} 00000 n \n`
    tr += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${off}\n%%EOF\n`
    parts.push(Buffer.from(tr, 'ascii'))
    return Buffer.concat(parts)
  }
  const figPdfV1 = makeMultiFigurePdf('Baseline 2MB manuscript page 1')
  const figPdfV2 = makeMultiFigurePdf('Edited 2MB manuscript page 1 shifting all subsequent figure offsets by dozens of bytes')
  const figIdxV1 = mod.buildPdfChunkIndex(figPdfV1)
  const figKnownIds = new Set(figIdxV1.chunkIds)
  let deltaWireBytes = 0
  results.push(
    await bench('ssh_delta.pdf_2mb_encode_reconstruct', args.trials, () => {
      const d = mod.encodePdfDelta(figPdfV2, figKnownIds)
      if (!d) throw new Error('Expected delta for 2MB figure PDF')
      deltaWireBytes = Buffer.byteLength(JSON.stringify(d), 'utf8')
      const out = mod.reconstructPdfDelta(d, figIdxV1.chunks, null)
      if (!out || out.length !== figPdfV2.length) throw new Error('Delta reconstruction failed')
    })
  )
  results.push({
    name: 'ssh_delta.pdf_2mb_wire_reduction_pct',
    unit: '%',
    n: 1,
    min: Number(((1 - deltaWireBytes / figPdfV2.length) * 100).toFixed(2)),
    p50: Number(((1 - deltaWireBytes / figPdfV2.length) * 100).toFixed(2)),
    p95: Number(((1 - deltaWireBytes / figPdfV2.length) * 100).toFixed(2)),
    max: Number(((1 - deltaWireBytes / figPdfV2.length) * 100).toFixed(2)),
    mean: Number(((1 - deltaWireBytes / figPdfV2.length) * 100).toFixed(2))
  })

  // 7. Playwright Browser Responsiveness
  let browserReport = { skipped: true, reason: 'disabled via --no-browser' }
  if (args.withBrowser) {
    browserReport = await runBrowserBench(args.trials)
  }

  // 8. Optional read-only live SSH RTT check (only when --live-ssh <alias> is explicitly passed)
  let liveSshReport = null
  if (args.liveSsh) {
    const liveTx = new mod.SshTransport({
      deps: {
        target: { destination: args.liveSsh, label: 'live-ssh', fromSshConfig: true },
        controlDir: sshCtrlDir,
        helperSrc
      }
    })
    try {
      const rttBench = await bench('live_ssh.ping_rtt', args.trials, async () => {
        await liveTx.execHelper('ping', {})
      })
      liveSshReport = rttBench
    } catch (err) {
      liveSshReport = { error: err instanceof Error ? err.message : String(err) }
    } finally {
      liveTx.dispose()
    }
  }

  const report = {
    gitHead: execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(),
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    trials: args.trials,
    hasRealTex,
    results,
    browser: browserReport,
    ...(liveSshReport ? { liveSsh: liveSshReport } : {})
  }

  if (args.jsonOut) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(`Lumen TeX Perf Benchmark (HEAD=${report.gitHead}, Node=${report.nodeVersion}, trials=${report.trials}, realTex=${report.hasRealTex})`)
    console.log('----------------------------------------------------------------------------------------')
    console.log('Benchmark                                        |     min |     p50 |     p95 |     max')
    console.log('-------------------------------------------------|---------|---------|---------|--------')
    for (const r of results) {
      console.log(
        `${r.name.padEnd(48)} | ${String(r.min).padStart(7)} | ${String(r.p50).padStart(7)} | ${String(r.p95).padStart(7)} | ${String(r.max).padStart(7)}`
      )
    }
    console.log('\nBrowser Responsiveness:')
    console.log(JSON.stringify(browserReport, null, 2))
    if (liveSshReport) {
      console.log('\nLive SSH Read-Only Check:')
      console.log(JSON.stringify(liveSshReport, null, 2))
    }
  }
} finally {
  await rm(tmpRoot, { recursive: true, force: true })
}
