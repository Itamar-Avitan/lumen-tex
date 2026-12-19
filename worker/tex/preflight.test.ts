import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CONFLICT_END, CONFLICT_MINE, CONFLICT_OUTSIDE } from '../../src/merge'
import type { Issue, ProjectData } from '../../src/protocol'
import { parseAuthorNames } from './project'
import { runPreflight } from './preflight'

test('runPreflight catches blockers, anonymity leaks in blind mode, and warnings', async () => {
  const mainTex = [
    '\\documentclass[final]{neurips_2025}',
    '\\usepackage{graphicx}',
    '\\hypersetup{pdfauthor={Alice Researcher}}',
    '\\author{Alice Researcher \\thanks{Supported by NSF Grant 123}}',
    '\\begin{document}',
    '\\maketitle',
    '\\section{Intro}\\label{sec:intro}',
    'See Figure~\\ref{fig:missing_ref} and \\cite{missing_cite}.',
    'We extend our previous work \\cite{self2023} by Researcher.',
    'Code at https://github.com/aliceresearcher/brain-model.',
    '\\includegraphics{figs/missing.png}',
    '\\includegraphics{/abs/path/img.png}',
    'This has the the repeated word.',
    '% TODO: fix this sentence',
    '% REVIEW[Bob]: tighten paragraph',
    '\\added{extra text} \\todo{finish}',
    CONFLICT_OUTSIDE,
    'outside text',
    CONFLICT_MINE,
    'mine text',
    CONFLICT_END,
    '\\section{Unused}\\label{sec:unused}',
    '\\end{document}'
  ].join('\n')

  const files = new Map<string, string>([
    ['main.tex', mainTex],
    ['refs.bib', '@article{self2023, title={Prior}, author={Alice Researcher}, year={2023}, doi={10.1000/dup}}']
  ])

  const scan: ProjectData = {
    outline: [
      { level: 2, kind: 'section', title: 'Intro', file: '/proj/main.tex', rel: 'main.tex', line: 7 },
      { level: 2, kind: 'section', title: 'Unused', file: '/proj/main.tex', rel: 'main.tex', line: 22 }
    ],
    labels: [
      { name: 'sec:intro', file: '/proj/main.tex', rel: 'main.tex', line: 7, context: 'section: Intro' },
      { name: 'sec:unused', file: '/proj/main.tex', rel: 'main.tex', line: 22, context: 'section: Unused' }
    ],
    commands: [],
    environments: [],
    packages: ['graphicx'],
    citations: [
      {
        key: 'self2023',
        type: 'article',
        title: 'Prior',
        author: 'Alice Researcher',
        year: '2023',
        venue: 'ICLR',
        file: '/proj/refs.bib',
        line: 1,
        doi: '10.1000/dup'
      },
      {
        key: 'unused2022',
        type: 'article',
        title: 'Unused',
        author: 'Someone Else',
        year: '2022',
        venue: 'NeurIPS',
        file: '/proj/refs.bib',
        line: 2,
        doi: '10.1000/dup'
      }
    ],
    citationSources: 1,
    files: { tex: ['main'], images: ['figs/unused_fig.png'], bib: ['refs.bib'] },
    sources: ['/proj/main.tex'],
    words: 100,
    documentClass: 'neurips_2025',
    documentClassOptions: ['final'],
    venueBudget: { venue: 'NeurIPS', unit: 'pages', limit: 9, source: 'class' },
    authorNames: ['Alice Researcher'],
    hasThanks: true
  }

  const issues: Issue[] = [
    { severity: 'badbox', file: 'main.tex', line: 13, message: 'Overfull \\hbox (14.5pt too wide) in paragraph' },
    { severity: 'badbox', file: 'main.tex', line: 14, message: 'Overfull \\hbox (3.2pt too wide) in paragraph' }
  ]

  const report = await runPreflight({
    projectDir: '/proj',
    readFile: async (rel) => files.get(rel) ?? null,
    listFiles: async () => ['main.tex', 'refs.bib', 'figs/unused_fig.png'],
    scan,
    issues,
    blind: true,
    reviewAuthor: 'Alice Researcher',
    gitUserName: 'Alice Researcher'
  })

  assert.equal(report.mode, 'blind')
  assert.equal(report.venue, 'NeurIPS')

  const blockerRules = new Set(report.blockers.map((b) => b.rule))
  assert.ok(blockerRules.has('undefined-ref'))
  assert.ok(blockerRules.has('undefined-cite'))
  assert.ok(blockerRules.has('conflict-marker'))
  assert.ok(blockerRules.has('missing-figure'))
  assert.ok(blockerRules.has('camera-ready-option-in-blind'))

  const anonRules = new Set(report.anonymity.map((a) => a.rule))
  assert.ok(anonRules.has('pdf-metadata-author'))
  assert.ok(anonRules.has('author-name-in-tex'))
  assert.ok(anonRules.has('acknowledgements-in-blind'))
  assert.ok(anonRules.has('identifying-url'))
  assert.ok(anonRules.has('first-person-prior-work'))
  assert.ok(anonRules.has('author-name-leak'))
  assert.ok(anonRules.has('self-citation-leak'))

  const warnRules = new Set(report.warnings.map((w) => w.rule))
  assert.ok(warnRules.has('todo-marker'))
  assert.ok(warnRules.has('leftover-review-markup'))
  assert.ok(warnRules.has('repeated-word'))
  assert.ok(warnRules.has('unused-label'))
  assert.ok(warnRules.has('unused-figure'))
  assert.ok(warnRules.has('unused-bib-entry'))
  assert.ok(warnRules.has('duplicate-bib-doi'))
  assert.ok(warnRules.has('large-overfull-box'))
  assert.ok(warnRules.has('absolute-path'))
  // Small badbox (3.2pt) should NOT trigger large-overfull-box
  assert.equal(report.warnings.filter((w) => w.rule === 'large-overfull-box').length, 1)

  // Camera-ready mode suppresses anonymity leaks and [final] blocker
  const cameraReady = await runPreflight({
    projectDir: '/proj',
    readFile: async (rel) => files.get(rel) ?? null,
    listFiles: async () => ['main.tex', 'refs.bib', 'figs/unused_fig.png'],
    scan,
    issues,
    blind: false
  })
  assert.equal(cameraReady.mode, 'camera-ready')
  assert.equal(cameraReady.anonymity.length, 0)
  assert.equal(cameraReady.blockers.some((b) => b.rule === 'camera-ready-option-in-blind'), false)
})

test('regression: nested braces inside anonymous \\author{} do not trigger false-positive author-name-in-tex', async () => {
  const tex = '\\documentclass{article}\n\\author{{\\bfseries} Anonymous}\n\\begin{document}\nHi\n\\end{document}'
  const report = await runPreflight({
    projectDir: '/proj',
    readFile: async (rel) => (rel === 'main.tex' ? tex : null),
    listFiles: async () => ['main.tex'],
    scan: {
      outline: [],
      labels: [],
      commands: [],
      environments: [],
      packages: [],
      citations: [],
      citationSources: 0,
      files: { tex: ['main'], images: [], bib: [] },
      sources: ['/proj/main.tex'],
      words: 1,
      documentClass: 'article',
      documentClassOptions: [],
      authorNames: ['Alice Researcher']
    },
    blind: true
  })
  assert.equal(report.anonymity.some((a) => a.rule === 'author-name-in-tex'), false)
})

test('runPreflight scopes scans to scan.sources include closure and uses readFiles batch callback when provided', async () => {
  const includedMain = [
    '\\documentclass{article}',
    '\\author{Anonymous}',
    '\\begin{document}',
    '\\input{sections/intro}',
    '\\end{document}'
  ].join('\n')
  const includedIntro = '\\section{Intro}\nClean text.\n'
  const orphanDraft = [
    '\\section{Scratch}',
    '% TODO: remove author name Alice Researcher',
    'Alice Researcher wrote this \\todo{leftover}.'
  ].join('\n')

  const files = new Map<string, string>([
    ['main.tex', includedMain],
    ['sections/intro.tex', includedIntro],
    ['archive/old_draft.tex', orphanDraft]
  ])
  const readSingles: string[] = []
  let readBatchCalls = 0
  let batchRels: string[] = []

  const report = await runPreflight({
    projectDir: '/proj',
    readFile: async (rel) => {
      readSingles.push(rel)
      return files.get(rel) ?? null
    },
    readFiles: async (rels) => {
      readBatchCalls += 1
      batchRels = [...rels]
      const out: Record<string, string | null> = {}
      for (const rel of rels) out[rel] = files.get(rel) ?? null
      return out
    },
    listFiles: async () => ['main.tex', 'sections/intro.tex', 'archive/old_draft.tex'],
    scan: {
      outline: [],
      labels: [],
      commands: [],
      environments: [],
      packages: [],
      citations: [],
      citationSources: 0,
      files: { tex: ['main', 'sections/intro', 'archive/old_draft'], images: [], bib: [] },
      sources: ['/proj/main.tex', '/proj/sections/intro.tex'],
      words: 10,
      documentClass: 'article',
      documentClassOptions: [],
      authorNames: ['Alice Researcher']
    },
    blind: true
  })

  assert.equal(readBatchCalls, 1)
  assert.deepEqual(batchRels.sort(), ['main.tex', 'sections/intro.tex'])
  assert.equal(readSingles.length, 0)
  assert.equal(report.anonymity.length, 0, 'Unincluded archive/old_draft.tex must not leak into anonymity findings')
  assert.equal(report.warnings.some((w) => w.rule === 'todo-marker'), false)
})

test('runPreflight suppresses unused-figure warnings for hidden folders and files', async () => {
  const mainTex = '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n'
  const report = await runPreflight({
    projectDir: '/proj',
    readFile: async (rel) => (rel === 'main.tex' ? mainTex : null),
    listFiles: async () => ['main.tex', 'venue_kit/example_plot.png', 'figs/real_unused.png', 'figs/scratch.png'],
    hiddenPaths: ['venue_kit', 'figs/scratch.png'],
    scan: {
      outline: [],
      labels: [],
      commands: [],
      environments: [],
      packages: [],
      citations: [],
      citationSources: 0,
      files: {
        tex: ['main'],
        images: ['venue_kit/example_plot.png', 'figs/real_unused.png', 'figs/scratch.png'],
        bib: []
      },
      sources: ['/proj/main.tex'],
      words: 5,
      documentClass: 'article',
      documentClassOptions: [],
      authorNames: []
    },
    blind: false
  })
  const unused = report.warnings.filter((w) => w.rule === 'unused-figure')
  assert.equal(unused.length, 1)
  assert.equal(unused[0]?.file, 'figs/real_unused.png')
})

test('Milestone 2: resolveDefaultBlindMode detects camera-ready package options and \\iclrfinalcopy across main/preamble, \\And splits authors, and \\nocite{*} suppresses unused-bib-entry', async () => {
  const baseScan = (overrides: Partial<ProjectData> = {}): ProjectData => ({
    outline: [],
    labels: [],
    commands: [],
    environments: [],
    packages: ['neurips_2025'],
    citations: [
      { key: 'cited2024', type: 'article', title: 'C', author: 'A', year: '2024', venue: 'V', file: '/proj/refs.bib', line: 1 },
      { key: 'uncited2023', type: 'article', title: 'U', author: 'B', year: '2023', venue: 'V', file: '/proj/refs.bib', line: 2 }
    ],
    citationSources: 1,
    files: { tex: ['main'], images: [], bib: ['refs.bib'] },
    sources: ['/proj/main.tex', '/proj/preamble.tex'],
    words: 20,
    documentClass: 'article',
    documentClassOptions: [],
    authorNames: parseAuthorNames('\\author{Alice Smith \\And Bob Jones \\AND Carol Lee}'),
    ...overrides
  })

  // 1. \usepackage[final]{neurips_2025} in preamble.tex auto-selects camera-ready
  const filesFinal = new Map<string, string>([
    ['main.tex', '\\documentclass{article}\n\\input{preamble}\n\\author{Alice Smith}\n\\begin{document}\n\\cite{cited2024}\n\\end{document}'],
    ['preamble.tex', '\\usepackage[final]{neurips_2025}\n']
  ])
  const finalReport = await runPreflight({
    projectDir: '/proj',
    readFile: async (rel) => filesFinal.get(rel) ?? null,
    listFiles: async () => ['main.tex', 'preamble.tex', 'refs.bib'],
    scan: baseScan()
  })
  assert.equal(finalReport.mode, 'camera-ready')
  assert.equal(finalReport.anonymity.length, 0)
  assert.equal(finalReport.warnings.filter((w) => w.rule === 'unused-bib-entry').length, 1)
  assert.equal(finalReport.warnings.find((w) => w.rule === 'unused-bib-entry')?.snippet, 'uncited2023')

  // 2. \iclrfinalcopy in preamble.tex auto-selects camera-ready
  const filesIclr = new Map<string, string>([
    ['main.tex', '\\documentclass{article}\n\\input{preamble}\n\\begin{document}\n\\nocite{*}\n\\end{document}'],
    ['preamble.tex', '\\usepackage{iclr2026_conference}\n\\iclrfinalcopy\n']
  ])
  const iclrReport = await runPreflight({
    projectDir: '/proj',
    readFile: async (rel) => filesIclr.get(rel) ?? null,
    listFiles: async () => ['main.tex', 'preamble.tex', 'refs.bib'],
    scan: baseScan({ packages: ['iclr2026_conference'] })
  })
  assert.equal(iclrReport.mode, 'camera-ready')
  // \nocite{*} suppresses unused-bib-entry
  assert.equal(iclrReport.warnings.some((w) => w.rule === 'unused-bib-entry'), false)

  // 3. Blind mode catches surname leak for second/third authors split on \And / \AND
  const filesBlind = new Map<string, string>([
    ['main.tex', '\\documentclass{article}\n\\usepackage{neurips_2025}\n\\begin{document}\nAs shown by Jones and Lee, this works.\n\\end{document}'],
    ['preamble.tex', '']
  ])
  const blindReport = await runPreflight({
    projectDir: '/proj',
    readFile: async (rel) => filesBlind.get(rel) ?? null,
    listFiles: async () => ['main.tex', 'preamble.tex', 'refs.bib'],
    scan: baseScan()
  })
  assert.equal(blindReport.mode, 'blind')
  const leaks = blindReport.anonymity.filter((a) => a.rule === 'author-name-leak').map((a) => a.message)
  assert.ok(leaks.some((m) => m.includes('Jones')))
})
