import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { parseAuthorNames, parseVenueBudget, scanProject } from './project'
import { createSynctexFromBuffer, syncForwardBatch, syncForwardBufferBatch } from './synctex'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'lumen-project-test-'))
after(() => fs.rm(tmp, { recursive: true, force: true }))

test('scanProject populates §3.2 fields: outline words/endLine, venueBudget, body/abstract word counts, bodyEndLocation, authors, thanks, bib metadata', async () => {
  const ws = path.join(tmp, 'paper')
  await fs.mkdir(ws, { recursive: true })

  const mainTex = [
    '% !LUMEN budget = 10pages',
    '\\documentclass[accepted]{icml2026}',
    '\\author{Alice Smith\\thanks{MIT} \\and Bob Jones}',
    '\\begin{document}',
    '\\begin{abstract}',
    'Short abstract with five words.',
    '\\end{abstract}',
    '\\section{Introduction}',
    'One two three four five.',
    '\\section{Methods}',
    'Alpha beta gamma delta.',
    '\\bibliography{refs}',
    '\\appendix',
    '\\section{Supplement}',
    'Appendix words excluded from body count.',
    '\\end{document}'
  ].join('\n')

  const bibTex = [
    '@article{smith2026latent,',
    '  title = {Latent Recovery Models},',
    '  author = {Alice Smith and Bob Jones},',
    '  journal = {ICML},',
    '  year = {2026},',
    '  doi = {https://doi.org/10.1000/latent2026},',
    '  eprint = {2601.00123},',
    '  archivePrefix = {arXiv},',
    '  url = {https://arxiv.org/abs/2601.00123},',
    '  abstract = {We recover latent models cleanly.}',
    '}'
  ].join('\n')

  const root = path.join(ws, 'main.tex')
  await fs.writeFile(root, mainTex)
  await fs.writeFile(path.join(ws, 'refs.bib'), bibTex)

  const data = await scanProject({
    root,
    rootDir: ws,
    overlays: new Map()
  })

  assert.equal(data.documentClass, 'icml2026')
  assert.deepEqual(data.documentClassOptions, ['accepted'])
  assert.deepEqual(data.venueBudget, {
    venue: 'Custom',
    unit: 'pages',
    limit: 10,
    source: 'magic'
  })
  assert.deepEqual(data.authorNames, ['Alice Smith', 'Bob Jones'])
  assert.equal(data.hasThanks, true)

  assert.equal(data.abstractWordCount, 5)
  assert.equal(data.bodyEndLocation?.rel, 'main.tex')
  assert.equal(data.bodyEndLocation?.line, 12)
  // Body has Intro (heading + 5) + Methods (heading + 4) = 11 words; excludes abstract & appendix
  assert.equal(data.bodyWordCount, 11)

  assert.equal(data.outline.length, 3)
  assert.equal(data.outline[0].title, 'Introduction')
  assert.equal(data.outline[0].endLine, 9)
  assert.equal(data.outline[0].words, 6)
  assert.equal(data.outline[1].title, 'Methods')
  assert.equal(data.outline[1].endLine, 13)
  assert.equal(data.outline[2].title, 'Supplement')
  assert.equal(data.outline[2].endLine, 16)

  assert.equal(data.citations.length, 1)
  assert.equal(data.citations[0].doi, '10.1000/latent2026')
  assert.equal(data.citations[0].arxiv, '2601.00123')
  assert.equal(data.citations[0].url, 'https://arxiv.org/abs/2601.00123')
  assert.equal(data.citations[0].abstract, 'We recover latent models cleanly.')
})

test('scanProject extracts beamerNotes per slide and parseVenueBudget / parseAuthorNames work standalone', async () => {
  const ws = path.join(tmp, 'slides')
  await fs.mkdir(ws, { recursive: true })
  const slidesTex = [
    '\\documentclass{beamer}',
    '\\begin{document}',
    '\\begin{frame}{Intro}',
    'Hello',
    '\\note{Remember to mention the baseline.}',
    '\\end{frame}',
    '\\begin{frame}{Results}',
    'World',
    '\\note[item]{Point out Figure 2.}',
    '\\end{frame}',
    '\\end{document}'
  ].join('\n')
  const root = path.join(ws, 'slides.tex')
  await fs.writeFile(root, slidesTex)

  const data = await scanProject({ root, rootDir: ws, overlays: new Map() })
  assert.equal(data.documentClass, 'beamer')
  assert.deepEqual(data.beamerNotes, [
    { slide: 1, line: 5, rel: 'slides.tex', text: 'Remember to mention the baseline.' },
    { slide: 2, line: 9, rel: 'slides.tex', text: 'Point out Figure 2.' }
  ])

  assert.deepEqual(parseVenueBudget('', 'article', ['neurips_2025']), {
    venue: 'NeurIPS 2025',
    unit: 'pages',
    limit: 9,
    cameraReadyBonus: 1,
    source: 'package'
  })
  assert.deepEqual(parseAuthorNames('\\author{Carol Lee\\affiliation{ETH} \\and Dan Kim$^1$}'), [
    'Carol Lee',
    'Dan Kim'
  ])
})

test('syncForwardBatch and syncForwardBufferBatch resolve multiple targets in one parse', async () => {
  const projDir = path.join(tmp, 'sync')
  await fs.mkdir(projDir, { recursive: true })
  const mainPath = path.join(projDir, 'main.tex')
  const secPath = path.join(projDir, 'sec.tex')

  const synctexRaw = [
    'SyncTeX Version:1',
    `Input:1:${mainPath}`,
    `Input:2:${secPath}`,
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '{1',
    'h1,10:6578176,6578176:13156352,657817,131563',
    '}',
    '{2',
    'h2,25:6578176,13156352:19734528,657817,131563',
    '}',
    'Postamble:',
    'Count:2',
    'Post scriptum:',
    ''
  ].join('\n')

  const gz = gzipSync(Buffer.from(synctexRaw, 'utf8'))
  const synctexPath = path.join(projDir, 'main.synctex.gz')
  await fs.writeFile(synctexPath, gz)

  const hits = await syncForwardBatch(synctexPath, projDir, [
    { file: 'main.tex', line: 10 },
    { file: 'sec.tex', line: 25 },
    { file: 'missing.tex', line: 1 }
  ])
  assert.equal(hits.length, 3)
  assert.equal(hits[0]?.page, 1)
  assert.equal(hits[0]?.line, 10)
  assert.equal(hits[1]?.page, 2)
  assert.equal(hits[1]?.line, 25)
  assert.equal(hits[2], null)

  const posixHits = syncForwardBufferBatch(
    gz,
    '/remote/proj',
    [{ file: 'main.tex', line: 10 }],
    { posix: true, rootDir: projDir.replace(/\\/g, '/') }
  )
  assert.equal(posixHits[0]?.page, 1)
})

test('scanProject extracts Figure Peek float metadata (env, lines, math caption, graphics, tikz promotion)', async () => {
  const ws = path.join(tmp, 'fig-peek')
  await fs.mkdir(ws, { recursive: true })
  const mainTex = [
    '\\documentclass{article}',
    '\\begin{document}',
    '\\begin{figure}[t]',
    '  \\centering',
    '  \\includegraphics[width=0.8\\linewidth]{figs/arch.pdf}',
    '  \\caption[Short]{Pipeline with $\\alpha + \\beta = 1$ % comment',
    '  and multi-line text.}',
    '  \\label{fig:arch}',
    '\\end{figure}',
    '\\begin{figure}[h]',
    '  \\begin{tikzpicture}',
    '    \\draw (0,0) -- (1,1);',
    '    \\label{fig:tikz}',
    '  \\end{tikzpicture}',
    '  \\caption{Vector diagram.}',
    '\\end{figure}',
    '\\begin{table}[h]',
    '  \\caption{Ablation scores}',
    '  \\label{tab:ablation}',
    '\\end{table}',
    '\\end{document}'
  ].join('\n')
  await fs.writeFile(path.join(ws, 'main.tex'), mainTex)

  const scan = await scanProject({
    root: path.join(ws, 'main.tex'),
    rootDir: ws,
    outDir: path.join(ws, 'out'),
    overlays: new Map()
  })

  const figArch = scan.labels.find((l) => l.name === 'fig:arch')
  assert.equal(figArch?.env, 'figure')
  assert.equal(figArch?.envStartLine, 3)
  assert.equal(figArch?.envEndLine, 9)
  assert.equal(figArch?.caption, 'Pipeline with $\\alpha + \\beta = 1$ and multi-line text.')
  assert.deepEqual(figArch?.graphics, ['figs/arch.pdf'])

  const figTikz = scan.labels.find((l) => l.name === 'fig:tikz')
  assert.equal(figTikz?.env, 'figure')
  assert.equal(figTikz?.envStartLine, 10)
  assert.equal(figTikz?.envEndLine, 16)
  assert.equal(figTikz?.caption, 'Vector diagram.')

  const tab = scan.labels.find((l) => l.name === 'tab:ablation')
  assert.equal(tab?.env, 'table')
  assert.equal(tab?.envStartLine, 17)
  assert.equal(tab?.envEndLine, 20)
  assert.equal(tab?.caption, 'Ablation scores')
})

test('SyncTeX inverse filters lineno margin boxes and full-width twocolumn wrappers to hit the right-column box', async () => {
  const PT = 65781.76
  const sp = (v: number) => Math.round(v * PT)
  const projDir = path.join(tmp, 'sync-twocol')
  await fs.mkdir(projDir, { recursive: true })
  const mainPath = path.join(projDir, 'main.tex')

  const raw = [
    'SyncTeX Version:1',
    `Input:1:${mainPath}`,
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '{1',
    // lineno margin box near click Y
    `h1,5:${sp(20)},${sp(122)}:${sp(10)},${sp(10)},${sp(2)}`,
    // left column line near same Y
    `h1,18:${sp(72)},${sp(122)}:${sp(210)},${sp(10)},${sp(2)}`,
    // full-width twocolumn wrapper encompassing both columns
    `h1,1:${sp(72)},${sp(130)}:${sp(448)},${sp(200)},${sp(20)}`,
    // right column line containing click (x=340, y=120)
    `h1,42:${sp(310)},${sp(122)}:${sp(210)},${sp(10)},${sp(2)}`,
    '}',
    'Postamble:',
    'Count:4',
    'Post scriptum:',
    ''
  ].join('\n')

  const acc = createSynctexFromBuffer({ buffer: gzipSync(Buffer.from(raw, 'utf8')), rootDir: projDir, posix: false })
  const hit = await acc.inverse(1, 340, 120)
  assert.equal(hit?.line, 42)
  assert.equal(hit?.file, mainPath)

  // Also test clicking just near the margin line number when left-column box is slightly vertically separated vs margin noise
  const hitCol1 = await acc.inverse(1, 80, 120)
  assert.equal(hitCol1?.line, 18)
})

test('Milestone 2: parseVenueBudget uses unified VENUE_LIMITS (IEEEtran, acmart, llncs, jmlr, science, pnas, aaai) and parseAuthorNames splits \\And/\\AND', () => {
  assert.deepEqual(parseAuthorNames('\\author{Alice Smith \\And Bob Jones \\AND Carol Lee \\And Dan Kim}'), [
    'Alice Smith',
    'Bob Jones',
    'Carol Lee',
    'Dan Kim'
  ])

  assert.equal(parseVenueBudget('', 'IEEEtran', [])?.venue, 'IEEEtran')
  assert.equal(parseVenueBudget('', 'IEEEtran', [])?.limit, 8)
  assert.equal(parseVenueBudget('', 'acmart', [])?.limit, 10)
  assert.equal(parseVenueBudget('', 'llncs', [])?.limit, 12)
  assert.equal(parseVenueBudget('', 'jmlr', [])?.limit, 30)
  assert.equal(parseVenueBudget('', 'science', [])?.limit, 2500)
  assert.equal(parseVenueBudget('', 'science', [])?.unit, 'words')
  assert.equal(parseVenueBudget('', 'pnas-new', [])?.limit, 6)

  const aaaiReview = parseVenueBudget('\\documentclass{article}\n\\usepackage{aaai25}', 'article', ['aaai25'])
  assert.equal(aaaiReview?.venue, 'AAAI')
  assert.equal(aaaiReview?.limit, 7)

  const aaaiCamera = parseVenueBudget('\\documentclass{article}\n\\usepackage[final]{aaai25}', 'article', ['aaai25'])
  assert.equal(aaaiCamera?.venue, 'AAAI')
  assert.equal(aaaiCamera?.limit, 8)
})

test('R2 L5 & L8: scanProject .bib parse cache invalidates on disk/overlay updates and SyncTeX binary search preserves exact tie-breaking', async () => {
  // 1. Bib parse cache hit + disk mtime/size invalidation + overlay invalidation
  const bibWs = path.join(tmp, 'bib-cache-ws')
  await fs.mkdir(bibWs, { recursive: true })
  const mainTex = path.join(bibWs, 'main.tex')
  const bibPath = path.join(bibWs, 'refs.bib')
  await fs.writeFile(mainTex, '\\documentclass{article}\\begin{document}Hi\\bibliography{refs}\\end{document}\n')
  await fs.writeFile(bibPath, '@article{alpha2025, title={Alpha V1}, author={Alice}, year={2025}}\n')

  const scan1 = await scanProject({ root: mainTex, rootDir: bibWs, overlays: new Map() })
  assert.equal(scan1.citations.length, 1)
  assert.equal(scan1.citations[0].title, 'Alpha V1')

  // Repeated scan hits cache without mutating returned objects across calls
  const scan1b = await scanProject({ root: mainTex, rootDir: bibWs, overlays: new Map() })
  assert.equal(scan1b.citations[0].title, 'Alpha V1')
  assert.notEqual(scan1.citations[0], scan1b.citations[0])

  // Disk modification invalidates disk cache
  await fs.writeFile(bibPath, '@article{beta2026, title={Beta V2}, author={Bob}, year={2026}}\n')
  const scan2 = await scanProject({ root: mainTex, rootDir: bibWs, overlays: new Map() })
  assert.equal(scan2.citations.length, 1)
  assert.equal(scan2.citations[0].key, 'beta2026')
  assert.equal(scan2.citations[0].title, 'Beta V2')

  // Overlay overrides disk & invalidates when overlay changes
  const scan3 = await scanProject({
    root: mainTex,
    rootDir: bibWs,
    overlays: new Map([[bibPath, '@article{gamma2027, title={Gamma Overlay}, author={Carol}, year={2027}}\n']])
  })
  assert.equal(scan3.citations[0].key, 'gamma2027')
  const scan4 = await scanProject({
    root: mainTex,
    rootDir: bibWs,
    overlays: new Map([[bibPath, '@article{delta2028, title={Delta Overlay}, author={Dan}, year={2028}}\n']])
  })
  assert.equal(scan4.citations[0].key, 'delta2028')

  // 2. SyncTeX forward binary search handles exact match, ceiling, floor fallback, and distance tie-breaking
  const PT = 65781.76
  const sp = (v: number) => Math.round(v * PT)
  const syncRaw = [
    'SyncTeX Version:1',
    `Input:1:${mainTex}`,
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '{1',
    `h1,10:${sp(72)},${sp(100)}:${sp(100)},${sp(10)},${sp(2)}`,
    `h1,30:${sp(72)},${sp(200)}:${sp(100)},${sp(10)},${sp(2)}`,
    '}',
    '{2',
    `h1,20:${sp(72)},${sp(150)}:${sp(100)},${sp(10)},${sp(2)}`,
    '}',
    'Postamble:',
    'Count:3',
    'Post scriptum:',
    ''
  ].join('\n')
  const acc = createSynctexFromBuffer({ buffer: gzipSync(Buffer.from(syncRaw, 'utf8')), rootDir: bibWs, posix: false })
  assert.equal((await acc.forward(mainTex, 10))?.page, 1)
  assert.equal((await acc.forward(mainTex, 10))?.line, 10)
  // Line 15 chooses ceiling 20 (page 2, dist=5) over floor 10 (dist=5*1000)
  assert.equal((await acc.forward(mainTex, 15))?.page, 2)
  assert.equal((await acc.forward(mainTex, 15))?.line, 20)
  // Line 35 has no line >= 35, falls back to floor 30 (page 1)
  assert.equal((await acc.forward(mainTex, 35))?.page, 1)
  assert.equal((await acc.forward(mainTex, 35))?.line, 30)
})
