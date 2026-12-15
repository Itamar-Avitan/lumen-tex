#!/usr/bin/env node
// Playwright Visual & Layout Harness for Lumen TeX.
// Serves the compiled editor/ bundle with a deterministic mock `window.orca` host
// and drives headless Chromium via Python Playwright (matching ~/Library/Caches/ms-playwright).
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(import.meta.url), '../..')
const EDITOR_DIR = join(ROOT, 'editor')

function parseArgs(argv) {
  let outDir = ''
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--out-dir' && argv[i + 1]) {
      outDir = resolve(argv[++i])
    }
  }
  return { outDir }
}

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

// Minimal valid 1-page PDF (~430 bytes) with selectable text so pdf.js renders a real page.
function buildSamplePdfBytes() {
  const stream = 'BT /F1 12 Tf 72 720 Td (Lumen TeX Harness PDF Page 1) Tj ET\n'
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'
  ]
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

function buildSampleTexDoc() {
  const lines = [
    '\\documentclass[11pt]{article}',
    '\\usepackage{amsmath,booktabs}',
    '\\title{Variance-Equalized Feature Recovery Under Structured Ensembles}',
    '\\author{Anonymous Authors}',
    '\\begin{document}',
    '\\maketitle',
    '\\section{Introduction}',
    'Representational alignment compares candidate computational models against neural population recordings across diverse visual stimuli.',
    'However, standard linear probing fails to distinguish competing ground-truth mechanisms when stimulus covariance dominates variance.',
    'We introduce a variance-equalized recovery protocol that isolates architectural inductive biases from low-level feature scaling.',
    '\\section{Method}',
    'Let $X \\in \\mathbb{R}^{N \\times P}$ denote stimulus features and $Y \\in \\mathbb{R}^{N \\times Q}$ denote neural responses across trials.',
    'Our estimator minimizes regularized divergence under spectral normalization constraints \\eqref{eq:obj} across all layers.',
    '\\begin{equation}\\label{eq:obj}',
    '\\mathcal{L}(\\theta) = \\| Y - f_\\theta(X) \\|_F^2 + \\lambda \\operatorname{tr}(\\theta^\\top \\Sigma_X \\theta).',
    '\\end{equation}',
    'As shown in \\ref{fig:setup}, empirical recovery rates exceed 92\\% across synthetic benchmarks.',
    '\\section{Experiments}',
    'We evaluate thirty deep vision architectures on natural and synthetic benchmarks with controlled manifold curvature.',
    'Results show consistent separation between convolutional and transformer backbones across early and late cortical areas.'
  ]
  for (let i = 1; i <= 140; i += 1) {
    lines.push(
      `Paragraph line ${i}: Additional ablation analysis confirms stable convergence across random seeds $s=${i}$ and regularization strengths.`
    )
  }
  lines.push('\\end{document}')
  return lines.join('\n')
}

function buildClusteredReviewState(docText) {
  const lines = docText.split('\n')
  const now = Date.now()
  const makeThread = (idx, lineNum, author, quote, msg) => {
    const lineStr = lines[lineNum - 1] ?? ''
    const startCol = Math.max(0, lineStr.indexOf(quote))
    const endCol = startCol + quote.length
    return {
      id: `t_cluster_${idx}`,
      source: 'local',
      status: 'open',
      anchor: {
        file: 'main.tex',
        line: lineNum,
        startCol,
        endCol,
        anchorText: quote,
        beforeText: lineStr.slice(Math.max(0, startCol - 24), startCol),
        afterText: lineStr.slice(endCol, endCol + 24)
      },
      messages: [
        {
          id: `m_${idx}_1`,
          author,
          text: msg,
          createdAt: now - idx * 60_000
        }
      ],
      createdAt: now - idx * 60_000,
      updatedAt: now - idx * 60_000
    }
  }

  // 12 clustered comments on 3 lines (4 on line 8, 4 on line 13, 4 on line 19)
  const threads = [
    makeThread(1, 8, 'Alice Reviewer', 'Representational alignment compares', 'Clarify metric family here.'),
    makeThread(2, 8, 'Bob Coauthor', 'neural population recordings', 'Cite Kriegeskorte 2008.'),
    makeThread(3, 8, 'Carol Mentor', 'diverse visual stimuli', 'Specify dataset split.'),
    makeThread(4, 8, 'Dave Editor', 'compares candidate computational', 'Tighten phrasing.'),

    makeThread(5, 13, 'Alice Reviewer', 'regularized divergence', 'Define norm subscript.'),
    makeThread(6, 13, 'Bob Coauthor', 'spectral normalization', 'Add citation for spectral norm.'),
    makeThread(7, 13, 'Carol Mentor', '\\eqref{eq:obj}', 'Verify label reference.'),
    makeThread(8, 13, 'Dave Editor', 'across all layers', 'Which layers were pooled?'),

    makeThread(9, 19, 'Alice Reviewer', 'thirty deep vision architectures', 'List architectures in appendix.'),
    makeThread(10, 19, 'Bob Coauthor', 'natural and synthetic', 'Mention sample count.'),
    makeThread(11, 19, 'Carol Mentor', 'controlled manifold curvature', 'Explain curvature parameter.'),
    makeThread(12, 19, 'Dave Editor', 'deep vision architectures', 'Cross-reference Table 1.')
  ]

  // Include tracked insert & delete suggestions on line 10 for track-token contrast checks
  const line10 = lines[9]
  const insCol = Math.max(0, line10.indexOf('variance-equalized'))
  const delCol = Math.max(0, line10.indexOf('feature scaling.'))
  const suggestions = [
    {
      id: 'trk_ins_1',
      source: 'track',
      status: 'pending',
      author: 'Alice Reviewer',
      anchor: {
        file: 'main.tex',
        line: 10,
        startCol: insCol,
        endCol: insCol + 'variance-equalized'.length,
        anchorText: 'variance-equalized',
        beforeText: 'We introduce a ',
        afterText: ' recovery protocol'
      },
      proposedText: 'variance-equalized',
      track: { kind: 'insert', text: 'variance-equalized', groupId: 'grp_track_1' },
      createdAt: now - 30_000,
      updatedAt: now - 30_000
    },
    {
      id: 'trk_del_1',
      source: 'track',
      status: 'pending',
      author: 'Bob Coauthor',
      anchor: {
        file: 'main.tex',
        line: 10,
        startCol: delCol,
        endCol: delCol,
        anchorText: '',
        beforeText: 'from low-level ',
        afterText: 'feature scaling.'
      },
      proposedText: '',
      track: { kind: 'delete', text: 'isotropic ', groupId: 'grp_track_2' },
      createdAt: now - 20_000,
      updatedAt: now - 20_000
    }
  ]

  void line10
  return { version: 1, threads, suggestions }
}

function buildHarnessHtml(initialTex, initialReviewState, pdfBase64) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Lumen TeX Visual Harness</title>
<base href="/">
<link rel="stylesheet" href="vendor/katex/katex.min.css">
<link rel="stylesheet" href="editor.css">
<link rel="stylesheet" href="preview.css">
</head>
<body>
<div id="app"></div>
<script>
(() => {
  const initialTex = ${JSON.stringify(initialTex)};
  let reviewState = ${JSON.stringify(initialReviewState)};
  let treePrefs = { viewMode: 'categories', hiddenPaths: ['venue_kit'], customGroups: [] };
  const pdfBase64 = ${JSON.stringify(pdfBase64)};
  const storageMap = new Map();
  const listeners = new Map();
  const pluginListeners = new Map();

  function emit(map, key, payload) {
    const arr = map.get(key) || [];
    for (const fn of arr) fn(payload);
  }

  let docValue = initialTex;
  const docSession = {
    get value() { return docValue; },
    readOnly: false,
    change(next) { docValue = next; },
    async flush() {},
    onReplace() { return { dispose() {} }; },
    dispose() {}
  };

  window.orca = {
    document: {
      session() { return docSession; }
    },
    settings: {
      async get() {
        return {
          autoCompile: false,
          reviewAuthor: 'Harness Reviewer',
          pdfReaderMode: 'paper',
          agentEditLens: true,
          layoutDiffFlash: true,
          venueBudgetAuto: true
        };
      },
      onDidChange() { return { dispose() {} }; }
    },
    storage: {
      async get(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
      async set(k, v) { storageMap.set(k, v); },
      async delete(k) { storageMap.delete(k); },
      async keys() { return Array.from(storageMap.keys()); }
    },
    secrets: {
      async get() { return null; },
      async set() {},
      async delete() {}
    },
    host: {
      has() { return false; },
      async call() { return null; }
    },
    shell: {
      async openExternal() {}
    },
    files: {
      async saveAs() {}
    },
    on(event, fn) {
      const arr = listeners.get(event) || [];
      arr.push(fn);
      listeners.set(event, arr);
      return { dispose() {} };
    },
    plugin: {
      on(event, fn) {
        const arr = pluginListeners.get(event) || [];
        arr.push(fn);
        pluginListeners.set(event, arr);
        return { dispose() {} };
      },
      async request(name, data) {
        switch (name) {
          case 'latex.attach':
            return {
              sessionId: 'harness-1',
              projectDir: '/tmp/lumen-harness',
              rel: 'main.tex',
              workspaceId: 'ws-harness',
              isRemote: false,
              state: {
                status: 'idle',
                version: 1,
                rev: 0,
                chunks: 0,
                engine: 'xelatex',
                isRemote: false
              }
            };
          case 'latex.compile':
            return {
              status: 'ready',
              version: 2,
              rev: 1,
              chunks: 1,
              engine: 'xelatex',
              isRemote: false,
              durationMs: 240,
              result: { produced: true, issues: [] }
            };
          case 'latex.chunk':
            return { data: pdfBase64 };
          case 'image.read': {
            const pngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aW1QAAAAASUVORK5CYII=';
            return {
              found: true,
              path: 'fig1.png',
              mime: 'image/png',
              size: 68,
              mtimeMs: 1700000000000,
              data: pngB64,
              next: null
            };
          }
          case 'latex.project':
            return {
              rootDir: '/tmp/lumen-harness',
              mainFile: 'main.tex',
              documentClass: 'article',
              documentClassOptions: ['11pt'],
              packages: ['amsmath', 'booktabs'],
              bodyWordCount: 1850,
              abstractWordCount: 120,
              outline: [
                { title: 'Introduction', kind: 'section', file: 'main.tex', rel: 'main.tex', line: 7, endLine: 10, words: 420 },
                { title: 'Method', kind: 'section', file: 'main.tex', rel: 'main.tex', line: 11, endLine: 17, words: 780 },
                { title: 'Experiments', kind: 'section', file: 'main.tex', rel: 'main.tex', line: 18, endLine: 25, words: 650 }
              ],
              labels: [
                { name: 'eq:obj', kind: 'equation', file: 'main.tex', rel: 'main.tex', line: 14, context: 'Regularized objective' },
                { name: 'fig:setup', kind: 'figure', env: 'figure', file: 'main.tex', rel: 'main.tex', line: 22, envStartLine: 20, envEndLine: 25, caption: 'Pipeline with $\\alpha$-scaling.', graphics: ['fig1.png'], context: 'Pipeline figure' }
              ],
              citations: [{ key: 'kriegeskorte2008', author: 'Kriegeskorte', year: '2008', title: 'Representational similarity analysis', venue: 'Frontiers' }],
              files: { tex: ['main.tex'], bib: [], images: ['fig1.png'] }
            };
          case 'project.listFiles':
            return {
              projectDir: '/tmp/lumen-harness',
              isRemote: false,
              dirs: ['sections', 'figs', 'venue_kit'],
              files: [
                { rel: 'main.tex', name: 'main.tex', editable: true, category: 'tex', size: initialTex.length, mtimeMs: 1700000000000 },
                { rel: 'sections/method.tex', name: 'method.tex', editable: true, category: 'tex', size: 1024, mtimeMs: 1700000000000 },
                { rel: 'references.bib', name: 'references.bib', editable: true, category: 'bib', size: 640, mtimeMs: 1700000000000 },
                { rel: 'figs/fig1.png', name: 'fig1.png', editable: false, category: 'image', size: 4200, mtimeMs: 1700000000000 },
                { rel: 'venue_kit/example_paper.tex', name: 'example_paper.tex', editable: true, category: 'tex', size: 2048, mtimeMs: 1700000000000 },
                { rel: 'venue_kit/venue.sty', name: 'venue.sty', editable: true, category: 'style', size: 1200, mtimeMs: 1700000000000 }
              ]
            };
          case 'project.getTreePrefs':
            return treePrefs;
          case 'project.setTreePrefs':
            treePrefs = {
              viewMode: data?.viewMode === 'folders' ? 'folders' : 'categories',
              hiddenPaths: Array.isArray(data?.hiddenPaths) ? data.hiddenPaths : treePrefs.hiddenPaths,
              customGroups: Array.isArray(data?.customGroups) ? data.customGroups : treePrefs.customGroups
            };
            return treePrefs;
          case 'review.load':
            return reviewState;
          case 'review.apply':
            return { ok: true, state: reviewState };
          case 'collab.detect':
            return {
              projectDir: '/tmp/lumen-harness',
              tier: 'overleaf',
              tierLabel: 'Overleaf',
              readiness: 'ready',
              ahead: 1,
              behind: 0,
              branch: 'master'
            };
          case 'latex.preflight':
            return {
              mode: 'blind',
              venue: 'neurips',
              blockers: [],
              anonymity: [],
              warnings: [{ id: 'w1', category: 'warning', rule: 'todo', file: 'main.tex', line: 19, message: 'Sample preflight warning' }],
              checkedAt: Date.now()
            };
          case 'latex.wait':
            return new Promise(() => {});
          case 'latex.update':
          case 'latex.visibility':
          case 'latex.detach':
          case 'statusBar.sync':
            return { ok: true };
          case 'latex.syncForwardBatch':
            return { hits: (data?.targets || []).map(() => null) };
          default:
            return {};
        }
      }
    }
  };

  window.__lumenHarness = {
    setTheme(theme) {
      document.documentElement.classList.toggle('dark', theme === 'dark');
      emit(listeners, 'theme', theme);
    }
  };
})();
</script>
<script type="module" src="app.js"></script>
</body>
</html>`
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.png': 'image/png'
}

const { outDir: requestedOutDir } = parseArgs(process.argv)
const tempOutDir = requestedOutDir ? '' : mkdtempSync(join(tmpdir(), 'lumen-visual-review-'))
const outDir = requestedOutDir || tempOutDir
mkdirSync(outDir, { recursive: true })

const chromiumPath = findChromiumExecutable()
if (!chromiumPath) {
  console.error('No Chromium executable found under ~/Library/Caches/ms-playwright or PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH')
  process.exit(1)
}

const sampleTex = buildSampleTexDoc()
const sampleReview = buildClusteredReviewState(sampleTex)
const samplePdfBase64 = buildSamplePdfBytes().toString('base64')
const harnessHtml = buildHarnessHtml(sampleTex, sampleReview, samplePdfBase64)

const server = createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0]
  if (urlPath === '/harness.html' || urlPath === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(harnessHtml)
    return
  }
  const rel = urlPath.replace(/^\/+/, '')
  const target = resolve(EDITOR_DIR, rel)
  if (!target.startsWith(EDITOR_DIR) || !existsSync(target)) {
    res.writeHead(404)
    res.end('Not found')
    return
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(target)] || 'application/octet-stream' })
  res.end(readFileSync(target))
})

await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
const addr = server.address()
const baseUrl = `http://127.0.0.1:${addr.port}/harness.html`

const pyDriver = String.raw`
import json, math, os, sys, time
from playwright.sync_api import sync_playwright

url = sys.argv[1]
out_dir = sys.argv[2]
exec_path = sys.argv[3]

results = {"checks": [], "screenshots": [], "failures": []}

def record(name, passed, detail):
    results["checks"].append({"name": name, "passed": bool(passed), "detail": detail})
    if not passed:
        results["failures"].append(f"{name}: {detail}")

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=exec_path)
    context = browser.new_context(viewport={"width": 1280, "height": 800})
    page = context.new_page()
    console_errors = []
    page.on("pageerror", lambda err: console_errors.append(f"pageerror: {err}"))
    page.on("console", lambda msg: console_errors.append(f"console.{msg.type}: {msg.text}") if msg.type == "error" else None)
    page.goto(url, wait_until="domcontentloaded")
    page.wait_for_selector(".cm-editor .cm-content", timeout=15000)
    page.wait_for_timeout(700)

    # ---- 0. First-Run Welcome Card + Compile CTA check
    welcome_info = page.evaluate("""() => {
      const card = document.querySelector('.lt-welcome-card');
      const engine = document.querySelector('.lt-welcome-engine')?.textContent || '';
      const tips = document.querySelectorAll('.lt-welcome-tip').length;
      return { visible: Boolean(card && !card.hidden), engine, tips };
    }""")
    record(
        "first_run_welcome_card",
        welcome_info["visible"] and "xelatex" in welcome_info["engine"].lower() and welcome_info["tips"] >= 3,
        json.dumps(welcome_info)
    )
    if welcome_info["visible"]:
        page.click(".lt-welcome-compile")
        page.wait_for_timeout(450)

    # ---- 1. Wide Review Rail check at 1280x800 (hide PDF so editor col >= 640px and rail expands inline)
    page.click(".lt-toolbar .lt-toggle-btn[title*='PDF']")
    page.wait_for_timeout(150)
    page.click(".lt-review-btn")
    try:
        page.wait_for_selector(".lt-review-rail:not([hidden]) .lt-rail-card", timeout=5000)
    except Exception as exc:
        diag = page.evaluate("""() => ({
          railHidden: document.querySelector('.lt-review-rail')?.hidden,
          railClasses: document.querySelector('.lt-review-rail')?.className,
          railHtml: document.querySelector('.lt-review-rail')?.innerHTML?.slice(0, 600),
          toolbarText: document.querySelector('.lt-review-btn')?.textContent
        })""")
        raise RuntimeError(f"Rail card not visible: {diag}; console={console_errors}") from exc
    page.wait_for_timeout(350)

    # Check 12 clustered cards: zero rect intersections
    cards_info = page.evaluate("""() => {
      const cards = Array.from(document.querySelectorAll('.lt-rail-track .lt-rail-card'));
      const rects = cards.map(el => {
        const r = el.getBoundingClientRect();
        return { id: el.dataset.cardId, top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height };
      });
      const overlaps = [];
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i], b = rects[j];
          if (!(a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5 || a.right <= b.left + 0.5 || b.left >= a.right - 0.5)) {
            overlaps.push([a.id, b.id, a.bottom - b.top]);
          }
        }
      }
      const rail = document.querySelector('.lt-review-rail');
      return { count: rects.length, overlaps, narrow: rail?.classList.contains('lt-rail-narrow'), rects };
    }""")
    record("12_clustered_cards_rendered", cards_info["count"] >= 12, f"count={cards_info['count']}, narrow={cards_info['narrow']}")
    record("zero_card_rect_intersections", len(cards_info["overlaps"]) == 0, f"overlaps={cards_info['overlaps']}")

    # Check alignment to coordsAtPos within +-2px for the first (undisplaced) card of cluster 1 (line 8)
    align_info = page.evaluate("""() => {
      const vp = document.querySelector('.lt-rail-viewport');
      const lines = Array.from(document.querySelectorAll('.cm-line'));
      const line8 = lines.find(el => (el.textContent || '').includes('Representational alignment'));
      const card1 = document.querySelector('.lt-rail-track .lt-rail-card[data-card-id="t_cluster_1"]');
      if (!line8 || !card1 || !vp) return { ok: false, reason: 'missing elements' };
      const lineTop = line8.getBoundingClientRect().top;
      const cardTop = card1.getBoundingClientRect().top;
      const vpPadTop = parseFloat(getComputedStyle(vp).paddingTop) || 0;
      const range = document.createRange();
      const walker = document.createTreeWalker(line8, NodeFilter.SHOW_TEXT);
      const tn = walker.nextNode();
      let coordsTop = lineTop;
      if (tn) {
        range.setStart(tn, 0);
        range.setEnd(tn, 1);
        coordsTop = range.getBoundingClientRect().top;
      }
      return {
        ok: true,
        lineTop,
        coordsTop,
        cardTop,
        deltaFromLine: cardTop - lineTop,
        deltaFromCoords: cardTop - coordsTop,
        vpPadTop
      };
    }""")
    record(
        "cluster_card_alignment_pm2px",
        align_info.get("ok") and abs(align_info.get("deltaFromCoords", 999)) <= 2.0,
        json.dumps(align_info)
    )

    # Screenshot 1280 light with Review Rail
    shot_1280_light = os.path.join(out_dir, "harness-1280-light-rail.png")
    page.screenshot(path=shot_1280_light)
    results["screenshots"].append(shot_1280_light)

    # Check -600 +-1 px scroll sync (measure both track transform & card rect delta)
    scroll_sync = page.evaluate("""() => {
      const scroller = document.querySelector('.cm-scroller');
      const track = document.querySelector('.lt-rail-track');
      const card = document.querySelector('.lt-rail-track .lt-rail-card[data-card-id="t_cluster_1"]');
      const beforeCard = card.getBoundingClientRect().top;
      const beforeTrack = track.getBoundingClientRect().top;
      scroller.scrollTop = 600;
      return { beforeCard, beforeTrack, beforeTransform: track.style.transform };
    }""")
    page.wait_for_timeout(180)
    after_scroll = page.evaluate("""() => {
      const scroller = document.querySelector('.cm-scroller');
      const track = document.querySelector('.lt-rail-track');
      const card = document.querySelector('.lt-rail-track .lt-rail-card[data-card-id="t_cluster_1"]');
      return {
        afterCard: card.getBoundingClientRect().top,
        afterTrack: track.getBoundingClientRect().top,
        afterTransform: track.style.transform,
        scrollTop: scroller.scrollTop
      };
    }""")
    track_delta = after_scroll["afterTrack"] - scroll_sync["beforeTrack"]
    card_delta = after_scroll["afterCard"] - scroll_sync["beforeCard"]
    expected_delta = -after_scroll["scrollTop"]
    record(
        "scroll_sync_minus600_pm1px",
        abs(track_delta - expected_delta) <= 1.0 and abs(after_scroll["scrollTop"] - 600) <= 1.0,
        f"scrollTop={after_scroll['scrollTop']}, trackDelta={track_delta:.2f}, cardDelta={card_delta:.2f}, expected={expected_delta:.2f}, beforeT={scroll_sync['beforeTransform']}, afterT={after_scroll['afterTransform']}"
    )

    # Reset scroll to 0
    page.evaluate("document.querySelector('.cm-scroller').scrollTop = 0")
    page.wait_for_timeout(120)

    # Check Code <-> Visual re-alignment < 250 ms
    def measure_realign(mode):
        t_start = time.monotonic()
        page.click(f".lt-seg-btn[data-mode='{mode}']")
        try:
            page.wait_for_function("""() => {
              const cards = Array.from(document.querySelectorAll('.lt-rail-track .lt-rail-card'));
              if (cards.length < 12) return false;
              const rects = cards.map(el => el.getBoundingClientRect());
              for (let i = 0; i < rects.length; i++) {
                for (let j = i + 1; j < rects.length; j++) {
                  if (!(rects[i].bottom <= rects[j].top + 0.5 || rects[j].bottom <= rects[i].top + 0.5)) return false;
                }
              }
              return true;
            }""", timeout=1500)
            return ((time.monotonic() - t_start) * 1000.0, None)
        except Exception:
            diag = page.evaluate("""() => {
              const cards = Array.from(document.querySelectorAll('.lt-rail-track .lt-rail-card'));
              const rects = cards.map(el => ({ id: el.dataset.cardId, top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom }));
              const overlaps = [];
              for (let i = 0; i < rects.length; i++) {
                for (let j = i + 1; j < rects.length; j++) {
                  if (!(rects[i].bottom <= rects[j].top + 0.5 || rects[j].bottom <= rects[i].top + 0.5)) {
                    overlaps.push([rects[i].id, rects[j].id, rects[i].bottom - rects[j].top]);
                  }
                }
              }
              return { count: cards.length, overlaps };
            }""")
            return (9999.0, diag)

    to_code_ms, code_err = measure_realign('code')
    to_visual_ms, vis_err = measure_realign('visual')
    record(
        "code_visual_realignment_under_250ms",
        code_err is None and vis_err is None and to_code_ms < 250.0 and to_visual_ms < 250.0,
        f"toCodeMs={to_code_ms:.1f}, codeErr={code_err}, toVisualMs={to_visual_ms:.1f}, visErr={vis_err}"
    )

    # ---- 2. Selection Pill non-overlap against Range.getClientRects()
    page.bring_to_front()
    page.click(".lt-rail-tab:not(.is-active)")
    page.wait_for_timeout(50)
    page.click(".lt-rail-tab:first-child")
    page.wait_for_timeout(120)
    line_box = page.evaluate("""() => {
      const lines = Array.from(document.querySelectorAll('.cm-line'));
      const line = lines.find(el => (el.textContent || '').includes('standard linear probing')) || lines[3];
      const r = line.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    }""")
    page.mouse.click(line_box["x"] + 20, line_box["y"] + line_box["height"] / 2)
    page.wait_for_timeout(100)
    for _ in range(14):
        page.keyboard.press("Shift+ArrowRight")
    page.wait_for_timeout(200)

    pill_check = page.evaluate("""() => {
      const pill = document.querySelector('.lt-sel-pill');
      if (!pill) {
        return {
          found: false,
          hasFocus: document.hasFocus(),
          activeEl: document.activeElement?.className,
          tooltips: Array.from(document.querySelectorAll('.cm-tooltip')).map(t => t.className),
          selCount: document.querySelectorAll('.cm-selectionBackground').length
        };
      }
      const pr = pill.getBoundingClientRect();
      const sel = window.getSelection();
      const selRects = [];
      if (sel && sel.rangeCount > 0) {
        for (const r of sel.getRangeAt(0).getClientRects()) {
          if (r.width > 0 && r.height > 0) selRects.push({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
        }
      }
      for (const el of document.querySelectorAll('.cm-selectionBackground')) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) selRects.push({ top: r.top, bottom: r.bottom, left: r.left, right: r.right });
      }
      const overlaps = [];
      for (const sr of selRects) {
        const hit = !(pr.bottom <= sr.top + 0.5 || sr.bottom <= pr.top + 0.5 || pr.right <= sr.left + 0.5 || sr.right <= pr.left + 0.5);
        if (hit) overlaps.push({ pill: { top: pr.top, bottom: pr.bottom, left: pr.left, right: pr.right }, sel: sr });
      }
      return { found: true, selRectCount: selRects.length, overlaps, pillRect: { top: pr.top, bottom: pr.bottom, left: pr.left, right: pr.right } };
    }""")
    record(
        "selection_pill_no_overlap",
        pill_check.get("found") and pill_check.get("selRectCount", 0) > 0 and len(pill_check.get("overlaps", [])) == 0,
        json.dumps(pill_check)
    )
    shot_pill = os.path.join(out_dir, "harness-sel-pill.png")
    page.screenshot(path=shot_pill)
    results["screenshots"].append(shot_pill)

    # Clear selection
    page.keyboard.press("Escape")
    page.wait_for_timeout(100)

    # ---- 3. Contrast checks (>= 4.5:1) on track/avatar tokens + overflow across 1280 & 900 light & dark
    # Enable PDF pane back so layout at 1280 & 900 exercises full split + narrow rail
    page.click(".lt-toolbar .lt-toggle-btn[title*='PDF']")
    page.wait_for_timeout(200)

    rail_pdf_1280 = page.evaluate("""() => {
      const rail = document.querySelector('.lt-review-rail');
      if (!rail || rail.hidden) return { ok: false, reason: 'rail hidden' };
      const railRect = rail.getBoundingClientRect();
      const narrow = rail.classList.contains('lt-rail-narrow');
      const lines = Array.from(document.querySelectorAll('.cm-line'));
      const intersections = [];
      for (const line of lines) {
        const lr = line.getBoundingClientRect();
        if (lr.width <= 0 || lr.height <= 0) continue;
        const hit = !(
          lr.bottom <= railRect.top + 0.5 ||
          railRect.bottom <= lr.top + 0.5 ||
          lr.right <= railRect.left + 0.5 ||
          railRect.right <= lr.left + 0.5
        );
        if (hit) {
          intersections.push({
            text: (line.textContent || '').slice(0, 40),
            lineRight: lr.right,
            railLeft: railRect.left
          });
        }
      }
      return {
        ok: true,
        narrow,
        railRect: { left: railRect.left, right: railRect.right, width: railRect.width },
        lineCount: lines.length,
        intersections
      };
    }""")
    record(
        "review_rail_1280_with_pdf_narrow_no_line_clip",
        bool(
            rail_pdf_1280.get("ok")
            and rail_pdf_1280.get("narrow")
            and rail_pdf_1280.get("lineCount", 0) > 0
            and len(rail_pdf_1280.get("intersections", [])) == 0
        ),
        json.dumps(rail_pdf_1280)
    )

    contrast_js = """() => {
      function parseRgb(str) {
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.fillStyle = '#000000';
        ctx.fillStyle = str;
        const m = ctx.fillStyle.match(/^#([0-9a-f]{6})$/i);
        if (m) {
          const n = parseInt(m[1], 16);
          return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
        }
        const rgba = str.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)(?:,\\s*([\\d.]+))?\\)/);
        if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), rgba[4] !== undefined ? Number(rgba[4]) : 1];
        // Use temp element computed color via canvas pixel readback for oklch/color-mix
        return null;
      }
      function sampleColor(cssColor) {
        const c = document.createElement('canvas');
        c.width = 1; c.height = 1;
        const ctx = c.getContext('2d');
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = cssColor;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return [d[0], d[1], d[2], d[3] / 255];
      }
      function blendOver(fg, bg) {
        const a = fg[3];
        return [
          fg[0] * a + bg[0] * (1 - a),
          fg[1] * a + bg[1] * (1 - a),
          fg[2] * a + bg[2] * (1 - a),
          1
        ];
      }
      function lum(rgb) {
        const f = v => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        };
        return 0.2126 * f(rgb[0]) + 0.7152 * f(rgb[1]) + 0.0722 * f(rgb[2]);
      }
      function ratio(c1, c2) {
        const l1 = lum(c1), l2 = lum(c2);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      }
      function effectiveBg(el) {
        let cur = el;
        const chain = [];
        while (cur && cur.nodeType === 1) {
          chain.unshift(getComputedStyle(cur).backgroundColor);
          cur = cur.parentElement;
        }
        let bg = document.documentElement.classList.contains('dark') ? [13, 17, 23, 1] : [255, 255, 255, 1];
        for (const c of chain) {
          const s = sampleColor(c);
          if (s[3] > 0) bg = blendOver(s, bg);
        }
        return bg;
      }

      const out = {};
      const av = document.querySelector('.lt-rail-avatar');
      if (av) {
        const cs = getComputedStyle(av);
        const fg = sampleColor(cs.color);
        const bg = effectiveBg(av);
        out.avatar = { color: cs.color, bgCss: cs.backgroundColor, ratio: Number(ratio(fg, bg).toFixed(2)), inlineBgVar: av.style.getPropertyValue('--lt-avatar-bg') };
      }
      const ins = document.querySelector('.cm-lt-track-ins');
      if (ins) {
        const cs = getComputedStyle(ins);
        const fg = sampleColor(cs.color);
        const bg = effectiveBg(ins);
        out.trackIns = { color: cs.color, bgCss: cs.backgroundColor, ratio: Number(ratio(fg, bg).toFixed(2)) };
      }
      const del = document.querySelector('.cm-lt-track-del');
      if (del) {
        const cs = getComputedStyle(del);
        const fg = sampleColor(cs.color);
        const bg = effectiveBg(del);
        out.trackDel = { color: cs.color, bgCss: cs.backgroundColor, ratio: Number(ratio(fg, bg).toFixed(2)) };
      }
      const pre = document.querySelector('.cm-rt-preamble-fold-label');
      if (pre) {
        const cs = getComputedStyle(pre);
        const fg = sampleColor(cs.color);
        const bg = effectiveBg(pre);
        out.preambleFold = { color: cs.color, bgCss: getComputedStyle(pre.parentElement).backgroundColor, ratio: Number(ratio(fg, bg).toFixed(2)) };
      }
      return out;
    }"""

    for theme in ["light", "dark"]:
        page.evaluate(f"window.__lumenHarness.setTheme('{theme}')")
        if theme == "dark":
            # Force dark body/root tokens when Orca host vars aren't injected
            page.evaluate("""() => {
              const s = document.documentElement.style;
              s.setProperty('--orca-background', '#0d1117');
              s.setProperty('--orca-foreground', '#e6edf3');
              s.setProperty('--orca-card', '#161b22');
              s.setProperty('--orca-card-foreground', '#e6edf3');
              s.setProperty('--orca-border', '#30363d');
              s.setProperty('--orca-muted-foreground', '#8b949e');
              s.setProperty('--orca-accent', '#21262d');
              s.setProperty('--orca-popover', '#161b22');
              s.setProperty('--orca-popover-foreground', '#e6edf3');
            }""")
        else:
            page.evaluate("document.documentElement.removeAttribute('style')")

        for width, height in [(1280, 800), (900, 700)]:
            page.set_viewport_size({"width": width, "height": height})
            page.wait_for_timeout(200)
            ov = page.evaluate("""() => ({
              scrollWidth: document.documentElement.scrollWidth,
              clientWidth: document.documentElement.clientWidth,
              overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
            })""")
            record(f"no_horizontal_overflow_{theme}_{width}", not ov["overflow"], json.dumps(ov))

        # Temporarily widen editor to inspect wide rail & avatar contrast in this theme
        page.set_viewport_size({"width": 1280, "height": 800})
        page.click(".lt-toolbar .lt-toggle-btn[title*='PDF']")
        page.wait_for_timeout(200)
        if theme == "dark":
            shot_1280_dark = os.path.join(out_dir, "harness-1280-dark-rail.png")
            page.screenshot(path=shot_1280_dark)
            results["screenshots"].append(shot_1280_dark)
        contrast = page.evaluate(contrast_js)
        for key, val in contrast.items():
            record(f"contrast_{theme}_{key}_ge_4_5", val["ratio"] >= 4.5, json.dumps(val))
        page.click(".lt-toolbar .lt-toggle-btn[title*='PDF']")
        page.wait_for_timeout(150)

    # Screenshot at 900px light
    page.evaluate("window.__lumenHarness.setTheme('light'); document.documentElement.removeAttribute('style');")
    page.set_viewport_size({"width": 900, "height": 700})
    page.wait_for_timeout(200)
    shot_900 = os.path.join(out_dir, "harness-900-light.png")
    page.screenshot(path=shot_900)
    results["screenshots"].append(shot_900)

    # Extra state screenshots at 1280x800: Suggesting mode, Preflight tab, Focus mode
    page.set_viewport_size({"width": 1280, "height": 800})
    page.wait_for_timeout(150)
    # Suggesting mode: click Suggesting button, type an insertion
    sug_btn = page.locator(".lt-suggesting-switch button", has_text="Suggesting")
    if sug_btn.count() > 0:
        sug_btn.click()
        line_box2 = page.evaluate("""() => {
          const lines = Array.from(document.querySelectorAll('.cm-line'));
          const line = lines.find(el => (el.textContent || '').includes('Representational alignment')) || lines[3];
          const r = line.getBoundingClientRect();
          return { x: r.left, y: r.top, height: r.height };
        }""")
        page.mouse.click(line_box2["x"] + 90, line_box2["y"] + line_box2["height"] / 2)
        page.keyboard.type("new ")
        page.wait_for_timeout(250)
        shot_sug = os.path.join(out_dir, "harness-suggesting.png")
        page.screenshot(path=shot_sug)
        results["screenshots"].append(shot_sug)

    # Preflight tab via Toolbar overflow menu
    overflow_btn = page.locator(".lt-more-btn")
    record("toolbar_overflow_button_present", overflow_btn.count() > 0, f"count={overflow_btn.count()}")
    if overflow_btn.count() > 0:
        overflow_btn.click()
        page.wait_for_timeout(120)
        shot_ov = os.path.join(out_dir, "harness-overflow.png")
        page.screenshot(path=shot_ov)
        results["screenshots"].append(shot_ov)
        menu_items = page.locator(".lt-overflow-menu .lt-overflow-item").count()
        record("toolbar_overflow_menu_populated", menu_items >= 6, f"menuItems={menu_items}")
        preflight_item = page.locator(".lt-overflow-menu .lt-overflow-item", has_text="Preflight")
        if preflight_item.count() > 0:
            preflight_item.click()
            page.wait_for_timeout(250)
            pf_summary = page.evaluate("() => document.querySelector('.lt-diagnostics-drawer .lt-drawer-summary')?.textContent || ''")
            record("preflight_header_summary_updated", "No errors or warnings" not in pf_summary, f"summary={pf_summary}")
            diag_tabs_info = page.evaluate("""() => {
              const tabs = Array.from(document.querySelectorAll('.lt-diagnostics-drawer .lt-diag-tabs .lt-seg-btn'));
              const details = tabs.map(btn => {
                const cs = getComputedStyle(btn);
                const r = btn.getBoundingClientRect();
                const walker = document.createTreeWalker(btn, NodeFilter.SHOW_TEXT);
                const lineTops = [];
                let tn;
                while ((tn = walker.nextNode())) {
                  if (!tn.textContent || !tn.textContent.trim()) continue;
                  const range = document.createRange();
                  range.selectNodeContents(tn);
                  for (const cr of range.getClientRects()) {
                    if (cr.width <= 0 || cr.height <= 0) continue;
                    if (!lineTops.some(t => Math.abs(t - cr.top) <= 2)) lineTops.push(cr.top);
                  }
                }
                return {
                  text: (btn.textContent || '').trim(),
                  whiteSpace: cs.whiteSpace,
                  height: r.height,
                  lineCount: lineTops.length
                };
              });
              const agentSvg = document.querySelector('.lt-agent-edits-chip svg');
              const agentHtml = agentSvg ? agentSvg.innerHTML : '';
              return { details, agentHtml };
            }""")
            tab_details = diag_tabs_info.get("details", [])
            tabs_ok = (
                len(tab_details) == 2
                and tab_details[0].get("text") == "Issues"
                and "Preflight" in tab_details[1].get("text", "")
                and all(
                    t.get("whiteSpace") == "nowrap" and t.get("height", 99) <= 30 and t.get("lineCount", 99) <= 1
                    for t in tab_details
                )
            )
            record("diagnostics_tabs_single_line", tabs_ok, json.dumps(tab_details))
            agent_html = diag_tabs_info.get("agentHtml", "")
            record(
                "orca_agent_icon_svg",
                "<rect" in agent_html and "m12 3-1.9 5.8" not in agent_html,
                json.dumps({"agentHtml": agent_html})
            )
            shot_pre = os.path.join(out_dir, "harness-preflight.png")
            page.screenshot(path=shot_pre)
            results["screenshots"].append(shot_pre)
            close_diag = page.locator(".lt-diagnostics-drawer .lt-icon-btn")
            if close_diag.count() > 0:
                close_diag.first.click()
                page.wait_for_timeout(150)

        # Shortcuts Sheet via Toolbar overflow menu
        overflow_btn.click()
        page.wait_for_timeout(100)
        shortcuts_item = page.locator(".lt-overflow-menu .lt-overflow-item", has_text="Shortcuts")
        if shortcuts_item.count() > 0:
            shortcuts_item.click()
            page.wait_for_timeout(200)
            sc_visible = page.locator(".lt-shortcuts-backdrop:not([hidden]) .lt-shortcuts-group").count()
            record("shortcuts_sheet_modal_groups", sc_visible >= 5, f"groups={sc_visible}")
            close_sc = page.locator(".lt-shortcuts-dialog .lt-icon-btn")
            if close_sc.count() > 0:
                close_sc.first.click()
                page.wait_for_timeout(100)

        # Focus mode via Toolbar overflow menu
        overflow_btn.click()
        page.wait_for_timeout(100)
        focus_item = page.locator(".lt-overflow-menu .lt-overflow-item", has_text="Focus")
        if focus_item.count() > 0:
            focus_item.click()
            page.wait_for_timeout(250)
            shot_focus = os.path.join(out_dir, "harness-focus.png")
            page.screenshot(path=shot_focus)
            results["screenshots"].append(shot_focus)
            exit_btn = page.locator(".lt-focus-exit")
            if exit_btn.count() > 0:
                exit_btn.click()
            else:
                page.keyboard.press("Alt+Shift+F")
            page.wait_for_timeout(150)

    # Figure Peek hover check (hover over .cm-rt-ref or fig:setup token)
    ref_pos = page.evaluate("""() => {
      const chips = Array.from(document.querySelectorAll('.cm-rt-ref'));
      const chip = chips[chips.length - 1];
      if (chip) {
        chip.scrollIntoView({ block: 'center' });
        const r = chip.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }
      return null;
    }""")
    if ref_pos:
        page.mouse.move(ref_pos["x"], ref_pos["y"])
        page.wait_for_timeout(550)
        peek_info = page.evaluate("""() => {
          const tip = document.querySelector('.cm-lt-hover-tooltip');
          return {
            found: Boolean(tip),
            hasJump: Boolean(tip?.querySelector('.cm-lt-hover-jump')),
            hasCaptionKatex: Boolean(tip?.querySelector('.cm-lt-hover-caption .katex')),
            hasImg: Boolean(tip?.querySelector('.lt-pdf-peek-img')),
            text: tip?.textContent || ''
          };
        }""")
        record(
            "figure_peek_tooltip",
            peek_info["found"] and peek_info["hasJump"] and peek_info["hasCaptionKatex"] and peek_info["hasImg"],
            json.dumps(peek_info)
        )
        tb_rect = page.evaluate("""() => {
          const r = document.querySelector('.lt-toolbar')?.getBoundingClientRect();
          return { top: r ? r.top : -1, scrollY: window.scrollY, docScrollTop: document.documentElement.scrollTop };
        }""")
        record("toolbar_not_clipped_after_scroll_into_view", tb_rect["top"] >= 0 and tb_rect["docScrollTop"] == 0, json.dumps(tb_rect))

    # ---- 3b. Project Files Explorer (Categories | Folders + Hidden drawer)
    if overflow_btn.count() > 0:
        overflow_btn.click()
        page.wait_for_timeout(120)
        files_item = page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='files']")
        if files_item.count() > 0:
            files_item.first.click()
            page.wait_for_timeout(200)
            cat_info = page.evaluate("""() => {
              const sidebar = document.querySelector('.lt-file-sidebar:not([hidden])');
              if (!sidebar) return { open: false };
              const hiddenHeader = sidebar.querySelector('.lt-hidden-group .lt-file-group-header');
              if (hiddenHeader) hiddenHeader.click();
              const hiddenText = sidebar.querySelector('.lt-hidden-group')?.textContent || '';
              const modeBtns = Array.from(sidebar.querySelectorAll('.lt-sidebar-seg button')).map(b => b.textContent?.trim());
              return {
                open: true,
                modeBtns,
                hasHiddenKit: hiddenText.includes('venue_kit'),
                overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
              };
            }""")
            page.wait_for_timeout(120)
            shot_cat = os.path.join(out_dir, "harness-files-categories.png")
            page.screenshot(path=shot_cat)
            results["screenshots"].append(shot_cat)
            folders_seg = page.locator(".lt-file-sidebar .lt-sidebar-seg button", has_text="Folders")
            if folders_seg.count() > 0:
                folders_seg.first.click()
                page.wait_for_timeout(200)
            folders_info = page.evaluate("""() => {
              const sidebar = document.querySelector('.lt-file-sidebar:not([hidden])');
              if (!sidebar) return { open: false };
              const folderNames = Array.from(sidebar.querySelectorAll('.lt-folder-row')).map(r => r.textContent?.trim() || '');
              return {
                open: true,
                folderCount: folderNames.length,
                hasSections: folderNames.some(t => t.includes('sections')),
                hasHiddenKitInMain: folderNames.some(t => t.includes('venue_kit') && !t.includes('Hidden')),
                overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth
              };
            }""")
            shot_fld = os.path.join(out_dir, "harness-files-folders.png")
            page.screenshot(path=shot_fld)
            results["screenshots"].append(shot_fld)
            record(
                "files_explorer_categories_and_folders",
                bool(cat_info.get("open"))
                and bool(cat_info.get("hasHiddenKit"))
                and not bool(cat_info.get("overflow"))
                and bool(folders_info.get("hasSections"))
                and not bool(folders_info.get("overflow")),
                json.dumps({"categories": cat_info, "folders": folders_info})
            )
            close_files = page.locator(".lt-file-sidebar .lt-file-sidebar-header .lt-icon-btn").last
            if close_files.count() > 0:
                close_files.click()
                page.wait_for_timeout(120)

    # ---- 4. prefers-reduced-motion honored
    page.emulate_media(reduced_motion="reduce")
    page.wait_for_timeout(100)
    rm_info = page.evaluate("""() => {
      const card = document.querySelector('.lt-rail-card');
      const div = document.querySelector('.lt-split-divider');
      return {
        matchesMedia: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
        cardTransition: card ? getComputedStyle(card).transitionDuration : null,
        dividerTransition: div ? getComputedStyle(div).transitionDuration : null
      };
    }""")
    record(
        "prefers_reduced_motion_honored",
        rm_info["matchesMedia"] and rm_info["cardTransition"] == "0s" and rm_info["dividerTransition"] == "0s",
        json.dumps(rm_info)
    )
    record("zero_uncaught_pageerrors", len(console_errors) == 0, f"errors={console_errors}")

    browser.close()

print(json.dumps(results, indent=2))
if results["failures"]:
    sys.exit(2)
`

const exitCode = await new Promise((resolveExit) => {
  const child = spawn('python3', ['-', baseUrl, outDir, chromiumPath], {
    stdio: ['pipe', 'pipe', 'pipe']
  })
  child.stdout.on('data', (d) => process.stdout.write(d))
  child.stderr.on('data', (d) => process.stderr.write(d))
  child.stdin.write(pyDriver)
  child.stdin.end()
  child.on('close', (code) => resolveExit(code ?? 1))
})

server.close()
if (tempOutDir) {
  rmSync(tempOutDir, { recursive: true, force: true })
}
process.exitCode = exitCode
