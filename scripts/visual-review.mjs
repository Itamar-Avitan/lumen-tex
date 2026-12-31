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

  const settingsState = {
    autoCompile: false,
    reviewAuthor: 'Harness Reviewer',
    pdfReaderMode: 'paper',
    agentEditLens: true,
    layoutDiffFlash: true,
    venueBudgetAuto: true,
    draftMode: false
  };
  const settingsListeners = new Set();

  window.orca = {
    document: {
      session() { return docSession; }
    },
    settings: {
      async get() {
        return { ...settingsState };
      },
      async set(k, v) {
        settingsState[k] = v;
        for (const fn of settingsListeners) fn();
      },
      onDidChange(fn) {
        settingsListeners.add(fn);
        return { dispose() { settingsListeners.delete(fn); } };
      }
    },
    storage: {
      async get(k) {
        if (window.__failStorageGet && k.includes('instructions')) throw new Error('storage read failed');
        return storageMap.has(k) ? storageMap.get(k) : null;
      },
      async set(k, v) { storageMap.set(k, v); },
      async delete(k) { storageMap.delete(k); },
      async keys() { return Array.from(storageMap.keys()); }
    },
    secrets: {
      async get(key) { (window.__secretGets ||= []).push(key); return null; },
      async set(key, value) { (window.__stored ||= {})[key] = value; },
      async delete(key) { delete (window.__stored ||= {})[key]; }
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
        (window.__lumenRpcCalls || (window.__lumenRpcCalls = [])).push({ name, data });
        const mock = window.__lumenHarnessMock || {};
        switch (name) {
          case 'tex.tools':
            return {
              found: !window.__lumenHarness?.missingTools,
              distribution: 'TeX Live 2025',
              engines: window.__lumenHarness?.missingTools ? [] : ['xelatex', 'pdflatex'],
              converter: null,
              postscript: false,
              message: null
            };
          case 'project.readFile': {
            const rel = String(data?.rel || '');
            if (window.__slowRead) await new Promise((r) => setTimeout(r, window.__slowRead));
            const map = window.__lumenHarnessFiles || (window.__lumenHarnessFiles = {
              'sections/method.tex': '\\\\section{Method}\\nSecondary file initial content.\\n',
              'references.bib': '@article{kriegeskorte2008,\\n  title={Representational similarity analysis},\\n  author={Kriegeskorte, Nikolaus},\\n  year={2008}\\n}\\n'
            });
            const text = map[rel] ?? '% empty\\n';
            return { rel, text, sha256: 'sha-' + rel, size: text.length, mtimeMs: 1700000000000 };
          }
          case 'project.writeFile': {
            const rel = String(data?.rel || '');
            const text = String(data?.text || '');
            const map = window.__lumenHarnessFiles || (window.__lumenHarnessFiles = {});
            const written = window.__lumenHarnessWrittenFiles || (window.__lumenHarnessWrittenFiles = []);
            map[rel] = text;
            written.push(rel);
            return { ok: true, rel, sha256: 'sha-written-' + rel, size: text.length, mtimeMs: Date.now() };
          }
          case 'project.createFile': {
            const rel = String(data?.rel || '');
            const text = String(data?.text || '');
            const map = window.__lumenHarnessFiles || (window.__lumenHarnessFiles = {});
            const created = window.__lumenHarnessCreatedFiles || (window.__lumenHarnessCreatedFiles = []);
            map[rel] = text;
            created.push(rel);
            return { ok: true, rel, sha256: 'sha-created-' + rel, size: text.length, mtimeMs: Date.now() };
          }
          case 'bib.zoteroStatus':
            return { running: false, betterBibTex: false, endpoint: 'http://127.0.0.1:23119' };
          case 'bib.search':
            return {
              ok: true,
              results: [
                {
                  doi: '10.48550/arXiv.2010.11929',
                  title: 'An Image is Worth 16x16 Words: Transformers for Image Recognition at Scale',
                  authors: 'Dosovitskiy, Alexey',
                  year: '2021',
                  venue: 'ICLR',
                  key: 'dosovitskiy2021vit',
                  bibtex: '@inproceedings{dosovitskiy2021vit,\\n  author = {Dosovitskiy, Alexey},\\n  title = {An Image is Worth 16x16 Words: Transformers for Image Recognition at Scale},\\n  booktitle = {ICLR},\\n  year = {2021},\\n  doi = {10.48550/arXiv.2010.11929}\\n}'
                }
              ]
            };
          case 'bib.resolve': {
            const ident = String(data?.identifier || '');
            if (ident.includes('3442188.3445922')) {
              return {
                ok: true,
                key: 'vaswani2017attention',
                bibFile: 'references.bib',
                summary: 'Vaswani et al., 2017',
                bibtex: '@inproceedings{vaswani2017attention,\\n  title = {Attention Is All You Need},\\n  author = {Vaswani, Ashish},\\n  booktitle = {NeurIPS},\\n  year = {2017}\\n}'
              };
            }
            return {
              ok: true,
              key: 'dosovitskiy2021vit',
              bibFile: 'references.bib',
              summary: 'Dosovitskiy et al., 2021',
              bibtex: '@inproceedings{dosovitskiy2021vit,\\n  author = {Dosovitskiy, Alexey},\\n  title = {An Image is Worth 16x16 Words: Transformers for Image Recognition at Scale},\\n  booktitle = {ICLR},\\n  year = {2021},\\n  doi = {10.48550/arXiv.2010.11929}\\n}'
            };
          }
          case 'latex.attach':
            if (location.hash === '#slow-attach') await new Promise((r) => { window.__releaseAttach = r; });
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
          case 'latex.report': {
            // Fix checks: each compile takes the next build from window.__fixBuilds ([errors, ...]).
            if (window.__fixHang || (window.__fixHangFrom && window.__fixRun >= window.__fixHangFrom)) { await new Promise((r) => setTimeout(r, 300)); return { done: false, issues: [], requirements: [] }; }
            const errors = (window.__fixBuilds || [0])[Math.max(0, (window.__fixRun || 1) - 1)] ?? 0;
            return {
              done: true,
              root: '/tmp/lumen-harness/main.tex',
              produced: errors === 0,
              issues: Array.from({ length: errors }, (_, i) => ({ severity: 'error', file: './main.tex', line: 3 + i, message: 'Undefined control sequence.' })),
              requirements: [],
              engine: 'xelatex',
              engineSetting: 'auto',
              latexmk: true,
              logExcerpt: '! Undefined control sequence.\\nl.3 \\\\foo',
              shellEscape: Boolean(window.__fixShell),
              commandsAllowed: Boolean(window.__commandsAllowed),
              noLog: Boolean(window.__fixNoLog)
            };
          }
          case 'latex.compile':
            window.__fixRun = (window.__fixRun || 0) + 1;
            if (window.__fixFailFrom && window.__fixRun >= window.__fixFailFrom) throw new Error('connection lost');
            return {
              run: window.__fixRun,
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
              files: { tex: ['main.tex'], bib: ['references.bib'], images: ['fig1.png'] }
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
          case 'review.apply': {
            // Like the worker: save, post review.changed, then answer.
            if (window.__failReviewApply) throw new Error('review folder is not writable');
            for (const op of data?.ops || []) {
              if (op.op === 'suggestion.create') reviewState.suggestions = [...reviewState.suggestions, op.suggestion];
              if (op.op === 'suggestion.delete') reviewState.suggestions = reviewState.suggestions.filter((s) => s.id !== op.suggestionId);
              window.__pendingSuggestions = () => reviewState.suggestions.filter((s) => s.status === 'pending').length;
              if (op.op === 'suggestion.setStatus') reviewState.suggestions = reviewState.suggestions.map((s) => (s.id === op.suggestionId ? { ...s, status: op.status } : s));
            }
            window.__lumenHarness.emitPlugin('review.changed', { hostKey: 'local', workspaceId: 'ws-harness', projectDir: '/tmp/lumen-harness' });
            await new Promise((r) => setTimeout(r, 100));
            return { ok: true, state: { ...reviewState } };
          }
          case 'collab.detect':
            return {
              projectDir: '/tmp/lumen-harness',
              isGitRepo: true,
              effective: 'overleaf',
              detected: 'overleaf',
              override: 'auto',
              provider: 'overleaf',
              readiness: 'ready',
              remote: 'overleaf',
              branch: 'main',
              remoteBranch: 'master',
              inMerge: false,
              capabilities: ['sync', 'push-preflight', 'overleaf-bridge'],
              remotes: [{ name: 'overleaf', kind: 'overleaf', url: 'https://git.overleaf.com/0123456789abcdef01234567', displayUrl: 'git.overleaf.com/012345…' }],
              overleaf: { projectId: '0123456789abcdef01234567', remoteName: 'overleaf', hasToken: true, protection: 'os-keyring' },
              review: { layout: 'v2', sharing: 'private', tracked: false, uncommitted: 0 },
              outbox: { pending: 0, needsPush: 0, failed: 0 },
              setup: [],
              sync: { ahead: 1, behind: 0, fetchedAt: Date.now() }
            };
          case 'collab.pushPreflight':
            if (typeof mock.collabPushPreflight === 'function') return await mock.collabPushPreflight(data);
            return {
              preflightId: 'pf-harness',
              expiresAt: Date.now() + 60000,
              target: { remote: 'overleaf', branch: 'master', kind: 'overleaf' },
              commits: 0,
              behind: 0,
              risk: 'low',
              reasons: ['12 modified files ready to commit and push.'],
              files: [],
              uncommitted: Array.from({ length: 12 }, (_, idx) => ({
                rel: idx === 11 ? 'main.tex' : 'figures/figure' + (idx + 1) + '.pdf',
                status: 'modified',
                staged: false,
                unstaged: true
              })),
              affectedExternalThreads: [],
              blocked: null
            };
          case 'collab.pull':
            if (typeof mock.collabPull === 'function') return await mock.collabPull(data);
            return { ok: true, status: { projectDir: '/tmp/lumen-harness', isGitRepo: true, effective: 'overleaf', detected: 'overleaf', override: 'auto', provider: 'overleaf', readiness: 'ready', remote: 'overleaf', branch: 'main', remoteBranch: 'master', inMerge: false, capabilities: ['sync', 'push-preflight', 'overleaf-bridge'], remotes: [{ name: 'overleaf', kind: 'overleaf', url: 'https://git.overleaf.com/0123456789abcdef01234567', displayUrl: 'git.overleaf.com/012345…' }], review: { layout: 'v2', sharing: 'private', tracked: false, uncommitted: 0 }, outbox: { pending: 0, needsPush: 0, failed: 0 }, setup: [], sync: { ahead: 0, behind: 0, fetchedAt: Date.now() } } };
          case 'collab.push':
            if (typeof mock.collabPush === 'function') return await mock.collabPush(data);
            return { ok: true, status: { projectDir: '/tmp/lumen-harness', isGitRepo: true, effective: 'overleaf', detected: 'overleaf', override: 'auto', provider: 'overleaf', readiness: 'ready', remote: 'overleaf', branch: 'main', remoteBranch: 'master', inMerge: false, capabilities: ['sync', 'push-preflight', 'overleaf-bridge'], remotes: [{ name: 'overleaf', kind: 'overleaf', url: 'https://git.overleaf.com/0123456789abcdef01234567', displayUrl: 'git.overleaf.com/012345…' }], review: { layout: 'v2', sharing: 'private', tracked: false, uncommitted: 0 }, outbox: { pending: 0, needsPush: 0, failed: 0 }, setup: [], sync: { ahead: 0, behind: 0, fetchedAt: Date.now() } } };
          case 'collab.mergePreview':
            if (typeof mock.collabMergePreview === 'function') return await mock.collabMergePreview(data);
            return {
              remote: 'overleaf',
              branch: 'main',
              remoteBranch: 'master',
              inMerge: false,
              localChanges: ['main.tex'],
              remoteChanges: ['main.tex'],
              dirtyFiles: [],
              overlapDirtyFiles: [],
              conflicts: [],
              canSmartMerge: true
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
          case 'agent.targets':
            return {
              hostLabel: 'lab-station',
              isRemoteEnvironment: true,
              running: [
                {
                  targetKind: 'chat',
                  sessionId: 'sess-demo-1',
                  agent: 'claude',
                  title: 'Manuscript review',
                  state: 'done'
                }
              ],
              installed: [
                {
                  id: 'claude',
                  name: 'Claude',
                  isDefault: true,
                  models: [
                    {
                      id: 'claude-opus-5-6',
                      label: 'Opus 5.6',
                      isDefault: true,
                      defaultEffort: 'medium',
                      efforts: [
                        { value: 'low', label: 'Low' },
                        { value: 'medium', label: 'Medium' },
                        { value: 'high', label: 'High' },
                        { value: 'max', label: 'Max' }
                      ]
                    },
                    {
                      id: 'claude-fable-5-2',
                      label: 'Fable 5.2',
                      efforts: [
                        { value: 'medium', label: 'Medium' },
                        { value: 'high', label: 'High' }
                      ]
                    }
                  ]
                },
                {
                  id: 'codex',
                  name: 'Codex',
                  models: [
                    {
                      id: 'gpt-6.3-astra',
                      label: 'GPT-6.3-Astra',
                      isDefault: true,
                      defaultEffort: 'high',
                      efforts: [
                        { value: 'low', label: 'Low' },
                        { value: 'high', label: 'High' },
                        { value: 'xhigh', label: 'Extra high' }
                      ]
                    }
                  ]
                }
              ]
            };
          case 'agent.ask':
            window.__lastAgentAskPayload = data;
            return { ok: true, mode: data?.targetSessionId ? 'sent' : 'launched', terminalId: 'orca_session_id:demo', requestId: 'req-demo', message: 'Launched claude on lab-station.' };
          case 'chat.agents': {
            const efforts = [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }];
            const api = window.__api ? [['anthropic-api', 'Anthropic API'], ['openai-api', 'OpenAI API'], ['gemini-api', 'Gemini API'], ['openrouter-api', 'OpenRouter'], ['ollama', 'Ollama (local)']].map(([id, name]) => {
              const hasKey = Boolean(window.__stored?.['api_key_' + id]);
              return { id, name, api: true, hasKey, available: hasKey, models: hasKey ? [{ id: 'model-from-' + id, label: 'Model from ' + name, efforts: [] }] : [] };
            }) : [];
            return { agents: [
              { id: 'claude', name: 'Claude', available: !window.__noCli, models: [{ id: 'claude-sonnet-5-6', label: 'Sonnet 5.6', isDefault: true, efforts }] },
              { id: 'codex', name: 'Codex', available: !window.__noCli, models: [{ id: 'gpt-6-luna', label: 'GPT-6-Luna', isDefault: true, efforts }] },
              { id: 'antigravity', name: 'Antigravity', available: !window.__noCli, models: [{ id: 'gemini-4-carbon', label: 'Gemini Carbon', isDefault: true, efforts }] },
              ...api
            ], instructionsFile: Boolean(window.__instructionsFile) };
          }
          case 'latex.text':
            (window.__texts ||= {})[data.uploadId] ||= [];
            window.__texts[data.uploadId][data.index] = data.part;
            return { ok: true };
          case 'chat.start':
            window.__lastChatStart = data;
            if (window.__editReplies?.length) window.__editReply = window.__editReplies.shift();
            return { runId: 'run-demo' };
          case 'chat.poll': {
            if (window.__editReply) return { text: window.__editReply.slice(data.from), next: window.__editReply.length, done: true };
            const slow = /keep going/.test(window.__lastChatStart.text || '');
            const reply = 'A tighter version. <img src=x onerror=window.__pwned=1>\\n\\n' + String.fromCharCode(96, 96, 96) + 'latex replace:selection\\nREWRITTEN SENTENCE.\\n' + String.fromCharCode(96, 96, 96) + '\\n';
            if (slow) {
              await new Promise((r) => setTimeout(r, 200));
              return { text: data.from ? '' : 'Working', next: 7, done: Boolean(window.__chatStopped), ...(window.__chatStopped ? { error: { code: 'stopped', message: '' } } : {}) };
            }
            return data.from === 0
              ? { text: reply.slice(0, 40), next: 40, done: false }
              : { text: reply.slice(40), next: reply.length, done: true, tokens: { input: 812, output: 44 } };
          }
          case 'chat.stop':
            window.__chatStopped = true;
            return { ok: true };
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
    missingTools: false,
    setTheme(theme) {
      document.documentElement.classList.toggle('dark', theme === 'dark');
      emit(listeners, 'theme', theme);
    },
    emitPlugin(event, payload) {
      emit(pluginListeners, event, payload);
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
  '.png': 'image/png',
  '.tex': 'text/plain; charset=utf-8'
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

const TEMPLATES_DIR = resolve(ROOT, 'templates')

const server = createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0]
  if (urlPath === '/harness.html' || urlPath === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(harnessHtml)
    return
  }
  if (urlPath.startsWith('/templates/')) {
    const tplRel = urlPath.slice('/templates/'.length)
    const tplTarget = resolve(TEMPLATES_DIR, tplRel)
    if (!tplTarget.startsWith(TEMPLATES_DIR) || !existsSync(tplTarget)) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(readFileSync(tplTarget))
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

    # ---- 0. First-Run Welcome Card + Compile CTA check + zero false initial "Changed on disk" highlight
    initial_lens = page.evaluate("""() => {
      const lines = document.querySelectorAll('.cm-lt-agent-edit-line').length;
      const chip = document.querySelector('.lt-agent-edits-chip');
      return { highlightedLines: lines, chipHidden: Boolean(!chip || chip.hidden) };
    }""")
    record(
        "zero_false_initial_load_agent_lens",
        initial_lens["highlightedLines"] == 0 and initial_lens["chipHidden"],
        json.dumps(initial_lens)
    )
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
      const btns = Array.from(pill.querySelectorAll('.lt-sel-pill-btn')).map(b => (b.textContent || '').trim());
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
      return { found: true, btns, selRectCount: selRects.length, overlaps, pillRect: { top: pr.top, bottom: pr.bottom, left: pr.left, right: pr.right } };
    }""")
    record(
        "selection_pill_no_overlap",
        pill_check.get("found") and pill_check.get("selRectCount", 0) > 0 and len(pill_check.get("overlaps", [])) == 0,
        json.dumps(pill_check)
    )
    pill_btns = pill_check.get("btns", [])
    record(
        "selection_pill_has_cite_and_ask_agent",
        any("Cite" in b for b in pill_btns) and any("Ask Agent" in b for b in pill_btns),
        json.dumps(pill_btns)
    )
    shot_pill = os.path.join(out_dir, "harness-sel-pill.png")
    page.screenshot(path=shot_pill)
    results["screenshots"].append(shot_pill)

    # Open CiteModal from Selection Pill, filter .bib entries, and close with Escape
    cite_pill_btn = page.locator(".lt-sel-pill-btn", has_text="Cite")
    cite_modal_ok = False
    cite_modal_detail = {}
    if cite_pill_btn.count() > 0:
        cite_pill_btn.first.click()
        page.wait_for_timeout(180)
        cite_input = page.locator(".lt-cite-modal .lt-cite-search-input")
        if cite_input.count() > 0:
            cite_input.first.fill("krieg")
            page.wait_for_timeout(100)
            cite_items = page.evaluate("""() => Array.from(document.querySelectorAll('.lt-cite-modal .lt-cite-key')).map(el => el.textContent?.trim() || '')""")
            page.keyboard.press("Escape")
            page.wait_for_timeout(150)
            closed = page.evaluate("() => { const m = document.querySelector('.lt-cite-modal'); return !m || m.offsetParent === null; }")
            cite_modal_ok = ("kriegeskorte2008" in cite_items) and closed
            cite_modal_detail = {"items": cite_items, "closed": closed}
    record("cite_modal_open_filter_close", cite_modal_ok, json.dumps(cite_modal_detail))

    # Clear selection
    page.keyboard.press("Escape")
    page.wait_for_timeout(100)

    # ---- 3. Contrast checks (>= 4.5:1) on track/avatar tokens + overflow across 1280 & 900 light & dark
    # Enable PDF pane back so layout at 1280 & 900 exercises full split + narrow rail
    page.click(".lt-toolbar .lt-toggle-btn[title*='PDF']")
    page.wait_for_timeout(200)

    rail_pdf_1280 = page.evaluate("""() => {
      const rail = document.querySelector('.lt-review-rail');
      const resizer = document.querySelector('.lt-rail-resizer');
      if (!rail || rail.hidden) return { ok: false, reason: 'rail hidden' };
      const railRect = rail.getBoundingClientRect();
      const resizerRect = resizer ? resizer.getBoundingClientRect() : null;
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
        resizerRect: resizerRect ? { x: resizerRect.left + resizerRect.width / 2, y: resizerRect.top + resizerRect.height / 2, width: resizerRect.width } : null,
        lineCount: lines.length,
        intersections
      };
    }""")
    # Drag .lt-rail-resizer wider and narrower alongside open PDF without snapping shut!
    rail_drag_1280 = {"dragged": False}
    if rail_pdf_1280.get("resizerRect") and rail_pdf_1280["resizerRect"]["width"] > 0:
        rx = rail_pdf_1280["resizerRect"]["x"]
        ry = rail_pdf_1280["resizerRect"]["y"]
        w_before = rail_pdf_1280["railRect"]["width"]
        # Drag left (wider) by 50px
        page.mouse.move(rx, ry)
        page.mouse.down()
        page.mouse.move(rx - 50, ry, steps=6)
        page.mouse.up()
        page.wait_for_timeout(120)
        after_wider = page.evaluate("""() => {
          const r = document.querySelector('.lt-review-rail');
          const rr = r.getBoundingClientRect();
          return { width: rr.width, narrow: r.classList.contains('lt-rail-narrow'), overflow: document.documentElement.scrollWidth > window.innerWidth };
        }""")
        # Drag right (narrower) back by 70px
        rr2 = page.evaluate("""() => {
          const res = document.querySelector('.lt-rail-resizer').getBoundingClientRect();
          return { x: res.left + res.width / 2, y: res.top + res.height / 2 };
        }""")
        page.mouse.move(rr2["x"], rr2["y"])
        page.mouse.down()
        page.mouse.move(rr2["x"] + 70, rr2["y"], steps=6)
        page.mouse.up()
        page.wait_for_timeout(120)
        after_narrower = page.evaluate("""() => {
          const r = document.querySelector('.lt-review-rail');
          const rr = r.getBoundingClientRect();
          return { width: rr.width, narrow: r.classList.contains('lt-rail-narrow'), overflow: document.documentElement.scrollWidth > window.innerWidth };
        }""")
        rail_drag_1280 = {
            "dragged": True,
            "wBefore": round(w_before, 1),
            "afterWider": after_wider,
            "afterNarrower": after_narrower,
            "widerStayedWide": (not after_wider["narrow"]) and after_wider["width"] >= w_before + 15 and (not after_wider["overflow"]),
            "narrowerStayedWide": (not after_narrower["narrow"]) and after_narrower["width"] >= 188 and after_narrower["width"] <= after_wider["width"] - 20 and (not after_narrower["overflow"])
        }
    record(
        "review_rail_1280_with_pdf_wide_resizable_no_line_clip",
        bool(
            rail_pdf_1280.get("ok")
            and (not rail_pdf_1280.get("narrow"))
            and rail_pdf_1280.get("railRect", {}).get("width", 0) >= 188
            and rail_pdf_1280.get("lineCount", 0) > 0
            and len(rail_pdf_1280.get("intersections", [])) == 0
            and rail_drag_1280.get("widerStayedWide")
            and rail_drag_1280.get("narrowerStayedWide")
        ),
        json.dumps({"initial": rail_pdf_1280, "drag": rail_drag_1280})
    )

    # At 900x700 with PDF open (editor col ~445px < 490px), Review Rail collapses to narrow strip AND expands as overlay via .lt-rail-narrow-expand!
    page.set_viewport_size({"width": 900, "height": 700})
    page.wait_for_timeout(220)
    rail_900_narrow = page.evaluate("""() => {
      const r = document.querySelector('.lt-review-rail');
      const expBtn = document.querySelector('.lt-rail-narrow-expand');
      return {
        narrow: Boolean(r && r.classList.contains('lt-rail-narrow')),
        width: r ? r.getBoundingClientRect().width : 0,
        hasExpandBtn: Boolean(expBtn && expBtn.offsetParent !== null)
      };
    }""")
    rail_900_expanded = {}
    if rail_900_narrow.get("hasExpandBtn"):
        page.click(".lt-rail-narrow-expand")
        page.wait_for_timeout(160)
        rail_900_expanded = page.evaluate("""() => {
          const r = document.querySelector('.lt-review-rail');
          return {
            expandedOverlay: Boolean(r && r.classList.contains('lt-rail-overlay')),
            width: r ? r.getBoundingClientRect().width : 0,
            overflow: document.documentElement.scrollWidth > window.innerWidth
          };
        }""")
        page.keyboard.press("Escape")
        page.wait_for_timeout(140)
    rail_900_collapsed = page.evaluate("""() => {
      const r = document.querySelector('.lt-review-rail');
      return Boolean(r && r.classList.contains('lt-rail-narrow') && !r.classList.contains('lt-rail-overlay'));
    }""")
    record(
        "review_rail_900_with_pdf_narrow_and_expand_overlay",
        bool(
            rail_900_narrow.get("narrow")
            and rail_900_narrow.get("hasExpandBtn")
            and rail_900_expanded.get("expandedOverlay")
            and rail_900_expanded.get("width", 0) >= 188
            and (not rail_900_expanded.get("overflow"))
            and rail_900_collapsed
        ),
        json.dumps({"narrow": rail_900_narrow, "expanded": rail_900_expanded, "collapsedAfterEsc": rail_900_collapsed})
    )
    page.set_viewport_size({"width": 1280, "height": 800})
    page.wait_for_timeout(180)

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
    ref_pos = page.evaluate("""async () => {
      const chips = Array.from(document.querySelectorAll('.cm-rt-ref'));
      const chip = chips[chips.length - 1];
      if (chip) {
        chip.scrollIntoView({ block: 'center' });
        // The editor re-measures on the next frames; a position read before that can be stale.
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        const r = document.querySelectorAll('.cm-rt-ref')[chips.length - 1].getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      }
      return null;
    }""")
    if ref_pos:
        page.mouse.move(ref_pos["x"], ref_pos["y"])
        # Hover delay plus an image that loads afterwards: wait for the result, not for a fixed time.
        try:
            page.wait_for_selector('.cm-lt-hover-tooltip .lt-pdf-peek-img', timeout=5000)
        except Exception:
            pass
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

    # ---- 3b. Project Files Explorer (Categories | Folders + Hidden drawer + Outline tab)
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
            # Files | Outline sidebar tab switch
            outline_tab_btn = page.locator(".lt-file-sidebar .lt-sidebar-primary-tab", has_text="Outline")
            files_tab_btn = page.locator(".lt-file-sidebar .lt-sidebar-primary-tab", has_text="Files")
            outline_tab_ok = False
            if outline_tab_btn.count() > 0:
                outline_tab_btn.first.click()
                page.wait_for_timeout(150)
                outline_info = page.evaluate("""() => {
                  const list = document.querySelector('.lt-sidebar-outline-list');
                  const items = list ? list.querySelectorAll('button, .lt-sidebar-heatmap-item').length : 0;
                  return { visible: Boolean(list && list.offsetParent !== null), items };
                }""")
                outline_tab_ok = bool(outline_info.get("visible")) and int(outline_info.get("items", 0)) > 0
                if files_tab_btn.count() > 0:
                    files_tab_btn.first.click()
                    page.wait_for_timeout(100)
            record("files_outline_sidebar_tabs", outline_tab_ok, json.dumps({"outline_tab_ok": outline_tab_ok}))
            close_files = page.locator(".lt-file-sidebar .lt-sidebar-header .lt-icon-btn").last
            if close_files.count() > 0:
                close_files.click()
                page.wait_for_timeout(120)

    # ---- 3c. Milestone 4 UI assertions: zero-overlap toolbar/editor-bar across widths, 340px narrow PDF header, 2-Up & Fit Page, spellcheck & word stats, modal Tab trap & Escape
    zero_overlap_js = """() => {
      function checkBar(sel) {
        const bar = document.querySelector(sel);
        if (!bar) return { ok: false, reason: 'missing ' + sel };
        const barRect = bar.getBoundingClientRect();
        const items = Array.from(bar.querySelectorAll('button, .lt-host-badge, .lt-word-stats-pill')).filter((el) => {
          if (el.hidden || el.closest('[hidden]')) return false;
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0.5 && r.height > 0.5;
        });
        const overlaps = [];
        const clipped = [];
        for (let i = 0; i < items.length; i++) {
          const a = items[i].getBoundingClientRect();
          if (a.left < barRect.left - 1 || a.right > barRect.right + 1) {
            clipped.push({ text: (items[i].textContent || items[i].title || '').trim(), left: Math.round(a.left), right: Math.round(a.right), barRight: Math.round(barRect.right) });
          }
          for (let j = i + 1; j < items.length; j++) {
            const b = items[j].getBoundingClientRect();
            const hit = !(a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5);
            if (hit) {
              overlaps.push({
                a: (items[i].textContent || items[i].className).trim().slice(0, 32),
                b: (items[j].textContent || items[j].className).trim().slice(0, 32)
              });
            }
          }
        }
        return {
          ok: overlaps.length === 0 && clipped.length === 0 && bar.scrollWidth <= bar.clientWidth + 2,
          barWidth: Math.round(barRect.width),
          scrollWidth: bar.scrollWidth,
          itemCount: items.length,
          overlaps,
          clipped
        };
      }
      const mathSvg = document.querySelector('.lt-editor-bar .lt-format-group button[aria-label*="math" i] svg, .lt-editor-bar .lt-format-group .lt-fmt-primary-btn:nth-child(3) svg')?.innerHTML || '';
      const symSvg = document.querySelector('.lt-editor-bar .lt-symbol-btn svg')?.innerHTML || '';
      return {
        toolbar: checkBar('.lt-toolbar'),
        editorBar: checkBar('.lt-editor-bar'),
        distinctMathAndSymbolIcons: Boolean(mathSvg && symSvg && mathSvg !== symSvg)
      };
    }"""

    # Test worst-case toolbar & editor-bar overlap across realistic Orca pane widths (1440, 1280, 1050, 900, 760)
    # including active Overleaf badge, SSH host badge, agent edit chip, and venue budget
    page.evaluate("""() => {
      const host = document.querySelector('.lt-host-badge');
      if (host) { host.hidden = false; host.textContent = 'SSH: dali-ts'; }
      const ag = document.querySelector('.lt-agent-edits-chip');
      if (ag) { ag.hidden = false; const lbl = ag.querySelector('.lt-btn-label'); if (lbl) lbl.textContent = '1 agent edit'; }
    }""")
    overlap_failures = []
    for vw, vh in [(1440, 820), (1280, 800), (1050, 720), (900, 700), (760, 700)]:
        page.set_viewport_size({"width": vw, "height": vh})
        page.wait_for_timeout(150)
        res = page.evaluate(zero_overlap_js)
        if not (res["toolbar"]["ok"] and res["editorBar"]["ok"] and res["distinctMathAndSymbolIcons"]):
            overlap_failures.append({"width": vw, "result": res})
        if vw == 1050:
            # Capture dark 1050px screenshot matching real Orca split pane for visual review
            page.evaluate("""() => {
              window.__lumenHarness.setTheme('dark');
              const s = document.documentElement.style;
              s.setProperty('--orca-background', '#1e1f29');
              s.setProperty('--orca-foreground', '#e6edf3');
              s.setProperty('--orca-card', '#262736');
              s.setProperty('--orca-card-foreground', '#e6edf3');
              s.setProperty('--orca-border', '#3a3c52');
              s.setProperty('--orca-muted-foreground', '#9aa0b8');
              s.setProperty('--orca-accent', '#2f3144');
              s.setProperty('--orca-popover', '#262736');
              s.setProperty('--orca-popover-foreground', '#e6edf3');
              s.setProperty('--orca-primary', '#a78bfa');
              s.setProperty('--orca-primary-foreground', '#1a1625');
            }""")
            page.wait_for_timeout(120)
            shot_1050_dark = os.path.join(out_dir, "harness-1050-dark-toolbar.png")
            page.screenshot(path=shot_1050_dark)
            results["screenshots"].append(shot_1050_dark)
            page.evaluate("window.__lumenHarness.setTheme('light'); document.documentElement.removeAttribute('style');")
            page.wait_for_timeout(100)
    record("toolbar_and_editorbar_zero_overlap_all_widths", len(overlap_failures) == 0, json.dumps(overlap_failures))

    page.set_viewport_size({"width": 900, "height": 700})
    page.wait_for_timeout(150)
    tb_900 = page.evaluate("""() => {
      const tb = document.querySelector('.lt-toolbar');
      const more = document.querySelector('.lt-more-btn');
      return {
        tbOverflow: tb ? tb.scrollWidth > tb.clientWidth + 2 : true,
        moreVisible: Boolean(more && more.offsetParent !== null)
      };
    }""")
    record("responsive_toolbar_900px", (not tb_900["tbOverflow"]) and tb_900["moreVisible"], json.dumps(tb_900))

    # Word stats & spellcheck toggle
    page.set_viewport_size({"width": 1280, "height": 800})
    page.wait_for_timeout(150)
    ws_text = page.evaluate("() => document.querySelector('.lt-word-stats-pill')?.textContent?.trim() || ''")
    spell_ok = False
    if overflow_btn.count() > 0:
        overflow_btn.click()
        page.wait_for_timeout(120)
        sp_item = page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='spellcheck']")
        if sp_item.count() > 0:
            before_sp = sp_item.first.get_attribute("aria-checked")
            sp_item.first.click()
            page.wait_for_timeout(120)
            after_sp = sp_item.first.get_attribute("aria-checked")
            spell_ok = (before_sp != after_sp)
        page.keyboard.press("Escape")
        page.wait_for_timeout(80)
    record("spellcheck_and_word_stats_controls", bool(ws_text) and spell_ok, json.dumps({"wordStats": ws_text, "spellToggled": spell_ok}))

    # PDF 2-Up & Fit Page
    fit_btn = page.locator(".lt-pdf-header button[title*='Fit page'], .lt-pdf-header button[aria-label*='Fit page']")
    two_up_btn = page.locator(".lt-pdf-header button[title*='2-up'], .lt-pdf-header button[aria-label*='2-up'], .lt-pdf-header button[title*='2-Up']")
    pdf_controls_ok = False
    if fit_btn.count() > 0 and two_up_btn.count() > 0:
        fit_btn.first.click()
        two_up_btn.first.click()
        page.wait_for_timeout(180)
        pdf_controls_ok = page.evaluate("""() => {
          const twoUpPressed = document.querySelector(".lt-pdf-header button[aria-label*='2-up'], .lt-pdf-header button[title*='2-up'], .lt-pdf-header button[title*='2-Up']")?.getAttribute('aria-pressed') === 'true';
          const fitPressed = document.querySelector(".lt-pdf-header button[aria-label*='Fit page'], .lt-pdf-header button[title*='Fit page']")?.getAttribute('aria-pressed') === 'true';
          return twoUpPressed && fitPressed;
        }""")
        two_up_btn.first.click()
        page.wait_for_timeout(100)
    record("pdf_two_up_and_fit_page", pdf_controls_ok, json.dumps({"pdf_controls_ok": pdf_controls_ok}))

    # Narrow PDF header (340px container width)
    narrow_pdf_info = page.evaluate("""() => {
      const pdf = document.querySelector('.lt-pdf-pane');
      const hdr = document.querySelector('.lt-pdf-header');
      if (!pdf || !hdr) return { ok: false };
      const prevStyle = pdf.getAttribute('style') || '';
      pdf.style.flex = '0 0 340px';
      pdf.style.width = '340px';
      const rect = hdr.getBoundingClientRect();
      const more = hdr.querySelector('.lt-pdf-more-btn');
      const moreVisible = Boolean(more && getComputedStyle(more).display !== 'none');
      const overflow = hdr.scrollWidth > hdr.clientWidth + 2;
      pdf.setAttribute('style', prevStyle);
      return { ok: !overflow && moreVisible && rect.width <= 345, width: rect.width, overflow, moreVisible };
    }""")
    record("narrow_pdf_header_340px", bool(narrow_pdf_info.get("ok")), json.dumps(narrow_pdf_info))

    # Modal Tab focus trap + Escape focus return
    trap_ok = False
    trap_detail = {}
    if overflow_btn.count() > 0:
        overflow_btn.first.focus()
        overflow_btn.click()
        page.wait_for_timeout(120)
        tpl_item = page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='template']")
        if tpl_item.count() > 0:
            tpl_item.first.click()
            page.wait_for_timeout(180)
            inside_all = True
            for _ in range(8):
                page.keyboard.press("Tab")
                in_dlg = page.evaluate("() => Boolean(document.activeElement && document.activeElement.closest('[role=\"dialog\"]'))")
                if not in_dlg:
                    inside_all = False
                    break
            page.keyboard.press("Escape")
            page.wait_for_timeout(150)
            closed_after_esc = page.evaluate("() => { const d = document.querySelector('.lt-wizard-dialog[role=\"dialog\"]'); return !d || d.offsetParent === null; }")
            trap_ok = inside_all and closed_after_esc
            trap_detail = {"inside_all": inside_all, "closed_after_esc": closed_after_esc}
    record("modal_tab_focus_trap_and_escape", trap_ok, json.dumps(trap_detail))

    # ---- 3d. Cycle 3 integration checks: unclosed \begin{itemize}, secondary edit retention, SshSetupModal, page venue budget, zero {placeholder} leaks
    # 1) Secondary file unsaved edit retention across file switch
    sec_retain_ok = False
    sec_retain_detail = {}
    if overflow_btn.count() > 0:
        overflow_btn.click()
        page.wait_for_timeout(120)
        fi = page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='files']")
        if fi.count() > 0:
            fi.first.click()
            page.wait_for_timeout(180)

    method_row = page.locator(".lt-file-sidebar .lt-file-row", has_text="method.tex")
    main_row = page.locator(".lt-file-sidebar .lt-file-row", has_text="main.tex")
    if method_row.count() > 0 and main_row.count() > 0:
        method_row.first.click()
        page.wait_for_timeout(220)
        sec_banner_before = page.evaluate("() => document.querySelector('.lt-file-tab.is-active')?.getAttribute('data-rel') || ''")
        page.locator(".cm-editor:visible .cm-content").first.click()
        page.keyboard.type("UNSAVED_SECONDARY_MARKER ")
        page.wait_for_timeout(120)
        main_row.first.click()
        page.wait_for_timeout(200)
        method_row.first.click()
        page.wait_for_timeout(200)
        sec_text_after = page.evaluate("""() => {
          const vis = Array.from(document.querySelectorAll('.cm-editor')).find(el => el.offsetParent !== null);
          return vis ? vis.textContent || '' : '';
        }""")
        sec_retain_ok = ("sections/method.tex" in sec_banner_before) and ("UNSAVED_SECONDARY_MARKER" in sec_text_after)
        sec_retain_detail = {"banner": sec_banner_before, "hasMarker": "UNSAVED_SECONDARY_MARKER" in sec_text_after}
        main_row.first.click()
        page.wait_for_timeout(200)
    close_files2 = page.locator(".lt-file-sidebar .lt-sidebar-header .lt-icon-btn").last
    if close_files2.count() > 0 and page.locator(".lt-file-sidebar:not([hidden])").count() > 0:
        close_files2.click()
        page.wait_for_timeout(100)
    record("secondary_file_unsaved_edit_retention", sec_retain_ok, json.dumps(sec_retain_detail))

    # 2) Unclosed \begin{itemize} does not freeze UI thread (folding loop guard)
    page.locator(".cm-editor:visible .cm-content").first.click()
    page.keyboard.press("Meta+Home")
    page.keyboard.press("Control+Home")
    page.keyboard.type("% !LUMEN budget = 8pages\n")
    page.keyboard.press("End")
    page.keyboard.type("\n\\begin{itemize}\n\\item live item")
    page.wait_for_timeout(250)
    fold_alive = page.evaluate("""() => {
      const vis = Array.from(document.querySelectorAll('.cm-editor')).find(el => el.offsetParent !== null);
      const txt = vis ? vis.textContent || '' : '';
      return { lineCount: document.querySelectorAll('.cm-line').length, hasBegin: txt.includes('itemize') };
    }""")
    record("unclosed_begin_itemize_no_freeze", fold_alive["lineCount"] > 0 and fold_alive["hasBegin"], json.dumps(fold_alive))

    # 3) Page-based Venue Budget gauge visibility (% !LUMEN budget = 8pages)
    page.click(".lt-compile-btn")
    page.wait_for_timeout(300)
    venue_info = page.evaluate("""() => {
      const wrap = document.querySelector('.lt-budget-wrap');
      const gauge = document.querySelector('.lt-venue-gauge');
      const label = document.querySelector('.lt-venue-label')?.textContent?.trim() || '';
      return { visible: Boolean(wrap && !wrap.hidden && gauge && gauge.offsetParent !== null), label };
    }""")
    record("page_based_venue_budget_gauge_visible", venue_info["visible"] and "/ 8 pp" in venue_info["label"], json.dumps(venue_info))

    # 4) SshSetupModal open/close via Diagnostics missing-tools CTA
    page.evaluate("""() => {
      window.__lumenHarness.missingTools = true;
      window.__lumenHarness.emitPlugin('build.changed', {
        version: 99,
        root: '/tmp/lumen-harness/main.tex',
        rootDir: '/tmp/lumen-harness',
        projectDir: '/tmp/lumen-harness',
        hostKey: 'local',
        workspaceId: 'ws-harness',
        name: 'main.tex',
        engine: 'xelatex',
        status: 'failed',
        rev: 1,
        pdfSize: 0,
        chunks: 0,
        outDir: '/tmp/lumen-harness/build',
        isRemote: false,
        upload: null,
        result: {
          ok: false,
          produced: false,
          durationMs: 25,
          usedLatexmk: false,
          issues: [],
          requirements: [{ key: 'pdflatex', title: 'pdflatex not found', detail: 'Install TeX Live', install: ['brew install --cask mactex'] }],
          logTail: ''
        }
      });
    }""")
    page.wait_for_timeout(200)
    # Failed build must NOT forcibly pop open the Diagnostics drawer by default; open via Issues button
    diag_stayed_closed_on_fail = page.evaluate("() => { const d = document.querySelector('.lt-diagnostics-drawer'); return !d || d.hidden; }")
    if diag_stayed_closed_on_fail:
        page.locator(".lt-errors-btn").click()
        page.wait_for_timeout(160)
    ssh_btn = page.locator(".lt-diagnostics-drawer button", has_text="Configure SSH compile")
    ssh_modal_ok = False
    ssh_modal_detail = {}
    if ssh_btn.count() > 0:
        ssh_btn.first.click()
        page.wait_for_timeout(180)
        ssh_open = page.evaluate("() => { const d = document.querySelector('.lt-ssh-modal[aria-modal=\"true\"]'); return Boolean(d && d.offsetParent !== null); }")
        page.keyboard.press("Escape")
        page.wait_for_timeout(150)
        ssh_closed = page.evaluate("() => { const d = document.querySelector('.lt-ssh-modal'); return !d || d.offsetParent === null; }")
        ssh_modal_ok = ssh_open and ssh_closed
        ssh_modal_detail = {"opened": ssh_open, "closed": ssh_closed}
    close_diag2 = page.locator(".lt-diagnostics-drawer .lt-icon-btn")
    if close_diag2.count() > 0 and page.locator(".lt-diagnostics-drawer:not([hidden])").count() > 0:
        close_diag2.first.click()
        page.wait_for_timeout(100)
    record("ssh_setup_modal_open_close", ssh_modal_ok, json.dumps(ssh_modal_detail))

    # 5) CiteModal Crossref search (with DOI) + BibTeX persistence
    cite_modal_ok = False
    cite_modal_detail = {}
    cite_btn = page.locator(".lt-cite-btn:visible")
    if cite_btn.count() > 0:
        cite_btn.first.click()
    elif overflow_btn.count() > 0:
        overflow_btn.click()
        page.wait_for_timeout(100)
        ov_cite = page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='cite']")
        if ov_cite.count() > 0:
            ov_cite.first.click()
    page.wait_for_timeout(150)
    cite_input = page.locator(".lt-cite-modal .lt-cite-search-input")
    crossref_btn = page.locator(".lt-cite-modal .lt-cite-crossref-btn")
    if cite_input.count() > 0 and crossref_btn.count() > 0:
        cite_input.first.fill("Image is Worth 16x16")
        crossref_btn.first.click()
        page.wait_for_timeout(200)
        add_btn = page.locator(".lt-cite-modal .lt-cite-online-item .lt-cite-add-btn")
        if add_btn.count() > 0:
            add_btn.first.click()
            page.wait_for_timeout(200)
        cite_modal_detail = page.evaluate("""() => {
          const dlg = document.querySelector('.lt-cite-modal');
          const closed = !dlg || dlg.offsetParent === null;
          const bibText = (window.__lumenHarnessFiles || {})['references.bib'] || '';
          const written = window.__lumenHarnessWrittenFiles || [];
          const vis = Array.from(document.querySelectorAll('.cm-editor')).find(el => el.offsetParent !== null);
          const edText = vis ? vis.textContent || '' : '';
          return {
            closed,
            writtenCount: written.filter(r => r === 'references.bib').length,
            bibUpdated: bibText.includes('dosovitskiy2021vit'),
            editorUpdated: edText.includes('dosovitskiy2021vit')
          };
        }""")
        cite_modal_ok = (
            bool(cite_modal_detail.get("closed"))
            and int(cite_modal_detail.get("writtenCount", 0)) >= 1
            and bool(cite_modal_detail.get("bibUpdated"))
            and bool(cite_modal_detail.get("editorUpdated"))
        )
        if not cite_modal_detail.get("closed"):
            page.keyboard.press("Escape")
            page.wait_for_timeout(100)
    record("cite_modal_crossref_search_and_insert", cite_modal_ok, json.dumps(cite_modal_detail))

    # 5b) Direct DOI lookup via bib.resolve persists to references.bib
    doi_resolve_ok = False
    doi_resolve_detail = {}
    if cite_btn.count() > 0:
        cite_btn.first.click()
    elif overflow_btn.count() > 0:
        overflow_btn.click()
        page.wait_for_timeout(100)
        ov_cite2 = page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='cite']")
        if ov_cite2.count() > 0:
            ov_cite2.first.click()
    page.wait_for_timeout(150)
    cite_input2 = page.locator(".lt-cite-modal .lt-cite-search-input")
    lookup_btn = page.locator(".lt-cite-modal .lt-cite-lookup-btn")
    if cite_input2.count() > 0 and lookup_btn.count() > 0:
        cite_input2.first.fill("10.1145/3442188.3445922")
        lookup_btn.first.click()
        page.wait_for_timeout(200)
        doi_resolve_detail = page.evaluate("""() => {
          const dlg = document.querySelector('.lt-cite-modal');
          const closed = !dlg || dlg.offsetParent === null;
          const bibText = (window.__lumenHarnessFiles || {})['references.bib'] || '';
          const written = window.__lumenHarnessWrittenFiles || [];
          const vis = Array.from(document.querySelectorAll('.cm-editor')).find(el => el.offsetParent !== null);
          const edText = vis ? vis.textContent || '' : '';
          return {
            closed,
            writtenCount: written.filter(r => r === 'references.bib').length,
            bibUpdated: bibText.includes('vaswani2017attention'),
            editorUpdated: edText.includes('vaswani2017attention')
          };
        }""")
        doi_resolve_ok = (
            bool(doi_resolve_detail.get("closed"))
            and int(doi_resolve_detail.get("writtenCount", 0)) >= 2
            and bool(doi_resolve_detail.get("bibUpdated"))
            and bool(doi_resolve_detail.get("editorUpdated"))
        )
        if not doi_resolve_detail.get("closed"):
            page.keyboard.press("Escape")
            page.wait_for_timeout(100)
    record("cite_modal_doi_resolve_persists_bib", doi_resolve_ok, json.dumps(doi_resolve_detail))

    # 6) TemplateModal Multi-File Paper Project scaffold creation
    scaffold_ok = False
    scaffold_detail = {}
    if overflow_btn.count() > 0:
        overflow_btn.click()
        page.wait_for_timeout(120)
        tpl_item2 = page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='template']")
        if tpl_item2.count() > 0:
            tpl_item2.first.click()
            page.wait_for_timeout(180)
            mf_card = page.locator(".lt-template-dialog .lt-template-card[data-template-id='multi-file-paper']")
            if mf_card.count() > 0:
                mf_card.first.click()
                page.wait_for_timeout(100)
                create_btn = page.locator(".lt-template-dialog .lt-primary-btn")
                if create_btn.count() > 0:
                    create_btn.first.click()
                    page.wait_for_timeout(250)
            scaffold_detail = page.evaluate("""() => {
              const dlg = document.querySelector('.lt-template-dialog');
              const closed = !dlg || dlg.offsetParent === null;
              const created = window.__lumenHarnessCreatedFiles || [];
              const files = window.__lumenHarnessFiles || {};
              return {
                closed,
                created,
                hasIntro: typeof files['sections/intro.tex'] === 'string' && files['sections/intro.tex'].includes('\\\\section{Introduction}'),
                hasBib: typeof files['references.bib'] === 'string' && files['references.bib'].includes('@article{example2025'),
                hasMain: typeof files['main.tex'] === 'string' && files['main.tex'].includes('\\\\input{sections/intro}')
              };
            }""")
            scaffold_ok = (
                bool(scaffold_detail.get("closed"))
                and bool(scaffold_detail.get("hasIntro"))
                and bool(scaffold_detail.get("hasBib"))
                and bool(scaffold_detail.get("hasMain"))
            )
            if not scaffold_detail.get("closed"):
                page.keyboard.press("Escape")
                page.wait_for_timeout(100)
    record("template_modal_multi_file_scaffold", scaffold_ok, json.dumps(scaffold_detail))

    # 6c) Push Preflight dialog with 12 uncommitted files stays fully scrollable with Commit & Push reachable at 600px height
    page.set_viewport_size({"width": 1280, "height": 600})
    page.wait_for_timeout(120)
    preflight_dialog_ok = False
    preflight_dialog_detail = {}
    collab_btn = page.locator(".lt-collab-pill")
    if collab_btn.count() > 0:
        collab_btn.first.click()
        page.wait_for_timeout(150)
        push_trigger = page.locator(".lt-collab-popover button", has_text="Push")
        if push_trigger.count() > 0:
            push_trigger.first.click()
            page.wait_for_timeout(250)
            preflight_dialog_detail = page.evaluate("""() => {
              const dialog = document.querySelector('.lt-push-preflight-dialog');
              const body = dialog?.querySelector('.lt-drawer-dialog-body');
              const footer = dialog?.querySelector('.lt-drawer-dialog-footer');
              const btns = Array.from(footer?.querySelectorAll('button') || []);
              const commitPush = btns.find((b) => (b.textContent || '').includes('Commit & Push'));
              const dr = dialog ? dialog.getBoundingClientRect() : null;
              const fr = footer ? footer.getBoundingClientRect() : null;
              const br = commitPush ? commitPush.getBoundingClientRect() : null;
              return {
                hasDialog: Boolean(dialog),
                hasBody: Boolean(body),
                hasFooter: Boolean(footer),
                hasCommitPush: Boolean(commitPush),
                viewportHeight: window.innerHeight,
                dialogBottom: dr ? Math.round(dr.bottom) : null,
                footerTop: fr ? Math.round(fr.top) : null,
                footerBottom: fr ? Math.round(fr.bottom) : null,
                btnTop: br ? Math.round(br.top) : null,
                btnBottom: br ? Math.round(br.bottom) : null,
                btnHeight: br ? Math.round(br.height) : null,
                bodyOverflowY: body ? getComputedStyle(body).overflowY : null
              };
            }""")
            shot_pf_dlg = os.path.join(out_dir, "harness-push-preflight-600.png")
            page.screenshot(path=shot_pf_dlg)
            results["screenshots"].append(shot_pf_dlg)
            preflight_dialog_ok = (
                bool(preflight_dialog_detail.get("hasCommitPush"))
                and preflight_dialog_detail.get("btnTop", -1) >= 0
                and preflight_dialog_detail.get("btnBottom", 9999) <= 600
                and preflight_dialog_detail.get("btnHeight", 0) >= 20
                and preflight_dialog_detail.get("bodyOverflowY") == "auto"
            )
            page.keyboard.press("Escape")
            page.wait_for_timeout(120)
    page.set_viewport_size({"width": 1280, "height": 800})
    page.wait_for_timeout(100)
    record("push_preflight_commit_and_push_reachable_600px", preflight_dialog_ok, json.dumps(preflight_dialog_detail))

    # 6d) Plain paste by default + opt-in Smart Paste action pill in .tex (and BibTeX never triggers table conversion)
    paste_ux_detail = page.evaluate("""() => {
      const content = document.querySelector('.cm-editor .cm-content');
      if (!content) return { error: 'no_editor' };
      content.focus();
      const bibtex = '@article{sample2025,\\n  title = {A, B},\\n  author = {Author, First and Coauthor, Second},\\n  year = {2025}\\n}';
      const dtBib = new DataTransfer();
      dtBib.setData('text/plain', bibtex);
      content.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dtBib, bubbles: true, cancelable: true }));
      const bibPill = document.querySelector('.lt-paste-pill');
      return {
        bibTriggeredPill: Boolean(bibPill)
      };
    }""")
    # Now trigger a real TSV table paste via CodeMirror input.paste event by dispatching a paste event
    table_paste_detail = page.evaluate("""() => {
      const content = document.querySelector('.cm-editor .cm-content');
      if (!content) return { error: 'no_editor' };
      content.focus();
      const tsv = 'Method\\tAcc\\nBaseline\\t88.2\\nOurs\\t93.4';
      const dt = new DataTransfer();
      dt.setData('text/plain', tsv);
      content.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      return { dispatched: true };
    }""")
    page.wait_for_timeout(180)
    pill_before_click = page.evaluate("""() => {
      const pill = document.querySelector('.lt-paste-pill');
      const btn = pill?.querySelector('.lt-paste-convert-btn');
      const editorText = document.querySelector('.cm-editor .cm-content')?.textContent || '';
      const r = pill ? pill.getBoundingClientRect() : null;
      return {
        hasPill: Boolean(pill),
        btnText: btn ? btn.textContent : null,
        plainPastedFirst: editorText.includes('Baseline') && !editorText.includes('\\\\begin{tabular}'),
        pillTop: r ? Math.round(r.top) : null,
        pillBottom: r ? Math.round(r.bottom) : null,
        viewportHeight: window.innerHeight
      };
    }""")
    shot_paste_pill = os.path.join(out_dir, "harness-paste-pill.png")
    page.screenshot(path=shot_paste_pill)
    results["screenshots"].append(shot_paste_pill)

    converted_after_click = False
    if pill_before_click.get("hasPill"):
        page.click(".lt-paste-pill .lt-paste-convert-btn")
        page.wait_for_timeout(200)
        after_click = page.evaluate("""() => {
          const pill = document.querySelector('.lt-paste-pill');
          const editorText = document.querySelector('.cm-editor .cm-content')?.textContent || '';
          return {
            pillDismissed: !pill,
            hasTabular: editorText.includes('\\\\begin{tabular}') || editorText.includes('Baseline & 88.2')
          };
        }""")
        converted_after_click = bool(after_click.get("pillDismissed")) and bool(after_click.get("hasTabular"))
        pill_before_click["afterClick"] = after_click
    pill_before_click["bib"] = paste_ux_detail
    paste_ux_ok = (
        not paste_ux_detail.get("bibTriggeredPill")
        and bool(pill_before_click.get("hasPill"))
        and bool(pill_before_click.get("plainPastedFirst"))
        and pill_before_click.get("pillBottom", 9999) <= 800
        and converted_after_click
    )
    record("plain_paste_default_and_optin_convert_pill", paste_ux_ok, json.dumps(pill_before_click))

    # 6e) Ask an Agent modal: paired host badge, running chat + launch target, live Model & Effort pickers
    ask_btn = page.locator(".lt-editor-bar button:has-text('Ask Agent')")
    ask_modal_detail = {}
    ask_modal_ok = False
    if ask_btn.count() > 0:
        ask_btn.first.click()
        page.wait_for_timeout(260)
        initial_state = page.evaluate("""() => {
          const dlg = document.querySelector('.lt-ask-agent-dialog');
          const badge = dlg?.querySelector('.lt-ask-agent-host-badge');
          const targetSel = dlg?.querySelector('.lt-ask-agent-target-select');
          const modelRow = dlg?.querySelector('.lt-ask-agent-model-row');
          return {
            open: Boolean(dlg && !dlg.closest('.lt-ask-agent-backdrop')?.hidden),
            hostBadge: badge && !badge.hidden ? badge.textContent : null,
            initialTarget: targetSel ? targetSel.value : null,
            modelRowHiddenOnRunning: Boolean(modelRow?.hidden)
          };
        }""")
        page.select_option(".lt-ask-agent-target-select", "launch:claude")
        page.wait_for_timeout(120)
        page.select_option(".lt-ask-agent-model-row select[aria-label='Effort']", "high")
        page.fill(".lt-ask-agent-dialog textarea", "Check equations for consistency")
        page.wait_for_timeout(120)
        shot_ask = os.path.join(out_dir, "harness-ask-agent-modal.png")
        page.screenshot(path=shot_ask)
        results["screenshots"].append(shot_ask)
        launch_state = page.evaluate("""() => {
          const dlg = document.querySelector('.lt-ask-agent-dialog');
          const modelRow = dlg?.querySelector('.lt-ask-agent-model-row');
          const modelSel = modelRow?.querySelector("select[aria-label='Model']");
          const effortSel = modelRow?.querySelector("select[aria-label='Effort']");
          const mr = modelRow ? modelRow.getBoundingClientRect() : null;
          const dr = dlg ? dlg.getBoundingClientRect() : null;
          return {
            modelRowVisible: Boolean(modelRow && !modelRow.hidden),
            modelOptions: modelSel ? modelSel.options.length : 0,
            effortOptions: effortSel ? effortSel.options.length : 0,
            effortVal: effortSel ? effortSel.value : null,
            withinDialog: Boolean(mr && dr && mr.right <= dr.right + 1 && mr.bottom <= dr.bottom + 1)
          };
        }""")
        page.click(".lt-ask-agent-dialog .lt-primary-btn")
        page.wait_for_timeout(180)
        submitted = page.evaluate("() => window.__lastAgentAskPayload || null")
        ask_modal_detail = {"initial": initial_state, "launch": launch_state, "submitted": submitted}
        ask_modal_ok = (
            bool(initial_state.get("open"))
            and initial_state.get("hostBadge") == "lab-station"
            and bool(initial_state.get("modelRowHiddenOnRunning"))
            and bool(launch_state.get("modelRowVisible"))
            and launch_state.get("modelOptions", 0) >= 3
            and launch_state.get("effortOptions", 0) >= 4
            and bool(launch_state.get("withinDialog"))
            and isinstance(submitted, dict)
            and submitted.get("agentKind") == "claude"
            and submitted.get("model") == "claude-opus-5-6"
            and submitted.get("effort") == "high"
        )
    record("ask_agent_modal_paired_host_and_model_effort", ask_modal_ok, json.dumps(ask_modal_detail))

    # ---- 6f. Permanent R1 Interactive Stress Tests (UX-1..UX-11, ADD-1..ADD-5)
    page.set_viewport_size({"width": 1280, "height": 800})
    page.wait_for_timeout(150)

    # Restore healthy build with 1 synthetic diagnostic issue so F8 & DiagnosticsDrawer are testable
    page.evaluate("""() => {
      window.__lumenHarness.missingTools = false;
      window.__lumenHarness.emitPlugin('build.changed', {
        version: 100,
        root: '/tmp/lumen-harness/main.tex',
        rootDir: '/tmp/lumen-harness',
        projectDir: '/tmp/lumen-harness',
        hostKey: 'local',
        workspaceId: 'ws-harness',
        name: 'main.tex',
        engine: 'xelatex',
        status: 'failed',
        rev: 2,
        pdfSize: 430,
        chunks: 1,
        outDir: '/tmp/lumen-harness/build',
        isRemote: false,
        upload: null,
        result: {
          ok: false,
          produced: true,
          durationMs: 40,
          usedLatexmk: true,
          issues: [{ severity: 'error', file: 'main.tex', line: 10, message: 'Synthetic undefined control sequence' }],
          requirements: [],
          logTail: ''
        }
      });
    }""")
    page.wait_for_timeout(200)

    # UX-1 & ADD-1: DiagnosticsDrawer <-> ReviewDrawer mutual exclusion, zero detachment, full-height side drawer
    # Close any open drawer first
    page.evaluate("""() => {
      const closeDiag = document.querySelector('.lt-diagnostics-drawer:not([hidden]) .lt-icon-btn');
      if (closeDiag) closeDiag.click();
      const closeRev = document.querySelector('.lt-review-drawer:not([hidden]) .lt-icon-btn');
      if (closeRev) closeRev.click();
    }""")
    page.wait_for_timeout(120)
    page.click(".lt-errors-btn")
    page.wait_for_timeout(180)
    ux1_step1 = page.evaluate("""() => {
      const diag = document.querySelector('.lt-diagnostics-drawer');
      const r = diag ? diag.getBoundingClientRect() : null;
      const errBtn = document.querySelector('.lt-errors-btn');
      return {
        connected: Boolean(diag && diag.isConnected),
        open: Boolean(diag && !diag.hidden),
        width: r ? Math.round(r.width) : 0,
        height: r ? Math.round(r.height) : 0,
        btnActive: errBtn?.getAttribute('aria-pressed') === 'true'
      };
    }""")
    # Switch to ReviewDrawer via overflow -> diff
    overflow_btn.click()
    page.wait_for_timeout(100)
    page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='diff']").click()
    page.wait_for_timeout(180)
    ux1_step2 = page.evaluate("""() => {
      const diag = document.querySelector('.lt-diagnostics-drawer');
      const rev = document.querySelector('.lt-review-drawer');
      const errBtn = document.querySelector('.lt-errors-btn');
      return {
        diagConnected: Boolean(diag && diag.isConnected),
        diagHidden: Boolean(diag && diag.hidden),
        revOpen: Boolean(rev && !rev.hidden),
        errBtnActive: errBtn?.getAttribute('aria-pressed') === 'true'
      };
    }""")
    # Reopen DiagnosticsDrawer from toolbar button
    page.click(".lt-errors-btn")
    page.wait_for_timeout(180)
    ux1_step3 = page.evaluate("""() => {
      const diag = document.querySelector('.lt-diagnostics-drawer');
      const rev = document.querySelector('.lt-review-drawer');
      const r = diag ? diag.getBoundingClientRect() : null;
      return {
        diagConnected: Boolean(diag && diag.isConnected),
        diagOpen: Boolean(diag && !diag.hidden),
        revHidden: Boolean(!rev || rev.hidden),
        width: r ? Math.round(r.width) : 0,
        height: r ? Math.round(r.height) : 0
      };
    }""")
    # Switch back to ReviewDrawer, then press F8 to verify F8 switches cleanly to DiagnosticsDrawer
    overflow_btn.click()
    page.wait_for_timeout(100)
    page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='diff']").click()
    page.wait_for_timeout(150)
    page.locator(".cm-editor:visible .cm-content").first.click()
    page.keyboard.press("F8")
    page.wait_for_timeout(180)
    ux1_f8 = page.evaluate("""() => {
      const diag = document.querySelector('.lt-diagnostics-drawer');
      const rev = document.querySelector('.lt-review-drawer');
      return {
        diagOpen: Boolean(diag && !diag.hidden && diag.isConnected),
        revHidden: Boolean(!rev || rev.hidden)
      };
    }""")
    # Switch to ReviewDrawer, then open Preflight to verify mutual exclusion
    overflow_btn.click()
    page.wait_for_timeout(100)
    page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='diff']").click()
    page.wait_for_timeout(150)
    overflow_btn.click()
    page.wait_for_timeout(100)
    page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='preflight']").click()
    page.wait_for_timeout(200)
    ux1_preflight = page.evaluate("""() => {
      const diag = document.querySelector('.lt-diagnostics-drawer');
      const rev = document.querySelector('.lt-review-drawer');
      return {
        diagOpen: Boolean(diag && !diag.hidden && diag.isConnected),
        revHidden: Boolean(!rev || rev.hidden)
      };
    }""")
    # Close DiagnosticsDrawer cleanly
    page.evaluate("() => document.querySelector('.lt-diagnostics-drawer:not([hidden]) .lt-icon-btn')?.click()")
    page.wait_for_timeout(120)
    ux1_ok = (
        ux1_step1["connected"] and ux1_step1["open"] and ux1_step1["width"] >= 260 and ux1_step1["height"] >= 600 and ux1_step1["btnActive"]
        and ux1_step2["diagConnected"] and ux1_step2["diagHidden"] and ux1_step2["revOpen"] and not ux1_step2["errBtnActive"]
        and ux1_step3["diagConnected"] and ux1_step3["diagOpen"] and ux1_step3["revHidden"] and ux1_step3["width"] >= 260 and ux1_step3["height"] >= 600
        and ux1_f8["diagOpen"] and ux1_f8["revHidden"]
        and ux1_preflight["diagOpen"] and ux1_preflight["revHidden"]
    )
    record("ux1_add1_drawer_mutual_exclusion_and_full_height", ux1_ok, json.dumps({
        "step1": ux1_step1, "step2": ux1_step2, "step3": ux1_step3, "f8": ux1_f8, "preflight": ux1_preflight
    }))

    # UX-2 & UX-11 & ADD-4: Modal shortcut suppression + Focus mode CM wiring + Escape exit
    compile_count_before = page.evaluate("() => (window.__lumenRpcCalls || []).filter(c => c.name === 'latex.compile').length")
    page.locator(".lt-cite-btn:visible").first.click()
    page.wait_for_timeout(150)
    # Focus the Cancel button inside CiteModal so searchInput's bare-Enter handler does not consume Mod+Enter
    page.locator(".lt-cite-modal .lt-cite-footer button").last.focus()
    page.keyboard.press("F8")
    page.keyboard.press("Control+Enter")
    page.keyboard.press("Meta+Enter")
    page.keyboard.press("Control+Shift+P")
    page.keyboard.press("Meta+Shift+P")
    page.wait_for_timeout(180)
    ux2_state = page.evaluate("""() => {
      const diag = document.querySelector('.lt-diagnostics-drawer');
      const pal = document.querySelector('.lt-palette-dialog');
      const cite = document.querySelector('.lt-cite-modal[aria-modal="true"]');
      const compileCountAfter = (window.__lumenRpcCalls || []).filter(c => c.name === 'latex.compile').length;
      return {
        citeStillOpen: Boolean(cite && cite.offsetParent !== null),
        diagHidden: Boolean(!diag || diag.hidden),
        paletteHidden: Boolean(!pal || pal.offsetParent === null),
        compileCountAfter
      };
    }""")
    page.keyboard.press("Escape")
    page.wait_for_timeout(120)
    ux2_ok = (
        ux2_state["citeStillOpen"]
        and ux2_state["diagHidden"]
        and ux2_state["paletteHidden"]
        and ux2_state["compileCountAfter"] == compile_count_before
    )
    record("ux2_global_shortcuts_suppressed_behind_modal", ux2_ok, json.dumps({"before": compile_count_before, **ux2_state}))

    # Focus mode CM wiring (UX-11) & Escape exit (ADD-4)
    # Ensure at least two blank-line-delimited paragraphs exist so other paragraphs dim in Focus mode
    page.locator(".cm-editor:visible .cm-content").first.click()
    page.keyboard.press("End")
    page.keyboard.type("\n\nFocus paragraph check.\n")
    page.wait_for_timeout(100)
    overflow_btn.click()
    page.wait_for_timeout(100)
    page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='focus']").click()
    page.wait_for_timeout(200)
    focus_active_state = page.evaluate("""() => ({
      ltFocus: Boolean(document.querySelector('.lt-app.lt-focus')),
      cmFocusActive: Boolean(document.querySelector('.cm-lt-focus-active')),
      cmFocusDimCount: document.querySelectorAll('.cm-lt-focus-dim').length
    })""")
    page.keyboard.press("Escape")
    page.wait_for_timeout(180)
    focus_after_esc = page.evaluate("""() => ({
      ltFocus: Boolean(document.querySelector('.lt-app.lt-focus')),
      cmFocusActive: Boolean(document.querySelector('.cm-lt-focus-active'))
    })""")
    record(
        "ux11_add4_focus_mode_cm_wired_and_escape_exits",
        focus_active_state["ltFocus"] and focus_active_state["cmFocusActive"] and focus_active_state["cmFocusDimCount"] > 0 and (not focus_after_esc["ltFocus"]) and (not focus_after_esc["cmFocusActive"]),
        json.dumps({"active": focus_active_state, "afterEsc": focus_after_esc})
    )

    # UX-3: Split divider drag, blur cleanup, keyboard resize, double-click reset & rail resizer
    if page.locator(".lt-pdf-pane").evaluate("el => el.hidden"):
        page.click(".lt-toolbar .lt-toggle-btn[title*='PDF']")
        page.wait_for_timeout(180)
    div_box = page.locator(".lt-split-divider").bounding_box()
    width_before = page.locator(".lt-editor-col").bounding_box()["width"]
    page.mouse.move(div_box["x"] + div_box["width"] / 2, div_box["y"] + div_box["height"] / 2)
    page.mouse.down()
    page.mouse.move(220, div_box["y"] + 80, steps=4)
    width_left = page.locator(".lt-editor-col").bounding_box()["width"]
    page.mouse.move(1040, div_box["y"] + 80, steps=4)
    width_right = page.locator(".lt-editor-col").bounding_box()["width"]
    page.mouse.up()
    page.wait_for_timeout(100)

    # Window blur mid-drag clears .lt-resizing & .is-dragging
    div_box2 = page.locator(".lt-split-divider").bounding_box()
    page.mouse.move(div_box2["x"] + div_box2["width"] / 2, div_box2["y"] + div_box2["height"] / 2)
    page.mouse.down()
    page.mouse.move(div_box2["x"] - 30, div_box2["y"] + 40)
    during_drag = page.evaluate("""() => ({
      bodyResizing: document.body.classList.contains('lt-resizing'),
      divDragging: document.querySelector('.lt-split-divider')?.classList.contains('is-dragging')
    })""")
    page.evaluate("() => window.dispatchEvent(new Event('blur'))")
    page.mouse.up()
    page.wait_for_timeout(100)
    after_blur = page.evaluate("""() => ({
      bodyResizing: document.body.classList.contains('lt-resizing'),
      divDragging: document.querySelector('.lt-split-divider')?.classList.contains('is-dragging')
    })""")

    # Keyboard resize + double-click 50/50 reset
    page.locator(".lt-split-divider").focus()
    val_start = int(page.locator(".lt-split-divider").get_attribute("aria-valuenow") or "50")
    page.keyboard.press("ArrowLeft")
    val_left = int(page.locator(".lt-split-divider").get_attribute("aria-valuenow") or "50")
    page.keyboard.press("ArrowRight")
    page.keyboard.press("ArrowRight")
    val_right = int(page.locator(".lt-split-divider").get_attribute("aria-valuenow") or "50")
    page.keyboard.press("Home")
    val_home = int(page.locator(".lt-split-divider").get_attribute("aria-valuenow") or "50")
    page.locator(".lt-split-divider").dblclick()
    page.wait_for_timeout(100)
    val_reset = int(page.locator(".lt-split-divider").get_attribute("aria-valuenow") or "0")

    # .lt-rail-resizer bounded drag & keyboard resize (hide PDF so wide rail is active)
    page.click(".lt-toolbar .lt-toggle-btn[title*='PDF']")
    page.wait_for_timeout(180)
    if page.locator(".lt-review-rail").evaluate("el => el.hidden"):
        page.click(".lt-review-btn")
        page.wait_for_timeout(180)
    rail_res_box = page.locator(".lt-rail-resizer").bounding_box()
    rail_w0 = int(page.locator(".lt-rail-resizer").get_attribute("aria-valuenow") or "0")
    page.mouse.move(rail_res_box["x"] + rail_res_box["width"] / 2, rail_res_box["y"] + 80)
    page.mouse.down()
    page.mouse.move(rail_res_box["x"] - 60, rail_res_box["y"] + 80, steps=3)
    page.mouse.up()
    rail_w_drag = int(page.locator(".lt-rail-resizer").get_attribute("aria-valuenow") or "0")
    page.locator(".lt-rail-resizer").focus()
    page.keyboard.press("Home")
    rail_w_home = int(page.locator(".lt-rail-resizer").get_attribute("aria-valuenow") or "0")
    page.keyboard.press("End")
    rail_w_end = int(page.locator(".lt-rail-resizer").get_attribute("aria-valuenow") or "0")
    page.locator(".lt-rail-resizer").dblclick()
    page.click(".lt-toolbar .lt-toggle-btn[title*='PDF']")
    page.wait_for_timeout(180)

    ux3_ok = (
        width_left < width_before and width_right > width_left
        and during_drag["bodyResizing"] and during_drag["divDragging"]
        and (not after_blur["bodyResizing"]) and (not after_blur["divDragging"])
        and val_left < val_start and val_right > val_left and val_home == 22 and val_reset == 50
        and rail_w_drag >= rail_w0 and rail_w_home < rail_w_end and rail_w_home >= 188
    )
    record("ux3_split_divider_and_rail_resizer_drag_blur_kbd_reset", ux3_ok, json.dumps({
        "widthBefore": width_before, "widthLeft": width_left, "widthRight": width_right,
        "duringDrag": during_drag, "afterBlur": after_blur,
        "vals": [val_start, val_left, val_right, val_home, val_reset],
        "railVals": [rail_w0, rail_w_drag, rail_w_home, rail_w_end]
    }))

    # UX-4 & ADD-3 & UX-6: Diverged Pull -> MergeModal, rapid double-click Pull dedup, Push behind>0 CTA, expired preflightId inline recovery
    page.evaluate("""() => {
      window.__lumenPullCalls = 0;
      window.__lumenHarnessMock = {
        async collabPull() {
          window.__lumenPullCalls += 1;
          await new Promise(r => setTimeout(r, 140));
          return {
            ok: false,
            diverged: true,
            message: 'Local and remote diverged',
            status: {
              projectDir: '/tmp/lumen-harness', isGitRepo: true, effective: 'overleaf', detected: 'overleaf',
              override: 'auto', provider: 'overleaf', readiness: 'ready', remote: 'overleaf', branch: 'main',
              remoteBranch: 'master', inMerge: false, capabilities: ['sync', 'push-preflight', 'overleaf-bridge'],
              remotes: [{ name: 'overleaf', kind: 'overleaf', url: 'https://git.overleaf.com/0123456789abcdef01234567', displayUrl: 'git.overleaf.com/012345…' }],
              review: { layout: 'v2', sharing: 'private', tracked: false, uncommitted: 0 },
              outbox: { pending: 0, needsPush: 0, failed: 0 }, setup: [],
              sync: { ahead: 1, behind: 2, fetchedAt: Date.now() }
            }
          };
        }
      };
    }""")
    page.locator(".lt-collab-pill").click()
    page.wait_for_timeout(120)
    # Rapid triple-click on Pull button in CollabBadge popover while in-flight
    page.evaluate("""() => {
      const btn = Array.from(document.querySelectorAll('.lt-collab-popover button')).find(b => (b.textContent || '').trim() === 'Pull');
      if (btn) { btn.click(); btn.click(); btn.click(); }
    }""")
    page.wait_for_timeout(280)
    ux4_ux6_state = page.evaluate("""() => {
      const dlg = document.querySelector('.lt-merge-dialog[aria-modal="true"]');
      return {
        pullCalls: window.__lumenPullCalls || 0,
        mergeModalOpen: Boolean(dlg && dlg.offsetParent !== null)
      };
    }""")
    page.keyboard.press("Escape")
    page.wait_for_timeout(140)

    # Behind > 0 Push preflight shows inline Pull / Merge CTA
    page.evaluate("""() => {
      window.__lumenHarnessMock.collabPushPreflight = async () => ({
        preflightId: 'pf-behind',
        expiresAt: Date.now() + 60000,
        target: { remote: 'overleaf', branch: 'master', kind: 'overleaf' },
        commits: 1,
        behind: 2,
        risk: 'medium',
        reasons: ['Remote branch has 2 newer commit(s).'],
        files: [],
        uncommitted: [],
        affectedExternalThreads: [],
        blocked: 'Remote is ahead by 2 commit(s). Pull and merge before pushing.'
      });
    }""")
    if page.locator(".lt-collab-popover").evaluate("el => Boolean(el && el.hidden)"):
        page.locator(".lt-collab-pill").click()
        page.wait_for_timeout(120)
    page.locator(".lt-collab-popover button", has_text="Push").first.click()
    page.wait_for_timeout(200)
    add3_behind = page.evaluate("""() => {
      const dlg = document.querySelector('.lt-push-preflight-dialog');
      const cta = Array.from(dlg?.querySelectorAll('button') || []).find(b => (b.textContent || '').includes('Pull / Merge'));
      return { open: Boolean(dlg), hasPullMergeCta: Boolean(cta && cta.offsetParent !== null) };
    }""")
    page.keyboard.press("Escape")
    page.wait_for_timeout(140)

    # Expired preflightId / Push error keeps dialog open with inline recovery/error instead of vanishing silently
    page.evaluate("""() => {
      let pfCalls = 0;
      window.__lumenHarnessMock.collabPushPreflight = async () => {
        pfCalls += 1;
        return {
          preflightId: 'pf-fresh-' + pfCalls,
          expiresAt: Date.now() + 60000,
          target: { remote: 'overleaf', branch: 'master', kind: 'overleaf' },
          commits: 1,
          behind: 0,
          risk: 'low',
          reasons: ['1 commit ready to push.'],
          files: [],
          uncommitted: [],
          affectedExternalThreads: [],
          blocked: null
        };
      };
      window.__lumenHarnessMock.collabPush = async () => ({
        ok: false,
        message: 'conflict: HEAD changed since preflight',
        status: {
          projectDir: '/tmp/lumen-harness', isGitRepo: true, effective: 'overleaf', detected: 'overleaf',
          override: 'auto', provider: 'overleaf', readiness: 'ready', remote: 'overleaf', branch: 'main',
          remoteBranch: 'master', inMerge: false, capabilities: ['sync', 'push-preflight', 'overleaf-bridge'],
          remotes: [{ name: 'overleaf', kind: 'overleaf', url: 'https://git.overleaf.com/0123456789abcdef01234567', displayUrl: 'git.overleaf.com/012345…' }],
          review: { layout: 'v2', sharing: 'private', tracked: false, uncommitted: 0 },
          outbox: { pending: 0, needsPush: 0, failed: 0 }, setup: [],
          sync: { ahead: 1, behind: 0, fetchedAt: Date.now() }
        }
      });
    }""")
    if page.locator(".lt-collab-popover").evaluate("el => Boolean(el && el.hidden)"):
        page.locator(".lt-collab-pill").click()
        page.wait_for_timeout(120)
    page.locator(".lt-collab-popover button", has_text="Push").first.click()
    page.wait_for_timeout(200)
    page.locator(".lt-push-preflight-dialog .lt-drawer-dialog-footer .lt-primary-btn").click()
    page.wait_for_timeout(220)
    add3_expired = page.evaluate("""() => {
      const dlg = document.querySelector('.lt-push-preflight-dialog');
      const err = dlg?.querySelector('.lt-inline-status.is-failed');
      return {
        dialogStillOpen: Boolean(dlg && dlg.offsetParent !== null),
        inlineError: err && !err.hidden ? (err.textContent || '') : ''
      };
    }""")
    page.keyboard.press("Escape")
    page.wait_for_timeout(140)
    page.evaluate("() => { window.__lumenHarnessMock = {}; }")
    ux4_ok = (
        ux4_ux6_state["pullCalls"] == 1
        and ux4_ux6_state["mergeModalOpen"]
        and add3_behind["open"] and add3_behind["hasPullMergeCta"]
        and add3_expired["dialogStillOpen"] and "HEAD changed since preflight" in add3_expired["inlineError"]
    )
    record("ux4_ux6_add3_git_pull_dedup_merge_and_push_recovery", ux4_ok, json.dumps({
        "pull": ux4_ux6_state, "behind": add3_behind, "expired": add3_expired
    }))

    # UX-7: Floating popover coordination (PdfPane Outline -> Toolbar Insert -> CollabBadge)
    page.locator(".lt-pdf-header button[title*='Outline'], .lt-pdf-header button[aria-label*='Outline']").first.click()
    page.wait_for_timeout(120)
    pop1 = page.evaluate("() => !document.querySelector('.lt-outline-popover')?.hidden")
    page.locator(".lt-insert-btn").first.click()
    page.wait_for_timeout(120)
    pop2 = page.evaluate("""() => ({
      outlineHidden: Boolean(document.querySelector('.lt-outline-popover')?.hidden),
      insertOpen: Boolean(document.querySelector('.lt-insert-menu') && !document.querySelector('.lt-insert-menu').hidden)
    })""")
    page.locator(".lt-collab-pill").first.click()
    page.wait_for_timeout(120)
    pop3 = page.evaluate("""() => {
      const openCount = ['.lt-outline-popover', '.lt-insert-menu', '.lt-collab-popover', '.lt-overflow-menu', '.lt-pdf-overflow-menu']
        .filter(sel => { const el = document.querySelector(sel); return Boolean(el && !el.hidden); }).length;
      return {
        insertHidden: Boolean(document.querySelector('.lt-insert-menu')?.hidden),
        collabOpen: Boolean(document.querySelector('.lt-collab-popover') && !document.querySelector('.lt-collab-popover').hidden),
        openCount
      };
    }""")
    page.keyboard.press("Escape")
    page.wait_for_timeout(100)
    record(
        "ux7_single_floating_popover_at_once",
        pop1 and pop2["outlineHidden"] and pop2["insertOpen"] and pop3["insertHidden"] and pop3["collabOpen"] and pop3["openCount"] == 1,
        json.dumps({"pop1": pop1, "pop2": pop2, "pop3": pop3})
    )

    # UX-8: visibilitychange hidden -> visible emits latex.visibility RPCs
    vis_before = page.evaluate("() => (window.__lumenRpcCalls || []).filter(c => c.name === 'latex.visibility').length")
    page.evaluate("""() => {
      let state = 'hidden';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
      state = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      delete document.visibilityState;
    }""")
    page.wait_for_timeout(150)
    vis_calls = page.evaluate(f"() => (window.__lumenRpcCalls || []).filter(c => c.name === 'latex.visibility').slice({vis_before}).map(c => c.data?.visible)")
    record("ux8_visibilitychange_emits_latex_visibility", vis_calls == [False, True], json.dumps({"vis_calls": vis_calls}))

    # UX-9: In-house multi-file tabs (quick-open '+', switching between main/bib/tex, dirty dot, Save & Close, clean close)
    # Close sidebar first to prove tabs work completely standalone
    if not page.locator(".lt-file-sidebar").evaluate("el => el.hidden"):
        page.locator(".lt-file-sidebar .lt-sidebar-header .lt-icon-btn").last.click()
        page.wait_for_timeout(120)
    # Open references.bib via the '+' quick-open button on the tab strip
    page.locator(".lt-file-tabs-add").click()
    page.wait_for_timeout(140)
    page.locator(".lt-file-tabs-picker-item", has_text="references.bib").first.click()
    page.wait_for_timeout(200)
    # Switch to method.tex tab (already opened earlier, or open via '+')
    if page.locator(".lt-file-tab[data-rel='sections/method.tex']").count() == 0:
        page.locator(".lt-file-tabs-add").click()
        page.wait_for_timeout(120)
        page.locator(".lt-file-tabs-picker-item", has_text="sections/method.tex").first.click()
        page.wait_for_timeout(200)
    else:
        page.locator(".lt-file-tab[data-rel='sections/method.tex']").first.click()
        page.wait_for_timeout(180)
    # Save method.tex so it starts clean
    page.locator(".cm-editor:visible .cm-content").first.click()
    page.keyboard.press("Control+s")
    page.keyboard.press("Meta+s")
    page.wait_for_timeout(200)
    tabs_before_edit = page.evaluate("""() => {
      const bar = document.querySelector('.lt-file-tabs');
      const rels = Array.from(document.querySelectorAll('.lt-file-tab')).map(t => t.getAttribute('data-rel'));
      const activeRel = document.querySelector('.lt-file-tab.is-active')?.getAttribute('data-rel') || '';
      const methodDirty = Boolean(document.querySelector(".lt-file-tab[data-rel='sections/method.tex'] .lt-file-tab-dirty"));
      return { visible: Boolean(bar && !bar.hidden), rels, activeRel, methodDirty };
    }""")
    page.locator(".cm-editor:visible .cm-content").first.click()
    page.keyboard.type("DIRTY_DOT_TEST ")
    page.wait_for_timeout(150)
    shot_tabs = os.path.join(out_dir, "harness-file-tabs.png")
    page.screenshot(path=shot_tabs)
    results["screenshots"].append(shot_tabs)
    tabs_after_edit = page.evaluate("""() => ({
      methodDirty: Boolean(document.querySelector(".lt-file-tab[data-rel='sections/method.tex'] .lt-file-tab-dirty"))
    })""")
    # Click main.tex tab directly to switch back in 1 click
    page.locator(".lt-file-tab[data-rel='main.tex']").click()
    page.wait_for_timeout(180)
    tabs_after_primary = page.evaluate("""() => ({
      activeRel: document.querySelector('.lt-file-tab.is-active')?.getAttribute('data-rel') || '',
      methodStillDirty: Boolean(document.querySelector(".lt-file-tab[data-rel='sections/method.tex'] .lt-file-tab-dirty"))
    })""")
    # Close dirty method.tex tab -> confirm dialog -> Save & Close
    page.locator(".lt-file-tab[data-rel='sections/method.tex'] .lt-file-tab-close").click()
    page.wait_for_timeout(140)
    confirm_seen = page.locator(".lt-file-tabs-confirm").count() > 0
    if confirm_seen:
        page.locator(".lt-file-tabs-confirm .lt-primary-btn").click()
        page.wait_for_timeout(200)
    # Close clean references.bib tab -> closes immediately without confirm
    page.locator(".lt-file-tab[data-rel='references.bib'] .lt-file-tab-close").click()
    page.wait_for_timeout(150)
    tabs_after_close = page.evaluate("""() => ({
      rels: Array.from(document.querySelectorAll('.lt-file-tab')).map(t => t.getAttribute('data-rel')),
      activeRel: document.querySelector('.lt-file-tab.is-active')?.getAttribute('data-rel') || ''
    })""")
    ux9_ok = (
        tabs_before_edit["visible"]
        and "main.tex" in tabs_before_edit["rels"]
        and "references.bib" in tabs_before_edit["rels"]
        and "sections/method.tex" in tabs_before_edit["rels"]
        and tabs_before_edit["activeRel"] == "sections/method.tex"
        and not tabs_before_edit["methodDirty"]
        and tabs_after_edit["methodDirty"]
        and tabs_after_primary["activeRel"] == "main.tex"
        and tabs_after_primary["methodStillDirty"]
        and confirm_seen
        and tabs_after_close["rels"] == ["main.tex"]
        and tabs_after_close["activeRel"] == "main.tex"
    )
    record("ux9_in_house_file_tabs_switch_dirty_close_and_picker", ux9_ok, json.dumps({
        "before": tabs_before_edit, "afterEdit": tabs_after_edit, "afterPrimary": tabs_after_primary, "confirmSeen": confirm_seen, "afterClose": tabs_after_close
    }))

    # UX-10 & ADD-2: Simultaneous FileSidebar + ReviewRail + ReviewDrawer + PdfPane across wide/short/narrow viewports
    if page.locator(".lt-file-sidebar").evaluate("el => el.hidden"):
        overflow_btn.click()
        page.wait_for_timeout(100)
        page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='files']").click()
        page.wait_for_timeout(140)
    if page.locator(".lt-review-rail").evaluate("el => el.hidden"):
        page.click(".lt-review-btn")
        page.wait_for_timeout(140)
    if page.locator(".lt-review-drawer").evaluate("el => !el || el.hidden"):
        overflow_btn.click()
        page.wait_for_timeout(100)
        page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='diff']").click()
        page.wait_for_timeout(140)
    if page.locator(".lt-pdf-pane").evaluate("el => el.hidden"):
        page.click(".lt-toolbar .lt-toggle-btn[title*='PDF']")
        page.wait_for_timeout(140)

    layout_matrix = []
    for vw, vh in [(1920, 1080), (1280, 800), (1280, 480), (900, 700), (740, 700), (500, 700)]:
        page.set_viewport_size({"width": vw, "height": vh})
        page.wait_for_timeout(180)
        probe = page.evaluate("""() => {
          const sels = [
            ['sidebar', '.lt-file-sidebar'],
            ['editor', '.lt-editor-col'],
            ['pdf', '.lt-pdf-pane'],
            ['drawer', '.lt-review-drawer']
          ];
          const rects = [];
          for (const [name, sel] of sels) {
            const el = document.querySelector(sel);
            if (!el || el.hidden) continue;
            const r = el.getBoundingClientRect();
            if (r.width > 0.5 && r.height > 0.5) {
              rects.push({ name, left: r.left, right: r.right, top: r.top, bottom: r.bottom });
            }
          }
          const overlaps = [];
          for (let i = 0; i < rects.length; i++) {
            for (let j = i + 1; j < rects.length; j++) {
              const a = rects[i], b = rects[j];
              const hit = !(a.right <= b.left + 1 || b.right <= a.left + 1 || a.bottom <= b.top + 1 || b.bottom <= a.top + 1);
              if (hit) overlaps.push([a.name, b.name, a, b]);
            }
          }
          return {
            vw: window.innerWidth,
            vh: window.innerHeight,
            scrollWidth: document.documentElement.scrollWidth,
            overflow: document.documentElement.scrollWidth > window.innerWidth,
            isNarrow: Boolean(document.querySelector('.lt-main-split')?.classList.contains('is-narrow')),
            overlaps,
            panelCount: rects.length
          };
        }""")
        layout_matrix.append(probe)

    page.set_viewport_size({"width": 1280, "height": 800})
    page.wait_for_timeout(150)
    page.evaluate("""() => {
      document.querySelector('.lt-file-sidebar:not([hidden]) .lt-sidebar-header .lt-icon-btn:last-child')?.click();
      document.querySelector('.lt-review-drawer:not([hidden]) .lt-icon-btn')?.click();
    }""")
    page.wait_for_timeout(120)
    ux10_ok = all(
        (not m["overflow"]) and len(m["overlaps"]) == 0 and m["panelCount"] >= 4 and (m["vw"] >= 760 or m["isNarrow"])
        for m in layout_matrix
    )
    record("ux10_add2_simultaneous_panels_zero_overlap_and_overflow", ux10_ok, json.dumps(layout_matrix))

    # UX-11: Full 3-pane (LaTeX + Tabs | Review Notes | PDF) resize stress + Draft Mode toggle/badge + rapid panel storm
    page.set_viewport_size({"width": 1440, "height": 900})
    page.wait_for_timeout(180)
    # Open references.bib & sections/method.tex tabs alongside main.tex, plus Review Rail + PDF
    if page.locator(".lt-review-rail").evaluate("el => el.hidden"):
        page.click(".lt-review-btn")
        page.wait_for_timeout(120)
    if page.locator(".lt-pdf-pane").evaluate("el => el.hidden"):
        page.click(".lt-toolbar .lt-toggle-btn[title*='PDF']")
        page.wait_for_timeout(140)
    page.locator(".lt-file-tabs-add").click()
    page.wait_for_timeout(120)
    page.locator(".lt-file-tabs-picker-item", has_text="references.bib").first.click()
    page.wait_for_timeout(160)
    page.locator(".lt-file-tabs-add").click()
    page.wait_for_timeout(120)
    page.locator(".lt-file-tabs-picker-item", has_text="method.tex").first.click()
    page.wait_for_timeout(160)
    page.locator(".lt-file-tab[data-rel='main.tex']").click()
    page.wait_for_timeout(180)

    # Toggle Fast Draft Mode ON via overflow menu -> amber Draft badge visible -> capture 3-pane screenshot
    overflow_btn.click()
    page.wait_for_timeout(120)
    draft_item = page.locator(".lt-overflow-menu .lt-overflow-item[data-overflow-id='draft-mode']")
    draft_item.click()
    page.wait_for_timeout(160)
    draft_on_state = page.evaluate("""() => {
      const chip = document.querySelector('.lt-draft-mode-chip');
      const item = document.querySelector(".lt-overflow-menu .lt-overflow-item[data-overflow-id='draft-mode']");
      return {
        chipVisible: Boolean(chip && !chip.hidden && chip.offsetParent !== null),
        chipText: chip ? chip.textContent?.trim() : '',
        ariaChecked: item ? item.getAttribute('aria-checked') : ''
      };
    }""")

    shot_3pane = os.path.join(out_dir, "harness-3pane-review-pdf-tabs.png")
    page.screenshot(path=shot_3pane)
    results["screenshots"].append(shot_3pane)

    # Drag BOTH .lt-split-divider (PDF <-> LaTeX+Review) AND .lt-rail-resizer (LaTeX <-> Review) at 1440x900
    def _probe_3pane():
        return page.evaluate("""() => {
          const ed = document.querySelector('.cm-editor:not([hidden])');
          const rail = document.querySelector('.lt-review-rail');
          const pdf = document.querySelector('.lt-pdf-pane');
          const er = ed ? ed.getBoundingClientRect() : { width: 0, right: 0 };
          const rr = rail ? rail.getBoundingClientRect() : { width: 0, left: 0, right: 0 };
          const pr = pdf ? pdf.getBoundingClientRect() : { width: 0, left: 0 };
          return {
            editorW: Math.round(er.width),
            railW: Math.round(rr.width),
            pdfW: Math.round(pr.width),
            railNarrow: Boolean(rail && rail.classList.contains('lt-rail-narrow')),
            noOverlapEdRail: er.right <= rr.left + 2,
            noOverlapRailPdf: rr.right <= pr.left + 12,
            overflow: document.documentElement.scrollWidth > window.innerWidth
          };
        }""")

    p3_initial = _probe_3pane()
    # Drag split divider right by +140px (giving LaTeX + Review more room)
    div_box = page.locator(".lt-split-divider").bounding_box()
    page.mouse.move(div_box["x"] + div_box["width"] / 2, div_box["y"] + div_box["height"] / 2)
    page.mouse.down()
    page.mouse.move(div_box["x"] + 140, div_box["y"] + div_box["height"] / 2, steps=8)
    page.mouse.up()
    page.wait_for_timeout(140)
    p3_after_div_right = _probe_3pane()

    # Now drag rail resizer left by -90px (widening Review Notes cleanly!)
    r_box = page.locator(".lt-rail-resizer").bounding_box()
    page.mouse.move(r_box["x"] + r_box["width"] / 2, r_box["y"] + r_box["height"] / 2)
    page.mouse.down()
    page.mouse.move(r_box["x"] - 90, r_box["y"] + r_box["height"] / 2, steps=8)
    page.mouse.up()
    page.wait_for_timeout(140)
    p3_after_rail_wide = _probe_3pane()

    # Drag split divider back left by -260px (making PDF wide while Review auto-clamps smoothly!)
    div_box2 = page.locator(".lt-split-divider").bounding_box()
    page.mouse.move(div_box2["x"] + div_box2["width"] / 2, div_box2["y"] + div_box2["height"] / 2)
    page.mouse.down()
    page.mouse.move(div_box2["x"] - 260, div_box2["y"] + div_box2["height"] / 2, steps=8)
    page.mouse.up()
    page.wait_for_timeout(140)
    p3_after_div_left = _probe_3pane()

    # Double-click split divider to reset 50/50
    page.locator(".lt-split-divider").dblclick()
    page.wait_for_timeout(140)
    p3_after_reset = _probe_3pane()

    # Click Draft badge chip directly -> turns Draft Mode OFF
    page.locator(".lt-draft-mode-chip").click()
    page.wait_for_timeout(140)
    draft_off_state = page.evaluate("""() => {
      const chip = document.querySelector('.lt-draft-mode-chip');
      const item = document.querySelector(".lt-overflow-menu .lt-overflow-item[data-overflow-id='draft-mode']");
      return {
        chipHidden: Boolean(!chip || chip.hidden),
        ariaChecked: item ? item.getAttribute('aria-checked') : ''
      };
    }""")

    # Rapid panel toggle storm (3 rounds of Files / Review / Diff / Diagnostics / Tabs / Modals)
    for _ in range(3):
        page.click(".lt-files-btn")
        page.wait_for_timeout(40)
        page.click(".lt-errors-btn")
        page.wait_for_timeout(40)
        page.click(".lt-review-btn")
        page.wait_for_timeout(40)
        page.locator(".lt-file-tab[data-rel='references.bib']").click()
        page.wait_for_timeout(50)
        page.locator(".lt-file-tab[data-rel='main.tex']").click()
        page.wait_for_timeout(50)
        page.click(".lt-files-btn")
        page.wait_for_timeout(40)
        page.click(".lt-errors-btn")
        page.wait_for_timeout(40)
        page.click(".lt-review-btn")
        page.wait_for_timeout(40)
    storm_after = page.evaluate("""() => ({
      overflow: document.documentElement.scrollWidth > window.innerWidth,
      activeTab: document.querySelector('.lt-file-tab.is-active')?.getAttribute('data-rel') || '',
      openModals: Array.from(document.querySelectorAll('[aria-modal="true"]')).filter(el => !el.hidden && el.offsetParent !== null).length
    })""")

    # Clean up extra tabs & restore 1280x800 for remaining checks
    for rel in ["references.bib", "sections/method.tex"]:
        close_btn = page.locator(f".lt-file-tab[data-rel='{rel}'] .lt-file-tab-close")
        if close_btn.count() > 0:
            close_btn.first.click()
            page.wait_for_timeout(90)
    page.set_viewport_size({"width": 1280, "height": 800})
    page.wait_for_timeout(140)

    ux11_ok = (
        draft_on_state["chipVisible"]
        and draft_on_state["ariaChecked"] == "true"
        and draft_off_state["chipHidden"]
        and draft_off_state["ariaChecked"] == "false"
        and (not p3_initial["railNarrow"])
        and p3_initial["railW"] >= 188
        and p3_after_div_right["editorW"] + p3_after_div_right["railW"] > p3_initial["editorW"] + p3_initial["railW"] + 60
        and (not p3_after_rail_wide["railNarrow"])
        and p3_after_rail_wide["railW"] >= p3_after_div_right["railW"] + 50
        and p3_after_div_left["pdfW"] > p3_after_div_right["pdfW"] + 150
        and all(
            (not p["overflow"]) and p["noOverlapEdRail"] and p["noOverlapRailPdf"]
            for p in [p3_initial, p3_after_div_right, p3_after_rail_wide, p3_after_div_left, p3_after_reset]
        )
        and (not storm_after["overflow"])
        and storm_after["activeTab"] == "main.tex"
        and storm_after["openModals"] == 0
    )
    record("ux11_three_pane_resize_draft_mode_and_panel_storm", ux11_ok, json.dumps({
        "draftOn": draft_on_state,
        "draftOff": draft_off_state,
        "p3Initial": p3_initial,
        "p3DivRight": p3_after_div_right,
        "p3RailWide": p3_after_rail_wide,
        "p3DivLeft": p3_after_div_left,
        "p3Reset": p3_after_reset,
        "stormAfter": storm_after
    }))

    # ADD-5: AskAgentModal submit button disabled when prompt is empty/whitespace
    page.locator(".lt-ask-agent-btn:visible").first.click()
    page.wait_for_timeout(200)
    page.fill(".lt-ask-agent-dialog textarea", "")
    add5_empty = page.locator(".lt-ask-agent-dialog .lt-primary-btn").is_disabled()
    page.fill(".lt-ask-agent-dialog textarea", "   \n  ")
    add5_ws = page.locator(".lt-ask-agent-dialog .lt-primary-btn").is_disabled()
    page.fill(".lt-ask-agent-dialog textarea", "Check theorem")
    add5_filled = not page.locator(".lt-ask-agent-dialog .lt-primary-btn").is_disabled()
    page.keyboard.press("Escape")
    page.wait_for_timeout(120)
    record(
        "add5_ask_agent_submit_disabled_when_empty_or_whitespace",
        add5_empty and add5_ws and add5_filled,
        json.dumps({"emptyDisabled": add5_empty, "wsDisabled": add5_ws, "filledEnabled": add5_filled})
    )

    # UX-12: Clickable Edit Tools bar (%, Smart Auto-Indent ON/OFF, Edit menu), auto-\item, Shortcuts Sheet Edit group, and Code mode persistence across reload
    page.set_viewport_size({"width": 1280, "height": 800})
    page.wait_for_timeout(120)
    # 1. Open Edit & Format menu and capture screenshot for visual inspection
    page.locator(".lt-edit-menu-btn").click()
    page.wait_for_timeout(150)
    edit_menu_state = page.evaluate("""() => {
      const m = document.querySelector('.lt-edit-tools-menu');
      const items = m ? Array.from(m.querySelectorAll('[data-edit-action]')).map(el => el.getAttribute('data-edit-action')) : [];
      return { open: Boolean(m && !m.hidden), items };
    }""")
    shot_edit_menu = os.path.join(out_dir, "ux12-edit-tools-menu.png")
    page.screenshot(path=shot_edit_menu)
    results["screenshots"].append(shot_edit_menu)
    page.keyboard.press("Escape")
    page.wait_for_timeout(100)

    # 2. Switch to Code mode, verify Edit Tools remain visible, toggle Smart Auto-Indent OFF/ON, and verify persistence across full page reload
    page.locator(".lt-seg-btn[data-mode='code']").click()
    page.wait_for_timeout(150)
    code_mode_before_reload = page.evaluate("""() => ({
      codeActive: document.querySelector('.lt-seg-btn[data-mode="code"]')?.classList.contains('is-active') || false,
      editGroupVisible: !(document.querySelector('.lt-edit-tools-group')?.hidden ?? true),
      smartIndentPressed: document.querySelector('.lt-smart-indent-btn')?.getAttribute('aria-pressed')
    })""")
    page.locator(".lt-smart-indent-btn").click()
    page.wait_for_timeout(100)
    smart_off_pressed = page.locator(".lt-smart-indent-btn").get_attribute("aria-pressed")
    page.locator(".lt-smart-indent-btn").click()
    page.wait_for_timeout(100)
    smart_on_pressed = page.locator(".lt-smart-indent-btn").get_attribute("aria-pressed")

    # Scroll editor down so we verify primary scroll & welcome-card suppression persist across full reload
    page.evaluate("""() => {
      const sc = document.querySelector('.cm-editor:not([hidden]) .cm-scroller');
      if (sc) sc.scrollTop = 420;
    }""")
    page.wait_for_timeout(450)

    # Reload page (simulates switching Orca tabs & returning with remounted isolated frame) -> must STAY in Code mode & restore scroll!
    page.reload(wait_until="networkidle")
    page.wait_for_selector(".cm-editor", timeout=10000)
    page.wait_for_timeout(320)
    code_mode_after_reload = page.evaluate("""() => {
      const sc = document.querySelector('.cm-editor:not([hidden]) .cm-scroller');
      const welcome = document.querySelector('.lt-welcome-card');
      return {
        codeActive: document.querySelector('.lt-seg-btn[data-mode="code"]')?.classList.contains('is-active') || false,
        visualActive: document.querySelector('.lt-seg-btn[data-mode="visual"]')?.classList.contains('is-active') || false,
        hasCodeClass: Boolean(document.querySelector('.cm-editor.cm-rt-source')),
        scrollTop: sc ? Math.round(sc.scrollTop) : 0,
        welcomeHidden: Boolean(!welcome || welcome.hidden)
      };
    }""")
    shot_code_bar = os.path.join(out_dir, "ux12-code-mode-persisted.png")
    page.screenshot(path=shot_code_bar)
    results["screenshots"].append(shot_code_bar)

    # Restore Visual mode for any subsequent checks
    page.locator(".lt-seg-btn[data-mode='visual']").click()
    page.wait_for_timeout(150)

    # 3. Verify Shortcuts Sheet includes the new "Edit & Indent" group with Toggle comment
    page.locator(".lt-more-btn").click()
    page.wait_for_timeout(100)
    page.locator(".lt-overflow-menu [data-overflow-id='shortcuts']").click()
    page.wait_for_timeout(150)
    shortcuts_edit_ok = page.evaluate("""() => {
      const text = document.querySelector('.lt-shortcuts-dialog')?.textContent || '';
      return text.includes('Edit & Indent') && text.includes('Toggle line comment (%)') && text.includes('Align table');
    }""")
    page.keyboard.press("Escape")
    page.wait_for_timeout(100)

    ux12_ok = (
        edit_menu_state["open"]
        and "toggle-comment" in edit_menu_state["items"]
        and "reindent" in edit_menu_state["items"]
        and "wrap-env" in edit_menu_state["items"]
        and "align-table" in edit_menu_state["items"]
        and "smart-indent" in edit_menu_state["items"]
        and code_mode_before_reload["codeActive"]
        and code_mode_before_reload["editGroupVisible"]
        and smart_off_pressed == "false"
        and smart_on_pressed == "true"
        and code_mode_after_reload["codeActive"]
        and (not code_mode_after_reload["visualActive"])
        and code_mode_after_reload["hasCodeClass"]
        and code_mode_after_reload["scrollTop"] >= 200
        and code_mode_after_reload["welcomeHidden"]
        and shortcuts_edit_ok
    )
    record("ux12_edit_tools_smart_indent_and_mode_persistence", ux12_ok, json.dumps({
        "editMenu": edit_menu_state,
        "codeBeforeReload": code_mode_before_reload,
        "smartOff": smart_off_pressed,
        "smartOn": smart_on_pressed,
        "codeAfterReload": code_mode_after_reload,
        "shortcutsEditOk": shortcuts_edit_ok
    }))

    # UX-13: Failed build never auto-opens Errors drawer by default; pasting DOI inside \citep{...} inserts bare key without double \cite{}
    page.evaluate("""() => {
      const closeDiag = document.querySelector('.lt-diagnostics-drawer:not([hidden]) .lt-icon-btn');
      if (closeDiag) closeDiag.click();
    }""")
    page.wait_for_timeout(100)
    page.evaluate("""() => {
      window.__lumenHarness.emitPlugin('build.changed', {
        version: 901,
        root: '/tmp/lumen-harness/main.tex',
        rootDir: '/tmp/lumen-harness',
        projectDir: '/tmp/lumen-harness',
        name: 'main.tex',
        hostKey: 'local',
        workspaceId: 'ws-harness',
        engine: 'pdflatex',
        status: 'failed',
        rev: 1,
        pdfSize: 0,
        chunks: 0,
        outDir: '/tmp/lumen-harness/build',
        isRemote: false,
        upload: null,
        result: {
          ok: false,
          produced: false,
          durationMs: 30,
          usedLatexmk: false,
          issues: [{ severity: 'error', file: 'main.tex', line: 8, message: 'Placeholder unfinished error' }],
          requirements: [],
          logTail: '! Placeholder unfinished error'
        }
      });
    }""")
    page.wait_for_timeout(180)
    ux13_diag_closed = page.evaluate("""() => {
      const d = document.querySelector('.lt-diagnostics-drawer');
      const badge = document.querySelector('.lt-errors-btn .lt-pill-count')?.textContent || '';
      return { drawerHidden: !d || d.hidden, badge };
    }""")

    # Type \citep{} in Code mode and paste a DOI inside it -> Smart Paste pill shows (key) and replaces with bare key (no \cite{} inside \citep{})
    page.locator(".lt-seg-btn[data-mode='code']").click()
    page.wait_for_timeout(120)
    page.locator(".cm-editor:visible .cm-content").first.click()
    page.keyboard.press("Meta+a" if sys.platform == "darwin" else "Control+a")
    page.keyboard.press("ArrowRight")
    page.keyboard.type("\nTest \\citep{}")
    page.keyboard.press("ArrowLeft")
    page.evaluate("""() => {
      const cm = document.querySelector('.cm-editor:not([hidden]) .cm-content');
      const dt = new DataTransfer();
      dt.setData('text/plain', '10.1038/s41593-018-0210-5');
      cm.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }""")
    page.wait_for_timeout(200)
    pill_info = page.evaluate("""() => {
      const btn = document.querySelector('.lt-paste-convert-btn');
      return { visible: Boolean(btn), label: btn?.textContent || '' };
    }""")
    if pill_info["visible"]:
        page.locator(".lt-paste-convert-btn").click()
        page.wait_for_timeout(250)
    tail_text = page.evaluate("() => (document.querySelector('.cm-editor:not([hidden]) .cm-content')?.textContent || '').slice(-160)")
    page.locator(".lt-seg-btn[data-mode='visual']").click()
    page.wait_for_timeout(120)
    ux13_no_double_cite = ("\\citep{\\cite{" not in tail_text) and ("\\citep{dosovitskiy2021vit}" in tail_text)
    ux13_ok = (
        ux13_diag_closed["drawerHidden"]
        and ux13_diag_closed["badge"] == "1"
        and pill_info["visible"]
        and "(key)" in pill_info["label"]
        and ux13_no_double_cite
    )
    record("ux13_no_auto_open_errors_and_smart_citep_doi", ux13_ok, json.dumps({
        "diagOnFail": ux13_diag_closed,
        "pill": pill_info,
        "noDoubleCite": ux13_no_double_cite,
        "tail": tail_text[-90:]
    }))

    # UX-14: Quiet mode hides error markers in the writing area while the Issues badge + drawer keep listing them
    page.locator(".lt-seg-btn[data-mode='code']").click()
    page.wait_for_timeout(150)
    page.evaluate("""() => {
      const sc = document.querySelector('.cm-editor:not([hidden]) .cm-scroller');
      if (sc) sc.scrollTop = 0;
    }""")
    page.wait_for_timeout(200)
    marker_js = "() => document.querySelectorAll('.cm-editor:not([hidden]) .cm-lt-error-line, .cm-editor:not([hidden]) .cm-lt-diag-underline, .cm-editor:not([hidden]) .cm-lt-diag-gutter-marker').length"
    quiet_markers_before = page.evaluate(marker_js)
    page.locator(".lt-quiet-btn").click()
    page.wait_for_timeout(200)
    quiet_markers_after = page.evaluate(marker_js)
    quiet_state = page.evaluate("""() => ({
      pressed: document.querySelector('.lt-quiet-btn')?.getAttribute('aria-pressed'),
      badge: document.querySelector('.lt-errors-btn .lt-pill-count')?.textContent || '',
      stored: localStorage.getItem('lumen-tex:quiet-diagnostics')
    })""")
    page.locator(".lt-errors-btn").click()
    page.wait_for_timeout(200)
    quiet_drawer_text = page.evaluate("() => document.querySelector('.lt-diagnostics-drawer')?.textContent || ''")
    shot_quiet = os.path.join(out_dir, "ux14-quiet-mode.png")
    page.screenshot(path=shot_quiet)
    results["screenshots"].append(shot_quiet)
    page.locator(".lt-errors-btn").click()
    page.wait_for_timeout(120)
    # Turn quiet mode off again -> markers come back
    page.locator(".lt-quiet-btn").click()
    page.wait_for_timeout(200)
    quiet_markers_restored = page.evaluate(marker_js)
    page.locator(".lt-seg-btn[data-mode='visual']").click()
    page.wait_for_timeout(120)
    ux14_ok = (
        quiet_markers_before > 0
        and quiet_markers_after == 0
        and quiet_state["pressed"] == "true"
        and quiet_state["badge"] == "1"
        and quiet_state["stored"] == "true"
        and "Placeholder unfinished error" in quiet_drawer_text
        and quiet_markers_restored > 0
    )
    record("ux14_quiet_mode_hides_editor_markers_keeps_issue_list", ux14_ok, json.dumps({
        "before": quiet_markers_before,
        "after": quiet_markers_after,
        "state": quiet_state,
        "drawerHasIssue": "Placeholder unfinished error" in quiet_drawer_text,
        "restored": quiet_markers_restored
    }))

    # 7) Zero raw {placeholder} leaks in rendered UI chrome
    placeholder_leaks = page.evaluate("""() => {
      const re = /\\{(?:keys|path|fileCount|filename|ext|severity|location|message|name|count|n|page|total|host|used|limit|unit|state|file|line|pkg|cmd|author|time|m|start|end|label|agent|branch|base|target|id|ahead|behind|minutes|seconds|number|login|ratio|rows|cols)\\}/g;
      const selectors = ['.lt-toolbar', '.lt-editor-bar', '.lt-file-sidebar', '.lt-pdf-pane', '.lt-review-rail', '.lt-diagnostics-drawer', '.lt-toast-host', '.lt-focus-pill'];
      const leaks = [];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (!el) continue;
        const txt = el.textContent || '';
        const matches = txt.match(re);
        if (matches) leaks.push({ sel, matches });
        for (const titled of el.querySelectorAll('[title], [aria-label]')) {
          const t = (titled.getAttribute('title') || '') + ' ' + (titled.getAttribute('aria-label') || '');
          const tm = t.match(re);
          if (tm) leaks.push({ sel: sel + ' attr', matches: tm, t: t.slice(0, 80) });
        }
      }
      return leaks;
    }""")
    record("zero_raw_placeholder_leaks_in_dom", len(placeholder_leaks) == 0, json.dumps(placeholder_leaks))

    # ---- Chat mode: Assistant panel (own context so nothing above affects it)
    chat_ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    cp = chat_ctx.new_page()
    cp.on("pageerror", lambda err: console_errors.append(f"pageerror: {err}"))
    cp.goto(url, wait_until="domcontentloaded")
    cp.wait_for_selector(".cm-editor .cm-content", timeout=15000)
    cp.wait_for_timeout(900)

    def height_of(sel):
        return cp.evaluate("s => Math.round(document.querySelector(s).getBoundingClientRect().height)", sel)

    def doc_text():
        return cp.evaluate("() => document.querySelector('.cm-editor .cm-content').innerText")

    def shot(name):
        path = os.path.join(out_dir, name)
        cp.screenshot(path=path)
        results["screenshots"].append(path)

    def select_line(prefix):
        cp.locator(".cm-editor:visible .cm-line", has_text=prefix).first.click()
        cp.keyboard.press("Home")
        cp.keyboard.press("Shift+End")
        cp.wait_for_timeout(350)

    collapsed = height_of(".lt-assistant")
    record("chat_collapsed_is_one_input_line", 0 < collapsed <= 44 and cp.locator(".lt-assistant-header").is_hidden(), f"height={collapsed}")

    select_line("Representational alignment")
    cp.keyboard.press("Alt+Shift+L")
    cp.wait_for_selector(".lt-assistant.is-open .lt-assistant-model option", state="attached", timeout=5000)
    cp.wait_for_timeout(300)
    opened = cp.evaluate("() => ({ h: Math.round(document.querySelector('.lt-assistant').getBoundingClientRect().height), models: document.querySelectorAll('.lt-assistant-model option').length, chips: [...document.querySelectorAll('.lt-assistant-chip')].map(c => c.dataset.kind), focus: document.activeElement?.tagName })")
    record("chat_shortcut_opens_with_picker_and_selection_chip", opened["h"] >= 260 and opened["models"] == 1 and opened["chips"] == ["selection"] and opened["focus"] == "TEXTAREA", json.dumps(opened))

    cp.locator(".lt-assistant-chip[data-kind='selection'] button").click()
    cp.wait_for_timeout(150)
    removed = cp.locator(".lt-assistant-chip[data-kind='selection']").count()
    # Provider, model and effort are three pickers; each provider keeps its own last choice.
    pickers = lambda: cp.evaluate("() => ['provider','model','effort'].map(k => { const s = document.querySelector('.lt-assistant-' + k); return { value: s.value, options: [...s.options].map(o => o.value) } })")
    cp.locator(".lt-assistant-effort").select_option("high")
    cp.locator(".lt-assistant-provider").select_option("antigravity")
    agy = pickers()
    cp.locator(".lt-assistant-provider").select_option("claude")
    back = pickers()
    record("chat_provider_picker_filters_and_remembers", agy[0]["options"] == ["claude", "codex", "antigravity"] and agy[1]["options"] == ["gemini-4-carbon"] and agy[2]["value"] == "" and back[1]["options"] == ["claude-sonnet-5-6"] and back[2]["value"] == "high", json.dumps({"agy": agy, "back": back}))
    cp.locator(".lt-assistant-effort").select_option("")
    record("chat_context_chip_removable", removed == 0, f"left={removed}")

    area = cp.locator(".lt-assistant-input textarea")
    area.fill("")
    area.type("tighten @outline ")
    mention = cp.evaluate("() => ({ chips: [...document.querySelectorAll('.lt-assistant-chip')].map(c => c.dataset.kind), value: document.querySelector('.lt-assistant-input textarea').value })")
    record("chat_at_mention_adds_chip", "outline" in mention["chips"] and "@outline" not in mention["value"], json.dumps(mention))

    # Fresh selection, send, streamed reply with a rewrite card
    select_line("However, standard linear")
    before = doc_text()
    area.click()
    area.fill("tighten this")
    cp.keyboard.press("Enter")
    cp.wait_for_selector(".lt-assistant-apply", timeout=5000)
    cp.wait_for_timeout(200)
    reply = cp.evaluate("() => ({ img: document.querySelectorAll('.lt-assistant-log img').length, pwned: Boolean(window.__pwned), text: document.querySelector('.lt-assistant-log').innerText, prompt: window.__lastChatStart.text, model: window.__lastChatStart.model })")
    record("chat_streams_reply_as_inert_text", reply["img"] == 0 and not reply["pwned"] and "<img" in reply["text"] and "812" in reply["text"], json.dumps({"img": reply["img"], "pwned": reply["pwned"]}))
    record("chat_sends_selection_and_model", 'kind="selection"' in (reply["prompt"] or "") and "stimulus covariance" in reply["prompt"] and reply["model"] == "claude-sonnet-5-6", reply["prompt"][-400:])
    record("chat_reply_leaves_file_untouched", doc_text() == before, "doc unchanged before Apply")
    shot("harness-chat-1280-light.png")
    cp.evaluate("() => window.__lumenHarness.setTheme('dark')")
    cp.wait_for_timeout(300)
    shot("harness-chat-1280-dark.png")
    cp.evaluate("() => window.__lumenHarness.setTheme('light')")

    cp.locator(".lt-assistant-apply").click()
    cp.wait_for_timeout(200)
    applied = doc_text()
    cp.keyboard.press("Meta+z" if sys.platform == "darwin" else "Control+z")
    cp.wait_for_timeout(200)
    record("chat_apply_then_one_undo", "REWRITTEN SENTENCE." in applied and doc_text() == before, json.dumps({"applied": "REWRITTEN SENTENCE." in applied, "restored": doc_text() == before}))

    select_line("However, standard linear")
    cp.keyboard.type("Edited by hand.")
    edited = doc_text()
    cp.locator(".lt-assistant-apply").click()
    cp.wait_for_timeout(250)
    body = cp.evaluate("() => document.body.innerText")
    record("chat_apply_refuses_changed_text", doc_text() == edited and "Not applied" in body, json.dumps({"changed": doc_text() != edited, "toasts": cp.evaluate("() => [...document.querySelectorAll('[class*=toast]')].map(t => t.textContent)")}))

    area.click()
    area.fill("keep going")
    cp.keyboard.press("Enter")
    cp.wait_for_selector(".lt-assistant-send.is-busy", timeout=3000)
    cp.locator(".lt-assistant-send").click()
    cp.wait_for_selector(".lt-assistant-send:not(.is-busy)", timeout=5000)
    record("chat_stop_ends_reply", cp.evaluate("() => Boolean(window.__chatStopped)") and "Stopped." in cp.locator(".lt-assistant-log").inner_text(), "stopped")

    start_h = height_of(".lt-assistant")
    box = cp.locator(".lt-assistant-resize").bounding_box()
    cp.mouse.move(box["x"] + 300, box["y"] + 2)
    cp.mouse.down()
    cp.mouse.move(box["x"] + 300, box["y"] - 100, steps=4)
    cp.mouse.up()
    dragged = height_of(".lt-assistant")
    cp.keyboard.press("Alt+Shift+L")
    cp.wait_for_timeout(150)
    closed = height_of(".lt-assistant")
    cp.keyboard.press("Alt+Shift+L")
    cp.wait_for_timeout(150)
    reopened = height_of(".lt-assistant")
    record("chat_drag_resize_remembered", dragged > start_h + 80 and closed <= 44 and reopened == dragged, json.dumps({"start": start_h, "dragged": dragged, "closed": closed, "reopened": reopened}))

    for vw, vh, name in [(760, 700, "760"), (900, 560, "short")]:
        cp.set_viewport_size({"width": vw, "height": vh})
        cp.wait_for_timeout(350)
        info = cp.evaluate("""() => {
          const a = document.querySelector('.lt-assistant');
          const r = a.getBoundingClientRect();
          const wide = [...a.querySelectorAll('*')].filter(n => n.getClientRects().length && n.getBoundingClientRect().right > innerWidth + 1).length;
          return { position: getComputedStyle(a).position, bottom: Math.round(r.bottom), top: Math.round(r.top), wide, sx: document.documentElement.scrollWidth - innerWidth };
        }""")
        overlay_ok = (info["position"] == "absolute") == (vh <= 640)
        record(f"chat_panel_fits_{name}", overlay_ok and info["wide"] == 0 and info["sx"] <= 0 and info["bottom"] <= vh + 1 and info["top"] > 0, json.dumps(info))
        shot(f"harness-chat-{name}-light.png")
        cp.evaluate("() => window.__lumenHarness.setTheme('dark')")
        cp.wait_for_timeout(250)
        shot(f"harness-chat-{name}-dark.png")
        cp.evaluate("() => window.__lumenHarness.setTheme('light')")
    # A reply running when the editor is torn down (tab switch) keeps the question, marked Stopped
    cp.set_viewport_size({"width": 1280, "height": 800})
    area.click()
    area.fill("keep going please")
    cp.evaluate("() => { window.__chatStopped = false }")
    cp.keyboard.press("Enter")
    cp.wait_for_selector(".lt-assistant-send.is-busy", timeout=3000)
    cp.wait_for_timeout(400)
    stored = cp.evaluate("() => Object.entries(localStorage).filter(([k]) => k.startsWith('lumen-tex:chat:')).map(([, v]) => v).join('')")
    cp.reload(wait_until="domcontentloaded")
    cp.wait_for_selector(".lt-assistant.is-open .lt-assistant-msg", timeout=15000)
    after_log = cp.locator(".lt-assistant-log").inner_text()
    last_msg = cp.locator(".lt-assistant-msg").last.inner_text()
    record("chat_running_reply_survives_tab_switch", "keep going please" in stored and "keep going please" in after_log and "Stopped." in last_msg and "Working" in last_msg, json.dumps({"savedOnSend": "keep going please" in stored, "last": last_msg}))

    # A selection too long to send whole gets no Apply
    cp.locator(".cm-editor:visible .cm-content").first.click()
    cp.keyboard.press("Meta+a" if sys.platform == "darwin" else "Control+a")
    cp.keyboard.insert_text(("A long line of the paper.\n" * 6500))
    cp.keyboard.press("Meta+a" if sys.platform == "darwin" else "Control+a")
    cp.wait_for_timeout(500)
    cp.locator(".lt-assistant-log").evaluate("n => n.replaceChildren()")
    cp.get_by_role("button", name="Clear chat").click()
    cp.locator(".lt-assistant-input textarea").fill("tighten all of it")
    cp.keyboard.press("Enter")
    cp.wait_for_selector(".lt-assistant-card button", timeout=15000)
    cp.wait_for_selector(".lt-assistant-send:not(.is-busy)", timeout=5000)
    record("chat_no_apply_for_truncated_selection", cp.locator(".lt-assistant-apply").count() == 0, f"apply={cp.locator('.lt-assistant-apply').count()}")

    # ---- Stress: a very long paper, many rapid sends and Stops, tab switches mid-run
    cp.locator(".cm-editor:visible .cm-content").first.click()
    cp.keyboard.press("Meta+a" if sys.platform == "darwin" else "Control+a")
    # 700 KB in 1,400 lines: far over the cap, without making the browser insert a huge number of DOM lines.
    cp.keyboard.insert_text(("\\section{Part}\n" + "word " * 200 + "\n") * 700)
    cp.wait_for_timeout(800)
    cp.get_by_role("button", name="Edit", exact=True).last.click()
    area = cp.locator(".lt-assistant-input textarea")
    cp.get_by_role("button", name="Clear chat").click()
    cp.evaluate("() => { window.__lastChatStart = null }")
    area.fill("tighten")
    started_at = time.time()
    area.press("Enter")
    cp.wait_for_function("() => window.__lastChatStart", timeout=15000)
    cp.wait_for_selector(".lt-assistant-send:not(.is-busy)", timeout=15000)
    took = round(time.time() - started_at, 2)
    size = cp.evaluate("() => { const s = window.__lastChatStart; return (s.text ?? (window.__texts?.[s.textId] || []).join('')).length }")
    record("stress_very_long_paper_stays_under_the_prompt_cap", 0 < size < 600000 and took < 10, json.dumps({"promptChars": size, "seconds": took}))
    cp.get_by_role("button", name="Chat", exact=True).last.click()
    cp.wait_for_selector(".lt-assistant-send:not(.is-busy)", timeout=5000)
    cp.evaluate("() => { window.__chatStopped = false }")
    for i in range(30):
        cp.evaluate("() => { window.__chatStopped = false }")
        area.fill(f"keep going {i}")
        area.press("Enter")
        cp.locator(".lt-assistant-send").click()
        cp.wait_for_selector(".lt-assistant-send:not(.is-busy)", timeout=5000)
    last_msg = cp.locator(".lt-assistant-msg").last.inner_text()
    record("stress_rapid_send_and_stop", "Stopped." in last_msg and not cp.locator(".lt-assistant-send").is_disabled(), last_msg[-200:])
    cp.evaluate("() => { window.__chatStopped = false }")
    area.fill("keep going across tabs")
    area.press("Enter")
    cp.wait_for_selector(".lt-assistant-send.is-busy", timeout=3000)
    tabs = cp.locator(".lt-file-tab[data-rel]")
    for i in range(12):
        if tabs.count() > 1:
            tabs.nth(i % tabs.count()).click()
    area.click()
    cp.locator(".lt-assistant-send").click()
    cp.wait_for_selector(".lt-assistant-send:not(.is-busy)", timeout=5000)
    record("stress_switching_files_mid_run", "Stopped." in cp.locator(".lt-assistant-msg").last.inner_text(), f"tabs={tabs.count()}")
    chat_ctx.close()

    # ---- API providers, the key editor and slash commands (own context)
    api_ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    api_ctx.add_init_script("window.__api = true")
    ap = api_ctx.new_page()
    ap.on("pageerror", lambda err: console_errors.append(f"pageerror: {err}"))
    logged = []
    ap.on("console", lambda m: logged.append(m.text))
    ap.goto(url, wait_until="domcontentloaded")
    ap.wait_for_selector(".cm-editor .cm-content", timeout=15000)
    ap.wait_for_timeout(900)
    ap.keyboard.press("Alt+Shift+L")
    ap.wait_for_selector(".lt-assistant.is-open .lt-assistant-model option", state="attached", timeout=5000)
    provider = ap.locator(".lt-assistant-provider")
    offered = provider.locator("option").all_inner_texts()
    provider.select_option("openai-api")
    ap.wait_for_selector("#lt-assistant-key-openai-api", timeout=3000)
    record("api_provider_without_a_key_opens_the_key_editor", "OpenAI API — add key…" in offered and provider.input_value() == "claude" and "billed by the provider" in ap.locator(".lt-assistant-keys").inner_text(), json.dumps(offered))
    def ashot(name):
        path = os.path.join(out_dir, name)
        ap.screenshot(path=path)
        results["screenshots"].append(path)
    ashot("harness-keys-light.png")
    ap.evaluate("() => window.__lumenHarness.setTheme('dark')")
    ap.wait_for_timeout(300)
    ashot("harness-keys-dark.png")
    ap.evaluate("() => window.__lumenHarness.setTheme('light')")
    secret = "sk-harness-not-a-real-key"
    field = ap.locator("#lt-assistant-key-openai-api")
    field.fill(secret)
    field.press("Enter")
    ap.wait_for_selector(".lt-assistant-key[data-agent='openai-api'] .lt-assistant-key-remove", timeout=5000)
    leaked = ap.evaluate("s => [document.documentElement.outerHTML.includes(s), [...document.querySelectorAll('input, textarea')].some(i => i.value.includes(s)), JSON.stringify(localStorage).includes(s), (window.__secretGets || []).some(k => k.startsWith('api_key_'))]", secret)
    stored = ap.evaluate("() => window.__stored['api_key_openai-api']")
    record("api_key_is_stored_and_never_shown_or_read_back", stored == secret and not any(leaked) and not any(secret in t for t in logged) and provider.input_value() == "openai-api", json.dumps(leaked))
    ashot("harness-keys-stored-light.png")
    model = ap.locator(".lt-assistant-model")
    record("api_new_key_picks_no_model", model.input_value() == "" and "Choose a model" in model.locator("option").all_inner_texts(), json.dumps(model.locator("option").all_inner_texts()))
    model.select_option("model-from-openai-api")
    ap.set_viewport_size({"width": 600, "height": 800})
    ap.wait_for_timeout(300)
    over = ap.evaluate("() => { const k = document.querySelector('.lt-assistant-keys'); return k.scrollWidth - k.clientWidth }")
    record("api_key_editor_fits_600", over <= 0, str(over))
    ashot("harness-keys-600-light.png")
    ap.set_viewport_size({"width": 1280, "height": 800})
    ap.locator(".lt-assistant-key[data-agent='openai-api'] .lt-assistant-key-remove").click()
    ap.wait_for_timeout(500)
    record("api_key_remove", ap.evaluate("() => !('api_key_openai-api' in window.__stored)") and provider.input_value() == "claude", provider.input_value())
    ap.locator(".lt-assistant-keys-btn").click()

    # A CLI that is not found must not hand the next message to a stored, billed key.
    bctx = browser.new_context(viewport={"width": 1280, "height": 800})
    bctx.add_init_script("window.__api = true; window.__noCli = true; window.__stored = { 'api_key_openai-api': 'sk-harness-not-a-real-key' }")
    bp = bctx.new_page()
    bp.goto(url, wait_until="domcontentloaded")
    bp.wait_for_selector(".cm-editor .cm-content", timeout=15000)
    bp.wait_for_timeout(900)
    bp.keyboard.press("Alt+Shift+L")
    bp.wait_for_selector(".lt-assistant.is-open .lt-assistant-model option", state="attached", timeout=5000)
    picked = bp.locator(".lt-assistant-provider").input_value()
    bp.locator(".lt-assistant-provider").select_option("openai-api")
    record("billed_provider_is_never_a_fallback_or_given_a_model", picked == "claude" and bp.locator(".lt-assistant-model").input_value() == "", picked)
    bctx.close()

    box = ap.locator(".lt-assistant-input textarea")
    ap.locator(".cm-editor:visible .cm-line", has_text="Representational alignment").first.click()
    ap.keyboard.press("Home")
    ap.keyboard.press("Shift+End")
    ap.wait_for_timeout(350)
    box.click()
    box.type("/")
    ap.wait_for_timeout(150)
    listed = ap.locator(".lt-assistant-mentions button").all_inner_texts()
    ashot("harness-slash-light.png")
    box.type("sho")
    box.press("Enter")
    completed = box.input_value()
    box.press("Enter")
    ap.wait_for_selector(".lt-assistant-apply", timeout=8000)
    sent = ap.evaluate("() => window.__lastChatStart.text")
    bubble = ap.locator(".lt-assistant-user").last.inner_text()
    record("slash_command_is_listed_completed_and_sent", len(listed) == 5 and completed == "/shorten " and "Make this text shorter" in sent and "/shorten" in bubble and "Make this text shorter" not in bubble, json.dumps({"listed": listed, "completed": completed}))
    ap.wait_for_selector(".lt-assistant-send:not(.is-busy)", timeout=5000)
    box.fill("my draft")
    ap.evaluate("() => { window.__lastChatStart = null }")
    ap.locator(".lt-assistant-commands button", has_text="/explain").click()
    ap.wait_for_function("() => window.__lastChatStart", timeout=5000)
    record("quick_chip_sends_and_keeps_the_draft", "Explain this in plain words" in ap.evaluate("() => window.__lastChatStart.text") and box.input_value() == "my draft", box.input_value())
    ashot("harness-commands-light.png")
    ap.wait_for_selector(".lt-assistant-send:not(.is-busy)", timeout=5000)
    box.evaluate("n => { n.value = 'see @file please' }")
    ap.evaluate("() => { window.__lastChatStart = null }")
    ap.locator(".lt-assistant-commands button", has_text="/explain").click()
    ap.wait_for_function("() => window.__lastChatStart", timeout=5000)
    record("chip_leaves_mentions_in_the_draft", box.input_value() == "see @file please" and 'kind="file"' not in ap.evaluate("() => window.__lastChatStart.text"), box.input_value())
    ap.wait_for_selector(".lt-assistant-send:not(.is-busy)", timeout=5000)
    ap.get_by_role("button", name="Edit", exact=True).last.click()
    ap.evaluate("() => { window.__lastChatStart = null }")
    box.fill("/cite")
    box.press("Enter")
    ap.wait_for_function("() => window.__lastChatStart", timeout=5000)
    pressed = ap.locator(".lt-assistant-toggle button[aria-pressed='true']").first.inner_text()
    record("cite_is_sent_as_chat_even_from_edit", pressed == "Chat" and "<edit-mode>" not in ap.evaluate("() => window.__lastChatStart.text") and "SEARCH" not in ap.evaluate("() => window.__lastChatStart.text"), pressed)
    api_ctx.close()

    # Nothing can be sent before the project has attached and its history is restored
    slow_ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    sp = slow_ctx.new_page()
    sp.on("pageerror", lambda err: console_errors.append(f"pageerror: {err}"))
    sp.goto(url + "#slow-attach", wait_until="domcontentloaded")
    sp.wait_for_function("() => window.__releaseAttach", timeout=15000)
    early = sp.locator(".lt-assistant-input textarea")
    early.click()
    early.fill("asked too early")
    sp.keyboard.press("Enter")
    sp.wait_for_timeout(300)
    held = {"disabled": sp.locator(".lt-assistant-send").is_disabled(), "value": early.input_value(), "sent": sp.evaluate("() => Boolean(window.__lastChatStart)")}
    sp.evaluate("() => window.__releaseAttach()")
    sp.wait_for_selector(".lt-assistant-send:not([disabled])", timeout=10000)
    early.click()
    sp.keyboard.press("Enter")
    sp.wait_for_selector(".lt-assistant-apply, .lt-assistant-card", timeout=5000)
    sp.wait_for_timeout(300)
    kept = "asked too early" in sp.locator(".lt-assistant-log").inner_text()
    record("chat_send_waits_for_history", held["disabled"] and held["value"] == "asked too early" and not held["sent"] and kept, json.dumps({**held, "kept": kept}))
    slow_ctx.close()

    # ---- Edit mode (own context)
    edit_ctx = browser.new_context(viewport={"width": 1280, "height": 800})
    ep = edit_ctx.new_page()
    ep.on("pageerror", lambda err: console_errors.append(f"pageerror: {err}"))
    ep.goto(url, wait_until="domcontentloaded")
    ep.wait_for_selector(".cm-editor .cm-content", timeout=15000)
    ep.wait_for_timeout(900)
    undo_key = "Meta+z" if sys.platform == "darwin" else "Control+z"

    def eshot(name):
        path = os.path.join(out_dir, name)
        ep.screenshot(path=path)
        results["screenshots"].append(path)

    def buffer(rel):
        ep.locator(f".lt-file-tab[data-rel='{rel}']").click()
        ep.wait_for_timeout(250)
        return ep.locator(".cm-editor:visible .cm-content").inner_text()

    def block(file, old, new):
        return f"<<<<<<< SEARCH {file}\n{old}\n=======\n{new}\n>>>>>>> REPLACE\n"

    def ask(reply, text="@cite revise"):
        ep.evaluate("r => { window.__editReply = r }", reply)
        ep.locator(".lt-assistant-input textarea").fill(text)
        ep.locator(".lt-assistant-input textarea").press("Enter")
        ep.wait_for_selector(".lt-assistant-msg:last-child .lt-assistant-outcome", timeout=8000)
        ep.wait_for_timeout(500)
        return ep.locator(".lt-assistant-msg").last.inner_text()

    ep.keyboard.press("Alt+Shift+L")
    ep.wait_for_selector(".lt-assistant.is-open .lt-assistant-model option", state="attached", timeout=5000)
    ep.get_by_role("button", name="Edit", exact=True).last.click()
    ep.wait_for_timeout(200)
    state = ep.evaluate("() => ({ chips: [...document.querySelectorAll('.lt-assistant-chip')].map(c => c.dataset.kind), pressed: [...document.querySelectorAll('.lt-assistant [aria-pressed=true]')].map(b => b.textContent) })")
    record("edit_mode_attaches_current_file_and_defaults_to_suggest", "file" in state["chips"] and state["pressed"] == ["Edit", "Suggest first"], json.dumps(state))
    ep.get_by_role("button", name="Write directly").click()

    line = ep.locator(".cm-editor:visible .cm-line", has_text="However, standard linear").first.inner_text()
    main_edit = block("main.tex", line, "DIRECT EDIT with $x$ and \\alpha.")
    bib_edit = block("references.bib", "  year={2008}", "  year={2009}")
    said = ask("Done.\n" + main_edit + bib_edit)
    sent = ep.evaluate("() => window.__lastChatStart.text")
    record("edit_sends_instructions_and_each_file", "<edit-mode>" in sent and 'kind="file" file="main.tex"' in sent and 'kind="file" file="references.bib"' in sent, sent[:200])
    after_main = ep.locator(".cm-editor:visible .cm-content").inner_text()
    flashed = ep.locator(".cm-lt-chat-flash").count()
    eshot("harness-edit-direct-light.png")
    cards = ep.locator(".lt-assistant-msg").last.locator(".lt-assistant-edit").count()
    record("edit_direct_writes_highlights_and_shows_cards", "DIRECT EDIT with" in after_main and flashed > 0 and cards == 2 and "<<<<<<<" not in said and "Written into" in said, json.dumps({"flash": flashed, "cards": cards, "said": said[-200:]}))
    record("edit_direct_reaches_the_other_file", "year={2009}" in buffer("references.bib"), "bib")

    buffer("main.tex")
    ep.locator(".cm-editor:visible .cm-content").focus()
    ep.keyboard.press(undo_key)
    ep.wait_for_timeout(200)
    def restored(text):
        # Compared by words: Visual mode draws math differently around the cursor line.
        return "DIRECT EDIT" not in text and "However, standard linear" in text
    record("edit_direct_one_undo_per_file", restored(ep.locator(".cm-editor:visible .cm-content").inner_text()), "main restored by one undo")
    ep.keyboard.press("Meta+Shift+z" if sys.platform == "darwin" else "Control+y")
    ep.wait_for_timeout(200)

    # Revert from the other tab: the hidden primary buffer must change and stay changed.
    buffer("references.bib")
    ep.locator(".lt-assistant-revert").last.click()
    ep.wait_for_timeout(400)
    bib_back = ep.locator(".cm-editor:visible .cm-content").inner_text()
    main_back = buffer("main.tex")
    record("edit_revert_undoes_every_file", "year={2008}" in bib_back and restored(main_back), json.dumps({"bib": "year={2008}" in bib_back, "main": restored(main_back)}))

    ask("Again.\n" + main_edit + bib_edit)
    ep.locator(".cm-editor:visible .cm-line", has_text="DIRECT EDIT").first.click()
    ep.keyboard.press("End")
    ep.keyboard.type(" Hand.")
    ep.wait_for_timeout(200)
    ep.locator(".lt-assistant-revert").last.click()
    ep.wait_for_timeout(400)
    kept = ep.locator(".cm-editor:visible .cm-content").inner_text()
    record("edit_revert_refuses_changed_text", "Hand." in kept and "year={2009}" in buffer("references.bib"), "nothing reverted")

    buffer("main.tex")
    before = ep.locator(".cm-editor:visible .cm-content").inner_text()
    said = ask("No.\n" + block("main.tex", "DIRECT EDIT with $x$ and \\alpha. Hand.", "GONE") + block("main.tex", "text that is not there", "x"))
    record("edit_one_bad_block_applies_nothing", "Nothing was changed. Edit 2 (main.tex)" in said and ep.locator(".cm-editor:visible .cm-content").inner_text() == before, said[-200:])
    eshot("harness-edit-refused-light.png")

    ep.get_by_role("button", name="Suggest first").click()
    abstract = ep.locator(".cm-editor:visible .cm-line", has_text="Representational alignment").first.inner_text()
    heading = "DIRECT EDIT with $x$ and \\alpha. Hand."
    said = ask("Two suggestions.\n" + block("main.tex", heading, "SUGGESTED SENTENCE.") + block("main.tex", abstract, abstract + " % NOTE"))
    ep.wait_for_timeout(500)
    mine = ".lt-rail-accept-btn[aria-label*='Claude']"
    if not ep.locator(mine).count():
        ep.locator("button[aria-label*='Review']:visible, button[title*='Review']:visible").first.click()
        ep.wait_for_timeout(500)
    if not ep.locator(mine).count():
        ep.get_by_text("Review", exact=True).last.click()
        ep.wait_for_timeout(500)
    rail = {"accept": ep.locator(mine).count(), "ins": ep.locator(".cm-lt-track-ins").count()}
    record("edit_suggest_lands_in_review_rail_under_agent_name", "Suggested in main.tex" in said and rail["ins"] >= 2 and rail["accept"] == 2, json.dumps(rail))
    eshot("harness-edit-suggest-light.png")
    ep.evaluate("() => window.__lumenHarness.setTheme('dark')")
    ep.wait_for_timeout(300)
    eshot("harness-edit-suggest-dark.png")
    ep.evaluate("() => window.__lumenHarness.setTheme('light')")

    # Cards follow document order: the sentence comes before the line below it.
    ep.locator(mine).first.click()
    ep.wait_for_timeout(400)
    ep.locator(".lt-rail-reject-btn[aria-label*='Claude']").first.click()
    ep.wait_for_timeout(400)
    final = ep.locator(".cm-editor:visible .cm-content").inner_text()
    left = ep.locator(mine).count()
    record("edit_suggest_accept_and_reject", left == 0 and "% NOTE" in final and "SUGGESTED SENTENCE." not in final and "DIRECT EDIT" in final, json.dumps({"left": left, "note": "% NOTE" in final, "rejected": "SUGGESTED SENTENCE." not in final}))

    # Writing instructions: button, editor, stored text sent with the next request.
    ep.evaluate("() => { window.__instructionsFile = true }")
    button = ep.locator(".lt-assistant-instructions")
    idle = button.inner_text()
    button.click()
    ep.wait_for_selector(".lt-assistant-instructions-file:not([hidden])", timeout=5000)
    ep.locator(".lt-assistant-editor textarea").fill("Use British spelling.")
    ep.wait_for_timeout(200)
    eshot("harness-instructions-light.png")
    note = ep.locator(".lt-assistant-instructions-file").inner_text()
    ep.locator(".lt-assistant-editor").get_by_role("button", name="Save").click()
    ep.wait_for_timeout(300)
    ask("Nothing to change.", "check this")
    sent_box = ep.evaluate("() => window.__lastChatStart.instructions")
    record("instructions_saved_shown_and_sent", "●" in button.inner_text() and "assistant-instructions.md" in note and sent_box == {"text": "Use British spelling."}, json.dumps({"idle": idle, "button": button.inner_text(), "sent": sent_box}))
    ep.keyboard.press("Meta+Shift+P" if sys.platform == "darwin" else "Control+Shift+P")
    ep.wait_for_timeout(300)
    ep.keyboard.type("writing instructions")
    ep.wait_for_timeout(200)
    ep.keyboard.press("Enter")
    ep.wait_for_timeout(400)
    reopened = ep.locator(".lt-assistant-editor textarea").input_value() if ep.locator(".lt-assistant-editor").is_visible() else None
    record("instructions_open_from_command_palette", reopened == "Use British spelling.", json.dumps({"value": reopened}))
    ep.locator(".lt-assistant-editor textarea").fill("Unsaved draft.")
    ep.keyboard.press("Escape")
    ep.locator(".lt-assistant-instructions").click()
    ep.wait_for_timeout(300)
    draft = ep.locator(".lt-assistant-editor textarea").input_value()
    record("instructions_draft_survives_closing_the_box", draft == "Unsaved draft.", draft)
    ep.locator(".lt-assistant-editor").get_by_role("button", name="Clear").click()
    ep.wait_for_timeout(300)
    ask("Nothing to change.", "check again")
    record("instructions_clear", ep.evaluate("() => window.__lastChatStart.instructions === undefined"), "cleared")
    at_send = ep.evaluate("() => { const i = document.querySelector('.lt-assistant textarea:not(.lt-assistant-editor textarea)'); i.value = 'first message'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); const now = i.value; i.value = 'typed after Enter'; return now }")
    ep.wait_for_timeout(800)
    kept = ep.evaluate("() => document.querySelector('.lt-assistant textarea:not(.lt-assistant-editor textarea)').value")
    record("typing_after_enter_is_kept", at_send == "" and kept == "typed after Enter", json.dumps({"atSend": at_send, "kept": kept}))
    ep.locator(".lt-assistant textarea:not(.lt-assistant-editor textarea)").fill("")

    ep.set_viewport_size({"width": 760, "height": 800})
    ep.wait_for_timeout(300)
    header = ep.evaluate("() => { const h = document.querySelector('.lt-assistant-header'); return { over: h.scrollWidth - h.clientWidth, height: Math.round(h.getBoundingClientRect().height), outside: [...h.children].filter(c => c.getBoundingClientRect().right > 760).length } }")
    record("assistant_header_fits_760", header["over"] <= 0 and header["outside"] == 0, json.dumps(header))
    eshot("harness-header-760-light.png")
    for name, vw, vh in (("900", 900, 640), ("600", 600, 800)):
        ep.set_viewport_size({"width": vw, "height": vh})
        ep.wait_for_timeout(300)
        eshot(f"harness-edit-{name}-light.png")
    edit_ctx.close()

    # Each of these starts clean: only main.tex is open.
    def fresh(style):
        ctx = browser.new_context(viewport={"width": 1280, "height": 800})
        p = ctx.new_page()
        p.on("pageerror", lambda err: console_errors.append(f"pageerror: {err}"))
        p.goto(url, wait_until="domcontentloaded")
        p.wait_for_selector(".cm-editor .cm-content", timeout=15000)
        p.wait_for_timeout(900)
        p.keyboard.press("Alt+Shift+L")
        p.wait_for_selector(".lt-assistant.is-open .lt-assistant-model option", state="attached", timeout=5000)
        p.get_by_role("button", name="Edit", exact=True).last.click()
        p.get_by_role("button", name=style).click()
        return ctx, p

    def submit(p, reply, text="@cite revise"):
        p.evaluate("r => { window.__editReply = r }", reply)
        p.locator(".lt-assistant-input textarea").fill(text)
        p.locator(".lt-assistant-input textarea").press("Enter")

    def text_of(p):
        return p.locator(".cm-editor:visible .cm-content").inner_text()

    def show(p, rel):
        p.locator(f".lt-file-tab[data-rel='{rel}']").click()
        p.wait_for_timeout(300)
        return text_of(p)

    def line_of(p, has):
        return p.locator(".cm-editor:visible .cm-line", has_text=has).first.inner_text()

    bib = block("references.bib", "  year={2008}", "  year={2009}")

    ctx, p = fresh("Write directly")
    p.locator(".cm-editor:visible .cm-line", has_text="However, standard linear").first.click()
    p.keyboard.press("End")
    p.keyboard.press("Shift+Home")
    before = text_of(p)
    p.evaluate("() => { window.__slowRead = 600 }")
    submit(p, "Done.\n" + bib)
    p.wait_for_selector(".lt-assistant-msg", timeout=8000)
    p.keyboard.type("next question", delay=90)
    p.wait_for_selector(".lt-assistant-outcome", timeout=8000)
    p.wait_for_timeout(500)
    typed = p.locator(".lt-assistant-input textarea").input_value()
    tabs = p.evaluate("() => [...document.querySelectorAll('.lt-file-tab')].map(t => t.dataset.rel)")
    active_text = text_of(p)
    record("edit_typing_during_reply_never_reaches_the_paper", typed == "next question" and "next" not in active_text and "However, standard linear" in active_text and "references.bib" in tabs, json.dumps({"input": typed, "tabs": tabs, "paper_has_typed": "next" in active_text}))
    record("edit_loads_the_other_file_without_switching", "year={2009}" in show(p, "references.bib"), "bib")
    ctx.close()

    ctx, p = fresh("Suggest first")
    heading = line_of(p, "However, standard linear")
    seeded = p.locator(".cm-editor:visible .cm-lt-track-ins, .cm-editor:visible .cm-lt-track-del").count()
    p.evaluate("() => { window.__failReviewApply = true }")
    submit(p, "Try.\n" + block("main.tex", heading, "UNSAVABLE SENTENCE.") + bib)
    p.wait_for_selector(".lt-assistant-outcome", timeout=8000)
    p.wait_for_timeout(600)
    other = show(p, "references.bib")
    main_text = show(p, "main.tex")
    said = p.locator(".lt-assistant-msg").last.inner_text()
    record("edit_suggest_save_failure_takes_the_edits_back", "UNSAVABLE SENTENCE." not in main_text.replace(said, "") and "However, standard linear" in main_text and "year={2008}" in other and "year={2009}" not in other and p.locator(".cm-editor:visible .cm-lt-track-ins, .cm-editor:visible .cm-lt-track-del").count() == seeded and "Suggested in" not in said, json.dumps({"seeded": seeded, "marks": p.locator(".cm-editor:visible .cm-lt-track-ins, .cm-editor:visible .cm-lt-track-del").count(), "unsavable": "UNSAVABLE" in main_text, "original": "However, standard linear" in main_text, "bib": "year={2008}" in other, "said": said[-160:]}))
    ctx.close()

    ctx, p = fresh("Suggest first")
    heading = line_of(p, "However, standard linear")
    submit(p, "Two.\n" + bib + block("main.tex", heading, "SECOND FILE SENTENCE."))
    p.wait_for_selector(".lt-assistant-outcome", timeout=8000)
    p.wait_for_timeout(900)
    show(p, "references.bib")
    bib_marks = p.locator(".cm-editor:visible .cm-lt-track-ins").count()
    show(p, "main.tex")
    mine_marked = p.locator(".cm-editor:visible .cm-lt-track-ins", has_text="SECOND FILE SENTENCE").count()
    record("edit_suggest_two_files_keep_their_marks", bib_marks >= 1 and mine_marked >= 1, json.dumps({"main": mine_marked, "bib": bib_marks}))
    ctx.close()

    ctx, p = fresh("Suggest first")
    p.locator(".lt-assistant-instructions").click()
    p.locator(".lt-assistant-editor textarea").fill("Keep me.")
    p.locator(".lt-assistant-editor").get_by_role("button", name="Save").click()
    p.wait_for_timeout(300)
    p.evaluate("() => { window.__failStorageGet = true; window.__lastChatStart = null }")
    p.locator(".lt-assistant-instructions").click()
    p.wait_for_timeout(300)
    locked = p.locator(".lt-assistant-editor").get_by_role("button", name="Save").is_disabled() and p.locator(".lt-assistant-editor").get_by_role("button", name="Clear").is_disabled()
    p.locator(".lt-assistant-instructions").click()
    submit(p, "Nothing.", "hello")
    p.wait_for_timeout(800)
    unsent = p.evaluate("() => window.__lastChatStart === null")
    shown = p.locator(".lt-assistant-msg").last.inner_text()
    p.evaluate("() => { window.__failStorageGet = false }")
    p.locator(".lt-assistant-instructions").click()
    p.wait_for_timeout(300)
    kept = p.locator(".lt-assistant-editor textarea").input_value()
    record("instructions_failed_read_cannot_overwrite", locked and unsent and "Could not read the instructions" in shown and kept == "Keep me.", json.dumps({"locked": locked, "unsent": unsent, "kept": kept}))
    ctx.close()

    # ---- Fix mode
    def fix_page(style, builds, **flags):
        ctx, p = fresh("Suggest first")
        p.get_by_role("button", name="Fix", exact=True).click()
        p.get_by_role("button", name=style).click()
        p.evaluate("o => { window.__fixBuilds = o.builds; window.__fixRun = 0; window.__lastChatStart = null; Object.assign(window, o.flags) }", {"builds": builds, "flags": flags})
        return ctx, p

    def fix(p, reply):
        p.evaluate("r => { window.__editReply = r }", reply)
        p.locator(".lt-assistant-input textarea").press("Enter")

    def done(p, has):
        p.wait_for_selector(f".lt-assistant-steps li:has-text('{has}')", timeout=10000)
        p.wait_for_timeout(400)
        return p.locator(".lt-assistant-log").inner_text()

    def pshot(p, name):
        path = os.path.join(out_dir, name)
        p.screenshot(path=path)
        results["screenshots"].append(path)

    ctx, p = fresh("Suggest first")
    heading = line_of(p, "However, standard linear")
    def pending():
        return p.evaluate("() => window.__pendingSuggestions ? window.__pendingSuggestions() : null")
    p.evaluate("() => window.__lumenHarness.emitPlugin('review.changed', { hostKey: 'local', workspaceId: 'ws-harness', projectDir: '/tmp/lumen-harness' })")
    submit(p, "Shorter.\n" + block("main.tex", heading, "SUGGESTED SENTENCE."))
    p.wait_for_selector(".lt-assistant-outcome", timeout=10000)
    p.wait_for_timeout(500)
    made = pending()
    p.locator(".cm-editor:visible .cm-content").focus()
    p.keyboard.press("Meta+z" if sys.platform == "darwin" else "Control+z")
    p.wait_for_timeout(600)
    undone = pending()
    p.keyboard.press("Meta+Shift+z" if sys.platform == "darwin" else "Control+y")
    p.wait_for_timeout(600)
    redone = pending()
    record("undo_of_a_suggestion_removes_its_review_entry", undone < made and redone == made and "SUGGESTED SENTENCE." in text_of(p), json.dumps({"made": made, "undone": undone, "redone": redone}))
    ctx.close()

    ctx, p = fix_page("Write directly", [1, 0])
    heading = line_of(p, "However, standard linear")
    fix(p, "The macro is undefined.\n" + block("main.tex", heading, "FIXED SENTENCE."))
    log_text = done(p, "nothing left to fix")
    sent = p.evaluate("() => window.__lastChatStart.text")
    record("fix_sends_report_and_files", all(t in sent for t in ("<fix-mode>", 'kind="log"', 'kind="build"', 'kind="errors"', 'kind="file" file="main.tex"', "Fix the build errors.")), sent[:300])
    record("fix_failing_then_passing_build_shows_each_step", all(t in log_text for t in ("Errors: 1, warnings: 0", "Round 1", "The macro is undefined.", "Errors left: 0", "Fix saved no files", "Save to keep the changes to: main.tex")) and log_text.index("The macro is undefined.") < log_text.index("Errors left: 0") and "FIXED SENTENCE." in text_of(p), log_text[-600:])
    pshot(p, "harness-fix-fixed-light.png")
    p.evaluate("() => window.__lumenHarness.setTheme('dark')")
    p.wait_for_timeout(300)
    pshot(p, "harness-fix-fixed-dark.png")
    p.evaluate("() => window.__lumenHarness.setTheme('light')")
    p.locator(".lt-assistant-revert").click()
    p.wait_for_timeout(400)
    record("fix_revert_takes_the_fix_back", "However, standard linear" in text_of(p) and "FIXED SENTENCE." not in text_of(p), "reverted")
    ctx.close()

    # Two rounds on the same words, then no progress: one Revert takes back both.
    ctx, p = fix_page("Write directly", [2, 1, 1])
    heading = line_of(p, "However, standard linear")
    second = "Two.\n" + block("main.tex", "ROUND ONE TEXT.", "ROUND TWO TEXT.")
    p.evaluate("r => { window.__editReplies = r }", ["One.\n" + block("main.tex", heading, "ROUND ONE TEXT."), second])
    p.locator(".lt-assistant-input textarea").press("Enter")
    log_text = done(p, "did not reduce")
    two = text_of(p)
    p.locator(".lt-assistant-revert").click()
    p.wait_for_timeout(500)
    record("fix_stops_without_progress_and_reverts_all_rounds", "Round 2" in log_text and "ROUND TWO TEXT." in two and "However, standard linear" in text_of(p) and "ROUND" not in text_of(p), log_text[-300:])
    ctx.close()

    ctx, p = fix_page("Write directly", [1, 0], __fixShell=True)
    before = text_of(p)
    fix(p, "No.\n" + block("main.tex", line_of(p, "However, standard linear"), "UNSAFE."))
    log_text = done(p, "Shell escape is possible")
    record("fix_shell_escape_changes_and_recompiles_nothing", p.evaluate("() => window.__lastChatStart === null && window.__fixRun === 1") and text_of(p) == before, log_text[-300:])
    pshot(p, "harness-fix-shell-light.png")
    ctx.close()

    ctx, p = fix_page("Write directly", [1, 0])
    before = text_of(p)
    fix(p, "No.\n" + block("main.tex", "text that is not there", "x"))
    log_text = done(p, "no edit was applied")
    record("fix_refused_edit_stops_without_recompiling", p.evaluate("() => window.__fixRun === 1") and text_of(p) == before and "not in the file" in log_text, log_text[-300:])
    ctx.close()

    ctx, p = fix_page("Write directly", [1, 0], __fixHang=True)
    before = text_of(p)
    fix(p, "No.\n" + block("main.tex", line_of(p, "However, standard linear"), "TOO LATE."))
    p.wait_for_selector(".lt-assistant-steps li:has-text('Compiling')", timeout=8000)
    p.locator(".lt-assistant-send").click()
    log_text = done(p, "Stopped.")
    record("fix_stop_ends_the_compile_wait", p.evaluate("() => window.__lastChatStart === null") and text_of(p) == before and p.locator(".lt-assistant-send").inner_text() == "Send", log_text[-200:])
    ctx.close()

    # Revert must survive a run that does not reach its end.
    ctx, p = fix_page("Write directly", [1, 0], __fixFailFrom=2)
    fix(p, "Fix.\n" + block("main.tex", line_of(p, "However, standard linear"), "HALF DONE."))
    p.wait_for_selector(".lt-assistant-error", timeout=8000)
    p.wait_for_timeout(400)
    offered = p.locator(".lt-assistant-revert").count()
    if offered:
        p.locator(".lt-assistant-revert").click()
        p.wait_for_timeout(500)
    record("fix_revert_survives_a_failed_recompile", offered == 1 and "HALF DONE." not in text_of(p) and "However, standard linear" in text_of(p), json.dumps({"offered": offered}))
    ctx.close()

    # What a tab switch during the recompile would come back to.
    ctx, p = fix_page("Write directly", [1, 0], __fixHangFrom=2)
    fix(p, "Fix.\n" + block("main.tex", line_of(p, "However, standard linear"), "STORED."))
    p.wait_for_function("() => window.__fixRun === 2", timeout=8000)
    p.wait_for_timeout(500)
    stored = p.evaluate("() => Object.keys(localStorage).filter(k => k.startsWith('lumen-tex:chat:')).map(k => localStorage.getItem(k)).join('')")
    record("fix_revert_is_stored_before_the_recompile", '"undo"' in stored and "STORED." in stored, stored[-300:])
    p.locator(".lt-assistant-send").click()
    ctx.close()

    ctx, p = fix_page("Write directly", [1, 0], __fixNoLog=True)
    fix(p, "No.\n" + block("main.tex", line_of(p, "However, standard linear"), "BLIND."))
    log_text = done(p, "left no TeX log")
    record("fix_missing_log_is_reported_with_the_first_problem", "Undefined control sequence." in log_text and "Shell escape" not in log_text and p.evaluate("() => window.__lastChatStart === null"), log_text[-300:])
    ctx.close()

    for allowed, name in ((True, "edit_is_guarded_while_commands_may_run"), (False, "edit_is_not_guarded_otherwise")):
        ctx, p = fresh("Write directly")
        p.evaluate("v => { window.__commandsAllowed = v }", allowed)
        submit(p, "Edit.\n" + block("main.tex", line_of(p, "However, standard linear"), "\\immediate\\write18{id}"))
        p.wait_for_timeout(2500)
        shown = p.locator(".lt-assistant-msg").last.inner_text()
        refused = "writes files or runs code" in shown and "write18{id}" not in text_of(p)
        record(name, refused if allowed else "write18{id}" in text_of(p), shown[-300:])
        ctx.close()

    ctx, p = fix_page("Suggest first", [1, 0])
    heading = line_of(p, "However, standard linear")
    fix(p, "Suggest.\n" + block("main.tex", heading, "SUGGESTED FIX."))
    log_text = done(p, "nothing left to fix")
    p.wait_for_timeout(500)
    mine = ".lt-rail-accept-btn[aria-label*='Claude']"
    if not p.locator(mine).count():
        p.locator("button[aria-label*='Review']:visible, button[title*='Review']:visible").first.click()
        p.wait_for_timeout(600)
    if not p.locator(mine).count():
        p.get_by_text("Review", exact=True).last.click()
        p.wait_for_timeout(600)
    accept = p.locator(mine).count()
    pshot(p, "harness-fix-suggest-light.png")
    record("fix_suggest_first_leaves_every_change_to_review", accept >= 1 and "Accept or reject every change" in log_text and p.locator(".lt-assistant-revert").count() == 0, json.dumps({"accept": accept}))
    if accept:
        p.locator(".lt-rail-reject-btn[aria-label*='Claude']").first.click()
        p.wait_for_timeout(500)
    record("fix_suggestion_can_be_rejected", "However, standard linear" in text_of(p) and "SUGGESTED FIX." not in text_of(p), "rejected")
    ctx.close()

    ctx, p = fix_page("Write directly", [1])
    before = text_of(p)
    p.evaluate("() => { window.__editReply = 'It fails because of an undefined macro.' }")
    p.locator(".lt-assistant-why").click()
    p.wait_for_selector(".lt-assistant-msg:last-child .lt-assistant-text:has-text('undefined macro')", timeout=8000)
    why = p.evaluate("() => window.__lastChatStart.text")
    p.locator(".lt-assistant-setup").click()
    p.wait_for_timeout(1500)
    setup = p.evaluate("() => window.__lastChatStart.text")
    record("fix_quick_actions_only_explain", "Why does this fail?" in why and "Nothing will be applied" in why and "Review my TeX setup" in setup and "\\documentclass" in setup and text_of(p) == before, why[-200:])
    pshot(p, "harness-fix-why-light.png")
    p.set_viewport_size({"width": 760, "height": 800})
    p.wait_for_timeout(300)
    header = p.evaluate("() => { const h = document.querySelector('.lt-assistant-header'); return { over: h.scrollWidth - h.clientWidth, outside: [...h.children].filter(c => c.getBoundingClientRect().right > 760).length } }")
    record("fix_header_fits_760", header["over"] <= 0 and header["outside"] == 0, json.dumps(header))
    pshot(p, "harness-fix-760-light.png")
    ctx.close()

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
