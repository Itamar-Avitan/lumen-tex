import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  addBooktabsPackage,
  detectCitationIdentifier,
  detectSmartPaste,
  escapeLatexCell,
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
