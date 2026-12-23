import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addBooktabsPackage,
  detectCitationIdentifier,
  detectSmartPaste,
  escapeLatexCell,
  isBibtexPaste,
  isMarkdownPaste,
  isPlainUrl,
  isTabularPaste,
  markdownToLatex,
  parseDelimitedTable,
  tabularToLatex,
  wrapImageAsFigure,
  wrapUrlAsLatex
} from './paste-transforms'

test('detectCitationIdentifier recognizes DOIs, arXiv IDs/URLs, and OpenReview URLs', () => {
  assert.deepEqual(detectCitationIdentifier('10.1038/s41593-024-01234-5'), {
    kind: 'doi',
    id: '10.1038/s41593-024-01234-5',
    raw: '10.1038/s41593-024-01234-5'
  })
  assert.deepEqual(detectCitationIdentifier('https://doi.org/10.1145/3290605.3300233.'), {
    kind: 'doi',
    id: '10.1145/3290605.3300233',
    raw: 'https://doi.org/10.1145/3290605.3300233.'
  })
  assert.deepEqual(detectCitationIdentifier('http://dx.doi.org/10.48550/arXiv.2406.01234'), {
    kind: 'doi',
    id: '10.48550/arXiv.2406.01234',
    raw: 'http://dx.doi.org/10.48550/arXiv.2406.01234'
  })

  assert.deepEqual(detectCitationIdentifier('2406.01234v2'), {
    kind: 'arxiv',
    id: '2406.01234v2',
    raw: '2406.01234v2'
  })
  assert.deepEqual(detectCitationIdentifier('arXiv:2301.00001'), {
    kind: 'arxiv',
    id: '2301.00001',
    raw: 'arXiv:2301.00001'
  })
  assert.deepEqual(detectCitationIdentifier('https://arxiv.org/pdf/2406.01234.pdf'), {
    kind: 'arxiv',
    id: '2406.01234',
    raw: 'https://arxiv.org/pdf/2406.01234.pdf'
  })
  assert.deepEqual(detectCitationIdentifier('https://arxiv.org/abs/hep-th/9901001'), {
    kind: 'arxiv',
    id: 'hep-th/9901001',
    raw: 'https://arxiv.org/abs/hep-th/9901001'
  })

  assert.deepEqual(detectCitationIdentifier('https://openreview.net/forum?id=rJ4x1_abc'), {
    kind: 'openreview',
    id: 'rJ4x1_abc',
    raw: 'https://openreview.net/forum?id=rJ4x1_abc'
  })

  assert.equal(detectCitationIdentifier('See https://arxiv.org/abs/2406.01234 for details'), null)
  assert.equal(detectCitationIdentifier('https://example.com/paper.html'), null)
})

test('wrapImageAsFigure produces figure environment with sanitized label stem', () => {
  const tex = wrapImageAsFigure('figures/arch_diagram v2.png', { caption: 'Overview' })
  assert.ok(tex.includes('\\begin{figure}[htbp]'))
  assert.ok(tex.includes('\\includegraphics[width=0.8\\linewidth]{figures/arch_diagram v2.png}'))
  assert.ok(tex.includes('\\caption{Overview}'))
  assert.ok(tex.includes('\\label{fig:arch_diagram-v2}'))
  assert.ok(tex.includes('\\end{figure}'))
})

test('parseDelimitedTable & tabularToLatex handle TSV, CSV, escaping, siunitx, and best-value bolding', () => {
  const tsv = [
    'Method\tAcc (%)\tLoss_val',
    'Baseline & Co\t88.2%\t0.42',
    'Ours #1\t93.4%\t0.19'
  ].join('\n')

  assert.equal(isTabularPaste(tsv), true)
  const parsed = parseDelimitedTable(tsv)
  assert.equal(parsed?.delimiter, '\t')
  assert.equal(parsed?.rows.length, 3)

  const plainTable = tabularToLatex(tsv, { boldBest: 'max' })!
  assert.ok(plainTable.includes('\\begin{tabular}{lrr}'))
  assert.ok(plainTable.includes('\\toprule'))
  assert.ok(plainTable.includes('Method & Acc (\\%) & Loss\\_val \\\\'))
  assert.ok(plainTable.includes('Baseline \\& Co & 88.2\\% & \\textbf{0.42} \\\\'))
  assert.ok(plainTable.includes('Ours \\#1 & \\textbf{93.4\\%} & 0.19 \\\\'))
  assert.ok(plainTable.includes('\\bottomrule'))

  const siTable = tabularToLatex(tsv, { useSiunitx: true, boldBest: 'min' })!
  assert.ok(siTable.includes('\\begin{tabular}{lSS}'))
  assert.ok(siTable.includes('Method & {Acc (\\%)} & {Loss\\_val} \\\\'))
  assert.ok(siTable.includes('\\textbf{0.19}'))

  const csv = '"Model, A",1.5,2.0\n"Model, B",3.5,1.0'
  const csvTable = tabularToLatex(csv, { includeTableEnv: false })!
  assert.ok(csvTable.includes('\\begin{tabular}{lrr}'))
  assert.ok(csvTable.includes('Model, A & 1.5 & 2.0 \\\\'))
  assert.equal(csvTable.includes('\\begin{table}'), false)

  assert.equal(isTabularPaste('only one line\twith tabs'), false)
  assert.equal(isTabularPaste('single\ncolumn\nonly'), false)
})

test('addBooktabsPackage inserts after last usepackage or documentclass when missing', () => {
  const doc1 = '\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\n\\end{document}'
  const edit1 = addBooktabsPackage(doc1)
  assert.ok(edit1)
  assert.equal(edit1.insert, '\n\\usepackage{booktabs}')

  const doc2 = '\\documentclass{article}\n\\usepackage{booktabs}\n\\begin{document}\n\\end{document}'
  assert.equal(addBooktabsPackage(doc2), null)
})

test('markdownToLatex converts headings, emphasis, links, code, quotes, and lists', () => {
  const md = [
    '# Introduction',
    '',
    'This has **bold**, *italic*, `my_code`, and [a link](https://example.com).',
    '',
    '- First item',
    '- Second item',
    '',
    '> Important quote'
  ].join('\n')

  assert.equal(isMarkdownPaste(md), true)
  const tex = markdownToLatex(md)
  assert.ok(tex.includes('\\section{Introduction}'))
  assert.ok(tex.includes('\\textbf{bold}'))
  assert.ok(tex.includes('\\textit{italic}'))
  assert.ok(tex.includes('\\texttt{my\\_code}'))
  assert.ok(tex.includes('\\href{https://example.com}{a link}'))
  assert.ok(tex.includes('\\begin{itemize}\n  \\item First item\n  \\item Second item\n\\end{itemize}'))
  assert.ok(tex.includes('\\begin{quote}\nImportant quote\n\\end{quote}'))

  assert.equal(isMarkdownPaste('\\section{Already LaTeX}\n\\textbf{hi}'), false)
})

test('isPlainUrl, wrapUrlAsLatex, and detectSmartPaste prioritize citation > table > markdown > url', () => {
  assert.equal(isPlainUrl('https://example.org/docs'), true)
  assert.equal(wrapUrlAsLatex('https://example.org/docs'), '\\url{https://example.org/docs}')
  assert.equal(wrapUrlAsLatex('https://example.org/docs', 'Docs'), '\\href{https://example.org/docs}{Docs}')

  assert.equal(detectSmartPaste('https://arxiv.org/abs/2406.01234')?.kind, 'citation')
  assert.equal(detectSmartPaste('https://example.org/docs')?.kind, 'url')
  assert.equal(detectSmartPaste('A\tB\n1\t2', ['siunitx'])?.kind, 'table')
  assert.equal(detectSmartPaste('## Methods\n\nSome **bold** text')?.kind, 'markdown')
  assert.equal(detectSmartPaste('Just an ordinary sentence.'), null)
})

test('regression: escapeLatexCell does not double-escape braces of \\textbackslash{} on backslash inputs', () => {
  const escaped = escapeLatexCell('a\\b & % _ # $')
  assert.equal(escaped.includes('\\textbackslash\\{\\}'), false)
  assert.equal(escaped, 'a\\textbackslash{}b \\& \\% \\_ \\# \\$')
})

test('regression: markdownToLatex handles nested code fences, escaped brackets, and underscores inside URLs', () => {
  const nested = ['````markdown', '```js', 'console.log(1)', '```', '````'].join('\n')
  const texNested = markdownToLatex(nested)
  assert.equal((texNested.match(/\\begin\{verbatim\}/g) ?? []).length, 1)
  assert.equal((texNested.match(/\\end\{verbatim\}/g) ?? []).length, 1)

  const links = markdownToLatex('See \\[not a link\\](https://example.com) and [docs](https://example.com/__init__/bar)')
  assert.equal(links.includes('\\\\href'), false)
  assert.equal(links.includes('\\textbf{init}'), false)
})

test('markdownToLatex escapes _, %, #, & while preserving math/URLs, handles nested bold/italic and fenced code in lists', () => {
  const input = [
    '# Section Title_1 & 50% #tag',
    'Text with **bold *nested* text**, `inline_code`, and [my_link](https://example.com/a_b?x=1&y=2).',
    '- item 1 with $x_1$ math and $$y_2$$ and 100% accuracy',
    '- item 2 with ```js',
    'const x = 1;',
    '```',
    '1. numbered one'
  ].join('\n')

  const tex = markdownToLatex(input)
  assert.ok(tex.includes('\\section{Section Title\\_1 \\& 50\\% \\#tag}'))
  assert.ok(tex.includes('\\textbf{bold \\textit{nested} text}'))
  assert.ok(tex.includes('\\texttt{inline\\_code}'))
  assert.ok(tex.includes('\\href{https://example.com/a_b?x=1&y=2}{my\\_link}'))
  assert.ok(tex.includes('$x_1$ math and $$y_2$$ and 100\\% accuracy'))
  assert.equal((tex.match(/\\begin\{verbatim\}/g) ?? []).length, 1)
  assert.equal((tex.match(/\\end\{verbatim\}/g) ?? []).length, 1)
  assert.ok(tex.includes('\\begin{enumerate}\n  \\item numbered one\n\\end{enumerate}'))
  assert.ok(tex.indexOf('\\end{verbatim}') < tex.indexOf('\\begin{enumerate}'))
})

test('parseDelimitedTable supports RFC-4180 multi-line quoted CSV cells', () => {
  const csv = 'Name,Notes\n"Foo","line1\nline2"\n"Bar","ok, #1"'
  const parsed = parseDelimitedTable(csv)
  assert.ok(parsed)
  assert.equal(parsed.delimiter, ',')
  assert.equal(parsed.rows.length, 3)
  assert.deepEqual(parsed.rows[0], ['Name', 'Notes'])
  assert.deepEqual(parsed.rows[1], ['Foo', 'line1\nline2'])
  assert.deepEqual(parsed.rows[2], ['Bar', 'ok, #1'])

  const latex = tabularToLatex(csv, { includeTableEnv: false })!
  assert.ok(latex.includes('Foo & line1 line2 \\\\'))
  assert.ok(latex.includes('Bar & ok, \\#1 \\\\'))
})

test('parseDelimitedTable, isTabularPaste, tabularToLatex, and detectSmartPaste support Markdown pipe tables', () => {
  const mdTable = [
    '| Model | Score (%) | Notes |',
    '| :--- | ---: | :---: |',
    '| Model_A | 92.4% | best |',
    '| Model_B | 88.1% | baseline |'
  ].join('\n')

  assert.equal(isTabularPaste(mdTable), true)
  const parsed = parseDelimitedTable(mdTable)
  assert.ok(parsed)
  assert.equal(parsed.delimiter, '|')
  assert.equal(parsed.rows.length, 3)
  assert.deepEqual(parsed.alignments, ['l', 'r', 'c'])

  const smart = detectSmartPaste(mdTable, ['booktabs'])
  assert.equal(smart?.kind, 'table')
  if (smart?.kind === 'table') {
    assert.equal(smart.hasBooktabs, true)
    assert.ok(smart.latex.includes('\\begin{tabular}{lrc}'))
    assert.ok(smart.latex.includes('Model\\_A & 92.4\\% & best \\\\'))
  }
})

test('regression: BibTeX entries, JSON objects, raw LaTeX, and comma prose are never misclassified as CSV tables', () => {
  const bibtexEntries = [
    '@article{example2025disentangling,',
    '  title   = {Disentangling signal and noise in neural',
    '             responses through generative modeling},',
    '  author  = {Author, First and Coauthor, Second and',
    '             Researcher, Third},',
    '  journal = {Journal of Computational Modeling},',
    '  volume  = {21},',
    '  number  = {7},',
    '  pages   = {e1012092},',
    '  year    = {2025},',
    '  doi     = {10.1371/journal.example.1012092}',
    '}',
    '',
    '@article{sample1886regression,',
    '  title={Regression towards mediocrity in hereditary stature},',
    '  author={Sample, Alex},',
    '  journal={Journal of Applied Statistics},',
    '  volume={15},',
    '  pages={246--263},',
    '  year={1886},',
    '  doi={10.2307/2841583}',
    '}'
  ].join('\n')

  assert.equal(isBibtexPaste(bibtexEntries), true)
  assert.equal(isTabularPaste(bibtexEntries), false)
  assert.equal(detectSmartPaste(bibtexEntries), null)

  const partialBibFields = [
    '  title = {A Study of Sparse Solvers},',
    '  author = {Author, A. and Sample, B.},',
    '  year = {2025},'
  ].join('\n')
  assert.equal(isBibtexPaste(partialBibFields), true)
  assert.equal(detectSmartPaste(partialBibFields), null)

  const jsonObject = '{\n  "alpha": 1,\n  "beta": 2\n}'
  assert.equal(isTabularPaste(jsonObject), false)
  assert.equal(detectSmartPaste(jsonObject), null)

  const rawLatex = '\\begin{itemize}\n  \\item First, second\n  \\item Third, fourth\n\\end{itemize}'
  assert.equal(isTabularPaste(rawLatex), false)
  assert.equal(detectSmartPaste(rawLatex), null)

  const proseWithCommas = [
    'In this section, we evaluate our method across multiple benchmarks.',
    'Next, we compare the convergence speed against standard baselines.'
  ].join('\n')
  assert.equal(isTabularPaste(proseWithCommas), false)
  assert.equal(detectSmartPaste(proseWithCommas), null)
})
